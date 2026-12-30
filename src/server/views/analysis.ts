// Analysis: a pivot table over any row dimension, column dimension (time included) and metric, with
// a baseline period's values by the same rows and cells (see baseline.ts). A selected cell adds its trend over its
// own span and its breakdown by one dimension.

import { type AccountNames, accountName } from "../../shared/accountNames.ts";
import { sortFits } from "../../shared/analysisTable.ts";
import { parseCellParam, pathKey, pathOf } from "../../shared/cellParam.ts";
import type { DimensionId, Metric } from "../../shared/constants.ts";
import { DAY, HOUR, MAX_ALSO, METRICS, RATIO_METRICS, tableColumns } from "../../shared/constants.ts";
import { t } from "../../shared/i18n.ts";
import type { Stat, TimeWindow } from "../../shared/types.ts";
import type { Acc, Group, Pivot, PivotOrder, PivotRowView, Rows } from "../stats.ts";
import {
  add,
  addLatency,
  bucketOf,
  DIMENSIONS,
  emptyAcc,
  filterRows,
  finish,
  group,
  isDimension,
  OTHER,
  pivot,
  select,
  series,
  total,
} from "../stats.ts";
import type { DayClock } from "../util.ts";
import { addDays, dayStart, hourKey, hourStart, localDate, wallTime } from "../util.ts";
import { addLevels, LEVEL_ROWS, levelsOf } from "./analysisLevels.ts";
import type { BaselineWindow } from "./baseline.ts";
import { baselineWindow } from "./baseline.ts";
import { oneOf, sig } from "./common.ts";
import { explain } from "./explain.ts";
import { filtersOf } from "./filter.ts";
import type { AnalysisCompare, AnalysisData, AnalysisTrend, CellPart, PivotCell, ViewContext } from "./types.ts";

/** Metrics only collected for a pivot that shows them; see emptyAcc. */
const PERCENTILES: readonly Metric[] = ["p50Ttft", "p95Ttft", "p50Ms", "p95Ms"];

const TOP_ROWS = 40;
const TOP_COLS = 8;
// "Show all" still has a ceiling so a session or hour pivot cannot grow the page without bound; the
// rest stays merged into "Other", and time columns beyond it switch to a coarser time dimension.
const ALL_ROWS = 1000;
const ALL_COLS = 100;
/** Time columns beyond this switch to the next coarser time dimension unless all are asked for. */
const MAX_TIME_COLS = 60;
// A pivot of many sessions or hours outgrows what a page should load before the row ceiling does:
// rows past this many bytes of data are merged into "Other" too, but for a copy of the whole pivot.
// Below the rough size, which overstates every pivot seen, the data is not measured.
const MAX_BYTES = 200 * 1024;
const roughBytes = (p: Pivot): number => p.rows.reduce((n, r) => n + 1200 + 250 * Object.keys(r.cells).length, 0);
const COARSER: Partial<Record<string, string>> = { hour: "day", day: "week" };

/** The breakdown when none is asked for and no candidate splits the cell: the first of these that is not an axis. */
const DEFAULT_PARTS: readonly DimensionId[] = ["provider", "account", "agent", "model"];
/** The breakdown when none is asked for: the first of these off the axes whose largest part holds under SPLIT_SHARE. */
const PART_CANDIDATES: readonly DimensionId[] = [...DEFAULT_PARTS, "callerKey", "effort"];
/** A breakdown whose largest part holds this share of the cell's metric or more splits nothing. */
const SPLIT_SHARE = 0.95;
/** Buckets of a row's trend at most: a longer range takes several hours or days a bucket. */
const TREND_BUCKETS = 31;
/** A ratio has no value in a trend's bucket of fewer requests: so few tell little. */
const TREND_MIN_CALLS = 10;
/** Bucket of each dimension of absolute time, by which a baseline is lined up with the window shown. */
const TIME_BUCKET: Partial<Record<DimensionId, number>> = { hour: HOUR, day: DAY, week: 7 * DAY };

