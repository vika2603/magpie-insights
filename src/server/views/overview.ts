// Overview: totals, the time series, rankings by key, model, provider, agent and account, and
// risk alerts.
import { NONE_KEY, SPLITS } from "../../shared/constants.ts";
import { t } from "../../shared/i18n.ts";
import type { FilterState, TimeWindow } from "../../shared/types.ts";
import type { Ledger, LedgerRow } from "../ledger.ts";
import type { QuotasResponse } from "../magpie.ts";
import type { Acc, Bucket } from "../stats.ts";
import { add, DIMENSIONS, emptyAcc, finish, group, isFailed, isRejected, select, series } from "../stats.ts";
import { localStamp } from "../util.ts";
import { DAY, eventOf, gatewayKeys, HOUR, isAnomaly, magpieCounts, pace } from "./common.ts";
import { filtersOf } from "./filter.ts";
import type {
  BigWrite,
  FilterValues,
  GatewayKeysResult,
  KeyBreakdown,
  KeyDetail,
  OverviewAlert,
  OverviewData,
  PreviousWindow,
  SeriesOrder,
  ShareStat,
  ViewContext,
} from "./types.ts";

const MAX_SERIES = 8;

/** The previous period of the same length: today against yesterday so far, tonight against the night before, others shifted back. */
export function previousWindow(ui: FilterState, win: TimeWindow, now = Date.now()): PreviousWindow | null {
  const len = win.end - win.start;
  if (ui.range === "all") return null;
  if (ui.range === "today") return { start: win.start - DAY, end: now - DAY, label: t("昨天同时段") };
  if (ui.range === "tonight") return { start: win.start - DAY, end: now - DAY, label: t("前一晚同时段") };
  if (ui.range === "yesterday") return { start: win.start - DAY, end: win.start, label: t("前一天") };
  if (ui.range === "7d") return { start: win.start - 7 * DAY, end: win.start, label: t("前 7 天") };
  if (ui.range === "30d") return { start: win.start - 30 * DAY, end: win.start, label: t("前 30 天") };
  if (ui.range === "24h") return { start: win.start - len, end: win.start, label: t("前 24 小时") };
  if (ui.range === "hours")
    return { start: win.start - len, end: win.start, label: t("前 {n} 小时", { n: String(ui.hours) }) };
  const days = Math.round(len / DAY);
  let label = t("前一段");
  if (!ui.fromAt && !ui.toAt && days >= 1) {
    label = days === 1 ? t("前一天") : t("前 {n} 天", { n: days });
  }
  return {
    start: win.start - len,
    end: win.start,
    label,
  };
}

let orderCache: { ledger: Ledger | null; version: number; value: SeriesOrder | null } = {
  ledger: null,
  version: -1,
  value: null,
};

/** Series colors follow entities, not ranks: a fixed order per dimension by 30-day cost, cached per ledger version. */
function seriesOrder(ledger: Ledger, now = Date.now()): SeriesOrder {
  if (orderCache.ledger === ledger && orderCache.version === ledger.version && orderCache.value)
    return orderCache.value;
  const recent = select(ledger.all(), { start: now - 30 * DAY, end: now + 1 });
  const specs = SPLITS.map((d) => ({
    key: d,
    idOf: DIMENSIONS[d].id,
    map: new Map<string, { id: string; cost: number; calls: number }>(),
  }));
  for (let i = 0; i < recent.length; i++) {
    const r = recent[i];
    const rejected = isRejected(r);
    const cost = rejected ? 0 : r.cost;
    const call = rejected ? 0 : 1;
    for (let j = 0; j < specs.length; j++) {
      const spec = specs[j];
      const id = spec.idOf(r);
      let entry = spec.map.get(id);
      if (!entry) {
        entry = { id, cost: 0, calls: 0 };
        spec.map.set(id, entry);
      }
      entry.cost += cost;
      entry.calls += call;
    }
  }
  const value = Object.fromEntries(
    specs.map((spec) => [
      spec.key,
      [...spec.map.values()]
        .sort((a, b) => b.cost - a.cost || b.calls - a.calls)
        .slice(0, MAX_SERIES)
        .map((x) => x.id),
    ]),
  ) as SeriesOrder;
  orderCache = { ledger, version: ledger.version, value };
  return value;
}

/** Days in the period, for the daily average cost. */
function daysOf(win: TimeWindow, ui: FilterState, rows: readonly LedgerRow[]): number | null {
  if (ui.range === "all") return rows.length ? Math.max(1, (win.end - rows[0].t) / DAY) : null;
  return (win.end - win.start) / DAY;
}

