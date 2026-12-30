// The state of each upstream account and gateway key now, whatever a page's range and filters: its quota windows paced
// against their history with run-out forecasts, its state, alias and cooldown, its failed tries in the last hour, its
// limit hits, the value of its quota cycles and its needs-you item. Accounts adds its range's figures to them
// (accounts.ts) and the hub lists what needs the reader from them (hub.ts), so both read one reckoning, worked out once
// per data version (accountStates).
import { isInactive } from "../../shared/accountState.ts";
import { DAY, HOUR } from "../../shared/constants.ts";
import { currentLang } from "../../shared/i18n.ts";
import type { Stat, TimeWindow } from "../../shared/types.ts";
import { CostSum, costInto } from "../cost.ts";
import type { LedgerReader, RowTable } from "../ledger.ts";
import type {
  AccountRecord,
  QuotaEntry,
  QuotaHistoryEntry,
  QuotaHistoryPoint,
  QuotaWindow,
  TraceResponse,
} from "../magpie.ts";
import { DIMENSIONS, group, isFailed, isRequest, isUsage, keyServed, select, windowOf } from "../stats.ts";
import type { DayClock } from "../util.ts";
import { activeCooldowns, localStamp } from "../util.ts";
import { attentionByScope, attentionSpan, needsYou } from "./attention.ts";
import {
  type AccountIndex,
  accountKey,
  accountState,
  cleanMessage,
  cyclePoints,
  headWindow,
  indexAccounts,
  mergeQuotas,
  pace,
  quotaBurn,
  quotaCourse,
  roundPct,
  stoppingWindows,
} from "./common.ts";
import { poolsOf } from "./pools.ts";
import type {
  AccountKeyRow,
  AccountQuota,
  AccountRow,
  CycleValue,
  GatewayKeyLimitView,
  GatewayKeysResult,
  KeyLimitForecast,
  LimitHits,
  NowData,
  ProviderPool,
  QuotaCycle,
  QuotaPace,
  QuotaRefill,
  QuotaRise,
  ResetWhy,
  RowAttention,
} from "./types.ts";

const MAX_PAST_CYCLES = 6;
/** Limit hits closer together than this are one episode. */
export const HIT_GAP = 30 * 60000;
/** How far back the course of a window longer than a day goes; a shorter one's goes back a day. */
const COURSE_BACK = 7 * DAY;
/** Below this used share, cost ÷ used is too coarse to tell what a percent is worth. */
const VALUE_FLOOR = 5;
/** The share of a cycle that has to pass before its pace says what is left at the reset. */
const PACE_FLOOR = 0.05;
/** How long after a request ends its use may still show in a later reading of the window. */
const RISE_LAG = 10 * 60000;
/** How far back limit hits are counted. */
const HITS_BACK = 7 * DAY;

/** A quota window paced against its history, with the cycles before it. */
interface PacedWindow {
  p: QuotaPace;
  past: QuotaCycle[];
  /** Its last refill within the current cycle. */
  refill: QuotaRefill | null;
  rises: QuotaRise[];
  /** Whether its readings show use; null without a reading. */
  inUse: boolean | null;
  /** Until when it counts as in use; null without a rise. */
  inUseUntil: string | null;
}

/** A reset magpie used ended the cycle that was read as over this close to it. */
const RESET_LAG = 10 * 60_000;
const RESET_WHYS: readonly string[] = ["hand", "week", "expiring"] satisfies ResetWhy[];

/** How the reset that ended `c` early came to be used, by magpie's record of the account's. */
function resetUseOf(c: QuotaCycle, qt: QuotaEntry | undefined): { by?: ResetWhy } {
  if (!c.early) return {};
  const end = Date.parse(c.end);
  const why = qt?.resetsUsed?.find((r) => Math.abs(Date.parse(r.at || "") - end) <= RESET_LAG)?.why;
  return why && RESET_WHYS.includes(why) ? { by: why as ResetWhy } : {};
}

/** This many accounts of one provider that reset early within SHARED_SPAN were reset by the vendor. */
const SHARED_RESETS = 3;
const SHARED_SPAN = HOUR;

function markVendorResets(accounts: readonly Pick<AccountRow, "id" | "provider" | "pastCycles">[]): void {
  const byProvider = new Map<string, { id: string; end: number; cycle: AccountRow["pastCycles"][number] }[]>();
  for (const { id, provider, pastCycles } of accounts) {
    const ends = byProvider.get(provider) ?? [];
    byProvider.set(provider, ends);
    for (const cycle of pastCycles)
      if (cycle.early && (!cycle.by || cycle.by === "vendor")) ends.push({ id, end: Date.parse(cycle.end), cycle });
  }
  for (const ends of byProvider.values()) {
    for (const x of ends) {
      const together = new Set(ends.filter((y) => Math.abs(y.end - x.end) <= SHARED_SPAN).map((y) => y.id));
      if (together.size >= SHARED_RESETS) x.cycle.by = "vendor";
    }
  }
}

const limitText = (err: string): boolean => /rate.?limit|usage limit|quota exceeded/i.test(err);

/** Whether a usage row shows its account at a limit; a try handed on still hit it. */
export function isLimitHit(tb: RowTable, i: number): boolean {
  const status = tb.status[i];
  return status === 429 || status === 529 || tb.err.derived(limitText, i);
}

/** An account's use as its ledger rows tell it, keyed by usageKeyOf(). */
interface Usage {
  last: number;
  /** Requests and failed tries in the last hour, and the newest failure's message. */
  calls: number;
  errors: number;
  err: string;
  /** Times of its tries at a limit in the last 7 days, oldest first. */
  hits: number[];
}

/** The last times of lastBy() over every row; kept on the ledger between builds (Ledger.memos). */
interface LastTimes {
  tb: RowTable;
  version: number;
  last: Map<string, number>;
}

