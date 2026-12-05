// Overview: totals, the time series, rankings by key, model, provider, agent and account, and
// risk alerts.

import { type AccountNames, accountName } from "../../shared/accountNames.ts";
import { attentionWho, CAUSES } from "../../shared/causes.ts";
import type { DimensionId, FilterKey } from "../../shared/constants.ts";
import { DAY, FILTERS, HOUR, NONE_KEY, SPLITS } from "../../shared/constants.ts";
import { onlyFilterValue } from "../../shared/filters.ts";
import { t } from "../../shared/i18n.ts";
import type { FilterState, Stat, TimeWindow } from "../../shared/types.ts";
import { CostSum, costInto } from "../cost.ts";
import { BIG_WRITE } from "../ledger/rollup.ts";
import type { LedgerReader, RowTable } from "../ledger.ts";
import { accountNames } from "../lookup.ts";
import type { QuotasResponse } from "../magpie.ts";
import type { Acc, Bucket, Rows, SplitValue } from "../stats.ts";
import {
  add,
  collectLatency,
  DIMENSIONS,
  emptyAcc,
  filterRows,
  finish,
  group,
  isFailed,
  isRequest,
  isUsage,
  select,
  series,
} from "../stats.ts";
import type { DayClock } from "../util.ts";
import { addDays, dayStart, localDate, localStamp } from "../util.ts";
import { attentionSpan, needsYou } from "./attention.ts";
import { previousWindow } from "./baseline.ts";
import { eventOf, fetchAccounts, gatewayKeys, headWindow, isAnomaly, mergeQuotas, oneOf, pace, sig } from "./common.ts";
import { filtersOf } from "./filter.ts";
import type {
  BigWrite,
  FilterValues,
  GatewayKeysResult,
  KeyBreakdown,
  KeyBreakdownBrief,
  KeyDetail,
  MonthProjection,
  NamedStat,
  NowData,
  OverviewAlert,
  OverviewData,
  SeriesOrder,
  ShareStat,
  ViewContext,
} from "./types.ts";

const MAX_SERIES = 8;

/** magpie's full days before today that the month-end projection takes its daily rate from, with today so far. */
const RATE_DAYS = 7;

/** Start of magpie's calendar month at `now`. */
const monthStart = (clock: DayClock, now: number): number =>
  dayStart(`${localDate(0, now, clock).slice(0, 8)}01`, clock);

/**
 * Spend of magpie's current calendar month and a projection to its end: the cost so far plus, for
 * the time left, the cost per day of the last RATE_DAYS of magpie's days and today so far, or of the
 * days since the ledger's oldest when it holds fewer. A recent rate follows a change in usage sooner
 * than the month's average, and has data on the month's first days. Both windows start at the start
 * of one of magpie's days, which no rollup entry spans, so their rows need no readying.
 */
export function monthProjection(ledger: LedgerReader, filters: FilterValues, now = Date.now()): MonthProjection {
  const tb = ledger.rowsFor([]);
  const clock = ledger.clock;
  const today = ledger.date(0, now);
  const first = `${today.slice(0, 8)}01`;
  // 31 days after the first of a month is always in the next month.
  const end = dayStart(`${addDays(first, 31).slice(0, 8)}01`, clock);
  const monthFrom = monthStart(clock, now);
  let rateFrom = dayStart(addDays(today, -RATE_DAYS), clock);
  if (ledger.oldest) rateFrom = Math.max(rateFrom, dayStart(ledger.oldest, clock));
  const spentSum = new CostSum();
  const rateSum = new CostSum();
  const { idx } = select(tb, { start: Math.min(monthFrom, rateFrom), end: now + 1 }, filters);
  for (let k = 0; k < idx.length; k++) {
    const i = idx[k];
    if (!isUsage(tb, i)) continue;
    if (tb.t[i] >= monthFrom) costInto(spentSum, tb, i);
    if (tb.t[i] >= rateFrom) costInto(rateSum, tb, i);
  }
  const spent = spentSum.value();
  const rateDays = Math.max(0, now - rateFrom) / DAY;
  const dailyRate = rateDays > 0 ? rateSum.value() / rateDays : 0;
  const daysLeft = Math.max(0, end - now) / DAY;
  return { month: today.slice(0, 7), spent, dailyRate, rateDays, daysLeft, projected: spent + dailyRate * daysLeft };
}

