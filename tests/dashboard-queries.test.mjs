// Dashboard panels bound to a ledger query: what a query may ask, the figures each kind reads from the ledger, the
// range and filters the reader changes, errors and caps, and that figures are read when a thread is sent, never kept.
// Interface text is English here; the service's default is Chinese.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AiStore } from "../src/server/ai/index.ts";
import { withLang } from "../src/server/lang.ts";
import { createOps } from "../src/server/ops.ts";
import { buildDashboardView, drawChart, executeReadTool, showDashboard } from "../src/server/tools/index.ts";
import { OTHER } from "../src/shared/constants.ts";
import { ACCOUNTS } from "./account-names-fixture.mjs";
import { atNoon, DAY, HOUR, ledgerOf, req, stubMagpie } from "./fixtures.mjs";

const panel = (kind, query, more = {}) => ({ kind, title: `A ${kind}`, query, ...more });
const dashOf = (...panels) => buildDashboardView({ title: "Usage", panels });
const invalid = (p, re) => assert.throws(() => dashOf(p), re);

test("a trend split by a second dimension is a stack", () => {
  const [{ kind, query }] = dashOf(panel("trend", { row: "day", col: "model" })).panels;
  assert.deepEqual([kind, query.row, query.col], ["stack", "day", "model"]);
});

test("a query's arguments given beside it, or without one, are its own", () => {
  const { panels } = dashOf(
    { kind: "bar", title: "Providers", row: "provider", metric: "cost", query: { period: "7d" } },
    { kind: "stat", title: "Figures", metrics: ["cost", "calls"], period: "30d", provider: "codex" },
    { kind: "bar", title: "Keys", metric: "calls", query: { metric: "cost" } },
  );
  assert.deepEqual(
    panels.map(({ query }) => [query.row, query.metrics, query.period, query.filters]),
    [
      ["provider", ["cost"], "7d", {}],
      ["", ["cost", "calls"], "30d", { provider: "codex" }],
      ["callerKey", ["cost"], "today", {}],
    ],
  );
});

test("a panel's query is pivot_usage's arguments, normalized with each kind's defaults and caps", () => {
  const d = dashOf(
    panel("bar", { row: "model", period: "7d", callerKey: "K1" }),
    panel("table", { row: "callerKey", metrics: ["cost", "calls", "hitRate"] }),
    panel("stat", { metrics: ["cost", "failureRate"] }),
    panel("trend", {}),
    panel("stack", { col: "provider", limit: 99 }),
    panel("heatmap", { metric: "calls" }),
    panel("donut", { row: "model", model: ["m1", "m2"], filters: { agent: "!codex" } }),
    panel("table", { row: "model", metric: "hitRate" }),
  );
  const [bar, table, stat, trend, stack, heat, donut, related] = d.panels;
  assert.deepEqual(bar.query, {
    row: "model",
    col: "",
    metric: "cost",
    metrics: ["cost"],
    sort: "",
    limit: 10,
    period: "7d",
    filters: { callerKey: "K1" },
  });
  assert.deepEqual(bar.items, [], "a query-bound panel keeps no figures of its own");
  assert.deepEqual(
    [table.query.row, table.query.metric, table.query.metrics],
    ["callerKey", "cost", ["cost", "calls", "hitRate"]],
  );
  assert.deepEqual([stat.query.row, stat.query.metric, stat.query.metrics], ["", "cost", ["cost", "failureRate"]]);
  assert.deepEqual([trend.query.row, trend.query.period], ["", "today"], "a trend's time axis follows the range");
  assert.deepEqual([stack.query.row, stack.query.col, stack.query.limit], ["", "provider", 7]);
  assert.deepEqual(
    [heat.query.row, heat.query.col, heat.query.metric, heat.query.limit],
    ["weekday", "hourOfDay", "calls", 12],
  );
  assert.deepEqual(donut.query.filters, { model: "m1,m2", agent: "!codex" });
  assert.deepEqual(
    related.query.metrics[0],
    "hitRate",
    "a table without metrics shows its metric and its related ones",
  );
  assert.deepEqual(
    d.panels.map((p) => p.span),
    [3, 2, 4, 3, 3, 4, 1, 2],
  );

  invalid(panel("kpis", {}), /Panel "A kpis" is invalid: A kpis panel takes no query; use stat/);
  invalid(panel("progress", {}), /A progress panel takes no query/);
  invalid(panel("note", {}, { text: "x" }), /A note panel takes no query; give its text/);
  invalid({ kind: "stack", title: "x", items: [{ label: "a", value: 1 }] }, /A stack panel draws a ledger query/);
  invalid({ kind: "heatmap", title: "x" }, /A heatmap panel draws a ledger query/);
  invalid(panel("donut", { metric: "hitRate" }), /adds its parts up/);
  invalid(panel("stack", { metric: "avgTtft" }), /adds its parts up/);
  invalid(panel("trend", { row: "model" }), /time axis: hour, day or week/);
  invalid(panel("stack", { col: "day" }), /names its series/);
  invalid(panel("bar", { row: "nope" }), /Unknown row dimension: nope/);
  invalid(panel("table", { row: "model", col: "provider" }), /A table panel takes no col/);
  invalid(panel("bar", { metric: "nope" }), /Unknown metric: nope/);
  invalid(
    panel("table", { metrics: ["cost", "calls", "tokens", "input", "output", "errors", "hitRate"] }),
    /at most 6 metrics/,
  );
  invalid(panel("stat", { metrics: ["cost", "calls", "tokens", "errors", "hitRate"] }), /at most 4 metrics/);
  invalid(panel("heatmap", { row: "model", col: "model" }), /different dimensions/);
  invalid({ kind: "bar", query: {} }, /The panel has no title/);
});

