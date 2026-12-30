// Failures: what needs the reader now, whatever the range and filters (attention.ts); the range's health; its
// failures by cause, each with its messages and the accounts, keys and models they hit; and the log of every failed,
// blocked or cancelled request and every failed try magpie handed on to another account, newest first.

import type { CauseId } from "../../shared/causes.ts";
import { CAUSES, isCause } from "../../shared/causes.ts";
import type { DimensionId } from "../../shared/constants.ts";
import type { RowTable } from "../ledger.ts";
import { answeredByOther, DIMENSIONS, isRejected, isRequest, select, series, total } from "../stats.ts";
import { debugFallback, localStamp } from "../util.ts";
import { attentionSpan, classify, needsYou } from "./attention.ts";
import { previousWindow } from "./baseline.ts";
import { cleanMessage, eventOf, fetchAccounts, isAnomaly, PAGE_SIZE } from "./common.ts";
import { filtersOf } from "./filter.ts";
import type {
  CauseGroup,
  CauseMessage,
  EventRow,
  FailuresData,
  FailuresHealth,
  Tally,
  TopTally,
  ViewContext,
} from "./types.ts";

/** Records sent while the page has them folded: the AI's snapshot of the page lists the newest 8 (viewport.ts). */
const FOLDED_EVENTS = 8;
/** Messages a cause's panel lists; the log has the rest. */
const MAX_MESSAGES = 5;

interface FailuresOptions {
  page?: number;
  /** Only the rows that `page` adds to those before it. */
  added?: boolean;
  /** Whether the page has its log unfolded; `events` holds only the newest FOLDED_EVENTS while it is folded. */
  records?: boolean;
  /** The log's cause filter. */
  cause?: string;
  /** The log narrowed to one message, a CauseMessage id. */
  msg?: string;
}

/**
 * An error message's wording: messages with the same cause often differ in numbers (countdowns, versions, request
 * ids), which are replaced.
 */
const causeText = (err: string): string =>
  cleanMessage(err)
    .replace(/\b[0-9a-f]{12,}\b/gi, "…")
    .replace(/\d+(\.\d+)*/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);

/** The id of the message a failed row is counted under (CauseMessage). */
export const messageId = (tb: RowTable, i: number, cause: CauseId): string =>
  JSON.stringify([cause, tb.status[i], tb.provider.at(i), tb.err.derived(causeText, i)]);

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

const top = (tb: RowTable, list: readonly number[], dim: DimensionId): TopTally => {
  const all = tally(tb, list, dim);
  return { top: all.slice(0, 3), n: all.length };
};

/** Rows of one raw message of a cause: one status, provider and message text. */
interface RawMessage {
  cause: CauseId;
  /** A row of it, for its status, provider and wording. */
  row: number;
  rows: number[];
  rescued: number;
}

interface CauseAcc {
  cause: CauseId;
  failed: number;
  blocked: number;
  canceled: number;
  rescued: number;
  last: number;
  series: number[];
  /** Newest first. */
  rows: number[];
  raw: Map<string, RawMessage>;
}

/**
 * The page's order of causes: those with an open item as the items are ordered, then by advice and recency.
 * `openAt` holds the place in the needs-you list of each cause's first open item.
 */
function causeOrder(openAt: ReadonlyMap<CauseId, number>) {
  const tier = (c: CauseId): number => {
    if (openAt.has(c)) return 0;
    const advice = CAUSES[c].advice;
    if (advice === "watch") return 1;
    return advice === "fix" ? 2 : 3;
  };
  const size = (g: CauseAcc): number => g.failed + g.blocked + g.canceled + g.rescued;
  return (a: CauseAcc, b: CauseAcc): number => {
    const ta = tier(a.cause);
    const tb = tier(b.cause);
    if (ta !== tb) return ta - tb;
    if (ta === 0) return (openAt.get(a.cause) as number) - (openAt.get(b.cause) as number) || b.last - a.last;
    if (ta === 3) return size(b) - size(a);
    return b.last - a.last;
  };
}

