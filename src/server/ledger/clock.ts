// magpie's day clock as its pages show it. Its requests API cuts days in its own time zone (Settings ›
// Usage › Time zone, else its computer's) from its day start, and ignores a `tz` parameter. The
// ledger reads that clock from the series of magpie's pages (readClock), and a refetched day
// replaces exactly the span magpie's page covers (daySpan).
import { HOUR } from "../../shared/constants.ts";
import type { RequestsResponse, SeriesPoint } from "../magpie.ts";
import type { DayClock } from "../util.ts";
import { addDays, minutesOf, offsetAt } from "../util.ts";

const ZONED = /^(\d{4}-\d{2}-\d{2})T(\d{2}):\d{2}:\d{2}(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * magpie's day clock as a point of an hourly series shows it: the time is in magpie's day zone (its
 * time zone moved back by its day start, internal/dayzone) and the label is the wall-clock hour.
 * Null for other points.
 */
function clockOf(point: SeriesPoint): DayClock | null {
  const m = ZONED.exec(point.time || "");
  if (!m || !/^\d{2}$/.test(point.label || "")) return null;
  const shift = (Number(point.label) - Number(m[2]) + 24) % 24;
  // magpie's dayStart is 0 to 6 (dayzone.MaxStart).
  if (shift > 6) return null;
  const zone = m[3] === "Z" ? 0 : (m[3][0] === "-" ? -1 : 1) * (Number(m[3].slice(1, 3)) * 60 + Number(m[3].slice(4)));
  const offset = zone + shift * 60;
  // At this process's own offset magpie keeps this computer's days, daylight saving included.
  return { offset: offset === -new Date(Date.parse(point.time)).getTimezoneOffset() ? null : offset, shift };
}

/**
 * The span [start, end) of the day a one-day page of magpie covers, from its hourly series: from
 * its first point to the next midnight of magpie's day zone, at most an hour past its last point.
 * Null without a series.
 */
export function daySpan(res: RequestsResponse): [number, number] | null {
  const s = res.series || [];
  const first = ZONED.exec(s[0]?.time || "");
  const last = ZONED.exec(s[s.length - 1]?.time || "");
  if (!first || !last) return null;
  const next = Date.parse(`${addDays(first[1], 1)}T00:00:00${last[3]}`);
  return [Date.parse(s[0].time), Math.min(next, Date.parse(s[s.length - 1].time) + HOUR)];
}

/** A stretch of a clock's offset: from `from` (ms) to the next stretch, the first from -Infinity. */
interface Stretch {
  from: number;
  offset: number | null;
}

function stretchesOf(c: DayClock): Stretch[] {
  const out: Stretch[] = [];
  let from = Number.NEGATIVE_INFINITY;
  for (const e of c.before || []) {
    out.push({ from, offset: e.offset });
    from = e.until;
  }
  out.push({ from, offset: c.offset });
  return out;
}

function clockFrom(stretches: readonly Stretch[], shift: number): DayClock {
  const merged: Stretch[] = [];
  for (const s of stretches) if (!merged.length || merged[merged.length - 1].offset !== s.offset) merged.push(s);
  const { offset } = merged[merged.length - 1];
  if (merged.length === 1) return { offset, shift };
  return {
    offset,
    shift,
    before: merged.slice(0, -1).map((s, i) => ({ until: merged[i + 1].from, offset: s.offset })),
  };
}

/** `c` with its offsets in [from, to) replaced by `inner`, whose first stretch starts at `from`. */
function withStretches(c: DayClock, from: number, to: number, inner: readonly Stretch[]): DayClock {
  const old = stretchesOf(c);
  const out = old.filter((s) => s.from < from);
  out.push(...inner);
  if (to < Number.POSITIVE_INFINITY) out.push({ from: to, offset: offsetAt(c, to) }, ...old.filter((s) => s.from > to));
  return clockFrom(out, c.shift);
}

/** A clock read from a page, the span [from, to) whose rows it dates anew, and how far it reaches. */
interface ClockReading {
  clock: DayClock;
  from: number;
  to: number;
  seen: number;
}

/**
 * magpie's clock after reading a page's hourly series, given the clock `c` read from pages up to
 * `seen` (0 when none was read). magpie cuts days in a real time zone, so a past day keeps the
 * offset it had, daylight saving included (internal/dayzone): a page sets the offsets of the span
 * it shows, and the newest page also the offset from then on. A day start other than `c`'s, or a
 * step of more than an hour since the page read before, is another time zone in magpie's settings,
 * by which magpie cuts its past days anew too. Null for a page without an hourly series.
 */
export function readClock(c: DayClock, seen: number, series: readonly SeriesPoint[] | undefined): ClockReading | null {
  const inner: Stretch[] = [];
  let shift = c.shift;
  let last = Number.NEGATIVE_INFINITY;
  for (const p of series || []) {
    const k = clockOf(p);
    const t = Date.parse(p.time);
    if (!k || !Number.isFinite(t)) continue;
    if (!inner.length || inner[inner.length - 1].offset !== k.offset) inner.push({ from: t, offset: k.offset });
    shift = k.shift;
    last = t;
  }
  if (!inner.length) return null;
  const from = inner[0].from;
  const to = last + HOUR;
  const whole = (): ClockReading => ({
    clock: clockFrom([{ from: Number.NEGATIVE_INFINITY, offset: inner[0].offset }, ...inner.slice(1)], shift),
    from: Number.NEGATIVE_INFINITY,
    to: Number.POSITIVE_INFINITY,
    seen: Math.max(seen, to),
  });
  if (!seen || shift !== c.shift) return whole();
  if (to < seen) return { clock: withStretches(c, from, to, inner), from, to, seen };
  const before = offsetAt(c, from - 1);
  if (Math.abs(minutesOf(before, from) - minutesOf(inner[0].offset, from)) > 60) return whole();
  return {
    clock: withStretches(c, from, Number.POSITIVE_INFINITY, inner),
    from,
    to: Number.POSITIVE_INFINITY,
    seen: to,
  };
}
