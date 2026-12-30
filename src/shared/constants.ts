// Constants shared by the service and the page. Runs in both Node and the browser, so it must not
// import anything platform-specific.

import { msg } from "./i18n.ts";
import type { Stat } from "./types.ts";

export const HOUR = 3600000;
export const DAY = 86400000;

/** Default port; must match `magpie.page.service.port` and `magpie.options.port` in package.json and DEFAULT_PORT in page/boot.js. */
export const SERVICE_PORT = 4311;

/** Address of the local magpie gateway when the plugin host gives none (MAGPIE_ADDR). */
export const MAGPIE_LOCAL_ADDR = "127.0.0.1:3425";

/**
 * magpie's theme tokens the page takes from its `tk` parameter, each set as `--magpie-<name>`: by the
 * service in the first paint's <head> (src/server/page.ts) and by the page when the theme changes
 * (src/ui/theme.ts).
 */
export const THEME_TOKENS = [
  "bg",
  "card",
  "fg",
  "fg-2",
  "muted",
  "faint",
  "line",
  "accent",
  "accent-soft",
  "accent-fg",
  "green",
  "red",
  "amber",
  "font",
  "code",
] as const;

/**
 * Fetch operations (`format`) that change the configuration: sent as POST with the page token in the
 * JSON body's TOKEN_FIELD, never in the URL, which a proxy may log. The body goes as text/plain and the
 * request has no header of its own, so the browser sends no preflight: an authenticating proxy such as
 * Cloudflare Access refuses a preflight, which never carries its cookie. A `settings` GET only reads.
 */
export const WRITE_FORMATS: readonly string[] = [
  "ai-action",
  "ai-batch-action",
  "ai-undo",
  "ai-key",
  "settings",
  "resolve",
  "review",
  "analysis-tab",
  "card-words",
  "card-art",
  "model-check",
];

/** The chat the automatic review's requests are of (chatSession), which has no thread. */
export const REVIEW_CHAT = "review";
/** The chat of the requests for a report card's words. */
export const CARD_CHAT = "report-card";

/** How long the page offers Undo for a deleted AI chat. */
export const AI_UNDO_DELETE_MS = 6000;

/** Rough tokens of an AI chat's history a request carries for a model whose window magpie does not name. */
export const AI_HISTORY_TOKENS = 90_000;
/** The share of its budget an AI chat's history reaches before it is compacted on its own. */
export const AI_COMPACT_AT = 0.8;
export const TOKEN_FIELD = "pageToken";

/** Filterable dimensions; parameter names match magpie's request API where the API supports them. */
export const FILTERS = [
  "callerKey",
  "model",
  "provider",
  "account",
  "agent",
  "effort",
  "access",
  "status",
  "endpoint",
  "stop",
  "session",
  "folder",
  "requested",
  "served",
  "purpose",
  "subagent",
  "tier",
  "upstreamKey",
  "errorType",
  "source",
] as const;
export type FilterKey = (typeof FILTERS)[number];

/** Values of the `served` filter beside the names of other models: the model sent answered; it was not recorded. */
export const SERVED_SAME = "same";
export const SERVED_UNKNOWN = "?";

/** Filters that magpie's /v1/magpie/usage/requests understands. */
export const API_DIMS = ["callerKey", "model", "provider", "account", "agent"] as const satisfies readonly FilterKey[];
export type ApiDim = (typeof API_DIMS)[number];

/** Dimensions that can split a time series. */
export const SPLITS = API_DIMS;

/** The metrics the usage trend is switched between. */
export const TREND_METRICS = ["cost", "calls", "tokens"] as const;
export type TrendMetric = (typeof TREND_METRICS)[number];

/** Time-only dimensions available for grouping and pivots in addition to the filters. */
export const TIME_DIMS = ["day", "week", "hour", "hourOfDay", "weekday"] as const;
export type DimensionId = FilterKey | (typeof TIME_DIMS)[number];

