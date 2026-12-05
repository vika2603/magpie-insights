// Grouping, order and status of the accounts view's rows, worked out in the page from the fields the service
// sends, by the rules the page shares with the service (shared/accountState.ts). Cost never decides the order, and a
// refresh keeps the order the rows were shown in.
import {
  blockingWindow,
  capped,
  isCooling,
  isFailing,
  isInactive,
  keyRunOutAt,
  accountName as namedAccount,
  needsAttention,
  runOutAt,
  tightestLimit,
  topUsed,
} from "../shared/accountState";
import type { AccountKeyRow, AccountRow, IdleKey, QuotaPace } from "../shared/views";
import { pageNames } from "./accountNames";

export const ACCOUNT_SORTS = ["urgent", "reset", "name"] as const;
export type AccountSort = (typeof ACCOUNT_SORTS)[number];
export const KEY_TABS = ["limited", "unlimited", "idle"] as const;
export type KeyTab = (typeof KEY_TABS)[number];

const msOf = (iso: string | null | undefined): number | null => {
  const v = Date.parse(iso || "");
  return Number.isFinite(v) ? v : null;
};

const byName = (a: string, b: string): number => a.localeCompare(b, undefined, { sensitivity: "base" });

/** Soonest first; unknown times last. */
const bySoonest = (a: number | null, b: number | null): number => (a ?? Infinity) - (b ?? Infinity) || 0;

/**
 * The account's name by the page's rule (shared/accountState.ts) with the names of the page state on screen.
 * `beside` where its provider shows next to it, as on its row.
 */
export const accountName = (a: AccountRow, beside = false): string => namedAccount(a, pageNames(), beside);

const nameKey = (a: AccountRow): string => `${accountName(a, true)}\u0001${a.providerName}\u0001${a.id}`;

/**
 * Tags for accounts whose rows would read the same, by name, provider and plan, such as two upstream keys of one
 * name: the shortest end of each one's id, from four characters on, that no other account of its group ends with.
 * Accounts whose rows read otherwise have none.
 */
export function twinTags(list: readonly AccountRow[]): Map<string, string> {
  const groups = new Map<string, AccountRow[]>();
  for (const a of list) {
    const k = `${accountName(a, true)}\u0001${a.providerName}\u0001${a.plan}`.toLowerCase();
    groups.set(k, [...(groups.get(k) || []), a]);
  }
  const out = new Map<string, string>();
  for (const twins of groups.values()) {
    if (twins.length < 2) continue;
    const ids = twins.map((a) => a.id.toLowerCase());
    twins.forEach(({ id }, i) => {
      let n = Math.min(4, id.length);
      while (n < id.length && ids.some((o, j) => j !== i && o.endsWith(ids[i].slice(-n)))) n++;
      out.set(id, n < id.length ? `…${id.slice(-n)}` : id);
    });
  }
  return out;
}

/** The row's two window slots: the first two windows that stop the account, in magpie's order. */
export const slotWindows = (a: AccountRow): QuotaPace[] => a.windows.filter((w) => w.stops).slice(0, 2);

/**
 * When the account's row says it resets: for a used-up account, when it serves again (blockingWindow, as the hub
 * says); otherwise the next reset of a window that stops it.
 */
export function nextReset(a: AccountRow, now: number): number | null {
  const blocked = blockingWindow(a, now);
  if (blocked) return msOf(blocked.resetsAt);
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

/* ------------------------------ Gateway keys ------------------------------ */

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

/** The key tab whose rows in `layout` (orderKeys) list key `id`; null when none does. */
export function keyTabOf(layout: Layout, id: string): KeyTab | null {
  const tab = layout.find(([, ids]) => ids.includes(id))?.[0];
  return KEY_TABS.find((x) => x === tab) ?? null;
}
