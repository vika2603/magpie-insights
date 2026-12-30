// The page's time range and filters, and the option lists for the filter and date pickers.
import crypto from "node:crypto";

import type { RangeKind } from "../../shared/constants.ts";
import { API_PERIODS, DAY, FILTERS } from "../../shared/constants.ts";
import { addDays, dayMinutes } from "../../shared/days.ts";
import { formatFilterValue, parseFilterValue } from "../../shared/filters.ts";
import type { Lang } from "../../shared/i18n.ts";
import { currentLang } from "../../shared/i18n.ts";
import type { FilterState } from "../../shared/types.ts";
import { addParts, CostSum, costInto } from "../cost.ts";
import type { LedgerReader, RowTable } from "../ledger.ts";
import type { Magpie } from "../magpie.ts";
import { DIMENSIONS, isRequest, isUsage, select, windowOf } from "../stats.ts";
import type { DayClock } from "../util.ts";
import { localDate, wallDate, wallTime } from "../util.ts";
import type {
  DayOption,
  FilterOption,
  FilterOptions,
  FilterValues,
  ListFilterKey,
  ParsedFilter,
  ViewContext,
} from "./types.ts";

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const LIST_FILTERS = FILTERS.filter((d): d is ListFilterKey => d !== "session");

export const isListFilter = (s: string): s is ListFilterKey => (LIST_FILTERS as readonly string[]).includes(s);

const isPreset = (s: string): s is (typeof API_PERIODS)[number] => (API_PERIODS as readonly string[]).includes(s);

/** Parses the page's time range and filters, for the page and the local statistics; days by `clock`. */
export function parseFilter(q: URLSearchParams, clock: DayClock, now = Date.now()): ParsedFilter {
  const today = localDate(0, now, clock);
  const requested = q.get("period") || "today";
  const extra: Omit<FilterState, "range"> = {};
  let range: RangeKind = "today";
  if (requested === "yesterday") {
    const y = addDays(today, -1);
    range = "yesterday";
    extra.from = extra.to = y;
  } else if (requested === "24h") {
    range = "24h";
  } else if (requested === "hours") {
    const n = Number(q.get("hours"));
    if (Number.isInteger(n) && n >= 1 && n <= 24 * 366) {
      range = "hours";
      extra.hours = n;
    }
  } else if (requested === "tonight") {
    // From the latest 18:00 until now; before 18:00 it starts yesterday at 18:00, and the cost is
    // split at midnight. Both are magpie's wall clock, as the hour buckets are.
    const date = wallDate(now, clock);
    const six = wallTime(date, 18 * 60, clock);
    const start = now >= six ? six : wallTime(addDays(date, -1), 18 * 60, clock);
    const midnight = wallTime(date, 0, clock);
    range = "tonight";
    extra.start = start;
    if (start < midnight) extra.split = midnight;
  } else if (requested === "custom" || requested === "day") {
    const from = (requested === "day" ? q.get("day") : q.get("from")) || "";
    const to = (requested === "day" ? q.get("day") : q.get("to")) || "";
    const fromAt = TIME.test(q.get("fromAt") || "") ? q.get("fromAt") || "" : "";
    const toAt = TIME.test(q.get("toAt") || "") ? q.get("toAt") || "" : "";
    const { shift } = clock;
    const ok =
      DATE.test(from) &&
      DATE.test(to) &&
      from <= to &&
      to <= today &&
      (from < to || !fromAt || !toAt || dayMinutes(fromAt, shift) < dayMinutes(toAt, shift));
    if (ok) {
      range = "custom";
      Object.assign(extra, { from, to, fromAt, toAt });
    }
  } else if (isPreset(requested)) {
    range = requested;
  }
  const ui: FilterState = { ...extra, range };
  for (const k of FILTERS) {
    const spec = parseFilterValue(q.get(k));
    if (spec) ui[k] = formatFilterValue(spec.values, spec.exclude);
  }
  return { ui };
}

/** The context to build a view of query `q` in: its filters and window by the ledger's clock. */
export function viewContext(magpie: Magpie, ledger: LedgerReader, q: URLSearchParams, now = Date.now()): ViewContext {
  const clock = ledger.clock;
  const { ui } = parseFilter(q, clock, now);
  return { magpie, ledger, ui, clock, win: windowOf(ui, clock, now) };
}

/** The filter values of `ui`, in FILTERS order. */
export function filtersOf(ui: FilterState): FilterValues {
  const out: FilterValues = {};
  for (const k of FILTERS) if (ui[k]) out[k] = ui[k];
  return out;
}

/** Days of rows the option lists are taken from, back from now. */
const LIST_DAYS = 90;
/** Subagents listed: the newest first, as each runs a short while and their ids are many. */
const SUBAGENT_OPTIONS = 200;

