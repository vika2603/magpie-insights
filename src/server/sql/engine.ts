// query_sql's SQLite copy of the ledger, held by a Bun process of its own (child.ts) so that a query past its time can
// be stopped by killing it. The copy is built on the first query, reused while the ledger's version is unchanged or
// while it is younger than `freshMs`, and the process is ended after `idleMs` without a query, which frees its memory.
// One query runs at a time.

import type { AccountNames } from "../../shared/accountNames.ts";
import type { LedgerReader } from "../ledger.ts";
import type { ChildReply, ChildRequest } from "./child.ts";
import { childSource } from "./child.ts";
import type { NameTable } from "./schema.ts";
import { createStatements, finishStatements, NAME_TABLES } from "./schema.ts";
import { snapshot } from "./snapshot.ts";

interface Subprocess {
  send(message: unknown): void;
  kill(signal?: number): void;
  unref(): void;
  readonly pid: number;
  readonly exited: Promise<number>;
}

interface BunRuntime {
  spawn(options: {
    cmd: string[];
    env: Record<string, string>;
    stdio: ["ignore", "ignore", "ignore"];
    serialization: "advanced";
    ipc(message: unknown): void;
  }): Subprocess;
}

/** Bun's API when this process runs on Bun, as magpie's plugin host runs the service; null on Node. */
function bunRuntime(): BunRuntime | null {
  const bun = (globalThis as { Bun?: Partial<BunRuntime> }).Bun;
  return typeof bun?.spawn === "function" ? (bun as BunRuntime) : null;
}

interface EngineOptions {
  /** How long a query may run before its process is killed, ms. */
  timeoutMs?: number;
  /** How long building the copy may take, ms. */
  buildMs?: number;
  /** How long the copy is kept without a query, ms. */
  idleMs?: number;
  /** How long a copy is reused after the ledger changed, ms. */
  freshMs?: number;
}

type EngineErrorKind = "no-bun" | "timeout" | "ended" | "write" | "sqlite";

export class EngineError extends Error {
  kind: EngineErrorKind;

  constructor(kind: EngineErrorKind, message: string = kind) {
    super(message);
    this.kind = kind;
  }
}

interface SqlAnswer {
  columns: string[];
  rows: unknown[][];
  /** Rows the query gave in all; more than `rows` when they were cut. */
  total: number;
  ms: number;
  /** The build this query waited for, when it made one. */
  build: { ms: number; rss: number; bytes: number } | null;
}

/** Ids of the name tables in the order their statements create them. */
const TABLE_NAMES = Object.keys(NAME_TABLES) as NameTable[];

/** The environment of the SQL process: none of the service's, which holds its admin key. */
const CHILD_ENV: Record<string, string> = {};

export class SqlEngine {
  /** Copies built, for tests. */
  builds = 0;
  private readonly timeoutMs: number;
  private readonly buildMs: number;
  private readonly idleMs: number;
  private readonly freshMs: number;
  private child: Subprocess | null = null;
  private copy: { ledger: LedgerReader; version: number; names: string; at: number } | null = null;
  private pending: { id: number; done(reply: ChildReply | EngineError): void } | null = null;
  private seq = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private idle: ReturnType<typeof setTimeout> | null = null;
  private readonly exitHook = (): void => this.close();

  constructor({ timeoutMs = 5000, buildMs = 60000, idleMs = 600000, freshMs = 60000 }: EngineOptions = {}) {
    this.timeoutMs = timeoutMs;
    this.buildMs = buildMs;
    this.idleMs = idleMs;
    this.freshMs = freshMs;
  }

  /** The SQL process, while it runs and so holds a copy. */
  get pid(): number | null {
    return this.child?.pid ?? null;
  }

  /** Runs `sql`, one statement guard.ts let through, over a copy of `ledger`; `max` rows at most come back. */
  query(ledger: LedgerReader, names: AccountNames, sql: string, max: number): Promise<SqlAnswer> {
    const run = this.queue.then(() => this.run(ledger, names, sql, max));
    this.queue = run.catch(() => {});
    return run;
  }

