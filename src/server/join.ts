// Which ledger row each of a session's recorded requests was (src/server/sessions.ts). A recording names no row, so
// a request and its row are paired by time: magpie writes the row 0 to 101 ms after the recording, half of them
// within 1.5 ms (9,309 requests on a server, December 2026). Only a row within JOIN_LEAD_MS before to JOIN_LAG_MS after
// a request can be its row; many rows have no recording and a few recordings no row, so either may stay alone.
//
// Where requests come closer than that window, several rows can fit several requests: two agents of a session
// sending at once. Those are paired by what both sides tell: the time between them, the model, the status, the
// output's length against the row's output tokens, and the request's system context against the one last seen from
// the row's agent. Measured on the same server over 109,000 pairs of two agents' requests on one model within a
// minute: the output's length picks the right pairing for 94% of them, and the context decided 27,000, none wrongly.
// A pairing that another costs nearly as much as is marked uncertain, so that the figures shown with a request say
// when they may be another's.

/** A recorded request as the join sees it: its time and model, from the index. */
export interface JoinRecord {
  time: number;
  model: string;
}

/** A ledger row as the join sees it. */
export interface JoinRow {
  at: number;
  time: number;
  requested: string;
  model: string;
  status: number;
  out: number;
  subagent: string;
  handedOn: boolean;
}

/** What a recorded request's text tells, read only where its pairing is in doubt. */
export interface RecordFeatures {
  status: number;
  /** Characters of the output's texts. */
  outChars: number;
  /** What tells its system context from another. */
  context: string;
  /** Whether the recorder cut it, which shortens its output. */
  cut: boolean;
}

/** How long before and after a recorded request its ledger row may be written, in ms. */
export const JOIN_LEAD_MS = 20;
export const JOIN_LAG_MS = 150;

/** The offset of least cost, the median measured, and how fast its cost grows. */
const OFFSET_MEDIAN_MS = 1.5;
const OFFSET_SCALE_MS = 5;
const MODEL_COST = 2;
const STATUS_COST = 2;
const HANDED_ON_COST = 3;
/** Characters of output per output token, the median measured, and the spread of its logarithm. */
const CHARS_PER_TOKEN = 1.7;
const RATIO_SPREAD = 0.3;
const OUTPUT_COST_MAX = 4;
const CONTEXT_COST = 6;
/** What leaving a request without a row, or a row without a request, costs. */
const SKIP_RECORD = 12;
const SKIP_ROW = 4;
/** A larger group of requests and rows is paired greedily, cheapest first. */
const MAX_EXACT = 60;
const FORBIDDEN = 1e6;
/** Among pairings of equal cost, the one that keeps the order of requests and rows. */
const ORDER_COST = 1e-6;
/**
 * A request's pairing is uncertain when another costs less than this much more. Costs are negative log-likelihoods
 * (the output's is a normal one's, z²/2), so the pairing chosen is then less than e times likelier than the other.
 */
const UNCERTAIN_COST = 1;

export const sameModel = (a: string, b: string): boolean =>
  Boolean(a && b) && (a === b || a.slice(a.indexOf("/") + 1) === b.slice(b.indexOf("/") + 1));

function pairCost(rec: JoinRecord, f: RecordFeatures | null, row: JoinRow, context: string | undefined): number {
  let c = Math.log1p(Math.abs(row.time - rec.time - OFFSET_MEDIAN_MS) / OFFSET_SCALE_MS);
  if (rec.model && !sameModel(rec.model, row.requested) && !sameModel(rec.model, row.model)) c += MODEL_COST;
  if (row.handedOn) c += HANDED_ON_COST;
  if (!f) return c;
  if (f.status && row.status && f.status !== row.status) c += STATUS_COST;
  const z = Math.log((f.outChars + 1) / (CHARS_PER_TOKEN * row.out + 1)) / RATIO_SPREAD;
  if (!(f.cut && z < 0)) c += Math.min(OUTPUT_COST_MAX, (z * z) / 2);
  if (context !== undefined && context !== f.context) c += CONTEXT_COST;
  return c;
}

