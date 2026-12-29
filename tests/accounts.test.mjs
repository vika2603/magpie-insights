import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "../src/server/build.ts";
import { REJECTED } from "../src/server/ledger.ts";
import { LOCAL_CLOCK } from "../src/server/util.ts";
import { accountStates, rowNow } from "../src/server/views/accountState.ts";
import { viewContext } from "../src/server/views/filter.ts";
import { pace, quotaBurn, quotaCourse } from "../src/server/views/index.ts";
import { buildCopyPacket } from "../src/server/views/packet.ts";
import { t } from "../src/shared/i18n.ts";
import { atNoon, DAY, HOUR, ledgerOf, req, stubMagpie } from "./fixtures.mjs";

const iso = (ms) => new Date(ms).toISOString();
const accountsOf = async (magpie, rows, query = "period=7d") =>
  (await build(magpie, ledgerOf(rows), "accounts", new URLSearchParams(query))).data;

test("quota burn keeps one cycle whose reset is read a few seconds differently, and drops the cycle before it", () => {
  const now = Date.parse("2026-12-03T12:00:00Z");
  const start = "2026-12-01T00:00:00Z";
  const reset = Date.parse("2026-12-08T00:00:00Z");
  const points = [
    // The previous week, with its own start and reset.
    { at: "2026-11-30T20:00:00Z", left: 5, start: "2026-11-24T00:00:00Z", resetsAt: "2026-12-01T00:00:00Z" },
    { at: "2026-12-03T08:00:00Z", left: 70, start, resetsAt: iso(reset + 2000) },
    { at: "2026-12-03T10:00:00Z", left: 55, start, resetsAt: iso(reset - 1000) },
    { at: "2026-12-03T12:00:00Z", left: 40, start, resetsAt: iso(reset) },
  ];
  const burn = quotaBurn(points, iso(reset), now, LOCAL_CLOCK);
  assert.deepEqual(burn.curve, [30, 45, 60]);
  assert.ok(burn.etaAt, "a fast burn before the reset is forecast");
  assert.equal(Date.parse(burn.start), Date.parse(start));
  assert.deepEqual(
    burn.past.map((c) => c.peak),
    [95],
  );
});

test("a window refilled before its reset has a cycle on each side of the refill, a part refill's from the share it left", () => {
  const start = "2026-12-01T00:00:00Z";
  const reset = "2026-12-08T00:00:00Z";
  const week = (at, used) => ({ at, left: 100 - used, start, resetsAt: reset });
  const points = [
    { at: "2026-11-30T20:00:00Z", left: 5, start: "2026-11-24T00:00:00Z", resetsAt: start },
    week("2026-12-02T00:00:00Z", 40),
    week("2026-12-03T00:00:00Z", 76),
    week("2026-12-03T00:01:00Z", 27),
    week("2026-12-04T00:00:00Z", 94),
    week("2026-12-04T00:02:00Z", 0),
    week("2026-12-05T00:00:00Z", 30),
  ];
  const burn = quotaBurn(points, reset, Date.parse("2026-12-05T01:00:00Z"), LOCAL_CLOCK);
  const spans = burn.past.map((c) => ({ ...c, start: iso(Date.parse(c.start)), end: iso(Date.parse(c.end)) }));
  const at = (t) => iso(Date.parse(t));
  assert.deepEqual(spans, [
    { start: at("2026-11-24T00:00:00Z"), end: at(start), peak: 95 },
    { start: at(start), end: at("2026-12-03T00:01:00Z"), peak: 76, early: true },
    { start: at("2026-12-03T00:01:00Z"), end: at("2026-12-04T00:02:00Z"), peak: 94, from: 27, early: true },
  ]);
  assert.deepEqual(burn.curve, [0, 30]);
  assert.equal(Date.parse(burn.start), Date.parse(start), "the window still resets when it did");
  assert.deepEqual([Date.parse(burn.refill.at), burn.refill.used], [Date.parse("2026-12-04T00:02:00Z"), 0]);
});

test("readings that name no reset, or the unused window to come, within a cycle do not split it", () => {
  const start = "2026-12-01T00:00:00Z";
  const reset = "2026-12-08T00:00:00Z";
  const points = [
    { at: "2026-12-02T00:00:00Z", left: 98, start, resetsAt: reset },
    { at: "2026-12-02T01:00:00Z", left: 100 },
    { at: "2026-12-02T02:00:00Z", left: 97, start, resetsAt: reset },
    { at: "2026-12-02T02:30:00Z", left: 100, start: "2026-12-02T02:30:00Z", resetsAt: "2026-12-09T02:30:00Z" },
    { at: "2026-12-02T02:40:00Z", left: 96, start, resetsAt: reset },
  ];
  const burn = quotaBurn(points, reset, Date.parse("2026-12-02T03:00:00Z"), LOCAL_CLOCK);
  assert.deepEqual([burn.past, burn.refill, burn.curve], [[], null, [2, 3, 4]]);
});

test("a window whose start moves with the reading until it is used has no cycles from then", () => {
  const five = (at, start, used) => ({
    at: iso(at),
    left: 100 - used,
    start: iso(start),
    resetsAt: iso(start + 5 * HOUR),
  });
  const t = Date.parse("2026-12-02T00:00:00Z");
  const points = [
    five(t, t, 0),
    five(t + HOUR, t + HOUR, 0),
    five(t + 2 * HOUR, t + 2 * HOUR, 0),
    five(t + 3 * HOUR, t + 2 * HOUR, 30),
    // Started anew before the reset the readings before named.
    five(t + 6 * HOUR, t + 6 * HOUR, 0),
    five(t + 7 * HOUR, t + 6 * HOUR, 10),
  ];
  const burn = quotaBurn(points, iso(t + 11 * HOUR), t + 8 * HOUR, LOCAL_CLOCK);
  assert.deepEqual(
    burn.past.map((c) => [(Date.parse(c.start) - t) / HOUR, (Date.parse(c.end) - t) / HOUR, c.peak]),
    [[2, 6, 30]],
  );
});

test("accounts: each side of a refill counts its own cost once, and the whole allowance is reckoned from the use since", async () => {
  const now = Math.floor(Date.now() / 1000) * 1000;
  const start = now - 4 * DAY;
  const reset = now + 3 * DAY;
  const refill = now - DAY;
  const week = (at, used) => ({ at: iso(at), left: 100 - used, start: iso(start), resetsAt: iso(reset) });
  const magpie = stubMagpie({
    quotas: async () => ({
      data: [
        {
          provider: "claude",
          kind: "subscription",
          user: "x@a",
          windows: [{ name: "7 days", used: 45, resetsAt: iso(reset) }],
        },
      ],
    }),
    quotasHistory: async () => ({
      data: [
        {
          provider: "claude",
          user: "x@a",
          lines: [
            {
              name: "7 days",
              points: [week(start + HOUR, 1), week(refill - HOUR, 80), week(refill, 25), week(now - HOUR, 45)],
            },
          ],
        },
      ],
    }),
  });
  // A request within each stretch between readings, so that every rise is this magpie's.
  const rows = [req(start + 60000, { cost: 0 }), req(now - 2 * DAY, { cost: 100 }), req(now - 2 * HOUR, { cost: 5 })];
  const a = (await accountsOf(magpie, rows)).accounts.find((x) => x.account === "x@a");
  assert.deepEqual(
    a.pastCycles.map((c) => [Date.parse(c.start), Date.parse(c.end), c.peak, c.cost, c.early]),
    [[start, refill, 80, 100, true]],
  );
  assert.deepEqual([Date.parse(a.cycle.start), a.cycle.from, a.cycle.cost], [refill, 25, 5]);
  assert.equal(a.cycle.perPoint, 0.25, "$5 for the 20% used since");
  assert.equal(a.cycle.left, 55 * 0.25);
  // A day into the four from the refill to the reset, 20 points come to 80, but only 75 were left to use.
  assert.equal(a.cycle.spare, 0);
});

test("accounts: a week that started again before its reset ended early, by the reset magpie used where it recorded one", async () => {
  const now = Math.floor(Date.now() / 60000) * 60000;
  const first = now - 9 * DAY;
  const second = now - 6 * DAY;
  const third = now - 2 * DAY;
  const at = (t, used, from) => ({ at: iso(t), left: 100 - used, start: iso(from), resetsAt: iso(from + 7 * DAY) });
  const magpie = stubMagpie({
    quotas: async () => ({
      data: [
        {
          provider: "codex",
          kind: "subscription",
          user: "x@a",
          windows: [{ name: "7 days", used: 10, resetsAt: iso(third + HOUR + 7 * DAY) }],
          resetsUsed: [{ user: "x@a", at: iso(second - 60000), why: "week", windows: 1 }],
        },
      ],
    }),
    quotasHistory: async () => ({
      data: [
        {
          provider: "codex",
          user: "x@a",
          lines: [
            {
              name: "7 days",
              points: [
                at(first + HOUR, 5, first),
                at(second - 120000, 100, first),
                at(second, 0, second),
                at(second + DAY, 40, second),
                // The new week starts at its first use, an hour after the reset.
                at(third, 0, third),
                at(third + 2 * HOUR, 10, third + HOUR),
              ],
            },
          ],
        },
      ],
    }),
  });
  const a = (await accountsOf(magpie, [req(now - DAY, { cost: 1 })])).accounts.find((x) => x.provider === "codex");
  assert.deepEqual(
    a.pastCycles.map((c) => [Date.parse(c.start), Date.parse(c.end), c.peak, c.early, c.by]),
    [
      [first, second, 100, true, "week"],
      [second, third, 40, true, undefined],
    ],
  );
});

