// One session's conversation for the requests view (format=session), whether the ledger has requests of it or only
// magpie lists it, and its questions with what each cost (format=session-questions). The conversation is read from the
// first source that has it:
// 1. magpie (sessions/magpie.ts), over the transcript the agent keeps on this machine, when magpie is local;
// 2. magpie's recordings of the gateway's conversations (setting `gatewayConversations`), which it writes beside its
//    settings, so they are readable only when magpie runs where this service does;
// 3. the ledger's requests of the session, as a timeline without text.
// Every text sent is cut to a size and has key-shaped strings masked; the recordings are not masked by magpie.
import os from "node:os";
import path from "node:path";
import { t } from "../shared/i18n.ts";
import type {
  NoTextReason,
  SessionHead,
  SessionPage,
  SessionPart,
  SessionPartPage,
  SessionQuestions,
  SessionSource,
} from "../shared/session.ts";
import type { Ledger } from "./ledger.ts";
import type { RawPart, RawRecord, ReadOptions } from "./recorded.ts";
import { RecordingIndex, recordingOn } from "./recordings.ts";
import { type Asked, createAskedReader } from "./sessions/asked.ts";
import type {
  Answer as MagpieAnswer,
  MagpieSession,
  MagpieSessions,
  ReadWhat,
  SessionText,
} from "./sessions/magpie.ts";
import { bytesOf, capPage, cutPart, FULL_CHARS, fitParts, MAX_ANSWER_BYTES, str } from "./sessions/parts.ts";
import {
  type JoinCache,
  joinedLines,
  LineReader,
  type RecordedPage,
  readRecorded,
  recordedPage,
  recordedPart,
  recordParts,
} from "./sessions/recording.ts";
import {
  headOf,
  type LedgerHead,
  type LedgerTurn,
  listedHead,
  mostOf,
  questionsOf,
  sent,
  sessionTurns,
} from "./sessions/turns.ts";
import { safeErrorMessage } from "./util.ts";
import { agentNames } from "./views/common.ts";
import { folderName } from "./views/sessions.ts";

/** Requests of the timeline on one page. */
const TIMELINE_PAGE = 100;

/** Where the sources are. */
export interface SessionSources {
  /** magpie's executable, which sessions/magpie.ts asks; "" when there is none. */
  bin: string;
  /** magpie's recordings of the gateway's conversations: `<UTC day>/<folder>/turns.jsonl`. */
  recordings: string;
  /** magpie's settings, whose `gatewayConversations` turns the recordings on. */
  settingsFile: string;
}

export function defaultSessionSources(bin: string): SessionSources {
  const dir = path.join(os.homedir(), ".config", "magpie");
  return { bin, recordings: path.join(dir, "gateway-conversations"), settingsFile: path.join(dir, "settings.json") };
}

export interface SessionReaderOptions {
  magpie: { remote: boolean };
  ledger: () => Ledger;
  /** The plugin setting "Show conversation content", which the page and the AI's tools follow. */
  showText: () => boolean;
  /** What magpie knows of the sessions on this machine. */
  sessions: MagpieSessions;
  sources: Pick<SessionSources, "recordings" | "settingsFile">;
}

type Failure = { status: number; body: { error: string; code?: string } };
type Answer = { status: number; body: SessionPage | SessionPartPage } | Failure;

/** Why the AI's tool cannot read a session's recordings. */
export type RecordedWhy = "not_ready" | "off" | "remote" | "not_recording" | "no_session" | "none" | "unread";

/** A recorded request of the session, whichever of its agents sent it. */
export interface RecordedRequest {
  /** When magpie recorded it, ms. */
  time: number;
  /** The model it named, as the recording has it. */
  model: string;
  /** Bytes of its line. */
  bytes: number;
  /** Its ledger row; null when none was joined. */
  turn: LedgerTurn | null;
  /** Whether that row may be another request's (join.ts). */
  uncertain: boolean;
}

