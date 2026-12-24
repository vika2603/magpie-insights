// Analysis' further levels of rows: under an opened row, the records it holds by the next dimension, with the same
// columns, order, change and trend as the rows over it, down to MAX_LEVELS dimensions.
import { pathKey } from "../../shared/cellParam.ts";
import type { DimensionId } from "../../shared/constants.ts";
import type { Rows } from "../stats.ts";
import { DIMENSIONS, isDimension, OTHER } from "../stats.ts";
import type { AnalysisCompare, AnalysisData, AnalysisRow, AnalysisTrend } from "./types.ts";

/** Dimensions of rows at most, the table's own included. */
export const MAX_LEVELS = 4;
/** Rows under one row before the rest merge into "Other", and rows opened at most. */
export const LEVEL_ROWS = 10;
const MAX_OPENED = 40;

/** The rows under one row, by their own ids. */
export interface LevelRows {
  rows: AnalysisRow[];
  compare?: Pick<AnalysisCompare, "rows" | "cells">;
  trend?: AnalysisTrend["rows"];
}

/**
 * The dimensions under the table's rows: those asked for that are neither an axis nor named twice. A date, week or
 * hour is none, as it is lined up with the baseline by the axes only.
 */
export function levelsOf(asked: readonly string[], axes: readonly string[]): DimensionId[] {
  const out: DimensionId[] = [];
  for (const d of asked)
    if (isDimension(d) && !DIMENSIONS[d].time && !axes.includes(d) && !out.includes(d)) out.push(d);
  return out.slice(0, MAX_LEVELS - 1);
}

/** The records of each of the values `wanted` of `dim`, read as `as` names them. */
function split(
  { tb, idx }: Rows,
  dim: DimensionId,
  wanted: ReadonlySet<string>,
  as: (id: string) => string | null = (id) => id,
): Map<string, Rows> {
  const R = DIMENSIONS[dim];
  const found = new Map<string, number[]>([...wanted].map((id) => [id, []]));
  for (let k = 0; k < idx.length; k++) {
    const id = as(R.id(tb, idx[k]));
    if (id !== null) found.get(id)?.push(idx[k]);
  }
  return new Map([...found].map(([id, own]) => [id, { tb, idx: own }]));
}

/**
 * Adds to `data` the rows under each of its rows in `opened`, and theirs, each with its path from the top as its id.
 * `prevRows` are the baseline's, whose top rows `shiftRow` names as the rows they are compared with; `under` works out
 * the rows of one row by a dimension.
 */
export function addLevels(
  data: AnalysisData,
  opened: readonly string[],
  rows: Rows,
  prevRows: Rows | null,
  shiftRow: (id: string) => string | null,
  under: (rows: Rows, prevRows: Rows | null, dim: DimensionId) => LevelRows,
): void {
  const dims = [data.rowDim, ...data.levels];
  const open = new Set(opened);
  const children: Record<string, AnalysisRow[]> = {};
  let left = MAX_OPENED;

  const visit = (path: string[], ids: string[], own: Rows, before: Rows | null): void => {
    const level = path.length;
    if (level >= data.levels.length) return;
    const wanted = ids.filter((id) => id !== OTHER && open.has(pathKey([...path, id]))).slice(0, left);
    if (!wanted.length) return;
    left -= wanted.length;
    const set = new Set(wanted);
    const mine = split(own, dims[level], set);
    const prior = before && split(before, dims[level], set, level ? undefined : shiftRow);
    const dim = dims[level + 1];
    for (const id of wanted) {
      const at = [...path, id];
      const part = { rows: mine.get(id) as Rows, prev: prior?.get(id) ?? null };
      const found = under(part.rows, part.prev, dim);
      const named = (key: string) => pathKey([...at, key]);
      const keyed = <T>(of: Record<string, T>): [string, T][] => Object.entries(of).map(([k, v]) => [named(k), v]);
      children[pathKey(at)] = found.rows.map((r) => ({ ...r, id: named(r.id), dim }));
      if (data.compare && found.compare) {
        for (const [k, v] of keyed(found.compare.rows)) data.compare.rows[k] = v;
        for (const [k, v] of keyed(found.compare.cells)) data.compare.cells[k] = v;
      }
      if (data.trend && found.trend) for (const [k, v] of keyed(found.trend)) data.trend.rows[k] = v;
      visit(
        at,
        found.rows.map((r) => r.id),
        part.rows,
        part.prev,
      );
    }
  };
  visit(
    [],
    data.rows.map((r) => r.id),
    rows,
    prevRows,
  );
  data.children = children;
}
