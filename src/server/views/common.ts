// Helpers shared by several views: magpie calls that tolerate missing endpoints, gateway-key
// settings, quota pacing, and the record classification used by event lists.

import type { RecordKind } from "../../shared/constants.ts";
import { t } from "../../shared/i18n.ts";
import type { ApiFilter, FilterState } from "../../shared/types.ts";
import type { LedgerRow } from "../ledger.ts";
import { buildAccountLookup } from "../lookup.ts";
import type {
  AccountRecord,
  Magpie,
  QuotaHistoryEntry,
  QuotaHistoryPoint,
  QuotaWindow,
  TraceResponse,
} from "../magpie.ts";
import { DIMENSIONS, isFailed, isRejected } from "../stats.ts";
import { localStamp, maskKeys, safeErrorMessage } from "../util.ts";
import { apiCompatible } from "./filter.ts";
import type { EventRow, GatewayKeysResult, MagpieCounts, QuotaBurn, QuotaPace } from "./types.ts";

export const DAY = 86400000;
export const HOUR = 3600000;
export const PAGE_SIZE = 50;

/** Narrows `v` to one of the literals in `list`. */
export function oneOf<T extends string>(list: readonly T[], v: string): v is T {
  return (list as readonly string[]).includes(v);
}

/* ------------------------------ magpie calls ------------------------------ */
// Test stubs and older magpie versions may lack some endpoints, so the optional ones are checked
// before calling; every failure degrades to "no data".

/** magpie's account list, or null when it is unavailable. */
export async function fetchAccounts(magpie: Magpie): Promise<AccountRecord[] | null> {
  if (typeof magpie.accounts !== "function") return null;
  const res = await magpie.accounts().catch(() => null);
  return Array.isArray(res?.data) ? res.data : null;
}

export async function fetchTrace(magpie: Magpie): Promise<TraceResponse | null> {
  if (typeof magpie.trace !== "function") return null;
  return magpie.trace().catch(() => null);
}

export async function fetchQuotaHistory(magpie: Magpie): Promise<QuotaHistoryEntry[]> {
  if (typeof magpie.quotasHistory !== "function") return [];
  const res = await magpie.quotasHistory().catch(() => null);
  return res?.data || [];
}

/** magpie's per-request counts (requests, failures, cancels, retries); null for filters its API does not know. */
export async function magpieCounts(magpie: Magpie, api: ApiFilter, ui: FilterState): Promise<MagpieCounts | null> {
  if (!apiCompatible(ui)) return null;
  try {
    const r = await magpie.requests(api);
    return {
      calls: r.calls || 0,
      errors: r.errors || 0,
      canceled: r.canceled || 0,
      retried: r.retried || 0,
      unpriced: r.unpriced || 0,
    };
  } catch {
    return null;
  }
}

/** Gateway-key settings and limits from the admin API, with account references made readable. */
export async function gatewayKeys(magpie: Magpie, accList: AccountRecord[] | null = null): Promise<GatewayKeysResult> {
  if (!magpie.hasAdmin) return { keys: null, error: "" };
  try {
    const [gk, groups, accounts] = await Promise.all([
      magpie.gatewayKeys(),
      magpie.accountGroups().catch(() => ({ groups: [] })),
      accList ? Promise.resolve(accList) : fetchAccounts(magpie),
    ]);
    const groupName = new Map((groups.groups || []).map((x) => [x.id, x.name]));
    const lookup = buildAccountLookup(accounts || [], gk.accountNames || {});
    const scope = (list: string[] | null | undefined): string[] =>
      list?.length ? list.map((a) => lookup.formatRef(a, groupName)) : [];
    const keys = (gk.keys || []).map((k) => {
      let rawLimits = k.usedAll?.length ? k.usedAll : [];
      if (!rawLimits.length && k.used) rawLimits = [k.used];
      return {
        id: k.id,
        name: k.name,
        masked: k.masked || "",
        off: k.off === true,
        admin: k.admin || "",
        models: k.models || null,
        accounts: scope(k.accounts),
        maxConcurrency: k.maxConcurrency ?? null,
        spend: k.spend || {},
        limits: rawLimits.map((l) => ({
          period: l.period,
          cost: l.cost || 0,
          costLimit: l.costLimit ?? null,
          tokens: l.tokens || 0,
          tokenLimit: l.tokenLimit ?? null,
          reset: l.reset || null,
          spent: Boolean(l.spent),
        })),
      };
    });
    return { keys, error: "" };
  } catch (e) {
    return { keys: null, error: safeErrorMessage(e) };
  }
}

/* ------------------------------ Quotas ------------------------------ */

