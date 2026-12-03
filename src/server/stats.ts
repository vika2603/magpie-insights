// Statistics over the local ledger: cut a time window, filter and group by any dimension, and build
// hourly or daily series.
// Rules match magpie's internal/usage: requests rejected locally (no provider and status ≥ 400) are
// not usage and are only counted; canceled is what magpie marks as canceled; failed is status ≥ 400
// or an error message, excluding canceled.
// Each ledger row is one attempt: when magpie retries on another account, the handed-over attempt is
// a row too, so with retries the record count is slightly higher than magpie's request count.

import type { DimensionId } from "../shared/constants.ts";
import { OTHER } from "../shared/constants.ts";
import { currentLang, localeTag, msg, t } from "../shared/i18n.ts";
import type { FilterState, Stat, TimeWindow } from "../shared/types.ts";
import type { LedgerRow } from "./ledger.ts";
import { localDate, pad2 as pad } from "./util.ts";

export { FILTERS, OTHER } from "../shared/constants.ts";

const HOUR = 3600000;
const DAY = 86400000;

export const isRejected = (r: LedgerRow): boolean => r.rejected || (!r.provider && r.status >= 400);
export const isFailed = (r: LedgerRow): boolean => (r.status >= 400 || r.err !== "") && !r.canceled;

const midnight = (day: string): number => new Date(`${day}T00:00:00`).getTime();
const minutes = (hhmm: string | undefined): number =>
  hhmm ? Number(hhmm.slice(0, 2)) * HOUR + Number(hhmm.slice(3)) * 60000 : 0;
const hourKey = (t: number): string => {
  const d = new Date(t);
  return `${localDate(0, t)}T${pad(d.getHours())}:00`;
};
// Ledger rows carry their local date and hour (ledger.compact); grouping uses them directly.
const rowHour = (r: LedgerRow): string => `${r.day}T${pad(r.hour)}:00`;
const ACCESS: Record<string, string> = { subscription: msg("订阅账号"), api: msg("API key"), "": msg("（本地拦截）") };
const WEEK = "日一二三四五六";

export interface Dimension {
  /** Marked with msg(); pass through t() where shown. */
  label: string;
  /** Value used for grouping and filtering. */
  id: (r: LedgerRow) => string;
  /** Display name for the page. */
  name: (r: LedgerRow) => string;
  extra?: (r: LedgerRow) => string;
  /** Time dimensions sort pivot columns by time instead of rank. */
  time?: boolean;
}

export const DIMENSIONS: Record<DimensionId, Dimension> = {
  callerKey: {
    label: msg("网关 Key"),
    id: (r) => r.key || "none",
    name: (r) => (r.key ? r.keyName || r.key.slice(0, 8) : t("（未使用网关 Key）")),
  },
  model: { label: msg("模型"), id: (r) => r.model, name: (r) => r.model || t("（无）") },
  provider: {
    label: msg("供应商"),
    id: (r) => r.provider,
    name: (r) => r.providerName || r.provider || t("（本地拦截）"),
  },
  // One email can be an account of several providers (ChatGPT and Antigravity), so the id includes the provider.
  account: {
    label: msg("上游账号"),
    id: (r) => (r.account ? `${r.provider}/${r.account}` : ""),
    name: (r) => r.account || t("（无账号）"),
    extra: (r) => r.providerName || r.provider,
  },
  agent: { label: msg("Agent"), id: (r) => r.agent, name: (r) => r.agentName || r.agent || t("（未知）") },
  effort: { label: msg("推理强度"), id: (r) => r.effort, name: (r) => r.effort || t("（默认）") },
  status: {
    label: msg("状态码"),
    id: (r) => String(r.status),
    name: (r) => (r.canceled ? t("{status} 中断", { status: r.status }) : String(r.status || "—")),
  },
  access: {
    label: msg("接入方式"),
    id: (r) => r.access,
    name: (r) => (Object.hasOwn(ACCESS, r.access) ? t(ACCESS[r.access]) : r.access || t("（无）")),
  },
  endpoint: {
    label: msg("接口"),
    id: (r) => r.ep.split(" → ")[0],
    name: (r) => r.ep.split(" → ")[0] || t("（无）"),
  },
  stop: { label: msg("结束原因"), id: (r) => r.stop || "", name: (r) => r.stop || t("（无）") },
  session: {
    label: msg("会话"),
    id: (r) => r.session || "",
    name: (r) => (r.session ? r.session.slice(0, 8) : t("（无会话）")),
  },
  day: { label: msg("日期"), id: (r) => r.day, name: (r) => r.day, time: true },
  hour: { label: msg("小时"), id: rowHour, name: (r) => rowHour(r).slice(5).replace("T", " "), time: true },
  hourOfDay: {
    label: msg("一天中的时段"),
    id: (r) => pad(r.hour),
    name: (r) => t("{hour} 时", { hour: pad(r.hour) }),
    time: true,
  },
  weekday: {
    label: msg("星期"),
    id: (r) => String((new Date(r.t).getDay() + 6) % 7),
    name: (r) =>
      currentLang() === "en"
        ? new Date(r.t).toLocaleDateString(localeTag(), { weekday: "short" })
        : `周${WEEK[new Date(r.t).getDay()]}`,
    time: true,
  },
};

