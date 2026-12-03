// Failures and retries: failed, rejected, canceled and retried records grouped by cause, with a
// trend, the affected accounts, keys and models, and magpie's per-request failure counts.

import type { AnomalyKind, DimensionId, RecordKind } from "../../shared/constants.ts";
import { KINDS } from "../../shared/constants.ts";
import { t } from "../../shared/i18n.ts";
import type { LedgerRow } from "../ledger.ts";
import { compact } from "../ledger.ts";
import type { RawRequestRow } from "../magpie.ts";
import { DIMENSIONS, select, series, total } from "../stats.ts";
import { localStamp } from "../util.ts";
import { cleanMessage, eventOf, HOUR, isAnomaly, kindOf, magpieCounts, oneOf, PAGE_SIZE } from "./common.ts";
import { apiCompatible, filtersOf } from "./filter.ts";
import type {
  AnomaliesData,
  AnomalyCounts,
  AnomalyGroupBrief,
  AnomalyGroupDetail,
  Tally,
  TopTally,
  ViewContext,
} from "./types.ts";

export { KINDS } from "../../shared/constants.ts";
export { cleanMessage, kindOf } from "./common.ts";

const RETRIED_PAGE = 500;
const RETRIED_MAX = 2000;
const MAX_GROUPS = 100;

export interface AnomaliesOptions {
  /** One of KINDS; `problems` (upstream failures and local rejections) otherwise. */
  kind?: string;
  page?: number;
  /** Id of an expanded group. */
  group?: string;
}

/**
 * The cause of a record for grouping. Messages with the same cause often differ in numbers
 * (countdowns, versions, request ids); those are replaced so only the wording remains.
 */
