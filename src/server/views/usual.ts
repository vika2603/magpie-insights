// What is usual for the range Usage shows, by the days before it: what each hour or day comes to, what a range within a
// day had come to by the same time, with each value of a split, and what today will come to. A value is usual within the
// range four in five of those days fall in, between their 10% and 90% quantiles: spend has no typical spread around a
// mean, as a few days cost many times the others. Tried on the past of two magpies, of 61 and 150 days: 81% and 83% of
// the days so far, at 10:00 to 22:00, fell within it, 77% and 84% of the days forecast then, and 79% and 80% of the
// whole days.
import type { DimensionId, TrendMetric } from "../../shared/constants.ts";
import { DAY, HOUR, TREND_METRICS } from "../../shared/constants.ts";
import { addDays } from "../../shared/days.ts";
import type { FilterState, TimeWindow } from "../../shared/types.ts";
import { CostSum, costInto } from "../cost.ts";
import type { RowTable } from "../ledger.ts";
import type { Bucket, Rows } from "../stats.ts";
import { DIMENSIONS, isRequest, isUsage } from "../stats.ts";
import type { DayClock } from "../util.ts";
import { dayStart, hourKey, hourStart, localDate } from "../util.ts";
import { sig } from "./common.ts";
import type { UsageUsual, UsualBand, UsualRange } from "./types.ts";

/**
 * Days before an hour, a day or a range within a day that say what is usual for it, as many for each so that a day reads
 * the same in every range that shows it; and the fewest that can.
 */
const BACK = 14;
const MIN_BACK = 7;
const LOW = 0.1;
const HIGH = 0.9;
/** The middle half of them, the band behind the bars: where days differ much, the whole range is most of the chart. */
const FROM = 0.25;
const TO = 0.75;
/** Buckets past this many are too narrow for a range behind each. */
const MAX_BUCKETS = 100;

/** The value a new one of the same kind as `values` falls below with chance `p`: the quantile at (n + 1) p. */
export function quantile(values: readonly number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const at = Math.min(sorted.length, Math.max(1, (sorted.length + 1) * p)) - 1;
  const lo = Math.floor(at);
  const next = sorted[Math.min(lo + 1, sorted.length - 1)];
  return sorted[lo] + (next - sorted[lo]) * (at - lo);
}

/** The range usual by `values`, the values of the days before; null when they are too few. */
function rangeOf(values: readonly number[], plus = 0): UsualRange | null {
  if (values.length < MIN_BACK) return null;
  const at = (p: number) => sig(plus + quantile(values, p)) ?? 0;
  return { lo: at(LOW), mid: at(0.5), hi: at(HIGH) };
}

function bandOf(values: readonly number[]): UsualBand | null {
  const range = rangeOf(values);
  return range && { ...range, from: sig(quantile(values, FROM)) ?? 0, to: sig(quantile(values, TO)) ?? 0 };
}

const byMetric = <T>(of: (m: TrendMetric) => T): Record<TrendMetric, T> => ({
  cost: of("cost"),
  calls: of("calls"),
  tokens: of("tokens"),
});

/** Totals of the three metrics of the trend. */
class Sums {
  private readonly money = new CostSum();
  calls = 0;
  tokens = 0;

  add(tb: RowTable, i: number): void {
    if (isUsage(tb, i)) {
      costInto(this.money, tb, i);
      this.tokens += tb.in[i] + tb.out[i] + tb.cr[i] + tb.cw[i];
    }
    if (isRequest(tb, i)) this.calls += tb.weight(i);
  }

  get cost(): number {
    return this.money.value();
  }
}

function sumAt<K>(sums: Map<K, Sums>, key: K): Sums {
  let s = sums.get(key);
  if (!s) sums.set(key, (s = new Sums()));
  return s;
}

/** The hour or day `n` days before the one `key` names, "YYYY-MM-DDTHH:00" or "YYYY-MM-DD". */
const back = (key: string, n: number): string => `${addDays(key.slice(0, 10), -n)}${key.slice(10)}`;

/** The ledger rows usualOf reads for the range `win`: whole UTC days, so that no rolled-up day is cut by its start. */
export const usualSpan = (win: TimeWindow): TimeWindow => ({
  start: Math.max(0, Math.floor(win.start / DAY) - BACK - 1) * DAY,
  end: win.end,
});

/** The hours of `win` with the share of each that is within it. */
function hoursOf(win: TimeWindow, clock: DayClock): [key: string, share: number][] {
  const out: [string, number][] = [];
  for (let t = hourStart(win.start, clock); t < win.end; t += HOUR)
    out.push([hourKey(t, clock), (Math.min(t + HOUR, win.end) - Math.max(t, win.start)) / HOUR]);
  return out;
}

export interface UsualOptions {
  ui: FilterState;
  win: TimeWindow;
  now: number;
  clock: DayClock;
  bucket: Bucket;
  /** The times of the trend's buckets. */
  times: readonly string[];
  /** The range's own totals. */
  shown: Record<TrendMetric, number>;
  /** The values each split draws, by dimension. */
  splits: readonly (readonly [DimensionId, ReadonlySet<string>])[];
  /** The first of magpie's days the ledger holds, which it may hold in part. */
  oldest: string;
}

