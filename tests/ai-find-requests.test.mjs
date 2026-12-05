// find_requests: single requests with or without a session, found by every filter, kind, duration and route id, paged
// and kept within one tool result; and over rolled-up days the same requests as from the rows themselves.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import { after, before, test } from "node:test";
import { withLang } from "../src/server/lang.ts";
import { Ledger } from "../src/server/ledger.ts";
import { executeReadTool } from "../src/server/tools/index.ts";
import { HOUR, ledgerOf, req, stubMagpie } from "./fixtures.mjs";
import { writeSyntheticStore } from "./synthetic.mjs";

const SECRET = "sk-live-Zq8mW3nV7tR2pL9xK4cJ6hF1";

function requestsLedger() {
  const t = Date.now() - 3 * HOUR;
  return ledgerOf([
    req(t, { route_id: 900100, session: "", ms: 9000, ttft_ms: 6000, queued_ms: 2500, model: "m-slow" }),
    req(t + 1000, {
      route_id: 900101,
      handed_on: true,
      status: 529,
      err_type: "overloaded",
      providerAccount: "a@x",
      err: `overloaded; retry with ${SECRET}`,
    }),
    req(t + 2000, { route_id: 900101, tries: 2, providerAccount: "b@x", cost: 3 }),
    req(t + 3000, {
      route_id: 900102,
      status: 500,
      err_type: "server_error",
      err: "x".repeat(1500),
      providerAccount: "a@x",
    }),
    req(t + 4000, { route_id: 0, source: "log", status: 0, provider: "", providerName: "", providerAccount: "" }),
    req(t + 5000, { route_id: 900103, callerKeyId: "", callerKeyName: "", session: "" }),
    ...Array.from({ length: 60 }, (_, i) => req(t - (i + 1) * 60000, { session: `s${i % 3}`, cost: 0.1 })),
  ]);
}

const find = (ledger, args) =>
  withLang("en", () =>
    executeReadTool("find_requests", { period: "24h", ...args }, { magpie: stubMagpie(), ledger, bin: "" }),
  );

test("find_requests lists requests with and without a session, newest first, with what a diagnosis needs", async () => {
  const ledger = requestsLedger();
  const res = await find(ledger, { limit: 6 });
  assert.equal(res.total, 66);
  assert.deepEqual(
    res.records.map((r) => [r.routeId ?? 0, r.kind]),
    [
      [900103, "ok"],
      [0, "ok"],
      [900102, "error"],
      [900101, "ok"],
      [900101, "retried"],
      [900100, "ok"],
    ],
  );
  const [keyless, log, failed, , retried, slow] = res.records;
  assert.equal(keyless.key, "(no gateway key)");
  assert.equal(keyless.session, undefined, "a request without a session is listed too");
  assert.equal(log.fromSessionFile, true);
  assert.match(res.notes.join(" "), /status 0 and no account are normal/);
  assert.equal(failed.message.length, 1200, "an error message up to 1,200 characters");
  assert.equal(failed.errorType, "server_error");
  assert.equal(retried.account, "a@x");
  assert.ok(!JSON.stringify(res).includes("Zq8mW3nV7tR2pL9xK4cJ6hF1"));
  assert.deepEqual([slow.ms, slow.ttftMs, slow.queuedMs, slow.model], [9000, 6000, 2500, "m-slow"]);
  assert.equal(res.nextOffset, 6);
  assert.equal(res.summary.requests, 65, "a try handed on is not a request of its own");
});