/**
 * The time of each key's (`keyOf`'s) last row that passes `include`, kept in Ledger.memos under
 * `name`. Only the rows of the hours changed since the last build are read again; a key last seen
 * there whose rows there are gone is looked up further back. A rollup entry ends at its last row,
 * which may come after items that follow it. The map is the memo's own, changed by later calls.
 */
export function lastBy(
  ledger: LedgerReader,
  name: string,
  keyOf: (i: number) => string,
  include: (tb: RowTable, i: number) => boolean,
): ReadonlyMap<string, number> {
  // Entries are read whole, by when they end, so no rolled-up day is put back.
  const tb = ledger.rowsFor([]);
  const memo = ledger.memos.get(name) as LastTimes | undefined;
  const from = memo?.tb === tb ? ledger.changedFrom(memo.version) : Number.NEGATIVE_INFINITY;
  if (memo && from === Number.POSITIVE_INFINITY) return memo.last;
  const last = memo && from > Number.NEGATIVE_INFINITY ? memo.last : new Map<string, number>();
  const stale: string[] = [];
  for (const [k, t] of last) if (t >= from) stale.push(k);
  for (const k of stale) last.delete(k);
  const lo = tb.lowerBound(from);
  for (let i = lo; i < tb.n; i++) {
    if (!include(tb, i)) continue;
    const k = keyOf(i);
    const t = tb.tEnd(i);
    if (k && !((last.get(k) ?? -1) > t)) last.set(k, t);
  }
  // Going back, a key's last time is found once no earlier item can end later.
  const missing = new Set(stale.filter((k) => !last.has(k)));
  const reach = tb.rollups.maxSpan;
  const found = new Map<string, number>();
  for (let i = lo - 1; i >= 0 && (missing.size || found.size); i--) {
    for (const [k, t] of found) {
      if (tb.t[i] + reach >= t) continue;
      found.delete(k);
      last.set(k, t);
    }
    if (!include(tb, i)) continue;
    const k = keyOf(i);
    if (missing.delete(k)) found.set(k, tb.tEnd(i));
    else if (found.has(k)) found.set(k, Math.max(found.get(k) as number, tb.tEnd(i)));
  }
  for (const [k, t] of found) last.set(k, t);
  ledger.memos.set(name, { tb, version: ledger.version, last });
  return last;
}

/** Separate episodes among hit times (in any order): hits within HIT_GAP of the previous one continue it. */
function episodes(times: number[], clock: DayClock): LimitHits {
  const sorted = times.toSorted((a, b) => a - b);
  let count = 0;
  for (let i = 0; i < sorted.length; i++) if (i === 0 || sorted[i] - sorted[i - 1] > HIT_GAP) count++;
  return { count, last: sorted.length ? localStamp(sorted[sorted.length - 1], clock) : null };
}

/** Times a window's readings reached 0% left after having some left, since `since`. */
function exhaustedAt(points: QuotaHistoryPoint[], since: number): number[] {
  const out: number[] = [];
  let prevLeft = Number.POSITIVE_INFINITY;
  for (const p of cyclePoints(points)) {
    if (p.left <= 0 && prevLeft > 0 && p.at >= since) out.push(p.at);
    prevLeft = p.left;
  }
  return out;
}

/**
 * How long a window's name says its cycle is ("5 hours", "7 days", "Week", "Monthly"…); 0 for a name that says none,
 * such as "Credits". magpie sends no length of its own.
 */
function nominalLength(name: string): number {
  const n = /(\d+)\s*(hour|day)s?\b/i.exec(name);
  if (n) return Number(n[1]) * (n[2].toLowerCase() === "hour" ? HOUR : DAY);
  if (/\bmonth(ly)?\b/i.test(name)) return 30 * DAY;
  if (/\bweek(ly)?\b/i.test(name)) return 7 * DAY;
  if (/\b(day|daily)\b/i.test(name)) return DAY;
  return 0;
}

const startKnown = ({ p }: PacedWindow): boolean => Number.isFinite(Date.parse(p.start || ""));

/**
 * Length of a window's cycle: from its start to its reset, else its longest finished cycle's, else its nominal one. A
 * refill may move the start of a running cycle, which is then no shorter than the window's name says.
 */
function cycleLength({ p, past }: PacedWindow): number {
  const start = Date.parse(p.start || "");
  const reset = Date.parse(p.resetsAt || "");
  if (reset > start) return Math.max(reset - start, nominalLength(p.name));
  return Math.max(0, ...past.map((c) => Date.parse(c.end) - Date.parse(c.start))) || nominalLength(p.name);
}

/**
 * The window an account's cycle value and past cycles follow: of the stopping windows whose current start is known,
 * else of them all, the one with the longest cycle, the first in magpie's order on a tie. A known start gives the
 * account a cycle value, and lengths that do not count the time left keep the choice as use shifts between windows
 * and as a reset nears.
 */
function cycleWindow(paced: readonly PacedWindow[]): PacedWindow | null {
  const stops = stoppingWindows(paced, (y) => y.p);
  const pool = stops.some(startKnown) ? stops.filter(startKnown) : stops;
  let best: PacedWindow | null = null;
  let bestLength = -1;
  for (const x of pool) {
    const length = cycleLength(x);
    if (length > bestLength) {
      best = x;
      bestLength = length;
    }
  }
  return best;
}

/**
 * Holds the fill-up forecasts of an account's longer windows to its shortest own window, which shows use in finer
 * steps, unless that is used up: they stand only while it is in use (see quotaBurn), and lapse when it stops being.
 */
function gateByShortWindow(paced: readonly PacedWindow[]): void {
  let short: PacedWindow | null = null;
  for (const x of paced) {
    const own = !x.p.group && !x.p.aside && !x.p.unlimited && !x.p.textOnly && cycleLength(x) > 0;
    if (own && x.inUse !== null && (!short || cycleLength(x) < cycleLength(short))) short = x;
  }
  if (!short || short.p.used >= 100) return;
  const shortLength = cycleLength(short);
  const shortUntil = Date.parse(short.inUseUntil || "");
  for (const x of paced) {
    if (!x.p.etaAt || cycleLength(x) <= shortLength) continue;
    if (!short.inUse) {
      x.p.etaAt = null;
      x.p.etaBasis = null;
      x.p.etaUntil = null;
    } else if (shortUntil < Date.parse(x.p.etaUntil || "")) x.p.etaUntil = short.inUseUntil;
  }
}

