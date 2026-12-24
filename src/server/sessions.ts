// One session's conversation for the requests view's session panel (format=session). It is read from the first
// source that has it:
// 1. magpie's CLI (`magpie sessions show`), over the transcript the agent keeps on this machine, when magpie is local;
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
  SessionSource,
} from "../shared/session.ts";
import type { Ledger } from "./ledger.ts";
import type { RawPart, RawRecord, ReadOptions } from "./recorded.ts";
import { RecordingIndex, recordingOn } from "./recordings.ts";
import { cliBefore, cliPart, cliRef, cliShow } from "./sessions/magpie.ts";
import {
  bytesOf,
  capPage,
  cutPart,
  FULL_CHARS,
  fitParts,
  MAX_ANSWER_BYTES,
  PAGE_CHARS,
  str,
} from "./sessions/parts.ts";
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
import { headOf, type LedgerTurn, mostOf, sent, sessionTurns } from "./sessions/turns.ts";
import { safeErrorMessage } from "./util.ts";

/** Requests of the timeline on one page. */
const TIMELINE_PAGE = 100;

/** Where the sources are. */
export interface SessionSources {
  /** magpie's CLI; "" when there is none. */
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
  sources: SessionSources;
}

type Answer = { status: number; body: SessionPage | SessionPartPage | { error: string; code?: string } };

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
  head: SessionHead;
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
};

const badRequest = (error: string, code = "bad_request"): Answer => ({ status: 400, body: { error, code } });

const CONTROL = /\p{Cc}/u;

/** A position of the query, written in digits only; null when absent, -1 when it is not one. */
function position(q: URLSearchParams, name: string): number | null {
  const v = q.get(name);
  if (v === null || v === "") return null;
  const n = /^\d+$/.test(v) ? Number(v) : -1;
  return Number.isSafeInteger(n) ? n : -1;
}

/**
 * Reads one session's conversation (format=session): `id`, and `src`, `agent` (a subagent's id, whose recorded
 * requests are read alone), `from`, `before`, `find` or `part`. Its `recorded` opens a session's recordings for the
 * AI's tool, sharing the index and the joins.
 */
export function createSessionReader(o: SessionReaderOptions): SessionReader {
  const index = new RecordingIndex(o.sources.recordings);
  const joins: JoinCache = new Map();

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

  const read = async (q: URLSearchParams): Promise<Answer> => {
    const id = (q.get("id") || "").trim();
    if (!id || id.length > 200 || CONTROL.test(id)) return badRequest(t("Missing or invalid session ID"));
    const ledger = o.ledger();
    if (!ledger.ready) return { status: 503, body: { error: t("Local copy of request records is not ready yet") } };
    const from = position(q, "from");
    const before = position(q, "before");
    if (from === -1 || before === -1) return badRequest(t("Invalid page position"));
    const find = (q.get("find") || "").trim();
    if (find.length > 200 || find.startsWith("-") || CONTROL.test(find))
      return badRequest(t("Search words must not start with - or exceed 200 characters"));
    const want = q.get("src") || "";
    const agent = (q.get("agent") || "").trim();
    if (agent.length > 200 || CONTROL.test(agent)) return badRequest(t("Missing or invalid session ID"));
    const turns = sessionTurns(ledger, id);
    if (!turns.length)
      return {
        status: 404,
        body: { error: t("This session is not in the local copy of request records."), code: "no_session" },
      };
    const head = headOf(turns, ledger.folders.get(id) || "");
    const local = !o.magpie.remote;
    const ref = cliRef(mostOf(turns.map((x) => x.agent)), id);
    const { bin, recordings, settingsFile } = o.sources;
    const base = (source: SessionSource) => ({
      id,
      source,
      head,
      canFind: source === "cli",
      ...(agent ? { agent } : {}),
    });

    const partRef = q.get("part");
    if (partRef !== null) {
      if (!o.showText()) return badRequest(t("Conversation content is turned off in the plugin settings."), "off");
      try {
        let parts: SessionPart[] | null = null;
        if (want === "cli" && local && bin && ref && !agent) parts = await cliPart(bin, ref, partRef);
        else if (want === "recording" && local && recordings)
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

    const timeline = (why?: NoTextReason): Answer => {
      const total = turns.length;
      const end = before !== null ? Math.min(before, total) : Math.min(total, (from ?? 0) + TIMELINE_PAGE);
      const start = before !== null ? Math.max(0, end - TIMELINE_PAGE) : Math.min(from ?? 0, total);
      const page: SessionPage = {
        ...base("timeline"),
        ...(why ? { why } : {}),
        parts: [],
        turns: turns.slice(start, end).map(sent),
        start,
        next: end < total ? end : null,
        total,
      };
      return { status: 200, body: capPage(page, before === null) };
    };

    if (!o.showText()) return timeline("off");
    if (want === "timeline") return timeline();
    if (!local) return timeline("remote");
    const subagent = turns.every((x) => x.subagent);
    let why: NoTextReason = bin && ref ? "none" : "unread";

    // The recordings are read while the CLI runs, and used only when the CLI has no transcript: magpie on a
    // server keeps none of its users' transcripts, and the CLI takes a moment to say so. A subagent's own requests
    // are read only from the recordings.
    const recorded =
      want === "" || want === "recording"
        ? readRecorded(index, joins, settingsFile, id, turns, agent, from ?? 0, before)
        : Promise.resolve(null);
    if ((want === "" || want === "cli") && bin && ref && !agent) {
      const r =
        before !== null
          ? await cliBefore(bin, ref, before)
          : await cliShow(bin, ref, { from: from ?? 0, find, maxChars: PAGE_CHARS });
      if (r.ok) {
        const v = r.value;
        // magpie's CLI finds the words as one phrase, in any case, in the user's and the model's messages only (not
        // in thinking, tool calls or their results). It starts a found page a few parts before a place they are, not
        // always the first, and answers words it does not find with the first page; only a found page starts after
        // the first part.
        const words = find.toLowerCase();
        let hit = find ? v.parts.find((p) => p.kind === "text" && p.text.toLowerCase().includes(words))?.at : undefined;
        const found = find ? hit !== undefined || v.from > 0 : undefined;
        // Found where no part shows the words: past where a message is cut, or where masking changed them. The first
        // message cut short is marked, else the page's first part.
        let hitCut = false;
        if (found && hit === undefined) {
          const cut = v.parts.find((p) => p.kind === "text" && p.cut);
          hit = (cut ?? v.parts[0])?.at;
          hitCut = cut !== undefined;
        }
        const page: SessionPage = {
          ...base("cli"),
          head: { ...head, title: v.title, folder: head.folder || v.cwd },
          parts: v.parts,
          turns: [],
          start: v.parts.length ? v.parts[0].at : v.from,
          next: v.next,
          ...(found !== undefined ? { found } : {}),
          ...(hit !== undefined ? { hit } : {}),
          ...(hitCut ? { hitCut } : {}),
        };
        return { status: 200, body: capPage(page, before === null) };
      }
      if (want === "cli") return { status: 502, body: { error: r.error || t("Failed to read the session") } };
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

  return Object.assign(read, { recorded: openRecorded, showsText: o.showText });
}