test("find_requests narrows by kind, filters, duration, TTFT and route id, and sorts", async () => {
  const ledger = requestsLedger();
  const ids = (res) => res.records.map((r) => (r.routeId ?? 0) - 900000);
  assert.deepEqual(ids(await find(ledger, { kind: "error,retried" })), [102, 101]);
  assert.deepEqual(ids(await find(ledger, { kind: "failed" })), [102], "failed is read as error");
  assert.deepEqual(ids(await find(ledger, { errorType: "overloaded" })), [101]);
  assert.deepEqual(ids(await find(ledger, { status: "500" })), [102]);
  assert.deepEqual(ids(await find(ledger, { account: "claude/a@x" })), [102, 101]);
  assert.deepEqual(ids(await find(ledger, { minMs: 5000 })), [100]);
  assert.deepEqual(ids(await find(ledger, { minTtftMs: 5000 })), [100]);
  const route = await find(ledger, { routeId: 900101, period: "" });
  assert.deepEqual(
    route.records.map((r) => [r.kind, r.account]),
    [
      ["ok", "b@x"],
      ["retried", "a@x"],
    ],
    "every try of one request",
  );
  assert.equal(route.scope.range, "7d", "a route id is looked for over 7 days by default");
  assert.deepEqual(ids(await find(ledger, { sort: "cost", limit: 2 })), [101, 103], "a tie goes newest first");
  assert.deepEqual(ids(await find(ledger, { text: "m-slow" })), [100]);
  const none = await find(ledger, { routeId: 999999 });
  assert.match(none.notes.join(" "), /No row has routeId 999999/);
  const error = await find(ledger, { sort: "speed" });
  assert.match(error.error, /Unknown sort: speed/);
});

test("find_requests pages with offset, caps limit at 50 and keeps its answer within one tool result", async () => {
  const ledger = requestsLedger();
  const first = await find(ledger, { limit: 500 });
  assert.equal(first.records.length <= 50, true);
  const seen = new Set();
  let offset = 0;
  for (let n = 0; n < 10 && offset !== null; n++) {
    const page = await find(ledger, { limit: 50, offset });
    assert.ok(JSON.stringify(page).length <= 12000, `page at ${offset}: ${JSON.stringify(page).length}`);
    for (const r of page.records) seen.add(`${r.t}|${r.routeId}|${r.kind}`);
    offset = page.nextOffset;
  }
  assert.equal(seen.size, 66, "the pages together list every request once");

  const long = ledgerOf(
    Array.from({ length: 50 }, (_, i) =>
      req(Date.now() - HOUR - i * 1000, { status: 500, err: `e${i} ${"y".repeat(1400)}` }),
    ),
  );
  const res = await find(long, { limit: 50 });
  assert.ok(JSON.stringify(res).length <= 12000);
  assert.ok(res.records.length >= 12, `messages are cut to keep more records: ${res.records.length}`);
  assert.match(res.notes.join(" "), /cut to 300 characters/);
  if (res.records.length < 50)
    assert.match(res.notes.join(" "), new RegExp(`continue with offset ${res.records.length}`));
});

/** Two accounts with the alias "work", one of each provider. */
const ALIASED = [
  { provider: "claude", kind: "account", id: "c1", user: "ann@mail.test", label: "work", on: true },
  { provider: "codex", kind: "account", id: "c2", user: "bob@mail.test", label: "work", on: true },
];

test("find_requests takes an account as the other tools name it: provider/alias, name (ref), or its id", async () => {
  const t0 = Date.now() - HOUR;
  const ledger = ledgerOf([
    req(t0, { route_id: 700001, provider: "claude", providerAccount: "ann@mail.test" }),
    req(t0 + 1000, { route_id: 700002, provider: "codex", providerName: "ChatGPT", providerAccount: "bob@mail.test" }),
    req(t0 + 2000, { route_id: 700003, provider: "claude", providerAccount: "carl@mail.test" }),
  ]);
  const magpie = stubMagpie({ accounts: async () => ({ data: ALIASED }) });
  const findIn = (args) =>
    withLang("en", () => executeReadTool("find_requests", { period: "24h", ...args }, { magpie, ledger, bin: "" }));
  const ids = (res) => res.records.map((r) => r.routeId);
  const byAlias = await findIn({ account: "claude/work" });
  assert.deepEqual(ids(byAlias), [700001]);
  assert.equal(byAlias.records[0].account, "work · claude (claude/work)", "named as the other tools name it");
  assert.equal(byAlias.scope.account, "claude/ann@mail.test", "the filter holds the account's id");
  assert.deepEqual(ids(await findIn({ account: byAlias.records[0].account })), [700001], "the name the tools give");
  assert.deepEqual(ids(await findIn({ account: "codex/bob@mail.test" })), [700002]);
  assert.deepEqual(ids(await findIn({ account: "!claude/work" })), [700003, 700002]);
  await assert.rejects(findIn({ account: "work" }), /"work" names 2 accounts/);
  await assert.rejects(findIn({ account: "claude/nobody" }), /No account is named "claude\/nobody"/);
});

