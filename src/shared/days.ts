// magpie's days and day clock, shared by the service and the page. Dates are YYYY-MM-DD; magpie's
// day of a date starts `shift` hours after that date's midnight, and hours are wall-clock hours, as
// on magpie's Usage page.
import { HOUR } from "./constants.ts";

export const pad2 = (n: number): string => String(n).padStart(2, "0");

/** The time a timestamp tells; null without one that can be read. */
export function msOf(iso: string | null | undefined): number | null {
  const v = Date.parse(iso || "");
  return Number.isFinite(v) ? v : null;
}

/** The UTC date of a time. */
export const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** The date `n` days after a YYYY-MM-DD date. */
export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Day of the week of a YYYY-MM-DD date, Monday 0. */
export const weekdayOf = (day: string): number => (new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7;

/** The Monday of a YYYY-MM-DD date's week. */
export const mondayOf = (day: string): string => addDays(day, -weekdayOf(day));

/** An offset magpie's zone had before its current one: until `until` (ms, exclusive), from the end of the era before. */
export interface ClockEra {
  until: number;
  offset: number | null;
}

/**
 * How magpie cuts its days, as the service keeps it: in this process's time zone (`offset` null) or
 * at a fixed UTC offset in minutes, with days starting `shift` hours after midnight (magpie's
 * dayStart). Hours stay wall-clock hours, as magpie's Usage page labels them. A zone other than this
 * process's that changed its offset (daylight saving) keeps the earlier offsets in `before`, oldest
 * first.
 */
export interface DayClock {
  offset: number | null;
  shift: number;
  before?: readonly ClockEra[];
}

/**
 * magpie's day clock as the service sends it to the page: wall-clock time at the fixed UTC `offset`
 * in minutes, or in the IANA `zone` without one, with days starting `shift` hours after midnight.
 * Offsets magpie's zone had earlier (daylight saving) are in `before`, oldest first; a null one is
 * wall-clock time in `zone`.
 */
export interface PageClock {
  zone?: string;
  offset?: number;
  before?: readonly ClockEra[];
  shift: number;
}

export const LOCAL_CLOCK: DayClock = Object.freeze({ offset: null, shift: 0 });

/** The clock's offset at `t`: null for the runtime's zone, or a page clock's `zone`. */
export function offsetAt(c: DayClock | PageClock, t: number): number | null {
  if (c.before) for (const e of c.before) if (t < e.until) return e.offset;
  return c.offset ?? null;
}

/** Minutes east of UTC at `t` of an offset as offsetAt() gives it for a DayClock. */
export const minutesOf = (offset: number | null, t: number): number => offset ?? -new Date(t).getTimezoneOffset();

export function sameClock(a: DayClock, b: DayClock): boolean {
  if (a.offset !== b.offset || a.shift !== b.shift) return false;
  const x = a.before || [];
  const y = b.before || [];
  return x.length === y.length && x.every((e, i) => e.until === y[i].until && e.offset === y[i].offset);
}

const zoneFormats = new Map<string, Intl.DateTimeFormat>();

function zoneFormat(zone: string): Intl.DateTimeFormat | null {
  let f = zoneFormats.get(zone);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat("en-US", {
        timeZone: zone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23",
      });
    } catch {
      return null;
    }
    zoneFormats.set(zone, f);
  }
  return f;
}

/**
 * Wall-clock date, hour, minute and second of `t`: at the clock's offset, else in a page clock's
 * zone, else in the runtime's zone.
 */
function wall(t: number, c: DayClock | PageClock): [string, number, number, number] {
  const offset = offsetAt(c, t);
  if (offset !== null) {
    const d = new Date(t + offset * 60000);
    const date = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
    return [date, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()];
  }
  const f = "zone" in c && c.zone ? zoneFormat(c.zone) : null;
  if (f) {
    const p: Record<string, string> = {};
    for (const { type, value } of f.formatToParts(t)) p[type] = value;
    return [`${p.year}-${p.month}-${p.day}`, Number(p.hour) % 24, Number(p.minute), Number(p.second)];
  }
  const d = new Date(t);
  const date = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  return [date, d.getHours(), d.getMinutes(), d.getSeconds()];
}

/** magpie's date, YYYY-MM-DD, `offset` days after that of `now`: hours before the day start belong to the day before. */
export function localDate(offset: number, now: number, c: DayClock | PageClock): string {
  const [date, hour] = wall(now, c);
  return addDays(date, offset - (hour < c.shift ? 1 : 0));
}

/** magpie's date of `t`. */
export const clockDate = (t: number, c: DayClock | PageClock): string => localDate(0, t, c);

/**
 * The clock as the page reads it, earlier offsets included: this process's zone by its IANA name,
 * else the current fixed offset.
 */
