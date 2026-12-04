// What an analysis table shows, read alike by the page (AnalysisView), its CSV copy (tableExport.ts) and the AI
// snapshot (viewport.ts) so that they cannot drift: its columns, a cell as a value or a share, a row's change
// against the baseline, the sorts it offers, and the rows a summary lists.
import type { DimensionId, Metric } from "./constants.ts";
import { OTHER, RATIO_METRICS, TIME_DIMS, tableColumns } from "./constants.ts";
import { fmtChange, fmtMetric } from "./format.ts";
import { msg, t } from "./i18n.ts";
import type { AnalysisData, AnalysisRow, PivotHeader } from "./views.ts";

/** Cells as their values, or as their share of their row's or column's total. */
export const SHARES = ["value", "row", "col"] as const;
export type Share = (typeof SHARES)[number];

const isRate = (m: Metric) => m === "hitRate" || m === "failureRate";
const isAdditive = (m: Metric) => !RATIO_METRICS.includes(m);
export const isTimeDim = (d: DimensionId | ""): boolean => (TIME_DIMS as readonly string[]).includes(d);

/** How the cells show: as shares only for an additive metric split by columns. */
export function shareMode(d: AnalysisData, share: string | null | undefined): Share {
  return isAdditive(d.metric) && d.colDim && (share === "row" || share === "col") ? share : "value";
}

/** A cell's shown value: the metric, or its share of the row's or column's total. */
export function shownCell(d: AnalysisData, r: AnalysisRow, c: PivotHeader, mode: Share): number | null {
  const v = r.cells[c.id]?.[d.metric];
  if (typeof v !== "number" || !Number.isFinite(v)) return null;
  if (mode === "value") return v;
  const base = mode === "row" ? r.stat[d.metric] : c.stat[d.metric];
  return typeof base === "number" && base ? v / base : null;
}

/**
 * The metrics a table without columns shows after the row's name: its metric, then (after the change, when there
 * is a baseline) the others of the metric's group.
 */
export const flatColumns = (d: AnalysisData): Metric[] => tableColumns(d.metric, Boolean(d.compare));

/** Whether rows line up with the baseline, so that each has a change and the table sorts by it. */
export const rowsMatched = (d: AnalysisData): boolean => Boolean(d.compare) && d.compare?.unmatched !== d.rowDim;

/** Why rows or cells have no change: the baseline does not line up with the range by a time axis. Empty when it does. */
export function unmatchedReason(d: AnalysisData): string {
  const cmp = d.compare;
  if (!cmp?.unmatched) return "";
  return t("{period} does not line up with this range by {dim}, so there is no change by {dim}", {
    period: cmp.label,
    dim: d.dims[cmp.unmatched],
  });
}

/**
 * A value's change against the baseline, as the table writes it: a relative change of an additive metric ("new"
 * from nothing), percentage points of a rate, or the difference of any other ratio. Null without one.
 */
export type Change = { unit: "pct" | "pp" | "diff"; value: number } | { unit: "new" } | null;

export function changeOf(m: Metric, cur: number | null | undefined, prev: number | null | undefined): Change {
  if (typeof cur !== "number" || !Number.isFinite(cur) || prev === null || prev === undefined) return null;
  if (isAdditive(m)) {
    if (prev === 0) return cur > 0 ? { unit: "new" } : null;
    return { unit: "pct", value: (cur - prev) / prev };
  }
  return { unit: isRate(m) ? "pp" : "diff", value: cur - prev };
}

/** A row's (or, with `cell`, a cell's) baseline value; a missing one is none of an additive metric. */
export function prevOf(d: AnalysisData, id: string, cell = false): number | null {
  const cmp = d.compare;
  if (!cmp || (cell ? cmp.unmatched : cmp.unmatched === d.rowDim)) return null;
  const v = cell ? cmp.cells[id] : cmp.rows[id];
  if (v !== undefined && v !== null) return v;
  return isAdditive(d.metric) ? 0 : null;
}

