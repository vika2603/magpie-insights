// Dashboard panels bound to a ledger query: what a panel's query may ask, and its figures, read again each time the
// reply is shown. The figures come from the pivot that the Analysis view and pivot_usage use (stats.ts pivot) over the
// ledger's rows of the range, within the same row and range caps. A panel's figures are kept until rows in its range
// change, and at most VIEW_TTL_MS while its range moves with now, as the service's view cache keeps a view.

import { type AccountNames, accountForAi, accountName } from "../../shared/accountNames.ts";
import type { DimensionId, Metric, PanelKind } from "../../shared/constants.ts";
import {
  FILTERS,
  HOUR,
  METRIC_NAMES,
  METRICS,
  OTHER,
  QUERY_KINDS,
  RATIO_METRICS,
  tableColumns,
} from "../../shared/constants.ts";
import { formatFilterValue, optionsOf, parseFilterValue } from "../../shared/filters.ts";
import { fmtRangeName } from "../../shared/format.ts";
import { currentLang, localeTag, t } from "../../shared/i18n.ts";
import type {
  AiDashboardItem,
  DashboardPanel,
  FilterState,
  PanelAxisItem,
  PanelFigures,
  PanelQuery,
  Stat,
  TimeWindow,
  VisualDataPoint,
} from "../../shared/types.ts";
import type { Ledger } from "../ledger.ts";
import { latestNames } from "../lookup.ts";
import type { GatewayKeysResponse, Magpie } from "../magpie.ts";
import type { PivotRowView, Rows } from "../stats.ts";
import { DIMENSIONS, isDimension, pivot, select, total } from "../stats.ts";
import type { DayClock } from "../util.ts";
import { addDays, hourKey, hourStart, localDate, safeErrorMessage, weekdayOf } from "../util.ts";
import { baselineByRow, orderOf, shiftOf } from "../views/analysis.ts";
import { previousWindow } from "../views/baseline.ts";
import { filterOptions, filtersOf } from "../views/filter.ts";
import { viewLink } from "../views/viewLink.ts";
import { filterArg, filtersById, periodContext } from "./read.ts";

/** What a panel's query is read from. */
export interface PanelSource {
  magpie: Magpie;
  ledger: Ledger;
}

/** Rows a panel lists at most and by default; the rest are merged into one Other row. */
export const PANEL_ROWS: Readonly<Partial<Record<PanelKind, { max: number; def: number }>>> = {
  // A bar chart takes 16 items, and a donut's slices and a stack's series 8 colours: Other is the last of them.
  bar: { max: 15, def: 10 },
  donut: { max: 7, def: 6 },
  stack: { max: 7, def: 6 },
  table: { max: 20, def: 10 },
  heatmap: { max: 12, def: 12 },
};
export const MAX_TABLE_METRICS = 6;
export const MAX_STAT_METRICS = 4;
/** Buckets of a time axis at most: a trend's and a stacked trend's columns, a sparkline's points, a heatmap's rows or columns of time. */
export const MAX_BUCKETS = 60;
/** Columns of a heatmap by a dimension that is not time; time columns are never merged. */
const HEAT_COLS = 12;
/** The dimensions a trend, a stacked trend or a sparkline runs along. */
const AXIS_DIMS = ["hour", "day", "week"] as const;
type AxisDim = (typeof AXIS_DIMS)[number];
const isAxis = (d: string): d is AxisDim => (AXIS_DIMS as readonly string[]).includes(d);

/** Metrics only collected for the figures that show them (stats.ts emptyAcc). */
const PERCENTILES: readonly Metric[] = ["p50Ttft", "p95Ttft", "p50Ms", "p95Ms"];
const LABEL_CHARS = 80;

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const isMetric = (v: string): v is Metric => (METRICS as readonly string[]).includes(v);
const str = (v: unknown): string => (typeof v === "string" || typeof v === "number" ? String(v).trim() : "");
const additive = (m: Metric): boolean => !RATIO_METRICS.includes(m);

function metricList(v: unknown): Metric[] {
  let raw: unknown[] = [];
  if (Array.isArray(v)) raw = v;
  else if (typeof v === "string" && v) raw = v.split(",");
  const out: Metric[] = [];
  for (const x of raw.map(str)) {
    if (!isMetric(x)) throw new Error(`Unknown metric: ${x}`);
    if (!out.includes(x)) out.push(x);
  }
  return out;
}

