// inspect_sessions' records of one session: the fields a diagnosis needs, paging past the first page, narrowing by kind
// while the session's figures stay whole, and rows from agent session files told apart from failures.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withLang } from "../src/server/lang.ts";
import { executeReadTool } from "../src/server/tools/index.ts";
import { HOUR, ledgerOf, req, stubMagpie } from "./fixtures.mjs";

const SECRET = "sk-live-Zq8mW3nV7tR2pL9xK4cJ6hF1";

function sessionLedger() {
  const t = Date.now() - 2 * HOUR;
  const s = { session: "s1" };
  return ledgerOf([
    req(t, { ...s, route_id: 10, ttft_ms: 700, queued_ms: 120, effort: "high" }),
    req(t + 1000, {
      ...s,
      route_id: 11,
      handed_on: true,
      status: 529,
      err_type: "overloaded",
      err: `upstream overloaded for key ${SECRET}`,
    }),
    req(t + 2000, { ...s, route_id: 11, tries: 2, ttft_ms: 900 }),
    req(t + 3000, {
      ...s,
      route_id: 12,
      provider: "",
      providerName: "",
      providerAccount: "",
      access: "",
      status: 429,
      rejected: true,
      err: "the key's day limit is spent",
    }),
    req(t + 4000, { ...s, route_id: 0, source: "log", provider: "", providerName: "", providerAccount: "", status: 0 }),
    ...Array.from({ length: 30 }, (_, i) => req(t - (i + 1) * 60000, { ...s, cost: 0.5 })),
    req(t, { session: "other" }),
  ]);
}

test("a session's records carry TTFT, queue, tries, kind, route id, source and error type, newest first", () =>
  withLang("en", async () => {
    const ctx = { magpie: stubMagpie(), ledger: sessionLedger(), bin: "" };
    const res = await executeReadTool("inspect_sessions", { period: "24h", session: "s1", limit: 5 }, ctx);
    assert.equal(res.total, 35);
    assert.deepEqual(res.kinds, { ok: 33, error: 0, retried: 1, canceled: 0, rejected: 1 });
    assert.deepEqual(
      res.records.map((r) => [r.routeId ?? 0, r.kind, r.status]),
      [
        [0, "ok", 0],
        [12, "rejected", 429],
        [11, "ok", 200],
        [11, "retried", 529],
        [10, "ok", 200],
      ],
    );
    const [log, rejected, answered, retried, first] = res.records;
    assert.equal(log.fromSessionFile, true);
    assert.equal(log.account, undefined);
    assert.match(res.notes.join(" "), /status 0 and no account are normal for them and do not mean a failure/);
    assert.equal(rejected.message, "the key's day limit is spent");
    assert.deepEqual([answered.tries, answered.ttftMs], [2, 900]);
    assert.equal(retried.errorType, "overloaded");
    assert.ok(!JSON.stringify(res).includes("Zq8mW3nV7tR2pL9xK4cJ6hF1"), "keys in messages are masked");
    assert.deepEqual([first.ttftMs, first.queuedMs, first.effort, first.ms], [700, 120, "high", 2000]);
    assert.equal(first.session, undefined, "the session is not repeated in each record");
    assert.equal(res.nextOffset, 5);
  }));

test("a session's records page on with offset, and kind narrows them while the session's figures stay whole", () =>
  withLang("en", async () => {
    const ctx = { magpie: stubMagpie(), ledger: sessionLedger(), bin: "" };
    const page = (args) => executeReadTool("inspect_sessions", { period: "24h", session: "s1", ...args }, ctx);
    const all = await page({ limit: 25 });
    const next = await page({ limit: 25, offset: all.nextOffset });
    assert.equal(all.records.length, 25);
    assert.equal(next.records.length, 10);
    assert.equal(next.nextOffset, null);
    assert.equal(new Set([...all.records, ...next.records].map((r) => r.t)).size, 35, "no record twice");

    const failures = await page({ kind: "rejected,retried" });
    assert.deepEqual(
      failures.records.map((r) => r.kind),
      ["rejected", "retried"],
    );
    assert.equal(failures.total, 2);
    assert.deepEqual(failures.kpi, all.kpi, "the session's figures do not follow kind");
    const notOk = await page({ kind: "!ok" });
    assert.equal(notOk.total, 2);
    await assert.rejects(page({ kind: "broken" }), /Unknown kind: broken\. Use ok, error, retried, canceled, rejected/);
  }));

test("a session not found in the period says to widen it", () =>
  withLang("en", async () => {
    const ctx = { magpie: stubMagpie(), ledger: sessionLedger(), bin: "" };
    const res = await executeReadTool("inspect_sessions", { period: "today", session: "nope" }, ctx);
    assert.equal(res.total, 0);
    assert.match(res.notes[0], /give a longer period/);
  }));
