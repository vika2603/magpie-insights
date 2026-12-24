// Why a metric changed (views/explain.ts): the slices named as its causes, their figures and what is left over, in the
// Analysis view, the AI snapshot and the explain_change tool.
import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "../src/server/build.ts";
import { withLang } from "../src/server/lang.ts";
import { describeToolCall, executeReadTool, summarizeToolResult } from "../src/server/tools/index.ts";
import { METRICS } from "../src/shared/constants.ts";
import { buildViewportContext } from "../src/shared/viewport.ts";
import { ACCOUNTS } from "./account-names-fixture.mjs";
import { atNoon, DAY, HOUR, ledgerOf, req, stubMagpie } from "./fixtures.mjs";

const analysisOf = async (ledger, query) =>
  (await withLang("en", () => build(stubMagpie(), ledger, "analysis", new URLSearchParams(query)))).data;

/** `n` requests of `o`, a second apart from `t` on. */
const many = (n, t, o) => Array.from({ length: n }, (_, k) => req(t + k * 1000, o));

const slice = (cause) => Object.fromEntries(cause.parts.map((p) => [p.dim, p.id]));

/** Asserts that `a` is `b` but for the rounding of the causes' figures to six digits. */
const near = (a, b, scale, what) => assert.ok(Math.abs(a - b) <= 1e-5 * Math.max(scale, 1e-12), `${what}: ${a} ≠ ${b}`);

/** Repeatable numbers from 0 to below `n`. */
function dice(seed) {
  let x = seed;
  return (n) => {
    x = (x * 48271) % 2147483647;
    return x % n;
  };
}

/** Two days of varied requests: failures, rejections, tries handed on, prices unknown, waits and session files. */
function varied() {
  const roll = dice(7);
  const now = Date.now();
  const out = [];
  for (let k = 0; k < 900; k++) {
    const old = k % 3 === 0;
    const kind = roll(20);
    out.push(
      req(now - (old ? DAY : 0) - HOUR - roll(3000) * 1000, {
        model: `m${roll(old ? 3 : 4)}`,
        callerKeyId: `k${roll(3)}`,
        effort: ["low", "high", ""][roll(3)],
        purpose: ["review", ""][roll(2)],
        in: roll(500),
        out: roll(900),
        cache_read: roll(9000),
        cache_write: roll(700),
        reasoning: roll(50),
        cost: roll(1000) / (old ? 300 : 700),
        ms: 1000 + roll(9000),
        ttft_ms: 100 + roll(800),
        queued_ms: roll(300),
        ...(kind === 0 ? { status: 500, err: "boom" } : {}),
        ...(kind === 1 ? { status: 429, provider: "", providerName: "", providerAccount: "", cost: 0 } : {}),
        ...(kind === 2 ? { handed_on: true, status: 529, err: "overloaded" } : {}),
        ...(kind === 3 ? { priced: false, cost: 0 } : {}),
        ...(kind === 4 ? { source: "log" } : {}),
      }),
    );
  }
  return ledgerOf(out);
}

test("causes: for every metric the causes' parts and the rest add up to the change the table shows, percentiles aside", async (t) => {
  atNoon(t);
  const l = varied();
  for (const metric of METRICS) {
    const d = await analysisOf(l, `period=today&rows=model&cols=none&metric=${metric}`);
    if (/^p\d/.test(metric)) {
      assert.equal(d.causes, undefined, metric);
      continue;
    }
    const { before, now, change, list, rest } = d.causes;
    const scale = Math.max(Math.abs(before), Math.abs(now));
    assert.ok(scale > 0 && change !== 0, `${metric} changes in the test's rows`);
    near(now, d.total[metric], scale, `${metric} now`);
    near(before, d.compare.total, scale, `${metric} before`);
    assert.ok(list.length > 0, `${metric} has causes`);
    near(
      list.reduce((n, x) => n + x.change, rest),
      now - before,
      scale,
      `${metric} parts`,
    );
  }
});