/** A value of an option list while its rows are read, named as its newest row names it. */
interface OptionSum {
  id: string;
  name: string;
  extra: string;
  cost: CostSum;
  calls: number;
}

/** The values of one filter, in order of their first row. */
type ValueSum = Map<string, OptionSum>;
/** Those of each list, in LIST_FILTERS order. */
type ValueSums = ValueSum[];

/** Totals of one UTC day's rows by magpie date, and its values when the day lies wholly in the lists' window. */
interface DaySums {
  dates: Map<string, { cost: CostSum; calls: number }>;
  values: ValueSums | null;
}

/** The option lists and day totals of a ledger version, and each UTC day's sums they were added from. */
interface OptionsMemo {
  tb: RowTable;
  version: number;
  lang: Lang;
  days: Map<number, DaySums>;
  lists: FilterOptions;
  dayList: DayOption[];
}

const MEMO = "filter.options";

/** The day totals alone of a ledger version, and each UTC day's totals by magpie date they were added from. */
interface DaysMemo {
  tb: RowTable;
  version: number;
  days: Map<number, DaySums["dates"]>;
  dayList: DayOption[];
}

const DAYS_MEMO = "filter.days";

const emptyValues = (): ValueSums => LIST_FILTERS.map(() => new Map());

/** Adds row i's value of filter `key` to `into`. */
function addValue(tb: RowTable, i: number, key: ListFilterKey, into: ValueSum): void {
  const dim = DIMENSIONS[key];
  const id = dim.id(tb, i);
  if (!id) return;
  let entry = into.get(id);
  if (!entry) into.set(id, (entry = { id, name: "", extra: "", cost: new CostSum(), calls: 0 }));
  entry.name = dim.name(tb, i);
  entry.extra = dim.extra?.(tb, i) || "";
  if (isUsage(tb, i)) costInto(entry.cost, tb, i);
  if (isRequest(tb, i)) entry.calls += tb.weight(i);
}

/** Adds the rows lo ≤ i < hi of `tb` to `values`. */
function addValues(tb: RowTable, lo: number, hi: number, values: ValueSums): void {
  for (let i = lo; i < hi; i++)
    for (let j = 0; j < LIST_FILTERS.length; j++) addValue(tb, i, LIST_FILTERS[j], values[j]);
}

/** A filter's options from the sums of its values: the most costly first, but subagents newest first. */
function listOf(key: ListFilterKey, values: ValueSum): FilterOption[] {
  const all = [...values.values()];
  const ordered =
    key === "subagent"
      ? all.reverse().slice(0, SUBAGENT_OPTIONS)
      : all.map((x) => ({ ...x, value: x.cost.value() })).sort((a, b) => b.value - a.value || b.calls - a.calls);
  return ordered.map(({ id, name, extra }) => ({ id, name, extra }));
}

/** Sums of UTC day d's rows, lo ≤ i < hi, with its values when `whole`, the day lying wholly in the window. */
function sumDay(tb: RowTable, lo: number, hi: number, whole: boolean): DaySums {
  const values = whole ? emptyValues() : null;
  if (values) addValues(tb, lo, hi, values);
  return { dates: sumDates(tb, lo, hi), values };
}

/** Totals of the rows lo ≤ i < hi of `tb` by magpie date. */
function sumDates(tb: RowTable, lo: number, hi: number): DaySums["dates"] {
  const dates: DaySums["dates"] = new Map();
  for (let i = lo; i < hi; i++) {
    const date = tb.day.at(i);
    let total = dates.get(date);
    if (!total) dates.set(date, (total = { cost: new CostSum(), calls: 0 }));
    if (isUsage(tb, i)) costInto(total.cost, tb, i);
    if (isRequest(tb, i)) total.calls += tb.weight(i);
  }
  return dates;
}

/** Adds a UTC day's totals by magpie date to `into`. */
function addDates(into: DaySums["dates"], from: DaySums["dates"]): void {
  for (const [date, x] of from) {
    let total = into.get(date);
    if (!total) into.set(date, (total = { cost: new CostSum(), calls: 0 }));
    addParts(total.cost, x.cost.costHi, x.cost.costMid, x.cost.costLo);
    total.calls += x.calls;
  }
}

/** The date picker's days, newest first. */
const dayListOf = (dates: DaySums["dates"]): DayOption[] =>
  [...dates]
    .map(([date, x]) => ({ date, cost: x.cost.value(), calls: x.calls }))
    .sort((a, b) => (a.date < b.date ? 1 : -1));

/**
 * The option lists and day totals, worked out again only for the UTC days whose rows changed since
 * the ledger version they were last worked out at. A day lying wholly in the lists' window keeps
 * its values; the days the window starts and ends in are read anew each time.
 */
