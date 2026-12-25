// What is usual for the range Usage shows, by the days before it, and how the page and the assistant's snapshot say how
// the range compares.
import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "../src/server/build.ts";
import { withLang } from "../src/server/lang.ts";
import { usualMiss } from "../src/server/views/usage.ts";
import { quantile } from "../src/server/views/usual.ts";
import { splitText, standingOf, usualReading } from "../src/shared/usualText.ts";
import { buildViewportContext } from "../src/shared/viewport.ts";
import { atNoon, DAY, HOUR, ledgerOf, req, stubMagpie } from "./fixtures.mjs";

const usageOf = async (rows, query) =>
  (await build(stubMagpie(), ledgerOf(rows), "usage", new URLSearchParams(query))).data;
const modelsOf = (d) => d.models.map(({ id, name, cost }) => ({ id, name, value: cost }));
const readingOf = (d, range) => withLang("en", () => usualReading(d, range, "cost", "model", modelsOf(d)));

test("a quantile is what a new value falls below that often, and never beyond the values there are", () => {
  const values = [14, 3, 9, 1, 12, 5, 7, 2, 10, 4, 13, 6, 11, 8];
  assert.deepEqual(
    [0.1, 0.25, 0.5, 0.9].map((p) => Math.round(quantile(values, p) * 1e6) / 1e6),
    [1.5, 3.75, 7.5, 13.5],
  );
  assert.deepEqual([quantile([4, 2], 0.1), quantile([4, 2], 0.9)], [2, 4]);
});

/** Of each of `days` days before noon today: a request at 10:00 of the day's number as cost, and one at 18:00 of 100. */
const history = (days, more = {}) =>
  Array.from({ length: days }, (_, k) => k + 1).flatMap((n) => [
    req(Date.now() - n * DAY - 2 * HOUR, { cost: n, ...more }),
    req(Date.now() - n * DAY + 6 * HOUR, { cost: 100, ...more }),
  ]);

test("today so far is held against the days before by the same time, and its end reckoned from how they went on", async (t) => {
  atNoon(t);
  const today = [req(Date.now() - 2 * HOUR, { cost: 2 }), req(Date.now() - 2 * HOUR, { cost: 18, model: "m2" })];
  const d = await usageOf([...history(14), ...today], "period=today");
  const { usual } = d;
  assert.equal(usual.days, 14);
  assert.deepEqual(usual.total.cost, { lo: 1.5, mid: 7.5, hi: 13.5, below: 14 });
  assert.deepEqual(usual.total.calls, { lo: 1, mid: 1, hi: 1, below: 14 });
  assert.deepEqual(usual.day.cost, { lo: 120, mid: 120, hi: 120 });
  const times = [...d.buckets.map((b) => b.time), ...usual.ahead];
  assert.equal(usual.buckets.cost.length, times.length);
  const at = (hour) => usual.buckets.cost[times.findIndex((x) => x.endsWith(`T${hour}:00`))];
  assert.deepEqual(at("10"), { lo: 1.5, mid: 7.5, hi: 13.5, from: 3.75, to: 11.25 });
  assert.equal(at("18").mid, 100);
  assert.ok(usual.ahead.some((x) => x.endsWith("T18:00")) && usual.ahead.at(-1).endsWith("T23:00"));
  assert.deepEqual(usual.items.model.m1.cost, { lo: 1.5, mid: 7.5, hi: 13.5 });
  assert.equal(usual.items.model.m2, null, "not used on any day before");

  assert.deepEqual(readingOf(d, "today"), {
    standing: "above",
    main: "$20 so far, above the usual $1.50–$14 by this time; 14 of the 14 days before had less.",
    more: [
      "Most of it is m2: $18, not used in the days before.",
      "If the rest of the day goes as usual, it comes to $120.",
    ],
  });
  const { summary } = withLang("en", () =>
    buildViewportContext({ view: "usage", filter: { range: "today" }, data: d }),
  );
  assert.match(summary, /^- Cost against the usual: \$20 so far, above the usual/m);
});

test("yesterday is held against the same hours, with nothing still to come", async (t) => {
  atNoon(t);
  const d = await usageOf(history(15), "period=yesterday");
  assert.equal(d.kpi.cost, 101);
  assert.deepEqual([d.usual.total.cost.mid, d.usual.total.cost.below], [108.5, 0]);
  assert.deepEqual([d.usual.day, d.usual.ahead], [undefined, []]);
  const { standing, main, more } = readingOf(d, "yesterday");
  assert.deepEqual([standing, more], ["below", []]);
  assert.match(main, /^\$101, below the usual \$\d+–\$\d+ for these hours; 0 of the 14 days before had less\.$/);
});