/** Yesterday and today: model big in folder web rose, everything else went on as before. */
function webRose(now = Date.now()) {
  const day = (t, web) => [
    ...many(web, t, { model: "big", session: "s-web", agent: "a1", cost: 2 }),
    ...many(20, t, { model: "big", session: "s-app", agent: "a1", cost: 2 }),
    ...many(20, t, { model: "small", session: "s-web", agent: "a2", cost: 1 }),
    ...many(20, t, { model: "small", session: "s-app", agent: "a2", cost: 1 }),
  ];
  const l = ledgerOf([...day(now - DAY - HOUR, 5), ...day(now - HOUR, 200)]);
  l.noteFolders([
    { session: "s-web", folder: "web" },
    { session: "s-app", folder: "app" },
  ]);
  return l;
}

test("causes: a rise in one model of one folder is named by both, with its own figures, and a filter on it shows them", async (t) => {
  atNoon(t);
  const l = webRose();
  const { causes } = await analysisOf(l, "period=today&rows=callerKey&cols=none");
  assert.deepEqual(causes, {
    before: 90,
    now: 480,
    change: 390,
    list: [
      {
        parts: [
          { dim: "model", id: "big", name: "big", extra: "" },
          { dim: "folder", id: "web", name: "web", extra: "" },
        ],
        before: 10,
        now: 400,
        change: 390,
        callsBefore: 5,
        callsNow: 200,
      },
    ],
    rest: 0,
  });
  const inside = await analysisOf(l, "period=today&rows=callerKey&cols=none&model=big&folder=web");
  assert.deepEqual([inside.compare.total, inside.total.cost], [10, 400]);
  assert.deepEqual(inside.causes.list, [], "every request in it is alike, so nothing explains more");
});

test("causes: slices that moved against each other are both named, also when the total did not move", async (t) => {
  atNoon(t);
  const now = Date.now();
  const l = ledgerOf([
    ...many(100, now - DAY - HOUR, { model: "old", cost: 2 }),
    ...many(100, now - DAY - HOUR, { model: "same", cost: 1 }),
    ...many(100, now - HOUR, { model: "new", cost: 2 }),
    ...many(100, now - HOUR, { model: "same", cost: 1 }),
  ]);
  const { causes } = await analysisOf(l, "period=today");
  assert.equal(causes.change, 0);
  assert.deepEqual(causes.list.map((x) => [slice(x).model, x.change]).sort(), [
    ["new", 200],
    ["old", -200],
  ]);
});

test("causes: neither a session, nor a missing value, nor what every request shares, nor a filtered dimension is named", async (t) => {
  atNoon(t);
  const now = Date.now();
  const rows = (at, n) => many(n, at, { model: "m1", session: `s-${n}`, effort: n > 50 ? "" : "high", stop: "end" });
  const l = ledgerOf([...rows(now - DAY - HOUR, 20), ...rows(now - HOUR, 90)]);
  const { causes } = await analysisOf(l, "period=today");
  assert.equal(causes.change, 70);
  assert.deepEqual(
    causes.list.map((x) => slice(x)),
    [{ effort: "high" }],
    "only the effort no longer used tells the days apart",
  );
  const web = await analysisOf(webRose(now), "period=today&model=big");
  assert.deepEqual(
    web.causes.list.map((x) => slice(x)),
    [{ folder: "web" }],
  );
});

test("causes: a ratio's cause may be new requests far from the ratio before, and needs ten requests", async (t) => {
  atNoon(t);
  const now = Date.now();
  const cached = { model: "m1", in: 0, cache_read: 90, cache_write: 10 };
  const l = ledgerOf([
    ...many(100, now - DAY - HOUR, cached),
    ...many(100, now - HOUR, cached),
    ...many(50, now - HOUR, { model: "cold", in: 100, cache_read: 0, cache_write: 0 }),
    ...many(3, now - HOUR, { model: "rare", in: 5000, cache_read: 0, cache_write: 0 }),
  ]);
  const { causes } = await analysisOf(l, "period=today&metric=hitRate");
  assert.equal(causes.before, 0.9);
  assert.deepEqual(
    causes.list.map((x) => [slice(x), x.before, x.now, x.callsBefore, x.callsNow]),
    [[{ model: "cold" }, null, 0, 0, 50]],
  );
  // 5,000 of the 30,000 prompt tokens lie 0.9 under the ratio before; the rare requests' 15,000 are left over.
  near(causes.list[0].change, (-0.9 * 5000) / 30000, 1, "cold");
  near(causes.rest, (-0.9 * 15000) / 30000, 1, "rest");
});