export interface AnalysisOptions {
  row?: string;
  /** Column dimension; an empty string means no columns, undefined the default. */
  col?: string;
  /** The dimensions of the rows under an opened row, one level each, and the rows opened, by their paths. */
  levels?: readonly string[];
  opened?: readonly string[];
  metric?: string;
  /** The metrics beside it in a table without columns, in place of the others of its group. */
  also?: readonly string[];
  /** Selected row or cell, as the `cell` parameter names it (shared/cellParam.ts). */
  cell?: string;
  /** Lists every row and column (up to a ceiling) instead of the top 40 and 8, and keeps fine time columns. */
  all?: boolean;
  /** Every row and column without a ceiling, time columns as asked: the whole pivot, for a copy of it. */
  whole?: boolean;
  /**
   * Dimension of the selected cell's breakdown, first of these that is not an axis. Without one, the first candidate
   * that splits the cell (PART_CANDIDATES).
   */
  parts?: readonly string[];
  /**
   * Row order before the top rows are picked, `-` first for descending: name, total, delta (against
   * the previous period), eff:<metric>, col:<column id> (the cell) or pct:<column id> (the cell's share
   * of its row). Empty for the ranking.
   */
  sort?: string;
  /** The window the deltas compare with; the previous period of the same length when not given. */
  baseline?: BaselineWindow | null;
  /**
   * Orders rows only by a sort the page's table offers (sortFits), and by a column only while it is shown; any
   * other gives the ranking. The pivot tool sorts by any metric.
   */
  tableSorts?: boolean;
  /** Names of magpie's accounts: a sort by name orders account rows as the page names them. */
  names?: AccountNames | null;
  /** Gives the causes of the metric's change against the baseline (explain.ts), unless every row is asked for. */
  causes?: boolean;
  /** Gives each row its trend (trendOf) where neither axis is of time, unless every row is asked for. */
  trend?: boolean;
}

/** The metric's value of a stat; null when it has none (a ratio without data). */
export const metricOf = (s: Stat | undefined, m: Metric): number | null => {
  const v = s?.[m];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
};

/** What the table, its cell tooltip, the CSV export and the AI snapshot read of a cell. */
function cellOut(s: Stat, m: Metric): PivotCell {
  return {
    calls: s.calls,
    rejected: s.rejected,
    errors: s.errors,
    cost: sig(s.cost) ?? 0,
    tokens: s.tokens,
    hitRate: sig(s.hitRate),
    avgTtft: sig(s.avgTtft),
    ...(s.unpriced ? { unpriced: s.unpriced } : {}),
    [m]: sig(metricOf(s, m)),
  };
}

/**
 * The order named by `sort` (see AnalysisOptions), or null for the ranking. `prev` holds each row's
 * metric in the previous period; a delta needs it. `nameOf` is a row's name as the page shows it.
 */
export function orderOf(
  sort: string,
  m: Metric,
  prev: Map<string, number | null> | null,
  nameOf: (r: PivotRowView) => string = (r) => r.name,
): PivotOrder | null {
  const desc = sort.startsWith("-");
  const by = desc ? sort.slice(1) : sort;
  const additive = !RATIO_METRICS.includes(m);
  const colon = by.indexOf(":");
  const kind = colon < 0 ? by : by.slice(0, colon);
  const arg = colon < 0 ? "" : by.slice(colon + 1);
  let key: ((r: PivotRowView) => number | string | null) | null = null;
  if (by === "name") key = (r) => nameOf(r).toLowerCase();
  else if (by === "total") key = (r) => metricOf(r.stat, m);
  else if (by === "delta" && prev) {
    key = (r) => {
      const cur = metricOf(r.stat, m);
      // A row new in this period had none of an additive metric before; a ratio had no value.
      let before: number | null = additive ? 0 : null;
      if (prev.has(r.id)) before = prev.get(r.id) ?? null;
      return cur === null || before === null ? null : cur - before;
    };
  } else if (kind === "eff" && oneOf(METRICS, arg)) key = (r) => metricOf(r.stat, arg);
  else if (kind === "col") key = (r) => metricOf(r.cells()[arg], m);
  else if (kind === "pct") {
    key = (r) => {
      const v = metricOf(r.cells()[arg], m);
      const base = metricOf(r.stat, m);
      return v === null || !base ? null : v / base;
    };
  }
  return key ? { key, desc } : null;
}

