import type { ViewId } from "../shared/constants";
import { FILTERS, HOUR as HOUR_MS, OTHER } from "../shared/constants";
import type { PageClock } from "../shared/days";
import { addDays, clockDate, hourRange, pad2, wallHour } from "../shared/days";
import { filterValueOf } from "../shared/filters";
import {
  fmtAbout,
  fmtChange,
  fmtClock,
  fmtCompact,
  fmtCount,
  fmtDayName,
  fmtLarge,
  fmtMetric,
  fmtMoney,
  fmtMs,
  fmtPct,
  fmtRangeName,
  fmtTtft,
  fmtUntil,
} from "../shared/format";
import { t } from "../shared/i18n";
import type { FilterState, LoadedPage, Stat } from "../shared/types";
import type { UrlChanges } from "./urlState";

export {
  fmtAbout,
  fmtChange,
  fmtClock,
  fmtCompact,
  fmtCount,
  fmtDayName,
  fmtLarge,
  fmtMetric,
  fmtMoney,
  fmtMs,
  fmtPct,
  fmtRangeName,
  fmtTtft,
  fmtUntil,
};

export const VIS_COLORS = [
  "var(--s1)",
  "var(--s2)",
  "var(--s3)",
  "var(--s4)",
  "var(--s5)",
  "var(--s6)",
  "var(--s7)",
  "var(--s8)",
] as const;

export function fmtAgo(iso: string | null | undefined): string {
  if (!iso) return "";
  const msVal = Date.now() - Date.parse(iso);
  if (!Number.isFinite(msVal)) return "";
  const d = msVal / 86400000;
  if (msVal < 60000) return t("Just now");
  if (msVal < 3600000) return t("{n}m ago", { n: Math.round(msVal / 60000) });
  if (d < 1) return t("{n}h ago", { n: Math.round(msVal / 3600000) });
  return t("{n}d ago", { n: Math.floor(d) });
}

export function fmtDuration(v: number | null | undefined): string {
  if (!v || v < 1000) return t("<1s");
  if (v < 60000) return t("{n}s", { n: Math.round(v / 1000) });
  if (v < 3600000) return t("{n}m", { n: Math.round(v / 60000) });
  return t("{n}h", { n: (v / 3600000).toFixed(1) });
}

/** When something began and ended, with the date said once when both are on one day: "12-24 09:24–11:38". */
export function fmtSpan(from: string, to: string): string {
  const [a, b] = [fmtClock(from), fmtClock(to)];
  if (a === b) return a;
  return a.slice(0, 5) === b.slice(0, 5) ? `${a}–${b.slice(6)}` : `${a} – ${b}`;
}

export function fmtChartVal(val: number | null | undefined, unit?: string, valueText?: string): string {
  if (valueText) return valueText;
  if (val === null || val === undefined || !Number.isFinite(Number(val))) return "—";
  const v = Number(val);
  if (unit === "usd" || unit === "$") return fmtMoney(v);
  if (unit === "tokens" || unit === "tok") return fmtCompact(v);
  if (unit === "pct" || unit === "%") return `${Math.round(v * 10) / 10}%`;
  if (unit === "ms") return fmtMs(v);
  if (unit === "count") return fmtCount(v);
  return unit ? `${fmtCount(v)} ${unit}` : fmtCount(v);
}

/** The finest step of a chart axis in `unit`, as finely as fmtChartVal writes such values: whole but for costs and shares. */
function axisLeast(unit?: string): number {
  if (unit === "usd" || unit === "$") return 0.0001;
  if (unit === "pct" || unit === "%") return 0.1;
  return 1;
}

/**
 * The top of a chart axis for values up to `max`, whose ticks sit at none, half and all of it: an even multiple of a
 * step of 1, 2 or 5 × 10^n near a tenth of `max`, so the middle tick is a multiple of the step too. The step is never
 * finer than the chart writes values in `unit`.
 */
export function axisScale(max: number, unit?: string): { top: number; step: number } {
  const want = Math.max(max > 0 ? max / 10 : 0, axisLeast(unit));
  const p = 10 ** Math.floor(Math.log10(want) + 1e-9);
  const step = [1, 2, 5, 10].map((x) => x * p).find((x) => x >= want * (1 - 1e-9)) ?? 10 * p;
  const n = Math.max(1, Math.ceil(max / step - 1e-9));
  return { top: (n + (n % 2)) * step, step };
}

