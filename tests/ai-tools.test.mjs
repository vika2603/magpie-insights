// What the AI assistant's tools give the model: chart item limits as their description states them,
// rates as precise as the page shows them, periods it can ask for, times on magpie's wall clock, and
// live requests named as records name them. Interface text is English here; the service's default is Chinese.
import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "../src/server/build.ts";
import { withLang } from "../src/server/lang.ts";
import { buildChartView, buildDashboardView, executeReadTool, TOOL_REGISTRY } from "../src/server/tools/index.ts";
import { pctNum } from "../src/server/util.ts";
import { traceNames } from "../src/server/views/common.ts";
import { traceRoutes } from "../src/server/views/index.ts";
import { VISUAL_KINDS } from "../src/shared/constants.ts";
import { HOUR, ledgerOf, req, stubMagpie } from "./fixtures.mjs";

const itemsDescription = (toolName) => {
  const params = TOOL_REGISTRY.find((s) => s.name === toolName).schema.function.parameters;
  const props = toolName === "render_dashboard" ? params.properties.panels.items.properties : params.properties;
  return props.items.description;
};

test("chart tools: each kind takes exactly the number of items its description states, and a trend a month of days", () => {
  const description = itemsDescription("render_chart");
  assert.ok(itemsDescription("render_dashboard").startsWith(description), "a panel's items take a chart's limits");
  const items = (n) => Array.from({ length: n }, (_, i) => ({ label: `d${i + 1}`, value: i, pct: 10 }));
  for (const kind of VISUAL_KINDS) {
    const stated = description.match(new RegExp(`\\b${kind} (\\d+)\\b`));
    assert.ok(stated, `the description states the limit of ${kind}`);
    const max = Number(stated[1]);
    assert.equal(buildChartView({ kind, title: "x", items: items(max) }).items.length, max);
    assert.throws(
      () => buildChartView({ kind, title: "x", items: items(max + 1) }),
      new RegExp(`at most ${max} items, got ${max + 1}`),
    );
    const panel = { kind, title: "x", items: items(max + 1) };
    assert.throws(() => buildDashboardView({ title: "x", panels: [panel] }), /Panel "x" is invalid: .*at most/);
  }
  assert.ok(Number(description.match(/\btrend (\d+)/)[1]) >= 31, "a trend has a column for each day of a month");
});

test("rates: two decimals, and a small rate keeps two significant digits", () => {
  assert.equal(pctNum(0.0035), 0.35);
  assert.equal(pctNum(0.123456), 12.35);
  assert.equal(pctNum(0.00012), 0.012);
  assert.equal(pctNum(0.0000456), 0.0046);
  assert.equal(pctNum(0), 0);
  assert.equal(pctNum(1), 100);
  assert.equal(pctNum(null), null);
});

test("periods: <n>d is whole days ending today from midnight and compared with as many whole days before, as 7d; <n>h the hours until now; another value is an error naming the accepted ones", (t) => {
  // 08:00 at the views' clock, UTC+8, so a rolling n × 24 hours and n whole days differ.
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-04T08:00:00+08:00") });
  const at = (wall) => Date.parse(`${wall}+08:00`);
  return withLang("en", async () => {
    const ledger = ledgerOf([
      req(at("2026-12-04T07:00:00"), { cost: 1 }),
      req(at("2026-12-03T10:00:00"), { cost: 2 }),
      req(at("2026-11-21T00:30:00"), { cost: 4 }),
      req(at("2026-11-20T23:30:00"), { cost: 8 }),
      req(at("2026-11-07T01:00:00"), { cost: 16 }),
    ]);
    ledger.adoptClock({ offset: 480, shift: 0 });
    const ctx = { magpie: stubMagpie(), ledger, bin: "" };
    const usage = (period) => executeReadTool("query_usage", { period }, ctx);
    const figures = (res) => [
      res.scope.range,
      res.scope.window.start,
      res.kpi.costUsd,
      res.compare.label,
      res.compare.prevCostUsd,
    ];

    const fortnight = await usage("14d");
    assert.deepEqual(
      figures(fortnight),
      ["days", "2026-11-21 00:00:00 +08:00", 7, "Previous 14d", 24],
      "14 whole days, the last one today so far, against the 14 whole days before",
    );
    assert.equal(fortnight.scope.days, 14);
    assert.deepEqual(figures(await usage("7d")), ["7d", "2026-11-28 00:00:00 +08:00", 3, "Previous 7d", 4]);
    assert.deepEqual(figures(await usage("1d")), ["days", "2026-12-04 00:00:00 +08:00", 1, "Previous day", 2]);
    const hours = await usage("36h");
    assert.deepEqual([hours.scope.range, hours.scope.hours, hours.kpi.costUsd], ["hours", 36, 3]);
    const pivot = await executeReadTool("pivot_usage", { period: "21d", row: "model" }, ctx);
    assert.deepEqual([pivot.total, pivot.previous], [15, { label: "Previous 21d", total: 16 }]);

    await assert.rejects(usage("fortnight"), (e) => {
      assert.match(e.message, /Unknown period: fortnight/);
      for (const v of ["today", "yesterday", "24h", "7d", "30d", "all", "<n>h", "<n>d", ".."])
        assert.ok(e.message.includes(v), v);
      return true;
    });
    await assert.rejects(usage("0d"), /Unknown period/);
    await assert.rejects(usage("400d"), /Unknown period/);
    await assert.rejects(
      executeReadTool("inspect_sessions", { period: "last week" }, ctx),
      /Unknown period: last week/,
    );
    await assert.rejects(usage("2026-12-05..2026-12-01"), /Invalid date range/);
  });
});

