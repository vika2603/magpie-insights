// What of a recorded request came with an earlier one. Many agents send the whole conversation with every request, and
// magpie records it each time as far as 64 KiB go: its start, then the new question where there is one, with `history`
// telling how many parts stand before that (gatewayBoundHistory in magpie's internal/sessions/gateway.go).
import type { RawPart, RawRecord } from "../recorded.ts";
import { askedText } from "./asked.ts";

/** Requests before one among which the one it goes on from is looked for, as others of the session come between. */
const BACK = 16;
/** Requests kept as read: a page of them and those before it. */
const KEPT = 80;

/** The kinds magpie gives a request that asks whether a command may run, or how much quota is left. */
const CHECK = /^(?:auto_mode_check|guardian|auxiliary)/;
/** How Claude Code gives the conversation to the model that judges a command, where magpie noted no kind. */
const TRANSCRIPT = /^\s*<transcript>/;
/** The kinds of a request for a title, and what Claude Code asks with one. */
const TITLE = /^(?:title|thread_title)/;
const TITLE_ASK = /^\s*(?:<([a-z-]+)>[^<]*<\/\1>\s*)*<session>([\s\S]*)<\/session>\s*(?:Write the title\b|$)/;

const asks = (rec: RawRecord, what: RegExp): boolean => rec.parts.some((p) => !p.output && what.test(p.text));

/** Whether a request is a check of the agent's own, which tells nothing of what its session is about. */
export const isCheck = (rec: RawRecord): boolean => CHECK.test(rec.kind) || asks(rec, TRANSCRIPT);

/** What the user had said, as a request for a title of their session gives it. */
export function titledWords(rec: RawRecord): RawPart | null {
  for (const p of rec.parts) {
    const text = p.output ? "" : (TITLE_ASK.exec(p.text)?.[2].trim() ?? "");
    if (text) return { ...p, text };
  }
  return null;
}

/** What Claude Code and Codex ask for to make room: the conversation summed up. */
const SUM_UP = /^\s*(?:CRITICAL: Respond with TEXT ONLY|You are performing a CONTEXT CHECKPOINT COMPACTION)/;
export const isSummingUp = (rec: RawRecord): boolean => asks(rec, SUM_UP);

/** Whether a request is the agent's own business, its input often the conversation again. */
export const isAside = (rec: RawRecord): boolean => isCheck(rec) || TITLE.test(rec.kind) || asks(rec, TITLE_ASK);

/** What Claude Code puts before the user's words, with every request or wherever the newest ones are. */
const REMINDER = /<system-reminder>[\s\S]*?(?:<\/system-reminder>|$)/g;

/** Whether a part is nothing but Claude Code's reminders. */
export const isReminder = (p: RawPart): boolean =>
  p.role === "user" && p.kind === "text" && p.text !== "" && p.text.replace(REMINDER, "").trim() === "";

/** Parts a request replays in their order: thinking is often left out of what is sent again, and reminders move. */
const isSaid = (p: RawPart): boolean => p.role !== "system" && p.kind !== "thinking" && !isReminder(p);

/** Whether two parts are the same one, either cut at another length by the recorder. */
function isSame(a: RawPart, b: RawPart): boolean {
  if (a.role !== b.role || a.kind !== b.kind || a.name !== b.name) return false;
  if (a.text === b.text) return true;
  return (a.gone > 0 && b.text.startsWith(a.text)) || (b.gone > 0 && a.text.startsWith(b.text));
}

/**
 * From which part on a request is the question it was made for, Infinity where it has none, and whether nothing said
 * before can stand among those parts. The recorder keeps the question of a request too long for it first, then its start
 * as far as room goes, and counts in `history` what of that start comes before the question.
 */
export function ownQuestion(rec: RawRecord): { from: number; sure: boolean } {
  const input = rec.parts.filter((p) => !p.output && p.role !== "system");
  if (rec.history > 0) return { from: input[rec.history]?.index ?? Number.POSITIVE_INFINITY, sure: true };
  let at = input.length;
  while (at > 0 && input[at - 1].role === "user") at--;
  // Where the system's parts had room to be whole, what is kept is the start alone.
  const short = rec.parts.some((p) => !p.output && p.role === "system" && p.gone > 0);
  if (at === input.length || (rec.cut && at === 0 && !short)) return { from: Number.POSITIVE_INFINITY, sure: true };
  return { from: input[at].index, sure: input.slice(at).filter(isSaid).length <= 1 };
}

/** The index in `rec` before which its conversation is what the requests `before` it already had; 0 when none is. */
export function replayedTo(rec: RawRecord, before: readonly RawRecord[]): number {
  const input = rec.parts.filter((p) => !p.output && isSaid(p));
  let n = 0;
  let whole = false;
  for (const prev of before) {
    const had = prev.parts.filter(isSaid);
    let m = 0;
    while (m < input.length && m < had.length && isSame(input[m], had[m])) m++;
    const all = m > 0 && m === had.length;
    if (all === whole ? m > n : all) [n, whole] = [m, all];
  }
  if (!n) return 0;
  if (!whole) {
    // Its own question is new, though the same words were said before.
    const own = ownQuestion(rec);
    if (own.sure) while (n > 0 && input[n - 1].index >= own.from) n--;
  }
  return n ? input[n - 1].index + 1 : 0;
}