export const isDimension = (k: string): k is DimensionId => Object.hasOwn(DIMENSIONS, k);

/** Converts the page's time range (views.parseFilter → ui) to local start/end ms, end exclusive. */
export function windowOf(ui: FilterState, now = Date.now()): TimeWindow {
  const today = midnight(localDate(0, now));
  switch (ui.range) {
    case "yesterday":
      return { start: today - DAY, end: today };
    case "24h":
      return { start: now - 24 * HOUR, end: now };
    case "hours":
      return { start: now - (ui.hours ?? 0) * HOUR, end: now };
    case "tonight":
      return { start: ui.start ?? 0, end: now };
    case "7d":
      return { start: midnight(localDate(-6, now)), end: now };
    case "30d":
      return { start: midnight(localDate(-29, now)), end: now };
    case "all":
      return { start: 0, end: now };
    case "custom": {
      const from = ui.from ?? "";
      const to = ui.to ?? "";
      const start = midnight(from) + minutes(ui.fromAt);
      const end = ui.toAt ? midnight(to) + minutes(ui.toAt) : midnight(to) + DAY;
      return { start, end: Math.min(end, now) };
    }
    default:
      return { start: today, end: now };
  }
}

/** Index of the first row with t ≥ start. */
function lowerBound(rows: readonly LedgerRow[], start: number): number {
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid].t < start) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Filter values compared with `DIMENSIONS[dim].id`; unknown keys and empty values are ignored. */
export type Filters = Readonly<Record<string, string | number | undefined>>;

/** Rows inside the window that match the filters. `rows` must be in ascending time order. */
export function select(rows: readonly LedgerRow[], { start, end }: TimeWindow, filters: Filters = {}): LedgerRow[] {
  const tests: [(r: LedgerRow) => string, string][] = [];
  for (const [k, v] of Object.entries(filters)) {
    if (v !== undefined && v !== "" && isDimension(k)) tests.push([DIMENSIONS[k].id, String(v)]);
  }
  const out: LedgerRow[] = [];
  for (let i = lowerBound(rows, start); i < rows.length && rows[i].t < end; i++) {
    const r = rows[i];
    if (tests.every(([id, v]) => id(r) === v)) out.push(r);
  }
  return out;
}

/** Running totals; `finish` turns them into a Stat. */
export interface Acc {
  records: number;
  cost: number;
  input: number;
  output: number;
  cr: number;
  cw: number;
  reasoning: number;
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
  decOut: number;
  decMs: number;
  unpriced: number;
  first: number;
  last: number;
}

export function emptyAcc(): Acc {
  return {
    records: 0,
    cost: 0,
    input: 0,
    output: 0,
    cr: 0,
    cw: 0,
    reasoning: 0,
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
    decOut: 0,
    decMs: 0,
    unpriced: 0,
    first: 0,
    last: 0,
  };
}

export function add(a: Acc, r: LedgerRow): void {
  if (isRejected(r)) {
    a.rejected++;
    return;
  }
  a.records++;
  a.cost += r.cost;
  a.input += r.in;
  a.output += r.out;
  a.cr += r.cr;
  a.cw += r.cw;
  a.reasoning += r.reasoning;
  if (r.upBytes > 0) {
    a.upBytes += r.upBytes;
    if (r.upSys > 0 || r.upTools > 0) {
      a.upSys += r.upSys || 0;
      a.upTools += r.upTools || 0;
      a.upMeasured += r.upBytes;
    }
  }
  if (!r.priced && r.in + r.out > 0) a.unpriced++;
  if (!a.first || r.t < a.first) a.first = r.t;
  if (r.t > a.last) a.last = r.t;
  if (r.canceled) {
    a.canceled++;
    return;
  }
  if (isFailed(r)) {
    a.failed++;
    return;
  }
  // Timings count successful attempts only: time to first token, total time, and output speed
  // (tokens per second) after the first token.
  if (r.ms > 0) {
    a.ms += r.ms;
    a.msN++;
  }
  if (r.ttft > 0) {
    a.ttft += r.ttft;
    a.ttftN++;
    if (r.ms > r.ttft && r.out > 0) {
      a.decOut += r.out;
      a.decMs += r.ms - r.ttft;
    }
  }
}