/**
 * A chart axis label in the value's unit, for an axis of ticks `step` apart: compact from a thousand on ($1.2K, $1K),
 * else with the step's decimals, never in exponents.
 */
export function fmtAxisVal(v: number, unit: string | undefined, step: number): string {
  if (unit === "ms") return fmtMs(v);
  let n = "0";
  if (Math.abs(v) >= 1000) n = fmtCompact(v).replace(/\.0(?=[KM]$)/, "");
  else if (v) n = v.toFixed(Math.max(0, -Math.floor(Math.log10(step) + 1e-9)));
  if (unit === "usd" || unit === "$") return `$${n}`;
  if (unit === "pct" || unit === "%") return `${n}%`;
  if (!unit || unit === "tokens" || unit === "tok" || unit === "count") return n;
  return `${n} ${unit}`;
}

// magpie's day clock from the latest page state (App sets it); until then the reader's own days.
let clock: PageClock = { shift: 0 };

export function setPageClock(c: PageClock): void {
  clock = c;
}

/** The hour magpie's days start at. */
export const dayShift = (): number => clock.shift;

/** magpie's date (YYYY-MM-DD) at `t`, by default now. */
export const magpieDate = (t = Date.now()): string => clockDate(t, clock);

/** magpie's first date in range `f` (as the service's windowOf cuts it); "" for all time. */
export function firstDay(f: FilterState, now = Date.now()): string {
  const today = magpieDate(now);
  switch (f.range) {
    case "all":
      return "";
    case "30d":
      return addDays(today, -29);
    case "7d":
      return addDays(today, -6);
    case "yesterday":
      return addDays(today, -1);
    case "24h":
      return magpieDate(now - 24 * HOUR_MS);
    case "hours":
      return magpieDate(now - (f.hours ?? 0) * HOUR_MS);
    case "tonight":
      // From the latest 18:00 on magpie's wall clock; the service sends that start once the view is built.
      return magpieDate(f.start ?? now - (18 - clock.shift) * HOUR_MS);
    case "custom":
      return f.from || today;
    default:
      return today;
  }
}

/** Where the Tonight range starts: the latest 18:00 on magpie's wall clock, as the service's parseFilter sets it. */
export const tonightStart = (now = Date.now()): string =>
  wallHour(now, clock) >= 18 ? t("From 18:00 today until now") : t("From 18:00 yesterday until now");

/** magpie's last date in range `f`. */
export function lastDay(f: FilterState, now = Date.now()): string {
  const today = magpieDate(now);
  if (f.range === "yesterday") return addDays(today, -1);
  if (f.range === "custom" && f.to && f.to < today) return f.to;
  return today;
}