/**
 * A session's recorded requests of every agent, oldest first, as the AI's tool reads them (tools/sessionContent.ts),
 * through the session reader's index, joins and limits. `read` gives texts as recorded; `parts` and `page` mask and
 * cut them as the page does. Each part's ref is `<request>.<part>`, its request counted among all of them.
 */
export interface RecordedSession {
  head: LedgerHead;
  requests: RecordedRequest[];
  /** Request `k` as read, its texts not masked; null when it cannot be read. */
  read(k: number, o?: Partial<ReadOptions>): Promise<RawRecord | null>;
  /**
   * The parts of request `k`, read as `rec`, from part `from` up to `to`, masked and cut to `limit` characters; `skip`
   * leaves a part out.
   */
  parts(
    rec: RawRecord | null,
    k: number,
    o: { from?: number; to?: number; limit: number; skip?: (raw: RawPart) => boolean },
  ): SessionPart[];
  /** Requests from `from` on, as many as a page of the session panel holds, a context sent again unchanged left out. */
  page(from: number): Promise<RecordedPage>;
  /** The stop reason request `k` notes (recorded.ts readStop); "" when it notes none. */
  stop(k: number): Promise<string>;
  /** Closes the files `read` opened. */
  close(): Promise<void>;
}

/** Reads a session's conversation for the page (format=session), and its recordings for the AI's tool. */
export type SessionReader = ((q: URLSearchParams) => Promise<Answer>) & {
  /** Whether conversations may be read at all (SessionReaderOptions.showText); every tool that reads one asks it. */
  showsText(): boolean;
  /** The session's recordings, or why they cannot be read. Never rejects. */
  recorded(id: string): Promise<RecordedSession | { why: RecordedWhy; error?: string }>;
  /** The questions of session `id` with what each cost (format=session-questions). */
  questions(q: URLSearchParams): Promise<{ status: number; body: SessionQuestions } | Failure>;
};

const badRequest = (error: string, code = "bad_request"): Failure => ({ status: 400, body: { error, code } });

const CONTROL = /\p{Cc}/u;

/** A position of the query, written in digits only; null when absent, -1 when it is not one. */
function position(q: URLSearchParams, name: string): number | null {
  const v = q.get(name);
  if (v === null || v === "") return null;
  const n = /^\d+$/.test(v) ? Number(v) : -1;
  return Number.isSafeInteger(n) ? n : -1;
}

/** The session's id in the query, "" when it is not one. */
function idOf(q: URLSearchParams): string {
  const id = (q.get("id") || "").trim();
  return id.length > 200 || CONTROL.test(id) ? "" : id;
}

/** Parts read before a question's place, which magpie's count may put it at, and characters of it compared. */
const ASKED_BACK = 4;
const ASKED_ALIKE = 60;
const plain = (s: string): string => s.replace(/\s+/g, " ").trim().slice(0, ASKED_ALIKE);

/**
 * Reads one session's conversation (format=session): `id`, and `src`, `agent` (a subagent's id, whose recorded
 * requests are read alone), `from`, `before`, `find` or `part`, or, to start at a question, its place `question` or
 * the `time` of a request made for it. Its `recorded` opens a session's recordings for the AI's tool, sharing the
 * index and the joins.
 */
