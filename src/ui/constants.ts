// The page's label tables and layout lists. Ids, their order, and the lists and names the service or the
// AI snapshot share are in src/shared/constants.ts; tables here are typed by them.
import type {
  ApiDim,
  DimensionId,
  FilterKey,
  Metric,
  QuestionSort,
  RecordSort,
  SessionSort,
  ViewId,
} from "../shared/constants";
import { QUESTION_SORTS, RECORD_SORTS, SERVED_SAME, SERVED_UNKNOWN, SESSION_SORTS } from "../shared/constants";
import { formatFilterValue } from "../shared/filters";
import { msg } from "../shared/i18n";

/**
 * Each view's filter buttons (`pick`) and the dimensions under "More". In a narrow window only the first
 * `narrow` buttons stay; the rest join "More" while unset.
 */
export const VIEW_FILTERS: Record<
  Exclude<ViewId, "ai" | "checks">,
  { pick: FilterKey[]; more: FilterKey[]; narrow?: number }
> = {
  // The hub has a range and no filters: a view of everything has nothing to narrow.
  overview: { pick: [], more: [] },
  usage: {
    pick: ["callerKey", "model", "provider", "agent"],
    more: [
      "account",
      "upstreamKey",
      "requested",
      "served",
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
      "served",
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
      "served",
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
      "served",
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
export const PRESETS: readonly {
  rows: DimensionId;
  /** The levels under the rows. */
  levels?: readonly DimensionId[];
  /** None shows the metric's group side by side. */
  cols?: DimensionId;
  metric: Metric;
  name: string;
}[] = [
  { rows: "callerKey", cols: "model", metric: "cost", name: msg("Each key's models") },
  { rows: "model", cols: "day", metric: "cost", name: msg("Each model by day") },
  { rows: "agent", cols: "model", metric: "cost", name: msg("Each agent's models") },
  { rows: "hourOfDay", cols: "weekday", metric: "calls", name: msg("Busiest hours") },
  { rows: "provider", levels: ["account", "model"], metric: "cost", name: msg("Cost by account") },
];

/** The analysis of the range's requests another model answered: each model by the one that answered. */
export const ANSWERED_BY_OTHER = {
  view: "analysis",
  rows: "model",
  cols: "served",
  metric: "calls",
  served: formatFilterValue([SERVED_SAME, SERVED_UNKNOWN], true),
};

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
  calls: msg("By requests"),
  maxContext: msg("By peak context"),
  recent: msg("By recent activity"),
};

const QUESTION_SORT_NAMES: Record<QuestionSort, string> = {
  cost: msg("By cost"),
  calls: msg("By requests"),
  maxContext: msg("By peak context"),
  ms: msg("By duration"),
  recent: msg("Newest"),
};

/** Sort choices of the request log, the sessions and the questions, in the service's order. */
export const RECORD_SORT_ITEMS = RECORD_SORTS.map((id): [RecordSort, string] => [id, RECORD_SORT_NAMES[id]]);
export const QUESTION_SORT_ITEMS = QUESTION_SORTS.map((id): [QuestionSort, string] => [id, QUESTION_SORT_NAMES[id]]);
export const SESSION_SORT_ITEMS = SESSION_SORTS.map((id): [SessionSort, string] => [id, SESSION_SORT_NAMES[id]]);

/** The account list's states: id, name, and the shorter name a phone shows. */
export const ACCT_STATES: readonly [string, string, string][] = [
  ["all", msg("All accounts"), msg("All@@short account state")],
  ["alert", msg("Warning or error"), msg("Alerts@@short account state")],
  ["cooldown", msg("Cooling down"), msg("Cooling@@short account state")],
  ["inactive", msg("Disabled/removed"), msg("Off@@short account state")],
];

export const MONO_DIMS = ["model", "requested", "served", "endpoint", "status"];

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

export const RANGE_PARAMS = ["period", "from", "to", "fromAt", "toAt", "hours"];