function dimensionOf(v: unknown, fallback: DimensionId | "", what: string): DimensionId | "" {
  const d = str(v);
  if (!d) return fallback;
  if (!isDimension(d)) throw new Error(`Unknown ${what} dimension: ${d}`);
  return d;
}

/**
 * Validates and normalizes a panel's query as the model writes it (pivot_usage's arguments, filters among them or
 * under `filters`), or as a normalized query comes back from the page; throws with a message for the model. The period
 * is checked against the ledger's clock when the query is read (bindQueries, figuresOf).
 */
export function parsePanelQuery(kind: PanelKind, raw: unknown): PanelQuery {
  if (!QUERY_KINDS.includes(kind)) {
    let hint = "give its figures as items";
    if (kind === "kpis") hint = "use stat for key figures read from the ledger";
    else if (kind === "note") hint = "give its text";
    throw new Error(`A ${kind} panel takes no query; ${hint}`);
  }
  const o = isRecord(raw) ? raw : {};
  const asked = str(o.metric);
  if (asked && !isMetric(asked)) throw new Error(`Unknown metric: ${asked}`);
  let metrics = metricList(o.metrics);
  const metric: Metric = asked && isMetric(asked) ? asked : (metrics[0] ?? "cost");
  if (kind === "table") {
    if (!metrics.length) metrics = tableColumns(metric, false);
    if (metrics.length > MAX_TABLE_METRICS)
      throw new Error(`A table has at most ${MAX_TABLE_METRICS} metrics, got ${metrics.length}`);
  } else if (kind === "stat") {
    if (!metrics.length) metrics = [metric];
    if (metrics.length > MAX_STAT_METRICS)
      throw new Error(`A stat panel has at most ${MAX_STAT_METRICS} metrics, got ${metrics.length}`);
  } else {
    metrics = [metric];
  }
  if ((kind === "donut" || kind === "stack") && !additive(metric))
    throw new Error(
      `A ${kind} adds its parts up, so it takes a metric that adds up (such as cost, calls or tokens), not ${metric}`,
    );

  let row: DimensionId | "" = "";
  let col: DimensionId | "" = "";
  if (kind === "trend" || kind === "stack") {
    row = dimensionOf(o.row, "", "row");
    if (row && !isAxis(row))
      throw new Error(`A ${kind}'s row is its time axis: hour, day or week, or none to follow the range; got ${row}`);
  } else if (kind === "heatmap") {
    row = dimensionOf(o.row, "weekday", "row");
  } else if (kind !== "stat") {
    row = dimensionOf(o.row, "callerKey", "row");
  }
  if (kind === "stack") {
    col = dimensionOf(o.col, "model", "column");
    if (isAxis(col)) throw new Error(`A stack's col names its series, such as model or callerKey; got ${col}`);
  } else if (kind === "heatmap") {
    col = dimensionOf(o.col, "hourOfDay", "column");
    if (col === row) throw new Error("A heatmap's rows and columns need different dimensions");
  } else if (str(o.col)) {
    throw new Error(`A ${kind} panel takes no col; a stack shows a second dimension over time, a heatmap any two`);
  }

  const rows = PANEL_ROWS[kind];
  const n = Number(o.limit);
  let limit = rows?.def ?? 0;
  if (rows && Number.isFinite(n) && n >= 1) limit = Math.min(rows.max, Math.round(n));
  const filters: PanelQuery["filters"] = {};
  const given = isRecord(o.filters) ? o.filters : {};
  for (const k of FILTERS) {
    const spec = filterArg(o[k] ?? given[k]);
    if (spec?.values.length) filters[k] = formatFilterValue(spec.values, spec.exclude);
  }
  return {
    row,
    col,
    metric,
    metrics,
    sort: kind === "trend" || kind === "stack" || kind === "stat" ? "" : str(o.sort).slice(0, 120),
    limit,
    period: str(o.period).slice(0, 40) || "today",
    filters,
  };
}

/**
 * The panels' queries with each gateway key given by name and each account by alias or reference turned into its id,
 * which the dashboard names each time it is shown (keyNamesOf, the account names), and each period checked against the
 * ledger's clock; throws naming the first panel whose query cannot be read.
 */
