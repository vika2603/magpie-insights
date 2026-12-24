// Rules about an account's and a gateway key's state now, shared by the page and the service: whether one needs the
// reader, when it runs out, how much of its limits it has used. Accounts orders its rows by them (ui/accountsOrder.ts)
// and the hub lists what needs the reader by them (shared/needs.ts), so the two always agree.
import { type AccountNames, accountName as namedAccount } from "./accountNames.ts";
import { HOUR } from "./constants.ts";
import { t } from "./i18n.ts";
import type { AccountKeyRow, AccountRow, KeyLimitForecast, QuotaPace } from "./views.ts";

/** Errors in the last hour from which an account counts as failing. */
export const FAILING_ERRORS = 3;
/** Used share of a stopping window from which its account needs attention. */
export const NEAR_LIMIT_PCT = 80;
/**
 * A run-out at most this far ahead needs the reader. One further ahead keeps its forecast on its row, and needs the
 * reader once it comes this close.
 */
export const RUN_OUT_SOON = 24 * HOUR;

/** The fields of an account the rules read. */
export type AccountFacts = Pick<AccountRow, "state" | "cooldownUntil" | "recentErrors" | "windows" | "attention">;
/** The fields of a gateway key the rules read. */
export type KeyFacts = Pick<AccountKeyRow, "limits">;

const msOf = (iso: string | null | undefined): number | null => {
  const v = Date.parse(iso || "");
  return Number.isFinite(v) ? v : null;
};

export const isInactive = (a: Pick<AccountRow, "state">): boolean => a.state === "disabled" || a.state === "removed";
export const isCooling = (a: Pick<AccountRow, "cooldownUntil">, now: number): boolean =>
  (msOf(a.cooldownUntil) ?? 0) > now;
export const isFailing = (a: Pick<AccountRow, "recentErrors">): boolean => a.recentErrors >= FAILING_ERRORS;

/**
 * The account's name by the page's rule, which tells apart two accounts with one alias: its alias, else its account,
 * else what serves it. `beside` where its provider shows next to it, as on its row.
 */
export function accountName(
  a: Pick<AccountRow, "id" | "alias" | "account" | "keyServed">,
  names: AccountNames | null | undefined,
  beside = false,
): string {
  return namedAccount(names, a.id, ownName(a), beside);
}

/** The account's name before an alias of magpie's list: the alias its quota carries, else its account, else what serves it. */
export const ownName = (a: Pick<AccountRow, "alias" | "account" | "keyServed">): string =>
  a.alias || a.account || (a.keyServed ? t("Provider API key") : t("(default)"));

/** A window whose reset has passed since it was read: its share belongs to the cycle before. */
export function resetPassed(w: QuotaPace, now: number): boolean {
  const reset = msOf(w.resetsAt);
  return reset !== null && reset <= now;
}

/** Stopping windows read since their last reset. */
export const liveStops = (a: Pick<AccountRow, "windows">, now: number): QuotaPace[] =>
  a.windows.filter((w) => w.stops && !resetPassed(w, now));

/**
 * The used-up stopping window that resets last, whose reset frees the account: it serves again only once every
 * used-up window has reset. A window without a known reset counts as the last. Null while none is used up.
 */