/**
 * How a baseline value of `dim` becomes the value it is compared with: a date, week or hour moves by the windows'
 * offset, which must be whole buckets; null for a value it moves outside the window or to a clock hour the zone skips,
 * which has no counterpart there. Null when the windows do not line up so; any other dimension's values stay as they
 * are.
 */
export function shiftOf(
  dim: DimensionId | "",
  win: TimeWindow,
  prev: TimeWindow,
  clock: DayClock,
): ((id: string) => string | null) | null {
  const bucket = dim ? TIME_BUCKET[dim] : undefined;
  if (!bucket) return (id) => id;
  // The baseline holds each bucket of the window as far back as it lies when it is as long as the window, or longer
  // by the rest of the window's last day, which a range ending now has not reached; a change of the zone's offset
  // moves either by up to an hour. A baseline of any other length is a period of another length.
  const rest = dayStart(localDate(1, win.end - 1, clock), clock) - win.end;
  const extra = prev.end - prev.start - (win.end - win.start);
  if (extra < -HOUR || extra > rest + HOUR) return null;
  // Windows whole days apart compare dates, weeks and hours with the same clock time as many calendar days back;
  // a change of the zone's offset between them moves their starts by up to an hour.
  const days = Math.round((win.start - prev.start) / DAY);
  const wholeDays = days > 0 && Math.abs(win.start - prev.start - days * DAY) <= HOUR;
  let move: (id: string) => string;
  if (dim === "hour" && wholeDays) {
    move = (id) => `${addDays(id.slice(0, 10), days)}${id.slice(10)}`;
  } else if (dim === "hour") {
    // Hours apart: hour ids are wall-clock hours, so the offset is taken between the windows' wall-clock starts.
    const wall = (at: number) => Date.parse(`${hourKey(at, clock)}:00Z`) + (((at % HOUR) + HOUR) % HOUR);
    const off = wall(win.start) - wall(prev.start);
    if (off <= 0 || off % HOUR !== 0) return null;
    move = (id) => `${new Date(Date.parse(`${id}:00Z`) + off).toISOString().slice(0, 13)}:00`;
  } else {
    if (!wholeDays || (days * DAY) % bucket !== 0) return null;
    move = (id) => addDays(id, days);
  }
  // A handful of ids over many rows.
  const memo = new Map<string, string | null>();
  return (id) => {
    let out = memo.get(id);
    if (out === undefined) {
      const to = move(id);
      const span = spanOf(dim, to, win, clock);
      // spanOf reads a clock hour the zone skips as the hour after it.
      const real = dim !== "hour" || hourKey(span.start, clock) === to;
      out = span.end > span.start && real ? to : null;
      memo.set(id, out);
    }
    return out;
  };
}

/** The baseline's metric of each row of `rowDim`, by the id of the row it is compared with (shiftOf), which a change sorts by. */
export function baselineByRow(
  prevRows: Rows,
  rowDim: DimensionId,
  m: Metric,
  shiftRow: (id: string) => string | null,
  latency: boolean,
): Map<string, number | null> {
  return new Map(
    group(prevRows, rowDim, "", latency).flatMap((x): [string, number | null][] => {
      const id = shiftRow(x.id);
      return id === null ? [] : [[id, metricOf(x.stat, m)]];
    }),
  );
}

/**
 * The previous window's metric by the rows and cells shown now. Values not listed on their own are
 * merged into "Other" when the pivot has that row or column, as the current period's are. A date, week or hour
 * axis compares each value with the one as far before it as the baseline is (shiftOf); when the windows do not
 * line up, that axis's rows or cells have no previous values and `unmatched` names it.
 */
