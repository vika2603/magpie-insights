// Records and sessions: sessions ranked by cost (to find expensive long conversations), single
// records sorted by cost, time, cache writes or recency, and live routing from magpie's trace.
import type { AccountNames } from "../../shared/accountNames.ts";
import type { RecordKind, RecordSort } from "../../shared/constants.ts";
import { DAY, RECORD_MESSAGE_CHARS, RECORD_SORTS, SESSION_SORTS } from "../../shared/constants.ts";
import { filterMatcher, onlyFilterValue } from "../../shared/filters.ts";
import type { FilterState, Stat, TimeWindow } from "../../shared/types.ts";
import { CostSum, costInto } from "../cost.ts";
import type { Latency } from "../latency.ts";
import type { RecordValue } from "../ledger/rollup.ts";
import { KEEP_TOP, maxOf, RECORD_VALUES, topBy } from "../ledger/rollup.ts";
import { type LedgerReader, type RowTable, UNPRICED } from "../ledger.ts";
import type { AccountLookup } from "../lookup.ts";
import { buildAccountLookup, traceAccount } from "../lookup.ts";
import type { TraceResponse, TraceRoute } from "../magpie.ts";
import type { Acc, Filters, Rows } from "../stats.ts";
import {
  add,
  addLatency,
  DIMENSIONS,
  emptyAcc,
  filterRows,
  finish,
  isFailed,
  isRejected,
  isUsage,
  select,
  upKeyLabel,
} from "../stats.ts";
import { activeCooldowns, localStamp, maskKeys } from "../util.ts";
import type { TraceNames } from "./common.ts";
import { cleanMessage, fetchAccounts, fetchTrace, oneOf, PAGE_SIZE, rowBase, traceNames } from "./common.ts";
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
  /** `sessions`, `records` or `live`. With none, a filter on one session shows its records, and no such
   * filter the sessions. */
  mode?: string;
  sort?: string;
  page?: number;
  /** Free-text search over model, key, account, provider, agent, session, stop reason and error. */
  q?: string;
  /** Every session or record on one page, for a copy of the whole list. */
  whole?: boolean;
  /** Names of magpie's accounts: the search finds an account by its alias too. */
  names?: AccountNames | null;
}

const lower = (s: string): string => s.toLowerCase();

/** Ids of the accounts whose alias, as the page shows it, contains `q`. */
const aliasMatches = (names: AccountNames | null | undefined, q: string): Set<string> =>
  new Set(
    Object.entries(names?.byId || {})
      .filter(([, a]) => (a.alone || a.name).toLowerCase().includes(q))
      .map(([id]) => id),
  );

function matchSearch(tb: RowTable, i: number, q: string, aliased: ReadonlySet<string>): boolean {
  const routeId = tb.routeId[i];
  return Boolean(
    tb.model.derived(lower, i).includes(q) ||
      tb.req.derived(lower, i).includes(q) ||
      tb.keyName.derived(lower, i).includes(q) ||
      tb.account.derived(lower, i).includes(q) ||
      (aliased.size > 0 && aliased.has(DIMENSIONS.account.id(tb, i).toLowerCase())) ||
      upKeyLabel(tb, i).toLowerCase().includes(q) ||
      tb.providerName.derived(lower, i).includes(q) ||
      tb.agentName.derived(lower, i).includes(q) ||
      tb.session.derived(lower, i).includes(q) ||
      tb.stop.derived(lower, i).includes(q) ||
      tb.err.derived(lower, i).includes(q) ||
      (routeId && String(routeId).includes(q)),
  );
}

export function recordKind(tb: RowTable, i: number): RecordRow["kind"] {
  if (isRejected(tb, i)) return "rejected";
  // A failed try that magpie retried; its request is the later row of the same route.
  if (tb.handedOn[i]) return "retried";
  if (tb.canceled[i]) return "canceled";
  if (isFailed(tb, i)) return "error";
  return "ok";
}

