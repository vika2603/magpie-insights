// Grouping, order and status of the accounts view's rows, worked out in the page from the fields the service
// sends. Cost never decides the order, and a refresh keeps the order the rows were shown in.
import { HOUR } from "../shared/constants";
import { t } from "../shared/i18n";
import type { AccountKeyRow, AccountRow, IdleKey, KeyLimitForecast, QuotaPace } from "../shared/views";
import { accountLabel } from "./accountNames";

export const ACCOUNT_SORTS = ["urgent", "reset", "name"] as const;
export type AccountSort = (typeof ACCOUNT_SORTS)[number];
export const KEY_TABS = ["limited", "unlimited", "idle"] as const;
export type KeyTab = (typeof KEY_TABS)[number];

/** Errors in the last hour from which an account counts as failing. */
export const FAILING_ERRORS = 3;
/** Used share of a stopping window from which its account needs attention. */
export const NEAR_LIMIT_PCT = 80;

const msOf = (iso: string | null | undefined): number | null => {
  const v = Date.parse(iso || "");
  return Number.isFinite(v) ? v : null;
};

const byName = (a: string, b: string): number => a.localeCompare(b, undefined, { sensitivity: "base" });

/** Soonest first; unknown times last. */
const bySoonest = (a: number | null, b: number | null): number => (a ?? Infinity) - (b ?? Infinity) || 0;

export const isInactive = (a: AccountRow): boolean => a.state === "disabled" || a.state === "removed";
export const isCooling = (a: AccountRow, now: number): boolean => (msOf(a.cooldownUntil) ?? 0) > now;
export const isFailing = (a: AccountRow): boolean => a.recentErrors >= FAILING_ERRORS;

/**
 * The account's name by the page's rule (ui/accountNames.ts), which tells apart two accounts with one alias: its alias,
 * else its account, else what serves it. `beside` where its provider shows next to it, as on its row.
 */
export function accountName(a: AccountRow, beside = false): string {
  return accountLabel(a.id, a.alias || a.account || (a.keyServed ? t("Provider API key") : t("(default)")), beside);
}

const nameKey = (a: AccountRow): string => `${accountName(a, true)}\u0001${a.providerName}\u0001${a.id}`;

/** A window whose reset has passed since it was read: its share belongs to the cycle before. */
export function resetPassed(w: QuotaPace, now: number): boolean {
  const reset = msOf(w.resetsAt);
  return reset !== null && reset <= now;
}

/** The row's two window slots: the first two windows that stop the account, in magpie's order. */
export const slotWindows = (a: AccountRow): QuotaPace[] => a.windows.filter((w) => w.stops).slice(0, 2);

/** Stopping windows read since their last reset. */
const liveStops = (a: AccountRow, now: number): QuotaPace[] => a.windows.filter((w) => w.stops && !resetPassed(w, now));

/**
 * When a window's forecast says it runs out, while the forecast stands: until it lapses (`etaUntil`), the window
 * having stopped rising, and while it is not used up. A time that has passed meanwhile is now.
 */
export function windowRunOut(w: QuotaPace, now: number): number | null {
  const at = msOf(w.etaAt);
  if (at === null || w.used >= 100 || now >= (msOf(w.etaUntil) ?? Infinity)) return null;
  return Math.max(at, now);
}

/** The stopping window forecast to run out first before its reset. */
export function runOutWindow(a: AccountRow, now: number): QuotaPace | null {
  let first: QuotaPace | null = null;
  let firstAt = Infinity;
  for (const w of liveStops(a, now)) {
    const at = windowRunOut(w, now);
    if (at !== null && at < firstAt) {
      first = w;
      firstAt = at;
    }
  }
  return first;
}

/** When the account is forecast to run out: the soonest run-out of a stopping window before its reset. */
export function runOutAt(a: AccountRow, now: number): number | null {
  const w = runOutWindow(a, now);
  return w ? windowRunOut(w, now) : null;
}

/** The next reset of a window that stops the account. */
export function nextReset(a: AccountRow, now: number): number | null {
  let soonest: number | null = null;
  for (const w of a.windows) {
    const at = w.stops ? msOf(w.resetsAt) : null;
    if (at !== null && at > now && (soonest === null || at < soonest)) soonest = at;
  }
  return soonest;
}

/**
 * The first time after `now` at which a row's state changes without new data: a reset, a run-out, a forecast lapsing
 * or a cooldown end.
 */