/** Calendar date of a Date in the reader's zone; for calendar arithmetic, not for an instant's day. */
export function dayKey(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function periodName(p?: string): string {
  const map: Record<string, string> = {
    day: t("Daily limit"),
    week: t("Weekly limit"),
    month: t("Monthly limit"),
    total: t("Total limit"),
  };
  return (p && map[p]) || p || "";
}

/** A gateway key limit's period as a phone's row names it ("Day", "Month"); periodName gives its full name. */
export function periodShort(p?: string): string {
  const map: Record<string, string> = {
    day: t("Day@@short limit name"),
    week: t("Week@@short limit name"),
    month: t("Month@@short limit name"),
    total: t("Total@@short limit name"),
  };
  return (p && map[p]) || periodName(p);
}

/** `name` put in the words `names` gives it, or a name it starts with followed by the rest as sent; else null. */
function knownName(name: string, names: Record<string, string>): string | null {
  if (Object.hasOwn(names, name)) return names[name];
  const known = Object.keys(names).find((k) => name.startsWith(`${k} `));
  return known ? `${names[known]}${name.slice(known.length)}` : null;
}

/**
 * A quota window's name as magpie sends it, in the page's language. A name that starts with a known one, such as
 * "7 days Opus", keeps the rest as sent; any other name, such as a model's, is shown as sent.
 */
export function quotaWindowName(name: string): string {
  const names: Record<string, string> = {
    "5 hours": t("5 hours"),
    "7 days": t("7 days"),
    Day: t("Day"),
    Week: t("Week"),
    Month: t("Month"),
    Daily: t("Daily"),
    Weekly: t("Weekly"),
    Monthly: t("Monthly"),
    Window: t("Window"),
    Credits: t("Credits"),
    "Total credits": t("Total credits"),
    "Extra credits": t("Extra credits"),
    "Extra usage": t("Extra usage"),
    Images: t("Images"),
  };
  return knownName(name, names) ?? name;
}

/** A quota window's name as a phone's row shows it ("5h", "7d", "Total"); a name without a short form as in full. */
export function quotaWindowShort(name: string): string {
  const names: Record<string, string> = {
    "5 hours": t("5h@@short quota window name"),
    "7 days": t("7d@@short quota window name"),
    "Total credits": t("Total@@short quota window name"),
    "Extra credits": t("Extra@@short quota window name"),
    "Extra usage": t("Extra@@short quota window name"),
  };
  return knownName(name, names) ?? quotaWindowName(name);
}

/** Levels past which a figure is worth a look. */
const WARN_AT: Partial<Record<string, (v: number) => boolean>> = {
  avgCost: (v) => v >= 0.2,
  hitRate: (v) => v < 0.78,
  failureRate: (v) => v >= 0.05,
};

/**
 * Whether figure `m` of a row is worth a look: a cost per request of $0.20 or more, a cache hit rate under 78% or
 * a failure rate of 5% or more, in a row of at least 10 requests and 1% of `totalCost`.
 */
export function warns(m: string, s: Stat, totalCost: number): boolean {
  const past = WARN_AT[m];
  const v = s[m as keyof Stat];
  // Neither read nor written, it is a model or provider without a cache.
  if (m === "hitRate" && !s.cacheRead && !s.cacheWrite) return false;
  return past !== undefined && s.calls >= 10 && s.cost >= totalCost * 0.01 && typeof v === "number" && past(v);
}

/** A metric's value in at most three significant digits where the page is narrow: money shortened, the rest as usual. */
export function fmtShort(m: string, v: number | null | undefined): string {
  if (!(m === "cost" || m === "avgCost" || m === "costPerMTok") || v === null || v === undefined)
    return fmtMetric(m, v);
  const a = Math.abs(v);
  if (a < 1e-9) return "$0";
  const sign = v < 0 ? "-" : "";
  if (a >= 1e6) return `${sign}$${Number((a / 1e6).toPrecision(3))}M`;
  if (a >= 1e3) return `${sign}$${Number((a / 1e3).toPrecision(3))}k`;
  return `${sign}$${Number(a.toPrecision(3))}`;
}

export function filterOf(dim: string, id: string): UrlChanges | null {
  if (!id || id === OTHER) return null;
  if ((FILTERS as readonly string[]).includes(dim)) return { [dim]: filterValueOf(id) };
  if (dim === "day") return { period: "custom", from: id, to: id, fromAt: null, toAt: null, hours: null };
  if (dim === "week") {
    // The id is the week's Monday; a date range may not end after today.
    const today = magpieDate();
    let to = addDays(id, 6);
    if (to > today) to = today;
    return { period: "custom", from: id, to, fromAt: null, toAt: null, hours: null };
  }
  if (dim === "hour") return hourFilter(id);
  return null;
}

/** The custom range of one hour bucket ("YYYY-MM-DDTHH:00", wall-clock date and hour). */
export function hourFilter(key: string): UrlChanges {
  const { day, fromAt, toAt } = hourRange(key, clock.shift);
  return { period: "custom", from: day, to: day, fromAt, toAt: toAt || null, hours: null };
}

/** Model allow-list text: null/undefined means unrestricted, an empty list means nothing is allowed. */
export function fmtModelList(models: string[] | null | undefined, allText: string): string {
  if (!models) return allText;
  return models.length ? models.join(", ") : t("Unavailable models");
}

export function niceStep(raw: number): number {
  if (!(raw > 0)) return 1;
  const p = 10 ** Math.floor(Math.log10(raw));
  const f = raw / p;
  let m = 10;
  if (f <= 1) m = 1;
  else if (f <= 2) m = 2;
  else if (f <= 2.5) m = 2.5;
  else if (f <= 5) m = 5;
  return m * p;
}

/** A page of any one view that has its data. */
export type AnyLoadedPage = { [V in ViewId]: LoadedPage<V> }[ViewId];
