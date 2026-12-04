// The accounts view orders its rows in the page from the fields the service sends: by urgency, never by cost, and
// a refresh keeps the order shown. Its open row, sort, key tab and disabled fold live in the page URL.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { build } from "../src/server/build.ts";
import { DAY, HOUR, ledgerOf, req, stubMagpie } from "./fixtures.mjs";

async function pageModule() {
  const out = await esbuild.build({
    stdin: {
      contents: `export * from "./src/ui/accountsOrder.ts"; export { readLocalUi, localUiChanges, DEFAULT_LOCAL_UI } from "./src/ui/urlState.ts";`,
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
  const hist = (from, left) => [
    { at: iso(now - 5 * HOUR), left: from, start: iso(now - 4 * DAY), resetsAt: reset },
    { at: iso(now - 10 * 60000), left, start: iso(now - 4 * DAY), resetsAt: reset },
  ];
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
        { provider: "codex", user: "soon@b", lines: [{ name: "7 days", points: hist(70, 40) }] },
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
    ["urgent", [soon.id]],
    ["normal", [rich.id]],
    ["off", []],
  ]);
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
    ["urgent", ["held", "full"]],
    ["normal", ["calm"]],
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
    ["urgent", ["cool", "err", "eta", "hot"]],
    ["normal", ["amy", "Bob", "zed"]],
    ["off", ["gone", "off"]],
  ]);
  // By name and by reset, every enabled account is one group; the disabled ones still come last.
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
    ["urgent", ["a"]],
    ["normal", ["b", "c", "e"]],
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
    ["urgent", ["a"]],
    ["normal", ["c", "d", "z"]],
    ["off", ["b"]],
  ]);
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

test("accounts: forecasts of 24 hours or more round to the half day, shorter ones to the hour", async () => {
  const { forecastHours } = await pageModule();
  assert.equal(forecastHours(NOW + 39 * HOUR, NOW), forecastHours(NOW + 41 * HOUR, NOW));
  assert.equal(forecastHours(NOW + 39 * HOUR, NOW), 36);
  assert.equal(forecastHours(NOW + 44 * HOUR, NOW), 48);
  assert.equal(forecastHours(NOW + 15.6 * HOUR, NOW), 16);
  assert.equal(forecastHours(NOW + 20 * 60000, NOW), 0);
});

test("accounts: a window whose reset has passed is waiting for its next reading, and no longer counts as urgent", async () => {
  const { resetPassed, needsAttention, riskOf, slotWindows } = await pageModule();
  const stale = win("5 hours", 92, { resetsAt: iso(NOW - 10 * 60000), etaAt: iso(NOW - HOUR) });
  const week = win("7 days", 7, { resetsAt: iso(NOW + 3 * DAY) });
  assert.equal(resetPassed(stale, NOW), true);
  assert.equal(resetPassed(week, NOW), false);
  const a = account("x", { windows: [stale, week, win("Extra", 50, { stops: false })] });
  assert.equal(needsAttention(a, NOW), false);
  assert.equal(riskOf(a, NOW), "ok");
  assert.deepEqual(
    slotWindows(a).map((w) => w.name),
    ["5 hours", "7 days"],
  );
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