/**
 * A window's history line. magpie keeps one line per window name, so of an account's windows that share a name, only
 * the one whose reset is nearest the reset the line's latest reading names takes it.
 */
function historyOf(w: QuotaWindow, windows: readonly QuotaWindow[], points: QuotaHistoryPoint[] | undefined) {
  const twins = windows.filter((x) => x.name === w.name);
  if (!points?.length || twins.length < 2) return points;
  const lineReset = Date.parse(points[points.length - 1].resetsAt || "");
  const gap = (x: QuotaWindow) => {
    const d = Math.abs(Date.parse(x.resetsAt || "") - lineReset);
    return Number.isNaN(d) ? Number.POSITIVE_INFINITY : d;
  };
  return twins.reduce((a, b) => (gap(b) < gap(a) ? b : a)) === w ? points : undefined;
}

/** A cycle younger than this is paced over this long, so one call at its start does not read as a burst. */
const MIN_PACE_SPAN = HOUR;

/** When `left` runs out at `perHour`, if that is before `reset`. */
function runsOut(
  left: number,
  perHour: number | null,
  reset: number | null,
  now: number,
  clock: DayClock,
): string | null {
  if (!perHour || perHour <= 0 || left <= 0) return null;
  const at = now + (left / perHour) * HOUR;
  return reset !== null && at >= reset ? null : localStamp(at, clock);
}

/**
 * A key limit's forecast at the pace of its own cycle so far: magpie's count for the limit (its models,
 * its reset) over the time since the cycle began. Without a start, cost falls back to `lastDayCost`.
 */
function limitForecast(l: GatewayKeyLimitView, lastDayCost: number, now: number, clock: DayClock): KeyLimitForecast {
  const start = Date.parse(l.start || "");
  const fromCycle = Number.isFinite(start) && start > 0 && start <= now;
  const hours = fromCycle ? Math.max(now - start, MIN_PACE_SPAN) / HOUR : 0;
  const costPerHour = fromCycle ? l.cost / hours : lastDayCost / 24;
  const tokensPerHour = fromCycle ? l.tokens / hours : null;
  // A reset not after now is one magpie does not know (an account window not read yet).
  const resetMs = Date.parse(l.reset || "");
  const reset = Number.isFinite(resetMs) && resetMs > now ? resetMs : null;
  return {
    ...l,
    costPerHour,
    tokensPerHour,
    fromCycle,
    runsOutAt: l.costLimit && !l.spent ? runsOut(l.costLimit - l.cost, costPerHour, reset, now, clock) : null,
    tokensRunOutAt:
      l.tokenLimit && !l.spent ? runsOut(l.tokenLimit - l.tokens, tokensPerHour, reset, now, clock) : null,
  };
}

/** The magpie answers the states are worked out from; a view reads them before it reads the ledger. */
interface AccountReads {
  /** magpie's quota list (`quotas.data`); an empty one without an answer. */
  quotas: readonly QuotaEntry[];
  /** magpie's account list; null when it is unavailable. */
  accList: readonly AccountRecord[] | null;
  history: readonly QuotaHistoryEntry[];
  trace: TraceResponse | null;
}

/** An empty quota list that keeps one identity, so the states' memo holds while magpie sends none. */
export const NO_QUOTAS: readonly QuotaEntry[] = Object.freeze([]);
export const NO_HISTORY: readonly QuotaHistoryEntry[] = Object.freeze([]);

/** The part of an Accounts row that does not depend on the range or the filters. */
export type AccountNow = Omit<AccountRow, keyof Stat | "prevCost" | "byKey" | "moreKeys" | "byAgent" | "byModel">;

/** An account as the states list it: its row's now-half, and what the hub's events read of it. */
export interface AccountState extends AccountNow {
  /** accountKey() of its quota and history; for traffic served by an upstream key it differs from `usageKey`. */
  quotaKey: string;
  /** The key of its ledger rows (usageKeyOf). */
  usageKey: string;
  /** Times of its tries at a limit in the last 7 days (429, 529 or a rate-limit message), oldest first. */
  hitTimes: readonly number[];
  /** Names of its windows that stop it when used up, whose history lines tell when it ran out. */
  stops: ReadonlySet<string>;
}

/** The now-half of an account worked out from its quota and its rows, before it is named. */
interface AccountParts {
  quota: AccountQuota;
  usage: Pick<AccountRow, "recentErrors" | "recentCalls" | "recentErr" | "lastUsed" | "limitHits">;
  cycle: CycleValue | null;
  pastCycles: AccountRow["pastCycles"];
  hitTimes: readonly number[];
  stops: ReadonlySet<string>;
}

/** A quota's account as the states know it from magpie's lists, before its rows are read. */
interface QuotaOfAccount {
  quota: AccountQuota;
  /** The window the cycle value follows, with its latest finished cycles. */
  cycle: PacedWindow | null;
  /** Names of the windows that stop the account when used up, the headline's candidates. */
  stops: Set<string>;
}

/** What identifies the ledger rows of an account: a row's accountKey(), or the account id of a row served by a key. */
type UsageKeyOf = (i: number) => string;

/** Parts whose cycle values are still to be summed, with their usage key and the window their cycle follows. */
type Fresh = [AccountParts, string, PacedWindow | null][];

/** A cycle's part of the ledger, with the rises of its window and the first of them not over yet. */
interface CycleSpan {
  start: number;
  end: number;
  cost: CostSum;
  rises: (QuotaRise & { served: boolean })[];
  next: number;
}

