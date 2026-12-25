// What a provider's accounts did with their quota since they were those they are now: how much they used and let lapse a
// day, how long all of them were used up at once, and from these whether one account fewer would have held the load.
import { DAY, HOUR } from "../../shared/constants.ts";
import type { AccountRow, PoolVerdict, ProviderPool } from "../../shared/views.ts";
import type { QuotaHistoryLine } from "../magpie.ts";
import { cyclePoints } from "./common.ts";

/** The days looked back on, at most. */
const POOL_DAYS = 30;
/** Less than about a week, a usual cycle, tells no daily rate. */
const MIN_DAYS = 6;
/** The accounts are too few once all were used up for this share of the time. */
const SHORT_SHARE = 0.01;
/** The room the others need beyond the least used account's load, which does not come evenly. */
const ROOM_MARGIN = 1.2;

type Span = readonly [from: number, to: number];

export interface PoolMember
  extends Pick<AccountRow, "provider" | "providerName" | "plan" | "windows" | "cycle" | "pastCycles"> {
  /** The histories of the windows that stop it when used up. */
  lines: readonly QuotaHistoryLine[];
}

/** An account no longer in use, by the histories magpie keeps of it. */
export type PoolLeaver = Pick<PoolMember, "provider" | "lines">;

/** A window named after another with a model added ("7 days · Fable") stops that model alone. */
const wholeLines = (lines: readonly QuotaHistoryLine[]): readonly QuotaHistoryLine[] =>
  lines.filter((l) => !lines.some((x) => l.name.startsWith(`${x.name} · `)));

/** When an account was last used: the latest reading with less left than the one before. */
const lastUse = ({ lines }: PoolLeaver): number =>
  Math.max(
    0,
    ...lines.flatMap((l) => {
      const read = cyclePoints(l.points);
      return read.filter((p, i) => i > 0 && p.left < read[i - 1].left).map((p) => p.at);
    }),
  );

/** When a window was used up: from a reading of nothing left until its reset, or a reading that has some again. */
function usedUp(points: QuotaHistoryLine["points"], now: number): Span[] {
  const read = cyclePoints(points);
  const out: Span[] = [];
  read.forEach((p, i) => {
    if (p.left > 0) return;
    const next = read[i + 1];
    const until = Math.min(p.resetsAt ?? next?.at ?? p.at, next && next.left > 0 ? next.at : now, now);
    if (until > p.at) out.push([p.at, until]);
  });
  return out;
}

function merged(spans: readonly Span[]): Span[] {
  const out: [number, number][] = [];
  for (const [from, to] of [...spans].sort((a, b) => a[0] - b[0])) {
    const last = out.at(-1);
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else out.push([from, to]);
  }
  return out;
}

const common = (a: readonly Span[], b: readonly Span[]): Span[] =>
  a.flatMap(([from, to]) => b.map(([f, t]): Span => [Math.max(from, f), Math.min(to, t)]).filter(([f, t]) => t > f));

/** How long all `members` were used up at once since `since`. */
function outOf(members: readonly PoolMember[], since: number, now: number): number {
  let all: Span[] | null = null;
  for (const m of members) {
    const spans = merged(wholeLines(m.lines).flatMap((l) => usedUp(l.points, now)));
    all = all ? common(all, spans) : spans;
  }
  return (all ?? []).reduce((sum, [from, to]) => sum + Math.max(0, to - Math.max(from, since)), 0);
}

interface Rate {
  used: number;
  left: number;
}

/**
 * What an account used a day since `since`, at list price, and let lapse a day in the cycles it finished; null when it
 * finished none or they tell too little.
 */
