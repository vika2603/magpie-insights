// Why a metric changed between two periods: the slices of the records, each the values of one to three dimensions, that
// make up most of the change. Every record's part of the change is a weight, and a slice's part is the sum of its
// records' weights, so the parts of the causes and what is left over add up to the change.

import type { FilterKey, Metric } from "../../shared/constants.ts";
import { onlyFilterValue } from "../../shared/filters.ts";
import { costOf } from "../cost.ts";
import type { RowTable } from "../ledger.ts";
import type { Acc, Filters, Rows } from "../stats.ts";
import { add, DIMENSIONS, emptyAcc, isProbe, mergeAcc } from "../stats.ts";
import { sig } from "./common.ts";
import type { AnalysisCause, AnalysisCauses } from "./types.ts";

/**
 * The dimensions a cause may name, the ones that say most first. Sessions and subagents are left out, as each new one
 * would explain a rise, and so is the stop reason, which nearly every answer shares.
 */
const CANDIDATES: readonly FilterKey[] = [
  "model",
  "provider",
  "account",
  "agent",
  "folder",
  "callerKey",
  "effort",
  "purpose",
  "access",
  "endpoint",
  "requested",
  "status",
  "tier",
  "upstreamKey",
  "errorType",
  "source",
  "served",
];
/** How a request ended is a cause of failures only: of anything else it would name the status nearly all have. */
const OUTCOMES: readonly FilterKey[] = ["status", "errorType"];
const FAILURES: readonly Metric[] = ["errors", "rejected", "failureRate"];

const MAX_DIMS = 3;
const MAX_CAUSES = 5;
/** What each dimension past the first takes off a slice's score, so that a slice has no more than tell it apart. */
const DIM_PENALTY = 0.1;
/** What each place in the order of the dimensions takes off, so that of slices much alike the plainer one is named. */
const ORDER_PENALTY = 0.01;
/** A cause holds at least this share of the change, or of this share of the larger period where the change is less. */
const MIN_SHARE = 0.05;
/** A ratio over fewer requests than this in both periods tells little. */
const RATIO_MIN_CALLS = 10;

interface Sums {
  of: (a: Acc) => number;
  per?: (a: Acc) => number;
}

/** The totals each metric is of: a sum, or the ratio of two sums, as finish() works them out. Percentiles are neither. */
const SUMS: Partial<Record<Metric, Sums>> = {
  cost: { of: costOf },
  calls: { of: (a) => a.calls },
  tokens: { of: (a) => a.input + a.output + a.cr + a.cw },
  input: { of: (a) => a.input },
  output: { of: (a) => a.output },
  cacheRead: { of: (a) => a.cr },
  cacheWrite: { of: (a) => a.cw },
  reasoning: { of: (a) => a.reasoning },
  errors: { of: (a) => a.failed },
  rejected: { of: (a) => a.rejected },
  failureRate: { of: (a) => a.failed, per: (a) => a.calls },
  hitRate: { of: (a) => a.cr, per: (a) => a.input + a.cr + a.cw },
  avgCost: { of: costOf, per: (a) => a.calls - a.unpricedCalls },
  costPerMTok: { of: (a) => costOf(a) * 1e6, per: (a) => a.pricedTokens },
  avgContext: { of: (a) => a.context, per: (a) => a.contextN },
  avgQueue: { of: (a) => a.queued, per: (a) => a.queuedN },
  avgTtft: { of: (a) => a.ttft, per: (a) => a.ttftN },
  avgMs: { of: (a) => a.ms, per: (a) => a.msN },
  tps: { of: (a) => a.decOut * 1000, per: (a) => a.decMs },
  readWrite: { of: (a) => a.cr, per: (a) => a.cw },
  avgOutput: { of: (a) => a.output, per: (a) => a.calls },
};

/** Whether explain() can tell the causes of a change of `m`. */
export const explains = (m: Metric): boolean => m in SUMS;

/** The records of one period with the same value in every candidate dimension. */
interface Leaf {
  /** Its value in each dimension, as an index into Dim.values. */
  at: number[];
  /** 0 for the baseline, 1 for now. */
  period: 0 | 1;
  acc: Acc;
  /** Its part of the change. */
  weight: number;
  /** Whether a cause found holds it. */
  taken: boolean;
}

interface Dim {
  key: FilterKey;
  values: { id: string; name: string; extra: string }[];
  index: Map<string, number>;
}

const recordsOf = (acc: Acc): number => acc.tries + acc.rejected;

/** The columns the candidate dimensions read, with the status: records alike in all of them are of one leaf. */
const COLUMNS = [
  "model",
  "provider",
  "account",
  "upKey",
  "agent",
  "session",
  "key",
  "effort",
  "purpose",
  "access",
  "ep",
  "req",
  "tier",
  "errType",
  "source",
  "served",
] as const satisfies readonly (keyof RowTable)[];

