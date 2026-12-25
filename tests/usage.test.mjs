import assert from "node:assert/strict";
import { test } from "node:test";
import { build, ledgerSpans } from "../src/server/build.ts";
import { withLang } from "../src/server/lang.ts";
import { Ledger } from "../src/server/ledger.ts";
import { viewContext } from "../src/server/views/filter.ts";
import { monthProjection } from "../src/server/views/usage.ts";
import { fmtMoney } from "../src/shared/format.ts";
import { viewDataKey } from "../src/shared/params.ts";
import { buildViewportContext } from "../src/shared/viewport.ts";
import { DAY, HOUR, ledgerOf, req, stubMagpie } from "./fixtures.mjs";

/** Ten effort values e0–e9; e{i} has 10 − i requests of cost 1, so e8 and e9 rank below the chart's top 8. */
function efforts() {
  const now = Date.now() - HOUR;
  const rows = [];
  for (let i = 0; i < 10; i++) {
    for (let k = 0; k < 10 - i; k++) rows.push(req(now - (i * 10 + k) * 60_000, { effort: `e${i}` }));
  }
  return ledgerOf(rows);
}

const usageOf = async (l, query) => (await build(stubMagpie(), l, "usage", new URLSearchParams(query))).data;

test("usage trend split by another dimension: the buckets carry it for the values the chart draws, and the rest is summed", async () => {
  const l = efforts();
  const d = await usageOf(l, "period=7d&trend=effort");
  const drawn = ["e0", "e1", "e2", "e3", "e4", "e5", "e6", "e7"];
  assert.equal(d.trend.dim, "effort");
  assert.deepEqual(
    d.trend.items.map((x) => [x.id, x.cost, x.calls]),
    drawn.map((id, i) => [id, 10 - i, 10 - i]),
  );
  assert.deepEqual(d.trend.rest, { count: 2, cost: 3, calls: 3, tokens: 3 * 105 });
  const inBuckets = new Map();
  for (const b of d.buckets) {
    for (const [id, v] of Object.entries(b.effort)) inBuckets.set(id, (inBuckets.get(id) || 0) + v.cost);
    for (const dim of ["callerKey", "model", "provider", "account", "agent"]) assert.equal(typeof b[dim], "object");
  }
  assert.deepEqual([...inBuckets.keys()].sort(), drawn);
  assert.equal(inBuckets.get("e0"), 10);

  for (const trend of ["model", "day", "nope", ""]) {
    const plain = await usageOf(l, `period=7d&trend=${trend}`);
    assert.equal(plain.trend, undefined, trend);
    assert.ok(
      plain.buckets.every((b) => !("effort" in b)),
      trend,
    );
  }
});

test("the trend split is view data: the service and page caches key Usage by it", () => {
  assert.notEqual(
    viewDataKey(new URLSearchParams("view=usage&trend=effort")),
    viewDataKey(new URLSearchParams("view=usage")),
  );
});

test("usage rankings send only the figures the page and the AI read", async () => {
  const l = efforts();
  const d = await usageOf(l, "period=7d&trend=effort");
  const ranked = ["calls", "cost", "errors", "id", "name", "tokens"];
  const fields = (rows) => [...new Set(rows.flatMap((x) => Object.keys(x)))].sort();
  assert.deepEqual(fields(d.keys), [
    ...["avgCost", "calls", "cost", "deleted", "errors", "hitRate", "id", "name", "prevCost", "rejected"],
    ...["tokens", "topModel"],
  ]);
  assert.deepEqual(fields(d.models), [
    "avgCost",
    "calls",
    "cost",
    "errors",
    "hitRate",
    "id",
    "name",
    "prevCost",
    "tokens",
  ]);
  assert.deepEqual(fields(d.providers), ranked);
  assert.deepEqual(fields(d.agents), ranked);
  assert.deepEqual(fields(d.accounts), [...ranked, "extra"].sort());
  assert.deepEqual(fields(d.trend.items), [...ranked, "extra"].sort());
});

test("month-end projection: magpie's month by its day clock, the cost so far, and the last two weeks' daily rate for the time left", () => {
  // UTC+8 with days that start at 06:00: magpie's December runs from 2026-11-30T22:00Z to 2026-12-31T22:00Z.
  const at = (iso, o) => req(Date.parse(iso), o);
  const rows = [
    at("2026-11-19T21:00:00Z", { cost: 50 }),
    // 05:30 on 1 December by the wall clock, so still 30 November by magpie's day.
    at("2026-11-30T21:30:00Z", { cost: 100 }),
    at("2026-11-30T22:30:00Z", { cost: 10 }),
    at("2026-12-03T00:00:00Z", { cost: 1000, callerKeyId: "k2" }),
    at("2026-12-04T03:00:00Z", { cost: 4 }),
  ];
  const projection = (now, filters = {}, oldest = "2026-10-01") => {
    const l = new Ledger({ now: () => now, page: async () => ({ rows: [] }) });
    l.adoptClock({ offset: 480, shift: 6 });
    l.merge(rows);
    l.oldest = oldest;
    return monthProjection(l, filters, now);
  };
  const now = Date.parse("2026-12-04T04:00:00Z");
  // The rate is over 20 November to 3 December and today until now: 14.25 days, from 2026-11-19T22:00Z.
  const k1 = projection(now, { callerKey: "k1" });
  assert.deepEqual(k1, {
    month: "2026-12",
    spent: 14,
    dailyRate: 114 / 14.25,
    rateDays: 14.25,
    daysLeft: 27.75,
    projected: 14 + (114 / 14.25) * 27.75,
  });
  const all = projection(now);
  assert.equal(all.spent, 1014);
  assert.equal(all.dailyRate, 1114 / 14.25);
  const young = projection(now, { callerKey: "k1" }, "2026-12-02");
  assert.equal(young.rateDays, 2.25, "the rate is over the days the ledger holds");
  assert.equal(young.dailyRate, 4 / 2.25);
  const lastHour = projection(Date.parse("2026-12-31T21:00:00Z"));
  assert.equal(lastHour.month, "2026-12", "05:00 on 1 January by the wall clock is still 31 December");
  assert.equal(lastHour.daysLeft, 1 / 24);
  assert.equal(projection(Date.parse("2026-12-31T22:00:00Z")).month, "2027-01");
});

