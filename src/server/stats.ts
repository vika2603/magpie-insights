// Statistics over the local ledger: cut a time window, filter and group by any dimension, and build
// hourly or daily series.
// Rules match magpie's internal/usage: requests rejected locally (no provider and status ≥ 400) are
// not usage and are only counted; magpie's own calls (tests, MCP tool calls, search API asks) are
// listed but counted nowhere; canceled is what magpie marks as canceled; failed is status ≥ 400
// or an error message, excluding canceled.
// When magpie retries a request on another account or provider, the failed try is a row of its own
// marked handed on: it counts as a try, and its tokens and cost count, but it is neither a request
// nor a failed request. The row that ends the request carries the number of tries.

import type { DimensionId } from "../shared/constants.ts";
import { DAY, DIM_NAMES, HOUR, OTHER, SERVED_SAME, SERVED_UNKNOWN } from "../shared/constants.ts";
import { filterMatcher, servedName } from "../shared/filters.ts";
import { localeTag, msg, t } from "../shared/i18n.ts";
import type { FilterState, Stat, TimeWindow } from "../shared/types.ts";
import type { Bucket, PivotHeader, SeriesBucket, SplitValue } from "../shared/views.ts";
import type { CostParts } from "./cost.ts";
import { addParts, carryCost, costInto, costOf, partHi, partLo, partMid, splitCost } from "./cost.ts";
import { Latency, NO_VALUE } from "./latency.ts";
import { entryLatency } from "./ledger/rollup.ts";
import type { LedgerReader, RowTable } from "./ledger.ts";
import { CANCELED, FAILED, HANDED_ON, PROBE, REJECTED, UNPRICED } from "./ledger.ts";
import type { DayClock } from "./util.ts";
import {
  addDays,
  dayTime,
  hourKey,
  hourStart,
  localDate,
  dayStart as midnight,
  pad2 as pad,
  weekdayOf,
} from "./util.ts";

export { OTHER } from "../shared/constants.ts";
export type { Bucket, SplitValue };

/** Items of a table picked by index, in time order: rows, and rollup entries that stand for theirs. */
export interface Rows {
  readonly tb: RowTable;
  readonly idx: ArrayLike<number>;
}

/** Every row of `tb`. */
export function allRows(tb: RowTable): Rows {
  const idx = new Uint32Array(tb.n);
  for (let i = 0; i < idx.length; i++) idx[i] = i;
  return { tb, idx };
}

/** The rows of `rows` for which `keep` holds. */
export function filterRows(rows: Rows, keep: (tb: RowTable, i: number) => boolean): Rows {
  const { tb, idx } = rows;
  const out: number[] = [];
  for (let k = 0; k < idx.length; k++) if (keep(tb, idx[k])) out.push(idx[k]);
  return { tb, idx: out };
}

// Row classes are worked out once per row (RowTable.flags).
export const isRejected = (tb: RowTable, i: number): boolean => (tb.flags[i] & REJECTED) !== 0;
/** Whether the row failed; for a try handed on, the try failed but its request did not (yet). */
export const isFailed = (tb: RowTable, i: number): boolean => (tb.flags[i] & FAILED) !== 0;
/** magpie's own call: a provider test or model list, an MCP tool call, or a search API ask. */
export const isProbe = (tb: RowTable, i: number): boolean => (tb.flags[i] & PROBE) !== 0;
/** Whether the row's tokens and cost count: neither a local rejection nor magpie's own call. */
export const isUsage = (tb: RowTable, i: number): boolean => (tb.flags[i] & (REJECTED | PROBE)) === 0;
/** Whether the row ends a request: usage, and not a try handed on to the next. */
export const isRequest = (tb: RowTable, i: number): boolean => (tb.flags[i] & (REJECTED | PROBE | HANDED_ON)) === 0;

const endpointOf = (ep: string): string => ep.split(" → ")[0];
const weekdayText = (day: string): string => String(weekdayOf(day));
// Monday of the week of a date, for the week dimension.
const mondayOf = (day: string): string => addDays(day, -weekdayOf(day));
const HOURS = Array.from({ length: 24 }, (_, h) => pad(h));

const ACCESS: Record<string, string> = {
  subscription: msg("Subscription account"),
  api: msg("API key"),
  "": msg("(local rejection)"),
};
// magpie's Record.Source values.
const SOURCES: Record<string, string> = {
  "": msg("Gateway"),
  log: msg("Agent session file"),
  reported: msg("Reported by client"),
  probe: msg("magpie test"),
  mcp: msg("MCP tool call"),
  search: msg("Search API"),
};

/** Name of the upstream API key that served the row: its current name in magpie, the name the row carries, or the fingerprint. */
export const upKeyLabel = (tb: RowTable, i: number): string => tb.keyLabel(i);
/** Whether an upstream API key, not a subscription account, served the row. */
export const keyServed = (tb: RowTable, i: number): boolean => tb.account.ids[i] === 0 && tb.upKey.ids[i] !== 0;

export interface Dimension {
  /** Marked with msg(); pass through t() where shown. */
  label: string;
  /** Value used for grouping and filtering. */
  id: (tb: RowTable, i: number) => string;
  /** Display name for the page. */
  name: (tb: RowTable, i: number) => string;
  extra?: (tb: RowTable, i: number) => string;
  /** Time dimensions sort pivot columns by time instead of rank. */
  time?: boolean;
}