/** The value of row i in each of `dims`; one new to a dimension is added to it. */
function valuesOf(tb: RowTable, i: number, dims: readonly Dim[]): number[] {
  return dims.map(({ key, values, index }) => {
    const { id: idOf, name, extra } = DIMENSIONS[key];
    const id = idOf(tb, i);
    let v = index.get(id);
    if (v === undefined) {
      v = values.length;
      index.set(id, v);
      values.push({ id, name: name(tb, i), extra: extra?.(tb, i) || "" });
    }
    return v;
  });
}

/**
 * The records of one period as leaves; values new to `dims` are added to them. Reading every dimension of every record
 * takes several times as long as summing them, so only the first of the records alike in COLUMNS is read.
 */
function leavesOf({ tb, idx }: Rows, period: 0 | 1, dims: readonly Dim[]): Leaf[] {
  const leaves = new Map<string, Leaf>();
  /** By hash, the first record of each kind and its leaf. */
  const kinds = new Map<number, { row: number; leaf: Leaf }[]>();
  const { status } = tb;
  const columns = COLUMNS.map((c) => tb[c].ids);
  const alike = (i: number, j: number): boolean => {
    if (status[i] !== status[j]) return false;
    for (let c = 0; c < columns.length; c++) if (columns[c][i] !== columns[c][j]) return false;
    return true;
  };
  const leafOf = (i: number): Leaf => {
    const at = valuesOf(tb, i, dims);
    const tuple = at.join();
    let leaf = leaves.get(tuple);
    if (!leaf) leaves.set(tuple, (leaf = { at, period, acc: emptyAcc(), weight: 0, taken: false }));
    return leaf;
  };
  const to: Acc[] = [];
  for (let k = 0; k < idx.length; k++) {
    const i = idx[k];
    if (isProbe(tb, i)) continue;
    let hash = status[i];
    for (let c = 0; c < columns.length; c++) hash = Math.imul(hash ^ columns[c][i], 0x27d4eb2f) ^ (hash >>> 15);
    let same = kinds.get(hash);
    if (!same) kinds.set(hash, (same = []));
    let kind = same.find((x) => alike(x.row, i));
    if (!kind) same.push((kind = { row: i, leaf: leafOf(i) }));
    to[0] = kind.leaf.acc;
    add(to, tb, i);
  }
  return [...leaves.values()];
}

/** Totals of the leaves of one period. */
function sumOf(leaves: readonly Leaf[], period: 0 | 1): Acc {
  const sum = emptyAcc();
  for (const x of leaves) if (x.period === period) mergeAcc(sum, x.acc);
  return sum;
}

/**
 * The totals of one dimension's values within a slice, by the value's index; by period, the baseline first. `records`
 * counts every record, `held` sums the weights of those a cause holds, the others only the records no cause holds yet.
 */
interface Tally {
  held: Float64Array;
  up: Float64Array;
  down: Float64Array;
  calls: [Float64Array, Float64Array];
  records: [Float64Array, Float64Array];
}

function tallyOf(leaves: readonly Leaf[], d: number, size: number): Tally {
  const zeros = () => new Float64Array(size);
  const out: Tally = {
    held: zeros(),
    up: zeros(),
    down: zeros(),
    calls: [zeros(), zeros()],
    records: [zeros(), zeros()],
  };
  for (const x of leaves) {
    const v = x.at[d];
    out.records[x.period][v] += recordsOf(x.acc);
    if (x.taken) {
      out.held[v] += x.weight;
      continue;
    }
    out.calls[x.period][v] += x.acc.calls;
    if (x.weight > 0) out.up[v] += x.weight;
    else out.down[v] -= x.weight;
  }
  return out;
}

/** A value of each of some dimensions, which are indexes into Dim[]. */
type Slice = { dim: number; value: number }[];

interface SliceLimits {
  /** Records of each period. */
  all: [number, number];
  /** The least a slice's part of the change may be. */
  floor: number;
  /** Requests it needs in one of the periods. */
  minCalls: number;
  /** Whether a slice may name value `v` of dimension `d`. */
  named: (d: number, v: number) => boolean;
}

/**
 * The slice that explains most of what no cause holds yet, null when none reaches the limits. It scores its part of the
 * change, less what moved the other way within it, and nothing where it holds every record of both periods: that says
 * no more than the change itself. One whose records in other causes moved the other way is passed over: filtered to it,
 * the view would show less than its part of the change, or the opposite. A slice within another can score no more than the larger of the rises and the falls
 * there, so most combinations are never read.
 */
