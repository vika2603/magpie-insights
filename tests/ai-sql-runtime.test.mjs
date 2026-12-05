// query_sql on the Bun that magpie's plugin host runs the service with, whose bun:sqlite it needs: counts over rows and
// rolled-up entries as the views give them, the copy's read-only defences, the row cap, a query stopped at its time
// limit, the copy built lazily and freed when idle, and its build on a ledger the size of the budget test's. The Bun is
// found as in runtime.test.mjs; skipped where there is none. tests/sql-harness.mjs does the work under Bun.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const HARNESS = fileURLToPath(new URL("./sql-harness.mjs", import.meta.url));

/**
 * The copy of a ledger of the budget test's size (1.1 million rows over 365 days) may take this many times the
 * ledger's own restore from its saved copy, in the same process: the snapshot, its transfer to the SQL process, the
 * inserts and the first query. About 1.9 times what an Apple M5 Max measured under magpie's Bun 1.4.5 (330 to 340 ms
 * of 1,040 to 1,080). With BUDGET_REPORT_ONLY=1 it is reported, not asserted, as in budget.test.mjs.
 */
const BUILD_BUDGET = 0.6;
/** The largest a ledger copy of that size may take in SQLite's pages, MiB (27 measured). */
const COPY_BUDGET_MB = 40;
const REPORT_ONLY = process.env.BUDGET_REPORT_ONLY === "1";

/** The newest Bun that magpie keeps in its cache, or "" when there is none. */
function magpieBun() {
  const root = path.join(os.homedir(), ".cache", "magpie", "bun");
  if (!fs.existsSync(root)) return "";
  const versions = fs.readdirSync(root).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  for (const v of versions) {
    const bin = path.join(root, v, "magpie-bun");
    if (fs.existsSync(bin)) return bin;
  }
  return "";
}

function bunOnPath() {
  const name = process.platform === "win32" ? "bun.exe" : "bun";
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (dir && fs.existsSync(path.join(dir, name))) return path.join(dir, name);
  }
  return "";
}

const BUN = process.env.BUN || magpieBun() || bunOnPath();
const skip = BUN ? false : "no Bun: set BUN, or let magpie download its Bun to ~/.cache/magpie/bun";

