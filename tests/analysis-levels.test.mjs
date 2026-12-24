// Analysis' levels (src/server/views/analysisLevels.ts): the rows under an opened row by the next dimension, which add
// up to it, with its columns, order, change and trend; which dimensions and rows open; and a cell of such a row.
import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "../src/server/build.ts";
import { withLang } from "../src/server/lang.ts";
import { LEVEL_ROWS } from "../src/server/views/analysisLevels.ts";
import { flatColumns, prevOf, sortFitsPage } from "../src/shared/analysisTable.ts";
import { cellParam, expandedParam, parseExpandedParam, pathKey, pathOf } from "../src/shared/cellParam.ts";
import { MAX_ALSO, METRICS, OTHER } from "../src/shared/constants.ts";
import { tableCsv } from "../src/shared/tableExport.ts";
import { buildViewportContext } from "../src/shared/viewport.ts";
import { atNoon, DAY, HOUR, ledgerOf, req, stubMagpie } from "./fixtures.mjs";

const stateOf = (rows, { exp = [], ...query }) => {
  const q = new URLSearchParams({ period: "today", ...query });
  if (exp.length) q.set("exp", expandedParam(exp.map((x) => pathKey(x))));
  return build(stubMagpie(), ledgerOf(rows), "analysis", q);
};
const pivotOf = async (rows, query) => (await stateOf(rows, query)).data;
/** The rows under the row at `path`: each one's own id, cost and cells' costs. */
const under = (d, ...path) =>
  d.children?.[pathKey(path)]?.map((r) => [
    pathOf(r.id).at(-1),
    r.stat.cost,
    Object.fromEntries(Object.entries(r.cells).map(([k, c]) => [k, c.cost])),
  ]);

test("ids of opened rows survive the address, an empty one and a path included", () => {
  const rows = ["", pathKey(["a", ""]), pathKey(["", "b"]), "c"];
  assert.deepEqual(parseExpandedParam(expandedParam(rows)), rows);
  assert.equal(expandedParam([]), null);
  assert.deepEqual(parseExpandedParam(""), []);
});

test("a row opens to the rows it holds by the next dimension, and those to the one after, which add up to it", async (t) => {
  atNoon(t);
  const now = Date.now();
  const at = (agent, model, effort, cost) => req(now - HOUR, { agent, agentName: agent, model, effort, cost });
  const rows = [at("a", "m1", "high", 4), at("a", "m1", "low", 1), at("a", "m2", "low", 2), at("b", "m1", "low", 8)];
  const query = { rows: "agent", levels: "model,effort", cols: "none" };

  const closed = await pivotOf(rows, query);
  assert.deepEqual([closed.levels, closed.children], [["model", "effort"], undefined]);

  const d = await pivotOf(rows, { ...query, exp: [["a"], ["a", "m1"], ["b", "m1"], ["gone"], ["a", "m9"]] });
  assert.deepEqual(Object.keys(d.children), [pathKey(["a"]), pathKey(["a", "m1"])], "only under rows that show");
  assert.deepEqual(under(d, "a"), [
    ["m1", 5, {}],
    ["m2", 2, {}],
  ]);
  assert.deepEqual(under(d, "a", "m1"), [
    ["high", 4, {}],
    ["low", 1, {}],
  ]);
  assert.deepEqual(
    d.children[pathKey(["a"])].map((r) => [r.dim, r.name]),
    [
      ["model", "m1"],
      ["model", "m2"],
    ],
  );
  assert.deepEqual(d.total, closed.total);
});

test("the rows under a row keep the table's columns, Other included, its order, and merge past ten into an Other that does not open", async (t) => {
  atNoon(t);
  const now = Date.now();
  // Nine models, so that the cheapest is in the Other column; it is all of agent b's use.
  const rows = Array.from({ length: 9 }, (_, i) => req(now - HOUR, { model: `m${i}`, cost: 100 - i, effort: "high" }));
  rows.push(req(now - HOUR, { agent: "b", agentName: "b", model: "m8", cost: 0.5, effort: "low" }));
  const query = { rows: "agent", levels: "effort", cols: "model" };
  const d = await pivotOf(rows, { ...query, exp: [["b"]] });
  assert.ok(d.columns.some((c) => c.id === OTHER));
  assert.deepEqual(under(d, "b"), [["low", 0.5, { [OTHER]: 0.5 }]]);

  const many = Array.from({ length: 14 }, (_, i) =>
    req(now - HOUR, { model: `m${String(i).padStart(2, "0")}`, cost: 20 - i }),
  );
  const byModel = {
    rows: "agent",
    levels: "model,effort",
    cols: "none",
    exp: [["claude-code"], ["claude-code", OTHER]],
  };
  const full = await pivotOf(many, byModel);
  const list = under(full, "claude-code");
  assert.equal(list.length, LEVEL_ROWS + 1);
  assert.deepEqual([list[0][0], list.at(-1)[0], list.at(-1)[1]], ["m00", OTHER, 10 + 9 + 8 + 7]);
  assert.equal(full.children[pathKey(["claude-code", OTHER])], undefined);
  const named = await pivotOf(many, { ...byModel, sort: "-name" });
  assert.equal(under(named, "claude-code")[0][0], "m13");
});

