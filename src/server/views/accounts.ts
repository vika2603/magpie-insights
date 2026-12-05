// Accounts and limits: each upstream account's use in the period, which gateway keys, agents and models
// consume it, its state (active, disabled, removed, cooling down, recent errors, limit hits), and its
// quota windows with their pace, burn curve, fill-up forecast and the list-price value of the cycle.
// Traffic served through an upstream API key is listed under the key, as the account dimension names
// it, usually without a quota. Also the gateway keys with their spend and budget forecasts.
import { DAY, HOUR } from "../../shared/constants.ts";
import { filterMatcher } from "../../shared/filters.ts";
import type { TimeWindow } from "../../shared/types.ts";
import { CostSum, costInto } from "../cost.ts";
import type { LedgerReader, RowTable } from "../ledger.ts";
import type { AccountRecord, QuotaEntry, QuotaHistoryPoint, QuotaWindow } from "../magpie.ts";
import type { Rows } from "../stats.ts";
import {
  DIMENSIONS,
  filterRows,
  group,
  isFailed,
  isProbe,
  isRejected,
  isRequest,
  isUsage,
  keyServed,
  select,
  total,
} from "../stats.ts";
import type { DayClock } from "../util.ts";
import { activeCooldowns, localStamp } from "../util.ts";
import { attentionByScope, attentionSpan, needsYou } from "./attention.ts";
import { previousWindow } from "./baseline.ts";
import {
  accountKey,
  accountState,
  cleanMessage,
  cyclePoints,
  fetchAccounts,
  fetchQuotaHistory,
  fetchTrace,
  gatewayKeys,
  headWindow,
  indexAccounts,
  mergeQuotas,
  pace,
  quotaBurn,
  stoppingWindows,
} from "./common.ts";
import { filtersOf } from "./filter.ts";
import type {
  AccountKeyRow,
  AccountKeyShare,
  AccountQuota,
  AccountRow,
  AccountsData,
  CycleValue,
  GatewayKeyLimitView,
  IdleKey,
  KeyLimitForecast,
  LimitHits,
  QuotaCycle,
  QuotaPace,
  ViewContext,
} from "./types.ts";

const MAX_KEYS_PER_ACCOUNT = 6;
const MAX_PARTS = 5;
const MAX_PAST_CYCLES = 6;

/** A quota window paced against its history, with the cycles before it. */
interface PacedWindow {
  p: QuotaPace;
  past: QuotaCycle[];
  /** Whether its readings show use; null without a reading. */
  inUse: boolean | null;
  /** Until when it counts as in use; null without a rise. */
  inUseUntil: string | null;
}
/** Limit hits closer together than this are one episode. */
const HIT_GAP = 30 * 60000;
/** Below this used share, cost ÷ used is too coarse to tell the whole allowance's value. */
const VALUE_FLOOR = 5;

const limitText = (err: string): boolean => /rate.?limit|usage limit|quota exceeded/i.test(err);

/** Whether a usage row shows its account at a limit; a try handed on still hit it. */
function isLimitHit(tb: RowTable, i: number): boolean {
  const status = tb.status[i];
  return status === 429 || status === 529 || tb.err.derived(limitText, i);
}