test("accounts: weeks of three accounts of a provider that start again within an hour were reset by the vendor", async () => {
  const now = Math.floor(Date.now() / 60000) * 60000;
  const first = now - 6 * DAY;
  const second = now - 3 * DAY;
  const at = (t, used, from) => ({ at: iso(t), left: 100 - used, start: iso(from), resetsAt: iso(from + 7 * DAY) });
  const byOf = async (minutes) => {
    const users = minutes.map((late, i) => ({ user: `u${i}@a`, from: second + late * 60000 }));
    const magpie = stubMagpie({
      quotas: async () => ({
        data: users.map(({ user, from }) => ({
          provider: "codex",
          kind: "subscription",
          user,
          windows: [{ name: "7 days", used: 10, resetsAt: iso(from + 7 * DAY) }],
        })),
      }),
      quotasHistory: async () => ({
        data: users.map(({ user, from }) => ({
          provider: "codex",
          user,
          lines: [
            { name: "7 days", points: [at(first + HOUR, 30, first), at(from, 0, from), at(from + DAY, 10, from)] },
          ],
        })),
      }),
    });
    const { accounts } = await accountsOf(magpie, []);
    return accounts.filter((x) => x.provider === "codex").map((x) => x.pastCycles.map((c) => c.by));
  };
  assert.deepEqual(await byOf([0, 1, 37]), [["vendor"], ["vendor"], ["vendor"]]);
  assert.deepEqual(await byOf([0, 1, 90]), [[undefined], [undefined], [undefined]]);
});

test("a month named between two cycles, begun within the one before, neither counts nor ends that one early", () => {
  const at = (t, used, start, resetsAt) => ({ at: t, left: 100 - used, start, resetsAt });
  const points = [
    at("2026-11-24T00:00:00Z", 2, "2026-11-23T08:23:11Z", "2026-12-23T08:23:10Z"),
    at("2026-12-23T08:22:15Z", 9, "2026-11-23T08:23:11Z", "2026-12-23T08:23:10Z"),
    at("2026-12-23T08:23:18Z", 0, "2026-11-30T16:00:00Z", "2026-12-31T15:59:59Z"),
    at("2026-12-23T08:26:51Z", 0, "2026-12-23T08:23:11Z", "2027-01-23T08:23:10Z"),
    at("2026-12-24T08:00:00Z", 1, "2026-12-23T08:23:11Z", "2027-01-23T08:23:10Z"),
  ];
  const { past } = quotaBurn(points, "2027-01-23T08:23:10Z", Date.parse("2026-12-24T09:00:00Z"), LOCAL_CLOCK);
  assert.deepEqual(
    past.map((c) => [Date.parse(c.start), Date.parse(c.end), c.peak, c.early]),
    [[Date.parse("2026-11-23T08:23:11Z"), Date.parse("2026-12-23T08:23:10Z"), 9, undefined]],
  );
});

test("accounts: use that shows only in the quota is told apart, and leaves what a percent is worth as it is", async () => {
  const now = Math.floor(Date.now() / 1000) * 1000;
  const start = now - 4 * DAY;
  const reset = now + 3 * DAY;
  const at = (t, used, from = start) => ({
    at: iso(t),
    left: 100 - used,
    start: iso(from),
    resetsAt: iso(from + 7 * DAY),
  });
  const points = [
    at(start - 6 * DAY, 10, start - 7 * DAY),
    at(start - 5 * DAY, 60, start - 7 * DAY),
    at(now - 2 * DAY, 0),
    at(now - DAY, 20),
    at(now - 12 * HOUR, 50),
    at(now - 11 * HOUR, 54),
  ];
  const magpieOf = (used, line) =>
    stubMagpie({
      quotas: async () => ({
        data: [
          {
            provider: "claude",
            kind: "subscription",
            user: "x@a",
            // The start magpie names may still be that of the cycle before.
            windows: [{ name: "7 days", used, resetsAt: iso(reset), holds: { since: iso(start - 7 * DAY) } }],
          },
        ],
      }),
      quotasHistory: async () => ({
        data: [{ provider: "claude", user: "x@a", lines: [{ name: "7 days", points: line }] }],
      }),
    });
  const rows = [
    req(start - 5.5 * DAY, { cost: 100 }),
    // It ran on into the second day's readings; nothing ran in the next stretch until shortly before the last.
    req(now - 1.5 * DAY, { cost: 10 }),
    req(now - 11.5 * HOUR, { cost: 2 }),
  ];
  const of = async (used, line) =>
    (await accountsOf(magpieOf(used, line), rows)).accounts.find((x) => x.account === "x@a");
  const a = await of(54, points);
  assert.equal(Date.parse(a.cycle.start), start);
  assert.deepEqual([a.cycle.cost, a.cycle.outside], [12, 30]);
  assert.equal(a.cycle.perPoint, 12 / 24);
  assert.equal(a.cycle.left, 46 / 2);
  // 54% in four of seven days comes to 94.5% by the reset.
  assert.ok(Math.abs(a.cycle.spare - 5.5) < 0.1, `${a.cycle.spare}`);
  assert.deepEqual(
    a.pastCycles.map((c) => [c.peak, c.cost, c.outside, c.perPoint]),
    [[60, 100, 10, 2]],
  );
  // A cycle too young for its own is reckoned by the one before.
  const young = await of(1, [...points.slice(0, 3), at(now - DAY, 1)]);
  assert.deepEqual([young.cycle.perPoint, young.cycle.reckonedBy, young.cycle.left], [null, 2, 198]);
});

test("a window's course has each allowance's readings up to now, a finished one held until the next, and says when only its ends are known", () => {
  const now = Date.parse("2026-12-20T00:00:00Z");
  const start = now - 2 * DAY;
  const reset = now + 5 * DAY;
  const at = (t, used, from) => ({ at: iso(t), left: 100 - used, start: iso(from), resetsAt: iso(from + 7 * DAY) });
  const points = [
    at(start - 6 * DAY, 5, start - 7 * DAY),
    at(start - 3 * DAY, 40, start - 7 * DAY),
    at(start - 2 * DAY, 60, start - 7 * DAY),
    at(now - DAY, 20, start),
  ];
  const w = { used: 30, start: iso(start), resetsAt: iso(reset) };
  const course = quotaCourse(points, w, 7 * DAY, now - 4 * DAY, now);
  // The first line comes in from the reading before the four days, and stays at 60% until the cycle ends.
  assert.deepEqual(course, {
    length: 7 * DAY,
    parts: [
      [
        [start - 2 * DAY, 60],
        [start, 60],
      ],
      [
        [start, 0],
        [now - DAY, 20],
        [now, 30],
      ],
    ],
  });
  const ends = [
    [
      [start, 0],
      [now, 30],
    ],
  ];
  assert.deepEqual(quotaCourse(undefined, w, 7 * DAY, now - 4 * DAY, now), {
    length: 7 * DAY,
    parts: ends,
    sparse: true,
  });
  // Without a start, the reset tells it.
  assert.deepEqual(quotaCourse([], { ...w, start: null }, 7 * DAY, now - 4 * DAY, now).parts, ends);
  assert.equal(quotaCourse([], { ...w, start: null, resetsAt: null }, 0, now - 4 * DAY, now), null);
  const many = Array.from({ length: 2000 }, (_, i) => at(start + i * 60000, i / 40, start));
  const thin = quotaCourse(many, { ...w, used: 50 }, 7 * DAY, now - 4 * DAY, now).parts;
  assert.ok(thin.length === 1 && thin[0].length <= 74, `${thin[0].length} readings`);
  assert.deepEqual(
    [thin[0][0], thin[0].at(-1)],
    [
      [start, 0],
      [now, 50],
    ],
  );
});

test("a window started again since the last reading has no current curve", () => {
  const now = Date.parse("2026-12-03T12:00:00Z");
  const points = [
    { at: "2026-12-03T06:00:00Z", left: 50, resetsAt: "2026-12-03T08:00:00Z" },
    { at: "2026-12-03T07:00:00Z", left: 30, resetsAt: "2026-12-03T08:00:00Z" },
  ];
  const burn = quotaBurn(points, "2026-12-03T13:00:00Z", now, LOCAL_CLOCK);
  assert.deepEqual(burn.curve, []);
  assert.equal(burn.etaAt, null);
});

const MIN = 60000;
const WEEK_START = "2026-12-03T12:00:00Z";
const WEEK_RESET = "2026-12-10T12:00:00Z";

/** A 7-day window's readings: [time on 2026-12-04 (UTC), used %]. */
const weekLine = (readings) =>
  readings.map(([hm, used]) => ({
    at: `2026-12-04T${hm}Z`,
    left: 100 - used,
    start: WEEK_START,
    resetsAt: WEEK_RESET,
  }));

/** A window's readings [ms, used %] in one cycle from `start` to `reset`. */
const lineOf = (readings, start, reset) =>
  readings.map(([t, used]) => ({
    at: iso(t),
    left: 100 - used,
    start: start === null ? undefined : iso(start),
    resetsAt: iso(reset),
  }));

/** Hours from `now` to a burn's forecast, or null without one. */
const hoursLeft = (burn, now) => (burn?.etaAt ? (Date.parse(burn.etaAt) - now) / HOUR : null);

/** Whether `got` hours is within `share` of `want`. */
const near = (got, want, share) => got !== null && Math.abs(got / want - 1) <= share;

/** Readings every `every` ms from `from` to `to`, rounded to whole points as magpie reads them. */
const readEvery = (from, to, every, usedAt) => {
  const out = [];
  for (let t = from; t <= to; t += every) out.push([t, Math.min(100, Math.round(usedAt(t)))]);
  return out;
};

