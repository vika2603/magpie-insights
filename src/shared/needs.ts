// What needs the reader now, as one list: Failures' open items, accounts and gateway keys that need attention by the
// rules Accounts orders its rows by (accountState.ts), and AI threads with cards waiting. One item per account, key or
// thread, at its most urgent reason. The service merges the first three for the hub (views/hub.ts); the page and the
// AI snapshot add the threads they hold (threadNeeds).
import {
  blockingWindow,
  isCooling,
  isFailing,
  isInactive,
  keyRunOut,
  NEAR_LIMIT_PCT,
  ownName,
  runOutWindow,
  runsOutSoon,
  tightestLimit,
  topUsed,
  topWindow,
  windowRunOut,
} from "./accountState.ts";
import type { UnfitAccount } from "./fingerprint.ts";
import type { HubScope, NeedItem, NeedKind } from "./hub.ts";
import type { AiThreadSummary } from "./types.ts";
import type { AccountKeyRow, AccountRow, Attention } from "./views.ts";

/** The fields of an account the needs read: an Accounts row's, or an account state's. */
export type NeedAccount = Pick<
  AccountRow,
  | "id"
  | "provider"
  | "providerName"
  | "account"
  | "alias"
  | "keyServed"
  | "state"
  | "cooldownUntil"
  | "recentErrors"
  | "windows"
  | "attention"
>;
export type NeedKey = Pick<AccountKeyRow, "id" | "name" | "limits" | "attention">;
export type NeedThread = Pick<AiThreadSummary, "id" | "title" | "pending">;

export interface NeedsInput {
  /** Failures' open items, worst first (FailuresData.now.open). */
  open: readonly Attention[];
  /** The accounts listed now; null while magpie's quotas are being read. */
  accounts: readonly NeedAccount[] | null;
  /** The gateway keys with their limit forecasts; null without them. */
  keys: readonly NeedKey[] | null;
  threads?: readonly NeedThread[];
  now: number;
}

const msOf = (iso: string | null | undefined): number | null => {
  const v = Date.parse(iso || "");
  return Number.isFinite(v) ? v : null;
};

const accountScope = (a: NeedAccount): HubScope => ({
  kind: "account",
  id: a.id,
  name: ownName(a),
  provider: a.providerName,
});

const keyScope = (k: NeedKey): HubScope => ({ kind: "key", id: k.id, name: k.name, provider: "" });

const item = (kind: NeedKind, rank: NeedItem["rank"], scope: HubScope, more: Partial<NeedItem> = {}): NeedItem => ({
  id: `${kind}|${scope.kind}|${scope.id}`,
  kind,
  rank,
  level: rank <= 4 ? "danger" : "warn",
  scope,
  ongoing: false,
  ...more,
});

/** magpie gives an account no new conversations from this share of a window on. */
const ROOM_PCT = 90;

/** Whether an account can take over requests of another of its provider. */
const hasRoom = (a: NeedAccount, now: number): boolean =>
  !isInactive(a) && !a.attention && !isCooling(a, now) && !isFailing(a) && topUsed(a, now) < ROOM_PCT;

/**
 * The reasons an account needs the reader, most urgent first; none for a disabled or removed one. `spare` others of its
 * provider have room: a quota used up or soon to be asks nothing of the reader then.
 */
function accountReasons(a: NeedAccount, spare: number, now: number): NeedItem[] {
  if (isInactive(a)) return [];
  const scope = accountScope(a);
  const out: NeedItem[] = [];
  const quota: Partial<NeedItem> = spare ? { level: "warn", spare } : {};
  const blocked = blockingWindow(a, now);
  if (blocked) {
    const { name, resetsAt, used } = blocked;
    out.push(item("usedUp", 2, scope, { window: name, at: resetsAt, reset: resetsAt, pct: used, ...quota }));
  }
  const w = runOutWindow(a, now);
  const at = w ? windowRunOut(w, now) : null;
  if (w && runsOutSoon(at, now))
    out.push(item("runsOut", 3, scope, { window: w.name, at: w.etaAt, reset: w.resetsAt, pct: w.used, ...quota }));
  if (isFailing(a) && !a.attention) out.push(item("failedTries", 5, scope, { n: a.recentErrors, ...quota }));
  if (isCooling(a, now)) out.push(item("cooling", 5, scope, { at: a.cooldownUntil, ...quota }));
  const top = topWindow(a, now);
  if (top && top.used >= NEAR_LIMIT_PCT)
    out.push(item("nearLimit", 6, scope, { window: top.name, pct: top.used, reset: top.resetsAt, ...quota }));
  return out;
}

