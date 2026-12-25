// The verdict on a provider's accounts (src/server/views/pools.ts): what they used and let lapse a day, how long none
// had quota, and whether one account fewer would have held the load.
import assert from "node:assert/strict";
import { test } from "node:test";
import { poolsOf } from "../src/server/views/pools.ts";

const HOUR = 3600000;
const DAY = 24 * HOUR;
const now = Date.parse("2026-12-20T00:00:00Z");
const iso = (t) => new Date(t).toISOString();

/** Finished weeks up to now, oldest first, by their peaks; `o` adds to each. */
const weeks = (peaks, price = 1, o = {}) =>
  peaks.map((peak, i) => ({
    start: iso(now - (peaks.length - i) * 7 * DAY),
    end: iso(now - (peaks.length - i - 1) * 7 * DAY),
    peak,
    cost: 0,
    outside: 0,
    perPoint: price,
    ...o,
  }));

const member = (pastCycles, o = {}) => ({
  provider: "claude",
  providerName: "Claude",
  plan: "Max",
  windows: [{ name: "7 days", used: 0, stops: true }],
  cycle: null,
  pastCycles,
  lines: [{ name: "7 days", points: [{ at: iso(now - 25 * DAY), left: 90, resetsAt: iso(now) }] }],
  ...o,
});

/** Readings: some left, nothing left from `from` until the reset at `to`. */
const outFrom = (from, to, name = "7 days") => ({
  name,
  points: [
    { at: iso(now - 25 * DAY), left: 90, resetsAt: iso(to) },
    { at: iso(from), left: 0, resetsAt: iso(to) },
    { at: iso(to + HOUR), left: 100, resetsAt: iso(to + 7 * DAY) },
  ],
});

/** The pools of `members`, no account having left. */
const pools = (...members) => poolsOf(members, [], now);

const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} is not ${b}`);

test("one account fewer would do where the others let more lapse than the least used one took, with some margin", () => {
  const [pool] = pools(member(weeks([40, 40])), member(weeks([50, 50])), member(weeks([30, 30])));
  assert.deepEqual([pool.verdict, pool.accounts, pool.known], ["fewer", 3, 3]);
  near(pool.used, 120 / 7);
  near(pool.left, 180 / 7);
  near(pool.least, 30 / 7);
  near(pool.room, 110 / 7);
  // The others' 45 points would hold 40 only if the load came evenly.
  assert.equal(pools(member(weeks([40])), member(weeks([55])))[0].verdict, "tight");
  assert.equal(pools(member(weeks([80])), member(weeks([90])))[0].verdict, "tight");
  assert.equal(pools(member(weeks([80])))[0].verdict, "enough");
  assert.equal(pools(member(weeks([20])))[0].verdict, "ample");
});

test("what was left at an early reset did not lapse", () => {
  const [pool] = pools(member(weeks([60], 1, { early: true })), member(weeks([90])));
  near(pool.left, 10 / 7);
});

test("a week too little used for a price of its own takes its account's, else its plan's, and none is made up", () => {
  const idle = weeks([2], null);
  const [own] = pools(member(idle, { cycle: { window: "7 days", reckonedBy: 3 } }));
  near(own.left, (98 * 3) / 7);
  const [plan] = pools(member(idle), member(weeks([80], 2)));
  near(plan.left, (98 * 2 + 20 * 2) / 7);
  assert.equal(plan.verdict, "fewer");
  const [other] = pools(member(idle, { plan: "Pro" }), member(weeks([80], 2)));
  assert.deepEqual([other.known, other.verdict], [1, "unknown"]);
  assert.deepEqual(pools(member(idle)), []);
});

test("an account without a finished week leaves the verdict open", () => {
  const [pool] = pools(member(weeks([40])), member([]));
  assert.deepEqual([pool.accounts, pool.known, pool.verdict], [2, 1, "unknown"]);
  const short = [{ ...weeks([40])[0], start: iso(now - 3 * DAY) }];
  assert.deepEqual(pools(member(short)), []);
});

test("the accounts are too few when all were used up at once for long; one of them being used up is no shortage", () => {
  const a = outFrom(now - 5 * DAY, now - 3 * DAY);
  const b = outFrom(now - 4 * DAY, now - 2 * DAY);
  const [both] = pools(member(weeks([99]), { lines: [a] }), member(weeks([98]), { lines: [b] }));
  assert.equal(both.verdict, "short");
  near(both.outHours, 24);
  near(both.days, 25);
  const [one] = pools(member(weeks([99]), { lines: [a] }), member(weeks([30])));
  assert.deepEqual([one.outHours, one.verdict], [0, "tight"]);
  // An hour or more without any account is not enough for too few, but speaks against one fewer.
  const c = outFrom(now - 3 * DAY - 2 * HOUR, now - 2 * DAY);
  const [some] = pools(member(weeks([20]), { lines: [a] }), member(weeks([20]), { lines: [c] }));
  near(some.outHours, 2);
  assert.equal(some.verdict, "tight");
});

test("providers are apart, the most used first", () => {
  const codex = { provider: "codex", providerName: "ChatGPT" };
  assert.deepEqual(
    pools(member(weeks([10])), member(weeks([90]), codex)).map((p) => [p.name, p.accounts]),
    [
      ["ChatGPT", 1],
      ["Claude", 1],
    ],
  );
});

test("the running cycle counts toward the use, not toward what lapsed", () => {
  const windows = [{ name: "7 days", used: 20, stops: true }];
  const running = { windows, cycle: { window: "7 days", from: 5, reckonedBy: 2 } };
  const [pool] = pools(member(weeks([60]), running));
  near(pool.used, (60 + 15 * 2) / 7);
  near(pool.left, 40 / 7);
  const [unstarted] = pools(member(weeks([60]), { windows }));
  near(unstarted.used, (60 + 20) / 7);
  const several = [...windows, { name: "5 hours", used: 1, stops: true }];
  assert.deepEqual(pools(member(weeks([60]), { windows: several })), []);
});

test("a window of one model used up leaves the account usable", () => {
  const fable = (from) => [outFrom(now - 12 * HOUR, now - 6 * HOUR), outFrom(from, now - DAY, "7 days · Fable")];
  const [pool] = pools(
    member(weeks([50]), { lines: fable(now - 6 * DAY) }),
    member(weeks([50]), { lines: fable(now - 5 * DAY) }),
  );
  near(pool.outHours, 6);
});

test("the accounts are judged since one joined or was last used before it left, once that is about a week ago", () => {
  const used = (at) => ({
    provider: "claude",
    lines: [
      {
        name: "7 days",
        points: [
          { at: iso(at - HOUR), left: 50 },
          { at: iso(at), left: 40 },
          { at: iso(now), left: 40 },
        ],
      },
    ],
  });
  const both = [member(weeks([40, 50])), member(weeks([40, 50]))];
  const [before] = poolsOf(both, [used(now - 7 * DAY)], now);
  near(before.days, 7);
  near(before.used, 100 / 7);
  assert.equal(before.verdict, "tight");
  const [just] = poolsOf(both, [used(now - 2 * DAY)], now);
  assert.deepEqual([just.settled, just.verdict], [false, "unknown"]);
  assert.equal(poolsOf(both, [{ ...used(now - 2 * DAY), provider: "codex" }], now)[0].settled, true);
  const young = { lines: [{ name: "7 days", points: [{ at: iso(now - 3 * DAY), left: 90 }] }] };
  assert.equal(pools(both[0], member(weeks([50]), young))[0].settled, false);
});