export function nextChangeAt(list: readonly AccountRow[], now: number): number | null {
  let soonest: number | null = null;
  const consider = (at: number | null) => {
    if (at !== null && at > now && (soonest === null || at < soonest)) soonest = at;
  };
  for (const a of list) {
    consider(msOf(a.cooldownUntil));
    for (const w of a.windows) {
      consider(msOf(w.resetsAt));
      consider(msOf(w.etaAt));
      consider(msOf(w.etaUntil));
    }
  }
  return soonest;
}

const topUsed = (a: AccountRow, now: number): number => Math.max(0, ...liveStops(a, now).map((w) => w.used));

/**
 * Whether an enabled account needs attention: Failures lists it as needing the reader (`attention`), it is cooling
 * down or failing, or a window that stops it runs out before its reset or has 80% or more used.
 */
export function needsAttention(a: AccountRow, now: number): boolean {
  if (isInactive(a)) return false;
  return (
    Boolean(a.attention) ||
    isCooling(a, now) ||
    isFailing(a) ||
    runOutAt(a, now) !== null ||
    topUsed(a, now) >= NEAR_LIMIT_PCT
  );
}

export type Risk = "danger" | "warn" | "ok" | "off";

/** The status dot's colour: the account's worst state. */
export function riskOf(a: AccountRow, now: number): Risk {
  if (isInactive(a)) return "off";
  const live = liveStops(a, now);
  if (a.attention || isFailing(a) || runOutAt(a, now) !== null || live.some((w) => w.status === "danger"))
    return "danger";
  if (isCooling(a, now) || live.some((w) => w.status === "warn" || w.used >= NEAR_LIMIT_PCT)) return "warn";
  return "ok";
}

export type AccountBadge = "disabled" | "removed" | "attention" | "cooling" | "failing" | "hits" | "stale" | null;

/** The one thing wrong with an account that its row names, the most serious first. */
export function badgeOf(a: AccountRow, now: number): AccountBadge {
  if (a.state === "disabled") return "disabled";
  if (a.state === "removed") return "removed";
  if (a.attention) return "attention";
  if (isCooling(a, now)) return "cooling";
  if (isFailing(a)) return "failing";
  if (a.limitHits.count > 0) return "hits";
  if (a.stale) return "stale";
  return null;
}

/** A list's groups in the order they are shown, each with its row ids in order. */
export type Layout = [group: string, ids: string[]][];

/**
 * The accounts' layout for a sort. By urgency: those needing attention (named by Failures, cooling down or failing
 * first, then the soonest run-out, then the highest use), then the others by their next reset. By reset or name:
 * every enabled account in one group. Disabled and removed accounts come last, by name.
 */
export function orderAccounts(list: readonly AccountRow[], sort: AccountSort, now: number): Layout {
  const ids = (rows: AccountRow[]) => rows.map((a) => a.id);
  const name = (a: AccountRow, b: AccountRow) => byName(nameKey(a), nameKey(b));
  const resetOrder = (a: AccountRow, b: AccountRow) => bySoonest(nextReset(a, now), nextReset(b, now)) || name(a, b);
  const on = list.filter((a) => !isInactive(a));
  const off = list.filter(isInactive).sort(name);
  if (sort !== "urgent")
    return [
      ["all", ids(on.sort(sort === "reset" ? resetOrder : name))],
      ["off", ids(off)],
    ];
  const pressing = (a: AccountRow) => (a.attention || isCooling(a, now) || isFailing(a) ? 0 : 1);
  const urgent = on
    .filter((a) => needsAttention(a, now))
    .sort(
      (a, b) =>
        pressing(a) - pressing(b) ||
        bySoonest(runOutAt(a, now), runOutAt(b, now)) ||
        topUsed(b, now) - topUsed(a, now) ||
        name(a, b),
    );
  const normal = on.filter((a) => !needsAttention(a, now)).sort(resetOrder);
  return [
    ["urgent", ids(urgent)],
    ["normal", ids(normal)],
    ["off", ids(off)],
  ];
}

/** Groups that rank rows. The others, such as "off" and the key tabs, say what a row is, which new data may change. */
const RANKED = new Set(["urgent", "normal", "all"]);

/**
 * `fresh` in the order of `prev`, the layout shown before a refresh: rows still listed keep their group and place
 * while they move only between ranked groups, other rows join the end of their fresh group, and rows gone drop out.
 */