const providerOf = (tb: RowTable, i: number): string => tb.providerName.at(i) || tb.provider.at(i);

/** A gateway key's display name: its name, else the start of its id; requests without a key get a label. */
export const gatewayKeyName = (id: string, name: string): string =>
  id ? name || id.slice(0, 8) : t("(no gateway key)");

/** A session in a line: its name, else its folder and the start of its id. */
export const sessionName = (tb: RowTable, session: string): string =>
  tb.titles.sessions.get(session) || [tb.folders.get(session), session.slice(0, 8)].filter(Boolean).join(" · ");

function sessionText(tb: RowTable, i: number): string {
  return sessionName(tb, tb.session.at(i));
}

export const DIMENSIONS: Record<DimensionId, Dimension> = {
  callerKey: {
    label: DIM_NAMES.callerKey,
    id: (tb, i) => tb.key.at(i) || "none",
    name: (tb, i) => gatewayKeyName(tb.key.at(i), tb.keyName.at(i)),
  },
  model: { label: DIM_NAMES.model, id: (tb, i) => tb.model.at(i), name: (tb, i) => tb.model.at(i) || t("(none)") },
  provider: {
    label: DIM_NAMES.provider,
    id: (tb, i) => tb.provider.at(i),
    name: (tb, i) => providerOf(tb, i) || t("(local rejection)"),
  },
  // One email can be an account of several providers (ChatGPT and Antigravity), so the id includes
  // the provider. A row an upstream API key served has no account; the key stands in for it.
  account: {
    label: DIM_NAMES.account,
    id: (tb, i) => {
      if (tb.account.ids[i] !== 0) return tb.account.pair(tb.provider, i);
      // The fingerprint, not the name, so filters and links survive a rename or a name not yet loaded.
      return tb.upKey.ids[i] !== 0 ? tb.upKey.pair(tb.provider, i) : "";
    },
    name: (tb, i) => tb.account.at(i) || upKeyLabel(tb, i) || t("(no account)"),
    extra: providerOf,
  },
  agent: {
    label: DIM_NAMES.agent,
    id: (tb, i) => tb.agent.at(i),
    name: (tb, i) => tb.agentName.at(i) || tb.agent.at(i) || t("(unknown)"),
  },
  effort: {
    label: DIM_NAMES.effort,
    id: (tb, i) => tb.effort.at(i),
    name: (tb, i) => tb.effort.at(i) || t("(default)"),
  },
  status: {
    label: DIM_NAMES.status,
    id: (tb, i) => tb.statusId(i),
    name: (tb, i) => {
      const status = tb.status[i];
      return tb.canceled[i] ? t("{status} interrupted", { status }) : String(status || "—");
    },
  },
  access: {
    label: DIM_NAMES.access,
    id: (tb, i) => tb.access.at(i),
    name: (tb, i) => {
      const access = tb.access.at(i);
      return Object.hasOwn(ACCESS, access) ? t(ACCESS[access]) : access || t("(none)");
    },
  },
  endpoint: {
    label: DIM_NAMES.endpoint,
    id: (tb, i) => tb.ep.derived(endpointOf, i),
    name: (tb, i) => tb.ep.derived(endpointOf, i) || t("(none)"),
  },
  stop: { label: DIM_NAMES.stop, id: (tb, i) => tb.stop.at(i), name: (tb, i) => tb.stop.at(i) || t("(none)") },
  session: {
    label: DIM_NAMES.session,
    id: (tb, i) => tb.session.at(i),
    name: (tb, i) => {
      const session = tb.session.at(i);
      return session ? tb.titles.sessions.get(session) || session.slice(0, 8) : t("(no session)");
    },
    extra: (tb, i) => tb.folder(i),
  },
  // Known for the sessions magpie's trace named; see Ledger.noteFolders.
  folder: {
    label: DIM_NAMES.folder,
    id: (tb, i) => tb.folder(i),
    name: (tb, i) => tb.folder(i) || t("(no folder)"),
  },
  requested: {
    label: DIM_NAMES.requested,
    id: (tb, i) => tb.req.at(i),
    name: (tb, i) => tb.req.at(i) || t("(not recorded)"),
  },
  served: {
    label: DIM_NAMES.served,
    id: (tb, i) => tb.served.at(i) || SERVED_SAME,
    name: (tb, i) => servedName(tb.served.at(i) || SERVED_SAME),
  },
  purpose: {
    label: DIM_NAMES.purpose,
    id: (tb, i) => tb.purpose.at(i),
    name: (tb, i) => tb.purpose.at(i) || t("(unmarked)"),
  },
  subagent: {
    label: DIM_NAMES.subagent,
    id: (tb, i) => tb.subagent.at(i),
    name: (tb, i) => {
      const subagent = tb.subagent.at(i);
      return subagent ? tb.titles.subagents.get(subagent) || subagent.slice(0, 8) : t("(main agent)");
    },
    // The session it was started in, which tells what it was for where its own name does not.
    extra: (tb, i) => (tb.subagent.at(i) ? sessionText(tb, i) : ""),
  },
  tier: {
    label: DIM_NAMES.tier,
    id: (tb, i) => tb.tier.at(i),
    name: (tb, i) => tb.tier.at(i) || t("(not reported)"),
  },
  upstreamKey: {
    label: DIM_NAMES.upstreamKey,
    id: (tb, i) => (tb.upKey.ids[i] !== 0 ? tb.upKey.pair(tb.provider, i) : ""),
    name: (tb, i) => upKeyLabel(tb, i) || t("(no upstream key)"),
    extra: providerOf,
  },
  errorType: {
    label: DIM_NAMES.errorType,
    id: (tb, i) => tb.errType.at(i),
    name: (tb, i) => tb.errType.at(i) || t("(none)"),
  },
  source: {
    label: DIM_NAMES.source,
    id: (tb, i) => tb.source.at(i),
    name: (tb, i) => {
      const source = tb.source.at(i);
      return Object.hasOwn(SOURCES, source) ? t(SOURCES[source]) : source;
    },
  },
  day: { label: DIM_NAMES.day, id: (tb, i) => tb.day.at(i), name: (tb, i) => tb.day.at(i), time: true },
  week: {
    label: DIM_NAMES.week,
    id: (tb, i) => tb.day.derived(mondayOf, i),
    name: (tb, i) => t("Week of {date}", { date: tb.day.derived(mondayOf, i).slice(5) }),
    time: true,
  },
  hour: {
    label: DIM_NAMES.hour,
    id: (tb, i) => tb.hourKey(i),
    name: (tb, i) => tb.hourKey(i).slice(5).replace("T", " "),
    time: true,
  },
  hourOfDay: {
    label: DIM_NAMES.hourOfDay,
    id: (tb, i) => HOURS[tb.hour[i]] ?? pad(tb.hour[i]),
    name: (tb, i) => t("{hour}:00", { hour: pad(tb.hour[i]) }),
    time: true,
  },
  weekday: {
    label: DIM_NAMES.weekday,
    id: (tb, i) => tb.day.derived(weekdayText, i),
    name: (tb, i) =>
      new Date(`${tb.day.at(i)}T12:00:00Z`).toLocaleDateString(localeTag(), { weekday: "short", timeZone: "UTC" }),
    time: true,
  },
};

