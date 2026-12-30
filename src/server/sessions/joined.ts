// A conversation goes on under another first message once its agent sums it up. What it was before and after are told to
// be one by what both hold: the calls of tools the agent keeps after the summary, by their ids, and the summary itself,
// which the model gave as its answer to the last request before.
import { createHash } from "node:crypto";
import { SUMMARY_NAME } from "../../shared/session.ts";
import { asksForSummary, type Message } from "../requestOutline.ts";
import type { Said } from "./exchange.ts";

/** Ties kept of each stretch of a conversation, the newest: an agent keeps the last of its calls. */
export const MAX_TIES = 200;
/** The shortest summary told from others by its words. */
const SUMMARY_CHARS = 40;
/** An id no other call has: some models number their calls from 0 in each conversation. */
const OWN_ID = /[A-Za-z0-9]{16}|[0-9a-f]{8}-[0-9a-f]{4}-/;
/** What DeepSeek Harness puts around a summary. */
const SUMMARY_FRAME = /^\s*This is an automatically generated checkpoint[^\n]*\n?|<\/?compacted-summary>/g;

const callOf = (p: Said): string => (p.call && OWN_ID.test(p.call) ? p.call : "");

function summaryTie(summary: string): string[] {
  const words = summary.replace(SUMMARY_FRAME, "").replace(/\s+/g, " ").trim();
  if (words.length < SUMMARY_CHARS) return [];
  return [`summary ${createHash("sha256").update(words).digest("hex").slice(0, 20)}`];
}

/** What ties a request to others of its conversation, the newest last. `answer` is read of one that asks for a summary. */
export function tiesOf(messages: readonly Message[], answer: () => readonly Said[]): string[] {
  const parts = messages.flatMap((m) => m.parts);
  const summaries = parts.filter((p) => p.name === SUMMARY_NAME).flatMap((p) => summaryTie(p.text));
  const calls = parts.filter((p) => p.kind === "tool_use").flatMap((p) => callOf(p) || []);
  const given = messages.at(-1)?.parts.some((p) => asksForSummary(p.text))
    ? answer()
        .filter((p) => p.kind === "text")
        .map((p) => p.text)
        .join("")
    : "";
  return [...new Set([...summaries, ...calls.slice(-MAX_TIES), ...summaryTie(given)])];
}

/** A part of a conversation at its place among all of its parts. */
export interface Placed {
  at: number;
  part: Said;
}

const isAlike = (a: Said | undefined, b: Said | undefined): boolean =>
  a !== undefined && b !== undefined && a.kind === b.kind && a.text === b.text;

const keyOf = ({ part }: Placed): string => callOf(part) && `${part.kind} ${part.call}`;

const isSummary = (x: Placed): boolean => x.part.name === SUMMARY_NAME;
/** What may stand in a stretch and not in the next: an agent does not send back all thinking, nor an older summary. */
const mayGo = (x: Placed | undefined): boolean => x !== undefined && (x.part.kind === "thinking" || isSummary(x));

/** How many parts `next` begins with that `before` ends with. */
function overlap(before: readonly Placed[], next: readonly Placed[]): number {
  const old = before.filter((x) => !mayGo(x));
  let n = Math.min(old.length, next.length);
  while (n > 0 && !old.slice(-n).every((x, k) => isAlike(x.part, next[k].part))) n--;
  return n;
}

/** What `next` adds to `before`: the summary it begins with, and what follows the last of the calls that both have. */
function addedBy(next: readonly Placed[], before: readonly Placed[]): Placed[] {
  const places = new Map(before.map((x, k) => [keyOf(x), k]));
  const isShared = (x: Placed): boolean => keyOf(x) !== "" && places.has(keyOf(x));
  const isNewSummary = (x: Placed): boolean => isSummary(x) && !before.some((y) => isAlike(y.part, x.part));
  let last = next.findLastIndex(isShared);
  if (last < 0) {
    const rest = next.slice(next.findLastIndex(isSummary) + 1);
    return [...next.filter(isNewSummary), ...rest.slice(overlap(before, rest))];
  }
  // What was said after the last of the calls is in both as well.
  for (let k = (places.get(keyOf(next[last])) as number) + 1; ; k++) {
    if (isAlike(before[k]?.part, next[last + 1]?.part)) last++;
    else if (!mayGo(before[k])) break;
  }
  // Of calls made at once, a new one may stand before the answer to one that both have.
  return next.filter((x, k) => k > last || isNewSummary(x) || (keyOf(x) !== "" && !isShared(x)));
}

/** The parts of a conversation from those of its stretches, each of them as one request holds it. */
export function joinedParts(stretches: readonly (readonly Placed[])[]): Placed[] {
  return stretches.reduce<Placed[]>((before, next) => {
    if (!before.length) return [...next];
    const asked = before.findLastIndex((x) => asksForSummary(x.part.text));
    const said = asked < 0 ? before : before.slice(0, asked);
    return [...said, ...addedBy(next, said)];
  }, []);
}