test("a failure's cause tells a safety refusal from a request too large or malformed, and narrows the search", async () => {
  const t0 = Date.now() - HOUR;
  const ledger = ledgerOf([
    req(t0, { route_id: 800001, status: 400, err: "prompt is too long: 250000 tokens > 200000 maximum" }),
    req(t0 + 1000, {
      route_id: 800002,
      status: 400,
      err: "opus refused this request (safety filter: cyber) via nomi-1",
    }),
    req(t0 + 2000, { route_id: 800003 }),
  ]);
  const res = await find(ledger, {});
  assert.deepEqual(
    res.records.map((r) => [r.routeId, r.kind, r.cause]),
    [
      [800003, "ok", undefined],
      [800002, "error", "refused"],
      [800001, "error", "badRequest"],
    ],
  );
  const ids = (r) => r.records.map((x) => x.routeId);
  assert.deepEqual(ids(await find(ledger, { cause: "badRequest" })), [800001]);
  assert.deepEqual(ids(await find(ledger, { cause: "refused" })), [800002]);
  assert.deepEqual(ids(await find(ledger, { cause: "!refused" })), [800001], "a cause left out keeps only failures");
  await assert.rejects(find(ledger, { cause: "tooBig" }), /Unknown cause: tooBig\. Use .*refused, badRequest/);
});

/* ------------------------------ Rolled-up days ------------------------------ */

const NOW = Date.UTC(2026, 11, 4, 4);
const realNow = Date.now;
let root = "";

before(async () => {
  root = await fs.mkdtemp(`${os.tmpdir()}/find-requests-test-`);
});

after(async () => {
  Date.now = realNow;
  await fs.rm(root, { recursive: true, force: true });
});

test("over rolled-up days find_requests lists what it lists from the rows themselves", async () => {
  Date.now = () => NOW;
  try {
    const saved = `${root}/saved`;
    await writeSyntheticStore(saved, { rows: 8000, days: 30, now: NOW, clock: { offset: 480, shift: 0 }, seed: 11 });
    const rolled = new Ledger({ dir: saved, source: "local", now: () => NOW, page: async () => ({ rows: [] }) });
    await rolled.restore();
    rolled.ready = true;
    assert.ok(rolled.frozen.size >= 15, "older days are rolled up");
    const rows = new Ledger({ now: () => NOW, page: async () => ({ rows: [] }) });
    rows.adoptClock(rolled.clock);
    rows.mergeRows(rolled.records().map(({ day, hour, upKeyLabel, ...r }) => r));
    rows.ready = true;
    rows.oldest = rolled.oldest;
    const oldRoute = rows.rows.routeId.find((id, i) => id > 0 && rows.rows.t[i] < NOW - 20 * 86400000);
    const queries = [
      { period: "30d", kind: "error" },
      { period: "30d", kind: "!ok", limit: 50, offset: 40 },
      { period: "all", minMs: 20000, sort: "ms", limit: 30 },
      { period: "30d", minTtftMs: 3000, limit: 50 },
      { period: "30d", sort: "cost", limit: 50, offset: 50 },
      { period: "30d", routeId: oldRoute },
      { period: "30d", source: "log", limit: 20 },
    ];
    // A cause the synthetic failures have, from the rows themselves.
    const failed = await find(rows, { period: "30d", kind: "error", limit: 1 });
    queries.push({ period: "30d", cause: failed.records[0].cause, limit: 50, offset: 10 });
    for (const q of queries) {
      const a = await find(rolled, q);
      const b = await find(rows, q);
      assert.equal(JSON.stringify(a), JSON.stringify(b), JSON.stringify(q));
      assert.ok(a.total > 0, `${JSON.stringify(q)} finds requests`);
    }
  } finally {
    Date.now = realNow;
  }
});