function comparePrevious(
  prevRows: Rows,
  p: Pivot,
  rowDim: DimensionId,
  colDim: DimensionId | "",
  m: Metric,
  win: TimeWindow,
  prevWin: TimeWindow,
  clock: DayClock,
): Pick<AnalysisCompare, "total" | "rows" | "cells" | "unmatched"> {
  const R = DIMENSIONS[rowDim];
  const C = colDim ? DIMENSIONS[colDim] : null;
  const latency = PERCENTILES.includes(m);
  const prevTotal = metricOf(total(prevRows, latency), m);
  const shiftRow = shiftOf(rowDim, win, prevWin, clock);
  const shiftCol = shiftOf(colDim, win, prevWin, clock);
  if (!shiftRow) return { total: prevTotal, rows: {}, cells: {}, unmatched: rowDim };
  const shownRows = new Set(p.rows.map((x) => x.id));
  const shownCols = new Set(p.columns.map((x) => x.id));
  const otherRow = shownRows.has(OTHER) ? OTHER : null;
  const otherCol = shownCols.has(OTHER) ? OTHER : null;
  const rowOf = (id: string) => (shownRows.has(id) ? id : otherRow);
  const colOf = (id: string) => (shownCols.has(id) ? id : otherCol);
  const rows = new Map<string, Acc>();
  const cells = new Map<string, Acc>();
  const acc = (map: Map<string, Acc>, k: string): Acc => {
    let a = map.get(k);
    if (!a) {
      a = emptyAcc(latency);
      map.set(k, a);
    }
    return a;
  };
  const { tb, idx } = prevRows;
  const rowOnly: Acc[] = [];
  const rowAndCell: Acc[] = [];
  // A value the shift moves outside the window counts in the total only: it is no row's and no cell's, Other's
  // included, as the time it stands for has not come yet or lies before the range.
  for (let k = 0; k < idx.length; k++) {
    const i = idx[k];
    const shown = shiftRow(R.id(tb, i));
    const rid = shown === null ? null : rowOf(shown);
    if (rid === null) continue;
    const col = C && shiftCol ? shiftCol(C.id(tb, i)) : null;
    const cid = col === null ? null : colOf(col);
    if (cid === null) {
      rowOnly[0] = acc(rows, rid);
      add(rowOnly, tb, i);
    } else {
      rowAndCell[0] = acc(rows, rid);
      rowAndCell[1] = acc(cells, `${rid}\u001f${cid}`);
      add(rowAndCell, tb, i);
    }
  }
  const values = (map: Map<string, Acc>) => Object.fromEntries([...map].map(([k, a]) => [k, metricOf(finish(a), m)]));
  return { total: prevTotal, rows: values(rows), cells: values(cells), unmatched: shiftCol ? "" : colDim };
}

/** Rows of a time dimension in time order, "Other" last. */
const inTimeOrder = <T extends { id: string }>(rows: T[]): T[] =>
  rows.toSorted((a, b) => {
    if (a.id === OTHER || b.id === OTHER) return a.id === OTHER ? 1 : -1;
    return a.id < b.id ? -1 : 1;
  });

/**
 * The time a value of `dim` covers within `win`: a date, week or hour, or all of `win` for any other dimension and
 * for "Other".
 */
function spanOf(dim: DimensionId | "", id: string | undefined, win: TimeWindow, clock: DayClock): TimeWindow {
  if (id === undefined || id === OTHER) return win;
  let start = win.start;
  let end = win.end;
  if (dim === "day" || dim === "week") {
    start = dayStart(id, clock);
    end = dayStart(addDays(id, dim === "day" ? 1 : 7), clock);
  } else if (dim === "hour") {
    start = wallTime(id.slice(0, 10), Number(id.slice(11, 13)) * 60, clock);
    end = start + HOUR;
  }
  return { start: Math.max(start, win.start), end: Math.min(end, win.end) };
}

