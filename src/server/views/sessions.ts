// The sessions list: those magpie lists from the agents' transcripts and those of the ledger, as one, joined by id.
// Figures are the ledger's; titles, folders and the sessions that never went through the gateway are magpie's
// (sessions/magpie.ts). By recent activity it goes on past the picked range into the sessions before it, and a search
// looks at every session whatever the range; any other order ranks the range's sessions.
import { SESSION_COLUMNS, type SessionColumn } from "../../shared/constants.ts";
import { clockDate } from "../../shared/days.ts";
import { filterMatcher } from "../../shared/filters.ts";
import type { NoTextReason } from "../../shared/session.ts";
import { type Sorting, sortingOf } from "../../shared/sorting.ts";
import type { FilterState, TimeWindow } from "../../shared/types.ts";
import type { SessionPassage, SessionRow, SessionsData } from "../../shared/views.ts";
import { CostSum, costInto } from "../cost.ts";
import type { Latency } from "../latency.ts";
import { maxOf } from "../ledger/rollup.ts";
import type { LedgerReader, RowTable } from "../ledger.ts";
import type { MagpieSession, MagpieSessions } from "../sessions/magpie.ts";
import type { Acc, Filters } from "../stats.ts";
import { add, addLatency, DIMENSIONS, emptyAcc, finish, isUsage, select } from "../stats.ts";
import { localStamp } from "../util.ts";
import { lastBy } from "./accountState.ts";
import { agentNames, nameOrder } from "./common.ts";
import { filtersOf } from "./filter.ts";
import type { ViewContext } from "./types.ts";

const SESSION_PAGE_SIZE = 30;
const EVERY: TimeWindow = { start: Number.NEGATIVE_INFINITY, end: Number.POSITIVE_INFINITY };

/** Where the sessions besides the ledger's come from, and whether their titles and texts may be shown. */
export interface SessionsSource {
  sessions: MagpieSessions;
  showText(): boolean;
  /** The title of the assistant's chat whose requests name this session (chatSession); "" of any other. */
  chatTitle?(id: string): string;
}

/** The sessions magpie lists, by id. */
export interface Listed {
  byId: ReadonlyMap<string, MagpieSession>;
  /** The title of a session, magpie's or that of the assistant's chat it is; "" when it has none or it is hidden. */
  titleOf(id: string): string;
  /** Why there are no titles: magpie could not be asked, or conversation content is off. */
  why?: NoTextReason;
}

export const NOT_LISTED: Listed = { byId: new Map(), titleOf: () => "" };

/** A folder as magpie's trace and records name it: the last two names of its path. */
export const folderName = (cwd: string): string => cwd.split(/[\\/]/).filter(Boolean).slice(-2).join("/");

/** `sessions` by id, without their titles when conversation content is off. */
export function listedOf(sessions: readonly MagpieSession[], source: SessionsSource): Listed {
  if (!source.showText())
    return { ...NOT_LISTED, byId: new Map(sessions.map((s) => [s.id, { ...s, title: "" }])), why: "off" };
  const byId = new Map(sessions.map((s) => [s.id, s]));
  return { byId, titleOf: (id) => byId.get(id)?.title || source.chatTitle?.(id) || "" };
}

/**
 * The sessions magpie lists now. The ledger takes the folder of each of its sessions whose folder it does not know, as
 * magpie's trace names only recent ones, so that a filter on a folder finds them too.
 */