export function keepOrder(prev: Layout, fresh: Layout): Layout {
  const groupOf = new Map<string, string>();
  for (const [group, ids] of fresh) for (const id of ids) groupOf.set(id, group);
  const stays = (id: string, group: string): boolean => {
    const next = groupOf.get(id);
    return next === group || (next !== undefined && RANKED.has(next) && RANKED.has(group));
  };
  const placed = new Set<string>();
  const out: Layout = prev.map(([group, ids]) => {
    const kept = ids.filter((id) => stays(id, group) && !placed.has(id));
    for (const id of kept) placed.add(id);
    return [group, kept];
  });
  for (const [group, ids] of fresh) {
    let target = out.find(([g]) => g === group);
    if (!target) {
      target = [group, []];
      out.push(target);
    }
    for (const id of ids) if (!placed.has(id)) target[1].push(id);
  }
  return out;
}

/**
 * Hours until `at`, rounded to the hour, or to the half day from 24 hours on, so that a forecast does not move by
 * the minute: 39 and 41 hours both read 36.
 */
export function forecastHours(at: number, now: number): number {
  const h = (at - now) / HOUR;
  return h >= 24 ? Math.round(h / 12) * 12 : Math.max(0, Math.round(h));
}

/* ------------------------------ Gateway keys ------------------------------ */

export const capped = (l: KeyLimitForecast): boolean => Boolean(l.costLimit || l.tokenLimit);

/** A limit's used share in percent: of its cost cap, or of its token cap with `tokens`. */
export function limitPct(l: KeyLimitForecast, tokens = false): number {
  const cap = (tokens ? l.tokenLimit : l.costLimit) || 0;
  return cap ? Math.round(((tokens ? l.tokens : l.cost) / cap) * 1000) / 10 : 0;
}

/** A key's tightest limit, the one its row shows: the most used cap, cost or tokens. */
export function tightestLimit(k: AccountKeyRow): { limit: KeyLimitForecast; tokens: boolean; pct: number } | null {
  let best: { limit: KeyLimitForecast; tokens: boolean; pct: number } | null = null;
  for (const l of k.limits) {
    for (const tokens of [false, true]) {
      if (!(tokens ? l.tokenLimit : l.costLimit)) continue;
      const pct = l.spent ? Math.max(100, limitPct(l, tokens)) : limitPct(l, tokens);
      if (!best || pct > best.pct) best = { limit: l, tokens, pct };
    }
  }
  return best;
}

/** When the key's first limit runs out before its reset, cost or tokens. */
export function keyRunOutAt(k: AccountKeyRow): number | null {
  let soonest: number | null = null;
  for (const l of k.limits) {
    for (const at of [msOf(l.runsOutAt), msOf(l.tokensRunOutAt)]) {
      if (at !== null && (soonest === null || at < soonest)) soonest = at;
    }
  }
  return soonest;
}

/** A key at 80% or more of a limit, past one, or forecast to run out before its reset. */
export function nearBudget(k: AccountKeyRow): boolean {
  const tight = tightestLimit(k);
  return Boolean(tight && (tight.pct >= NEAR_LIMIT_PCT || keyRunOutAt(k) !== null));
}

/**
 * The key tabs' rows: keys with a limit by the soonest run-out, then the most used limit; keys without one, and
 * keys without requests in the range, by name. A key without requests is listed only under its own tab.
 */
export function orderKeys(keys: readonly AccountKeyRow[], idle: readonly IdleKey[]): Layout {
  const idleIds = new Set(idle.map((k) => k.id));
  const active = keys.filter((k) => !idleIds.has(k.id));
  const named = <T extends { name: string; id: string }>(list: T[]) =>
    list.sort((a, b) => byName(a.name, b.name) || byName(a.id, b.id)).map((k) => k.id);
  const limited = active
    .filter((k) => k.limits.some(capped))
    .sort(
      (a, b) =>
        bySoonest(keyRunOutAt(a), keyRunOutAt(b)) ||
        (tightestLimit(b)?.pct ?? 0) - (tightestLimit(a)?.pct ?? 0) ||
        byName(a.name, b.name),
    )
    .map((k) => k.id);
  return [
    ["limited", limited],
    ["unlimited", named(active.filter((k) => !k.limits.some(capped)))],
    ["idle", named([...idle])],
  ];
}