export async function anomalies(
  ctx: ViewContext,
  { page = 1, added = false, records = false, cause: wanted = "", msg = "" }: FailuresOptions = {},
): Promise<FailuresData> {
  const { magpie, ledger, ui, win } = ctx;
  const [accList, quotas] = await Promise.all([
    fetchAccounts(magpie),
    magpie
      .quotas()
      .then((q) => q.data ?? null)
      .catch(debugFallback("read magpie's quotas", null)),
  ]);
  // Rows are read after the awaits: a merge meanwhile may move them.
  const now = Date.now();
  const prevWin = previousWindow(ui, win, ctx.clock, now);
  const tb = ledger.rowsFor([win, ...(prevWin ? [prevWin] : []), attentionSpan(now)]);
  const nowData = needsYou(ledger, tb, accList, quotas, now);
  const filters = filtersOf(ui);
  const rows = select(tb, win, filters);
  const st = total(rows);
  const prevStat = prevWin ? total(select(tb, prevWin, filters)) : null;
  const s = series(rows, win);
  const bucketKey = s.bucket === "hour" ? DIMENSIONS.hour.id : DIMENSIONS.day.id;
  const slot = new Map(s.buckets.map((b, k) => [b.time, k]));
  const trend: FailuresHealth["trend"] = s.buckets.map((b) => ({ time: b.time, failed: 0, blocked: 0 }));

  const accs = new Map<CauseId, CauseAcc>();
  /** Every listed row, newest first. */
  const listed: number[] = [];
  const { idx } = rows;
  let other = 0;
  for (let k = idx.length - 1; k >= 0; k--) {
    const i = idx[k];
    if (isRequest(tb, i) && answeredByOther(tb, i)) other += tb.weight(i);
    if (!isAnomaly(tb, i)) continue;
    const cause = classify(tb, i);
    listed.push(i);
    let g = accs.get(cause);
    if (!g) {
      g = {
        cause,
        failed: 0,
        blocked: 0,
        canceled: 0,
        rescued: 0,
        last: tb.t[i],
        series: new Array<number>(s.buckets.length).fill(0),
        rows: [],
        raw: new Map(),
      };
      accs.set(cause, g);
    }
    const b = slot.get(bucketKey(tb, i));
    // Counted as Usage counts them (stats.ts add): a local rejection as blocked, a try handed on as rescued.
    const handedOn = tb.handedOn[i] === 1;
    if (isRejected(tb, i)) {
      g.blocked++;
      if (b !== undefined) trend[b].blocked++;
    } else if (handedOn) g.rescued++;
    else if (tb.canceled[i]) g.canceled++;
    else {
      g.failed++;
      if (b !== undefined) trend[b].failed++;
    }
    if (b !== undefined) g.series[b]++;
    g.rows.push(i);
    const rawKey = `${tb.status[i]}\u0001${tb.provider.ids[i]}\u0001${tb.err.ids[i]}`;
    let m = g.raw.get(rawKey);
    if (!m) {
      m = { cause, row: i, rows: [], rescued: 0 };
      g.raw.set(rawKey, m);
    }
    m.rows.push(i);
    if (handedOn && !isRejected(tb, i)) m.rescued++;
  }

  // "Account keeps failing" is no cause of a message: its item belongs to the causes of the account's failed tries
  // since the item began, so the reader finds it below the box like any other.
  const failingIds = new Map<CauseId, string[]>();
  const failing = nowData.open.filter((a) => a.cause === "failing");
  if (failing.length) {
    const since = new Map(failing.map((a) => [a.scope.id, { id: a.id, t: Date.parse(a.first) }]));
    for (const g of accs.values()) {
      if (CAUSES[g.cause].advice !== "watch") continue;
      const held = new Set<string>();
      for (const i of g.rows) {
        const f = since.get(DIMENSIONS.account.id(tb, i));
        if (f && tb.t[i] >= f.t) held.add(f.id);
      }
      if (held.size)
        failingIds.set(
          g.cause,
          failing.filter((a) => held.has(a.id)).map((a) => a.id),
        );
    }
  }
  const openAt = new Map<CauseId, number>();
  nowData.open.forEach((a, k) => {
    for (const [c, ids] of failingIds) if (ids.includes(a.id) && !openAt.has(c)) openAt.set(c, k);
    if (!openAt.has(a.cause)) openAt.set(a.cause, k);
  });

  // Raw messages that differ only in numbers are one message.
  const messageRows = new Map<string, number[]>();
  const causes: CauseGroup[] = [...accs.values()].sort(causeOrder(openAt)).map((g) => {
    const held = failingIds.get(g.cause) || [];
    const merged = new Map<string, CauseMessage & { lastT: number }>();
    for (const m of g.raw.values()) {
      const i = m.row;
      const provider = tb.providerName.at(i) || tb.provider.at(i);
      const id = messageId(tb, i, g.cause);
      let x = merged.get(id);
      if (!x) {
        x = { id, message: "", provider, status: tb.status[i], count: 0, rescued: 0, last: "", lastT: -1 };
        merged.set(id, x);
      }
      x.count += m.rows.length;
      x.rescued += m.rescued;
      // m.rows is newest first: the message shows its newest wording.
      const newest = m.rows[0];
      if (tb.t[newest] > x.lastT) {
        x.lastT = tb.t[newest];
        x.last = localStamp(x.lastT, tb.clock);
        x.message = cleanMessage(tb.err.at(newest));
      }
      const list = messageRows.get(id);
      if (list) list.push(...m.rows);
      else messageRows.set(id, [...m.rows]);
    }
    const messages = [...merged.values()]
      .sort((a, b) => b.count - a.count || b.lastT - a.lastT)
      .map(({ lastT: _, ...x }): CauseMessage => x);
    return {
      cause: g.cause,
      advice: CAUSES[g.cause].advice,
      openItems: nowData.open.filter((a) => a.cause === g.cause).length + held.length,
      failing: held,
      failed: g.failed,
      blocked: g.blocked,
      canceled: g.canceled,
      rescued: g.rescued,
      last: localStamp(tb.t[g.rows[0]], tb.clock),
      series: g.series,
      messages: messages.slice(0, MAX_MESSAGES),
      messageTotal: messages.length,
      accounts: top(tb, g.rows, "account"),
      keys: top(tb, g.rows, "callerKey"),
      models: top(tb, g.rows, "model"),
    };
  });

  const cause = isCause(wanted) ? wanted : "";
  let shown: number[] = listed;
  if (msg) {
    // A message's rows come from several raw messages, each newest first: rows are in time order by index.
    shown = (messageRows.get(msg) || []).sort((a, b) => b - a);
    if (cause) shown = shown.filter((i) => classify(tb, i) === cause);
  } else if (cause) shown = accs.get(cause)?.rows || [];
  const pages = Math.max(1, Math.ceil(shown.length / PAGE_SIZE));
  const p = Math.min(Math.max(1, page), pages);
  const health: FailuresHealth = {
    requests: st.calls,
    failed: st.errors,
    failureRate: st.failureRate,
    blocked: st.rejected,
    retriedOk: st.retriedOk,
    canceled: st.canceled,
    answeredByOther: other,
    prev: prevWin && prevStat?.calls ? { label: prevWin.label, failureRate: prevStat.failureRate } : null,
    bucket: s.bucket,
    trend,
  };
  return {
    now: nowData,
    health,
    causes,
    cause,
    msg,
    records,
    events: (records ? shown.slice(added ? (p - 1) * PAGE_SIZE : 0, p * PAGE_SIZE) : shown.slice(0, FOLDED_EVENTS)).map(
      (i): EventRow => {
        const e: EventRow = { ...eventOf(tb, i), session: tb.session.at(i), cause: classify(tb, i) };
        if (tb.handedOn[i] && !isRejected(tb, i)) e.rescued = true;
        return e;
      },
    ),
    shownTotal: shown.length,
    page: p,
    pages,
  };
}