export function blockingWindow(a: Pick<AccountRow, "windows">, now: number): QuotaPace | null {
  let last: QuotaPace | null = null;
  for (const w of liveStops(a, now)) {
    if (w.used < 100) continue;
    if (!last || (msOf(w.resetsAt) ?? Infinity) > (msOf(last.resetsAt) ?? Infinity)) last = w;
  }
  return last;
}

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
export function runOutWindow(a: Pick<AccountRow, "windows">, now: number): QuotaPace | null {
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
export function runOutAt(a: Pick<AccountRow, "windows">, now: number): number | null {
  const w = runOutWindow(a, now);
  return w ? windowRunOut(w, now) : null;
}

/** Whether a run-out at `at` is within RUN_OUT_SOON of now. */
export const runsOutSoon = (at: number | null, now: number): boolean => at !== null && at - now <= RUN_OUT_SOON;

/** The highest used share of the account's stopping windows read since their reset; 0 without one. */
export const topUsed = (a: Pick<AccountRow, "windows">, now: number): number =>
  Math.max(0, ...liveStops(a, now).map((w) => w.used));

/** The most used of the account's stopping windows read since their reset. */
export function topWindow(a: Pick<AccountRow, "windows">, now: number): QuotaPace | null {
  let top: QuotaPace | null = null;
  for (const w of liveStops(a, now)) if (!top || w.used > top.used) top = w;
  return top;
}

/**
 * Whether an enabled account needs attention: Failures lists it as needing the reader (`attention`), it is cooling
 * down or failing, or a window that stops it runs out within RUN_OUT_SOON and before its reset, or has 80% or more
 * used.
 */
export function needsAttention(a: AccountFacts, now: number): boolean {
  if (isInactive(a)) return false;
  return (
    Boolean(a.attention) ||
    isCooling(a, now) ||
    isFailing(a) ||
    runsOutSoon(runOutAt(a, now), now) ||
    topUsed(a, now) >= NEAR_LIMIT_PCT
  );
}

export type Risk = "danger" | "warn" | "ok" | "off";

/** The status dot's colour: the account's worst state. A run-out is danger once it is near, and a warning before. */
export function riskOf(a: AccountFacts, now: number): Risk {
  if (isInactive(a)) return "off";
  const live = liveStops(a, now);
  const out = runOutAt(a, now);
  if (a.attention || isFailing(a) || runsOutSoon(out, now) || live.some((w) => w.status === "danger")) return "danger";
  if (isCooling(a, now) || out !== null || live.some((w) => w.status === "warn" || w.used >= NEAR_LIMIT_PCT))
    return "warn";
  return "ok";
}

/**
 * Hours until `at`, rounded to the hour, or to the half day from 24 hours on, so that a forecast does not move by
 * the minute: 39 and 41 hours both read 36.
 */
export function forecastHours(at: number, now: number): number {
  const h = (at - now) / HOUR;
  return h >= 24 ? Math.round(h / 12) * 12 : Math.max(0, Math.round(h));
}

/** How long until `at`, rounded so that it does not move by the minute (forecastHours). */
export function forecastText(at: number, now: number): string {
  const h = forecastHours(at, now);
  if (h < 1) return t("under 1 h");
  return h >= 24 ? t("≈ {n} d", { n: h / 24 }) : t("≈ {n} h", { n: h });
}

/* ------------------------------ Gateway keys ------------------------------ */

export const capped = (l: KeyLimitForecast): boolean => Boolean(l.costLimit || l.tokenLimit);

/** A limit's used share in percent: of its cost cap, or of its token cap with `tokens`. */
export function limitPct(l: KeyLimitForecast, tokens = false): number {
  const cap = (tokens ? l.tokenLimit : l.costLimit) || 0;
  return cap ? Math.round(((tokens ? l.tokens : l.cost) / cap) * 1000) / 10 : 0;
}

/** A key's tightest limit, the one its row shows: the most used cap, cost or tokens. */
export function tightestLimit(k: KeyFacts): { limit: KeyLimitForecast; tokens: boolean; pct: number } | null {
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

/** The key's limit forecast to run out first before its reset, cost or tokens, with when. */
export function keyRunOut(k: KeyFacts): { limit: KeyLimitForecast; tokens: boolean; at: number } | null {
  let first: { limit: KeyLimitForecast; tokens: boolean; at: number } | null = null;
  for (const l of k.limits) {
    for (const tokens of [false, true]) {
      const at = msOf(tokens ? l.tokensRunOutAt : l.runsOutAt);
      if (at !== null && (!first || at < first.at)) first = { limit: l, tokens, at };
    }
  }
  return first;
}

/** When the key's first limit runs out before its reset, cost or tokens. */
export const keyRunOutAt = (k: KeyFacts): number | null => keyRunOut(k)?.at ?? null;

/** A key at 80% or more of a limit, past one, or forecast to run out within RUN_OUT_SOON and before its reset. */
export function nearBudget(k: KeyFacts, now: number): boolean {
  const tight = tightestLimit(k);
  return Boolean(tight && (tight.pct >= NEAR_LIMIT_PCT || runsOutSoon(keyRunOutAt(k), now)));
}
