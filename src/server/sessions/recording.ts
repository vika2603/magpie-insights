// A session's conversation read from magpie's recordings of the gateway's conversations: its recorded requests, each
// joined to its ledger row (join.ts), paged and with its subagents marked where they began.
import fsp from "node:fs/promises";
import { type SessionPart, type SessionSubagent, type SessionTurn, SUMMARY_NAME } from "../../shared/session.ts";
import { JOIN_LAG_MS, joinRecords, type RecordFeatures } from "../join.ts";
import { type PartShape, type RawPart, type RawRecord, type ReadOptions, readRecord, readStop } from "../recorded.ts";
import { type LineRef, type RecordingIndex, recordingOn } from "../recordings.ts";
import { isPutThere } from "../requestOutline.ts";
import { safeErrorMessage } from "../util.ts";
import { FULL_CHARS, MASK_MARGIN, PART_CHARS, partOf, str } from "./parts.ts";
import { type FirstSent, isAside, isReminder, isSummingUp, Replays, titledWords } from "./replay.ts";
import { type LedgerTurn, modelsByCost, sent } from "./turns.ts";

/** Characters of text the recorded requests of a page hold; the one that goes over them is still read. */
const PAGE_CHARS = 50_000;
/** Characters a recorded context counts for in a page's budget. */
const CONTEXT_CHARS = 500;
/** Requests before and after one for a title in which its words are looked for, and how much of them tells. */
const TITLE_NEAR = 4;
const TOLD_CHARS = 200;
/** Requests before a page read for the contexts and reminders already given. */
const SEEN_BACK = 4;
/** Recorded requests read for one page at most, however short. */
const RECORDS_PAGE = 60;
/** Bytes of texts read from one recorded request for a page, past which its parts are left for a later read. */
const KEEP_BYTES = 400_000;
/** The same where words are looked for in all of it. */
const WHOLE_BYTES = 4 << 20;

/** Reads recorded requests, keeping each file open while a page is read. */
export class LineReader implements AsyncDisposable {
  /** Each file opened once, however many reads ask for it at the same time. */
  private readonly open = new Map<string, Promise<fsp.FileHandle>>();

  private handle(file: string): Promise<fsp.FileHandle> {
    let opening = this.open.get(file);
    if (!opening) {
      opening = fsp.open(file, "r");
      this.open.set(file, opening);
    }
    return opening;
  }

  /** The stop reason the request of `ref` notes; "" when it notes none or cannot be read. */
  async stop(ref: LineRef): Promise<string> {
    try {
      return await readStop(await this.handle(ref.file), ref.start, ref.end);
    } catch {
      return "";
    }
  }

