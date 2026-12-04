// What views compare their range with: the previous period of the same length, and for Analysis
// also the same period a week earlier or days the reader picks (URL `vs`, `vsFrom`, `vsTo`).

import { DAY } from "../../shared/constants.ts";
import { fmtRangeName } from "../../shared/format.ts";
import { t } from "../../shared/i18n.ts";
import type { FilterState, TimeWindow } from "../../shared/types.ts";
import type { AnalysisBaseline, PreviousWindow } from "../../shared/views.ts";
import { windowOf } from "../stats.ts";
import type { DayClock } from "../util.ts";
import { daysBefore, localDate } from "../util.ts";

const DATE = /^\d{4}-\d{2}-\d{2}$/;

export type BaselineWindow = PreviousWindow & AnalysisBaseline;

/**
 * The previous period of the same length: today against yesterday so far, tonight against the night
 * before, 7d, 30d and N days against as many whole days before, others shifted back. Days are the
 * clock's, so a day of 23 or 25 hours, where the clock's offset changes, is still one day.
 */
export function previousWindow(
  ui: FilterState,
  win: TimeWindow,
  clock: DayClock,
  now = Date.now(),
): PreviousWindow | null {
  const len = win.end - win.start;
  const back = (n: number) => daysBefore(win.start, n, clock);
  if (ui.range === "all") return null;
  if (ui.range === "today") return { start: back(1), end: daysBefore(now, 1, clock), label: t("Same time yesterday") };
  if (ui.range === "tonight")
    return { start: back(1), end: daysBefore(now, 1, clock), label: t("Same time previous night") };
  if (ui.range === "yesterday") return { start: back(1), end: win.start, label: t("Previous day") };
  if (ui.range === "7d") return { start: back(7), end: win.start, label: t("Previous 7d") };
  if (ui.range === "30d") return { start: back(30), end: win.start, label: t("Previous 30d") };
  if (ui.range === "days") {
    const n = ui.days ?? 1;
    return {
      start: back(n),
      end: win.start,
      label: n === 1 ? t("Previous day") : t("Previous {n}d", { n }),
    };
  }
  if (ui.range === "24h") return { start: win.start - len, end: win.start, label: t("Previous 24h") };
  if (ui.range === "hours")
    return { start: win.start - len, end: win.start, label: t("Previous {n}h", { n: String(ui.hours) }) };
  const days = Math.round(len / DAY);
  let label = t("Previous period");
  if (!ui.fromAt && !ui.toAt && days >= 1) {
    label = days === 1 ? t("Previous day") : t("Previous {n}d", { n: days });
  }
  return {
    start: win.start - len,
    end: win.start,
    label,
  };
}

/** The baseline a page URL asks for; custom days that are not a valid span up to today ask for the default. */
export function baselineOf(q: URLSearchParams, clock: DayClock, now = Date.now()): AnalysisBaseline {
  const vs = q.get("vs");
  if (vs === "week") return { vs };
  if (vs === "custom") {
    const from = q.get("vsFrom") || "";
    const to = q.get("vsTo") || "";
    if (DATE.test(from) && DATE.test(to) && from <= to && to <= localDate(0, now, clock)) return { vs, from, to };
  }
  return { vs: "" };
}

/** The window of baseline `b` for range `ui` shown over `win`; null when there is none to compare with. */
export function baselineWindow(
  b: AnalysisBaseline,
  ui: FilterState,
  win: TimeWindow,
  clock: DayClock,
  now = Date.now(),
): BaselineWindow | null {
  if (b.vs === "custom" && b.from && b.to) {
    const range: FilterState = { range: "custom", from: b.from, to: b.to };
    return { ...windowOf(range, clock, now), label: fmtRangeName(range), ...b };
  }
  if (b.vs === "week") {
    if (ui.range === "all") return null;
    return {
      start: daysBefore(win.start, 7, clock),
      end: daysBefore(win.end, 7, clock),
      label: t("Same period last week"),
      vs: "week",
    };
  }
  const prev = previousWindow(ui, win, clock, now);
  return prev && { ...prev, vs: "" };
}