test("causes: a status is named for failures only", async (t) => {
  atNoon(t);
  const now = Date.now();
  const l = ledgerOf([
    ...many(100, now - DAY - HOUR, { model: "m1" }),
    ...many(60, now - HOUR, { model: "m1" }),
    ...many(20, now - HOUR, { model: "m1", status: 502, err: "bad gateway", cost: 0 }),
    ...many(20, now - HOUR, { model: "m2", status: 502, err: "bad gateway", cost: 0 }),
  ]);
  for (const metric of ["errors", "failureRate"]) {
    const { list } = (await analysisOf(l, `period=today&metric=${metric}`)).causes;
    assert.deepEqual(
      list.map((x) => slice(x)),
      [{ status: "502" }],
      metric,
    );
  }
  const cost = (await analysisOf(l, "period=today&metric=cost")).causes;
  assert.ok(cost.list.every((x) => !("status" in slice(x))));
});

test("causes: a cause that shares records with a larger one leaves them out and says so", async (t) => {
  atNoon(t);
  const now = Date.now();
  const l = ledgerOf([
    ...many(30, now - DAY - HOUR, { model: "m1", effort: "low" }),
    ...many(30, now - DAY - HOUR, { model: "m2", effort: "low" }),
    ...many(30, now - HOUR, { model: "m1", effort: "low" }),
    ...many(30, now - HOUR, { model: "m2", effort: "low" }),
    ...many(300, now - HOUR, { model: "m3", effort: "low" }),
    ...many(100, now - HOUR, { model: "m3", effort: "high" }),
    ...many(40, now - HOUR, { model: "m1", effort: "high" }),
    ...many(40, now - HOUR, { model: "m2", effort: "high" }),
  ]);
  const { list, rest } = (await analysisOf(l, "period=today&metric=calls")).causes;
  assert.deepEqual(
    list.map((x) => [slice(x), x.change, x.overlaps]),
    [
      [{ model: "m3" }, 400, undefined],
      [{ effort: "high" }, 80, true],
    ],
  );
  assert.equal(rest, 0);
});

test("causes: none names records left over from a larger cause where its whole slice moved the other way", async (t) => {
  atNoon(t);
  const now = Date.now();
  // Agent a1 rose by 400 in one model and fell by 12 in each of eight others, each too little for a cause of its own.
  const l = ledgerOf([
    ...many(100, now - DAY - HOUR, { model: "m0", agent: "a2" }),
    ...many(100, now - HOUR, { model: "m0", agent: "a2" }),
    ...many(400, now - HOUR, { model: "big", agent: "a1" }),
    ...Array.from({ length: 8 }, (_, k) => many(12, now - DAY - HOUR, { model: `s${k}`, agent: "a1" })).flat(),
  ]);
  const { list, rest } = (await analysisOf(l, "period=today&metric=calls")).causes;
  assert.deepEqual(
    list.map((x) => [slice(x), x.change]),
    [[{ model: "big" }, 400]],
  );
  assert.equal(rest, -96);
});

test("causes: a value renamed between the periods has the name the table shows", async (t) => {
  atNoon(t);
  const now = Date.now();
  const l = ledgerOf([
    ...many(10, now - DAY - HOUR, { callerKeyId: "k1", callerKeyName: "before" }),
    ...many(10, now - DAY - HOUR, { callerKeyId: "k2", callerKeyName: "other" }),
    ...many(90, now - HOUR, { callerKeyId: "k1", callerKeyName: "after" }),
    ...many(10, now - HOUR, { callerKeyId: "k2", callerKeyName: "other" }),
  ]);
  const d = await analysisOf(l, "period=today&rows=callerKey&cols=none");
  assert.equal(d.rows[0].name, "after");
  assert.deepEqual(
    d.causes.list.map((x) => x.parts.map((p) => p.name)),
    [["after"]],
  );
});