  /** The request of `ref`; one on a line longer than PARSE_BYTES gives the parts `o` asks for, as many as fit. */
  async record(ref: LineRef, o: Partial<ReadOptions> = {}): Promise<RawRecord | null> {
    try {
      const fh = await this.handle(ref.file);
      const rec = await readRecord(fh, ref.start, ref.end, {
        keepChars: PART_CHARS + MASK_MARGIN,
        keepBytes: KEEP_BYTES,
        ...o,
      });
      // The recorder tells the user's words from what their agent puts in their place by its role alone.
      for (const p of rec?.parts ?? [])
        if (!p.output && p.role === "user" && p.kind === "text" && isPutThere(p.text)) p.kind = "context";
      return rec;
    } catch {
      return null;
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await Promise.allSettled([...this.open.values()].map(async (opening) => (await opening).close()));
    this.open.clear();
  }
}

/**
 * The parts of recorded request `r` from its part `from` up to `to`, each with the ref that loads it whole and the
 * request's model on the output's parts; `skip` leaves a part out. Parts that a long line left unread follow as one
 * part of kind "more", whose ref reads them.
 */
export function recordParts(
  rec: RawRecord | null,
  r: number,
  turn: LedgerTurn | null,
  o: { from?: number; to?: number; limit?: number; skip?: (raw: RawPart) => boolean } = {},
): SessionPart[] {
  if (!rec) return [];
  const from = o.from ?? 0;
  const to = o.to ?? Number.POSITIVE_INFINITY;
  const model = str(rec.model, 120);
  const summary = isSummingUp(rec);
  const out: SessionPart[] = [];
  for (const raw of rec.parts) {
    if (raw.index < from || raw.index >= to || !raw.ok || o.skip?.(raw)) continue;
    const p = partOf(raw, r, o.limit);
    if (!p) continue;
    p.ref = `${r}.${raw.index}`;
    if (raw.gone > 0) p.gone = raw.gone;
    // Parts of the output are the model's.
    if (raw.output && !p.model && model) p.model = model;
    if (summary && raw.output && p.kind === "text") Object.assign(p, { kind: "context", name: SUMMARY_NAME });
    if (turn) p.turn = turn.at;
    out.push(p);
  }
  const unread = rec.unread;
  if (unread && o.to === undefined && unread.index >= from)
    out.push({
      at: r,
      role: str(unread.role, 40) || "assistant",
      kind: "more",
      text: "",
      hidden: unread.count,
      ref: `${r}.${unread.index}-`,
      ...(turn ? { turn: turn.at } : {}),
    });
  return out;
}

/** A 32-bit FNV-1a hash of a text, for telling texts apart without keeping them. */
function hashOf(text: string): string {
  let h = 2166136261;
  for (let k = 0; k < text.length; k++) h = Math.imul(h ^ text.charCodeAt(k), 16777619) >>> 0;
  return h.toString(36);
}

/** What a recorded request tells the join: its status, its output's length and what tells its context apart. */
function featuresOf(rec: RawRecord | null): RecordFeatures | null {
  if (!rec) return null;
  const outChars = rec.shape.reduce((n, p) => n + (p.output ? p.chars : 0), 0);
  const contexts = rec.streamed
    ? rec.shape.filter((p) => p.kind === "context").map((p) => p.sig || "")
    : rec.parts.filter((p) => p.kind === "context").map((p) => `${p.name}:${p.text.length}:${hashOf(p.text)}`);
  return { status: rec.status, outChars, context: contexts.join("|"), cut: rec.cut };
}

/** Where a subagent began among the main agent's recorded requests: after request `after`, or before the first (-1). */
interface SubagentMark {
  after: number;
  part: SessionPart;
}

/** The recorded requests of one agent of the session, each with its ledger row, and for the main agent its subagents. */
export interface AgentLines {
  lines: LineRef[];
  joins: (LedgerTurn | null)[];
  /** Whether the row of each is uncertain (join.ts). */
  doubts: boolean[];
  marks: SubagentMark[];
}

function subagentOf(id: string, turns: LedgerTurn[]): SessionSubagent {
  return {
    id: str(id),
    requests: turns.length,
    cost: turns.reduce((s, x) => s + x.cost, 0),
    models: modelsByCost(turns),
    first: turns[0].t,
    last: turns[turns.length - 1].t,
  };
}

/** Each session's recorded requests and the place of each one's ledger row, for the sessions read last. */
export type JoinCache = Map<string, { key: string; all: LineRef[]; joined: (number | null)[]; uncertain: Set<number> }>;
const JOIN_CACHE_SESSIONS = 16;

/** The session's recorded requests and the ledger row of each, joined again only when either changed. */
export async function joinedLines(
  index: RecordingIndex,
  id: string,
  turns: LedgerTurn[],
  cache: JoinCache,
): Promise<{ all: LineRef[]; joined: (LedgerTurn | null)[]; uncertain: Set<number> }> {
  const all = await index.linesOf(
    id,
    turns.map((x) => x.time),
  );
  const last = all[all.length - 1];
  const key = [all.length, last?.file, last?.end, turns.length, turns[turns.length - 1]?.time].join("\n");
  let known = cache.get(id);
  if (known?.key !== key) {
    await using reader = new LineReader();
    const { rows, uncertain } = await joinRecords(all, turns, async (k) =>
      featuresOf(await reader.record(all[k], { keepBytes: 0 })),
    );
    known = { key, all, joined: rows.map((x) => x?.at ?? null), uncertain };
  }
  cache.delete(id);
  cache.set(id, known);
  for (const old of cache.keys()) {
    if (cache.size <= JOIN_CACHE_SESSIONS) break;
    cache.delete(old);
  }
  // The rows as the ledger has them now, at the places joined.
  return { all, joined: known.joined.map((at) => (at === null ? null : turns[at])), uncertain: known.uncertain };
}

/** Requests told apart by the agent that sent them, to find the first of one. */
const FIRST_LINES = 400;

/**
 * The first of the recorded requests `lines` that the session's agent `subagent` ("" for the main one) sent, `most` at
 * most, one after another until `enough` says so. `turns` are the ledger's rows of the session around them.
 */
export async function readFirst(
  lines: readonly LineRef[],
  turns: readonly LedgerTurn[],
  subagent: string,
  most: number,
  enough: (rec: RawRecord, k: number) => boolean,
): Promise<void> {
  await using reader = new LineReader();
  let own = lines.slice(0, FIRST_LINES);
  const until = (own.at(-1)?.time ?? 0) + JOIN_LAG_MS;
  const near = turns.filter((x) => x.time <= until);
  if (subagent || near.some((x) => x.subagent)) {
    const { rows } = await joinRecords(own, near, async (k) =>
      featuresOf(await reader.record(own[k], { keepBytes: 0 })),
    );
    // One without a row yet may be any agent's.
    own = own.filter((_, k) => rows[k]?.subagent === subagent);
  }
  for (const [k, line] of own.slice(0, most).entries()) {
    const rec = await reader.record(line);
    if (rec && enough(rec, k)) return;
  }
}

/**
 * The session's recorded requests of `agent`: a subagent's id, or "" for the main agent. A recording does not tell
 * which agent sent a request, so the ledger row joined to it tells (its `subagent`); a request without a row is taken
 * for the main agent's.
 */
export async function agentLines(
  index: RecordingIndex,
  id: string,
  turns: LedgerTurn[],
  agent: string,
  cache: JoinCache,
): Promise<AgentLines> {
  const { all, joined, uncertain } = await joinedLines(index, id, turns, cache);
  const lines: LineRef[] = [];
  const joins: (LedgerTurn | null)[] = [];
  const doubts: boolean[] = [];
  const subs = new Map<string, { time: number; turns: LedgerTurn[] }>();
  all.forEach((x, k) => {
    const turn = joined[k];
    const sub = turn?.subagent || "";
    if (sub === agent) {
      lines.push(x);
      joins.push(turn);
      doubts.push(uncertain.has(k));
    } else if (!agent && turn) {
      let g = subs.get(sub);
      if (!g) subs.set(sub, (g = { time: x.time, turns: [] }));
      g.turns.push(turn);
    }
  });
  const marks: SubagentMark[] = [];
  for (const [sub, g] of subs) {
    // The last of the main agent's requests recorded before the subagent's first.
    let lo = 0;
    let hi = lines.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (lines[mid].time <= g.time) lo = mid + 1;
      else hi = mid;
    }
    const after = lo - 1;
    marks.push({
      after,
      part: { at: Math.max(after, 0), role: "assistant", kind: "subagent", text: "", sub: subagentOf(sub, g.turns) },
    });
  }
  marks.sort((a, b) => a.after - b.after);
  return { lines, joins, doubts, marks };
}

