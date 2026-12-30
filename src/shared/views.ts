// Data each view sends to the page (`PageState.data`) and the filter option lists. The service's view
// builders return these shapes and the page reads them, so neither side imports the other's modules.

import type { Advice, CauseId } from "./causes.ts";
import type {
  ApiDim,
  DimensionId,
  FilterKey,
  Metric,
  QuestionColumn,
  RecordColumn,
  RecordKind,
  SessionColumn,
  TrendMetric,
  ViewId,
} from "./constants.ts";
import type { ChecksAnswer } from "./fingerprint.ts";
import type { HubData } from "./hub.ts";
import type { Judgement } from "./review.ts";
import type { NoTextReason, SessionLive } from "./session.ts";
import type { AiModelFacts, AiQuickPrompt, AiThreadSummary, AiThreadView, Stat, TimeWindow } from "./types.ts";

/* ------------------------------ Series and pivots ------------------------------ */

export type Bucket = "hour" | "day";

export interface SplitValue {
  cost: number;
  calls: number;
  tokens: number;
}

/** One series bucket; each requested split adds a property `{ [splitId]: { [valueId]: SplitValue } }`. */
export interface SeriesBucket {
  time: string;
  cost: number;
  calls: number;
  tokens: number;
  errors: number;
  canceled: number;
  rejected: number;
  [split: string]: string | number | Record<string, SplitValue>;
}

export interface PivotHeader {
  id: string;
  name: string;
  extra: string;
  stat: Stat;
}

/* ------------------------------ Filters ------------------------------ */

/** Filter values only, without the time range. */
export type FilterValues = Partial<Record<FilterKey, string>>;

/** Filters offered as option lists; sessions are too many to list. */
export type ListFilterKey = Exclude<FilterKey, "session">;

export interface FilterOption {
  id: string;
  name: string;
  extra: string;
}

/** A filter's options that the shown range has (format=filter-values), its menu's list. */
export interface FilterValuesAnswer {
  values: FilterOption[];
}

export interface DayOption {
  date: string;
  cost: number;
  calls: number;
}

/**
 * The option lists, and their `version`, which changes only when a list does: the page sends it
 * back as `ls` to have the lists left out of answers while they are the same.
 */
export type FilterOptions = Record<ListFilterKey, FilterOption[]> & { version: string };

/* ------------------------------ Shared pieces ------------------------------ */

export interface GatewayKeyLimitView {
  period: string;
  /** Start of the limit's current cycle; null when magpie does not say. */
  start: string | null;
  cost: number;
  costLimit: number | null;
  tokens: number;
  tokenLimit: number | null;
  reset: string | null;
  spent: boolean;
}

interface GatewayKeyView {
  id: string;
  name: string;
  masked: string;
  off: boolean;
  admin: string;
  models: string[] | null;
  /** Account and group references, named as the page names accounts. */
  accounts: string[];
  /** The same references as magpie's CLI takes them, in the same order. */
  accountRefs: string[];
  maxConcurrency: number | null;
  spend: Record<string, { cost?: number } | undefined>;
  limits: GatewayKeyLimitView[];
}

/** `keys` is null without an admin key or when the admin API failed (`error`). */
export interface GatewayKeysResult {
  keys: GatewayKeyView[] | null;
  error: string;
}

export type PaceStatus = "ok" | "warn" | "danger";

/** Consumption of one quota window; `curve` and `etaAt` are set from the window's history when it has one. */
export interface QuotaPace {
  name: string;
  used: number;
  resetsAt: string | null;
  /** Start of the current cycle, when known. */
  start: string | null;
  elapsed: number | null;
  status: PaceStatus;
  note: string;
  /** The window's lane or shared pool; empty for the account's own allowance. */
  group: string;
  aside: boolean;
  unlimited: boolean;
  /** The window is a vendor's text alone, without a used share. */
  textOnly: boolean;
  /** Using it up stops the account (see stoppingWindows); set by the accounts view only. */
  stops: boolean;
  /** Count in the vendor's unit ("120 / 500 credits") or the vendor's own text; empty for a share only. */
  figure: string;
  /** When the soonest credits batch expires apart from the reset, and how much ("200 credits"). */
  runsOutAt: string | null;
  runsOut: string;
  curve?: number[];
  etaAt?: string | null;
  /** Hours before the latest reading whose pace `etaAt` follows: 3, 1 or 0.5, or less in a young cycle. */
  etaBasis?: number | null;
  /** When `etaAt` lapses unless the window rises again: it counts as in use until then (see quotaBurn). */
  etaUntil?: string | null;
  /** How the used share went lately; of the windows that stop the account. */
  course?: QuotaCourse;
}