/** Statistics for the page, with the same field names as magpie's summaries. `calls` counts records. */
export function finish(a: Acc): Stat {
  const tokens = a.input + a.output + a.cr + a.cw;
  const den = a.input + a.cr + a.cw;
  return {
    calls: a.records,
    cost: a.cost,
    errors: a.failed,
    canceled: a.canceled,
    rejected: a.rejected,
    retried: null,
    input: a.input,
    output: a.output,
    cacheRead: a.cr,
    cacheWrite: a.cw,
    reasoning: a.reasoning,
    tokens,
    upBytes: a.upBytes,
    overheadShare: a.upMeasured > 0 ? Math.min(1, (a.upSys + a.upTools) / a.upMeasured) : null,
    hitRate: den > 0 ? a.cr / den : null,
    avgCost: a.records ? a.cost / a.records : 0,
    avgOutput: a.records ? a.output / a.records : null,
    readWrite: a.cw ? a.cr / a.cw : null,
    avgMs: a.msN ? a.ms / a.msN : null,
    avgTtft: a.ttftN ? a.ttft / a.ttftN : null,
    tps: a.decMs ? a.decOut / (a.decMs / 1000) : null,
    unpriced: a.unpriced,
    first: a.first || null,
    last: a.last || null,
  };
}

export function total(rows: readonly LedgerRow[]): Stat {
  const a = emptyAcc();
  for (const r of rows) add(a, r);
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
export function group(rows: readonly LedgerRow[], dim: DimensionId, sub: DimensionId | "" = ""): Group[] {
  const d = DIMENSIONS[dim];
  const s = sub ? DIMENSIONS[sub] : null;
  const groups = new Map<string, GroupAcc>();
  for (const r of rows) {
    const id = d.id(r);
    let g = groups.get(id);
    if (!g) {
      g = { id, name: d.name(r), extra: d.extra?.(r) || "", acc: emptyAcc(), subs: s ? new Map() : null };
      groups.set(id, g);
    }
    add(g.acc, r);
    if (s && g.subs) {
      const sid = s.id(r);
      let x = g.subs.get(sid);
      if (!x) {
        x = { id: sid, name: s.name(r), extra: s.extra?.(r) || "", acc: emptyAcc(), subs: null };
        g.subs.set(sid, x);
      }
      add(x.acc, r);
    }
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

export type Bucket = "hour" | "day";

/** Hourly buckets for windows up to 48 hours, daily beyond. */
export const bucketOf = ({ start, end }: TimeWindow): Bucket => (end - start <= 48 * HOUR ? "hour" : "day");

export interface SplitValue {
  cost: number;
  calls: number;
  tokens: number;
}

/** One series bucket; each requested split adds a property `{ [splitId]: { [valueId]: SplitValue } }`. */
export interface SeriesBucket {
  time: string;
  cost: number;
  calls: number;
  tokens: number;
  errors: number;
  canceled: number;
  rejected: number;
  [split: string]: string | number | Record<string, SplitValue>;
}

export interface Series {
  bucket: Bucket;
  buckets: SeriesBucket[];
}

/**
 * One bucket per hour or day of the window, including empty ones, each with totals and a breakdown
 * (cost, records, tokens) by each split dimension.
 */
export function series(rows: readonly LedgerRow[], win: TimeWindow, splits: readonly DimensionId[] = []): Series {
  const bucket = bucketOf(win);
  const keyOf = bucket === "hour" ? hourKey : (t: number) => localDate(0, t);
  const isHour = bucket === "hour";
  const splitFns = splits.map((s) => DIMENSIONS[s].id);
  const splitCount = splitFns.length;
  const buckets = new Map<string, { time: string; acc: Acc; maps: Map<string, SplitValue>[] }>();
  // Lay out every bucket first, starting at the local hour or midnight.
  const first = rows.length ? Math.min(win.start || rows[0].t, rows[0].t) : win.start;
  let t = isHour
    ? new Date(Math.max(win.start, first)).setMinutes(0, 0, 0)
    : midnight(localDate(0, Math.max(win.start, first)));
  for (; t < win.end; t = isHour ? t + HOUR : midnight(localDate(1, t + 12 * HOUR))) {
    const k = keyOf(t);
    buckets.set(k, {
      time: k,
      acc: emptyAcc(),
      maps: splitFns.map(() => new Map<string, SplitValue>()),
    });
    if (buckets.size > 2000) break;
  }
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const b = buckets.get(isHour ? rowHour(r) : r.day);
    if (!b) continue;
    add(b.acc, r);
    if (splitCount === 0 || isRejected(r)) continue;
    const tok = r.in + r.out + r.cr + r.cw;
    const cost = r.cost;
    for (let j = 0; j < splitCount; j++) {
      const id = splitFns[j](r);
      const m = b.maps[j];
      let x = m.get(id);
      if (!x) {
        x = { cost: 0, calls: 0, tokens: 0 };
        m.set(id, x);
      }
      x.cost += cost;
      x.calls++;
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
        out[splits[j]] = Object.fromEntries(b.maps[j]);
      }
      return out;
    }),
  };
}

