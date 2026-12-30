// Data shapes exchanged between the service and the page.
import type { AccountNames } from "./accountNames.ts";
import type { AnalysisTabs } from "./analysisTabs.ts";
import type {
  DimensionId,
  FilterKey,
  Metric,
  NoteTone,
  PanelKind,
  RangeKind,
  ViewId,
  VisualKind,
  VisualTone,
} from "./constants.ts";
import type { PageClock } from "./days.ts";
import type { SessionPage } from "./session.ts";
import type { DayOption, FilterOptions, ViewDataMap } from "./views.ts";

/* ------------------------------ Settings ------------------------------ */

/** Where an effective setting comes from: the settings file, magpie's plugin options, or nowhere. */
export type ConfigSource = "file" | "plugin-options" | "none";

export interface ConfigValues {
  url: string;
  key: string;
  aiModel: string;
  /** "off" shows sessions' requests without their conversation; anything else shows it. */
  conversation: string;
  /** "off" leaves an AI chat's history to be cut as it fills; anything else compacts it as it nears its budget. */
  compact: string;
  /** "on" offers the AI assistant web_search and fetch_url; anything else leaves them out. */
  webTools: string;
  /** "on" has the AI judge what goes wrong without being asked; anything else leaves it off. */
  review: string;
  /** The model it asks; empty for the assistant's. */
  reviewModel: string;
  /** How many GB of what sessions had may be kept (KEEP_SIZES); empty for none. */
  keep: string;
}

/** The sizes offered for what is kept of sessions, GB. */
export const KEEP_SIZES = [1, 5, 20] as const;

/** Body of a settings save. An empty `key` keeps the stored key; `clearKey` removes it. */
export interface ConfigPatch {
  url?: string;
  key?: string;
  aiModel?: string;
  clearKey?: boolean;
  showConversation?: boolean;
  autoCompact?: boolean;
  webTools?: boolean;
  review?: boolean;
  reviewModel?: string;
  keepGb?: number;
}

/** Settings as shown to the page; the key itself is never included. */
export interface ConfigPublicView {
  url: string;
  aiModel: string;
  hasKey: boolean;
  keyMasked: string;
  /** The setting "Show conversation content". */
  showConversation: boolean;
  /** The setting "Compact long AI chats automatically". */
  autoCompact: boolean;
  /** The setting "Let the AI assistant search the web and read web pages". */
  webTools: boolean;
  /** The setting "Have the AI judge errors and events by itself", and the model it asks. */
  review: boolean;
  reviewModel: string;
  /** The setting "Keep tool results and pictures of sessions", GB; 0 for none. */
  keepGb: number;
  source: Record<keyof ConfigValues, ConfigSource>;
  configPath: string;
}

/** Answer of the `settings` operation. */
export interface SettingsFetchResponse {
  config: ConfigPublicView;
  models: string[];
  localAddr: string;
  canWrite: boolean;
  /** The bytes kept of sessions, and whether magpie's request archive, which they are taken from, is on. */
  kept?: { bytes: number; archived: boolean };
}

/** What a settings test found at the address and with the key it was given. */
export interface TestChecks {
  reachable: boolean;
  adminOk: boolean;
  modelCount: number;
  target: string;
  error: string;
  adminError: string;
}

/** Answer of a settings test. */
export interface SettingsTestResponse {
  ok: boolean;
  checks?: TestChecks;
  error?: string;
}

/** Answer of a settings save. */
export interface SettingsSaveResponse {
  ok: boolean;
  config?: ConfigPublicView;
  hasAdmin?: boolean;
  source?: string;
  canWrite?: boolean;
  models?: string[];
  error?: string;
}

/* ------------------------------ Filters and windows ------------------------------ */

/** Page-side time range and filters (views `parseFilter` → `ui`). */
export type FilterState = Partial<Record<FilterKey, string>> & {
  range: RangeKind;
  /** YYYY-MM-DD, for `custom` and `yesterday`. */
  from?: string;
  to?: string;
  /** HH:MM, optional, for `custom`. */
  fromAt?: string;
  toAt?: string;
  /** For `hours`. */
  hours?: number;
  /** For `days`. */
  days?: number;
  /** Window start in ms, for `tonight`. */
  start?: number;
  /** Local midnight in ms when `tonight` spans two dates. */
  split?: number;
};

