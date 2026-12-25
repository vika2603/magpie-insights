// The hub (Overview): what needs the reader, right now, the range's figures as the other views count them, recent
// events, and its panels while magpie is slow, unreadable or without an admin key. The hub is the view `overview`.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { AiStore } from "../src/server/ai/index.ts";
import { build } from "../src/server/build.ts";
import { withLang } from "../src/server/lang.ts";
import { LastSeen } from "../src/server/lastSeen.ts";
import { createOps, MAGPIE_SOURCES } from "../src/server/ops.ts";
import { executeReadTool } from "../src/server/tools/index.ts";
import { viewContext } from "../src/server/views/filter.ts";
import { needsAttention, RUN_OUT_SOON } from "../src/shared/accountState.ts";
import { eventLink, eventText, needAdvice, needLink, needText } from "../src/shared/hubText.ts";
import { asksReader, mergeNeeds } from "../src/shared/needs.ts";
import { buildViewportContext } from "../src/shared/viewport.ts";
import { atNoon, DAY, HOUR, ledgerOf, req, stubMagpie } from "./fixtures.mjs";

const iso = (ms) => new Date(ms).toISOString();
const MIN = 60000;
const ON_HOLD =
  "Your account is on hold and can't use Claude Code. View details or appeal: https://claude.ai/restricted";

const hubOf = async (magpie, ledger, query = "period=today", aiStore = null) =>
  (await build(magpie, ledger, "overview", new URLSearchParams(query), aiStore)).data;

/* ------------------------------ Needs ------------------------------ */

