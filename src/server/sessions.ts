// One session's conversation for the requests view (format=session), whether the ledger has requests of it or only
// magpie lists it, and its questions and its agents with what each cost (format=session-questions, session-agents). The
// conversation is read from the first source that has it:
// 1. magpie (sessions/magpie.ts), over the transcript the agent keeps on this machine, when magpie is local;
// 2. magpie's recordings of the gateway's conversations (setting `gatewayConversations`), which it writes beside its
//    settings, so they are readable only when magpie runs where this service does;
// 3. the ledger's requests of the session, as a timeline without text.
// Every text sent is cut to a size and has key-shaped strings masked; the recordings are not masked by magpie.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { t } from "../shared/i18n.ts";
import type {
  NoTextReason,
  SessionAgents,
  SessionHead,
  SessionHit,
  SessionHits,
  SessionLaunched,
  SessionMark,
  SessionOverview,
  SessionPage,
  SessionPart,
  SessionPartPage,
  SessionQuestions,
  SessionSource,
} from "../shared/session.ts";
import { FILES_HEAD, isTalkId, says, termsOf } from "../shared/session.ts";
import type { Ledger } from "./ledger.ts";
import type { Magpie } from "./magpie.ts";
import type { RawPart, RawRecord, ReadOptions } from "./recorded.ts";
import { RecordingIndex, recordingOn } from "./recordings.ts";
import { type Asked, type AskedReader, createAskedReader, ownWords } from "./sessions/asked.ts";
import { createExchangeReader, type ExchangeAnswer, type NamedRequest } from "./sessions/exchangeReader.ts";
import { HeardQuestions, heardIn } from "./sessions/heard.ts";
import { isHeldRef } from "./sessions/held.ts";
import { HeldReader } from "./sessions/heldReader.ts";
import type { Launches } from "./sessions/launched.ts";
import type {
  Answer as MagpieAnswer,
  MagpieSession,
  MagpieSessions,
  ReadWhat,
  SessionText,
} from "./sessions/magpie.ts";
import type { Ids } from "./sessions/names.ts";
import { overviewOf } from "./sessions/overview.ts";
import { bytesOf, capPage, fitParts, MAX_ANSWER_BYTES, partOf, str } from "./sessions/parts.ts";
import {
  agentLines,
  type JoinCache,
  joinedLines,
  LineReader,
  type RecordedPage,
  type RecordedWhat,
  readRecorded,
  recordedPage,
  recordedPart,
  recordParts,
} from "./sessions/recording.ts";
import { isCheck, Replays } from "./sessions/replay.ts";
import { hitsIn, placeOf, type SaidInRecords, searchRecorded } from "./sessions/said.ts";
import type { SessionStore } from "./sessions/store.ts";
import { readTasks } from "./sessions/subagents.ts";
import {
  agentsOf,
  headOf,
  type LedgerHead,
  type LedgerTurn,
  listedHead,
  mostOf,
  questionsOf,
  sent,
  sessionTurns,
  turnsBySession,
  turnsWhere,
} from "./sessions/turns.ts";
import type { UnnamedTalks } from "./sessions/unnamed.ts";
import { debugFallback, safeErrorMessage } from "./util.ts";
import { agentNames } from "./views/common.ts";
import { folderName } from "./views/sessions.ts";

/** How far back the requests of a conversation that names no session are looked for: past what the archive tells of. */
const TALK_MS = 8 * 86_400_000;
/** Requests of the timeline on one page. */
const TIMELINE_PAGE = 100;
/** Recorded requests read again as a session goes on: what came with one is in the archive later than its recording. */
const REREAD = 4;
const REREAD_LACKING = 12;
/** How a transcript is looked through: in so many stretches at once at most, each of at least so many parts. */
const STRETCHES = 4;
const STRETCH_PARTS = 1200;
/** How long a search of the recordings is given again, for the pages of its results. */
const SEARCH_MS = 60_000;
/** Before it is everything a conversation has. */
const END = Number.MAX_SAFE_INTEGER;

/** Where the sources are. */
export interface SessionSources {
  /** magpie's executable, which sessions/magpie.ts asks; "" when there is none. */
  bin: string;
  /** magpie's recordings of the gateway's conversations: `<UTC day>/<folder>/turns.jsonl`. */
  recordings: string;
  /** magpie's request archive: `<UTC day>/<HHMMSS>-<id>.json` (archive.ts). */
  archive: string;
  /** magpie's settings, which turn the recordings (`gatewayConversations`) and the archive on. */
  settingsFile: string;
  /** Where this plugin keeps what the archive has only for a while (sessions/store.ts); "" for nowhere. */
  kept: string;
  /** Where the names of sessions are kept over a restart (sessions/names.ts); "" for nowhere. */
  names: string;
  /** Where the conversations of requests that name no session are noted over a restart; in memory alone without it. */
  talks: string;
}

