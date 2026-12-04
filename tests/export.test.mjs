// The `export` operation: a view's full table as CSV, every row for its filters, in a fetch answer or
// in the page document a navigation loads.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AiStore } from "../src/server/ai/index.ts";
import { withLang } from "../src/server/lang.ts";
import { createOps } from "../src/server/ops.ts";
import { OTHER } from "../src/server/stats.ts";
import { HOUR, ledgerOf, req, stubMagpie } from "./fixtures.mjs";

const opsOf = (rows) =>
  createOps({
    magpie: stubMagpie(),
    ledger: ledgerOf(rows),
    source: "",
    aiModel: "",
    magpieBin: "",
    aiStore: new AiStore(20),
    configStore: null,
    onUrlChanged: null,
  });

const lines = (text) => text.split("\n");

test("a pivot is copied whole: every row past the page's ceiling, and no row merged into Other", async () => {
  const now = Date.now() - HOUR;
  const rows = Array.from({ length: 1005 }, (_, i) => req(now + i, { model: `m${String(i).padStart(4, "0")}` }));
  const ops = opsOf(rows);
  const query = "view=analysis&period=7d&rows=model&cols=none";
  const shown = (await ops.table.view({ q: new URLSearchParams(`${query}&all=1`) })).body.data;
  // Rows past the page's 200 KB merge into Other as well, and the page is told how many.
  assert.equal(shown.rows.length - 1 + shown.rowsCut, 1000, "the page lists 1000 rows and Other");
  assert.ok(shown.rowsCut > 0, "the page's data outgrows its size limit, so the copy is the only whole list");
  assert.equal(shown.rows.at(-1).id, OTHER);

  const out = (await withLang("en", () => ops.table.export({ q: new URLSearchParams(query) }))).body;
  assert.equal(out.rows, 1005);
  const csv = lines(out.text);
  assert.equal(csv.length, 1006);
  assert.match(csv[0], /^Model,Estimated cost,Change \(%\),Requests,/);
  assert.ok(csv.some((l) => l.startsWith("m1004,")));
  assert.ok(!csv.some((l) => l.startsWith("Other,")));
});

test("records and sessions are copied whole, with full time stamps, in fetch answers and in a navigation's page", async () => {
  const now = Date.now() - 2 * HOUR;
  const rows = Array.from({ length: 120 }, (_, i) =>
    req(now + i * 1000, {
      session: `s${i % 35}`,
      callerKeyName: i === 0 ? "=HYPERLINK(1)" : "K1",
    }),
  );
  const ops = opsOf(rows);

  const shown = (await ops.table.view({ q: new URLSearchParams("view=requests&period=7d&mode=records") })).body.data;
  assert.equal(shown.records.length, 50);
  const records = (await ops.table.export({ q: new URLSearchParams("view=requests&period=7d&mode=records") })).body;
  assert.equal(records.rows, 120);
  const csv = lines(records.text);
  assert.match(csv[1], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2},200,/);
  assert.ok(
    csv.some((l) => l.includes(",'=HYPERLINK(1),")),
    "a name like a formula is not kept as text",
  );

  const sessions = (await ops.table.export({ q: new URLSearchParams("view=requests&period=7d&mode=sessions") })).body;
  assert.equal(sessions.rows, 35);

  const { body: page, status } = await ops.pageState(
    new URLSearchParams("view=requests&period=7d&mode=records&export=csv"),
    "tok",
  );
  assert.equal(status, 200);
  assert.equal(page.data.records.length, 50);
  assert.equal(page.exported.rows, 120);
  assert.equal(page.exported.text, records.text);
  assert.equal(
    (await ops.pageState(new URLSearchParams("view=requests&period=7d&mode=records"), "tok")).body.exported,
    undefined,
  );

  const refused = await ops.table.export({ q: new URLSearchParams("view=ai") });
  assert.equal(refused.status, 400);
});

test("a request magpie knew no price for is marked so, and its copy leaves the cost empty where a priced one has its figure", async () => {
  const now = Date.now() - HOUR;
  const ops = opsOf([req(now, { model: "m1", cost: 0.5 }), req(now + 1000, { model: "m2", priced: false, cost: 0 })]);
  const q = "view=requests&period=7d&mode=records&sort=recent";
  const shown = (await ops.table.view({ q: new URLSearchParams(q) })).body.data.records;
  const byModel = Object.fromEntries(shown.map((r) => [r.model, r]));
  assert.equal(byModel.m2.unpriced, true);
  assert.equal("unpriced" in byModel.m1, false, "absent when priced");

  const csv = lines((await withLang("en", () => ops.table.export({ q: new URLSearchParams(q) }))).body.text);
  const col = csv[0].split(",").indexOf("Cost");
  const costOf = (model) => csv.find((l) => l.split(",")[3] === model).split(",")[col];
  assert.deepEqual([costOf("m1"), costOf("m2")], ["0.5", ""]);
});
