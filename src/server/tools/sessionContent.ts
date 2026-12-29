// read_session_content: the AI assistant's reader of magpie's recordings of a session's gateway conversation, and the
// evidence the plugin finds without sending any text to a model: a session's content refusals and refusal stop
// reasons, and the sessions that ran on an account before it was suspended. The recordings are read through the
// session panel's reader (sessions.ts), so its setting, index, joins, masking and cuts apply; this module decides how
// much of them one answer holds, as a long coding session would otherwise fill the model's context.
import { type AccountNames, accountForAi } from "../../shared/accountNames.ts";
import { CAUSES } from "../../shared/causes.ts";
import { HOUR } from "../../shared/constants.ts";
import { filterValueOf } from "../../shared/filters.ts";
import { msg, t } from "../../shared/i18n.ts";
import type { SessionPart } from "../../shared/session.ts";
import type { Ledger, RowTable } from "../ledger.ts";
import { currentNames } from "../lookup.ts";
import type { RawPart, RawRecord } from "../recorded.ts";
import { MASK_MARGIN, PART_CHARS } from "../sessions/parts.ts";
import { type LedgerTurn, sessionTurns } from "../sessions/turns.ts";
import type { RecordedSession, RecordedWhy } from "../sessions.ts";
import { DIMENSIONS, isFailed, isProbe, isRejected, isRequest, select } from "../stats.ts";
import { type DayClock, localStamp, safeErrorMessage } from "../util.ts";
import { classify } from "../views/attention.ts";
import { HISTORY_CHARS } from "./fit.ts";
import { toolAccountRefs } from "./read.ts";
import type { ReadToolSpec, ToolArgs, ToolContext, ToolError } from "./types.ts";
import { toolSchema } from "./types.ts";

/**
 * Characters and bytes of an answer's JSON. A tool result's JSON is shortened past HISTORY_CHARS (fit.ts), and the
 * times in an answer grow by a character each when they are written for the model, so an answer stays well below that.
 */
export const ANSWER_CHARS = 20_000;
export const ANSWER_BYTES = 48_000;
/** Characters and bytes an answer keeps for what it holds besides its entries: the session, `next` and the note. */
const HEAD_CHARS = 2500;
/** Characters of one text the user wrote in mode user_text, and of one part in mode page. */
export const USER_TEXT_CHARS = 1500;
export const PAGE_PART_CHARS = 2000;
/** Characters shown on each side of a hit of mode find. */
export const PASSAGE_CHARS = 150;
/** Hits one answer of mode find holds, and hits of one part. */
export const MAX_HITS = 24;
const PART_HITS = 3;
/** Recorded requests one answer reads at most, and bytes of their lines, however little they hold. */
export const SCAN_REQUESTS = 300;
const SCAN_BYTES = 48 << 20;
/** Characters of a part mode find searches; a line up to recorded.ts PARSE_BYTES is read whole. */
const FIND_CHARS = 4 << 20;
/** Recorded requests whose stop reasons mode signals reads, and how many at a time. */
const STOP_REQUESTS = 5000;
const STOP_BATCH = 32;
/** Entries of each list of modes signals and suspension, before an answer too large halves the longest. */
const LIST_ITEMS = 20;
const WINDOW_SESSIONS = 25;
const TOP_USERS = 10;
/** Characters of an error message in a list. */
const LIST_MESSAGE_CHARS = 200;
/** Hours before a suspension that mode suspension looks at by default, and at most. */
export const WINDOW_HOURS = 72;
const MAX_WINDOW_HOURS = 720;
/** Requests a note of mode find names at most. */
const NOTED_REQUESTS = 20;
/**
 * Bytes of texts kept by one read of a line too long to parse whole (recorded.ts PARSE_BYTES), and the reads of one
 * request that read on from its first part left unread. Each text is kept only up to what an answer shows of it, so a
 * read keeps the start of hundreds of parts.
 */
export const READ_ON_BYTES = 1 << 20;
export const READ_ON_READS = 4;

/**
 * Stop reasons with which providers say the model refused or a safety filter stopped it: Anthropic's, OpenAI's and
 * Gemini's, compared in lower case.
 */
const REFUSAL_STOPS: ReadonlySet<string> = new Set([
  "refusal",
  "content_filter",
  "safety",
  "recitation",
  "blocklist",
  "prohibited_content",
  "spii",
  "image_safety",
]);
export const isRefusalStop = (stop: string): boolean => REFUSAL_STOPS.has(stop.toLowerCase());

const MODES = ["suspension", "signals", "user_text", "find", "page"] as const;
type Mode = (typeof MODES)[number];

/** Why the recordings cannot be read. */
const UNREADABLE: Record<RecordedWhy, string> = {
  not_ready: msg("Local copy of request records is not ready yet"),
  off: msg("Conversation content is turned off in the plugin settings."),
  remote: msg("magpie runs on another computer, so its recorded conversations cannot be read here."),
  not_recording: msg("magpie does not record gateway conversations: its setting gatewayConversations is off."),
  no_session: msg("This session is not in the local copy of request records."),
  none: msg("magpie has no recording of this session."),
  unread: msg("Failed to read the session"),
};

function text(v: unknown): string {
  if (typeof v === "string") return v.trim();
  return typeof v === "number" ? String(v) : "";
}

const CONTROL = /\p{Cc}/u;

