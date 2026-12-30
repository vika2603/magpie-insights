// The requests view: the sessions list (sessions.ts), the questions asked in them (questions.ts), and single records
// sorted by cost, time, cache writes or recency, the newest under the requests that magpie's trace has under way.
import type { AccountNames } from "../../shared/accountNames.ts";
import type { RecordColumn, RecordKind, RecordSort } from "../../shared/constants.ts";
import { DAY, FILTERS, RECORD_COLUMNS, RECORD_MESSAGE_CHARS, RECORD_SORTS } from "../../shared/constants.ts";
import { filterMatcher, onlyFilterValue } from "../../shared/filters.ts";
import type { SessionLive } from "../../shared/session.ts";
import { type Sorting, sortingOf } from "../../shared/sorting.ts";
import type { FilterState, Stat, TimeWindow } from "../../shared/types.ts";
import { CostSum, costInto } from "../cost.ts";
import type { Latency } from "../latency.ts";
import type { RecordValue } from "../ledger/rollup.ts";
import { KEEP_TOP, maxOf, RECORD_VALUES, topBy } from "../ledger/rollup.ts";
import { type LedgerReader, type RowTable, UNPRICED } from "../ledger.ts";
import type { AccountLookup } from "../lookup.ts";
import { buildAccountLookup, traceAccount } from "../lookup.ts";
import type { TraceResponse, TraceRoute } from "../magpie.ts";
import type { Launches } from "../sessions/launched.ts";
import type { Filters, Rows } from "../stats.ts";
import {
  type Acc,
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
import { maskKeys } from "../util.ts";
import type { TraceNames } from "./common.ts";
import { cleanMessage, fetchAccounts, fetchTrace, nameOrder, oneOf, PAGE_SIZE, rowBase, traceNames } from "./common.ts";
import { filtersOf } from "./filter.ts";
import { hasQuestions, questionsList } from "./questions.ts";
import {
  briefSessions,
  countSessions,
  type Listed,
  listSessions,
  NOT_LISTED,
  type SessionsSource,
  sessionsList,
} from "./sessions.ts";
import type { LiveRoute, RecordRow, RecordsData, RequestsData, ViewContext } from "./types.ts";

/** How long ago a range may have ended for its newest records to be followed: one up to now ends as it is asked for. */
const STILL_ON_MS = 60_000;

interface RequestsOptions {
  /** `sessions`, `questions` or `records`. With none, a filter on one session shows its records, and no such
   * filter the sessions. */
  mode?: string;
  sort?: string;
  page?: number;
  /**
   * Free-text search: of records over model, key, account, provider, agent, session, stop reason and error; of sessions
   * over title, folder, id, model, agent and key, and over what was said in them; of questions over their first words
   * and what is shown of their session.
   */
  q?: string;
  /** Only the rows that `page` adds to those before it. */
  added?: boolean;
  /** Every row on one page, for a copy of the whole list. */
  whole?: boolean;
  /** Lists the sessions of a request or two as well (briefSessions). */
  withBrief?: boolean;
  /** Names of magpie's accounts: the search finds an account by its alias too. */
  names?: AccountNames | null;
  /** Without it, only the ledger's sessions are given and magpie is not asked for any. */
  sessions?: SessionsSource | null;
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

function recordRow(tb: RowTable, i: number): Omit<RecordRow, "title"> {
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

/** The requests in magpie's trace that pass the filters and the search, the newest first, named as records are. */
export function traceRoutes(
  tr: TraceResponse | null,
  ui: Partial<FilterState> = {},
  search = "",
  lookup: AccountLookup | null = null,
  names: TraceNames = traceNames(null),
): LiveRoute[] {
  const fmtAcc = (provider: string, raw: string | undefined): string =>
    lookup ? lookup.labelFor(provider, raw) : raw || "";
  // The page shows an account by its alias, from its id.
  const accountOf = (provider: string, ref: string, written = ref) => traceAccount(lookup, provider, ref, written);
  const q = search.trim().toLowerCase();
  const facts: Partial<Record<(typeof FILTERS)[number], (r: TraceRoute) => string>> = {
    callerKey: names.keyId,
    model: (r) => r.model || "",
    provider: (r) => r.provider || "",
    agent: (r) => r.agent || "",
    session: (r) => r.session || "",
    folder: (r) => r.folder || "",
    account: (r) => {
      const first = r.order?.[0];
      return first ? accountOf(first.provider || r.provider || "", first.who || first.id || "").accountId : "";
    },
  };
  // The trace does not tell what the other filters are on.
  if (FILTERS.some((k) => ui[k] && !facts[k])) return [];
  const passes = FILTERS.flatMap((k) => {
    const [pass, of] = [filterMatcher(ui[k]), facts[k]];
    return pass && of ? [(r: TraceRoute) => pass(of(r))] : [];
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
  return (tr?.routes || []).filter(matchRoute).reverse().map(mapRoute);
}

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

/** What records are listed by besides time: those with the largest `key` first, then the newest. */
interface RecordOrder {
  key: (tb: RowTable, i: number) => number;
  /** The value `key` is, whose largest rows of a day the rollups keep; none where every row has to be looked at. */
  value: RecordValue | null;
}

const NAME_COLUMNS: Partial<Record<RecordColumn, (tb: RowTable, i: number) => string>> = {
  key: DIMENSIONS.callerKey.name,
  model: (tb, i) => tb.model.at(i),
  provider: (tb, i) => tb.providerName.at(i) || tb.provider.at(i),
};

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

/** Single records, a page of them, and the figures of all that match. */
function recordsList(
  ctx: ViewContext,
  {
    sort,
    q: search,
    page,
    added,
    whole,
    names,
    brief,
    trace,
  }: {
    sort: string;
    q: string;
    page: number;
    added: boolean;
    whole: boolean;
    names: AccountNames | null;
    brief: ReadonlySet<string>;
    trace: readonly LiveRoute[];
  },
  listed: Listed,
): Omit<RecordsData, "liveCount" | "asks"> {
  const sorting = sortingOf(sort, RECORD_COLUMNS);
  const live = !whole && sorting.sort === "recent" && sorting.desc && ctx.win.end > Date.now() - STILL_ON_MS;
  const prompts = new Map(trace.map((r) => [r.id, r.prompt]));
  const valueKey = keptValue(sorting);
  const matched = matchedBlocks(ctx, search.trim().toLowerCase(), valueKey, names);
  const kpiAcc = emptyAcc(true);
  const latency = kpiAcc.latency as Latency;
  const toKpi = [kpiAcc];
  const sessions = new Set<string>();
  let noSessionCalls = 0;
  const noSessionCost = new CostSum();
  const n = takeMatched(ctx, matched, valueKey, (t, i) => {
    addLatency(latency, t, i);
    add(toKpi, t, i);
    if (!isUsage(t, i)) return;
    const session = t.session.at(i);
    if (session) sessions.add(session);
    else {
      if (!t.handedOn[i]) noSessionCalls += t.weight(i);
      costInto(noSessionCost, t, i);
    }
  });
  const size = whole ? Math.max(1, n) : PAGE_SIZE;
  const pages = Math.max(1, Math.ceil(n / size));
  const p = Math.min(Math.max(1, page), pages);
  const records = pickRows(ctx, matched, orderOf(ctx, matched, sorting), added ? (p - 1) * size : 0, p * size).map(
    (x) => {
      const row = recordRow(x.tb, x.i);
      const session = listed.sessionOf(x.tb, x.i);
      const prompt = row.routeId ? prompts.get(row.routeId) : null;
      return {
        ...row,
        title: listed.titleOf(session),
        ...(session === row.session ? {} : { talk: session }),
        ...(prompt ? { prompt } : {}),
      };
    },
  );
  return {
    mode: "records",
    ...sorting,
    search,
    kpi: finish(kpiAcc),
    totalRecords: n,
    sessionCount: sessions.size,
    sessionTotal: countSessions(ctx, listed, brief),
    noSessionCalls,
    noSessionCost: noSessionCost.value(),
    records,
    live,
    running: live ? trace.filter((r) => !r.done).map((r) => ({ ...r, title: listed.titleOf(r.session) })) : [],
    page: p,
    pages,
    shownTotal: n,
  };
}

/** The value whose largest rows `sorting` lists first, when it is one the rollups keep them by. */
const keptValue = ({ sort, desc }: Sorting<RecordColumn>): RecordValue | null =>
  desc && sort !== "recent" && oneOf(RECORD_SORTS, sort) ? sort : null;

/** Whether a record shows nothing where column `sort` has its figure. */
function blank(tb: RowTable, i: number, sort: RecordColumn): boolean {
  if (sort === "cost") return (tb.flags[i] & UNPRICED) !== 0;
  if (sort === "ms") return tb.ms[i] === 0;
  if (sort === "ttft") return tb.ttft[i] === 0;
  return sort === "status" && tb.status[i] === 0;
}

/** How the matched rows are listed by `sorting`, those with nothing in its column last; by time, newest or oldest. */
function orderOf(
  ctx: ViewContext,
  matched: Matched,
  sorting: Sorting<RecordColumn>,
): RecordOrder | "newest" | "oldest" {
  const { sort, desc } = sorting;
  if (sort === "recent") return desc ? "newest" : "oldest";
  const value = keptValue(sorting);
  if (value) return { key: RECORD_VALUES[value], value };
  const sign = desc ? 1 : -1;
  const signed = (figure: number) => (Number.isNaN(figure) ? Number.NEGATIVE_INFINITY : sign * figure);
  const nameAt = NAME_COLUMNS[sort];
  if (nameAt) {
    const names = new Set<string>();
    for (const b of matched.blocks) {
      // An entry of a rolled-up day has the names of the rows it stands for.
      const rows = b.scan ? dayRowsOf(ctx, matched, b) : { tb: matched.tb, idx: b.items };
      for (let k = 0; rows && k < rows.idx.length; k++) names.add(nameAt(rows.tb, rows.idx[k]));
    }
    const rank = new Map([...names].sort(nameOrder()).map((n, k) => [n, n ? k : Number.NaN]));
    return { key: (tb, i) => signed(rank.get(nameAt(tb, i)) ?? Number.NaN), value: null };
  }
  const figure = oneOf(RECORD_SORTS, sort) ? RECORD_VALUES[sort] : (tb: RowTable, i: number) => tb.status[i];
  return { key: (tb, i) => signed(blank(tb, i, sort) ? Number.NaN : figure(tb, i)), value: null };
}

/** A day's matched rows, those of a rolled-up day read from its segment. */
function dayRowsOf({ ledger, win }: ViewContext, { tb, filters, match }: Matched, b: DayBlock): Rows | null {
  return b.disk ? diskRows(ledger, b.d, win, filters, match) : { tb, idx: b.items };
}

/** The matched rows from the `skip`-th to before the `end`-th in `order`. */
function pickRows(
  ctx: ViewContext,
  matched: Matched,
  order: RecordOrder | "newest" | "oldest",
  skip: number,
  end: number,
): { tb: RowTable; i: number }[] {
  const { tb, blocks, filters, narrowed } = matched;
  const { win } = ctx;
  if (order === "newest" || order === "oldest") {
    // The page's rows are counted from the end of time they start at.
    const shown: { tb: RowTable; i: number }[] = [];
    let seen = 0;
    for (const b of order === "newest" ? blocks.toReversed() : blocks) {
      if (seen >= end) break;
      if (seen + b.count <= skip) {
        seen += b.count;
        continue;
      }
      const rows = dayRowsOf(ctx, matched, b);
      const n = rows?.idx.length ?? 0;
      const from = seen;
      for (let j = 0; rows && j < n && seen < end; j++, seen++)
        if (seen >= skip) shown.push({ tb: rows.tb, i: rows.idx[order === "newest" ? n - 1 - j : j] });
      seen = Math.max(seen, Math.min(end, from + b.count));
    }
    return shown;
  }
  const { key, value } = order;
  const k = end;
  const picks = (rows: Rows): Pick[] =>
    topBy(rows.tb, rows.idx, key, k).map((i) => ({ tb: rows.tb, i, k: key(rows.tb, i) }));
  // A rolled-up day wholly within the window keeps its first KEEP_TOP rows by every value sort as rows.
  const kept = (b: DayBlock): boolean =>
    value !== null &&
    !narrowed &&
    !Object.keys(filters).length &&
    k <= KEEP_TOP &&
    b.d * DAY >= win.start &&
    (b.d + 1) * DAY <= win.end;
  const pool: number[] = [];
  const days: DayBlock[] = [];
  for (const b of blocks) {
    if (!b.disk || kept(b)) {
      for (const i of b.items) if (tb.entry[i] === 0) pool.push(i);
    } else days.push(b);
  }
  let top = picks({ tb, idx: pool });
  if (!value) {
    const each = days.flatMap((b) => {
      const rows = dayRowsOf(ctx, matched, b);
      return rows ? picks(rows) : [];
    });
    return [...top, ...each].sort(byValue).slice(skip, k);
  }
  days.sort((a, b) => b.bound - a.bound);
  for (const b of days) {
    if (top.length === k && b.bound < top[k - 1].k) break;
    const rows = dayRowsOf(ctx, matched, b);
    if (rows) top = [...top, ...picks(rows)].sort(byValue).slice(0, k);
  }
  return top.slice(skip);
}

interface FoundRecords {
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
  const rows =
    skip < total && limit > 0
      ? pickRows(ctx, matched, orderOf(ctx, matched, { sort: rSort, desc: true }), skip, skip + limit)
      : [];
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

/** Characters of a search magpie is asked to look for in what was said. */
const SAID_WORDS_CHARS = 200;

/** A speed is told of a reply once it has written this long, as a second of it may come at any; none is above the most. */
const SPEED_MS = 2000;
const MOST_PER_SECOND = 10_000;
/** The replies that ended within this long tell a session's average speed. */
const AVERAGE_MS = 10 * 60_000;

const speedOf = ({ estTok = 0, liveMs = 0 }: TraceRoute): number => {
  const perSecond = liveMs >= SPEED_MS ? (estTok * 1000) / liveMs : 0;
  return perSecond <= MOST_PER_SECOND ? perSecond : 0;
};

/** The sessions with a request under way, and those that launched them, with what their replies have come to. */
export function sessionsAtWork(
  trace: TraceResponse | null,
  launches: Launches | null = null,
  ledger: LedgerReader | null = null,
  now = Date.now(),
): Map<string, SessionLive> {
  const out = new Map<string, SessionLive>();
  const partsOf = (id: string): Set<string> => new Set([id, launches?.topOf(id) || id]);
  for (const r of trace?.routes ?? []) {
    if (r.done !== false || !r.session) continue;
    for (const id of partsOf(r.session)) {
      const known = out.get(id);
      const tokens = (known?.tokens ?? 0) + (r.estTok ?? 0);
      const perSecond = (known?.perSecond ?? 0) + Math.round(speedOf(r));
      out.set(id, {
        ms: Math.max(known?.ms ?? 0, now - (Date.parse(r.time ?? "") || now)),
        ...(tokens ? { tokens } : {}),
        ...(perSecond ? { perSecond } : {}),
      });
    }
  }
  if (!ledger || !out.size) return out;
  const win = { start: now - AVERAGE_MS, end: now + 1 };
  const { tb, idx } = select(ledger.rowsFor([win]), win, {});
  const totals = new Map([...out.keys()].map((id) => [id, emptyAcc()]));
  for (let k = 0; k < idx.length; k++) {
    const of = [...partsOf(tb.session.at(idx[k]))].flatMap((id) => totals.get(id) ?? []);
    if (of.length) add(of, tb, idx[k]);
  }
  for (const [id, x] of out) {
    const { decOut, decMs } = totals.get(id) as Acc;
    const average = decMs ? Math.round((decOut * 1000) / decMs) : 0;
    if (average && average <= MOST_PER_SECOND) x.average = average;
  }
  return out;
}

/** Sessions, questions or records. */
export async function requestsView(
  ctx: ViewContext,
  {
    mode: asked = "",
    sort = "",
    page = 1,
    q = "",
    added = false,
    whole = false,
    withBrief = false,
    names = null,
    sessions: source = null,
  }: RequestsOptions = {},
): Promise<RequestsData> {
  const search = q || "";
  // A mode the reader picked is kept whatever the filters. `live` is in links from when the requests under way had a list
  // of their own.
  const mode = asked || (onlyFilterValue(ctx.ui.session) ? "records" : "sessions");
  const records = mode === "records" || mode === "live";
  const questions = mode === "questions";
  const words = search.trim();
  const searched =
    !records && !questions && words !== "" && words.length <= SAID_WORDS_CHARS && Boolean(source?.showText());
  const [tr, accList, listed, said, recorded] = await Promise.all([
    fetchTrace(ctx.magpie, ctx.ledger),
    fetchAccounts(ctx.magpie),
    source ? listSessions(ctx.ledger, source, !whole) : NOT_LISTED,
    source && searched ? source.sessions.search(words) : null,
    source && searched ? (source.said?.(words) ?? null) : null,
  ]);
  const trace = traceRoutes(
    tr,
    ctx.ui,
    records ? search : "",
    buildAccountLookup(accList || []),
    traceNames(ctx.ledger),
  );
  const brief = briefSessions(ctx.ledger, listed);
  const base = {
    liveCount: trace.filter((r) => !r.done).length,
    asks: !listed.why && Boolean(source?.asked) && hasQuestions(ctx, listed),
    ...(listed.older ? { older: true as const } : {}),
  };
  if (questions)
    return { ...(await questionsList(ctx, { sort, q: words, page, added, whole, listed, brief, source })), ...base };
  if (records)
    return { ...recordsList(ctx, { sort, q: search, page, added, whole, names, brief, trace }, listed), ...base };
  const found = said?.ok ? said.value : null;
  const list = sessionsList(ctx, {
    sort,
    q: words,
    page,
    added,
    whole,
    listed,
    said: new Map([...(recorded?.hits ?? []), ...(found?.hits ?? [])]),
    brief,
    withBrief,
  });
  return {
    ...list,
    live: Object.fromEntries(sessionsAtWork(tr, listed.launches, ctx.ledger)),
    ...(words
      ? {
          said: {
            searched: found !== null || recorded !== null,
            more: Boolean(found?.more || recorded?.more),
            ...(found?.indexing ? { indexing: found.indexing } : {}),
          },
        }
      : {}),
    ...base,
  };
}