test("panels with copied figures: a note, a table and key figures with sparklines, beside the charts as before", () => {
  const d = dashOf(
    { kind: "note", text: "  Spend doubled on Tuesday.  ", tone: "warning" },
    { kind: "note", title: "Tip", text: "Cache hits are healthy.", tone: "nope" },
    {
      kind: "table",
      title: "Quotas",
      columns: ["Used", "Resets"],
      items: [
        { label: "work", cells: ["84%", "in 2h"], tone: "danger" },
        { label: "backup", cells: [12, null, "extra"] },
      ],
    },
    {
      kind: "stat",
      title: "Projected",
      items: [{ label: "Month", value: 312, prev: 240, spark: [1, 2, 3], valueText: "$312" }],
    },
  );
  const [warn, tip, table, stat] = d.panels;
  assert.deepEqual([warn.title, warn.text, warn.noteTone, warn.span], ["", "Spend doubled on Tuesday.", "warning", 4]);
  assert.equal(tip.noteTone, "info");
  assert.deepEqual(table.columns, [{ label: "Used" }, { label: "Resets" }]);
  assert.deepEqual(table.rows, [
    { label: "work", cells: ["84%", "in 2h"], tone: "danger" },
    { label: "backup", cells: ["12", null], tone: "default" },
  ]);
  assert.deepEqual([stat.items[0].value, stat.items[0].prev, stat.items[0].spark], [312, 240, [1, 2, 3]]);
  invalid({ kind: "note", text: " " }, /A note has no text/);
  invalid({ kind: "table", title: "x", items: [{ label: "a" }] }, /needs its columns/);
  invalid(
    { kind: "stat", title: "x", items: Array.from({ length: 5 }, (_, i) => ({ label: `k${i}`, value: i })) },
    /at most 4 items/,
  );
});