/** The sum of `m` under `k`, added when missing. */
function sumAt(m: Map<string, CostSum>, k: string): CostSum {
  let s = m.get(k);
  if (!s) m.set(k, (s = new CostSum()));
  return s;
}

const orderCache = new WeakMap<LedgerReader, { version: number; value: SeriesOrder }>();

/** The window seriesOrder() ranks by. */
const orderWindow = (now: number): TimeWindow => ({ start: now - 30 * DAY, end: now + 1 });

/**
 * Series colors follow entities, not ranks: a fixed order per dimension by 30-day cost, cached per
 * ledger version. `tb` is the ledger's rows readied for orderWindow(now).
 */
function seriesOrder(ledger: LedgerReader, tb: RowTable, now: number): SeriesOrder {
  const hit = orderCache.get(ledger);
  if (hit && hit.version === ledger.version) return hit.value;
  const { idx } = select(tb, orderWindow(now));
  const specs = SPLITS.map((d) => ({
    key: d,
    idOf: DIMENSIONS[d].id,
    map: new Map<string, { id: string; cost: CostSum; calls: number }>(),
  }));
  for (let k = 0; k < idx.length; k++) {
    const i = idx[k];
    const usage = isUsage(tb, i);
    const call = isRequest(tb, i) ? tb.weight(i) : 0;
    for (let j = 0; j < specs.length; j++) {
      const spec = specs[j];
      const id = spec.idOf(tb, i);
      let entry = spec.map.get(id);
      if (!entry) {
        entry = { id, cost: new CostSum(), calls: 0 };
        spec.map.set(id, entry);
      }
      if (usage) costInto(entry.cost, tb, i);
      entry.calls += call;
    }
  }
  const value = Object.fromEntries(
    specs.map((spec) => [
      spec.key,
      [...spec.map.values()]
        .map((x) => ({ id: x.id, cost: x.cost.value(), calls: x.calls }))
        .sort((a, b) => b.cost - a.cost || b.calls - a.calls)
        .slice(0, MAX_SERIES)
        .map((x) => x.id),
    ]),
  ) as SeriesOrder;
  orderCache.set(ledger, { version: ledger.version, value });
  return value;
}

/**
 * Split ids the trend chart can draw: the window's top MAX_SERIES by cost, requests or tokens,
 * ranked as the page ranks them. The page draws the rest as "Other" from the bucket total.
 */
function chartIds(list: readonly { id: string; cost: number; calls: number; tokens: number }[]): Set<string> {
  const ids = new Set<string>();
  for (const m of ["cost", "calls", "tokens"] as const) {
    const top = list
      .filter((x) => x[m] > 0)
      .sort((a, b) => b[m] - a[m])
      .slice(0, MAX_SERIES);
    for (const x of top) ids.add(x.id);
  }
  return ids;
}

/** Days in the period, for the daily average cost; "all" counts from the ledger's first row. */
function daysOf(win: TimeWindow, ui: FilterState, tb: RowTable): number | null {
  if (ui.range === "all") return tb.n ? Math.max(1, (win.end - tb.t[0]) / DAY) : null;
  return (win.end - win.start) / DAY;
}

/** The window of the failures overviewAlerts() counts. */
const alertWindow = (now: number): TimeWindow => ({ start: now - HOUR, end: now + 1 });

/**
 * Alerts above the overview: what needs the reader now (attention.ts), whatever the filters; failures in the last
 * hour that no needs-you item names; accounts low on quota; keys near their budget.
 */