/** group() by each of `dims` at once, reading each row once for all of them; each list by cost, as group() sorts. */
function groupsOf({ tb, idx }: Rows, dims: readonly DimensionId[]): Group[][] {
  const D = dims.map((d) => DIMENSIONS[d]);
  const maps = dims.map(() => new Map<string, { id: string; name: string; extra: string; acc: Acc }>());
  const to: Acc[] = [];
  for (let k = 0; k < idx.length; k++) {
    const i = idx[k];
    for (let j = 0; j < D.length; j++) {
      const id = D[j].id(tb, i);
      let g = maps[j].get(id);
      if (!g) {
        g = { id, name: D[j].name(tb, i), extra: D[j].extra?.(tb, i) || "", acc: emptyAcc() };
        maps[j].set(id, g);
      }
      to[j] = g.acc;
    }
    add(to, tb, i);
  }
  return maps.map((map) =>
    [...map.values()]
      .map((g) => ({ id: g.id, name: g.name, extra: g.extra, stat: finish(g.acc) }))
      .sort((a, b) => b.stat.cost - a.stat.cost || b.stat.calls - a.stat.calls),
  );
}

/** Where a trend over `win` begins: a range without a start ("all") at its first row, as series() lays its buckets out. */
function trendStart({ tb, idx }: Rows, win: TimeWindow): number {
  if (win.start) return win.start;
  let from = win.end;
  for (let k = 0; k < idx.length; k++) from = Math.min(from, tb.t[idx[k]]);
  return from;
}

/**
 * Each row's metric over `win` from `from` on, "Other" with the rows it holds: by hour for a range of two days or less and by day
 * beyond, in buckets of as many hours or days as keep them to 31 at most. A ratio has no value in a bucket of fewer
 * than 10 requests.
 */
function trendOf(
  { tb, idx }: Rows,
  shown: readonly { id: string }[],
  rowDim: DimensionId,
  m: Metric,
  win: TimeWindow,
  clock: DayClock,
  from: number,
): AnalysisTrend {
  const bucket = bucketOf(win);
  const hourly = bucket === "hour";
  const keys: string[] = [];
  let t = hourly ? hourStart(from, clock) : dayStart(localDate(0, from, clock), clock);
  for (
    ;
    t < win.end && keys.length < 1000;
    t = hourly ? t + HOUR : dayStart(localDate(1, t + 12 * HOUR, clock), clock)
  ) {
    keys.push(hourly ? hourKey(t, clock) : localDate(0, t, clock));
  }
  const span = Math.max(1, Math.ceil(keys.length / TREND_BUCKETS));
  const n = Math.ceil(keys.length / span);
  const bucketOfKey = new Map(keys.map((k, j) => [k, Math.floor(j / span)]));
  const R = DIMENSIONS[rowDim];
  const rowAt = new Map(shown.map((r, j) => [r.id, j]));
  const other = rowAt.get(OTHER) ?? -1;
  const latency = PERCENTILES.includes(m);
  const accs: (Acc | undefined)[] = new Array(shown.length * n);
  // A row's bucket by its date, or its date and hour, as numbers: few for many rows.
  const memo: number[] = [];
  const to: Acc[] = [];
  for (let k = 0; k < idx.length; k++) {
    const i = idx[k];
    const row = rowAt.get(R.id(tb, i)) ?? other;
    if (row < 0) continue;
    const key = hourly ? tb.day.ids[i] * 24 + tb.hour[i] : tb.day.ids[i];
    let b = memo[key];
    if (b === undefined) b = memo[key] = bucketOfKey.get(hourly ? tb.hourKey(i) : tb.day.at(i)) ?? -1;
    if (b < 0) continue;
    const at = row * n + b;
    let a = accs[at];
    if (!a) a = accs[at] = emptyAcc(latency);
    to[0] = a;
    add(to, tb, i);
    if (a.latency) addLatency(a.latency, tb, i);
  }
  const ratio = RATIO_METRICS.includes(m);
  const pointOf = (a: Acc | undefined): number | null => {
    if (!a) return ratio ? null : 0;
    const st = finish(a);
    return ratio && st.calls < TREND_MIN_CALLS ? null : sig(metricOf(st, m));
  };
  return {
    bucket,
    buckets: Array.from({ length: n }, (_, b) => ({
      from: keys[b * span],
      to: keys[Math.min(keys.length, (b + 1) * span) - 1],
    })),
    rows: Object.fromEntries(
      shown.map((r, j) => [r.id, Array.from({ length: n }, (_, b) => pointOf(accs[j * n + b]))]),
    ),
  };
}

