// Records and sessions: sessions ranked by cost (to find expensive long conversations), single
// records sorted by cost, time, cache writes or recency, and live routing from magpie's trace.
import { RECORD_SORTS, SESSION_SORTS } from "../../shared/constants.ts";
import type { FilterState } from "../../shared/types.ts";
import type { LedgerRow } from "../ledger.ts";
import type { AccountLookup } from "../lookup.ts";
import { buildAccountLookup } from "../lookup.ts";
import type { TraceResponse, TraceRoute } from "../magpie.ts";
import { DIMENSIONS, isFailed, isRejected, select, total } from "../stats.ts";
import { activeCooldowns, localStamp, maskKeys } from "../util.ts";
import { cleanMessage, fetchAccounts, fetchTrace, oneOf, PAGE_SIZE } from "./common.ts";
import { filtersOf } from "./filter.ts";
import type {
  LiveRoute,
  LiveTrace,
  RecordRow,
  RecordsData,
  RequestsData,
  SessionRow,
  SessionsData,
  ViewContext,
} from "./types.ts";

const SESSION_PAGE_SIZE = 30;
const LIVE_ROUTES = 60;

export interface RequestsOptions {
  /** `sessions`, `records` or `live`; a session filter always shows its records. */
  mode?: string;
  sort?: string;
  page?: number;
  /** Free-text search over model, key, account, provider, agent, session, stop reason and error. */
  q?: string;
}

function matchSearch(r: LedgerRow, q: string): boolean {
  return Boolean(
    r.model?.toLowerCase().includes(q) ||
      r.req?.toLowerCase().includes(q) ||
      r.keyName?.toLowerCase().includes(q) ||
      r.account?.toLowerCase().includes(q) ||
      r.providerName?.toLowerCase().includes(q) ||
      r.agentName?.toLowerCase().includes(q) ||
      r.session?.toLowerCase().includes(q) ||
      r.stop?.toLowerCase().includes(q) ||
      r.err?.toLowerCase().includes(q) ||
      (r.routeId && String(r.routeId).includes(q)),
  );
}

function recordKind(r: LedgerRow): RecordRow["kind"] {
  if (isRejected(r)) return "rejected";
  if (r.canceled) return "canceled";
  if (isFailed(r)) return "error";
  return "ok";
}

function recordRow(r: LedgerRow): RecordRow {
  const kind = recordKind(r);
  const overhead =
    r.upBytes > 0 && (r.upSys > 0 || r.upTools > 0) ? Math.min(1, (r.upSys + r.upTools) / r.upBytes) : null;
  return {
    t: localStamp(r.t),
    routeId: r.routeId || 0,
    kind,
    status: r.status,
    keyId: DIMENSIONS.callerKey.id(r),
    keyName: DIMENSIONS.callerKey.name(r),
    model: r.model,
    requested: r.req && r.req !== r.model ? r.req : "",
    provider: r.providerName || r.provider,
    account: r.account,
    agent: r.agentName || r.agent,
    in: r.in,
    out: r.out,
    cr: r.cr,
    cw: r.cw,
    reasoning: r.reasoning,
    cost: r.cost,
    ms: r.ms,
    ttft: r.ttft,
    stop: r.stop || "",
    session: r.session || "",
    overhead,
    message: r.err ? cleanMessage(r.err) : "",
    fullMessage: r.err ? maskKeys(r.err).slice(0, 1200) : "",
  };
}

const round2 = (v: number | null | undefined): number | null => (v != null ? Math.round(v * 100) / 100 : null);