/** A window's used share over its last days, up to now. */
export interface QuotaCourse {
  /** How long a cycle of the window is, in ms. */
  length: number;
  /** The readings of each allowance, oldest first, as [ms, used %]; the last is the one running now. */
  parts: [at: number, used: number][][];
  /** Only the running cycle's start and its share now are known: magpie keeps no history of the window. */
  sparse?: true;
}

/**
 * A finished cycle of a quota window from its history. A vendor may refill a window before its reset; what came before
 * and after the refill are then cycles of their own, though they reset at the same time.
 */
export interface QuotaCycle {
  start: string;
  end: string;
  /** Highest used % read in the cycle. */
  peak: number;
  /** Used % it began at, when a refill left some. */
  from?: number;
  /** It ended before its reset: the window was refilled, or started again. */
  early?: true;
}

/** How magpie came to use a Codex reset: by hand, as the week was used up, or as the reset was about to expire. */
export type ResetWhy = "hand" | "week" | "expiring";

export interface QuotaRefill {
  at: string;
  used: number;
}

/** A rise of a window's used share between two readings, `by` points from `from` to `to` (ms). */
export interface QuotaRise {
  from: number;
  to: number;
  by: number;
}

export interface QuotaBurn {
  /** Used % over the current cycle, at most about 24 points; empty without two readings. */
  curve: number[];
  /** Local time the window is projected to fill up before it resets, or null. */
  etaAt: string | null;
  /** Hours before the latest reading whose pace `etaAt` follows; null without a forecast. */
  etaBasis: number | null;
  /** When the forecast lapses unless the window rises again; null without a forecast. */
  etaUntil: string | null;
  /** Start of the current cycle, local time; null for a rolling window or without history. */
  start: string | null;
  /** When the window was last refilled within the current cycle, and the used % left then; null when it was not. */
  refill: QuotaRefill | null;
  /** Finished cycles with a known start, oldest first. */
  past: QuotaCycle[];
  /** Every rise within a cycle, oldest first. */
  rises: QuotaRise[];
  /** Whether the window counts as in use now, by its last rises (see quotaBurn); null without a reading. */
  inUse: boolean | null;
  /** Until when the window counts as in use after its last rise; null without a rise. */
  inUseUntil: string | null;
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
  /** The model that answered, where it was another than `model`. */
  served?: string;
  provider: string;
  account: string;
  /** The account's id, which the page names it by (shared/accountNames.ts); "" without an account. */
  accountId: string;
  agent: string;
  ms: number;
  endpoint: string;
  message: string;
  /** The request's session, "" without one; the failures view's records carry it to open the session's records. */
  session?: string;
  /** The failures log's rows: what the failure means, and whether it is a try magpie handed on to another account. */
  cause?: CauseId;
  rescued?: true;
}

/* ------------------------------ Usage ------------------------------ */

export type SeriesOrder = Record<ApiDim, string[]>;

export interface PreviousWindow extends TimeWindow {
  label: string;
}

/** A row of Usage's rankings: the figures its tables, the trend's ranking and the AI read. */
export interface NamedStat {
  id: string;
  name: string;
  cost: number;
  calls: number;
  tokens: number;
  errors: number;
}

/** A ranking row whose name has a second part, such as an account's provider. */
type NamedExtraStat = NamedStat & { extra: string };

/** A value the usage trend ranks: with a second part of its name, and the session a subagent was started in. */
export type TrendItem = NamedStat & { extra?: string; session?: string };

type UsageKeyRow = NamedStat &
  Pick<Stat, "avgCost" | "hitRate" | "rejected"> & {
    prevCost: number | null;
    deleted: boolean;
    topModel: { model: string; share: number; count: number } | null;
  };

type UsageModelRow = NamedStat & Pick<Stat, "avgCost" | "hitRate"> & { prevCost: number | null };
type ExtraStat = Stat & { id: string; name: string; extra: string };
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

/** The parts of a key's breakdown that its expanded row in the key table shows. */
export interface KeyBreakdownBrief {
  id: string;
  bucket: Bucket;
  first: string | null;
  last: string | null;
  models: {
    id: string;
    name: string;
    cost: number;
    share: number;
    calls: number;
    tokens: number;
    hitRate: number | null;
    errors: number;
  }[];
  providers: { id: string; name: string; cost: number; calls: number }[];
  agents: { id: string; name: string; cost: number; share: number; calls: number }[];
}

type KeyAccountRow = Stat & { id: string; account: string; providerName: string; accountCost: number };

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

/**
 * Spend of magpie's current calendar month by its day clock, with Usage's filters but not its
 * range: so far, and projected to the month's end (views/usage.ts monthProjection).
 */