test("the rows under a row change against its own baseline and have a trend; under a date, against that date's", async (t) => {
  atNoon(t);
  const now = Date.now();
  const rows = [
    req(now - HOUR, { model: "m1", cost: 3 }),
    req(now - HOUR, { model: "m2", cost: 5 }),
    req(now - DAY - HOUR, { model: "m1", cost: 2 }),
    req(now - DAY - HOUR, { agent: "b", agentName: "b", model: "m2", cost: 9 }),
  ];
  const d = await pivotOf(rows, { rows: "agent", levels: "model", cols: "none", exp: [["claude-code"]] });
  const key = (m) => pathKey(["claude-code", m]);
  assert.deepEqual([prevOf(d, key("m1")), prevOf(d, key("m2"))], [2, 0], "another agent's use is none of its");
  assert.equal(d.trend.rows[key("m1")].length, d.trend.buckets.length);
  assert.equal(
    d.trend.rows[key("m1")].reduce((a, b) => a + b, 0),
    3,
  );

  const today = (await pivotOf(rows, { rows: "day", cols: "none" })).rows[0].id;
  const byDay = await pivotOf(rows, { rows: "day", levels: "model", cols: "none", exp: [[today]] });
  assert.equal(prevOf(byDay, pathKey([today, "m1"])), 2);
});

test("a level is neither an axis, a date nor one named twice, and there are three at most", async (t) => {
  atNoon(t);
  const rows = [req(Date.now() - HOUR)];
  const levels = async (asked, cols = "model") => (await pivotOf(rows, { rows: "agent", cols, levels: asked })).levels;
  assert.deepEqual(await levels("agent,model,day,hour,week,nope,provider,provider"), ["provider"]);
  assert.deepEqual(await levels("provider,account,effort,status", "none"), ["provider", "account", "effort"]);
});

test("a cell of a row under another is of the records of both, breaks down by neither, and the assistant reads the rows opened", async (t) => {
  atNoon(t);
  const now = Date.now();
  const rows = [
    req(now - HOUR, { model: "m1", cost: 3, providerAccount: "one@a" }),
    req(now - HOUR, { model: "m1", cost: 1, providerAccount: "two@a" }),
    req(now - HOUR, { model: "m2", cost: 5 }),
    req(now - HOUR, { agent: "b", agentName: "b", model: "m1", cost: 7 }),
  ];
  const row = pathKey(["claude-code", "m1"]);
  const query = {
    rows: "agent",
    levels: "model",
    cols: "callerKey",
    exp: [["claude-code"]],
    cell: cellParam(row, "k1"),
  };
  const state = await stateOf(rows, query);
  const { cell } = state.data;
  assert.deepEqual([cell.row, cell.col, cell.rowName, cell.cost, cell.calls], [row, "k1", "m1", 4, 2]);
  assert.deepEqual(cell.partDims, ["account"]);
  const { summary } = withLang("en", () => buildViewportContext({ view: "analysis", ...state }));
  assert.match(summary, /Row dimension: Agent › \S+ \(agent\)/);
  assert.match(summary, /^ {2}- m1 \[total \$4/m);
  assert.match(summary, /Claude Code › m1 × K1/);
  // Closed again, the cell under it is no cell of the table.
  assert.equal((await pivotOf(rows, { ...query, exp: [] })).cell, undefined);
});

test("metrics picked to go beside the table's own take its group's place in the page's table, its copy and what the assistant reads", async (t) => {
  atNoon(t);
  const now = Date.now();
  const rows = [
    req(now - HOUR, { model: "m1", cost: 3, ttft_ms: 900 }),
    req(now - HOUR, { model: "m2", cost: 1, ttft_ms: 100, status: 500, err: "boom" }),
  ];
  const state = await stateOf(rows, { rows: "model", cols: "none", also: "failureRate,p95Ttft,cost,nope,failureRate" });
  const d = state.data;
  assert.deepEqual(d.also, ["failureRate", "p95Ttft"], "neither the metric itself, an unknown one nor one twice");
  assert.deepEqual(flatColumns(d), ["cost", "failureRate", "p95Ttft"]);
  assert.ok(d.rows[0].stat.p95Ttft > 0, "a percentile is worked out for the column that shows it");
  const inEnglish = (fn) => withLang("en", fn);
  const [head] = inEnglish(() => tableCsv({ view: "analysis", data: d })).text.split("\n");
  assert.match(head, /Failure rate,TTFT p95$/);
  assert.match(
    inEnglish(() => buildViewportContext({ view: "analysis", ...state })).summary,
    /^- m1: Estimated cost \$3\.00.* · Failure rate .+ · TTFT p95 /m,
  );

  const sorted = (q) => pivotOf(rows, { rows: "model", cols: "none", sort: "-eff:failureRate", ...q });
  assert.deepEqual(
    (await sorted({ also: "failureRate" })).rows.map((r) => r.id),
    ["m2", "m1"],
  );
  assert.equal((await sorted({ also: "calls" })).sort, "", "a column that does not show sorts nothing");
  assert.equal(sortFitsPage(await sorted({ also: "failureRate" }), { also: ["calls"] }), null);

  const all = METRICS.filter((m) => m !== "cost").join();
  assert.equal((await pivotOf(rows, { rows: "model", cols: "none", also: all })).also.length, MAX_ALSO);
});