/** Whether magpie says another model answered item i than the one sent. */
export function answeredByOther(tb: RowTable, i: number): boolean {
  const served = tb.served.at(i);
  return served !== "" && served !== SERVED_UNKNOWN;
}

export const isDimension = (k: string): k is DimensionId => Object.hasOwn(DIMENSIONS, k);

/** Converts the page's time range (views.parseFilter → ui) to start/end ms by `clock`, end exclusive. */
export function windowOf(ui: FilterState, clock: DayClock, now = Date.now()): TimeWindow {
  const day = localDate(0, now, clock);
  const today = midnight(day, clock);
  switch (ui.range) {
    case "yesterday":
      return { start: midnight(addDays(day, -1), clock), end: today };
    case "24h":
      return { start: now - 24 * HOUR, end: now };
    case "hours":
      return { start: now - (ui.hours ?? 0) * HOUR, end: now };
    case "tonight":
      return { start: ui.start ?? 0, end: now };
    case "7d":
      return { start: midnight(addDays(day, -6), clock), end: now };
    case "30d":
      return { start: midnight(addDays(day, -29), clock), end: now };
    case "days":
      return { start: midnight(addDays(day, 1 - (ui.days ?? 1)), clock), end: now };
    case "all":
      return { start: 0, end: now };
    case "custom": {
      const from = ui.from ?? "";
      const to = ui.to ?? "";
      const start = ui.fromAt ? dayTime(from, ui.fromAt, clock) : midnight(from, clock);
      const end = ui.toAt ? dayTime(to, ui.toAt, clock) : midnight(addDays(to, 1), clock);
      return { start, end: Math.min(end, now) };
    }
    default:
      return { start: today, end: now };
  }
}

/**
 * Filter parameters (shared/filters.ts: one value, any of several, or all but some) compared with
 * `DIMENSIONS[dim].id`; unknown keys and empty values are ignored.
 */
export type Filters = Readonly<Record<string, string | number | undefined>>;

/** Whether a row passes the filters; null where they keep every row. */
export function rowFilter(filters: Filters): ((tb: RowTable, i: number) => boolean) | null {
  const ids: ((tb: RowTable, i: number) => string)[] = [];
  const passes: ((id: string) => boolean)[] = [];
  for (const k in filters) {
    if (!isDimension(k)) continue;
    const pass = filterMatcher(filters[k]);
    if (!pass) continue;
    ids.push(DIMENSIONS[k].id);
    passes.push(pass);
  }
  if (!ids.length) return null;
  return (tb, i) => {
    for (let j = 0; j < ids.length; j++) if (!passes[j](ids[j](tb, i))) return false;
    return true;
  };
}

/** Rows of the table inside the window that match the filters. */
export function select(tb: RowTable, { start, end }: TimeWindow, filters: Filters = {}): Rows {
  const passes = rowFilter(filters);
  const lo = tb.lowerBound(start);
  const hi = Math.max(lo, tb.lowerBound(end));
  const idx = new Uint32Array(hi - lo);
  if (!passes) {
    for (let k = 0; k < idx.length; k++) idx[k] = lo + k;
    return { tb, idx };
  }
  let n = 0;
  for (let i = lo; i < hi; i++) if (passes(tb, i)) idx[n++] = i;
  return { tb, idx: idx.subarray(0, n) };
}

