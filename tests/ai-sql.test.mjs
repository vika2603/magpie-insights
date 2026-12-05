// query_sql without SQLite: the statements its guard lets through, the tables it builds from rows and rollup entries,
// its wiring and what it says on a runtime without Bun. tests/ai-sql-runtime.test.mjs runs it on Bun's SQLite.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import { after, before, test } from "node:test";
import { buildSystemPrompt } from "../src/server/ai/prompt.ts";
import { withLang } from "../src/server/lang.ts";
import { Ledger } from "../src/server/ledger.ts";
import { checkSql } from "../src/server/sql/guard.ts";
import { ITEM_COLUMNS } from "../src/server/sql/schema.ts";
import { snapshot } from "../src/server/sql/snapshot.ts";
import { describeToolCall, executeReadTool, getToolSchemas, TOOL_LABELS } from "../src/server/tools/index.ts";
import { ledgerOf, req, stubMagpie } from "./fixtures.mjs";
import { writeSyntheticStore } from "./synthetic.mjs";

const DAY = 86400000;
const NOW = Math.floor(Date.now() / DAY) * DAY - 1;
let root = "";
let ledger = null;

before(async () => {
  root = await fs.mkdtemp(`${os.tmpdir()}/sql-test-`);
  await writeSyntheticStore(root, { rows: 12000, days: 30, now: NOW, clock: { offset: -420, shift: 0 }, seed: 11 });
  ledger = new Ledger({ dir: root, source: "local", now: () => NOW, page: async () => ({ rows: [] }) });
  await ledger.restore();
  ledger.ready = true;
});

after(() => fs.rm(root, { recursive: true, force: true }));

test("the guard lets through one SELECT or WITH, and refuses other statements and what reaches outside the copy", () => {
  for (const sql of [
    "SELECT 1",
    "  -- a note\n  with x AS (SELECT 1) select * from x;  ",
    "SELECT 'a; ATTACH' AS \"semi;colon\" /* VACUUM; */ -- PRAGMA",
    "SELECT [select], `x` FROM usage; -- the end",
    "SELECT replace(model, '-', '') FROM requests",
  ])
    assert.ok("sql" in checkSql(sql), sql);
  assert.equal(checkSql("SELECT 1; -- done").sql, "SELECT 1");
  const refused = {
    "": "empty",
    " -- only a note": "empty",
    "ATTACH DATABASE 'x.db' AS x": "not-select",
    "PRAGMA query_only = 0": "not-select",
    VACUUM: "not-select",
    "DELETE FROM items": "not-select",
    "VALUES (1)": "not-select",
    "SELECT 1; SELECT 2": "several",
    "SELECT 1; 'x'": "several",
    "SELECT 1;; DROP TABLE items": "several",
    "SELECT 'open": "unterminated",
    'SELECT "open': "unterminated",
    "SELECT 1 /* open": "unterminated",
  };
  for (const [sql, reason] of Object.entries(refused)) assert.equal(checkSql(sql).reason, reason, sql);
  for (const [sql, word] of [
    ["WITH a AS (SELECT 1) SELECT * FROM a, pragma_table_info('items')", "pragma_table_info"],
    ['SELECT * FROM "pragma_database_list"', "pragma_database_list"],
    ["SELECT load_extension('x')", "load_extension"],
    ["SELECT readfile('/etc/hosts')", "readfile"],
    ["SELECT writefile('/tmp/x', 'y')", "writefile"],
    ["SELECT edit('x')", "edit"],
    ["SELECT fts3_tokenizer('x')", "fts3_tokenizer"],
    ["SELECT * FROM sqlite_dbpage", "sqlite_dbpage"],
    ["SELECT 1 FROM (SELECT 1) WHERE 1 IN (SELECT 1) AND 'x' = 'x' AND VACUUM", "vacuum"],
  ])
    assert.deepEqual(checkSql(sql), { reason: "forbidden", word }, sql);
});

/** Sums of `items` columns over the items `keep` picks, by column name. */
function sums(snap, keep) {
  const at = (name) => snap.items[ITEM_COLUMNS.indexOf(name)];
  const out = { n: 0, items: 0, rolled: 0, cost: 0, ttft: 0, ttftN: 0 };
  for (let i = 0; i < snap.n; i++) {
    if (!keep(i, at)) continue;
    out.items++;
    out.n += at("n")[i];
    out.rolled += at("rolled")[i];
    out.cost += at("cost")[i];
    // Latency counts answered requests only: neither failed (4) nor canceled (16).
    if ((at("flags")[i] & 20) === 0) {
      out.ttft += at("ttft")[i];
      out.ttftN += at("ttft_n")[i];
    }
  }
  return out;
}