/** The reasons a gateway key needs the reader, most urgent first. */
function keyReasons(k: NeedKey, now: number): NeedItem[] {
  const scope = keyScope(k);
  const out: NeedItem[] = [];
  const tight = tightestLimit(k);
  const spent = k.limits.find((l) => l.spent);
  if (spent || (tight && tight.pct >= 100)) {
    const l = spent ?? tight?.limit;
    out.push(item("keySpent", 2, scope, { window: l?.period, at: l?.reset, reset: l?.reset, pct: tight?.pct }));
  }
  const runOut = keyRunOut(k);
  if (runOut && runsOutSoon(runOut.at, now)) {
    const l = runOut.limit;
    out.push(
      item("keyRunsOut", 3, scope, {
        window: l.period,
        at: runOut.tokens ? l.tokensRunOutAt : l.runsOutAt,
        reset: l.reset,
      }),
    );
  }
  if (tight && tight.pct >= NEAR_LIMIT_PCT)
    out.push(item("keyNear", 6, scope, { window: tight.limit.period, pct: tight.pct, reset: tight.limit.reset }));
  return out;
}

/** A Failures item: rank 4 for an account that keeps failing, 1 for the causes the reader fixes. */
function causeItem(a: Attention): NeedItem {
  return {
    id: a.id,
    kind: "cause",
    rank: a.cause === "failing" ? 4 : 1,
    level: "danger",
    scope: { kind: a.scope.kind, id: a.scope.id, name: a.scope.name, provider: a.scope.provider },
    cause: a.cause,
    ...(a.model ? { model: a.model } : {}),
    ongoing: a.ongoing,
    first: a.first,
    last: a.last,
    failures: { message: a.message, failed: a.failed, rescued: a.rescued, accounts: [], keys: [], models: [] },
  };
}

/** The accounts that model checks say answer with other models than those asked for. */
export const unfitNeeds = (accounts: readonly UnfitAccount[]): NeedItem[] =>
  accounts.map(({ id, name, provider, models, like, at }) =>
    item(
      "otherModel",
      4,
      { kind: "account", id, name, provider },
      { model: models.join(", "), like: like.join(", "), last: at },
    ),
  );

/** AI threads with cards waiting for the reader, in the order given (newest first in AiStore.list). */
export function threadNeeds(threads: readonly NeedThread[] | undefined): NeedItem[] {
  return (threads || [])
    .filter((x) => x.pending > 0)
    .map((x) => item("aiCards", 7, { kind: "thread", id: x.id, name: x.title, provider: "" }, { n: x.pending }));
}

/** Soonest first; unknown times last. */
const bySoonest = (a: NeedItem, b: NeedItem): number => (msOf(a.at) ?? Infinity) - (msOf(b.at) ?? Infinity) || 0;

/**
 * The order within a rank: Failures items as Failures lists them (worst cause, ongoing, latest), used-up windows by
 * their reset and run-outs by when, failed tries by their count then cooldowns by their end, the most used limits
 * first, threads as given.
 */
function withinRank(a: NeedItem, b: NeedItem): number {
  switch (a.rank) {
    case 2:
    case 3:
      return bySoonest(a, b);
    case 5:
      return Number(a.kind === "cooling") - Number(b.kind === "cooling") || (b.n ?? 0) - (a.n ?? 0) || bySoonest(a, b);
    case 6:
      return (b.pct ?? 0) - (a.pct ?? 0);
    default:
      return 0;
  }
}

/**
 * Every item that needs the reader now, those that ask something of them first (asksReader), then by rank and within it
 * (withinRank), one per account, key or thread at its most urgent reason. Accounts with a reason are those Accounts groups as needing attention (needsAttention), and
 * keys those it marks near their budget (nearBudget), plus those with an open Failures item.
 */
export function mergeNeeds({ open, accounts, keys, threads, now }: NeedsInput): NeedItem[] {
  const all: NeedItem[] = open.map(causeItem);
  for (const a of accounts || []) {
    const spare = (accounts || []).filter((x) => x.id !== a.id && x.provider === a.provider && hasRoom(x, now)).length;
    all.push(...accountReasons(a, spare, now));
  }
  for (const k of keys || []) all.push(...keyReasons(k, now));
  all.push(...threadNeeds(threads));
  const best = new Map<string, NeedItem>();
  for (const x of all) {
    const scope = `${x.scope.kind}|${x.scope.id}`;
    const had = best.get(scope);
    if (!had || x.rank < had.rank) best.set(scope, x);
  }
  // A stable sort keeps the order of equal items as given: Failures' own order, then accounts', keys', threads'.
  return [...best.values()].sort(
    (a, b) => Number(asksReader(b)) - Number(asksReader(a)) || a.rank - b.rank || withinRank(a, b),
  );
}

/** Whether an item asks the reader to do something; the others are only worth knowing. */
export const asksReader = (x: NeedItem): boolean => x.level === "danger" || x.kind === "aiCards";
