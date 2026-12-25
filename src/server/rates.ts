// What a model's tokens are charged at, told from what its requests cost. magpie's model list names prices for the
// models it offers now only, and neither a price set by hand, nor a longer context's, nor one that has changed since.

/** Dollars a token: of input, output and cache reads. A cache write is charged at a multiple of the input's. */
export interface Rates {
  input: number;
  output: number;
  read: number;
}

/** A request's tokens and what it cost. */
export interface Charged {
  input: number;
  output: number;
  read: number;
  written: number;
  cost: number;
}

/** What a cache write costs over the same input: kept 5 minutes, or an hour. */
export const WRITE_5M = 1.25;
export const WRITE_1H = 2;

/** A cost within this share of the rates' own is charged at them. */
const EXACT = 0.004;
/** Prices of one model told apart: its context's size, its speed and a change of price each make another. */
const MAX_PRICES = 6;
/** Requests a price must account for. */
const MIN_REQUESTS = 5;
/** Requests of a model looked at, and the runs of three of them that prices are worked out from. */
const SAMPLE = 1500;
const TRIES = 240;

/** What `r` costs at the rates with its cache writes at `write` times the input's. */
const costAt = (p: Rates, r: Charged, write: number): number =>
  (r.input + write * r.written) * p.input + r.output * p.output + r.read * p.read;

const errorOf = (p: Rates, r: Charged, write: number): number => Math.abs(costAt(p, r, write) / r.cost - 1);

/** The rates at which three requests cost what they did, by Cramer's rule; null when they do not tell them. */
function solve(rows: readonly Charged[], write: number): Rates | null {
  const m = rows.map((r) => [r.input + write * r.written, r.output, r.read]);
  const det = (a: number[], b: number[], c: number[]) =>
    a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0]);
  const whole = det(m[0], m[1], m[2]);
  if (!whole) return null;
  const [input, output, read] = [0, 1, 2].map((col) => {
    const [a, b, c] = m.map((x, i) => x.map((v, k) => (k === col ? rows[i].cost : v)));
    return det(a, b, c) / whole;
  });
  // A read costs less than the input, and an answer more.
  return input > 0 && read >= 0 && read < input && output >= input ? { input, output, read } : null;
}

/**
 * How well the rates explain a cost: 1 to the last digit, 0 at EXACT or beyond it. Writes all kept as long would fit
 * another price nearly as well with the other multiple, and only the closeness tells which it was.
 */
const fit = (p: Rates, r: Charged): number =>
  Math.max(0, 1 - Math.min(errorOf(p, r, WRITE_5M), errorOf(p, r, WRITE_1H)) / EXACT);

/**
 * The prices one model's requests were charged at, the commonest first. `rows` with the requests of a session side by
 * side, which mostly share a price.
 */
export function ratesOf(rows: readonly Charged[]): Rates[] {
  const step = Math.max(1, Math.floor(rows.length / SAMPLE));
  // Runs of three neighbours, so that a sample keeps requests of one session together.
  let left = step === 1 ? [...rows] : rows.filter((_, i) => Math.floor(i / 3) % step === 0);
  const found: Rates[] = [];
  while (found.length < MAX_PRICES && left.length >= MIN_REQUESTS) {
    let best: Rates | null = null;
    let most = MIN_REQUESTS - 1;
    const stride = Math.max(1, Math.floor(left.length / TRIES));
    for (let i = 0; i + 2 < left.length; i += stride) {
      for (const write of [WRITE_5M, WRITE_1H]) {
        const p = solve(left.slice(i, i + 3), write);
        if (!p) continue;
        let explained = 0;
        for (const r of left) explained += fit(p, r);
        if (explained > most) [best, most] = [p, explained];
      }
    }
    if (!best) break;
    const price = best;
    found.push(price);
    left = left.filter((r) => !fit(price, r));
  }
  return found;
}

/** The price among `prices` that `r` was charged at, and at what multiple its cache writes were; null without prices. */
export function chargedAt(prices: readonly Rates[], r: Charged): { rates: Rates; write: number } | null {
  let best: { rates: Rates; write: number } | null = null;
  let least = Number.POSITIVE_INFINITY;
  for (const rates of prices)
    for (const write of [WRITE_5M, WRITE_1H]) {
      const e = errorOf(rates, r, write);
      if (e < least) [best, least] = [{ rates, write }, e];
    }
  return best;
}
