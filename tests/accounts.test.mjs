import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "../src/server/build.ts";
import { REJECTED } from "../src/server/ledger.ts";
import { LOCAL_CLOCK } from "../src/server/util.ts";
import { pace, quotaBurn } from "../src/server/views/index.ts";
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
  const d = await accountsOf(magpie, [req(now - HOUR, { cost: 8 }), req(now - 5 * DAY, { cost: 100 })]);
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
  // Cycle value: ledger cost since the window start ($8, not the $100 before it) ÷ 40% used.
  assert.equal(a.cycle.window, "7 days");
  assert.equal(a.cycle.cost, 8);
  assert.equal(a.cycle.fullValue, 20);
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