/** Live routing from magpie's trace: running requests, recent routing decisions and active cooldowns. */
export function buildLiveTrace(
  tr: TraceResponse | null,
  ui: Partial<FilterState> = {},
  search = "",
  lookup: AccountLookup | null = null,
): LiveTrace {
  const fmtAcc = (provider: string, raw: string | undefined): string =>
    lookup ? lookup.labelFor(provider, raw) : raw || "";
  const cooldowns = Object.entries(activeCooldowns(tr?.lifted)).map(([k, until]) => ({
    account: fmtAcc("", k),
    rawAccount: k,
    until,
  }));
  const q = search.trim().toLowerCase();
  const allRoutes = (tr?.routes || []).slice().reverse();
  const matchRoute = (r: TraceRoute): boolean => {
    if (ui.callerKey && r.callerKey !== ui.callerKey) return false;
    if (ui.model && r.model !== ui.model) return false;
    if (ui.provider && r.provider !== ui.provider) return false;
    if (ui.agent && r.agent !== ui.agent) return false;
    if (ui.session && r.session !== ui.session) return false;
    if (q) {
      const first = r.order?.[0];
      const hay = [
        r.callerKeyName,
        r.model,
        r.provider,
        r.agent,
        r.folder,
        r.session,
        r.error,
        first?.who,
        first?.id,
        fmtAcc(r.provider || "", first?.who || first?.id),
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  };
  const mapRoute = (r: TraceRoute): LiveRoute => {
    const first = r.order?.[0];
    return {
      id: r.id || 0,
      time: r.time || "",
      done: r.done !== false,
      status: r.status || 0,
      canceled: Boolean(r.canceled),
      ms: r.ms || 0,
      keyId: r.callerKey || "",
      keyName: r.callerKeyName || "",
      agent: r.agent || "",
      model: r.model || "",
      movedTo: r.moved?.to || "",
      provider: r.provider || "",
      folder: r.folder || "",
      session: r.session || "",
      estTok: r.estTok || 0,
      error: r.error ? cleanMessage(r.error) : "",
      tries: (r.tries || []).length,
      picked: first
        ? {
            account: fmtAcc(first.provider || r.provider || "", first.who || first.id || ""),
            used: first.used ?? null,
            pace: round2(first.pace),
            window: first.usedWindow || "",
            renews: first.usedRenews || null,
          }
        : null,
      skipped: (r.left || []).slice(0, 8).map((l) => ({
        account: fmtAcc(l.provider || r.provider || "", l.who || l.id || ""),
        used: l.used ?? null,
        pace: round2(l.pace),
        held: Boolean(l.held || l.heldBy),
        heldBy: l.heldBy || "",
      })),
      prompt: r.prompt?.parts?.length
        ? {
            tokens: r.prompt.tokens || 0,
            window: r.prompt.window || 0,
            turns: r.prompt.turns || 0,
            parts: r.prompt.parts.map((p) => ({
              kind: p.kind || "",
              tokens: p.tokens || 0,
              topItems: (p.items || [])
                .slice()
                .sort((a, b) => (b.tokens || 0) - (a.tokens || 0))
                .slice(0, 6)
                .map((it) => ({ name: it.name || "", tokens: it.tokens || 0 })),
            })),
          }
        : null,
    };
  };
  const filtered = allRoutes.filter(matchRoute).map(mapRoute);
  return {
    now: tr?.now || "",
    available: Boolean(tr),
    cooldowns,
    inFlight: filtered.filter((r) => !r.done),
    routes: filtered.slice(0, LIVE_ROUTES),
    totalRoutes: allRoutes.length,
  };
}

interface SessionAcc {
  id: string;
  rows: LedgerRow[];
  maxContext: number;
  /** Model → cost within the session. */
  models: Map<string, number>;
  keyId: string;
  keyName: string;
  agent: string;
}

type LedgerPage = Omit<SessionsData, "liveCount"> | Omit<RecordsData, "liveCount">;

/** Sessions or records from the ledger alone. */
function fromLedger(ctx: ViewContext, mode: string, sort: string, search: string, page: number): LedgerPage {
  const { ledger, ui, win } = ctx;
  const q = search.trim().toLowerCase();
  const base = select(ledger.all(), win, filtersOf(ui));
  const matched = q ? base.filter((r) => matchSearch(r, q)) : base;
  const kpi = total(matched);

  // Session totals feed both the counts at the top and the session ranking.
  const sessMap = new Map<string, SessionAcc>();
  let noSessionCalls = 0;
  let noSessionCost = 0;
  for (const r of matched) {
    if (isRejected(r)) continue;
    if (!r.session) {
      noSessionCalls++;
      noSessionCost += r.cost;
      continue;
    }
    let s = sessMap.get(r.session);
    if (!s) {
      s = {
        id: r.session,
        rows: [],
        maxContext: 0,
        models: new Map(),
        keyId: DIMENSIONS.callerKey.id(r),
        keyName: DIMENSIONS.callerKey.name(r),
        agent: r.agentName || r.agent,
      };
      sessMap.set(r.session, s);
    }
    s.rows.push(r);
    const ctxSize = r.in + r.cr + r.cw;
    if (ctxSize > s.maxContext) s.maxContext = ctxSize;
    if (r.model) s.models.set(r.model, (s.models.get(r.model) || 0) + r.cost);
  }
  const sessionCount = sessMap.size;
  const common = { search, kpi, totalRecords: matched.length, sessionCount, noSessionCalls, noSessionCost };

  // A filter on one session shows its records directly.
  if (!ui.session && mode !== "records") {
    const sSort = oneOf(SESSION_SORTS, sort) ? sort : "cost";
    const list: SessionRow[] = [...sessMap.values()].map((s) => {
      const st = total(s.rows);
      const topModel = [...s.models.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || "";
      return {
        id: s.id,
        keyId: s.keyId,
        keyName: s.keyName,
        agent: s.agent,
        topModel,
        modelsCount: s.models.size,
        calls: st.calls,
        cost: st.cost,
        avgCost: st.avgCost,
        tokens: st.tokens,
        maxContext: s.maxContext,
        hitRate: st.hitRate,
        errors: st.errors,
        overheadShare: st.overheadShare,
        first: st.first ? localStamp(st.first) : "",
        last: st.last ? localStamp(st.last) : "",
        lastMs: st.last || 0,
        durationMs: st.first && st.last ? st.last - st.first : 0,
        folder: "",
      };
    });
    if (sSort === "calls") list.sort((a, b) => b.calls - a.calls || b.cost - a.cost);
    else if (sSort === "recent") list.sort((a, b) => b.lastMs - a.lastMs);
    else if (sSort === "maxContext") list.sort((a, b) => b.maxContext - a.maxContext || b.cost - a.cost);
    else list.sort((a, b) => b.cost - a.cost || b.calls - a.calls);
    const pages = Math.max(1, Math.ceil(list.length / SESSION_PAGE_SIZE));
    const p = Math.min(Math.max(1, page), pages);
    return {
      mode: "sessions",
      sort: sSort,
      ...common,
      sessions: list.slice((p - 1) * SESSION_PAGE_SIZE, p * SESSION_PAGE_SIZE),
      page: p,
      pages,
      shownTotal: list.length,
    };
  }

  const rSort = oneOf(RECORD_SORTS, sort) ? sort : "recent";
  const sorted = [...matched];
  if (rSort === "recent") sorted.reverse();
  else if (rSort === "cost") sorted.sort((a, b) => b.cost - a.cost || b.t - a.t);
  else if (rSort === "ms") sorted.sort((a, b) => b.ms - a.ms || b.t - a.t);
  else if (rSort === "ttft") sorted.sort((a, b) => b.ttft - a.ttft || b.t - a.t);
  else if (rSort === "cw") sorted.sort((a, b) => b.cw - a.cw || b.t - a.t);
  else sorted.sort((a, b) => b.in + b.cr + b.cw - (a.in + a.cr + a.cw) || b.t - a.t);
  const pages = Math.max(1, Math.ceil(sorted.length / PAGE_SIZE));
  const p = Math.min(Math.max(1, page), pages);
  return {
    mode: "records",
    sort: rSort,
    ...common,
    records: sorted.slice((p - 1) * PAGE_SIZE, p * PAGE_SIZE).map(recordRow),
    page: p,
    pages,
    shownTotal: sorted.length,
  };
}

/** Sessions, records or live routing; sessions get their project folder from magpie's trace. */
export async function requestsView(
  ctx: ViewContext,
  { mode = "sessions", sort = "", page = 1, q = "" }: RequestsOptions = {},
): Promise<RequestsData> {
  const search = q || "";
  const live = mode === "live" && !ctx.ui.session;
  const [tr, accList] = await Promise.all([fetchTrace(ctx.magpie), live ? fetchAccounts(ctx.magpie) : null]);
  const routes = tr?.routes || [];
  const liveCount = routes.filter((r) => r.done === false).length;
  if (live) {
    const base = fromLedger(ctx, "sessions", sort, search, 1);
    return {
      mode: "live",
      sort: "",
      search,
      kpi: base.kpi,
      totalRecords: base.totalRecords,
      sessionCount: base.sessionCount,
      liveCount,
      live: buildLiveTrace(tr, ctx.ui, search, buildAccountLookup(accList || [])),
      page: 1,
      pages: 1,
      shownTotal: 0,
    };
  }
  const res = fromLedger(ctx, mode, sort, search, page);
  if (res.mode === "sessions") {
    const folderOf = new Map<string, string>();
    for (const r of routes) if (r.session && r.folder) folderOf.set(r.session, r.folder);
    for (const s of res.sessions) s.folder = folderOf.get(s.id) || "";
  }
  return { ...res, liveCount };
}