/** All of the ledger. */
export const EVERY: TimeWindow = { start: Number.NEGATIVE_INFINITY, end: Number.POSITIVE_INFINITY };

/**
 * Passes each row of the window that passes the filters to `take`, oldest first. A rolled-up day holds entries instead
 * of its rows, so its rows are read from its saved segment.
 */
export function eachRow(
  ledger: LedgerReader,
  win: TimeWindow,
  filters: Filters,
  take: (tb: RowTable, i: number) => void,
): void {
  // An entry stands where its first row was, which may be before the window its other rows are in.
  const days = { start: Math.floor(win.start / DAY) * DAY, end: Math.ceil(win.end / DAY) * DAY };
  // Without windows the table is left as it is, and nothing here moves its rows.
  const { tb, idx } = select(ledger.rowsFor([]), days, filters);
  let read = Number.NaN;
  for (let k = 0; k < idx.length; k++) {
    const i = idx[k];
    const d = Math.floor(tb.t[i] / DAY);
    if (!ledger.frozen.has(d)) {
      if (tb.t[i] >= win.start && tb.t[i] < win.end) take(tb, i);
    } else if (d !== read) {
      read = d;
      const day = ledger.dayRows(d);
      const rows = day && select(day, win, filters);
      for (let n = 0; rows && n < rows.idx.length; n++) take(rows.tb, rows.idx[n]);
    }
  }
}

/** Running totals; `finish` turns them into a Stat. Costs are summed exactly (cost.ts). */
export interface Acc extends CostParts {
  /** Requests (isRequest). */
  calls: number;
  /** Rows other than local rejections: requests and tries handed on. */
  tries: number;
  handedOn: number;
  /** Requests that took more than one try, however they ended. */
  retried: number;
  /**
   * Retried requests that were answered. magpie's own `retried` count (Totals.Retried) is this one; a
   * request that failed after retries is only an error there.
   */
  retriedOk: number;
  /** Requests with tokens but no known price, left out of the cost per request. */
  unpricedCalls: number;
  input: number;
  output: number;
  cr: number;
  cw: number;
  reasoning: number;
  /** Tokens of tries with a known price, the base of the cost per token. */
  pricedTokens: number;
  /** Prompt tokens (input plus cache read and write) of requests that sent any. */
  context: number;
  contextN: number;
  /** Queue wait of requests relayed by the gateway; magpie leaves out a wait of 0. */
  queued: number;
  queuedN: number;
  upBytes: number;
  upSys: number;
  upTools: number;
  upMeasured: number;
  failed: number;
  canceled: number;
  rejected: number;
  ms: number;
  msN: number;
  ttft: number;
  ttftN: number;
  /** Durations and times to first token for their percentiles; null when not collected. */
  latency: Latency | null;
  decOut: number;
  decMs: number;
  unpriced: number;
  first: number;
  last: number;
}

/**
 * Empty totals. With `latency` they also hold the percentiles of duration and time to first token,
 * which addLatency() collects only where they are shown: they cost a histogram update per row.
 */
export function emptyAcc(latency = false): Acc {
  return {
    calls: 0,
    tries: 0,
    handedOn: 0,
    retried: 0,
    retriedOk: 0,
    unpricedCalls: 0,
    costHi: 0,
    costMid: 0,
    costLo: 0,
    input: 0,
    output: 0,
    cr: 0,
    cw: 0,
    reasoning: 0,
    pricedTokens: 0,
    context: 0,
    contextN: 0,
    queued: 0,
    queuedN: 0,
    upBytes: 0,
    upSys: 0,
    upTools: 0,
    upMeasured: 0,
    failed: 0,
    canceled: 0,
    rejected: 0,
    ms: 0,
    msN: 0,
    ttft: 0,
    ttftN: 0,
    latency: latency ? new Latency() : null,
    decOut: 0,
    decMs: 0,
    unpriced: 0,
    first: 0,
    last: 0,
  };
}

/**
 * Adds row i of the table to the first `n` of `accs`. A row often goes into several totals at once
 * (a group, its column and its cell), so its columns are read once for all of them.
 */