test("an item stands for n requests: over days with rolled-up entries the sum of n is the views' request count", async () => {
  const tb = ledger.rowsFor([]);
  const snap = snapshot(tb, null);
  assert.equal(snap.n, tb.n);
  assert.ok(tb.rollups.live > 0, "the older days are rolled up");
  const all = sums(snap, () => true);
  assert.equal(all.n, ledger.status().rows, "every item's n adds up to every row");
  const from = ledger.date(-20, NOW);
  const to = ledger.date(-9, NOW);
  const days = snap.texts[ITEM_COLUMNS.indexOf("day")];
  // Requests: neither a probe (1), a local rejection (2) nor a try handed on (8).
  const inRange = sums(snap, (i, at) => {
    const day = days[at("day")[i]];
    return day >= from && day <= to && (at("flags")[i] & 11) === 0;
  });
  assert.ok(inRange.rolled > 0 && inRange.n > inRange.items, "the range holds entries of several requests");
  const views = await withLang("en", () =>
    executeReadTool("query_usage", { period: `${from}..${to}` }, { magpie: stubMagpie(), ledger, bin: "" }),
  );
  assert.equal(inRange.n, views.kpi.requests);
  assert.equal(Math.round(inRange.cost * 100) / 100, views.kpi.costUsd);
  assert.equal(
    Math.round(inRange.ttft / inRange.ttftN),
    views.kpi.avgTtftMs,
    "sum(ttft) / sum(ttft_n) is the views' average",
  );
});

test("an entry's columns hold its rows' sums, their counts and the largest value; a row's its own", () => {
  const l = ledgerOf([req(Date.now() - 60000, { ms: 3000, ttft_ms: 0, in: 7, cache_read: 0, cache_write: 0 })]);
  const one = snapshot(l.rowsFor([]), null);
  const col = (snap, name) => snap.items[ITEM_COLUMNS.indexOf(name)][0];
  assert.deepEqual(
    ["n", "rolled", "ms", "ms_n", "ttft_n", "context_n", "max_ms", "max_context"].map((c) => col(one, c)),
    [1, 0, 3000, 1, 0, 1, 3000, 7],
  );
  const tb = ledger.rowsFor([]);
  const snap = snapshot(tb, null);
  const at = (name) => snap.items[ITEM_COLUMNS.indexOf(name)];
  let checked = 0;
  for (let i = 0; i < tb.n && checked < 50; i++) {
    const e = tb.entry[i];
    if (e === 0 || tb.rollups.count.a[e] < 3) continue;
    checked++;
    assert.equal(at("n")[i], tb.rollups.count.a[e]);
    assert.equal(at("ms")[i], tb.ms[i], "the entry's sum of durations");
    assert.equal(at("ms_n")[i], tb.rollups.msN.a[e]);
    assert.equal(at("max_ms")[i], tb.rollups.maxMs.a[e]);
    assert.ok(at("max_ms")[i] <= at("ms")[i]);
  }
  assert.equal(checked, 50);
});

test("query_sql is a read tool in plain words, with its rules in the prompt, and says what it needs on a runtime without Bun", async () => {
  for (const canWrite of [true, false])
    assert.ok(getToolSchemas(canWrite).some((s) => s.function.name === "query_sql"));
  const description = getToolSchemas(false).find((s) => s.function.name === "query_sql").function.description;
  assert.match(description, /count requests with sum\(n\), never count\(\*\)/);
  assert.match(
    description,
    /input, output, cache_read, cache_write, reasoning, context, cost, ms, ttft and queued are sums/,
  );
  assert.match(description, /callerKey is key/);
  assert.ok(description.length < 3200, `the description takes ${description.length} characters with every request`);
  withLang("en", () => {
    assert.equal(
      describeToolCall("query_sql", { sql: "SELECT 1" }, TOOL_LABELS.query_sql),
      "Query the ledger with SQL",
    );
    assert.equal(
      describeToolCall("query_sql", { describe: true }, TOOL_LABELS.query_sql),
      "Read the ledger's SQL tables",
    );
  });
  const prompt = withLang("en", () => buildSystemPrompt(false, ""));
  assert.match(prompt, /query_sql runs read-only SQL .* Count requests with sum\(n\)/);
  const ctx = { magpie: stubMagpie(), ledger, bin: "" };
  const res = await withLang("en", () => executeReadTool("query_sql", { sql: "SELECT sum(n) FROM requests" }, ctx));
  assert.match(res.error, /needs the Bun runtime/);
  const refused = await withLang("en", () => executeReadTool("query_sql", { sql: "PRAGMA query_only = 0" }, ctx));
  assert.match(refused.error, /Only a SELECT/);
});

test("describe gives the tables, the clock and the data's span without building the copy", async () => {
  const res = await executeReadTool("query_sql", { describe: true }, { magpie: stubMagpie(), ledger, bin: "" });
  assert.match(
    res.tables.items,
    /flags \(bits: 1 probe, 2 rejected, 4 failed, 8 handed on, 16 canceled, 32 unpriced\)/,
  );
  assert.match(res.tables.accounts, /provider\/user/);
  assert.deepEqual(res.timeZone, { zone: null, utcOffsetNow: "-07:00", dayStartsAt: "00:00" });
  assert.equal(res.today, ledger.date(0, Date.now()));
  assert.equal(res.data.items, ledger.rows.n);
  assert.equal(res.data.requestRows, ledger.status().rows);
});