export interface MonthProjection {
  /** YYYY-MM. */
  month: string;
  /** Cost from the month's start to now. */
  spent: number;
  /** Cost per day over the last `rateDays` days, at which the rest of the month is projected. */
  dailyRate: number;
  rateDays: number;
  /** Days from now to the month's end. */
  daysLeft: number;
  /** `spent` plus `dailyRate` for each day left. */
  projected: number;
  /**
   * The range half of the projections made so for as many days ahead came true in, by the ledger's own past; absent
   * where it has too little of one.
   */
  range?: { lo: number; hi: number };
}

/** Where a value usually lies: the median of the days before, and the range four in five of them fall in. */
export interface UsualRange {
  lo: number;
  mid: number;
  hi: number;
}

/** What is usual for a bucket of the trend, with the range the middle half of the days before fall in. */
export interface UsualBand extends UsualRange {
  from: number;
  to: number;
}

/** What is usual for Usage's range and filters, by the days before (views/usual.ts). */
export interface UsageUsual {
  /** How many days before have a say in the range as a whole, or at most in each bucket. */
  days: number;
  /** The usual range of each of the trend's buckets, then of `ahead`; null where too few days before it have a say. */
  buckets: Record<TrendMetric, (UsualBand | null)[]>;
  /** The hours of today still to come. */
  ahead: string[];
  /** For a range within a day: its total by the same time on the days before, and on how many of them it was less. */
  total?: Record<TrendMetric, UsualRange & { below: number }>;
  /** For today: what it comes to by its end, its rest going as on the days before. */
  day?: Record<TrendMetric, UsualRange>;
  /**
   * For a range within a day: the usual range of each value a split draws, by dimension and id; null for a value without
   * any use on those days, none for one used on too few.
   */
  items?: Partial<Record<DimensionId, Record<string, Record<TrendMetric, UsualRange> | null>>>;
}

/** The share of the cost whose few makers are counted (TrendSplit.core). */
export const CORE_SHARE = 0.8;

/** The trend chart's split by a dimension other than the five Usage always has (`trend` parameter). */
export interface TrendSplit {
  dim: FilterKey;
  /** The values `buckets` carry, with their totals in the range. */
  items: TrendItem[];
  /** The other values: how many, and their totals. */
  rest: { count: number; cost: number; calls: number; tokens: number };
  /** Of a split by session: how many there are, and how few of them make up CORE_SHARE of the cost. */
  core?: { count: number; few: number };
  /** Of a split by subagent: how many there are, their cost, the sessions they are of, and the one with most of it. */
  subagents?: { count: number; cost: number; sessions: number; top: { id: string; name: string; cost: number } };
}

export interface UsageData {
  kpi: Stat;
  bucket: Bucket;
  /**
   * Splits by the five API dimensions and by `trend.dim`. They hold only the ids the trend chart can
   * draw: the window's top 8 by cost, requests or tokens.
   */
  buckets: SeriesBucket[];
  order: SeriesOrder;
  /** Cost before and after midnight when `tonight` spans two dates. */
  split: { evening: number; night: number } | null;
  bigWrite: BigWrite | null;
  compare: { label: string; kpi: Stat } | null;
  keys: UsageKeyRow[];
  models: UsageModelRow[];
  providers: NamedStat[];
  agents: NamedStat[];
  accounts: NamedExtraStat[];
  activeKeys: number;
  totalKeys: number | null;
  days: number | null;
  month: MonthProjection;
  trend?: TrendSplit;
  /** Absent where too few days before the range have a say. */
  usual?: UsageUsual;
  open?: KeyBreakdown;
  /** Every key's breakdown for expanding its row without a reload; floats are rounded to 6 significant digits. */
  keyBreakdowns?: Record<string, KeyBreakdownBrief>;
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
  /** The open cell's column; absent when a row is open. Either id may be empty: a dimension's "(none)". */
  col?: string;
  rowName: string;
  colName: string;
  bucket: Bucket;
  series: SeriesBucket[];
  /** The breakdown's dimension, one at most; `parts` has an entry for it. */
  partDims: DimensionId[];
  parts: Partial<Record<DimensionId, CellPart[]>>;
};

/**
 * What Analysis compares with (URL `vs`): the previous period of the same length (""), the same period a week
 * earlier ("week"), or the days `from` to `to` ("custom").
 */
export interface AnalysisBaseline {
  vs: "" | "week" | "custom";
  from?: string;
  to?: string;
}

/**
 * The baseline's metric values by the rows and cells shown; null where the metric has no value. A date, week or
 * hour is compared with the one as far before it as the baseline lies.
 */
