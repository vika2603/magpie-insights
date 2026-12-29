// The hub (Overview): how everything is now and where to look, at summary depth, for the range and without filters.
// Health, what needs the reader (shared/needs.ts), right now, the range's usage, failures and sessions in one pass,
// the accounts and gateway keys now (accountState.ts), and recent events.
//
// magpie's reads wait at most MAGPIE_WAIT: a read that has not answered by then goes on and fills magpie's cache, and
// its panels are sent as loading, so the page shows the ledger's parts at once and asks again. The ledger's parts never
// wait.
import { type AccountNames, accountForAi } from "../../shared/accountNames.ts";
import {
  capped,
  isCooling,
  isInactive,
  nearBudget,
  ownName,
  tightestLimit,
  topWindow,
  windowRunOut,
} from "../../shared/accountState.ts";
import { CAUSES, type CauseId } from "../../shared/causes.ts";
import { DAY, HOUR } from "../../shared/constants.ts";
import type {
  HubAccounts,
  HubAway,
  HubData,
  HubEvent,
  HubHealth,
  HubKeys,
  HubNow,
  HubScope,
  HubSpend,
  NeedItem,
  PanelBar,
  PanelLoad,
  SpendDim,
} from "../../shared/hub.ts";
import { asksReader, mergeNeeds } from "../../shared/needs.ts";
import type { FilterState, TimeWindow } from "../../shared/types.ts";
import type { AnalysisCauses } from "../../shared/views.ts";
import type { AiDecision } from "../ai/index.ts";
import { CostSum, costAt, costInto } from "../cost.ts";
import type { StrCol } from "../ledger/table.ts";
import type { LedgerReader, RowTable } from "../ledger.ts";
import type { AccountRecord, QuotaEntry, QuotaHistoryEntry, TraceResponse } from "../magpie.ts";
import {
  add,
  answeredByOther,
  DIMENSIONS,
  emptyAcc,
  finish,
  group,
  isFailed,
  isProbe,
  isRejected,
  isRequest,
  isUsage,
  type Rows,
  select,
  series,
  total,
} from "../stats.ts";
import type { DayClock } from "../util.ts";
import { addDays, dayStart, debugFallback, localDate, localStamp, safeErrorMessage } from "../util.ts";
import {
  type AccountState,
  type AccountStates,
  accountStates,
  forecastKeys,
  HIT_GAP,
  type KeyNow,
  lastDayCostOf,
  NO_HISTORY,
  NO_QUOTAS,
} from "./accountState.ts";
import { attentionByScope, attentionSpan, classify, needsYou } from "./attention.ts";
import { previousWindow } from "./baseline.ts";
import { cyclePoints, fetchTrace, gatewayKeys, sig } from "./common.ts";
import { explain } from "./explain.ts";
import { filtersOf } from "./filter.ts";
import { errorItems, eventItems } from "./incidents.ts";
import type { GatewayKeysResult, NowData, ViewContext } from "./types.ts";
import { monthProjection } from "./usage.ts";
import { rangeFrom } from "./viewLink.ts";

/** How long the hub waits for each of magpie's reads, ms. */
export const MAGPIE_WAIT = 300;
/** Items the hub sends at most. */
const MAX_NEEDS = 30;
const MAX_BARS = 3;
const MAX_EVENTS = 8;
/** How far back events reach. */
const EVENTS_BACK = 7 * DAY;
/** The span the right-now figures read: active sessions over 10 minutes, the request rate over 5. */
const ACTIVE_SPAN = 10 * 60000;
const RATE_SPAN = 5 * 60000;
/** Costliest values the hub names of each dimension, costliest sessions, and causes of the cost's change. */
const MAX_SPEND = 5;
const MAX_SESSIONS = 3;
const MAX_CAUSES = 3;
/** The ledger memo of each model's first row (firstModels). */
const MEMO_FIRST_MODELS = "hub.firstModels";

/** A read raced against the wait: its answer, still being read, or its error. */
type Read<T> = { state: "ok"; value: T } | { state: "loading" } | { state: "failed"; error: string };