export async function bindQueries(item: AiDashboardItem, src: PanelSource): Promise<AiDashboardItem> {
  const panels = await Promise.all(
    item.panels.map(async (p): Promise<DashboardPanel> => {
      const q = p.query;
      if (!q) return p;
      try {
        const query = { ...q, filters: await filtersById(q.filters, src) };
        periodContext({ period: query.period }, src.magpie, src.ledger);
        return { ...p, query };
      } catch (e) {
        throw new Error(`The query of panel "${p.title}" is invalid: ${safeErrorMessage(e)}`);
      }
    }),
  );
  return { ...item, panels };
}

/* ------------------------------ Time axes ------------------------------ */

const mondayOf = (day: string): string => addDays(day, -weekdayOf(day));

/** The buckets of `dim` from `start` to `end` in time order, by `clock`; more than `max` stops the count. */
function bucketIds(dim: AxisDim, start: number, end: number, clock: DayClock, max = MAX_BUCKETS): string[] {
  const out: string[] = [];
  if (end <= start) return out;
  if (dim === "hour") {
    const seen = new Set<string>();
    for (let at = hourStart(start, clock); at < end && out.length <= max; at += HOUR) {
      const id = hourKey(at, clock);
      if (!seen.has(id)) out.push(id);
      seen.add(id);
    }
    return out;
  }
  const last = localDate(0, end - 1, clock);
  const step = dim === "week" ? 7 : 1;
  let day = localDate(0, start, clock);
  if (dim === "week") day = mondayOf(day);
  for (; day <= last && out.length <= max; day = addDays(day, step)) out.push(day);
  return out;
}

interface Axis {
  dim: AxisDim;
  ids: string[];
}

/** Where the range's buckets start: a range from the start of the ledger begins at its first row. */
function startOf(win: TimeWindow, rows: Rows): number {
  if (win.start > 0) return win.start;
  return rows.idx.length ? rows.tb.t[rows.idx[0]] : win.end;
}

/**
 * The time axis over `win`: the dimension asked for when it gives 2 to MAX_BUCKETS buckets, else hours for up to two
 * days, then days, then weeks.
 */
function axisOf(asked: DimensionId | "", win: TimeWindow, rows: Rows, clock: DayClock): Axis {
  const start = startOf(win, rows);
  if (asked && isAxis(asked)) {
    const ids = bucketIds(asked, start, win.end, clock);
    if (ids.length >= 2 && ids.length <= MAX_BUCKETS) return { dim: asked, ids };
  }
  const tries: AxisDim[] = win.end - start <= 48 * HOUR ? ["hour", "day", "week"] : ["day", "week"];
  let ids: string[] = [];
  for (const dim of tries) {
    ids = bucketIds(dim, start, win.end, clock);
    if (ids.length <= MAX_BUCKETS) return { dim, ids };
  }
  return { dim: "week", ids: ids.slice(-MAX_BUCKETS) };
}

/** A bucket's label on an axis: a date or week as MM-DD, an hour as HH:00, with its date when the axis spans days. */
function axisLabel(dim: AxisDim, id: string, manyDays: boolean): string {
  if (dim !== "hour") return id.slice(5, 10);
  const hour = t("{hour}:00", { hour: id.slice(11, 13) });
  return manyDays ? `${id.slice(5, 10)} ${hour}` : hour;
}

const axisLabels = (axis: Axis): string[] => {
  const manyDays =
    axis.dim === "hour" && axis.ids.length > 0 && axis.ids[0].slice(0, 10) !== axis.ids.at(-1)?.slice(0, 10);
  return axis.ids.map((id) => axisLabel(axis.dim, id, manyDays));
};

/** Every value of a dimension of the clock, so a heatmap shows its empty hours and days too; null for any other. */
function cycleOf(dim: DimensionId): PanelAxisItem[] | null {
  if (dim === "hourOfDay")
    return Array.from({ length: 24 }, (_, h) => {
      const id = String(h).padStart(2, "0");
      return { id, label: id };
    });
  if (dim === "weekday")
    // 2024-01-01 is a Monday, the first day of the week the weekday dimension counts from.
    return Array.from({ length: 7 }, (_, d) => ({
      id: String(d),
      label: new Date(`${addDays("2024-01-01", d)}T12:00:00Z`).toLocaleDateString(localeTag(), {
        weekday: "short",
        timeZone: "UTC",
      }),
    }));
  return null;
}

/* ------------------------------ Figures ------------------------------ */

/** The metric's value of a stat; null when it has none (a ratio without data). */
const metricOf = (s: Stat | undefined, m: Metric): number | null => {
  const v = s?.[m];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
};