function recordRow(tb: RowTable, i: number): RecordRow {
  const upBytes = tb.upBytes[i];
  const upSys = tb.upSys[i];
  const upTools = tb.upTools[i];
  const overhead = upBytes > 0 && (upSys > 0 || upTools > 0) ? Math.min(1, (upSys + upTools) / upBytes) : null;
  const err = tb.err.at(i);
  const { t, ...base } = rowBase(tb, i, recordKind(tb, i));
  return {
    t,
    routeId: tb.routeId[i] || 0,
    ...base,
    in: tb.in[i],
    out: tb.out[i],
    cr: tb.cr[i],
    cw: tb.cw[i],
    reasoning: tb.reasoning[i],
    cost: tb.cost[i],
    ...((tb.flags[i] & UNPRICED) !== 0 ? { unpriced: true as const } : {}),
    ms: tb.ms[i],
    ttft: tb.ttft[i],
    stop: tb.stop.at(i),
    session: tb.session.at(i),
    tries: tb.tries[i],
    overhead,
    message: err ? maskKeys(err).slice(0, RECORD_MESSAGE_CHARS) : "",
  };
}

const round2 = (v: number | null | undefined): number | null => (v != null ? Math.round(v * 100) / 100 : null);
/** A quota's used share in whole percent, as magpie shows it; some providers report it with every digit. */
const usedPct = (v: number | null | undefined): number | null => (v != null ? Math.round(v) : null);

/**
 * Live routing from magpie's trace: running requests, recent routing decisions and active cooldowns,
 * with gateway keys and agents named as records name them.
 */
