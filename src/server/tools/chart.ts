// The render_chart and render_dashboard tools: the model describes charts as plain data, which is
// validated and normalized here. No HTML or script from the model ever reaches the page.

import type { NoteTone, PanelKind, VisualKind, VisualTone } from "../../shared/constants.ts";
import {
  METRICS,
  NOTE_TONES,
  PANEL_KINDS,
  QUERY_KINDS,
  QUERY_ONLY_KINDS,
  VISUAL_KINDS,
  VISUAL_TONES,
} from "../../shared/constants.ts";
import { MAX_HEIGHT, WIDE_COLUMNS } from "../../shared/dashLayout.ts";
import { msg, t } from "../../shared/i18n.ts";
import type {
  AiDashboardItem,
  DashboardPanel,
  PanelTableRow,
  VisualChart,
  VisualDataPoint,
  VisualPayload,
} from "../../shared/types.ts";
import {
  MAX_BUCKETS,
  MAX_STAT_METRICS,
  MAX_TABLE_METRICS,
  PANEL_ROWS,
  panelDigest,
  parsePanelQuery,
} from "./panels.ts";
import { FILTER_PROPERTIES, PERIOD_PROPERTY, PIVOT_DIMS } from "./read.ts";
import type { ChartToolSpec, DashboardToolSpec, ToolArgs } from "./types.ts";
import { toolSchema } from "./types.ts";

const isKind = (v: string): v is VisualKind => (VISUAL_KINDS as readonly string[]).includes(v);
const isPanelKind = (v: string): v is PanelKind => (PANEL_KINDS as readonly string[]).includes(v);
const isNoteTone = (v: unknown): v is NoteTone =>
  typeof v === "string" && (NOTE_TONES as readonly string[]).includes(v);
const isTone = (v: unknown): v is VisualTone =>
  typeof v === "string" && (VISUAL_TONES as readonly string[]).includes(v);

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object";

/** A finite number clamped into [min, max], or null when missing or not numeric. */
function numberIn(v: unknown, min = Number.NEGATIVE_INFINITY, max = Number.POSITIVE_INFINITY): number | null {
  if (v === undefined || v === null || !Number.isFinite(Number(v))) return null;
  return Math.max(min, Math.min(max, Number(v)));
}

function chartItem(x: unknown): VisualDataPoint | null {
  const o = isRecord(x) ? x : {};
  const label = String(o.label ?? "")
    .trim()
    .slice(0, 60);
  if (!label) return null;
  return {
    label,
    value: numberIn(o.value),
    pct: numberIn(o.pct, 0, 100),
    elapsedPct: numberIn(o.elapsedPct, 0, 100),
    valueText: String(o.valueText ?? "")
      .trim()
      .slice(0, 40),
    sub: String(o.sub ?? "")
      .trim()
      .slice(0, 80),
    tone: isTone(o.tone) ? o.tone : "default",
  };
}

/**
 * Items a chart of each kind takes: a trend has a column for each day of a month, and a donut's slices
 * stay within the page's eight series colors, so that no two slices share one.
 */
export const MAX_ITEMS: Readonly<Record<VisualKind, number>> = { kpis: 16, bar: 16, donut: 8, trend: 31, progress: 16 };

const maxItemsText = VISUAL_KINDS.map((k) => `${k} ${MAX_ITEMS[k]}`).join(", ");

function chartOf(args: ToolArgs): VisualChart {
  const kind = String(args.kind || "").trim();
  if (!isKind(kind)) throw new Error(`Unsupported chart kind: ${kind}`);
  const title = String(args.title || "")
    .trim()
    .slice(0, 80);
  if (!title) throw new Error("The chart has no title");
  const subtitle = String(args.subtitle || "")
    .trim()
    .slice(0, 140);
  const unit = String(args.unit || "")
    .trim()
    .slice(0, 16);
  const rawItems: unknown[] = Array.isArray(args.items) ? args.items : [];
  // Dropping the items past the limit would draw a donut's shares or a trend's latest points wrong.
  if (rawItems.length > MAX_ITEMS[kind])
    throw new Error(
      `A ${kind} chart has at most ${MAX_ITEMS[kind]} items, got ${rawItems.length}; ${kind === "trend" ? "use a coarser time step or a shorter range" : "merge the smallest into one item or drop some"}`,
    );
  const items = rawItems.map(chartItem).filter((x): x is VisualDataPoint => x !== null);
  if (!items.length) throw new Error("Chart items must not be empty");
  return { kind, title, subtitle, unit, items };
}