export function defaultSessionSources(bin: string): SessionSources {
  const dir = path.join(os.homedir(), ".config", "magpie");
  return {
    bin,
    recordings: path.join(dir, "gateway-conversations"),
    archive: path.join(dir, "request-archive"),
    settingsFile: path.join(dir, "settings.json"),
    kept: "",
    names: "",
    talks: "",
  };
}

interface SessionReaderOptions {
  /** What this plugin keeps of the conversations. */
  store?: SessionStore | null;
  magpie: Pick<Magpie, "remote" | "page">;
  ledger: () => Ledger;
  /** The plugin setting "Show conversation content", which the page and the AI's tools follow. */
  showText: () => boolean;
  /** The title of the assistant's chat whose requests name a session (chatSession); "" of any other. */
  chatTitle?: (id: string) => string;
  /** What magpie knows of the sessions on this machine. */
  sessions: MagpieSessions;
  asked?: AskedReader;
  /** The conversations of requests that name no session. */
  talks?: UnnamedTalks;
  sources: Pick<SessionSources, "recordings" | "settingsFile"> & { archive?: string };
  /** The index of the recordings, when others read them too. */
  index?: RecordingIndex;
  launches?: Launches;
  /** Has sessions and subagents named; whether a name of one of them may follow shortly. */
  name?: (ids: Ids) => boolean;
}

interface Failure {
  status: number;
  body: { error: string; code?: string };
}
type Answer = { status: number; body: SessionPage | SessionPartPage } | Failure;

/** Why the AI's tool cannot read a session's recordings. */
export type RecordedWhy = "not_ready" | "off" | "remote" | "not_recording" | "no_session" | "none" | "unread";

