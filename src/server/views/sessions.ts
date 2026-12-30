// The sessions list: those magpie lists from the agents' transcripts and those of the ledger, as one, joined by id.
// Figures are the ledger's; titles, folders and the sessions that never went through the gateway are magpie's
// (sessions/magpie.ts). By recent activity it goes on past the picked range into the sessions before it, and a search
// looks at every session whatever the range; any other order ranks the range's sessions.
import { SESSION_COLUMNS, type SessionColumn } from "../../shared/constants.ts";
import { clockDate } from "../../shared/days.ts";
import { filterMatcher } from "../../shared/filters.ts";
import { isTalkId, type NoTextReason } from "../../shared/session.ts";
import { sortingOf } from "../../shared/sorting.ts";
import type { FilterState, TimeWindow } from "../../shared/types.ts";
import type { SessionPassage, SessionRow, SessionsData } from "../../shared/views.ts";
import { CostSum, costInto } from "../cost.ts";
import type { Latency } from "../latency.ts";
import type { LedgerReader, RowTable } from "../ledger.ts";
import type { AskedReader } from "../sessions/asked.ts";
import type { Launches } from "../sessions/launched.ts";
import type { MagpieSession, MagpieSessions } from "../sessions/magpie.ts";
import type { SaidInRecords } from "../sessions/said.ts";
import type { UnnamedTalks } from "../sessions/unnamed.ts";
import type { Filters } from "../stats.ts";
import { add, addLatency, DIMENSIONS, EVERY, emptyAcc, finish, isUsage, select } from "../stats.ts";
import { localStamp } from "../util.ts";
import { lastBy } from "./accountState.ts";
import { agentNames } from "./common.ts";
import { filtersOf } from "./filter.ts";
import {
  addTo,
  type ColumnValues,
  emptyTally,
  type Facts,
  hasWords,
  modelsOf,
  orderBy,
  pageOf,
  type Tally,
  wordsOf,
} from "./listing.ts";
import type { ViewContext } from "./types.ts";

const SESSION_PAGE_SIZE = 30;
/** Requests of a session the list folds away at most: model checks and scripts leave hundreds with no more. */
const BRIEF_CALLS = 2;
/** Sessions of a list looked at for what launched them, the latest first. */
const LAUNCHES_LOOKED = 400;

/** Where the sessions besides the ledger's come from, and whether their titles and texts may be shown. */
export interface SessionsSource {
  sessions: MagpieSessions;
  showText(): boolean;
  /** The title of the assistant's chat whose requests name this session (chatSession); "" of any other. */
  chatTitle?(id: string): string;
  /** When each question of a session was asked. */
  asked?: AskedReader;
  /** The conversations of requests that name no session. */
  talks?: UnnamedTalks;
  /** Which sessions launched others. */
  launches?: Launches;
  /** Searches what was said in the sessions magpie has no transcript of; null when none of them may be read. */
  said?(words: string): Promise<SaidInRecords | null>;
}

/** The sessions magpie lists, by id. */
export interface Listed {
  byId: ReadonlyMap<string, MagpieSession>;
  /** The title of a session, magpie's or that of the assistant's chat it is; "" when it has none or it is hidden. */
  titleOf(id: string): string;
  /** The session of row i, or the conversation it is of when it names none (sessions/unnamed.ts); "" without either. */
  sessionOf(tb: RowTable, i: number): string;
  /** Which sessions launched others; null where that is not looked for. */
  launches: Launches | null;
  /** Why there are no titles: magpie could not be asked, or conversation content is off. */
  why?: NoTextReason;
  /** A newer list is on its way. */
  older?: true;
}

const namedIn = (tb: RowTable, i: number): string => tb.session.at(i);
export const NOT_LISTED: Listed = { byId: new Map(), titleOf: () => "", sessionOf: namedIn, launches: null };

/** A folder as magpie's trace and records name it: the last two names of its path. */
export const folderName = (cwd: string): string => cwd.split(/[\\/]/).filter(Boolean).slice(-2).join("/");

/** `sessions` by id, without their titles when conversation content is off; `names` are those the ledger has of any. */
function listedOf(
  sessions: readonly MagpieSession[],
  source: SessionsSource,
  names: ReadonlyMap<string, string>,
): Listed {
  if (!source.showText())
    return { ...NOT_LISTED, byId: new Map(sessions.map((s) => [s.id, { ...s, title: "" }])), why: "off" };
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const { talks } = source;
  return {
    byId,
    titleOf: (id) => byId.get(id)?.title || source.chatTitle?.(id) || talks?.get(id)?.title || names.get(id) || "",
    sessionOf: talks ? (tb, i) => tb.session.at(i) || talks.idOf(tb.routeId[i]) : namedIn,
    launches: source.launches ?? null,
  };
}

/**
 * The sessions magpie lists now, or `soon`, for a view that is then built again. The ledger takes the folder of each of its sessions whose folder it does not know, as
 * magpie's trace names only recent ones, so that a filter on a folder finds them too.
 */