/**
 * The user's words from request `k` of `total`, one for a title, where none of those around it has them: rules and tools
 * that take all the room of a recording leave the question out of the request that asked it.
 */
export async function wordsOfTitle(
  k: number,
  rec: RawRecord,
  total: number,
  replays: Replays,
): Promise<RawPart | null> {
  const words = titledWords(rec);
  if (!words) return null;
  const start = words.text.slice(0, TOLD_CHARS);
  for (let n = Math.max(0, k - TITLE_NEAR); n <= Math.min(total - 1, k + TITLE_NEAR); n++) {
    const near = n === k ? null : await replays.record(n);
    if (near && !isAside(near) && near.parts.some((p) => !p.output && p.role === "user" && p.text.includes(start)))
      return null;
  }
  return words;
}

/**
 * The question a request was made for: the index of its part, -1 where the recording has none of it, and its words, ""
 * where nothing else has them either.
 */
export interface Told {
  index: number;
  text: string;
}

/** What names the part of a request that is its question (SessionPart.ref). */
export const refOfTold = (r: number, told: Told): string => (told.index < 0 ? `${r}.turn` : `${r}.${told.index}`);

/** The questions of a session's main agent by the request made for each, and when the user's texts were first sent. */
export interface HeardSession {
  told: readonly (Told | null)[];
  /** The index of the part, by its request, that is the question the request before was made for, sent again. */
  again: ReadonlyMap<number, number>;
  first: FirstSent;
  /** The model's first words after each question without its own, by the request made for it. */
  replies?: ReadonlyMap<number, string>;
}

