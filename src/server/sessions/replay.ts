// What of a recorded request came with an earlier one. Many agents send the whole conversation with every request, and
// magpie records it each time as far as 64 KiB go: its start, then the new question where there is one, with `history`
// telling how many parts stand before that (gatewayBoundHistory in magpie's internal/sessions/gateway.go).
import type { RawPart, RawRecord } from "../recorded.ts";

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
    // What stands after the history kept is the request's own question, though the same words were said before.
    const past = rec.parts.filter((p) => !p.output && p.role !== "system")[rec.history - 1];
    if (past) while (n > 0 && input[n - 1].index > past.index) n--;
    // So is the last thing said where nothing else tells: words sent again have more after them. A question is kept
    // whole, where the history before it is cut to what room there is.
    else if (n === input.length) while (n > 0 && input[n - 1].role === "user" && !input[n - 1].gone) n--;
  }
  return n ? input[n - 1].index + 1 : 0;
}

/** Tells, for the requests of a session read one after another, what each has of those before it. */
export class Replays {
  private readonly read: (k: number) => Promise<RawRecord | null>;
  private readonly kept = new Map<number, RawRecord | null>();

  constructor(read: (k: number) => Promise<RawRecord | null>) {
    this.read = read;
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
}

/** Whether a part of a request replayed up to `to` came with an earlier one. */
export const isReplayed = (p: RawPart, to: number): boolean => !p.output && p.role !== "system" && p.index < to;