/** What a cycle's points were worth, by the cost here and the points `used` here. */
function worthOf(span: CycleSpan, used: number): Pick<CycleValue, "cost" | "outside" | "perPoint"> {
  const cost = span.cost.value();
  const outside = Math.min(used, roundPct(span.rises.reduce((n, r) => n + (r.served ? 0 : r.by), 0)));
  return { cost, outside, perPoint: cost > 0 && used - outside >= VALUE_FLOOR ? cost / (used - outside) : null };
}

/** One build of the states, kept in Ledger.memos while the data it was worked out from stays the same. */
interface StatesMemo {
  tb: RowTable;
  version: number;
  minute: number;
  lang: string;
  quotas: readonly QuotaEntry[];
  accList: readonly AccountRecord[] | null;
  history: readonly QuotaHistoryEntry[];
  cooldowns: string;
  states: AccountStates;
}

const MEMO = "accounts.states";

/**
 * The accounts and what needs the reader at `now`, worked out once per ledger version, minute, language, magpie
 * answer (quotas, account list, history) and set of cooldowns; the trace changes every few seconds, so only its
 * cooldowns count. On a new build, rows are readied for the states' spans with `ready`, the spans of the view that
 * asked: views ready all their spans at once (see Ledger.rowsFor), so the caller readies `spans` with its own again.
 */
export function accountStates(
  ledger: LedgerReader,
  reads: AccountReads,
  now = Date.now(),
  ready: readonly TimeWindow[] = [],
): AccountStates {
  const minute = Math.floor(now / 60000);
  const lifted = activeCooldowns(reads.trace?.lifted, now);
  const cooldowns = JSON.stringify(lifted);
  const lang = currentLang();
  const tb = ledger.rowsFor([]);
  const memo = ledger.memos.get(MEMO) as StatesMemo | undefined;
  if (
    memo &&
    memo.tb === tb &&
    memo.version === ledger.version &&
    memo.minute === minute &&
    memo.lang === lang &&
    memo.quotas === reads.quotas &&
    memo.accList === reads.accList &&
    memo.history === reads.history &&
    memo.cooldowns === cooldowns
  )
    return memo.states;
  const states = new AccountStates(ledger, reads, lifted, now, ready);
  ledger.memos.set(MEMO, {
    tb,
    version: ledger.version,
    minute,
    lang,
    quotas: reads.quotas,
    accList: reads.accList,
    history: reads.history,
    cooldowns,
    states,
  });
  return states;
}

export class AccountStates {
  readonly now: number;
  readonly clock: DayClock;
  /** Spans of the ledger the states read: the last 7 days, today, and the cycles of every quota. */
  readonly spans: TimeWindow[];
  readonly needs: NowData;
  readonly listed: AccountIndex;
  readonly quotas: ReadonlyMap<string, QuotaEntry & { windows: QuotaWindow[] }>;
  /** Quota history lines by accountKey() and window name. */
  readonly history: ReadonlyMap<string, ReadonlyMap<string, QuotaHistoryPoint[]>>;
  /** The worst open needs-you item of each account and key, by its id. */
  readonly accountAttention: ReadonlyMap<string, RowAttention>;
  readonly keyAttention: ReadonlyMap<string, RowAttention>;
  /**
   * The accounts listed now, as Accounts lists them for today without filters: those with use today, those with a
   * quota, those with an open needs-you item, and the others magpie lists.
   */
  readonly accounts: AccountState[];
  /**
   * Every account with a quota, and every account with an open needs-you item named by its newest row, whether or not
   * it was used today: Accounts lists them whatever its range, beside the accounts used in it.
   */
  readonly quotaListed: AccountState[];
  readonly itemListed: AccountState[];
  /** The accounts and upstream API keys magpie lists that are in neither, whatever today's use. */
  readonly otherListed: AccountState[];
  /** Cost of each gateway key in the last 24 hours. */
  readonly lastDayCost: ReadonlyMap<string, number>;

  private readonly pastQuotas: readonly QuotaHistoryEntry[];
  private pooled: ProviderPool[] | null = null;
  private readonly lifted: Map<string, string>;
  private readonly usage = new Map<string, Usage>();
  private readonly pacings = new Map<string, { qt: QuotaEntry | undefined; paced: PacedWindow[] }>();
  private readonly parts = new Map<string, AccountParts>();