interface Usage {
  last: number;
  calls: number;
  errors: number;
  err: string;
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
function lastBy(
  ledger: LedgerReader,
  name: string,
  keyOf: (i: number) => string,
  include: (tb: RowTable, i: number) => boolean,
): ReadonlyMap<string, number> {
  // Entries are read whole, by when they end, so no rolled-up day is put back.
  const tb = ledger.rowsFor([]);
  const memo = ledger.memos.get(name) as LastTimes | undefined;
  const from = memo?.tb === tb ? ledger.changedFrom(memo.version) : -Infinity;
  if (memo && from === Infinity) return memo.last;
  const last = memo && from > -Infinity ? memo.last : new Map<string, number>();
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
  const sorted = [...times].sort((a, b) => a - b);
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

/** Length of a window's cycle: from its start to its reset, else its last finished cycle's, else its nominal one. */
function cycleLength({ p, past }: PacedWindow): number {
  const start = Date.parse(p.start || "");
  const reset = Date.parse(p.resetsAt || "");
  if (reset > start) return reset - start;
  const last = past[past.length - 1];
  return (last && Date.parse(last.end) - Date.parse(last.start)) || nominalLength(p.name);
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
    return Number.isNaN(d) ? Infinity : d;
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

const shares = (rows: Rows, dim: "callerKey" | "agent" | "model", base: number): AccountKeyShare[] =>
  group(rows, dim)
    .filter((x) => x.stat.tries > 0)
    .map((x) => ({
      id: x.id,
      name: x.name,
      cost: x.stat.cost,
      calls: x.stat.calls,
      share: base ? x.stat.cost / base : 0,
    }));

export async function accounts(ctx: ViewContext): Promise<AccountsData> {
  const { magpie, ledger, ui, win, clock } = ctx;
  const [q, accList, histList, trace, gk] = await Promise.all([
    magpie.quotas().catch(() => ({ data: [] as QuotaEntry[] })),
    fetchAccounts(magpie),
    fetchQuotaHistory(magpie),
    fetchTrace(magpie, ledger),
    gatewayKeys(magpie),
  ]);
  const now = Date.now();
  const healthEnd = Math.min(now, win.end);
  const prevWin = previousWindow(ui, win, clock, now);

  // Trace cooldowns are keyed `provider@user`.
  const lifted = new Map<string, string>();
  for (const [k, until] of Object.entries(activeCooldowns(trace?.lifted, now))) {
    const idx = k.indexOf("@");
    if (idx > 0) lifted.set(accountKey(k.slice(0, idx), k.slice(idx + 1)), until);
  }
  const quotas = mergeQuotas(q.data);
  // magpie lists its upstream API keys as accounts too; a key's `id` is the fingerprint rows carry.
  const listed = indexAccounts(accList);
  const accMeta = listed.byUser;
  const keyMeta = listed.byKey;
  const history = new Map<string, Map<string, QuotaHistoryPoint[]>>();
  for (const x of histList) {
    const k = accountKey(x.provider, x.user);
    const lines = history.get(k) || new Map<string, QuotaHistoryPoint[]>();
    for (const l of x.lines || []) lines.set(l.name, l.points || []);
    history.set(k, lines);
  }

  // An account's quota windows paced against its history, and the window that heads it. Each is worked out once, as
  // its cycles' spans are needed before the rows are readied.
  const pacings = new Map<string, { qt: QuotaEntry | undefined; paced: PacedWindow[] }>();
  const pacedOf = (k: string, qt: QuotaEntry | undefined): PacedWindow[] => {
    const known = pacings.get(k);
    if (known && known.qt === qt) return known.paced;
    const lines = history.get(k);
    const windows = qt?.windows || [];
    const paced = windows.map((w): PacedWindow => {
      const points = w.name ? historyOf(w, windows, lines?.get(w.name)) : undefined;
      const burn = w.name && !w.unlimited && !w.text ? quotaBurn(points, w.resetsAt, now, clock) : null;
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
      return { p, past: burn?.past || [], inUse: burn?.inUse ?? null, inUseUntil: burn?.inUseUntil ?? null };
    });
    gateByShortWindow(paced);
    pacings.set(k, { qt, paced });
    return paced;
  };

  // Rows are readied once for every window this view reads, the cycle spans of each account's quota among them:
  // readying them in parts would roll up again, at each build, days an earlier part had put back as rows. Rows are
  // read after the awaits, as a merge meanwhile may move them.
  const cycleSpans: TimeWindow[] = [];
  for (const [k, qt] of quotas) {
    const cw = cycleWindow(pacedOf(k, qt));
    const startMs = Date.parse(cw?.p.start || "");
    if (Number.isFinite(startMs)) cycleSpans.push({ start: startMs, end: now + 1 });
    for (const c of cw?.past.slice(-MAX_PAST_CYCLES) || []) {
      cycleSpans.push({ start: Date.parse(c.start), end: Date.parse(c.end) });
    }
  }
  const tb = ledger.rowsFor([
    win,
    ...(prevWin ? [prevWin] : []),
    { start: healthEnd - HOUR, end: healthEnd },
    attentionSpan(now),
    { start: now - 24 * HOUR, end: now + 1 },
    ...cycleSpans,
  ]);
  const needs = needsYou(ledger, tb, accList, q.data ?? null, now);
  const accountAttention = attentionByScope(needs, "account");
  const keyAttention = attentionByScope(needs, "key");
  const others = filtersOf(ui);
  delete others.callerKey;
  const rows = select(tb, win, others);

  // Whatever the filters: last use over every row, health in the last hour of the range, and limit
  // hits in the last 7 days. Keyed like quotas, so accounts without use in the range find theirs;
  // rows served by an API key are keyed by their account id.
  // accountKey() of a row's provider and account, made once per pair: every row asks for one.
  const rowKeys = new Map<string, string>();
  const usageKey = (i: number): string => {
    if (tb.account.ids[i] === 0) return DIMENSIONS.account.id(tb, i);
    const pair = tb.account.pair(tb.provider, i);
    let k = rowKeys.get(pair);
    if (k === undefined) rowKeys.set(pair, (k = pair.toLowerCase()));
    return k;
  };
  const usage = new Map<string, Usage>();
  for (const [k, last] of lastBy(ledger, "accounts.lastUse", usageKey, isUsage))
    usage.set(k, { last, calls: 0, errors: 0, err: "", hits: [] });
  // Errors count failed tries, those magpie handed on to another account too: an account refused behind failover
  // fails every try sent to it, though its requests end on others.
  for (let i = tb.lowerBound(healthEnd - HOUR), end = tb.lowerBound(healthEnd); i < end; i++) {
    const u = isUsage(tb, i) ? usage.get(usageKey(i)) : undefined;
    if (!u) continue;
    if (isRequest(tb, i)) u.calls += tb.weight(i);
    if (isFailed(tb, i)) {
      u.errors++;
      const err = tb.err.at(i);
      if (err) u.err = cleanMessage(err);
    }
  }
  for (let i = tb.lowerBound(now - 7 * DAY); i < tb.n; i++) {
    const u = isUsage(tb, i) && isLimitHit(tb, i) ? usage.get(usageKey(i)) : undefined;
    if (u) u.hits.push(tb.t[i]);
  }

  // Ledger cost inside each account's cycle spans, summed in one pass once every account is known;
  // the cycle values that depend on it are finished after that pass.
  const spans: { key: string; start: number; end: number; cost: CostSum }[] = [];
  const finishers: (() => void)[] = [];

  interface QuotaOfAccount {
    quota: AccountQuota;
    /** The window the cycle value follows, and its finished cycles. */
    cycle: QuotaPace | null;
    past: QuotaCycle[];
    /** Names of the windows that stop the account when used up, the headline's candidates. */
    stops: Set<string>;
  }

  const quotaOf = (
    k: string,
    qt: QuotaEntry | undefined,
    meta: AccountRecord | undefined,
    mayBeRemoved = true,
  ): QuotaOfAccount => {
    const paced = pacedOf(k, qt);
    const heads = stoppingWindows(paced, (x) => x.p);
    const top = headWindow(paced, (x) => x.p);
    const cw = cycleWindow(paced);
    for (const x of paced) x.p.stops = heads.includes(x);
    // History lines are keyed by window name alone, so a name shared with a window that does not stop
    // the account is left out.
    const stops = new Set(heads.map((x) => x.p.name));
    for (const x of paced) if (!heads.includes(x)) stops.delete(x.p.name);
    const remote = qt?.from || "";
    const signedIn = !qt?.kind || qt.kind === "subscription";
    const state: AccountQuota["state"] = accountState(listed, meta, remote, mayBeRemoved && signedIn);
    // magpie serves no request from a disabled or removed account, so none of its windows runs out.
    const served = (p: QuotaPace): QuotaPace =>
      (state === "disabled" || state === "removed") && p.etaAt
        ? { ...p, etaAt: null, etaBasis: null, etaUntil: null }
        : p;
    const windows = paced.map((x) => served(x.p));
    // A blank label names nothing.
    const label = meta?.label?.trim() || "";
    const alias = qt?.alias?.trim() || (label && label !== meta?.user ? label : "");
    const pin = meta?.pin || (meta?.provider && meta?.id ? `${meta.provider}/${meta.id}` : "");
    const resetCount = qt?.resets ? (qt.resets.count ?? qt.resets.each?.length ?? 0) : 0;
    const quota: AccountQuota = {
      quota: top ? served(top.p) : null,
      windows,
      kind: qt?.kind || "",
      plan: qt?.plan || meta?.plan || "",
      balance: qt?.balance || "",
      state,
      alias,
      pin,
      cooldownUntil: lifted.get(k) || null,
      remote,
      readAt: qt?.readAt || qt?.asOf || null,
      stale: Boolean(qt?.asOf),
      until: qt?.until || null,
      renew: qt?.renew || "",
      resets:
        resetCount > 0 ? { count: resetCount, until: qt?.resets?.until || qt?.resets?.each?.[0]?.until || null } : null,
    };
    return { quota, cycle: cw?.p || null, past: cw ? cw.past.slice(-MAX_PAST_CYCLES) : [], stops };
  };

  /**
   * Usage-derived fields of an account, and its cycle value's cost spans. `k` keys its ledger use
   * (`usage`, spans) and `quotaKey` its quota and history; they differ for traffic served by a key.
   */
  const usageOf = (
    k: string,
    quotaKey: string,
    { cycle: w, past, stops }: QuotaOfAccount,
    lastServedAt: string | undefined,
  ) => {
    const u = usage.get(k);
    const hitTimes = [...(u?.hits || [])];
    for (const [name, points] of history.get(quotaKey) || []) {
      if (stops.has(name)) hitTimes.push(...exhaustedAt(points, now - 7 * DAY));
    }
    const out: Pick<
      AccountRow,
      "recentErrors" | "recentCalls" | "recentErr" | "lastUsed" | "limitHits" | "cycle" | "pastCycles"
    > = {
      recentErrors: u?.errors || 0,
      recentCalls: u?.calls || 0,
      recentErr: u?.err || "",
      lastUsed: u?.last ? localStamp(u.last, clock) : lastServedAt || null,
      limitHits: episodes(hitTimes, clock),
      cycle: null,
      pastCycles: [],
    };
    const startMs = Date.parse(w?.start || "");
    if (w?.start && Number.isFinite(startMs)) {
      const cycle: CycleValue = { window: w.name, start: w.start, cost: 0, fullValue: null, atReset: null };
      out.cycle = cycle;
      const sum = new CostSum();
      spans.push({ key: k, start: startMs, end: now + 1, cost: sum });
      finishers.push(() => {
        cycle.cost = sum.value();
        if (w.used >= VALUE_FLOOR) cycle.fullValue = cycle.cost / (w.used / 100);
        if (w.elapsed !== null && w.elapsed >= 0.05) {
          const paced = cycle.cost / w.elapsed;
          cycle.atReset = cycle.fullValue !== null ? Math.min(cycle.fullValue, paced) : paced;
        }
      });
    }
    for (const c of past) {
      const pc = { ...c, cost: 0 };
      out.pastCycles.push(pc);
      const sum = new CostSum();
      spans.push({ key: k, start: Date.parse(c.start), end: Date.parse(c.end), cost: sum });
      finishers.push(() => {
        pc.cost = sum.value();
      });
    }
    return out;
  };

  // With filters other than provider and account, accounts without matching use are left out.
  const narrowed = Object.keys(filtersOf(ui)).some((f) => f !== "provider" && f !== "account");
  const keyPass = filterMatcher(ui.callerKey);
  const providerPass = filterMatcher(ui.provider);
  // Quota entries name the account as magpie spells it, so it is compared without case.
  const accountPass = filterMatcher(ui.account, true);
  const prevCost = prevWin
    ? new Map(group(select(tb, prevWin, filtersOf(ui)), "account").map((x) => [x.id, x.stat.cost]))
    : null;
  const prevCostOf = (id: string) => (prevCost ? prevCost.get(id) || 0 : null);
  const byAccount = new Map<string, number[]>();
  for (let k = 0; k < rows.idx.length; k++) {
    const i = rows.idx[k];
    const id = isUsage(tb, i) ? DIMENSIONS.account.id(tb, i) : "";
    if (!id) continue;
    const list = byAccount.get(id);
    if (list) list.push(i);
    else byAccount.set(id, [i]);
  }
  // A provider's userless quota entry (a key's plan or balance) belongs to its API-key traffic when
  // that traffic is a single account.
  const keyServedPerProvider = new Map<string, number>();
  for (const list of byAccount.values()) {
    const i = list[0];
    const provider = tb.provider.at(i);
    if (keyServed(tb, i)) keyServedPerProvider.set(provider, (keyServedPerProvider.get(provider) || 0) + 1);
  }

  const seen = new Set<string>();
  const out: AccountRow[] = [];
  for (const [id, list] of byAccount) {
    const sample = list[0];
    const accRows: Rows = { tb, idx: list };
    const provider = tb.provider.at(sample);
    const served = keyServed(tb, sample);
    let k = accountKey(provider, tb.account.at(sample));
    if (served && keyServedPerProvider.get(provider) !== 1) k = `${k}\u0001${id}`;
    const accStat = total(accRows);
    const byKey = shares(accRows, "callerKey", accStat.cost);
    const s = keyPass ? total(filterRows(accRows, (tb, i) => keyPass(DIMENSIONS.callerKey.id(tb, i)))) : accStat;
    if (narrowed && !s.tries) continue;
    seen.add(k);
    const qt = quotas.get(k);
    const meta = served ? keyMeta.get(accountKey(provider, tb.upKey.at(sample))) : accMeta.get(k);
    const qo = quotaOf(k, qt, meta, !served);
    const { quota } = qo;
    const name = DIMENSIONS.account.name(tb, sample);
    out.push({
      id,
      provider,
      providerName: tb.providerName.at(sample) || qt?.name || provider,
      account: name,
      keyServed: served,
      drill: { account: id },
      ...quota,
      alias: quota.alias === name ? "" : quota.alias,
      ...s,
      prevCost: prevCostOf(id),
      ...usageOf(served ? usageKey(sample) : k, k, qo, qt?.lastServedAt),
      byKey: byKey.slice(0, MAX_KEYS_PER_ACCOUNT),
      moreKeys: Math.max(0, byKey.length - MAX_KEYS_PER_ACCOUNT),
      byAgent: shares(accRows, "agent", accStat.cost).slice(0, MAX_PARTS),
      byModel: shares(accRows, "model", accStat.cost).slice(0, MAX_PARTS),
      attention: accountAttention.get(id) || null,
    });
  }
  // Accounts with a quota but no use in the period.
  if (!narrowed) {
    for (const [k, qt] of quotas) {
      if (
        seen.has(k) ||
        (providerPass && !providerPass(qt.provider)) ||
        (accountPass && !accountPass(`${qt.provider}/${qt.user || ""}`))
      )
        continue;
      seen.add(k);
      const id = `${qt.provider}/${qt.user || ""}`;
      const qo = quotaOf(k, qt, accMeta.get(k), Boolean(qt.user));
      const { quota } = qo;
      out.push({
        id,
        provider: qt.provider,
        providerName: qt.name || qt.provider,
        account: qt.user || "",
        keyServed: false,
        drill: qt.user ? { account: id } : { provider: qt.provider },
        ...quota,
        ...total({ tb, idx: [] }),
        prevCost: prevCostOf(id),
        ...usageOf(k, k, qo, qt.lastServedAt),
        byKey: [],
        moreKeys: 0,
        byAgent: [],
        byModel: [],
        attention: accountAttention.get(id) || null,
      });
    }
  }

  // Cycle values: ledger cost of each account's rows inside its spans (readied with the rest above), whatever the
  // filters.
  if (spans.length) {
    const from = Math.min(...spans.map((s) => s.start));
    const byKey = new Map<string, typeof spans>();
    for (const s of spans) byKey.set(s.key, [...(byKey.get(s.key) || []), s]);
    for (let i = tb.lowerBound(from); i < tb.n && tb.t[i] < now + 1; i++) {
      if (!isUsage(tb, i) || (!tb.cost[i] && tb.entry[i] === 0)) continue;
      const t = tb.t[i];
      for (const s of byKey.get(usageKey(i)) || []) if (t >= s.start && t < s.end) costInto(s.cost, tb, i);
    }
  }
  for (const f of finishers) f();
  out.sort((a, b) => b.cost - a.cost || a.providerName.localeCompare(b.providerName));

  const perKey = new Map(group(select(tb, win, filtersOf(ui)), "callerKey").map((x) => [x.id, x.stat]));
  const lastDay = new Map(
    group(select(tb, { start: now - 24 * HOUR, end: now + 1 }), "callerKey").map((x) => [x.id, x.stat.cost]),
  );
  const keys: AccountKeyRow[] | null = gk.keys
    ? gk.keys
        .map((k) => {
          const burnPerHour = (lastDay.get(k.id) || 0) / 24;
          return {
            ...k,
            limits: k.limits.map((l) => limitForecast(l, lastDay.get(k.id) || 0, now, clock)),
            periodCost: perKey.get(k.id)?.cost || 0,
            periodCalls: perKey.get(k.id)?.calls || 0,
            burnPerHour,
            attention: keyAttention.get(k.id) || null,
          };
        })
        .sort((a, b) => b.periodCost - a.periodCost || a.name.localeCompare(b.name))
    : null;

  // Keys without calls in the period: their latest call in the ledger (local rejections excluded)
  // and their latest rejection; magpie's own calls are neither.
  const idleKeys = keys ? keys.filter((k) => !perKey.get(k.id)?.tries) : [];
  let lastCallByKey: ReadonlyMap<string, number> = new Map();
  let lastRejectedByKey: ReadonlyMap<string, number> = new Map();
  if (idleKeys.length) {
    const callerKey = (i: number): string => tb.key.at(i);
    lastCallByKey = lastBy(ledger, "accounts.lastCall", callerKey, isUsage);
    lastRejectedByKey = lastBy(
      ledger,
      "accounts.lastRejected",
      callerKey,
      (t, i) => isRejected(t, i) && !isProbe(t, i),
    );
  }
  const idle: IdleKey[] = idleKeys.map((k) => {
    const last = lastCallByKey.get(k.id) || null;
    const lastRejected = lastRejectedByKey.get(k.id) || null;
    return {
      id: k.id,
      name: k.name,
      masked: k.masked,
      off: k.off,
      last: last ? localStamp(last, clock) : null,
      lastRejected: lastRejected && (!last || lastRejected > last) ? localStamp(lastRejected, clock) : null,
    };
  });
  return { accounts: out, keys, keysError: gk.error, hasAdmin: magpie.hasAdmin, idle };
}
