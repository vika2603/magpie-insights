// Percentiles of durations from a log-scale histogram. Each doubling of milliseconds is cut into
// PER_DOUBLING buckets of equal ratio, and a percentile reads as the geometric middle of the bucket
// that holds the exact value by nearest rank, rounded to four significant digits. For values from
// 1 ms to 2^28 ms (about 75 hours) that is within 2^(1/16) − 1 (4.43%) of the exact value before
// rounding and within 4.5% after. Values below 1 ms count as 1 ms, larger ones as 2^28 ms; a value
// of 0 or less is none.

const PER_DOUBLING = 8;
const BUCKETS = 28 * PER_DOUBLING;
/** A histogram lists the bucket of each value up to this many values, then counts per bucket. */
const LISTED = 128;

const MIDDLE = Float64Array.from({ length: BUCKETS }, (_, k) =>
  Number((2 ** ((k + 0.5) / PER_DOUBLING)).toPrecision(4)),
);

/** The bucket of no value. */
export const NO_VALUE = 255;

/** The bucket of `ms`, 0 to BUCKETS − 1, or NO_VALUE when it is not positive. */
export function latencyBucket(ms: number): number {
  if (!(ms > 0)) return NO_VALUE;
  return ms > 1 ? Math.min(BUCKETS - 1, Math.floor(Math.log2(ms) * PER_DOUBLING)) : 0;
}

/** Values by bucket. Few values are kept as a list of buckets, which takes less room than counts. */
export class Hist {
  n = 0;
  private list: Uint8Array | null = new Uint8Array(8);
  private counts: Uint32Array | null = null;

  /** Adds a value of bucket `k`. */
  add(k: number): void {
    const counts = this.counts;
    if (counts !== null) counts[k]++;
    else {
      if (this.n === (this.list as Uint8Array).length) this.grow();
      if (this.list) this.list[this.n] = k;
      else (this.counts as Uint32Array)[k]++;
    }
    this.n++;
  }

  /** Doubles the list, or turns it into counts beyond LISTED values. */
  private grow(): void {
    const list = this.list as Uint8Array;
    if (list.length < LISTED) {
      const next = new Uint8Array(list.length * 2);
      next.set(list);
      this.list = next;
      return;
    }
    const counts = new Uint32Array(BUCKETS);
    for (let j = 0; j < this.n; j++) counts[list[j]]++;
    this.counts = counts;
    this.list = null;
  }

  /** Adds the values of `h`. */
  merge(h: Hist): void {
    if (h.list) {
      for (let j = 0; j < h.n; j++) this.add(h.list[j]);
      return;
    }
    if (this.list) {
      const counts = new Uint32Array(BUCKETS);
      for (let j = 0; j < this.n; j++) counts[this.list[j]]++;
      this.counts = counts;
      this.list = null;
    }
    const counts = this.counts as Uint32Array;
    const more = h.counts as Uint32Array;
    for (let k = 0; k < BUCKETS; k++) counts[k] += more[k];
    this.n += h.n;
  }

  /** The value at fraction `p` (0 < p ≤ 1) of the values by nearest rank; null when there are none. */
  at(p: number): number | null {
    if (!this.n) return null;
    const rank = Math.max(1, Math.ceil(p * this.n));
    if (this.list) return MIDDLE[this.list.subarray(0, this.n).sort()[rank - 1]];
    const counts = this.counts as Uint32Array;
    let seen = 0;
    let k = 0;
    while ((seen += counts[k]) < rank) k++;
    return MIDDLE[k];
  }
}

/** Durations and times to first token of a set of requests. */
export class Latency {
  ms = new Hist();
  ttft = new Hist();

  merge(l: Latency): void {
    this.ms.merge(l.ms);
    this.ttft.merge(l.ttft);
  }
}
