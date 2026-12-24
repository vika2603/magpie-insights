// Analysis's `cell` parameter names an open row by its id, or an open cell by its row and column ids joined by
// U+001F. An id may be empty (a dimension's "(none)" row or column) while an empty parameter means that nothing is
// open, so an empty id is written as U+001E. A row under another has the ids from the top row down to its own as its
// id, joined by U+001D; the `exp` parameter lists the rows opened to those under them, joined by U+001C.
const SEP = "\u001f";
const EMPTY = "\u001e";
const PATH = "\u001d";
const LIST = "\u001c";
const put = (id: string): string => (id === "" ? EMPTY : id);
const take = (s: string): string => (s === EMPTY ? "" : s);

/** The parameter for the open row `row`, or for its cell in the column `col`. */
export function cellParam(row: string, col?: string): string {
  return col === undefined ? put(row) : `${put(row)}${SEP}${put(col)}`;
}

/** The row, and the column when a cell is open, that the parameter names; null when it names none. */
export function parseCellParam(s: string): { row: string; col?: string } | null {
  if (!s) return null;
  const i = s.indexOf(SEP);
  return i < 0 ? { row: take(s) } : { row: take(s.slice(0, i)), col: take(s.slice(i + 1)) };
}

/** The id of the row reached by the ids `path`, and that path again. */
export const pathKey = (path: readonly string[]): string => path.join(PATH);
export const pathOf = (row: string): string[] => row.split(PATH);

/** The parameter for the rows opened to those under them; null for none. */
export const expandedParam = (rows: Iterable<string>): string | null => [...rows].map(put).join(LIST) || null;
export const parseExpandedParam = (s: string): string[] => (s ? s.split(LIST).map(take) : []);
