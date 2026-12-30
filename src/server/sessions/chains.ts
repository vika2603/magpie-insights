// Requests that name no session, followed from one to the next by what they read from the provider's cache: it holds the
// conversation as the request before left it. Told so, over 99% of the steps of Codex's and Claude Code's requests led
// to one of the same session. A call that sends the same prompt again reads it from there too, but does not grow. A
// conversation whose cache ran out is not followed: its size alone tells too little.

/** A request with its tokens. */
export interface Step {
  /** The key and the agent it is of. */
  who: string;
  model: string;
  at: number;
  end: number;
  read: number;
  written: number;
  /** The whole prompt, what was read of it and written among it. */
  sent: number;
  out: number;
}

/** How long before a request ends the next may have begun, as the records have it. */
const SLACK_MS = 1500;
/** No provider keeps a cache for longer. */
const CACHE_MS = 24 * 3_600_000;
/** The last requests of conversations a request is looked for among, the newest. */
const MAX_ENDS = 300;
/** Below it a cache may hold no more than instructions that many conversations begin with. */
const MIN_READ = 8000;
/** A provider that does not tell what it wrote reads whole blocks: the prompt before, short of its last. */
const BLOCK = 1024;
/** Tokens by which two prompts are too alike to tell which was read. */
const ALIKE = 64;

/** The request of `ends` whose cache `r` read, where that was told to be written. */
const byWritten = (ends: readonly Step[], r: Step): Step | undefined =>
  ends.findLast((x) => x.written > 0 && x.read + x.written === r.read && x.sent < r.sent);

/** The request of `ends` whose prompt `r` read, less the end of it; none where two come near. */
function byPrompt(ends: readonly Step[], r: Step): Step | undefined {
  if (r.read < MIN_READ || r.written) return undefined;
  const off = (x: Step): number => Math.abs(x.sent - r.read);
  const [first, second] = ends
    .filter((x) => !x.written && x.sent + x.out >= r.read && x.sent - r.read < BLOCK && x.sent < r.sent)
    .sort((a, b) => off(a) - off(b));
  return first && (!second || off(second) > 2 * off(first) + ALIKE) ? first : undefined;
}

/** The conversations of `steps`, which are in the order of their time, each by the places of its requests. */
export function chainsOf(steps: readonly Step[]): number[][] {
  const chains: number[][] = [];
  const chainOf = new Map<Step, number[]>();
  const endsOf = new Map<string, Step[]>();
  steps.forEach((r, k) => {
    const of = JSON.stringify([r.who, r.model]);
    const ends = (endsOf.get(of) ?? []).filter((x) => r.at - x.end < CACHE_MS).slice(-MAX_ENDS);
    const done = ends.filter((x) => x.end <= r.at + SLACK_MS);
    const before = byWritten(done, r) ?? byPrompt(done, r);
    const chain = (before && chainOf.get(before)) ?? [];
    if (!chain.length) chains.push(chain);
    chain.push(k);
    chainOf.set(r, chain);
    endsOf.set(of, [...ends.filter((x) => x !== before), r]);
  });
  return chains;
}