// On a real gateway, magpie read nothing while an account's 7-day share went from 2% to 20% (its 5-hour window from 8% to 75%),
// then the share reached 24% at 19:47 and stayed there. magpie keeps a line's changes and, last, the latest reading.
const OBSERVED_WEEK = [
  ["06:00:00", 0],
  ["15:54:42", 1],
  ["16:12:26", 2],
  ["18:16:29", 20],
  ["18:23:33", 21],
  ["18:43:12", 22],
  ["19:08:22", 23],
  ["19:47:25", 24],
];
/** The account's readings, each a point of its 5-hour line, up to 22:05:59. */
const OBSERVED_READS = [
  "18:16:29",
  "18:23:33",
  "18:31:58",
  "18:43:12",
  "18:49:47",
  "19:08:22",
  "19:13:31",
  "19:22:41",
  "19:27:32",
  "19:34:06",
  "19:47:25",
  "19:49:44",
  "20:20:33",
  "20:46:18",
  "20:50:59",
  "21:12:28",
  "22:05:59",
];
/** The 7-day line as the plugin reads it at `hm`: its changes so far, then the latest reading. */
const observedWeekAt = (hm) => {
  const shown = OBSERVED_WEEK.filter(([t]) => t <= hm);
  const read = OBSERVED_READS.filter((t) => t <= hm).at(-1);
  if (read > shown.at(-1)[0]) shown.push([read, shown.at(-1)[1]]);
  return weekLine(shown);
};
const observedNow = (hm) => Date.parse(`2026-12-04T${hm}Z`);

test("quota burn on an observed week: a jump magpie read late forecasts while use goes on, and nothing once it stopped", () => {
  const burnAt = (hm) => quotaBurn(observedWeekAt(hm), WEEK_RESET, observedNow(hm), LOCAL_CLOCK);
  // 25 minutes after the jump was read, the share keeps rising.
  assert.ok(burnAt("18:45:00").etaAt, "a forecast while use goes on");
  // The share last rose at 19:47:25; from an hour later on, with readings or without, nothing runs out.
  for (const hm of ["20:48:00", "20:52:00", "21:15:00", "21:50:00", "22:06:30"]) {
    assert.deepEqual([hm, burnAt(hm).etaAt, burnAt(hm).inUse], [hm, null, false]);
  }
});

/** Readings of 2026-12-04 in one cycle of 36 hours, which its last hours pace. */
const DAY_RESET = "2026-12-05T12:00:00Z";
const dayLine = (readings) =>
  lineOf(
    readings.map(([hms, used]) => [Date.parse(`2026-12-04T${hms}Z`), used]),
    Date.parse("2026-12-04T00:00:00Z"),
    Date.parse(DAY_RESET),
  );

test("quota burn: a share flat for two hours after one jump forecasts nothing", () => {
  const flatJumpFlat = dayLine([
    ["12:00:00", 2],
    ["14:00:00", 2],
    ["16:00:00", 2],
    ["17:00:00", 20],
    ["19:00:00", 20],
  ]);
  assert.equal(quotaBurn(flatJumpFlat, DAY_RESET, Date.parse("2026-12-04T19:00:00Z"), LOCAL_CLOCK).etaAt, null);
});

/** Readings every 15 minutes from 09:00 to 12:00, the share rising a point each: 40% to 52%. */
const steadyMorning = () =>
  dayLine(
    Array.from({ length: 13 }, (_, i) => [
      `${String(9 + Math.floor(i / 4)).padStart(2, "0")}:${String((i % 4) * 15).padStart(2, "0")}:00`,
      40 + i,
    ]),
  );

test("quota burn: a steady burn forecasts at the pace of the last 3 hours and says so", () => {
  const burn = quotaBurn(steadyMorning(), DAY_RESET, Date.parse("2026-12-04T12:00:00Z"), LOCAL_CLOCK);
  assert.equal(burn.etaBasis, 3);
  // 4 points an hour leave 48 points for 12 hours.
  assert.equal(hoursLeft(burn, Date.parse("2026-12-04T12:00:00Z")), 12);
});

/** A burn of `reads` as the plugin reads it at `now`: the readings so far, in one cycle from `start` to `reset`. */
const burnAt = (reads, now, start, reset) =>
  quotaBurn(
    lineOf(
      reads.filter(([t]) => t <= now),
      start,
      reset,
    ),
    iso(reset),
    now,
    LOCAL_CLOCK,
  );

test("quota burn: a burn whose readings stop with its use forecasts nothing from an hour after its last rise", () => {
  // Read every 15 minutes to 12:00, a point each: the forecast lasts to 13:00.
  const morningAt = (hms) => quotaBurn(steadyMorning(), DAY_RESET, Date.parse(`2026-12-04T${hms}Z`), LOCAL_CLOCK);
  assert.ok(morningAt("12:59:00").etaAt);
  for (const hms of ["13:01:00", "13:29:00", "13:31:00", "15:00:00"]) {
    assert.deepEqual([hms, morningAt(hms).etaAt, morningAt(hms).inUse], [hms, null, false]);
  }
  // Read every 5 minutes, 4% an hour for 3 hours, then no more readings.
  const t0 = Date.parse("2026-12-04T08:00:00Z");
  const stop = t0 + 3 * HOUR;
  const reads = readEvery(t0 - HOUR, stop, 5 * MIN, (t) => 30 + (4 * (Math.max(t, t0) - t0)) / HOUR);
  assert.ok(burnAt(reads, stop, t0 - 10 * HOUR, t0 + 30 * HOUR).etaAt);
  for (let m = 60; m <= 240; m += 5) {
    assert.deepEqual([m, burnAt(reads, stop + m * MIN, t0 - 10 * HOUR, t0 + 30 * HOUR).etaAt], [m, null]);
  }
});

test("quota burn: a burst that stopped forecasts nothing from an hour after the share last rose", () => {
  // A 40-hour window alone at 40%, read every 5 minutes, rising `b` points over `d` minutes, then flat.
  const t0 = Date.parse("2026-12-04T08:00:00Z");
  for (const [b, d] of [
    [3, 30],
    [5, 60],
    [8, 90],
    [3, 90],
  ]) {
    const reads = readEvery(
      t0 - 3 * HOUR,
      t0 + d * MIN + 5 * HOUR,
      5 * MIN,
      (t) => 40 + (b * Math.min(Math.max(t - t0, 0), d * MIN)) / (d * MIN),
    );
    const lastRise = reads.findLast(([, used], k) => k > 0 && used > reads[k - 1][1])[0];
    for (let m = 60; m <= 240; m += 5) {
      const burn = burnAt(reads, lastRise + m * MIN, t0 - 10 * HOUR, t0 + 30 * HOUR);
      assert.equal(burn.etaAt, null, `${b} points in ${d} minutes, ${m} minutes after the last rise`);
    }
  }
});

test("quota burn: a burst in slow use forecasts while it lasts, and nothing from an hour after it began", () => {
  // A 40-hour window read every 5 minutes to 0.1 point, rising 0.3 points an hour, then 3 points over 30 minutes from
  // t0, then 0.3 an hour again: at that pace it would run out days after its reset.
  const t0 = Date.parse("2026-12-04T08:00:00Z");
  const from = t0 - 4 * HOUR;
  for (const first of [61.8, 88]) {
    const reads = [];
    for (let t = from; t <= t0 + 5 * HOUR; t += 5 * MIN) {
      const burst = (3 * Math.min(Math.max(t - t0, 0), 30 * MIN)) / (30 * MIN);
      reads.push([t, Math.round((first + (0.3 * (t - from)) / HOUR + burst) * 10) / 10]);
    }
    assert.ok(burnAt(reads, t0 + 30 * MIN, t0 - 10 * HOUR, t0 + 30 * HOUR).etaAt, `${first}%: the burst forecasts`);
    for (let m = 60; m <= 300; m += 5) {
      const burn = burnAt(reads, t0 + m * MIN, t0 - 10 * HOUR, t0 + 30 * HOUR);
      assert.equal(burn.etaAt, null, `${first}%, ${m} minutes after the burst began`);
    }
  }
});

test("quota burn: a run-out time passed while the window is in use and not full is now, for an hour after its last rise", () => {
  // A 5-hour window rising 3 points every 5 minutes to 96% at `last`, its last reading: at that pace full 7 minutes on.
  const start = Date.parse("2026-12-04T08:00:00Z");
  const last = start + 3 * HOUR;
  const reads = readEvery(last - HOUR, last, 5 * MIN, (t) => 96 - (36 * (last - t)) / HOUR);
  for (const m of [10, 30, 59]) {
    const now = last + m * MIN;
    const burn = burnAt(reads, now, start, start + 5 * HOUR);
    assert.deepEqual([m, hoursLeft(burn, now), Date.parse(burn.etaUntil)], [m, 0, last + HOUR]);
  }
  assert.equal(burnAt(reads, last + 61 * MIN, start, start + 5 * HOUR).etaAt, null);
});

test("quota burn: from 95% a rise of one point counts, so a slow burn near the top forecasts until it is full", () => {
  // A 40-hour window read every 5 minutes, a point every 150 minutes: 98% from t0 + 75 minutes, full at t0 + 375.
  const t0 = Date.parse("2026-12-04T08:00:00Z");
  const reads = readEvery(t0 - 3 * HOUR, t0 + 375 * MIN, 5 * MIN, (t) => 97 + (t - t0) / (150 * MIN));
  for (let m = 75; m < 375; m += 5) {
    const now = t0 + m * MIN;
    assert.ok(
      burnAt(reads, now, t0 - 10 * HOUR, t0 + 30 * HOUR).etaAt,
      `${m} minutes on, at ${reads.findLast(([t]) => t <= now)[1]}%`,
    );
  }
});

test("quota burn: heavy use that began lately forecasts within 30 minutes, within a quarter of the truth", () => {
  // A 5-hour window at 5% for an hour, then 30% an hour, read every 5 minutes: it runs out 190 minutes in.
  const t0 = Date.parse("2026-12-04T08:00:00Z");
  const fiveStart = t0 - HOUR;
  const five = [
    ...readEvery(fiveStart + 10 * MIN, t0 - MIN, 15 * MIN, () => 5),
    ...readEvery(t0, t0 + 190 * MIN, 5 * MIN, (t) => 5 + (30 * (t - t0)) / HOUR),
  ];
  // A 40-hour window alone at 30%, read every 5 minutes, then 4% an hour: it runs out 17.5 hours in.
  const long = readEvery(t0 - 3 * HOUR, t0 + 3 * HOUR, 5 * MIN, (t) => (t < t0 ? 30 : 30 + (4 * (t - t0)) / HOUR));
  for (const [line, start, reset, out] of [
    [five, fiveStart, fiveStart + 5 * HOUR, 190],
    [long, t0 - 10 * HOUR, t0 + 30 * HOUR, 17.5 * 60],
  ]) {
    for (const m of [30, 45, 60, 90, 120]) {
      const now = t0 + m * MIN;
      const got = hoursLeft(
        quotaBurn(
          lineOf(
            line.filter(([t]) => t <= now),
            start,
            reset,
          ),
          iso(reset),
          now,
          LOCAL_CLOCK,
        ),
        now,
      );
      assert.ok(near(got, (out - m) / 60, 0.25), `${m} minutes in: ${got} h, not ${(out - m) / 60} h`);
    }
  }
});

