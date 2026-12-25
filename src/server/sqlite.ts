// Reads of an SQLite database another program writes, through the module of the runtime at hand: Bun's in the service,
// Node's in the tests.

/** Runs one query; its answer's rows. */
export type Query = (sql: string, ...args: (string | number)[]) => Record<string, unknown>[];

interface Statement {
  all(...args: (string | number)[]): unknown[];
}
interface Database {
  prepare(sql: string): Statement;
  close(): void;
}

async function openReadOnly(file: string): Promise<Database> {
  // A name in a variable keeps bundlers from resolving a module only one of the runtimes has.
  if (process.versions.bun) {
    const name = "bun:sqlite";
    const { Database } = await import(name);
    return new Database(file, { readonly: true });
  }
  const name = "node:sqlite";
  const { DatabaseSync } = await import(name);
  return new DatabaseSync(file, { readOnly: true });
}

/** What `read` gives of the queries it runs on the database `file`, which is only read. */
export async function readingDatabase<T>(file: string, read: (query: Query) => T): Promise<T> {
  const db = await openReadOnly(file);
  try {
    return read((sql, ...args) => db.prepare(sql).all(...args) as Record<string, unknown>[]);
  } finally {
    db.close();
  }
}
