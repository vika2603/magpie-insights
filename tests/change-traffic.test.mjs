// What the traffic a confirmed change is about came to since it ran, beside the same hours before (outcome.ts), for its
// card and for the assistant.
import assert from "node:assert/strict";
import { test } from "node:test";
import { changeTraffic, resolveAction, undoAction } from "../src/server/ai/actions.ts";
import { AiStore } from "../src/server/ai/index.ts";
import { withLang } from "../src/server/lang.ts";
import { Magpie } from "../src/server/magpie.ts";
import { executeReadTool, planWriteAction, trafficSince } from "../src/server/tools/index.ts";
import { DAY, HOUR } from "../src/shared/constants.ts";
import { atNoon, ledgerOf, req } from "./fixtures.mjs";

const figures = ({ requests, failed, blocked, cost }) => [requests, failed, blocked, cost];

test("the time since a change is compared with as long a time whole days before, at the same hours", (t) => {
  atNoon(t);
  const now = Date.now();
  const at = now - 6 * HOUR;
  const mine = (time, o = {}) => req(time, { callerKeyId: "k1", cost: 1, ...o });
  const ledger = ledgerOf([
    mine(at + HOUR),
    mine(at + 2 * HOUR, { status: 500, error: "boom", cost: 0 }),
    mine(at + 3 * HOUR, { status: 429, kind: "rejected", rejected: true, error: "key limit reached", cost: 0 }),
    req(at + HOUR, { callerKeyId: "k2", cost: 7 }),
    // Between the two times, and just outside the one before.
    mine(at - HOUR),
    mine(at - DAY - 1000),
    mine(at - DAY + 1000, { cost: 3 }),
    mine(at - DAY + 5 * HOUR, { cost: 2 }),
    mine(at - DAY + 7 * HOUR),
  ]);
  const key = { kind: "key", key: "k1" };
  const r = trafficSince(key, ledger, at, now);
  assert.deepEqual([r.spanMs, r.daysEarlier], [6 * HOUR, 1]);
  assert.deepEqual(
    [figures(r.after), figures(r.before)],
    [
      [2, 1, 1, 1],
      [2, 0, 0, 5],
    ],
  );

  const long = trafficSince(key, ledger, now - 30 * HOUR, now);
  assert.deepEqual([long.spanMs, long.daysEarlier], [30 * HOUR, 2], "two days earlier, so the times do not overlap");
  assert.equal(trafficSince(key, ledger, now - 20 * DAY, now).spanMs, 7 * DAY);
  ledger.oldest = new Date(now - DAY / 2).toISOString().slice(0, 10);
  assert.equal(trafficSince(key, ledger, at, now).before, null, "the records do not go back that far");
});

test("each kind of change has its own traffic: its keys', a model's or group's as asked for, a provider's", (t) => {
  atNoon(t);
  const now = Date.now();
  const at = now - HOUR;
  const ledger = ledgerOf([
    req(at + 1, { callerKeyId: "k1", req: "group/opus", provider: "relay" }),
    req(at + 2, { callerKeyId: "k2", req: "group/opus", provider: "claude" }),
    req(at + 3, { callerKeyId: "k3", req: "claude/m1", provider: "claude" }),
  ]);
  const count = (q) => trafficSince(q, ledger, at, now).after.requests;
  assert.equal(count({ kind: "limit", key: "k1", period: "day", cost: 5 }), 1);
  assert.equal(count({ kind: "accounts", keys: ["k1", "k3"], allow: null, deny: [] }), 2);
  assert.equal(count({ kind: "asked", model: "group/Opus" }), 2);
  assert.equal(count({ kind: "provider", provider: "claude", name: "Claude" }), 2);
  assert.equal(count({ kind: "key", key: "gone" }), 0);
  assert.equal(count({ kind: "provider", provider: "gone", name: "Gone" }), 0);
});

test("a done card tells its traffic until it is undone, and config_changes gives the assistant the same", async (t) => {
  atNoon(t);
  const keys = [{ id: "k1", name: "team-a" }];
  const json = (v) => ({ status: 200, text: JSON.stringify(v) });
  const magpie = new Magpie({
    key: "admin-key",
    get: async (url) => json(url.endsWith("gateway-keys") ? { keys } : { data: [], groups: [], providers: [] }),
    post: async (_url, _headers, raw) => {
      keys[0].maxConcurrency = JSON.parse(raw).maxConcurrency || undefined;
      return json({});
    },
  });
  const store = new AiStore(20, null);
  const th = store.create({ model: "m" });
  const plan = await planWriteAction("set_key_concurrency", { keyId: "team-a", concurrency: "3" }, { magpie, bin: "" });
  th.actions.set(plan.actionId, plan);
  const { actionId, title, commandPreview, change } = plan;
  th.items.push({ role: "action", actionId, tool: plan.tool, title, commandPreview, status: "pending", change });
  const began = Date.now();
  const ledger = ledgerOf([
    req(began + HOUR, { callerKeyId: "k1" }),
    req(began + 3 * HOUR, { callerKeyId: "k1" }),
    req(began - DAY + HOUR, { callerKeyId: "k1" }),
  ]);
  const traffic = () => changeTraffic(store, ledger, th.id, actionId);
  assert.equal(traffic(), null, "nothing ran yet");
  await resolveAction({ magpie, store, threadId: th.id, actionId, approve: true, bin: "" });
  t.mock.timers.tick(2 * HOUR);
  const since = traffic();
  assert.deepEqual([since.spanMs, since.after.requests, since.before.requests], [2 * HOUR, 1, 1]);
  const { cardsConfirmed } = await withLang("en", () =>
    executeReadTool("config_changes", {}, { magpie, ledger, bin: "" }),
  );
  const told = cardsConfirmed.find((c) => c.title === title).traffic;
  assert.deepEqual([told.hoursSince, told.since.requests, told.sameHoursBefore.requests], [2, 1, 1]);

  const { item } = await undoAction({ magpie, store, threadId: th.id, actionId, bin: "" });
  await resolveAction({ magpie, store, threadId: th.id, actionId: item.actionId, approve: true, bin: "" });
  t.mock.timers.tick(5 * HOUR);
  assert.equal(traffic().spanMs, 2 * HOUR, "the time after it was undone is not its own");
  assert.equal(changeTraffic(store, ledger, th.id, "nope"), null);
});