export function add(accs: readonly Acc[], tb: RowTable, i: number, n = accs.length): void {
  const flags = tb.flags[i];
  if (flags & PROBE) return;
  if (tb.entry[i] !== 0) {
    addEntry(accs, tb, i, n);
    return;
  }
  if (flags & REJECTED) {
    for (let j = 0; j < n; j++) accs[j].rejected++;
    return;
  }
  const input = tb.in[i];
  const output = tb.out[i];
  const cr = tb.cr[i];
  const cw = tb.cw[i];
  splitCost(tb.cost[i]);
  const costHi = partHi;
  const costMid = partMid;
  const costLo = partLo;
  const reasoning = tb.reasoning[i];
  const upBytes = tb.upBytes[i];
  const upSys = upBytes > 0 ? tb.upSys[i] : 0;
  const upTools = upBytes > 0 ? tb.upTools[i] : 0;
  const measured = upSys > 0 || upTools > 0;
  const unpriced = (flags & UNPRICED) !== 0;
  const t = tb.t[i];
  const handedOn = (flags & HANDED_ON) !== 0;
  const context = input + cr + cw;
  // Rows read from agent session files or reported by clients never passed magpie's queue.
  const relayed = tb.source.ids[i] === 0;
  const queued = relayed ? tb.queued[i] : 0;
  const retried = tb.tries[i] > 1;
  // Timings count answered requests only: time to first token, total time, and output speed
  // (tokens per second) after the first token.
  const answered = (flags & (CANCELED | FAILED)) === 0;
  const ms = tb.ms[i];
  const ttft = tb.ttft[i];
  const decoding = ms > ttft && output > 0;
  for (let j = 0; j < n; j++) {
    const a = accs[j];
    a.tries++;
    addParts(a, costHi, costMid, costLo);
    a.input += input;
    a.output += output;
    a.cr += cr;
    a.cw += cw;
    a.reasoning += reasoning;
    if (upBytes > 0) {
      a.upBytes += upBytes;
      if (measured) {
        a.upSys += upSys;
        a.upTools += upTools;
        a.upMeasured += upBytes;
      }
    }
    if (unpriced) a.unpriced++;
    else a.pricedTokens += input + output + cr + cw;
    if (!a.first || t < a.first) a.first = t;
    if (t > a.last) a.last = t;
    if (handedOn) {
      a.handedOn++;
      continue;
    }
    a.calls++;
    if (unpriced) a.unpricedCalls++;
    if (context > 0) {
      a.context += context;
      a.contextN++;
    }
    if (relayed) {
      a.queued += queued;
      a.queuedN++;
    }
    if (retried) a.retried++;
    if (!answered) {
      if (flags & CANCELED) a.canceled++;
      else a.failed++;
      continue;
    }
    if (retried) a.retriedOk++;
    if (ms > 0) {
      a.ms += ms;
      a.msN++;
    }
    if (ttft > 0) {
      a.ttft += ttft;
      a.ttftN++;
      if (decoding) {
        a.decOut += output;
        a.decMs += ms - ttft;
      }
    }
  }
}

/**
 * add() of a rollup entry: its rows are answered requests of one class (rollup.ts rowLevel), and its
 * columns hold their sums.
 */
function addEntry(accs: readonly Acc[], tb: RowTable, i: number, n: number): void {
  const r = tb.rollups;
  const e = tb.entry[i];
  const count = r.count.a[e];
  const input = tb.in[i];
  const output = tb.out[i];
  const cr = tb.cr[i];
  const cw = tb.cw[i];
  const costHi = r.costHi[e];
  const costMid = r.costMid[e];
  const costLo = r.costLo[e];
  const reasoning = tb.reasoning[i];
  const upBytes = tb.upBytes[i];
  const upSys = tb.upSys[i];
  const upTools = tb.upTools[i];
  const upMeasured = r.upMeasured.a[e];
  const unpriced = (tb.flags[i] & UNPRICED) !== 0;
  const first = tb.t[i];
  const last = first + r.span.a[e];
  const relayed = tb.source.ids[i] === 0;
  const queued = relayed ? tb.queued[i] : 0;
  const contextN = r.contextN.a[e];
  const ms = tb.ms[i];
  const msN = r.msN.a[e];
  const ttft = tb.ttft[i];
  const ttftN = r.ttftN.a[e];
  const decOut = r.decOut.a[e];
  const decMs = r.decMs.a[e];
  for (let j = 0; j < n; j++) {
    const a = accs[j];
    a.tries += count;
    a.calls += count;
    addParts(a, costHi, costMid, costLo);
    a.input += input;
    a.output += output;
    a.cr += cr;
    a.cw += cw;
    a.reasoning += reasoning;
    a.upBytes += upBytes;
    a.upSys += upSys;
    a.upTools += upTools;
    a.upMeasured += upMeasured;
    if (unpriced) {
      a.unpriced += count;
      a.unpricedCalls += count;
    } else a.pricedTokens += input + output + cr + cw;
    if (!a.first || first < a.first) a.first = first;
    if (last > a.last) a.last = last;
    a.context += input + cr + cw;
    a.contextN += contextN;
    if (relayed) {
      a.queued += queued;
      a.queuedN += count;
    }
    a.ms += ms;
    a.msN += msN;
    a.ttft += ttft;
    a.ttftN += ttftN;
    a.decOut += decOut;
    a.decMs += decMs;
  }
}

/** Rows whose timings add() leaves out of its averages. */
const UNTIMED = PROBE | REJECTED | HANDED_ON | CANCELED | FAILED;

/**
 * Adds row i's duration and time to first token to `l` when add() counts them in its averages. Kept
 * out of add(): even an untaken branch there slows every total, and few totals collect these.
 */
export function addLatency(l: Latency, tb: RowTable, i: number): void {
  if (tb.flags[i] & UNTIMED) return;
  const e = tb.entry[i];
  if (e !== 0) {
    entryLatency(tb, e, l.ms, l.ttft);
    return;
  }
  const ms = tb.msBucket[i];
  if (ms !== NO_VALUE) l.ms.add(ms);
  const ttft = tb.ttftBucket[i];
  if (ttft !== NO_VALUE) l.ttft.add(ttft);
}

/** Collects into `a` the latency of `rows`, whose other totals add() put in it. */
export function collectLatency(a: Acc, { tb, idx }: Rows): void {
  const l = (a.latency ??= new Latency());
  for (let k = 0; k < idx.length; k++) addLatency(l, tb, idx[k]);
}