function bestSlice(
  leaves: readonly Leaf[],
  dims: readonly Dim[],
  { all, floor, minCalls, named }: SliceLimits,
): Slice | null {
  const shareOf = (n: number, period: 0 | 1): number => (all[period] ? n / all[period] : 1);
  let best: Slice | null = null;
  let bestScore = 0;
  const search = (within: readonly Leaf[], slice: Slice): void => {
    const depth = slice.length;
    const factor = slice.reduce((n, x) => n - ORDER_PENALTY * x.dim, 1 - DIM_PENALTY * depth);
    const open: { dim: number; bounds: Map<number, number> }[] = [];
    for (let d = depth ? slice[depth - 1].dim + 1 : 0; d < dims.length; d++) {
      const { held, up, down, calls, records } = tallyOf(within, d, dims[d].values.length);
      const bounds = new Map<number, number>();
      for (let v = 0; v < up.length; v++) {
        const most = Math.max(up[v], down[v]);
        if (most < floor || Math.max(calls[0][v], calls[1][v]) < minCalls || !named(d, v)) continue;
        bounds.set(v, most * (factor - DIM_PENALTY - ORDER_PENALTY * d));
        const change = up[v] - down[v];
        if (Math.abs(change) < floor || change * held[v] < 0) continue;
        const share = Math.min(shareOf(records[0][v], 0), shareOf(records[1][v], 1));
        const score = (change ** 2 / (up[v] + down[v])) * (1 - share ** 4) * (factor - ORDER_PENALTY * d);
        if (score > bestScore) {
          bestScore = score;
          best = [...slice, { dim: d, value: v }];
        }
      }
      open.push({ dim: d, bounds });
    }
    if (depth + 1 === MAX_DIMS) return;
    for (const { dim, bounds } of open) {
      const groups = new Map<number, Leaf[]>();
      for (const [v, bound] of bounds) if (bound > bestScore) groups.set(v, []);
      if (!groups.size) continue;
      for (const x of within) groups.get(x.at[dim])?.push(x);
      for (const [value, group] of groups)
        if ((bounds.get(value) ?? 0) > bestScore) search(group, [...slice, { dim, value }]);
    }
  };
  search(leaves, []);
  return best;
}

/**
 * The causes of the metric's change from `prevRows` to `rows`, which are selected by `filters`; null for a percentile,
 * which is no sum of its records, and for a ratio without a value in either period. The best slice is found, its
 * records are taken out, and the next is found in the rest.
 */
export function explain(rows: Rows, prevRows: Rows, metric: Metric, filters: Filters = {}): AnalysisCauses | null {
  const sums = SUMS[metric];
  if (!sums) return null;
  const { of, per } = sums;
  const dims: Dim[] = CANDIDATES.filter(
    (key) => !onlyFilterValue(filters[key]) && (FAILURES.includes(metric) || !OUTCOMES.includes(key)),
  ).map((key) => ({ key, values: [], index: new Map() }));
  // The records shown first: a value renamed since the baseline has the name the table gives it.
  const leaves = [...leavesOf(rows, 1, dims), ...leavesOf(prevRows, 0, dims)];
  const totals = [sumOf(leaves, 0), sumOf(leaves, 1)];
  const figureOf = (a: Acc): number | null => {
    if (!per) return of(a);
    const n = per(a);
    return n ? of(a) / n : null;
  };
  const before = figureOf(totals[0]);
  const now = figureOf(totals[1]);
  if (before === null || now === null) return null;
  const change = now - before;
  // A ratio's record counts by how far it lies from the baseline's ratio, so that the weights add up to its change.
  for (const x of leaves) {
    const part = per ? (of(x.acc) - before * per(x.acc)) / per(totals[x.period]) : of(x.acc);
    x.weight = x.period ? part : -part;
  }
  const larger = Math.max(Math.abs(before), Math.abs(now));
  const limits: SliceLimits = {
    all: [recordsOf(totals[0]), recordsOf(totals[1])],
    floor: MIN_SHARE * Math.max(Math.abs(change), MIN_SHARE * larger),
    minCalls: per ? RATIO_MIN_CALLS : 0,
    named: (d, v) => {
      const { key, values } = dims[d];
      const { id } = values[v];
      // A missing value names nothing, and no filter selects it. The rate's successes are no cause of its failures.
      return id !== "" && !(key === "status" && metric === "failureRate" && Number(id) < 400);
    },
  };
  const list: AnalysisCause[] = [];
  while (list.length < MAX_CAUSES && limits.floor > 0) {
    const slice = bestSlice(leaves, dims, limits);
    if (!slice) break;
    const holds = (x: Leaf): boolean => slice.every(({ dim, value }) => x.at[dim] === value);
    const whole = leaves.filter(holds);
    const mine = whole.filter((x) => !x.taken);
    const accs = [sumOf(mine, 0), sumOf(mine, 1)];
    list.push({
      parts: slice.map(({ dim, value }) => ({ dim: dims[dim].key, ...dims[dim].values[value] })),
      before: sig(figureOf(accs[0])),
      now: sig(figureOf(accs[1])),
      change: sig(mine.reduce((n, x) => n + x.weight, 0)),
      callsBefore: accs[0].calls,
      callsNow: accs[1].calls,
      ...(mine.length < whole.length ? { overlaps: true } : {}),
    });
    for (const x of mine) x.taken = true;
  }
  list.sort((a, b) => Math.abs(b.change) - Math.abs(a.change));
  const rest = leaves.reduce((n, x) => (x.taken ? n : n + x.weight), 0);
  // What rounding leaves over is no part of the change.
  return { before, now, change, list, rest: Math.abs(rest) < larger * 1e-9 ? 0 : sig(rest) };
}