function overviewAlerts(
  tb: RowTable,
  filters: FilterValues,
  quotas: QuotasResponse,
  gk: GatewayKeysResult,
  needs: NowData,
  names: AccountNames,
  now = Date.now(),
): OverviewAlert[] {
  const alerts: OverviewAlert[] = [];
  const worst = needs.open[0];
  if (worst) {
    const item = `${attentionWho(worst, names)} ${t(CAUSES[worst.cause].short)}`;
    const n = needs.open.length;
    alerts.push({
      level: "danger",
      text: n === 1 ? t("1 thing needs you: {item}", { item }) : t("{n} things need you: {item}", { n, item }),
      to: { view: "anomalies" },
    });
  }
  const lastHour = select(tb, alertWindow(now), filters);
  const recentErrs = filterRows(lastHour, (tb, i) => isRequest(tb, i) && isFailed(tb, i)).idx;
  const named = new Set(needs.open.filter((a) => a.scope.kind === "account").map((a) => a.scope.id));
  let unnamed = 0;
  for (let k = 0; k < recentErrs.length; k++) if (!named.has(DIMENSIONS.account.id(tb, recentErrs[k]))) unnamed++;
  if (unnamed >= 3) {
    alerts.push({
      level: "warn",
      text: t("Requests failed in the last hour: {n}", { n: unnamed }),
      to: { view: "anomalies", period: "hours", hours: 1 },
    });
  }
  // Accounts whose headline on the accounts view is low.
  const lowQuotas: { name: string; left: number }[] = [];
  for (const x of mergeQuotas(quotas.data).values()) {
    if (filters.provider && x.provider !== filters.provider) continue;
    const top = headWindow(
      x.windows.map((w) => pace(w, now)),
      (p) => p,
    );
    if (top?.status === "danger")
      lowQuotas.push({
        name: accountName(names, `${x.provider}/${x.user || ""}`, x.alias?.trim() || x.user || x.provider),
        left: Math.round((100 - top.used) * 10) / 10,
      });
  }
  if (lowQuotas.length) {
    lowQuotas.sort((a, b) => a.left - b.left);
    alerts.push({
      level: "warn",
      text: t("Account quota ≤ 15% remaining: {n} ({name} only {left}% left)", {
        n: lowQuotas.length,
        name: lowQuotas[0].name,
        left: lowQuotas[0].left,
      }),
      to: { view: "accounts" },
    });
  }
  const hotKeys: { name: string; pct: number; spent: boolean }[] = [];
  for (const k of gk.keys || []) {
    if (k.off || (filters.callerKey && k.id !== filters.callerKey)) continue;
    for (const l of k.limits) {
      if (!l.costLimit) continue;
      const ratio = l.cost / l.costLimit;
      if (l.spent || ratio >= 0.8) hotKeys.push({ name: k.name, pct: Math.round(ratio * 100), spent: l.spent });
    }
  }
  if (hotKeys.length) {
    hotKeys.sort((a, b) => b.pct - a.pct);
    alerts.push({
      level: hotKeys[0].spent ? "danger" : "warn",
      text: hotKeys[0].spent
        ? t("Gateway key budget ≥ 80% used: {n} ({name} exhausted)", { n: hotKeys.length, name: hotKeys[0].name })
        : t("Gateway key budget ≥ 80% used: {n} ({name} {pct}%)", {
            n: hotKeys.length,
            name: hotKeys[0].name,
            pct: hotKeys[0].pct,
          }),
      to: { view: "accounts" },
    });
  }
  return alerts;
}

interface DimBucket {
  id: string;
  name: string;
  extra: string;
  acc: Acc;
}

interface KeyAgg extends DimBucket {
  models: Map<string, DimBucket>;
  providers: Map<string, DimBucket>;
  accounts: Map<string, DimBucket>;
  agents: Map<string, DimBucket>;
}

/** The totals of bucket `id` of `m`, added when new with dimension `dim`'s name and extra of row i. */
function bucketAcc(m: Map<string, DimBucket>, id: string, dim: DimensionId, tb: RowTable, i: number): Acc {
  let b = m.get(id);
  if (!b) {
    const d = DIMENSIONS[dim];
    b = { id, name: d.name(tb, i), extra: d.extra?.(tb, i) || "", acc: emptyAcc() };
    m.set(id, b);
  }
  return b.acc;
}

/** The figures of a ranking row (NamedStat). */
const rankRow = (id: string, name: string, s: Stat): NamedStat => ({
  id,
  name,
  cost: s.cost,
  calls: s.calls,
  tokens: s.tokens,
  errors: s.errors,
});

function finishBuckets(
  m: Map<string, DimBucket>,
): { id: string; name: string; extra: string; stat: ReturnType<typeof finish> }[] {
  return [...m.values()]
    .map((b) => ({ id: b.id, name: b.name, extra: b.extra, stat: finish(b.acc) }))
    .sort((a, b) => b.stat.cost - a.stat.cost || b.stat.calls - a.stat.calls);
}