export function createSessionReader(o: SessionReaderOptions): SessionReader {
  const index = new RecordingIndex(o.sources.recordings);
  const joins: JoinCache = new Map();
  const readAsked = createAskedReader();

  const openRecorded = async (id: string): Promise<RecordedSession | { why: RecordedWhy; error?: string }> => {
    const ledger = o.ledger();
    if (!ledger.ready) return { why: "not_ready" };
    if (!o.showText()) return { why: "off" };
    if (o.magpie.remote) return { why: "remote" };
    const { recordings, settingsFile } = o.sources;
    if (!recordings || !(await recordingOn(settingsFile))) return { why: "not_recording" };
    const turns = sessionTurns(ledger, id);
    if (!turns.length) return { why: "no_session" };
    try {
      const { all, joined, uncertain } = await joinedLines(index, id, turns, joins);
      if (!all.length) return { why: "none" };
      const doubts = all.map((_, k) => uncertain.has(k));
      const reader = new LineReader();
      return {
        head: headOf(turns, ledger.folders.get(id) || ""),
        requests: all.map((x, k) => ({
          time: x.time,
          model: str(x.model, 120),
          bytes: x.end - x.start,
          turn: joined[k],
          uncertain: doubts[k],
        })),
        read: async (k, ro = {}) => (k >= 0 && k < all.length ? reader.record(all[k], ro) : null),
        parts: (rec, k, po) => recordParts(rec, k, joined[k] ?? null, po),
        page: (from) => recordedPage({ lines: all, joins: joined, doubts, marks: [] }, { from, before: null }),
        stop: async (k) => (k >= 0 && k < all.length ? reader.stop(all[k]) : ""),
        close: () => reader.close(),
      };
    } catch (e) {
      return { why: "unread", error: safeErrorMessage(e) };
    }
  };

  /** The questions of session `id` from the file magpie names for it; none for a session it does not list. */
  const askedIn = async (id: string): Promise<Asked[]> => {
    const listed = await o.sessions.list();
    const s = listed.ok ? listed.value.find((x) => x.id === id) : undefined;
    return s ? readAsked(s.agent, s.file) : [];
  };

  /**
   * The page of the conversation that starts a little before question `k`, and the part the question is. Its place is
   * counted in the agent's file, which may put it some parts from where magpie does: of the messages with its words
   * around there the nearest is taken, so that one asked twice opens where it was asked.
   */
  const readQuestion = async (
    id: string,
    agent: string,
    k: number,
  ): Promise<{ text: SessionText; hit: number } | null> => {
    const q = (await askedIn(id))[k];
    if (!q) return null;
    const words = plain(q.text);
    const nearest = (v: SessionText): number | undefined =>
      v.parts
        .filter((p) => p.role === "user" && p.kind === "text" && plain(p.text).startsWith(words))
        .sort((a, b) => Math.abs(a.at - q.at) - Math.abs(b.at - q.at))[0]?.at;
    const start = Math.max(0, q.at - ASKED_BACK);
    const ahead = await o.sessions.read(id, agent, { from: start });
    const after = ahead.ok ? nearest(ahead.value) : undefined;
    if (ahead.ok && after !== undefined && after <= q.at + ASKED_BACK) return { text: ahead.value, hit: after };
    const behind = start > 0 ? await o.sessions.read(id, agent, { before: start }) : null;
    const before = behind?.ok ? nearest(behind.value) : undefined;
    if (before !== undefined && (after === undefined || q.at - before < after - q.at)) {
      const page = await o.sessions.read(id, agent, { from: Math.max(0, before - ASKED_BACK) });
      if (page.ok) return { text: page.value, hit: before };
    }
    if (ahead.ok && after !== undefined) return { text: ahead.value, hit: after };
    const found = await o.sessions.read(id, agent, { find: words });
    const hit = found.ok ? nearest(found.value) : undefined;
    return found.ok && hit !== undefined ? { text: found.value, hit } : null;
  };

  /** The page that starts at the question the query names, by its place or by the time of a request made for it. */
  const placeAsked = async (
    q: URLSearchParams,
    question: number | null,
    id: string,
    agent: string,
  ): Promise<{ text: SessionText; hit: number } | null> => {
    if (question !== null) return readQuestion(id, agent, question);
    // The page has a request's time in whole seconds.
    const time = Date.parse(q.get("time") || "") + 999;
    if (!Number.isFinite(time)) return null;
    const k = (await askedIn(id)).findLastIndex((x) => x.time <= time);
    return k < 0 ? null : readQuestion(id, agent, k);
  };

  const read = async (q: URLSearchParams): Promise<Answer> => {
    const id = idOf(q);
    if (!id) return badRequest(t("Missing or invalid session ID"));
    const ledger = o.ledger();
    if (!ledger.ready) return { status: 503, body: { error: t("Local copy of request records is not ready yet") } };
    const from = position(q, "from");
    const before = position(q, "before");
    const question = position(q, "question");
    if (from === -1 || before === -1 || question === -1) return badRequest(t("Invalid page position"));
    const find = (q.get("find") || "").trim();
    if (find.length > 200 || find.startsWith("-") || CONTROL.test(find))
      return badRequest(t("Search words must not start with - or exceed 200 characters"));
    const want = q.get("src") || "";
    const agent = (q.get("agent") || "").trim();
    if (agent.length > 200 || CONTROL.test(agent)) return badRequest(t("Missing or invalid session ID"));
    const turns = sessionTurns(ledger, id);
    const agentId = mostOf(turns.map((x) => x.agent));
    /** The session's head, with what magpie lists of it when that is known. */
    const headWith = (listed?: MagpieSession): SessionHead => {
      if (!turns.length && listed) return listedHead(listed, agentNames(ledger)(listed.agent), ledger.clock);
      const folder = ledger.folders.get(id) || (listed ? folderName(listed.cwd) : "");
      const head = headOf(turns, folder);
      return listed ? { ...head, title: listed.title, cwd: listed.cwd, resume: listed.resume } : head;
    };
    const base = (source: SessionSource, listed?: MagpieSession) => ({
      id,
      source,
      head: headWith(listed),
      canFind: source === "cli",
      ...(agent ? { agent } : {}),
    });
    const unknown: Answer = {
      status: 404,
      body: { error: t("Neither magpie nor the local copy of request records has this session."), code: "no_session" },
    };

    const partRef = q.get("part");
    if (partRef !== null) {
      if (!o.showText()) return badRequest(t("Conversation content is turned off in the plugin settings."), "off");
      try {
        let parts: SessionPart[] | null = null;
        if (want === "cli" && !agent) parts = await wholePart(o.sessions, id, agentId, partRef);
        else if (want === "recording" && !o.magpie.remote && o.sources.recordings)
          parts = await recordedPart(index, joins, turns, id, agent, partRef);
        if (!parts) return { status: 404, body: { error: t("This part could not be read again."), code: "no_part" } };
        if (partRef.endsWith("-")) parts = fitParts(parts, MAX_ANSWER_BYTES - bytesOf({ parts: [] }));
        else {
          const part = parts[0];
          for (
            let chars = FULL_CHARS;
            bytesOf({ parts }) > MAX_ANSWER_BYTES && chars >= 1000;
            chars = Math.floor(chars / 2)
          )
            parts = [cutPart(part, chars)];
        }
        return { status: 200, body: { parts } };
      } catch (e) {
        return { status: 502, body: { error: safeErrorMessage(e) } };
      }
    }

    const timeline = (why?: NoTextReason, listed?: MagpieSession): Answer => {
      const total = turns.length;
      if (!total && !listed) return unknown;
      const end = before !== null ? Math.min(before, total) : Math.min(total, (from ?? 0) + TIMELINE_PAGE);
      const start = before !== null ? Math.max(0, end - TIMELINE_PAGE) : Math.min(from ?? 0, total);
      const page: SessionPage = {
        ...base("timeline", listed),
        ...(why ? { why } : {}),
        parts: [],
        turns: turns.slice(start, end).map(sent),
        start,
        next: end < total ? end : null,
        total,
      };
      return { status: 200, body: capPage(page, before === null) };
    };

    if (!o.showText()) {
      // What the ledger has says enough of its own sessions; of any other only magpie's list tells anything.
      const listed = turns.length ? null : await o.sessions.list();
      const s = listed?.ok ? listed.value.find((x) => x.id === id) : undefined;
      return timeline("off", s && { ...s, title: "" });
    }
    if (want === "timeline") return timeline();
    if (o.magpie.remote) return timeline("remote");
    const subagent = turns.length > 0 && turns.every((x) => x.subagent);
    let why: NoTextReason = "none";

    // The recordings are read while magpie is asked, and used only when it has no transcript: magpie on a server keeps
    // none of its users' transcripts, and takes a moment to say so. A subagent's own requests are read only from the
    // recordings.
    const recorded =
      turns.length && (want === "" || want === "recording")
        ? readRecorded(index, joins, o.sources.settingsFile, id, turns, agent, from ?? 0, before)
        : Promise.resolve(null);
    if ((want === "" || want === "cli") && !agent) {
      const asked = await placeAsked(q, question, id, agentId);
      let what: ReadWhat = { from: from ?? 0 };
      if (before !== null) what = { before };
      else if (find && from === null) what = { find };
      const r: MagpieAnswer<SessionText> = asked
        ? { ok: true, value: asked.text }
        : await o.sessions.read(id, agentId, what);
      if (r.ok) {
        const v = r.value;
        const page: SessionPage = {
          ...base("cli", v.session),
          parts: v.parts,
          turns: [],
          start: v.parts.length ? v.parts[0].at : v.from,
          next: v.next,
          ...(asked ? { hit: asked.hit } : {}),
          ...("find" in what && !asked ? foundIn(v, what.find) : {}),
        };
        return { status: 200, body: capPage(page, before === null) };
      }
      // A session only magpie knows has no requests to show in place of its text.
      if (want === "cli" || (!turns.length && r.why !== "none"))
        return { status: 502, body: { error: r.error || t("Failed to read the session") } };
      why = r.why;
    }

    const rec = await recorded;
    if (rec && "parts" in rec) {
      const page: SessionPage = { ...base("recording"), ...rec };
      return { status: 200, body: capPage(page, before === null) };
    }
    if (want === "recording")
      return {
        status: rec ? 502 : 404,
        body: { error: rec?.error || t("magpie's recording of this session is gone.") },
      };
    if (subagent && why === "none") why = "subagent";
    return timeline(why);
  };

  const questions: SessionReader["questions"] = async (q) => {
    const id = idOf(q);
    if (!id) return badRequest(t("Missing or invalid session ID"));
    const ledger = o.ledger();
    if (!ledger.ready) return { status: 503, body: { error: t("Local copy of request records is not ready yet") } };
    const asked = o.showText() ? await askedIn(id) : [];
    return {
      status: 200,
      body: { id, ...questionsOf(asked.length ? sessionTurns(ledger, id) : [], asked, ledger.clock) },
    };
  };

  return Object.assign(read, { recorded: openRecorded, showsText: o.showText, questions });
}