/** Local time window in ms, start inclusive, end exclusive. */
export interface TimeWindow {
  start: number;
  end: number;
}

/* ------------------------------ Statistics ------------------------------ */

/**
 * Aggregated statistics of a set of ledger records (stats `finish`). `calls` counts requests; a try
 * that failed and handed its request on is counted in `tries` and `handedOn` only, but its tokens and
 * cost are in the sums.
 */
export interface Stat {
  calls: number;
  cost: number;
  /** Requests that failed. */
  errors: number;
  canceled: number;
  rejected: number;
  /** Requests that took more than one try, however they ended, as magpie counts them. */
  retried: number;
  /** Retried requests that were answered. */
  retriedOk: number;
  /** Tries sent upstream: requests plus failed tries handed on. */
  tries: number;
  /** Failed tries taken over by a later try of the same request. */
  handedOn: number;
  /** errors / calls. */
  failureRate: number | null;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  tokens: number;
  upBytes: number;
  overheadShare: number | null;
  hitRate: number | null;
  /** Cost per priced request: requests with tokens but no known price are left out. */
  avgCost: number;
  /** Cost per million tokens of tries with a known price. */
  costPerMTok: number | null;
  /** Prompt tokens (input plus cache read and write) per request that sent any. */
  avgContext: number | null;
  /** Queue wait in ms per request relayed by the gateway. */
  avgQueue: number | null;
  avgOutput: number | null;
  readWrite: number | null;
  avgMs: number | null;
  avgTtft: number | null;
  /**
   * Median and 95th percentile of duration and time to first token in ms, over the requests the
   * averages count; within 4.5% of the exact values (see server/latency.ts). Present only where
   * the server collected them (key figures, and pivots by one of these metrics).
   */
  p50Ms?: number | null;
  p95Ms?: number | null;
  p50Ttft?: number | null;
  p95Ttft?: number | null;
  tps: number | null;
  /** Tries with tokens but no known price; their cost is not in `cost`. */
  unpriced: number;
  first: number | null;
  last: number | null;
}

export interface LedgerProgress {
  done: number;
  total: number;
}

export interface LedgerStatus {
  ready: boolean;
  rows: number;
  oldest: string;
  keepDays: number;
  /** Rows before `oldest` are left out by keepDays; otherwise magpie has none before it. */
  cut: boolean;
  syncedAt: number;
  error: string;
  progress: LedgerProgress;
  /** magpie's day clock, by which the page names and cuts days and hours. */
  clock: PageClock;
}

/* ------------------------------ AI assistant ------------------------------ */

export interface VisualDataPoint {
  label: string;
  value: number | null;
  pct: number | null;
  elapsedPct: number | null;
  valueText: string;
  sub: string;
  tone: VisualTone;
  /** A stat panel's figure in the previous period, which its change is against; null when it had none. */
  prev?: number | null;
  /** A stat panel's sparkline: the figure in each bucket of its range, oldest first. */
  spark?: (number | null)[];
  /** The metric a query-bound panel's figure is, which the page formats it by. */
  metric?: Metric;
  /** A query-bound panel's row as filters take it (OTHER for the merged rest), which the page names accounts by. */
  id?: string;
  /** The page's tooltip of the label where it says more, as an account's alias with its own name. */
  tip?: string;
}

/** Declarative chart; plain data, never HTML or script. */
export interface VisualChart {
  kind: VisualKind;
  title: string;
  subtitle: string;
  unit: string;
  items: VisualDataPoint[];
}

/** A chart produced by the `render_chart` tool. */
export interface VisualPayload extends VisualChart {
  role: "visual";
}

/**
 * The ledger query a dashboard panel draws, in pivot_usage's terms. The service runs it each time the reply is shown,
 * so the figures are the ledger's.
 */