export interface AnalysisCompare extends AnalysisBaseline {
  label: string;
  total: number | null;
  rows: Record<string, number | null>;
  /** Keyed by row id, U+001F and column id. */
  cells: Record<string, number | null>;
  /**
   * An axis of dates, weeks or hours the baseline does not line up with, not as long as the range or not whole
   * buckets before it: its rows, or its cells, have no previous values. Empty when every axis lines up.
   */
  unmatched: DimensionId | "";
}

/**
 * A pivot cell as the page gets it: the chosen metric and what the cell's tooltip shows. `unpriced`
 * counts the cell's tries without a known price, whose cost is not in `cost`; absent when none.
 */
export type PivotCell = Pick<Stat, "calls" | "rejected" | "errors" | "cost" | "tokens" | "hitRate" | "avgTtft"> &
  Partial<Record<Metric, number | null>> & { unpriced?: number };

export type AnalysisRow = PivotHeader & {
  cells: Record<string, PivotCell>;
  /** For a row under another, its dimension; its id is then its path from the top row (shared/cellParam.ts). */
  dim?: DimensionId;
};

/**
 * Each row's metric over the range, where neither axis is of time: by hour for a range of two days or less, else by
 * day, as many hours or days a bucket as keep the buckets to 31 at most.
 */
export interface AnalysisTrend {
  bucket: Bucket;
  /** Each bucket's first and last hour ("YYYY-MM-DDTHH:00") or date; the same for a bucket of one. */
  buckets: { from: string; to: string }[];
  /** A value per bucket by row id, "Other" included; null where a ratio has fewer than 10 requests. */
  rows: Record<string, (number | null)[]>;
}

/**
 * A slice of the records that makes up part of the metric's change against the baseline (views/explain.ts). A record
 * counts in one cause only.
 */
export interface AnalysisCause {
  /** What the slice's records share, one to three values of different dimensions; none is empty, so each can be filtered by. */
  parts: { dim: FilterKey; id: string; name: string; extra: string }[];
  /** The slice's own metric in the baseline and now; null for a ratio without data. */
  before: number | null;
  now: number | null;
  /**
   * What the slice adds to the change of the whole; its sign is the other one where it moved against it. For a metric
   * that adds up it is `now` less `before`; for a ratio it also counts how the slice's share of the records changed.
   */
  change: number;
  callsBefore: number;
  callsNow: number;
  /** Set where the slice also holds records of another cause, which its figures leave out: a filter on it shows more. */
  overlaps?: true;
}

/** Why the metric changed against the baseline. */
export interface AnalysisCauses {
  /** The metric's totals in the baseline and now, and their difference, which the causes and `rest` add up to. */
  before: number;
  now: number;
  change: number;
  /** At most five, the largest part first; empty when no slice stands out. */
  list: AnalysisCause[];
  rest: number;
}

export interface AnalysisData {
  rows: AnalysisRow[];
  columns: PivotHeader[];
  total: Stat;
  rowDim: DimensionId;
  /** The dimensions of the rows under an opened row, one level each. */
  levels: DimensionId[];
  /** The rows under each opened row, by its id. */
  children?: Record<string, AnalysisRow[]>;
  /** Column dimension shown; it can be coarser than the one asked for (`colFrom`) when time columns are many. */
  colDim: DimensionId | "";
  colFrom: DimensionId | "";
  metric: Metric;
  /** The metrics picked to go beside it in a table without columns; none for the others of its group. */
  also: Metric[];
  /** Whether every row and column was asked for instead of the top ones. */
  all: boolean;
  /** Row order the rows were picked and listed by (AnalysisOptions.sort); empty for the ranking. */
  sort: string;
  /** Rows merged into "Other" to keep the data under its size limit, beyond those the row limit merges; usually 0. */
  rowsCut: number;
  /** Rows of the row dimension before any were merged into "Other". */
  rowCount: number;
  dims: Record<DimensionId, string>;
  /** Null when the range has no previous period ("all"). */
  compare: AnalysisCompare | null;
  /** Absent without a baseline, for a percentile, a ratio without data in one of the periods, or every row asked for. */
  causes?: AnalysisCauses;
  /** Absent with a time axis, every row asked for, or where it would take the data past its size limit. */
  trend?: AnalysisTrend;
  cell?: AnalysisCell;
}

/* ------------------------------ Requests ------------------------------ */

/** A place in a session's conversation where the words searched were said, keys masked. */
export interface SessionPassage {
  before: string;
  /** The words found; "" when masking changed them, the passage then all in `before`. */
  match: string;
  after: string;
  /** The subagent that said it, or was told it; absent for the session's main agent. */
  agent?: string;
}

