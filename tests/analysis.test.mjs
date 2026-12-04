import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { AiStore } from "../src/server/ai/index.ts";
import { build } from "../src/server/build.ts";
import { createOps } from "../src/server/ops.ts";
import { OTHER } from "../src/server/stats.ts";
import { executeReadTool, summarizeToolResult } from "../src/server/tools/index.ts";
import { setLangSource } from "../src/shared/i18n.ts";
import { tableCsv } from "../src/shared/tableExport.ts";
import { DAY, HOUR, ledgerOf, req, stubMagpie } from "./fixtures.mjs";

const pivotOf = async (rows, query) =>
  (await build(stubMagpie(), ledgerOf(rows), "analysis", new URLSearchParams(query))).data;

test("analysis: show all lists every row instead of merging the rest into Other", async () => {
  const now = Date.now() - HOUR;
  const rows = Array.from({ length: 45 }, (_, i) => req(now + i, { model: `m${String(i).padStart(2, "0")}` }));
  const top = await pivotOf(rows, "period=7d&rows=model&cols=none");
  assert.equal(top.rows.length, 41);
  assert.equal(top.rows.at(-1).id, OTHER);
  const all = await pivotOf(rows, "period=7d&rows=model&cols=none&all=1");
  assert.equal(all.all, true);
  assert.equal(all.rows.length, 45);
  assert.ok(!all.rows.some((r) => r.id === OTHER));
});

test("analysis: hour columns over many hours switch to dates unless all are asked for", async () => {
  const now = Date.now();
  const rows = Array.from({ length: 70 }, (_, i) => req(now - i * HOUR - 60000));
  const coarse = await pivotOf(rows, "period=7d&rows=callerKey&cols=hour");
  assert.equal(coarse.colDim, "day");
  assert.equal(coarse.colFrom, "hour");
  assert.ok(coarse.columns.length <= 4);
  const fine = await pivotOf(rows, "period=7d&rows=callerKey&cols=hour&all=1");
  assert.equal(fine.colDim, "hour");
  assert.equal(fine.colFrom, "");
  assert.equal(fine.columns.length, 70);
});

test("analysis: show all coarsens time columns past 100 instead of listing every hour", async () => {
  const now = Date.now();
  const rows = Array.from({ length: 150 }, (_, i) => req(now - i * HOUR - 60000));
  const d = await pivotOf(rows, "period=30d&rows=callerKey&cols=hour&all=1");
  assert.equal(d.colDim, "day");
  assert.equal(d.colFrom, "hour");
  assert.ok(d.columns.length <= 8);
});

test("analysis: a sort orders every row before the top 40 are picked, and Other stays last", async () => {
  const now = Date.now() - HOUR;
  // m00..m44 by falling cost; only m44, the cheapest, was used by key k2.
  const rows = Array.from({ length: 45 }, (_, i) =>
    req(now + i, { model: `m${String(i).padStart(2, "0")}`, cost: 100 - i }),
  );
  rows.push(req(now + 50, { model: "m44", callerKeyId: "k2", callerKeyName: "K2", cost: 1 }));
  rows.push(req(now - 8 * DAY, { model: "m00", cost: 200 }));
  const ids = (d) => d.rows.map((r) => r.id);

  const byRank = await pivotOf(rows, "period=7d&rows=model&cols=callerKey");
  assert.equal(byRank.sort, "");
  assert.ok(!ids(byRank).includes("m44"));

  const byCol = await pivotOf(rows, "period=7d&rows=model&cols=callerKey&sort=-col:k2");
  assert.equal(byCol.sort, "-col:k2");
  assert.equal(ids(byCol)[0], "m44");
  assert.equal(ids(byCol).at(-1), OTHER);
  assert.equal(byCol.rows.length, 41);

  const cheapest = await pivotOf(rows, "period=7d&rows=model&cols=none&sort=total");
  assert.deepEqual(ids(cheapest).slice(0, 2), ["m44", "m43"]);
  assert.equal(ids(cheapest).at(-1), OTHER);

  const byName = await pivotOf(rows, "period=7d&rows=model&cols=none&sort=-name");
  assert.equal(ids(byName)[0], "m44");

  // m00 cost 200 the week before and 100 now; every other model is new, so it falls the most.
  const fall = await pivotOf(rows, "period=7d&rows=model&cols=none&sort=delta");
  assert.equal(ids(fall)[0], "m00");
  const rise = await pivotOf(rows, "period=7d&rows=model&cols=none&sort=-delta");
  assert.equal(ids(rise)[0], "m01");

  const share = await pivotOf(rows, "period=7d&rows=model&cols=callerKey&sort=-pct:k2");
  assert.equal(ids(share)[0], "m44");
  const bogus = await pivotOf(rows, "period=7d&rows=model&cols=none&sort=nope");
  assert.equal(bogus.sort, "");
  assert.deepEqual(ids(bogus), ids(byRank));
});

