// Analysis: a pivot table over any row dimension, column dimension (time included) and metric, with
// a baseline period's values by the same rows and cells (see baseline.ts). A selected cell adds its trend over its
// own span and its breakdown by one dimension.

import { type AccountNames, accountName } from "../../shared/accountNames.ts";
import { sortFits } from "../../shared/analysisTable.ts";
import { parseCellParam } from "../../shared/cellParam.ts";
import type { DimensionId, Metric } from "../../shared/constants.ts";
import { DAY, HOUR, METRIC_GROUPS, METRICS, RATIO_METRICS } from "../../shared/constants.ts";
import { t } from "../../shared/i18n.ts";
import type { Stat, TimeWindow } from "../../shared/types.ts";
import type { Acc, Pivot, PivotOrder, PivotRowView, Rows } from "../stats.ts";
import {
  add,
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
import { addDays, dayStart, hourKey, localDate, wallTime } from "../util.ts";
import type { BaselineWindow } from "./baseline.ts";
import { baselineWindow } from "./baseline.ts";
import { oneOf, sig } from "./common.ts";
import { filtersOf } from "./filter.ts";
import type { AnalysisCompare, AnalysisData, CellPart, PivotCell, ViewContext } from "./types.ts";

/** Metrics only collected for a pivot that shows them; see emptyAcc. */
const PERCENTILES: readonly Metric[] = ["p50Ttft", "p95Ttft", "p50Ms", "p95Ms"];
/** A table without columns shows the percentiles beside a metric of this group (tableColumns). */
const LATENCY: readonly Metric[] = METRIC_GROUPS.find((g) => g.columns.includes("p95Ttft"))?.metrics ?? [];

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

/** The breakdown when none is asked for: the first of these that is not an axis. */
const DEFAULT_PARTS: readonly DimensionId[] = ["provider", "account", "agent", "model"];
/** Bucket of each dimension of absolute time, by which a baseline is lined up with the window shown. */
const TIME_BUCKET: Partial<Record<DimensionId, number>> = { hour: HOUR, day: DAY, week: 7 * DAY };

export interface AnalysisOptions {
  row?: string;
  /** Column dimension; an empty string means no columns, undefined the default. */
  col?: string;
  metric?: string;
  /** Selected row or cell, as the `cell` parameter names it (shared/cellParam.ts). */
  cell?: string;
  /** Lists every row and column (up to a ceiling) instead of the top 40 and 8, and keeps fine time columns. */
  all?: boolean;
  /** Every row and column without a ceiling, time columns as asked: the whole pivot, for a copy of it. */
  whole?: boolean;
  /** Dimension of the selected cell's breakdown, first of these that is not an axis. */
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
}

/** The metric's value of a stat; null when it has none (a ratio without data). */
const metricOf = (s: Stat | undefined, m: Metric): number | null => {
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

export function analysis(
  ctx: ViewContext,
  {
    row = "callerKey",
    col = "model",
    metric = "cost",
    cell = "",
    all = false,
    whole = false,
    parts = DEFAULT_PARTS,
    sort = "",
    baseline,
    tableSorts = false,
    names = null,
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
  const latency = PERCENTILES.includes(m) || (!asked && LATENCY.includes(m));
  // A change sorts as it shows: by the baseline's value of the date, week or hour as far before as the baseline lies
  // (shiftOf), and not at all where the windows do not line up so.
  const shiftRow = prevWin ? shiftOf(rowDim, win, prevWin, ctx.clock) : null;
  const fits =
    !tableSorts ||
    sortFits(sort, { metric: m, split: Boolean(asked), compare: Boolean(prevWin), rowsMatched: Boolean(shiftRow) });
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
    limits = { maxRows: Infinity, maxCols: Infinity };
    maxTimeCols = Infinity;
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
  const dataOf = (pv: Pivot, rowsCut: number): AnalysisData => ({
    rowDim,
    colDim,
    colFrom: colDim !== asked ? asked : "",
    metric: m,
    all,
    sort: order ? sort : "",
    rowsCut,
    ...pv,
    rows: (!order && DIMENSIONS[rowDim].time ? inTimeOrder(pv.rows) : pv.rows).map((r) => ({
      ...r,
      cells: Object.fromEntries(Object.entries(r.cells).map(([k, c]) => [k, cellOut(c, m)])),
    })),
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
  const picked = parseCellParam(cell);
  if (!picked) return data;
  const { row: rid, col: cid } = picked;
  // OTHER stands for the values not listed on their own.
  const shownRows = new Set(p.rows.map((x) => x.id));
  const shownCols = new Set(p.columns.map((x) => x.id));
  const hit = (id: string, picked: string, shown: Set<string>) => (picked === OTHER ? !shown.has(id) : id === picked);
  const R = DIMENSIONS[rowDim];
  const C = colDim ? DIMENSIONS[colDim] : null;
  const mine = filterRows(
    rows,
    (tb, i) => hit(R.id(tb, i), rid, shownRows) && (!C || cid === undefined || hit(C.id(tb, i), cid, shownCols)),
  );
  const st = total(mine, true);
  const rowSpan = spanOf(rowDim, rid, win, ctx.clock);
  const s = series(mine, spanOf(colDim, cid, rowSpan, ctx.clock));
  const part = (d: DimensionId): CellPart[] =>
    group(mine, d)
      .filter((x) => x.id || d !== "account")
      .slice(0, 8)
      .map((x) => ({ id: x.id, name: x.name, extra: x.extra, cost: x.stat.cost, calls: x.stat.calls }));
  const free = (d: string): d is DimensionId => isDimension(d) && d !== rowDim && d !== colDim;
  const partDim = parts.find(free) ?? DEFAULT_PARTS.find(free);
  const partDims = partDim ? [partDim] : [];
  data.cell = {
    row: rid,
    ...(cid === undefined ? {} : { col: cid }),
    rowName: p.rows.find((x) => x.id === rid)?.name || rid,
    colName: p.columns.find((x) => x.id === cid)?.name || "",
    ...st,
    bucket: s.bucket,
    series: s.buckets,
    partDims,
    parts: Object.fromEntries(partDims.map((d) => [d, part(d)])),
  };
  return data;
}
