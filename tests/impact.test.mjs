// What a planned change would have met in recent traffic, measured on synthetic usage records.
import assert from "node:assert/strict";
import test from "node:test";
import { changeImpact } from "../src/server/tools/impact.ts";
import { setLangSource } from "../src/shared/i18n.ts";
import { DAY, HOUR, ledgerOf, req } from "./fixtures.mjs";

const MIN = 60000;

test.before(() => setLangSource(() => "en"));
test.after(() => setLangSource(() => "zh"));

/** The ledger as the planner reads it, counting the windows it asks for. */
function reader(rows) {
  const l = ledgerOf(rows);
  const asked = [];
  return {
    asked,
    rowsFor(windows) {
      asked.push(...windows);
      return l.rowsFor(windows);
    },
  };
}

test("the concurrency peak counts a key's own requests that overlap in time, and the minutes above the new cap", () => {
  const now = Date.now();
  const t0 = now - 2 * DAY;
  const r = reader([
    req(t0, { ms: 10 * MIN }),
    req(t0 + MIN, { ms: 10 * MIN }),
    req(t0 + 2 * MIN, { ms: 10 * MIN }),
    // starts as the last of them ends: back-to-back requests do not overlap
    req(t0 + 12 * MIN, { ms: MIN }),
    // another key, and a row read from an agent's session file, never queue with these
    req(t0 + 3 * MIN, { ms: 10 * MIN, callerKeyId: "k2", callerKeyName: "K2" }),
    req(t0 + 3 * MIN, { ms: 10 * MIN, source: "log" }),
    // older than the 7 days measured
    ...[0, 1, 2, 3].map((i) => req(now - 8 * DAY + i * 1000, { ms: 10 * MIN })),
  ]);
  const [over] = changeImpact({ kind: "concurrency", key: "k1", cap: 2 }, r, now);
  assert.equal(over.tone, "warn");
  // above 2 from the third start (2 min) to the first end (10 min)
  assert.equal(over.text, "Last 7 days: up to 3 requests at once; 8 min above 2, when the extra ones would wait");
  assert.deepEqual(changeImpact({ kind: "concurrency", key: "k1", cap: 3 }, r, now), [
    { tone: "ok", text: "Last 7 days: at most 3 requests at once, within 3" },
  ]);
  assert.ok(
    r.asked.every((w) => w.end === now && w.start === now - 7 * DAY),
    "only the last 7 days are read",
  );
});

test("requests still in flight after the last start keep the time above the cap going until enough of them end", () => {
  const now = Date.now();
  const t0 = now - DAY;
  const r = reader([req(t0, { ms: 30 * MIN }), req(t0 + MIN, { ms: 20 * MIN }), req(t0 + 2 * MIN, { ms: 5 * MIN })]);
  // three in flight from 2 to 7 min, two until 21: above 1 from 1 to 21 min
  assert.match(changeImpact({ kind: "concurrency", key: "k1", cap: 1 }, r, now)[0].text, /; 20 min above 1,/);
});

test("the models a key used that the new list leaves out are named with their requests; most of its traffic left out is a danger", () => {
  const now = Date.now();
  const r = reader([
    req(now - HOUR, { model: "claude-sonnet-5-5" }),
    req(now - 2 * HOUR, { model: "claude-sonnet-5-5" }),
    req(now - 3 * HOUR, { model: "claude-sonnet-5-5" }),
    req(now - 4 * HOUR, { provider: "openai", model: "gpt-6.2-sol" }),
    // a group the agent asked for counts as allowed when the list names the group
    req(now - 5 * HOUR, { provider: "openai", model: "gpt-6.2-sol", req: "group/fast" }),
    req(now - 6 * HOUR, { model: "claude-haiku-5-5", callerKeyId: "k2" }),
  ]);
  assert.deepEqual(changeImpact({ kind: "models", key: "k1", allow: ["claude/*", "group/fast"] }, r, now), [
    { tone: "warn", text: "Last 7 days: 1 request used models the new list leaves out: openai/gpt-6.2-sol (1)" },
  ]);
  assert.deepEqual(changeImpact({ kind: "models", key: "k1", allow: ["openai/gpt-6.2-sol"] }, r, now), [
    {
      tone: "danger",
      text: "Last 7 days: 3 requests used models the new list leaves out: claude/claude-sonnet-5-5 (3)",
    },
  ]);
  assert.equal(changeImpact({ kind: "models", key: "k1", allow: [] }, r, now)[0].tone, "danger");
  assert.deepEqual(changeImpact({ kind: "models", key: "k1", allow: ["claude/*", "openai/*"] }, r, now), [
    { tone: "ok", text: "Every model the key used in the last 7 days stays allowed" },
  ]);
  assert.deepEqual(changeImpact({ kind: "models", key: "gone", allow: [] }, r, now), [
    { tone: "ok", text: "No traffic from this key in the last 7 days" },
  ]);
});