/** Adds accumulator b into a. */
function mergeAcc(a: Acc, b: Acc): void {
  for (const k of Object.keys(a) as (keyof Acc)[]) {
    if (k === "first") a.first = a.first && b.first ? Math.min(a.first, b.first) : a.first || b.first;
    else if (k === "last") a.last = Math.max(a.last, b.last);
    else a[k] += b[k];
  }
}

export interface PivotHeader {
  id: string;
  name: string;
  extra: string;
  stat: Stat;
}

export interface PivotRow extends PivotHeader {
  /** Column id (or OTHER) → statistics of the cell; empty cells are absent. */
  cells: Record<string, Stat>;
}

export interface Pivot {
  rows: PivotRow[];
  columns: PivotHeader[];
  total: Stat;
}

export interface PivotOptions {
  maxRows?: number;
  maxCols?: number;
  /** Ranking metric for choosing the shown rows and columns. */
  rank?: (s: Stat) => number;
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
  rows: readonly LedgerRow[],
  rowDim: DimensionId,
  colDim: DimensionId | "" | null,
  { maxRows = 40, maxCols = 8, rank = (s) => s.cost }: PivotOptions = {},
): Pivot {
  const R = DIMENSIONS[rowDim];
  const C = colDim ? DIMENSIONS[colDim] : null;
  const rowAcc = new Map<string, PivotAcc>();
  const colAcc = new Map<string, PivotAcc>();
  const cell = new Map<string, Acc>();
  for (const r of rows) {
    const rid = R.id(r);
    let ra = rowAcc.get(rid);
    if (!ra) {
      ra = { id: rid, name: R.name(r), extra: R.extra?.(r) || "", acc: emptyAcc() };
      rowAcc.set(rid, ra);
    }
    add(ra.acc, r);
    if (!C) continue;
    const cid = C.id(r);
    let ca = colAcc.get(cid);
    if (!ca) {
      ca = { id: cid, name: C.name(r), extra: C.extra?.(r) || "", acc: emptyAcc() };
      colAcc.set(cid, ca);
    }
    add(ca.acc, r);
    const k = `${rid}\u0001${cid}`;
    let x = cell.get(k);
    if (!x) {
      x = emptyAcc();
      cell.set(k, x);
    }
    add(x, r);
  }
  const byRank = (m: Map<string, PivotAcc>) =>
    [...m.values()]
      .map((x) => ({ ...x, stat: finish(x.acc) }))
      .sort((a, b) => rank(b.stat) - rank(a.stat) || b.stat.calls - a.stat.calls);
  const allRows = byRank(rowAcc);
  // Time columns are ordered by time and never truncated by rank.
  const allCols = C ? byRank(colAcc) : [];
  if (C?.time) allCols.sort((a, b) => (a.id < b.id ? -1 : 1));
  const cols = C?.time ? allCols : allCols.slice(0, maxCols);
  const colIds = new Set(cols.map((c) => c.id));
  const hasOtherCol = allCols.length > cols.length;
  const shownRows = allRows.slice(0, maxRows);
  const restRows = allRows.slice(maxRows);
  const cellsOf = (rid: string): Record<string, Stat> => {
    const out: Record<string, Stat> = {};
    const rest = emptyAcc();
    for (const c of allCols) {
      const x = cell.get(`${rid}\u0001${c.id}`);
      if (!x) continue;
      if (colIds.has(c.id)) out[c.id] = finish(x);
      else mergeAcc(rest, x);
    }
    if (hasOtherCol && rest.records + rest.rejected) out[OTHER] = finish(rest);
    return out;
  };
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
                const y = cell.get(`${x.id}\u0001${cc.id}`);
                if (y) mergeAcc(a, y);
              }
          } else {
            const y = cell.get(`${x.id}\u0001${c.id}`);
            if (y) mergeAcc(a, y);
          }
        }
        if (a.records + a.rejected) cells[c.id] = finish(a);
      }
    }
    outRows.push({ id: OTHER, name: t("其他 {n} 项", { n: restRows.length }), extra: "", stat: finish(acc), cells });
  }
  const columns: PivotHeader[] = cols.map((c) => ({ id: c.id, name: c.name, extra: c.extra, stat: c.stat }));
  if (hasOtherCol) {
    const acc = emptyAcc();
    for (const c of allCols) if (!colIds.has(c.id)) mergeAcc(acc, c.acc);
    columns.push({
      id: OTHER,
      name: t("其他 {n} 项", { n: allCols.length - cols.length }),
      extra: "",
      stat: finish(acc),
    });
  }
  return { rows: outRows, columns, total: total(rows) };
}