  /** Ends the SQL process, and with it the copy. */
  close(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    const child = this.child;
    this.child = null;
    this.copy = null;
    process.off("exit", this.exitHook);
    child?.kill(9);
    this.settle(new EngineError("ended", "the SQL process ended"));
  }

  private async run(ledger: LedgerReader, names: AccountNames, sql: string, max: number): Promise<SqlAnswer> {
    if (this.idle) clearTimeout(this.idle);
    try {
      const build = this.reusable(ledger, names) ? null : await this.build(ledger, names);
      const reply = await this.ask({ id: 0, op: "query", sql, max }, this.timeoutMs);
      if (!("columns" in reply)) throw new EngineError("sqlite", "unexpected answer");
      return { columns: reply.columns, rows: reply.rows, total: reply.total, ms: reply.ms, build };
    } finally {
      if (this.child) {
        this.idle = setTimeout(() => this.close(), this.idleMs);
        this.idle.unref?.();
      }
    }
  }

  private reusable(ledger: LedgerReader, names: AccountNames): boolean {
    const c = this.copy;
    if (!c || !this.child || c.ledger !== ledger || c.names !== names.version) return false;
    return c.version === ledger.version || performance.now() - c.at < this.freshMs;
  }

  private async build(ledger: LedgerReader, names: AccountNames): Promise<{ ms: number; rss: number; bytes: number }> {
    const bun = bunRuntime();
    if (!bun) throw new EngineError("no-bun");
    this.copy = null;
    if (!this.child) this.spawn(bun);
    // The snapshot and the version are read together, before any other turn of the event loop changes the rows.
    const tb = ledger.rowsFor([]);
    const snap = snapshot(tb, names);
    const version = ledger.version;
    const reply = await this.ask(
      {
        id: 0,
        op: "build",
        create: createStatements(),
        tables: TABLE_NAMES.map((name) => ({ name, rows: snap.tables[name] })),
        items: { n: snap.n, arrays: snap.items, texts: snap.texts },
        finish: finishStatements(tb.clock.shift),
      },
      this.buildMs,
    );
    if (!("built" in reply)) throw new EngineError("sqlite", "unexpected answer");
    this.copy = { ledger, version, names: names.version, at: performance.now() };
    this.builds++;
    return { ms: reply.ms, rss: reply.rss, bytes: reply.bytes };
  }

  private spawn(bun: BunRuntime): void {
    const child = bun.spawn({
      cmd: [process.execPath, "-e", childSource()],
      env: CHILD_ENV,
      stdio: ["ignore", "ignore", "ignore"],
      serialization: "advanced",
      ipc: (m) => this.receive(m as ChildReply),
    });
    child.unref();
    this.child = child;
    process.on("exit", this.exitHook);
    void child.exited.then(() => {
      if (this.child !== child) return;
      this.child = null;
      this.copy = null;
      process.off("exit", this.exitHook);
      this.settle(new EngineError("ended", "the SQL process ended"));
    });
  }

  private receive(reply: ChildReply): void {
    if (!this.pending || reply.id !== this.pending.id) return;
    if ("error" in reply) this.settle(new EngineError(reply.code ?? "sqlite", reply.error));
    else this.settle(reply);
  }

  private settle(result: ChildReply | EngineError): void {
    const p = this.pending;
    this.pending = null;
    p?.done(result);
  }

  /** Sends `req` and waits `ms` for its answer; past that the process is killed, as SQLite cannot be stopped otherwise. */
  private ask(req: ChildRequest, ms: number): Promise<ChildReply> {
    const child = this.child;
    if (!child) return Promise.reject(new EngineError("ended", "the SQL process ended"));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.settle(new EngineError("timeout"));
        this.close();
      }, ms);
      this.pending = {
        id,
        done: (r) => {
          clearTimeout(timer);
          if (r instanceof EngineError) reject(r);
          else resolve(r);
        },
      };
      child.send({ ...req, id });
    });
  }
}
