// Data the hub (Overview) sends the page: how everything is now and where to look, at summary depth. The service
// builds it in src/server/views/hub.ts; src/shared/needs.ts ranks and words the needs-you items, and the AI snapshot
// (src/shared/viewport.ts) reads it too. Times are local stamps of magpie's clock, as every view sends them.
import type { CauseId } from "./causes.ts";
import type { Judgement, ReviewState } from "./review.ts";
import type { Stat } from "./types.ts";
import type { AnalysisCauses, Bucket, MonthProjection, PaceStatus } from "./views.ts";

/**
 * Whether a panel's magpie data is in: read ("ok"); still being read after the hub stopped waiting for it, so the
 * page asks again shortly ("loading"); unreadable with nothing kept, `error` saying why ("unavailable"); or readable
 * only with an admin key ("noAdmin"). Panels of the ledger alone are always in.
 */
export type PanelLoad = "ok" | "loading" | "unavailable" | "noAdmin";

/** Who a needs-you item or an event is about. */
export interface HubScope {
  kind: "account" | "key" | "thread" | "model" | "provider";
  /**
   * An account's id (the account dimension's, which Accounts' `row=a:` takes), a gateway key's id (`row=k:`), an AI
   * thread's id (`thread=`), a model's id (the `model` filter) or a provider's name.
   */
  id: string;
  /**
   * An account's own name, which the page shows by its alias (shared/accountNames.ts accountName with `beside`);
   * a key's name; a thread's title; a model's id.
   */
  name: string;
  /** An account's provider as shown ("Claude Code"); "" for the others. */
  provider: string;
}

export type NeedKind =
  /** A Failures item (FailuresData.now.open). */
  | "cause"
  /** An account's stopping window used up before its reset. */
  | "usedUp"
  /** An account's stopping window forecast to run out within 24 hours and before its reset. */
  | "runsOut"
  /** 3 or more failed tries in the last hour, without a Failures item. */
  | "failedTries"
  /** An account cooling down. */
  | "cooling"
  /** An account's stopping window 80% or more used. */
  | "nearLimit"
  /** A gateway key's limit used up. */
  | "keySpent"
  /** A gateway key's limit forecast to run out within 24 hours and before its reset. */
  | "keyRunsOut"
  /** A gateway key's limit 80% or more used. */
  | "keyNear"
  /** An account whose newest model checks say that it answers with another model (`like`). */
  | "otherModel"
  /** An AI thread with action cards waiting for the reader's decision. */
  | "aiCards"
  /** One wording of the last day's failures (`failures`), once the AI judged it to be a problem. */
  | "errors"
  /** An event of the last day (`event`), once the AI judged it to be a problem. */
  | "event";

/** The failures behind an item. */
export interface NeedFailures {
  /** The newest message, its status, and the failures log's `msg` filter. */
  message: string;
  status?: number;
  msg?: string;
  /** Requests that ended failed or blocked, and failed tries magpie handed on to another account. */
  failed: number;
  rescued: number;
  /** A few of those it hit. */
  accounts: { id: string; name: string }[];
  keys: { id: string; name: string }[];
  models: { id: string; name: string }[];
  /** Requests the same provider answered since the last of them. */
  answeredAfter?: number;
}

/** Something that needs the reader now, one per account, key or thread at its most urgent reason (mergeNeeds). */
export interface NeedItem {
  /** A Failures item keeps its Attention.id (Failures' `fi`); the others are `${kind}|${scope.kind}|${scope.id}`. */
  id: string;
  kind: NeedKind;
  /**
   * 1: a Failures item of a fix cause; 2: a window or key limit used up; 3: a run-out within 24 hours; 4: a Failures
   * item of a failing account, or one that answers with another model; 5: failed tries or a cooldown; 6: a window or key limit 80% used; 7: AI cards waiting.
   * An `errors` or `event` item is a 4 when the AI judged that the reader has to act, else a 6.
   */
  rank: 1 | 2 | 3 | 4 | 5 | 6 | 7;
  /**
   * "danger" for ranks 1 to 4, "warn" for the rest, for a quota that other accounts stand in for (`spare`) and for what
   * the AI judged only worth watching.
   */
  level: "danger" | "warn";
  scope: HubScope;
  /** A Failures item's cause. */
  cause?: CauseId;
  /** A key's Failures item's requested model, or those an account does not answer with. */
  model?: string;
  /** The models an account's answers are like (otherModel). */
  like?: string;
  /** The quota window's name as magpie sends it, or the key limit's period ("day", "week", "month", "total"). */
  window?: string;
  /** When the item's state changes: the run-out (runsOut, keyRunsOut), the reset (usedUp, keySpent), the cooldown's end. */
  at?: string | null;
  /** The window's or key limit's next reset, when known. */
  reset?: string | null;
  /** The used share in percent (nearLimit, keyNear; usedUp and keySpent are 100 or more). */
  pct?: number;
  /** Of an account's item: how many other accounts of its provider have room to serve in its place. */
  spare?: number;
  /** Failed tries in the last hour (failedTries), or cards waiting (aiCards). */
  n?: number;
  /** A Failures item seen within the last hour and not closed. */
  ongoing: boolean;
  /** A Failures or `errors` item's first and last failure. */
  first?: string;
  last?: string;
  failures?: NeedFailures;
  event?: HubEvent;
  /** What the AI made of it, when the automatic review is on and has read it. */
  ai?: Judgement;
  /** The reader had marked it resolved, and it failed again since. */
  again?: true;
}