test("a daily spend limit is measured against each of the last 7 days, and a limit most days pass is a danger", () => {
  const now = Date.now();
  const daily = [14, 12, 3, 11, 2, 15, 1];
  const r = reader(daily.map((cost, d) => req(now - d * DAY - HOUR, { cost })));
  assert.deepEqual(changeImpact({ kind: "limit", key: "k1", period: "day", cost: 10 }, r, now), [
    { tone: "danger", text: "Last 7 days: $8.29 a day on average; 4 of 7 days over $10" },
  ]);
  assert.deepEqual(changeImpact({ kind: "limit", key: "k1", period: "day", cost: 14.5 }, r, now), [
    { tone: "warn", text: "Last 7 days: $8.29 a day on average; 1 of 7 days over $14.50" },
  ]);
  assert.deepEqual(changeImpact({ kind: "limit", key: "k1", period: "day", cost: 20 }, r, now), [
    { tone: "ok", text: "Last 7 days: $8.29 a day on average; never over $20" },
  ]);
});

test("a weekly limit reads 4 weeks and a monthly one 30 days; tokens count input, output and cache writes, of the models the limit names", () => {
  const now = Date.now();
  const r = reader([
    req(now - 2 * DAY, { cost: 30, in: 1000, out: 500, cache_read: 9000, cache_write: 500 }),
    req(now - 10 * DAY, { cost: 30 }),
    req(now - 20 * DAY, { cost: 5, model: "other", provider: "openai" }),
  ]);
  const week = changeImpact({ kind: "limit", key: "k1", period: "week", cost: 25 }, r, now);
  assert.deepEqual(week, [{ tone: "danger", text: "Last 4 weeks: $16.25 a week on average; 2 of 4 weeks over $25" }]);
  assert.ok(
    r.asked.some((w) => w.start === now - 28 * DAY),
    "a weekly limit reads whole weeks",
  );
  const month = changeImpact({ kind: "limit", key: "k1", period: "month", cost: 80, models: ["claude/*"] }, r, now);
  assert.deepEqual(month, [{ tone: "ok", text: "Last 30 days: $60.00 in all; 75% of $80" }]);
  const tokens = changeImpact({ kind: "limit", key: "k1", period: "day", tokens: 1500 }, r, now);
  assert.deepEqual(tokens, [
    { tone: "warn", text: "Last 7 days: 286 tokens a day on average; 1 of 7 days over 1.5K tokens" },
  ]);
});

test("traffic through accounts a change leaves out, and the model requests a read-only key stops", () => {
  const now = Date.now();
  const r = reader([
    req(now - HOUR, { providerAccount: "a@x", cost: 2 }),
    req(now - 2 * HOUR, { providerAccount: "b@x", cost: 3 }),
    req(now - 3 * HOUR, { providerAccount: "b@x", cost: 4 }),
    req(now - 4 * HOUR, { providerAccount: "b@x", cost: 1, callerKeyId: "k2" }),
  ]);
  assert.deepEqual(changeImpact({ kind: "accounts", keys: ["k1"], allow: ["claude/a@x"], deny: [] }, r, now), [
    {
      tone: "danger",
      text: "Last 7 days: 2 requests ($7.00) went through accounts this change leaves out: claude/b@x (2)",
    },
  ]);
  assert.deepEqual(changeImpact({ kind: "accounts", keys: ["k1", "k2"], allow: null, deny: ["claude/a@x"] }, r, now), [
    {
      tone: "warn",
      text: "Last 7 days: 1 request ($2.00) went through accounts this change leaves out: claude/a@x (1)",
    },
  ]);
  assert.deepEqual(changeImpact({ kind: "key", key: "k1" }, r, now), [
    { tone: "danger", text: "Last 7 days: 3 requests to models ($9.00); a read-only key can make none of them" },
  ]);
  assert.deepEqual(changeImpact({ kind: "asked", model: "group/fast" }, r, now), [
    { tone: "ok", text: "No request asked for group/fast in the last 7 days" },
  ]);
});