  constructor(
    ledger: LedgerReader,
    reads: AccountReads,
    cooldowns: Record<string, string>,
    now: number,
    ready: readonly TimeWindow[],
  ) {
    this.now = now;
    const clock = (this.clock = ledger.clock);
    // Trace cooldowns are keyed `provider@user`.
    this.lifted = new Map();
    for (const [k, until] of Object.entries(cooldowns)) {
      const idx = k.indexOf("@");
      if (idx > 0) this.lifted.set(accountKey(k.slice(0, idx), k.slice(idx + 1)), until);
    }
    this.quotas = mergeQuotas(reads.quotas);
    // magpie lists its upstream API keys as accounts too; a key's `id` is the fingerprint rows carry.
    this.listed = indexAccounts(reads.accList);
    const history = new Map<string, Map<string, QuotaHistoryPoint[]>>();
    for (const x of reads.history) {
      const k = accountKey(x.provider, x.user);
      const lines = history.get(k) || new Map<string, QuotaHistoryPoint[]>();
      for (const l of x.lines || []) lines.set(l.name, l.points || []);
      history.set(k, lines);
    }
    this.history = history;
    this.pastQuotas = reads.history;

    // Rows are readied once for every span the states and the asking view read, the cycle spans of each account's
    // quota among them: readying them in parts would roll up again, at each build, days an earlier part had put back.
    const today = windowOf({ range: "today" }, clock, now);
    const spans: TimeWindow[] = [
      attentionSpan(now),
      { start: now - HITS_BACK, end: now + 1 },
      { start: now - 24 * HOUR, end: now + 1 },
      { start: today.start, end: now + 1 },
    ];
    for (const [k, qt] of this.quotas) {
      const cw = cycleWindow(this.pacedOf(k, qt));
      const startMs = Date.parse(cw?.p.start || "");
      if (Number.isFinite(startMs)) spans.push({ start: startMs, end: now + 1 });
      for (const c of cw?.past.slice(-MAX_PAST_CYCLES) || []) {
        spans.push({ start: Date.parse(c.start), end: Date.parse(c.end) });
      }
    }
    this.spans = spans;
    const tb = ledger.rowsFor([...spans, ...ready]);
    this.needs = needsYou(ledger, tb, reads.accList, reads.quotas, now);
    this.accountAttention = attentionByScope(this.needs, "account");
    this.keyAttention = attentionByScope(this.needs, "key");

    // Last use over every row, failed tries in the last hour and limit hits in the last 7 days, keyed like quotas, so
    // accounts without use in a range find theirs; rows served by an API key are keyed by their account id.
    const usageKey = usageKeyOf(tb);
    for (const [k, last] of lastBy(ledger, "accounts.lastUse", usageKey, isUsage))
      this.usage.set(k, { last, calls: 0, errors: 0, err: "", hits: [] });
    lastHourInto(this.usage, tb, usageKey, now);
    for (let i = tb.lowerBound(now - HITS_BACK); i < tb.n; i++) {
      const u = isUsage(tb, i) && isLimitHit(tb, i) ? this.usage.get(usageKey(i)) : undefined;
      if (u) u.hits.push(tb.t[i]);
    }
    this.lastDayCost = lastDayCostOf(tb, now);

    // The accounts with use today, each named by a row of it.
    const todays = new Map<string, number>();
    const { idx } = select(tb, today);
    for (let k = 0; k < idx.length; k++) {
      const i = idx[k];
      const id = isUsage(tb, i) ? DIMENSIONS.account.id(tb, i) : "";
      if (id && !todays.has(id)) todays.set(id, i);
    }
    const servedPerProvider = keyServedCounts(tb, todays.values());
    const seen = new Set<string>();
    const accounts: AccountState[] = [];
    const fresh: Fresh = [];
    for (const [id, i] of todays) {
      const k = rowQuotaKey(tb, i, id, servedPerProvider);
      seen.add(k);
      accounts.push(this.rowState(tb, i, id, k, fresh));
    }
    const quotaListed: AccountState[] = [];
    for (const [k, qt] of this.quotas) {
      const state = this.quotaState(k, qt, fresh);
      quotaListed.push(state);
      if (seen.has(k)) continue;
      seen.add(k);
      accounts.push(state);
    }
    // Accounts with an open item, named by their newest row in the days the items are worked out from.
    const wanted = new Set(this.accountAttention.keys());
    const samples = new Map<string, number>();
    for (let i = tb.n - 1; i >= tb.lowerBound(attentionSpan(now).start) && samples.size < wanted.size; i--) {
      const id = isUsage(tb, i) ? DIMENSIONS.account.id(tb, i) : "";
      if (id && wanted.has(id) && !samples.has(id)) samples.set(id, i);
    }
    const itemListed: AccountState[] = [];
    for (const [id, i] of samples) {
      // Listed apart from the accounts used today, it shares no quota with another account served by a key.
      const k = rowQuotaKey(tb, i, id, null);
      const state = this.rowState(tb, i, id, k, fresh);
      itemListed.push(state);
      if (todays.has(id) || seen.has(k)) continue;
      seen.add(k);
      accounts.push(state);
    }
    const otherListed: AccountState[] = [];
    const known = new Set([...quotaListed, ...itemListed].flatMap((s) => [s.quotaKey, s.id]));
    for (const { state, quotaKey } of this.recordStates(reads.accList ?? [], fresh)) {
      if (known.has(quotaKey) || known.has(state.id)) continue;
      otherListed.push(state);
      if (todays.has(state.id) || seen.has(quotaKey)) continue;
      seen.add(quotaKey);
      accounts.push(state);
    }
    this.cycleValues(tb, fresh);
    markVendorResets(accounts);
    this.quotaListed = quotaListed;
    this.itemListed = itemListed;
    this.otherListed = otherListed;
    this.accounts = accounts;
  }

  /** An account's quota windows paced against its history; each is worked out once. */
  private pacedOf(k: string, qt: QuotaEntry | undefined): PacedWindow[] {
    const known = this.pacings.get(k);
    if (known && known.qt === qt) return known.paced;
    const { now, clock } = this;
    const lines = this.history.get(k);
    const windows = qt?.windows || [];
    const paced = windows.map((w): PacedWindow => {
      const points = w.name ? historyOf(w, windows, lines?.get(w.name)) : undefined;
      const burn =
        w.name && !w.unlimited && !w.text ? quotaBurn(points, w.resetsAt, now, clock, nominalLength(w.name)) : null;
      const p = pace(w, now, burn?.start ?? null);
      if (burn && (burn.curve.length || burn.etaAt)) {
        p.curve = burn.curve;
        // History is cached longer than the window's reading, so a window read as used up forecasts nothing.
        if (p.used < 100) {
          p.etaAt = burn.etaAt;
          p.etaBasis = burn.etaBasis;
          p.etaUntil = burn.etaUntil;
        }
      }
      return {
        p,
        past: burn?.past || [],
        refill: burn?.refill ?? null,
        rises: burn?.rises ?? [],
        inUse: burn?.inUse ?? null,
        inUseUntil: burn?.inUseUntil ?? null,
      };
    });
    gateByShortWindow(paced);
    const heads = stoppingWindows(paced, (x) => x.p);
    paced.forEach((x, i) => {
      x.p.stops = heads.includes(x);
      if (!x.p.stops || x.p.unlimited || x.p.textOnly) return;
      const length = cycleLength(x);
      const w = windows[i];
      const points = w.name ? historyOf(w, windows, lines?.get(w.name)) : undefined;
      const course = quotaCourse(points, x.p, length, now - (length > DAY ? COURSE_BACK : DAY), now);
      if (course) x.p.course = course;
    });
    this.pacings.set(k, { qt, paced });
    return paced;
  }

