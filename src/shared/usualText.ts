// How the range Usage shows compares with what is usual for it (server/views/usual.ts), and what a split by session or
// subagent comes to, in sentences: under the head of the trend and in the AI's snapshot.
import type { DimensionId, TrendMetric } from "./constants.ts";
import { fmtCount, fmtMetric, fmtMoney, fmtPct } from "./format.ts";
import { t } from "./i18n.ts";
import type { FilterState } from "./types.ts";
import { CORE_SHARE, type UsageData, type UsualRange } from "./views.ts";

/** Where a value lies against what is usual; "" where nothing says. */
export type Standing = "above" | "below" | "within" | "";

export function standingOf(v: number, u: UsualRange | null | undefined): Standing {
  if (!u) return "";
  if (v > u.hi) return "above";
  return v < u.lo ? "below" : "within";
}

/** An amount as exact as a range is meant: cents only under $10. */
const fmtAbout = (m: TrendMetric, v: number): string =>
  m === "cost" && v >= 10 ? `$${Math.round(v).toLocaleString("en-US")}` : fmtMetric(m, v);

/** A range in words; its one value where both ends read the same. */
export function usualRangeText(m: TrendMetric, u: Pick<UsualRange, "lo" | "hi">): string {
  const [lo, hi] = [fmtAbout(m, u.lo), fmtAbout(m, u.hi)];
  return lo === hi ? hi : `${lo}–${hi}`;
}

/** A value of the split shown, as the trend ranks them. */
export interface SplitItem {
  id: string;
  name: string;
  value: number;
}

export interface UsualReading {
  standing: Standing;
  /** How the range compares. */
  main: string;
  /** What the difference comes from, and what the day will come to. */
  more: string[];
}

/** Days named in the sentence at most. */
const MAX_DAYS = 5;
/** A value is named from this share of what the whole is above its usual. */
const MAIN_SHARE = 0.2;
/** Sessions from which on it says something that few of them make up most of the cost. */
const MIN_SESSIONS = 10;
/** Ranges that began at a set hour and go on until now. */
const SO_FAR: readonly (FilterState["range"] | undefined)[] = ["today", "tonight", undefined];
/** Ranges that ended before today. */
const OVER: readonly (FilterState["range"] | undefined)[] = ["yesterday", "custom"];

function totalText(standing: Standing, soFar: boolean, p: Record<string, string | number>): string {
  if (soFar) {
    if (standing === "above")
      return t("{value} so far, above the usual {range} by this time; {below} of the {days} days before had less.", p);
    if (standing === "below")
      return t("{value} so far, below the usual {range} by this time; {below} of the {days} days before had less.", p);
    return t("{value} so far, within the usual {range} by this time; {below} of the {days} days before had less.", p);
  }
  if (standing === "above")
    return t("{value}, above the usual {range} for these hours; {below} of the {days} days before had less.", p);
  if (standing === "below")
    return t("{value}, below the usual {range} for these hours; {below} of the {days} days before had less.", p);
  return t("{value}, within the usual {range} for these hours; {below} of the {days} days before had less.", p);
}

/** The value most of what the range is above its usual comes from, with its own usual; "" where none stands out. */
function driverText(d: UsageData, m: TrendMetric, dim: DimensionId, items: readonly SplitItem[]): string {
  const total = d.usual?.total?.[m];
  const own = d.usual?.items?.[dim];
  if (!total || !own) return "";
  const above = items.flatMap((x) => {
    const u = own[x.id];
    if (u === undefined || (u && standingOf(x.value, u[m]) !== "above")) return [];
    return [{ x, u, by: x.value - (u?.[m].mid ?? 0) }];
  });
  const most = above.sort((a, b) => b.by - a.by)[0];
  if (!most || most.by < MAIN_SHARE * (d.kpi[m] - total.mid)) return "";
  const p = { name: most.x.name, value: fmtAbout(m, most.x.value) };
  return most.u
    ? t("Most of it is {name}: {value}, usually about {usual}.", { ...p, usual: fmtAbout(m, most.u[m].mid) })
    : t("Most of it is {name}: {value}, not used in the days before.", p);
}

/** The days of a range by day that came to more than usual; today, not over yet, is left out. */
function daysText(d: UsageData, m: TrendMetric, over: boolean): string {
  const usual = d.usual;
  if (d.bucket !== "day" || !usual) return "";
  const whole = d.buckets.slice(0, over ? undefined : -1).flatMap((b, i) => {
    const u = usual.buckets[m][i];
    return u ? [{ day: b.time.slice(5), above: standingOf(b[m], u) === "above" }] : [];
  });
  if (!whole.length) return "";
  const above = whole.filter((x) => x.above).map((x) => x.day);
  if (!above.length) return t("None of the {days} days came to more than usual.", { days: whole.length });
  const p = { n: above.length, days: whole.length, list: above.slice(0, MAX_DAYS).join(t(", ")) };
  return above.length > MAX_DAYS
    ? t("{n} of {days} days came to more than usual: {list} and {more} more.", { ...p, more: above.length - MAX_DAYS })
    : t("{n} of {days} days came to more than usual: {list}.", p);
}

/** What a split by session or subagent comes to: the few sessions most of the cost is of, or the subagents' own. */
export function splitText({ trend, kpi }: UsageData): string {
  const s = trend?.subagents;
  if (s) {
    const p = {
      n: fmtCount(s.count),
      cost: fmtMoney(s.cost),
      share: fmtPct(kpi.cost ? s.cost / kpi.cost : 0, 0),
      name: s.top.name,
    };
    return s.sessions > 1
      ? t("{n} subagents came to {cost} ({share}) in {sessions} sessions, {top} of it in “{name}”.", {
          ...p,
          sessions: s.sessions,
          top: fmtMoney(s.top.cost),
        })
      : t("{n} {n:subagent|subagents} came to {cost} ({share}), all in the session “{name}”.", p);
  }
  const core = trend?.core;
  if (!core || core.count < MIN_SESSIONS) return "";
  return t("{few} of the {count} sessions make up {share} of the cost.", {
    few: core.few,
    count: fmtCount(core.count),
    share: fmtPct(CORE_SHARE, 0),
  });
}

/** Usage's metric `m` against what is usual; `items` are the values of the split shown, of dimension `dim`. */
export function usualReading(
  d: UsageData,
  range: FilterState["range"] | undefined,
  m: TrendMetric,
  dim: DimensionId,
  items: readonly SplitItem[],
): UsualReading | null {
  const usual = d.usual;
  if (!usual) return null;
  const total = usual.total?.[m];
  if (!total) {
    const main = daysText(d, m, OVER.includes(range));
    return main ? { standing: "", main, more: [] } : null;
  }
  const standing = standingOf(d.kpi[m], total);
  const day = usual.day?.[m];
  return {
    standing,
    main: totalText(standing, SO_FAR.includes(range), {
      value: fmtAbout(m, d.kpi[m]),
      range: usualRangeText(m, total),
      below: total.below,
      days: usual.days,
    }),
    more: [
      standing === "above" ? driverText(d, m, dim, items) : "",
      day ? t("If the rest of the day goes as usual, it comes to {range}.", { range: usualRangeText(m, day) }) : "",
    ].filter(Boolean),
  };
}