/** Alerts above the overview: failures in the last hour, accounts low on quota, keys near their budget. */
function overviewAlerts(
  all: readonly LedgerRow[],
  filters: FilterValues,
  quotas: QuotasResponse,
  gk: GatewayKeysResult,
  now = Date.now(),
): OverviewAlert[] {
  const alerts: OverviewAlert[] = [];
  const lastHour = select(all, { start: now - HOUR, end: now + 1 }, filters);
  const recentErrs = lastHour.filter((r) => !isRejected(r) && isFailed(r));
  if (recentErrs.length >= 3) {
    const byCause = new Map<string, number>();
    for (const r of recentErrs) {
      const c = `${r.providerName || r.provider || ""} ${r.status || ""}`.trim();
      byCause.set(c, (byCause.get(c) || 0) + 1);
    }
    const top = [...byCause.entries()].sort((a, b) => b[1] - a[1])[0];
    alerts.push({
      level: "danger",
      text: top
        ? t("近 1 小时上游失败 {n} 次（{cause} 占 {count} 次）", { n: recentErrs.length, cause: top[0], count: top[1] })
        : t("近 1 小时上游失败 {n} 次", { n: recentErrs.length }),
      to: { view: "anomalies", period: "hours", hours: 1, kind: "error" },
    });
  }
  const lowQuotas: { name: string; left: number }[] = [];
  for (const x of quotas.data || []) {
    if (filters.provider && x.provider !== filters.provider) continue;
    for (const w of x.windows || []) {
      const p = pace(w, now);
      if (p.status === "danger")
        lowQuotas.push({ name: x.alias || x.user || x.provider, left: Math.round((100 - p.used) * 10) / 10 });
    }
  }
  if (lowQuotas.length) {
    lowQuotas.sort((a, b) => a.left - b.left);
    alerts.push({
      level: "warn",
      text: t("{n} 个账号额度剩余 ≤ 15%（{name} 仅剩 {left}%）", {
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
        ? t("{n} 个网关 Key 预算已用 ≥ 80%（{name} 已用完）", { n: hotKeys.length, name: hotKeys[0].name })
        : t("{n} 个网关 Key 预算已用 ≥ 80%（{name} {pct}%）", {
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

function addBucket(m: Map<string, DimBucket>, id: string, name: string, extra: string, r: LedgerRow): void {
  let b = m.get(id);
  if (!b) {
    b = { id, name, extra, acc: emptyAcc() };
    m.set(id, b);
  }
  add(b.acc, r);
}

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

/** Extra overview section for a selected gateway key: its accounts (and its share of each), settings, limits and recent failures. */
function keyDetail(ctx: ViewContext, rows: readonly LedgerRow[], gk: GatewayKeysResult): KeyDetail {
  const { ledger, ui, win } = ctx;
  const others = filtersOf(ui);
  delete others.callerKey;
  const accountTotals = new Map(group(select(ledger.all(), win, others), "account").map((x) => [x.id, x.stat.cost]));
  const failed = rows.filter(isAnomaly);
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
    config: gk.keys ? gk.keys.find((k) => k.id === ui.callerKey) || null : null,
    configError: gk.error,
    hasAdmin: ctx.magpie.hasAdmin,
    failed: failed
      .slice(-8)
      .reverse()
      .map((r) => eventOf(r)),
    failedTotal: failed.length,
  };
}

/** `open` expands one row of the key ranking. */
export async function overview(ctx: ViewContext, { open = "" }: { open?: string } = {}): Promise<OverviewData> {
  const { magpie, ledger, api, ui, win } = ctx;
  const all = ledger.all();
  const filters = filtersOf(ui);
  const rows = select(all, win, filters);
  const prev = previousWindow(ui, win);
  const prevRows = prev ? select(all, prev, filters) : null;
  const [counts, gk, quotas] = await Promise.all([
    magpieCounts(magpie, api, ui),
    gatewayKeys(magpie),
    magpie.quotas().catch((): QuotasResponse => ({ data: [] })),
  ]);

  // Single pass over `rows` accumulates totals, split cost, largest cache write, every dimension
  // table, and per-key breakdowns all at once instead of scanning 14+ times.
  const kpiAcc = emptyAcc();
  const modelsMap = new Map<string, DimBucket>();
  const providersMap = new Map<string, DimBucket>();
  const agentsMap = new Map<string, DimBucket>();
  const accountsMap = new Map<string, DimBucket>();
  const keysMap = new Map<string, KeyAgg>();
  const splitCut = ui.split || 0;
  let eveningCost = 0;
  let bigWrite: BigWrite | null = null;
  const noModel = t("（无）");
  const noProvider = t("（本地拦截）");
  const noAgent = t("（未知）");
  const noAccount = t("（无账号）");

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    add(kpiAcc, r);
    if (splitCut && r.t < splitCut && !isRejected(r)) eveningCost += r.cost;
    if (r.cw >= 100000 && (!bigWrite || r.cw > bigWrite.tokens)) {
      bigWrite = {
        tokens: r.cw,
        model: r.model,
        keyName: DIMENSIONS.callerKey.name(r),
        t: localStamp(r.t),
        cost: r.cost,
      };
    }

    const kid = DIMENSIONS.callerKey.id(r);
    const kname = DIMENSIONS.callerKey.name(r);
    const mid = r.model;
    const mname = mid || noModel;
    const pid = r.provider;
    const pname = r.providerName || pid || noProvider;
    const gid = r.agent;
    const gname = r.agentName || gid || noAgent;
    const aid = r.account ? `${pid}/${r.account}` : "";
    const aname = r.account || noAccount;
    const aextra = r.providerName || pid;

    addBucket(modelsMap, mid, mname, "", r);
    addBucket(providersMap, pid, pname, "", r);
    addBucket(agentsMap, gid, gname, "", r);
    if (aid) addBucket(accountsMap, aid, aname, aextra, r);

    let ka = keysMap.get(kid);
    if (!ka) {
      ka = {
        id: kid,
        name: kname,
        extra: "",
        acc: emptyAcc(),
        models: new Map(),
        providers: new Map(),
        accounts: new Map(),
        agents: new Map(),
      };
      keysMap.set(kid, ka);
    }
    add(ka.acc, r);
    addBucket(ka.models, mid, mname, "", r);
    addBucket(ka.providers, pid, pname, "", r);
    if (aid) addBucket(ka.accounts, aid, aname, aextra, r);
    addBucket(ka.agents, gid, gname, "", r);
  }

  let compare: OverviewData["compare"] = null;
  let prevKeyCost: Map<string, number> | null = null;
  let prevModelCost: Map<string, number> | null = null;
  if (prev && prevRows) {
    const prevAcc = emptyAcc();
    prevKeyCost = new Map();
    prevModelCost = new Map();
    for (let i = 0; i < prevRows.length; i++) {
      const r = prevRows[i];
      add(prevAcc, r);
      if (isRejected(r)) continue;
      const kid = DIMENSIONS.callerKey.id(r);
      prevKeyCost.set(kid, (prevKeyCost.get(kid) || 0) + r.cost);
      prevModelCost.set(r.model, (prevModelCost.get(r.model) || 0) + r.cost);
    }
    compare = { label: prev.label, kpi: finish(prevAcc) };
  }

  const kpi = finish(kpiAcc);
  const s = series(rows, win, SPLITS);
  const known = gk.keys ? new Set(gk.keys.map((k) => k.id)) : null;
  const split: OverviewData["split"] = splitCut ? { evening: eveningCost, night: kpi.cost - eveningCost } : null;

  const keyBreakdowns: Record<string, KeyBreakdown> = {};
  const finishedKeys = [...keysMap.values()]
    .map((ka) => {
      const stat = finish(ka.acc);
      const subModels = toShareStats(ka.models, stat.cost);
      keyBreakdowns[ka.id] = {
        id: ka.id,
        bucket: s.bucket,
        first: stat.first ? localStamp(stat.first) : null,
        last: stat.last ? localStamp(stat.last) : null,
        models: subModels,
        providers: toShareStats(ka.providers, stat.cost),
        accounts: toShareStats(ka.accounts, stat.cost),
        agents: toShareStats(ka.agents, stat.cost),
      };
      const top = subModels[0];
      return {
        id: ka.id,
        name: ka.name,
        ...stat,
        prevCost: prevKeyCost ? prevKeyCost.get(ka.id) || 0 : null,
        deleted: Boolean(known && ka.id !== NONE_KEY && !known.has(ka.id)),
        topModel: top && stat.cost ? { model: top.id, share: top.cost / stat.cost, count: subModels.length } : null,
      };
    })
    .sort((a, b) => b.cost - a.cost || b.calls - a.calls);

  const data: OverviewData = {
    kpi,
    counts,
    bucket: s.bucket,
    buckets: s.buckets,
    order: seriesOrder(ledger),
    split,
    bigWrite,
    alerts: overviewAlerts(all, filters, quotas, gk),
    compare,
    keys: finishedKeys,
    models: finishBuckets(modelsMap)
      .slice(0, 50)
      .map((x) => ({
        id: x.id,
        name: x.name,
        ...x.stat,
        prevCost: prevModelCost ? prevModelCost.get(x.id) || 0 : null,
      })),
    providers: finishBuckets(providersMap).map((x) => ({ id: x.id, name: x.name, ...x.stat })),
    agents: finishBuckets(agentsMap).map((x) => ({ id: x.id, name: x.name, ...x.stat })),
    accounts: finishBuckets(accountsMap).map((x) => ({ id: x.id, name: x.name, extra: x.extra, ...x.stat })),
    activeKeys: finishedKeys.filter((k) => k.id !== NONE_KEY && k.calls > 0).length,
    totalKeys: gk.keys ? gk.keys.length : null,
    days: daysOf(win, ui, all),
    keyBreakdowns,
  };
  if (open) data.open = keyBreakdowns[open] ?? emptyBreakdown(open, s.bucket);
  if (ui.callerKey) data.key = keyDetail(ctx, rows, gk);
  return data;
}