/** Names of the dimensions as the page, the service and the AI snapshot show them; marked with msg(). */
export const DIM_NAMES: Record<DimensionId, string> = {
  callerKey: msg("Gateway key"),
  model: msg("Model"),
  provider: msg("Provider"),
  account: msg("Upstream account"),
  agent: msg("Agent"),
  effort: msg("Reasoning effort"),
  status: msg("Status code"),
  access: msg("Access method"),
  endpoint: msg("Endpoint"),
  stop: msg("Stop reason"),
  session: msg("Session"),
  folder: msg("Project folder"),
  requested: msg("Requested model"),
  served: msg("Answered by"),
  purpose: msg("Purpose"),
  subagent: msg("Subagent"),
  tier: msg("Served tier"),
  upstreamKey: msg("Upstream key"),
  errorType: msg("Error type"),
  source: msg("Source"),
  day: msg("Date"),
  week: msg("Week"),
  hour: msg("Hour"),
  hourOfDay: msg("Time of day"),
  weekday: msg("Day of week"),
};

export const PERIODS = [
  ["tonight", msg("Tonight")],
  ["today", msg("Today")],
  ["24h", msg("24h")],
  ["yesterday", msg("Yesterday")],
  ["7d", msg("7d")],
  ["30d", msg("30d")],
  ["all", msg("All")],
] as const satisfies readonly (readonly [string, string])[];
export type Period = (typeof PERIODS)[number][0];
export const PERIOD_NAMES = Object.fromEntries(PERIODS) as Record<Period, string>;

/** Periods passed to magpie's request API unchanged. */
export const API_PERIODS = ["today", "7d", "30d", "all"] as const satisfies readonly Period[];

/**
 * `range` of a parsed filter: a preset period, the last N hours, N whole days ending today, or a custom
 * date/time range. Only the AI tools ask for `days`; the page's address has no parameter for it.
 */
export type RangeKind = Period | "hours" | "days" | "custom";

/** The views in tab order; keys 1 to 9 open them in this order, and the first opens by default. */
export const VIEWS = [
  ["overview", msg("Overview")],
  ["usage", msg("Usage")],
  ["analysis", msg("Analysis")],
  ["requests", msg("Requests & sessions")],
  ["accounts", msg("Accounts & limits")],
  ["anomalies", msg("Failures & retries")],
  ["checks", msg("Model checks")],
  ["ai", msg("AI assistant")],
] as const satisfies readonly (readonly [string, string])[];
/** Names of the views by id; marked with msg(). */
export const VIEW_NAMES: Readonly<Record<string, string>> = Object.fromEntries(VIEWS);
export type ViewId = (typeof VIEWS)[number][0];
export const VIEW_IDS: readonly ViewId[] = VIEWS.map(([id]) => id);
/** The view an address without a known view opens (params.ts resolveView). */
export const DEFAULT_VIEW: ViewId = VIEWS[0][0];

/** Classification of a single ledger record (see views `kindOf`). */
export type RecordKind = "rejected" | "error" | "canceled" | "retried" | "ok";
export const KIND_LABELS: Record<RecordKind, string> = {
  rejected: msg("Local rejection"),
  error: msg("Upstream failure"),
  canceled: msg("Client cancellation"),
  retried: msg("Retry"),
  ok: msg("Success"),
};

export const METRICS = [
  "cost",
  "calls",
  "tokens",
  "input",
  "output",
  "cacheRead",
  "cacheWrite",
  "reasoning",
  "errors",
  "rejected",
  "failureRate",
  "hitRate",
  "avgCost",
  "costPerMTok",
  "avgContext",
  "avgQueue",
  "avgTtft",
  "p50Ttft",
  "p95Ttft",
  "avgMs",
  "p50Ms",
  "p95Ms",
  "tps",
  "readWrite",
  "avgOutput",
] as const;
export type Metric = (typeof METRICS)[number];

