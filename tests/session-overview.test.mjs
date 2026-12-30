// What a session was charged for and how its context went (src/server/sessions/overview.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { overviewOf } from "../src/server/sessions/overview.ts";
import { sessionTurns } from "../src/server/sessions/turns.ts";
import { HOUR, ledgerOf, req } from "./fixtures.mjs";

const MIN = 60_000;
const at = Date.now() - 2 * HOUR;
const turnsOf = (...rows) =>
  sessionTurns(ledgerOf(rows.map((r, k) => req(at + k * MIN, { session: "s", model: "claude-opus-5-5", ...r }))), "s");

test("the context is that of each request, and a long session's is cut to points that keep its peaks", () => {
  const few = overviewOf(
    turnsOf({ in: 10, cache_read: 80, cache_write: 10 }, { in: 10, cache_read: 190, cache_write: 0 }),
  );
  assert.deepEqual(
    few.context.map((x) => x.tokens),
    [100, 200],
  );
  const rows = Array.from({ length: 1000 }, (_, k) => ({ in: k === 501 ? 9999 : 10, cache_read: 0, cache_write: 0 }));
  const { context } = overviewOf(turnsOf(...rows));
  assert.ok(context.length <= 240, String(context.length));
  assert.equal(Math.max(...context.map((x) => x.tokens)), 9999);
});

test("models are listed with their requests and cost, the costliest first", () => {
  const { models } = overviewOf(turnsOf({ cost: 1 }, { cost: 5, model: "gpt-6.3-astra" }, { cost: 2 }));
  assert.deepEqual(
    models.map((m) => [m.model, m.requests, m.cost]),
    [
      ["gpt-6.3-astra", 1, 5],
      ["claude-opus-5-5", 2, 3],
    ],
  );
});
