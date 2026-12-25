// Sums of costs that do not depend on the order of the terms. A cost is split exactly into three
// parts on fixed binary grids (multiples of 2^-20, of 2^-60 below 2^-20, and of 2^-100 below
// 2^-60), and each grid's parts add up without rounding. A sum therefore comes out the same
// whether it adds rows one by one or totals that were summed apart, as the ledger's daily rollups
// are. Parts below 2^-100 dollars are dropped. Grid sums stay exact up to 2^33 dollars.

import type { RowTable } from "./ledger/table.ts";

const HI = 2 ** 20;
const MID = 2 ** 60;
const LO = 2 ** 100;
/** Past these the middle and low sums carry into the grid above, well before they would round. */
const MID_LIMIT = 2 ** -8;
const LO_LIMIT = 2 ** -48;

/** The parts of the cost last split by splitCost(). */
export let partHi = 0;
export let partMid = 0;
export let partLo = 0;

/** Splits `c` into partHi + partMid + partLo, exactly but for what lies below 2^-100. */
export function splitCost(c: number): void {
  const neg = c < 0;
  const v = neg ? -c : c;
  const hi = Math.floor(v * HI) / HI;
  const r = v - hi;
  const mid = Math.floor(r * MID) / MID;
  const lo = Math.floor((r - mid) * LO) / LO;
  partHi = neg ? -hi : hi;
  partMid = neg ? -mid : mid;
  partLo = neg ? -lo : lo;
}

/** A cost sum as its three grid sums. */
export interface CostParts {
  costHi: number;
  costMid: number;
  costLo: number;
}

/** Moves whole multiples of the grid above out of the middle and low sums of `s`. */
export function carryCost(s: CostParts): void {
  const lo = Math.floor(s.costLo * MID) / MID;
  s.costLo -= lo;
  s.costMid += lo;
  const mid = Math.floor(s.costMid * HI) / HI;
  s.costMid -= mid;
  s.costHi += mid;
}

/** Adds the parts of the cost last split to `s`. */
export function addSplit(s: CostParts): void {
  s.costHi += partHi;
  s.costMid += partMid;
  s.costLo += partLo;
  if (s.costMid > MID_LIMIT || s.costMid < -MID_LIMIT || s.costLo > LO_LIMIT || s.costLo < -LO_LIMIT) carryCost(s);
}

/** Adds the sums `hi`, `mid` and `lo` (as CostParts holds them) to `s`. */
export function addParts(s: CostParts, hi: number, mid: number, lo: number): void {
  s.costHi += hi;
  s.costMid += mid;
  s.costLo += lo;
  if (s.costMid > MID_LIMIT || s.costMid < -MID_LIMIT || s.costLo > LO_LIMIT || s.costLo < -LO_LIMIT) carryCost(s);
}

/** The sum `s` holds as one number; equal sums give the same number however they were added up. */
export function costOf(s: CostParts): number {
  carryCost(s);
  return s.costHi + (s.costMid + s.costLo);
}

/** Adds the cost of item i of `tb`, a row or a rollup entry, to `s`. */
export function costInto(s: CostParts, tb: RowTable, i: number): void {
  const e = tb.entry[i];
  if (e === 0) {
    splitCost(tb.cost[i]);
    addSplit(s);
    return;
  }
  const r = tb.rollups;
  addParts(s, r.costHi[e], r.costMid[e], r.costLo[e]);
}

/** The cost of item i of `tb` as one number, for a sum that need not come out the same in any order. */
export function costAt(tb: RowTable, i: number): number {
  const e = tb.entry[i];
  const r = tb.rollups;
  return e === 0 ? tb.cost[i] : r.costHi[e] + r.costMid[e] + r.costLo[e];
}

/** A cost sum on its own. */
export class CostSum implements CostParts {
  costHi = 0;
  costMid = 0;
  costLo = 0;

  add(c: number): void {
    splitCost(c);
    addSplit(this);
  }

  value(): number {
    return costOf(this);
  }
}