/** Names of the metrics as the page's metric picker and the AI snapshot show them; marked with msg(). */
export const METRIC_NAMES: Record<Metric, string> = {
  cost: msg("Estimated cost"),
  calls: msg("Requests"),
  tokens: msg("Total tokens"),
  input: msg("Input tokens"),
  output: msg("Output tokens"),
  cacheRead: msg("Cache read tokens"),
  cacheWrite: msg("Cache write tokens"),
  reasoning: msg("Reasoning tokens"),
  errors: msg("Failed"),
  rejected: msg("Local rejection"),
  failureRate: msg("Failure rate"),
  hitRate: msg("Cache hit rate"),
  avgCost: msg("Avg cost per request"),
  costPerMTok: msg("Cost per 1M tokens"),
  avgContext: msg("Avg context"),
  avgQueue: msg("Avg queue wait"),
  avgTtft: msg("TTFT"),
  p50Ttft: msg("TTFT p50"),
  p95Ttft: msg("TTFT p95"),
  avgMs: msg("Avg duration"),
  p50Ms: msg("Duration p50"),
  p95Ms: msg("Duration p95"),
  tps: msg("Output speed"),
  readWrite: msg("Cache read/write ratio"),
  avgOutput: msg("Avg output per request"),
};

/**
 * The metric picker's groups, in its order. `columns` are what an analysis table without a column split shows
 * beside a metric of the group (see tableColumns).
 */
export const METRIC_GROUPS: readonly { name: string; metrics: readonly Metric[]; columns: readonly Metric[] }[] = [
  {
    name: msg("Cost & usage"),
    metrics: [
      "cost",
      "calls",
      "avgCost",
      "tokens",
      "costPerMTok",
      "avgOutput",
      "input",
      "output",
      "reasoning",
      "avgContext",
    ],
    columns: ["cost", "calls", "avgCost", "tokens", "costPerMTok", "avgOutput"],
  },
  {
    name: msg("Cache"),
    metrics: ["hitRate", "cacheRead", "cacheWrite", "readWrite"],
    columns: ["hitRate", "cacheRead", "cacheWrite", "readWrite", "cost"],
  },
  {
    name: msg("Latency"),
    metrics: ["avgTtft", "p50Ttft", "p95Ttft", "avgMs", "p50Ms", "p95Ms", "tps", "avgQueue"],
    columns: ["avgTtft", "p95Ttft", "avgMs", "p95Ms", "tps"],
  },
  {
    name: msg("Reliability"),
    metrics: ["errors", "failureRate", "rejected"],
    columns: ["errors", "failureRate", "rejected", "calls", "cost"],
  },
];

/** The group of a metric. */
export const groupOf = (m: Metric) => METRIC_GROUPS.find((g) => g.metrics.includes(m)) ?? METRIC_GROUPS[0];

/** Metrics beside the table's own at most. */
export const MAX_ALSO = 6;

/**
 * Columns of an analysis table without a column split, by metric `m`: the metric, then those picked to go beside it
 * (`also`), else the others of its group, at most six columns with the change column when there is one.
 */
export function tableColumns(m: Metric, withChange: boolean, also: readonly Metric[] = []): Metric[] {
  if (also.length) return [m, ...also.filter((x) => x !== m)];
  const rest = groupOf(m).columns.filter((x) => x !== m);
  return [m, ...rest].slice(0, withChange ? 5 : 6);
}

/** Characters of an error message a list line shows. */
export const MESSAGE_CHARS = 300;
/** Characters of a record's error message, which its details show whole. */
export const RECORD_MESSAGE_CHARS = 1200;

/** Metrics that are ratios, which do not add up across rows or columns. Pivots rank by cost under them: ranking by a ratio would surface tiny groups. */
export const RATIO_METRICS: readonly Metric[] = [
  "hitRate",
  "avgCost",
  "avgTtft",
  "p50Ttft",
  "p95Ttft",
  "avgMs",
  "p50Ms",
  "p95Ms",
  "tps",
  "failureRate",
  "costPerMTok",
  "avgContext",
  "avgQueue",
  "readWrite",
  "avgOutput",
];