function rateOf(m: PoolMember, planPrice: number | null, since: number, now: number): Rate | null {
  const cycles = m.pastCycles.filter((c) => Date.parse(c.end) > since);
  const latest = cycles.at(-1);
  if (!latest) return null;
  // A window whose start magpie does not know has no cycle value, yet says how much of it is used.
  const stops = m.windows.filter((w) => w.stops);
  const running = m.cycle ? stops.find((w) => w.name === m.cycle?.window) : stops.length === 1 && stops[0];
  if (!running) return null;
  let used = 0;
  let left = 0;
  let price: number | null = null;
  for (const c of cycles) {
    // A cycle that used too little for a price of its own is the one that let the most lapse.
    price = c.perPoint ?? m.cycle?.reckonedBy ?? planPrice;
    if (price === null) return null;
    used += (c.peak - (c.from ?? 0)) * price;
    // What was left when a reset came early was not lost: the window began again with more.
    if (!c.early) left += (100 - c.peak) * price;
  }
  const from = Date.parse(cycles[0].start);
  const finished = Date.parse(latest.end) - from;
  used += Math.max(0, running.used - (m.cycle?.from ?? 0)) * (m.cycle?.reckonedBy ?? price ?? 0);
  const span = now - from;
  return span < MIN_DAYS * DAY ? null : { used: (used / span) * DAY, left: (left / finished) * DAY };
}

/** The mean price of a point among accounts of one plan; null while none has one. */
function pricesOf(members: readonly PoolMember[]): (plan: string) => number | null {
  const byPlan = new Map<string, number[]>();
  for (const m of members)
    for (const c of m.pastCycles)
      if (c.perPoint !== null) byPlan.set(m.plan, [...(byPlan.get(m.plan) ?? []), c.perPoint]);
  return (plan) => {
    const all = byPlan.get(plan);
    return all ? all.reduce((a, b) => a + b, 0) / all.length : null;
  };
}

function poolOf(members: readonly PoolMember[], leavers: readonly PoolLeaver[], now: number): ProviderPool | null {
  // What the accounts did while there were others, or fewer, says nothing of them as they are.
  const joined = members.map((m) => Math.min(now, ...m.lines.map((l) => cyclePoints(l.points)[0]?.at ?? now)));
  const since = Math.max(now - POOL_DAYS * DAY, ...joined, ...leavers.map(lastUse));
  const settled = now - since >= MIN_DAYS * DAY;
  const price = pricesOf(members);
  const rates = members.map((m) => rateOf(m, price(m.plan), since, now)).filter((r) => r !== null);
  const out = outOf(members, since, now);
  const short = settled && out >= (now - since) * SHORT_SHARE;
  if (!rates.length && !short) return null;
  const used = rates.reduce((sum, r) => sum + r.used, 0);
  const left = rates.reduce((sum, r) => sum + r.left, 0);
  const least = rates.reduce((a, b) => (b.used < a.used ? b : a), rates[0] ?? { used: 0, left: 0 });
  const room = left - least.left;
  let verdict: PoolVerdict = "unknown";
  if (short) verdict = "short";
  else if (settled && rates.length === members.length) {
    if (members.length === 1) verdict = left > used ? "ample" : "enough";
    else verdict = room >= least.used * ROOM_MARGIN && out < HOUR ? "fewer" : "tight";
  }
  return {
    provider: members[0].provider,
    name: members[0].providerName,
    accounts: members.length,
    known: rates.length,
    used,
    left,
    least: least.used,
    room,
    outHours: out / HOUR,
    days: (now - since) / DAY,
    settled,
    verdict,
  };
}

/** The pools of the accounts in use, by provider, the most used first. */
export function poolsOf(members: readonly PoolMember[], leavers: readonly PoolLeaver[], now: number): ProviderPool[] {
  const byProvider = new Map<string, PoolMember[]>();
  for (const m of members) byProvider.set(m.provider, [...(byProvider.get(m.provider) ?? []), m]);
  return [...byProvider]
    .map(([provider, list]) =>
      poolOf(
        list,
        leavers.filter((x) => x.provider === provider),
        now,
      ),
    )
    .filter((p) => p !== null)
    .sort((a, b) => b.used - a.used);
}