/** Characters of a text it is told by. */
const START_CHARS = 100;
/** The shortest text looked through for others put together in it. */
const JOINED_CHARS = 1000;
const startOf = (p: RawPart): string => p.text.slice(0, START_CHARS);

/** What Claude Code notes where the user stopped it, the same each time. */
const STOP = /^\[Request interrupted by user/;

const isWords = (p: RawPart): boolean => !p.output && p.role === "user" && p.kind === "text" && !isReminder(p);

/** When a text of the user's was first sent in a session, by its start. */
export type FirstSent = Map<string, number>;

/** The starts of the user's texts in `rec` that `first` does not have. */
export const newStarts = (rec: RawRecord, first: FirstSent): string[] => [
  ...new Set(
    rec.parts
      .filter(isWords)
      .map(startOf)
      .filter((x) => !first.has(x)),
  ),
];

/** What is known of a session's requests besides those read: the time of each, and when each of the user's texts came. */
export interface Sent {
  first: FirstSent;
  timeOf: (k: number) => number;
}

/** Tells, for the requests of a session read one after another, what each has of those before it. */
export class Replays {
  private readonly read: (k: number) => Promise<RawRecord | null>;
  private readonly sent: Sent | undefined;
  private readonly kept = new Map<number, RawRecord | null>();

  constructor(read: (k: number) => Promise<RawRecord | null>, sent?: Sent) {
    this.read = read;
    this.sent = sent;
  }

  /** Request `k`, read once while it is among the last ones asked for. */
  async record(k: number): Promise<RawRecord | null> {
    const known = this.kept.get(k);
    if (known !== undefined) return known;
    const rec = await this.read(k);
    this.kept.set(k, rec);
    for (const old of this.kept.keys()) {
      if (this.kept.size <= KEPT) break;
      this.kept.delete(old);
    }
    return rec;
  }

  /** The index in request `k`, read as `rec`, before which its conversation came with an earlier request. */
  async to(k: number, rec: RawRecord | null): Promise<number> {
    if (!rec || rec.streamed) return 0;
    const before: RawRecord[] = [];
    for (let b = k - 1; b >= Math.max(0, k - BACK); b--) {
      const prev = await this.record(b);
      if (prev && !prev.streamed && !isAside(prev)) before.push(prev);
    }
    return replayedTo(rec, before);
  }

  /**
   * The parts of request `k`, read as `rec`, that came with an earlier one, by their index. An agent that sums up a
   * conversation to make room sends the user's messages of all of it again, in place of the start it sent till then, and
   * a question that was stopped before it was answered stands again before the one asked next.
   */
  async had(k: number, rec: RawRecord | null): Promise<Set<number>> {
    const had = new Set<number>();
    if (!rec) return had;
    const to = await this.to(k, rec);
    const own = ownQuestion(rec);
    const asked = own.sure ? rec.parts.filter((p) => p.index >= own.from && isWords(p) && askedText(p.text)) : [];
    const kept = asked.some((p) => !this.sentBefore(p, k)) ? undefined : asked.at(-1);
    const old = asked.findLast((p) => p !== kept && this.sentBefore(p, k));
    const isNewStop = (p: RawPart) =>
      own.sure && p.index >= own.from && p.index > (old?.index ?? -1) && STOP.test(p.text);
    for (const p of rec.parts)
      if (isReplayed(p, to) || (p !== kept && !isNewStop(p) && this.sentBefore(p, k))) had.add(p.index);
    return had;
  }

  /** Whether a text is those sent before put together, as Codex sends them on once it has summed the rest up. */
  private holdsOthers(p: RawPart): boolean {
    if (p.text.length < JOINED_CHARS || !this.sent) return false;
    const own = startOf(p);
    return [...this.sent.first.keys()].some((x) => x.length >= START_CHARS && x !== own && p.text.includes(`\n${x}`));
  }

  private sentBefore(p: RawPart, k: number): boolean {
    if (!this.sent || k === 0 || !isWords(p)) return false;
    if (this.holdsOthers(p)) return true;
    // One cut shorter than what tells it apart is of the start that was sent before.
    if (p.gone > 0 && p.text.length < START_CHARS) return true;
    return (this.sent.first.get(startOf(p)) ?? Number.POSITIVE_INFINITY) < this.sent.timeOf(k);
  }
}

/** Whether a part of a request replayed up to `to` came with an earlier one. */
export const isReplayed = (p: RawPart, to: number): boolean => !p.output && p.role !== "system" && p.index < to;