/** Validates and normalizes a chart from the model; throws with a readable message when invalid. */
export function buildChartView(args: ToolArgs = {}): VisualPayload {
  return { role: "visual", ...chartOf(args) };
}

/** The panels of a dashboard at most, those of all its sections, and its sections. */
export const MAX_PANELS = 16;
const MAX_SECTIONS = 6;
/**
 * A panel's width of 12 columns when the model gives none: key figures and notes across the row, a share or quotas a
 * quarter, a ranking or a series three quarters, so a wide and a narrow panel fill a row together.
 */
const DEFAULT_WIDTHS: Readonly<Record<PanelKind, number>> = {
  kpis: 12,
  bar: 9,
  donut: 3,
  trend: 9,
  progress: 3,
  stack: 9,
  heatmap: 12,
  table: 6,
  stat: 12,
  note: 12,
};

/** Rows of a table panel with copied figures, and the characters of a note. */
const MAX_TABLE_ROWS = 20;
const NOTE_CHARS = 280;

/** A panel's width of 12 columns: `w`, else the older `span` of 4 columns three times, else its kind's default. */
function widthOf(o: ToolArgs, kind: PanelKind): number {
  const w = numberIn(o.w, 1, WIDE_COLUMNS);
  if (w !== null) return Math.round(w);
  const span = numberIn(o.span, 1, 4);
  return span === null ? DEFAULT_WIDTHS[kind] : Math.round(span) * 3;
}

/** The panel's place on a wide dashboard: its width, its height in row units, its width in quarters for a reader of `span`. */
function layoutArgs(o: ToolArgs, kind: PanelKind): Pick<DashboardPanel, "span" | "w" | "h" | "newRow"> {
  const w = widthOf(o, kind);
  const h = numberIn(o.h, 1, MAX_HEIGHT);
  return {
    span: Math.max(1, Math.min(4, Math.round(w / 3))) as DashboardPanel["span"],
    w,
    h: h === null ? 1 : Math.round(h),
    ...(o.newRow === true ? { newRow: true as const } : {}),
  };
}

const text = (v: unknown, max: number): string =>
  String(v ?? "")
    .trim()
    .slice(0, max);

/** A panel the model gives figures for: a chart, a table, key figures with sparklines, or a note. */
function copiedPanel(kind: PanelKind, o: ToolArgs): Omit<DashboardPanel, "span"> {
  if (isKind(kind)) return chartOf(o);
  const title = text(o.title, 80);
  const subtitle = text(o.subtitle, 140);
  const base = { kind, title, subtitle, unit: text(o.unit, 16), items: [] as VisualDataPoint[] };
  if (kind === "note") {
    const body = text(o.text, NOTE_CHARS);
    if (!body) throw new Error("A note has no text");
    return { ...base, text: body, noteTone: isNoteTone(o.tone) ? o.tone : "info" };
  }
  if (!title) throw new Error("The panel has no title");
  const rawItems: unknown[] = Array.isArray(o.items) ? o.items : [];
  if (kind === "table") {
    const columns = (Array.isArray(o.columns) ? o.columns : []).map((c) => text(c, 40)).filter(Boolean);
    if (!columns.length) throw new Error("A table needs its columns: the header of each cell after the row's label");
    if (columns.length > MAX_TABLE_METRICS)
      throw new Error(`A table has at most ${MAX_TABLE_METRICS} columns, got ${columns.length}`);
    if (rawItems.length > MAX_TABLE_ROWS)
      throw new Error(`A table has at most ${MAX_TABLE_ROWS} rows, got ${rawItems.length}`);
    const rows = rawItems.flatMap((x): PanelTableRow[] => {
      const r = isRecord(x) ? x : {};
      const label = text(r.label, 60);
      if (!label) return [];
      const cells = (Array.isArray(r.cells) ? r.cells : []).slice(0, columns.length).map((c) => {
        if (typeof c === "number" && Number.isFinite(c)) return String(c);
        return c === null || c === undefined ? null : text(c, 40);
      });
      return [{ label, cells, tone: isTone(r.tone) ? r.tone : "default" }];
    });
    if (!rows.length) throw new Error("Table rows must not be empty");
    return { ...base, columns: columns.map((label) => ({ label })), rows };
  }
  if (kind === "stat") {
    if (rawItems.length > MAX_STAT_METRICS)
      throw new Error(`A stat panel has at most ${MAX_STAT_METRICS} items, got ${rawItems.length}`);
    const items = rawItems.flatMap((x): VisualDataPoint[] => {
      const point = chartItem(x);
      if (!point) return [];
      const r = isRecord(x) ? x : {};
      const spark = (Array.isArray(r.spark) ? r.spark : []).slice(-MAX_BUCKETS).map((v) => numberIn(v));
      return [{ ...point, prev: numberIn(r.prev), ...(spark.length > 1 ? { spark } : {}) }];
    });
    if (!items.length) throw new Error("Stat items must not be empty");
    return { ...base, items };
  }
  throw new Error(`A ${kind} panel draws a ledger query; give its query`);
}