/** The least-cost assignment of a square cost matrix (Hungarian method): the column of each row. */
function assign(cost: number[][]): number[] {
  const n = cost.length;
  const u = new Float64Array(n + 1);
  const v = new Float64Array(n + 1);
  const p = new Int32Array(n + 1);
  const way = new Int32Array(n + 1);
  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Float64Array(n + 1).fill(Number.POSITIVE_INFINITY);
    const used = new Uint8Array(n + 1);
    do {
      used[j0] = 1;
      const i0 = p[j0];
      let delta = Number.POSITIVE_INFINITY;
      let j1 = 0;
      for (let j = 1; j <= n; j++) {
        if (used[j]) continue;
        const cur = cost[i0 - 1][j - 1] - u[i0] - v[j];
        if (cur < minv[j]) {
          minv[j] = cur;
          way[j] = j0;
        }
        if (minv[j] < delta) {
          delta = minv[j];
          j1 = j;
        }
      }
      for (let j = 0; j <= n; j++) {
        if (used[j]) {
          u[p[j]] += delta;
          v[j] -= delta;
        } else minv[j] -= delta;
      }
      j0 = j1;
    } while (p[j0] !== 0);
    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0);
  }
  const out = new Array<number>(n);
  for (let j = 1; j <= n; j++) out[p[j] - 1] = j - 1;
  return out;
}

/**
 * The pairs of a group of requests `recs` and rows `rows` (indexes) of least cost, a request or a row left alone
 * where that costs less; `cost(i, j)` is that of pairing the i-th request with the j-th row, or null where they
 * cannot be paired.
 */
function pairGroup(m: number, n: number, cost: (i: number, j: number) => number | null): [number, number][] {
  const pairs: [number, number][] = [];
  if (m + n > MAX_EXACT) {
    const edges: [number, number, number][] = [];
    for (let i = 0; i < m; i++)
      for (let j = 0; j < n; j++) {
        const c = cost(i, j);
        if (c !== null && c < SKIP_RECORD + SKIP_ROW) edges.push([c, i, j]);
      }
    edges.sort((a, b) => a[0] - b[0]);
    const doneRec = new Uint8Array(m);
    const doneRow = new Uint8Array(n);
    for (const [, i, j] of edges) {
      if (doneRec[i] || doneRow[j]) continue;
      doneRec[i] = doneRow[j] = 1;
      pairs.push([i, j]);
    }
    return pairs;
  }
  // Requests then rows' stand-ins for the rows; rows then requests' stand-ins for the columns.
  const size = m + n;
  const matrix = Array.from({ length: size }, () => new Array<number>(size).fill(FORBIDDEN));
  for (let i = 0; i < m; i++) {
    for (let j = 0; j < n; j++) {
      const c = cost(i, j);
      if (c !== null) matrix[i][j] = c + ORDER_COST * Math.abs(i - j);
    }
    matrix[i][n + i] = SKIP_RECORD;
  }
  for (let j = 0; j < n; j++) {
    matrix[m + j][j] = SKIP_ROW;
    for (let i = 0; i < m; i++) matrix[m + j][n + i] = 0;
  }
  const col = assign(matrix);
  for (let i = 0; i < m; i++) if (col[i] < n && matrix[i][col[i]] < FORBIDDEN) pairs.push([i, col[i]]);
  return pairs;
}

/**
 * The requests of `pairs` whose pairing is uncertain: giving one of them another row it may have (`near`, by request),
 * that row's request its row in exchange or leaving the row alone, costs less than UNCERTAIN_COST more.
 */
function uncertainOf(
  pairs: [number, number][],
  near: number[][],
  cost: (i: number, j: number) => number | null,
): Set<number> {
  const out = new Set<number>();
  const recOf = new Map(pairs.map(([i, j]) => [j, i]));
  for (const [i, j] of pairs) {
    const own = cost(i, j) ?? 0;
    for (const k of near[i]) {
      const c = k === j ? null : cost(i, k);
      if (c === null) continue;
      const other = recOf.get(k);
      if (other === undefined) {
        if (c - own < UNCERTAIN_COST) out.add(i);
        continue;
      }
      const back = cost(other, j);
      if (back !== null && c + back - own - (cost(other, k) ?? 0) < UNCERTAIN_COST) {
        out.add(i);
        out.add(other);
      }
    }
  }
  return out;
}

