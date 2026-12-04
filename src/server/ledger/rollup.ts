// Daily rollups of the ledger's older days, which keep its memory within bounds over a year. A UTC
// day older than ROW_DAYS holds, besides the rows views list one by one (rowLevel and each day's
// first rows by every record sort), one entry per group of rows alike in every field views filter,
// group or rank by: its strings, magpie's date and hour, its class, status and price. An entry sits
// in the row table where its first row was, its number columns hold its rows' sums, and Rollups
// holds the rest: row count, exact cost, per-row counts, largest values and latency buckets. Totals
// add an entry as its rows, so they come out as from the rows themselves; a view that lists the
// rows of such a day, or cuts it within an hour, reads the day's saved segment.

import type { RecordSort } from "../../shared/constants.ts";
import type { CostParts } from "../cost.ts";
import { addSplit, costOf, splitCost } from "../cost.ts";
import { NO_VALUE } from "../latency.ts";
import { STRING_FIELDS } from "./rows.ts";
import type { RowTable } from "./table.ts";
import { CANCELED, FAILED, HANDED_ON, REJECTED } from "./table.ts";

/** UTC days, counting today's, whose rows stay rows: views of the last week read no rollup. */
export const ROW_DAYS = 8;

/** Cache writes of this many tokens or more are shown on their own (the overview's largest write). */
export const BIG_WRITE = 100000;

/** Rows kept per day by each record sort, so a record list's first page needs no saved segment. */
export const KEEP_TOP = 50;

export type RecordValue = Exclude<RecordSort, "recent">;

/** Values records sort by besides time: highest first, then newest first. */
export const RECORD_VALUES: Record<RecordValue, (tb: RowTable, i: number) => number> = {
  cost: (tb, i) => tb.cost[i],
  ms: (tb, i) => tb.ms[i],
  ttft: (tb, i) => tb.ttft[i],
  cw: (tb, i) => tb.cw[i],
  in: (tb, i) => tb.in[i] + tb.cr[i] + tb.cw[i],
};

/** The largest value by `key` of a row that item i stands for. */
export function maxOf(tb: RowTable, i: number, key: RecordValue): number {
  const e = tb.entry[i];
  if (e === 0) return RECORD_VALUES[key](tb, i);
  const r = tb.rollups;
  if (key === "cost") return r.maxCost[e];
  if (key === "ms") return r.maxMs.a[e];
  if (key === "ttft") return r.maxTtft.a[e];
  if (key === "cw") return r.maxCw.a[e];
  return r.maxIn.a[e];
}

/**
 * Whether row i stays a row: views list failures, rejections, cancels, retries and tries handed on
 * one by one, and the overview names the largest cache write.
 */
export function rowLevel(tb: RowTable, i: number): boolean {
  return (tb.flags[i] & (REJECTED | FAILED | CANCELED | HANDED_ON)) !== 0 || tb.tries[i] > 1 || tb.cw[i] >= BIG_WRITE;
}

/**
 * The first `k` of `idx` (rows of `tb` in table order) in the order of a stable sort by `key`
 * descending, then time descending, without sorting them all.
 */
export function topBy(
  tb: RowTable,
  idx: ArrayLike<number>,
  key: (tb: RowTable, i: number) => number,
  k: number,
): number[] {
  const ts = tb.t;
  if (k * 8 >= idx.length)
    return Array.from(idx)
      .sort((a, b) => key(tb, b) - key(tb, a) || ts[b] - ts[a])
      .slice(0, k);
  const top: number[] = [];
  const keys: number[] = [];
  // Strictly before, so a row goes after the equal rows seen earlier, as in a stable sort.
  const before = (i: number, ki: number, at: number) => ki > keys[at] || (ki === keys[at] && ts[i] > ts[top[at]]);
  for (let n = 0; n < idx.length; n++) {
    const i = idx[n];
    const ki = key(tb, i);
    if (top.length === k && !before(i, ki, k - 1)) continue;
    let lo = 0;
    let hi = top.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (before(i, ki, mid)) hi = mid;
      else lo = mid + 1;
    }
    top.splice(lo, 0, i);
    keys.splice(lo, 0, ki);
    if (top.length > k) {
      top.pop();
      keys.pop();
    }
  }
  return top;
}