export interface PanelQuery {
  /**
   * The bars, slices or table rows; a heatmap's rows; the time axis of a trend or stacked trend (hour, day or week),
   * "" to follow the range.
   */
  row: DimensionId | "";
  /** A stacked trend's series or a heatmap's columns; "" for none. */
  col: DimensionId | "";
  metric: Metric;
  /** A table's columns or a stat panel's figures; just `metric` for the other kinds. */
  metrics: Metric[];
  /** Order of the rows as pivot_usage takes it; "" ranks them by the metric. */
  sort: string;
  /** Rows listed; the rest are merged into one Other row. */
  limit: number;
  /** pivot_usage's period, such as today, 7d, 36h or 2026-12-01..2026-12-03. */
  period: string;
  /** Filters in the page's parameter syntax; gateway keys by id. */
  filters: Partial<Record<FilterKey, string>>;
}

/** A row or column of a query-bound panel: `id` as filters take it (OTHER for the merged rest), `label` as shown. */
export interface PanelAxisItem {
  id: string;
  label: string;
  /** A second part of the name, such as an account's provider. */
  extra?: string;
  /** The page's tooltip of the label where it says more, as an account's alias with its own name. */
  tip?: string;
}

/** A table panel's column: a metric's figures when query-bound, or text copied by the model. */
export interface PanelColumn {
  label: string;
  metric?: Metric;
}

export interface PanelTableRow {
  label: string;
  /** Present on a query-bound table, as filters take it. */
  id?: string;
  extra?: string;
  /** The page's tooltip of the label where it says more, as an account's alias with its own name. */
  tip?: string;
  /** By `columns`: a figure of the column's metric, text copied by the model, or null for none. */
  cells: (number | string | null)[];
  tone?: VisualTone;
}

/** A stacked trend's figures: one value per bucket of `x` in each series, the merged rest last. */
export interface PanelStack {
  /** Buckets of the range in time order, each a date, an hour (YYYY-MM-DDTHH:00) or a week's Monday. */
  x: string[];
  hourly: boolean;
  series: (PanelAxisItem & { values: number[] })[];
}

/** A heatmap's figures: `cells[r][c]` is row r's value in column c, null without requests. */
export interface PanelHeat {
  rows: PanelAxisItem[];
  cols: PanelAxisItem[];
  cells: (number | null)[][];
}

/**
 * A panel of a dashboard. A panel of a chart kind is the chart; the other kinds carry their own figures. A query-bound
 * panel carries its `query`, and its figures are filled from the ledger whenever the reply is shown, never kept. Its
 * place on a wide dashboard's grid is its width of 12 columns, its height in row units and whether it starts a row;
 * the page fits it to a narrower dashboard (shared/dashLayout.ts).
 */
export interface DashboardPanel extends Omit<VisualChart, "kind"> {
  kind: PanelKind;
  /** Its width as a quarter of a wide dashboard, the only width of a reply drawn before `w`. */
  span: 1 | 2 | 3 | 4;
  /** Columns of 12, 1 to 12; absent on a reply drawn before it, which `span` gives three times. */
  w?: number;
  /** Row units, 1 to 4; absent on a reply drawn before it, which is 1. */
  h?: number;
  /** Starts a fresh row, below every panel before it. */
  newRow?: true;
  query?: PanelQuery;
  /** Why a query-bound panel has no figures this time, in the reader's language. */
  error?: string;
  /** The range a query-bound panel's figures cover, as the page names it. */
  range?: string;
  /** What its figures are compared with, as the page names it; "" without a comparison. */
  compare?: string;
  /** Where the page shows a query-bound panel's figures. */
  view?: ViewLink;
  /** A table's columns and rows. */
  columns?: PanelColumn[];
  rows?: PanelTableRow[];
  stack?: PanelStack;
  heat?: PanelHeat;
  /** A note panel's text and tone. */
  text?: string;
  noteTone?: NoteTone;
}

/** A heading over the next `count` panels of a dashboard, which have a grid of their own. */
export interface DashboardSection {
  title: string;
  note: string;
  count: number;
}

