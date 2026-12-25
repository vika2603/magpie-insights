// How an account's quota goes on from now, and the time axis its rows share on Accounts.
import { windowRunOut } from "../shared/accountState";
import { DAY } from "../shared/constants";
import type { AccountRow, QuotaPace } from "../shared/views";

/** The axis reaches as far back and ahead as the longest usual cycle. */
export const AXIS_SPAN = 7 * DAY;
/** The share of a cycle that has to pass before its pace says how it ends. */
const PACE_FLOOR = 0.05;

/** Where `at` is on the axis around `now`, in percent of its width; may lie outside 0 to 100. */
export const axisX = (at: number, now: number): number => ((at - now + AXIS_SPAN) / (2 * AXIS_SPAN)) * 100;

/**
 * Midnights to label on the axis, two days apart and `k` days from today, none so near the middle that it would meet
 * the word for now.
 */
export function axisDays(now: number): { at: number; k: number }[] {
  const today = new Date(now);
  const out: { at: number; k: number }[] = [];
  for (let k = -6; k <= 7; k++) {
    const at = new Date(today.getFullYear(), today.getMonth(), today.getDate() + k).getTime();
    const x = axisX(at, now);
    if (k % 2 === 0 && x > 3 && x < 97 && Math.abs(x - 50) > 7) out.push({ at, k });
  }
  return out;
}

export interface Outlook {
  /** When the share is `used`: at the reset, or when the window is full before it. */
  at: number;
  used: number;
  resetsAt: number;
  /** The window's forecast says it runs out (windowRunOut), rather than only the pace of its whole cycle. */
  forecast: boolean;
}

/** How a window goes on: by its forecast, else at the pace of its running cycle. Null when neither tells. */
export function outlookOf(w: QuotaPace, now: number): Outlook | null {
  const resetsAt = Date.parse(w.resetsAt || "");
  const running = w.course?.parts.at(-1);
  if (!w.course || !running || !(resetsAt > now)) return null;
  if (w.used >= 100) return { at: now, used: 100, resetsAt, forecast: true };
  const eta = windowRunOut(w, now);
  if (eta !== null) return { at: Math.min(eta, resetsAt), used: 100, resetsAt, forecast: true };
  const [since, from] = running[0];
  if (now - since < PACE_FLOOR * w.course.length) return null;
  const pace = Math.max(0, w.used - from) / (now - since);
  const used = w.used + pace * (resetsAt - now);
  if (used < 100) return { at: resetsAt, used, resetsAt, forecast: false };
  return { at: now + (100 - w.used) / pace, used: 100, resetsAt, forecast: false };
}

/**
 * The windows a row shows: the one it draws over time, of the longest cycle, or of the later reset where two cycles
 * are alike, and the first of the others that stop the account, unless nothing of it is used and nothing resets it.
 */
export function rowWindows(a: Pick<AccountRow, "windows">): { main: QuotaPace | null; other: QuotaPace | null } {
  const stops = a.windows.filter((w) => w.stops);
  let main: QuotaPace | null = null;
  const later = (a: QuotaPace, b: QuotaPace) =>
    (a.course?.length ?? 0) - (b.course?.length ?? 0) || Date.parse(a.resetsAt || "") - Date.parse(b.resetsAt || "");
  for (const w of stops) if (!main || later(w, main) > 0) main = w;
  return { main, other: stops.find((w) => w !== main && (w.used > 0 || w.resetsAt)) ?? null };
}

/**
 * The account whose drawn window is full first before its reset at the pace of its cycle, which its row shades: the one
 * to name when no window is forecast to run out.
 */
export function paceRunOut(list: readonly AccountRow[], now: number): { a: AccountRow; at: number } | null {
  let first: { a: AccountRow; at: number } | null = null;
  for (const a of list) {
    const { main } = rowWindows(a);
    const o = main && outlookOf(main, now);
    if (o && !o.forecast && o.used >= 100 && o.at < o.resetsAt && (!first || o.at < first.at)) first = { a, at: o.at };
  }
  return first;
}
