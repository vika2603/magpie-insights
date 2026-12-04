// Failures and retries: failed, rejected, canceled and retried requests grouped by cause, with a
// trend and the affected accounts, keys and models. Tries handed on to a later try are counted, not
// listed: their request is listed by how it ended. A try handed on after its account was refused is
// listed as well, under its account, since that account needs action whatever became of the request.

import type { AnomalyKind, DimensionId, RecordKind } from "../../shared/constants.ts";
import { HOUR, INITIAL_GROUPS, KINDS } from "../../shared/constants.ts";
import { t } from "../../shared/i18n.ts";
import type { RowTable } from "../ledger.ts";
import type { Rows } from "../stats.ts";
import { DIMENSIONS, isFailed, isRequest, select, series, total } from "../stats.ts";
import { localStamp } from "../util.ts";
import { cleanMessage, eventOf, isAnomaly, kindOf, oneOf, PAGE_SIZE } from "./common.ts";
import { filtersOf } from "./filter.ts";
import type {
  AnomaliesData,
  AnomalyCounts,
  AnomalyGroupBrief,
  AnomalyGroupDetail,
  AnomalyGroupParts,
  AnomalyTrendPoint,
  EventRow,
  Tally,
  TopTally,
  ViewContext,
} from "./types.ts";

const MAX_GROUPS = 100;
/** Records sent while the page has them folded: the AI's snapshot of the page lists the newest 8 (viewport.ts). */
const FOLDED_EVENTS = 8;

export interface AnomaliesOptions {
  /** One of KINDS; `problems` (upstream failures and local rejections) otherwise. */
  kind?: string;
  page?: number;
  /** Id of an expanded group. */
  group?: string;
  /** Whether the page has its records unfolded; `events` holds only the newest FOLDED_EVENTS while they are folded. */
  records?: boolean;
}

/**
 * An error message's wording: messages with the same cause often differ in numbers (countdowns,
 * versions, request ids), which are replaced.
 */
const causeText = (err: string): string =>
  cleanMessage(err)
    .replace(/\b[0-9a-f]{12,}\b/gi, "…")
    .replace(/\d+(\.\d+)*/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);

/** Whether a record listed under `kind` was answered: a retried request that succeeded in the end. */
const answered = (kind: RecordKind, tb: RowTable, i: number): boolean =>
  kind === "retried" && !tb.canceled[i] && !isFailed(tb, i);

/** The cause of a record for grouping: its error's wording (causeText), worked out once per message. */
function causeOf(kind: RecordKind, tb: RowTable, i: number): string {
  if (answered(kind, tb, i)) return t("Succeeded after retry");
  const status = tb.status[i];
  const text = tb.err.derived(causeText, i);
  return text || (status ? `HTTP ${status}` : t("No error message"));
}

/** A problem is identified by kind, status, provider and cause; keys, models and accounts are its scope, not part of its identity. */
const groupId = (kind: RecordKind, tb: RowTable, i: number): string =>
  JSON.stringify([kind, tb.status[i], tb.provider.at(i), causeOf(kind, tb, i)]);

/** Counts per value of one dimension of rows `list`, most frequent first. */
function tally(tb: RowTable, list: readonly number[], dim: DimensionId): Tally[] {
  const d = DIMENSIONS[dim];
  const m = new Map<string, Tally>();
  for (const i of list) {
    const id = d.id(tb, i);
    if (dim === "account" && !id) continue;
    let x = m.get(id);
    if (!x) {
      x = { id, name: d.name(tb, i), extra: d.extra?.(tb, i) || "", count: 0 };
      m.set(id, x);
    }
    x.count++;
  }
  return [...m.values()].sort((a, b) => b.count - a.count);
}

const kindParam = (requested: string): AnomalyKind => (oneOf(KINDS, requested) ? requested : "problems");

/** Failed and retried requests of the window, and those listed under `kind` with the kind each is grouped as; all newest first. */
function listed({ tb, idx }: Rows, kind: AnomalyKind) {
  const failed: number[] = [];
  // Requests that needed more than one try, whatever their outcome.
  const retried: number[] = [];
  for (let k = idx.length - 1; k >= 0; k--) {
    const i = idx[k];
    if (isAnomaly(tb, i)) failed.push(i);
    if (tb.tries[i] > 1 && isRequest(tb, i)) retried.push(i);
  }
  const kindOfRow = (i: number): RecordKind => (kind === "retried" ? "retried" : kindOf(tb, i));
  let rows: number[];
  if (kind === "retried") rows = retried;
  else if (kind === "problems") rows = failed.filter((i) => kindOf(tb, i) !== "canceled");
  else rows = failed.filter((i) => kindOf(tb, i) === kind);
  return { failed, retried, rows, kindOfRow };
}

/** Breakdowns and latest records of a group, from its records newest first. */
function partsOf(tb: RowTable, rows: readonly number[], kindOfRow: (i: number) => RecordKind): AnomalyGroupParts {
  return {
    parts: {
      account: tally(tb, rows, "account").slice(0, 8),
      callerKey: tally(tb, rows, "callerKey").slice(0, 8),
      model: tally(tb, rows, "model").slice(0, 8),
      agent: tally(tb, rows, "agent").slice(0, 8),
    },
    samples: rows.slice(0, 3).map((i) => eventOf(tb, i, kindOfRow(i))),
  };
}

/** The parts of one issue group under the range, filters and `kind`; null when there is no such group. */
export function anomalyGroup(ctx: ViewContext, { kind = "problems", group }: { kind?: string; group: string }) {
  const { ledger, ui, win } = ctx;
  const tb = ledger.rowsFor([win]);
  const { rows, kindOfRow } = listed(select(tb, win, filtersOf(ui)), kindParam(kind));
  const own = rows.filter((i) => groupId(kindOfRow(i), tb, i) === group);
  return own.length ? partsOf(tb, own, kindOfRow) : null;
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
  rows: number[];
  series: number[];
}