export async function listSessions(ledger: LedgerReader, source: SessionsSource, soon = false): Promise<Listed> {
  const asked = soon ? source.sessions.latest() : source.sessions.list().then((answer) => ({ answer, older: false }));
  const [{ answer: r, older }] = await Promise.all([asked, source.talks?.look(ledger)]);
  const names = ledger.titles.sessions;
  if (!r.ok) return { ...listedOf([], source, names), why: r.why };
  const { session } = ledger.rowsFor([]);
  ledger.noteFolders(
    r.value
      .filter((s) => s.cwd && session.has(s.id) && !ledger.folders.has(s.id))
      .map((s) => ({ session: s.id, folder: folderName(s.cwd) })),
  );
  return { ...listedOf(r.value, source, names), ...(older ? { older } : {}) };
}

interface SessionAcc extends Tally {
  id: string;
  keyId: string;
  keyName: string;
  agent: string;
}

/** Adds row i to its session's totals in `into`; returns them, or null for a row that belongs to no session. */
function addToSession(
  into: Map<string, SessionAcc>,
  tb: RowTable,
  i: number,
  sessionOf: Listed["sessionOf"],
): SessionAcc | null {
  const id = isUsage(tb, i) ? sessionOf(tb, i) : "";
  if (!id) return null;
  let s = into.get(id);
  if (!s) {
    s = {
      id,
      ...emptyTally(),
      keyId: DIMENSIONS.callerKey.id(tb, i),
      keyName: DIMENSIONS.callerKey.name(tb, i),
      agent: tb.agentName.at(i) || tb.agent.at(i),
    };
    into.set(id, s);
  }
  addTo(s, tb, i);
  return s;
}