/** The part that stands for a question the recording has not. */
function toldPart(r: number, told: Told, turn: LedgerTurn | null): SessionPart[] {
  // Nothing loads the rest of one that is cut, as the recording does not have it.
  const text = told.text.slice(0, PART_CHARS);
  const part = told.index < 0 ? partOf({ role: "user", kind: "text", text }, r) : null;
  if (!part) return [];
  return [
    { ...part, ref: refOfTold(r, told), ...(turn ? { turn: turn.at } : {}), ...(told.text ? {} : { unheard: true }) },
  ];
}

export interface RecordedPage {
  parts: SessionPart[];
  turns: SessionTurn[];
  start: number;
  next: number | null;
  total: number;
  /** The request made at the time asked for. */
  hit?: number;
}

/** What to read of the recorded requests: those from a position on, those before one, or those from a time on. */
export type RecordedWhat = { from: number } | { before: number } | { time: number };

/** The last of the requests made by `time`, or the first. */
function requestAt({ lines, joins }: AgentLines, time: number): number {
  return Math.max(
    0,
    lines.findLastIndex((x, k) => (joins[k]?.time ?? x.time) <= time),
  );
}

/**
 * Recorded requests from position `from` on, or those before `before`, as many as PAGE_CHARS holds, with the marks of
 * the subagents that began among them. What an agent sends with every request is given once: the conversation so far
 * (replay.ts), a context part the same as the one of its name before it, and Claude Code's reminders. A request the
 * agent made for itself has no parts here, but for the user's words where it alone has them. With `whole`, texts are
 * cut where a part loaded whole is, for words to be looked for in them.
 */
export async function recordedPage(
  { lines, joins, doubts, marks }: AgentLines,
  { from, before }: { from: number; before: number | null },
  heard?: HeardSession,
  { whole = false }: { whole?: boolean } = {},
): Promise<RecordedPage> {
  await using reader = new LineReader();
  const reading = whole ? { keepChars: FULL_CHARS + MASK_MARGIN, keepBytes: WHOLE_BYTES } : {};
  const total = lines.length;
  /** Each request of the page, and for one that asks for a title, what the user had said where it alone has that. */
  const records = new Map<number, { rec: RawRecord | null; had: Set<number>; words?: true }>();
  const known = heard && { first: heard.first, timeOf: (k: number) => lines[k].time };
  const replays = new Replays((k) => reader.record(lines[k], reading), known);
  let start: number;
  let end: number;
  // A context or a reminder is mostly the one before it again, which the page leaves out, so it counts for little
  // here; the answer's size is kept by capPage.
  const charsOf = (p: PartShape, again: boolean): number =>
    Math.min(again || p.kind === "context" ? CONTEXT_CHARS : PART_CHARS, p.chars);
  /** Reads request `k` for the page and gives its characters, without those that came with an earlier one. */
  const take = async (k: number): Promise<number> => {
    const read = await replays.record(k);
    if (read && isAside(read)) {
      const words = await wordsOfTitle(k, read, total, replays);
      records.set(k, { rec: words && { ...read, parts: [words] }, had: new Set(), words: true });
      return words?.text.length ?? 0;
    }
    const rec = read;
    const had = await replays.had(k, rec);
    records.set(k, { rec, had });
    const reminders = new Set(rec?.parts.filter(isReminder).map((p) => p.index));
    return (rec?.shape ?? []).reduce((sum, p, i) => {
      const shown = p.output || p.kind === "context" || !had.has(i);
      return shown ? sum + charsOf(p, reminders.has(i)) : sum;
    }, 0);
  };
  if (before !== null) {
    end = Math.min(Math.max(0, before), total);
    start = end;
    let chars = 0;
    while (start > 0 && end - start < RECORDS_PAGE && (start === end || chars < PAGE_CHARS)) {
      chars += await take(start - 1);
      start--;
    }
  } else {
    start = Math.min(Math.max(0, from), total);
    end = start;
    let chars = 0;
    while (end < total && end - start < RECORDS_PAGE && (end === start || chars < PAGE_CHARS)) {
      chars += await take(end);
      end++;
    }
  }
  // A context read whole is compared by its text; one cut, here or by the recorder, which cuts the same one at another
  // length each time, by its whole length and its start.
  const contextOf = (p: RawPart) => {
    const rest = p.left + p.gone;
    return rest ? `${p.text.length + rest}:${hashOf(p.text.slice(0, PART_CHARS))}` : p.text;
  };
  const lastContext = new Map<string, string>();
  const reminders = new Set<string>();
  const seenBefore = (raw: RawPart): boolean => {
    if (isReminder(raw)) {
      const text = contextOf(raw);
      return reminders.has(text) || !reminders.add(text);
    }
    if (raw.kind !== "context") return false;
    const text = contextOf(raw);
    if (lastContext.get(raw.name) === text) return true;
    lastContext.set(raw.name, text);
    return false;
  };
  // Those just before the page tell what was given already; the last of them may be another thread's.
  for (let k = Math.max(0, start - SEEN_BACK); k < start; k++)
    for (const p of (await replays.record(k))?.parts ?? []) if (p.ok) seenBefore(p);
  const marksAfter = (r: number) => marks.filter((m) => m.after === r).map((m) => m.part);
  const parts: SessionPart[] = start === 0 ? marksAfter(-1) : [];
  const joined: SessionTurn[] = [];
  for (let r = start; r < end; r++) {
    const turn = joins[r] ?? null;
    if (turn) joined.push(doubts[r] ? { ...sent(turn), uncertain: true } : sent(turn));
    const { rec, had, words } = records.get(r) ?? { rec: null, had: new Set() };
    const skip = (raw: RawPart): boolean =>
      seenBefore(raw) || (!isReminder(raw) && had.has(raw.index)) || heard?.again.get(r) === raw.index;
    const told = heard?.told[r];
    if (told) parts.push(...toldPart(r, told, turn));
    const limit = whole ? FULL_CHARS : undefined;
    parts.push(...recordParts(rec, r, words ? null : turn, { skip, limit }), ...marksAfter(r));
  }
  return { parts, turns: joined, start, next: end < total ? end : null, total };
}

