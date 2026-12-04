// The render_chart and render_dashboard tools: the model describes charts as plain data, which is
// validated and normalized here. No HTML or script from the model ever reaches the page.

import type { VisualKind, VisualTone } from "../../shared/constants.ts";
import { VISUAL_KINDS, VISUAL_TONES } from "../../shared/constants.ts";
import { msg, t } from "../../shared/i18n.ts";
import type {
  AiDashboardItem,
  DashboardPanel,
  VisualChart,
  VisualDataPoint,
  VisualPayload,
} from "../../shared/types.ts";
import type { ChartToolSpec, DashboardToolSpec, ToolArgs } from "./types.ts";
import { toolSchema } from "./types.ts";

const isKind = (v: string): v is VisualKind => (VISUAL_KINDS as readonly string[]).includes(v);
const isTone = (v: unknown): v is VisualTone =>
  typeof v === "string" && (VISUAL_TONES as readonly string[]).includes(v);

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object";

/** A finite number clamped into [min, max], or null when missing or not numeric. */
function numberIn(v: unknown, min = -Infinity, max = Infinity): number | null {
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

/** Columns of a wide dashboard, which a panel's span counts. */
const DASHBOARD_COLUMNS = 4;
const MAX_PANELS = 8;
/**
 * A panel's span when the model gives none: key figures across the row, a share or quotas narrow, a
 * ranking or a series wide, so a wide and a narrow panel fill a row together.
 */
const DEFAULT_SPANS: Readonly<Record<VisualKind, DashboardPanel["span"]>> = {
  kpis: 4,
  bar: 3,
  donut: 1,
  trend: 3,
  progress: 1,
};

function spanOf(v: unknown, kind: VisualKind): DashboardPanel["span"] {
  const n = numberIn(v, 1, DASHBOARD_COLUMNS);
  return n === null ? DEFAULT_SPANS[kind] : (Math.round(n) as DashboardPanel["span"]);
}

/** Validates and normalizes a dashboard from the model; throws naming the first invalid panel by its index. */
export function buildDashboardView(args: ToolArgs = {}): AiDashboardItem {
  const title = String(args.title || "")
    .trim()
    .slice(0, 80);
  if (!title) throw new Error("The dashboard has no title");
  const subtitle = String(args.subtitle || "")
    .trim()
    .slice(0, 140);
  const raw: unknown[] = Array.isArray(args.panels) ? args.panels : [];
  if (!raw.length) throw new Error("Dashboard panels must not be empty");
  if (raw.length > MAX_PANELS)
    throw new Error(`A dashboard has at most ${MAX_PANELS} panels, got ${raw.length}; merge or drop some`);
  const panels = raw.map((p, i): DashboardPanel => {
    const o = isRecord(p) ? p : {};
    try {
      const chart = chartOf(o);
      return { ...chart, span: spanOf(o.span, chart.kind) };
    } catch (e) {
      throw new Error(`panels[${i}] is invalid: ${e instanceof Error ? e.message : String(e)}`);
    }
  });
  return { role: "dashboard", title, subtitle, panels };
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

export const DASHBOARD_TOOL: DashboardToolSpec = {
  name: "render_dashboard",
  kind: "chart",
  label: msg("Draw dashboard"),
  schema: toolSchema(
    "render_dashboard",
    `Draw a dashboard embedded in the reply: several related charts laid out together as panels on a grid that fits the page. When a reply presents several related figures at once, such as a checkup overview or one key's week (key metrics, a trend, a ranking, shares, quotas), compose one dashboard rather than several separate render_chart charts; for a single figure use render_chart. Each panel is a chart in exactly the render_chart shape (kpis, bar, donut, trend, progress) with an optional span. Give 1 to ${MAX_PANELS} panels in reading order. Pass only actual data returned by the tools. If the user explicitly asks for plain text or a specific format, follow that.`,
    {
      type: "object",
      properties: {
        title: { type: "string", description: "Dashboard title (short and specific)" },
        subtitle: { type: "string", description: "Optional subtitle or time range note" },
        panels: {
          type: "array",
          description: `Panels (1 to ${MAX_PANELS}), each a chart as render_chart takes it plus an optional span`,
          items: {
            type: "object",
            properties: {
              ...CHART_PROPERTIES,
              span: {
                type: "integer",
                description: `Columns the panel takes out of ${DASHBOARD_COLUMNS} on a wide page, 1-${DASHBOARD_COLUMNS} (optional; by default kpis 4, bar and trend 3, donut and progress 1, so a wide and a narrow panel share a row). A narrow page shows fewer columns.`,
              },
            },
            required: ["kind", "title", "items"],
          },
        },
      },
      required: ["title", "panels"],
    },
  ),
  build: buildDashboardView,
  rendered: (dashboard) => ({
    status: "rendered",
    title: dashboard.title,
    panels: dashboard.panels.length,
    note: "The dashboard has been drawn on the page. Keep the reply focused on brief conclusions and recommended actions; do not list the detailed numbers shown in its panels again.",
  }),
  summarize: (result) => t("Dashboard · {title} · {n} panels", { title: result.title, n: result.panels }),
};