test("quota burn: a burn from a fixed window's start forecasts within 30 minutes, the start read as 0%", () => {
  // A 5-hour window burning 40% an hour from its start, read every 5 minutes from 2 minutes in: out at 150 minutes.
  const start = Date.parse("2026-12-04T08:00:00Z");
  const reset = start + 5 * HOUR;
  const line = readEvery(start + 2 * MIN, start + 150 * MIN, 5 * MIN, (t) => (40 * (t - start)) / HOUR);
  for (const m of [20, 30, 45]) {
    const now = start + m * MIN;
    const got = hoursLeft(
      quotaBurn(
        lineOf(
          line.filter(([t]) => t <= now),
          start,
          reset,
        ),
        iso(reset),
        now,
        LOCAL_CLOCK,
      ),
      now,
    );
    assert.ok(near(got, (150 - m) / 60, 0.25), `${m} minutes in: ${got} h, not ${(150 - m) / 60} h`);
  }
});

test("quota burn: readings 50 to 70 minutes apart in steady use forecast at every minute, within 30% of the truth", () => {
  // A 40-hour window alone burning 3% an hour from 40%: it runs out 20 hours after `from`.
  const t0 = Date.parse("2026-12-04T08:00:00Z");
  const from = t0 - 6 * HOUR;
  const gaps = [50, 70, 60, 55, 65];
  const reads = [];
  for (let t = from, k = 0; t <= t0 + 6 * HOUR; t += gaps[k++ % gaps.length] * MIN)
    reads.push([t, Math.round(40 + (3 * (t - from)) / HOUR)]);
  const reset = t0 + 30 * HOUR;
  for (let m = 0; m <= 360; m += 10) {
    const now = t0 + m * MIN;
    const got = hoursLeft(
      quotaBurn(
        lineOf(
          reads.filter(([t]) => t <= now),
          t0 - 10 * HOUR,
          reset,
        ),
        iso(reset),
        now,
        LOCAL_CLOCK,
      ),
      now,
    );
    const truth = (from + 20 * HOUR - now) / HOUR;
    assert.ok(near(got, truth, 0.3), `${m} minutes on: ${got} h, not ${truth} h`);
  }
});

test("quota burn: a window alone, read on a timer, forecasts nothing from 45 minutes after its use stops", () => {
  // A 40-hour window read every 5 minutes, 4% an hour for 3 hours, then flat.
  const t0 = Date.parse("2026-12-04T08:00:00Z");
  const stop = t0 + 3 * HOUR;
  const reads = readEvery(
    t0 - HOUR,
    stop + 4 * HOUR,
    5 * MIN,
    (t) => 30 + (4 * (Math.min(Math.max(t, t0), stop) - t0)) / HOUR,
  );
  const reset = t0 + 30 * HOUR;
  const at = (m) => {
    const now = stop + m * MIN;
    return quotaBurn(
      lineOf(
        reads.filter(([t]) => t <= now),
        t0 - 10 * HOUR,
        reset,
      ),
      iso(reset),
      now,
      LOCAL_CLOCK,
    );
  };
  assert.ok(at(0).etaAt);
  for (const m of [45, 60, 120, 240]) assert.deepEqual([m, at(m).etaAt], [m, null]);
});

test("quota burn: a week is paced over a day, so a busy half hour forecasts nothing and steady use its run-out", () => {
  const now = Date.parse("2026-12-04T12:00:00Z");
  // 25% over two and a half days, then 3 points in the last half hour: at that rate it would be full in 12 hours.
  const start = now - 2.5 * DAY;
  const reset = now + 4.5 * DAY;
  const calm = readEvery(start + HOUR, now - 30 * MIN, HOUR / 2, (t) => (25 * (t - start)) / (now - start));
  const busy = burnAt([...calm, [now - 15 * MIN, 26], [now, 28]], now, start, reset);
  assert.deepEqual([busy.etaAt, busy.inUse], [null, true]);
  // 3% an hour for 12 hours a day, none for 12: the last day's 36 points say 1.5 an hour.
  const day = readEvery(
    now - 1.5 * DAY,
    now,
    HOUR / 2,
    (t) =>
      3 * Math.min(12, Math.max(0, (t - (now - 1.5 * DAY)) / HOUR)) + 3 * Math.max(0, (t - (now - 12 * HOUR)) / HOUR),
  );
  const steady = burnAt(day, now, now - 1.5 * DAY, now + 5.5 * DAY);
  assert.equal(steady.etaBasis, 24);
  assert.ok(near(hoursLeft(steady, now), 28 / 1.5, 0.05), `${hoursLeft(steady, now)}`);
  // An hour after the last rise it lapses, as any forecast.
  assert.equal(burnAt(day, now + 61 * MIN, now - 1.5 * DAY, now + 5.5 * DAY).etaAt, null);
  // A month is paced over a seventh of it.
  const month = readEvery(now - 10 * DAY, now, 6 * HOUR, (t) => 6 * ((t - (now - 10 * DAY)) / DAY));
  assert.ok(near(burnAt([...month, [now + 1, 61]], now + 1, now - 10 * DAY, now + 18 * DAY).etaBasis, 4 * 24, 0.01));
});

test("quota burn: a rise of 2 points read as 1.3% then 3.3% counts as 2, whatever float error says", () => {
  // 100 - 98.7 and 100 - 96.7 are 1.3 and 3.3, but their difference is 1.9999999999999998.
  const now = Date.parse("2026-12-04T12:00:00Z");
  const reset = now + 4 * DAY;
  const points = [
    { at: iso(now - HOUR), left: 98.7, resetsAt: iso(reset) },
    { at: iso(now - 30 * MIN), left: 97.7, resetsAt: iso(reset) },
    { at: iso(now), left: 96.7, resetsAt: iso(reset) },
  ];
  const burn = quotaBurn(points, iso(reset), now, LOCAL_CLOCK);
  assert.equal(hoursLeft(burn, now), 96.7 / 2);
  assert.equal(burn.inUse, true);
});

test("pace takes the window start from history when magpie sends none, so outpacing warns", () => {
  const now = Date.parse("2026-12-03T00:00:00Z");
  const w = { name: "7 days", used: 60, resetsAt: "2026-12-08T00:00:00Z" };
  assert.equal(pace(w, now).elapsed, null);
  const p = pace(w, now, "2026-12-01T00:00:00Z");
  assert.equal(Math.round(p.elapsed * 7), 2);
  assert.equal(p.status, "warn");
});

test("unlimited and text-only windows never warn; a count window shows its figure", () => {
  assert.equal(pace({ name: "Images", used: 100, unlimited: true }).status, "ok");
  assert.equal(pace({ name: "Plan", used: 99, text: true, display: "3 / 5 days" }).status, "ok");
  assert.equal(
    pace({ name: "Credits", used: 24, amount: 120, limit: 500, unit: "credits" }).figure,
    "120 / 500 credits",
  );
});

test("accounts: of two windows magpie names alike, only the one whose reset the history line reads takes the line", async () => {
  // magpie keeps one history line per window name: of a plan's 5-hour and weekly windows both named "Window", it holds
  // the 5-hour one's readings. Here its cycle ends 3 minutes before the week does.
  const now = Date.now();
  const fiveStart = now - 2 * HOUR;
  const fiveReset = fiveStart + 5 * HOUR;
  const points = readEvery(fiveStart + 5 * MIN, now, 5 * MIN, (t) => (30 * (t - fiveStart)) / HOUR).map(
    ([t, used]) => ({ at: iso(t), left: 100 - used, resetsAt: iso(fiveReset) }),
  );
  const magpie = stubMagpie({
    quotas: async () => ({
      data: [
        {
          provider: "claude",
          kind: "subscription",
          user: "twin@a",
          windows: [
            { name: "Window", used: 60, resetsAt: iso(fiveReset) },
            { name: "Window", used: 10, resetsAt: iso(fiveReset + 3 * MIN) },
          ],
        },
      ],
    }),
    quotasHistory: async () => ({
      data: [{ provider: "claude", user: "twin@a", lines: [{ name: "Window", points }] }],
    }),
  });
  const { windows } = (await accountsOf(magpie, [])).accounts[0];
  const five = windows.find((w) => w.used === 60);
  const week = windows.find((w) => w.used === 10);
  assert.ok(five.etaAt && five.curve.length > 1, "the 5-hour window keeps its line");
  assert.deepEqual([week.etaAt ?? null, week.curve?.length ?? 0], [null, 0]);
});

test("accounts: of two windows magpie names alike, one without a reset never takes the line from the one whose reset it reads", async () => {
  const now = Date.now();
  const fiveStart = now - 2 * HOUR;
  const fiveReset = fiveStart + 5 * HOUR;
  const points = readEvery(fiveStart + 5 * MIN, now, 5 * MIN, (t) => (30 * (t - fiveStart)) / HOUR).map(
    ([t, used]) => ({ at: iso(t), left: 100 - used, resetsAt: iso(fiveReset) }),
  );
  const magpie = stubMagpie({
    quotas: async () => ({
      data: [
        {
          provider: "claude",
          kind: "subscription",
          user: "twin@a",
          windows: [
            { name: "Window", used: 10 },
            { name: "Window", used: 60, resetsAt: iso(fiveReset) },
          ],
        },
      ],
    }),
    quotasHistory: async () => ({
      data: [{ provider: "claude", user: "twin@a", lines: [{ name: "Window", points }] }],
    }),
  });
  const { windows } = (await accountsOf(magpie, [])).accounts[0];
  const five = windows.find((w) => w.used === 60);
  const other = windows.find((w) => w.used === 10);
  assert.ok(five.etaAt && five.curve.length > 1, "the window whose reset the line reads keeps it");
  assert.deepEqual([other.etaAt ?? null, other.curve?.length ?? 0], [null, 0]);
});

