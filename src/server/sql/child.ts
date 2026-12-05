// The process that holds query_sql's SQLite copy of the ledger. bun:sqlite can neither interrupt a statement nor set a
// progress handler (Bun 1.4.5), and Worker.terminate() leaves a statement running in its thread, so a runaway query is
// stopped by killing this process (engine.ts). It is started as `bun -e` with sqlChild's source, so sqlChild may use
// only globals: no import, and no binding from outside its body.
//
// A query is prepared only as a subquery, SELECT * FROM (…): SQLite applies some pragmas, query_only among them, while
// it prepares them, and a subquery can be nothing but a SELECT, so any other statement fails as a syntax error first.

/** A message to the SQL process. */
export type ChildRequest =
  | {
      id: number;
      op: "build";
      create: string[];
      /** Name tables: their name and rows, id first. */
      tables: { name: string; rows: (string | number)[][] }[];
      /** The columns of `items`; a column with strings in `texts` holds ids into them. */
      items: { n: number; arrays: ArrayLike<number>[]; texts: (string[] | null)[] };
      finish: string[];
    }
  | { id: number; op: "query"; sql: string; max: number };

export type ChildReply =
  | { id: number; built: true; ms: number; rss: number; bytes: number }
  | { id: number; columns: string[]; rows: unknown[][]; total: number; ms: number }
  | { id: number; error: string; code?: "write" };

export function sqlChild(): void {
  interface Stmt {
    run(...args: unknown[]): unknown;
    values(): unknown[][];
    finalize(): void;
    readonly columnNames: string[];
    readonly readonly: boolean;
  }
  interface Db {
    exec(sql: string): unknown;
    prepare(sql: string): Stmt;
    close(): void;
  }
  // Rows per INSERT while building: fewer calls into SQLite than one row each, within its 32,766 parameters.
  const BATCH = 64;
  // The longest text a cell of an answer keeps.
  const CELL = 600;
  let db: Db | null = null;
  const send = (m: unknown): void => {
    process.send?.(m);
  };

  const open = async (): Promise<Db> => {
    // A name in a variable keeps bundlers from resolving the module, which exists only in Bun.
    const name = "bun:sqlite";
    const mod = await import(name);
    return new mod.Database(":memory:") as Db;
  };

  const insertAll = (d: Db, table: string, width: number, n: number, at: (i: number, c: number) => unknown) => {
    const one = `(${new Array(width).fill("?").join(",")})`;
    const many = d.prepare(`INSERT INTO ${table} VALUES ${new Array(BATCH).fill(one).join(",")}`);
    const single = d.prepare(`INSERT INTO ${table} VALUES ${one}`);
    const args: unknown[] = new Array(BATCH * width);
    let i = 0;
    for (; i + BATCH <= n; i += BATCH) {
      let k = 0;
      for (let r = i; r < i + BATCH; r++) for (let c = 0; c < width; c++) args[k++] = at(r, c);
      many.run(...args);
    }
    const rest: unknown[] = new Array(width);
    for (; i < n; i++) {
      for (let c = 0; c < width; c++) rest[c] = at(i, c);
      single.run(...rest);
    }
    many.finalize();
    single.finalize();
  };

  const build = async (m: Extract<ChildRequest, { op: "build" }>): Promise<unknown> => {
    const start = performance.now();
    db?.close();
    db = null;
    const d = await open();
    d.exec("PRAGMA journal_mode = OFF");
    for (const s of m.create) d.exec(s);
    d.exec("BEGIN");
    for (const t of m.tables) {
      const width = t.rows[0]?.length ?? 0;
      if (width) insertAll(d, t.name, width, t.rows.length, (i, c) => t.rows[i][c]);
    }
    const { n, arrays, texts } = m.items;
    const cols = arrays.map((a, c) => {
      const strings = texts[c];
      return strings ? (i: number) => strings[a[i]] : (i: number) => a[i];
    });
    insertAll(d, "items", cols.length, n, (i, c) => cols[c](i));
    d.exec("COMMIT");
    for (const s of m.finish) d.exec(s);
    d.exec("PRAGMA query_only = 1");
    const size = d.prepare("SELECT page_count * page_size FROM pragma_page_count, pragma_page_size");
    const bytes = Number(size.values()[0][0]);
    size.finalize();
    db = d;
    const ms = performance.now() - start;
    // The columns received are garbage now; Bun frees their buffers only in a full collection.
    arrays.length = 0;
    cols.length = 0;
    (globalThis as { Bun?: { gc(sync: boolean): void } }).Bun?.gc(true);
    return { id: m.id, built: true, ms, rss: process.memoryUsage().rss, bytes };
  };

  const cell = (v: unknown): unknown => {
    if (typeof v === "number") return Number.isInteger(v) ? v : Math.round(v * 1e6) / 1e6;
    if (typeof v === "bigint") return Number(v);
    if (typeof v === "string") return v.length > CELL ? `${v.slice(0, CELL)}…` : v;
    if (v instanceof Uint8Array) return `<blob of ${v.length} bytes>`;
    return v;
  };

  const query = (m: Extract<ChildRequest, { op: "query" }>): unknown => {
    const d = db;
    if (!d) return { id: m.id, error: "the copy is not built" };
    const start = performance.now();
    // The newlines keep a comment at the statement's end from swallowing the wrapper.
    const page = d.prepare(`SELECT * FROM (\n${m.sql}\n) LIMIT ${m.max + 1}`);
    if (!page.readonly) {
      page.finalize();
      return { id: m.id, error: "the statement writes", code: "write" };
    }
    const columns = page.columnNames;
    const rows = page.values();
    page.finalize();
    let total = rows.length;
    if (rows.length > m.max) {
      rows.length = m.max;
      const count = d.prepare(`SELECT count(*) FROM (\n${m.sql}\n)`);
      total = Number(count.values()[0][0]);
      count.finalize();
    }
    return { id: m.id, columns, rows: rows.map((r) => r.map(cell)), total, ms: performance.now() - start };
  };

  process.on("disconnect", () => process.exit(0));
  process.on("message", (m: ChildRequest) => {
    const run = async (): Promise<unknown> => (m.op === "build" ? build(m) : query(m));
    run().then(send, (e: unknown) => send({ id: m.id, error: e instanceof Error ? e.message : String(e) }));
  });
}

/** The program of the SQL process. */
export const childSource = (): string => `(${sqlChild.toString()})();`;
