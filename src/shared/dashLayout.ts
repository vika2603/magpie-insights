// Where an AI dashboard's panels go. The model lays a dashboard out for a wide page: each panel takes a width of the
// 12 columns, a height in row units and, if it asks, a fresh row. The page fits the same layout to its own width: 12
// columns on a wide dashboard, 6 on a medium one, and one on a narrow one, where two small key-figure panels may share
// a row. Panels keep their reading order: each takes the first place after the one before it where it fits, as CSS
// grid's sparse placement does, never an earlier hole. A gap a panel leaves at the end of its row is taken by the
// panel before the gap growing to the right, and a hole under a panel by that panel growing down. A reply drawn
// before panels had widths keeps the layout it had then (spanLayout). Runs in Node and the browser.

import type { DashboardPanel } from "./types.ts";

/** Columns of a wide dashboard, which a panel's width counts. */
export const WIDE_COLUMNS = 12;
export const MEDIUM_COLUMNS = 6;
/** Row units a panel's height counts at most. */
export const MAX_HEIGHT = 4;
/** Dashboard widths, in px, from which the medium and the wide layouts apply. */
export const MEDIUM_FROM = 520;
export const WIDE_FROM = 800;

export type LayoutMode = "wide" | "medium" | "narrow";

/** A panel as its layout reads it: its kind, width of 12 and height in row units. */
export interface LayoutPanel {
  kind: string;
  w: number;
  h: number;
  newRow?: boolean;
}

/** Where a panel goes on a grid: its first column and row (from 1), and the columns and rows it spans. */
export interface Placement {
  col: number;
  row: number;
  w: number;
  h: number;
}

export function modeOf(width: number): LayoutMode {
  if (width >= WIDE_FROM) return "wide";
  return width >= MEDIUM_FROM ? "medium" : "narrow";
}

const clampInt = (v: number, lo: number, hi: number): number =>
  Math.max(lo, Math.min(hi, Math.round(Number.isFinite(v) ? v : lo)));

/** A panel's layout: its width and height, from a reply drawn before panels had them by its span of 4 columns. */
export function layoutOf(p: Pick<DashboardPanel, "kind" | "span" | "w" | "h" | "newRow">): LayoutPanel {
  return {
    kind: p.kind,
    w: clampInt(p.w ?? p.span * 3, 1, WIDE_COLUMNS),
    h: clampInt(p.h ?? 1, 1, MAX_HEIGHT),
    ...(p.newRow ? { newRow: true } : {}),
  };
}

/** Key figures in a quarter of a wide dashboard or less, which may share a narrow dashboard's row with another. */
const isSmall = (p: LayoutPanel): boolean => p.w <= 3 && (p.kind === "kpis" || p.kind === "stat");

/**
 * Places panels of `w` columns and `h` rows on a grid of `cols` columns in their order (see the head of this file);
 * a panel wider than the grid takes all of it.
 */