test("days before the first use have no say, and fewer than a week of them say nothing", async (t) => {
  atNoon(t);
  const now = req(Date.now() - HOUR, { cost: 5 });
  assert.equal((await usageOf([...history(9), now], "period=today")).usual.days, 9);
  const few = await usageOf([...history(6), now], "period=today");
  assert.equal(few.usual, undefined);
  assert.equal(readingOf(few, "today"), null);

  // A filter's values have a past of their own; a model used on a few of the days has no range yet.
  const rows = [...history(14), ...history(3, { model: "m2" }), now, { ...now, route_id: -1, model: "m2" }];
  assert.equal((await usageOf(rows, "period=today&model=m2")).usual, undefined);
  const d = await usageOf(rows, "period=today");
  assert.equal(d.usual.items.model.m2, undefined);
});

test("a range by day names the days that came to more than usual, today left out as it goes on", async (t) => {
  atNoon(t);
  const rows = Array.from({ length: 40 }, (_, n) => req(Date.now() - n * DAY, { cost: n === 3 || n === 0 ? 50 : 5 }));
  const d = await usageOf(rows, "period=7d");
  assert.equal(d.bucket, "day");
  assert.equal(d.usual.total, undefined);
  const spike = d.buckets.at(-4).time.slice(5);
  assert.deepEqual(readingOf(d, "7d"), {
    standing: "",
    main: `1 of ${d.buckets.length - 1} days came to more than usual: ${spike}.`,
    more: [],
  });
  const calm = await usageOf(rows, "period=7d&model=m1&callerKey=k1");
  assert.deepEqual(calm.usual.buckets.cost, d.usual.buckets.cost, "the filters every row passes change nothing");
});

test("sessions and subagents, new every day, have no usual of their own, and their split is summed up", async (t) => {
  atNoon(t);
  const at = Date.now() - HOUR;
  const sessions = Array.from({ length: 12 }, (_, k) => req(at, { session: `session-${k}`, cost: k < 2 ? 45 : 1 }));
  const subs = [
    req(at, { session: "session-0", subagent: "a1", cost: 6 }),
    req(at, { session: "session-0", subagent: "a2", cost: 3 }),
    req(at, { session: "session-1", subagent: "a3", cost: 1 }),
  ];
  const d = await usageOf([...history(14), ...sessions, ...subs], "period=today&trend=session");
  assert.equal(d.usual.items.session, undefined);
  assert.deepEqual(d.trend.core, { count: 12, few: 2 });
  assert.equal(
    withLang("en", () => splitText(d)),
    "2 of the 12 sessions make up 80% of the cost.",
  );
  const s = await usageOf([...history(14), ...sessions, ...subs], "period=today&trend=subagent");
  assert.equal(
    withLang("en", () => splitText(s)),
    "3 subagents came to $10.00 (9%) in 2 sessions, $9.00 of it in “session-”.",
  );
  assert.deepEqual(
    s.trend.items.map((x) => [x.id, x.session]),
    [
      ["", undefined],
      ["a1", "session-0"],
      ["a2", "session-0"],
      ["a3", "session-1"],
    ],
  );
  const few = await usageOf(sessions.slice(0, 5), "period=today&trend=session");
  assert.equal(
    withLang("en", () => splitText(few)),
    "",
    "of a few sessions the ranking says it all",
  );
});

test("a value stands above or below its range only beyond the range's ends", () => {
  const range = { lo: 2, mid: 5, hi: 9 };
  assert.deepEqual(
    [1.9, 2, 9, 9.1].map((v) => standingOf(v, range)),
    ["below", "within", "within", "above"],
  );
  assert.equal(standingOf(1, null), "");
});

test("projections are as far off as those made on the days before had been, once there are enough of them", () => {
  assert.equal(usualMiss(Array(40).fill(3), 5), 1, "a steady spend came true");
  // From 1 to 4 a day halfway: what was projected before it came to a fourth of what followed.
  const step = [...Array(20).fill(1), ...Array(20).fill(4)];
  assert.ok(usualMiss(step, 10) > 1.5 && usualMiss(step, 10) <= 4);
  assert.equal(usualMiss(Array(20).fill(3), 10), null, "four projections tell nothing");
  assert.equal(usualMiss(Array(40).fill(0), 5), null);
});