/**
 * A session of the list. The figures are the ledger's: of its requests in the range, or of all it had when it has none
 * there or in a search. One that never went through the gateway has the tokens and cost of its transcript
 * (`estimated`), and null for what only the ledger knows.
 */
export interface SessionRow {
  id: string;
  /** "" when magpie gives none or conversation content is off. */
  title: string;
  /** "" for an estimated one. */
  keyId: string;
  keyName: string;
  agent: string;
  topModel: string;
  modelsCount: number;
  calls: number | null;
  cost: number;
  avgCost: number | null;
  tokens: number;
  maxContext: number | null;
  hitRate: number | null;
  errors: number | null;
  overheadShare: number | null;
  first: string;
  /** Its last activity, through the gateway or not, and magpie's date of it. */
  last: string;
  lastMs: number;
  day: string;
  durationMs: number;
  /** Project folder as magpie's trace names it, the last two names of its path; "" when unknown. */
  folder: string;
  /** Tokens and cost are magpie's estimate from the transcript, at list prices. */
  estimated?: true;
  /** Its last activity was before the picked range, which only the list by recent activity goes past. */
  earlier?: true;
  /** The sessions it launched, which the list leaves to it, and what they came to in the same time. */
  launched?: { n: number; cost: number };
  /** For a search whose words were said in it. */
  passage?: SessionPassage;
}

/**
 * A question of the user's in any session, and what the requests made for it in the range came to, as SessionQuestions
 * puts them under it.
 */
export interface QuestionRow {
  session: string;
  /** Its place among the session's questions (SessionQuestion.at). */
  at: number;
  /** When it was asked; `earlier` when that was before the range, whose requests alone are in the figures. */
  t: string;
  earlier?: true;
  /** Its first words. */
  text: string;
  /** Its session's title, agent and folder, as SessionRow has them. */
  title: string;
  agent: string;
  folder: string;
  topModel: string;
  modelsCount: number;
  calls: number;
  cost: number;
  maxContext: number;
  hitRate: number | null;
  /** From the question to the end of the last of the requests. */
  ms: number;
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
  /** The model that answered, where it was another than `model`. */
  served?: string;
  provider: string;
  account: string;
  /** The account's id, which the page names it by (shared/accountNames.ts); "" without an account. */
  accountId: string;
  agent: string;
  in: number;
  out: number;
  cr: number;
  cw: number;
  reasoning: number;
  cost: number;
  /** Set when magpie knew no price for the request's tokens, so its cost of 0 is unknown rather than free. */
  unpriced?: true;
  ms: number;
  ttft: number;
  stop: string;
  session: string;
  /** For one that names no session, the id its conversation is listed under. */
  talk?: string;
  /** Its session's title, as SessionRow has it. */
  title: string;
  /** Tries made at the request when more than one; 0 otherwise. */
  tries: number;
  /** Share of the upstream body taken by system prompt and tools, 0..1. */
  overhead: number | null;
  /** The error, keys masked, up to RECORD_MESSAGE_CHARS; a list line shows its first MESSAGE_CHARS. */
  message: string;
  /** What its prompt was made of, for a request magpie's trace still has. */
  prompt?: LivePrompt;
}

/** An account of magpie's trace: its own name, and its id, which the page names it by (shared/accountNames.ts). */
interface LiveAccount {
  account: string;
  accountId: string;
}

interface LivePick extends LiveAccount {
  used: number | null;
  pace: number | null;
  window: string;
  renews: string | null;
}

interface LiveSkip extends LiveAccount {
  used: number | null;
  pace: number | null;
  held: boolean;
  heldBy: string;
}

interface LivePromptPart {
  kind: string;
  tokens: number;
  topItems: { name: string; tokens: number }[];
}

export interface LivePrompt {
  tokens: number;
  window: number;
  turns: number;
  parts: LivePromptPart[];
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
  /** Its session's title, as SessionRow has it. */
  title?: string;
  estTok: number;
  error: string;
  tries: number;
  picked: LivePick | null;
  skipped: LiveSkip[];
  prompt: LivePrompt | null;
}

interface RequestsBase {
  /** magpie's list of sessions is an earlier one, the next being on its way (PageState.partial). */
  older?: true;
  search: string;
  kpi: Stat;
  totalRecords: number;
  /** Sessions with requests in the range. */
  sessionCount: number;
  /** Sessions of the range that pass the filters, whatever the search, without those folded away as brief. */
  sessionTotal: number;
  /** How many of the `pages` the rows are of: those from the first on. */
  page: number;
  pages: number;
  shownTotal: number;
  /** Requests still running according to magpie's trace. */
  liveCount: number;
  /** Whether what was asked in a session of the range can be read here, for the list of questions. */
  asks: boolean;
}

