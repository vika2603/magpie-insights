// How fast a reply was written, as magpie counts it (usage.DecodeOf at v0.1.8001): its output over the time from its
// first output of any kind to its end. A reply its vendor held back and let go in a burst at its end tells none, as the
// time it was written over is not seen.

/** Shortest time that tells a speed, ms, and the fastest one believed, tokens a second. */
const LEAST_MS = 100;
const MOST_PER_SECOND = 10_000;
/** A burst: the answer came in under a quarter of its time, or all of it in under a second after a wait four times as long. */
const HELD_SHARE = 4;
const HELD_MS = 1000;
/** Or the answer came over this many times faster than the reasoning before it. */
const THINK_PACE = 20;
/** The least a Codex turn read from its session file tells a speed by: its times may be those of one network push. */
const CODEX_MS = 1000;
const CODEX_TOKENS = 100;

/** A reply's tokens and times, ms after it was asked for; 0 for one that is not known. */
export interface ReplyTimes {
  out: number;
  /** Of `out`, the reasoning. */
  reasoning: number;
  ms: number;
  ttft: number;
  firstText?: number;
  firstReasoning?: number;
  /** How long the answer's content took to come. */
  flow?: number;
  /** Read from Codex's session file. */
  codexLog?: boolean;
}

/** Tokens and the time they were written over; both 0 where that is not known. */
export interface Decoded {
  decOut: number;
  decMs: number;
}

const NONE: Decoded = { decOut: 0, decMs: 0 };

export function decodeOf(r: ReplyTimes): Decoded {
  const { reasoning, ms, ttft, firstText = 0, firstReasoning = 0, flow = 0 } = r;
  if (ttft <= 0 || reasoning > r.out) return NONE;
  const answer = r.out - reasoning;
  // Reasoning nobody saw begin was written before the first content: the answer alone is timed, from its first text.
  const unseen = reasoning > 0 && firstReasoning <= 0;
  if (unseen && firstText <= 0) return NONE;
  const decOut = unseen ? answer : r.out;
  let start = unseen ? firstText : ttft;
  if (!unseen && firstReasoning > 0) start = Math.min(start, firstReasoning);
  const decMs = ms - start;
  if (decOut <= 0 || decMs < LEAST_MS || decOut * 1000 > MOST_PER_SECOND * decMs) return NONE;
  if (r.codexLog && (decMs < CODEX_MS || decOut < CODEX_TOKENS)) return NONE;
  const answered = ms - (reasoning > 0 && firstText > 0 ? firstText : ttft);
  if (flow > 0 && flow * HELD_SHARE < answered) return NONE;
  if (decMs < HELD_MS && start > HELD_SHARE * decMs) return NONE;
  if (reasoning > 0 && firstText > 0 && answer * (firstText - ttft) > THINK_PACE * reasoning * answered) return NONE;
  return { decOut, decMs };
}