test("month-end projection: its range is as wide as projections of the ledger's own past had been off", () => {
  const now = Date.parse("2026-12-16T12:00:00Z");
  const projection = (costs) => {
    const l = new Ledger({ now: () => now, page: async () => ({ rows: [] }) });
    l.adoptClock({ offset: 0, shift: 0 });
    l.merge(costs.map((cost, n) => req(now - n * DAY, { cost })));
    l.oldest = "2026-09-01";
    return monthProjection(l, { callerKey: "k1" }, now);
  };
  const steady = projection(Array(60).fill(2));
  assert.ok(Math.abs(steady.range.hi - steady.projected) < 1e-9 && Math.abs(steady.range.lo - steady.projected) < 1e-9);
  // Two weeks at 1 a day and two at 5, over and over.
  const { spent, projected, range } = projection(Array.from({ length: 90 }, (_, n) => (n % 28 < 14 ? 1 : 5)));
  assert.ok(
    spent < range.lo && range.lo < projected && projected < range.hi,
    JSON.stringify({ spent, projected, range }),
  );
  assert.ok(Math.abs((projected - spent) / (range.lo - spent) - (range.hi - spent) / (projected - spent)) < 1e-9);
  assert.equal(projection(Array(20).fill(2)).range, undefined, "too short a past to tell");
});

test("on the 31st, a row merged into the first hour of magpie's month changes the spans Usage reads", () => {
  const now = Date.parse("2026-12-31T12:00:00Z");
  const l = new Ledger({ now: () => now, page: async () => ({ rows: [] }) });
  l.adoptClock({ offset: 0, shift: 0 });
  l.merge([req(now - HOUR)]);
  const q = new URLSearchParams("period=today");
  const { ui, win } = viewContext(stubMagpie(), l, q, now);
  const spans = ledgerSpans("usage", ui, win, now, q, l.clock);
  const v = l.version;
  assert.equal(l.changedSince(v, spans), false);
  // Before the series order's 30 days, which start at 12:00 on the 1st.
  l.merge([req(Date.parse("2026-12-01T00:30:00Z"))]);
  assert.equal(l.changedSince(v, spans), true);
});

test("Usage carries the month's projection, and the AI snapshot states it", async () => {
  const now = Date.now();
  const l = ledgerOf([req(now - 60_000, { cost: 3 })]);
  const d = await usageOf(l, "period=7d");
  assert.equal(d.month.month, l.date(0).slice(0, 7));
  assert.ok(d.month.projected >= d.month.spent);
  const summary = withLang(
    "en",
    () => buildViewportContext({ view: "usage", filter: { range: "7d" }, data: d }).summary,
  );
  const line = summary.split("\n").find((x) => x.startsWith("- This month"));
  assert.ok(line, summary);
  assert.ok(line.includes(withLang("en", () => fmtMoney(d.month.projected))), line);
});

test("Usage has no alert line and reads no quotas, even while an account needs the reader", async () => {
  const now = Date.now();
  const onHold =
    "Your account is on hold and can't use Claude Code. View details or appeal: https://claude.ai/restricted";
  const held = [1, 2, 3].map((k) => req(now - k * 60_000, { providerAccount: "x@a", status: 403, err: onHold }));
  let quotas = 0;
  const magpie = stubMagpie({
    quotas: async () => {
      quotas += 1;
      return { data: [] };
    },
  });
  const d = (await build(magpie, ledgerOf(held), "usage", new URLSearchParams("period=24h"))).data;
  assert.equal(d.kpi.errors, 3);
  assert.equal("alerts" in d, false);
  assert.equal(quotas, 0);
});

test("a gateway key's recent failures are how its requests ended: a 529 handed on to an account that answered is none", async () => {
  const now = Date.now() - 2 * HOUR;
  const rows = [];
  for (let k = 0; k < 5; k++) {
    const route = 9_400_000 + k;
    rows.push(req(now + k * 60_000, { route_id: route, providerAccount: "y@a", tries: 2 }));
    rows.push(
      req(now + k * 60_000 + 10, {
        route_id: route,
        providerAccount: "x@a",
        status: 529,
        err: "Overloaded",
        handed_on: true,
      }),
    );
  }
  rows.push(req(now + 10 * 60_000, { status: 502, err: "boom" }));
  const d = await usageOf(ledgerOf(rows), "period=24h&callerKey=k1");
  assert.equal(d.kpi.errors, 1);
  assert.equal(d.key.failedTotal, d.kpi.errors);
  assert.deepEqual(
    d.key.failed.map((e) => e.message),
    ["boom"],
  );
});
