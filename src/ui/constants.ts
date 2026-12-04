// The page's label tables and layout lists. Ids, their order, and the lists and names the service or the
// AI snapshot share are in src/shared/constants.ts; tables here are typed by them.
import type { ApiDim, DimensionId, FilterKey, Metric, RecordSort, SessionSort, ViewId } from "../shared/constants";
import { RECORD_SORTS, SESSION_SORTS } from "../shared/constants";
import { msg } from "../shared/i18n";

/**
 * Each view's filter buttons (`pick`) and the dimensions under "More". In a narrow window only the first
 * `narrow` buttons stay; the rest join "More" while unset.
 */
export const VIEW_FILTERS: Record<Exclude<ViewId, "ai">, { pick: FilterKey[]; more: FilterKey[]; narrow?: number }> = {
  overview: {
    pick: ["callerKey", "model", "provider", "agent"],
    more: [
      "account",
      "upstreamKey",
      "requested",
      "purpose",
      "effort",
      "tier",
      "access",
      "source",
      "status",
      "errorType",
      "endpoint",
      "stop",
    ],
  },
  analysis: {
    pick: ["callerKey", "model", "provider", "agent"],
    more: [
      "account",
      "upstreamKey",
      "requested",
      "purpose",
      "effort",
      "tier",
      "access",
      "source",
      "status",
      "errorType",
      "endpoint",
      "stop",
    ],
  },
  requests: {
    pick: ["callerKey", "model", "provider", "agent"],
    more: [
      "account",
      "upstreamKey",
      "requested",
      "purpose",
      "status",
      "errorType",
      "stop",
      "effort",
      "tier",
      "access",
      "source",
      "endpoint",
    ],
  },
  accounts: {
    pick: ["callerKey", "provider", "account"],
    more: ["model", "agent", "access"],
    // Beside the account status switch, three buttons and "More" wrap to a third row below 880px.
    narrow: 2,
  },
  anomalies: {
    pick: ["callerKey", "model", "provider", "status"],
    more: [
      "errorType",
      "agent",
      "account",
      "upstreamKey",
      "requested",
      "purpose",
      "endpoint",
      "stop",
      "effort",
      "access",
      "source",
    ],
  },
};

export { DIM_NAMES } from "../shared/constants";

/** Analysis presets, each named by the rows and columns it sets, with the metric it sets. */
export const PRESETS: readonly { rows: DimensionId; cols: DimensionId; metric: Metric; name: string }[] = [
  { rows: "callerKey", cols: "model", metric: "cost", name: msg("Key × model") },
  { rows: "model", cols: "day", metric: "cost", name: msg("Model × date") },
  { rows: "agent", cols: "model", metric: "cost", name: msg("Agent × model") },
  { rows: "hourOfDay", cols: "weekday", metric: "calls", name: msg("Hour × weekday") },
];

export const TREND_DIMS: readonly [ApiDim, string][] = [
  ["callerKey", msg("Key")],
  ["model", msg("Model")],
  ["provider", msg("Provider")],
  ["account", msg("Account")],
  ["agent", msg("Agent")],
];

const RECORD_SORT_NAMES: Record<RecordSort, string> = {
  recent: msg("Newest"),
  cost: msg("Highest cost"),
  ms: msg("Slowest"),
  ttft: msg("Slowest TTFT"),
  cw: msg("Largest cache write"),
  in: msg("Largest input"),
};

const SESSION_SORT_NAMES: Record<SessionSort, string> = {
  cost: msg("By cost"),
  calls: msg("By turns"),
  maxContext: msg("By peak context"),
  recent: msg("By recent activity"),
};

/** Sort choices of the request log and the session ranking, in the service's order. */
export const RECORD_SORT_ITEMS = RECORD_SORTS.map((id): [RecordSort, string] => [id, RECORD_SORT_NAMES[id]]);
export const SESSION_SORT_ITEMS = SESSION_SORTS.map((id): [SessionSort, string] => [id, SESSION_SORT_NAMES[id]]);

export const ACCT_STATES: readonly [string, string][] = [
  ["all", msg("All accounts")],
  ["alert", msg("Warning or error")],
  ["cooldown", msg("Cooling down")],
  ["inactive", msg("Disabled/removed")],
];

export const MONO_DIMS = ["model", "endpoint", "status"];

/** Short names of metrics for table headers and figures; their full names (METRIC_NAMES) are the headers' titles. */
export const METRIC_SHORT: Partial<Record<Metric, string>> = {
  cost: msg("Cost"),
  calls: msg("Requests"),
  avgCost: msg("Cost/req"),
  tokens: msg("Tokens"),
  costPerMTok: msg("$/1M"),
  hitRate: msg("Cache hit"),
  cacheRead: msg("Cache read"),
  cacheWrite: msg("Cache write"),
  readWrite: msg("Read/write"),
  avgOutput: msg("Output/req"),
  tps: msg("Speed"),
  p95Ttft: msg("TTFT p95"),
  p95Ms: msg("Duration p95"),
  avgMs: msg("Duration"),
  errors: msg("Failed"),
  rejected: msg("Rejected"),
};

export const PROMPT_PART_COLORS: Record<string, string> = {
  chat: "var(--s1)",
  files: "var(--s2)",
  results: "var(--s4)",
  tools: "var(--s7)",
  system: "var(--s3)",
  memory: "var(--s5)",
  skills: "var(--s6)",
};

export const KIND_SLOT: Record<string, number> = {
  error: 7,
  rejected: 1,
  canceled: -1,
  retried: 0,
};

export const KIND_NOTE: Record<string, string> = {
  problems: msg(
    "Upstream failures and local rejections; client cancellations are usually stopped by the caller and listed separately",
  ),
  error: msg("Requests that ended with an error returned by upstream; failed tries a retry took over are not counted"),
  rejected: msg("Requests rejected locally by gateway validation or rate limiting, excluded from usage and cost"),
  canceled: msg("Caller disconnected early (499) or connection interrupted"),
  retried: msg("Requests retried by magpie across accounts or providers, grouped by final outcome"),
};

export const RANGE_PARAMS = ["period", "from", "to", "fromAt", "toAt", "hours"];