/** Rows of today (1, 2 and 3 hours before noon), of yesterday at the same hours, and of 3 days ago. */
function weekRows(now) {
  return [
    req(now - HOUR, { callerKeyId: "k1", callerKeyName: "K1", model: "m1", cost: 1 }),
    req(now - 2 * HOUR, {
      callerKeyId: "k2",
      callerKeyName: "K2",
      model: "m2",
      provider: "openai",
      providerName: "OpenAI",
      cost: 3,
    }),
    req(now - 3 * HOUR, { callerKeyId: "k1", callerKeyName: "K1", model: "m1", cost: 0, status: 500, err: "boom" }),
    req(now - DAY - HOUR, { callerKeyId: "k1", callerKeyName: "K1", model: "m1", cost: 2 }),
    req(now - 3 * DAY, {
      callerKeyId: "k2",
      callerKeyName: "K2",
      model: "m2",
      provider: "openai",
      providerName: "OpenAI",
      cost: 5,
    }),
  ];
}

test("each kind's figures as the ledger has them: bars, a trend, key figures, a table, a stacked trend and a heatmap", (t) => {
  atNoon(t);
  const now = Date.now();
  const ledger = ledgerOf(weekRows(now));
  const src = { magpie: stubMagpie(), ledger };
  const d = dashOf(
    panel("bar", { row: "model" }),
    panel("trend", {}),
    panel("stat", { metrics: ["cost", "calls", "failureRate"] }),
    panel("table", { row: "callerKey", metrics: ["cost", "calls", "errors"] }),
    panel("stack", { col: "model", period: "7d" }),
    panel("heatmap", { metric: "calls", period: "7d" }),
    panel("donut", { row: "provider", period: "7d" }),
  );
  const [bar, trend, stat, table, stack, heat, donut] = withLang("en", () => showDashboard(d, src)).panels;

  assert.equal(bar.unit, "usd");
  assert.equal(bar.range, "Today");
  assert.deepEqual(
    bar.items.map((x) => [x.id, x.label, x.value]),
    [
      ["m2", "m2", 3],
      ["m1", "m1", 1],
    ],
  );

  // Today until noon by the hour: 00:00 to 11:00, the empty hours too.
  assert.equal(trend.items.length, 12);
  assert.deepEqual(
    trend.items.slice(9).map((x) => [x.label, x.value]),
    [
      ["09:00", 0],
      ["10:00", 3],
      ["11:00", 1],
    ],
  );

  assert.equal(stat.compare, "Same time yesterday");
  assert.deepEqual(
    stat.items.map((x) => [x.label, x.metric, x.value, x.prev]),
    [
      ["Estimated cost", "cost", 4, 2],
      ["Requests", "calls", 3, 1],
      ["Failure rate", "failureRate", 1 / 3, 0],
    ],
  );
  assert.equal(stat.items[0].spark.length, 12);
  assert.deepEqual(stat.items[0].spark.slice(9), [0, 3, 1]);

  assert.deepEqual(table.columns, [
    { label: "Estimated cost", metric: "cost" },
    { label: "Requests", metric: "calls" },
    { label: "Failed", metric: "errors" },
  ]);
  assert.deepEqual(
    table.rows.map((r) => [r.id, r.label, ...r.cells]),
    [
      ["k2", "K2", 3, 1, 0],
      ["k1", "K1", 1, 2, 1],
    ],
  );

  // Seven days, by date; each model's cost on each.
  assert.equal(stack.stack.hourly, false);
  assert.equal(stack.stack.x.length, 7);
  assert.deepEqual(
    stack.stack.series.map((s) => [s.id, s.values.reduce((a, b) => a + b, 0)]),
    [
      ["m2", 8],
      ["m1", 3],
    ],
  );
  assert.equal(stack.stack.series[0].values.at(-1), 3, "today's column holds today's cost");
  const [failedOnly] = withLang("en", () =>
    showDashboard(dashOf(panel("stack", { col: "model", period: "7d", metric: "errors" })), src),
  ).panels;
  assert.deepEqual(
    failedOnly.stack.series.map((s) => s.id),
    ["m1"],
    "a series with no failures in any column is left out",
  );

  // Every weekday and hour of the day, the empty ones too.
  assert.equal(heat.heat.rows.length, 7);
  assert.equal(heat.heat.cols.length, 24);
  assert.deepEqual(
    heat.heat.rows.map((r) => r.label),
    ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"],
  );
  const today = (new Date(now).getDay() + 6) % 7;
  assert.equal(heat.heat.cells[today][10], 1);
  assert.equal(heat.heat.cells[today][11], 1);
  assert.equal(heat.heat.cells[today][3], null);
  assert.equal(
    heat.heat.cells.flat().reduce((a, b) => a + (b ?? 0), 0),
    5,
    "every request of the week is in one cell",
  );

  assert.deepEqual(
    donut.items.map((x) => [x.label, x.value, x.sub]),
    [
      ["OpenAI", 8, ""],
      ["Claude", 3, ""],
    ],
  );
  assert.equal(donut.range, "7d");

  // Two providers of one name are told apart by their ids.
  ledger.merge([req(now - HOUR / 2, { provider: "claude-2", providerName: "Claude", cost: 0.5 })]);
  const [twins] = withLang("en", () => showDashboard(dashOf(panel("bar", { row: "provider" })), src)).panels;
  assert.deepEqual(
    twins.items.map((x) => [x.label, x.sub]),
    [
      ["OpenAI", ""],
      ["Claude", "claude"],
      ["Claude", "claude-2"],
    ],
  );
});