  private quotaOf(k: string, qt: QuotaEntry | undefined, meta: AccountRecord | undefined, mayBeRemoved: boolean) {
    const paced = this.pacedOf(k, qt);
    const heads = paced.filter((x) => x.p.stops);
    const top = headWindow(paced, (x) => x.p);
    const cw = cycleWindow(paced);
    // History lines are keyed by window name alone, so a name shared with a window that does not stop
    // the account is left out.
    const stops = new Set(heads.map((x) => x.p.name));
    for (const x of paced) if (!x.p.stops) stops.delete(x.p.name);
    const remote = qt?.from || "";
    const signedIn = !qt?.kind || qt.kind === "subscription";
    const state: AccountQuota["state"] = accountState(this.listed, meta, remote, mayBeRemoved && signedIn);
    // magpie serves no request from a disabled or removed account, so none of its windows runs out.
    const served = (p: QuotaPace): QuotaPace =>
      (state === "disabled" || state === "removed") && p.etaAt
        ? { ...p, etaAt: null, etaBasis: null, etaUntil: null }
        : p;
    // A blank label names nothing.
    const label = meta?.label?.trim() || "";
    const alias = qt?.alias?.trim() || (label && label !== meta?.user ? label : "");
    const pin = meta?.pin || (meta?.provider && meta?.id ? `${meta.provider}/${meta.id}` : "");
    const resetCount = qt?.resets ? (qt.resets.count ?? qt.resets.each?.length ?? 0) : 0;
    const quota: AccountQuota = {
      quota: top ? served(top.p) : null,
      windows: paced.map((x) => served(x.p)),
      kind: qt?.kind || "",
      plan: qt?.plan || meta?.plan || "",
      balance: qt?.balance || "",
      state,
      alias,
      pin,
      cooldownUntil: this.lifted.get(k) || null,
      remote,
      readAt: qt?.readAt || qt?.asOf || null,
      stale: Boolean(qt?.asOf),
      until: qt?.until || null,
      renew: qt?.renew || "",
      resets:
        resetCount > 0 ? { count: resetCount, until: qt?.resets?.until || qt?.resets?.each?.[0]?.until || null } : null,
    };
    const out: QuotaOfAccount = {
      quota,
      cycle: cw,
      stops,
    };
    return out;
  }

  /**
   * The now-half of an account, worked out once per quota key, usage key, list entry and whether it may read as
   * removed. `fresh` collects those whose cycle values the caller sums (cycleValues).
   */
  private partsOf(
    k: string,
    usageKey: string,
    meta: AccountRecord | undefined,
    mayBeRemoved: boolean,
    fresh: Fresh,
  ): AccountParts {
    const id = `${k}\u0002${usageKey}\u0002${mayBeRemoved ? 1 : 0}\u0002${meta ? `${meta.provider}/${meta.id}/${meta.user}` : ""}`;
    const known = this.parts.get(id);
    if (known) return known;
    const qt = this.quotas.get(k);
    const qo = this.quotaOf(k, qt, meta, mayBeRemoved);
    const u = this.usage.get(usageKey);
    const hitTimes = [...(u?.hits || [])];
    const limits = [...hitTimes];
    for (const [name, points] of this.history.get(k) || []) {
      if (qo.stops.has(name)) limits.push(...exhaustedAt(points, this.now - HITS_BACK));
    }
    const lastServedAt = qt?.lastServedAt;
    // The cycle values are made here, as the rows named by them take them now, and summed in cycleValues.
    const w = qo.cycle;
    const start = w?.refill?.at ?? w?.p.start;
    const cycle: CycleValue | null =
      w && start && Number.isFinite(Date.parse(start))
        ? {
            window: w.p.name,
            start,
            ...(w.refill?.used ? { from: w.refill.used } : {}),
            cost: 0,
            outside: 0,
            perPoint: null,
            reckonedBy: null,
            left: null,
            spare: null,
          }
        : null;
    const parts: AccountParts = {
      quota: qo.quota,
      usage: {
        recentErrors: u?.errors || 0,
        recentCalls: u?.calls || 0,
        recentErr: u?.err || "",
        lastUsed: u?.last ? localStamp(u.last, this.clock) : lastServedAt || null,
        limitHits: episodes(limits, this.clock),
      },
      cycle,
      pastCycles: (w?.past ?? []).slice(-MAX_PAST_CYCLES).map((c) => ({
        ...c,
        ...resetUseOf(c, qt),
        cost: 0,
        outside: 0,
        perPoint: null,
      })),
      hitTimes,
      stops: qo.stops,
    };
    this.parts.set(id, parts);
    fresh.push([parts, usageKey, w]);
    return parts;
  }

