// Analysis: a pivot table over any row dimension, column dimension (time included) and metric, with
// a baseline period's values by the same rows and cells (see baseline.ts). A selected cell adds its trend and its
// breakdown by the chosen dimensions.

import type { DimensionId, Metric } from "../../shared/constants.ts";
import { METRICS, RATIO_METRICS } from "../../shared/constants.ts";
import { t } from "../../shared/i18n.ts";
import type { Stat } from "../../shared/types.ts";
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
import type { BaselineWindow } from "./baseline.ts";
import { baselineWindow } from "./baseline.ts";
import { oneOf, sig } from "./common.ts";
import { filtersOf } from "./filter.ts";
import type { AnalysisCompare, AnalysisData, CellPart, PivotCell, ViewContext } from "./types.ts";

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

const DEFAULT_PARTS: readonly DimensionId[] = ["provider", "account", "agent", "model"];
const MAX_PARTS = 6;

export interface AnalysisOptions {
  row?: string;
  /** Column dimension; an empty string means no columns, undefined the default. */
  col?: string;
  metric?: string;
  /** Selected cell: row id, then U+001F and the column id when there are columns. */
  cell?: string;
  /** Lists every row and column (up to a ceiling) instead of the top 40 and 8, and keeps fine time columns. */
  all?: boolean;
  /** Every row and column without a ceiling, time columns as asked: the whole pivot, for a copy of it. */
  whole?: boolean;
  /** Dimensions of the selected cell's breakdown. */
  parts?: readonly string[];
  /**
   * Row order before the top rows are picked, `-` first for descending: name, total, delta (against
   * the previous period), eff:<metric>, col:<column id> (the cell) or pct:<column id> (the cell's share
   * of its row). Empty for the ranking.
   */
  sort?: string;
  /** The window the deltas compare with; the previous period of the same length when not given. */
  baseline?: BaselineWindow | null;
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
 * metric in the previous period; a delta needs it.
 */
function orderOf(sort: string, m: Metric, prev: Map<string, number | null> | null): PivotOrder | null {
  const desc = sort.startsWith("-");
  const by = desc ? sort.slice(1) : sort;
  const additive = !RATIO_METRICS.includes(m);
  const colon = by.indexOf(":");
  const kind = colon < 0 ? by : by.slice(0, colon);
  const arg = colon < 0 ? "" : by.slice(colon + 1);
  let key: ((r: PivotRowView) => number | string | null) | null = null;
  if (by === "name") key = (r) => r.name.toLowerCase();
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
 * The previous window's metric by the rows and cells shown now. Values not listed on their own are
 * merged into "Other" when the pivot has that row or column, as the current period's are.
 */
function comparePrevious(
  prevRows: Rows,
  p: Pivot,
  rowDim: DimensionId,
  colDim: DimensionId | "",
  m: Metric,
): Pick<AnalysisCompare, "total" | "rows" | "cells"> {
  const R = DIMENSIONS[rowDim];
  const C = colDim ? DIMENSIONS[colDim] : null;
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
  const latency = PERCENTILES.includes(m);
  const { tb, idx } = prevRows;
  const rowOnly: Acc[] = [];
  const rowAndCell: Acc[] = [];
  for (let k = 0; k < idx.length; k++) {
    const i = idx[k];
    const rid = rowOf(R.id(tb, i));
    if (rid === null) continue;
    const cid = C ? colOf(C.id(tb, i)) : null;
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
  return { total: metricOf(total(prevRows, latency), m), rows: values(rows), cells: values(cells) };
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
  // A table without columns lists TTFT p95 beside the average; its rows have no cells to collect for.
  const latency = PERCENTILES.includes(m) || !asked;
  const wantsDelta = /^-?delta$/.test(sort);
  const prevByRow =
    wantsDelta && prevRows
      ? new Map(group(prevRows, rowDim, "", latency).map((x): [string, number | null] => [x.id, metricOf(x.stat, m)]))
      : null;
  const order = orderOf(sort, m, prevByRow);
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
  const dataOf = (pv: Pivot, rowsCut: number): AnalysisData => ({
    rowDim,
    colDim,
    colFrom: colDim !== asked ? asked : "",
    metric: m,
    all,
    sort: order ? sort : "",
    rowsCut,
    ...pv,
    rows: pv.rows.map((r) => ({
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
            ...comparePrevious(prevRows, pv, rowDim, colDim, m),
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
  if (!cell) return data;
  const [rid, cid] = cell.split("\u001f") as [string, string | undefined];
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
  const s = series(mine, win);
  const part = (d: DimensionId): CellPart[] =>
    group(mine, d)
      .filter((x) => x.id || d !== "account")
      .slice(0, 8)
      .map((x) => ({ id: x.id, name: x.name, extra: x.extra, cost: x.stat.cost, calls: x.stat.calls }));
  const partDims = [...new Set(parts)].filter(isDimension).slice(0, MAX_PARTS);
  data.cell = {
    row: rid,
    col: cid ?? "",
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