/** Whether rows i and j fall in one entry. */
function alike(tb: RowTable, i: number, j: number): boolean {
  for (const f of STRING_FIELDS) if (tb[f].ids[i] !== tb[f].ids[j]) return false;
  return (
    tb.day.ids[i] === tb.day.ids[j] &&
    tb.hour[i] === tb.hour[j] &&
    tb.flags[i] === tb.flags[j] &&
    tb.status[i] === tb.status[j] &&
    tb.priced[i] === tb.priced[j]
  );
}

function hashOf(tb: RowTable, i: number): number {
  let h = Math.imul(tb.day.ids[i], 0x9e3779b1) ^ (tb.hour[i] << 8) ^ tb.flags[i] ^ (tb.priced[i] << 7);
  h = Math.imul(h ^ tb.status[i], 0x85ebca6b);
  for (const f of STRING_FIELDS) h = Math.imul(h ^ tb[f].ids[i], 0x27d4eb2f) ^ (h >>> 15);
  return h | 0;
}

/** Sums of one entry while its rows are read. */
interface Sums extends CostParts {
  first: number;
  count: number;
  last: number;
  in: number;
  out: number;
  cr: number;
  cw: number;
  reasoning: number;
  upBytes: number;
  upSys: number;
  upTools: number;
  upMeasured: number;
  ms: number;
  msN: number;
  ttft: number;
  ttftN: number;
  queued: number;
  contextN: number;
  decOut: number;
  decMs: number;
  maxCost: number;
  maxMs: number;
  maxTtft: number;
  maxCw: number;
  maxIn: number;
  msBuckets: number[];
  ttftBuckets: number[];
}

function sumsOf(tb: RowTable, i: number): Sums {
  return {
    first: i,
    count: 0,
    last: tb.t[i],
    in: 0,
    out: 0,
    cr: 0,
    cw: 0,
    reasoning: 0,
    upBytes: 0,
    upSys: 0,
    upTools: 0,
    upMeasured: 0,
    ms: 0,
    msN: 0,
    ttft: 0,
    ttftN: 0,
    queued: 0,
    contextN: 0,
    decOut: 0,
    decMs: 0,
    costHi: 0,
    costMid: 0,
    costLo: 0,
    maxCost: Number.NEGATIVE_INFINITY,
    maxMs: 0,
    maxTtft: 0,
    maxCw: 0,
    maxIn: 0,
    msBuckets: [],
    ttftBuckets: [],
  };
}

/** Adds row i to `s` as stats.add() would add it to totals, and as the record sorts see it. */
function addRow(s: Sums, tb: RowTable, i: number): void {
  const input = tb.in[i];
  const output = tb.out[i];
  const cr = tb.cr[i];
  const cw = tb.cw[i];
  const upBytes = tb.upBytes[i];
  const upSys = upBytes > 0 ? tb.upSys[i] : 0;
  const upTools = upBytes > 0 ? tb.upTools[i] : 0;
  const ms = tb.ms[i];
  const ttft = tb.ttft[i];
  const cost = tb.cost[i];
  s.count++;
  s.last = tb.t[i];
  s.in += input;
  s.out += output;
  s.cr += cr;
  s.cw += cw;
  s.reasoning += tb.reasoning[i];
  if (upBytes > 0) {
    s.upBytes += upBytes;
    if (upSys > 0 || upTools > 0) {
      s.upSys += upSys;
      s.upTools += upTools;
      s.upMeasured += upBytes;
    }
  }
  s.queued += tb.queued[i];
  if (input + cr + cw > 0) s.contextN++;
  if (ms > 0) {
    s.ms += ms;
    s.msN++;
    s.msBuckets.push(tb.msBucket[i]);
  }
  if (ttft > 0) {
    s.ttft += ttft;
    s.ttftN++;
    s.ttftBuckets.push(tb.ttftBucket[i]);
    if (ms > ttft && output > 0) {
      s.decOut += output;
      s.decMs += ms - ttft;
    }
  }
  splitCost(cost);
  addSplit(s);
  if (cost > s.maxCost) s.maxCost = cost;
  if (ms > s.maxMs) s.maxMs = ms;
  if (ttft > s.maxTtft) s.maxTtft = ttft;
  if (cw > s.maxCw) s.maxCw = cw;
  if (input + cr + cw > s.maxIn) s.maxIn = input + cr + cw;
}

const SUMMED = ["in", "out", "cr", "cw", "reasoning", "upBytes", "upSys", "upTools", "ms", "ttft", "queued"] as const;

