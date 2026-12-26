// Formatters shared by the page (src/ui/format.ts) and the AI snapshot (src/shared/viewport.ts): the
// snapshot describes the page, so it writes every value as the page shows it. Runs in Node and the browser.
import { PERIODS } from "./constants.ts";
import { pad2 } from "./days.ts";
import { currentLang, localeTag, t } from "./i18n.ts";
import type { FilterState } from "./types.ts";

/**
 * A value with nothing to show. The page reads its data as JSON, which turns NaN and ±Infinity into
 * null, while the service builds the snapshot from the data before it is serialized; both treat them alike.
 */
const missing = (v: number | null | undefined): v is null | undefined =>
  v === null || v === undefined || !Number.isFinite(Number(v));

export function fmtCount(n: number | null | undefined): string {
  if (missing(n)) return "—";
  return Math.round(Number(n)).toLocaleString("en-US");
}

export function fmtCompact(n: number | null | undefined): string {
  const v = missing(n) ? 0 : Number(n);
  const a = Math.abs(v);
  if (a >= 1e9) return `${(v / 1e9).toFixed(2).replace(/\.00$/, "")}B`;
  if (a >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (a >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return String(Math.round(v));
}

/** A large count in the units of the reader's language: thousands, or ten thousands in Chinese. */
export function fmtLarge(n: number): string {
  if (currentLang() !== "zh") return fmtCompact(n);
  const short = (v: number) => (v >= 100 ? fmtCount(v) : String(Math.round(v * 10) / 10));
  if (n >= 1e8) return t("{n} hundred million", { n: short(n / 1e8) });
  if (n >= 1e4) return t("{n} ten thousand", { n: short(n / 1e4) });
  return fmtCount(n);
}

/**
 * A count of tokens as models' windows are named: 200K, 128K for 131,072, 1M for 1,000,000 or 1,048,576, 1.05M. A
 * power of two counts in binary thousands, as windows of 2^n tokens are named.
 */
export function fmtTokens(n: number): string {
  const v = Math.max(0, Math.round(n));
  const binary = v >= 1024 && Number.isInteger(Math.log2(v));
  if (v >= 999_500) return `${Number((binary ? v / 1_048_576 : v / 1e6).toFixed(2))}M`;
  if (v >= 1000) return `${Math.round(binary ? v / 1024 : v / 1000)}K`;
  return String(v);
}

export function fmtMoney(n: number | null | undefined): string {
  const v = missing(n) ? 0 : Number(n);
  const a = Math.abs(v);
  // Under a billionth of a dollar is what a subtraction of costs leaves over (about 1e-17), not a cost.
  if (a < 1e-9) return "$0";
  // What four decimals would write as $0.0000 is still a cost, so it reads as a bound, as "<1s" does.
  if (a < 0.00005) return v > 0 ? "<$0.0001" : "-<$0.0001";
  if (a < 0.01) return `$${v.toFixed(4)}`;
  return `$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * A relative change as a signed percentage. A rise to ten times or more reads as the multiple ("×12"), which a
 * percentage of four digits or more tells less plainly; a fall of ten times the value or more reads −>999%.
 */
export function fmtChange(ratio: number, digits = 0): string {
  if (ratio + 1 >= 10) return t("×{n}@@a rise to n times the value", { n: fmtCount(ratio + 1) });
  const sign = ratio >= 0 ? "+" : "−";
  const a = Math.abs(ratio);
  return `${sign}${a >= 10 ? ">999%" : `${(a * 100).toFixed(digits)}%`}`;
}

export function fmtPct(v: number | null | undefined, digits = 1): string {
  if (missing(v)) return "—";
  const least = 10 ** -digits;
  if (v > 0 && v * 100 < least / 2) return `<${least}%`;
  return `${(v * 100).toFixed(digits)}%`;
}

const ZONED = /(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * "MM-DD HH:MM" of a time. One with its zone, as the service and magpie send times, is shown in the
 * reader's zone, as magpie's Usage page shows them; an hour bucket ("YYYY-MM-DDTHH:00") as written.
 */
export function fmtClock(iso: string | null | undefined): string {
  if (!iso) return "";
  const s = String(iso);
  const ms = ZONED.test(s) ? Date.parse(s) : Number.NaN;
  if (!Number.isFinite(ms)) return s.slice(5, 16).replace("T", " ");
  const d = new Date(ms);
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function fmtUntil(iso: string | null | undefined): string {
  if (!iso) return "";
  const msVal = Date.parse(iso) - Date.now();
  if (!Number.isFinite(msVal)) return "";
  if (msVal <= 0) return t("Already reset");
  const h = msVal / 3600000;
  if (h < 1) return t("in {n}m", { n: Math.max(1, Math.round(msVal / 60000)) });
  if (h < 48) return t("in {n}h", { n: h.toFixed(h < 10 ? 1 : 0) });
  return t("in {n}d", { n: Math.round(h / 24) });
}

/** Seconds from which fmtMs gives minutes and seconds. */
const IN_MINUTES = 120;

export function fmtMs(n: number | null | undefined): string {
  if (missing(n)) return "—";
  const v = Number(n);
  if (v < 1000) return t("{n} ms", { n: Math.round(v) });
  const s = Math.round(v / 1000);
  if (s >= IN_MINUTES) return t("{m}m {s}s", { m: Math.floor(s / 60), s: s % 60 });
  return t("{n}s", { n: v >= 10000 ? s : (v / 1000).toFixed(1) });
}

/** An estimate in dollars: without cents from $100 on, where they would claim a precision it does not have. */
export const fmtAbout = (v: number): string => (v >= 100 ? `$${fmtCount(Math.round(v))}` : fmtMoney(v));

/** One request's time to first token, which is recorded as 0 where nobody measured it, as in agents' own files. */
export const fmtTtft = (ms: number): string => fmtMs(ms || null);

/**
 * A duration in the unit and precision fmtMs writes `like` in: a change beside the value it changed reads as that
 * value does, "+0.4s" beside "2.1s" and not "+425 ms".
 */
export function fmtMsLike(v: number, like: number): string {
  const a = Math.abs(like);
  return a >= 1000 ? t("{n}s", { n: (v / 1000).toFixed(a >= 10000 ? 0 : 1) }) : t("{n} ms", { n: Math.round(v) });
}

export function fmtMetric(m: string, v: number | null | undefined): string {
  if (missing(v)) return "—";
  if (m === "cost" || m === "avgCost" || m === "costPerMTok") return fmtMoney(v);
  if (m === "hitRate" || m === "failureRate") return fmtPct(v);
  if (["avgQueue", "avgTtft", "p50Ttft", "p95Ttft", "avgMs", "p50Ms", "p95Ms"].includes(m)) return fmtMs(v);
  if (m === "tps") return t("{n} token/s", { n: fmtCount(v) });
  if (["tokens", "avgOutput", "input", "output", "cacheRead", "cacheWrite", "reasoning", "avgContext"].includes(m))
    return fmtCompact(v);
  if (m === "readWrite") return v.toFixed(1);
  return fmtCount(v);
}

/** A calendar date (YYYY-MM-DD) without the year: "12-03" in Chinese, "Dec 3" in English. */
function fmtMonthDay(date: string): string {
  if (currentLang() !== "en") return date.slice(5);
  return new Date(`${date}T00:00:00`).toLocaleDateString(localeTag(), { month: "short", day: "numeric" });
}

/** A calendar date (YYYY-MM-DD) with its weekday, without the year. */
export function fmtDayName(date: string): string {
  const day = new Date(`${date}T00:00:00`);
  if (currentLang() === "en") {
    return day.toLocaleDateString(localeTag(), { weekday: "short", month: "short", day: "numeric" });
  }
  return `${date.slice(5)} ${day.toLocaleDateString(localeTag(), { weekday: "short" })}`;
}

export function fmtRangeName(filter?: Partial<FilterState> | null): string {
  const f: Partial<FilterState> = filter || {};
  if (f.range === "hours") return t("Last {n}h", { n: f.hours ?? 6 });
  if (f.range === "custom" && f.from && f.to) {
    const a = `${fmtMonthDay(String(f.from))}${f.fromAt ? ` ${f.fromAt}` : ""}`;
    const b = `${fmtMonthDay(String(f.to))}${f.toAt ? ` ${f.toAt}` : ""}`;
    return f.from === f.to && !f.fromAt && !f.toAt ? fmtDayName(f.from) : t("{from} to {to}", { from: a, to: b });
  }
  const label = PERIODS.find(([id]) => id === f.range)?.[1];
  return label ? t(label) : t("Today");
}
