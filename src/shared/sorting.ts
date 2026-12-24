// The column the lists of Requests & sessions are sorted by and which way, as `sort` of the address has them: the
// column's name, followed by ":asc" or ":desc" where that is not the way the column is sorted first.

/** Columns of names, sorted from A first; times and figures are sorted from the latest and the largest. */
const NAMES: ReadonlySet<string> = new Set(["title", "agent", "folder", "model", "key", "provider"]);
export const isNameColumn = (by: string): boolean => NAMES.has(by);

export interface Sorting<K extends string = string> {
  sort: K;
  desc: boolean;
}

/** The sorting `asked` for, by one of `columns`; by the first of them where it names none. */
export function sortingOf<K extends string>(asked: string, columns: readonly K[]): Sorting<K> {
  const [by, way] = asked.split(":");
  const known = columns.find((c) => c === by);
  const sort = known ?? columns[0];
  const first = !isNameColumn(sort);
  return { sort, desc: known && (way === "asc" || way === "desc") ? way === "desc" : first };
}

/** What a click on the header of column `by` asks for: its first way, then the other, then the list's own order. */
export function nextSort({ sort, desc }: Sorting, by: string): string | null {
  if (sort !== by) return by;
  const first = !isNameColumn(by);
  return desc === first ? `${by}:${first ? "asc" : "desc"}` : null;
}