function toShareStats(m: Map<string, DimBucket>, totalCost: number): ShareStat[] {
  return finishBuckets(m).map((x) => ({
    ...x.stat,
    id: x.id,
    name: x.name,
    extra: x.extra,
    share: totalCost ? x.stat.cost / totalCost : 0,
  }));
}

function emptyBreakdown(id: string, bucket: Bucket): KeyBreakdown {
  return { id, bucket, first: null, last: null, models: [], providers: [], accounts: [], agents: [] };
}

/** Accounts are accumulated only for the expanded key, so other keys' breakdowns list none. */
function breakdownOf(ka: KeyAgg, bucket: Bucket, clock: DayClock): KeyBreakdown {
  const stat = finish(ka.acc);
  return {
    id: ka.id,
    bucket,
    first: stat.first ? localStamp(stat.first, clock) : null,
    last: stat.last ? localStamp(stat.last, clock) : null,
    models: toShareStats(ka.models, stat.cost),
    providers: toShareStats(ka.providers, stat.cost),
    accounts: toShareStats(ka.accounts, stat.cost),
    agents: toShareStats(ka.agents, stat.cost),
  };
}

function briefOf(b: KeyBreakdown): KeyBreakdownBrief {
  return {
    id: b.id,
    bucket: b.bucket,
    first: b.first,
    last: b.last,
    models: b.models.map((m) => ({
      id: m.id,
      name: m.name,
      cost: sig(m.cost),
      share: sig(m.share),
      calls: m.calls,
      tokens: m.tokens,
      hitRate: m.hitRate === null ? null : sig(m.hitRate),
      errors: m.errors,
    })),
    providers: b.providers.map((p) => ({ id: p.id, name: p.name, cost: sig(p.cost), calls: p.calls })),
    agents: b.agents.map((g) => ({ id: g.id, name: g.name, cost: sig(g.cost), share: sig(g.share), calls: g.calls })),
  };
}

/** Extra overview section for a selected gateway key: its accounts (and its share of each), settings, limits and recent failures. */
function keyDetail(ctx: ViewContext, rows: Rows, gk: GatewayKeysResult): KeyDetail {
  const { ui, win } = ctx;
  const { tb } = rows;
  const others = filtersOf(ui);
  delete others.callerKey;
  const accountTotals = new Map(group(select(tb, win, others), "account").map((x) => [x.id, x.stat.cost]));
  // How the key's requests ended: a try handed on ends none, and an account failing behind failover reaches Overview
  // through the needs-you alert.
  const failed = Array.from(filterRows(rows, (tb, i) => !tb.handedOn[i] && isAnomaly(tb, i)).idx);
  return {
    accounts: group(rows, "account")
      .filter((x) => x.id)
      .map((x) => ({
        id: x.id,
        account: x.name,
        providerName: x.extra,
        ...x.stat,
        accountCost: accountTotals.get(x.id) || 0,
      })),
    config: gk.keys ? gk.keys.find((k) => k.id === onlyFilterValue(ui.callerKey)) || null : null,
    configError: gk.error,
    hasAdmin: ctx.magpie.hasAdmin,
    failed: failed
      .slice(-8)
      .reverse()
      .map((i) => eventOf(tb, i)),
    failedTotal: failed.length,
  };
}

/**
 * The ledger spans overview() reads, end exclusive: its window, the previous period, the windows of
 * the series order and the alerts, and magpie's month so far.
 */
export function overviewSpans(ui: FilterState, win: TimeWindow, clock: DayClock, now: number): TimeWindow[] {
  const prev = previousWindow(ui, win, clock, now);
  const month = { start: monthStart(clock, now), end: now + 1 };
  return [win, ...(prev ? [prev] : []), orderWindow(now), alertWindow(now), attentionSpan(now), month];
}