/**
 * A 5-hour window's line in a cycle from 3 hours ago, read every 5 minutes, rising 3 points each to 96% 10 minutes
 * ago: at that pace it was full 3 minutes ago.
 */
const fullByNow = (now) => {
  const start = now - 3 * HOUR;
  const reset = start + 5 * HOUR;
  const last = now - 10 * MIN;
  const points = readEvery(last - 50 * MIN, last, 5 * MIN, (t) => 96 - (36 * (last - t)) / HOUR).map(([t, used]) => ({
    at: iso(t),
    left: 100 - used,
    start: iso(start),
    resetsAt: iso(reset),
  }));
  return { points, resetsAt: iso(reset) };
};

/** A 7-day window's line read every 30 minutes, rising from 0% a day ago to 26% 5 minutes ago. */
const risingWeek = (now) => {
  const reset = now + 3 * DAY;
  const last = now - 5 * MIN;
  const points = readEvery(last - DAY, last, 30 * MIN, (t) => 26 - (26 * (last - t)) / DAY).map(([t, used]) => ({
    at: iso(t),
    left: 100 - used,
    start: iso(reset - 7 * DAY),
    resetsAt: iso(reset),
  }));
  return { points, resetsAt: iso(reset) };
};

test("accounts: a window magpie now reads as used up forecasts nothing, though its history, cached longer, still rises", async () => {
  const now = Date.now();
  const line = fullByNow(now);
  const windowAt = async (used) => {
    const magpie = stubMagpie({
      quotas: async () => ({
        data: [
          {
            provider: "claude",
            kind: "subscription",
            user: "full@a",
            windows: [{ name: "5 hours", used, resetsAt: line.resetsAt }],
          },
        ],
      }),
      quotasHistory: async () => ({
        data: [{ provider: "claude", user: "full@a", lines: [{ name: "5 hours", points: line.points }] }],
      }),
    });
    return (await accountsOf(magpie, [])).accounts[0].windows[0];
  };
  assert.ok((await windowAt(96)).etaAt, "at 96% it runs out now");
  const full = await windowAt(100);
  assert.deepEqual([full.etaAt ?? null, full.etaBasis ?? null, full.etaUntil ?? null], [null, null, null]);
});

test("accounts: a disabled or removed account forecasts no run-out, though its window rises", async () => {
  const now = Date.now();
  const line = risingWeek(now);
  const users = ["on@a", "off@a", "gone@a"];
  const magpie = stubMagpie({
    quotas: async () => ({
      data: users.map((user) => ({
        provider: "claude",
        kind: "subscription",
        user,
        windows: [{ name: "7 days", used: 26, resetsAt: line.resetsAt }],
      })),
    }),
    accounts: async () => ({
      data: [
        { provider: "claude", user: "on@a", on: true },
        { provider: "claude", user: "off@a", on: false },
      ],
    }),
    quotasHistory: async () => ({
      data: users.map((user) => ({ provider: "claude", user, lines: [{ name: "7 days", points: line.points }] })),
    }),
  });
  const d = await accountsOf(magpie, []);
  const of = (user) => {
    const a = d.accounts.find((x) => x.account === user);
    return [a.state, Boolean(a.windows[0].etaAt), Boolean(a.quota?.etaAt), Boolean(a.windows[0].etaUntil)];
  };
  assert.deepEqual(of("on@a"), ["active", true, true, true]);
  assert.deepEqual(of("off@a"), ["disabled", false, false, false]);
  assert.deepEqual(of("gone@a"), ["removed", false, false, false]);
});

test("the AI packet says a run-out whose time has passed is due now, and until when each forecast stands", async () => {
  const now = Date.now();
  const five = fullByNow(now);
  const week = risingWeek(now);
  const magpie = stubMagpie({
    quotas: async () => ({
      data: [
        {
          provider: "claude",
          kind: "subscription",
          user: "soon@a",
          windows: [{ name: "5 hours", used: 96, resetsAt: five.resetsAt }],
        },
        {
          provider: "claude",
          kind: "subscription",
          user: "later@a",
          windows: [{ name: "7 days", used: 26, resetsAt: week.resetsAt }],
        },
      ],
    }),
    quotasHistory: async () => ({
      data: [
        { provider: "claude", user: "soon@a", lines: [{ name: "5 hours", points: five.points }] },
        { provider: "claude", user: "later@a", lines: [{ name: "7 days", points: week.points }] },
      ],
    }),
  });
  const packet = await buildCopyPacket(viewContext(magpie, ledgerOf([]), new URLSearchParams("period=7d")));
  const json = JSON.parse(packet.slice(packet.indexOf("```json") + 7, packet.lastIndexOf("```")));
  const quotaOf = (user) => {
    const q = json.accounts.find((a) => a.account === user).quota;
    return [q.runsOutNow, Date.parse(q.etaAt) > now + MIN, Date.parse(q.etaUntil) > now];
  };
  assert.deepEqual(quotaOf("soon@a"), [true, false, true]);
  assert.deepEqual(quotaOf("later@a"), [false, true, true]);
});

test("accounts: the headline window skips aside and unlimited windows; windows carry elapsed share, expiry and groups", async () => {
  const now = Date.now();
  const reset = iso(now + 3 * DAY);
  const start = iso(now - 4 * DAY);
  const magpie = stubMagpie({
    quotas: async () => ({
      data: [
        {
          provider: "claude",
          kind: "subscription",
          user: "x@a",
          readAt: iso(now - 5 * 60000),
          until: iso(now + 20 * DAY),
          renew: "off",
          resets: { count: 2, each: [{ until: iso(now + 2 * DAY) }, { until: iso(now + 9 * DAY) }] },
          windows: [
            { name: "Extra credits", used: 95, aside: true },
            { name: "Images", used: 100, unlimited: true },
            { name: "7 days", used: 40, resetsAt: reset },
            { name: "Flash", used: 70, pool: "Gemini", runsOut: 200, runsOutAt: iso(now + DAY), unit: "credits" },
          ],
        },
      ],
    }),
    quotasHistory: async () => ({
      data: [
        {
          provider: "claude",
          user: "x@a",
          lines: [
            {
              name: "7 days",
              points: [
                { at: iso(now - 3 * HOUR), left: 70, start, resetsAt: reset },
                { at: iso(now - HOUR), left: 60, start, resetsAt: reset },
              ],
            },
          ],
        },
      ],
    }),
  });
  const rows = [req(now - 3 * DAY, { cost: 6 }), req(now - 2 * HOUR, { cost: 2 }), req(now - 5 * DAY, { cost: 100 })];
  const d = await accountsOf(magpie, rows);
  const a = d.accounts.find((x) => x.account === "x@a");
  assert.equal(a.quota.name, "7 days");
  assert.equal(Math.round(a.quota.elapsed * 7), 4);
  // magpie's order, each marked whether it stops the account: a pool's window does not beside the account's own.
  assert.deepEqual(
    a.windows.map((w) => [w.name, w.stops]),
    [
      ["Extra credits", false],
      ["Images", false],
      ["7 days", true],
      ["Flash", false],
    ],
  );
  const flash = a.windows.find((w) => w.name === "Flash");
  assert.equal(flash.group, "Gemini");
  assert.equal(flash.runsOut, "200 credits");
  assert.equal(a.renew, "off");
  assert.ok(a.until && a.readAt);
  assert.deepEqual([a.resets.count, Date.parse(a.resets.until)], [2, Date.parse(iso(now + 2 * DAY))]);
  // What a percent is worth: ledger cost since the window start ($8, not the $100 before it) ÷ 40% used.
  assert.equal(a.cycle.window, "7 days");
  assert.equal(a.cycle.cost, 8);
  assert.equal(a.cycle.perPoint, 0.2);
});

test("accounts: the cycle value and past cycles stay on the longest stopping window when a shorter one resets", async () => {
  // Whole seconds, as magpie's history times are.
  const now = Math.floor(Date.now() / 1000) * 1000;
  const weekStart = now - 2 * DAY;
  const weekReset = now + 5 * DAY;
  // A week before this one, and six finished 5-hour cycles.
  const weekLine = [
    { at: iso(now - 3 * DAY), left: 40, start: iso(weekStart - 7 * DAY), resetsAt: iso(weekStart) },
    { at: iso(now - DAY), left: 96, start: iso(weekStart), resetsAt: iso(weekReset) },
    { at: iso(now - HOUR), left: 93, start: iso(weekStart), resetsAt: iso(weekReset) },
  ];
  const fiveHourLine = (resetAt) => {
    const points = [];
    for (let i = 7; i >= 1; i--) {
      const end = resetAt - i * 5 * HOUR;
      points.push({ at: iso(end - HOUR), left: 50, start: iso(end - 5 * HOUR), resetsAt: iso(end) });
    }
    points.push({ at: iso(now - 10 * 60000), left: 62, start: iso(resetAt - 5 * HOUR), resetsAt: iso(resetAt) });
    return points;
  };
  const magpieAt = (fiveHours) =>
    stubMagpie({
      quotas: async () => ({
        data: [
          {
            provider: "claude",
            kind: "subscription",
            user: "x@a",
            windows: [fiveHours, { name: "7 days", used: 7, resetsAt: iso(weekReset) }],
          },
        ],
      }),
      quotasHistory: async () => ({
        data: [
          {
            provider: "claude",
            user: "x@a",
            lines: [
              { name: "5 hours", points: fiveHourLine(Date.parse(fiveHours.resetsAt)) },
              { name: "7 days", points: weekLine },
            ],
          },
        ],
      }),
    });
  const rows = [req(now - HOUR, { cost: 3 })];
  const before = (
    await accountsOf(magpieAt({ name: "5 hours", used: 38, resetsAt: iso(now + HOUR) }), rows)
  ).accounts.find((x) => x.account === "x@a");
  const after = (
    await accountsOf(magpieAt({ name: "5 hours", used: 0, resetsAt: iso(now + 4.5 * HOUR) }), rows)
  ).accounts.find((x) => x.account === "x@a");
  for (const a of [before, after]) {
    assert.equal(a.cycle.window, "7 days");
    assert.equal(Date.parse(a.cycle.start), weekStart);
    assert.equal(a.pastCycles.length, 1);
  }
  assert.deepEqual(
    before.windows.map((w) => [w.name, w.stops]),
    [
      ["5 hours", true],
      ["7 days", true],
    ],
  );
});

