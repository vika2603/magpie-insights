// The accounts view orders its rows in the page from the fields the service sends, by the rules it shares with the
// service (src/shared/accountState.ts): by urgency, never by cost, and a refresh keeps the order shown. Its open row, sort, key tab and disabled fold live in the page URL.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { build } from "../src/server/build.ts";
import { mergeNeeds } from "../src/shared/needs.ts";
import { DAY, HOUR, ledgerOf, req, stubMagpie } from "./fixtures.mjs";

async function pageModule() {
  const out = await esbuild.build({
    stdin: {
      contents: [
        `export * from "./src/ui/accountsOrder.ts";`,
        `export { paceRunOut, rowWindows } from "./src/ui/accountsCourse.ts";`,
        // The rules the page shares with the service; the page names accounts by its own accountName.
        `export { forecastHours, keyRunOutAt, nearBudget, needsAttention, resetPassed, riskOf, runOutAt, runOutWindow, RUN_OUT_SOON, windowRunOut } from "./src/shared/accountState.ts";`,
        `export { readLocalUi, localUiChanges, DEFAULT_LOCAL_UI } from "./src/ui/urlState.ts";`,
      ].join("\n"),
      resolveDir: fileURLToPath(new URL("..", import.meta.url)),
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    platform: "neutral",
    write: false,
    logLevel: "silent",
  });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString("base64")}`);
}

const iso = (ms) => new Date(ms).toISOString();
const NOW = Date.parse("2026-12-04T12:00:00Z");

/** The status the service gives a window used this much (pace in src/server/views/common.ts). */
const statusAt = (used) => {
  if (used >= 85) return "danger";
  return used >= 70 ? "warn" : "ok";
};

/** A quota window as the service sends it. */
const win = (name, used, o = {}) => ({
  name,
  used,
  resetsAt: iso(NOW + 3 * DAY),
  start: null,
  elapsed: null,
  status: statusAt(used),
  note: "",
  group: "",
  aside: false,
  unlimited: false,
  textOnly: false,
  stops: true,
  figure: "",
  runsOutAt: null,
  runsOut: "",
  etaAt: null,
  ...o,
});

/** An account row as the service sends it, with the fields the order reads. */
const account = (id, o = {}) => ({
  id,
  provider: "claude",
  providerName: "Claude",
  account: `${id}@a`,
  alias: "",
  keyServed: false,
  state: "active",
  cooldownUntil: null,
  recentErrors: 0,
  stale: false,
  limitHits: { count: 0, last: null },
  windows: [],
  cost: 0,
  ...o,
});

const flat = (layout) => layout.flatMap(([, ids]) => ids);

test("accounts: the most expensive account ranks below one that runs out in 16 hours, as the service sends them by cost", async () => {
  const { orderAccounts } = await pageModule();
  const now = Date.now();
  const reset = iso(now + 3 * DAY);
  // Readings every 143 minutes over the last day, the latest 10 minutes ago, the share left falling evenly.
  const hist = (from, left) =>
    Array.from({ length: 11 }, (_, i) => ({
      at: iso(now - 24 * HOUR + i * 143 * 60000),
      left: from + ((left - from) * i) / 10,
      start: iso(now - 4 * DAY),
      resetsAt: reset,
    }));
  const magpie = stubMagpie({
    quotas: async () => ({
      data: [
        { provider: "claude", user: "rich@a", windows: [{ name: "7 days", used: 20, resetsAt: reset }] },
        { provider: "codex", user: "soon@b", windows: [{ name: "7 days", used: 60, resetsAt: reset }] },
      ],
    }),
    quotasHistory: async () => ({
      data: [
        { provider: "claude", user: "rich@a", lines: [{ name: "7 days", points: hist(80, 80) }] },
        { provider: "codex", user: "soon@b", lines: [{ name: "7 days", points: hist(100, 40) }] },
      ],
    }),
  });
  const rows = [
    req(now - HOUR, { providerAccount: "rich@a", cost: 500 }),
    req(now - HOUR, { provider: "codex", providerName: "Codex", providerAccount: "soon@b", cost: 2 }),
  ];
  const d = (await build(magpie, ledgerOf(rows), "accounts", new URLSearchParams("period=7d"))).data;
  const rich = d.accounts.find((a) => a.account === "rich@a");
  const soon = d.accounts.find((a) => a.account === "soon@b");
  assert.equal(d.accounts[0], rich, "the service lists the most expensive account first");
  assert.ok(soon.windows[0].etaAt, "the cheap account runs out before its reset");
  const layout = orderAccounts(d.accounts, "urgent", now);
  assert.deepEqual(layout, [
    ["others", [soon.id, rich.id]],
    ["off", []],
  ]);
});

test("accounts: a 7-day forecast stands only while the 5-hour window shows use; an idle account is not urgent", async () => {
  const { needsAttention, riskOf, runOutWindow } = await pageModule();
  const now = Date.now();
  const weekReset = iso(now + 6 * DAY);
  const shortStart = now - 90 * 60000;
  const shortReset = iso(shortStart + 5 * HOUR);
  // The 7-day share rose 24 points since it began a day ago, the last of them 20 minutes ago: at that pace a run-out in
  // 76 hours, before its reset in 6 days.
  const week = [20, 21, 22, 23, 24].map((used, i) => ({
    at: iso(now - 3 * HOUR + i * 40 * 60000),
    left: 100 - used,
    start: iso(now - DAY),
    resetsAt: weekReset,
  }));
  week.push({ ...week[week.length - 1], at: iso(now) });
  // A 5-hour window started 90 minutes ago, read as the account served requests since.
  const fiveHours = (readings) =>
    readings.map(([ago, used]) => ({
      at: iso(now - ago * 60000),
      left: 100 - used,
      start: iso(shortStart),
      resetsAt: shortReset,
    }));
  const windows = (shortUsed) => [
    { name: "5 hours", used: shortUsed, resetsAt: shortReset },
    { name: "7 days", used: 24, resetsAt: weekReset },
  ];
  const magpie = stubMagpie({
    quotas: async () => ({
      data: [
        { provider: "claude", user: "idle@a", windows: windows(1) },
        { provider: "claude", user: "busy@a", windows: windows(10) },
      ],
    }),
    quotasHistory: async () => ({
      data: [
        {
          provider: "claude",
          user: "idle@a",
          lines: [
            { name: "7 days", points: week },
            {
              name: "5 hours",
              points: fiveHours([
                [88, 0],
                [70, 1],
                [0, 1],
              ]),
            },
          ],
        },
        {
          provider: "claude",
          user: "busy@a",
          lines: [
            { name: "7 days", points: week },
            {
              name: "5 hours",
              points: fiveHours([
                [88, 0],
                [50, 4],
                [20, 7],
                [0, 10],
              ]),
            },
          ],
        },
      ],
    }),
  });
  const d = (await build(magpie, ledgerOf([]), "accounts", new URLSearchParams("period=7d"))).data;
  const idle = d.accounts.find((a) => a.account === "idle@a");
  const busy = d.accounts.find((a) => a.account === "busy@a");
  assert.equal(idle.windows.find((w) => w.name === "7 days").etaAt, null);
  assert.equal(needsAttention(idle, now), false, "an account its 5-hour window shows idle is not urgent");
  const out = runOutWindow(busy, now);
  assert.deepEqual([out?.name, out?.etaBasis], ["7 days", 24]);
  assert.ok(Math.abs((Date.parse(out.etaAt) - now) / HOUR - 76) < 0.1, out.etaAt);
  // 76 hours ahead: its row warns of it, but it needs the reader only within 24 hours.
  assert.equal(needsAttention(busy, now), false);
  assert.equal(riskOf(busy, now), "warn");
});

test("accounts: an observed account forecasts its week while its 5-hour window rises, and is not urgent once both stopped", async (t) => {
  const { needsAttention, runOutWindow } = await pageModule();
  const z = (hms) => Date.parse(`2026-12-04T${hms}Z`);
  // magpie keeps each line's changes and, last, the account's latest reading; it read nothing from 16:30 to 18:16.
  const week = [
    ["06:00:00", 0],
    ["15:54:42", 1],
    ["16:12:26", 2],
    ["18:16:29", 20],
    ["18:23:33", 21],
    ["18:43:12", 22],
    ["19:08:22", 23],
    ["19:47:25", 24],
  ];
  const five = [
    ["15:54:42", 2],
    ["15:59:26", 3],
    ["16:12:26", 5],
    ["16:17:20", 6],
    ["16:30:18", 8],
    ["18:16:29", 75],
    ["18:23:33", 76],
    ["18:31:58", 78],
    ["18:43:12", 80],
    ["18:49:47", 81],
    ["19:08:22", 84],
    ["19:13:31", 85],
    ["19:27:32", 86],
    ["19:34:06", 87],
    ["19:49:44", 88],
    ["20:20:33", 89],
    ["20:50:59", 0],
    ["21:12:28", 1],
  ];
  const reads = [...week, ...five]
    .map(([hms]) => hms)
    .concat(["20:46:18", "22:05:59"])
    .sort();
  const weekStart = "2026-12-03T12:00:00Z";
  const weekReset = "2026-12-10T12:00:00Z";
  // The 5-hour window started again at 20:50.
  const fiveCycle = (hms) => (hms >= "20:50:00" ? z("20:50:00") : z("15:50:00"));
  const lineAt = (changes, cycle, hm) => {
    const shown = changes.filter(([hms]) => hms <= hm);
    const read = reads.filter((hms) => hms <= hm).at(-1);
    if (read > shown.at(-1)[0]) shown.push([read, shown.at(-1)[1]]);
    return shown.map(([hms, used]) => ({ at: iso(z(hms)), left: 100 - used, ...cycle(hms) }));
  };
  const at = async (hm) => {
    t.mock.timers.enable({ apis: ["Date"], now: z(hm) });
    try {
      const weekLine = lineAt(week, () => ({ start: weekStart, resetsAt: weekReset }), hm);
      const fiveLine = lineAt(
        five,
        (hms) => ({ start: iso(fiveCycle(hms)), resetsAt: iso(fiveCycle(hms) + 5 * HOUR) }),
        hm,
      );
      const windows = [
        { name: "5 hours", used: 100 - fiveLine.at(-1).left, resetsAt: fiveLine.at(-1).resetsAt },
        { name: "7 days", used: 100 - weekLine.at(-1).left, resetsAt: weekReset },
      ];
      const magpie = stubMagpie({
        quotas: async () => ({ data: [{ provider: "claude", kind: "subscription", user: "five@a", windows }] }),
        quotasHistory: async () => ({
          data: [
            {
              provider: "claude",
              user: "five@a",
              lines: [
                { name: "7 days", points: weekLine },
                { name: "5 hours", points: fiveLine },
              ],
            },
          ],
        }),
      });
      const [a] = (await build(magpie, ledgerOf([]), "accounts", new URLSearchParams("period=7d"))).data.accounts;
      const weekEta = Boolean(a.windows.find((w) => w.name === "7 days").etaAt);
      return { weekEta, runsOut: runOutWindow(a, z(hm)) !== null, urgent: needsAttention(a, z(hm)) };
    } finally {
      t.mock.timers.reset();
    }
  };
  // While use goes on the week forecasts, though the 5-hour window runs out sooner.
  assert.deepEqual(await at("18:45:00"), { weekEta: true, runsOut: true, urgent: true });
  // From an hour after the week last rose nothing runs out; at 20:49 the 5-hour window, at 89%, is urgent on its own.
  assert.deepEqual(await at("20:49:00"), { weekEta: false, runsOut: false, urgent: true });
  for (const hm of ["20:52:00", "21:15:00", "22:06:30"]) {
    assert.deepEqual([hm, await at(hm)], [hm, { weekEta: false, runsOut: false, urgent: false }]);
  }
});

test("accounts: an account Failures says needs the reader is urgent and pressing, its badge names the cause, whatever its quota", async () => {
  const { orderAccounts, badgeOf, riskOf, needsAttention } = await pageModule();
  const now = NOW;
  const held = account("held", {
    windows: [win("5h", 10)],
    attention: { cause: "blocked", short: "Suspended", since: iso(now - HOUR), ongoing: true },
  });
  const full = account("full", { windows: [win("5h", 90)] });
  const calm = account("calm", { windows: [win("5h", 5)] });
  assert.deepEqual(orderAccounts([calm, full, held], "urgent", now), [
    ["p:claude", ["held", "full", "calm"]],
    ["off", []],
  ]);
  assert.deepEqual([badgeOf(held, now), riskOf(held, now), needsAttention(held, now)], ["attention", "danger", true]);
  // Switched off, it is no longer urgent: Failures closes its item then too.
  const off = { ...held, state: "disabled" };
  assert.deepEqual([badgeOf(off, now), needsAttention(off, now)], ["disabled", false]);
});

test("accounts: ties go by name, cost never decides, and disabled accounts come last", async () => {
  const { orderAccounts } = await pageModule();
  const list = [
    account("zed", { cost: 900, windows: [win("5 hours", 10)] }),
    account("amy", { cost: 1, windows: [win("5 hours", 10)] }),
    account("off", { state: "disabled", windows: [win("5 hours", 99)] }),
    account("gone", { state: "removed" }),
    account("cool", { cooldownUntil: iso(NOW + HOUR), windows: [win("5 hours", 5)] }),
    account("err", { recentErrors: 5, windows: [win("5 hours", 5)] }),
    account("hot", { windows: [win("5 hours", 92)] }),
    account("eta", { windows: [win("5 hours", 60, { etaAt: iso(NOW + 16 * HOUR) })] }),
    account("Bob", { alias: "bob", windows: [win("5 hours", 10)] }),
  ];
  assert.deepEqual(orderAccounts(list, "urgent", NOW), [
    ["p:claude", ["cool", "err", "eta", "hot", "amy", "Bob", "zed"]],
    ["off", ["gone", "off"]],
  ]);
  assert.deepEqual(orderAccounts(list, "name", NOW).at(-1), ["off", ["gone", "off"]]);
  assert.deepEqual(orderAccounts(list, "name", NOW)[0][1], ["amy", "Bob", "cool", "err", "eta", "hot", "zed"]);
  const sooner = account("sooner", { windows: [win("5 hours", 1, { resetsAt: iso(NOW + HOUR) })] });
  assert.equal(orderAccounts([...list, sooner], "reset", NOW)[0][1][0], "sooner");
});

test("accounts: a refresh keeps the order shown when the ranks change; new rows join the end of their group", async () => {
  const { orderAccounts, keepOrder } = await pageModule();
  const before = [
    account("a", { windows: [win("5 hours", 90)] }),
    account("b", { windows: [win("5 hours", 10, { resetsAt: iso(NOW + HOUR) })] }),
    account("c", { windows: [win("5 hours", 10, { resetsAt: iso(NOW + 2 * HOUR) })] }),
    account("d", { windows: [win("5 hours", 10)] }),
  ];
  const shown = orderAccounts(before, "urgent", NOW);
  assert.deepEqual(flat(shown), ["a", "b", "c", "d"]);
  // c now runs out first and a has eased off; d is gone and e is new.
  const after = [
    account("a", { windows: [win("5 hours", 20)] }),
    account("b", { windows: [win("5 hours", 10, { resetsAt: iso(NOW + HOUR) })] }),
    account("c", { recentErrors: 9, windows: [win("5 hours", 95)] }),
    account("e", { windows: [win("5 hours", 1)] }),
  ];
  assert.deepEqual(flat(orderAccounts(after, "urgent", NOW)), ["c", "b", "a", "e"]);
  assert.deepEqual(keepOrder(shown, orderAccounts(after, "urgent", NOW)), [
    ["p:claude", ["a", "b", "c", "e"]],
    ["off", []],
  ]);
});

test("accounts: an account disabled after load moves to the disabled fold at the next refresh, and the other rows keep their places", async () => {
  const { orderAccounts, keepOrder } = await pageModule();
  const before = [
    account("a", { windows: [win("5 hours", 90)] }),
    account("b", { windows: [win("5 hours", 85)] }),
    account("c", { windows: [win("5 hours", 10, { resetsAt: iso(NOW + HOUR) })] }),
    account("d", { windows: [win("5 hours", 10)] }),
    account("z", { state: "disabled", windows: [win("5 hours", 1)] }),
  ];
  const shown = orderAccounts(before, "urgent", NOW);
  // b is disabled, z enabled again, and d now ranks above c.
  const after = [
    account("a", { windows: [win("5 hours", 90)] }),
    account("b", { state: "disabled", windows: [win("5 hours", 85)] }),
    account("c", { windows: [win("5 hours", 10, { resetsAt: iso(NOW + HOUR) })] }),
    account("d", { windows: [win("5 hours", 95)] }),
    account("z", { windows: [win("5 hours", 1)] }),
  ];
  assert.deepEqual(keepOrder(shown, orderAccounts(after, "urgent", NOW)), [
    ["p:claude", ["a", "c", "d", "z"]],
    ["off", ["b"]],
  ]);
});

test("accounts: a provider with several accounts or a verdict has a group of its own, the most urgent first, and the rest share the last", async () => {
  const { orderAccounts, keepOrder } = await pageModule();
  const of = (id, provider, o = {}) =>
    account(id, { provider, providerName: provider.toUpperCase(), windows: [win("5 hours", 10)], ...o });
  const hot = { windows: [win("5 hours", 95)] };
  const list = [
    of("a1", "acme"),
    of("a2", "acme"),
    of("b1", "bolt"),
    of("b2", "bolt", hot),
    of("c1", "coil", hot),
    of("d1", "dune"),
    of("e1", "echo", { state: "disabled" }),
  ];
  assert.deepEqual(orderAccounts(list, "urgent", NOW, new Set(["dune"])), [
    ["p:bolt", ["b2", "b1"]],
    ["p:acme", ["a1", "a2"]],
    ["p:dune", ["d1"]],
    ["others", ["c1"]],
    ["off", ["e1"]],
  ]);
  assert.deepEqual(
    orderAccounts(list, "name", NOW).map(([g]) => g),
    ["p:acme", "p:bolt", "others", "off"],
  );
  // A second account of a provider makes it a group, over the disabled accounts.
  const shown = orderAccounts(list, "urgent", NOW);
  const more = keepOrder(shown, orderAccounts([...list, of("c2", "coil")], "urgent", NOW));
  assert.deepEqual(more.at(-2), ["p:coil", ["c1", "c2"]]);
  assert.equal(more.at(-1)[0], "off");
});

test("accounts: the view's clock next moves at the soonest reset, run-out or cooldown end still ahead", async () => {
  const { nextChangeAt } = await pageModule();
  const list = [
    account("a", { windows: [win("5 hours", 40, { resetsAt: iso(NOW - HOUR), etaAt: iso(NOW + 3 * HOUR) })] }),
    account("b", { cooldownUntil: iso(NOW + 2 * HOUR), windows: [win("7 days", 10)] }),
  ];
  assert.equal(nextChangeAt(list, NOW), NOW + 2 * HOUR);
  assert.equal(nextChangeAt([account("c", { windows: [] })], NOW), null);
});

test("accounts: a run-out time passed while the window is in use is now, until the forecast lapses", async () => {
  const { runOutAt, needsAttention, nextChangeAt } = await pageModule();
  const lapse = NOW + 30 * 60000;
  const a = account("near", {
    windows: [
      win("5 hours", 60, { resetsAt: iso(NOW + 2 * HOUR), etaAt: iso(NOW - 10 * 60000), etaUntil: iso(lapse) }),
    ],
  });
  assert.deepEqual([runOutAt(a, NOW), needsAttention(a, NOW)], [NOW, true]);
  assert.equal(nextChangeAt([a], NOW), lapse);
  assert.deepEqual([runOutAt(a, lapse), needsAttention(a, lapse)], [null, false]);
});

test("accounts: without a forecast, the account to run out first is the one whose row shades the soonest run-out at its cycle's pace", async () => {
  const { paceRunOut } = await pageModule();
  // A week that started 4 days ago and resets in 3.
  const week = (used, o = {}) =>
    win("7 days", used, {
      course: {
        parts: [
          [
            [NOW - 4 * DAY, 0],
            [NOW, used],
          ],
        ],
        length: 7 * DAY,
      },
      ...o,
    });
  const slow = account("slow", { windows: [week(40)] });
  const fast = account("fast", { windows: [week(80)] });
  const faster = account("faster", { windows: [week(90)] });
  assert.equal(paceRunOut([slow], NOW), null, "40% in 4 days is 70% by the reset");
  const { a, at } = paceRunOut([slow, fast, faster], NOW);
  assert.equal(a.id, "faster");
  assert.equal(Math.round((at - NOW) / HOUR), Math.round((96 * 10) / 90));
  const forecast = { etaAt: iso(NOW + 5 * HOUR), etaUntil: iso(NOW + 2 * HOUR) };
  assert.equal(paceRunOut([account("told", { windows: [week(90, forecast)] })], NOW), null, "its forecast says it");
  assert.equal(paceRunOut([account("full", { windows: [week(100)] })], NOW), null, "it is used up already");
});

test("accounts: a row draws the week that runs out first, not another of the same length that is hardly used", async () => {
  const { rowWindows } = await pageModule();
  const course = (length, used) => ({
    length,
    parts: [
      [
        [NOW - DAY, 0],
        [NOW, used],
      ],
    ],
  });
  const forecast = { etaAt: iso(NOW + 17 * HOUR), etaUntil: iso(NOW + HOUR) };
  const five = win("5 hours", 66, { resetsAt: iso(NOW + HOUR), course: course(5 * HOUR, 66) });
  const week = (used, o = {}) => win("7 days", used, { course: course(7 * DAY, used), ...o });
  const fable = (used) => win("7 days · Fable", used, { course: course(7 * DAY, used) });
  const shown = (...windows) => {
    const { main, other } = rowWindows({ windows }, NOW);
    return [main?.name, other?.name];
  };
  assert.deepEqual(shown(five, week(92, forecast), fable(0)), ["7 days", "5 hours"]);
  assert.deepEqual(shown(five, week(20), fable(100)), ["7 days · Fable", "5 hours"]);
  assert.deepEqual(shown(five, week(5), fable(5)), ["7 days", "5 hours"], "alike, the first stays");
  // One that is used up is never left out for one that is not.
  const day = win("Daily", 100, { resetsAt: iso(NOW + 9 * HOUR), course: course(DAY, 100) });
  assert.deepEqual(shown(five, day, week(20)), ["7 days", "Daily"]);
  // Without a known length the later reset is the longer window.
  const plan = (hours) => win("Window", 0, { resetsAt: iso(NOW + hours * HOUR) });
  const [soon, late] = [plan(2), plan(60)];
  assert.equal(rowWindows({ windows: [soon, late] }, NOW).main, late);
});

test("accounts: a window read as used up runs out no more, though its forecast has not lapsed", async () => {
  const { runOutAt, windowRunOut } = await pageModule();
  const w = win("5 hours", 100, {
    resetsAt: iso(NOW + 2 * HOUR),
    etaAt: iso(NOW + 30 * 60000),
    etaUntil: iso(NOW + HOUR),
  });
  assert.equal(windowRunOut(w, NOW), null);
  assert.equal(runOutAt(account("full", { windows: [w] }), NOW), null);
});

test("accounts: a used-up account's row resets when its last used-up window does, the time Overview names", async () => {
  const { nextReset } = await pageModule();
  const fiveReset = NOW + 2 * HOUR;
  const weekReset = NOW + 2 * DAY + 15 * HOUR;
  const windows = (five, week) => [
    win("5 hours", five, { resetsAt: iso(fiveReset) }),
    win("7 days", week, { resetsAt: iso(weekReset) }),
  ];
  const usedUp = (a) => {
    const [x] = mergeNeeds({ open: [], accounts: [a], keys: null, now: NOW });
    return [x.kind, x.window, Date.parse(x.reset)];
  };
  const week = account("week", { windows: windows(40, 100) });
  assert.equal(nextReset(week, NOW), weekReset);
  assert.deepEqual(usedUp(week), ["usedUp", "7 days", weekReset]);
  // Both used up: it serves again only once the later one resets.
  const both = account("both", { windows: windows(100, 100) });
  assert.equal(nextReset(both, NOW), weekReset);
  assert.deepEqual(usedUp(both), ["usedUp", "7 days", weekReset]);
  // Nothing used up: the next reset.
  assert.equal(nextReset(account("calm", { windows: windows(40, 60) }), NOW), fiveReset);
});

test("accounts: rows that would read the same get the shortest end of their ids that tells them apart; the others none", async () => {
  const { twinTags } = await pageModule();
  const key = (id, o = {}) =>
    account(id, { provider: "anthropic", providerName: "Anthropic", account: "Team key", keyServed: true, ...o });
  const tags = twinTags([
    key("anthropic/fp9a1c2b7d"),
    key("anthropic/fp4d1c2b7d"),
    key("anthropic/fp00ff11"),
    key("anthropic/fp22ee33", { plan: "Scale" }),
    account("claude/solo@a"),
  ]);
  assert.deepEqual(Object.fromEntries(tags), {
    "anthropic/fp9a1c2b7d": "…a1c2b7d",
    "anthropic/fp4d1c2b7d": "…d1c2b7d",
    "anthropic/fp00ff11": "…ff11",
  });
});

test("accounts: forecasts of 24 hours or more round to the half day, shorter ones to the hour", async () => {
  const { forecastHours } = await pageModule();
  assert.equal(forecastHours(NOW + 39 * HOUR, NOW), forecastHours(NOW + 41 * HOUR, NOW));
  assert.equal(forecastHours(NOW + 39 * HOUR, NOW), 36);
  assert.equal(forecastHours(NOW + 44 * HOUR, NOW), 48);
  assert.equal(forecastHours(NOW + 15.6 * HOUR, NOW), 16);
  assert.equal(forecastHours(NOW + 20 * 60000, NOW), 0);
});

test("accounts: a window whose reset has passed is waiting for its next reading, and no longer counts as urgent", async () => {
  const { resetPassed, needsAttention, riskOf } = await pageModule();
  const stale = win("5 hours", 92, { resetsAt: iso(NOW - 10 * 60000), etaAt: iso(NOW - HOUR) });
  const week = win("7 days", 7, { resetsAt: iso(NOW + 3 * DAY) });
  assert.equal(resetPassed(stale, NOW), true);
  assert.equal(resetPassed(week, NOW), false);
  const a = account("x", { windows: [stale, week, win("Extra", 50, { stops: false })] });
  assert.equal(needsAttention(a, NOW), false);
  assert.equal(riskOf(a, NOW), "ok");
});

test("accounts: the open row, sort, key tab and disabled fold round-trip through the URL, and defaults leave it", async () => {
  const { readLocalUi, localUiChanges, DEFAULT_LOCAL_UI } = await pageModule();
  const picked = { open: "a:claude/x@a.com", acctSort: "name", keyTab: "idle", showOff: true };
  const changes = localUiChanges(picked);
  assert.deepEqual(changes, { row: "a:claude/x@a.com", asort: "name", ktab: "idle", off: "1" });
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(changes)) q.set(k, String(v));
  assert.deepEqual(readLocalUi(new URLSearchParams(q.toString())), { ...DEFAULT_LOCAL_UI, ...picked });
  assert.deepEqual(localUiChanges({ open: "", acctSort: "urgent", keyTab: "limited", showOff: false }), {
    row: null,
    asort: null,
    ktab: null,
    off: null,
  });
  // Values the page does not know read as the defaults.
  assert.deepEqual(readLocalUi(new URLSearchParams("row=x&asort=cost&ktab=all&off=yes")), DEFAULT_LOCAL_UI);
});

test("accounts: a run-out needs the reader within 24 hours; one further ahead only warns", async () => {
  const { needsAttention, riskOf, runOutAt, nearBudget, RUN_OUT_SOON } = await pageModule();
  assert.equal(RUN_OUT_SOON, 24 * HOUR);
  const runningOut = (hours) =>
    account(`out-${hours}`, {
      windows: [
        win("7 days", 40, { resetsAt: iso(NOW + 3 * DAY), etaAt: iso(NOW + hours * HOUR), etaUntil: iso(NOW + DAY) }),
      ],
    });
  for (const [hours, urgent, dot] of [
    [23, true, "danger"],
    [25, false, "warn"],
  ]) {
    const a = runningOut(hours);
    assert.deepEqual(
      [hours, runOutAt(a, NOW), needsAttention(a, NOW), riskOf(a, NOW)],
      [hours, NOW + hours * HOUR, urgent, dot],
    );
  }
  // A gateway key's limit is near by the same rule, or at 80% used whenever it runs out.
  const limit = (o) => ({
    period: "week",
    start: null,
    cost: 30,
    costLimit: 100,
    tokens: 0,
    tokenLimit: null,
    reset: iso(NOW + 3 * DAY),
    spent: false,
    costPerHour: 1,
    tokensPerHour: null,
    fromCycle: false,
    runsOutAt: null,
    tokensRunOutAt: null,
    ...o,
  });
  const key = (o) => ({ id: "k", name: "K", limits: [limit(o)] });
  assert.equal(nearBudget(key({ runsOutAt: iso(NOW + 23 * HOUR) }), NOW), true);
  assert.equal(nearBudget(key({ runsOutAt: iso(NOW + 25 * HOUR) }), NOW), false);
  assert.equal(nearBudget(key({ cost: 80, runsOutAt: iso(NOW + 60 * HOUR) }), NOW), true);
});

test("accounts: a key row the address opens is found under the tab that lists it, an idle key under Idle", async () => {
  const { orderKeys, keyTabOf } = await pageModule();
  const lim = {
    period: "week",
    cost: 10,
    costLimit: 100,
    tokens: 0,
    tokenLimit: null,
    runsOutAt: null,
    tokensRunOutAt: null,
  };
  const keys = [
    { id: "capped", name: "Capped", limits: [lim] },
    { id: "open", name: "Open", limits: [] },
    { id: "javis", name: "javis", limits: [lim] },
  ];
  const idle = [{ id: "javis", name: "javis", masked: "", off: false, last: null, lastRejected: null }];
  const layout = orderKeys(keys, idle);
  assert.deepEqual(
    ["capped", "open", "javis", "gone"].map((id) => keyTabOf(layout, id)),
    ["limited", "unlimited", "idle", null],
  );
});