/**
 * A page of the recordings of the session's agent `agent` ("" for the main one); null when magpie does not record
 * or recorded none of it. Never rejects.
 */
export async function readRecorded(
  index: RecordingIndex,
  cache: JoinCache,
  settingsFile: string,
  id: string,
  turns: LedgerTurn[],
  agent: string,
  what: RecordedWhat,
  hear: (lines: AgentLines) => Promise<HeardSession>,
): Promise<RecordedPage | { error: string } | null> {
  try {
    if (!(await recordingOn(settingsFile))) return null;
    const lines = await agentLines(index, id, turns, agent, cache);
    if (!lines.lines.length && !lines.marks.length) return null;
    const heard = agent ? undefined : await hear(lines);
    if ("before" in what) return await recordedPage(lines, { from: 0, before: what.before }, heard);
    if ("from" in what) return await recordedPage(lines, { from: what.from, before: null }, heard);
    const hit = requestAt(lines, what.time);
    return { ...(await recordedPage(lines, { from: hit, before: null }, heard)), hit };
  } catch (e) {
    return { error: safeErrorMessage(e) };
  }
}

/**
 * Part `<request>.<part>` of the agent's recorded requests, cut at FULL_CHARS, or with `<request>.<part>-` the parts
 * of the request from that one on.
 */
export async function recordedPart(
  index: RecordingIndex,
  cache: JoinCache,
  turns: LedgerTurn[],
  id: string,
  agent: string,
  partRef: string,
): Promise<SessionPart[] | null> {
  const m = /^(\d{1,15})\.(\d{1,15})(-?)$/.exec(partRef);
  if (!m) return null;
  const [r, k] = [Number(m[1]), Number(m[2])];
  const { lines, joins } = await agentLines(index, id, turns, agent, cache);
  if (r >= lines.length) return null;
  await using reader = new LineReader();
  const parts = m[3]
    ? recordParts(await reader.record(lines[r], { from: k }), r, joins[r], { from: k })
    : recordParts(await reader.record(lines[r], { only: k, keepChars: FULL_CHARS + MASK_MARGIN }), r, joins[r], {
        from: k,
        to: k + 1,
        limit: FULL_CHARS,
      });
  return parts.length ? parts : null;
}