test("accounts: a week refilled before its reset is still a week, and the quota left is worked out from it rather than from an unused one beside it", async () => {
  const now = Math.floor(Date.now() / 1000) * 1000;
  const start = now - 3 * DAY;
  const refill = now - DAY;
  const reset = iso(start + 7 * DAY);
  const at = (t, left, from) => ({ at: iso(t), left, start: iso(from), resetsAt: reset });
  const magpie = stubMagpie({
    quotas: async () => ({
      data: [
        {
          provider: "claude",
          kind: "subscription",
          user: "x@a",
          windows: [
            { name: "7 days", used: 90, resetsAt: reset },
            { name: "7 days · Fable", used: 0, resetsAt: reset },
          ],
        },
      ],
    }),
    quotasHistory: async () => ({
      data: [
        {
          provider: "claude",
          user: "x@a",
          lines: [
            {
              name: "7 days",
              points: [
                at(start + HOUR, 90, start),
                at(refill - HOUR, 0, start),
                at(refill, 30, refill),
                at(now - HOUR, 10, refill),
              ],
            },
            { name: "7 days · Fable", points: [at(start + HOUR, 100, start), at(now - HOUR, 100, start)] },
          ],
        },
      ],
    }),
  });
  const { accounts } = await accountsOf(magpie, [req(now - 5 * HOUR, { cost: 40 })]);
  const a = accounts.find((x) => x.account === "x@a");
  assert.deepEqual(
    a.windows.map((w) => w.course.length / DAY),
    [7, 7],
  );
  assert.equal(a.cycle.window, "7 days");
  // $40 bought the 20 points since the refill, and 10 are left.
  assert.equal(Math.round(a.cycle.left), 20);
});

test("accounts: a plan whose 5-hour window has a known start keeps its cycle value there, however soon a month of unknown start resets", async () => {
  const now = Math.floor(Date.now() / 1000) * 1000;
  const fiveReset = now + 3 * HOUR;
  const fiveStart = fiveReset - 5 * HOUR;
  const fiveLine = [
    { at: iso(fiveStart - HOUR), left: 50, start: iso(fiveStart - 5 * HOUR), resetsAt: iso(fiveStart) },
    { at: iso(now - HOUR), left: 80, start: iso(fiveStart), resetsAt: iso(fiveReset) },
    { at: iso(now - 10 * 60000), left: 70, start: iso(fiveStart), resetsAt: iso(fiveReset) },
  ];
  const seat = async (monthReset, lines) => {
    const magpie = stubMagpie({
      quotas: async () => ({
        data: [
          {
            provider: "glm",
            kind: "plan",
            user: "seat@c",
            windows: [
              { name: "5 hours", used: 30, resetsAt: iso(fiveReset) },
              { name: "Month", used: 26, resetsAt: iso(monthReset) },
            ],
          },
        ],
      }),
      quotasHistory: async () => ({ data: [{ provider: "glm", user: "seat@c", lines }] }),
    });
    return (await accountsOf(magpie, [req(now - HOUR, { cost: 4.5 })])).accounts.find((x) => x.account === "seat@c");
  };
  // Month's start unknown, 20 days and then 2 hours before its reset: the cycle stays on the 5-hour window.
  for (const monthReset of [now + 20 * DAY, now + 2 * HOUR]) {
    const a = await seat(monthReset, [{ name: "5 hours", points: fiveLine }]);
    assert.equal(a.cycle?.window, "5 hours", `Month resets in ${(monthReset - now) / HOUR} h`);
    assert.equal(Date.parse(a.cycle.start), fiveStart);
    assert.equal(a.pastCycles.length, 1);
  }
  // Once Month's start is read, its cycle is the longer one.
  const monthStart = now - 10 * DAY;
  const monthLine = [
    { at: iso(now - 2 * HOUR), left: 75, start: iso(monthStart), resetsAt: iso(now + 20 * DAY) },
    { at: iso(now - 30 * 60000), left: 74, start: iso(monthStart), resetsAt: iso(now + 20 * DAY) },
  ];
  const known = await seat(now + 20 * DAY, [
    { name: "5 hours", points: fiveLine },
    { name: "Month", points: monthLine },
  ]);
  assert.equal(known.cycle.window, "Month");
  assert.equal(Date.parse(known.cycle.start), monthStart);
});

test("accounts: a remote magpie's account and a key plan's seat are not marked removed from the account list", async () => {
  const magpie = stubMagpie({
    quotas: async () => ({
      data: [
        { provider: "codex", user: "far@b", from: "studio", windows: [{ name: "5 hours", used: 10 }] },
        { provider: "glm", kind: "plan", user: "seat@c", windows: [{ name: "Month", used: 30 }] },
        { provider: "claude", kind: "subscription", user: "gone@a", windows: [] },
      ],
    }),
    accounts: async () => ({ data: [{ provider: "claude", user: "x@a", on: true }] }),
  });
  const d = await accountsOf(magpie, []);
  const far = d.accounts.find((x) => x.account === "far@b");
  assert.equal(far.state, "");
  assert.equal(far.remote, "studio");
  assert.equal(d.accounts.find((x) => x.account === "seat@c").state, "");
  assert.equal(d.accounts.find((x) => x.account === "gone@a").state, "removed");
});

test("accounts: traffic served by an upstream API key is listed under the key, with its state from magpie's key list", async () => {
  const now = Date.now();
  const ds = { provider: "deepseek", providerName: "DeepSeek", providerAccount: "", access: "api" };
  const rows = [
    req(now - HOUR, { ...ds, providerKeyId: "fp1", cost: 4 }),
    req(now - 2 * HOUR, { ...ds, providerKeyId: "fp1", cost: 6 }),
    // A failed try magpie handed on: its cost counts, it hit a limit and it is among the account's errors, though its
    // request did not fail.
    req(now - 20 * 60000, { ...ds, providerKeyId: "fp1", cost: 0.5, status: 429, err: "rate limit", handed_on: true }),
    // magpie's own test call counts nowhere.
    req(now - 10 * 60000, { ...ds, providerKeyId: "fp1", cost: 100, source: "probe" }),
    req(now - HOUR, { ...ds, providerKeyId: "fp2", providerKeyName: "backup", cost: 2 }),
    req(now - HOUR, { ...ds, providerKeyId: "fp3", providerKeyName: "spare", cost: 1 }),
    req(now - HOUR, { cost: 1 }),
  ];
  const magpie = stubMagpie({
    accounts: async () => ({
      data: [
        { provider: "claude", user: "x@a", on: true },
        { provider: "deepseek", id: "fp1", label: "DS main", on: false },
        { provider: "deepseek", id: "fp2", label: "backup", on: true },
      ],
    }),
  });
  const d = await accountsOf(magpie, rows);
  const main = d.accounts.find((x) => x.id === "deepseek/fp1");
  assert.ok(main, "the key-served traffic has a card named by the account dimension");
  assert.equal(main.keyServed, true);
  assert.equal(main.cost, 10.5);
  assert.equal(main.calls, 2);
  assert.deepEqual(main.drill, { account: "deepseek/fp1" });
  assert.equal(main.state, "disabled");
  assert.equal(main.alias, "DS main");
  assert.equal(main.recentErrors, 1);
  assert.equal(main.calls, 2);
  assert.equal(main.limitHits.count, 1);
  const backup = d.accounts.find((x) => x.id === "deepseek/fp2");
  assert.equal(backup.account, "backup");
  assert.equal(backup.alias, "", "a label equal to the key's name is not repeated");
  assert.equal(backup.state, "active");
  assert.equal(
    d.accounts.find((x) => x.id === "deepseek/fp3").state,
    "",
    "a key missing from magpie's list is not marked removed",
  );
  assert.equal(d.accounts.find((x) => x.account === "x@a").keyServed, false);
});

test("accounts: consumers by agent and model, last use, and limit hits from 429 failures and exhausted readings", async () => {
  const now = Date.now();
  const rows = [
    req(now - 3 * HOUR, { agent: "codex", agentName: "Codex", model: "m2", cost: 5 }),
    req(now - 2 * HOUR, { cost: 1, status: 429, err: "rate limit reached" }),
    req(now - 2 * HOUR + 60000, { cost: 0, status: 429, err: "rate limit reached" }),
    req(now - 10 * DAY, { cost: 0, status: 429, err: "rate limit reached" }),
    req(now - 30 * 60000, { cost: 2 }),
  ];
  const magpie = stubMagpie({
    quotas: async () => ({ data: [{ provider: "claude", user: "x@a", windows: [{ name: "5 hours", used: 20 }] }] }),
    quotasHistory: async () => ({
      data: [
        {
          provider: "claude",
          user: "x@a",
          lines: [
            {
              name: "5 hours",
              points: [
                { at: iso(now - 30 * HOUR), left: 10 },
                { at: iso(now - 29 * HOUR), left: 0 },
                { at: iso(now - 20 * HOUR), left: 100 },
              ],
            },
          ],
        },
      ],
    }),
  });
  const d = await accountsOf(magpie, rows, "period=30d");
  const a = d.accounts.find((x) => x.account === "x@a");
  assert.deepEqual(
    a.byAgent.map((x) => x.id),
    ["codex", "claude-code"],
  );
  assert.deepEqual(
    a.byModel.map((x) => x.id),
    ["m2", "m1"],
  );
  assert.equal(Date.parse(a.lastUsed), Math.floor((now - 30 * 60000) / 1000) * 1000);
  // Two 429s a minute apart are one episode; the exhausted reading is another; the 10-day-old one is outside 7 days.
  assert.equal(a.limitHits.count, 2);
});

