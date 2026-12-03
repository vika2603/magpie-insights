// Context shared by the view builders and the data shapes they return to the page.
import type {
  AnomalyKind,
  ApiDim,
  DimensionId,
  FilterKey,
  Metric,
  RecordKind,
  RecordSort,
  SessionSort,
  ViewId,
} from "../../shared/constants.ts";
import type { ApiFilter, FilterState, Stat, TimeWindow } from "../../shared/types.ts";
import type { Ledger } from "../ledger.ts";
import type { GatewayKeyRecord, Magpie } from "../magpie.ts";
import type { Bucket, Pivot, SeriesBucket } from "../stats.ts";

export interface ViewContext {
  magpie: Magpie;
  ledger: Ledger;
  api: ApiFilter;
  ui: FilterState;
  win: TimeWindow;
}

/* ------------------------------ Filters ------------------------------ */

export interface ParsedFilter {
  api: ApiFilter;
  ui: FilterState;
}

/** Filter values only, without the time range. */
export type FilterValues = Partial<Record<FilterKey, string>>;

/** Filters offered as option lists; sessions are too many to list. */
export type ListFilterKey = Exclude<FilterKey, "session">;

export interface FilterOption {
  id: string;
  name: string;
  extra: string;
}

export interface DayOption {
  date: string;
  cost: number;
  calls: number;
}

export type FilterOptions = Record<ListFilterKey, FilterOption[]> & { days: DayOption[] };

/* ------------------------------ Shared pieces ------------------------------ */

/** magpie's per-request counts; ledger records count attempts instead. */
export interface MagpieCounts {
  calls: number;
  errors: number;
  canceled: number;
  retried: number;
  unpriced: number;
}

export interface GatewayKeyLimitView {
  period: string;
  cost: number;
  costLimit: number | null;
  tokens: number;
  tokenLimit: number | null;
  reset: string | null;
  spent: boolean;
}

export interface GatewayKeyView {
  id: string;
  name: string;
  masked: string;
  off: boolean;
  admin: string;
  models: string[] | null;
  /** Account and group references in readable form. */
  accounts: string[];
  maxConcurrency: number | null;
  spend: NonNullable<GatewayKeyRecord["spend"]>;
  limits: GatewayKeyLimitView[];
}

/** `keys` is null without an admin key or when the admin API failed (`error`). */
export interface GatewayKeysResult {
  keys: GatewayKeyView[] | null;
  error: string;
}

export type PaceStatus = "ok" | "warn" | "danger";

/** Consumption of one quota window; `curve` and `etaAt` are set for an account's tightest window. */
export interface QuotaPace {
  name: string;
  used: number;
  resetsAt: string | null;
  elapsed: number | null;
  status: PaceStatus;
  note: string;
  curve?: number[];
  etaAt?: string | null;
}

export interface QuotaBurn {
  /** Used % over the current window, at most about 24 points. */
  curve: number[];
  /** Local time the window is projected to fill up before it resets, or null. */
  etaAt: string | null;
}

/** A failed, rejected, canceled or retried record as listed on the page. */
export interface EventRow {
  t: string;
  kind: RecordKind;
  status: number;
  keyId: string;
  keyName: string;
  model: string;
  requested: string;
  provider: string;
  account: string;
  agent: string;
  ms: number;
  endpoint: string;
  message: string;
}

/* ------------------------------ Overview ------------------------------ */

export type SeriesOrder = Record<ApiDim, string[]>;

export interface AlertTarget {
  view: ViewId;
  period?: string;
  hours?: number;
  kind?: AnomalyKind;
}

export interface OverviewAlert {
  level: "danger" | "warn";
  text: string;
  to: AlertTarget;
}

export interface PreviousWindow extends TimeWindow {
  label: string;
}

export type OverviewKeyRow = Stat & {
  id: string;
  name: string;
  prevCost: number | null;
  deleted: boolean;
  topModel: { model: string; share: number; count: number } | null;
};

export type OverviewModelRow = Stat & { id: string; name: string; prevCost: number | null };
export type NamedStat = Stat & { id: string; name: string };
export type ExtraStat = Stat & { id: string; name: string; extra: string };
export type ShareStat = ExtraStat & { share: number };