/** Related charts laid out as one dashboard, produced by the `render_dashboard` tool. */
export interface AiDashboardItem {
  role: "dashboard";
  title: string;
  subtitle: string;
  /** Every panel in reading order, those of all sections. */
  panels: DashboardPanel[];
  /** The sections the panels fall in, in order; absent on a dashboard of one grid. */
  sections?: DashboardSection[];
  /**
   * Names of the gateway keys its queries filter by, by id, as the key list has them when the dashboard is shown;
   * never kept in the thread.
   */
  keyNames?: Record<string, string>;
}

/** The figures of a query-bound panel as its query reads them from the ledger, which replace the panel's own. */
export type PanelFigures = Pick<
  DashboardPanel,
  "unit" | "items" | "error" | "range" | "compare" | "view" | "columns" | "rows" | "stack" | "heat"
>;

/** Answer of the `ai-dashboard` operation: the figures of each query it was given, in its order. */
export interface DashboardQueryResponse {
  panels: PanelFigures[];
}

/**
 * An image attached to a user message. The service keeps its bytes beside the threads file; the thread holds only
 * this, and the page loads the bytes by `id` when it shows the image.
 */
export interface AiImageRef {
  /** 16 hex digits. */
  id: string;
  name: string;
  /** One of AI_IMAGE_TYPES. */
  type: string;
  bytes: number;
  /** Pixel size as sent; 0 when not known. */
  w: number;
  h: number;
}

export interface AiUserItem {
  role: "user";
  text: string;
  at?: string;
  images?: AiImageRef[];
}

/** The view of the page that shows what a lookup or a dashboard's panel read, by the parameters of its address. */
export interface ViewLink {
  to: Record<string, string>;
  /**
   * For a range that moves with the clock, such as today: the days and times it covered then, which take its place once
   * the day it was read on is over (`until`, ms).
   */
  later?: { until: number; range: Record<string, string> };
}

export interface AiToolItem {
  role: "tool";
  name?: string;
  label: string;
  /** What the call read, in plain words; absent on calls made before tools described them. */
  plain?: string;
  summary: string;
  ms: number;
  args?: Record<string, unknown>;
  detail?: string;
  /** Where the page shows the same; absent on a lookup no view shows. */
  view?: ViewLink;
}

/** `queued`: approved by "Confirm all" and not started yet. */
export type AiActionStatus = "pending" | "queued" | "running" | "done" | "failed" | "canceled" | "interrupted";

/** How much a planned change can disturb traffic; the rules are in src/server/tools/change.ts. */
export type ActionRisk = "low" | "medium" | "high";

export type ActionTone = "ok" | "warn" | "danger";

/** A secret a card asks the user for. */
export type ActionAsk = "key" | "password" | "passphrase";

/** What a change acts on. */
export type ActionSubjectKind =
  | "key"
  | "accountGroup"
  | "routingGroup"
  | "account"
  | "provider"
  | "model"
  | "agent"
  | "setting"
  | "magpie"
  | "plugin";

/** One field a change sets, in plain words. */
export interface ActionChangeRow {
  label: string;
  /** "" when the object does not exist yet; null when magpie's value could not be read. */
  before: string | null;
  after: string;
}

/** What the plugin's own records say the change would have met. */
export interface ActionImpactLine {
  tone: ActionTone;
  text: string;
}

/**
 * What a write action changes, for its confirmation card. Its text is in the language the action was planned in,
 * as its title is.
 */