/** A recorded request of the session, whichever of its agents sent it. */
interface RecordedRequest {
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
export interface RecordedSession extends AsyncDisposable {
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
  /** What of request `k`, read as `rec`, came with an earlier one, all of it for a check of the agent's own. */
  replayed(k: number, rec: RawRecord | null): Promise<(raw: RawPart) => boolean>;
  /** Requests from `from` on, as many as a page of the session panel holds, a context sent again unchanged left out. */
  page(from: number): Promise<RecordedPage>;
  /** The stop reason request `k` notes (recorded.ts readStop); "" when it notes none. */
  stop(k: number): Promise<string>;
}

/** Reads a session's conversation for the page (format=session), and its recordings for the AI's tool. */
export type SessionReader = ((q: URLSearchParams) => Promise<Answer>) & {
  /** Whether conversations may be read at all (SessionReaderOptions.showText); every tool that reads one asks it. */
  showsText(): boolean;
  chatTitle?: SessionReaderOptions["chatTitle"];
  /** What magpie knows of the sessions on this machine (SessionReaderOptions.sessions), and their questions. */
  local: MagpieSessions;
  asked: AskedReader;
  talks?: UnnamedTalks;
  /** The session's recordings, or why they cannot be read. Never rejects. */
  recorded(id: string): Promise<RecordedSession | { why: RecordedWhy; error?: string }>;
  /** The questions of session `id` with what each cost (format=session-questions). */
  questions(q: URLSearchParams): Promise<{ status: number; body: SessionQuestions } | Failure>;
  /** Every place of session `id` that has the words `find` (format=session-find). */
  find(q: URLSearchParams): Promise<{ status: number; body: SessionHits } | Failure>;
  /** The sessions without a transcript in which words were said; null when none of them may be read. Never rejects. */
  said(words: string): Promise<SaidInRecords | null>;
  /** What each agent of session `id` cost (format=session-agents). */
  agents(q: URLSearchParams): Promise<{ status: number; body: SessionAgents } | Failure>;
  /** A picture of session `id` by the `name` a part gives it (format=session-picture). */
  picture(q: URLSearchParams): Promise<{ status: number; body: { url: string } } | Failure>;
  /** What session `id` was charged for and how its context went (format=session-overview). */
  overview(q: URLSearchParams): Promise<{ status: number; body: SessionOverview } | Failure>;
  /** How far session `id` has got (format=session-mark), told without running magpie, so it can be asked often. */
  mark(q: URLSearchParams): Promise<{ status: number; body: SessionMark } | Failure>;
  /** What a request added to its session and what it answered (format=request-content). */
  exchange(r: NamedRequest): Promise<ExchangeAnswer>;
  /** The first thing asked in session `id`, as far as other copies of its conversation have it; "" without one. */
  opened(id: string): Promise<string>;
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

/** The words the query looks for, "" without any; null when they are not to be looked for. */
function wordsOf(q: URLSearchParams): string | null {
  const words = (q.get("find") || "").trim();
  return words.length > 200 || words.startsWith("-") || CONTROL.test(words) ? null : words;
}

/** Parts read before a question's place, which magpie's count may put it at, and characters of it compared. */
const ASKED_BACK = 4;
const ASKED_ALIKE = 60;
const plain = (s: string): string => s.replace(/\s+/g, " ").trim().slice(0, ASKED_ALIKE);

/** Whether the part is the question. One that starts with a mark of the agent's magpie takes for context. */
const isAsked = (p: SessionPart, q: Asked): boolean =>
  p.role === "user" &&
  q.midTurn === undefined &&
  (p.kind === "text" || (p.kind === "context" && p.at === q.at)) &&
  plain(ownWords(p.text).replace(FILES_HEAD, "")).startsWith(plain(q.text));

/**
 * `parts` with each question among them marked as such, in the user's own words: the one with its words nearest to it,
 * as the two counts of the parts may differ, and after the question before it.
 */
function markQuestions(parts: SessionPart[], asked: readonly Asked[]): SessionPart[] {
  let last = -1;
  return parts.map((p) => {
    if (p.role !== "user") return p;
    const apart = (k: number): number => Math.abs(asked[k].at - p.at);
    let found = -1;
    for (let k = last + 1; k < asked.length; k++)
      if ((found < 0 || apart(k) < apart(found)) && isAsked(p, asked[k])) found = k;
    if (found < 0) return p;
    last = found;
    return { ...p, kind: "text", text: ownWords(p.text), question: found };
  });
}

/** `parts` with the messages sent while the model worked, which magpie leaves out, each before the part it came before. */
const withMidTurn = (parts: SessionPart[], asked: readonly Asked[]): SessionPart[] =>
  parts.flatMap((p) => {
    const sentThen = asked.flatMap((q, question): SessionPart[] => {
      const part = q.at === p.at && partOf({ role: "user", kind: "text", text: q.midTurn }, q.at);
      return part ? [{ ...part, question, midTurn: true }] : [];
    });
    return [...sentThen, p];
  });

/**
 * Reads one session's conversation (format=session): `id`, and `src`, `agent` (a subagent's id, whose recorded
 * requests are read alone), `from`, `before`, `find` or `part`, or, to start at a question, its place `question` or
 * the `time` of a request made for it; with `end`, the newest page where none of these names a place. Its `recorded`
 * opens a session's recordings for the AI's tool, sharing the index and the joins.
 */
export function createSessionReader(o: SessionReaderOptions): SessionReader {
  const index = o.index ?? new RecordingIndex(o.sources.recordings);
  const joins: JoinCache = new Map();
  const archive = { archive: o.sources.archive ?? "", settingsFile: o.sources.settingsFile };
  const copies = new HeldReader(archive, o.store);
  const heard = new HeardQuestions(index, joins, archive, (id, turns) => copies.archived(id, turns));
  const readAsked = o.asked ?? createAskedReader();
  const { talks } = o;

  /** What a session is called, where conversations are shown. */
  const titleOf = (id: string): string => {
    if (!o.showText()) return "";
    const listed = o.sessions.kept().find((x) => x.id === id)?.title;
    const { sessions, whole } = o.ledger().titles;
    return (
      listed || o.chatTitle?.(id) || talks?.nameOf(id, o.ledger().clock) || whole?.get(id) || sessions.get(id) || ""
    );
  };

  /** The sessions `id` launched, with what each came to. */
  const launchedBy = (ledger: Ledger, id: string): SessionLaunched[] =>
    [...turnsBySession(ledger, o.launches?.under(id) ?? [])]
      .map(([x, turns]): SessionLaunched => {
        const { agent, first, calls, cost } = headOf(turns, "");
        return { id: x, title: titleOf(x), agent, t: first, requests: calls, cost };
      })
      .sort((a, b) => b.cost - a.cost);

  /** Every request of a session, or of a conversation whose requests name none. */
  const turnsOf = async (ledger: Ledger, id: string): Promise<LedgerTurn[]> => {
    if (!talks || !isTalkId(id)) return sessionTurns(ledger, id);
    await talks.look(ledger);
    const win = { start: Date.now() - TALK_MS, end: Number.POSITIVE_INFINITY };
    // An address may have the id of what came after a summary.
    const own = talks.get(id)?.id;
    return turnsWhere(ledger, win, {}, (tb, i) => !tb.session.at(i) && talks.idOf(tb.routeId[i]) === own);
  };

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
      const { first } = await heard.session(id, await agentLines(index, id, turns, "", joins));
      const replays = new Replays((k) => reader.record(all[k]), { first, timeOf: (k) => all[k].time });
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
        replayed: async (k, rec) => {
          if (rec && isCheck(rec)) return () => true;
          const had = await replays.had(k, rec);
          return (raw) => had.has(raw.index);
        },
        page: (from) =>
          recordedPage(
            { lines: all, joins: joined, doubts, marks: [] },
            { from, before: null },
            { told: [], again: new Map(), first },
          ),
        stop: async (k) => (k >= 0 && k < all.length ? reader.stop(all[k]) : ""),
        [Symbol.asyncDispose]: () => reader[Symbol.asyncDispose](),
      };
    } catch (e) {
      return { why: "unread", error: safeErrorMessage(e) };
    }
  };

  /** What magpie lists of session `id`, at work since `since`, the agent's file of it among that. */
  const listedAs = async (id: string, since = Number.POSITIVE_INFINITY): Promise<MagpieSession | undefined> => {
    const itsOwn = (x: MagpieSession): boolean => x.id === id;
    const kept = o.sessions.kept().find(itsOwn);
    if (kept || o.sessions.lacks(id, since)) return kept;
    const listed = await o.sessions.list();
    return listed.ok ? listed.value.find(itsOwn) : undefined;
  };

  /** The questions of session `id` from the file magpie names for it; none for a session it does not list. */
  const askedIn = async (id: string): Promise<Asked[]> => {
    const s = await listedAs(id);
    return s ? readAsked(s.agent, s.file) : [];
  };

  /** About how many parts magpie has of session `id`; 0 where its agent's file does not tell. */
  const partsIn = async (id: string): Promise<number> => {
    const s = await listedAs(id);
    return s ? readAsked.parts(s.agent, s.file) : 0;
  };

  /** The questions of session `id` from its recorded requests; none where they are not recorded or cannot be read. */
  const heardOf = async (id: string, turns: LedgerTurn[]): Promise<Asked[]> => {
    const { recordings, settingsFile } = o.sources;
    if (o.magpie.remote || !recordings || !(await recordingOn(settingsFile))) return [];
    return heard.of(id, turns).catch(() => []);
  };

  /** A page of magpie's that has question `question`, and the part it is, or stands before. */
  interface QuestionPage {
    text: SessionText;
    hit: number;
    question: number;
  }

  /**
   * The page of the conversation that starts a little before a question. Its place is counted in the agent's file,
   * which may put it some parts from where magpie does: of the messages with its words around there the nearest is
   * taken, so that one asked twice opens where it was asked.
   */
  const readQuestion = async (
    id: string,
    agent: string,
    asked: readonly Asked[],
    question: number,
  ): Promise<QuestionPage | null> => {
    const q = asked[question];
    if (!q) return null;
    const nearest = (v: SessionText): number | undefined =>
      v.parts.filter((p) => isAsked(p, q)).sort((a, b) => Math.abs(a.at - q.at) - Math.abs(b.at - q.at))[0]?.at;
    const start = Math.max(0, q.at - ASKED_BACK);
    const ahead = await o.sessions.read(id, agent, { from: start });
    const after = ahead.ok && q.midTurn === undefined ? nearest(ahead.value) : q.at;
    if (ahead.ok && after !== undefined && after <= q.at + ASKED_BACK)
      return { text: ahead.value, hit: after, question };
    const behind = start > 0 ? await o.sessions.read(id, agent, { before: start }) : null;
    const before = behind?.ok ? nearest(behind.value) : undefined;
    if (before !== undefined && (after === undefined || q.at - before < after - q.at)) {
      const page = await o.sessions.read(id, agent, { from: Math.max(0, before - ASKED_BACK) });
      if (page.ok) return { text: page.value, hit: before, question };
    }
    if (ahead.ok && after !== undefined) return { text: ahead.value, hit: after, question };
    const found = await o.sessions.read(id, agent, { find: plain(q.text) });
    const hit = found.ok ? nearest(found.value) : undefined;
    return found.ok && hit !== undefined ? { text: found.value, hit, question } : null;
  };

  /** The page at the question the query names, by its place or by the time of a request made for it. */
  const placeAsked = async (
    q: URLSearchParams,
    question: number | null,
    id: string,
    agent: string,
  ): Promise<QuestionPage | null> => {
    // The page has a request's time in whole seconds.
    const time = Date.parse(q.get("time") || "") + 999;
    if (question === null && !Number.isFinite(time)) return null;
    const asked = await askedIn(id);
    // A request made before the first question leads to that one.
    const made = Math.max(
      0,
      asked.findLastIndex((x) => x.time <= time),
    );
    return readQuestion(id, agent, asked, question ?? made);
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
    const find = wordsOf(q);
    if (find === null) return badRequest(t("Search words must not start with - or exceed 200 characters"));
    const time = Date.parse(q.get("time") || "");
    const atEnd = q.get("end") === "1" && from === null && before === null && question === null && !find;
    /** Where the page is to end, unless it is to start at a place. */
    const until = atEnd && !(time > 0) ? END : before;
    const want = q.get("src") || "";
    const agent = (q.get("agent") || "").trim();
    if (agent.length > 200 || CONTROL.test(agent)) return badRequest(t("Missing or invalid session ID"));
    const turns = await turnsOf(ledger, id);
    const agentId = mostOf(turns.map((x) => x.agent));
    /** The session's head, with what magpie lists of it when that is known. */
    const headWith = (listed?: MagpieSession): SessionHead => {
      if (!turns.length && listed) return listedHead(listed, agentNames(ledger)(listed.agent), ledger.clock);
      const folder = ledger.folders.get(id) || (listed ? folderName(listed.cwd) : "");
      const head = headOf(turns, folder);
      const launched = launchedBy(ledger, id);
      const parent = o.launches?.topOf(id);
      const kin = {
        ...(launched.length
          ? { launched: { n: launched.length, cost: launched.reduce((sum, x) => sum + x.cost, 0) } }
          : {}),
        ...(parent ? { parent: { id: parent, title: titleOf(parent) } } : {}),
      };
      if (listed)
        return { ...head, ...kin, title: listed.title || titleOf(id), cwd: listed.cwd, resume: listed.resume };
      return { ...head, ...kin, title: titleOf(id) };
    };
    const base = (source: SessionSource, listed?: MagpieSession) => ({
      id,
      source,
      head: headWith(listed),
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
        else if (isHeldRef(partRef) && !o.magpie.remote) {
          const own = turns.filter((x) => x.subagent === agent);
          const part = await copies.whole(id, own, partRef);
          parts = part ? [{ at: 0, ...part }] : null;
        } else if (want === "recording" && !o.magpie.remote && o.sources.recordings)
          parts = await recordedPart(index, joins, turns, id, agent, partRef);
        else if (want === "archive" && /^\d{1,9}$/.test(partRef))
          parts = (await talks?.part(id, Number(partRef))) ?? null;
        if (!parts) return { status: 404, body: { error: t("This part could not be read again."), code: "no_part" } };
        if (partRef.endsWith("-")) parts = fitParts(parts, MAX_ANSWER_BYTES - bytesOf({ parts: [] }));
        return { status: 200, body: { parts } };
      } catch (e) {
        return { status: 502, body: { error: safeErrorMessage(e) } };
      }
    }

    const timeline = (why?: NoTextReason, listed?: MagpieSession): Answer => {
      const own = agent ? turns.filter((x) => x.subagent === agent) : turns;
      const total = own.length;
      if (!total && !listed) return unknown;
      let first = from ?? 0;
      if (from === null && time > 0) {
        first = own.findIndex((x) => x.time >= time);
        if (first < 0) first = Math.max(0, total - 1);
      }
      const end = until !== null ? Math.min(until, total) : Math.min(total, first + TIMELINE_PAGE);
      const start = until !== null ? Math.max(0, end - TIMELINE_PAGE) : Math.min(first, total);
      const page: SessionPage = {
        ...base("timeline", listed),
        ...(why ? { why } : {}),
        parts: [],
        turns: own.slice(start, end).map(sent),
        start,
        next: end < total ? end : null,
        total,
        ...(from === null && time > 0 ? { hit: start } : {}),
      };
      return { status: 200, body: capPage(page, until === null) };
    };

    if (!o.showText()) {
      // What the ledger has says enough of its own sessions; of any other only magpie's list tells anything.
      const listed = turns.length ? null : await o.sessions.list();
      const s = listed?.ok ? listed.value.find((x) => x.id === id) : undefined;
      return timeline("off", s && { ...s, title: "" });
    }
    if (want === "timeline") return timeline();
    if (o.magpie.remote) return timeline("remote");
    if (talks && isTalkId(id)) {
      const asked = turns.find((x) => x.time >= time);
      const of = { from, before: until, find, asked: asked ? { route: asked.routeId, time: asked.time } : null };
      const page = turns.length ? await talks.page(id, of) : null;
      if (!page) return timeline("dropped");
      return { status: 200, body: capPage({ ...base("archive"), ...page }, until === null) };
    }
    const subagent = turns.length > 0 && turns.every((x) => x.subagent);
    let why: NoTextReason = "none";

    // The recordings are read while magpie is asked, and used only when it has no transcript: magpie on a server keeps
    // none of its users' transcripts, and takes a moment to say so. A subagent's own requests are read only from the
    // recordings.
    let part: RecordedWhat = { from: from ?? 0 };
    if (until !== null) part = { before: until };
    // The page has a request's time in whole seconds.
    else if (from === null && time > 0) part = { time: time + 999 };
    const kept = turns.length > 0 && (want === "" || want === "recording");
    const recordedAt = (what: RecordedWhat) =>
      readRecorded(index, joins, o.sources.settingsFile, id, turns, agent, what, (of) => heard.session(id, of));
    // A find looks through all of the recordings, so only where they are what is shown.
    const sought = find !== "" && from === null && until === null && question === null;
    const recorded = kept && !sought ? recordedAt(part) : Promise.resolve(null);
    const unlisted = want === "" && turns.length > 0 && o.sessions.lacks(id, turns[0].time);
    const onlyRecorded = unlisted && "parts" in ((await recorded) ?? {});
    if ((want === "" || want === "cli") && !agent && !onlyRecorded) {
      let there = await placeAsked(q, question, id, agentId);
      let what: ReadWhat = { from: from ?? 0 };
      if (before !== null) what = { before };
      else if (find && from === null) what = { find };
      else if (atEnd && !there) what = { last: await partsIn(id) };
      const r: MagpieAnswer<SessionText> = there
        ? { ok: true, value: there.text }
        : await o.sessions.read(id, agentId, what);
      if (r.ok) {
        const asked = await readAsked(r.value.session.agent, r.value.session.file);
        let place: Pick<SessionPage, "found" | "hit" | "question"> = {};
        if (!there && "find" in what) {
          place = foundIn(r.value, what.find);
          // What magpie has no part of may have the words.
          const terms = termsOf(what.find);
          if (!place.found) {
            const k = asked.findIndex((x) => x.midTurn !== undefined && says(x.midTurn, terms));
            there = await readQuestion(id, agentId, asked, k);
            if (there) place = { found: true };
          }
        }
        const v = there?.text ?? r.value;
        const parts = withMidTurn(markQuestions(v.parts, asked), asked);
        const page: SessionPage = {
          ...base("cli", v.session),
          parts: await copies.picture(parts, v.session).catch(debugFallback("read a session's pictures", parts)),
          turns: [],
          start: v.parts.length ? v.parts[0].at : v.from,
          next: v.next,
          ...place,
          ...(there ? { hit: there.hit, question: there.question } : {}),
        };
        return { status: 200, body: capPage(page, !("before" in what || "last" in what)) };
      }
      // A session only magpie knows has no requests to show in place of its text.
      if (want === "cli" || (!turns.length && r.why !== "none"))
        return { status: 502, body: { error: r.error || t("Failed to read the session") } };
      why = r.why;
    }

    let rec = await recorded;
    let place: Pick<SessionPage, "found" | "hit" | "hitRef"> = {};
    if (kept && sought) {
      const hits = await hitsRecorded(id, turns, agent, termsOf(find)).catch(debugFallback("find in a recording", []));
      const hit = hits.findLast((x) => !x.step) ?? hits.at(-1);
      place = hit ? { found: true, hit: hit.at, hitRef: hit.ref } : { found: false };
      rec = await recordedAt(hit ? { from: Math.max(0, hit.at - 1) } : { before: END });
    }
    if (rec && "parts" in rec) {
      const own = turns.filter((x) => x.subagent === agent);
      const { parts, lacks } = await copies
        .fill(id, rec.parts, own)
        .catch(debugFallback("read a session's archived requests", { parts: rec.parts, lacks: null }));
      const page: SessionPage = { ...base("recording"), ...rec, ...place, parts };
      if (rec.next === null) {
        const since = (n: number): number => Math.max(rec.start, rec.total - n);
        page.answerAt = Math.min(since(REREAD), Math.max(since(REREAD_LACKING), lacks ?? rec.total));
      }
      return { status: 200, body: capPage(page, until === null) };
    }
    if (agent && !rec) return timeline("unkept");
    if (want === "recording")
      return {
        status: rec ? 502 : 404,
        body: { error: rec?.error || t("magpie's recording of this session is gone.") },
      };
    if (why === "none") {
      if (subagent) why = "subagent";
      else if (!(await recordingOn(o.sources.settingsFile))) why = "unkept";
    }
    return timeline(why);
  };

  /** The places in the recorded requests of `agent` that have `terms`, in the parts their pages show. */
  const hitsRecorded = async (
    id: string,
    turns: LedgerTurn[],
    agent: string,
    terms: readonly string[],
  ): Promise<SessionHit[]> => {
    if (!(await recordingOn(o.sources.settingsFile))) return [];
    const lines = await agentLines(index, id, turns, agent, joins);
    const told = agent ? undefined : await heard.session(id, lines);
    const own = turns.filter((x) => x.subagent === agent);
    const hits: SessionHit[] = [];
    for (let from: number | null = 0; from !== null; ) {
      const page: RecordedPage = await recordedPage(lines, { from, before: null }, told, { whole: true });
      const { parts } = await copies
        .fill(id, page.parts, own)
        .catch(debugFallback("read a session's archived requests", { parts: page.parts, lacks: null }));
      hits.push(...hitsIn(parts, terms));
      from = page.next;
    }
    return hits;
  };

  /**
   * The places in a session's transcript that have the words. magpie finds only the first from a part on, a message
   * before any step, but in the whole of long parts; reading page after page has every step, but long parts cut. So
   * both are done, a long session in stretches side by side.
   */
  const hitsListed = async (id: string, agent: string, find: string): Promise<SessionHit[]> => {
    const terms = termsOf(find);
    const [asked, total] = await Promise.all([askedIn(id), partsIn(id)]);
    const n = Math.min(STRETCHES, Math.max(1, Math.ceil(total / STRETCH_PARTS)));
    const starts = Array.from({ length: n }, (_, k) => Math.floor((k * total) / n));
    const hits = new Map<string, SessionHit>();
    const look = async (what: { find?: string }, start: number, end: number): Promise<void> => {
      for (let from = start; from < end; ) {
        const r = await o.sessions.read(id, agent, { ...what, from });
        if (!r.ok) throw new Error(r.error || t("Failed to read the session"));
        if (r.value.missed) return;
        for (const x of hitsIn(withMidTurn(markQuestions(r.value.parts, asked), asked), terms))
          if (x.at < end) hits.set(`${x.at} ${x.question ?? ""}`, x);
        if (r.value.next === null || r.value.next <= from) return;
        from = r.value.next;
      }
    };
    await Promise.all(
      starts.flatMap((start, k) => {
        const end = starts[k + 1] ?? Number.POSITIVE_INFINITY;
        return [look({}, start, end), look({ find }, start, end)];
      }),
    );
    return [...hits.values()].sort((a, b) => a.at - b.at);
  };

  const find: SessionReader["find"] = async (q) => {
    const id = idOf(q);
    if (!id) return badRequest(t("Missing or invalid session ID"));
    const words = wordsOf(q);
    if (!words) return badRequest(t("Search words must not start with - or exceed 200 characters"));
    const ledger = o.ledger();
    if (!ledger.ready) return { status: 503, body: { error: t("Local copy of request records is not ready yet") } };
    if (!o.showText() || o.magpie.remote) return { status: 200, body: { id, hits: [] } };
    const terms = termsOf(words);
    try {
      if (talks && isTalkId(id)) return { status: 200, body: { id, hits: hitsIn(await talks.parts(id), terms) } };
      const turns = await turnsOf(ledger, id);
      const hits =
        q.get("src") === "recording"
          ? await hitsRecorded(id, turns, (q.get("agent") || "").trim(), terms)
          : await hitsListed(id, mostOf(turns.map((x) => x.agent)), words);
      return { status: 200, body: { id, hits } };
    } catch (e) {
      return { status: 502, body: { error: safeErrorMessage(e) } };
    }
  };

  let searched: { words: string; at: number; answer: Promise<SaidInRecords | null> } | null = null;
  const searchRecords = async (words: string): Promise<SaidInRecords | null> => {
    const ledger = o.ledger();
    const terms = termsOf(words);
    if (!ledger.ready || !o.showText() || o.magpie.remote || !terms.length) return null;
    const { recordings, settingsFile } = o.sources;
    const known = new Map<string, Promise<ReadonlyMap<string, string> | null>>();
    const subagentsOf = async (id: string) => {
      const turns = sessionTurns(ledger, id);
      if (!turns.some((x) => x.subagent)) return null;
      const { all, joined } = await joinedLines(index, id, turns, joins);
      return new Map(all.map((x, k) => [placeOf(x), joined[k]?.subagent ?? ""]));
    };
    const [said, talked] = await Promise.all([
      recordings && (await recordingOn(settingsFile))
        ? searchRecorded(index, terms, (id) => {
            const had = known.get(id) ?? subagentsOf(id);
            known.set(id, had);
            return had;
          })
        : null,
      talks?.search(terms),
    ]);
    if (!said && !talked?.size) return null;
    return { hits: new Map([...(talked ?? []), ...(said?.hits ?? [])]), more: said?.more ?? false };
  };
  const said: SessionReader["said"] = (words) => {
    if (searched?.words !== words || Date.now() - searched.at > SEARCH_MS)
      searched = { words, at: Date.now(), answer: searchRecords(words) };
    return searched.answer.catch(debugFallback("search the recordings", null));
  };

  const picture: SessionReader["picture"] = async (q) => {
    const id = idOf(q);
    const none = { status: 404, body: { error: "no such picture" } };
    const ledger = o.ledger();
    if (!id || !ledger.ready || !o.showText() || o.magpie.remote) return none;
    const named = q.get("name") || "";
    const name = isTalkId(id) ? (talks?.pictureIn(id, named) ?? "") : named;
    const listed = name.startsWith("f") ? await listedAs(id) : undefined;
    const url = await copies
      .read(id, name, await turnsOf(ledger, id), listed)
      .catch(debugFallback("read a picture", null));
    return url ? { status: 200, body: { url } } : none;
  };

  const questions: SessionReader["questions"] = async (q) => {
    const id = idOf(q);
    if (!id) return badRequest(t("Missing or invalid session ID"));
    const ledger = o.ledger();
    if (!ledger.ready) return { status: 503, body: { error: t("Local copy of request records is not ready yet") } };
    if (!o.showText()) return { status: 200, body: { id, ...questionsOf([], [], ledger.clock) } };
    if (isTalkId(id)) {
      // The archive tells when a request was made, but not which question of the conversation it was made for.
      const asked = heardIn((await talks?.said(id)) ?? []);
      return { status: 200, body: { id, ...questionsOf([], asked, ledger.clock) } };
    }
    const turns = await turnsOf(ledger, id);
    const asked = q.get("src") === "recording" ? await heardOf(id, turns) : await askedIn(id);
    return { status: 200, body: { id, ...questionsOf(asked.length ? turns : [], asked, ledger.clock) } };
  };

  const agents: SessionReader["agents"] = async (q) => {
    const id = idOf(q);
    if (!id) return badRequest(t("Missing or invalid session ID"));
    const ledger = o.ledger();
    if (!ledger.ready) return { status: 503, body: { error: t("Local copy of request records is not ready yet") } };
    const turns = await turnsOf(ledger, id);
    const of = agentsOf(turns);
    const s = o.showText() ? await listedAs(id, turns[0]?.time) : undefined;
    const tasks = s && (await readTasks(s.agent, s.file, new Set(of.agents.map((x) => x.id))));
    const launched = launchedBy(ledger, id);
    const { subagents: names } = ledger.titles;
    const agents = of.agents.map((x) => {
      const task = o.showText() ? names.get(x.id) : undefined;
      return { ...x, ...(task ? { task } : {}), ...tasks?.get(x.id) };
    });
    const naming = o.name?.({
      sessions: launched.filter((x) => !x.title).map((x) => x.id),
      subagents: agents.filter((x) => x.id && !x.task).map((x) => x.id),
    });
    return { status: 200, body: { id, ...of, agents, launched, ...(naming ? { naming } : {}) } };
  };

  const overview: SessionReader["overview"] = async (q) => {
    const id = idOf(q);
    if (!id) return badRequest(t("Missing or invalid session ID"));
    const ledger = o.ledger();
    if (!ledger.ready) return { status: 503, body: { error: t("Local copy of request records is not ready yet") } };
    return { status: 200, body: { id, ...overviewOf(await turnsOf(ledger, id)) } };
  };

  const mark: SessionReader["mark"] = async (q) => {
    const id = idOf(q);
    if (!id) return badRequest(t("Missing or invalid session ID"));
    const ledger = o.ledger();
    const turns = ledger.ready ? await turnsOf(ledger, id) : [];
    const archived = o.showText() && !o.magpie.remote && (await copies.hasLast(turns));
    const file = o.showText() ? o.sessions.kept().find((x) => x.id === id)?.file : "";
    const kept = file ? await fs.stat(file).catch(() => null) : null;
    return {
      status: 200,
      body: { mark: [turns.length, archived ? 1 : 0, kept?.size ?? 0, kept?.mtimeMs ?? 0].join(":") },
    };
  };

  const opened: SessionReader["opened"] = async (id) => {
    if (!o.showText() || o.magpie.remote) return "";
    const turns = sessionTurns(o.ledger(), id).filter((x) => !x.subagent);
    return (await copies.archived(id, turns))?.opened ?? "";
  };

  const { showText: showsText, chatTitle, sessions: local } = o;
  return Object.assign(read, {
    recorded: openRecorded,
    showsText,
    chatTitle,
    local,
    asked: readAsked,
    talks,
    questions,
    find,
    said,
    agents,
    overview,
    picture,
    mark,
    opened,
    exchange: createExchangeReader({
      ledger: o.ledger,
      magpie: o.magpie,
      listed: (id) => listedAs(id, sessionTurns(o.ledger(), id)[0]?.time),
      recorded: openRecorded,
    }),
  });
}

/**
 * Where the words of a find are on its page. magpie finds the first message of the user's or the model's that has every
 * word, else the first part of another kind that does, and starts the page a few parts before it. An older one (0.1.5550)
 * looks for the words as one phrase, in messages alone, and gives the first page for words it does not find.
 */
function foundIn(v: SessionText, find: string): Pick<SessionPage, "found" | "hit"> {
  if (v.missed) return { found: false };
  const terms = termsOf(find);
  const has = (p: SessionPart): boolean => p.kind !== "context" && says(p.text, terms);
  const hit = (v.parts.find((p) => p.kind === "text" && has(p)) ?? v.parts.find(has))?.at;
  if (hit !== undefined) return { found: true, hit };
  if (v.from <= 0) return { found: false };
  // Found where no part shows the words: in the rest of a message cut short, else where masking changed them.
  const at = (v.parts.find((p) => p.kind === "text" && p.cut) ?? v.parts[0])?.at;
  return { found: true, ...(at === undefined ? {} : { hit: at }) };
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