/** How many sessions magpie's index of what was said holds, the newest first; `total` is 0 while it finds them. */
export interface IndexProgress {
  done: number;
  total: number;
}

export interface SessionsData extends RequestsBase {
  mode: "sessions";
  sort: SessionColumn;
  desc: boolean;
  noSessionCalls: number;
  noSessionCost: number;
  sessions: SessionRow[];
  /** The sessions with a request under way, by id, which their figures count once it has ended. */
  live: Record<string, SessionLive>;
  /** The range's sessions of a request or two, which the list has only when `shown`. */
  brief?: { n: number; cost: number; shown: boolean };
  /** Which of them launched others is still being looked for; the view is then asked for again (PageState.partial). */
  looking?: boolean;
  /** Why the sessions have no titles, and those without requests in the ledger are missing unless it is "off". */
  why?: NoTextReason;
  /**
   * For a search: whether what was said was searched too, whether more sessions have the words than magpie gives at
   * once, and, while magpie indexes what was said, how far it is; the view is then asked for again (PageState.partial).
   */
  said?: { searched: boolean; more: boolean; indexing?: IndexProgress };
}

export interface QuestionsData extends RequestsBase {
  mode: "questions";
  sort: QuestionColumn;
  desc: boolean;
  questions: QuestionRow[];
  /** The fewest questions that came to half of the range's cost, with their share of it; null where that is most. */
  top: { n: number; share: number } | null;
  /** Cost of the range's requests that belong to no question found. */
  otherCost: number;
  /** Why there are no questions: conversations are hidden, or magpie's list of sessions could not be read. */
  why?: NoTextReason;
}

export interface RecordsData extends RequestsBase {
  mode: "records";
  sort: RecordColumn;
  desc: boolean;
  noSessionCalls: number;
  noSessionCost: number;
  records: RecordRow[];
  /** These are the newest of a range that goes on, which the page reads again every few seconds. */
  live: boolean;
  /** With `live`, the requests under way, the newest first. */
  running: LiveRoute[];
}

export type RequestsData = SessionsData | QuestionsData | RecordsData;

/* ------------------------------ Accounts ------------------------------ */

export type AccountState = "active" | "disabled" | "removed" | "";

interface AccountResets {
  count: number;
  /** Expiry of the soonest reset credit. */
  until: string | null;
}

export interface AccountQuota {
  /**
   * Headline window for summaries of the account (the AI's packet, the CSV): the most used one that stops
   * the account when used up (not aside, unlimited or text only), with its burn curve when history is available.
   */
  quota: QuotaPace | null;
  /** Every window, in magpie's order. */
  windows: QuotaPace[];
  /** subscription, plan or balance; empty without a quota entry. */
  kind: string;
  plan: string;
  balance: string;
  /** Empty when magpie's account list is unavailable, the quota has no user or the account is a remote magpie's. */
  state: AccountState;
  alias: string;
  pin: string;
  cooldownUntil: string | null;
  /** Remote magpie the account belongs to; empty for this computer's own. */
  remote: string;
  /** When the quota was read; `stale` when magpie returned a kept reading instead of a new one. */
  readAt: string | null;
  stale: boolean;
  /** End of the plan's paid time; `renew` is "auto", "off" or empty. */
  until: string | null;
  renew: string;
  resets: AccountResets | null;
}

export interface AccountKeyShare {
  id: string;
  name: string;
  cost: number;
  calls: number;
  share: number;
}

/**
 * List-price value of the current cycle of the account's cycle window, from ledger cost since the window's start or its
 * last refill.
 * The cycle window is the stopping window with the longest cycle, so it does not change as use shifts.
 */
export interface CycleValue {
  /** Name of the cycle window; `pastCycles` are its cycles too. */
  window: string;
  start: string;
  /** Used % the window began at, when `start` is a refill before the reset that left some. */
  from?: number;
  cost: number;
  /** Points of the used share that rose while this magpie served the account nothing (see QuotaRise). */
  outside: number;
  /** Value of one percent: cost over the points used here, once there are 5; else null. */
  perPoint: number | null;
  /** `perPoint`, or that of the latest finished cycle which has one, as this one is too young for its own. */
  reckonedBy: number | null;
  /** Value of the share left now, by `reckonedBy`. */
  left: number | null;
  /** The share expected to be left at the reset if the pace so far holds, in percent; null for a cycle just begun. */
  spare: number | null;
}

type PastCycleValue = QuotaCycle &
  Pick<CycleValue, "cost" | "outside" | "perPoint"> & {
    /** The reset that ended it early: one magpie recorded using, or the vendor's of several accounts at once. */
    by?: ResetWhy | "vendor";
  };