/**
 * What is usual for the range, by `rows`: those of usualSpan(win) that pass the filters. Undefined where fewer than
 * MIN_BACK days before it have a say: days before the first use under the filters have none.
 */
export function usualOf({ tb, idx }: Rows, o: UsualOptions): UsageUsual | undefined {
  const { win, clock, times } = o;
  if (!times.length || times.length > MAX_BUCKETS) return undefined;
  const hourly = o.bucket === "hour";
  const within = hourly && win.end - win.start <= DAY + HOUR;
  const today = o.ui.range === "today";

  const byTime = new Map<string, Sums>();
  const hours = within ? hoursOf(win, clock) : [];
  /** The hours of the range on each day before. */
  const compared = new Set<string>();
  for (let n = 1; n <= BACK; n++) for (const [key] of hours) compared.add(back(key, n));
  // Of each value of a split: its totals by hour, and the first of the days read that it was used on.
  const splits = within
    ? o.splits.map(([dim, ids]) => ({
        dim,
        ids,
        sums: new Map<string, Map<string, Sums>>(),
        first: new Map<string, string>(),
      }))
    : [];

  let since = "";
  for (let k = 0; k < idx.length; k++) {
    const i = idx[k];
    if (!isUsage(tb, i)) continue;
    if (!since) since = tb.day.at(i);
    const key = hourly ? tb.hourKey(i) : tb.day.at(i);
    sumAt(byTime, key).add(tb, i);
    for (const { dim, ids, sums, first } of splits) {
      const id = DIMENSIONS[dim].id(tb, i);
      if (!ids.has(id)) continue;
      if (!first.has(id)) first.set(id, key.slice(0, 10));
      if (!compared.has(key)) continue;
      let own = sums.get(id);
      if (!own) sums.set(id, (own = new Map()));
      sumAt(own, key).add(tb, i);
    }
  }
  if (since && since < o.oldest) since = o.oldest;

  /** Whether the day an hour or day is of has a say: the ledger may hold its first day in part. */
  const counts = (key: string): boolean => {
    const day = key.slice(0, 10);
    return Boolean(since) && day >= since && day > o.oldest;
  };
  const before = (key: string, m: TrendMetric): number[] => {
    const out: number[] = [];
    for (let n = 1; n <= BACK; n++) {
      const at = back(key, n);
      if (counts(at)) out.push(byTime.get(at)?.[m] ?? 0);
    }
    return out;
  };

  /** The days before the range that have a say, and what `sums` came to in `list`'s hours on each. */
  const days = hours.length
    ? Array.from({ length: BACK }, (_, k) => k + 1).filter((n) => counts(back(hours[0][0], n)))
    : [];
  const onDays = (
    sums: ReadonlyMap<string, Sums>,
    list: readonly (readonly [string, number])[],
    m: TrendMetric,
    of: readonly number[] = days,
  ): number[] => of.map((n) => list.reduce((s, [key, share]) => s + share * (sums.get(back(key, n))?.[m] ?? 0), 0));

  const ahead: string[] = [];
  let rest: [string, number][] = [];
  if (today) {
    const end = dayStart(localDate(1, o.now, clock), clock);
    rest = hoursOf({ start: win.end, end }, clock);
    const last = times[times.length - 1];
    for (const [key] of rest) if (key > last) ahead.push(key);
  }

  const buckets = byMetric((m) => [...times, ...ahead].map((time) => bandOf(before(time, m))));
  if (!TREND_METRICS.some((m) => buckets[m].some(Boolean))) return undefined;
  const usual: UsageUsual = { days: BACK, buckets, ahead };
  if (!within || days.length < MIN_BACK) return usual;

  usual.days = days.length;
  usual.total = byMetric((m) => {
    const values = onDays(byTime, hours, m);
    return { ...(rangeOf(values) as UsualRange), below: values.filter((v) => v < o.shown[m]).length };
  });
  if (ahead.length) usual.day = byMetric((m) => rangeOf(onDays(byTime, rest, m), o.shown[m]) as UsualRange);
  usual.items = Object.fromEntries(
    splits.map(({ dim, ids, sums, first }) => [
      dim,
      Object.fromEntries(
        [...ids].flatMap((id): [string, Record<TrendMetric, UsualRange> | null][] => {
          // Days before a value's first use have no say in what is usual for it.
          const from = first.get(id) ?? "";
          const of = days.filter((n) => back(hours[0][0], n).slice(0, 10) >= from);
          if (!of.length) return [[id, null]];
          if (of.length < MIN_BACK) return [];
          return [[id, byMetric((m) => rangeOf(onDays(sums.get(id) ?? new Map(), hours, m, of)) as UsualRange)]];
        }),
      ),
    ]),
  );
  return usual;
}