/** Totals of each session's requests in `win`. */
function sessionTotals(
  ledger: LedgerReader,
  win: TimeWindow,
  filters: Filters,
  { sessionOf }: Listed,
): Map<string, SessionAcc> {
  const out = new Map<string, SessionAcc>();
  const { tb, idx } = select(ledger.rowsFor([win]), win, filters);
  for (let k = 0; k < idx.length; k++) addToSession(out, tb, idx[k], sessionOf);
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

/**
 * The sessions with BRIEF_CALLS requests or fewer, whatever the range. Not among them are those magpie lists, which were
 * held on this machine, and conversations that name no session, which have more requests than could be told to be theirs.
 */
export function briefSessions(ledger: LedgerReader, { byId, sessionOf }: Listed): Set<string> {
  const { tb, idx } = select(ledger.rowsFor([]), EVERY, {});
  const calls = new Map<string, number>();
  for (let k = 0; k < idx.length; k++) {
    const i = idx[k];
    const id = isUsage(tb, i) ? sessionOf(tb, i) : "";
    if (id) calls.set(id, (calls.get(id) ?? 0) + tb.weight(i));
  }
  return new Set([...calls].flatMap(([id, n]) => (n <= BRIEF_CALLS && !byId.has(id) && !isTalkId(id) ? [id] : [])));
}

/** How many sessions of the range pass the filters, without those another launched, and the `brief` unless all are. */
export function countSessions(ctx: ViewContext, listed: Listed, brief: ReadonlySet<string>): number {
  const { ledger, ui, win } = ctx;
  const { tb, idx } = select(ledger.rowsFor([win]), win, filtersOf(ui));
  const ids = new Set<string>();
  for (let k = 0; k < idx.length; k++) if (isUsage(tb, idx[k])) ids.add(listed.sessionOf(tb, idx[k]));
  ids.delete("");
  const others = onlyListed(ctx, listed).filter((s) => s.last >= win.start && s.last < win.end).length;
  const topOf = (id: string): string => listed.launches?.topOf(id) || "";
  const tops = new Set([...ids].map(topOf));
  const own = [...ids].filter((id) => (!brief.has(id) || tops.has(id)) && !ids.has(topOf(id)));
  return own.length + others || ids.size;
}

const COLUMN_VALUES: ColumnValues<SessionRow, SessionColumn> = {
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

interface SessionsOptions {
  sort: string;
  q: string;
  page: number;
  /** Every session on one page, for a copy of the whole list. */
  added: boolean;
  whole: boolean;
  listed: Listed;
  /** For a search: a passage of each session in which the words were said. */
  said: ReadonlyMap<string, SessionPassage>;
  /** The sessions folded into a line (briefSessions), and whether they are listed all the same. */
  brief: ReadonlySet<string>;
  withBrief: boolean;
}

export function sessionsList(
  ctx: ViewContext,
  { sort: asked, q, page, added, whole, listed, said, brief, withBrief }: SessionsOptions,
): Omit<SessionsData, "liveCount" | "asks" | "said" | "live"> {
  const { ledger, ui, win, clock } = ctx;
  const filters = filtersOf(ui);
  const sorting = sortingOf(asked, SESSION_COLUMNS);
  // The latest first go on into the sessions before the range; any other order is of the range's.
  const latest = sorting.sort === "recent" && sorting.desc;
  const words = wordsOf(q);
  const nameOf = agentNames(ledger);

  const lastSeen = (last: number): Pick<SessionRow, "last" | "lastMs" | "day" | "earlier"> => ({
    last: last ? localStamp(last, clock) : "",
    lastMs: last,
    day: last ? clockDate(last, clock) : "",
    ...(!words.length && last < win.start ? { earlier: true as const } : {}),
  });

  /** A session of the ledger; its requests are those of the list's part it is in. */
  const ledgerRow = (s: SessionAcc): SessionRow => {
    const st = finish(s.acc);
    const known = listed.byId.get(s.id);
    // What it did besides the gateway counts as activity, up to where the range ends.
    const last = Math.max(st.last || 0, known && (words.length || known.last < win.end) ? known.last : 0);
    return {
      id: s.id,
      title: listed.titleOf(s.id),
      keyId: s.keyId,
      keyName: s.keyName,
      agent: s.agent,
      ...modelsOf(s),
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
      ...lastSeen(last),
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
    ...lastSeen(s.last),
  });

  let rows: SessionRow[];
  if (words.length) {
    rows = [];
    const keep = (id: string, facts: Facts, row: () => SessionRow): void => {
      const passage = said.get(id);
      if (passage || hasWords(facts, words)) rows.push({ ...row(), ...(passage ? { passage } : {}) });
    };
    for (const s of sessionTotals(ledger, EVERY, filters, listed).values()) {
      const known = listed.byId.get(s.id);
      const folder = [ledger.folders.get(s.id), known?.cwd];
      keep(s.id, [s.id, listed.titleOf(s.id), ...folder, s.agent, s.keyName, ...s.models.keys()], () => ledgerRow(s));
    }
    for (const s of onlyListed(ctx, listed))
      keep(s.id, [s.id, s.title, s.cwd, nameOf(s.agent), ...s.models], () => listedRow(s));
  } else {
    const inRange = sessionTotals(ledger, win, filters, listed);
    rows = [...inRange.values()].map(ledgerRow);
    if (latest) {
      const before = sessionTotals(ledger, { start: EVERY.start, end: win.start }, filters, listed);
      for (const s of before.values()) if (!inRange.has(s.id)) rows.push(ledgerRow(s));
    }
    for (const s of onlyListed(ctx, listed))
      if (s.last < win.end && (latest || s.last >= win.start)) rows.push(listedRow(s));
  }
  // A session another of the list launched is that one's to show.
  let looking = false;
  if (!words.length && !whole && listed.launches) {
    const { launches } = listed;
    const lately = rows.filter((r) => !brief.has(r.id) && !r.estimated).sort((a, b) => b.lastMs - a.lastMs);
    looking = launches.want(lately.slice(0, LAUNCHES_LOOKED).map((r) => r.id));
    const byId = new Map(rows.map((r) => [r.id, r]));
    rows = rows.filter((r) => {
      const top = byId.get(launches.topOf(r.id));
      // One still at work in the range stays, where its launcher is of the time before.
      if (!top || (top.earlier && !r.earlier)) return true;
      // One of the range has the figures of the range only.
      if (top.earlier || !r.earlier)
        top.launched = { n: (top.launched?.n ?? 0) + 1, cost: (top.launched?.cost ?? 0) + r.cost };
      return false;
    });
  }
  const short = words.length ? [] : rows.filter((r) => brief.has(r.id) && !r.launched);
  const folded = !withBrief && !whole && short.length < rows.length;
  if (folded && short.length) {
    const away = new Set(short);
    rows = rows.filter((r) => !away.has(r));
  }
  const shortNow = short.filter((r) => !r.earlier);
  rows.sort(orderBy(COLUMN_VALUES, sorting, (a, b) => b.cost - a.cost || b.lastMs - a.lastMs));

  const { shown, ...place } = pageOf(rows, { page, size: SESSION_PAGE_SIZE, added, whole });
  const found = words.length ? new Set(rows.map((r) => r.id)) : null;
  return {
    mode: "sessions",
    ...sorting,
    search: q,
    ...rangeFigures(ctx, filters, found, listed.sessionOf),
    sessionTotal: countSessions(ctx, listed, brief),
    sessions: shown,
    ...place,
    shownTotal: rows.length,
    ...(shortNow.length && shortNow.length < rows.length + (folded ? shortNow.length : 0)
      ? { brief: { n: shortNow.length, cost: shortNow.reduce((sum, r) => sum + r.cost, 0), shown: !folded } }
      : {}),
    ...(listed.why ? { why: listed.why } : {}),
    ...(looking ? { looking } : {}),
  };
}

/** The ledger's figures of the range's requests, for a search only those of the sessions `found`. */
export function rangeFigures(
  { ledger, win }: ViewContext,
  filters: Filters,
  found: ReadonlySet<string> | null,
  sessionOf: Listed["sessionOf"] = namedIn,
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
    const session = sessionOf(tb, i);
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
