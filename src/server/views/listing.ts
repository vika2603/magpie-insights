// What the lists of sessions and of questions share: the totals of a row's requests, the order by a column, the words
// a search looks for, and pages.
import type { Sorting } from "../../shared/sorting.ts";
import { CostSum, costInto } from "../cost.ts";
import { maxOf } from "../ledger/rollup.ts";
import type { RowTable } from "../ledger.ts";
import { type Acc, add, emptyAcc } from "../stats.ts";
import { nameOrder } from "./common.ts";

/** Totals of some requests, with the largest context among them and the cost of each model that served them. */
export interface Tally {
  acc: Acc;
  maxContext: number;
  models: Map<string, CostSum>;
}

export const emptyTally = (): Tally => ({ acc: emptyAcc(), maxContext: 0, models: new Map() });

export function addTo(tally: Tally, tb: RowTable, i: number): void {
  add([tally.acc], tb, i);
  tally.maxContext = Math.max(tally.maxContext, maxOf(tb, i, "in"));
  const model = tb.model.at(i);
  if (!model) return;
  let m = tally.models.get(model);
  if (!m) tally.models.set(model, (m = new CostSum()));
  costInto(m, tb, i);
}

/** The model that cost most, and how many there are. */
export function modelsOf({ models }: Tally): { topModel: string; modelsCount: number } {
  const top = [...models].map(([m, c]) => [m, c.value()] as const).sort((a, b) => b[1] - a[1])[0];
  return { topModel: top ? top[0] : "", modelsCount: models.size };
}

/** What a list shows of a row in each of its columns; null or "" where it shows nothing. */
export type ColumnValues<R, C extends string> = Record<C, (row: R) => string | number | null>;

/** The order by a column: rows with nothing in it last, whichever way, and equal ones by `then`. */
export function orderBy<R, C extends string>(
  values: ColumnValues<R, C>,
  { sort, desc }: Sorting<C>,
  then: (a: R, b: R) => number,
): (a: R, b: R) => number {
  const value = values[sort];
  const names = nameOrder();
  return (a, b) => {
    const x = value(a);
    const y = value(b);
    const none = Number(x === null || x === "") - Number(y === null || y === "");
    if (none) return none;
    const up = typeof x === "string" ? names(x, String(y)) : Number(x) - Number(y);
    return (desc ? -up : up) || then(a, b);
  };
}

/** What a search looks at in a row, one text in lower case. */
export type Facts = readonly (string | undefined)[];

export function hasWords(facts: Facts, words: readonly string[]): boolean {
  const text = facts.filter(Boolean).join("\n").toLowerCase();
  return words.every((w) => text.includes(w));
}

export const wordsOf = (q: string): string[] => q.toLowerCase().split(/\s+/).filter(Boolean);

/** `rows` up to the end of page `page`, or of the last there is, or those `added` by that page; with `whole`, all. */
export function pageOf<R>(
  rows: readonly R[],
  { page, size, added, whole }: { page: number; size: number; added: boolean; whole: boolean },
): { shown: R[]; page: number; pages: number } {
  const n = whole ? Math.max(1, rows.length) : size;
  const pages = Math.max(1, Math.ceil(rows.length / n));
  const p = Math.min(Math.max(1, page), pages);
  return { shown: rows.slice(added ? (p - 1) * n : 0, p * n), page: p, pages };
}