/**
 * Where the words of a find are on its page. magpie finds them as one phrase, in any case, in the user's and the
 * model's messages only (not in thinking, tool calls or their results). It starts a found page a few parts before a
 * place they are, not always the first, and answers words it does not find with the first page; only a found page
 * starts after the first part.
 */
function foundIn(v: SessionText, find: string): Pick<SessionPage, "found" | "hit" | "hitCut"> {
  const words = find.toLowerCase();
  const hit = v.parts.find((p) => p.kind === "text" && p.text.toLowerCase().includes(words))?.at;
  if (hit !== undefined) return { found: true, hit };
  if (v.from <= 0) return { found: false };
  // Found where no part shows the words: past where a message is cut, or where masking changed them. The first message
  // cut short is marked, else the page's first part.
  const cut = v.parts.find((p) => p.kind === "text" && p.cut);
  const at = (cut ?? v.parts[0])?.at;
  return { found: true, ...(at !== undefined ? { hit: at } : {}), ...(cut ? { hitCut: true } : {}) };
}

/** Part `partRef` of the transcript whole; null when there is none. */
async function wholePart(
  sessions: MagpieSessions,
  id: string,
  agent: string,
  partRef: string,
): Promise<SessionPart[] | null> {
  if (!/^\d{1,15}$/.test(partRef)) return null;
  const at = Number(partRef);
  const r = await sessions.read(id, agent, { part: at });
  if (!r.ok) throw new Error(r.error || t("Failed to read the session"));
  const p = r.value.parts.find((x) => x.at === at);
  return p ? [{ ...p, ...(p.cut ? { ref: partRef } : {}) }] : null;
}