export async function anomalies(
  ctx: ViewContext,
  { kind: requested = "problems", page = 1, group: picked = "", records = false }: AnomaliesOptions = {},
): Promise<AnomaliesData> {
  const { ledger, ui, win } = ctx;
  const kind = kindParam(requested);
  const tb = ledger.rowsFor([win]);
  const inWindow = select(tb, win, filtersOf(ui));
  const st = total(inWindow);
  const s = series(inWindow, win);
  const { failed, retried, rows, kindOfRow } = listed(inWindow, kind);
  const counts: AnomalyCounts = {
    problems: 0,
    error: 0,
    rejected: 0,
    canceled: 0,
    retried: 0,
    retriedOk: 0,
    handedOn: st.handedOn,
  };
  const bucketKey = s.bucket === "hour" ? DIMENSIONS.hour.id : DIMENSIONS.day.id;
  const slot = new Map(s.buckets.map((b, i) => [b.time, i]));
  // Each kind's points count the rows its tab counts, so the chart of a tab adds up to the tab's count.
  const trend: AnomalyTrendPoint[] = s.buckets.map((b) => ({
    time: b.time,
    error: 0,
    rejected: 0,
    canceled: 0,
    retried: 0,
    calls: b.calls,
  }));
  for (const i of failed) {
    const k = kindOf(tb, i);
    counts[k]++;
    if (k !== "canceled") counts.problems++;
    const b = slot.get(bucketKey(tb, i));
    if (b !== undefined) trend[b][k]++;
  }
  for (const i of retried) {
    const b = slot.get(bucketKey(tb, i));
    if (b !== undefined) trend[b].retried++;
  }
  counts.retried = retried.length;
  counts.retriedOk = retried.filter((i) => !tb.canceled[i] && !isFailed(tb, i)).length;
  const groups = new Map<string, GroupAcc>();
  for (const i of rows) {
    const k = kindOfRow(i);
    const id = groupId(k, tb, i);
    const t = tb.t[i];
    const err = tb.err.at(i);
    let g = groups.get(id);
    if (!g) {
      g = {
        id,
        kind: k,
        status: tb.status[i],
        provider: tb.providerName.at(i) || tb.provider.at(i),
        message: "",
        count: 0,
        first: t,
        last: t,
        rows: [],
        series: new Array<number>(s.buckets.length).fill(0),
      };
      groups.set(id, g);
    }
    g.count++;
    g.rows.push(i);
    // The group shows the newest message.
    if (t >= g.last) {
      g.last = t;
      if (err) g.message = cleanMessage(err);
    }
    if (t < g.first) g.first = t;
    if (!g.message && err) g.message = cleanMessage(err);
    const b = slot.get(bucketKey(tb, i));
    if (b !== undefined) g.series[b]++;
  }
  const now = Date.now();
  // Groups are marked active only while the window reaches the present.
  const live = win.end >= now - 60000;
  const brief = (g: GroupAcc): AnomalyGroupBrief => {
    const top = (dim: DimensionId): TopTally => {
      const all = tally(tb, g.rows, dim);
      return { top: all.slice(0, 3), n: all.length };
    };
    return {
      id: g.id,
      kind: g.kind,
      status: g.status,
      provider: g.provider,
      message: g.message || causeOf(g.kind, tb, g.rows[0]),
      count: g.count,
      first: localStamp(g.first, tb.clock),
      last: localStamp(g.last, tb.clock),
      // Answered requests are no failure in progress; a group's rows share their cause, so its first tells.
      active: live && g.last >= now - HOUR && !answered(g.kind, tb, g.rows[0]),
      series: g.series,
      accounts: top("account"),
      keys: top("callerKey"),
      models: top("model"),
    };
  };
  const sel = picked ? (groups.get(picked) ?? null) : null;
  const shown = sel ? sel.rows : rows;
  const pages = Math.max(1, Math.ceil(shown.length / PAGE_SIZE));
  const p = Math.min(Math.max(1, page), pages);
  const topGroups = [...groups.values()].sort((a, b) => b.count - a.count || b.last - a.last).slice(0, MAX_GROUPS);
  // The page lists the first groups by count, or by last seen; it asks for another's parts when expanded.
  const listedFirst = new Set([
    ...topGroups.slice(0, INITIAL_GROUPS),
    ...[...topGroups].sort((a, b) => b.last - a.last).slice(0, INITIAL_GROUPS),
  ]);
  const groupParts: Record<string, AnomalyGroupParts> = {};
  for (const g of listedFirst) if (g !== sel) groupParts[g.id] = partsOf(tb, g.rows, kindOfRow);
  const group: AnomalyGroupDetail | null = sel && { ...brief(sel), ...partsOf(tb, sel.rows, kindOfRow) };
  return {
    kind,
    counts,
    requests: st.calls,
    tries: st.tries,
    failureRate: st.failureRate,
    bucket: s.bucket,
    trend,
    groups: topGroups.map(brief),
    groupTotal: groups.size,
    group,
    groupParts,
    records,
    events: (records ? shown.slice((p - 1) * PAGE_SIZE, p * PAGE_SIZE) : shown.slice(0, FOLDED_EVENTS)).map(
      (i): EventRow => ({ ...eventOf(tb, i, kindOfRow(i)), session: tb.session.at(i) }),
    ),
    shownTotal: shown.length,
    page: p,
    pages,
  };
}
