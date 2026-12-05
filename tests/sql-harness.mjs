// Run by tests/ai-sql-runtime.test.mjs under Bun, whose bun:sqlite query_sql needs: argv[2] names the part to run,
// argv[3] a scratch directory. Prints one JSON line of what it saw, which the test asserts on.
import fs from "node:fs";
import { withLang } from "../src/server/lang.ts";
import { Ledger } from "../src/server/ledger.ts";
import { currentNames } from "../src/server/lookup.ts";
import { SqlEngine } from "../src/server/sql/engine.ts";
import { executeReadTool } from "../src/server/tools/index.ts";
import { runSql } from "../src/server/tools/readSql.ts";
import { ACCOUNTS } from "./account-names-fixture.mjs";
import { HOUR, ledgerOf, req, stubMagpie } from "./fixtures.mjs";
import { writeSyntheticStore } from "./synthetic.mjs";

const DAY = 86400000;
// The end of yesterday, so that every saved row lies before now and the older days roll up.
const NOW = Math.floor(Date.now() / DAY) * DAY - 1;
const [part, dir] = process.argv.slice(2);

/** A ledger restored from a synthetic saved copy, its days older than a week rolled up. */
async function restored(rows, days, clock) {
  fs.rmSync(dir, { recursive: true, force: true });
  await writeSyntheticStore(dir, { rows, days, now: NOW, clock });
  const l = new Ledger({ dir, source: "local", now: () => NOW, page: async () => ({ rows: [] }) });
  const start = performance.now();
  await l.restore();
  l.ready = true;
  return { l, restoreMs: performance.now() - start };
}

/** Runs `sql` through `engine` past the guard, as the copy's own defences see it. */
async function raw(engine, { magpie, ledger }, sql) {
  try {
    const a = await engine.query(ledger, await currentNames(magpie), sql, 200);
    return { rows: a.rows };
  } catch (e) {
    return { error: `${e.kind}: ${e.message}` };
  }
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const out = {};
  // magpie's days are UTC+8 here, so its dates and UTC's rolled-up days do not line up.
  const { l } = await restored(30000, 40, { offset: 480, shift: 3 });
  const magpie = stubMagpie();
  const ctx = { magpie, ledger: l, bin: "" };
  const engine = new SqlEngine();
  const sql = (q) => withLang("en", () => runSql({ sql: q }, ctx, engine));

  // Rows and entries: the copy is built from the rolled-up table, before a view puts any day back as rows.
  const from = l.date(-25, NOW);
  const to = l.date(-12, NOW);
  const inRange = `day BETWEEN '${from}' AND '${to}'`;
  out.range = await sql(
    `SELECT sum(n), sum(rolled), sum(n) FILTER (WHERE failed), round(sum(cost), 2), round(sum(ttft) FILTER (WHERE answered) * 1.0 / sum(ttft_n) FILTER (WHERE answered)) FROM requests WHERE ${inRange}`,
  );
  out.byHour = await sql(`SELECT hour, sum(n) FROM requests WHERE ${inRange} GROUP BY hour ORDER BY hour`);
  out.all = await sql("SELECT sum(n), count(*) FROM usage");
  out.rowCount = l.status().rows;
  out.items = l.rows.n;
  out.views = await withLang("en", () => executeReadTool("query_usage", { period: `${from}..${to}` }, ctx));
  out.viewsByHour = await withLang("en", () =>
    executeReadTool("pivot_usage", { row: "hourOfDay", metric: "calls", period: `${from}..${to}` }, ctx),
  );
  out.from = from;
  out.hours = await sql(
    "SELECT DISTINCT day, hour, hour_start FROM usage WHERE hour IN (1, 2, 3, 4) ORDER BY day, hour",
  );
  out.describe = await runSql({ describe: true }, ctx, engine);

  // Read-only: what the guard refuses, then what the copy refuses on its own.
  const refused = [
    "ATTACH DATABASE ':memory:' AS other",
    "SELECT 1; ATTACH DATABASE ':memory:' AS other",
    "DETACH other",
    "PRAGMA query_only = 0",
    "SELECT * FROM pragma_table_info('items')",
    "VACUUM",
    "VACUUM INTO '/tmp/insights-sql-test.db'",
    "SELECT load_extension('/tmp/insights-sql-test')",
    "SELECT readfile('/etc/hosts')",
    "SELECT writefile('/tmp/insights-sql-test', 'x')",
    "WITH x AS (SELECT 1) DELETE FROM items",
    "WITH x AS (SELECT 1) INSERT INTO items (n) SELECT 1",
    "DELETE FROM items",
    "UPDATE items SET n = 0",
    "CREATE TABLE z (a)",
    "DROP VIEW requests",
    "SELECT 1; DROP TABLE items",
    "SELECT 'a' /* not closed",
  ];
  out.refused = {};
  for (const q of refused) out.refused[q] = await sql(q);
  out.bypassed = {};
  for (const q of [
    "WITH x AS (SELECT 1) DELETE FROM items",
    "UPDATE items SET n = 0",
    "ATTACH DATABASE ':memory:' AS other",
    "PRAGMA query_only = 0",
    "VACUUM",
    "SELECT load_extension('/tmp/insights-sql-test')",
    "SELECT readfile('/etc/hosts')",
    "SELECT * FROM pragma_query_only",
    "SELECT count(*) FROM pragma_database_list",
  ])
    out.bypassed[q] = await raw(engine, ctx, q);
  out.allAfter = await sql("SELECT sum(n), count(*) FROM usage");

  // At most 200 rows, and how many there were; within the tool's answer size once fitted.
  out.capped = await sql("SELECT t, n FROM usage ORDER BY t");
  out.fitted = await executeReadTool("query_sql", { sql: "SELECT t, n, model, day FROM usage ORDER BY t" }, ctx);
  out.fittedChars = JSON.stringify(out.fitted).length;
  // The tool's engine built its copy after the views, which may have put a rolled-up day back as rows (their windows
  // end at the real clock, not the ledger's), so its count of items is read from that copy.
  out.fittedTotal = await executeReadTool("query_sql", { sql: "SELECT count(*) FROM usage" }, ctx);

  // A query past its time stops its process, and the next query builds the copy again.
  const slow = new SqlEngine({ timeoutMs: 1500 });
  await runSql({ sql: "SELECT 1" }, ctx, slow);
  const slowPid = slow.pid;
  const start = performance.now();
  out.timeout = await withLang("en", () =>
    runSql(
      { sql: "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c" },
      ctx,
      slow,
    ),
  );
  out.timeoutMs = performance.now() - start;
  await sleep(200);
  out.timeoutPid = slow.pid;
  out.timeoutProcessAlive = alive(slowPid);
  out.afterTimeout = await runSql({ sql: "SELECT sum(n) FROM requests" }, ctx, slow);
  out.afterTimeoutBuilds = slow.builds;
  slow.close();

  // Built on the first query, reused, built again once the ledger changed, ended when idle.
  const lazy = new SqlEngine({ idleMs: 600, freshMs: 0 });
  const steps = [];
  const step = (name) => steps.push([name, lazy.builds, lazy.pid !== null]);
  step("new");
  await runSql({ describe: true }, ctx, lazy);
  step("describe");
  await runSql({ sql: "SELECT 1" }, ctx, lazy);
  step("first query");
  await runSql({ sql: "SELECT 2" }, ctx, lazy);
  step("same version");
  const lazyPid = lazy.pid;
  l.merge([req(NOW - HOUR, { route_id: 990001, model: "model-new" })]);
  out.merged = await runSql({ sql: "SELECT sum(n) FROM requests WHERE model = 'model-new'" }, ctx, lazy);
  step("changed");
  await sleep(1200);
  step("idle");
  out.lazyProcessAlive = alive(lazyPid);
  await runSql({ sql: "SELECT 3" }, ctx, lazy);
  step("after idle");
  lazy.close();
  const fresh = new SqlEngine({ freshMs: 60000 });
  await runSql({ sql: "SELECT 1" }, ctx, fresh);
  l.merge([req(NOW - HOUR, { route_id: 990002 })]);
  await runSql({ sql: "SELECT 1" }, ctx, fresh);
  out.freshBuilds = fresh.builds;
  fresh.close();
  out.steps = steps;
  engine.close();

  // Accounts and gateway keys by the ids and names the other tools give.
  const now = Date.now();
  const named = ledgerOf([
    req(now - 3 * HOUR, { providerAccount: "ann@mail.test", callerKeyId: "k-ann", callerKeyName: "ann's key" }),
    req(now - 2 * HOUR, { provider: "codex", providerName: "ChatGPT", providerAccount: "cat@mail.test" }),
    req(now - HOUR, { providerAccount: "", provider: "anthropic", providerKeyId: "fp1", callerKeyId: "" }),
  ]);
  const namedCtx = { magpie: stubMagpie({ accounts: async () => ({ data: ACCOUNTS }) }), ledger: named, bin: "" };
  const own = new SqlEngine();
  out.accounts = await runSql(
    { sql: "SELECT account, account_name FROM requests GROUP BY account ORDER BY account" },
    namedCtx,
    own,
  );
  out.keys = await runSql({ sql: "SELECT key, key_name FROM requests GROUP BY key ORDER BY key" }, namedCtx, own);
  own.close();
  const pivot = (row) =>
    withLang("en", () => executeReadTool("pivot_usage", { row, metric: "calls", period: "24h" }, namedCtx));
  out.pivotAccounts = await pivot("account");
  out.pivotKeys = await pivot("callerKey");
  return out;
}