/** What the harness saw running `part` under Bun. */
async function harness(t, part) {
  assert.ok(fs.existsSync(BUN), `no Bun at ${BUN}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insights-sql-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const child = spawn(BUN, [HARNESS, part, path.join(dir, "store")], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => child.kill("SIGKILL"));
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c) => {
    stdout += c;
  });
  child.stderr.on("data", (c) => {
    stderr += c;
  });
  const code = await new Promise((r) => child.on("exit", r));
  assert.equal(code, 0, stderr);
  return JSON.parse(stdout.trim().split("\n").pop());
}

let main = null;
const mainOnce = (t) => (main ??= harness(t, "main"));

test("over days with rolled-up entries, sums over n give the views' requests, failures, cost, mean TTFT and hours", {
  skip,
}, async (t) => {
  const got = await mainOnce(t);
  const [requests, rolled, failed, cost, ttft] = got.range.rows[0];
  assert.ok(rolled > 0, "the range holds rolled-up entries");
  const kpi = got.views.kpi;
  assert.deepEqual([requests, failed, cost, ttft], [kpi.requests, kpi.failedRequests, kpi.costUsd, kpi.avgTtftMs]);
  assert.deepEqual(
    got.byHour.rows,
    got.viewsByHour.rows.map((r) => [Number(r.id), r.requests]).sort((a, b) => a[0] - b[0]),
    "local hours as the views bucket them",
  );
  assert.deepEqual(got.all.rows[0], [got.rowCount, got.items], "every item's n adds up to every row");
  // magpie's days start at 03:00 here: an hour before that is of the date before, and its hour on the next date.
  assert.ok(got.hours.rows.some(([, hour]) => hour < 3));
  for (const [day, hour, start] of got.hours.rows) {
    const date = hour < 3 ? new Date(Date.parse(`${day}T00:00:00Z`) + 86400000).toISOString().slice(0, 10) : day;
    assert.equal(start, `${date}T0${hour}:00`);
  }
  assert.equal(got.describe.timeZone.dayStartsAt, "03:00");
});

test("every way to write, attach, run a pragma, vacuum or reach files is refused, by the guard and by the copy itself", {
  skip,
}, async (t) => {
  const got = await mainOnce(t);
  for (const [sql, res] of Object.entries(got.refused)) assert.ok(res.error, `${sql} was run: ${JSON.stringify(res)}`);
  assert.match(got.refused["PRAGMA query_only = 0"].error, /Only a SELECT/);
  assert.match(got.refused["SELECT * FROM pragma_table_info('items')"].error, /pragma_table_info cannot be used/);
  assert.match(got.refused["SELECT 1; DROP TABLE items"].error, /one statement/);
  // Past the guard, SQLite itself refuses: a statement is prepared only as a subquery, which can be nothing but a
  // SELECT, so even a pragma that takes effect while it is prepared never is; the copy stays query_only, nothing
  // attached.
  const b = got.bypassed;
  for (const sql of [
    "WITH x AS (SELECT 1) DELETE FROM items",
    "UPDATE items SET n = 0",
    "ATTACH DATABASE ':memory:' AS other",
    "PRAGMA query_only = 0",
    "VACUUM",
  ])
    assert.match(b[sql].error, /^sqlite: (.*syntax error|no such table: VACUUM)/, sql);
  // A SQLite built without extension loading has no load_extension function; Bun's own build on Linux has it and
  // refuses the call. Either way nothing is loaded.
  assert.match(
    b["SELECT load_extension('/tmp/insights-sql-test')"].error,
    /no such function: load_extension|not authorized/,
  );
  assert.match(b["SELECT readfile('/etc/hosts')"].error, /no such function: readfile/);
  assert.deepEqual(b["SELECT * FROM pragma_query_only"].rows, [[1]]);
  assert.deepEqual(b["SELECT count(*) FROM pragma_database_list"].rows, [[1]], "only main is open");
  assert.deepEqual(got.allAfter.rows, got.all.rows, "the copy is unchanged");
  assert.ok(!fs.existsSync("/tmp/insights-sql-test.db") && !fs.existsSync("/tmp/insights-sql-test"));
});

test("an answer holds at most 200 rows, says how many there were, and fits the tool's answer size", {
  skip,
}, async (t) => {
  const got = await mainOnce(t);
  assert.equal(got.capped.rows.length, 200);
  assert.equal(got.capped.rowCount, got.items);
  assert.match(got.capped.note, new RegExp(`first 200 of ${got.items} rows`));
  assert.ok(got.fittedChars <= 12_000, `${got.fittedChars} characters`);
  assert.equal(got.fitted.rowCount, got.fittedTotal.rows[0][0]);
});

test("a query past its time limit has its process killed, and the next query builds the copy again", {
  skip,
}, async (t) => {
  const got = await mainOnce(t);
  assert.match(got.timeout.error, /ran longer than 5 s and was stopped/);
  assert.ok(got.timeoutMs >= 1500 && got.timeoutMs < 4000, `stopped after ${got.timeoutMs} ms`);
  assert.equal(got.timeoutPid, null);
  assert.equal(got.timeoutProcessAlive, false, "the SQL process is gone, not left running the query");
  assert.ok(got.afterTimeout.rows[0][0] > 0);
  assert.equal(got.afterTimeoutBuilds, 2);
});

test("the copy is built on the first query, kept while the ledger is unchanged or fresh, and freed when idle", {
  skip,
}, async (t) => {
  const got = await mainOnce(t);
  assert.deepEqual(got.steps, [
    ["new", 0, false],
    ["describe", 0, false],
    ["first query", 1, true],
    ["same version", 1, true],
    ["changed", 2, true],
    ["idle", 2, false],
    ["after idle", 3, true],
  ]);
  assert.deepEqual(got.merged.rows, [[1]], "a rebuilt copy has the rows merged since");
  assert.equal(got.lazyProcessAlive, false, "an idle copy's process has ended");
  assert.equal(got.freshBuilds, 1, "a copy younger than freshMs is kept although the ledger changed");
});

test("accounts and gateway keys have the ids and names the other tools give them", { skip }, async (t) => {
  const got = await mainOnce(t);
  const byId = (rows) => Object.fromEntries(rows.map((r) => [r.id, r.name]));
  assert.deepEqual(Object.fromEntries(got.accounts.rows), byId(got.pivotAccounts.rows));
  assert.deepEqual(Object.fromEntries(got.keys.rows), byId(got.pivotKeys.rows));
  assert.equal(Object.fromEntries(got.accounts.rows)["claude/ann@mail.test"], "work (claude/work)");
});

test("the copy of a ledger the size of the budget test's builds within its budget", {
  skip,
  timeout: 120000,
}, async (t) => {
  const got = await harness(t, "budget");
  const budget = BUILD_BUDGET * got.restoreMs;
  const copyMB = got.build.bytes / 2 ** 20;
  t.diagnostic(
    `restore ${Math.round(got.restoreMs)} ms; ${got.items} items for ${got.rowCount} rows; copy built and first query ` +
      `${Math.round(got.buildMs)} ms of ${Math.round(budget)} (SQLite ${Math.round(got.build.ms)} ms), ` +
      `${copyMB.toFixed(1)} MiB of ${COPY_BUDGET_MB}; SQL process ${(got.build.rss / 2 ** 20).toFixed(1)} MiB; ` +
      `queries ${got.queries.join(", ")} ms; a reused copy ${Math.round(got.reuseMs)} ms`,
  );
  assert.equal(got.rows, got.rowCount);
  assert.ok(copyMB <= COPY_BUDGET_MB, `the copy takes ${copyMB.toFixed(1)} MiB`);
  const ok = got.buildMs <= budget;
  const message = `the copy took ${Math.round(got.buildMs)} ms, budget ${Math.round(budget)}`;
  if (!REPORT_ONLY) assert.ok(ok, message);
  else if (!ok) t.diagnostic(`over budget, reported only: ${message}`);
});