export const rowChange = (d: AnalysisData, r: AnalysisRow): Change =>
  changeOf(d.metric, r.stat[d.metric], prevOf(d, r.id));

export function totalChange(d: AnalysisData): Change {
  if (!d.compare) return null;
  const prev = d.compare.total ?? (isAdditive(d.metric) ? 0 : null);
  return changeOf(d.metric, d.total[d.metric], prev);
}

/** A change as the table writes it; one that rounds to nothing has no sign. */
export function fmtChangeOf(m: Metric, ch: Change): string {
  if (!ch) return "—";
  if (ch.unit === "new") return t("new");
  if (ch.unit === "pct") return fmtChange(ch.value);
  const size = ch.unit === "pp" ? (Math.abs(ch.value) * 100).toFixed(1) : fmtMetric(m, Math.abs(ch.value));
  let sign = "";
  if (/[1-9]/.test(size)) sign = ch.value >= 0 ? "+" : "−";
  return ch.unit === "pp" ? t("{delta} pp", { delta: `${sign}${size}` }) : `${sign}${size}`;
}

/** The unit a change of `m` is counted in, as a copy names it in its header. */
const CHANGE_UNITS: Partial<Record<Metric, string>> = {
  avgCost: "USD",
  costPerMTok: "USD",
  avgTtft: "ms",
  p50Ttft: "ms",
  p95Ttft: "ms",
  avgMs: "ms",
  p50Ms: "ms",
  p95Ms: "ms",
  avgQueue: "ms",
  tps: msg("tokens/s"),
  avgOutput: msg("tokens"),
  avgContext: msg("tokens"),
  readWrite: msg("reads per write"),
};

export function changeUnit(m: Metric): string {
  if (isAdditive(m)) return "%";
  if (isRate(m)) return t("pp");
  const unit = CHANGE_UNITS[m] ?? "";
  return unit === "USD" || unit === "ms" ? unit : t(unit);
}

/**
 * Whether the page's table offers `sort` (see AnalysisOptions.sort): the name, the total, the change where rows line
 * up with the baseline, a column it shows, or a share of the row of an additive metric. The service orders the
 * page's rows only by such a sort, and a change of metric drops any other, so a lit header always names the order.
 */
export function sortFits(
  sort: string,
  table: { metric: Metric; split: boolean; compare: boolean; rowsMatched: boolean },
): boolean {
  const by = sort.startsWith("-") ? sort.slice(1) : sort;
  if (!by || by === "name" || by === "total") return true;
  if (by === "delta") return table.compare && table.rowsMatched;
  const colon = by.indexOf(":");
  const kind = by.slice(0, colon);
  const arg = by.slice(colon + 1);
  if (kind === "eff")
    return (
      !table.split &&
      tableColumns(table.metric, table.compare)
        .slice(1)
        .includes(arg as Metric)
    );
  if (kind === "col") return table.split;
  if (kind === "pct") return table.split && isAdditive(table.metric);
  return false;
}

/** Rows of a time dimension a summary lists whole, in time order; beyond this, the top ones. */
const TIME_ROWS_WHOLE = 31;

/**
 * The rows a summary of the table lists: time rows in time order, all of them up to 31, else the top `top` by the
 * ranking (the metric, or cost for a ratio); other rows, and rows in a chosen order, the first `top` as shown.
 */
export function listedRows(d: AnalysisData, top: number): { rows: AnalysisRow[]; kind: "all" | "top" | "first" } {
  if (!isTimeDim(d.rowDim) || d.sort) return { rows: d.rows.slice(0, top), kind: "first" };
  if (d.rows.length <= TIME_ROWS_WHOLE) return { rows: d.rows, kind: "all" };
  const rank = isAdditive(d.metric) ? d.metric : "cost";
  const value = (r: AnalysisRow) => r.stat[rank] ?? Number.NEGATIVE_INFINITY;
  const ranked = d.rows.filter((r) => r.id !== OTHER).sort((a, b) => value(b) - value(a));
  const kept = new Set(ranked.slice(0, top));
  return { rows: d.rows.filter((r) => kept.has(r)), kind: "top" };
}
