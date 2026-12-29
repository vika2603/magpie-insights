// How a provider answered lately: every try sent to it counts, but not what the caller gave up or magpie refused.
import assert from "node:assert/strict";
import { test } from "node:test";
import { providerHealth } from "../src/server/views/health.ts";
import { DAY, HOUR, ledgerOf, req } from "./fixtures.mjs";

test("a provider's tries of the last 7 days: the share answered, the median wait, the latest ones in order", () => {
  const now = Date.now();
  const at = (k, o) => req(now - HOUR + k * 60000, { provider: "relay", providerName: "Relay", ...o });
  const rows = [
    req(now - 8 * DAY, { provider: "relay", providerName: "Relay", status: 500 }),
    at(0, { ttft_ms: 300 }),
    at(1, { ttft_ms: 900 }),
    at(2, { ttft_ms: 500 }),
    at(3, { status: 502, ttft_ms: 0 }),
    req(now - HOUR),
  ];
  const health = providerHealth(ledgerOf(rows), now);
  const relay = health.find((h) => h.provider === "relay");
  assert.deepEqual([relay.name, relay.tries, relay.ok, relay.ttft], ["Relay", 4, 3, 500]);
  assert.deepEqual(
    relay.recent.map(([, ok]) => ok),
    [1, 1, 1, 0],
  );
  assert.equal(relay.lastOk, relay.recent[2][0]);
  assert.equal(health.find((h) => h.provider === "claude").tries, 1);
});

test("only the latest 60 tries are listed one by one", () => {
  const now = Date.now();
  const rows = Array.from({ length: 80 }, (_, k) => req(now - HOUR + k * 1000, { status: k < 20 ? 500 : 200 }));
  const [h] = providerHealth(ledgerOf(rows), now);
  assert.deepEqual([h.tries, h.recent.length, h.recent.every(([, ok]) => ok === 1)], [80, 60, true]);
});