test("the reader's range and filters read the queries again in one request; a query that fails says why in its panel", async (t) => {
  atNoon(t);
  const now = Date.now();
  const ops = createOps({
    magpie: stubMagpie(),
    ledger: ledgerOf(weekRows(now)),
    source: "",
    aiModel: "",
    magpieBin: "",
    aiStore: new AiStore(20),
    configStore: null,
    onUrlChanged: null,
  });
  const ask = (panels) =>
    withLang("en", () => ops.table.dashboard({ q: new URLSearchParams({ panels: JSON.stringify(panels) }) }));
  const bar = { kind: "bar", query: { row: "model", period: "today", filters: { callerKey: "k1" } } };
  const total = (p) => p.items.reduce((a, x) => a + x.value, 0);

  const drawn = await ask([bar, { kind: "trend", query: { period: "today" } }]);
  assert.equal(drawn.status, 200);
  assert.equal(drawn.body.panels.length, 2);
  assert.deepEqual(
    drawn.body.panels[0].items.map((x) => [x.label, x.value]),
    [["m1", 1]],
  );

  // The range of every query, then a filter taken out of them.
  const week = await ask([{ ...bar, query: { ...bar.query, period: "7d" } }]);
  assert.equal(week.body.panels[0].range, "7d");
  assert.equal(total(week.body.panels[0]), 3);
  const anyKey = await ask([{ ...bar, query: { ...bar.query, filters: {} } }]);
  assert.deepEqual(
    anyKey.body.panels[0].items.map((x) => x.label),
    ["m2", "m1"],
  );

  const failed = await ask([
    { ...bar, query: { ...bar.query, period: "fortnight" } },
    { kind: "kpis", query: {} },
    { kind: "trend", query: { period: "2099-01-01..2099-01-02" } },
    bar,
  ]);
  assert.equal(failed.status, 200);
  const [badPeriod, noQuery, future, fine] = failed.body.panels;
  assert.match(badPeriod.error, /Unknown period: fortnight/);
  assert.match(noQuery.error, /A kpis panel takes no query/);
  assert.match(future.error, /Invalid date range/);
  assert.equal(fine.error, undefined);
  assert.equal(total(fine), 1);

  assert.equal((await ask([])).status, 400);
  assert.equal((await ask(Array.from({ length: 17 }, () => bar))).status, 400);
  const garbled = await withLang("en", () => ops.table.dashboard({ q: new URLSearchParams({ panels: "{" }) }));
  assert.equal(garbled.status, 400);
  assert.match(garbled.body.error, /could not be read/);
});

