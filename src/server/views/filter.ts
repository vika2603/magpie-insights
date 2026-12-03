// The page's time range and filters, and the option lists for the filter and date pickers.

import type { ApiDim, FilterKey, RangeKind } from "../../shared/constants.ts";
import { API_DIMS, API_PERIODS, FILTERS } from "../../shared/constants.ts";
import type { Lang } from "../../shared/i18n.ts";
import { currentLang } from "../../shared/i18n.ts";
import type { ApiFilter, FilterState, TimeWindow } from "../../shared/types.ts";
import type { Ledger } from "../ledger.ts";
import type { Magpie } from "../magpie.ts";
import { DIMENSIONS, isRejected } from "../stats.ts";
import { localDate } from "../util.ts";
import type { FilterOptions, FilterValues, ListFilterKey, ParsedFilter } from "./types.ts";

const DAY = 86400000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const LIST_FILTERS = FILTERS.filter((d): d is ListFilterKey => d !== "session");

const isApiDim = (k: FilterKey): k is ApiDim => (API_DIMS as readonly string[]).includes(k);
const isPreset = (s: string): s is (typeof API_PERIODS)[number] => (API_PERIODS as readonly string[]).includes(s);

/**
 * Parses the page's query. `api` is for magpie's request API (presets today, 7d, 30d, all; the last
 * N hours as last:Nh; a date range a..b whose ends may carry a time); `ui` is for the page and the
 * local statistics.
 */
export function parseFilter(q: URLSearchParams, now = Date.now()): ParsedFilter {
  const today = localDate(0, now);
  const requested = q.get("period") || "today";
  const extra: Omit<FilterState, "range"> = {};
  let range: RangeKind = "today";
  let period = "";
  if (requested === "yesterday") {
    const y = localDate(-1, now);
    range = "yesterday";
    period = `${y}..${y}`;
    extra.from = extra.to = y;
  } else if (requested === "24h") {
    range = "24h";
    period = "last:24h";
  } else if (requested === "hours") {
    const n = Number(q.get("hours"));
    if (Number.isInteger(n) && n >= 1 && n <= 24 * 366) {
      range = "hours";
      period = `last:${n}h`;
      extra.hours = n;
    }
  } else if (requested === "tonight") {
    // From the latest 18:00 until now; before 18:00 it starts yesterday at 18:00, and the cost is
    // split at midnight.
    const six = new Date(now).setHours(18, 0, 0, 0);
    const start = now >= six ? six : six - DAY;
    const midnight = new Date(now).setHours(0, 0, 0, 0);
    range = "tonight";
    period = `${localDate(0, start)}T18:00..${today}`;
    extra.start = start;
    if (start < midnight) extra.split = midnight;
  } else if (requested === "custom" || requested === "day") {
    const from = (requested === "day" ? q.get("day") : q.get("from")) || "";
    const to = (requested === "day" ? q.get("day") : q.get("to")) || "";
    const fromAt = TIME.test(q.get("fromAt") || "") ? q.get("fromAt") || "" : "";
    const toAt = TIME.test(q.get("toAt") || "") ? q.get("toAt") || "" : "";
    const ok =
      DATE.test(from) && DATE.test(to) && from <= to && to <= today && (from < to || !fromAt || !toAt || fromAt < toAt);
    if (ok) {
      range = "custom";
      period = `${from}${fromAt ? `T${fromAt}` : ""}..${to}${toAt ? `T${toAt}` : ""}`;
      Object.assign(extra, { from, to, fromAt, toAt });
    }
  } else if (isPreset(requested)) {
    range = requested;
  }
  if (!period) period = range;
  const ui: FilterState = { ...extra, range };
  const api: ApiFilter = { period };
  for (const k of FILTERS) {
    const v = (q.get(k) || "").trim();
    if (!v) continue;
    ui[k] = v;
    // magpie's request API takes the bare account name; the page's account id is provider/name.
    if (isApiDim(k)) api[k] = k === "account" ? v.slice(v.indexOf("/") + 1) : v;
  }
  return { api, ui };
}

/** The filter values of `ui`, in FILTERS order. */
export function filtersOf(ui: FilterState): FilterValues {
  const out: FilterValues = {};
  for (const k of FILTERS) if (ui[k]) out[k] = ui[k];
  return out;
}

/** magpie's per-request counts can only be asked for when every filter is one its API knows. */
export const apiCompatible = (ui: FilterState): boolean => FILTERS.every((k) => !ui[k] || isApiDim(k));

let optionsCache: { ledger: Ledger | null; version: number; lang: Lang; value: FilterOptions | null } = {
  ledger: null,
  version: -1,
  lang: "zh",
  value: null,
};

/**
 * Options for the filters and the date picker: values of each dimension seen in the last 90 days
 * (by cost), and cost and record count per day. Cached per ledger version and language, since some
 * names are interface text. Only `ledger` is used; the other parameters keep the call shape of the
 * view builders.
 */
export function filterOptions(
  ledger: Ledger,
  _magpie?: Magpie,
  _win?: TimeWindow,
  _ui?: FilterState,
  now = Date.now(),
): FilterOptions {
  const lang = currentLang();
  if (
    optionsCache.ledger === ledger &&
    optionsCache.version === ledger.version &&
    optionsCache.lang === lang &&
    optionsCache.value
  )
    return optionsCache.value;
  const rows = ledger.all();
  const cutoff = now - 90 * DAY;
  const end = now + 1;
  // Single pass over all rows: builds daily calendar totals and 90-day option lists together.
  const dimSpecs = LIST_FILTERS.map((d) => ({
    key: d,
    dim: DIMENSIONS[d],
    map: new Map<string, { id: string; name: string; extra: string; cost: number; calls: number }>(),
  }));
  const days = new Map<string, { date: string; cost: number; calls: number }>();

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const rejected = isRejected(r);
    const cost = rejected ? 0 : r.cost;
    const call = rejected ? 0 : 1;

    let dayEntry = days.get(r.day);
    if (!dayEntry) {
      dayEntry = { date: r.day, cost: 0, calls: 0 };
      days.set(r.day, dayEntry);
    }
    dayEntry.cost += cost;
    dayEntry.calls += call;

    if (r.t < cutoff || r.t >= end) continue;
    for (let j = 0; j < dimSpecs.length; j++) {
      const spec = dimSpecs[j];
      const id = spec.dim.id(r);
      if (!id) continue;
      let entry = spec.map.get(id);
      if (!entry) {
        entry = { id, name: spec.dim.name(r), extra: spec.dim.extra?.(r) || "", cost: 0, calls: 0 };
        spec.map.set(id, entry);
      }
      entry.cost += cost;
      entry.calls += call;
    }
  }

  const lists: Record<string, { id: string; name: string; extra: string }[]> = {};
  for (const spec of dimSpecs) {
    lists[spec.key] = [...spec.map.values()]
      .sort((a, b) => b.cost - a.cost || b.calls - a.calls)
      .map(({ id, name, extra }) => ({ id, name, extra }));
  }
  const value = {
    ...lists,
    days: [...days.values()].sort((a, b) => (a.date < b.date ? 1 : -1)),
  } as FilterOptions;
  optionsCache = { ledger, version: ledger.version, lang, value };
  return value;
}