export function analysis(
  ctx: ViewContext,
  {
    row = "callerKey",
    col = "model",
    levels = [],
    opened = [],
    metric = "cost",
    also: beside = [],
    cell = "",
    all = false,
    whole = false,
    parts = [],
    sort = "",
    baseline,
    tableSorts = false,
    names = null,
    causes = false,
    trend = false,
  }: AnalysisOptions = {},
): AnalysisData {
  const { ledger, ui, win } = ctx;
  const rowDim: DimensionId = isDimension(row) ? row : "callerKey";
  const asked: DimensionId | "" = col && isDimension(col) && col !== rowDim ? col : "";
  const m: Metric = oneOf(METRICS, metric) ? metric : "cost";
  const filters = filtersOf(ui);
  const prevWin = baseline === undefined ? baselineWindow({ vs: "" }, ui, win, ctx.clock) : baseline;
  const tb = ledger.rowsFor(prevWin ? [win, prevWin] : [win]);
  const rows = select(tb, win, filters);
  const prevRows = prevWin ? select(tb, prevWin, filters) : null;
  const rank = RATIO_METRICS.includes(m) ? (s: Stat) => s.cost : (s: Stat) => s[m] ?? -1;
  const also = [...new Set(beside)].filter((x): x is Metric => oneOf(METRICS, x) && x !== m).slice(0, MAX_ALSO);
  const latency = [m, ...(asked ? [] : tableColumns(m, false, also))].some((x) => PERCENTILES.includes(x));
  // A change sorts as it shows: by the baseline's value of the date, week or hour as far before as the baseline lies
  // (shiftOf), and not at all where the windows do not line up so.
  const shiftRow = prevWin ? shiftOf(rowDim, win, prevWin, ctx.clock) : null;
  const fits =
    !tableSorts ||
    sortFits(sort, {
      metric: m,
      also,
      split: Boolean(asked),
      compare: Boolean(prevWin),
      rowsMatched: Boolean(shiftRow),
    });
  const prevByRow =
    fits && /^-?delta$/.test(sort) && prevRows && shiftRow
      ? baselineByRow(prevRows, rowDim, m, shiftRow, latency)
      : null;
  const nameOf =
    rowDim === "account" && names ? (r: PivotRowView) => accountName(names, r.id, r.name, true) : undefined;
  let order = fits ? orderOf(sort, m, prevByRow, nameOf) : null;
  let limits = all ? { maxRows: ALL_ROWS, maxCols: ALL_COLS } : { maxRows: TOP_ROWS, maxCols: TOP_COLS };
  let maxTimeCols = all ? ALL_COLS : MAX_TIME_COLS;
  if (whole) {
    limits = { maxRows: Number.POSITIVE_INFINITY, maxCols: Number.POSITIVE_INFINITY };
    maxTimeCols = Number.POSITIVE_INFINITY;
  }
  let colDim = asked;
  let p = pivot(rows, rowDim, colDim, { rank, order, latency, ...limits });
  // Time columns are never merged into "Other", so a long range by hour would give hundreds of columns.
  for (let next = COARSER[colDim]; next && p.columns.length > maxTimeCols; next = COARSER[colDim]) {
    if (!isDimension(next) || next === rowDim) break;
    colDim = next;
    p = pivot(rows, rowDim, colDim, { rank, order, latency, ...limits });
  }
  const sortCol = /^-?(col|pct):(.*)$/.exec(sort)?.[2];
  if (tableSorts && order && sortCol !== undefined && !p.columns.some((c) => c.id === sortCol)) {
    order = null;
    p = pivot(rows, rowDim, colDim, { rank, order, latency, ...limits });
  }
  const rowsOut = (pv: Pivot): AnalysisData["rows"] =>
    pv.rows.map((r) => ({
      ...r,
      cells: Object.fromEntries(Object.entries(r.cells).map(([k, c]) => [k, cellOut(c, m)])),
    }));
  const dataOf = (pv: Pivot, rowsCut: number): AnalysisData => ({
    rowDim,
    levels: levelsOf(levels, [rowDim, colDim]),
    colDim,
    colFrom: colDim !== asked ? asked : "",
    metric: m,
    also,
    all,
    sort: order ? sort : "",
    rowsCut,
    ...pv,
    rows: !order && DIMENSIONS[rowDim].time ? inTimeOrder(rowsOut(pv)) : rowsOut(pv),
    dims: Object.fromEntries(Object.entries(DIMENSIONS).map(([k, d]) => [k, t(d.label)])) as Record<
      DimensionId,
      string
    >,
    compare:
      prevWin && prevRows
        ? {
            label: prevWin.label,
            vs: prevWin.vs,
            from: prevWin.from,
            to: prevWin.to,
            ...comparePrevious(prevRows, pv, rowDim, colDim, m, win, prevWin, ctx.clock),
          }
        : null,
  });
  let data = dataOf(p, 0);
  if (!whole && roughBytes(p) > MAX_BYTES) {
    const listed = p.rows.filter((r) => r.id !== OTHER).length;
    let shown = listed;
    for (let bytes = JSON.stringify(data).length; bytes > MAX_BYTES && shown > 1; ) {
      // Rows are kept by their own sizes, with room for "Other"; the previous period's values grow
      // with the rows kept, the rest of the data does not.
      const sizes = data.rows.map((r) => JSON.stringify(r).length + 1);
      const rowBytes = sizes.reduce((a, b) => a + b, 0);
      const compareBytes = data.compare ? JSON.stringify(data.compare).length : 0;
      const perByte = 1 + compareBytes / rowBytes;
      let room = MAX_BYTES * 0.95 - (bytes - rowBytes - compareBytes) - Math.max(...sizes) * perByte;
      let k = 0;
      while (k < shown - 1 && (room -= sizes[k] * perByte) >= 0) k++;
      shown = Math.max(1, k);
      p = pivot(rows, rowDim, colDim, { rank, order, latency, maxRows: shown, maxCols: limits.maxCols });
      data = dataOf(p, listed - shown);
      bytes = JSON.stringify(data).length;
    }
  }
  const timeAxis = DIMENSIONS[rowDim].time || (colDim && DIMENSIONS[colDim].time);
  const from = trend && !timeAxis ? trendStart(rows, win) : 0;
  if (trend && !all && !whole && !timeAxis) {
    data.trend = trendOf(rows, data.rows, rowDim, m, win, ctx.clock, from);
    // Measured only when the rough size with the trend's passes the cap, as the rows are above.
    const size = JSON.stringify(data.trend).length;
    if (roughBytes(p) + size > MAX_BYTES && JSON.stringify(data).length > MAX_BYTES) delete data.trend;
  }
  if (causes && prevRows && !all && !whole) {
    const found = explain(rows, prevRows, m, filters);
    if (found) data.causes = found;
  }
  const shownCols = new Set(p.columns.map((x) => x.id));
  if (data.levels.length && opened.length && !whole)
    addLevels(data, opened, rows, prevRows, shiftRow ?? (() => null), (own, before, dim) => {
      const prev = /^-?delta$/.test(sort) && before ? baselineByRow(before, dim, m, (id) => id, latency) : null;
      const byName =
        dim === "account" && names ? (r: PivotRowView) => accountName(names, r.id, r.name, true) : undefined;
      const pv = pivot(own, dim, colDim, {
        rank,
        order: order && orderOf(sort, m, prev, byName),
        latency,
        maxRows: LEVEL_ROWS,
        cols: shownCols,
      });
      return {
        rows: rowsOut(pv),
        ...(before && prevWin ? { compare: comparePrevious(before, pv, dim, colDim, m, win, prevWin, ctx.clock) } : {}),
        ...(data.trend ? { trend: trendOf(own, pv.rows, dim, m, win, ctx.clock, from).rows } : {}),
      };
    });
  const picked = parseCellParam(cell);
  if (!picked) return data;
  const { row: key, col: cid } = picked;
  const path = pathOf(key);
  const rid = path[path.length - 1];
  const pathDims = [rowDim, ...data.levels].slice(0, path.length);
  const siblings = path.length > 1 ? data.children?.[pathKey(path.slice(0, -1))] : data.rows;
  if (!siblings || pathDims.length < path.length) return data;
  // OTHER stands for the values not listed on their own.
  const shownRows = new Set(siblings.map((x) => pathOf(x.id)[path.length - 1]));
  const hit = (id: string, picked: string, shown: Set<string>) => (picked === OTHER ? !shown.has(id) : id === picked);
  const P = pathDims.map((x) => DIMENSIONS[x]);
  const R = P[P.length - 1];
  const C = colDim ? DIMENSIONS[colDim] : null;
  const mine = filterRows(
    rows,
    (tb, i) =>
      P.every((x, k) => x === R || x.id(tb, i) === path[k]) &&
      hit(R.id(tb, i), rid, shownRows) &&
      (!C || cid === undefined || hit(C.id(tb, i), cid, shownCols)),
  );
  const st = total(mine, true);
  const rowSpan = spanOf(rowDim, path[0], win, ctx.clock);
  const s = series(mine, spanOf(colDim, cid, rowSpan, ctx.clock));
  const free = (d: string): d is DimensionId => isDimension(d) && d !== colDim && !pathDims.includes(d);
  let partDim: DimensionId | undefined = parts.find(free);
  let groups: Group[] = [];
  if (partDim) groups = group(mine, partDim);
  else {
    const dims = PART_CANDIDATES.filter(free);
    const byDim = groupsOf(mine, dims);
    // Shares of the metric, or of the cost under a ratio or where the cell has none of the metric.
    const by: Metric = !RATIO_METRICS.includes(m) && (metricOf(st, m) ?? 0) > 0 ? m : "cost";
    const sum = metricOf(st, by) ?? 0;
    const largest = (gs: Group[]) => gs.reduce((a, g) => Math.max(a, metricOf(g.stat, by) ?? 0), 0);
    const at = sum > 0 ? byDim.findIndex((gs) => largest(gs) < sum * SPLIT_SHARE) : -1;
    partDim = at >= 0 ? dims[at] : DEFAULT_PARTS.find(free);
    if (partDim) groups = byDim[dims.indexOf(partDim)];
  }
  const part = (d: DimensionId): CellPart[] =>
    groups
      .filter((x) => x.id || d !== "account")
      .slice(0, 8)
      .map((x) => ({ id: x.id, name: x.name, extra: x.extra, cost: x.stat.cost, calls: x.stat.calls }));
  const partDims = partDim ? [partDim] : [];
  data.cell = {
    row: key,
    ...(cid === undefined ? {} : { col: cid }),
    rowName: siblings.find((x) => x.id === key)?.name || rid,
    colName: p.columns.find((x) => x.id === cid)?.name || "",
    ...st,
    bucket: s.bucket,
    series: s.buckets,
    partDims,
    parts: Object.fromEntries(partDims.map((d) => [d, part(d)])),
  };
  return data;
}