test("caps: rows past a panel's limit merge into Other, a long range's axis coarsens, and too many heatmap cells is an error", (t) => {
  atNoon(t);
  const now = Date.now();
  const rows = Array.from({ length: 20 }, (_, i) => req(now - HOUR - i * 1000, { model: `m${i}`, cost: 20 - i }));
  for (let d = 1; d < 90; d += 7) rows.push(req(now - d * DAY, { model: "old", cost: 0.5 }));
  const src = { magpie: stubMagpie(), ledger: ledgerOf(rows) };
  const d = dashOf(
    panel("bar", { row: "model", limit: 40 }),
    panel("trend", { period: "all" }),
    panel("trend", { row: "hour", period: "7d" }),
    panel("trend", { row: "week", period: "30d" }),
    panel("heatmap", { row: "hour", col: "model", period: "7d" }),
    panel("donut", { row: "model" }),
  );
  const [bar, all, hourly, weekly, heat, donut] = withLang("en", () => showDashboard(d, src)).panels;
  assert.equal(bar.items.length, 16);
  assert.deepEqual(bar.items.at(-1).id, OTHER);
  assert.equal(bar.items.at(-1).label, "Other (5)");
  assert.equal(bar.items.at(-1).value, 15, "Other sums the five cheapest");
  assert.equal(donut.items.length, 7, "a donut lists six and Other by default");

  assert.ok(all.items.length <= 60 && all.items.length >= 12, `all time by week: ${all.items.length} columns`);
  assert.equal(
    all.items.reduce((a, x) => a + x.value, 0),
    210 + 0.5 * 13,
  );
  assert.equal(hourly.items.length, 7, "168 hours are too many columns, so a week goes by day");
  assert.ok(weekly.items.length >= 5 && weekly.items.length <= 6, "a 30-day trend by week as asked");
  assert.match(heat.error, /too many cells for this range/);
});

test("figures are read when a thread is sent and kept until rows in their range change; the thread keeps only the query", async (t) => {
  atNoon(t);
  const now = Date.now();
  const ledger = ledgerOf(weekRows(now));
  const store = new AiStore(20);
  createOps({
    magpie: stubMagpie(),
    ledger,
    source: "",
    aiModel: "",
    magpieBin: "",
    aiStore: store,
    configStore: null,
    onUrlChanged: null,
  });
  const th = store.create({ model: "m", scope: null, scopeLabel: "" });
  const dash = dashOf(panel("bar", { row: "model" }), { kind: "note", text: "Read me." });
  th.items.push(dash);

  const sent = withLang("en", () => store.serialize(th)).items[0];
  assert.deepEqual(
    sent.panels[0].items.map((x) => x.value),
    [3, 1],
  );
  assert.deepEqual(sent.panels[1], dash.panels[1], "a panel with its own figures is sent as drawn");
  assert.deepEqual(th.items[0].panels[0].items, [], "the thread keeps the query, not its figures");
  const again = withLang("en", () => store.serialize(th)).items[0];
  assert.equal(again.panels[0].items, sent.panels[0].items, "kept while the ledger's rows stay the same");

  ledger.merge([req(now - 30 * 60000, { model: "m1", cost: 4 })]);
  const fresh = withLang("en", () => store.serialize(th)).items[0];
  assert.deepEqual(
    fresh.panels[0].items.map((x) => [x.label, x.value]),
    [
      ["m1", 5],
      ["m2", 3],
    ],
  );

  ledger.ready = false;
  const early = withLang("en", () => showDashboard(dash, { magpie: stubMagpie(), ledger }));
  assert.equal(early.panels[0].error, "Local copy of request records is not ready yet");
});