test("analysis: a cell carries the metric and what its tooltip shows, not every statistic", async () => {
  const now = Date.now() - HOUR;
  const d = await pivotOf([req(now, { cost: 1 / 3 })], "period=7d&rows=callerKey&cols=model&metric=avgMs");
  const cell = d.rows[0].cells.m1;
  assert.deepEqual(Object.keys(cell).sort(), [
    "avgMs",
    "avgTtft",
    "calls",
    "cost",
    "errors",
    "hitRate",
    "rejected",
    "tokens",
  ]);
  assert.equal(cell.cost, 0.333333);
  assert.equal(cell.avgMs, 2000);
});

test("analysis: each cell counts its tries without a known price, as do the row, column and grand totals", async () => {
  const now = Date.now() - HOUR;
  const d = await pivotOf(
    [
      req(now, { model: "m1", cost: 2 }),
      req(now + 1, { model: "m2", priced: false, cost: 0 }),
      req(now + 2, { model: "m2", priced: false, cost: 0 }),
      req(now + 3, { model: "m2", callerKeyId: "k2", priced: false, cost: 0 }),
    ],
    "period=7d&rows=callerKey&cols=model",
  );
  const k1 = d.rows.find((r) => r.id === "k1");
  assert.equal(k1.cells.m2.unpriced, 2);
  assert.equal(k1.cells.m1.unpriced, undefined, "absent when none");
  assert.equal(k1.stat.unpriced, 2);
  assert.equal(d.rows.find((r) => r.id === "k2").cells.m2.unpriced, 1);
  assert.equal(d.columns.find((c) => c.id === "m2").stat.unpriced, 3);
  assert.equal(d.total.unpriced, 3);
});

test("analysis: date columns over many days switch to weeks", async () => {
  const rows = Array.from({ length: 70 }, (_, i) => req(Date.now() - i * DAY - HOUR));
  const d = await pivotOf(rows, "period=all&rows=callerKey&cols=day");
  assert.equal(d.colDim, "week");
  assert.equal(d.colFrom, "day");
  assert.ok(d.columns.length <= 11);
});

test("analysis: the previous period's values come by the same rows and cells", async () => {
  const now = Date.now() - HOUR;
  const rows = [
    req(now, { callerKeyId: "k1", model: "m1", cost: 3 }),
    req(now + 1, { callerKeyId: "k2", callerKeyName: "K2", model: "m1", cost: 5 }),
    req(now - 8 * DAY, { callerKeyId: "k1", model: "m1", cost: 2 }),
    req(now - 8 * DAY + 1, { callerKeyId: "k1", model: "m2", cost: 4 }),
  ];
  const d = await pivotOf(rows, "period=7d&rows=callerKey&cols=model");
  assert.ok(d.compare.label);
  assert.equal(d.compare.total, 6);
  assert.equal(d.compare.rows.k1, 6);
  assert.equal(d.compare.rows.k2, undefined);
  assert.equal(d.compare.cells["k1\u001fm1"], 2);
  // m2 had no use this period and the columns have no "Other", so its previous cost has no cell.
  assert.equal(d.compare.cells["k1\u001fm2"], undefined);
  const all = await pivotOf(rows, "period=all&rows=callerKey&cols=model");
  assert.equal(all.compare, null);
});