/** addLatency for the first `n` of `accs` that collect latency. */
function addLatencies(accs: readonly Acc[], tb: RowTable, i: number, n = accs.length): void {
  for (let j = 0; j < n; j++) {
    const l = accs[j].latency;
    if (l) addLatency(l, tb, i);
  }
}

/** Statistics for the page, with the same field names as magpie's summaries. `calls` counts requests. */
export function finish(a: Acc): Stat {
  const tokens = a.input + a.output + a.cr + a.cw;
  const den = a.input + a.cr + a.cw;
  const priced = a.calls - a.unpricedCalls;
  const cost = costOf(a);
  return {
    calls: a.calls,
    cost,
    errors: a.failed,
    canceled: a.canceled,
    rejected: a.rejected,
    retried: a.retried,
    retriedOk: a.retriedOk,
    tries: a.tries,
    handedOn: a.handedOn,
    failureRate: a.calls ? a.failed / a.calls : null,
    input: a.input,
    output: a.output,
    cacheRead: a.cr,
    cacheWrite: a.cw,
    reasoning: a.reasoning,
    tokens,
    upBytes: a.upBytes,
    overheadShare: a.upMeasured > 0 ? Math.min(1, (a.upSys + a.upTools) / a.upMeasured) : null,
    hitRate: den > 0 ? a.cr / den : null,
    avgCost: priced > 0 ? cost / priced : 0,
    costPerMTok: a.pricedTokens > 0 ? (cost / a.pricedTokens) * 1e6 : null,
    avgContext: a.contextN ? a.context / a.contextN : null,
    avgQueue: a.queuedN ? a.queued / a.queuedN : null,
    avgOutput: a.calls ? a.output / a.calls : null,
    readWrite: a.cw ? a.cr / a.cw : null,
    avgMs: a.msN ? a.ms / a.msN : null,
    avgTtft: a.ttftN ? a.ttft / a.ttftN : null,
    p50Ms: a.latency?.ms.at(0.5),
    p95Ms: a.latency?.ms.at(0.95),
    p50Ttft: a.latency?.ttft.at(0.5),
    p95Ttft: a.latency?.ttft.at(0.95),
    tps: a.decMs ? a.decOut / (a.decMs / 1000) : null,
    unpriced: a.unpriced,
    first: a.first || null,
    last: a.last || null,
  };
}

export function total(rows: Rows, latency = false): Stat {
  const { tb, idx } = rows;
  const a = emptyAcc();
  const to = [a];
  for (let k = 0; k < idx.length; k++) add(to, tb, idx[k]);
  if (latency) collectLatency(a, rows);
  return finish(a);
}

export interface Group {
  id: string;
  name: string;
  extra: string;
  stat: Stat;
  /** Present when grouped by a second dimension. */
  sub?: Group[];
}

interface GroupAcc {
  id: string;
  name: string;
  extra: string;
  acc: Acc;
  subs: Map<string, GroupAcc> | null;
}

/** Groups by one or two dimensions, sorted by cost descending; with `sub` each group carries `sub`. */
export function group({ tb, idx }: Rows, dim: DimensionId, sub: DimensionId | "" = "", latency = false): Group[] {
  const d = DIMENSIONS[dim];
  const s = sub ? DIMENSIONS[sub] : null;
  const groups = new Map<string, GroupAcc>();
  const to: Acc[] = [];
  for (let k = 0; k < idx.length; k++) {
    const i = idx[k];
    const id = d.id(tb, i);
    let g = groups.get(id);
    if (!g) {
      g = {
        id,
        name: d.name(tb, i),
        extra: d.extra?.(tb, i) || "",
        acc: emptyAcc(latency),
        subs: s ? new Map() : null,
      };
      groups.set(id, g);
    }
    to[0] = g.acc;
    if (s && g.subs) {
      const sid = s.id(tb, i);
      let x = g.subs.get(sid);
      if (!x) {
        x = { id: sid, name: s.name(tb, i), extra: s.extra?.(tb, i) || "", acc: emptyAcc(latency), subs: null };
        g.subs.set(sid, x);
      }
      to[1] = x.acc;
    }
    add(to, tb, i);
    if (latency) addLatencies(to, tb, i);
  }
  const out = (m: Map<string, GroupAcc>): Group[] =>
    [...m.values()]
      .map((g) => ({
        id: g.id,
        name: g.name,
        extra: g.extra,
        stat: finish(g.acc),
        ...(g.subs ? { sub: out(g.subs) } : {}),
      }))
      .sort((a, b) => b.stat.cost - a.stat.cost || b.stat.calls - a.stat.calls);
  return out(groups);
}

/** Hourly buckets for windows up to 48 hours, daily beyond. */
export const bucketOf = ({ start, end }: TimeWindow): Bucket => (end - start <= 48 * HOUR ? "hour" : "day");

/** A split value's totals while they are summed. */
interface SplitAcc extends CostParts {
  calls: number;
  tokens: number;
}

export interface Series {
  bucket: Bucket;
  buckets: SeriesBucket[];
}

/**
 * One bucket per hour or day of the window, including empty ones, each with totals and a breakdown
 * (cost, requests, tokens) by each split dimension.
 */