export async function listSessions(ledger: LedgerReader, source: SessionsSource): Promise<Listed> {
  const r = await source.sessions.list();
  if (!r.ok) return { ...listedOf([], source), why: r.why };
  const { session } = ledger.rowsFor([]);
  ledger.noteFolders(
    r.value
      .filter((s) => s.cwd && session.has(s.id) && !ledger.folders.has(s.id))
      .map((s) => ({ session: s.id, folder: folderName(s.cwd) })),
  );
  return listedOf(r.value, source);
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

/** Adds row i to its session's totals in `into`; returns them, or null for a row that belongs to no session. */
function addToSession(into: Map<string, SessionAcc>, tb: RowTable, i: number): SessionAcc | null {
  const id = isUsage(tb, i) ? tb.session.at(i) : "";
  if (!id) return null;
  let s = into.get(id);
  if (!s) {
    s = {
      id,
      acc: emptyAcc(),
      maxContext: 0,
      models: new Map(),
      keyId: DIMENSIONS.callerKey.id(tb, i),
      keyName: DIMENSIONS.callerKey.name(tb, i),
      agent: tb.agentName.at(i) || tb.agent.at(i),
    };
    into.set(id, s);
  }
  add([s.acc], tb, i);
  s.maxContext = Math.max(s.maxContext, maxOf(tb, i, "in"));
  const model = tb.model.at(i);
  if (model) {
    let m = s.models.get(model);
    if (!m) s.models.set(model, (m = new CostSum()));
    costInto(m, tb, i);
  }
  return s;
}

/** Totals of each session's requests in `win`. */
function sessionTotals(ledger: LedgerReader, win: TimeWindow, filters: Filters): Map<string, SessionAcc> {
  const out = new Map<string, SessionAcc>();
  const { tb, idx } = select(ledger.rowsFor([win]), win, filters);
  for (let k = 0; k < idx.length; k++) addToSession(out, tb, idx[k]);
  return out;
}

const LISTED_FILTERS = new Set(["agent", "model", "folder", "session"]);

/**
 * Whether a session the ledger does not have passes the filters: those on what magpie's list tells of it. Any other
 * is on what only the ledger knows, and leaves it out.
 */
function listedFilter(ui: FilterState): (s: MagpieSession) => boolean {
  if (Object.keys(filtersOf(ui)).some((k) => !LISTED_FILTERS.has(k))) return () => false;
  const agent = filterMatcher(ui.agent);
  const model = filterMatcher(ui.model);
  const folder = filterMatcher(ui.folder);
  const session = filterMatcher(ui.session);
  return (s) =>
    (!agent || agent(s.agent)) &&
    (!model || s.models.some(model)) &&
    (!folder || folder(folderName(s.cwd))) &&
    (!session || session(s.id));
}

/** The listed sessions the ledger has no request of that pass the filters. */
function onlyListed({ ledger, ui }: ViewContext, listed: Listed): MagpieSession[] {
  const { session } = ledger.rowsFor([]);
  const own = lastBy(ledger, "sessions", (i) => session.at(i), isUsage);
  const pass = listedFilter(ui);
  return [...listed.byId.values()].filter((s) => !own.has(s.id) && pass(s));
}

/** How many sessions pass the filters, whatever the range: those the list by recent activity goes through. */
export function countSessions(ctx: ViewContext, listed: Listed): number {
  const { tb, idx } = select(ctx.ledger.rowsFor([]), EVERY, filtersOf(ctx.ui));
  const ids = new Set<string>();
  for (let k = 0; k < idx.length; k++) if (isUsage(tb, idx[k])) ids.add(tb.session.at(idx[k]));
  ids.delete("");
  return ids.size + onlyListed(ctx, listed).length;
}

/** What a search looks at in a session, one text in lower case. */
type Facts = (string | undefined)[];
const hasWords = (facts: Facts, words: readonly string[]): boolean => {
  const text = facts.filter(Boolean).join("\n").toLowerCase();
  return words.every((w) => text.includes(w));
};

/** What a session has in each column, as the list shows it; null or "" where it shows nothing. */
const COLUMN_VALUES: Record<SessionColumn, (s: SessionRow) => string | number | null> = {
  recent: (s) => s.lastMs || null,
  cost: (s) => s.cost,
  calls: (s) => s.calls,
  maxContext: (s) => s.maxContext,
  hitRate: (s) => s.hitRate,
  errors: (s) => s.errors,
  title: (s) => s.title,
  agent: (s) => s.agent,
  folder: (s) => s.folder.split("/").pop() ?? "",
  model: (s) => s.topModel,
};

/** The order by a column: those with nothing in it last, whichever way, and equal ones by cost, then the latest. */
function orderBy({ sort, desc }: Sorting<SessionColumn>): (a: SessionRow, b: SessionRow) => number {
  const value = COLUMN_VALUES[sort];
  const names = nameOrder();
  return (a, b) => {
    const x = value(a);
    const y = value(b);
    const none = Number(x === null || x === "") - Number(y === null || y === "");
    if (none) return none;
    const up = typeof x === "string" ? names(x, String(y)) : Number(x) - Number(y);
    return (desc ? -up : up) || b.cost - a.cost || b.lastMs - a.lastMs;
  };
}

export interface SessionsOptions {
  sort: string;
  q: string;
  page: number;
  /** Every session on one page, for a copy of the whole list. */
  whole: boolean;
  listed: Listed;
  /** For a search: a passage of each session in which the words were said. */
  said: ReadonlyMap<string, SessionPassage>;
}

export function sessionsList(
  ctx: ViewContext,
  { sort: asked, q, page, whole, listed, said }: SessionsOptions,
): Omit<SessionsData, "liveCount" | "said"> {
  const { ledger, ui, win, clock } = ctx;
  const filters = filtersOf(ui);
  const sorting = sortingOf(asked, SESSION_COLUMNS);
  // The latest first go on into the sessions before the range; any other order is of the range's.
  const latest = sorting.sort === "recent" && sorting.desc;
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const nameOf = agentNames(ledger);

  const place = (last: number): Pick<SessionRow, "last" | "lastMs" | "day" | "earlier"> => ({
    last: last ? localStamp(last, clock) : "",
    lastMs: last,
    day: last ? clockDate(last, clock) : "",
    ...(!words.length && last < win.start ? { earlier: true as const } : {}),
  });

  /** A session of the ledger; its requests are those of the list's part it is in. */
  const ledgerRow = (s: SessionAcc): SessionRow => {
    const st = finish(s.acc);
    const top = [...s.models].map(([m, c]) => [m, c.value()] as const).sort((a, b) => b[1] - a[1])[0];
    const known = listed.byId.get(s.id);
    // What it did besides the gateway counts as activity, up to where the range ends.
    const last = Math.max(st.last || 0, known && (words.length || known.last < win.end) ? known.last : 0);
    return {
      id: s.id,
      title: listed.titleOf(s.id),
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
      first: st.first ? localStamp(st.first, clock) : "",
      durationMs: st.first && st.last ? st.last - st.first : 0,
      folder: ledger.folders.get(s.id) || "",
      ...place(last),
    };
  };
  const listedRow = (s: MagpieSession): SessionRow => ({
    id: s.id,
    title: s.title,
    keyId: "",
    keyName: "",
    agent: nameOf(s.agent),
    topModel: s.models[0] || "",
    modelsCount: s.models.length,
    calls: null,
    cost: s.cost,
    avgCost: null,
    tokens: s.tokens,
    maxContext: null,
    hitRate: null,
    errors: null,
    overheadShare: null,
    first: s.first ? localStamp(s.first, clock) : "",
    durationMs: Math.max(0, s.last - s.first),
    folder: folderName(s.cwd),
    estimated: true,
    ...place(s.last),
  });

  let rows: SessionRow[];
  if (words.length) {
    rows = [];
    const keep = (id: string, facts: Facts, row: () => SessionRow): void => {
      const passage = said.get(id);
      if (passage || hasWords(facts, words)) rows.push({ ...row(), ...(passage ? { passage } : {}) });
    };
    for (const s of sessionTotals(ledger, EVERY, filters).values()) {
      const known = listed.byId.get(s.id);
      const folder = [ledger.folders.get(s.id), known?.cwd];
      keep(s.id, [s.id, listed.titleOf(s.id), ...folder, s.agent, s.keyName, ...s.models.keys()], () => ledgerRow(s));
    }
    for (const s of onlyListed(ctx, listed))
      keep(s.id, [s.id, s.title, s.cwd, nameOf(s.agent), ...s.models], () => listedRow(s));
  } else {
    const inRange = sessionTotals(ledger, win, filters);
    rows = [...inRange.values()].map(ledgerRow);
    if (latest) {
      const before = sessionTotals(ledger, { start: EVERY.start, end: win.start }, filters);
      for (const s of before.values()) if (!inRange.has(s.id)) rows.push(ledgerRow(s));
    }
    for (const s of onlyListed(ctx, listed))
      if (s.last < win.end && (latest || s.last >= win.start)) rows.push(listedRow(s));
  }
  rows.sort(orderBy(sorting));

  const size = whole ? Math.max(1, rows.length) : SESSION_PAGE_SIZE;
  const pages = Math.max(1, Math.ceil(rows.length / size));
  const p = Math.min(Math.max(1, page), pages);
  const found = words.length ? new Set(rows.map((r) => r.id)) : null;
  return {
    mode: "sessions",
    ...sorting,
    search: q,
    ...rangeFigures(ctx, filters, found),
    sessionTotal: !found && latest ? rows.length : countSessions(ctx, listed),
    sessions: rows.slice((p - 1) * size, p * size),
    page: p,
    pages,
    shownTotal: rows.length,
    ...(listed.why ? { why: listed.why } : {}),
  };
}

/** The ledger's figures of the range's requests, for a search only those of the sessions `found`. */
function rangeFigures(
  { ledger, win }: ViewContext,
  filters: Filters,
  found: ReadonlySet<string> | null,
): Pick<SessionsData, "kpi" | "totalRecords" | "sessionCount" | "noSessionCalls" | "noSessionCost"> {
  const kpi = emptyAcc(true);
  const latency = kpi.latency as Latency;
  const to = [kpi];
  const sessions = new Set<string>();
  const noSessionCost = new CostSum();
  let noSessionCalls = 0;
  let totalRecords = 0;
  const { tb, idx } = select(ledger.rowsFor([win]), win, filters);
  for (let k = 0; k < idx.length; k++) {
    const i = idx[k];
    const session = tb.session.at(i);
    if (found && !found.has(session)) continue;
    addLatency(latency, tb, i);
    add(to, tb, i);
    totalRecords += tb.weight(i);
    if (!isUsage(tb, i)) continue;
    if (session) sessions.add(session);
    else {
      if (!tb.handedOn[i]) noSessionCalls += tb.weight(i);
      costInto(noSessionCost, tb, i);
    }
  }
  return {
    kpi: finish(kpi),
    totalRecords,
    sessionCount: sessions.size,
    noSessionCalls,
    noSessionCost: noSessionCost.value(),
  };
}