export interface LimitHits {
  /**
   * Separate episodes in the last 7 days: 429/529 or rate-limit failures, and readings at 0% left of a
   * window that stops the account.
   */
  count: number;
  last: string | null;
}

/** An open needs-you item (FailuresData.now) of an account or a gateway key, as its row on Accounts names it. */
export interface RowAttention {
  cause: CauseId;
  /** The cause in a word or two, in the page's language. */
  short: string;
  since: string;
  ongoing: boolean;
}

export type AccountRow = AccountQuota &
  Stat & {
    id: string;
    provider: string;
    providerName: string;
    account: string;
    /** Served through the provider's API key rather than a signed-in account. */
    keyServed: boolean;
    /** Filters that select this account's requests on the other views. */
    drill: { account?: string; provider?: string };
    /** Cost in the previous period under the same filters; null when the range has none. */
    prevCost: number | null;
    recentErrors: number;
    recentCalls: number;
    recentErr: string;
    byKey: AccountKeyShare[];
    moreKeys: number;
    byAgent: AccountKeyShare[];
    byModel: AccountKeyShare[];
    /** Latest request in the ledger, or magpie's last-served time when the ledger has none. */
    lastUsed: string | null;
    limitHits: LimitHits;
    cycle: CycleValue | null;
    pastCycles: PastCycleValue[];
    /** The worst open needs-you item of the account; null without one. */
    attention: RowAttention | null;
  };

export type KeyLimitForecast = GatewayKeyLimitView & {
  /**
   * Cost per hour over the cycle so far (at least an hour of it), or over the last 24 hours when the
   * cycle's start is unknown (`fromCycle` false).
   */
  costPerHour: number;
  /** Tokens per hour over the cycle so far; null when the cycle's start is unknown. */
  tokensPerHour: number | null;
  fromCycle: boolean;
  /** When the cost limit runs out at `costPerHour`, if that is before the reset. */
  runsOutAt: string | null;
  /** When the token limit runs out at `tokensPerHour`, if that is before the reset. */
  tokensRunOutAt: string | null;
};

export type AccountKeyRow = Omit<GatewayKeyView, "limits"> & {
  limits: KeyLimitForecast[];
  periodCost: number;
  periodCalls: number;
  /** Cost per hour over the last 24 hours. */
  burnPerHour: number;
  /** The worst open needs-you item of the key; null without one. */
  attention: RowAttention | null;
};

export interface IdleKey {
  id: string;
  name: string;
  masked: string;
  off: boolean;
  last: string | null;
  /** Latest local rejection, only when it is newer than the latest call. */
  lastRejected: string | null;
}

/**
 * Whether a provider's accounts fit their load: one fewer would do, none is to spare, they are too few, the only one is
 * enough or lets most of its quota lapse, or an account has no finished cycle to tell by.
 */
export type PoolVerdict = "fewer" | "tight" | "short" | "enough" | "ample" | "unknown";

/** A provider's enabled accounts since they were those they are now. Amounts are list price a day. */
export interface ProviderPool {
  provider: string;
  name: string;
  accounts: number;
  /** Those which finished a cycle in these days, whose amounts these are. */
  known: number;
  used: number;
  /** Quota that lapsed unused at a reset. */
  left: number;
  /** What the least used account used, and what the others let lapse. */
  least: number;
  room: number;
  /** Hours all of them were used up at once. */
  outHours: number;
  /** The days looked back on: 30, or fewer since an account joined or was last used before it left. */
  days: number;
  /** Those days are enough for a verdict. */
  settled: boolean;
  verdict: PoolVerdict;
}

/** How a provider answered the tries sent to it in the last 7 days, whatever the page's range. */
export interface ProviderHealth {
  provider: string;
  name: string;
  tries: number;
  ok: number;
  /** The median time to the first token of those it answered, ms; null when none tells it. */
  ttft: number | null;
  /** When it last answered, ms; 0 when it did not. */
  lastOk: number;
  /** The latest tries, oldest first: when, and 1 for one it answered. */
  recent: [t: number, ok: 0 | 1][];
}

export interface AccountsData {
  accounts: AccountRow[];
  /** Why magpie's quotas could not be read; "" when they were. */
  quotaError: string;
  /** By provider, whatever the page's range; none under a filter other than the provider. */
  pools: ProviderPool[];
  health: ProviderHealth[];
  keys: AccountKeyRow[] | null;
  keysError: string;
  hasAdmin: boolean;
  idle: IdleKey[];
}

/* ------------------------------ Failures ------------------------------ */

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

/**
 * Something the reader has to act on: an account that a provider refuses or that keeps failing, or a gateway key that
 * keeps blocking a model. Worked out from the last days of the ledger whatever the page's range and filters.
 */