export function series({ tb, idx }: Rows, win: TimeWindow, splits: readonly DimensionId[] = []): Series {
  const bucket = bucketOf(win);
  // Days and hours by the table's clock, as its rows are dated.
  const clock = tb.clock;
  const keyOf = bucket === "hour" ? (t: number) => hourKey(t, clock) : (t: number) => localDate(0, t, clock);
  const isHour = bucket === "hour";
  const splitFns = splits.map((s) => DIMENSIONS[s].id);
  const splitCount = splitFns.length;
  const buckets = new Map<string, { time: string; acc: Acc; maps: Map<string, SplitAcc>[] }>();
  // Lay out every bucket first, starting at the local hour or midnight.
  const first = idx.length ? Math.min(win.start || tb.t[idx[0]], tb.t[idx[0]]) : win.start;
  let t = isHour
    ? hourStart(Math.max(win.start, first), clock)
    : midnight(localDate(0, Math.max(win.start, first), clock), clock);
  for (; t < win.end; t = isHour ? t + HOUR : midnight(localDate(1, t + 12 * HOUR, clock), clock)) {
    const k = keyOf(t);
    buckets.set(k, {
      time: k,
      acc: emptyAcc(),
      maps: splitFns.map(() => new Map<string, SplitAcc>()),
    });
    if (buckets.size > 2000) break;
  }
  const to: Acc[] = [];
  for (let k = 0; k < idx.length; k++) {
    const i = idx[k];
    const b = buckets.get(isHour ? tb.hourKey(i) : tb.day.at(i));
    if (!b) continue;
    to[0] = b.acc;
    add(to, tb, i);
    if (splitCount === 0 || !isUsage(tb, i)) continue;
    const tok = tb.in[i] + tb.out[i] + tb.cr[i] + tb.cw[i];
    const call = tb.handedOn[i] ? 0 : tb.weight(i);
    for (let j = 0; j < splitCount; j++) {
      const id = splitFns[j](tb, i);
      const m = b.maps[j];
      let x = m.get(id);
      if (!x) {
        x = { costHi: 0, costMid: 0, costLo: 0, calls: 0, tokens: 0 };
        m.set(id, x);
      }
      costInto(x, tb, i);
      x.calls += call;
      x.tokens += tok;
    }
  }
  return {
    bucket,
    buckets: [...buckets.values()].map((b): SeriesBucket => {
      const st = finish(b.acc);
      const out: SeriesBucket = {
        time: b.time,
        cost: st.cost,
        calls: st.calls,
        tokens: st.tokens,
        errors: st.errors,
        canceled: st.canceled,
        rejected: st.rejected,
      };
      for (let j = 0; j < splitCount; j++) {
        out[splits[j]] = Object.fromEntries(
          [...b.maps[j]].map(([id, x]): [string, SplitValue] => [
            id,
            { cost: costOf(x), calls: x.calls, tokens: x.tokens },
          ]),
        );
      }
      return out;
    }),
  };
}

/** Adds accumulator b into a. */
export function mergeAcc(a: Acc, b: Acc): void {
  // Both carried first, so the middle and low sums cannot round when added.
  carryCost(a);
  carryCost(b);
  for (const k of Object.keys(a) as (keyof Acc)[]) {
    if (k === "first") a.first = a.first && b.first ? Math.min(a.first, b.first) : a.first || b.first;
    else if (k === "last") a.last = Math.max(a.last, b.last);
    else if (k === "latency") {
      if (b.latency) (a.latency ??= new Latency()).merge(b.latency);
    } else a[k] += b[k];
  }
  carryCost(a);
}

export interface PivotRow extends PivotHeader {
  /** Column id (or OTHER) → statistics of the cell; empty cells are absent. */
  cells: Record<string, Stat>;
}

export interface Pivot {
  rows: PivotRow[];
  columns: PivotHeader[];
  total: Stat;
  /** Rows before any were merged into "Other". */
  rowCount: number;
}

/** A row as an order sees it; `cells` are the row's cells by the shown columns, "Other" included. */
export interface PivotRowView {
  id: string;
  name: string;
  stat: Stat;
  cells: () => Record<string, Stat>;
}

export interface PivotOrder {
  /** Sort value of a row; rows without one go last in either direction. */
  key: (row: PivotRowView) => number | string | null;
  desc: boolean;
}

export interface PivotOptions {
  maxRows?: number;
  maxCols?: number;
  /** The columns shown, in place of the top `maxCols`: those of the table these rows go under. */
  cols?: ReadonlySet<string>;
  /** Ranking metric for choosing the shown rows and columns. */
  rank?: (s: Stat) => number;
  /** Order of every row before the first `maxRows` are kept; ties keep the rank order. */
  order?: PivotOrder | null;
  /** Collect latency percentiles; see emptyAcc. */
  latency?: boolean;
}

interface PivotAcc {
  id: string;
  name: string;
  extra: string;
  acc: Acc;
}

/**
 * Row dimension × column dimension. The top `maxRows` rows and `maxCols` columns by `rank` are
 * shown and the rest merged into "other". "Other" is computed from merged accumulators, so ratios
 * such as cache hit rate and time to first token stay correct after merging.
 */