/** A chart item's unit for a metric, as the page's charts format values (ui/format.ts fmtChartVal), and its scale. */
function chartUnit(m: Metric): { unit: string; scale: number } {
  if (m === "cost" || m === "avgCost" || m === "costPerMTok") return { unit: "usd", scale: 1 };
  if (m === "hitRate" || m === "failureRate") return { unit: "pct", scale: 100 };
  if (["avgQueue", "avgTtft", "p50Ttft", "p95Ttft", "avgMs", "p50Ms", "p95Ms"].includes(m))
    return { unit: "ms", scale: 1 };
  if (["calls", "errors", "rejected"].includes(m)) return { unit: "count", scale: 1 };
  if (m === "tps") return { unit: "tok/s", scale: 1 };
  if (m === "readWrite") return { unit: "×", scale: 1 };
  return { unit: "tokens", scale: 1 };
}

const rankOf = (m: Metric) => (RATIO_METRICS.includes(m) ? (s: Stat) => s.cost : (s: Stat) => s[m] ?? -1);

/** Rows of a time dimension in time order, Other last; any other dimension's as ranked. */
function inOrder<T extends { id: string }>(dim: DimensionId, rows: T[], sorted: boolean): T[] {
  if (sorted || !DIMENSIONS[dim].time) return rows;
  return rows.toSorted((a, b) => {
    if (a.id === OTHER || b.id === OTHER) return a.id === OTHER ? 1 : -1;
    return a.id < b.id ? -1 : 1;
  });
}

/**
 * A row's second part: its own (an account's provider), else its id where another row shown has the same name, as two
 * providers of one name have.
 */
function extraOf(rows: readonly { id: string; name: string; extra: string }[]): (r: (typeof rows)[number]) => string {
  const seen = new Map<string, number>();
  for (const r of rows) seen.set(r.name, (seen.get(r.name) ?? 0) + 1);
  return (r) => (r.extra || ((seen.get(r.name) ?? 0) > 1 && r.id !== OTHER ? r.id : "")).slice(0, LABEL_CHARS);
}

const point = (label: string, value: number | null, more: Partial<VisualDataPoint> = {}): VisualDataPoint => ({
  label: label.slice(0, LABEL_CHARS),
  value,
  pct: null,
  elapsedPct: null,
  valueText: "",
  sub: "",
  tone: "default",
  ...more,
});

/** The range as the page names it; N whole days, which only the AI's tools ask for, as "Last N days". */
const rangeName = (ui: FilterState): string =>
  ui.range === "days" ? t("Last {n} {n:day|days}", { n: ui.days ?? 1 }) : fmtRangeName(ui);

const byDelta = (q: PanelQuery): boolean => /^-?delta$/.test(q.sort);
const byAccountName = (q: PanelQuery): boolean => q.row === "account" && /^-?name$/.test(q.sort);

/**
 * Reads a panel's figures from the ledger; throws with a message for the reader. Rows are ordered as pivot_usage and
 * Analysis order them: accounts by the names shown (`names`), a change against the previous period.
 */