export interface KeyBreakdown {
  id: string;
  bucket: Bucket;
  first: string | null;
  last: string | null;
  models: ShareStat[];
  providers: ShareStat[];
  accounts: ShareStat[];
  agents: ShareStat[];
}

export type KeyAccountRow = Stat & { id: string; account: string; providerName: string; accountCost: number };

export interface KeyDetail {
  accounts: KeyAccountRow[];
  config: GatewayKeyView | null;
  configError: string;
  hasAdmin: boolean;
  failed: EventRow[];
  failedTotal: number;
}

export interface BigWrite {
  tokens: number;
  model: string;
  keyName: string;
  t: string;
  cost: number;
}

export interface OverviewData {
  kpi: Stat;
  counts: MagpieCounts | null;
  bucket: Bucket;
  buckets: SeriesBucket[];
  order: SeriesOrder;
  /** Cost before and after midnight when `tonight` spans two dates. */
  split: { evening: number; night: number } | null;
  bigWrite: BigWrite | null;
  alerts: OverviewAlert[];
  compare: { label: string; kpi: Stat } | null;
  keys: OverviewKeyRow[];
  models: OverviewModelRow[];
  providers: NamedStat[];
  agents: NamedStat[];
  accounts: ExtraStat[];
  activeKeys: number;
  totalKeys: number | null;
  days: number | null;
  open?: KeyBreakdown;
  keyBreakdowns?: Record<string, KeyBreakdown>;
  key?: KeyDetail;
}

/* ------------------------------ Analysis ------------------------------ */

export interface CellPart {
  id: string;
  name: string;
  extra: string;
  cost: number;
  calls: number;
}

export type AnalysisCell = Stat & {
  row: string;
  col: string;
  rowName: string;
  colName: string;
  bucket: Bucket;
  series: SeriesBucket[];
  parts: Record<"provider" | "account" | "agent" | "model", CellPart[]>;
};

export type AnalysisData = Pivot & {
  rowDim: DimensionId;
  colDim: DimensionId | "";
  metric: Metric;
  dims: Record<DimensionId, string>;
  cell?: AnalysisCell;
};

/* ------------------------------ Requests ------------------------------ */

export interface SessionRow {
  id: string;
  keyId: string;
  keyName: string;
  agent: string;
  topModel: string;
  modelsCount: number;
  calls: number;
  cost: number;
  avgCost: number;
  tokens: number;
  maxContext: number;
  hitRate: number | null;
  errors: number;
  overheadShare: number | null;
  first: string;
  last: string;
  lastMs: number;
  durationMs: number;
  /** Project folder from magpie's trace, when the session is still in it. */
  folder: string;
}

export interface RecordRow {
  t: string;
  routeId: number;
  kind: RecordKind;
  status: number;
  keyId: string;
  keyName: string;
  model: string;
  requested: string;
  provider: string;
  account: string;
  agent: string;
  in: number;
  out: number;
  cr: number;
  cw: number;
  reasoning: number;
  cost: number;
  ms: number;
  ttft: number;
  stop: string;
  session: string;
  /** Share of the upstream body taken by system prompt and tools, 0..1. */
  overhead: number | null;
  message: string;
  fullMessage: string;
}

export interface LiveCooldown {
  account: string;
  rawAccount: string;
  until: string;
}

export interface LivePick {
  account: string;
  used: number | null;
  pace: number | null;
  window: string;
  renews: string | null;
}

export interface LiveSkip {
  account: string;
  used: number | null;
  pace: number | null;
  held: boolean;
  heldBy: string;
}

export interface LivePromptPart {
  kind: string;
  tokens: number;
  topItems: { name: string; tokens: number }[];
}

export interface LiveRoute {
  id: number;
  time: string;
  done: boolean;
  status: number;
  canceled: boolean;
  ms: number;
  keyId: string;
  keyName: string;
  agent: string;
  model: string;
  movedTo: string;
  provider: string;
  folder: string;
  session: string;
  estTok: number;
  error: string;
  tries: number;
  picked: LivePick | null;
  skipped: LiveSkip[];
  prompt: { tokens: number; window: number; turns: number; parts: LivePromptPart[] } | null;
}