/** A panel whose figures a ledger query gives each time the reply is shown. */
function queryPanel(kind: PanelKind, o: ToolArgs): Omit<DashboardPanel, "span"> {
  const title = text(o.title, 80);
  if (!title) throw new Error("The panel has no title");
  if (isRecord(o.query)) refuseUnknown(o.query, QUERY_ARGS, "a query");
  return { kind, title, subtitle: text(o.subtitle, 140), unit: "", items: [], query: parsePanelQuery(kind, o.query) };
}

/** Throws when the model gave `what` arguments nothing reads: what it draws would not be what the reply says it is. */
function refuseUnknown(given: ToolArgs, taken: readonly string[], what: string): void {
  const unknown = Object.keys(given).filter((k) => !taken.includes(k) && given[k] !== null);
  if (!unknown.length) return;
  const inQuery = taken !== QUERY_ARGS && unknown.every((k) => QUERY_ARGS.includes(k));
  throw new Error(
    `${unknown.join(", ")}: not an argument of ${what}${inQuery ? "; it belongs in a panel's query" : `, which takes ${taken.join(", ")}`}`,
  );
}

/**
 * The panel with the arguments of a query that stand beside its query, or in place of one, put in it: they can mean
 * nothing else. Not on a panel of figures the model gives itself, which no query reads.
 */
function withQuery(o: ToolArgs): ToolArgs {
  const beside = Object.keys(o).filter((k) => QUERY_ARGS.includes(k));
  if (!beside.length || (!o.query && o.items)) return o;
  const { query, ...panel } = o;
  const moved: ToolArgs = {};
  for (const k of beside) {
    moved[k] = o[k];
    delete panel[k];
  }
  return { ...panel, query: { ...moved, ...(isRecord(query) ? query : {}) } };
}

function panelOf(given: ToolArgs): DashboardPanel {
  const o = withQuery(given);
  refuseUnknown(o, PANEL_ARGS, "a panel");
  const asked = String(o.kind || "").trim();
  if (!isPanelKind(asked)) throw new Error(`Unsupported panel kind: ${asked}`);
  // A trend split by a second dimension is what a stack draws.
  const kind = asked === "trend" && isRecord(o.query) && o.query.col ? "stack" : asked;
  const hasQuery = o.query !== undefined && o.query !== null;
  if (!hasQuery && QUERY_ONLY_KINDS.includes(kind))
    throw new Error(`A ${kind} panel draws a ledger query; give its query`);
  const panel = hasQuery ? queryPanel(kind, o) : copiedPanel(kind, o);
  return { ...panel, ...layoutArgs(o, kind) };
}

const records = (v: unknown): ToolArgs[] => (Array.isArray(v) ? v : []).map((x) => (isRecord(x) ? x : {}));

/**
 * The panels as the model wrote them. Those under `sections`, as threads drew them before a panel named its section,
 * get its title: a model redraws a dashboard the way its thread did.
 */
const panelArgs = (args: ToolArgs): ToolArgs[] => [
  ...records(args.panels),
  ...records(args.sections).flatMap((s) => records(s.panels).map((p) => ({ ...p, section: s.title }))),
];

/**
 * Validates and normalizes a dashboard from the model; throws naming the first invalid panel. Panels of one section are
 * brought together under its heading, in the order the sections first come; a panel that names none belongs to the one
 * of the panel before it, and those before every section stand first, under no heading.
 */