/** A panel's bar: an account's most used stopping window, or a gateway key's tightest limit. */
export interface PanelBar {
  /** The account's or key's id, as HubScope.id. */
  id: string;
  /** An account's own name (shown by its alias, as HubScope.name), or the key's name. */
  name: string;
  /** An account's provider as shown; "" for a key. */
  provider: string;
  /** The window's name as magpie sends it, or the limit's period. */
  window: string;
  /** Used share in percent; a used-up key limit is 100 or more. */
  used: number;
  /** A key limit's use and cap, in USD or, with `tokens`, in tokens. */
  amount?: { used: number; limit: number; tokens: boolean };
  resetsAt: string | null;
  /** When it runs out before its reset at its pace, if it does. */
  runsOutAt: string | null;
  status: PaceStatus;
}

export type HubEventKind =
  /** A Failures item opened (an account suspended, signed out or out of credit, a tool outdated, an account failing, a key's settings refusing a model). */
  | "itemOpened"
  /** A Failures item closed as its account or key worked again. */
  | "itemRecovered"
  /** A Failures item closed after 24 hours without another failure. */
  | "itemQuiet"
  /** An account's stopping window read 0% left. */
  | "quotaOut"
  /** The window read room again after running out. */
  | "quotaBack"
  /** An account's tries at a limit (429, 529 or a rate-limit message), less than 30 minutes apart. */
  | "rateLimited"
  /** A gateway key's first request blocked by its limit in a cycle. */
  | "keyLimitHit"
  /** A gateway key's limit started a new cycle after blocking requests. */
  | "keyLimitReset"
  /** A model's first request in the ledger, or those of several on one day, at the last one's time. */
  | "newModel"
  /** A model's requests that another model answered, on the last day one did. */
  | "answeredByOther"
  /** A configuration change of an AI action card that ran, or the undo of one. */
  | "aiChange";

/** Something that happened, newest first in HubData.events. */
export interface HubEvent {
  /** When it happened. */
  at: string;
  kind: HubEventKind;
  scope: HubScope;
  /** The Failures item's cause (item events). */
  cause?: CauseId;
  /** A key item's requested model. */
  model?: string;
  /** The quota window's name (quotaOut, quotaBack) or the key limit's period (keyLimitHit, keyLimitReset; "" unknown). */
  window?: string;
  /** Tries at a limit in the episode (rateLimited), or that day's requests (answeredByOther). */
  n?: number;
  /** The model that answered, and the requests' date by magpie's day (answeredByOther). */
  served?: string;
  day?: string;
  /** The models first used that day, newest first, when there are several (newModel); `scope` is the newest. */
  models?: string[];
  /** An opened item that has since closed as its account was switched off or removed from magpie's list. */
  closed?: "off" | "removed";
  /** The Failures item (item events), Failures' `fi`. */
  attentionId?: string;
  /** The card of an aiChange, in the thread of `scope`: its action id, its title, and how its run ended. */
  action?: { id: string; title: string; status: "done" | "failed"; undo: boolean };
}

export interface HubHealth {
  /**
   * Whether magpie answers: not when the ledger's last poll failed or a read the hub needed failed with nothing kept.
   * `error` says why; `since` is when the figures shown were last read (the ledger's last good poll).
   */
  magpie: { ok: boolean; error: string; since: string | null };
  /** The ledger's last good poll, ms since the epoch; 0 before the first. */
  syncedAt: number;
}

/** Right now, whatever the range. */
export interface HubNow {
  /** "loading" while magpie's trace is still being read, which `inFlight` and the accounts' cooldowns come from. */
  load: PanelLoad;
  /** Requests magpie's trace shows running, as the Live tab counts them; null while the trace is unread or when it cannot be read. */
  inFlight: number | null;
  /** Sessions with a request in the ledger in the last 10 minutes or running now. */
  activeSessions: number;
  /** Requests that ended in the last 5 minutes, per minute. */
  perMin: number;
  /** The newest request in the ledger; null without one. */
  lastAt: string | null;
}

