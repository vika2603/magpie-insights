// The address of the page's view that shows what the assistant read: a lookup's or a dashboard panel's own range and
// filters, so that its figures can be checked and followed further there.
import { FILTERS } from "../../shared/constants.ts";
import { addDays, clockDate, dayMinutes, dayStart, localStamp } from "../../shared/days.ts";
import type { FilterState, TimeWindow, ViewLink } from "../../shared/types.ts";
import type { DayClock } from "../util.ts";
import { filtersOf } from "./filter.ts";
import type { ViewContext } from "./types.ts";

type Params = Record<string, string>;

const MINUTE = 60_000;

const timeOf = (t: number, clock: DayClock): string => localStamp(t, clock).slice(11, 16);

/** From `start` to the end of magpie's day `to`, with the time of day where it begins within one, to the minute. */
export function rangeFrom(start: number, to: string, clock: DayClock): Params {
  const time = timeOf(start, clock);
  const from = { period: "custom", from: clockDate(start, clock), to };
  return dayMinutes(time, clock.shift) ? { ...from, fromAt: time } : from;
}

/** The days a window covers, with a time of day where it begins or ends within one, to the minute. */
function covered({ start, end }: TimeWindow, clock: DayClock): Params {
  const to = clockDate(end - 1, clock);
  const endsAt = Math.ceil(end / MINUTE) * MINUTE;
  const range = rangeFrom(start, to, clock);
  return clockDate(endsAt, clock) === to ? { ...range, toAt: timeOf(endsAt, clock) } : range;
}

/** The range as the page's address names it; null for N whole days, which it has no name for. */
function asked(ui: FilterState): Params | null {
  if (ui.range === "days") return null;
  if (ui.range === "hours") return { period: "hours", hours: String(ui.hours) };
  if (ui.range !== "custom") return { period: ui.range };
  const { from = "", to = "", fromAt = "", toAt = "" } = ui;
  return { period: "custom", from, to, ...(fromAt ? { fromAt } : {}), ...(toAt ? { toAt } : {}) };
}

/** The view with parameters `view` over the range and filters of `ctx`. */
export function viewLink({ ui, win, clock }: ViewContext, view: Params, now = Date.now()): ViewLink {
  const filters: Params = {};
  for (const k of FILTERS) {
    const v = filtersOf(ui)[k];
    if (v) filters[k] = String(v);
  }
  const today = clockDate(now, clock);
  const range = asked(ui) ?? rangeFrom(win.start, today, clock);
  const to = { ...view, ...range, ...filters };
  if (range.period === "custom" || range.period === "all") return { to };
  return { to, later: { until: dayStart(addDays(today, 1), clock), range: covered(win, clock) } };
}