export interface Joined<R> {
  /** The ledger row of each recorded request, or null. */
  rows: (R | null)[];
  /** The requests whose row is uncertain: another pairing costs nearly as much. */
  uncertain: Set<number>;
}

/**
 * The ledger row of each recorded request; both lists are in time order. `features` reads a request's text for what
 * it tells, and is called only for requests whose row is in doubt and for the last request of each agent before them.
 */
export async function joinRecords<R extends JoinRow>(
  records: readonly JoinRecord[],
  rows: readonly R[],
  features: (i: number) => Promise<RecordFeatures | null>,
): Promise<Joined<R>> {
  const m = records.length;
  const out: (R | null)[] = new Array(m).fill(null);
  const uncertain = new Set<number>();
  // Groups of requests and rows that may be paired with each other, linked through the rows they share.
  const parent = Array.from({ length: m + rows.length }, (_, k) => k);
  const find = (k: number): number => {
    while (parent[k] !== k) {
      parent[k] = parent[parent[k]];
      k = parent[k];
    }
    return k;
  };
  const edges: [number, number][] = [];
  /** The rows within each request's window. */
  const near: number[][] = Array.from({ length: m }, () => []);
  let lo = 0;
  for (let i = 0; i < m; i++) {
    const t = records[i].time;
    while (lo < rows.length && rows[lo].time < t - JOIN_LEAD_MS) lo++;
    for (let j = lo; j < rows.length && rows[j].time <= t + JOIN_LAG_MS; j++) {
      edges.push([i, j]);
      near[i].push(j);
      parent[find(i)] = find(m + j);
    }
  }
  const groups = new Map<number, { recs: number[]; rows: Set<number> }>();
  for (const [i, j] of edges) {
    const root = find(i);
    let g = groups.get(root);
    if (!g) groups.set(root, (g = { recs: [], rows: new Set() }));
    if (g.recs[g.recs.length - 1] !== i) g.recs.push(i);
    g.rows.add(j);
  }

  const read = new Map<number, Promise<RecordFeatures | null>>();
  const featuresOf = (i: number) => {
    let f = read.get(i);
    if (!f) read.set(i, (f = features(i)));
    return f;
  };
  // The last request paired alone with a row of each agent, whose context is that agent's as far as it is known.
  const lastAlone = new Map<string, number>();
  for (const g of [...groups.values()].sort((a, b) => a.recs[0] - b.recs[0])) {
    const gRows = [...g.rows].sort((a, b) => a - b);
    if (g.recs.length === 1 && gRows.length === 1) {
      out[g.recs[0]] = rows[gRows[0]];
      lastAlone.set(rows[gRows[0]].subagent, g.recs[0]);
      continue;
    }
    const fs = await Promise.all(g.recs.map(featuresOf));
    const contexts = new Map<string, string | undefined>();
    for (const j of gRows) {
      const agent = rows[j].subagent;
      if (contexts.has(agent)) continue;
      const k = lastAlone.get(agent);
      contexts.set(agent, k === undefined ? undefined : (await featuresOf(k))?.context);
    }
    const cost = (i: number, j: number) => {
      const rec = records[g.recs[i]];
      const row = rows[gRows[j]];
      const d = row.time - rec.time;
      if (d < -JOIN_LEAD_MS || d > JOIN_LAG_MS) return null;
      return pairCost(rec, fs[i], row, contexts.get(row.subagent));
    };
    const pairs = pairGroup(g.recs.length, gRows.length, cost);
    for (const [i, j] of pairs) out[g.recs[i]] = rows[gRows[j]];
    const local = new Map(gRows.map((j, k) => [j, k]));
    const nearOf = g.recs.map((r) => near[r].map((j) => local.get(j) as number));
    for (const i of uncertainOf(pairs, nearOf, cost)) uncertain.add(g.recs[i]);
  }
  return { rows: out, uncertain };
}
