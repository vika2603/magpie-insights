// Which tab over Analysis the table on screen is, and what opening one changes.
import { type Share, shareMode } from "../shared/analysisTable";
import { type AnalysisTab, READING_PARAMS, TABLE_PARAMS, type TabParams, tabParams } from "../shared/analysisTabs";
import { FILTERS, METRIC_NAMES } from "../shared/constants";
import { t } from "../shared/i18n";
import type { FilterState } from "../shared/types";
import type { AnalysisData } from "../shared/views";
import { PRESETS } from "./constants";
import type { UrlChanges } from "./urlState";

/** The tabs every reader has, by their names. */
export const PRESET_TABS: readonly AnalysisTab[] = PRESETS.map((p) => ({
  id: p.name,
  name: p.name,
  params: tabParams(
    Object.entries({ rows: p.rows, levels: p.levels?.join(), cols: p.cols ?? "none", metric: p.metric }),
  ),
}));

export const isPreset = (tab: AnalysisTab): boolean => PRESET_TABS.includes(tab);

/** The table on screen as a tab keeps it. Days picked to compare with are of one time only, so they are left out. */
export function shownParams(d: AnalysisData, filter: FilterState | undefined, share: Share): TabParams {
  const mode = shareMode(d, share);
  return tabParams(
    Object.entries({
      ...Object.fromEntries(FILTERS.map((k) => [k, filter?.[k]])),
      rows: d.rowDim,
      levels: d.levels.join(),
      cols: d.colFrom || d.colDim || "none",
      metric: d.metric,
      also: d.also.join(),
      vs: d.compare?.vs === "week" ? "week" : "",
      sort: d.sort,
      share: mode === "value" ? "" : mode,
    }),
  );
}

/**
 * The tab the table `now` is: one of the same rows, columns and figure whose filters are all set, and of several the
 * one that differs in the least, the reader's own first. `changed` when it differs in anything a tab keeps.
 */
export function tabOf(
  now: TabParams,
  own: readonly AnalysisTab[],
): { tab: AnalysisTab; changed: boolean } | { tab: null; changed: true } {
  const other = (k: string, x: AnalysisTab) => (x.params[k] ?? "") !== (now[k] ?? "");
  let best: { tab: AnalysisTab; n: number } | null = null;
  for (const x of [...own, ...PRESET_TABS]) {
    if (TABLE_PARAMS.some((k) => other(k, x)) || FILTERS.some((k) => x.params[k] && other(k, x))) continue;
    const n = [...READING_PARAMS, ...FILTERS].filter((k) => other(k, x)).length;
    if (!best || n < best.n) best = { tab: x, n };
  }
  return best ? { tab: best.tab, changed: best.n > 0 } : { tab: null, changed: true };
}

/**
 * What opens `tab` over the table `now`. The reader's filters stay unless the tab has its own, and what `left`, the own
 * tab they come from, had brought goes with it.
 */
export function opening(tab: AnalysisTab, now: TabParams, left: AnalysisTab | null): UrlChanges {
  const { params } = tab;
  const out: UrlChanges = { exp: null, cell: null, parts: null };
  for (const k of [...TABLE_PARAMS, "also", "sort"]) out[k] = params[k] ?? null;
  const brought = (k: string) => Boolean(left?.params[k]) && left?.params[k] === now[k];
  for (const k of ["vs", "share"]) if (!isPreset(tab) || brought(k)) out[k] = params[k] ?? null;
  if ("vs" in out) Object.assign(out, { vsFrom: null, vsTo: null });
  const filtered = FILTERS.some((k) => params[k]);
  for (const k of FILTERS) if (filtered || brought(k)) out[k] = params[k] ?? null;
  return out;
}

/** The rows and columns of a table in words: "Provider › Account × Day · Requests". */
export function tableName(params: TabParams, dims: Readonly<Record<string, string>>): string {
  const rows = [params.rows, ...(params.levels?.split(",") ?? [])].map((k) => dims[k] ?? k).join(" › ");
  const cols = params.cols && params.cols !== "none" ? ` × ${dims[params.cols] ?? params.cols}` : "";
  return `${rows}${cols} · ${t(METRIC_NAMES[params.metric as keyof typeof METRIC_NAMES] ?? params.metric)}`;
}