/** A position argument: a whole number from 0, given as a number or in digits; null when it is not one. */
function positionOf(v: unknown): number | null {
  if (v === undefined || v === null || v === "") return 0;
  let n = -1;
  if (typeof v === "number") n = v;
  else if (/^\d{1,15}$/.test(text(v))) n = Number(text(v));
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

/* ------------------------------ Answer size ------------------------------ */

interface Size {
  chars: number;
  bytes: number;
}

function sizeOf(v: unknown): Size {
  const s = JSON.stringify(v) ?? "";
  return { chars: s.length, bytes: Buffer.byteLength(s) };
}

/** What an answer has used of ANSWER_CHARS and ANSWER_BYTES, its head counted as HEAD_CHARS of each. */
class Budget {
  used: Size = { chars: HEAD_CHARS, bytes: HEAD_CHARS };

  /** Whether `v` fits beside what has been taken. */
  fits(v: unknown): boolean {
    const n = sizeOf(v);
    return this.used.chars + n.chars + 1 <= ANSWER_CHARS && this.used.bytes + n.bytes + 1 <= ANSWER_BYTES;
  }

  take(v: unknown): void {
    const n = sizeOf(v);
    this.used = { chars: this.used.chars + n.chars + 1, bytes: this.used.bytes + n.bytes + 1 };
  }
}

/** As many of `items` as fit in `budget` as `head`'s list `key`, at least one. */
function firstFitting<T>(budget: Budget, head: object, key: string, items: T[]): T[] {
  const kept: T[] = [];
  for (const x of items) {
    if (kept.length && !budget.fits({ ...head, [key]: [...kept, x] })) break;
    kept.push(x);
  }
  return kept;
}

/**
 * Halves the longest of the lists `keys` of `out`, noting how many entries each left out as `<key>LeftOut`, until
 * `out` fits an answer.
 */
function fitLists(out: Record<string, unknown>, keys: readonly string[]): void {
  for (;;) {
    const n = sizeOf(out);
    if (n.chars <= ANSWER_CHARS - HEAD_CHARS && n.bytes <= ANSWER_BYTES - HEAD_CHARS) return;
    const longest = keys
      .filter((k) => Array.isArray(out[k]) && (out[k] as unknown[]).length > 1)
      .sort((a, b) => sizeOf(out[b]).chars - sizeOf(out[a]).chars)[0];
    if (!longest) return;
    const list = out[longest] as unknown[];
    const kept = list.slice(0, Math.ceil(list.length / 2));
    out[`${longest}LeftOut`] = Number(out[`${longest}LeftOut`] || 0) + list.length - kept.length;
    out[longest] = kept;
  }
}

/* ------------------------------ Results ------------------------------ */

/** A recorded request as an answer names it. */
interface RequestHead {
  request: number;
  t: string;
  model: string;
  account?: string;
  status?: number;
  noLedgerRow?: true;
  rowUncertain?: true;
  subagent?: string;
  stop?: string;
  refusalStop?: true;
  failure?: string;
  message?: string;
}

interface SessionBrief {
  id: string;
  agent: string;
  recordedRequests: number;
  ledgerRequests: number;
  first: string;
  last: string;
}

interface UserText {
  ref?: string;
  text: string;
  cut?: number;
}

interface UserTextResult {
  mode: "user_text";
  session: SessionBrief;
  from: number;
  /** The ref the answer started at, within request `from`. */
  part?: string;
  next: number | null;
  /** Where the last request of the answer goes on, when the answer stops within it. */
  nextPart?: string;
  entries: (RequestHead & { user?: UserText[] })[];
  stopReasonsRead: Record<string, number>;
  note?: string;
}

interface Hit {
  ref?: string;
  role: string;
  kind: string;
  name?: string;
  passage: string;
}

interface FindResult {
  mode: "find";
  session: SessionBrief;
  words: string;
  from: number;
  next: number | null;
  hits: number;
  entries: (RequestHead & { hits: Hit[]; moreHits?: number })[];
  note: string;
}

interface ShownPart {
  ref?: string;
  role: string;
  kind: string;
  name?: string;
  text: string;
  cut?: number;
  neverRecorded?: number;
}

interface PageResult {
  mode: "page";
  session: SessionBrief;
  from?: number;
  next?: number | null;
  /** Where the last request of the answer goes on, when the answer stops within it. */
  nextPart?: string;
  entries?: (RequestHead & { parts: ShownPart[]; partsNotRead?: number })[];
  part?: RequestHead & ShownPart;
  note?: string;
}

interface SignalsResult {
  mode: "signals";
  session: { id: string; requests: number; [k: string]: unknown };
  contentRefusalCount: number;
  refusalStopCount: number;
  [k: string]: unknown;
}

interface SuspensionResult {
  mode: "suspension";
  account?: string;
  sessionCount?: number;
  suspendedAccountCount?: number;
  [k: string]: unknown;
}

type Result = UserTextResult | FindResult | PageResult | SignalsResult | SuspensionResult;

/* ------------------------------ Recorded requests ------------------------------ */

interface Reading {
  id: string;
  rs: RecordedSession;
  names: AccountNames;
  clock: DayClock;
}

function brief({ id, rs }: Reading): SessionBrief {
  return {
    id,
    agent: rs.head.agent,
    recordedRequests: rs.requests.length,
    ledgerRequests: rs.head.calls,
    first: rs.head.first,
    last: rs.head.last,
  };
}

/** Request `k` with its ledger row's time, model, account, status, stop reason and failure. */
function requestHead({ rs, names, clock }: Reading, k: number, recordedStop = ""): RequestHead {
  const r = rs.requests[k];
  const x = r.turn;
  const stop = recordedStop || x?.stop || "";
  return {
    request: k,
    t: x ? x.t : localStamp(r.time, clock),
    model: x?.model || x?.requested || r.model,
    ...(x
      ? { account: accountForAi(names, x.accountId, x.account), status: x.status }
      : { noLedgerRow: true as const }),
    ...(r.uncertain ? { rowUncertain: true as const } : {}),
    ...(x?.subagent ? { subagent: x.subagent } : {}),
    ...(stop ? { stop } : {}),
    ...(isRefusalStop(stop) ? { refusalStop: true as const } : {}),
    ...(x?.cause ? { failure: CAUSES[x.cause].label, message: x.error.slice(0, LIST_MESSAGE_CHARS) } : {}),
  };
}

/** The session's recordings, or why they cannot be read. */
async function openRecorded(ctx: ToolContext, id: string): Promise<RecordedSession | { why: RecordedWhy } | ToolError> {
  if (!ctx.sessions) return { error: t("Recorded conversations cannot be read here.") };
  const r = await ctx.sessions.recorded(id);
  if (!("why" in r)) return r;
  return r.error ? { error: `${t(UNREADABLE[r.why])} ${r.error}` } : { why: r.why };
}

/** Whether the scan of an answer has read as many requests or bytes as it may. */
class Scan {
  requests = 0;
  bytes = 0;
  full(): boolean {
    return this.requests >= SCAN_REQUESTS || this.bytes >= SCAN_BYTES;
  }
  /** Notes a read of `bytes`; a request read on counts its bytes again but not itself. */
  note(bytes: number, requests = 1): void {
    this.requests += requests;
    this.bytes += bytes;
  }
}

/** A part's ref `<request>.<part>`, with `-` after it for the parts from that one on; null when it is not one. */
function refOf(ref: string): { k: number; i: number; on: boolean } | null {
  const m = /^(\d{1,9})\.(\d{1,6})(-?)$/.exec(ref);
  return m ? { k: Number(m[1]), i: Number(m[2]), on: m[3] === "-" } : null;
}

/**
 * Request `k` from its part `from` on, each text read up to `keepChars`. A line too long to parse whole keeps
 * READ_ON_BYTES of texts a read, so it is read on from its first part left unread, READ_ON_READS times at most; the
 * record's `unread` then names where reading stopped.
 */
async function readOn(
  rs: RecordedSession,
  k: number,
  from: number,
  keepChars: number,
  scan: Scan,
): Promise<RawRecord | null> {
  const o = { from, keepChars, keepBytes: READ_ON_BYTES };
  const bytes = rs.requests[k].bytes;
  let rec = await rs.read(k, o);
  scan.note(bytes);
  for (let n = 1; rec?.unread && n < READ_ON_READS; n++) {
    const more = await rs.read(k, { ...o, from: rec.unread.index });
    scan.note(bytes, 0);
    if (!more) break;
    rec = { ...rec, parts: [...rec.parts, ...more.parts], unread: more.unread };
  }
  return rec;
}

/**
 * What the user or the calling client wrote, request by request from `from`, the first request from its part
 * `fromPart`, as much as one answer holds. An answer that stops within a request gives `nextPart`, where it goes on.
 */
async function userText(c: Reading, from: number, fromPart = 0): Promise<UserTextResult> {
  const { rs } = c;
  const total = rs.requests.length;
  const entries: UserTextResult["entries"] = [];
  const stops: Record<string, number> = {};
  const budget = new Budget();
  const scan = new Scan();
  let skipped = 0;
  let cutTexts = 0;
  let nextPart = "";
  let k = from;
  for (; k < total && !scan.full(); k++) {
    const start = k === from ? fromPart : 0;
    const rec = await readOn(rs, k, start, USER_TEXT_CHARS + MASK_MARGIN, scan);
    const user: UserText[] = rs
      .parts(rec, k, { from: start, limit: USER_TEXT_CHARS, skip: await rs.replayed(k, rec) })
      .filter((p) => p.role === "user" && p.kind === "text")
      .map((p) => ({ ...(p.ref ? { ref: p.ref } : {}), text: p.text, ...(p.cut ? { cut: p.cut } : {}) }));
    const head = requestHead(c, k, rec?.stop);
    if (head.stop) stops[head.stop] = (stops[head.stop] || 0) + 1;
    // Parts of a line too long to read in full that were left unread, which may hold more of what the user wrote.
    let rest = rec?.unread ? `${k}.${rec.unread.index}-` : "";
    if (!user.length && !head.refusalStop && !head.failure && !rest) {
      skipped++;
      continue;
    }
    let entry: RequestHead & { user?: UserText[] } = { ...head, ...(user.length ? { user } : {}) };
    if (!budget.fits(entry)) {
      if (entries.length) break;
      // One request holding more than an answer: its first texts; nextPart reads on from the first left out.
      const kept = firstFitting(budget, head, "user", user);
      if (kept.length < user.length) rest = `${user[kept.length].ref}-`;
      entry = { ...head, user: kept };
    }
    entries.push(entry);
    budget.take(entry);
    cutTexts += (entry.user || []).filter((x) => x.cut).length;
    if (rest) {
      nextPart = rest;
      k++;
      break;
    }
  }
  const next = k < total ? k : null;
  const notes = [
    next !== null
      ? `Read recorded requests ${from} to ${k - 1} of ${total}; call again with from=${next} for the requests after them.`
      : "",
    nextPart
      ? `Request ${k - 1} goes on past this answer: call user_text with part=${nextPart} to read its user text from there.`
      : "",
    skipped ? `${skipped} requests with no user text, refusal or failure are left out.` : "",
    cutTexts
      ? `${cutTexts} texts are cut at ${USER_TEXT_CHARS} characters; mode page with part=<ref> reads one up to ${PART_CHARS}.`
      : "",
  ].filter(Boolean);
  return {
    mode: "user_text",
    session: brief(c),
    from,
    ...(fromPart ? { part: `${from}.${fromPart}-` } : {}),
    next,
    ...(nextPart ? { nextPart } : {}),
    entries,
    stopReasonsRead: stops,
    ...(notes.length ? { note: notes.join(" ") } : {}),
  };
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Up to PASSAGE_CHARS on each side of a hit, with an ellipsis where the text goes on. */
function passageOf(s: string, at: number, length: number): string {
  const a = Math.max(0, at - PASSAGE_CHARS);
  const b = Math.min(s.length, at + length + PASSAGE_CHARS);
  return `${a > 0 ? "…" : ""}${s.slice(a, b)}${b < s.length ? "…" : ""}`;
}

/**
 * Short passages around the places `words` occur, as one phrase in any case, in any part of the requests from `from`.
 * What is sent again with every request is searched once.
 */
async function find(c: Reading, words: string, from: number): Promise<FindResult> {
  const { rs } = c;
  const total = rs.requests.length;
  const re = new RegExp(escapeRegExp(words), "giu");
  const lastContext = new Map<string, string>();
  const seenBefore = (raw: RawPart): boolean => {
    if (raw.kind !== "context") return false;
    if (lastContext.get(raw.name) === raw.text) return true;
    lastContext.set(raw.name, raw.text);
    return false;
  };
  if (from > 0 && from <= total) for (const p of (await rs.read(from - 1))?.parts || []) seenBefore(p);
  const entries: FindResult["entries"] = [];
  const budget = new Budget();
  const scan = new Scan();
  let hits = 0;
  // Requests on lines too long to read whole, of whose parts only the start is searched.
  const partly: number[] = [];
  let k = Math.min(from, total);
  for (; k < total && !scan.full(); k++) {
    const rec = await rs.read(k);
    scan.note(rs.requests[k].bytes);
    if (rec?.streamed) partly.push(k);
    const found: Hit[] = [];
    let more = 0;
    const replayed = await rs.replayed(k, rec);
    for (const p of rs.parts(rec, k, { limit: FIND_CHARS, skip: (raw) => replayed(raw) || seenBefore(raw) })) {
      re.lastIndex = 0;
      let n = 0;
      for (let m = re.exec(p.text); m; m = re.exec(p.text)) {
        if (n++ >= PART_HITS) {
          more++;
          continue;
        }
        found.push({
          ...(p.ref ? { ref: p.ref } : {}),
          role: p.role,
          kind: p.kind,
          ...(p.name ? { name: p.name } : {}),
          passage: passageOf(p.text, m.index, m[0].length),
        });
      }
    }
    if (!found.length) continue;
    const head = requestHead(c, k, rec?.stop);
    let entry: FindResult["entries"][number] = { ...head, hits: found };
    let alone = false;
    if (hits + found.length > MAX_HITS || !budget.fits(entry)) {
      if (entries.length) break;
      // One request with more hits than an answer holds: its first ones.
      const kept = firstFitting(budget, head, "hits", found.slice(0, MAX_HITS));
      more += found.length - kept.length;
      entry = { ...head, hits: kept };
      alone = true;
    }
    if (more) entry.moreHits = more;
    entries.push(entry);
    hits += entry.hits.length;
    budget.take(entry);
    if (alone) {
      k++;
      break;
    }
  }
  const next = k < total ? k : null;
  const notes = [
    next !== null
      ? `Searched recorded requests ${from} to ${k - 1} of ${total}; call again with from=${next} to search on.`
      : `Searched recorded requests ${from} to ${total - 1}, the last.`,
    entries.some((e) => e.moreHits)
      ? "moreHits counts further places in a request that are not shown; mode page reads the request."
      : "",
    partly.length
      ? `Requests ${partly.slice(0, NOTED_REQUESTS).join(", ")} are too long to read whole: only the first ${PART_CHARS} characters of each part read were searched, and the last parts of such a line may not have been read.`
      : "",
  ].filter(Boolean);
  return { mode: "find", session: brief(c), words, from, next, hits, entries, note: notes.join(" ") };
}

/** A part as mode page shows it, cut to PAGE_PART_CHARS. */
function shownOf(part: SessionPart): ShownPart {
  const body = part.text.slice(0, PAGE_PART_CHARS);
  const cut = (part.cut || 0) + part.text.length - body.length;
  return {
    ...(part.ref ? { ref: part.ref } : {}),
    role: part.role,
    kind: part.kind,
    ...(part.name ? { name: part.name } : {}),
    text: body,
    ...(cut > 0 ? { cut } : {}),
    ...(part.gone ? { neverRecorded: part.gone } : {}),
  };
}

const CUT_PARTS_NOTE = (n: number): string =>
  n ? `${n} parts are cut at ${PAGE_PART_CHARS} characters; part=<ref> reads one up to ${PART_CHARS}.` : "";

/**
 * The recorded conversation from request `from`, each part cut to PAGE_PART_CHARS, as much as one answer holds. An
 * answer that stops within a request, as one too large for it or a line too long to read in full does, ends with that
 * request and gives `nextPart`, where it goes on.
 */
async function page(c: Reading, from: number): Promise<PageResult> {
  const { rs } = c;
  const total = rs.requests.length;
  const p = await rs.page(from);
  const byRequest = new Map<number, typeof p.parts>();
  for (const part of p.parts) {
    if (part.kind === "subagent") continue;
    const list = byRequest.get(part.at);
    if (list) list.push(part);
    else byRequest.set(part.at, [part]);
  }
  const entries: NonNullable<PageResult["entries"]> = [];
  const budget = new Budget();
  let next = p.next;
  let nextPart = "";
  let leftOut = "";
  let notReadAfter = 0;
  let cutParts = 0;
  for (let k = p.start; k < (p.next ?? total); k++) {
    const shown: ShownPart[] = [];
    let notRead = 0;
    let rest = "";
    for (const part of byRequest.get(k) || []) {
      // The parts of a line too long to read in full that were left unread; its ref reads on from the first.
      if (part.kind === "more") {
        notRead += part.hidden || 0;
        rest ||= part.ref || "";
      } else shown.push(shownOf(part));
    }
    const head = { ...requestHead(c, k, await rs.stop(k)), ...(notRead ? { partsNotRead: notRead } : {}) };
    let entry = { ...head, parts: shown };
    if (!budget.fits(entry)) {
      if (entries.length) {
        next = k;
        break;
      }
      // One request holding more than an answer: its first parts; nextPart reads on from the first left out.
      const kept = firstFitting(budget, head, "parts", shown);
      if (kept.length < shown.length) {
        const first = shown[kept.length].ref;
        leftOut = `${shown.length - kept.length} more parts than fit, ${first}–${shown[shown.length - 1].ref}`;
        rest = `${first}-`;
        notReadAfter = notRead;
      }
      entry = { ...head, parts: kept };
    }
    entries.push(entry);
    budget.take(entry);
    cutParts += entry.parts.filter((x) => x.cut).length;
    if (rest) {
      nextPart = rest;
      next = k + 1 < total ? k + 1 : null;
      break;
    }
  }
  const last = next === null ? total - 1 : next - 1;
  const stopped = nextPart ? Number(nextPart.slice(0, nextPart.indexOf("."))) : -1;
  const notes = [
    next !== null
      ? `Read recorded requests ${p.start} to ${last} of ${total}; call again with from=${next} for the requests after them.`
      : "",
    leftOut
      ? `Request ${stopped} holds ${leftOut}${notReadAfter ? `, and ${notReadAfter} parts after them that were not read` : ""}.`
      : "",
    nextPart && !leftOut
      ? `partsNotRead counts the parts of request ${stopped}, a line too long to read in full, that were not read.`
      : "",
    nextPart ? `Call page with part=${nextPart} to read request ${stopped} on from there.` : "",
    "A system context sent again unchanged is shown once.",
    CUT_PARTS_NOTE(cutParts),
  ].filter(Boolean);
  return {
    mode: "page",
    session: brief(c),
    from: p.start,
    next,
    ...(nextPart ? { nextPart } : {}),
    entries,
    note: notes.join(" "),
  };
}

/**
 * The parts of request `k` from its part `i` on (`part=<k>.<i>-`), each cut to PAGE_PART_CHARS, as many as one answer
 * holds, read on past what one read of a line too long to parse whole keeps; `nextPart` reads on from where it stops.
 */
async function partsFrom(c: Reading, k: number, i: number): Promise<PageResult | ToolError> {
  const total = c.rs.requests.length;
  const rec = await readOn(c.rs, k, i, PAGE_PART_CHARS + MASK_MARGIN, new Scan());
  const shown = c.rs
    .parts(rec, k, { from: i, limit: PAGE_PART_CHARS })
    .filter((p) => p.kind !== "more")
    .map(shownOf);
  let nextPart = rec?.unread ? `${k}.${rec.unread.index}-` : "";
  if (!shown.length && !nextPart) return { error: t("This part could not be read again.") };
  const head = requestHead(c, k, rec?.stop);
  const kept = firstFitting(new Budget(), head, "parts", shown);
  if (kept.length < shown.length) nextPart = `${shown[kept.length].ref}-`;
  const next = k + 1 < total ? k + 1 : null;
  const notes = [
    `Parts of request ${k} from part ${i} on.`,
    nextPart ? `Call again with part=${nextPart} for the rest of request ${k}.` : `That is the end of request ${k}.`,
    next !== null ? `from=${next} reads the requests after it.` : "",
    CUT_PARTS_NOTE(kept.filter((x) => x.cut).length),
  ].filter(Boolean);
  return {
    mode: "page",
    session: brief(c),
    from: k,
    next,
    ...(nextPart ? { nextPart } : {}),
    entries: [{ ...head, parts: kept }],
    note: notes.join(" "),
  };
}

/** One part, `<request>.<part>`, up to PART_CHARS, less where its JSON would not fit an answer. */
async function onePart(c: Reading, k: number, index: number): Promise<PageResult | ToolError> {
  const ref = `${k}.${index}`;
  const rec = await c.rs.read(k, { only: index, keepChars: PART_CHARS + MASK_MARGIN });
  const p = c.rs.parts(rec, k, { from: index, to: index + 1, limit: PART_CHARS })[0];
  if (!p) return { error: t("This part could not be read again.") };
  const head = requestHead(c, k, rec?.stop);
  const partOf = (chars: number): RequestHead & ShownPart => {
    const body = p.text.slice(0, chars);
    const cut = (p.cut || 0) + p.text.length - body.length;
    return {
      ...head,
      ref,
      role: p.role,
      kind: p.kind,
      ...(p.name ? { name: p.name } : {}),
      text: body,
      ...(cut > 0 ? { cut } : {}),
      ...(p.gone ? { neverRecorded: p.gone } : {}),
    };
  };
  let part = partOf(PART_CHARS);
  for (let chars = PART_CHARS; !new Budget().fits(part) && chars > 250; chars = Math.floor(chars * 0.75))
    part = partOf(chars);
  return {
    mode: "page",
    session: brief(c),
    part,
    ...(part.cut ? { note: `The part is cut at ${part.text.length} characters; ${part.cut} more are not shown.` } : {}),
  };
}

/* ------------------------------ Signals ------------------------------ */

/** A ledger request of the session as a signal lists it. */
function turnItem(x: LedgerTurn, names: AccountNames, recorded: number | undefined) {
  return {
    t: x.t,
    model: x.model || x.requested,
    account: accountForAi(names, x.accountId, x.account),
    status: x.status,
    ...(x.handedOn ? { handedOn: true } : {}),
    ...(x.stop ? { stop: x.stop } : {}),
    ...(x.error ? { message: x.error.slice(0, LIST_MESSAGE_CHARS) } : {}),
    ...(recorded !== undefined ? { recordedRequest: recorded } : {}),
  };
}

/** Values and how often each occurs, the most frequent first. */
function counted(values: string[], max = TOP_USERS): { name: string; requests: number }[] {
  const n = new Map<string, number>();
  for (const v of values) if (v) n.set(v, (n.get(v) || 0) + 1);
  return [...n]
    .sort((a, b) => b[1] - a[1])
    .slice(0, max)
    .map(([name, requests]) => ({ name, requests }));
}

/**
 * The session's evidence without its text: its requests refused for their content, its "Account suspended" answers,
 * its stop reasons, and the refusal stop reasons its recording notes.
 */
async function signals(ctx: ToolContext, id: string, names: AccountNames): Promise<SignalsResult | ToolError> {
  const turns = sessionTurns(ctx.ledger, id);
  if (!turns.length) return { error: t(UNREADABLE.no_session) };
  const opened = await openRecorded(ctx, id);
  let rs: RecordedSession | null = null;
  let unavailable = "";
  if ("error" in opened) unavailable = opened.error;
  else if ("why" in opened) unavailable = UNREADABLE[opened.why];
  else rs = opened;
  try {
    const recordedOf = new Map<number, number>();
    rs?.requests.forEach((r, k) => {
      if (r.turn) recordedOf.set(r.turn.at, k);
    });
    const item = (x: LedgerTurn) => turnItem(x, names, recordedOf.get(x.at));
    const refused = turns.filter((x) => x.cause === "refused");
    const suspended = turns.filter((x) => x.cause === "blocked");
    const refusalStops = turns.filter((x) => isRefusalStop(x.stop));
    const causes = new Map<string, { requests: number; triesHandedOn: number }>();
    for (const x of turns) {
      if (!x.cause) continue;
      const label = CAUSES[x.cause].label;
      const c = causes.get(label) || { requests: 0, triesHandedOn: 0 };
      if (x.handedOn) c.triesHandedOn++;
      else c.requests++;
      causes.set(label, c);
    }
    const stops: Record<string, number> = {};
    for (const x of turns) if (x.stop) stops[x.stop] = (stops[x.stop] || 0) + 1;

    let recording: Record<string, unknown> = { unavailable };
    const recorded: { request: number; t: string; model: string; stop: string }[] = [];
    // Refusal stops the recording notes for a request whose ledger row does not.
    let recordedOnly = 0;
    if (rs) {
      const n = Math.min(rs.requests.length, STOP_REQUESTS);
      let noted = 0;
      for (let k = 0; k < n; k += STOP_BATCH) {
        const batch = await Promise.all(
          Array.from({ length: Math.min(STOP_BATCH, n - k) }, (_, j) => (rs as RecordedSession).stop(k + j)),
        );
        batch.forEach((stop, j) => {
          if (stop) noted++;
          if (!isRefusalStop(stop)) return;
          const r = (rs as RecordedSession).requests[k + j];
          if (!r.turn || !isRefusalStop(r.turn.stop)) recordedOnly++;
          recorded.push({
            request: k + j,
            t: r.turn ? r.turn.t : localStamp(r.time, ctx.ledger.clock),
            model: r.turn?.model || r.model,
            stop,
          });
        });
      }
      recording = { requests: rs.requests.length, stopReasonsChecked: n, stopReasonsNoted: noted };
    }
    const out: SignalsResult = {
      mode: "signals",
      session: {
        id,
        requests: turns.filter((x) => !x.handedOn && x.kind !== "rejected").length,
        first: turns[0].t,
        last: turns[turns.length - 1].t,
        keys: counted(turns.map((x) => x.keyName)),
        agents: counted(turns.map((x) => x.agentName || x.agent)),
        models: counted(turns.map((x) => x.model || x.requested)),
        accounts: counted(turns.map((x) => accountForAi(names, x.accountId, x.account))),
      },
      failuresByCause: [...causes].map(([cause, c]) => ({ cause, ...c })),
      contentRefusalCount: refused.length,
      contentRefusals: refused.slice(0, LIST_ITEMS).map(item),
      accountSuspendedCount: suspended.length,
      accountSuspended: suspended.slice(0, LIST_ITEMS).map(item),
      stopReasons: stops,
      refusalStopCount: refusalStops.length + recordedOnly,
      refusalStops: refusalStops.slice(0, LIST_ITEMS).map(item),
      recordedRefusalStops: recorded.slice(0, LIST_ITEMS),
      recording,
      note: `Content refusals are requests the provider's safety filter refused (cause "${CAUSES.refused.label}"). Requests that failed as "${CAUSES.badRequest.label}", such as a prompt too long for the model's context or an image it could not read, are not content signals: they count only in failuresByCause. refusalStops are from the ledger, recordedRefusalStops from the recording. recordedRequest is the request mode page and find read from.`,
    };
    for (const [key, n] of [
      ["contentRefusals", refused.length],
      ["accountSuspended", suspended.length],
      ["refusalStops", refusalStops.length],
      ["recordedRefusalStops", recorded.length],
    ] as const)
      if (n > LIST_ITEMS) out[`${key}LeftOut`] = n - LIST_ITEMS;
    fitLists(out, ["contentRefusals", "accountSuspended", "refusalStops", "recordedRefusalStops"]);
    return out;
  } finally {
    await rs?.close();
  }
}

/* ------------------------------ Suspension ------------------------------ */

/** A run of "Account suspended" failures of an account, ended by an answered try. */
interface Run {
  start: number;
  last: number;
  failed: number;
  rescued: number;
  open: boolean;
}

interface Suspended {
  id: string;
  raw: string;
  provider: string;
  runs: Run[];
}

/** Every account's runs of "Account suspended" failures in the ledger, oldest first. */
function suspendedAccounts(tb: RowTable): Map<string, Suspended> {
  const out = new Map<string, Suspended>();
  let open = 0;
  for (let i = 0; i < tb.n; i++) {
    if (isProbe(tb, i) || isRejected(tb, i) || tb.canceled[i]) continue;
    // A rolled-up entry stands for answered rows: failures stay rows (ledger/rollup.ts rowLevel).
    const failed = tb.entry[i] === 0 && isFailed(tb, i);
    if (!failed && !open) continue;
    const blocked = failed && classify(tb, i) === "blocked";
    if (failed && !blocked) continue;
    const id = DIMENSIONS.account.id(tb, i);
    if (!id) continue;
    let s = out.get(id);
    const last = s?.runs[s.runs.length - 1];
    if (!blocked) {
      if (last?.open) {
        last.open = false;
        open--;
      }
      continue;
    }
    if (!s) {
      s = { id, raw: DIMENSIONS.account.name(tb, i), provider: tb.providerName.at(i) || tb.provider.at(i), runs: [] };
      out.set(id, s);
    }
    let run = last?.open ? last : null;
    if (!run) {
      run = { start: tb.t[i], last: tb.t[i], failed: 0, rescued: 0, open: true };
      s.runs.push(run);
      open++;
    }
    run.last = tb.t[i];
    if (tb.handedOn[i]) run.rescued++;
    else run.failed++;
  }
  return out;
}

interface WindowSession {
  id: string;
  key: string;
  agent: string;
  requests: number;
  first: number;
  last: number;
  models: Set<string>;
  refusals: number;
  refusalStops: number;
  failed: number;
}

/** The sessions on account `id` within [start, end), with the keys and agents that used it then. */
function windowUse(ledger: Ledger, id: string, start: number, end: number) {
  const tb = ledger.rowsFor([{ start, end }]);
  const { idx } = select(tb, { start, end }, { account: filterValueOf(id) });
  const sessions = new Map<string, WindowSession>();
  const keys = new Map<string, number>();
  const agents = new Map<string, number>();
  let requests = 0;
  let noSession = 0;
  for (let n = 0; n < idx.length; n++) {
    const i = idx[n];
    if (isProbe(tb, i) || isRejected(tb, i)) continue;
    const w = isRequest(tb, i) ? tb.weight(i) : 0;
    const key = DIMENSIONS.callerKey.name(tb, i);
    const agent = tb.agentName.at(i) || tb.agent.at(i);
    requests += w;
    keys.set(key, (keys.get(key) || 0) + w);
    agents.set(agent, (agents.get(agent) || 0) + w);
    const session = tb.session.at(i);
    if (!session) {
      noSession += w;
      continue;
    }
    let s = sessions.get(session);
    if (!s) {
      s = {
        id: session,
        key,
        agent,
        requests: 0,
        first: tb.t[i],
        last: tb.tEnd(i),
        models: new Set(),
        refusals: 0,
        refusalStops: 0,
        failed: 0,
      };
      sessions.set(session, s);
    }
    s.requests += w;
    s.first = Math.min(s.first, tb.t[i]);
    s.last = Math.max(s.last, tb.tEnd(i));
    const model = tb.model.at(i) || tb.req.at(i);
    if (model) s.models.add(model);
    if (isRefusalStop(tb.stop.at(i))) s.refusalStops += tb.weight(i);
    if (tb.entry[i] === 0 && isFailed(tb, i)) {
      if (!tb.handedOn[i]) s.failed++;
      if (classify(tb, i) === "refused") s.refusals++;
    }
  }
  const top = (m: Map<string, number>) =>
    [...m]
      .filter(([, v]) => v > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, TOP_USERS)
      .map(([name, v]) => ({ name, requests: v }));
  return {
    sessions: [...sessions.values()],
    keys: top(keys),
    keyCount: [...keys.values()].filter((v) => v > 0).length,
    agents: top(agents),
    requests,
    noSession,
  };
}

/**
 * Without `account`, the accounts with "Account suspended" failures; with it, when its latest suspension began and
 * the sessions that ran on it in the `hours` before.
 */
async function suspension(
  ctx: ToolContext,
  args: ToolArgs,
  names: AccountNames,
): Promise<SuspensionResult | ToolError> {
  const { ledger } = ctx;
  const stamp = (ms: number) => localStamp(ms, ledger.clock);
  const all = suspendedAccounts(ledger.rowsFor([]));
  const query = text(args.account);
  if (!query) {
    const list = [...all.values()]
      .map((s) => ({ s, run: s.runs[s.runs.length - 1] }))
      .sort((a, b) => b.run.last - a.run.last);
    const out: SuspensionResult = {
      mode: "suspension",
      suspendedAccountCount: list.length,
      suspendedAccounts: list.slice(0, LIST_ITEMS).map(({ s, run }) => ({
        account: accountForAi(names, s.id, s.raw),
        provider: s.provider,
        suspendedAt: stamp(run.start),
        lastSuspendedFailure: stamp(run.last),
        failedRequests: run.failed,
        triesHandedOn: run.rescued,
        stillSuspended: run.open,
        earlierSuspensions: s.runs.length - 1,
      })),
      note: list.length
        ? "suspendedAt is the first failure of the account's latest suspension, after its last answered request. Give the account to list the sessions before it."
        : `No request in the local copy of request records (since ${ledger.oldest}) failed as "${CAUSES.blocked.label}".`,
    };
    fitLists(out, ["suspendedAccounts"]);
    return out;
  }
  let id: string;
  try {
    const refs = await toolAccountRefs(
      ctx,
      [...all.values()].map((x) => ({ id: x.id, name: x.raw })),
    );
    id = refs.resolve(query);
  } catch (e) {
    return { error: safeErrorMessage(e) };
  }
  const s = all.get(id);
  if (!s)
    return {
      error: t('No "Account suspended" failure of account {account} is in the local copy of request records.', {
        account: query,
      }),
    };
  const run = s.runs[s.runs.length - 1];
  const asked = Number(args.hours);
  const hours = Number.isFinite(asked) && asked >= 1 ? Math.min(MAX_WINDOW_HOURS, Math.round(asked)) : WINDOW_HOURS;
  const start = run.start - hours * HOUR;
  const end = run.start + 1;
  const use = windowUse(ledger, s.id, start, end);
  const sessions = use.sessions.sort(
    (a, b) => b.refusals + b.refusalStops - (a.refusals + a.refusalStops) || b.requests - a.requests,
  );
  const out: SuspensionResult = {
    mode: "suspension",
    account: accountForAi(names, s.id, s.raw),
    provider: s.provider,
    suspendedAt: stamp(run.start),
    lastSuspendedFailure: stamp(run.last),
    failedRequests: run.failed,
    triesHandedOn: run.rescued,
    stillSuspended: run.open,
    earlierSuspensions: s.runs.slice(0, -1).map((r) => stamp(r.start)),
    window: { start: stamp(start), end: stamp(run.start), hours },
    requests: use.requests,
    requestsWithoutSession: use.noSession,
    keyCount: use.keyCount,
    keys: use.keys,
    agents: use.agents,
    sessionCount: sessions.length,
    sessions: sessions.slice(0, WINDOW_SESSIONS).map((x) => ({
      session: x.id,
      key: x.key,
      agent: x.agent,
      requests: x.requests,
      first: stamp(x.first),
      last: stamp(x.last),
      models: [...x.models].slice(0, 3),
      ...(x.refusals ? { contentRefusals: x.refusals } : {}),
      ...(x.refusalStops ? { refusalStops: x.refusalStops } : {}),
      ...(x.failed ? { failedRequests: x.failed } : {}),
    })),
    ...(sessions.length > WINDOW_SESSIONS ? { sessionsLeftOut: sessions.length - WINDOW_SESSIONS } : {}),
    note: `Requests on this account from ${hours} hours before its suspension up to its first "${CAUSES.blocked.label}" failure, which is included. Sessions with content refusals or refusal stops come first, then those with the most requests.`,
  };
  fitLists(out, ["sessions"]);
  return out;
}

/* ------------------------------ Tool ------------------------------ */

const DESCRIPTION = [
  "Read magpie's recordings of a session's gateway conversation (what the caller sent and the model answered), and the evidence for why an upstream account was suspended.",
  'Recordings are read only while the plugin setting "Show conversation content" is on and magpie runs on this computer and records gateway conversations (its setting gatewayConversations); otherwise the tool says which is missing. Keys in texts are masked.',
  `Recorded requests are numbered from 0 in time order, the main agent's and its subagents' together. An answer holds at most about ${ANSWER_CHARS} characters; one that stops before the end gives next, the from of the next call, and one that stops within a request gives nextPart, the part of the next call that reads that request on; its note says what was left out.`,
  "Modes:",
  `- suspension (reads no text): without account, the accounts with "${CAUSES.blocked.label}" failures and when; with account, when its latest suspension began (suspendedAt) and the sessions that ran on it in the hours before (default ${WINDOW_HOURS}), each with its gateway key, agent, request count, time span and content signals (content refusals and refusal stops, not requests that failed as "${CAUSES.badRequest.label}"), and the keys and agents that used the account then.`,
  `- signals (reads no text): one session's requests the provider's safety filter refused (content refusals, cause "${CAUSES.refused.label}"), its "${CAUSES.blocked.label}" answers, its stop reasons, and refusal stop reasons (refusal, content_filter, safety and the like) in the ledger and the recording. Requests that failed as "${CAUSES.badRequest.label}" (a prompt too long for the model's context, an image it could not read, parameters it does not accept) are no content signal and appear only among the failures by cause.`,
  `- user_text: only what the user or the calling client wrote (user text parts, each cut to ${USER_TEXT_CHARS} characters), in order, with each request's time, model, account, stop reason and failure; requests with none of these are left out. part=<request>.<part>- reads a request's user text from that part on.`,
  `- find: passages of up to ${PASSAGE_CHARS} characters on each side of each place the words of find occur, as one phrase in any case, in any part of the requests; at most ${MAX_HITS} hits an answer.`,
  `- page: the full recorded conversation from from, each part cut to ${PAGE_PART_CHARS} characters; with part, a ref such as 12.3 from any answer reads that one part up to ${PART_CHARS} characters, and one such as 12.3- reads request 12 from its part 3 on.`,
  "To investigate a suspension: mode suspension, then signals of the sessions with content signals or the most requests, then their user_text, and find or page only where signals or user text point. Content is only one possible cause: also check how the account was used (many keys, agents or clients sharing it, request volume, concurrency) with query_usage and pivot_usage. Never state a content cause without a signal or passage that supports it, and quote only the short passages a finding needs.",
].join("\n");

export const SESSION_CONTENT_TOOL: ReadToolSpec<Result> = {
  name: "read_session_content",
  kind: "read",
  label: msg("Read recorded conversation content"),
  schema: toolSchema("read_session_content", DESCRIPTION, {
    type: "object",
    properties: {
      mode: { type: "string", enum: MODES, description: "What to read, default signals" },
      session: {
        type: "string",
        description: "Session ID, as inspect_sessions gives it; for every mode but suspension",
      },
      from: {
        type: "integer",
        description: "For user_text, find and page: the recorded request to start at, default 0; an answer's next",
      },
      find: { type: "string", description: "For mode find: the words to find, 1 to 200 characters" },
      part: {
        type: "string",
        description: `For mode page: a part's ref, such as 12.3, to read it up to ${PART_CHARS} characters, or a ref ending in -, such as 12.3-, to read request 12 from part 3 on. For mode user_text: a ref ending in - to read that request's user text from that part on. An answer's nextPart is such a ref`,
      },
      account: {
        type: "string",
        description:
          "For mode suspension: the account, by alias, provider/alias, provider/email or the reference other tools give; omit to list the suspended accounts",
      },
      hours: {
        type: "integer",
        description: `For mode suspension with account: hours before the suspension to look at, default ${WINDOW_HOURS}, at most ${MAX_WINDOW_HOURS}`,
      },
    },
  }),
  async execute(args, ctx) {
    const mode = (text(args.mode) || "signals") as Mode;
    if (!MODES.includes(mode)) return { error: t("Unknown mode: {mode}", { mode }) };
    if (!ctx.ledger.ready) return { error: t(UNREADABLE.not_ready) };
    const names = await currentNames(ctx.magpie);
    if (mode === "suspension") return suspension(ctx, args, names);
    const id = text(args.session);
    if (!id || id.length > 200 || CONTROL.test(id)) return { error: t("Missing or invalid session ID") };
    if (mode === "signals") return signals(ctx, id, names);
    const from = positionOf(args.from);
    if (from === null) return { error: t("Invalid page position") };
    const words = text(args.find);
    if (mode === "find" && (!words || words.length > 200 || CONTROL.test(words)))
      return { error: t("Give the words to find, 1 to 200 characters.") };
    const part = mode === "find" ? "" : text(args.part);
    const ref = part ? refOf(part) : null;
    if (part && !ref) return { error: t("Give part as a ref such as 12.3, or 12.3- for the parts from there on.") };
    const opened = await openRecorded(ctx, id);
    if ("error" in opened) return opened;
    if ("why" in opened) return { error: t(UNREADABLE[opened.why]) };
    const c: Reading = { id, rs: opened, names, clock: ctx.ledger.clock };
    try {
      const total = opened.requests.length;
      const start = ref ? ref.k : from;
      if (start >= total)
        return {
          error: t(
            "Request {n} is past the end: this session has {total} recorded {total:request|requests}, numbered from 0.",
            {
              n: start,
              total,
            },
          ),
        };
      if (mode === "user_text") return await userText(c, start, ref?.i ?? 0);
      if (mode === "find") return await find(c, words, from);
      if (!ref) return await page(c, from);
      return ref.on ? await partsFrom(c, ref.k, ref.i) : await onePart(c, ref.k, ref.i);
    } finally {
      await opened.close();
    }
  },
  // Its answers keep within ANSWER_CHARS by themselves; RESULT_CHARS would cut a page or a part short.
  fit: { max: HISTORY_CHARS },
  summarize(res) {
    switch (res.mode) {
      case "suspension":
        return res.account
          ? t("{account} · {n} {n:session|sessions} before its suspension", {
              account: res.account,
              n: res.sessionCount ?? 0,
            })
          : t("{n} suspended {n:account|accounts}", { n: res.suspendedAccountCount ?? 0 });
      case "signals":
        return t("Session {id} · {refusals} content {refusals:refusal|refusals} · {stops} refusal {stops:stop|stops}", {
          id: res.session.id.slice(0, 8),
          refusals: res.contentRefusalCount,
          stops: res.refusalStopCount,
        });
      case "user_text":
        return t("Session {id} · user text of {n} {n:request|requests}", {
          id: res.session.id.slice(0, 8),
          n: res.entries.length,
        });
      case "find":
        return t("Session {id} · {n} {n:hit|hits}", { id: res.session.id.slice(0, 8), n: res.hits });
      case "page":
        return res.part
          ? t("Session {id} · one part", { id: res.session.id.slice(0, 8) })
          : t("Session {id} · {n} {n:request|requests} read", {
              id: res.session.id.slice(0, 8),
              n: res.entries?.length ?? 0,
            });
    }
  },
  async shownIn(args) {
    const sid = text(args.session);
    return sid && args.mode !== "suspension" ? { to: { view: "requests", mode: "sessions", sid } } : null;
  },
};

/** What a call of read_session_content looked at, in plain words for the thread (plain.ts). */
export function describeSessionContent(args: ToolArgs): string {
  const id = text(args.session).slice(0, 8);
  switch (text(args.mode) || "signals") {
    case "suspension":
      return text(args.account)
        ? t("Read the sessions on {account} before it was suspended", { account: text(args.account) })
        : t("List the suspended accounts");
    case "user_text":
      return t("Read what the user wrote in session {id}", { id });
    case "find":
      return t("Find {text} in session {id}", { text: text(args.find), id });
    case "page":
      return t("Read the recorded conversation of session {id}", { id });
    default:
      return t("Read the content signals of session {id}", { id });
  }
}