test("drawn in a turn, a query's gateway key named by the model is kept by id alone and named when shown, and the model is told what each query panel shows", async (t) => {
  atNoon(t);
  const now = Date.now();
  const ctx = { magpie: stubMagpie(), ledger: ledgerOf(weekRows(now)), bin: "" };
  const args = {
    title: "K1 today",
    panels: [
      { kind: "bar", title: "By model", query: { row: "model", callerKey: "K1" } },
      { kind: "stat", title: "Figures", query: { metrics: ["cost", "calls"], callerKey: "K1" } },
      { kind: "kpis", title: "Quota", items: [{ label: "work", valueText: "84%" }] },
    ],
  };
  const { item, shown, reply } = await withLang("en", () => drawChart("render_dashboard", args, ctx));
  assert.deepEqual(item.panels[0].query.filters, { callerKey: "k1" });
  assert.equal(item.panels[0].query.labels, undefined, "the thread keeps the key's id only");
  assert.equal(item.keyNames, undefined);
  assert.deepEqual(shown.keyNames, { k1: "K1" }, "the key is named as the ledger's rows name it now");
  assert.deepEqual(item.panels[0].items, []);
  assert.deepEqual(
    shown.panels[0].items.map((x) => [x.label, x.value]),
    [["m1", 1]],
  );
  assert.deepEqual(reply.queries, [
    { panel: "By model", kind: "bar", range: "Today", metric: "cost", top: [["m1", 1]] },
    {
      panel: "Figures",
      kind: "stat",
      range: "Today",
      metric: ["cost", "calls"],
      compare: "Same time yesterday",
      figures: [
        ["cost", 1, 2],
        ["calls", 2, 1],
      ],
    },
  ]);
  assert.match(reply.note, /base the reply on these figures/);

  const late = { ...args, panels: [{ kind: "bar", title: "x", query: { period: "2099-01-01..2099-01-02" } }] };
  await assert.rejects(
    () => withLang("en", () => drawChart("render_dashboard", late, ctx)),
    /The query of panel "x" is invalid: Invalid date range/,
  );
});

test("a key's name comes from magpie's key list as it is when the dashboard is shown; a key no list knows is left out", (t) => {
  atNoon(t);
  const now = Date.now();
  const ledger = ledgerOf(weekRows(now));
  let keys = [{ id: "k1", name: "night jobs" }];
  const magpie = stubMagpie({
    hasAdmin: true,
    latest: (source) => (source === "admin/gateway-keys" ? { keys } : undefined),
  });
  const d = dashOf(panel("bar", { row: "model", callerKey: "k1" }), panel("stat", { callerKey: "!k2,gone" }));
  assert.deepEqual(showDashboard(d, { magpie, ledger }).keyNames, { k1: "night jobs", k2: "K2" });
  keys = [{ id: "k1", name: "batch" }];
  assert.deepEqual(showDashboard(d, { magpie, ledger }).keyNames, { k1: "batch", k2: "K2" }, "a renamed key");
  assert.equal(showDashboard(dashOf(panel("bar", { row: "model" })), { magpie, ledger }).keyNames, undefined);
});

/** Requests of ann's Claude account (alias "work") and bob's (none), and the names magpie has for them. */
function accountSource(now) {
  const rows = [
    req(now - HOUR, { providerAccount: "ann@mail.test", model: "m1", cost: 1 }),
    req(now - 2 * HOUR, { providerAccount: "bob@mail.test", model: "m2", cost: 2 }),
  ];
  const magpie = stubMagpie({
    accounts: async () => ({ data: ACCOUNTS }),
    latest: (source) => (source === "accounts" ? { data: ACCOUNTS } : undefined),
  });
  return { magpie, ledger: ledgerOf(rows), bin: "" };
}

test("the model is told an account by its alias with a reference, as pivot_usage names it, never by the email it stands for", async (t) => {
  atNoon(t);
  const ctx = accountSource(Date.now());
  const args = {
    title: "Accounts",
    panels: [
      { kind: "bar", title: "By account", query: { row: "account" } },
      { kind: "table", title: "Table", query: { row: "account", metrics: ["cost"] } },
      { kind: "stack", title: "Stack", query: { col: "account" } },
      { kind: "heatmap", title: "Heat", query: { row: "account", col: "model", account: "claude/ann@mail.test" } },
    ],
  };
  const { reply } = await withLang("en", () => drawChart("render_dashboard", args, ctx));
  const [bar, table, stack, heat] = reply.queries;
  assert.deepEqual(bar.top, [
    ["bob@mail.test", 2],
    ["work (claude/work)", 1],
  ]);
  assert.deepEqual(
    table.rows.map((r) => r[0]),
    ["bob@mail.test", "work (claude/work)"],
  );
  assert.deepEqual(
    stack.series.map((r) => r[0]),
    ["bob@mail.test", "work (claude/work)"],
  );
  assert.deepEqual(heat.highest, ["work (claude/work)", "m1", 1]);
  assert.doesNotMatch(JSON.stringify(reply), /ann@mail\.test/);
});

