// Filters with several values or with values left out, from the URL to the statistics, the views,
// the AI tools and the AI snapshot.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { build } from "../src/server/build.ts";
import { withLang } from "../src/server/lang.ts";
import { executeReadTool } from "../src/server/tools/index.ts";
import { traceRoutes } from "../src/server/views/index.ts";
import { FILTERS } from "../src/shared/constants.ts";
import {
  filterCondition,
  filterMatcher,
  filterText,
  filterValueName,
  filterValueOf,
  formatFilterValue,
  onlyFilterValue,
  parseFilterValue,
} from "../src/shared/filters.ts";
import { viewDataKey } from "../src/shared/params.ts";
import { buildViewportContext } from "../src/shared/viewport.ts";
import { DAY, HOUR, ledgerOf, req, stubMagpie } from "./fixtures.mjs";

test("filter values: one value reads as before; commas list values, a leading ! leaves them out, a backslash escapes", () => {
  assert.deepEqual(parseFilterValue("m1"), { values: ["m1"], exclude: false });
  assert.deepEqual(parseFilterValue(" m2 , m1,m2 "), { values: ["m2", "m1"], exclude: false });
  assert.deepEqual(parseFilterValue("!m1,m2"), { values: ["m1", "m2"], exclude: true });
  assert.deepEqual(parseFilterValue(429), { values: ["429"], exclude: false });
  assert.equal(parseFilterValue(""), null);
  assert.equal(parseFilterValue("!"), null);
  assert.equal(parseFilterValue(undefined), null);
  for (const [values, exclude] of [
    [["a,b"], false],
    [["!bang"], false],
    [["!bang", "x"], true],
    [["back\\slash"], false],
  ]) {
    const raw = formatFilterValue(values, exclude);
    assert.deepEqual(parseFilterValue(raw), { values: [...values].sort(), exclude }, raw);
  }
  assert.equal(formatFilterValue(["m2", "m1", "m2"]), "m1,m2");
  assert.equal(formatFilterValue(["m1"], true), "!m1");
  assert.equal(formatFilterValue([]), "");
});

test("filter values: matching, the one selected value, and their names", () => {
  const any = filterMatcher("m1,m2");
  assert.deepEqual(["m1", "m2", "m3"].map(any), [true, true, false]);
  const but = filterMatcher("!m1");
  assert.deepEqual(["m1", "m2", ""].map(but), [false, true, true]);
  assert.equal(filterMatcher("A/X@Y", true)("a/x@y"), true);
  assert.equal(filterMatcher(""), null);
  assert.equal(onlyFilterValue("k1"), "k1");
  assert.equal(onlyFilterValue("k1,k2"), "");
  assert.equal(onlyFilterValue("!k1"), "");
  withLang("en", () => {
    const name = (id) => id.toUpperCase();
    assert.equal(filterText("a,b,c", name), "A, B +1");
    assert.equal(filterText("!a", name), "not A");
    assert.equal(filterCondition("Model", "a", name), "Model=A");
    assert.equal(filterCondition("Model", "!a", name), "Model≠A");
    assert.equal(filterCondition("Model", "a,b", name), "Model ∈ {A, B}");
    assert.equal(filterCondition("Model", "!a,b", name), "Model ∉ {A, B}");
  });
});

test("filters: every dimension takes any of several values or all but some, and the page gets them in one spelling", async () => {
  const now = Date.now() - HOUR;
  const rows = [
    req(now, { model: "m1", cost: 1 }),
    req(now + 1, { model: "m2", cost: 2 }),
    req(now + 2, { model: "m3", cost: 4, status: 429 }),
  ];
  const ledger = ledgerOf(rows);
  const costOf = async (query) => {
    const s = await build(
      stubMagpie(),
      ledger,
      "analysis",
      new URLSearchParams(`period=7d&rows=model&cols=none&${query}`),
    );
    return { cost: s.data.total.cost, filter: s.filter };
  };
  assert.equal((await costOf("model=m1")).cost, 1);
  const any = await costOf("model=m3,m1");
  assert.equal(any.cost, 5);
  assert.equal(any.filter.model, "m1,m3");
  assert.equal((await costOf("model=!m1")).cost, 6);
  assert.equal((await costOf("model=!m1,m2")).cost, 4);
  assert.equal((await costOf("status=!429")).cost, 3);
  assert.equal((await costOf("model=m1,m3&status=!429")).cost, 1);
});

test("filters: the view cache keys each spelling of a filter apart", () => {
  const key = (s) => viewDataKey(new URLSearchParams(s));
  const keys = new Set([key("model=m1"), key("model=!m1"), key("model=m1,m2"), key("model=!m1,m2")]);
  assert.equal(keys.size, 4);
  assert.equal(key("model=m1&lang=en"), key("model=m1&lang=zh"));
});