/** "YYYY-MM-DD HH:MM:SS +08:00" of `ms`. */
const at8 = (ms) => {
  const iso = new Date(Math.floor(ms / 1000) * 1000 + 8 * HOUR).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)} +08:00`;
};
const STAMP = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} [+-]\d{2}:\d{2}$/;

test("tool times: wall-clock times of magpie's clock with their offset, and when the answer was built", async () => {
  const t = Date.now() - HOUR;
  const ledger = ledgerOf([req(t, { session: "s1", cache_write: 200000 })]);
  ledger.adoptClock({ offset: 480, shift: 0 });
  const cooldownEnd = t + 2 * HOUR;
  const magpie = stubMagpie({
    trace: async () => ({
      now: new Date(t + 60000).toISOString(),
      lifted: { "claude@x@a": new Date(cooldownEnd).toISOString() },
      routes: [{ id: 1, time: new Date(t).toISOString(), done: false, callerKey: "k1", agent: "claude-code" }],
    }),
  });
  const ctx = { magpie, ledger, bin: "" };

  const before = Date.now();
  const usage = await executeReadTool("query_usage", { period: "24h" }, ctx);
  assert.match(usage.now, STAMP);
  assert.ok(Date.parse(usage.now.replace(" ", "T").replace(" ", "")) >= Math.floor(before / 1000) * 1000);
  assert.equal(usage.bigCacheWrite.t, at8(t));
  assert.match(usage.scope.window.end, STAMP);

  const session = await executeReadTool("inspect_sessions", { period: "24h", session: "s1" }, ctx);
  assert.equal(session.records[0].t, at8(t));
  const sessions = await executeReadTool("inspect_sessions", { period: "24h" }, ctx);
  assert.equal(sessions.sessions[0].last, at8(t));

  const live = await executeReadTool("get_live_trace", {}, ctx);
  assert.equal(live.now, at8(t + 60000));
  assert.equal(live.inFlight[0].time, at8(t));
  assert.deepEqual(Object.values(live.cooldownAccounts), [at8(cooldownEnd)]);

  const tonight = await executeReadTool("query_usage", { period: "tonight" }, ctx);
  assert.match(tonight.scope.window.start, / 18:00:00 \+08:00$/);
});

test("the trace's requests and the live trace tool name keys and agents as records do", () =>
  withLang("en", async () => {
    const t = Date.now() - HOUR;
    const ledger = ledgerOf([
      req(t, { agent: "claude-code", agentName: "Claude Code", callerKeyId: "", callerKeyName: "" }),
      req(t + 1, { agent: "claude-code", agentName: "Claude Code" }),
    ]);
    const magpie = stubMagpie({
      trace: async () => ({
        routes: [
          { id: 1, time: new Date(t).toISOString(), done: true, agent: "claude-code", model: "m1" },
          {
            id: 2,
            time: new Date(t).toISOString(),
            done: false,
            callerKey: "k1",
            callerKeyName: "K1",
            agent: "claude-code",
          },
          { id: 3, time: new Date(t).toISOString(), done: true, callerKey: "k1234567890", agent: "new-agent" },
          { id: 4, time: new Date(t).toISOString(), done: true, callerKeyName: "named only" },
        ],
      }),
    });
    const records = (await build(magpie, ledger, "requests", new URLSearchParams("period=24h&mode=records"))).data
      .records;
    const keyless = records.find((r) => r.keyId === "none");
    assert.equal(keyless.keyName, "(no gateway key)");

    const trace = await magpie.trace();
    const routesOf = (ui, q = "") => traceRoutes(trace, ui, q, null, traceNames(ledger));
    const byId = Object.fromEntries(routesOf({}).map((r) => [r.id, r]));
    assert.deepEqual([byId[1].keyName, byId[1].agent], [keyless.keyName, keyless.agent]);
    assert.deepEqual([byId[2].keyName, byId[2].agent], ["K1", "Claude Code"]);
    assert.deepEqual([byId[3].keyName, byId[3].agent], ["k1234567", "new-agent"], "unknown ones by their ids");
    assert.deepEqual(
      [byId[4].keyId, byId[4].keyName],
      ["none", "(no gateway key)"],
      "a key named without its id, as records name it",
    );
    assert.deepEqual(
      routesOf({ callerKey: "none" }).map((r) => r.id),
      [4, 1],
      "the records' id of requests without a key",
    );
    assert.deepEqual(
      routesOf({}, "claude code").map((r) => r.id),
      [2, 1],
    );

    const tool = await executeReadTool("get_live_trace", {}, { magpie, ledger, bin: "" });
    assert.deepEqual([tool.inFlight[0].key, tool.inFlight[0].agent], ["K1", "Claude Code"]);
    assert.equal(tool.recentRoutes.find((r) => r.model === "m1").key, "(no gateway key)");
  }));