/** A quota window as the service sends it. */
const win = (name, used, o = {}) => ({
  name,
  used,
  resetsAt: iso(Date.parse("2026-12-04T12:00:00Z") + 3 * DAY),
  start: null,
  elapsed: null,
  status: used >= 85 ? "danger" : "ok",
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
const NOW = Date.parse("2026-12-04T12:00:00Z");
const account = (id, o = {}) => ({
  id: `claude/${id}`,
  provider: "claude",
  providerName: "Claude Code",
  account: id,
  alias: "",
  keyServed: false,
  state: "active",
  cooldownUntil: null,
  recentErrors: 0,
  windows: [],
  attention: null,
  ...o,
});
const limit = (o) => ({
  period: "week",
  start: null,
  cost: 10,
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
const key = (id, limits, o = {}) => ({ id, name: id.toUpperCase(), limits, attention: null, ...o });
const attention = (cause, kind, id, o = {}) => ({
  id: `${cause}|${kind}|${id}|${o.model || ""}`,
  cause,
  scope: { kind, id, name: id, provider: kind === "account" ? "Claude Code" : "" },
  model: "",
  first: iso(NOW - 2 * HOUR),
  last: iso(NOW - 30 * MIN),
  failed: 3,
  rescued: 0,
  ongoing: true,
  streak: 0,
  message: "",
  appeal: "",
  closed: "",
  closedAt: null,
  ...o,
});

test("needs: one item per account, key or thread at its most urgent reason, ranked as the brief's table", () => {
  const out = (h) => iso(NOW + h * HOUR);
  const accounts = [
    // A Failures item of a fix cause outranks the account's run-out.
    account("held", {
      attention: { cause: "blocked" },
      windows: [win("5 hours", 50, { etaAt: out(2), etaUntil: out(4) })],
    }),
    account("full", { windows: [win("5 hours", 100, { resetsAt: out(1) }), win("7 days", 90)] }),
    account("soon", { windows: [win("7 days", 60, { etaAt: out(5), etaUntil: out(6) })] }),
    account("sooner", { windows: [win("7 days", 60, { etaAt: out(3), etaUntil: out(6) })] }),
    account("failing", { attention: { cause: "failing" } }),
    account("tries", { recentErrors: 4 }),
    account("cool", { cooldownUntil: out(1) }),
    account("high", { windows: [win("7 days", 92)] }),
    account("higher", { windows: [win("7 days", 95)] }),
    account("calm", { windows: [win("7 days", 40)] }),
    account("off", { state: "disabled", windows: [win("7 days", 99)] }),
  ];
  const keys = [
    key("spent", [limit({ cost: 100, spent: true })]),
    key("runs", [limit({ runsOutAt: out(10) })]),
    key("near", [limit({ cost: 85 })]),
    key("far", [limit({ cost: 30, runsOutAt: out(30) })]),
    key("blocked", [limit({ cost: 90 })]),
  ];
  const open = [
    attention("blocked", "account", "claude/held"),
    attention("keySetup", "key", "blocked", { model: "m9" }),
    attention("failing", "account", "claude/failing", { ongoing: false }),
  ];
  const threads = [
    { id: "t1", title: "Raise a limit", pending: 2 },
    { id: "t2", title: "Nothing waits", pending: 0 },
  ];
  const needs = mergeNeeds({ open, accounts, keys, threads, now: NOW });
  assert.deepEqual(
    needs.map((x) => [x.rank, x.kind, x.scope.id]),
    [
      [1, "cause", "claude/held"],
      [1, "cause", "blocked"],
      [2, "keySpent", "spent"],
      [3, "keyRunsOut", "runs"],
      [4, "cause", "claude/failing"],
      [7, "aiCards", "t1"],
      // Nothing to do: other accounts of the provider have room, or it is only close.
      [2, "usedUp", "claude/full"],
      [3, "runsOut", "claude/sooner"],
      [3, "runsOut", "claude/soon"],
      [5, "failedTries", "claude/tries"],
      [5, "cooling", "claude/cool"],
      [6, "nearLimit", "claude/higher"],
      [6, "nearLimit", "claude/high"],
      [6, "keyNear", "near"],
    ],
  );
  assert.deepEqual(needs.map(asksReader), [...Array(6).fill(true), ...Array(8).fill(false)]);
  // Failures items keep their ids; the others are named by kind and scope, the same at every poll.
  assert.equal(needs[0].id, "blocked|account|claude/held|");
  const full = needs.find((x) => x.scope.id === "claude/full");
  assert.equal(full.id, "usedUp|account|claude/full");
  // The accounts with an item are exactly those Accounts groups as needing attention.
  assert.deepEqual(
    needs
      .filter((x) => x.scope.kind === "account")
      .map((x) => x.scope.id)
      .sort(),
    accounts
      .filter((a) => needsAttention(a, NOW))
      .map((a) => a.id)
      .sort(),
  );
  assert.deepEqual(needLink(needs[0]), { view: "anomalies", fi: "blocked|account|claude/held|" });
  assert.deepEqual(needLink(needs[2]), { view: "accounts", row: "k:spent" });
  assert.deepEqual(needLink(full), { view: "accounts", row: "a:claude/full" });
  assert.deepEqual(needLink(needs[5]), { view: "ai", thread: "t1" });
});

test("needs: a quota used up or soon to be asks something of the reader only while no other account of the provider has room", () =>
  withLang("en", () => {
    const spent = account("spent", { windows: [win("5 hours", 100, { resetsAt: iso(NOW + HOUR) })] });
    const soon = account("soon", {
      windows: [win("5 hours", 70, { etaAt: iso(NOW + HOUR), etaUntil: iso(NOW + 2 * HOUR) })],
    });
    const needsOf = (...accounts) => mergeNeeds({ open: [], accounts, keys: null, now: NOW });
    const asked = (...accounts) =>
      needsOf(...accounts)
        .filter(asksReader)
        .map((x) => x.scope.id);

    // Alone, and beside accounts that cannot take over: nearly full, off, cooling down, failing, another provider's.
    const others = [
      account("full", { windows: [win("7 days", 91)] }),
      account("off", { state: "disabled" }),
      account("cool", { cooldownUntil: iso(NOW + HOUR) }),
      account("bad", { recentErrors: 9 }),
      { ...account("else"), id: "codex/else", provider: "codex" },
    ];
    assert.deepEqual(asked(spent), ["claude/spent"]);
    assert.deepEqual(asked(spent, ...others), ["claude/spent"]);
    assert.match(needAdvice(needsOf(spent)[0]), /^No other account here has room/);

    // One with room stands in, though it runs out itself soon, which then needs the reader.
    assert.deepEqual(asked(spent, soon), ["claude/soon"]);
    const eased = needsOf(spent, account("calm"), account("calm2"));
    assert.deepEqual([eased[0].level, eased[0].spare], ["warn", 2]);
    assert.equal(needAdvice(eased[0]), "2 other accounts of this provider can serve: nothing to do");
    // A suspended account is the reader's to fix however many others there are.
    const held = account("held", { attention: { cause: "blocked" } });
    const open = [attention("blocked", "account", "claude/held")];
    const [first] = mergeNeeds({ open, accounts: [held, account("calm")], keys: null, now: NOW });
    assert.deepEqual([first.kind, asksReader(first)], ["cause", true]);
    assert.match(needAdvice(first), /^Switch it off or remove it/);
  }));

test("needs: a run-out 23 hours away is an item, one 25 hours away is not, for accounts and keys alike", () => {
  const at = (h) => iso(NOW + h * HOUR);
  const needs = (h) =>
    mergeNeeds({
      open: [],
      accounts: [account("a", { windows: [win("7 days", 40, { etaAt: at(h), etaUntil: at(30) })] })],
      keys: [key("k", [limit({ runsOutAt: at(h) })])],
      now: NOW,
    }).map((x) => x.kind);
  assert.equal(RUN_OUT_SOON, 24 * HOUR);
  assert.deepEqual(needs(23), ["runsOut", "keyRunsOut"]);
  assert.deepEqual(needs(25), []);
});

test("needs read in the page's words: who, what and when", () =>
  withLang("en", () => {
    const [item] = mergeNeeds({
      open: [],
      accounts: [
        account("a@b", { windows: [win("7 days", 60, { etaAt: iso(NOW + 7 * HOUR), etaUntil: iso(NOW + DAY) })] }),
      ],
      keys: null,
      now: NOW,
    });
    assert.equal(needText(item, { now: NOW }), "Claude Code · a@b: 7 days runs out in ≈ 7 h");
  }));

/* ------------------------------ The hub against the other views ------------------------------ */

/** A day of traffic: two keys, sessions, a failure, a cancelled request, a blocked one and an unpriced one. */
function dayRows(now) {
  const rows = [];
  for (let k = 0; k < 40; k++) {
    rows.push(
      req(now - (k + 1) * 7 * MIN, {
        session: k % 3 ? "s-big" : "s-small",
        cost: k % 3 ? 2 : 1,
        callerKeyId: k % 2 ? "k1" : "k2",
        callerKeyName: k % 2 ? "K1" : "K2",
      }),
    );
  }
  rows.push(req(now - 3 * HOUR, { session: "", cost: 0.5 }));
  rows.push(req(now - 2 * HOUR, { status: 500, err: "upstream server error", session: "s-small" }));
  rows.push(req(now - 2 * HOUR + 1000, { status: 500, err: "upstream server error", session: "s-small" }));
  rows.push(req(now - 90 * MIN, { canceled: true, status: 499, session: "s-big" }));
  rows.push(
    req(now - 80 * MIN, {
      provider: "",
      providerAccount: "",
      rejected: true,
      status: 403,
      err: "model not allowed for the gateway key",
      callerKeyId: "k2",
      callerKeyName: "K2",
    }),
  );
  rows.push(req(now - 70 * MIN, { unpriced: true, cost: 0, session: "s-big" }));
  // Yesterday, for the previous period.
  for (let k = 0; k < 10; k++) rows.push(req(now - DAY - (k + 1) * 10 * MIN, { session: "s-old" }));
  return rows;
}

test("the hub's usage, failures and sessions equal Usage's figures, Failures' health and Requests' sessions", async (ctx) => {
  atNoon(ctx);
  const now = Date.now();
  const ledger = ledgerOf(dayRows(now));
  const magpie = stubMagpie();
  for (const period of ["today", "7d"]) {
    const q = `period=${period}`;
    const h = await hubOf(magpie, ledger, q);
    const ov = (await build(magpie, ledger, "usage", new URLSearchParams(q))).data;
    const an = (await build(magpie, ledger, "anomalies", new URLSearchParams(q))).data;
    const rq = (await build(magpie, ledger, "requests", new URLSearchParams(`${q}&mode=sessions&sort=cost`))).data;
    assert.deepEqual(h.usage.kpi, {
      cost: ov.kpi.cost,
      calls: ov.kpi.calls,
      tokens: ov.kpi.tokens,
      hitRate: ov.kpi.hitRate,
      unpriced: ov.kpi.unpriced,
    });
    assert.equal(h.usage.bucket, ov.bucket);
    assert.deepEqual(
      h.usage.trend.map((b) => b.time),
      ov.buckets.map((b) => b.time),
    );
    assert.deepEqual(h.usage.prev, {
      label: ov.compare.label,
      cost: ov.compare.kpi.cost,
      calls: ov.compare.kpi.calls,
      tokens: ov.compare.kpi.tokens,
      hitRate: ov.compare.kpi.hitRate,
    });
    assert.deepEqual(h.usage.month, ov.month);
    const health = an.health;
    assert.deepEqual(
      [h.failures.requests, h.failures.failed, h.failures.blocked, h.failures.retriedOk, h.failures.canceled],
      [health.requests, health.failed, health.blocked, health.retriedOk, health.canceled],
    );
    assert.equal(h.failures.rate, health.failureRate);
    assert.equal(h.failures.answeredByOther?.requests ?? 0, health.answeredByOther);
    assert.deepEqual(h.failures.prev, health.prev && { label: health.prev.label, rate: health.prev.failureRate });
    const top = an.causes
      .filter((g) => g.advice !== "none")
      .sort((a, b) => b.failed + b.blocked - (a.failed + a.blocked))[0];
    assert.deepEqual(h.failures.topCause, { cause: top.cause, failed: top.failed, blocked: top.blocked });
    assert.equal(h.sessions.count, rq.sessionCount);
    assert.deepEqual(
      h.sessions.top.map((x) => [x.id, x.cost, x.calls]),
      rq.sessions.slice(0, 3).map((x) => [x.id, x.cost, x.calls]),
    );
    for (const [dim, spend] of Object.entries(h.spend)) {
      const table = (await build(magpie, ledger, "analysis", new URLSearchParams(`${q}&rows=${dim}&cols=none&all=1`)))
        .data;
      const paid = table.rows.filter((x) => x.stat.cost > 0 && x.id !== "");
      assert.equal(spend.none, table.rows.find((x) => x.id === "")?.stat.cost ?? 0, dim);
      assert.deepEqual(
        spend.top.map((x) => [x.id, x.name, x.cost.toFixed(6)]),
        paid.slice(0, 5).map((x) => [x.id, x.name, x.stat.cost.toFixed(6)]),
        dim,
      );
      assert.equal(spend.more, Math.max(0, paid.length - 5), dim);
    }
    assert.deepEqual(h.sessions.noSession, { calls: rq.noSessionCalls, cost: rq.noSessionCost });
  }
});

test("what moved the cost since the period before is Analysis' first causes, the others in the rest", async (ctx) => {
  atNoon(ctx);
  const now = Date.now();
  // Seven models: each cost $10 yesterday, and $10 more than the one before it today.
  const day = (at, cost) =>
    Array.from({ length: 7 }, (_, m) =>
      Array.from({ length: 10 }, (_, i) =>
        req(at - (m * 10 + i) * MIN, { model: `m${m}`, session: "", cost: cost(m) }),
      ),
    ).flat();
  const ledger = ledgerOf([...day(now - DAY, () => 1), ...day(now, (m) => 1 + m)]);
  const h = await hubOf(stubMagpie(), ledger, "period=today");
  const why = (await build(stubMagpie(), ledger, "analysis", new URLSearchParams("period=today"))).data.causes;
  assert.ok(why.list.length > 3);
  assert.deepEqual(h.causes.list, why.list.slice(0, 3));
  assert.equal(h.causes.change, why.change);
  assert.ok(Math.abs(h.causes.list.reduce((a, x) => a + x.change, h.causes.rest) - why.change) < 1e-6);
});

test("the hub ignores filters: a key, a model or a session filter changes none of its figures", async (ctx) => {
  atNoon(ctx);
  const now = Date.now();
  const ledger = ledgerOf(dayRows(now));
  const plain = await hubOf(stubMagpie(), ledger, "period=today");
  for (const filter of ["callerKey=k1", "model=m1", "session=s-big"]) {
    const narrowed = await hubOf(stubMagpie(), ledger, `period=today&${filter}`);
    assert.deepEqual({ ...narrowed, now: null }, { ...plain, now: null }, filter);
  }
});

test("right now: in flight from the trace, sessions active in the last 10 minutes and requests a minute over the last 5", async (ctx) => {
  atNoon(ctx);
  const now = Date.now();
  const rows = [
    ...[1, 2, 3, 4].map((m) => req(now - m * MIN, { session: "a" })),
    req(now - 2 * MIN, { session: "b", handed_on: true, status: 529 }),
    req(now - 8 * MIN, { session: "c" }),
    req(now - 20 * MIN, { session: "old" }),
  ];
  const routes = [
    { id: 1, done: false, session: "live" },
    { id: 2, done: false, session: "a" },
    { id: 3, done: true, session: "done" },
  ];
  const magpie = stubMagpie({ trace: async () => ({ routes }) });
  const ledger = ledgerOf(rows);
  const h = await hubOf(magpie, ledger);
  assert.deepEqual(h.now, {
    load: "ok",
    inFlight: 2,
    // a, b and c from the ledger, and the one running now
    activeSessions: 4,
    // four requests ended in the last 5 minutes; the try handed on is none
    perMin: 0.8,
    lastAt: h.now.lastAt,
  });
  assert.equal(Date.parse(h.now.lastAt), Math.floor((now - MIN) / 1000) * 1000);
  const live = (await build(magpie, ledger, "requests", new URLSearchParams("mode=live"))).data;
  assert.equal(h.now.inFlight, live.liveCount);
});

/** Rows and a magpie of five accounts: used today, failing in the last hour, a quota only, a run-out soon, and one
 *  suspended two days ago and unused since, plus gateway keys. */
function accountsFixture(now) {
  const rows = [
    req(now - 2 * HOUR, { providerAccount: "x@a" }),
    ...[1, 2, 3].map((k) => req(now - k * 10 * MIN, { providerAccount: "y@a", status: 500, err: "upstream broke" })),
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
    { provider: "claude", user: "z@a", windows: [{ name: "7 days", used: 5, resetsAt: iso(now + 3 * DAY) }] },
  ];
  const list = [
    { provider: "claude", user: "x@a", on: true },
    { provider: "claude", user: "y@a", on: true },
    { provider: "claude", user: "q@a", on: true },
    { provider: "claude", user: "z@a", on: false },
    { provider: "agy", user: "v@a", on: true },
  ];
  const keys = [
    { id: "kn", name: "near", usedAll: [{ period: "week", cost: 90, costLimit: 100, reset: iso(now + DAY) }] },
    { id: "kf", name: "fine", usedAll: [{ period: "month", cost: 10, costLimit: 100, reset: iso(now + 9 * DAY) }] },
    { id: "ko", name: "open", off: true },
  ];
  const magpie = (o = {}) =>
    stubMagpie({
      hasAdmin: true,
      quotas: async () => ({ data: quotas }),
      accounts: async () => ({ data: list }),
      gatewayKeys: async () => ({ keys }),
      accountGroups: async () => ({ groups: [] }),
      ...o,
    });
  return { rows, magpie };
}

test("the hub's account items are Accounts' needing-attention group for today, and its panels count Accounts' rows", async (ctx) => {
  atNoon(ctx);
  const now = Date.now();
  const { rows, magpie } = accountsFixture(now);
  const ledger = ledgerOf(rows);
  const h = await hubOf(magpie(), ledger, "period=7d");
  const ac = (await build(magpie(), ledger, "accounts", new URLSearchParams("period=today"))).data;
  const urgent = ac.accounts.filter((a) => needsAttention(a, now)).map((a) => a.id);
  assert.deepEqual(
    h.needs
      .filter((x) => x.scope.kind === "account")
      .map((x) => x.scope.id)
      .sort(),
    urgent.sort(),
  );
  // The suspended account without use today or a quota is listed, counted and needs the reader.
  assert.ok(urgent.includes("agy/v@a"));
  assert.deepEqual(
    h.needs.map((x) => [x.kind, x.scope.id]),
    [
      ["cause", "agy/v@a"],
      ["failedTries", "claude/y@a"],
      // 80% or more used, the highest first: the key at 90% before the account at 85%.
      ["keyNear", "kn"],
      ["nearLimit", "claude/q@a"],
    ],
  );
  const on = ac.accounts.filter((a) => a.state !== "disabled" && a.state !== "removed");
  assert.deepEqual(
    [h.accounts.load, h.accounts.on, h.accounts.off, h.accounts.attention],
    // Only the suspended one asks something of the reader: the others have an account beside them with room.
    ["ok", on.length, ac.accounts.length - on.length, 1],
  );
  assert.deepEqual(
    h.accounts.bars.map((b) => [b.id, b.window, b.used]),
    [
      ["claude/q@a", "7 days", 85],
      ["claude/x@a", "5 hours", 40],
    ],
  );
  assert.deepEqual([h.keys.load, h.keys.total, h.keys.off, h.keys.limited, h.keys.near], ["ok", 3, 1, 2, 1]);
  assert.deepEqual(
    h.keys.bars.map((b) => [b.id, b.window, b.used, b.amount]),
    [
      ["kn", "week", 90, { used: 90, limit: 100, tokens: false }],
      ["kf", "month", 10, { used: 10, limit: 100, tokens: false }],
    ],
  );
});

/* ------------------------------ Loading, unavailable, no admin key ------------------------------ */

test("with magpie's quotas, accounts and gateway keys never answering, the hub answers within 400 ms with every ledger part", async (ctx) => {
  atNoon(ctx);
  const now = Date.now();
  const { rows, magpie } = accountsFixture(now);
  const never = () => new Promise(() => {});
  const ledger = ledgerOf([...rows, ...dayRows(now)]);
  const slow = magpie({ quotas: never, accounts: never, gatewayKeys: never });
  const at = performance.now();
  const h = await hubOf(slow, ledger);
  const ms = performance.now() - at;
  assert.ok(ms < 400, `${Math.round(ms)} ms`);
  assert.deepEqual([h.needsLoad, h.accounts.load, h.keys.load], ["loading", "loading", "loading"]);
  // Failures' items, the range's figures, right now and the events are all there.
  assert.deepEqual(
    h.needs.map((x) => [x.kind, x.scope.id]),
    [["cause", "agy/v@a"]],
  );
  assert.ok(h.usage.kpi.calls > 0 && h.sessions.count > 0 && h.failures.requests > 0);
  assert.ok(h.events.some((e) => e.kind === "itemOpened"));
  assert.equal(h.health.magpie.ok, true);
});

test("with only the account list slow, the accounts are loading, not empty", async (ctx) => {
  atNoon(ctx);
  const now = Date.now();
  const { rows, magpie } = accountsFixture(now);
  const h = await hubOf(magpie({ accounts: () => new Promise(() => {}) }), ledgerOf(rows));
  // The gateway keys name their accounts from the list too, so they wait for it as well.
  assert.deepEqual([h.accounts.load, h.accounts.on, h.needsLoad, h.keys.load], ["loading", 0, "loading", "loading"]);
});

test("a hub answer still waiting for magpie is not kept by the service's view cache, and the next one has the data", async (ctx) => {
  atNoon(ctx);
  const now = Date.now();
  const { rows, magpie } = accountsFixture(now);
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  const fixture = magpie();
  const ops = createOps({
    magpie: { ...fixture, quotas: () => gate.then(() => fixture.quotas()) },
    ledger: ledgerOf(rows),
    source: "",
    aiModel: "",
    magpieBin: "",
    aiStore: new AiStore(20),
    configStore: null,
    onUrlChanged: null,
  });
  const view = async () => (await ops.table.view({ q: new URLSearchParams("view=overview&period=today") })).body;
  const first = await view();
  assert.deepEqual([first.view, first.partial, first.data.accounts.load], ["overview", true, "loading"]);
  release();
  await gate;
  const second = await view();
  assert.deepEqual([second.partial, second.data.accounts.load], [undefined, "ok"]);
  assert.deepEqual(MAGPIE_SOURCES.overview, [
    "quotas",
    "quotas/history",
    "trace",
    "admin/gateway-keys",
    "admin/account-groups",
    "accounts",
  ]);
});

test("a trace still being read leaves right now and the accounts' cooldowns loading, and the answer partial", async (ctx) => {
  atNoon(ctx);
  const now = Date.now();
  const { rows, magpie } = accountsFixture(now);
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  const trace = { lifted: { "claude@x@a": iso(now + HOUR) }, routes: [{ id: 1, done: false, session: "live" }] };
  const ops = createOps({
    magpie: magpie({ trace: () => gate.then(() => trace) }),
    ledger: ledgerOf(rows),
    source: "",
    aiModel: "",
    magpieBin: "",
    aiStore: new AiStore(20),
    configStore: null,
    onUrlChanged: null,
  });
  const view = async () => (await ops.table.view({ q: new URLSearchParams("view=overview&period=today") })).body;
  const first = await view();
  assert.deepEqual(
    [first.partial, first.data.now.load, first.data.now.inFlight, first.data.accounts.load, first.data.needsLoad],
    [true, "loading", null, "loading", "loading"],
  );
  assert.equal(first.data.keys.load, "ok");
  release();
  await gate;
  const second = await view();
  assert.deepEqual(
    [second.partial, second.data.now.load, second.data.now.inFlight, second.data.accounts.load, second.data.needsLoad],
    [undefined, "ok", 1, "ok", "ok"],
  );
  assert.equal(second.data.accounts.cooling, 1);
  assert.ok(second.data.needs.some((x) => x.kind === "cooling" && x.scope.id === "claude/x@a"));
});

test("unreadable quotas make the accounts unavailable and the health line say so; no admin key leaves the keys out", async (ctx) => {
  atNoon(ctx);
  const now = Date.now();
  const { rows, magpie } = accountsFixture(now);
  const down = magpie({
    hasAdmin: false,
    quotas: async () => {
      throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:3425"), { code: "ECONNREFUSED" });
    },
  });
  const h = await hubOf(down, ledgerOf(rows));
  assert.equal(h.accounts.load, "unavailable");
  assert.match(h.accounts.error, /ECONNREFUSED/);
  assert.equal(h.keys.load, "noAdmin");
  assert.deepEqual([h.health.magpie.ok, /ECONNREFUSED/.test(h.health.magpie.error)], [false, true]);
  assert.equal(h.needsLoad, "unavailable");
  // Failures' items still come from the ledger.
  assert.deepEqual(
    h.needs.map((x) => x.scope.id),
    ["agy/v@a"],
  );
});

test("the service serves the hub at view=overview for the state and version operations, and has no table of it to copy; an old Overview address with a key filter is Usage's", async (ctx) => {
  atNoon(ctx);
  const now = Date.now();
  const { rows, magpie } = accountsFixture(now);
  const ledger = ledgerOf(rows);
  // Since the page's version 1, only the quota history has changed, which the hub reads and Usage does not.
  const ops = createOps({
    magpie: magpie({ version: 2, changedVersion: (paths) => (paths.includes("quotas/history") ? 2 : 0) }),
    ledger,
    source: "",
    aiModel: "",
    magpieBin: "",
    aiStore: new AiStore(20),
    configStore: null,
    onUrlChanged: null,
  });
  const state = (await ops.table.view({ q: new URLSearchParams("view=overview&period=today") })).body;
  assert.deepEqual([state.view, Array.isArray(state.data.needs)], ["overview", true]);
  const changed = async (view) =>
    (await ops.table.version({ q: new URLSearchParams(`view=${view}&period=today&lv=${ledger.version}&mv=1`) })).body
      .changed;
  assert.deepEqual(
    [await changed("overview"), await changed("usage"), await changed("overview&callerKey=k1")],
    [true, false, false],
  );
  const old = (await ops.table.view({ q: new URLSearchParams("view=overview&period=today&model=m1") })).body;
  assert.equal(old.view, "usage");
  assert.equal((await ops.table.export({ q: new URLSearchParams("view=overview&period=today") })).status, 400);
});

test("a range without a period before it to compare with, or without requests there, names no causes", async (ctx) => {
  atNoon(ctx);
  const now = Date.now();
  assert.equal((await hubOf(stubMagpie(), ledgerOf(dayRows(now)), "period=all")).causes, null);
  const empty = await hubOf(stubMagpie(), ledgerOf([]), "period=today");
  assert.equal(empty.causes, null);
  assert.deepEqual(empty.spend.model, { top: [], more: 0, none: 0 });
  assert.deepEqual([empty.sessions.count, empty.sessions.top, empty.usage.kpi.hitRate], [0, [], null]);
});

/* ------------------------------ Events ------------------------------ */

/** A gateway key's request blocked by its budget. */
const budgetBlock = (at) =>
  req(at, {
    provider: "",
    providerAccount: "",
    rejected: true,
    status: 429,
    err: "gateway key budget exceeded for this week",
    callerKeyId: "kb",
    callerKeyName: "B",
  });

/** One of each event kind over the last week, with what the feed leaves out. */
function eventsFixture(now) {
  const h = (n) => now - n * HOUR;
  const rows = [
    // The ledger begins 10 days ago with m1.
    req(now - 10 * DAY),
    // itemOpened: an account suspended 40 hours ago, still refused; its rate limits are its open item's.
    req(h(40), { provider: "agy", providerName: "Antigravity", providerAccount: "v@a", status: 403, err: ON_HOLD }),
    req(h(39), {
      provider: "agy",
      providerName: "Antigravity",
      providerAccount: "v@a",
      status: 429,
      err: "rate limit",
    }),
    // itemRecovered: signed out 31 hours ago, answered again 20 hours ago.
    req(h(31), { providerAccount: "s@a", status: 401, err: "OAuth token revoked, run /login" }),
    req(h(20), { providerAccount: "s@a" }),
    // itemQuiet: a key blocked 3 times 30 hours ago, quiet since 6 hours ago.
    ...[0, 1, 2].map((k) =>
      req(h(30) + k * 1000, {
        provider: "",
        providerAccount: "",
        rejected: true,
        status: 403,
        err: "model not allowed for the gateway key",
        callerKeyId: "kh",
        callerKeyName: "H",
        req: "m9",
      }),
    ),
    // rateLimited: two tries at a limit 5 minutes apart, 12 hours ago.
    req(h(12), { providerAccount: "w@a", status: 429, err: "rate limit reached" }),
    req(h(12) + 5 * MIN, { providerAccount: "w@a", status: 429, err: "rate limit reached" }),
    req(h(11)),
    // keyLimitHit: a key's budget blocked requests 50 hours ago, before its cycle began again 45 hours ago.
    budgetBlock(h(50)),
    budgetBlock(h(49)),
    // newModel: first seen 3 hours ago.
    req(h(3), { model: "m-new" }),
  ];
  const quotas = [{ provider: "claude", user: "q@a", windows: [{ name: "5 hours", used: 10, resetsAt: iso(h(-3)) }] }];
  const point = (at, left, resetsAt) => ({ at: iso(at), left, resetsAt: iso(resetsAt) });
  const history = [
    {
      provider: "claude",
      user: "q@a",
      lines: [
        {
          name: "5 hours",
          points: [
            // quotaOut 9 hours ago, quotaBack 7 hours ago after its reset.
            point(h(10), 30, h(8)),
            point(h(9), 0, h(8)),
            point(h(7), 90, h(3)),
            // A refill without a run-out: no event.
            point(h(4), 40, h(3)),
            point(h(2), 95, h(-3)),
          ],
        },
      ],
    },
  ];
  const keys = [
    {
      id: "kb",
      name: "B",
      usedAll: [{ period: "week", start: iso(h(45)), cost: 3, costLimit: 50, reset: iso(h(-120)) }],
    },
  ];
  const magpie = stubMagpie({
    hasAdmin: true,
    quotas: async () => ({ data: quotas }),
    quotasHistory: async () => ({ data: history }),
    accounts: async () => ({
      data: [
        { provider: "claude", user: "q@a", on: true },
        { provider: "claude", user: "s@a", on: true },
        { provider: "claude", user: "w@a", on: true },
        { provider: "claude", user: "x@a", on: true },
        { provider: "agy", user: "v@a", on: true },
      ],
    }),
    gatewayKeys: async () => ({ keys }),
    accountGroups: async () => ({ groups: [] }),
  });
  // aiChange: a card confirmed an hour ago.
  const store = new AiStore(20);
  const thread = store.create({ model: "m" });
  thread.title = "Raise B's budget";
  thread.items.push({ role: "user", text: "raise it" });
  thread.actions.set("a1", { actionId: "a1", title: "Raise B's weekly budget", status: "done", decidedAt: h(1) });
  thread.actions.set("a2", { actionId: "a2", title: "Pending card", status: "pending" });
  return { rows, magpie, store, h };
}

test("events: one of each kind, newest first, at most 8, reaching back past 48 hours when fewer happened", async (ctx) => {
  atNoon(ctx);
  const now = Date.now();
  const { rows, magpie, store, h } = eventsFixture(now);
  const ledger = ledgerOf(rows);
  const all = (await hubOf(magpie, ledger, "period=today", store)).events;
  const second = (ms) => Math.floor(ms / 1000) * 1000;
  const got = all.map((e) => [e.kind, e.scope.id, second(Date.parse(e.at))]);
  assert.deepEqual(got, [
    ["aiChange", thread0(store), second(h(1))],
    ["newModel", "m-new", second(h(3))],
    ["itemQuiet", "kh", second(h(6) + 2000)],
    ["quotaBack", "claude/q@a", second(h(7))],
    ["quotaOut", "claude/q@a", second(h(9))],
    ["rateLimited", "claude/w@a", second(h(12))],
    ["itemRecovered", "claude/s@a", second(h(20))],
    ["itemOpened", "kh", second(h(30))],
  ]);
  const [ai, model, , , , limited] = all;
  assert.deepEqual(ai.action, { id: "a1", title: "Raise B's weekly budget", status: "done", undo: false });
  assert.equal(limited.n, 2);
  assert.deepEqual(eventLink(ai), { view: "ai", thread: thread0(store), card: "a1" });
  assert.deepEqual(eventLink(model), { view: "usage", model: "m-new" });
  assert.deepEqual(eventLink(limited), { view: "anomalies", fo: "limitHit" });
  assert.deepEqual(eventLink(all[2]), { view: "anomalies", fi: all[2].attentionId });
  // With fewer events in the last 48 hours, older ones fill the list: the key blocked by its budget and its cycle's
  // reset. The suspended account's rate limits are left out, as its open item says so, and so is the refill without a
  // run-out.
  thread0Actions(store).clear();
  const kept = rows.filter((r) => r.providerAccount === "v@a" || r.callerKeyId === "kb" || r.t === rows[0].t);
  const older = (await hubOf(magpie, ledgerOf(kept), "period=today", store)).events;
  assert.deepEqual(
    older.map((e) => [e.kind, e.scope.id]),
    [
      ["quotaBack", "claude/q@a"],
      ["quotaOut", "claude/q@a"],
      ["itemOpened", "agy/v@a"],
      ["keyLimitReset", "kb"],
      ["keyLimitHit", "kb"],
    ],
  );
  assert.deepEqual(eventLink(older.at(-1)), { view: "accounts", row: "k:kb" });
});

const thread0 = (store) => store.list()[0].id;
const thread0Actions = (store) => store.get(thread0(store)).actions;

test("events: a model on the ledger's first day is not new, and a model's first row is kept as rows come and go", async (ctx) => {
  atNoon(ctx);
  const now = Date.now();
  const ledger = ledgerOf([req(now - 3 * HOUR, { model: "first-day" })]);
  assert.deepEqual((await hubOf(stubMagpie(), ledger)).events, []);
  ledger.merge([req(now - 2 * DAY, { model: "older" }), req(now - HOUR, { model: "brand-new" })]);
  const events = (await hubOf(stubMagpie(), ledger)).events;
  assert.deepEqual(
    events.map((e) => [e.kind, e.scope.id]),
    [["newModel", "brand-new"]],
  );
  assert.deepEqual(events[0].models, ["brand-new", "first-day"], "a day's as one event");
  assert.equal(
    withLang("en", () => eventText(events[0])),
    "First requests to 2 models: brand-new, first-day",
  );
  assert.deepEqual(eventLink(events[0]), { view: "usage", model: ["brand-new", "first-day"] });
});

test("models answered by another: the range's count with its largest pair, and an event per pair for its last day, which opens that day's requests", async (ctx) => {
  atNoon(ctx);
  const now = Date.now();
  const swap = (t, model, served, o = {}) => req(t, { model, served, swapped: true, ...o });
  const rows = [
    req(now - 20 * DAY),
    // Three days in a row and today twice; one of today's a failed try handed on, which is no request.
    ...[3, 2, 1].map((d) => swap(now - d * DAY, "opus", "gpt")),
    swap(now - 3 * HOUR, "opus", "gpt"),
    swap(now - 2 * HOUR, "opus", "gpt"),
    swap(now - 2 * HOUR - 1000, "opus", "gpt", { status: 429, handed_on: true }),
    swap(now - 5 * DAY, "opus", "sonnet"),
    swap(now - HOUR, "x/jev-latest", "jev-4.5"),
    swap(now - 10 * DAY, "haiku", "gpt"),
    req(now - HOUR, { model: "opus", served: "opus-20260101" }),
  ];
  const ledger = ledgerOf(rows);
  const events = (await hubOf(stubMagpie(), ledger)).events.filter((e) => e.kind === "answeredByOther");
  assert.deepEqual(
    events.map((e) => [e.scope.id, e.served, e.n, Date.parse(e.at)]),
    [
      ["opus", "gpt", 2, now - 3 * HOUR],
      ["opus", "sonnet", 1, now - 5 * DAY],
    ],
  );
  await withLang("en", () => assert.equal(eventText(events[0]), "2 requests to opus answered by gpt"));

  const link = eventLink(events[0]);
  assert.deepEqual([link.view, link.from, link.to], ["requests", events[0].day, events[0].day]);
  const opened = await build(stubMagpie(), ledger, "requests", new URLSearchParams(link));
  assert.equal(opened.data.kpi.calls, events[0].n);

  const swapped = async (period) => (await hubOf(stubMagpie(), ledger, `period=${period}`)).failures.answeredByOther;
  assert.deepEqual(await swapped("today"), { requests: 2, model: "opus", served: "gpt", most: 2 });
  assert.deepEqual(await swapped("30d"), { requests: 7, model: "opus", served: "gpt", most: 5 });
  assert.equal((await hubOf(stubMagpie(), ledgerOf([req(now - HOUR)]))).failures.answeredByOther, null);

  const state = await build(stubMagpie(), ledger, "overview", new URLSearchParams("period=30d"));
  const { summary } = await withLang("en", () => buildViewportContext({ view: "overview", ...state }));
  assert.match(summary, /^- Answered by another model 7, most often opus → gpt$/m);
});

/* ------------------------------ AI ------------------------------ */

test("AI threads say how many cards wait, and the hub's snapshot lists them among what needs the user", async (ctx) => {
  atNoon(ctx);
  const now = Date.now();
  const { rows, magpie, store } = eventsFixture(now);
  assert.equal(store.list()[0].pending, 1);
  const state = await build(magpie, ledgerOf(rows), "overview", new URLSearchParams("period=today"), store);
  const snap = withLang("en", () => buildViewportContext({ view: "overview", ...state, threads: store.list() }));
  const lines = snap.summary.split("\n");
  assert.ok(lines.includes("[Needs you now: 2]"), snap.summary);
  assert.ok(lines.includes("- AI: 1 change waits for you · Raise B's budget → AI assistant"), snap.summary);
  assert.ok(
    lines.some((l) => l.startsWith("- Antigravity · v@a Suspended") && l.endsWith("→ Failures & retries")),
    snap.summary,
  );
  for (const head of [
    "[Right now]",
    "[Usage · Today]",
    "[Accounts · now]",
    "[Failures & retries · Today]",
    "[Sessions · Today]",
    "[Gateway keys · now]",
    "[Recent events]",
  ])
    assert.ok(
      lines.some((l) => l.startsWith(head)),
      `${head}\n${snap.summary}`,
    );
  assert.ok(
    lines.some((l) => l.endsWith("First request to m-new")),
    snap.summary,
  );
  assert.deepEqual(
    snap.suggestions.map((s) => s.title),
    ["What should I handle first?", "What changed recently?", "Accounts before they run out"],
  );
});

test("query_usage carries what needs the user now as the hub lists it, in place of the old alerts", async (ctx) => {
  atNoon(ctx);
  const now = Date.now();
  const { rows, magpie } = accountsFixture(now);
  const res = await executeReadTool(
    "query_usage",
    { period: "today" },
    { magpie: magpie(), ledger: ledgerOf(rows), bin: "" },
  );
  assert.equal(res.alerts, undefined);
  assert.deepEqual(
    res.needs.map((x) => [x.kind, x.who, x.view]),
    [
      ["cause", "Antigravity · v@a", "Failures & retries"],
      ["failedTries", "Claude · y@a", "Accounts & limits"],
      ["keyNear", "gateway key near", "Accounts & limits"],
      ["nearLimit", "claude · q@a", "Accounts & limits"],
    ],
  );
  assert.equal(res.needs[3].what, "7 days 85% used");
});

/* ------------------------------ Size ------------------------------ */

test("the hub's data for 7 days of busy traffic stays under 20 KB", async (ctx) => {
  atNoon(ctx);
  const now = Date.now();
  const rows = [];
  for (let k = 0; k < 7 * 24 * 12; k++) {
    rows.push(
      req(now - k * 5 * MIN, {
        session: `s-${k % 400}`,
        callerKeyId: `k${k % 30}`,
        callerKeyName: `K${k % 30}`,
        model: `m${k % 25}`,
        providerAccount: `a${k % 15}@x`,
        ...(k % 50 === 0 ? { status: 500, err: "upstream server error" } : {}),
      }),
    );
  }
  const h = await hubOf(stubMagpie(), ledgerOf(rows), "period=7d");
  const kb = Buffer.byteLength(JSON.stringify(h)) / 1024;
  assert.ok(kb < 20, `${kb.toFixed(1)} KB`);
});

test("query_usage counts the requests that failed in the last hour under its filters, spread thinly or not", async (ctx) => {
  atNoon(ctx);
  const now = Date.now();
  const { rows, magpie } = accountsFixture(now);
  const more = [
    // One failure on another account, which no item names; a try handed on, which ended no request; one 2 hours ago.
    req(now - 15 * MIN, { providerAccount: "p@a", status: 500, err: "upstream server error" }),
    req(now - 25 * MIN, { providerAccount: "r@a", status: 529, err: "overloaded", handed_on: true }),
    req(now - 2 * HOUR, { providerAccount: "p@a", status: 500, err: "upstream server error" }),
  ];
  const ledger = ledgerOf([...rows, ...more]);
  const usage = (args) => executeReadTool("query_usage", args, { magpie: magpie(), ledger, bin: "" });
  // y@a's 3 failed requests, which the needs name, and p@a's one, which they do not.
  assert.equal((await usage({ period: "today" })).failedRequestsLastHour, 4);
  assert.equal((await usage({ period: "yesterday" })).failedRequestsLastHour, 4);
  assert.equal((await usage({ period: "today", model: "m9" })).failedRequestsLastHour, 0);
});

/* ------------------------------ Since the page was last open ------------------------------ */

test("the page's last look is remembered across a restart, and said for an hour after two hours or more without one", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insights-seen-"));
  try {
    const file = path.join(dir, "sub", "last-seen.json");
    const t0 = Date.parse("2026-12-03T08:00:00Z");
    const first = new LastSeen(file);
    first.note(t0);
    assert.equal(first.before(t0), 0, "never open before");
    first.note(t0 + HOUR);
    assert.equal(first.before(t0 + HOUR), 0, "an hour is no absence");

    const later = new LastSeen(file);
    const back = t0 + 9 * HOUR;
    later.note(back);
    later.note(back + 10 * MIN);
    assert.equal(later.before(back + 10 * MIN), t0 + HOUR);
    assert.equal(later.before(back + 61 * MIN), 0);

    fs.writeFileSync(file, "{");
    assert.equal(new LastSeen(file).before(back), 0, "a broken file starts over");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the hub sums up what happened since the page was last open, with the range that shows it; nothing when nothing did", async (t) => {
  atNoon(t);
  const now = Date.now();
  const seen = now - 5 * HOUR - 30 * 1000;
  const ledger = ledgerOf([
    req(seen - 1000, { cost: 9 }),
    req(seen + HOUR, { cost: 2 }),
    req(seen + 2 * HOUR, { cost: 0, status: 500, err: "boom" }),
    req(seen + 3 * HOUR, { cost: 0, status: 429, rejected: true, err: "key limit reached" }),
  ]);
  const awayOf = async (from) =>
    (await build(stubMagpie(), ledger, "overview", new URLSearchParams("period=today"), null, { seenBefore: from }))
      .data.away;
  const away = await awayOf(seen);
  assert.deepEqual([away.requests, away.failed, away.blocked, away.cost], [2, 1, 1, 2]);
  assert.equal(Date.parse(away.since), Math.floor(seen / 1000) * 1000);
  const { win } = viewContext(stubMagpie(), ledger, new URLSearchParams(away.range));
  assert.deepEqual([win.start, win.end], [Math.floor(seen / MIN) * MIN, now], "to the minute, until now");
  assert.equal(await awayOf(0), undefined);
  assert.equal(await awayOf(now - MIN), undefined, "nothing happened");
});
