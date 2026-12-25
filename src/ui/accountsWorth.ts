// What the accounts' quota left is worth, and how much of it goes unused, for the summary, the rows and the panel.
import { isInactive, liveStops, resetPassed, windowRunOut } from "../shared/accountState";
import { DAY } from "../shared/constants";
import type { AccountRow, CycleValue, QuotaPace } from "../shared/views";

/** A cycle's pace says little of a reset further ahead than this. */
const SPARE_WITHIN = 2 * DAY;
/** The least share and value left at a reset that is worth naming. */
const SPARE_PCT = 10;
const SPARE_COST = 1;
/** From this share on another window of the account is what stops it now. */
const BLOCKED_PCT = 90;

/** The window an account's cycle value follows, with the value, while that is of the cycle now running. */
export function runningCycle(a: AccountRow, now: number): { c: CycleValue; w: QuotaPace } | null {
  const c = a.cycle;
  const w = c && a.windows.find((x) => x.stops && x.name === c.window);
  return c && w && !resetPassed(w, now) ? { c, w } : null;
}

/** The share still unused at the reset at the cycle's pace; null when unknown or when its latest pace uses it up. */
export const spareOf = ({ c, w }: { c: CycleValue; w: QuotaPace }, now: number): number | null =>
  windowRunOut(w, now) === null ? c.spare : null;

export interface SpareQuota {
  a: AccountRow;
  resetsAt: string;
  cost: number;
  /** A shorter window that has to reset before the account can be used much. */
  blockedBy: QuotaPace | null;
}

/** The value of the quota left on the enabled accounts, and the accounts whose reset comes before it is used. */
export function quotaLeft(list: readonly AccountRow[], now: number): { cost: number; n: number; spare: SpareQuota[] } {
  let cost = 0;
  let n = 0;
  const spare: SpareQuota[] = [];
  for (const a of list) {
    const run = isInactive(a) ? null : runningCycle(a, now);
    if (!run || run.c.left === null || run.c.reckonedBy === null) continue;
    cost += run.c.left;
    n++;
    const { resetsAt } = run.w;
    const share = spareOf(run, now) ?? 0;
    const unused = share * run.c.reckonedBy;
    if (!resetsAt || Date.parse(resetsAt) - now > SPARE_WITHIN) continue;
    if (share < SPARE_PCT || unused < SPARE_COST) continue;
    const blockedBy = liveStops(a, now).find((w) => w !== run.w && w.used >= BLOCKED_PCT) ?? null;
    spare.push({ a, resetsAt, cost: unused, blockedBy });
  }
  return { cost, n, spare: spare.sort((x, y) => y.cost - x.cost) };
}