test("accounts: last use follows rows merged and taken away, and reads again only the hours that changed", async () => {
  const now = Date.now();
  const old = req(now - 20 * DAY, { providerAccount: "y@a" });
  const l = ledgerOf([old, req(now - 5 * HOUR), req(now - 2 * HOUR)]);
  const magpie = stubMagpie({
    quotas: async () => ({ data: [{ provider: "claude", user: "y@a", windows: [{ name: "5 hours", used: 20 }] }] }),
  });
  const lastUsed = async (account) => {
    const d = (await build(magpie, l, "accounts", new URLSearchParams("period=7d"))).data;
    return Date.parse(d.accounts.find((x) => x.account === account).lastUsed);
  };
  const sec = (t) => Math.floor(t / 1000) * 1000;
  assert.equal(await lastUsed("x@a"), sec(now - 2 * HOUR));
  assert.equal(await lastUsed("y@a"), sec(now - 20 * DAY));
  l.merge([req(now - HOUR)]);
  assert.equal(await lastUsed("x@a"), sec(now - HOUR));
  // magpie's page of the last three hours no longer lists the two newest rows.
  l.mergeDay([], [now - 3 * HOUR, now]);
  assert.equal(await lastUsed("x@a"), sec(now - 5 * HOUR));
  // A row changed behind the ledger's back is not read again: only hours the ledger lists as changed are.
  const tb = l.rows;
  tb.flags[tb.lowerBound(Date.parse(old.t))] |= REJECTED;
  l.merge([req(now - 30 * 60000)]);
  assert.equal(await lastUsed("y@a"), sec(now - 20 * DAY));
});

test("an idle gateway key's last call and rejection follow rows merged and removed outside the range", async () => {
  const now = Date.now();
  const l = ledgerOf([
    req(now - HOUR),
    req(now - 20 * DAY, { callerKeyId: "k2" }),
    req(now - 19 * DAY, { callerKeyId: "k2", rejected: true }),
  ]);
  const magpie = stubMagpie({
    hasAdmin: true,
    gatewayKeys: async () => ({
      keys: [
        { id: "k1", name: "K1" },
        { id: "k2", name: "idle" },
      ],
    }),
    accountGroups: async () => ({ groups: [] }),
  });
  const idle = async () => {
    const d = (await build(magpie, l, "accounts", new URLSearchParams("period=7d"))).data;
    const k2 = d.idle.find((k) => k.id === "k2");
    return [Date.parse(k2.last), Date.parse(k2.lastRejected)];
  };
  const sec = (t) => Math.floor(t / 1000) * 1000;
  assert.deepEqual(await idle(), [sec(now - 20 * DAY), sec(now - 19 * DAY)]);
  l.merge([req(now - 10 * DAY, { callerKeyId: "k2" }), req(now - 9 * DAY, { callerKeyId: "k2", rejected: true })]);
  assert.deepEqual(await idle(), [sec(now - 10 * DAY), sec(now - 9 * DAY)]);
  // magpie's pages of those days no longer list them.
  l.mergeDay([], [now - 11 * DAY, now - 8 * DAY]);
  assert.deepEqual(await idle(), [sec(now - 20 * DAY), sec(now - 19 * DAY)]);
});

/** A history line whose readings reach 0% left at `at` after having some left. */
const exhaustedLine = (name, at) => ({
  name,
  points: [
    { at: iso(at - HOUR), left: 10 },
    { at: iso(at), left: 0 },
  ],
});

test("accounts: a single key-served account counts exhausted readings of its provider's quota history", async () => {
  const now = Date.now();
  const rows = [req(now - HOUR, { provider: "glm", providerName: "GLM", providerAccount: "", providerKeyId: "fp1" })];
  const magpie = stubMagpie({
    quotas: async () => ({ data: [{ provider: "glm", kind: "plan", windows: [{ name: "Month", used: 40 }] }] }),
    quotasHistory: async () => ({ data: [{ provider: "glm", lines: [exhaustedLine("Month", now - 2 * DAY)] }] }),
  });
  const a = (await accountsOf(magpie, rows)).accounts.find((x) => x.provider === "glm");
  assert.equal(a.keyServed, true);
  assert.equal(a.quota.name, "Month");
  assert.equal(a.limitHits.count, 1);
});

test("accounts: only windows that stop the account count as limit hits, not aside or lane windows", async () => {
  const now = Date.now();
  const magpie = stubMagpie({
    quotas: async () => ({
      data: [
        {
          provider: "claude",
          user: "x@a",
          windows: [
            { name: "5 hours", used: 20 },
            { name: "Extra usage", used: 100, aside: true },
            { name: "Opus weekly", used: 100, lane: "opus" },
          ],
        },
        // With no window of its own, the lane's window stops the account.
        { provider: "codex", user: "y@b", windows: [{ name: "Spark weekly", used: 100, lane: "spark" }] },
      ],
    }),
    quotasHistory: async () => ({
      data: [
        {
          provider: "claude",
          user: "x@a",
          lines: [exhaustedLine("Extra usage", now - 3 * DAY), exhaustedLine("Opus weekly", now - DAY)],
        },
        { provider: "codex", user: "y@b", lines: [exhaustedLine("Spark weekly", now - DAY)] },
      ],
    }),
  });
  const d = await accountsOf(magpie, []);
  assert.equal(d.accounts.find((x) => x.account === "x@a").limitHits.count, 0);
  assert.equal(d.accounts.find((x) => x.account === "y@b").limitHits.count, 1);
});

test("accounts: a gateway key's budget forecast runs out before the reset at the last day's rate", async () => {
  const now = Date.now();
  const rows = [req(now - 2 * HOUR, { cost: 24 })];
  const magpie = stubMagpie({
    hasAdmin: true,
    gatewayKeys: async () => ({
      keys: [
        {
          id: "k1",
          name: "K1",
          usedAll: [
            { period: "month", cost: 50, costLimit: 60, reset: iso(now + 10 * DAY) },
            { period: "day", cost: 5, costLimit: 100, reset: iso(now + 2 * HOUR) },
          ],
        },
      ],
    }),
    accountGroups: async () => ({ groups: [] }),
  });
  const d = await accountsOf(magpie, rows);
  const k = d.keys.find((x) => x.id === "k1");
  assert.equal(k.burnPerHour, 1);
  // $10 left at $1/h: about 10 hours, well before the monthly reset.
  const eta = Date.parse(k.limits[0].runsOutAt);
  assert.ok(Math.abs(eta - (now + 10 * HOUR)) < 60000);
  assert.equal(k.limits[1].runsOutAt, null);
});

test("accounts: each key limit is forecast at its own cycle's pace, cost and tokens alike", async () => {
  const now = Date.now();
  // The last day's $24 would empty the monthly budget in 10 hours; the month so far ($50 over 10 days) takes 2 days.
  const rows = [req(now - 2 * HOUR, { cost: 24 })];
  const magpie = stubMagpie({
    hasAdmin: true,
    gatewayKeys: async () => ({
      keys: [
        {
          id: "k1",
          name: "K1",
          usedAll: [
            { period: "month", start: iso(now - 10 * DAY), cost: 50, costLimit: 60, reset: iso(now + 20 * DAY) },
            {
              period: "day",
              start: iso(now - 8 * HOUR),
              cost: 1,
              tokens: 800000,
              tokenLimit: 1000000,
              reset: iso(now + 10 * HOUR),
            },
            {
              period: "week",
              start: iso(now - DAY),
              cost: 9,
              costLimit: 10,
              tokens: 10,
              tokenLimit: 20,
              spent: true,
              reset: iso(now + DAY),
            },
            { period: "total", start: iso(now - 10 * 60000), cost: 1, costLimit: 100, reset: iso(now + 99 * DAY) },
          ],
        },
      ],
    }),
    accountGroups: async () => ({ groups: [] }),
  });
  const [month, day, spent, fresh] = (await accountsOf(magpie, rows)).keys.find((x) => x.id === "k1").limits;
  assert.equal(month.fromCycle, true);
  assert.ok(Math.abs(Date.parse(month.runsOutAt) - (now + 2 * DAY)) < 60000);
  assert.equal(month.tokensRunOutAt, null);
  // 800k tokens in 8 hours: the 200k left last 2 hours, before the reset in 10.
  assert.ok(Math.abs(day.tokensPerHour - 100000) < 1, day.tokensPerHour);
  assert.ok(Math.abs(Date.parse(day.tokensRunOutAt) - (now + 2 * HOUR)) < 60000);
  assert.equal(day.runsOutAt, null);
  assert.equal(spent.runsOutAt, null);
  assert.equal(spent.tokensRunOutAt, null);
  // A cycle ten minutes old is paced over an hour, not read as $6 an hour.
  assert.equal(fresh.costPerHour, 1);
});

test("accounts: windows magpie marks modelsOff are left out, and a card with nothing else goes", async () => {
  const now = Date.now();
  const magpie = stubMagpie({
    quotas: async () => ({
      data: [
        {
          provider: "claude",
          kind: "subscription",
          user: "x@a",
          windows: [
            { name: "5 hours", used: 30, resetsAt: iso(now + HOUR) },
            { name: "Opus week", used: 95, resetsAt: iso(now + DAY), modelsOff: true },
          ],
        },
        {
          provider: "codex",
          kind: "subscription",
          user: "off@x",
          windows: [{ name: "Week", used: 50, modelsOff: true }],
        },
        {
          provider: "glm",
          kind: "plan",
          user: "bal@x",
          balance: "$5",
          windows: [{ name: "Day", used: 10, modelsOff: true }],
        },
      ],
    }),
  });
  const d = await accountsOf(magpie, [req(now - HOUR)]);
  const claude = d.accounts.find((a) => a.id === "claude/x@a");
  assert.deepEqual(
    claude.windows.map((w) => w.name),
    ["5 hours"],
  );
  assert.equal(claude.quota.name, "5 hours");
  assert.ok(!d.accounts.some((a) => a.id === "codex/off@x"));
  const glm = d.accounts.find((a) => a.id === "glm/bal@x");
  assert.equal(glm.balance, "$5");
  assert.equal(glm.windows.length, 0);
});

