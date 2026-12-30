// DeepSeek Harness writes into a conversation when it began each turn, and sends all of these times with every request.
// They tell which earlier requests are of the same conversation, also where the provider's cache ran out in between.
import type { Message } from "../requestOutline.ts";

const WRITTEN = /^\s*<system-reminder>\s*Time sampled while preparing turn \d+, step \d+: (\d{4}-[0-9T:.+-]+Z?)/;
/** How long after the time written its request reaches the gateway, and before it by the clock of another computer. */
const LATE_MS = 5000;
const EARLY_MS = 1000;

/** The times written into a conversation, in their order. */
export function timesIn(messages: readonly Message[]): number[] {
  return messages
    .flatMap((m) => (m.role === "user" ? m.parts.map((p) => Date.parse(WRITTEN.exec(p.text)?.[1] ?? "")) : []))
    .filter((at) => at > 0);
}

/** From the first request to the last. */
export interface Span {
  from: number;
  to: number;
}

const meet = (a: readonly Span[], b: readonly Span[]): boolean =>
  a.some((x) => b.some((y) => x.from <= y.to && y.from <= x.to));

/** The place of the first of `requests`, which are in the order of their time, from `at` on. */
function firstFrom(requests: readonly { at: number }[], at: number): number {
  let low = 0;
  let high = requests.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (requests[mid].at < at) low = mid + 1;
    else high = mid;
  }
  return low;
}

/**
 * The parts among those of `requests` that are of the conversation `own` with `times` written in it. A time that
 * requests of several follow tells of one alone when the others were at work while the conversation was elsewhere.
 */
export function partsAt<T>(
  own: T,
  times: readonly number[],
  requests: readonly { at: number; of: T }[],
  spansOf: (part: T) => readonly Span[],
): T[] {
  const joined = new Set([own]);
  const taken = [...spansOf(own)];
  const met = times.map((time) => {
    const from = firstFrom(requests, time - EARLY_MS);
    return new Set(requests.slice(from, firstFrom(requests, time + LATE_MS)).map((r) => r.of));
  });
  for (const alone of [true, false])
    for (const parts of met) {
      if ((alone && parts.size > 1) || [...parts].some((x) => joined.has(x))) continue;
      const free = [...parts].filter((x) => !meet(spansOf(x), taken));
      if (free.length !== 1) continue;
      joined.add(free[0]);
      taken.push(...spansOf(free[0]));
    }
  joined.delete(own);
  return [...joined];
}
