// The Analysis view's cells and notes: their keys, shading, figures and short metric names.
import { isTimeDim, ownIdOf, rankMetricOf, rowDimOf, rowsTo, type Share, shownCell } from "../shared/analysisTable";
import { pathOf } from "../shared/cellParam";
import type { Metric } from "../shared/constants";
import { METRIC_NAMES, OTHER } from "../shared/constants";
import { t } from "../shared/i18n";
import type { AnalysisData, AnalysisRow } from "../shared/views";
import { dimName } from "./accountNames";
import { METRIC_SHORT } from "./constants";
import { filterOf, fmtCount, fmtPct } from "./format";
import type { UrlChanges } from "./urlState";

/** Joins a row id and a column id into a cell id, as the URL's `cell` holds it. */
export const SEP = "\u001f";
/** Metrics where a low value is the one to look at, so the darkest shade goes to the lowest. */
export const LOW_IS_NOTABLE: ReadonlySet<string> = new Set(["hitRate", "tps", "readWrite"]);

export const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
export const shortName = (m: Metric) => t(METRIC_SHORT[m] ?? METRIC_NAMES[m]);

/** The page's key of an open row, or of an open cell: its row and column ids joined by SEP. */
export const cellKey = (row: string, col?: string): string => (col === undefined ? row : `${row}${SEP}${col}`);

export const isOther = (r: AnalysisRow): boolean => ownIdOf(r) === OTHER;

/** A row's name in its dimension. */
export const rowText = (d: AnalysisData, r: AnalysisRow): string => dimName(rowDimOf(d, r), { ...r, id: ownIdOf(r) });

/** A row's name after those of the rows over it. */
export const rowPathText = (d: AnalysisData, r: AnalysisRow): string =>
  rowsTo(d, r.id)
    .map((x) => rowText(d, x))
    .join(" › ");

/** The filters that leave a row's records, those of the rows over it included; null when one of them has no filter. */
export function rowFilter(d: AnalysisData, row: string): UrlChanges | null {
  const dims = [d.rowDim, ...d.levels];
  const filters = pathOf(row).map((id, i) => filterOf(dims[i], id));
  return filters.every((f) => f !== null) ? Object.assign({}, ...filters) : null;
}

/** Text around a picker, from a sentence such as "rows by {dim}". */
export const around = (text: string, slot: string): [string, string] => {
  const at = text.indexOf(slot);
  return at < 0 ? [text, ""] : [text.slice(0, at), text.slice(at + slot.length)];
};

/** Shading: five steps by rank among cells of 10 requests or more, and of 1% of the largest unless low is notable. */
export function heatSteps(d: AnalysisData, rows: AnalysisRow[], mode: Share, lowNotable: boolean): Map<string, number> {
  const heat = new Map<string, number>();
  const values: [string, number][] = [];
  let max = 0;
  for (const r of rows) {
    for (const c of d.columns) {
      if ((r.cells[c.id]?.calls ?? 0) < 10) continue;
      const v = shownCell(d, r, c, mode);
      if (v === null) continue;
      values.push([`${r.id}${SEP}${c.id}`, v]);
      max = Math.max(max, v);
    }
  }
  const ranked = lowNotable ? values : values.filter(([, v]) => v > 0 && v >= max * 0.01);
  ranked.sort((a, b) => (lowNotable ? a[1] - b[1] : b[1] - a[1]));
  for (const [i, [id]] of ranked.entries()) heat.set(id, Math.ceil(((ranked.length - i) * 5) / ranked.length));
  return heat;
}

/** The notes behind the card's ⋯: what a count means and what the page leaves out. */
export function cardNotes(d: AnalysisData, totalCost: number): string[] {
  // magpie names a session's project folder only in its live trace, so a split by folder has a blank part.
  const noFolder =
    (d.rowDim === "folder" && d.rows.find((r) => r.id === "")) ||
    (d.colDim === "folder" && d.columns.find((c) => c.id === "")) ||
    null;
  return [
    t("A retried request counts once; a failed try handed on to another account adds its tokens and cost only."),
    d.rowsCut > 0
      ? t("{n} more {n:row is|rows are} merged into Other to keep this page small; Copy CSV has every row.", {
          n: fmtCount(d.rowsCut),
        })
      : "",
    noFolder && totalCost
      ? t(
          "{share} of the cost has no known project folder: magpie names a session's folder only in its live trace, so sessions that ran while Insights was not reading it have none.",
          { share: fmtPct((num(noFolder.stat.cost) || 0) / totalCost) },
        )
      : "",
  ].filter(Boolean);
}

/** The lines behind the caption's ⓘ, which say how to read the table. */
export function readingNotes(d: AnalysisData): string[] {
  const split = Boolean(d.colDim);
  const timeRows = isTimeDim(d.rowDim);
  const rankMetric = rankMetricOf(d.metric);
  return [
    split
      ? t(
          "Shades rank the cells in five steps. Cells of fewer than 10 requests stay plain, as do cells under 1% of the largest unless the lowest are the ones to look at.",
        )
      : "",
    t(
      "Amber marks a cost per request of $0.20 or more, a cache hit rate under 78% or a failure rate of 5% or more, in rows of at least 10 requests and 1% of the cost.",
    ),
    timeRows || d.all
      ? ""
      : t("Rows under 1% of the total {metric} fold away, and at most 15 show until you open the rest.", {
          metric: t(METRIC_NAMES[rankMetric]),
        }),
  ].filter(Boolean);
}