/** `open` expands one row of the key ranking; `trend` is a filter dimension to split the trend by besides SPLITS. */
export async function overview(
  ctx: ViewContext,
  { open = "", trend = "" }: { open?: string; trend?: string } = {},
): Promise<OverviewData> {
  const { magpie, ledger, ui, win } = ctx;
  const [gk, quotas, accList] = await Promise.all([
    gatewayKeys(magpie),
    magpie.quotas().catch((): QuotasResponse => ({ data: [] })),
    fetchAccounts(magpie),
  ]);
  // Rows are read after the awaits: a merge meanwhile may move them.
  const now = Date.now();
  const prev = previousWindow(ui, win, ctx.clock, now);
  const tb = ledger.rowsFor(overviewSpans(ui, win, ctx.clock, now));
  const filters = filtersOf(ui);
  const rows = select(tb, win, filters);
  const prevRows = prev ? select(tb, prev, filters) : null;

  // Single pass over `rows` accumulates totals, split cost, largest cache write, every dimension
  // table, and per-key breakdowns all at once instead of scanning 14+ times.
  const kpiAcc = emptyAcc();
  const modelsMap = new Map<string, DimBucket>();
  const providersMap = new Map<string, DimBucket>();
  const agentsMap = new Map<string, DimBucket>();
  const accountsMap = new Map<string, DimBucket>();
  const keysMap = new Map<string, KeyAgg>();
  const splitCut = ui.split || 0;
  const eveningCost = new CostSum();
  let bigWrite: BigWrite | null = null;

  const { idx } = rows;
  // The totals each row goes into.
  const to: Acc[] = [];
  for (let k = 0; k < idx.length; k++) {
    const i = idx[k];
    let n = 0;
    to[n++] = kpiAcc;
    if (splitCut && tb.t[i] < splitCut && isUsage(tb, i)) costInto(eveningCost, tb, i);
    const cw = tb.cw[i];
    // An entry's cw is its rows' sum; rows writing BIG_WRITE tokens or more are never rolled up.
    if (cw >= BIG_WRITE && tb.entry[i] === 0 && (!bigWrite || cw > bigWrite.tokens)) {
      bigWrite = {
        tokens: cw,
        model: tb.model.at(i),
        keyName: DIMENSIONS.callerKey.name(tb, i),
        t: localStamp(tb.t[i], tb.clock),
        cost: tb.cost[i],
      };
    }

    const kid = DIMENSIONS.callerKey.id(tb, i);
    const mid = tb.model.at(i);
    const pid = tb.provider.at(i);
    const gid = tb.agent.at(i);
    const aid = DIMENSIONS.account.id(tb, i);

    to[n++] = bucketAcc(modelsMap, mid, "model", tb, i);
    to[n++] = bucketAcc(providersMap, pid, "provider", tb, i);
    to[n++] = bucketAcc(agentsMap, gid, "agent", tb, i);
    if (aid) to[n++] = bucketAcc(accountsMap, aid, "account", tb, i);

    let ka = keysMap.get(kid);
    if (!ka) {
      ka = {
        id: kid,
        name: DIMENSIONS.callerKey.name(tb, i),
        extra: "",
        acc: emptyAcc(),
        models: new Map(),
        providers: new Map(),
        accounts: new Map(),
        agents: new Map(),
      };
      keysMap.set(kid, ka);
    }
    to[n++] = ka.acc;
    to[n++] = bucketAcc(ka.models, mid, "model", tb, i);
    to[n++] = bucketAcc(ka.providers, pid, "provider", tb, i);
    if (aid && kid === open) to[n++] = bucketAcc(ka.accounts, aid, "account", tb, i);
    to[n++] = bucketAcc(ka.agents, gid, "agent", tb, i);
    add(to, tb, i, n);
  }
  collectLatency(kpiAcc, rows);

  let compare: OverviewData["compare"] = null;
  let prevKeyCost: Map<string, CostSum> | null = null;
  let prevModelCost: Map<string, CostSum> | null = null;
  if (prev && prevRows) {
    const prevAcc = emptyAcc();
    const toPrev = [prevAcc];
    prevKeyCost = new Map();
    prevModelCost = new Map();
    for (let k = 0; k < prevRows.idx.length; k++) {
      const i = prevRows.idx[k];
      add(toPrev, tb, i);
      if (!isUsage(tb, i)) continue;
      const kid = DIMENSIONS.callerKey.id(tb, i);
      const model = tb.model.at(i);
      costInto(sumAt(prevKeyCost, kid), tb, i);
      costInto(sumAt(prevModelCost, model), tb, i);
    }
    collectLatency(prevAcc, prevRows);
    compare = { label: prev.label, kpi: finish(prevAcc) };
  }

  const kpi = finish(kpiAcc);
  const by: FilterKey | "" = oneOf(FILTERS, trend) && !oneOf(SPLITS, trend) ? trend : "";
  const s = series(rows, win, by ? [...SPLITS, by] : SPLITS);
  const known = gk.keys ? new Set(gk.keys.map((k) => k.id)) : null;
  const split: OverviewData["split"] = splitCut
    ? { evening: eveningCost.value(), night: kpi.cost - eveningCost.value() }
    : null;

  const keyBreakdowns: Record<string, KeyBreakdownBrief> = {};
  const finishedKeys = [...keysMap.values()]
    .map((ka) => {
      const stat = finish(ka.acc);
      const b = breakdownOf(ka, s.bucket, tb.clock);
      keyBreakdowns[ka.id] = briefOf(b);
      const subModels = b.models;
      const top = subModels[0];
      return {
        ...rankRow(ka.id, ka.name, stat),
        avgCost: stat.avgCost,
        hitRate: stat.hitRate,
        rejected: stat.rejected,
        prevCost: prevKeyCost ? prevKeyCost.get(ka.id)?.value() || 0 : null,
        deleted: Boolean(known && ka.id !== NONE_KEY && !known.has(ka.id)),
        topModel: top && stat.cost ? { model: top.id, share: top.cost / stat.cost, count: subModels.length } : null,
      };
    })
    .sort((a, b) => b.cost - a.cost || b.calls - a.calls);

  const data: OverviewData = {
    kpi,
    bucket: s.bucket,
    buckets: s.buckets,
    order: seriesOrder(ledger, tb, now),
    split,
    bigWrite,
    alerts: overviewAlerts(
      tb,
      filters,
      quotas,
      gk,
      needsYou(ledger, tb, accList, quotas.data ?? null, now),
      accountNames(accList),
      now,
    ),
    compare,
    keys: finishedKeys,
    models: finishBuckets(modelsMap)
      .slice(0, 50)
      .map((x) => ({
        ...rankRow(x.id, x.name, x.stat),
        avgCost: x.stat.avgCost,
        hitRate: x.stat.hitRate,
        prevCost: prevModelCost ? prevModelCost.get(x.id)?.value() || 0 : null,
      })),
    providers: finishBuckets(providersMap).map((x) => rankRow(x.id, x.name, x.stat)),
    agents: finishBuckets(agentsMap).map((x) => rankRow(x.id, x.name, x.stat)),
    accounts: finishBuckets(accountsMap).map((x) => ({ ...rankRow(x.id, x.name, x.stat), extra: x.extra })),
    activeKeys: finishedKeys.filter((k) => k.id !== NONE_KEY && k.calls > 0).length,
    totalKeys: gk.keys ? gk.keys.length : null,
    days: daysOf(win, ui, tb),
    month: monthProjection(ledger, filters, now),
    keyBreakdowns,
  };
  const lists = {
    callerKey: data.keys,
    model: data.models,
    provider: data.providers,
    account: data.accounts,
    agent: data.agents,
  };
  const kept: [string, Set<string>][] = SPLITS.map((dim) => [dim, chartIds(lists[dim])]);
  if (by) {
    const values = group(rows, by).map((g) => ({ ...rankRow(g.id, g.name, g.stat), extra: g.extra }));
    const keep = chartIds(values);
    const left = values.filter((x) => !keep.has(x.id));
    const sum = (m: "cost" | "calls" | "tokens") => left.reduce((n, x) => n + x[m], 0);
    data.trend = {
      dim: by,
      items: values.filter((x) => keep.has(x.id)),
      rest: { count: left.length, cost: sum("cost"), calls: sum("calls"), tokens: sum("tokens") },
    };
    kept.push([by, keep]);
  }
  for (const [dim, keep] of kept) {
    for (const b of data.buckets) {
      const parts = b[dim] as Record<string, SplitValue>;
      b[dim] = Object.fromEntries(Object.entries(parts).filter(([id]) => keep.has(id)));
    }
  }
  if (open) {
    const ka = keysMap.get(open);
    data.open = ka ? breakdownOf(ka, s.bucket, tb.clock) : emptyBreakdown(open, s.bucket);
  }
  if (onlyFilterValue(ui.callerKey)) data.key = keyDetail(ctx, rows, gk);
  return data;
}