function readFigures(kind: PanelKind, q: PanelQuery, src: PanelSource, now: number, names: AccountNames | null): Entry {
  const ctx = periodContext({ period: q.period, ...q.filters }, src.magpie, src.ledger, now);
  const { ui, win, clock } = ctx;
  const filters = filtersOf(ui);
  const prevWin = kind === "stat" || byDelta(q) ? previousWindow(ui, win, clock, now) : null;
  const tb = src.ledger.rowsFor(prevWin ? [win, prevWin] : [win]);
  const rows = select(tb, win, filters);
  const m = q.metric;
  const latency = q.metrics.some((x) => PERCENTILES.includes(x));
  const figures: PanelFigures = { range: rangeName(ui), compare: "", items: [], unit: "" };
  const shiftRow = prevWin && byDelta(q) && q.row ? shiftOf(q.row, win, prevWin, clock) : null;
  const prevByRow =
    prevWin && shiftRow
      ? baselineByRow(select(tb, prevWin, filters), q.row as DimensionId, m, shiftRow, latency)
      : null;
  const nameOf = names && q.row === "account" ? (r: PivotRowView) => accountName(names, r.id, r.name, true) : undefined;
  const order = q.sort ? orderOf(q.sort, m, prevByRow, nameOf) : null;
  const sorted = Boolean(order);
  /** The panel's rows, and its columns, by its metric in Analysis. */
  const inAnalysis = (rows: string, cols = "none") =>
    viewLink(ctx, { view: "analysis", rows, cols, metric: m, ...(q.sort ? { sort: q.sort } : {}) }, now);
  const { unit, scale } = chartUnit(m);
  const scaled = (v: number | null) => (v === null ? null : v * scale);

  if (kind === "bar" || kind === "donut") {
    const row = q.row as DimensionId;
    figures.view = inAnalysis(row);
    const p = pivot(rows, row, "", { maxRows: q.limit, rank: rankOf(m), order, latency });
    const extra = extraOf(p.rows);
    figures.unit = unit;
    figures.items = inOrder(row, p.rows, sorted).map((r) =>
      point(r.name, scaled(metricOf(r.stat, m)), { id: r.id, sub: extra(r) }),
    );
  } else if (kind === "table") {
    const row = q.row as DimensionId;
    figures.view = inAnalysis(row);
    const p = pivot(rows, row, "", { maxRows: q.limit, rank: rankOf(m), order, latency });
    const extra = extraOf(p.rows);
    figures.columns = q.metrics.map((x) => ({ label: t(METRIC_NAMES[x]), metric: x }));
    figures.rows = inOrder(row, p.rows, sorted).map((r) => ({
      id: r.id,
      label: r.name.slice(0, LABEL_CHARS),
      ...(extra(r) ? { extra: extra(r) } : {}),
      cells: q.metrics.map((x) => metricOf(r.stat, x)),
    }));
  } else if (kind === "trend") {
    const axis = axisOf(q.row, win, rows, clock);
    figures.view = inAnalysis(axis.dim);
    const p = pivot(rows, axis.dim, "", { maxRows: Infinity, latency });
    const byId = new Map(p.rows.map((r) => [r.id, r.stat]));
    const labels = axisLabels(axis);
    figures.unit = unit;
    figures.items = axis.ids.map((id, i) => {
      const v = metricOf(byId.get(id), m);
      return point(labels[i], scaled(v ?? (additive(m) ? 0 : null)), { id });
    });
  } else if (kind === "stack") {
    const axis = axisOf(q.row, win, rows, clock);
    figures.view = inAnalysis(q.col, axis.dim);
    const p = pivot(rows, q.col as DimensionId, axis.dim, { maxRows: q.limit, rank: rankOf(m) });
    const extra = extraOf(p.rows);
    // A series with nothing in any column, such as a model whose requests all failed in a stack of cost, adds no part.
    const series = p.rows.map((r) => ({
      id: r.id,
      label: r.name.slice(0, LABEL_CHARS),
      ...(extra(r) ? { extra: extra(r) } : {}),
      values: axis.ids.map((id) => metricOf(r.cells[id], m) ?? 0),
    }));
    figures.stack = { x: axis.ids, hourly: axis.dim === "hour", series: series.filter((s) => s.values.some(Boolean)) };
  } else if (kind === "heatmap") {
    const row = q.row as DimensionId;
    const col = q.col as DimensionId;
    figures.view = inAnalysis(row, col);
    const timeAxis = (d: DimensionId): PanelAxisItem[] | null => {
      const cycle = cycleOf(d);
      if (cycle || !isAxis(d)) return cycle;
      const axis = { dim: d, ids: bucketIds(d, startOf(win, rows), win.end, clock) };
      if (axis.ids.length > MAX_BUCKETS)
        throw new Error(
          t("A heatmap by {dim} has too many cells for this range; pick a shorter range", {
            dim: t(DIMENSIONS[d].label),
          }),
        );
      const labels = axisLabels(axis);
      return axis.ids.map((id, i) => ({ id, label: labels[i] }));
    };
    const rowAxis = timeAxis(row);
    const colAxis = timeAxis(col);
    const p = pivot(rows, row, col, {
      maxRows: rowAxis ? Infinity : q.limit,
      maxCols: colAxis ? Infinity : HEAT_COLS,
      rank: rankOf(m),
      order: rowAxis ? null : order,
      latency,
    });
    const byRow = new Map(p.rows.map((r) => [r.id, r]));
    const named = (x: { id: string; name: string; extra: string }): PanelAxisItem => ({
      id: x.id,
      label: x.name.slice(0, LABEL_CHARS),
      ...(x.extra ? { extra: x.extra.slice(0, LABEL_CHARS) } : {}),
    });
    const rowItems = rowAxis ?? p.rows.map(named);
    const colItems = colAxis ?? p.columns.map(named);
    figures.heat = {
      rows: rowItems,
      cols: colItems,
      cells: rowItems.map((r) => colItems.map((c) => metricOf(byRow.get(r.id)?.cells[c.id], m))),
    };
  } else if (kind === "stat") {
    figures.view = viewLink(ctx, { view: "usage" }, now);
    const cur = total(rows, latency);
    const prev = prevWin ? total(select(tb, prevWin, filters), latency) : null;
    const axis = axisOf("", win, rows, clock);
    const p = pivot(rows, axis.dim, "", { maxRows: Infinity, latency });
    const byId = new Map(p.rows.map((r) => [r.id, r.stat]));
    figures.compare = prevWin?.label ?? "";
    figures.items = q.metrics.map((x) =>
      point(t(METRIC_NAMES[x]), metricOf(cur, x), {
        metric: x,
        prev: prev ? metricOf(prev, x) : null,
        spark: axis.ids.map((id) => metricOf(byId.get(id), x) ?? (additive(x) ? 0 : null)),
      }),
    );
  }
  return { figures, win, spans: prevWin ? [win, prevWin] : [win] };
}