/** `read` if it settles within `ms`; one that does not goes on, and magpie's cache keeps its answer. */
export async function within<T>(read: Promise<T>, ms: number): Promise<Read<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<Read<T>>((resolve) => {
    timer = setTimeout(() => resolve({ state: "loading" }), ms);
  });
  const settled = read.then(
    (value): Read<T> => ({ state: "ok", value }),
    (e): Read<T> => ({ state: "failed", error: safeErrorMessage(e) }),
  );
  try {
    return await Promise.race([settled, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The start of magpie's calendar month at `now`. */
const monthStart = (clock: DayClock, now: number): number =>
  dayStart(`${localDate(0, now, clock).slice(0, 8)}01`, clock);

/**
 * The ledger spans hub() reads, end exclusive: its window and the previous period, magpie's month so far, the days
 * the needs-you items and events are worked out from, and the last 10 minutes. The account states read theirs as well
 * (accountStates). A new model's first row comes from a memo over the whole ledger (firstModels).
 */
export function hubSpans(ui: FilterState, win: TimeWindow, clock: DayClock, now: number): TimeWindow[] {
  const prev = previousWindow(ui, win, clock, now);
  return [
    win,
    ...(prev ? [prev] : []),
    { start: Math.min(monthStart(clock, now), dayStart(addDays(localDate(0, now, clock), -7), clock)), end: now + 1 },
    attentionSpan(now),
    { start: now - 2 * DAY, end: now + 1 },
    { start: now - ACTIVE_SPAN, end: now + 1 },
  ];
}

/** magpie's answers the hub reads besides the ledger, each within MAGPIE_WAIT. */
interface HubReads {
  quotas: Read<readonly QuotaEntry[]>;
  accList: Read<readonly AccountRecord[] | null>;
  history: Read<readonly QuotaHistoryEntry[]>;
  trace: Read<TraceResponse | null>;
  keys: Read<GatewayKeysResult> | null;
}

/**
 * Reads magpie's answers, each within `wait`. A stub or an older magpie may lack the account list, the history or
 * the trace; a failed read of those counts as none, as on the other views, while a failed quota read makes the
 * accounts unavailable.
 */
async function readMagpie(ctx: ViewContext, wait: number): Promise<HubReads> {
  const { magpie, ledger } = ctx;
  const optional = <T>(read: Promise<T> | null, none: T, what: string): Promise<Read<T>> =>
    read ? within(read.catch(debugFallback(what, none)), wait) : Promise.resolve({ state: "ok", value: none });
  const [quotas, accList, history, trace, keys] = await Promise.all([
    within(
      magpie.quotas().then((q) => q.data ?? NO_QUOTAS),
      wait,
    ),
    optional(
      typeof magpie.accounts === "function"
        ? magpie.accounts().then((r) => (Array.isArray(r?.data) ? r.data : null))
        : null,
      null,
      "read magpie's accounts",
    ),
    optional(
      typeof magpie.quotasHistory === "function"
        ? magpie.quotasHistory().then((r) => (r?.data?.length ? r.data : NO_HISTORY))
        : null,
      NO_HISTORY,
      "read magpie's quota history",
    ),
    optional(fetchTrace(magpie, ledger), null, "read magpie's trace"),
    magpie.hasAdmin ? within(gatewayKeys(magpie), wait) : null,
  ]);
  return { quotas, accList, history, trace, keys };
}

const answerOf = <T>(r: Read<T> | null, none: T): T => (r?.state === "ok" ? r.value : none);

export interface HubOptions {
  /** AI action cards that ran, which join the events (AiStore.decisions). */
  decisions?: (since: number) => AiDecision[];
  /** How long magpie's reads are waited for, ms. */
  wait?: number;
  /** When the page was last open, a while ago (lastSeen.ts); 0 when it was not away. */
  seenBefore?: number;
}

export async function hub(
  ctx: ViewContext,
  { decisions, wait = MAGPIE_WAIT, seenBefore = 0 }: HubOptions = {},
): Promise<HubData> {
  const { ledger, ui, win, clock } = ctx;
  const reads = await readMagpie(ctx, wait);
  // Rows are read after the awaits: a merge meanwhile may move them.
  const now = Date.now();
  const own = hubSpans(ui, win, clock, now);
  if (seenBefore) own.push({ start: seenBefore, end: now + 1 });
  const accList = answerOf(reads.accList, null);
  const trace = answerOf(reads.trace, null);
  const statesIn =
    reads.quotas.state === "ok" && reads.accList.state === "ok" && reads.history.state === "ok"
      ? accountStates(ledger, { quotas: reads.quotas.value, accList, history: reads.history.value, trace }, now, own)
      : null;
  const tb = ledger.rowsFor([...(statesIn?.spans ?? []), ...own]);
  const needsNow =
    statesIn?.needs ?? needsYou(ledger, tb, accList, reads.quotas.state === "ok" ? reads.quotas.value : null, now);

  const gk = answerOf(reads.keys, { keys: null, error: "" });
  const keyList: KeyNow[] | null = statesIn
    ? statesIn.keyStates(gk)
    : forecastKeys(gk, lastDayCostOf(tb, now), attentionByScope(needsNow, "key"), now, clock);

  const all = mergeNeeds({ open: needsNow.open, accounts: statesIn?.accounts ?? null, keys: keyList, now });
  // A trace that failed, or that an older magpie lacks, is read as none (fetchTrace).
  const traceLoad: PanelLoad = trace ? "ok" : loadOf(reads.trace, "no trace");
  // The account states need the quotas, the account list, the history and the trace's cooldowns; only the quotas'
  // failure leaves them out.
  const accountsLoad: PanelLoad = [reads.accList, reads.history, reads.trace].some((r) => r.state === "loading")
    ? "loading"
    : loadOf(reads.quotas);
  const keysLoad: PanelLoad = reads.keys ? loadOf(reads.keys, gk.error) : "noAdmin";
  const quotaError = reads.quotas.state === "failed" ? reads.quotas.error : "";

  const happened = events(ledger, tb, needsNow, statesIn, keyList, decisions, now);
  const away = seenBefore ? awaySince(seenBefore, tb, happened, now) : null;
  const data: HubData = {
    health: health(ledger, quotaError),
    needs: all.slice(0, MAX_NEEDS),
    incidents: [...errorItems(tb, all, now), ...eventItems(happened, all, now)],
    needsLoad: worst(accountsLoad, keysLoad === "noAdmin" ? "ok" : keysLoad),
    now: rightNow(tb, trace, traceLoad, now),
    ...(away ? { away } : {}),
    ...rangePass(ctx, tb, now),
    accounts: accountsPanel(statesIn, all, accountsLoad, quotaError, now),
    keys: keysPanel(keyList, keysLoad, gk.error, now),
    events: happened.slice(0, MAX_EVENTS),
  };
  if (data.accounts.load === "ok" && !data.accounts.bars.length) data.accounts.top = costliestAccounts(tb, win);
  return data;
}

/** A panel's load by its read; `error` is a failure the read itself reported (gatewayKeys keeps its own). */
function loadOf(r: Read<unknown>, error = ""): PanelLoad {
  if (r.state === "loading") return "loading";
  return r.state === "failed" || error ? "unavailable" : "ok";
}

const LOADS: PanelLoad[] = ["ok", "noAdmin", "unavailable", "loading"];
const worst = (a: PanelLoad, b: PanelLoad): PanelLoad => (LOADS.indexOf(a) >= LOADS.indexOf(b) ? a : b);

function health(ledger: LedgerReader, readError: string): HubHealth {
  const status = ledger.status();
  const { syncedAt } = status;
  const error = status.error || readError;
  return {
    magpie: { ok: !error, error, since: syncedAt > 0 ? localStamp(syncedAt, ledger.clock) : null },
    syncedAt,
  };
}

/** What happened from `since`, when the page was last open, to now; null when nothing did. */
function awaySince(since: number, tb: RowTable, happened: readonly HubEvent[], now: number): HubAway | null {
  const st = total(select(tb, { start: since, end: now + 1 }));
  const n = happened.filter((e) => Date.parse(e.at) >= since).length;
  if (!st.calls && !st.rejected && !n) return null;
  return {
    since: localStamp(since, tb.clock),
    requests: st.calls,
    failed: st.errors,
    blocked: st.rejected,
    cost: st.cost,
    events: n,
    range: rangeFrom(since, localDate(0, now, tb.clock), tb.clock),
  };
}

/** In flight from the trace, as the Live tab counts them; sessions and the request rate from the ledger. */
function rightNow(tb: RowTable, trace: TraceResponse | null, load: PanelLoad, now: number): HubNow {
  const routes = trace?.routes || [];
  const running = routes.filter((r) => r.done === false);
  const sessions = new Set<string>();
  for (const r of running) if (r.session) sessions.add(r.session);
  let ended = 0;
  for (let i = tb.lowerBound(now - ACTIVE_SPAN); i < tb.n; i++) {
    if (!isUsage(tb, i)) continue;
    const s = tb.session.at(i);
    if (s) sessions.add(s);
    if (tb.t[i] >= now - RATE_SPAN && isRequest(tb, i)) ended += tb.weight(i);
  }
  let lastAt: string | null = null;
  for (let i = tb.n - 1; i >= 0; i--) {
    if (!isUsage(tb, i)) continue;
    lastAt = localStamp(tb.tEnd(i), tb.clock);
    break;
  }
  return {
    load,
    inFlight: load === "ok" ? running.length : null,
    activeSessions: sessions.size,
    perMin: Math.round((ended / (RATE_SPAN / 60000)) * 10) / 10,
    lastAt,
  };
}

/** A failure's count toward the top cause: a request that ended failed, or one magpie blocked. */
interface CauseCount {
  cause: CauseId;
  failed: number;
  blocked: number;
  last: number;
}

/** Requests to `model` that `served` answered. */
interface Swap {
  model: string;
  served: string;
  n: number;
}

/** The entry of row `i`'s pair of models in `swaps`, added when it is the pair's first. */
function swapOf<T extends Swap>(swaps: Map<string, T>, tb: RowTable, i: number, more?: Omit<T, keyof Swap>): T {
  const key = `${tb.model.ids[i]} ${tb.served.ids[i]}`;
  let s = swaps.get(key);
  if (!s) swaps.set(key, (s = { model: tb.model.at(i), served: tb.served.at(i), n: 0, ...more } as T));
  return s;
}

/** Costs by a column's ids, and of each id a row that names it. */
class SpentBy {
  private readonly cost: Float64Array;
  private readonly row: Int32Array;
  private readonly col: StrCol;

  constructor(col: StrCol) {
    this.col = col;
    this.cost = new Float64Array(col.values.length);
    this.row = new Int32Array(col.values.length).fill(-1);
  }

  add(i: number, cost: number): void {
    const id = this.col.ids[i];
    this.cost[id] += cost;
    this.row[id] = i;
  }

  *entries(): Generator<Spent> {
    for (let id = 0; id < this.row.length; id++)
      if (this.row[id] >= 0) yield { row: this.row[id], cost: this.cost[id] };
  }
}

/** A value's cost, and a row of it that names it. */
interface Spent {
  row: number;
  cost: number;
}

function spendOf(tb: RowTable, dim: SpendDim, spent: Iterable<Spent>): HubSpend {
  const { id, name } = DIMENSIONS[dim];
  const paid = [...spent]
    .map(({ cost, row }) => ({ id: id(tb, row), row, cost }))
    .filter((x) => x.cost > 0)
    .sort((a, b) => b.cost - a.cost);
  const named = paid.filter((x) => x.id !== "");
  return {
    top: named.slice(0, MAX_SPEND).map((x) => ({ id: x.id, name: name(tb, x.row), cost: sig(x.cost) })),
    more: Math.max(0, named.length - MAX_SPEND),
    none: sig(paid.find((x) => x.id === "")?.cost ?? 0),
  };
}

/** What moved the cost from `before` to `rows`, the largest causes with the others in the rest. */
function costCauses(rows: Rows, before: Rows): AnalysisCauses | null {
  const found = explain(rows, before, "cost");
  if (!found) return null;
  const list = found.list.slice(0, MAX_CAUSES);
  return { ...found, list, rest: found.rest + found.list.slice(MAX_CAUSES).reduce((a, x) => a + x.change, 0) };
}

/**
 * The range's figures in one pass over its rows without filters: the totals Usage and Failures count, each session's
 * cost and requests as Requests counts them, the cost of each model, key, agent and folder, and the failed and blocked
 * requests of each cause; then the cost by bucket, the previous period's totals, and what moved the cost since.
 */
function rangePass(
  { ledger, ui, win, clock }: ViewContext,
  tb: RowTable,
  now: number,
): Pick<HubData, "usage" | "causes" | "spend" | "failures" | "sessions"> {
  const rows = select(tb, win);
  const acc = emptyAcc();
  const to = [acc];
  const sessions = new Map<number, { cost: CostSum; calls: number; row: number }>();
  const [models, keys, agents] = [new SpentBy(tb.model), new SpentBy(tb.key), new SpentBy(tb.agent)];
  let noSessionCalls = 0;
  let noSessionRow = -1;
  const noSessionCost = new CostSum();
  const causes = new Map<CauseId, CauseCount>();
  const swaps = new Map<string, Swap>();
  const count = (i: number, blocked: boolean) => {
    const cause = classify(tb, i);
    const advice = CAUSES[cause].advice;
    if (advice !== "fix" && advice !== "watch") return;
    let c = causes.get(cause);
    if (!c) causes.set(cause, (c = { cause, failed: 0, blocked: 0, last: 0 }));
    if (blocked) c.blocked++;
    else c.failed++;
    c.last = tb.t[i];
  };
  const { idx } = rows;
  for (let k = 0; k < idx.length; k++) {
    const i = idx[k];
    add(to, tb, i);
    if (isProbe(tb, i)) continue;
    if (isRejected(tb, i)) {
      count(i, true);
      continue;
    }
    // Counted as Failures counts them: a try handed on and a cancelled request are no failed request.
    if (!tb.handedOn[i] && !tb.canceled[i] && isFailed(tb, i)) count(i, false);
    const cost = costAt(tb, i);
    models.add(i, cost);
    keys.add(i, cost);
    agents.add(i, cost);
    const sid = tb.session.ids[i];
    const calls = isRequest(tb, i) ? tb.weight(i) : 0;
    if (calls && answeredByOther(tb, i)) swapOf(swaps, tb, i).n += calls;
    if (sid === 0) {
      noSessionCalls += calls;
      noSessionRow = i;
      costInto(noSessionCost, tb, i);
      continue;
    }
    let s = sessions.get(sid);
    if (!s) sessions.set(sid, (s = { cost: new CostSum(), calls: 0, row: i }));
    costInto(s.cost, tb, i);
    s.calls += calls;
  }
  const st = finish(acc);
  const prevWin = previousWindow(ui, win, clock, now);
  const prevRows = prevWin && select(tb, prevWin);
  const prev = prevRows && total(prevRows);
  const trend = series(rows, win);

  // A folder is known by its sessions, so their costs add up to its.
  const folders = new Map<string, Spent>();
  const inFolder = (folder: string, row: number, cost: number) =>
    folders.set(folder, { row, cost: (folders.get(folder)?.cost ?? 0) + cost });
  const spentIn = [...sessions.values()].map((x) => ({ ...x, cost: x.cost.value() }));
  for (const x of spentIn) inFolder(tb.folder(x.row), x.row, x.cost);
  if (noSessionRow >= 0) inFolder("", noSessionRow, noSessionCost.value());
  const top = spentIn
    .sort((a, b) => b.cost - a.cost || b.calls - a.calls)
    .slice(0, MAX_SESSIONS)
    .map(({ row, cost, calls }) => {
      const id = tb.session.at(row);
      return {
        id,
        title: tb.titles.sessions.get(id) ?? "",
        folder: tb.folder(row),
        agent: tb.agentName.at(row) || tb.agent.at(row),
        cost,
        calls,
      };
    });
  let topCause: CauseCount | null = null;
  for (const c of causes.values()) {
    const n = c.failed + c.blocked;
    const best = topCause ? topCause.failed + topCause.blocked : -1;
    if (n > best || (n === best && topCause && c.last > topCause.last)) topCause = c;
  }

  let swapped = 0;
  let topSwap: Swap | null = null;
  for (const s of swaps.values()) {
    swapped += s.n;
    if (!topSwap || s.n > topSwap.n) topSwap = s;
  }

  return {
    usage: {
      kpi: { cost: st.cost, calls: st.calls, tokens: st.tokens, hitRate: st.hitRate, unpriced: st.unpriced },
      prev:
        prevWin && prev
          ? { label: prevWin.label, cost: prev.cost, calls: prev.calls, tokens: prev.tokens, hitRate: prev.hitRate }
          : null,
      month: monthProjection(ledger, {}, now),
      bucket: trend.bucket,
      trend: trend.buckets.map((b) => ({ time: b.time, cost: sig(b.cost), calls: b.calls })),
    },
    causes: prevRows && prev?.cost && st.cost ? costCauses(rows, prevRows) : null,
    spend: {
      model: spendOf(tb, "model", models.entries()),
      folder: spendOf(tb, "folder", folders.values()),
      callerKey: spendOf(tb, "callerKey", keys.entries()),
      agent: spendOf(tb, "agent", agents.entries()),
    },
    failures: {
      requests: st.calls,
      failed: st.errors,
      blocked: st.rejected,
      retriedOk: st.retriedOk,
      canceled: st.canceled,
      rate: st.failureRate,
      prev: prevWin && prev?.calls ? { label: prevWin.label, rate: prev.failureRate } : null,
      topCause: topCause ? { cause: topCause.cause, failed: topCause.failed, blocked: topCause.blocked } : null,
      answeredByOther: topSwap && {
        requests: swapped,
        model: topSwap.model,
        served: topSwap.served,
        most: topSwap.n,
      },
    },
    sessions: {
      count: sessions.size,
      top,
      noSession: { calls: noSessionCalls, cost: noSessionCost.value() },
    },
  };
}

const accountScope = (a: AccountState): HubScope => ({
  kind: "account",
  id: a.id,
  name: ownName(a),
  provider: a.providerName,
});

function accountsPanel(
  states: AccountStates | null,
  needs: readonly NeedItem[],
  load: PanelLoad,
  error: string,
  now: number,
): HubAccounts {
  if (!states) return { load, ...(error ? { error } : {}), on: 0, off: 0, cooling: 0, attention: 0, bars: [], top: [] };
  const on = states.accounts.filter((a) => !isInactive(a));
  const bars: PanelBar[] = [];
  for (const a of on) {
    const w = topWindow(a, now);
    if (!w) continue;
    const out = windowRunOut(w, now);
    bars.push({
      id: a.id,
      name: ownName(a),
      provider: a.providerName,
      window: w.name,
      used: w.used,
      resetsAt: w.resetsAt,
      runsOutAt: out === null ? null : w.etaAt || null,
      status: w.status,
    });
  }
  bars.sort((a, b) => b.used - a.used);
  return {
    load,
    on: on.length,
    off: states.accounts.length - on.length,
    cooling: on.filter((a) => isCooling(a, now)).length,
    attention: needs.filter((x) => x.scope.kind === "account" && asksReader(x)).length,
    bars: bars.slice(0, MAX_BARS),
    top: [],
  };
}

/** The accounts with the most cost in the range. */
function costliestAccounts(tb: RowTable, win: TimeWindow): HubAccounts["top"] {
  return group(select(tb, win), "account")
    .filter((x) => x.id && x.stat.cost > 0)
    .sort((a, b) => b.stat.cost - a.stat.cost)
    .slice(0, MAX_BARS)
    .map((x) => ({ id: x.id, name: x.name, provider: x.extra, cost: sig(x.stat.cost) }));
}

function keysPanel(keys: readonly KeyNow[] | null, load: PanelLoad, error: string, now: number): HubKeys {
  const none = { total: 0, off: 0, limited: 0, near: 0, bars: [] };
  if (!keys) return { load: load === "ok" ? "unavailable" : load, ...(error ? { error } : {}), ...none };
  const bars: PanelBar[] = [];
  for (const k of keys) {
    const tight = tightestLimit(k);
    if (!tight) continue;
    const { limit: l, tokens, pct } = tight;
    let status: PanelBar["status"] = "ok";
    if (l.spent || pct >= 100) status = "danger";
    else if (pct >= 80) status = "warn";
    bars.push({
      id: k.id,
      name: k.name,
      provider: "",
      window: l.period,
      used: pct,
      amount: { used: tokens ? l.tokens : l.cost, limit: (tokens ? l.tokenLimit : l.costLimit) || 0, tokens },
      resetsAt: l.reset,
      runsOutAt: tokens ? l.tokensRunOutAt : l.runsOutAt,
      status,
    });
  }
  bars.sort((a, b) => b.used - a.used);
  return {
    load: "ok",
    total: keys.length,
    off: keys.filter((k) => k.off).length,
    limited: keys.filter((k) => k.limits.some(capped)).length,
    near: keys.filter((k) => nearBudget(k, now)).length,
    bars: bars.slice(0, MAX_BARS),
  };
}

/* ------------------------------ Events ------------------------------ */

/** The first time of each model in the ledger, kept in Ledger.memos. */
interface FirstModels {
  tb: RowTable;
  version: number;
  first: Map<string, number>;
}

/**
 * The time of each model's first request in the ledger. Built once over every row, then only the rows of the hours
 * changed since are read again: no row before them changed, so a model first seen there keeps its time.
 */
export function firstModels(ledger: LedgerReader): ReadonlyMap<string, number> {
  const tb = ledger.rowsFor([]);
  const memo = ledger.memos.get(MEMO_FIRST_MODELS) as FirstModels | undefined;
  const from = memo?.tb === tb ? ledger.changedFrom(memo.version) : -Infinity;
  if (memo && from === Infinity) return memo.first;
  const first = memo && from > -Infinity ? memo.first : new Map<string, number>();
  for (const [m, t] of first) if (t >= from) first.delete(m);
  // Rows are in time order, so a model's first row read here is its first since `from`.
  const seen = new Uint8Array(tb.model.values.length);
  for (let i = tb.lowerBound(from); i < tb.n; i++) {
    const id = tb.model.ids[i];
    if (seen[id] || !isUsage(tb, i)) continue;
    seen[id] = 1;
    const m = tb.model.values[id];
    if (m && !first.has(m)) first.set(m, tb.t[i]);
  }
  ledger.memos.set(MEMO_FIRST_MODELS, { tb, version: ledger.version, first });
  return first;
}

const budgetText = (err: string): boolean => /budget/i.test(err);

/** An event as it is gathered, its time as a number. */
type Timed = HubEvent & { ms: number };

/**
 * The events of the last 7 days, newest first; the page lists the first MAX_EVENTS. Each kind comes from data the plugin already has.
 */
function events(
  ledger: LedgerReader,
  tb: RowTable,
  needs: NowData,
  states: AccountStates | null,
  keys: readonly KeyNow[] | null,
  decisions: HubOptions["decisions"],
  now: number,
): HubEvent[] {
  const since = now - EVENTS_BACK;
  const out: Timed[] = [];
  const push = (ms: number | null, e: HubEvent) => {
    if (ms !== null && Number.isFinite(ms) && ms >= since && ms <= now) out.push({ ...e, ms });
  };
  const clock = tb.clock;

  // Failures items: opened, and closed as working again or quiet. One switched off or removed is noted on its opening,
  // as magpie's list says when it was.
  for (const a of [...needs.open, ...needs.resolved]) {
    const scope: HubScope = { kind: a.scope.kind, id: a.scope.id, name: a.scope.name, provider: a.scope.provider };
    const base = { scope, cause: a.cause, attentionId: a.id, ...(a.model ? { model: a.model } : {}) };
    const closed = a.closed === "off" || a.closed === "removed" ? { closed: a.closed } : {};
    push(Date.parse(a.first), { at: a.first, kind: "itemOpened", ...base, ...closed });
    if (a.closedAt && (a.closed === "recovered" || a.closed === "quiet"))
      push(Date.parse(a.closedAt), {
        at: a.closedAt,
        kind: a.closed === "recovered" ? "itemRecovered" : "itemQuiet",
        ...base,
      });
  }

  if (states) {
    const read = new Set<string>();
    for (const a of states.accounts) {
      const scope = accountScope(a);
      // A stopping window's history: each time it read 0% left, and the reading that had room again after.
      if (!read.has(a.quotaKey)) {
        read.add(a.quotaKey);
        for (const [name, points] of states.history.get(a.quotaKey) || []) {
          if (!a.stops.has(name)) continue;
          let empty = false;
          let prevLeft = Number.POSITIVE_INFINITY;
          for (const p of cyclePoints(points)) {
            if (p.left <= 0 && prevLeft > 0) {
              empty = true;
              push(p.at, { at: localStamp(p.at, clock), kind: "quotaOut", scope, window: name });
            } else if (p.left > 0 && empty) {
              empty = false;
              push(p.at, { at: localStamp(p.at, clock), kind: "quotaBack", scope, window: name });
            }
            prevLeft = p.left;
          }
        }
      }
      // Tries at a limit less than HIT_GAP apart are one episode; an open Failures item already says so.
      if (a.attention || !a.hitTimes.length) continue;
      let start = a.hitTimes[0];
      let n = 0;
      for (let k = 0; k < a.hitTimes.length; k++) {
        const t = a.hitTimes[k];
        if (k > 0 && t - a.hitTimes[k - 1] > HIT_GAP) {
          push(start, { at: localStamp(start, clock), kind: "rateLimited", scope, n });
          start = t;
          n = 0;
        }
        n++;
      }
      push(start, { at: localStamp(start, clock), kind: "rateLimited", scope, n });
    }
  }

  // A gateway key's requests blocked by its budget: the first of each cycle, and the reset after it, when the key's
  // limits say when their cycles began.
  const blocks = new Map<string, { name: string; times: number[] }>();
  for (let i = tb.lowerBound(since); i < tb.n; i++) {
    if (!isRejected(tb, i) || isProbe(tb, i) || !tb.err.derived(budgetText, i) || classify(tb, i) !== "yourLimits")
      continue;
    const id = DIMENSIONS.callerKey.id(tb, i);
    let b = blocks.get(id);
    if (!b) blocks.set(id, (b = { name: DIMENSIONS.callerKey.name(tb, i), times: [] }));
    b.times.push(tb.t[i]);
  }
  const keyById = new Map((keys || []).map((k) => [k.id, k]));
  for (const [id, b] of blocks) {
    const k = keyById.get(id);
    const scope: HubScope = { kind: "key", id, name: k?.name || b.name, provider: "" };
    const limits = (k?.limits || []).filter(capped);
    const period = (limits.find((l) => l.spent) ?? limits[0])?.period ?? "";
    const starts = limits
      .map((l) => ({ at: Date.parse(l.start || ""), period: l.period }))
      .filter((s) => Number.isFinite(s.at))
      .sort((x, y) => x.at - y.at);
    let last = Number.NEGATIVE_INFINITY;
    for (const t of b.times) {
      const reset = starts.find((s) => s.at > last && s.at <= t);
      if (last === Number.NEGATIVE_INFINITY || reset) {
        if (reset && last > Number.NEGATIVE_INFINITY)
          push(reset.at, { at: localStamp(reset.at, clock), kind: "keyLimitReset", scope, window: reset.period });
        push(t, { at: localStamp(t, clock), kind: "keyLimitHit", scope, window: reset?.period ?? period });
      }
      last = t;
    }
    const after = starts.find((s) => s.at > last);
    if (after) push(after.at, { at: localStamp(after.at, clock), kind: "keyLimitReset", scope, window: after.period });
  }

  // Models' first requests, a day's as one event, unless on the ledger's first day, when every model is new to it.
  if (tb.n) {
    const firstDay = tb.t[0] + DAY;
    const byDay = new Map<string, [string, number][]>();
    for (const first of firstModels(ledger)) {
      const t = first[1];
      if (t < firstDay || t < since || t > now) continue;
      const day = localDate(0, t, clock);
      const list = byDay.get(day);
      if (list) list.push(first);
      else byDay.set(day, [first]);
    }
    for (const list of byDay.values()) {
      const [model, t] = list.sort((a, b) => b[1] - a[1])[0];
      push(t, {
        at: localStamp(t, clock),
        kind: "newModel",
        scope: { kind: "model", id: model, name: model, provider: "" },
        ...(list.length > 1 ? { models: list.map(([m]) => m) } : {}),
      });
    }
  }

  // Each pair of models once, on the last day it happened, so that one that goes on leaves room for the rest.
  const swaps = new Map<string, Swap & { day: string; row: number }>();
  for (let i = tb.lowerBound(since); i < tb.n; i++) {
    if (!answeredByOther(tb, i) || !isRequest(tb, i) || tb.t[i] > now) continue;
    const day = tb.day.at(i);
    const s = swapOf(swaps, tb, i, { day, row: i });
    if (s.day !== day) Object.assign(s, { day, row: i, n: 0 });
    s.n += tb.weight(i);
  }
  for (const { model, served, n, day, row } of swaps.values()) {
    const at = tb.t[row];
    const scope: HubScope = { kind: "model", id: model, name: model, provider: "" };
    push(at, { at: localStamp(at, clock), kind: "answeredByOther", scope, served, n, day });
  }

  for (const d of decisions?.(since) || []) {
    push(d.at, {
      at: localStamp(d.at, clock),
      kind: "aiChange",
      scope: { kind: "thread", id: d.thread.id, name: d.thread.title, provider: "" },
      action: { id: d.actionId, title: d.title, status: d.status, undo: d.undo },
    });
  }

  return out.sort((a, b) => b.ms - a.ms).map(({ ms: _, ...e }) => e);
}

/* ------------------------------ For the AI ------------------------------ */

/** The accounts and keys now and what needs the user, waiting for every read. */
async function readNow(ctx: ViewContext, spans: (now: number) => TimeWindow[] = () => []) {
  const { magpie, ledger } = ctx;
  const [quotas, accList, history, trace, gk] = await Promise.all([
    magpie
      .quotas()
      .then((q) => q.data ?? NO_QUOTAS)
      .catch(debugFallback("read magpie's quotas", NO_QUOTAS)),
    typeof magpie.accounts === "function"
      ? magpie
          .accounts()
          .then((r) => (Array.isArray(r?.data) ? r.data : null))
          .catch(debugFallback("read magpie's accounts", null))
      : null,
    typeof magpie.quotasHistory === "function"
      ? magpie
          .quotasHistory()
          .then((r) => (r?.data?.length ? r.data : NO_HISTORY))
          .catch(debugFallback("read magpie's quota history", NO_HISTORY))
      : NO_HISTORY,
    fetchTrace(magpie, ledger),
    gatewayKeys(magpie),
  ]);
  const now = Date.now();
  const own = spans(now);
  const states = accountStates(ledger, { quotas, accList, history, trace }, now, own);
  const keys = states.keyStates(gk);
  const needs = mergeNeeds({ open: states.needs.open, accounts: states.accounts, keys, now });
  return { now, own, states, keys, needs };
}

/** What needs the user now, for the AI's tools and the copied packet, without threads. */
export const hubNeeds = async (ctx: ViewContext): Promise<NeedItem[]> => (await readNow(ctx)).needs;

/** What the automatic review judges, and the accounts it judges it by. */
export async function reviewFacts(ctx: ViewContext) {
  const { ledger } = ctx;
  const { now, own, states, keys, needs } = await readNow(ctx, (at) => [{ start: at - EVENTS_BACK, end: at + 1 }]);
  const tb = ledger.rowsFor([...states.spans, ...own]);
  const happened = events(ledger, tb, states.needs, states, keys, undefined, now);
  const incidents = [...errorItems(tb, needs, now), ...eventItems(happened, needs, now)];
  return { needs, incidents, accounts: states.accounts };
}

/**
 * Requests that ended failed in the hour before `now` under the filters, whatever the range: the AI reads failures
 * spread thinly over many accounts from it, which no needs-you item names.
 */
export function failedLastHour({ ledger, ui }: ViewContext, now = Date.now()): number {
  const hour = { start: now - HOUR, end: now + 1 };
  const tb = ledger.rowsFor([hour]);
  const { idx } = select(tb, hour, filtersOf(ui));
  let n = 0;
  for (let k = 0; k < idx.length; k++) if (isRequest(tb, idx[k]) && isFailed(tb, idx[k])) n++;
  return n;
}

/** Where the page shows an item, as the AI names it. */
const AI_VIEW: Record<NeedItem["kind"], string> = {
  cause: "Failures & retries",
  usedUp: "Accounts & limits",
  runsOut: "Accounts & limits",
  failedTries: "Accounts & limits",
  cooling: "Accounts & limits",
  nearLimit: "Accounts & limits",
  keySpent: "Accounts & limits",
  keyRunsOut: "Accounts & limits",
  keyNear: "Accounts & limits",
  otherModel: "Model checks",
  aiCards: "AI assistant",
  errors: "Failures & retries",
  event: "Overview",
};

/** An item as the AI tools and the copied packet describe it: in English, as only a model reads it. */
export function needForAi(x: NeedItem, names: AccountNames | null) {
  let who = x.scope.name;
  if (x.scope.kind === "account") who = `${x.scope.provider} · ${accountForAi(names, x.scope.id, x.scope.name)}`;
  else if (x.scope.kind === "key") who = `gateway key ${x.scope.name}${x.model ? ` · ${x.model}` : ""}`;
  const window = x.window || "";
  const what: Record<NeedItem["kind"], string> = {
    cause: x.cause ? `${CAUSES[x.cause].label}${x.ongoing ? ", still happening" : ""}` : "",
    usedUp: `${window} used up`,
    runsOut: `${window} runs out before its reset`,
    failedTries: `${x.n} failed tries in the last hour`,
    cooling: "cooling down",
    nearLimit: `${window} ${x.pct}% used`,
    keySpent: `${window} limit used up`,
    keyRunsOut: `${window} limit runs out before its reset`,
    keyNear: `${window} limit ${x.pct}% used`,
    otherModel: `${x.model} answers like ${x.like}, by a model check`,
    aiCards: `${x.n} AI changes wait for confirmation`,
    errors: `${x.cause ? CAUSES[x.cause].label : ""}: ${x.failures?.failed ?? 0} failed, ${x.failures?.rescued ?? 0} handed on`,
    event: x.event?.kind ?? "",
  };
  let when: { since?: string; last?: string; at?: string } = {};
  if (x.kind === "cause") when = { since: x.first, last: x.last };
  else if (x.at) when = { at: x.at };
  return {
    kind: x.kind,
    level: x.level,
    who,
    what: what[x.kind],
    ...when,
    ...(x.reset && x.kind !== "usedUp" && x.kind !== "keySpent" ? { resets: x.reset } : {}),
    ...(x.spare ? { otherAccountsWithRoom: x.spare } : {}),
    view: AI_VIEW[x.kind],
  };
}