export interface ActionChange {
  subject: { kind: ActionSubjectKind; name: string };
  /** One row per field that changes; fields that stay the same are left out. */
  rows: ActionChangeRow[];
  /** What the change does to traffic, as magpie documents it; written by the planner, never by the model. */
  effect: string;
  impact: ActionImpactLine[];
  risk: ActionRisk;
  /** Arguments of the same write tool that plan the inverse change; only when the state before was read in full. */
  undo?: { tool: string; args: Record<string, unknown> };
  /** Why the card cannot undo the change, shown before it is confirmed; set when `undo` is not. */
  noUndo?: string;
  /** What the change does beyond its rows that the user may not expect, such as a limit's usage counted again. */
  notes?: ActionNote[];
  /**
   * The command or call itself, for a change only magpie can explain: the card shows it unfolded, with what magpie
   * printed about it when the card was planned and magpie's help on it.
   */
  raw?: { command: string; now?: { command: string; output: string }; help?: string };
  /** What the user types on the card before confirming, a line each; it goes to magpie alone and is kept nowhere. */
  asks?: ActionAsk[];
  /** Why the change cannot run as planned: the card offers no Confirm, only Cancel. */
  blocked?: string;
  /** Through magpie's management API, or the local magpie CLI. */
  route: "api" | "cli";
  /**
   * The change may restart magpie, through which this assistant's own requests go, or Insights itself: once it has run,
   * the turn ends instead of asking the model again, unless its output shows nothing restarted. `when` and `unless` are
   * case-insensitive patterns of that output: it restarted when `when` (if given) matches and `unless` does not.
   * `cutOff`: the change restarts nothing but stops what serves this assistant's own model (its provider switched off,
   * the model disabled), so the turn ends the same way, and a restart while it ran is not its doing.
   */
  endsTurn?: { when?: string; unless?: string; cutOff?: boolean };
}

/** A note on a card. `{time}` in its text is `time` (ISO 8601), shown by the page in the reader's zone. */
export interface ActionNote {
  text: string;
  time?: string;
}

/** What a part of the traffic came to over some time. */
export interface TrafficFigures {
  requests: number;
  failed: number;
  /** Refused by magpie itself, as over a limit; not among the requests. */
  blocked: number;
  cost: number;
}

/** Answer of the `ai-outcome` operation: the traffic a change is about, since it ran and before. */
export interface ChangeTraffic {
  /** How long it has run, or did until it was undone, at most 7 days. */
  spanMs: number;
  after: TrafficFigures;
  /** Over as long a time `daysEarlier` days earlier; null where the records do not go back that far. */
  before: TrafficFigures | null;
  daysEarlier: number;
}

export interface AiActionItem {
  role: "action";
  actionId: string;
  /** Name of the write tool that planned this action. */
  tool?: string;
  title: string;
  reason?: string;
  commandPreview: string;
  status: AiActionStatus;
  output?: string;
  error?: string;
  /** What a command that waits for the user has printed so far; only while it runs. */
  live?: string;
  /** For a card that made a key or printed one: until when the service holds it for the user to copy, ms. */
  keyUntil?: number;
  /** Absent on actions planned before cards described their change. */
  change?: ActionChange;
  /**
   * The fields whose value in magpie differed, when the user confirmed, from the one the card showed: the card was
   * planned again and waits to be confirmed with the values read then.
   */
  stale?: ActionStaleField[];
  /** The done action this card undoes. */
  undoOf?: { actionId: string; title: string };
  /** The card planned to undo this one; there is one at most. */
  undoneBy?: string;
}

/** A field of a stale card: the value before the change as the card showed it, and as magpie has it now. */
export interface ActionStaleField {
  label: string;
  /** null: not read. */
  shown: string | null;
  now: string | null;
}

export interface AiUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  /** Those of `prompt_tokens` the provider read from its prompt cache. */
  cached_tokens?: number;
}

export interface AiAssistantItem {
  role: "assistant";
  text: string;
  model?: string;
  ms?: number;
  at?: string;
  usage?: AiUsage | null;
}

/**
 * A line about the conversation rather than a message in it: its earlier part was compacted into `summary`, a
 * compaction failed and left it as it was, a reply stopped at its length limit, or the turn ended before its answer,
 * as the user stopped it or it failed.
 */
export interface AiNoticeItem {
  role: "notice";
  kind: "compacted" | "compact_failed" | "cut" | "stopped" | "failed";
  /** The summary that took the earlier conversation's place. */
  summary?: string;
  /** Why the compaction or the turn failed. */
  error?: string;
  /** Rough tokens of the conversation before and after the compaction. */
  before?: number;
  after?: number;
  at: string;
}