export function causeOf(kind: RecordKind, r: LedgerRow): string {
  if (kind === "retried" && r.status < 400 && !r.err) return t("重试后成功");
  const text = cleanMessage(r.err)
    .replace(/\b[0-9a-f]{12,}\b/gi, "…")
    .replace(/\d+(\.\d+)*/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
  return text || (r.status ? `HTTP ${r.status}` : t("没有错误信息"));
}

/** A problem is identified by kind, status, provider and cause; keys, models and accounts are its scope, not part of its identity. */
const groupId = (kind: RecordKind, r: LedgerRow): string =>
  JSON.stringify([kind, r.status, r.provider || "", causeOf(kind, r)]);

/** Counts per value of one dimension, most frequent first. */
function tally(rows: readonly LedgerRow[], dim: DimensionId): Tally[] {
  const d = DIMENSIONS[dim];
  const m = new Map<string, Tally>();
  for (const r of rows) {
    const id = d.id(r);
    if (dim === "account" && !id) continue;
    let x = m.get(id);
    if (!x) {
      x = { id, name: d.name(r), extra: d.extra?.(r) || "", count: 0 };
      m.set(id, x);
    }
    x.count++;
  }
  return [...m.values()].sort((a, b) => b.count - a.count);
}

interface GroupAcc {
  id: string;
  kind: RecordKind;
  status: number;
  provider: string;
  message: string;
  count: number;
  first: number;
  last: number;
  rows: LedgerRow[];
  series: number[];
}

export async function anomalies(
  ctx: ViewContext,
  { kind: requested = "problems", page = 1, group: picked = "" }: AnomaliesOptions = {},
): Promise<AnomaliesData> {
  const { magpie, ledger, api, ui, win } = ctx;
  const kind: AnomalyKind = oneOf(KINDS, requested) ? requested : "problems";
  const inWindow = select(ledger.all(), win, filtersOf(ui));
  const st = total(inWindow);
  const s = series(inWindow, win);
  const failed = inWindow.filter(isAnomaly).reverse();
  const counts: AnomalyCounts = { problems: 0, error: 0, rejected: 0, canceled: 0, retried: null, retriedOk: null };
  for (const r of failed) {
    const k = kindOf(r);
    counts[k]++;
    if (k !== "canceled") counts.problems++;
  }
  // Retried records are paged in only on the retried tab; other tabs ask once with limit=0 for the
  // total and the number that succeeded, which keeps them fast.
  let retried: LedgerRow[] = [];
  const loadRetried = async (): Promise<void> => {
    if (!apiCompatible(ui)) return;
    try {
      if (kind === "retried") {
        const raw: RawRequestRow[] = [];
        let totalRetried = 0;
        for (let offset = 0; offset < RETRIED_MAX; offset += RETRIED_PAGE) {
          const r = await magpie.requests(api, { retried: 1, limit: RETRIED_PAGE, offset });
          totalRetried = r.total || 0;
          counts.retried = totalRetried;
          raw.push(...(r.rows || []));
          if (!r.rows?.length || offset + RETRIED_PAGE >= totalRetried) break;
        }
        retried = raw.map(compact);
        counts.retriedOk = retried.filter((r) => r.status < 400 && !r.err).length;
      } else {
        const r = await magpie.requests(api, { retried: 1, limit: 0 });
        const totalRetried = r.total || 0;
        counts.retried = totalRetried;
        counts.retriedOk = r.rows?.length
          ? r.rows.filter((x) => (x.status || 0) < 400 && !x.err).length
          : Math.max(0, totalRetried - (r.errors || 0) - (r.canceled || 0));
      }
    } catch {
      counts.retried = null;
      counts.retriedOk = null;
    }
  };
  const [mc] = await Promise.all([magpieCounts(magpie, api, ui), loadRetried()]);

  const kindOfRow = (r: LedgerRow): RecordKind => (kind === "retried" ? "retried" : kindOf(r));
  let rows: LedgerRow[];
  if (kind === "retried") rows = retried;
  else if (kind === "problems") rows = failed.filter((r) => kindOf(r) !== "canceled");
  else rows = failed.filter((r) => kindOf(r) === kind);
  const bucketKey = s.bucket === "hour" ? DIMENSIONS.hour.id : DIMENSIONS.day.id;
  const slot = new Map(s.buckets.map((b, i) => [b.time, i]));
  const groups = new Map<string, GroupAcc>();
  for (const r of rows) {
    const k = kindOfRow(r);
    const id = groupId(k, r);
    let g = groups.get(id);
    if (!g) {
      g = {
        id,
        kind: k,
        status: r.status,
        provider: r.providerName || r.provider || "",
        message: "",
        count: 0,
        first: r.t,
        last: r.t,
        rows: [],
        series: new Array<number>(s.buckets.length).fill(0),
      };
      groups.set(id, g);
    }
    g.count++;
    g.rows.push(r);
    // The group shows the newest message.
    if (r.t >= g.last) {
      g.last = r.t;
      if (r.err) g.message = cleanMessage(r.err);
    }
    if (r.t < g.first) g.first = r.t;
    if (!g.message && r.err) g.message = cleanMessage(r.err);
    const i = slot.get(bucketKey(r));
    if (i !== undefined) g.series[i]++;
  }
  const now = Date.now();
  // Groups are marked active only while the window reaches the present.
  const live = win.end >= now - 60000;
  const brief = (g: GroupAcc): AnomalyGroupBrief => {
    const top = (dim: DimensionId): TopTally => {
      const all = tally(g.rows, dim);
      return { top: all.slice(0, 3), n: all.length };
    };
    return {
      id: g.id,
      kind: g.kind,
      status: g.status,
      provider: g.provider,
      message: g.message || causeOf(g.kind, g.rows[0]),
      count: g.count,
      first: localStamp(g.first),
      last: localStamp(g.last),
      active: live && g.last >= now - HOUR,
      series: g.series,
      accounts: top("account"),
      keys: top("callerKey"),
      models: top("model"),
    };
  };
  const sel = picked ? (groups.get(picked) ?? null) : null;
  const detail = (g: GroupAcc): AnomalyGroupDetail => ({
    ...brief(g),
    parts: {
      account: tally(g.rows, "account").slice(0, 8),
      callerKey: tally(g.rows, "callerKey").slice(0, 8),
      model: tally(g.rows, "model").slice(0, 8),
      agent: tally(g.rows, "agent").slice(0, 8),
    },
    samples: g.rows.slice(0, 3).map((r) => eventOf(r, kindOfRow(r))),
  });
  const shown = sel ? sel.rows : rows;
  const pages = Math.max(1, Math.ceil(shown.length / PAGE_SIZE));
  const p = Math.min(Math.max(1, page), pages);
  const topGroups = [...groups.values()].sort((a, b) => b.count - a.count || b.last - a.last).slice(0, MAX_GROUPS);
  const groupDetails: Record<string, AnomalyGroupDetail> = {};
  for (const g of topGroups) {
    groupDetails[g.id] = detail(g);
  }
  return {
    kind,
    counts,
    requests: st.calls,
    finalErrors: mc ? mc.errors : null,
    finalCalls: mc ? mc.calls : null,
    failureRate: st.calls ? st.errors / st.calls : null,
    finalFailureRate: mc?.calls ? mc.errors / mc.calls : null,
    bucket: s.bucket,
    trend: s.buckets.map((b) => ({
      time: b.time,
      error: b.errors,
      rejected: b.rejected,
      canceled: b.canceled,
      calls: b.calls,
    })),
    groups: topGroups.map(brief),
    groupTotal: groups.size,
    group: sel ? (groupDetails[sel.id] ?? detail(sel)) : null,
    groupDetails,
    events: shown.slice((p - 1) * PAGE_SIZE, p * PAGE_SIZE).map((r) => eventOf(r, kindOfRow(r))),
    shownTotal: shown.length,
    page: p,
    pages,
  };
}