export interface LiveTrace {
  now: string;
  available: boolean;
  cooldowns: LiveCooldown[];
  inFlight: LiveRoute[];
  routes: LiveRoute[];
  totalRoutes: number;
}

interface RequestsBase {
  search: string;
  kpi: Stat;
  totalRecords: number;
  sessionCount: number;
  page: number;
  pages: number;
  shownTotal: number;
  /** Requests still running according to magpie's trace. */
  liveCount: number;
}

export interface SessionsData extends RequestsBase {
  mode: "sessions";
  sort: SessionSort;
  noSessionCalls: number;
  noSessionCost: number;
  sessions: SessionRow[];
}

export interface RecordsData extends RequestsBase {
  mode: "records";
  sort: RecordSort;
  noSessionCalls: number;
  noSessionCost: number;
  records: RecordRow[];
}

export interface LiveData extends RequestsBase {
  mode: "live";
  sort: "";
  live: LiveTrace;
}

export type RequestsData = SessionsData | RecordsData | LiveData;

/* ------------------------------ Accounts ------------------------------ */

export type AccountState = "active" | "disabled" | "removed" | "";

export interface AccountQuota {
  /** Tightest quota window, with its burn curve when history is available. */
  quota: QuotaPace | null;
  windows: QuotaPace[];
  windowCount: number;
  plan: string;
  balance: string;
  /** Empty when magpie's account list is unavailable or the quota has no user. */
  state: AccountState;
  alias: string;
  pin: string;
  cooldownUntil: string | null;
}

export interface AccountKeyShare {
  id: string;
  name: string;
  cost: number;
  calls: number;
  share: number;
}

export type AccountRow = AccountQuota &
  Stat & {
    id: string;
    provider: string;
    providerName: string;
    account: string;
    recentErrors: number;
    recentCalls: number;
    recentErr: string;
    byKey: AccountKeyShare[];
    moreKeys: number;
  };

export type AccountKeyRow = GatewayKeyView & { periodCost: number; periodCalls: number };

export interface IdleKey {
  id: string;
  name: string;
  masked: string;
  off: boolean;
  last: string | null;
  /** Latest local rejection, only when it is newer than the latest call. */
  lastRejected: string | null;
}

export interface AccountsData {
  accounts: AccountRow[];
  keys: AccountKeyRow[] | null;
  keysError: string;
  hasAdmin: boolean;
  idle: IdleKey[];
}

/* ------------------------------ Anomalies ------------------------------ */

export interface AnomalyCounts {
  problems: number;
  error: number;
  rejected: number;
  canceled: number;
  /** magpie's retried requests; null when unavailable for the current filters. */
  retried: number | null;
  retriedOk: number | null;
}

export interface Tally {
  id: string;
  name: string;
  extra: string;
  count: number;
}

export interface TopTally {
  top: Tally[];
  n: number;
}

export interface AnomalyGroupBrief {
  id: string;
  kind: RecordKind;
  status: number;
  provider: string;
  message: string;
  count: number;
  first: string;
  last: string;
  active: boolean;
  series: number[];
  accounts: TopTally;
  keys: TopTally;
  models: TopTally;
}

export type AnomalyGroupDetail = AnomalyGroupBrief & {
  parts: Record<"account" | "callerKey" | "model" | "agent", Tally[]>;
  samples: EventRow[];
};

export interface AnomalyTrendPoint {
  time: string;
  error: number;
  rejected: number;
  canceled: number;
  calls: number;
}

export interface AnomaliesData {
  kind: AnomalyKind;
  counts: AnomalyCounts;
  requests: number;
  finalErrors: number | null;
  finalCalls: number | null;
  failureRate: number | null;
  finalFailureRate: number | null;
  bucket: Bucket;
  trend: AnomalyTrendPoint[];
  groups: AnomalyGroupBrief[];
  groupTotal: number;
  group: AnomalyGroupDetail | null;
  groupDetails?: Record<string, AnomalyGroupDetail>;
  events: EventRow[];
  shownTotal: number;
  page: number;
  pages: number;
}