/* ------------------------------ Kept figures ------------------------------ */

/** How long figures whose range ends now are kept, as the service keeps such a view (ops.ts VIEW_CACHE_TTL_MS). */
const VIEW_TTL_MS = 15000;
const KEPT_MAX = 96;

interface Entry {
  figures: PanelFigures;
  win: TimeWindow;
  spans: TimeWindow[];
}

interface Kept extends Entry {
  at: number;
  version: number;
  moving: boolean;
}

const kept = new WeakMap<Ledger, Map<string, Kept>>();

/** A panel's figures, kept as long as rows in their range stay the same; throws with a message for the reader. */
function figuresOf(kind: PanelKind, q: PanelQuery, src: PanelSource): PanelFigures {
  const { ledger } = src;
  if (!ledger.ready) throw new Error(t("Local copy of request records is not ready yet"));
  const names = byAccountName(q) ? latestNames(src.magpie) : null;
  const key = `${currentLang()}|${kind}|${names?.version ?? ""}|${JSON.stringify(q)}`;
  let map = kept.get(ledger);
  if (!map) kept.set(ledger, (map = new Map()));
  const now = Date.now();
  const hit = map.get(key);
  if (hit && !ledger.changedSince(hit.version, hit.spans)) {
    if (hit.moving ? now - hit.at < VIEW_TTL_MS : sameWindow(hit.win, q, src, now)) return hit.figures;
  }
  const version = ledger.version;
  const entry = readFigures(kind, q, src, now, names);
  const moving = entry.win.end >= now;
  // A range that ends now moves on while the figures are kept, so the rows of that while count too.
  const spans = moving ? entry.spans.map((s) => (s.end >= now ? { ...s, end: s.end + VIEW_TTL_MS } : s)) : entry.spans;
  map.delete(key);
  map.set(key, { ...entry, spans, at: now, version, moving });
  if (map.size > KEPT_MAX) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  return entry.figures;
}

/** Whether a range that has ended is still the same, as yesterday is another day after midnight. */
function sameWindow(win: TimeWindow, q: PanelQuery, src: PanelSource, now: number): boolean {
  const { win: next } = periodContext({ period: q.period, ...q.filters }, src.magpie, src.ledger, now);
  return next.start === win.start && next.end === win.end;
}

/** A query-bound panel with its figures read now, or with why they could not be. */
export function panelFigures(kind: PanelKind, q: PanelQuery, src: PanelSource): PanelFigures {
  try {
    return figuresOf(kind, q, src);
  } catch (e) {
    return { items: [], unit: "", error: safeErrorMessage(e) || t("Could not read this panel's figures") };
  }
}

/**
 * The names of the gateway keys the dashboard's queries filter by: by magpie's key list as last read, else as the
 * ledger's recent rows name them; a key neither knows is left out.
 */
function keyNamesOf(item: AiDashboardItem, src: PanelSource): Record<string, string> | undefined {
  const ids = new Set(item.panels.flatMap((p) => parseFilterValue(p.query?.filters.callerKey)?.values ?? []));
  if (!ids.size) return undefined;
  const listed =
    typeof src.magpie.latest === "function"
      ? (src.magpie.latest<GatewayKeysResponse>("admin/gateway-keys")?.keys ?? [])
      : [];
  const seen = src.ledger.ready ? optionsOf(filterOptions(src.ledger), "callerKey") : [];
  const out: Record<string, string> = {};
  for (const id of ids) {
    const name = listed.find((k) => k.id === id)?.name || seen.find((o) => o.id === id)?.name;
    if (name) out[id] = name;
  }
  return out;
}