export interface Attention {
  /** `${cause}|${scope.kind}|${scope.id}|${model}`, the same across polls. */
  id: string;
  cause: CauseId;
  scope: { kind: "account" | "key"; id: string; name: string; provider: string };
  /** The requested model of a key's item; "" for an account's. */
  model: string;
  first: string;
  last: string;
  /** Requests that ended failed or blocked, and failed tries magpie handed on to another account. */
  failed: number;
  rescued: number;
  /** Seen within the last hour and not closed. */
  ongoing: boolean;
  /** For `failing`: the length of the failed run. */
  streak: number;
  /** The newest message. */
  message: string;
  /** An address in the message where the account's owner can appeal; "" without one. */
  appeal: string;
  closed: "" | "recovered" | "off" | "removed" | "quiet";
  closedAt: string | null;
  /** What the AI made of it, when the automatic review is on and has read it. */
  ai?: Judgement;
  /** The reader had marked it resolved, and it failed again since. */
  again?: true;
}

export interface NowData {
  /** When the items were worked out. */
  at: string;
  open: Attention[];
  resolved: Attention[];
  /** Open ones the reader marked resolved, which `open` leaves out. */
  marked?: Attention[];
  /** Messages of the range the AI judged the reader has to act on, with their cause. */
  told?: (CauseMessage & { cause: CauseId })[];
}

/** One error message of a cause, as its panel lists it. */
export interface CauseMessage {
  /** The log's `msg` filter: cause, status, provider and the message's wording without its numbers. */
  id: string;
  message: string;
  provider: string;
  status: number;
  count: number;
  rescued: number;
  last: string;
  /** What the AI made of it lately, when the automatic review is on. */
  ai?: Judgement;
}

/** The failures of one cause in the range under the filters. */
export interface CauseGroup {
  cause: CauseId;
  advice: Advice;
  /** Open needs-you items of this cause, and the open failing accounts (`failing`) whose failed tries it holds. */
  openItems: number;
  /** Ids of the open "Account keeps failing" items whose failed tries since the item began are of this cause. */
  failing: string[];
  /** Requests that ended failed, were blocked by magpie or were cancelled by their caller. */
  failed: number;
  blocked: number;
  canceled: number;
  /** Failed tries magpie handed on to another account. */
  rescued: number;
  last: string;
  /** Per health.trend bucket: requests and tries. */
  series: number[];
  /** The most frequent messages, at most 5. */
  messages: CauseMessage[];
  messageTotal: number;
  accounts: TopTally;
  keys: TopTally;
  models: TopTally;
}

export interface FailuresHealth {
  requests: number;
  /** Requests that ended failed; `failureRate` is them over `requests`, as on Usage and Accounts. */
  failed: number;
  failureRate: number | null;
  blocked: number;
  /** Requests that took more than one try and were answered. */
  retriedOk: number;
  canceled: number;
  /** Requests that another model answered than the one sent, as magpie tells. */
  answeredByOther: number;
  /** The previous period, when it had requests. */
  prev: { label: string; failureRate: number | null } | null;
  bucket: Bucket;
  trend: { time: string; failed: number; blocked: number }[];
}

export interface FailuresData {
  /** What needs the reader now, whatever the range and filters. */
  now: NowData;
  health: FailuresHealth;
  /** Every cause in the range, in the page's order. */
  causes: CauseGroup[];
  /** The log's cause filter (URL `cause`), or "". */
  cause: CauseId | "";
  /** The log narrowed to one message (URL `msg`, a CauseMessage id), or "". */
  msg: string;
  /** Whether the log is unfolded (`records=1`); while it is folded `events` holds only the newest few. */
  records: boolean;
  events: EventRow[];
  shownTotal: number;
  page: number;
  pages: number;
}

/* ------------------------------ AI assistant ------------------------------ */

export interface AiViewData {
  models: string[];
  /** The models whose listing says they read images (Magpie.imageModels). */
  imageModels: string[];
  /** What the listing says of each model, by id. */
  facts: Record<string, AiModelFacts>;
  modelsError: string;
  model: string;
  canWrite: boolean;
  remote: boolean;
  quickPrompts: readonly AiQuickPrompt[];
  activeThread: AiThreadView | null;
  threads: AiThreadSummary[];
  packetText: string;
}

/* ------------------------------ By view ------------------------------ */

export interface ViewDataMap {
  usage: UsageData;
  analysis: AnalysisData;
  requests: RequestsData;
  accounts: AccountsData;
  anomalies: FailuresData;
  checks: ChecksAnswer;
  ai: AiViewData;
  overview: HubData;
}

export type ViewData = ViewDataMap[ViewId];