/** Progress of a quota window: ≤ 15% left is danger; ≤ 30% left, or use well ahead of elapsed time, is a warning. */
export function pace(w: QuotaWindow, now = Date.now()): QuotaPace {
  const used = Math.round((Number(w.used) || 0) * 10) / 10;
  const left = Math.round((100 - used) * 10) / 10;
  const start = Date.parse(w.holds?.since || w.startsAt || "");
  const end = Date.parse(w.resetsAt || "");
  const elapsed =
    Number.isFinite(start) && Number.isFinite(end) && end > start
      ? Math.min(1, Math.max(0, (now - start) / (end - start)))
      : null;
  let status: QuotaPace["status"] = "ok";
  let note =
    elapsed === null
      ? t("已用 {used}%", { used })
      : t("已用 {used}%，时间过去 {elapsed}%", { used, elapsed: Math.round(elapsed * 100) });
  if (left <= 15) {
    status = "danger";
    note = t("仅剩 {left}%", { left });
  } else if (left <= 30) {
    status = "warn";
    note = t("剩余 {left}%，接近上限", { left });
  } else if (elapsed !== null && used >= 40 && used > elapsed * 100 + 18) {
    status = "warn";
    note = t("已用 {used}%，快于时间进度 {elapsed}%", { used, elapsed: Math.round(elapsed * 100) });
  }
  return { name: w.name || "", used, resetsAt: w.resetsAt || null, elapsed, status, note };
}

/**
 * Used-% curve of the current quota window from its history points, and when it fills up at the
 * current rate if that is before the reset.
 */
export function quotaBurn(
  points: QuotaHistoryPoint[] | null | undefined,
  resetsAt: string | null | undefined,
  now = Date.now(),
): QuotaBurn | null {
  if (!points?.length) return null;
  const resetMs = Date.parse(resetsAt || "");
  const sameWindow = points
    .filter((p) => {
      const at = Date.parse(p.at);
      if (!Number.isFinite(at)) return false;
      if (resetsAt && p.resetsAt) return p.resetsAt === resetsAt;
      return at >= now - 7 * DAY;
    })
    .map((p) => ({
      t: Date.parse(p.at),
      used: Math.max(0, Math.min(100, Math.round((100 - Number(p.left)) * 10) / 10)),
    }))
    .sort((a, b) => a.t - b.t);
  if (sameWindow.length < 2) return null;
  // Downsampled to about 24 points for a sparkline, always ending at the latest point.
  const step = Math.max(1, Math.ceil(sameWindow.length / 24));
  const curve: number[] = [];
  for (let i = 0; i < sameWindow.length; i += step) curve.push(sameWindow[i].used);
  const latest = sameWindow[sameWindow.length - 1];
  if (curve[curve.length - 1] !== latest.used) curve.push(latest.used);
  // Rate from the earliest point within the last 6 hours to the latest; an ETA needs at least 15
  // minutes and 2% of consumption and must fall before the reset.
  const cutoff = latest.t - 6 * HOUR;
  const base = sameWindow.find((p) => p.t >= cutoff) || sameWindow[0];
  let etaAt: string | null = null;
  const dt = latest.t - base.t;
  const du = latest.used - base.used;
  if (latest.used < 100 && dt >= 15 * 60000 && du >= 2) {
    const etaMs = latest.t + ((100 - latest.used) / du) * dt;
    if (etaMs > now && (!Number.isFinite(resetMs) || etaMs < resetMs)) etaAt = localStamp(etaMs);
  }
  return { curve, etaAt };
}

/* ------------------------------ Records ------------------------------ */

/** Error messages may carry keys returned by the upstream; masked and shortened for display. */
export function cleanMessage(s: unknown): string {
  return maskKeys(s).slice(0, 300);
}

export function kindOf(r: LedgerRow): "rejected" | "canceled" | "error" {
  if (isRejected(r)) return "rejected";
  if (r.canceled) return "canceled";
  return "error";
}

export function eventOf(r: LedgerRow, kind: RecordKind = kindOf(r)): EventRow {
  return {
    t: localStamp(r.t),
    kind,
    status: r.status,
    keyId: DIMENSIONS.callerKey.id(r),
    keyName: DIMENSIONS.callerKey.name(r),
    model: r.model,
    requested: r.req && r.req !== r.model ? r.req : "",
    provider: r.providerName || r.provider,
    account: r.account,
    agent: r.agentName || r.agent,
    ms: r.ms,
    endpoint: r.ep,
    message: cleanMessage(r.err),
  };
}

/** Records listed under failures: local rejections, client cancels and upstream failures. */
export const isAnomaly = (r: LedgerRow): boolean => isRejected(r) || r.canceled || isFailed(r);