export function buildLiveTrace(
  tr: TraceResponse | null,
  ui: Partial<FilterState> = {},
  search = "",
  lookup: AccountLookup | null = null,
  names: TraceNames = traceNames(null),
): LiveTrace {
  const fmtAcc = (provider: string, raw: string | undefined): string =>
    lookup ? lookup.labelFor(provider, raw) : raw || "";
  // The page shows an account by its alias, from its id.
  const accountOf = (provider: string, ref: string, written = ref) => traceAccount(lookup, provider, ref, written);
  const cooldowns = Object.entries(activeCooldowns(tr?.lifted)).map(([k, until]) => {
    // magpie names a cooling account provider@user.
    const at = k.indexOf("@");
    return { ...(at > 0 ? accountOf(k.slice(0, at), k.slice(at + 1), k) : { account: k, accountId: "" }), until };
  });
  const q = search.trim().toLowerCase();
  const allRoutes = (tr?.routes || []).slice().reverse();
  const passes = (["callerKey", "model", "provider", "agent", "session"] as const).flatMap((k) => {
    const pass = filterMatcher(ui[k]);
    return pass ? [(r: TraceRoute) => pass(k === "callerKey" ? names.keyId(r) : r[k] || "")] : [];
  });
  const matchRoute = (r: TraceRoute): boolean => {
    if (!passes.every((pass) => pass(r))) return false;
    if (q) {
      const first = r.order?.[0];
      const hay = [
        r.callerKeyName,
        r.model,
        r.provider,
        r.agent,
        names.agent(r),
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
      keyId: names.keyId(r),
      keyName: names.keyName(r),
      agent: names.agent(r),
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
            ...accountOf(first.provider || r.provider || "", first.who || first.id || ""),
            used: usedPct(first.used),
            pace: round2(first.pace),
            window: first.usedWindow || "",
            renews: first.usedRenews || null,
          }
        : null,
      skipped: (r.left || []).slice(0, 8).map((l) => ({
        ...accountOf(l.provider || r.provider || "", l.who || l.id || ""),
        used: usedPct(l.used),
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
  acc: Acc;
  maxContext: number;
  /** Model → cost within the session. */
  models: Map<string, CostSum>;
  keyId: string;
  keyName: string;
  agent: string;
}

type LedgerPage = Omit<SessionsData, "liveCount"> | Omit<RecordsData, "liveCount">;

/** A search of digits alone may match a record by its route id, which rollup entries do not keep. */
const byRouteId = (q: string): boolean => /^\d+$/.test(q);

/**
 * The matched items of one UTC day, in time order. `disk` marks a rolled-up day whose rows are read
 * from its segment to be listed or searched: its items include rollup entries, or `scan`, the search
 * needs every row.
 */
interface DayBlock {
  d: number;
  items: number[];
  /** Rows the matched items stand for; for a day searched from its segment, set as it is read. */
  count: number;
  disk: boolean;
  scan: boolean;
  /** Largest value a matched row of a `disk` day can have by the record sort, when known. */
  bound: number;
}

/** A listed row and where it is. */
interface Pick {
  tb: RowTable;
  i: number;
  k: number;
}

/** Order of a value sort: higher first, then newer, then earlier in its table. */
const byValue = (a: Pick, b: Pick): number => b.k - a.k || b.tb.t[b.i] - a.tb.t[a.i] || a.i - b.i;

/**
 * A condition on rows besides the filters and the search. A rollup entry stands for rows alike in their strings,
 * class and status but not in their numbers, so `entry` says for one whether none (0), all (1) or perhaps some (2) of
 * its rows pass; perhaps some reads its day's rows from the segment.
 */
export interface RowKeep {
  row(tb: RowTable, i: number): boolean;
  entry(tb: RowTable, i: number): 0 | 1 | 2;
}

/** The window's rows that pass the filters and the search `q`, by UTC day. */
interface Matched {
  tb: RowTable;
  blocks: DayBlock[];
  filters: Filters;
  match: ((tb: RowTable, i: number) => boolean) | null;
  /** Whether rows were matched by more than the filters, so no day's kept top rows stand for its rows. */
  narrowed: boolean;
}

/**
 * The window's matched items by UTC day, with their bounds by the record sort `valueKey`. A rolled-up
 * day is read from its segment when a search by route id or `keep` needs its rows; the records of other
 * rolled-up days are read only for the page shown.
 */
function matchedBlocks(
  ctx: ViewContext,
  q: string,
  valueKey: RecordValue | null,
  names: AccountNames | null | undefined,
  keep: RowKeep | null = null,
): Matched {
  const { ledger, ui, win } = ctx;
  const filters = filtersOf(ui);
  const { tb, idx } = select(ledger.rowsFor([win]), win, filters);
  const aliased = q ? aliasMatches(names, q) : new Set<string>();
  const search = q ? (t: RowTable, i: number) => matchSearch(t, i, q, aliased) : null;
  const match = keep ? (t: RowTable, i: number) => keep.row(t, i) && (!search || search(t, i)) : search;
  const rowSearch = q !== "" && byRouteId(q);
  const blocks: DayBlock[] = [];
  for (let k = 0; k < idx.length; k++) {
    const i = idx[k];
    const d = Math.floor(tb.t[i] / DAY);
    let b = blocks[blocks.length - 1];
    if (!b || b.d !== d) {
      const scan = rowSearch && ledger.frozen.has(d);
      b = { d, items: [], count: 0, disk: scan, scan, bound: Number.NEGATIVE_INFINITY };
      blocks.push(b);
    }
    if (b.scan) continue;
    if (keep && tb.entry[i] !== 0) {
      const some = keep.entry(tb, i);
      if (some === 0) continue;
      if (some === 2 && ledger.frozen.has(d)) {
        // The day's rows are read and matched one by one, which sets its count and bound.
        Object.assign(b, { items: [], count: 0, disk: true, scan: true, bound: Number.NEGATIVE_INFINITY });
        continue;
      }
      if (search && !search(tb, i)) continue;
    } else if (match && !match(tb, i)) continue;
    b.items.push(i);
    b.count += tb.weight(i);
    if (tb.entry[i] !== 0) {
      b.disk = true;
      if (valueKey) b.bound = Math.max(b.bound, maxOf(tb, i, valueKey));
    } else if (valueKey) b.bound = Math.max(b.bound, RECORD_VALUES[valueKey](tb, i));
  }
  return { tb, blocks, filters, match, narrowed: Boolean(q || keep) };
}

/**
 * Passes every matched row to `take`, the rows of a day the search scans read from its segment (its
 * count and bound are set then), and returns how many rows there are.
 */
function takeMatched(
  ctx: ViewContext,
  { tb, blocks, filters, match }: Matched,
  valueKey: RecordValue | null,
  take: (t: RowTable, i: number) => void,
): number {
  let n = 0;
  for (const b of blocks) {
    if (b.scan) {
      const rows = diskRows(ctx.ledger, b.d, ctx.win, filters, match);
      if (!rows) continue;
      for (let k = 0; k < rows.idx.length; k++) {
        const i = rows.idx[k];
        take(rows.tb, i);
        if (valueKey) b.bound = Math.max(b.bound, RECORD_VALUES[valueKey](rows.tb, i));
      }
      b.count = rows.idx.length;
    } else for (const i of b.items) take(tb, i);
    n += b.count;
  }
  return n;
}

/**
 * The key figures and counts live traffic shows with the trace: those of the sessions view, without
 * the session ranking.
 */
function liveFigures(
  ctx: ViewContext,
  search: string,
  names: AccountNames | null | undefined,
): { kpi: SessionsData["kpi"]; totalRecords: number; sessionCount: number } {
  const kpiAcc = emptyAcc(true);
  const latency = kpiAcc.latency as Latency;
  const toKpi = [kpiAcc];
  const sessions = new Set<string>();
  const matched = matchedBlocks(ctx, search.trim().toLowerCase(), null, names);
  const totalRecords = takeMatched(ctx, matched, null, (t, i) => {
    addLatency(latency, t, i);
    add(toKpi, t, i);
    const session = isUsage(t, i) ? t.session.at(i) : "";
    if (session) sessions.add(session);
  });
  return { kpi: finish(kpiAcc), totalRecords, sessionCount: sessions.size };
}

/** Sessions or records from the ledger alone. */
function fromLedger(
  ctx: ViewContext,
  mode: string,
  sort: string,
  search: string,
  page: number,
  whole = false,
  names: AccountNames | null = null,
): LedgerPage {
  const q = search.trim().toLowerCase();
  const listing = mode === "records";
  const rSort = oneOf(RECORD_SORTS, sort) ? sort : "recent";
  const valueKey = listing && rSort !== "recent" ? (rSort as RecordValue) : null;
  const matched = matchedBlocks(ctx, q, valueKey, names);
  const { tb } = matched;

  // One pass takes each row into the key figures and its session's totals, which feed both the
  // counts at the top and the session ranking.
  const kpiAcc = emptyAcc(true);
  const latency = kpiAcc.latency as Latency;
  const toKpi = [kpiAcc];
  const sessMap = new Map<string, SessionAcc>();
  let noSessionCalls = 0;
  const noSessionCost = new CostSum();
  const to: Acc[] = [kpiAcc];
  const take = (t: RowTable, i: number): void => {
    addLatency(latency, t, i);
    if (!isUsage(t, i)) {
      add(toKpi, t, i);
      return;
    }
    const session = t.session.at(i);
    if (!session) {
      add(toKpi, t, i);
      if (!t.handedOn[i]) noSessionCalls += t.weight(i);
      costInto(noSessionCost, t, i);
      return;
    }
    let s = sessMap.get(session);
    if (!s) {
      s = {
        id: session,
        acc: emptyAcc(),
        maxContext: 0,
        models: new Map(),
        keyId: DIMENSIONS.callerKey.id(t, i),
        keyName: DIMENSIONS.callerKey.name(t, i),
        agent: t.agentName.at(i) || t.agent.at(i),
      };
      sessMap.set(session, s);
    }
    to[1] = s.acc;
    add(to, t, i);
    const ctxSize = maxOf(t, i, "in");
    if (ctxSize > s.maxContext) s.maxContext = ctxSize;
    const model = t.model.at(i);
    if (model) {
      let m = s.models.get(model);
      if (!m) s.models.set(model, (m = new CostSum()));
      costInto(m, t, i);
    }
  };
  const n = takeMatched(ctx, matched, valueKey, take);
  const kpi = finish(kpiAcc);
  const sessionCount = sessMap.size;
  const common = {
    search,
    kpi,
    totalRecords: n,
    sessionCount,
    noSessionCalls,
    noSessionCost: noSessionCost.value(),
  };

  // A filter on one session shows its records directly.
  if (!listing) {
    const sSort = oneOf(SESSION_SORTS, sort) ? sort : "cost";
    const list: SessionRow[] = [...sessMap.values()].map((s) => {
      const st = finish(s.acc);
      const top = [...s.models.entries()].map(([m, c]) => [m, c.value()] as const).sort((a, b) => b[1] - a[1])[0];
      return {
        id: s.id,
        keyId: s.keyId,
        keyName: s.keyName,
        agent: s.agent,
        topModel: top ? top[0] : "",
        modelsCount: s.models.size,
        calls: st.calls,
        cost: st.cost,
        avgCost: st.avgCost,
        tokens: st.tokens,
        maxContext: s.maxContext,
        hitRate: st.hitRate,
        errors: st.errors,
        overheadShare: st.overheadShare,
        first: st.first ? localStamp(st.first, tb.clock) : "",
        last: st.last ? localStamp(st.last, tb.clock) : "",
        lastMs: st.last || 0,
        durationMs: st.first && st.last ? st.last - st.first : 0,
        folder: "",
      };
    });
    if (sSort === "calls") list.sort((a, b) => b.calls - a.calls || b.cost - a.cost);
    else if (sSort === "recent") list.sort((a, b) => b.lastMs - a.lastMs);
    else if (sSort === "maxContext") list.sort((a, b) => b.maxContext - a.maxContext || b.cost - a.cost);
    else list.sort((a, b) => b.cost - a.cost || b.calls - a.calls);
    const size = whole ? Math.max(1, list.length) : SESSION_PAGE_SIZE;
    const pages = Math.max(1, Math.ceil(list.length / size));
    const p = Math.min(Math.max(1, page), pages);
    return {
      mode: "sessions",
      sort: sSort,
      ...common,
      sessions: list.slice((p - 1) * size, p * size),
      page: p,
      pages,
      shownTotal: list.length,
    };
  }

  const size = whole ? Math.max(1, n) : PAGE_SIZE;
  const pages = Math.max(1, Math.ceil(n / size));
  const p = Math.min(Math.max(1, page), pages);
  const shown = pickRows(ctx, matched, valueKey, (p - 1) * size, p * size).map((x) => recordRow(x.tb, x.i));
  return {
    mode: "records",
    sort: rSort,
    ...common,
    records: shown,
    page: p,
    pages,
    shownTotal: n,
  };
}

/** The matched rows from the `skip`-th to before the `end`-th, newest first or by the record sort `valueKey`. */
function pickRows(
  ctx: ViewContext,
  { tb, blocks, filters, match, narrowed }: Matched,
  valueKey: RecordValue | null,
  skip: number,
  end: number,
): { tb: RowTable; i: number }[] {
  const { ledger, win } = ctx;
  const rowsOf = (b: DayBlock): Rows | null =>
    b.disk ? diskRows(ledger, b.d, win, filters, match) : { tb, idx: b.items };
  const shown: { tb: RowTable; i: number }[] = [];
  if (!valueKey) {
    // Newest first: the page's rows are counted back from the last block.
    let seen = 0;
    for (let k = blocks.length - 1; k >= 0 && seen < end; k--) {
      const b = blocks[k];
      if (seen + b.count <= skip) {
        seen += b.count;
        continue;
      }
      const rows = rowsOf(b);
      const from = seen;
      for (let j = (rows?.idx.length ?? 0) - 1; rows && j >= 0 && seen < end; j--, seen++)
        if (seen >= skip) shown.push({ tb: rows.tb, i: rows.idx[j] });
      seen = Math.max(seen, Math.min(end, from + b.count));
    }
    return shown;
  }
  const key = RECORD_VALUES[valueKey];
  const k = end;
  // A rolled-up day wholly within the window keeps its first KEEP_TOP rows by every sort as rows.
  const kept = (b: DayBlock): boolean =>
    !narrowed && !Object.keys(filters).length && k <= KEEP_TOP && b.d * DAY >= win.start && (b.d + 1) * DAY <= win.end;
  const pool: number[] = [];
  const days: DayBlock[] = [];
  for (const b of blocks) {
    if (!b.disk || kept(b)) {
      for (const i of b.items) if (tb.entry[i] === 0) pool.push(i);
    } else days.push(b);
  }
  let top: Pick[] = topBy(tb, pool, key, k).map((i) => ({ tb, i, k: key(tb, i) }));
  days.sort((a, b) => b.bound - a.bound);
  for (const b of days) {
    if (top.length === k && b.bound < top[k - 1].k) break;
    const rows = rowsOf(b);
    if (!rows) continue;
    const more = topBy(rows.tb, rows.idx, key, k).map((i) => ({ tb: rows.tb, i, k: key(rows.tb, i) }));
    top = [...top, ...more].sort(byValue).slice(0, k);
  }
  for (const x of top.slice(skip)) shown.push({ tb: x.tb, i: x.i });
  return shown;
}

export interface FoundRecords {
  sort: RecordSort;
  /** Rows that match. */
  total: number;
  /** The matched rows by recordKind. */
  kinds: Record<RecordKind, number>;
  kpi: Stat;
  /** The matched rows from `offset`, at most `limit`; none with a limit of 0. */
  rows: { tb: RowTable; i: number }[];
}

/**
 * Records as the records view lists them, from any offset and narrowed by `keep` besides the filters and the search
 * `q`: the AI tools' request search.
 */
export function findRecords(
  ctx: ViewContext,
  {
    sort = "recent",
    offset = 0,
    limit = PAGE_SIZE,
    q = "",
    keep = null,
    names = null,
  }: {
    sort?: string;
    offset?: number;
    limit?: number;
    q?: string;
    keep?: RowKeep | null;
    names?: AccountNames | null;
  } = {},
): FoundRecords {
  const rSort = oneOf(RECORD_SORTS, sort) ? sort : "recent";
  const valueKey = rSort !== "recent" ? (rSort as RecordValue) : null;
  const matched = matchedBlocks(ctx, q.trim().toLowerCase(), valueKey, names, keep);
  const kpiAcc = emptyAcc(true);
  const latency = kpiAcc.latency as Latency;
  const toKpi = [kpiAcc];
  const kinds: Record<RecordKind, number> = { ok: 0, error: 0, retried: 0, canceled: 0, rejected: 0 };
  const total = takeMatched(ctx, matched, valueKey, (t, i) => {
    addLatency(latency, t, i);
    add(toKpi, t, i);
    kinds[recordKind(t, i)] += t.weight(i);
  });
  const skip = Math.max(0, Math.floor(offset));
  const rows = skip < total && limit > 0 ? pickRows(ctx, matched, valueKey, skip, skip + limit) : [];
  return { sort: rSort, total, kinds, kpi: finish(kpiAcc), rows };
}

/** Rows of rolled-up UTC day d from its segment that are in the window and pass the filters and `match`. */
function diskRows(
  ledger: LedgerReader,
  d: number,
  win: TimeWindow,
  filters: Filters,
  match: ((tb: RowTable, i: number) => boolean) | null,
): Rows | null {
  const tb = ledger.dayRows(d);
  if (!tb) return null;
  const rows = select(tb, win, filters);
  return match ? filterRows(rows, match) : rows;
}

/** Sessions, records or live routing; sessions get the project folder magpie's trace named for them. */
export async function requestsView(
  ctx: ViewContext,
  { mode: asked = "", sort = "", page = 1, q = "", whole = false, names = null }: RequestsOptions = {},
): Promise<RequestsData> {
  const search = q || "";
  // A mode the reader picked is kept whatever the filters; live traffic applies them to the trace too.
  const mode = asked || (onlyFilterValue(ctx.ui.session) ? "records" : "sessions");
  const live = mode === "live";
  const [tr, accList] = await Promise.all([
    fetchTrace(ctx.magpie, ctx.ledger),
    live ? fetchAccounts(ctx.magpie) : null,
  ]);
  const routes = tr?.routes || [];
  const liveCount = routes.filter((r) => r.done === false).length;
  if (live) {
    return {
      mode: "live",
      sort: "",
      search,
      ...liveFigures(ctx, search, names),
      liveCount,
      live: buildLiveTrace(tr, ctx.ui, search, buildAccountLookup(accList || []), traceNames(ctx.ledger)),
      page: 1,
      pages: 1,
      shownTotal: 0,
    };
  }
  const res = fromLedger(ctx, mode, sort, search, page, whole, names);
  if (res.mode === "sessions") for (const s of res.sessions) s.folder = ctx.ledger.folders.get(s.id) || "";
  return { ...res, liveCount };
}
