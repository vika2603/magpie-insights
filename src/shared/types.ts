// Data shapes exchanged between the service and the page.
import type { ApiDim, FilterKey, RangeKind, VisualKind, VisualTone } from "./constants.ts";

/* ------------------------------ Settings ------------------------------ */

/** Where an effective setting comes from: the settings file, magpie's plugin options, or nowhere. */
export type ConfigSource = "file" | "plugin-options" | "none";

export interface ConfigValues {
  url: string;
  key: string;
  aiModel: string;
}

/** Body of a settings save. An empty `key` keeps the stored key; `clearKey` removes it. */
export interface ConfigPatch {
  url?: string;
  key?: string;
  aiModel?: string;
  clearKey?: boolean;
}

/** Settings as shown to the page; the key itself is never included. */
export interface ConfigPublicView {
  url: string;
  aiModel: string;
  hasKey: boolean;
  keyMasked: string;
  source: Record<keyof ConfigValues, ConfigSource>;
  configPath: string;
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
  /** Window start in ms, for `tonight`. */
  start?: number;
  /** Local midnight in ms when `tonight` spans two dates. */
  split?: number;
};

/** Query for magpie's request API (views `parseFilter` → `api`). `account` is the bare account name. */
export type ApiFilter = Partial<Record<ApiDim, string>> & { period: string };

/** Local time window in ms, start inclusive, end exclusive. */
export interface TimeWindow {
  start: number;
  end: number;
}

/* ------------------------------ Statistics ------------------------------ */

/** Aggregated statistics of a set of ledger records (stats `finish`). `calls` counts records. */
export interface Stat {
  calls: number;
  cost: number;
  errors: number;
  canceled: number;
  rejected: number;
  /** Only magpie's request counts know about retries; always null for ledger statistics. */
  retried: number | null;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  tokens: number;
  upBytes: number;
  overheadShare: number | null;
  hitRate: number | null;
  avgCost: number;
  avgOutput: number | null;
  readWrite: number | null;
  avgMs: number | null;
  avgTtft: number | null;
  tps: number | null;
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
  syncedAt: number;
  error: string;
  progress: LedgerProgress;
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
}

/** Declarative chart produced by the `render_chart` tool; plain data, never HTML or script. */
export interface VisualPayload {
  role: "visual";
  kind: VisualKind;
  title: string;
  subtitle: string;
  unit: string;
  items: VisualDataPoint[];
}

export interface AiUserItem {
  role: "user";
  text: string;
  at?: string;
}

export interface AiToolItem {
  role: "tool";
  name?: string;
  label: string;
  summary: string;
  ms: number;
  args?: Record<string, unknown>;
  detail?: string;
}

export type AiActionStatus = "pending" | "done" | "failed" | "canceled";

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
}

export interface AiUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

export interface AiAssistantItem {
  role: "assistant";
  text: string;
  model?: string;
  ms?: number;
  at?: string;
  usage?: AiUsage | null;
}

export type AiItem = AiUserItem | AiToolItem | VisualPayload | AiActionItem | AiAssistantItem;

export interface AiQuickPrompt {
  id: string;
  title: string;
  desc: string;
  prompt: string;
}