export type AiItem =
  | AiUserItem
  | AiToolItem
  | VisualPayload
  | AiDashboardItem
  | AiActionItem
  | AiAssistantItem
  | AiNoticeItem;

export interface AiQuickPrompt {
  id: string;
  title: string;
  desc: string;
  prompt: string;
}

/** A thread as the service sends it to the page. */
export interface AiThreadView {
  id: string;
  title: string;
  model: string;
  /** The reasoning effort its messages ask for; empty for the model's default. */
  effort: string;
  /** Rough tokens of its history, the system prompt included, as its next request carries it before any cut. */
  context: number;
  /** By model id, how the gateway counted the thread's requests to that model. */
  fit: Record<string, AiModelFit>;
  scope: FilterState | null;
  scopeLabel: string;
  running: boolean;
  /** The running turn waits for the user to confirm or cancel an action card. */
  waiting: boolean;
  statusText: string;
  /** What the model has thought in the step under way, the end of it when it is long. It is shown and then forgotten. */
  thinkingText: string;
  streamingText: string;
  error: string;
  items: AiItem[];
  /** Messages sent while the turn runs, which it has not taken in yet; they join the items once it does. */
  held: AiUserItem[];
  /** When it last changed, in ms, and later with every change: of two views the one with the later is the newer. */
  updatedAt: number;
}

/** How the gateway counted a thread's requests to one model. */
export interface AiModelFit {
  /**
   * The prompt tokens the gateway counted for the latest request to the model, against the rough tokens of what it sent
   * (tokenRatio in src/server/ai/context.ts).
   */
  ratio: number;
  /** Tokens, as the gateway counts them, of history a request to the model carries at most (sizing in context.ts). */
  budget: number;
}

/** What magpie's /v1/models says of a model the assistant may use; 0 or empty where it says nothing. */
export interface AiModelFacts {
  /** Tokens of its window. */
  window: number;
  /** Tokens a reply may hold at most. */
  maxOutput: number;
  /** Whether it reasons before it answers. */
  reasoning: boolean;
  /** The reasoning efforts it takes. */
  levels: string[];
  /** Rough tokens of a chat's history a request to it carries at most (the service's historyBudget). */
  budget: number;
}

/** Answer of the `ai-spend` operation: what a chat's requests to the model came to. */
export interface AiChatSpend {
  calls: number;
  cost: number;
}

export interface AiThreadSummary {
  id: string;
  title: string;
  model: string;
  running: boolean;
  turns: number;
  at: string;
  /** When the thread last changed, as an ISO 8601 time. */
  updated: string;
  /** Action cards waiting for the user to confirm or cancel them. */
  pending: number;
}

/** What is wrong with the file the service keeps the chats in. */
export interface AiStorageFault {
  /** Why the chats are not being saved: they are kept in memory only, until a save succeeds. */
  unsaved?: string;
  /** Where the file was set aside because it could not be parsed: the chats in it are missing from the list. */
  setAside?: string;
}

/**
 * What the events of a running turn carry. They reach the page as SSE, or as `window.__aiEv` calls in a document that
 * was asked for while the turn ran.
 */
export interface AiEvents {
  /** The whole conversation as it is when a stream opens, which starts with it; a document has it in its page state. */
  thread: { thread: AiThreadView | null };
  /** The messages the turn has not taken in yet. */
  held: { messages: AiUserItem[] };
  user: AiUserItem;
  status: { text: string; model?: string; waiting?: boolean };
  /** The next part of what the model thinks before it answers or calls a tool. */
  thinking: { text: string };
  /** The next part of the running reply. */
  delta: { text: string };
  /** A reply as it was finished or cut off, in the place of its parts. */
  assistant_done: AiAssistantItem;
  tool: AiToolItem;
  visual: VisualPayload | AiDashboardItem;
  /** A card, as it is shown and again each time its state changes. */
  action: AiActionItem;
  notice: AiNoticeItem;
  error: { message: string };
  done: { thread: AiThreadView | null; threads: AiThreadSummary[]; storage: AiStorageFault | null };
}