export function pivot(
  rows: Rows,
  rowDim: DimensionId,
  colDim: DimensionId | "" | null,
  { maxRows = 40, maxCols = 8, cols: given, rank = (s) => s.cost, order = null, latency = false }: PivotOptions = {},
): Pivot {
  const R = DIMENSIONS[rowDim];
  const C = colDim ? DIMENSIONS[colDim] : null;
  const rowAcc = new Map<string, PivotAcc>();
  const colAcc = new Map<string, PivotAcc>();
  // Row id → column id → the cell's totals.
  const cell = new Map<string, Map<string, Acc>>();
  const { tb, idx } = rows;
  const to: Acc[] = [];
  for (let k = 0; k < idx.length; k++) {
    const i = idx[k];
    const rid = R.id(tb, i);
    let ra = rowAcc.get(rid);
    if (!ra) {
      ra = { id: rid, name: R.name(tb, i), extra: R.extra?.(tb, i) || "", acc: emptyAcc(latency) };
      rowAcc.set(rid, ra);
    }
    to[0] = ra.acc;
    if (!C) {
      add(to, tb, i);
      if (latency) addLatencies(to, tb, i);
      continue;
    }
    const cid = C.id(tb, i);
    let ca = colAcc.get(cid);
    if (!ca) {
      ca = { id: cid, name: C.name(tb, i), extra: C.extra?.(tb, i) || "", acc: emptyAcc(latency) };
      colAcc.set(cid, ca);
    }
    to[1] = ca.acc;
    let cells = cell.get(rid);
    if (!cells) cell.set(rid, (cells = new Map()));
    let x = cells.get(cid);
    if (!x) {
      x = emptyAcc(latency);
      cells.set(cid, x);
    }
    to[2] = x;
    add(to, tb, i);
    if (latency) addLatencies(to, tb, i);
  }
  const byRank = (m: Map<string, PivotAcc>) =>
    [...m.values()]
      .map((x) => ({ ...x, stat: finish(x.acc) }))
      .sort((a, b) => rank(b.stat) - rank(a.stat) || b.stat.calls - a.stat.calls);
  const allRows = byRank(rowAcc);
  // Time columns are ordered by time and never truncated by rank.
  const allCols = C ? byRank(colAcc) : [];
  if (C?.time) allCols.sort((a, b) => (a.id < b.id ? -1 : 1));
  let cols = C?.time ? allCols : allCols.slice(0, maxCols);
  if (given) cols = allCols.filter((c) => given.has(c.id));
  const colIds = new Set(cols.map((c) => c.id));
  const hasOtherCol = allCols.length > cols.length;
  const cellMemo = new Map<string, Record<string, Stat>>();
  const cellsOf = (rid: string): Record<string, Stat> => {
    const memo = cellMemo.get(rid);
    if (memo) return memo;
    const out: Record<string, Stat> = {};
    cellMemo.set(rid, out);
    const rest = emptyAcc();
    const cells = cell.get(rid);
    for (const c of allCols) {
      const x = cells?.get(c.id);
      if (!x) continue;
      if (colIds.has(c.id)) out[c.id] = finish(x);
      else mergeAcc(rest, x);
    }
    if (hasOtherCol && rest.tries + rest.rejected) out[OTHER] = finish(rest);
    return out;
  };
  let ordered = allRows;
  if (order) {
    const dir = order.desc ? -1 : 1;
    ordered = allRows
      .map((x, i) => ({ x, i, k: order.key({ id: x.id, name: x.name, stat: x.stat, cells: () => cellsOf(x.id) }) }))
      .sort((a, b) => {
        if (a.k === b.k) return a.i - b.i;
        if (a.k === null) return 1;
        if (b.k === null) return -1;
        return (a.k < b.k ? -1 : 1) * dir;
      })
      .map((y) => y.x);
  }
  const shownRows = ordered.slice(0, maxRows);
  const restRows = ordered.slice(maxRows);
  const outRows: PivotRow[] = shownRows.map((x) => ({
    id: x.id,
    name: x.name,
    extra: x.extra,
    stat: x.stat,
    cells: C ? cellsOf(x.id) : {},
  }));
  if (restRows.length) {
    const acc = emptyAcc();
    for (const x of restRows) mergeAcc(acc, x.acc);
    const cells: Record<string, Stat> = {};
    if (C) {
      for (const c of [...cols, ...(hasOtherCol ? [{ id: OTHER }] : [])]) {
        const a = emptyAcc();
        for (const x of restRows) {
          if (c.id === OTHER) {
            for (const cc of allCols)
              if (!colIds.has(cc.id)) {
                const y = cell.get(x.id)?.get(cc.id);
                if (y) mergeAcc(a, y);
              }
          } else {
            const y = cell.get(x.id)?.get(c.id);
            if (y) mergeAcc(a, y);
          }
        }
        if (a.tries + a.rejected) cells[c.id] = finish(a);
      }
    }
    outRows.push({ id: OTHER, name: t("Other ({n})", { n: restRows.length }), extra: "", stat: finish(acc), cells });
  }
  const columns: PivotHeader[] = cols.map((c) => ({ id: c.id, name: c.name, extra: c.extra, stat: c.stat }));
  if (hasOtherCol) {
    const acc = emptyAcc();
    for (const c of allCols) if (!colIds.has(c.id)) mergeAcc(acc, c.acc);
    columns.push({
      id: OTHER,
      name: t("Other ({n})", { n: allCols.length - cols.length }),
      extra: "",
      stat: finish(acc),
    });
  }
  // Every selected row is in one row's totals, so theirs add up to the table's.
  const sum = emptyAcc(latency);
  for (const x of rowAcc.values()) mergeAcc(sum, x.acc);
  return { rows: outRows, columns, total: finish(sum), rowCount: allRows.length };
}
