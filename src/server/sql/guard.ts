// What query_sql lets through to SQLite: one statement that starts with SELECT or WITH and names none of SQLite's ways
// to change the connection or reach outside the copy. The SQL process checks again that SQLite reads the statement as
// read-only, and the copy is opened with PRAGMA query_only, so a write fails three times over.

/**
 * Words that change the connection or reach files, other databases or extensions. ATTACH and DETACH pass SQLite's own
 * read-only test (sqlite3_stmt_readonly), and table-valued pragma_* functions run inside a SELECT.
 */
const FORBIDDEN = new Set([
  "attach",
  "detach",
  "pragma",
  "vacuum",
  "load_extension",
  "readfile",
  "writefile",
  "edit",
  "fsdir",
  "zipfile",
  "sqlar_compress",
  "sqlar_uncompress",
  "fts3_tokenizer",
  "sqlite_dbpage",
  "sqlite_dbdata",
  "sqlite_dbptr",
]);

export interface Checked {
  /** The statement without a final semicolon, ready to be wrapped in a subquery. */
  sql: string;
}

export interface Rejected {
  reason: "empty" | "not-select" | "several" | "unterminated" | "forbidden";
  /** The forbidden word, as written in lower case. */
  word?: string;
}

/**
 * The words outside string literals and comments, quoted identifiers included, and where the first statement ends
 * (the index of its semicolon, or -1). Null for a literal, identifier or comment left open.
 */
function scan(sql: string): { words: string[]; end: number; tail: string } | null {
  const words: string[] = [];
  let end = -1;
  let i = 0;
  const closing: Record<string, string> = { "'": "'", '"': '"', "`": "`", "[": "]" };
  while (i < sql.length) {
    const c = sql[i];
    if (c === "-" && sql[i + 1] === "-") {
      const nl = sql.indexOf("\n", i);
      i = nl < 0 ? sql.length : nl + 1;
    } else if (c === "/" && sql[i + 1] === "*") {
      const close = sql.indexOf("*/", i + 2);
      if (close < 0) return null;
      i = close + 2;
    } else if (c in closing) {
      if (end >= 0) return { words, end, tail: c };
      const close = closing[c];
      let j = i + 1;
      // A quote is escaped by doubling it; a bracketed identifier has no escape.
      for (;;) {
        j = sql.indexOf(close, j);
        if (j < 0) return null;
        if (close !== "]" && sql[j + 1] === close) j += 2;
        else break;
      }
      if (c !== "'") words.push(sql.slice(i + 1, j).toLowerCase());
      i = j + 1;
    } else if (c === ";") {
      if (end < 0) end = i;
      i++;
    } else if (/[A-Za-z_]/.test(c)) {
      const m = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(sql.slice(i, i + 256));
      const word = m ? m[0] : c;
      if (end < 0) words.push(word.toLowerCase());
      else return { words, end, tail: word };
      i += word.length;
    } else {
      if (end >= 0 && !/\s/.test(c)) return { words, end, tail: c };
      i++;
    }
  }
  return { words, end, tail: "" };
}

/** `sql` as one read-only statement, or why it is refused. */
export function checkSql(sql: string): Checked | Rejected {
  const s = scan(sql);
  if (!s) return { reason: "unterminated" };
  if (!s.words.length) return { reason: "empty" };
  if (s.tail) return { reason: "several" };
  if (s.words[0] !== "select" && s.words[0] !== "with") return { reason: "not-select" };
  const word = s.words.find((w) => FORBIDDEN.has(w) || w.startsWith("pragma_"));
  if (word) return { reason: "forbidden", word };
  return { sql: s.end < 0 ? sql : sql.slice(0, s.end) };
}