export function placePanels(items: readonly { w: number; h: number; newRow?: boolean }[], cols: number): Placement[] {
  const taken: boolean[][] = [];
  const free = (r: number, c: number): boolean => !taken[r]?.[c];
  const fits = (r: number, c: number, w: number, h: number): boolean => {
    if (c + w > cols) return false;
    for (let y = r; y < r + h; y++) for (let x = c; x < c + w; x++) if (!free(y, x)) return false;
    return true;
  };
  const mark = (r: number, c: number, w: number, h: number): void => {
    for (let y = r; y < r + h; y++) {
      taken[y] ??= [];
      for (let x = c; x < c + w; x++) taken[y][x] = true;
    }
  };
  const columnFree = (p: Placement, x: number): boolean => {
    for (let y = p.row; y < p.row + p.h; y++) if (!free(y, x)) return false;
    return true;
  };
  // 0-based while placing.
  const out: Placement[] = [];
  /** Widens `p` over the free cells right of it in all its rows, up to `end`. */
  const widen = (p: Placement, end: number): void => {
    while (p.col + p.w < end && columnFree(p, p.col + p.w)) {
      mark(p.row, p.col + p.w, 1, p.h);
      p.w++;
    }
  };
  let r = 0;
  let c = 0;
  let bottom = 0;
  for (const item of items) {
    const w = clampInt(item.w, 1, cols);
    const h = Math.max(1, Math.round(item.h || 1));
    if (item.newRow && out.length) {
      r = bottom;
      c = 0;
    }
    while (!fits(r, c, w, h)) {
      c++;
      if (c + w > cols) {
        r++;
        c = 0;
      }
    }
    mark(r, c, w, h);
    const prev = out.at(-1);
    // The panel before takes the cells it left free before this one in its row, or to its row's end.
    if (prev) widen(prev, r === prev.row ? c : cols);
    out.push({ col: c, row: r, w, h });
    bottom = Math.max(bottom, r + h);
    c += w;
  }
  const last = out.at(-1);
  if (last) widen(last, cols);
  for (const p of out) {
    while (p.row + p.h < bottom) {
      const y = p.row + p.h;
      let open = true;
      for (let x = p.col; x < p.col + p.w; x++) if (!free(y, x)) open = false;
      if (!open) break;
      mark(y, p.col, p.w, 1);
      p.h++;
    }
  }
  return out.map((p) => ({ col: p.col + 1, row: p.row + 1, w: p.w, h: p.h }));
}

/**
 * Which rows of a grid keep a row unit's height: those that hold a panel other than a note. A row of notes alone is
 * as tall as their text, which is shorter than a unit.
 */
export function unitRows(kinds: readonly string[], places: readonly Placement[]): boolean[] {
  const rows: boolean[] = [];
  places.forEach((p, i) => {
    for (let y = p.row; y < p.row + p.h; y++) rows[y - 1] = rows[y - 1] || kinds[i] !== "note";
  });
  return Array.from(rows, Boolean);
}

/**
 * The grid of a dashboard's panels in `mode`: on a medium dashboard a panel up to half as wide takes half of it and a
 * wider one all of it; on a narrow one every panel takes its row but small key figures, two of which share one, and
 * heights follow the content (each panel one row).
 */
export function dashLayout(items: readonly LayoutPanel[], mode: LayoutMode): { cols: number; places: Placement[] } {
  if (mode === "wide") return { cols: WIDE_COLUMNS, places: placePanels(items, WIDE_COLUMNS) };
  if (mode === "medium") {
    const half = MEDIUM_COLUMNS / 2;
    const fitted = items.map((p) => ({ ...p, w: p.w <= WIDE_COLUMNS / 2 ? half : MEDIUM_COLUMNS }));
    return { cols: MEDIUM_COLUMNS, places: placePanels(fitted, MEDIUM_COLUMNS) };
  }
  const fitted = items.map((p) => ({ w: isSmall(p) ? 1 : 2, h: 1, newRow: p.newRow }));
  return { cols: 2, places: placePanels(fitted, 2) };
}

/** Whether the panels come from a reply drawn before panels had widths: none has one. */
export const bySpans = (panels: readonly Pick<DashboardPanel, "w">[]): boolean =>
  panels.every((p) => p.w === undefined);

/**
 * The grid of a reply drawn before panels had widths, as it was laid out then: its spans of 4 columns on a wide
 * dashboard (3 of 12 each), of 2 on a medium one (3 of 6 each), the last of a row widened to its end, and each panel
 * a row on a narrow one. Its rows are as tall as their panels.
 */
export function spanLayout(spans: readonly number[], mode: LayoutMode): { cols: number; places: Placement[] } {
  const [cols, of] = { wide: [WIDE_COLUMNS, 4], medium: [MEDIUM_COLUMNS, 2], narrow: [1, 1] }[mode];
  const widths = spans.map((s) => ({ w: clampInt(s, 1, of) * (cols / of), h: 1 }));
  return { cols, places: placePanels(widths, cols) };
}