/**
 * The dashboard with the figures of its query-bound panels read now, and the names of the gateway keys they filter
 * by; one without such panels as it is.
 */
export function showDashboard(item: AiDashboardItem, src: PanelSource): AiDashboardItem {
  if (!item.panels.some((p) => p.query)) return item;
  const keyNames = keyNamesOf(item, src);
  return {
    ...item,
    panels: item.panels.map((p) => {
      if (!p.query) return p;
      const { error: _old, ...rest } = p;
      return { ...rest, ...panelFigures(p.kind, p.query, src) };
    }),
    ...(keyNames ? { keyNames } : {}),
  };
}

/* ------------------------------ For the model ------------------------------ */

const DIGEST_ROWS = 6;
const rounded = (v: number | null | undefined): number | null =>
  v === null || v === undefined || !Number.isFinite(v) ? null : Number(v.toPrecision(4));

/**
 * What a query-bound panel shows, in brief, so the model's reply agrees with the figures drawn: its range, and its top
 * rows, totals or extremes. Rates are fractions of 1, costs in USD, times in ms. An account is named as pivot_usage
 * names it: by its alias with a reference, never by an email the alias stands for.
 */
export function panelDigest(p: DashboardPanel, names: AccountNames | null): Record<string, unknown> {
  const q = p.query;
  if (!q) return {};
  if (p.error) return { error: p.error };
  const nameOn =
    (dim: DimensionId | "") =>
    (x: { id?: string; label: string }): string =>
      dim === "account" && x.id ? accountForAi(names, x.id, x.label) : x.label;
  const byRow = nameOn(q.row);
  const byCol = nameOn(q.col);
  const out: Record<string, unknown> = { range: p.range, metric: q.metrics.length > 1 ? q.metrics : q.metric };
  const scale = chartUnit(q.metric).scale;
  const unscaled = (v: number | null) => rounded(v === null ? null : v / scale);
  if (p.kind === "bar" || p.kind === "donut") {
    out.top = p.items.slice(0, DIGEST_ROWS).map((x) => [byRow(x), unscaled(x.value)]);
  } else if (p.kind === "trend") {
    const vals = p.items.map((x) => x.value ?? 0);
    const peak = vals.indexOf(Math.max(...vals));
    out.buckets = p.items.length;
    if (additive(q.metric)) out.total = unscaled(vals.reduce((a, b) => a + b, 0));
    if (peak >= 0) out.peak = [p.items[peak].label, unscaled(vals[peak])];
  } else if (p.kind === "table") {
    out.rows = (p.rows ?? [])
      .slice(0, DIGEST_ROWS)
      .map((r) => [byRow(r), ...r.cells.map((c) => (typeof c === "number" ? rounded(c) : c))]);
  } else if (p.kind === "stack" && p.stack) {
    out.series = p.stack.series
      .slice(0, DIGEST_ROWS)
      .map((s) => [byCol(s), rounded(s.values.reduce((a, b) => a + b, 0))]);
  } else if (p.kind === "heatmap" && p.heat) {
    const { rows, cols, cells } = p.heat;
    let top = { r: -1, c: -1, v: -Infinity };
    for (let r = 0; r < cells.length; r++)
      for (let c = 0; c < cells[r].length; c++) {
        const v = cells[r][c];
        if (v !== null && v > top.v) top = { r, c, v };
      }
    out.highest = top.r < 0 ? null : [byRow(rows[top.r]), byCol(cols[top.c]), rounded(top.v)];
  } else if (p.kind === "stat") {
    out.compare = p.compare || null;
    out.figures = p.items.map((x) => [x.metric, rounded(x.value), rounded(x.prev)]);
  }
  return out;
}

/** The query of a panel the page sent back to read again (the `ai-dashboard` operation), checked as the model's is. */
export function parsePageQuery(raw: unknown): { kind: PanelKind; query: PanelQuery } {
  const o = isRecord(raw) ? raw : {};
  const kind = str(o.kind) as PanelKind;
  return { kind, query: parsePanelQuery(kind, o.query) };
}