  /**
   * Cycle values of `fresh`: ledger cost of each account's rows inside its cycle spans, whatever the filters, and the
   * rises of its window while it had none, in one pass. The spans are among `spans`, which the caller readied.
   */
  private cycleValues(tb: RowTable, fresh: Fresh): void {
    const byKey = new Map<string, CycleSpan[]>();
    const finishers: (() => void)[] = [];
    const now = this.now;
    let from = Number.POSITIVE_INFINITY;
    for (const [parts, key, w] of fresh) {
      if (!w) continue;
      const spans = byKey.get(key) ?? [];
      byKey.set(key, spans);
      const spanOf = (start: number, end: number): CycleSpan => {
        const rises = w.rises.filter((r) => r.to > start && r.to <= end).map((r) => ({ ...r, served: false }));
        const span: CycleSpan = { start, end, cost: new CostSum(), rises, next: 0 };
        spans.push(span);
        from = Math.min(from, start);
        return span;
      };
      for (const pc of parts.pastCycles) {
        const span = spanOf(Date.parse(pc.start), Date.parse(pc.end));
        finishers.push(() => Object.assign(pc, worthOf(span, pc.peak - (pc.from ?? 0))));
      }
      const { cycle } = parts;
      if (!cycle) continue;
      const since = Date.parse(cycle.start);
      const span = spanOf(since, now + 1);
      finishers.push(() => {
        const { p, refill } = w;
        // A refill may leave some of the window used, which the cost since then did not buy.
        const kept = refill?.used ?? 0;
        const used = Math.max(0, p.used - kept);
        Object.assign(cycle, worthOf(span, used));
        cycle.reckonedBy = cycle.perPoint ?? parts.pastCycles.findLast((c) => c.perPoint !== null)?.perPoint ?? null;
        if (cycle.reckonedBy !== null) cycle.left = Math.max(0, 100 - p.used) * cycle.reckonedBy;
        const elapsed = refill ? (now - since) / (Date.parse(p.resetsAt || "") - since) : p.elapsed;
        if (elapsed !== null && elapsed >= PACE_FLOOR)
          cycle.spare = Math.max(0, 100 - kept - used / Math.min(1, elapsed));
      });
    }
    if (byKey.size) {
      const usageKey = usageKeyOf(tb);
      for (let i = tb.lowerBound(from); i < tb.n && tb.t[i] < now + 1; i++) {
        if (!isUsage(tb, i)) continue;
        const t = tb.t[i];
        for (const s of byKey.get(usageKey(i)) ?? []) {
          if (t >= s.end) continue;
          if (t >= s.start) costInto(s.cost, tb, i);
          // Rows come by when they began, so a rise over before this one began is over for the rest too.
          while (s.next < s.rises.length && s.rises[s.next].to <= t) s.next++;
          const until = Math.max(tb.tEnd(i), t + tb.ms[i]) + RISE_LAG;
          for (let k = s.next; k < s.rises.length && s.rises[k].from <= until; k++) s.rises[k].served = true;
        }
      }
    }
    for (const f of finishers) f();
  }

  /** The state of an account named by its row i, keyed by `k` for its quota (rowQuotaKey). */
  private rowState(tb: RowTable, i: number, id: string, k: string, fresh: Fresh): AccountState {
    const provider = tb.provider.at(i);
    const served = keyServed(tb, i);
    const qt = this.quotas.get(k);
    const meta = served ? this.listed.byKey.get(accountKey(provider, tb.upKey.at(i))) : this.listed.byUser.get(k);
    const usageKey = served ? usageKeyOf(tb)(i) : k;
    const parts = this.partsOf(k, usageKey, meta, !served, fresh);
    const name = DIMENSIONS.account.name(tb, i);
    return this.named(parts, {
      id,
      provider,
      providerName: tb.providerName.at(i) || qt?.name || provider,
      account: name,
      keyServed: served,
      drill: { account: id },
      quotaKey: k,
      usageKey,
      aliasUnless: name,
    });
  }

  private quotaState(k: string, qt: QuotaEntry, fresh: Fresh): AccountState {
    const id = `${qt.provider}/${qt.user || ""}`;
    const parts = this.partsOf(k, k, this.listed.byUser.get(k), Boolean(qt.user), fresh);
    return this.named(parts, {
      id,
      provider: qt.provider,
      providerName: qt.name || qt.provider,
      account: qt.user || "",
      keyServed: false,
      drill: qt.user ? { account: id } : { provider: qt.provider },
      quotaKey: k,
      usageKey: k,
      aliasUnless: "",
    });
  }

  /** The accounts and upstream API keys of magpie's list, each with the key of the quota it would have. */
  private *recordStates(
    list: readonly AccountRecord[],
    fresh: Fresh,
  ): Generator<{ state: AccountState; quotaKey: string }> {
    const keysOf = new Map<string, number>();
    for (const r of list) if (r.kind === "key") keysOf.set(r.provider ?? "", (keysOf.get(r.provider ?? "") ?? 0) + 1);
    for (const r of list) {
      const provider = r.provider ?? "";
      const served = r.kind === "key";
      const own = served ? r.id : r.user || r.label;
      if (!provider || !own) continue;
      const id = `${provider}/${own}`;
      const plain = accountKey(provider, served ? "" : own);
      // As rowQuotaKey: a provider's userless quota is that of its only key.
      const quotaKey = served && keysOf.get(provider) !== 1 ? `${plain}\u0001${id}` : plain;
      const account = served ? r.label || own : own;
      const usageKey = served ? id : quotaKey;
      const state = this.named(this.partsOf(quotaKey, usageKey, r, false, fresh), {
        id,
        provider,
        providerName: r.providerName || provider,
        account,
        keyServed: served,
        drill: { account: id },
        quotaKey,
        usageKey,
        aliasUnless: account,
      });
      yield { state, quotaKey };
    }
  }

  private named(
    parts: AccountParts,
    who: Pick<
      AccountState,
      "id" | "provider" | "providerName" | "account" | "keyServed" | "drill" | "quotaKey" | "usageKey"
    > & {
      /** A row's own name, which an alias that only repeats it leaves as it is. */
      aliasUnless: string;
    },
  ): AccountState {
    const { aliasUnless, ...rest } = who;
    const { quota } = parts;
    return {
      ...rest,
      ...quota,
      alias: aliasUnless && quota.alias === aliasUnless ? "" : quota.alias,
      ...parts.usage,
      cycle: parts.cycle,
      pastCycles: parts.pastCycles,
      attention: this.accountAttention.get(who.id) || null,
      hitTimes: parts.hitTimes,
      stops: parts.stops,
    };
  }