test("analysis: a cell's breakdown uses the dimensions asked for", async () => {
  const now = Date.now() - HOUR;
  const rows = [req(now, { effort: "high" }), req(now + 1, { effort: "low", callerKeyId: "k2" })];
  const d = await pivotOf(rows, "period=7d&rows=model&cols=none&cell=m1&parts=effort,callerKey,bogus");
  assert.deepEqual(d.cell.partDims, ["effort", "callerKey"]);
  assert.deepEqual(d.cell.parts.effort.map((x) => x.id).sort(), ["high", "low"]);
  const dflt = await pivotOf(rows, "period=7d&rows=model&cols=none&cell=m1");
  assert.deepEqual(dflt.cell.partDims, ["provider", "account", "agent", "model"]);
});

/** Loads a page module: bundled first, since page sources import without file extensions. */
async function loadUi(entry) {
  const out = await esbuild.build({
    entryPoints: [fileURLToPath(new URL(entry, import.meta.url))],
    bundle: true,
    format: "esm",
    platform: "neutral",
    write: false,
    logLevel: "silent",
  });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString("base64")}`);
}

test("a drill-down filter selects the one value it names, even one with a comma or a leading !", async () => {
  const { filterOf } = await loadUi("../src/ui/format.ts");
  assert.deepEqual(filterOf("model", "m1"), { model: "m1" });
  assert.deepEqual(filterOf("model", "a,b"), { model: "a\\,b" });
  assert.deepEqual(filterOf("purpose", "!x"), { purpose: "\\!x" });
  assert.equal(filterOf("model", OTHER), null);
});

test("the CSV copy of a pivot writes plain numbers and the previous period", () => {
  const stat = { cost: 1234.5, calls: 3 };
  const state = {
    view: "analysis",
    data: {
      metric: "cost",
      rowDim: "callerKey",
      colDim: "model",
      dims: { callerKey: "Gateway key", model: "Model" },
      columns: [{ id: "m1", name: "m1", stat }],
      rows: [{ id: "k1", name: "K1", stat, cells: { m1: stat } }],
      compare: { label: "Previous 7d", total: 1000, rows: { k1: 1000 }, cells: {} },
    },
  };
  const [head, first] = tableCsv(state).text.split("\n");
  assert.equal(first, "K1,1234.5,1234.5,1000");
  assert.ok(head.endsWith(",Previous 7d"), head);
});

test("pivot_usage tool: rows by columns with plain ids for merged groups, the previous period and any filter", async () => {
  const now = Date.now() - HOUR;
  const rows = [
    ...Array.from({ length: 10 }, (_, i) => req(now + i, { model: `m${i}`, cost: 10 - i, effort: "high" })),
    req(now + 20, { callerKeyId: "k2", callerKeyName: "K2", model: "m0", cost: 2, effort: "low" }),
    req(now - 8 * DAY, { model: "m0", cost: 4, effort: "high" }),
  ];
  const ctx = { magpie: stubMagpie(), ledger: ledgerOf(rows), bin: "" };
  const res = await executeReadTool("pivot_usage", { period: "7d", row: "callerKey", col: "model" }, ctx);
  assert.equal(res.col, "model");
  assert.equal(res.columns.length, 9);
  assert.deepEqual(res.columns.at(-1), { other: true, name: "Other", value: 3 });
  assert.ok(!JSON.stringify(res).includes(OTHER));
  const k1 = res.rows.find((r) => r.id === "k1");
  assert.equal(k1.value, 55);
  assert.equal(k1.requests, 10);
  assert.equal(k1.previous, 4);
  assert.equal(k1.values[0], 10);
  assert.equal(res.rows.find((r) => r.id === "k2").values[1], null);
  setLangSource(() => "en");
  try {
    assert.equal(summarizeToolResult("pivot_usage", res), "2 rows by Gateway key × Model");
  } finally {
    setLangSource(() => "zh");
  }

  const high = await executeReadTool("pivot_usage", { period: "7d", row: "callerKey", effort: "high" }, ctx);
  assert.deepEqual(
    high.rows.map((r) => [r.id, r.value]),
    [["k1", 55]],
  );
  assert.equal(high.col, null);
  assert.equal(high.rows[0].values, undefined);

  const cheap = await executeReadTool("pivot_usage", { period: "7d", row: "model", sort: "total" }, ctx);
  assert.equal(cheap.sort, "total");
  assert.equal(cheap.rows[0].id, "m9");

  const bad = await executeReadTool("pivot_usage", { row: "nope" }, ctx);
  assert.ok(bad.error);
});

/** `fn` with English interface text; this file's language source is Chinese otherwise. */
async function inEnglish(fn) {
  setLangSource(() => "en");
  try {
    return await fn();
  } finally {
    setLangSource(() => "zh");
  }
}

test("analysis without columns gives each row its TTFT p95 beside the average, on the page and in its copy", async () => {
  const now = Date.now() - HOUR;
  const rows = [100, 200, 300, 400, 4000].map((ttft, i) => req(now + i, { ttft_ms: ttft }));
  const d = await pivotOf(rows, "period=7d&rows=callerKey&cols=none");
  const k1 = d.rows.find((r) => r.id === "k1");
  assert.equal(k1.stat.avgTtft, 1000);
  assert.ok(Math.abs(k1.stat.p95Ttft - 4000) <= 4000 * 0.045, String(k1.stat.p95Ttft));
  const csv = await inEnglish(() => tableCsv({ view: "analysis", data: d }));
  const [head, first] = csv.text.split("\n").map((line) => line.split(","));
  const col = head.indexOf("TTFT p95");
  assert.equal(head[col - 1], "TTFT");
  assert.equal(Number(first[col]), k1.stat.p95Ttft);
  // A pivot by another metric does not collect them for its many cells.
  assert.equal((await pivotOf(rows, "period=7d&rows=callerKey&cols=model")).total.p95Ttft, undefined);
});

/** A local calendar date, as the ledger's clock reads it in these tests. */
const dateOf = (ms) => new Date(ms).toLocaleDateString("sv");

test("analysis: changes compare with the previous period, the same period last week or days picked, and say which", async () => {
  const now = Date.now();
  const rows = [req(now - HOUR, { cost: 5 }), req(now - 7 * HOUR, { cost: 3 }), req(now - 7 * DAY - HOUR, { cost: 2 })];
  const day = dateOf(now - 7 * DAY - HOUR);
  const compareOf = async (query) =>
    (await inEnglish(() => pivotOf(rows, `rows=callerKey&cols=none&${query}`))).compare;

  const prev = await compareOf("period=hours&hours=6");
  assert.deepEqual([prev.vs, prev.label, prev.total], ["", "Previous 6h", 3]);
  const week = await compareOf("period=hours&hours=6&vs=week");
  assert.deepEqual([week.vs, week.label, week.total], ["week", "Same period last week", 2]);
  const picked = await compareOf(`period=hours&hours=6&vs=custom&vsFrom=${day}&vsTo=${day}`);
  assert.deepEqual([picked.vs, picked.from, picked.to, picked.total], ["custom", day, day, 2]);
  assert.ok(picked.label && picked.label !== prev.label);
  // Days that run past today ask for the default.
  const ahead = await compareOf(`period=hours&hours=6&vs=custom&vsFrom=${day}&vsTo=${dateOf(now + 2 * DAY)}`);
  assert.equal(ahead.vs, "");
  // A range without a previous period compares with days picked, not with a week earlier.
  assert.equal((await compareOf(`period=all&vs=custom&vsFrom=${day}&vsTo=${day}`)).total, 2);
  assert.equal(await compareOf("period=all&vs=week"), null);
});

test("a cached analysis is built again once rows change in the days it compares with", async () => {
  const now = Date.now();
  const at = now - 7 * DAY - HOUR;
  const ledger = ledgerOf([req(now - HOUR, { cost: 5 }), req(at, { cost: 2 })]);
  const ops = createOps({
    magpie: stubMagpie(),
    ledger,
    source: "",
    aiModel: "",
    magpieBin: "",
    aiStore: new AiStore(20),
    configStore: null,
    onUrlChanged: null,
  });
  const q = `view=analysis&period=hours&hours=6&rows=callerKey&cols=none&vs=custom&vsFrom=${dateOf(at)}&vsTo=${dateOf(at)}`;
  const baselineCost = async () => (await ops.table.view({ q: new URLSearchParams(q) })).body.data.compare.total;
  assert.equal(await baselineCost(), 2);
  ledger.merge([req(at + 1, { cost: 4 })]);
  assert.equal(await baselineCost(), 6);
});