/** A row's efficiency figures: what the selected row or cell of an analysis lists. */
export const EFFICIENCY: readonly [keyof Stat, string][] = [
  ["cost", msg("Estimated cost")],
  ["calls", msg("Requests")],
  ["avgCost", msg("Avg cost per request")],
  ["tokens", msg("Total tokens")],
  ["hitRate", msg("Cache hit")],
  ["readWrite", msg("Cache read/write ratio")],
  ["avgOutput", msg("Avg output per request")],
  ["avgTtft", msg("TTFT")],
  ["p95Ttft", msg("TTFT p95")],
  ["tps", msg("Output speed")],
  ["errors", msg("Failed requests")],
];

export const RECORD_SORTS = ["recent", "cost", "ms", "ttft", "cw", "in"] as const;
export type RecordSort = (typeof RECORD_SORTS)[number];
/** What a header of the request log sorts by (sorting.ts). */
export const RECORD_COLUMNS = [...RECORD_SORTS, "status", "key", "model", "provider"] as const;
export type RecordColumn = (typeof RECORD_COLUMNS)[number];

export const SESSION_SORTS = ["recent", "cost", "calls", "maxContext"] as const;
export type SessionSort = (typeof SESSION_SORTS)[number];
/** What a header of the sessions list sorts by (sorting.ts). */
export const SESSION_COLUMNS = [...SESSION_SORTS, "hitRate", "errors", "title", "agent", "folder", "model"] as const;
export type SessionColumn = (typeof SESSION_COLUMNS)[number];

export const QUESTION_SORTS = ["cost", "calls", "maxContext", "ms", "recent"] as const;
export type QuestionSort = (typeof QUESTION_SORTS)[number];
/** What a header of the questions list sorts by (sorting.ts). */
export const QUESTION_COLUMNS = [...QUESTION_SORTS, "hitRate", "model"] as const;
export type QuestionColumn = (typeof QUESTION_COLUMNS)[number];

export const VISUAL_KINDS = ["kpis", "bar", "donut", "trend", "progress"] as const;
export type VisualKind = (typeof VISUAL_KINDS)[number];

export const VISUAL_TONES = ["default", "ok", "warn", "danger"] as const;
export type VisualTone = (typeof VISUAL_TONES)[number];

/**
 * Kinds of a dashboard panel: a chart's, then a stacked trend, a heatmap, a table of several metrics, key figures
 * each with a sparkline and its change against the previous period, and a short note.
 */
export const PANEL_KINDS = [...VISUAL_KINDS, "stack", "heatmap", "table", "stat", "note"] as const;
export type PanelKind = (typeof PANEL_KINDS)[number];

/** Panel kinds whose figures come only from a ledger query. */
export const QUERY_ONLY_KINDS: readonly PanelKind[] = ["stack", "heatmap"];
/** Panel kinds that may draw a ledger query; quotas (progress), copied key figures (kpis) and notes may not. */
export const QUERY_KINDS: readonly PanelKind[] = ["bar", "donut", "trend", "stack", "heatmap", "table", "stat"];

export const NOTE_TONES = ["info", "warning", "good"] as const;
export type NoteTone = (typeof NOTE_TONES)[number];

/** The report card's music, a file named after its piece, so that a browser may keep it. */
/** The bundle that draws diagrams (src/ui/diagrams.ts), which the page loads when it has one. */
export const DIAGRAMS = "diagrams.js";

export const CARD_MUSIC = "first-light-particles.mp3";

/** Gateway-key id used for requests made without a gateway key. */
export const NONE_KEY = "none";

/** Id of the merged "other" row or column in pivots; the NUL prefix cannot collide with real ids. */
export const OTHER = "\u0000other";

/** Characters of a step's thinking kept to be shown: its latest. */
export const THINKING_CHARS = 12_000;