  /** The verdict on each provider's accounts in use, whose quota runs in cycles. */
  pools(): ProviderPool[] {
    if (!this.pooled) {
      const inUse = this.quotaListed.filter((s) => !isInactive(s) && (s.cycle || s.pastCycles.length));
      const keys = new Set(inUse.map((s) => s.quotaKey));
      const members = inUse.map((s) => ({
        ...s,
        lines: [...(this.history.get(s.quotaKey) ?? [])]
          .filter(([name]) => s.stops.has(name))
          .map(([name, points]) => ({ name, points })),
      }));
      const leavers = this.pastQuotas
        .filter((x) => !keys.has(accountKey(x.provider, x.user)))
        .map((x) => ({ provider: x.provider, lines: x.lines || [] }));
      this.pooled = poolsOf(members, leavers, this.now);
    }
    return this.pooled;
  }

  /**
   * The state of an account a view lists for its rows in a range, named by its row i and keyed by `k` for its quota
   * (rowQuotaKey). `tb` must be readied for `spans`.
   */
  stateOfRow(tb: RowTable, i: number, id: string, k: string): AccountState {
    const fresh: Fresh = [];
    const state = this.rowState(tb, i, id, k, fresh);
    if (fresh.length) this.cycleValues(tb, fresh);
    return state;
  }

  /** Gateway keys with their limits forecast at their cycle's pace, and their open items. */
  keyStates(gk: GatewayKeysResult): KeyNow[] | null {
    return forecastKeys(gk, this.lastDayCost, this.keyAttention, this.now, this.clock);
  }
}

/** A gateway key's row on Accounts without the range's figures. */
export type KeyNow = Omit<AccountKeyRow, "periodCost" | "periodCalls">;

/** Cost of each gateway key in the 24 hours before `now`; `tb` must be readied for them. */
export const lastDayCostOf = (tb: RowTable, now: number): Map<string, number> =>
  new Map(group(select(tb, { start: now - 24 * HOUR, end: now + 1 }), "callerKey").map((x) => [x.id, x.stat.cost]));

/** Gateway keys with their limits forecast at their cycle's pace (limitForecast), and their open items. */
export function forecastKeys(
  gk: GatewayKeysResult,
  lastDayCost: ReadonlyMap<string, number>,
  attention: ReadonlyMap<string, RowAttention>,
  now: number,
  clock: DayClock,
): KeyNow[] | null {
  if (!gk.keys) return null;
  return gk.keys.map((k) => {
    const lastDay = lastDayCost.get(k.id) || 0;
    return {
      ...k,
      limits: k.limits.map((l) => limitForecast(l, lastDay, now, clock)),
      burnPerHour: lastDay / 24,
      attention: attention.get(k.id) || null,
    };
  });
}

/** accountKey() of a row's provider and account, made once per pair, or the account id of a row served by a key. */
function usageKeyOf(tb: RowTable): UsageKeyOf {
  const rowKeys = new Map<string, string>();
  return (i) => {
    if (tb.account.ids[i] === 0) return DIMENSIONS.account.id(tb, i);
    const pair = tb.account.pair(tb.provider, i);
    let k = rowKeys.get(pair);
    if (k === undefined) rowKeys.set(pair, (k = pair.toLowerCase()));
    return k;
  };
}

/** Requests and failed tries of each account in `usage` in the hour before `end`, with the newest failure's message. */
function lastHourInto(usage: ReadonlyMap<string, Usage>, tb: RowTable, keyOf: UsageKeyOf, end: number): void {
  // Errors count failed tries, those magpie handed on to another account too: an account refused behind failover
  // fails every try sent to it, though its requests end on others.
  for (let i = tb.lowerBound(end - HOUR), stop = tb.lowerBound(end); i < stop; i++) {
    const u = isUsage(tb, i) ? usage.get(keyOf(i)) : undefined;
    if (!u) continue;
    if (isRequest(tb, i)) u.calls += tb.weight(i);
    if (isFailed(tb, i)) {
      u.errors++;
      const err = tb.err.at(i);
      if (err) u.err = cleanMessage(err);
    }
  }
}

/**
 * The failed tries, requests and newest failure of each account in the hour before `end`, keyed by `keyOf`; for a
 * range that ended before now.
 */
export function lastHourOf(
  ledger: LedgerReader,
  tb: RowTable,
  end: number,
): (k: string) => Pick<AccountRow, "recentErrors" | "recentCalls" | "recentErr"> {
  const keyOf = usageKeyOf(tb);
  const usage = new Map<string, Usage>();
  for (const k of lastBy(ledger, "accounts.lastUse", keyOf, isUsage).keys())
    usage.set(k, { last: 0, calls: 0, errors: 0, err: "", hits: [] });
  lastHourInto(usage, tb, keyOf, end);
  return (k) => {
    const u = usage.get(k);
    return { recentErrors: u?.errors || 0, recentCalls: u?.calls || 0, recentErr: u?.err || "" };
  };
}

/** For each provider, how many of the accounts named by `samples` are served by an upstream key. */
export function keyServedCounts(tb: RowTable, samples: Iterable<number>): Map<string, number> {
  const out = new Map<string, number>();
  for (const i of samples) {
    const provider = tb.provider.at(i);
    if (keyServed(tb, i)) out.set(provider, (out.get(provider) || 0) + 1);
  }
  return out;
}

/**
 * The key of the quota of the account `id` that served row i. A provider's userless quota entry (a key's plan or
 * balance) belongs to its traffic served by an API key when that traffic is a single account (`servedPerProvider`);
 * otherwise each account served by a key has a key of its own, which no quota has.
 */
export function rowQuotaKey(
  tb: RowTable,
  i: number,
  id: string,
  servedPerProvider: ReadonlyMap<string, number> | null,
): string {
  const provider = tb.provider.at(i);
  const k = accountKey(provider, tb.account.at(i));
  return keyServed(tb, i) && servedPerProvider?.get(provider) !== 1 ? `${k}\u0001${id}` : k;
}

/** The parts of a state its Accounts row carries, without what only the states keep. */
export function rowNow(s: AccountState): AccountNow {
  const { quotaKey: _q, usageKey: _u, hitTimes: _h, stops: _s, ...now } = s;
  return now;
}