/** The copy built from a ledger the size of the budget test's, timed against the ledger's own restore. */
async function budget() {
  const { l, restoreMs } = await restored(1_100_000, 365, { offset: 0, shift: 0 });
  Bun.gc(true);
  const rss = process.memoryUsage().rss;
  const engine = new SqlEngine();
  const ctx = { magpie: stubMagpie(), ledger: l, bin: "" };
  const names = await currentNames(ctx.magpie);
  const timed = async (q) => {
    const start = performance.now();
    const res = await runSql({ sql: q }, ctx, engine);
    return { ms: performance.now() - start, res };
  };
  let start = performance.now();
  const first = await engine.query(l, names, "SELECT sum(n) FROM usage", 1);
  const buildMs = performance.now() - start;
  Bun.gc(true);
  const queries = [];
  for (const q of [
    "SELECT day, sum(n), sum(cost) FROM requests WHERE day >= date('now', '-30 days') GROUP BY day",
    "SELECT model, sum(n), sum(cost) FROM requests GROUP BY model ORDER BY 3 DESC LIMIT 10",
    "SELECT account_name, sum(ttft) * 1.0 / sum(ttft_n) FROM requests WHERE answered AND weekday <= 5 AND context > 100000 GROUP BY account",
  ])
    queries.push(Math.round((await timed(q)).ms));
  start = performance.now();
  await engine.query(l, names, "SELECT 1", 1);
  const reuseMs = performance.now() - start;
  engine.close();
  return {
    restoreMs,
    buildMs,
    reuseMs,
    rows: first.rows[0][0],
    rowCount: l.status().rows,
    items: l.rows.n,
    serverRssMB: (process.memoryUsage().rss - rss) / 2 ** 20,
    build: first.build,
    queries,
  };
}

const result = part === "budget" ? await budget() : await main();
console.log(JSON.stringify(result));
process.exit(0);