/** Writes entry `s` over item w, whose other columns hold its first row's. */
function writeEntry(tb: RowTable, w: number, s: Sums): void {
  const r = tb.rollups;
  const e = r.take();
  for (const f of SUMMED) tb[f][w] = s[f];
  const cost = costOf(s);
  tb.cost[w] = cost;
  tb.routeId[w] = 0;
  tb.us[w] = 0;
  tb.tries[w] = 0;
  tb.msBucket[w] = NO_VALUE;
  tb.ttftBucket[w] = NO_VALUE;
  tb.entry[w] = e;
  r.count.set(e, s.count);
  r.span.set(e, s.last - tb.t[w]);
  r.maxSpan = Math.max(r.maxSpan, s.last - tb.t[w]);
  r.costHi[e] = s.costHi;
  r.costMid[e] = s.costMid;
  r.costLo[e] = s.costLo;
  r.contextN.set(e, s.contextN);
  r.msN.set(e, s.msN);
  r.ttftN.set(e, s.ttftN);
  r.upMeasured.set(e, s.upMeasured);
  r.decOut.set(e, s.decOut);
  r.decMs.set(e, s.decMs);
  r.maxCost[e] = s.maxCost;
  r.maxMs.set(e, s.maxMs);
  r.maxTtft.set(e, s.maxTtft);
  r.maxCw.set(e, s.maxCw);
  r.maxIn.set(e, s.maxIn);
  r.poolRoom(s.msN + s.ttftN);
  r.lat[e] = r.poolN;
  for (const b of s.msBuckets) r.pool[r.poolN++] = b;
  for (const b of s.ttftBuckets) r.pool[r.poolN++] = b;
  r.live++;
  r.liveRows += s.count;
}

/**
 * Rolls up the rows lo ≤ i < hi of the table, one UTC day's, in place: the rows that stay rows and
 * the entries follow each other in the order of their first rows, which keeps the table in time
 * order and every first appearance in its place. Returns the number of items left.
 */
export function rollUp(tb: RowTable, lo: number, hi: number): number {
  const n = hi - lo;
  const own = new Uint8Array(n);
  const rest: number[] = [];
  for (let k = 0; k < n; k++) {
    if (rowLevel(tb, lo + k)) own[k] = 1;
    else rest.push(lo + k);
  }
  for (const key of Object.values(RECORD_VALUES)) for (const i of topBy(tb, rest, key, KEEP_TOP)) own[i - lo] = 1;
  // Items in the order of their first rows: a row's index, or −1 − the entry's index in `sums`.
  const items: number[] = [];
  const sums: Sums[] = [];
  const byHash = new Map<number, number>();
  // The next entry of the same hash, by index in `sums`.
  const next: number[] = [];
  for (let k = 0; k < n; k++) {
    const i = lo + k;
    if (own[k]) {
      items.push(i);
      continue;
    }
    const h = hashOf(tb, i);
    let at = byHash.get(h) ?? -1;
    while (at >= 0 && !alike(tb, sums[at].first, i)) at = next[at];
    if (at < 0) {
      at = sums.push(sumsOf(tb, i)) - 1;
      next.push(byHash.get(h) ?? -1);
      byHash.set(h, at);
      items.push(-1 - at);
    }
    addRow(sums[at], tb, i);
  }
  for (const s of sums) for (const f of SUMMED) tb.widen(f, s[f]);
  // Each item goes to an index no later than its first row's, so no row is overwritten before it is read.
  for (let w = 0; w < items.length; w++) {
    const x = items[w];
    const from = x >= 0 ? x : sums[-1 - x].first;
    if (from !== lo + w) tb.move(from, lo + w);
    if (x < 0) writeEntry(tb, lo + w, sums[-1 - x]);
  }
  tb.remove(lo + items.length, hi);
  return items.length;
}

/** Adds entry e's latency buckets to histograms `ms` and `ttft`. */
export function entryLatency(
  tb: RowTable,
  e: number,
  ms: { add(k: number): void },
  ttft: { add(k: number): void },
): void {
  const r = tb.rollups;
  const pool = r.pool;
  let at = r.lat[e];
  for (const end = at + r.msN.a[e]; at < end; at++) ms.add(pool[at]);
  for (const end = at + r.ttftN.a[e]; at < end; at++) ttft.add(pool[at]);
}
