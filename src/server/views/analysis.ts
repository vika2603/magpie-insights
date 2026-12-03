// Analysis: a pivot table over any row dimension, column dimension (time included) and metric. A
// selected cell adds its trend and its breakdown by provider, account, agent and model.

import type { DimensionId, Metric } from "../../shared/constants.ts";
import { METRICS } from "../../shared/constants.ts";
import { t } from "../../shared/i18n.ts";
import type { Stat } from "../../shared/types.ts";
import { DIMENSIONS, group, isDimension, OTHER, pivot, select, series, total } from "../stats.ts";
import { oneOf } from "./common.ts";
import { filtersOf } from "./filter.ts";
import type { AnalysisData, CellPart, ViewContext } from "./types.ts";

/** Ratio metrics rank rows and columns by cost; ranking by a ratio would surface tiny groups. */
const RATIO_METRICS: readonly Metric[] = ["hitRate", "avgCost", "avgTtft", "avgMs", "tps"];

export interface AnalysisOptions {
  row?: string;
  /** Column dimension; an empty string means no columns, undefined the default. */
  col?: string;
  metric?: string;
  /** Selected cell: row id, then U+001F and the column id when there are columns. */
  cell?: string;
}

export function analysis(
  ctx: ViewContext,
  { row = "callerKey", col = "model", metric = "cost", cell = "" }: AnalysisOptions = {},
): AnalysisData {
  const { ledger, ui, win } = ctx;
  const rowDim: DimensionId = isDimension(row) ? row : "callerKey";
  const colDim: DimensionId | "" = col && isDimension(col) && col !== rowDim ? col : "";
  const m: Metric = oneOf(METRICS, metric) ? metric : "cost";
  const rows = select(ledger.all(), win, filtersOf(ui));
  const rank = RATIO_METRICS.includes(m) ? (s: Stat) => s.cost : (s: Stat) => s[m] ?? -1;
  const p = pivot(rows, rowDim, colDim, { rank });
  const data: AnalysisData = {
    rowDim,
    colDim,
    metric: m,
    ...p,
    dims: Object.fromEntries(Object.entries(DIMENSIONS).map(([k, d]) => [k, t(d.label)])) as Record<
      DimensionId,
      string
    >,
  };
  if (!cell) return data;
  const [rid, cid] = cell.split("\u001f") as [string, string | undefined];
  // OTHER stands for the values not listed on their own.
  const shownRows = new Set(p.rows.map((x) => x.id));
  const shownCols = new Set(p.columns.map((x) => x.id));
  const hit = (id: string, picked: string, shown: Set<string>) => (picked === OTHER ? !shown.has(id) : id === picked);
  const R = DIMENSIONS[rowDim];
  const C = colDim ? DIMENSIONS[colDim] : null;
  const mine = rows.filter(
    (r) => hit(R.id(r), rid, shownRows) && (!C || cid === undefined || hit(C.id(r), cid, shownCols)),
  );
  const st = total(mine);
  const s = series(mine, win);
  const part = (d: DimensionId): CellPart[] =>
    group(mine, d)
      .filter((x) => x.id || d !== "account")
      .slice(0, 8)
      .map((x) => ({ id: x.id, name: x.name, extra: x.extra, cost: x.stat.cost, calls: x.stat.calls }));
  data.cell = {
    row: rid,
    col: cid ?? "",
    rowName: p.rows.find((x) => x.id === rid)?.name || rid,
    colName: p.columns.find((x) => x.id === cid)?.name || "",
    ...st,
    bucket: s.bucket,
    series: s.buckets,
    parts: { provider: part("provider"), account: part("account"), agent: part("agent"), model: part("model") },
  };
  return data;
}