/** The range's usage, as Usage's figures (UsageData.kpi) count it, without filters. */
export interface HubUsage {
  kpi: Pick<Stat, "cost" | "calls" | "tokens" | "hitRate" | "unpriced">;
  /** The previous period's figures; null when the range has none. */
  prev: ({ label: string } & Pick<Stat, "cost" | "calls" | "tokens" | "hitRate">) | null;
  /** This calendar month so far and projected to its end. */
  month: MonthProjection;
  bucket: Bucket;
  /** Cost and requests by hour or day across the range, as Usage's trend buckets them. */
  trend: { time: string; cost: number; calls: number }[];
}

/** What the range's cost is ranked by. */
export const SPEND_DIMS = ["model", "folder", "callerKey", "agent"] as const;
export type SpendDim = (typeof SPEND_DIMS)[number];

/** The values of a dimension the range's cost went to. */
export interface HubSpend {
  /** At most 5, the most cost first. */
  top: { id: string; name: string; cost: number }[];
  /** How many more have a cost. */
  more: number;
  /** The cost of the requests without a value, which the ranking leaves out. */
  none: number;
}

/** The accounts now, as Accounts lists them for today (account states). */
export interface HubAccounts {
  load: PanelLoad;
  /** Why the accounts are unavailable. */
  error?: string;
  /** Enabled accounts, and disabled or removed ones. */
  on: number;
  off: number;
  /** Enabled accounts cooling down. */
  cooling: number;
  /** Accounts the reader has to do something about: those of the needs-you items that ask for it (asksReader). */
  attention: number;
  /** Up to 3: each enabled account's most used stopping window, the most used first. */
  bars: PanelBar[];
  /** Up to 3 accounts with the most of the range's cost, where none has a quota and `bars` is empty. */
  top: { id: string; name: string; provider: string; cost: number }[];
}

/** The range's failures, as Failures' health counts them, without filters. */
export interface HubFailures {
  requests: number;
  failed: number;
  /** Requests blocked by magpie. */
  blocked: number;
  /** Requests answered after more than one try. */
  retriedOk: number;
  /** Requests cancelled by their caller. */
  canceled: number;
  /** Failed requests over requests; null without requests. */
  rate: number | null;
  /** The previous period's rate, when it had requests. */
  prev: { label: string; rate: number | null } | null;
  /** The fix or watch cause with the most failed and blocked requests; Failures' `fo` opens it. */
  topCause: { cause: CauseId; failed: number; blocked: number } | null;
  /** Requests another model answered than the one sent, and the pair of models with the most; null without any. */
  answeredByOther: { requests: number; model: string; served: string; most: number } | null;
}

/** The range's sessions, as Requests counts them, without filters. */
export interface HubSessions {
  count: number;
  /** At most 3, the most cost first: its id, its title and project folder ("" unknown), its agent, cost and requests. */
  top: { id: string; title: string; folder: string; agent: string; cost: number; calls: number }[];
  /** Requests without a session id, and their cost. */
  noSession: { calls: number; cost: number };
}

/** The gateway keys now. */
export interface HubKeys {
  load: PanelLoad;
  /** Why the keys are unavailable. */
  error?: string;
  total: number;
  /** Keys switched off. */
  off: number;
  /** Keys with a cost or token limit. */
  limited: number;
  /** Keys at 80% of a limit, past one, or running out within 24 hours (nearBudget). */
  near: number;
  /** Up to 3: each limited key's tightest limit, the most used first. */
  bars: PanelBar[];
}

/** What happened since the page was last open, a while ago. */
export interface HubAway {
  /** When it was last open. */
  since: string;
  requests: number;
  failed: number;
  blocked: number;
  cost: number;
  /** Recent events in that time, those not listed too. */
  events: number;
  /** Address parameters of the range since then. */
  range: Record<string, string>;
}

export interface HubData {
  health: HubHealth;
  /**
   * Every needs-you item of the Failures items, accounts and keys, ordered, at most 30. AI threads with cards waiting
   * are not among them: the page and the AI snapshot add them from the thread list (mergeNeeds).
   */
  needs: NeedItem[];
  /** What else went wrong in the last day, for the AI to judge; the service keeps them from the page. */
  incidents?: NeedItem[];
  review?: ReviewState;
  /** Whether the accounts' and keys' items are in; the Failures items always are. */
  needsLoad: PanelLoad;
  now: HubNow;
  /** Only for an hour after the page is opened again, and when something happened meanwhile. */
  away?: HubAway;
  usage: HubUsage;
  /** What moved the cost against the previous period, at most 3 causes; null where the two do not compare. */
  causes: AnalysisCauses | null;
  spend: Record<SpendDim, HubSpend>;
  accounts: HubAccounts;
  failures: HubFailures;
  sessions: HubSessions;
  keys: HubKeys;
  /** At most 8, newest first: those of the last 48 hours, and older ones of the last 7 days when fewer happened. */
  events: HubEvent[];
}

/** Whether a panel of the hub is still being read: the service's and the page's view caches keep no such answer. */
export const hubLoading = (d: HubData): boolean =>
  d.needsLoad === "loading" || d.now.load === "loading" || d.accounts.load === "loading" || d.keys.load === "loading";