export function pageClock(c: DayClock): PageClock {
  const out: PageClock = { shift: c.shift };
  if (c.offset === null || c.before?.some((e) => e.offset === null)) {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (zone) out.zone = zone;
  }
  if (c.offset !== null) out.offset = c.offset;
  else if (!out.zone) out.offset = -new Date().getTimezoneOffset();
  if (c.before?.length) out.before = c.before;
  return out;
}

/** Wall-clock date (YYYY-MM-DD) of `t`. */
export const wallDate = (t: number, c: DayClock): string => wall(t, c)[0];

/** Wall-clock hour 0–23 of `t`. */
export const wallHour = (t: number, c: DayClock | PageClock): number => wall(t, c)[1];

/** When wall-clock `minutes` after midnight of calendar date `date` is, ms. */
export function wallTime(date: string, minutes: number, c: DayClock): number {
  const at = (offset: number | null): number =>
    offset === null
      ? new Date(`${date}T${pad2(Math.floor(minutes / 60))}:${pad2(minutes % 60)}:00`).getTime()
      : Date.parse(`${date}T00:00:00Z`) + minutes * 60000 - offset * 60000;
  const t = at(c.offset);
  if (!c.before?.length) return t;
  // A time in an earlier era is read with that era's offset, when it still falls in that era.
  const offset = offsetAt(c, t);
  if (offset === c.offset) return t;
  const earlier = at(offset);
  return offsetAt(c, earlier) === offset ? earlier : t;
}

/**
 * The time `n` calendar days before `t` at the same wall-clock time, which a change of the clock's offset between
 * them puts more or fewer than n × 24 hours back.
 */
export function daysBefore(t: number, n: number, c: DayClock): number {
  const [date, hour, minute] = wall(t, c);
  return wallTime(addDays(date, -n), hour * 60 + minute, c) + (t % 60000);
}

/** When a date of localDate() begins, ms. */
export function dayStart(day: string, c: DayClock): number {
  return wallTime(day, c.shift * 60, c);
}

/** When wall-clock "HH:MM" within magpie's day `day` is: times before the day start fall on the next date. */
export function dayTime(day: string, hhmm: string, c: DayClock): number {
  const minutes = Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
  return wallTime(minutes < c.shift * 60 ? addDays(day, 1) : day, minutes, c);
}

/** Start of the wall-clock hour of `t`. */
export function hourStart(t: number, c: DayClock): number {
  const offset = offsetAt(c, t);
  if (offset === null) return new Date(t).setMinutes(0, 0, 0);
  return t - ((((t + offset * 60000) % HOUR) + HOUR) % HOUR);
}

/** Hour bucket of `t`, "YYYY-MM-DDTHH:00" by the wall clock. */
export function hourKey(t: number, c: DayClock): string {
  const [date, hour] = wall(t, c);
  return `${date}T${pad2(hour)}:00`;
}

/** hourKey() from magpie's date and the wall-clock hour: hours before the day start fall on the next wall-clock date. */
export function rowHourKey(day: string, hour: number, c: DayClock): string {
  return `${hour < c.shift ? addDays(day, 1) : day}T${pad2(hour)}:00`;
}

/**
 * Wall-clock "YYYY-MM-DDTHH:MM:SS±HH:MM", as magpie writes its times: the page shows it in the
 * reader's zone, and Date.parse reads it back exactly.
 */
export function localStamp(ms: number, c: DayClock): string {
  const [date, h, m, s] = wall(ms, c);
  const off = minutesOf(offsetAt(c, ms), ms);
  const a = Math.abs(off);
  return `${date}T${pad2(h)}:${pad2(m)}:${pad2(s)}${off < 0 ? "-" : "+"}${pad2(Math.floor(a / 60))}:${pad2(a % 60)}`;
}

/** Minutes from the start of magpie's day to wall-clock "HH:MM", so that times within one day compare by it. */
export function dayMinutes(hhmm: string, shift: number): number {
  const m = Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
  return (m - shift * 60 + 1440) % 1440;
}

/**
 * The range of one hour bucket ("YYYY-MM-DDTHH…", wall-clock date and hour): magpie's day it falls on
 * and its wall-clock start and end; `toAt` is empty when the hour ends that day.
 */
export function hourRange(key: string, shift: number): { day: string; fromAt: string; toAt: string } {
  const date = key.slice(0, 10);
  const h = Number(key.slice(11, 13));
  const next = (h + 1) % 24;
  return {
    day: h < shift ? addDays(date, -1) : date,
    fromAt: `${pad2(h)}:00`,
    toAt: next === shift ? "" : `${pad2(next)}:00`,
  };
}