test("causes: absent without a baseline and with every row asked for", async (t) => {
  atNoon(t);
  const l = webRose();
  assert.equal((await analysisOf(l, "period=all")).causes, undefined);
  assert.equal((await analysisOf(l, "period=today&all=1")).causes, undefined);
});

/** Requests of ann's account (alias "work") and bob's: ann's rose today, bob's a week ago. */
function accountsRose(now = Date.now()) {
  const of = (n, t, user) => many(n, t, { providerAccount: `${user}@mail.test`, callerKeyId: "k1" });
  return ledgerOf([
    ...of(10, now - 7 * DAY - HOUR, "ann"),
    ...of(80, now - 7 * DAY - HOUR, "bob"),
    ...of(10, now - DAY - HOUR, "ann"),
    ...of(10, now - DAY - HOUR, "bob"),
    ...of(100, now - HOUR, "ann"),
    ...of(10, now - HOUR, "bob"),
  ]);
}

test("the AI snapshot of an analysis names the causes of the change, accounts by their aliases", async (t) => {
  atNoon(t);
  const names = { version: "1", byId: { "claude/ann@mail.test": { name: "work", ref: "claude/c1" } } };
  const lineOf = (query) =>
    withLang("en", async () => {
      const state = await build(stubMagpie(), accountsRose(), "analysis", new URLSearchParams(query));
      const { summary } = buildViewportContext({ view: "analysis", ...state, names });
      return summary.split("\n").find((x) => x.includes("What made up")) ?? "";
    });
  assert.equal(
    await lineOf("period=today&rows=model"),
    "- What made up the change of +$90.00: Upstream account work (claude/c1) +$90.00 ($10.00 → $100.00)",
  );
  assert.equal(await lineOf("period=all&rows=model"), "");
});

test("explain_change compares with the period before, a week earlier or given days, and names accounts by alias", async (t) => {
  atNoon(t);
  const ledger = accountsRose();
  const ctx = { magpie: stubMagpie({ accounts: async () => ({ data: ACCOUNTS }) }), ledger, bin: "" };
  const run = (args) => withLang("en", () => executeReadTool("explain_change", args, ctx));
  const brief = (res) => res.causes.map((x) => [x.slice.map((p) => p.id).join(), x.change, x.shareOfChangePct]);

  const today = await run({});
  assert.deepEqual([today.metric, today.unit, today.before, today.now, today.change], ["cost", "USD", 20, 110, 90]);
  assert.equal(today.against.label, "Same time yesterday");
  assert.deepEqual(brief(today), [["claude/ann@mail.test", 90, 100]]);
  assert.match(today.causes[0].slice[0].name, /^work \(/);
  assert.equal(today.rest, 0);
  assert.equal(await withLang("en", () => summarizeToolResult("explain_change", today)), "1 cause found");

  const moved = [
    ["claude/ann@mail.test", 90, 450],
    ["claude/bob@mail.test", -70, -350],
  ];
  assert.deepEqual(brief(await run({ against: "week", metric: "calls" })), moved);
  const day = ledger.date(-7);
  assert.deepEqual(brief(await run({ against: `${day}..${day}`, metric: "calls" })), moved);
  assert.deepEqual(brief(await run({ account: "work" })), [], "the account filtered by is no cause");

  assert.match((await run({ period: "all" })).error, /no period before it/);
  assert.match((await run({ metric: "p95Ttft" })).error, /No causes can be found for p95Ttft/);
  await assert.rejects(run({ against: "last month" }), /Unknown baseline: last month/);
  assert.equal(
    await withLang("en", () => describeToolCall("explain_change", { metric: "hitRate", period: "7d" }, "")),
    "Find why cache hit rate changed · Last 7 days",
  );
});