test("accounts: each account carries its cost in the previous period under the same filters", async () => {
  const now = Date.now() - HOUR;
  const rows = [
    req(now, { cost: 3 }),
    req(now - 8 * DAY, { cost: 2 }),
    req(now - 8 * DAY + 1, { cost: 4, callerKeyId: "k2" }),
    req(now - 9 * DAY, { cost: 5, providerAccount: "gone@a" }),
    req(now - 20 * DAY, { cost: 7 }),
  ];
  const magpie = stubMagpie();
  const byId = async (query) =>
    Object.fromEntries((await accountsOf(magpie, rows, query)).accounts.map((a) => [a.id, a.prevCost]));
  assert.deepEqual(await byId("period=7d"), { "claude/x@a": 6 });
  assert.deepEqual(await byId("period=7d&callerKey=!k2"), { "claude/x@a": 2 });
  assert.deepEqual(await byId("period=all"), { "claude/x@a": null, "claude/gone@a": null });
});

test("accounts: an account refused behind failover counts its failed tries among its errors and carries Failures' needs-you item", async (ctx) => {
  atNoon(ctx);
  const now = Date.now();
  const onHold =
    "Your account is on hold and can't use Claude Code. View details or appeal: https://claude.ai/restricted";
  const rows = [];
  for (let k = 0; k < 3; k++) {
    rows.push(req(now - (30 - k) * 60000, { providerAccount: "y@a", tries: 2, route_id: 900 + k }));
    rows.push(
      req(now - (30 - k) * 60000 + 5, {
        providerAccount: "x@a",
        status: 403,
        err: onHold,
        handed_on: true,
        route_id: 900 + k,
      }),
    );
  }
  // A key that blocked a model within the last hour.
  rows.push(
    req(now - 10 * 60000, {
      provider: "",
      providerAccount: "",
      rejected: true,
      status: 403,
      err: "model not allowed for the gateway key",
      callerKeyId: "kb",
      callerKeyName: "B",
      req: "m9",
    }),
  );
  const magpie = stubMagpie({
    hasAdmin: true,
    accounts: async () => ({
      data: [
        { provider: "claude", user: "x@a", on: true },
        { provider: "claude", user: "y@a", on: true },
      ],
    }),
    gatewayKeys: async () => ({
      keys: [
        { id: "kb", name: "B" },
        { id: "k1", name: "K1" },
      ],
    }),
    accountGroups: async () => ({ groups: [] }),
  });
  const d = await accountsOf(magpie, rows, "period=today");
  const x = d.accounts.find((a) => a.id === "claude/x@a");
  assert.deepEqual([x.recentErrors, x.recentCalls, x.calls], [3, 0, 0]);
  assert.deepEqual([x.attention.cause, x.attention.short, x.attention.ongoing], ["blocked", t("Suspended"), true]);
  const y = d.accounts.find((a) => a.id === "claude/y@a");
  assert.deepEqual([y.recentErrors, y.recentCalls, y.attention], [0, 3, null]);
  assert.deepEqual(Object.fromEntries(d.keys.map((k) => [k.id, k.attention?.cause ?? null])), {
    k1: null,
    kb: "keySetup",
  });
});

const ON_HOLD =
  "Your account is on hold and can't use Claude Code. View details or appeal: https://claude.ai/restricted";

/** Rows and a magpie of four accounts: x@a used today, y@a failing in the last hour, q@a with a quota only, and v@a
 *  suspended two days ago and unused since. */
function fourAccounts(now) {
  const rows = [
    req(now - 2 * HOUR, { providerAccount: "x@a" }),
    ...[1, 2, 3].map((k) => req(now - k * 10 * 60000, { providerAccount: "y@a", status: 500, err: "upstream broke" })),
    req(now - 2 * DAY, {
      provider: "agy",
      providerName: "Antigravity",
      providerAccount: "v@a",
      status: 403,
      err: ON_HOLD,
    }),
  ];
  const quotas = [
    { provider: "claude", user: "x@a", windows: [{ name: "5 hours", used: 40, resetsAt: iso(now + 2 * HOUR) }] },
    { provider: "claude", user: "q@a", windows: [{ name: "7 days", used: 85, resetsAt: iso(now + 3 * DAY) }] },
  ];
  const list = [
    { provider: "claude", user: "x@a", on: true },
    { provider: "claude", user: "y@a", on: true },
    { provider: "claude", user: "q@a", on: true },
    { provider: "agy", user: "v@a", on: true },
  ];
  const magpie = stubMagpie({ quotas: async () => ({ data: quotas }), accounts: async () => ({ data: list }) });
  return { rows, magpie, reads: { quotas, accList: list, history: [], trace: null } };
}

test("account states: Accounts lists for today exactly the states' accounts, each row with its state's now-half", async (ctx) => {
  atNoon(ctx);
  const now = Date.now();
  const { rows, magpie, reads } = fourAccounts(now);
  const ledger = ledgerOf(rows);
  const d = (await build(magpie, ledger, "accounts", new URLSearchParams("period=today"))).data;
  const st = accountStates(ledger, { ...reads, quotas: [...reads.quotas] }, now);
  const ids = (list) => list.map((a) => a.id).sort();
  assert.deepEqual(ids(d.accounts), ["agy/v@a", "claude/q@a", "claude/x@a", "claude/y@a"]);
  assert.deepEqual(ids(st.accounts), ids(d.accounts));
  for (const s of st.accounts) {
    const half = rowNow(s);
    const row = d.accounts.find((a) => a.id === s.id);
    assert.deepEqual(Object.fromEntries(Object.keys(half).map((k) => [k, row[k]])), half, s.id);
  }
  const y = st.accounts.find((a) => a.id === "claude/y@a");
  assert.deepEqual([y.recentErrors, y.usageKey], [3, "claude/y@a"]);
});

test("accounts: an account with an open needs-you item is listed whatever the range, without use or a quota", async (ctx) => {
  atNoon(ctx);
  const now = Date.now();
  const { rows, magpie } = fourAccounts(now);
  for (const query of ["period=today", "period=yesterday", "period=7d", "period=today&provider=agy"]) {
    const d = (await build(magpie, ledgerOf(rows), "accounts", new URLSearchParams(query))).data;
    const v = d.accounts.find((a) => a.id === "agy/v@a");
    assert.ok(v, query);
    assert.deepEqual([query, v.attention?.cause, v.providerName, v.account], [query, "blocked", "Antigravity", "v@a"]);
    if (query !== "period=7d") assert.equal(v.calls, 0, query);
  }
  // A filter the account's rows do not match leaves it out, as it does an account with a quota only.
  const narrowed = (await build(magpie, ledgerOf(rows), "accounts", new URLSearchParams("period=today&model=m9"))).data;
  assert.equal(
    narrowed.accounts.find((a) => a.id === "agy/v@a"),
    undefined,
  );
});

test("account states: worked out once per ledger version, minute, magpie answer and set of cooldowns", (ctx) => {
  atNoon(ctx);
  const now = Date.now();
  const { rows, reads } = fourAccounts(now);
  const ledger = ledgerOf(rows);
  const first = accountStates(ledger, reads, now);
  assert.equal(accountStates(ledger, reads, now + 30000), first, "the same minute");
  assert.notEqual(accountStates(ledger, reads, now + 60000), first, "the next minute");
  const again = accountStates(ledger, reads, now);
  assert.notEqual(accountStates(ledger, { ...reads, quotas: [...reads.quotas] }, now), again, "a new quota answer");
  const cooling = { lifted: { "claude@x@a": iso(now + HOUR) } };
  const cooled = accountStates(ledger, { ...reads, trace: cooling }, now);
  assert.equal(cooled.accounts.find((a) => a.id === "claude/x@a").cooldownUntil, iso(now + HOUR));
  assert.equal(accountStates(ledger, { ...reads, trace: { ...cooling, routes: [] } }, now), cooled, "a new trace");
  ledger.merge([req(now - 60000, { providerAccount: "x@a" })]);
  assert.notEqual(accountStates(ledger, { ...reads, trace: cooling }, now), cooled, "a new ledger version");
});

test("accounts: a range without today lists the accounts with a quota or an open item that were used today", async (ctx) => {
  atNoon(ctx);
  const now = Date.now();
  const rows = [
    // x@a has a quota and was used at 10:00 today; w@a has none and was suspended at 09:00 today; z@a was last used two
    // days ago.
    req(now - 2 * HOUR, { providerAccount: "x@a" }),
    req(now - 3 * HOUR, { providerAccount: "w@a", status: 403, err: ON_HOLD }),
    req(now - 2 * DAY, { providerAccount: "z@a" }),
  ];
  const quotas = [
    { provider: "claude", user: "x@a", windows: [{ name: "5 hours", used: 40, resetsAt: iso(now + 2 * HOUR) }] },
  ];
  const magpie = stubMagpie({ quotas: async () => ({ data: quotas }) });
  const listed = async (period) => {
    const d = (await build(magpie, ledgerOf(rows), "accounts", new URLSearchParams(`period=${period}`))).data;
    return Object.fromEntries(d.accounts.map((a) => [a.id, [a.calls, a.attention?.cause ?? null]]));
  };
  assert.deepEqual(await listed("today"), { "claude/w@a": [1, "blocked"], "claude/x@a": [1, null] });
  assert.deepEqual(await listed("yesterday"), { "claude/w@a": [0, "blocked"], "claude/x@a": [0, null] });
  assert.deepEqual(await listed("7d"), {
    "claude/w@a": [1, "blocked"],
    "claude/x@a": [1, null],
    "claude/z@a": [1, null],
  });
});