test("filters: a key's detail on Usage needs exactly one key; quota-only accounts follow provider exclusions", async () => {
  const now = Date.now() - HOUR;
  const rows = [req(now, { callerKeyId: "k1" }), req(now + 1, { callerKeyId: "k2", callerKeyName: "K2" })];
  const usageOf = async (query) =>
    (await build(stubMagpie(), ledgerOf(rows), "usage", new URLSearchParams(`period=7d&${query}`))).data;
  assert.ok((await usageOf("callerKey=k1")).key);
  assert.equal((await usageOf("callerKey=k1,k2")).key, undefined);
  assert.equal((await usageOf("callerKey=!k1")).key, undefined);
  assert.equal((await usageOf("callerKey=k1,k2")).kpi.calls, 2);

  const magpie = stubMagpie({
    quotas: async () => ({
      data: [
        { provider: "codex", kind: "subscription", user: "c@x", windows: [{ name: "5h", used: 10 }] },
        { provider: "gemini", kind: "subscription", user: "g@x", windows: [{ name: "Day", used: 20 }] },
      ],
    }),
  });
  const accountsOf = async (query) =>
    (await build(magpie, ledgerOf(rows), "accounts", new URLSearchParams(`period=7d&${query}`))).data.accounts;
  assert.deepEqual((await accountsOf("provider=!codex")).map((a) => a.id).sort(), ["claude/x@a", "gemini/g@x"]);
  assert.deepEqual((await accountsOf("provider=codex,gemini")).map((a) => a.id).sort(), ["codex/c@x", "gemini/g@x"]);
  const keyed = await accountsOf("callerKey=!k2");
  assert.equal(keyed.find((a) => a.id === "claude/x@a").calls, 1);
});

test("filters: the trace's requests match lists and exclusions, and none does a filter the trace cannot tell", () => {
  const route = (id, model) => ({ id, time: new Date().toISOString(), model, callerKey: "k1", done: true });
  const tr = { routes: [route(1, "m1"), route(2, "m2"), route(3, "m3")] };
  assert.deepEqual(
    traceRoutes(tr, { model: "m1,m3" }).map((r) => r.id),
    [3, 1],
  );
  assert.deepEqual(
    traceRoutes(tr, { model: "!m1" }).map((r) => r.id),
    [3, 2],
  );
  assert.deepEqual(traceRoutes(tr, { model: "m1", stop: "end" }), []);
});

test("filters: the AI tools take lists, key names in them, and exclusions", async () => {
  const now = Date.now() - HOUR;
  const rows = [
    req(now, { model: "m1", cost: 1 }),
    req(now + 1, { model: "m2", cost: 2, callerKeyId: "k2", callerKeyName: "Team two" }),
    req(now + 2, { model: "m3", cost: 4 }),
    req(now - 8 * DAY, { model: "m1", cost: 8 }),
  ];
  const ctx = { magpie: stubMagpie(), ledger: ledgerOf(rows), bin: "" };
  const pivot = (args) => executeReadTool("pivot_usage", { period: "7d", row: "model", ...args }, ctx);
  const ids = (res) => res.rows.map((r) => r.id).sort();
  assert.deepEqual(ids(await pivot({ model: "m1,m2" })), ["m1", "m2"]);
  assert.deepEqual(ids(await pivot({ model: ["m2", "m3"] })), ["m2", "m3"]);
  assert.deepEqual(ids(await pivot({ model: "!m1" })), ["m2", "m3"]);
  assert.deepEqual(ids(await pivot({ callerKey: "!Team two" })), ["m1", "m3"]);
  assert.equal((await pivot({ callerKey: "k1,team two" })).scope.callerKey, "k1,k2");
  const usage = await executeReadTool("query_usage", { period: "7d", model: "!m3" }, ctx);
  assert.equal(usage.kpi.costUsd, 3);
  assert.equal(usage.compare.prevCostUsd, 8);
});

test("filters: a value is named by its option, an unknown one by its id, and a session by 8 characters of its id", () => {
  const lists = { model: [{ id: "m1", name: "Model One" }] };
  assert.equal(filterValueName(lists, "model")("m1"), "Model One");
  assert.equal(filterValueName(lists, "model")("m9"), "m9");
  assert.equal(filterValueName(undefined, "provider")("claude"), "claude");
  assert.equal(filterValueName(lists, "session")("sess-1234567890abcdef"), "sess-123");
  const named = { "sess-1234567890abcdef": "Mend the net", "sub-1": "Find the leak" };
  assert.equal(filterValueName(lists, "session", null, named)("sess-1234567890abcdef"), "Mend the net");
  assert.equal(filterValueName(undefined, "subagent", null, named)("sub-1"), "Find the leak");
  assert.equal(filterValueName(undefined, "subagent", null, named)("sub-2"), "sub-2");
});

test("filters: the AI snapshot names every value of a list and marks values left out", () => {
  const ctx = withLang("en", () =>
    buildViewportContext({
      view: "usage",
      filter: { range: "today", callerKey: "k1,k2", model: "!m1", provider: "claude" },
      lists: { callerKey: [{ id: "k1", name: "team-a" }], model: [{ id: "m1", name: "Model One" }] },
    }),
  );
  assert.match(ctx.summary, /Active filters: Gateway key ∈ \{team-a, k2\}, Model≠Model One, Provider=claude/);
  assert.deepEqual(ctx.pills.slice(2), ["team-a, k2", "not Model One", "claude"]);
});

test("filters: the page escapes every id it puts in a filter, so a comma or a leading ! in an id stays part of it", () => {
  const root = new URL("../src/ui/", import.meta.url).pathname;
  const files = fs.readdirSync(root, { recursive: true }).filter((f) => f.endsWith(".tsx"));
  const raw = new RegExp(`\\b(${FILTERS.join("|")})\\s*:\\s*[\\w.?]+\\.id\\b`);
  const found = [];
  for (const f of files) {
    const lines = fs.readFileSync(path.join(root, f), "utf8").split("\n");
    for (const [i, line] of lines.entries()) if (raw.test(line)) found.push(`${f}:${i + 1}`);
  }
  assert.deepEqual(found, []);
  assert.deepEqual(parseFilterValue(filterValueOf("!a,b")), { values: ["!a,b"], exclude: false });
});