test("a panel's account filter takes the account as the tools name it and keeps its id; an unknown one names the panel", async (t) => {
  atNoon(t);
  const ctx = accountSource(Date.now());
  const args = {
    title: "Accounts",
    panels: [
      { kind: "bar", title: "Work", query: { row: "model", account: "work (claude/work)" } },
      { kind: "bar", title: "Not work", query: { row: "model", filters: { account: "!claude/work" } } },
    ],
  };
  const { item, reply } = await withLang("en", () => drawChart("render_dashboard", args, ctx));
  assert.deepEqual(
    item.panels.map((p) => p.query.filters.account),
    ["claude/ann@mail.test", "!claude/ann@mail.test"],
  );
  assert.deepEqual(
    reply.queries.map((q) => q.top),
    [[["m1", 1]], [["m2", 2]]],
  );
  const unknown = { title: "x", panels: [{ kind: "bar", title: "x", query: { row: "model", account: "claude/6" } }] };
  await assert.rejects(
    withLang("en", () => drawChart("render_dashboard", unknown, ctx)),
    /The query of panel "x" is invalid: No account is named "claude\/6"/,
  );
});

test("accounts sorted by name follow the names shown, as in pivot_usage and Analysis", async (t) => {
  atNoon(t);
  const ctx = accountSource(Date.now());
  const d = dashOf(panel("bar", { row: "account", sort: "name" }), panel("table", { row: "account", sort: "-name" }));
  const [bar, table] = withLang("en", () => showDashboard(d, ctx)).panels;
  // ann's account shows as "work", after bob's email.
  assert.deepEqual(
    bar.items.map((x) => x.id),
    ["claude/bob@mail.test", "claude/ann@mail.test"],
  );
  assert.deepEqual(
    table.rows.map((r) => r.id),
    ["claude/ann@mail.test", "claude/bob@mail.test"],
  );
  const pivot = await withLang("en", () =>
    executeReadTool("pivot_usage", { row: "account", sort: "name", period: "today" }, ctx),
  );
  assert.deepEqual(
    pivot.rows.map((r) => r.id),
    bar.items.map((x) => x.id),
  );
});

test("rows sorted by delta rank by the change against the previous period; a range without one ranks by the metric", (t) => {
  atNoon(t);
  const now = Date.now();
  // Today m1 1 and m2 3; at the same time yesterday m2 5: m1 rose by 1, m2 fell by 2.
  const ledger = ledgerOf([
    req(now - HOUR, { model: "m1", cost: 1 }),
    req(now - 2 * HOUR, { model: "m2", cost: 3 }),
    req(now - DAY - HOUR, { model: "m2", cost: 5 }),
  ]);
  const src = { magpie: stubMagpie(), ledger };
  const order = (query) =>
    withLang("en", () => showDashboard(dashOf(panel("bar", query)), src)).panels[0].items.map((x) => x.id);
  assert.deepEqual(order({ row: "model" }), ["m2", "m1"]);
  assert.deepEqual(order({ row: "model", sort: "-delta" }), ["m1", "m2"]);
  assert.deepEqual(order({ row: "model", sort: "delta" }), ["m2", "m1"]);
  const table = withLang("en", () => showDashboard(dashOf(panel("table", { row: "model", sort: "-delta" })), src));
  assert.deepEqual(
    table.panels[0].rows.map((r) => r.id),
    ["m1", "m2"],
  );
  assert.deepEqual(order({ row: "model", sort: "-delta", period: "all" }), ["m2", "m1"]);
});