export type AiEventName = keyof AiEvents;
export type AiEvent = { [K in AiEventName]: { name: K; data: AiEvents[K] } }[AiEventName];

/* ------------------------------ Page state ------------------------------ */

/**
 * Answer of the `version` operation (`format=version`, the view's own parameters, and `lv` and `mv`
 * as the page's state gives ledgerVersion and magpieVersion).
 */
export interface VersionResponse {
  /** Whether rows of the ledger in the spans the view reads, or magpie's answers it reads, changed since. */
  changed: boolean;
  ledgerVersion: number;
  magpieVersion: number;
  /** The build of the page the service serves, as PageBase's `build`. */
  build: string;
}

/** A view's full table as CSV for copying (the `export` operation), or why it could not be written. */
export type TableExport = { text: string; rows: number } | { error: string };

/** Parts of a page state that every view has. */
interface PageBase {
  source: string;
  hasAdmin: boolean;
  settings?: ConfigPublicView;
  at?: string;
  /** API token of the page document; JSON answers leave it out. */
  token?: string;
  /**
   * The build of the page the service serves, the id in its bundle's name (src/server/page.ts); a page of another
   * build loads the new one (src/ui/uiBuild.ts).
   */
  build?: string;
  /**
   * The AI models, those of them that read images, and the threads; `version` changes only with them, and JSON answers
   * leave them out while the page has it.
   */
  aiMeta?: {
    model: string;
    models: string[];
    imageModels: string[];
    /** What the listing says of each model, by id. */
    facts: Record<string, AiModelFacts>;
    threads: AiThreadSummary[];
    storage: AiStorageFault | null;
    version: string;
  };
  /** The dock's thread on a data view: the one in the URL, else a running one. */
  coAiThread?: AiThreadView;
  /** The view's full table a page document was asked for with `export=csv` (navigation transport). */
  exported?: TableExport;
  /**
   * The first page of the session a page document was asked to open (`sid`), so that a page that reaches the service
   * only by loading again can show it.
   */
  session?: SessionPage;
  filter?: FilterState;
  ledger?: LedgerStatus;
  ledgerVersion?: number;
  /** The version of magpie's answers the view's data was built from; see VersionResponse. */
  magpieVersion?: number;
  /** The reader's own tabs, with Analysis. */
  tabs?: AnalysisTabs;
  /** The version of the automatic review's judgements and the marks (src/server/review.ts), `rv` of a version request. */
  reviewVersion?: number;
  /**
   * Some of magpie's answers the view needs were still being read when it was built: the page asks again shortly,
   * and neither the service's view cache nor the page's keeps it.
   */
  partial?: true;
  window?: TimeWindow;
  /** Each of magpie's days with its cost and requests, newest first, for the date picker. */
  days?: DayOption[];
  /**
   * Changes when a past day's figures change or a day comes or goes, but not with today's running
   * figures; JSON answers leave `days` out while the page has this version.
   */
  daysVersion?: string;
  /** Today's entry of `days` as it stands now, in every answer while today has requests. */
  today?: DayOption;
  lists?: FilterOptions;
  /** Names of the sessions and subagents the filters hold, by id, where they have any. */
  named?: Record<string, string>;
  /** Names of magpie's accounts; JSON answers leave them out while the page has their version. */
  names?: AccountNames;
  error?: string;
  status?: number;
  /** The document goes on to stream the running turn of the shown thread. */
  aiStreaming?: boolean;
}

/**
 * State of one page: inlined in the page document (with `token`) or answered by `format=json`.
 * `data` is the view's own data; a failed read sets `error` instead.
 */
export type PageState = { [V in ViewId]: PageBase & { view: V; data?: ViewDataMap[V] } }[ViewId];

export type PageOf<V extends ViewId> = Extract<PageState, { view: V }>;

/** The state of a page of view `V` that has its data. */
export type LoadedPage<V extends ViewId = ViewId> = PageOf<V> & { data: ViewDataMap[V] };