export function buildDashboardView(args: ToolArgs = {}): AiDashboardItem {
  refuseUnknown(args, DASHBOARD_ARGS, "a dashboard");
  const title = text(args.title, 80);
  if (!title) throw new Error("The dashboard has no title");
  const raw = panelArgs(args);
  if (!raw.length) throw new Error("Dashboard panels must not be empty");
  if (raw.length > MAX_PANELS)
    throw new Error(`A dashboard has at most ${MAX_PANELS} panels, got ${raw.length}; merge or drop some`);
  const sections = new Map<string, DashboardPanel[]>();
  let heading = "";
  for (const [i, o] of raw.entries()) {
    heading = text(o.section, 60) || heading;
    const under = sections.get(heading) ?? [];
    sections.set(heading, under);
    try {
      under.push(panelOf(o));
    } catch (e) {
      const name = text(o.title, 80);
      throw new Error(
        `${name ? `Panel "${name}"` : `panels[${i}]`} is invalid: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
  const headings = [...sections.keys()].filter(Boolean).length;
  if (headings > MAX_SECTIONS) throw new Error(`A dashboard has at most ${MAX_SECTIONS} sections, got ${headings}`);
  return {
    role: "dashboard",
    title,
    subtitle: text(args.subtitle, 140),
    panels: [...sections.values()].flat(),
    ...(headings
      ? { sections: [...sections].map(([name, under]) => ({ title: name, note: "", count: under.length })) }
      : {}),
  };
}

const CHART_PROPERTIES = {
  kind: { type: "string", enum: [...VISUAL_KINDS], description: "Chart kind" },
  title: { type: "string", description: "Chart title (short and specific)" },
  subtitle: { type: "string", description: "Optional subtitle or time range note" },
  unit: {
    type: "string",
    description:
      "Value unit, such as usd (shown with $), tokens (abbreviated as K/M), pct (%), count (number of times), ms",
  },
  items: {
    type: "array",
    description: `Data items, at most ${maxItemsText}. kpis use label/valueText/sub/tone; bar/donut/trend use label/value/valueText/sub/tone; progress uses label/pct(0-100)/elapsedPct(optional)/valueText/sub/tone`,
    items: {
      type: "object",
      properties: {
        label: {
          type: "string",
          description: "Name (for accounts prefer the alias, such as 5 · 12-30; for keys use the key name)",
        },
        value: { type: "number", description: "Value (required for bar/donut/trend)" },
        pct: { type: "number", description: "Used percentage 0~100 (required for progress)" },
        elapsedPct: {
          type: "number",
          description: "Elapsed time percentage 0~100 (optional for progress; draws a vertical reference line)",
        },
        valueText: {
          type: "string",
          description:
            "Formatted value shown as is (such as '$436.90', '84%'); required for kpis, optional for other kinds to override the default format",
        },
        sub: {
          type: "string",
          description: "Short supplementary note (such as '+1190% vs yesterday', '16% left · resets in 3.4 days')",
        },
        tone: { type: "string", enum: [...VISUAL_TONES], description: "Status accent color (optional)" },
      },
      required: ["label"],
    },
  },
};

export const CHART_TOOL: ChartToolSpec = {
  name: "render_chart",
  kind: "chart",
  label: msg("Draw data chart"),
  schema: toolSchema(
    "render_chart",
    "Draw a clear data chart embedded in the reply, so rankings, shares, trends, quota consumption and key metrics are visible at a glance. Five kinds are supported: kpis (a group of key metrics), bar (horizontal ranking bars), donut (share ring), trend (time-series columns), progress (account quota/budget progress bars). Pass only actual data returned by the tools. If the user explicitly asks for plain text or a specific format, follow that; otherwise prefer charts over long lists of numbers.",
    { type: "object", properties: CHART_PROPERTIES, required: ["kind", "title", "items"] },
  ),
  build: buildChartView,
  rendered: (visual) => ({
    status: "rendered",
    kind: visual.kind,
    title: visual.title,
    note: "The chart has been drawn on the page. Keep the reply focused on brief conclusions and recommended actions; do not list the detailed numbers shown in the chart again.",
  }),
  summarize: (result) => `${result.kind} · ${result.title}`,
};

const rowLimits = Object.entries(PANEL_ROWS)
  .map(([k, v]) => `${k} ${v.max} (default ${v.def})`)
  .join(", ");

/** A panel's ledger query: pivot_usage's arguments, read again each time the reply is shown. */
const QUERY_PROPERTY = {
  type: "object",
  description: `Binds the panel to the ledger (${QUERY_KINDS.join(", ")}): its figures are read with this query each time the reply is shown, and the reader can change the dashboard's range and drop its filters. Takes pivot_usage's arguments. Give it instead of items for any usage figure the ledger has.`,
  properties: {
    row: {
      type: "string",
      enum: PIVOT_DIMS,
      description:
        "bar, donut, table: the dimension of the bars, slices or rows (default callerKey). trend, stack: the time axis, hour, day or week; omit it to follow the range (hours up to 2 days, then days, then weeks). heatmap: the rows (default weekday).",
    },
    col: {
      type: "string",
      enum: PIVOT_DIMS,
      description:
        "stack: the dimension the columns are stacked by (default model). heatmap: the columns (default hourOfDay).",
    },
    metric: {
      type: "string",
      enum: METRICS,
      description:
        "The metric drawn, default cost; a table and a stat panel rank and default by it. donut and stack take only a metric that adds up (cost, calls, tokens, errors…).",
    },
    metrics: {
      type: "array",
      items: { type: "string", enum: METRICS },
      description: `table: the columns, at most ${MAX_TABLE_METRICS} (default: the metric and its related figures). stat: the key figures, at most ${MAX_STAT_METRICS}, each drawn with its sparkline and its change against the previous period.`,
    },
    sort: {
      type: "string",
      description:
        "bar, donut, table, heatmap rows: pivot_usage's sort, such as -total, name or -delta (the largest rise against the previous period first); omit for the top rows by the metric",
    },
    limit: {
      type: "integer",
      description: `Rows listed, the rest merged into Other: ${rowLimits}`,
    },
    period: PERIOD_PROPERTY,
    ...FILTER_PROPERTIES,
  },
};

const PANEL_ITEM_PROPERTIES = {
  ...CHART_PROPERTIES.items.items.properties,
  prev: { type: "number", description: "stat: the figure in the previous period, which its change is against" },
  spark: {
    type: "array",
    items: { type: "number" },
    description: `stat: the figure over the range, oldest first, at most ${MAX_BUCKETS} points, for its sparkline`,
  },
  cells: {
    type: "array",
    items: { type: "string" },
    description: "table: the row's cells by the columns, as shown",
  },
};

/** A panel as render_dashboard takes it: a chart's arguments, a query or figures, and its place on a wide page. */
const PANEL_SCHEMA = {
  type: "object",
  properties: {
    section: {
      type: "string",
      description: `The heading the panel stands under (a few words), at most ${MAX_SECTIONS} in all; the panels of one section share a grid. Leave it out on a dashboard without sections`,
    },
    ...CHART_PROPERTIES,
    kind: { type: "string", enum: [...PANEL_KINDS], description: "Panel kind" },
    title: { type: "string", description: "Panel title (short and specific); empty for a note without one" },
    query: QUERY_PROPERTY,
    items: {
      ...CHART_PROPERTIES.items,
      description: `${CHART_PROPERTIES.items.description}. Without a query: table up to ${MAX_TABLE_ROWS} rows with label/cells/tone; stat up to ${MAX_STAT_METRICS} items with label/value/valueText/prev/spark/sub/tone`,
      items: { ...CHART_PROPERTIES.items.items, properties: PANEL_ITEM_PROPERTIES },
    },
    columns: {
      type: "array",
      items: { type: "string" },
      description: `table without a query: the header of each cell after the row's label, at most ${MAX_TABLE_METRICS}`,
    },
    text: { type: "string", description: `note: its text, at most ${NOTE_CHARS} characters` },
    tone: { type: "string", enum: [...NOTE_TONES], description: "note: info (default), warning or good" },
    w: {
      type: "integer",
      description: `Width in columns of ${WIDE_COLUMNS} on a wide page, 1-${WIDE_COLUMNS}. Default by kind: kpis, stat, heatmap and note 12; bar, trend and stack 9; table 6; donut and progress 3.`,
    },
    h: {
      type: "integer",
      description: `Height in row units, 1-${MAX_HEIGHT}, default 1; a panel grows taller where its content needs it. One unit fits a row of key figures, and each ranking or share stacked beside a tall panel; give the main trend, stack or heatmap, and a long table, 2. A panel taller than the panels beside it spans their rows, and the panels after it fill the space beside it from top to bottom.`,
    },
    newRow: { type: "boolean", description: "Starts the panel on a fresh row, below every panel before it" },
  },
  required: ["kind", "title"],
};

const QUERY_ARGS = [...Object.keys(QUERY_PROPERTY.properties), "filters"];
/** `span`, a width in quarters, is how threads gave it before `w`. */
const PANEL_ARGS = [...Object.keys(PANEL_SCHEMA.properties), "span"];
const DASHBOARD_ARGS = ["title", "subtitle", "panels", "sections"];

export const DASHBOARD_TOOL: DashboardToolSpec = {
  name: "render_dashboard",
  kind: "chart",
  label: msg("Draw dashboard"),
  schema: toolSchema(
    "render_dashboard",
    `Draw a dashboard embedded in the reply: several related panels laid out together on a grid. When a reply presents several related figures at once, such as a checkup overview or one key's week, compose one dashboard rather than several separate render_chart charts; for a single figure use render_chart. Give 1 to ${MAX_PANELS} panels in all, in reading order.
Panel kinds: the chart kinds of render_chart (kpis, bar, donut, trend, progress); stack (a trend stacked by a second dimension, such as daily cost by model); heatmap (one metric over two dimensions, such as requests by weekday × hourOfDay); table (several metrics per row, such as cost, calls, hitRate and failureRate by key); stat (key figures, each with a sparkline and its change against the previous period); note (one or two sentences with a tone, for the one thing the reader must not miss).
A panel takes its figures from a query or from items. A query (pivot_usage's arguments) is read from the ledger each time the reply is shown, so its figures are always the ledger's own, and the dashboard offers the reader a range control and chips of its filters that read the queries again. Bind every usage figure the ledger has (cost, requests, tokens, failures, cache hits, latency by key, model, provider, account, agent or time) to a query; give items with figures only for what no query reads: quotas and limits, live state, configuration, or values you worked out yourself such as projections or savings. stack and heatmap take only a query; kpis, progress and note never take one. Use one period across a dashboard's queries unless a panel compares on purpose, and leave the range out of query panels' titles and subtitles: the dashboard shows it.
Layout: lay the dashboard out for a wide page of ${WIDE_COLUMNS} columns; the page fits it to a narrower window and to a phone itself. Each panel has a width w and a height h in row units; panels flow left to right in reading order and wrap onto the next row, a panel that leaves part of its row empty widens to fill it, and newRow starts a panel on a fresh row. Compose it as a reader scans it: the key figures first, across the top (stat for ledger figures, w 12, or two to four of w 3-6); then the main trend wide and tall (w 8, h 2) with the supporting rankings and shares beside it, stacked (w 4, h 1 each); then tables, heatmaps and the rest. For a longer dashboard, group related panels under headings by giving each panel its section, such as Spend, Reliability and Accounts, each laid out the same way. When the user asks to rearrange, resize, move, regroup or drop panels, call render_dashboard again with the same panels and queries in the new layout rather than describing it.
If the user explicitly asks for plain text or a specific format, follow that.`,
    {
      type: "object",
      properties: {
        title: { type: "string", description: "Dashboard title (short and specific)" },
        subtitle: { type: "string", description: "Optional subtitle" },
        panels: { type: "array", description: `The panels, at most ${MAX_PANELS}`, items: PANEL_SCHEMA },
      },
      required: ["title", "panels"],
    },
  ),
  build: buildDashboardView,
  rendered: (dashboard, names) => {
    const queries = dashboard.panels.flatMap((p) =>
      p.query ? [{ panel: p.title, kind: p.kind, ...panelDigest(p, names) }] : [],
    );
    return {
      status: "rendered",
      title: dashboard.title,
      panels: dashboard.panels.length,
      ...(dashboard.sections ? { sections: dashboard.sections.length } : {}),
      ...(queries.length ? { queries } : {}),
      note: queries.length
        ? "The dashboard has been drawn on the page. `queries` digests what each query panel shows now (rates as fractions of 1, costs in USD, times in ms); base the reply on these figures. Keep the reply focused on brief conclusions and recommended actions; do not list the detailed numbers shown in its panels again."
        : "The dashboard has been drawn on the page. Keep the reply focused on brief conclusions and recommended actions; do not list the detailed numbers shown in its panels again.",
    };
  },
  summarize: (result) => t("Dashboard · {title} · {n} {n:panel|panels}", { title: result.title, n: result.panels }),
};