function optionsMemo(ledger: LedgerReader, now: number): OptionsMemo {
  const lang = currentLang();
  const memo = ledger.memos.get(MEMO) as OptionsMemo | undefined;
  // Rows are readied only when the lists are worked out again: that may roll up days other views put back.
  if (memo && memo.tb === ledger.rowsFor([]) && memo.version === ledger.version && memo.lang === lang) return memo;
  const start = now - LIST_DAYS * DAY;
  const end = now + 1;
  const tb = ledger.rowsFor([{ start, end }]);
  const changed = memo?.tb === tb ? ledger.changedDays(memo.version) : null;
  const kept = changed && memo ? memo.days : new Map<number, DaySums>();
  for (const d of changed || []) kept.delete(d);
  const days = new Map<number, DaySums>();
  const values = emptyValues();
  const dates = new Map<string, { cost: CostSum; calls: number }>();
  for (let lo = 0; lo < tb.n; ) {
    const d = Math.floor(tb.t[lo] / DAY);
    const hi = tb.lowerBound((d + 1) * DAY);
    const whole = d * DAY >= start && (d + 1) * DAY <= end;
    let sums = kept.get(d);
    // Names of some values are interface text.
    if (!sums || (whole && (!sums.values || memo?.lang !== lang))) sums = sumDay(tb, lo, hi, whole);
    else if (!whole) sums.values = null;
    days.set(d, sums);
    addDates(dates, sums.dates);
    if (sums.values) {
      for (let j = 0; j < values.length; j++) {
        for (const [id, x] of sums.values[j]) {
          let entry = values[j].get(id);
          if (!entry) values[j].set(id, (entry = { ...x, cost: new CostSum(), calls: 0 }));
          entry.name = x.name;
          entry.extra = x.extra;
          addParts(entry.cost, x.cost.costHi, x.cost.costMid, x.cost.costLo);
          entry.calls += x.calls;
        }
      }
    } else addValues(tb, Math.max(lo, tb.lowerBound(start)), Math.min(hi, tb.lowerBound(end)), values);
    lo = hi;
  }

  const lists: Record<string, FilterOption[]> = {};
  LIST_FILTERS.forEach((key, j) => {
    lists[key] = listOf(key, values[j]);
  });
  const version = crypto.createHash("sha256").update(JSON.stringify(lists)).digest("hex").slice(0, 16);
  const dayList = dayListOf(dates);
  const value = { ...lists, version } as FilterOptions;
  const next: OptionsMemo = { tb, version: ledger.version, lang, days, lists: value, dayList };
  ledger.memos.set(MEMO, next);
  return next;
}

/**
 * Options for the filters: values of each dimension seen in the last LIST_DAYS days, by cost, but
 * subagents newest first. Their `version` changes only with their content, so the page can send it
 * back to have them left out while they are the same.
 */
export function filterOptions(ledger: LedgerReader, now = Date.now()): FilterOptions {
  return optionsMemo(ledger, now).lists;
}

/** The options of filter `key` that the view's window has under its other filters. */
export function valuesIn(
  { ledger, ui, win }: Pick<ViewContext, "ledger" | "ui" | "win">,
  key: ListFilterKey,
): FilterOption[] {
  const { tb, idx } = select(ledger.rowsFor([win]), win, { ...filtersOf(ui), [key]: undefined });
  const values: ValueSum = new Map();
  for (let k = 0; k < idx.length; k++) addValue(tb, idx[k], key, values);
  return listOf(key, values);
}

/**
 * Cost and request count of each of magpie's days, newest first, for the date picker. They come with the option
 * lists while those are current; else they are worked out alone, again only for the UTC days whose rows changed, so
 * a view that sends no lists, as the hub, does not work out the lists after each poll.
 */
export function dayOptions(ledger: LedgerReader): DayOption[] {
  const tb = ledger.rowsFor([]);
  const lists = ledger.memos.get(MEMO) as OptionsMemo | undefined;
  if (lists?.tb === tb && lists.version === ledger.version) return lists.dayList;
  const memo = ledger.memos.get(DAYS_MEMO) as DaysMemo | undefined;
  if (memo?.tb === tb && memo.version === ledger.version) return memo.dayList;
  const changed = memo?.tb === tb ? ledger.changedDays(memo.version) : null;
  const days = new Map<number, DaySums["dates"]>();
  const dates: DaySums["dates"] = new Map();
  for (let lo = 0; lo < tb.n; ) {
    const d = Math.floor(tb.t[lo] / DAY);
    const hi = tb.lowerBound((d + 1) * DAY);
    const sums = (changed && !changed.has(d) && memo?.days.get(d)) || sumDates(tb, lo, hi);
    days.set(d, sums);
    addDates(dates, sums);
    lo = hi;
  }
  const dayList = dayListOf(dates);
  ledger.memos.set(DAYS_MEMO, { tb, version: ledger.version, days, dayList });
  return dayList;
}
