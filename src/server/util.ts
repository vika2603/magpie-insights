// Small helpers shared by the service modules. No imports from other service modules, so every
// module can depend on this one without creating a cycle.

// magpie's day clock lives in shared/days.ts, which the page uses too.
import type { DayClock } from "../shared/days.ts";
import { localStamp } from "../shared/days.ts";

export type { ClockEra, DayClock } from "../shared/days.ts";
export {
  addDays,
  dayStart,
  daysBefore,
  dayTime,
  hourKey,
  hourStart,
  LOCAL_CLOCK,
  localDate,
  localStamp,
  minutesOf,
  offsetAt,
  pad2,
  pageClock,
  rowHourKey,
  sameClock,
  wallDate,
  wallHour,
  wallTime,
  weekdayOf,
} from "../shared/days.ts";

/**
 * A time as the AI assistant is given it: "YYYY-MM-DD HH:MM:SS ±HH:MM", the wall clock of `c`, which
 * the views use. A model reads this more reliably than an ISO time or one in UTC.
 */
export function modelStamp(ms: number, c: DayClock): string {
  const s = localStamp(ms, c);
  return `${s.slice(0, 10)} ${s.slice(11, 19)} ${s.slice(19)}`;
}

/** Masks fragments of upstream error messages that look like keys. */
export function maskKeys(s: unknown): string {
  return String(s || "").replace(/\b(sk|mstats|key)-[A-Za-z0-9_\-…]{6,}/g, "$1-***");
}

/** Rounds to `digits` decimals; null for null, undefined and non-finite input. */
export function round(v: unknown, digits = 2): number | null {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return null;
  return Number(Number(v).toFixed(digits));
}

/**
 * A 0..1 ratio as a percentage with two decimals, as the failures view shows a failure rate, and below
 * 0.1% with two significant digits, so a small rate keeps its size; null stays null.
 */
export function pctNum(v: number | null | undefined): number | null {
  if (v === null || v === undefined || !Number.isFinite(v)) return null;
  const pct = v * 100;
  return Math.abs(pct) >= 0.1 || pct === 0 ? round(pct, 2) : Number(pct.toPrecision(2));
}

/** Message of a caught value, which is not necessarily an Error. */
export function safeErrorMessage(e: unknown, fallback = ""): string {
  if (e instanceof Error) return e.message || fallback;
  if (e && typeof e === "object" && "message" in e && typeof e.message === "string") return e.message || fallback;
  return e === undefined || e === null ? fallback : String(e) || fallback;
}

/** `code` of a Node system error such as ENOENT; empty when absent. */
export function errorCode(e: unknown): string {
  return e && typeof e === "object" && "code" in e && typeof e.code === "string" ? e.code : "";
}

/** Cooldowns from magpie's trace (`lifted`: account → ISO time) that have not expired yet. */
export function activeCooldowns(
  lifted: Record<string, string> | null | undefined,
  now = Date.now(),
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, until] of Object.entries(lifted || {})) {
    const ms = Date.parse(until || "");
    if (Number.isFinite(ms) && ms > now) out[k] = until;
  }
  return out;
}
