// Pausing an account from a check: nothing runs before the card is confirmed, nor when magpie's accounts changed since.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { Pausing } from "../src/server/fingerprint/pausing.ts";
import { fakeMagpieCli, PROVIDERS_TEXT, stubMagpie } from "./magpie-cli-fixture.mjs";

const POOL = "provider pool codex";
const FIRST = "a@example.com · 100X";
const list = (...accounts) =>
  [
    ...accounts.map((a, i) => `${i + 1}. on  ${a} · capped on some windows`),
    "stop at caps · off: at the caps, a request goes on to the fallbacks",
    "check usage near the cap · off: routing goes by the last reading, read again each minute",
  ].join("\n");
const check = { id: "c1", owner: { id: "codex/b@example.com", name: "b", provider: "ChatGPT" } };

function setup(t, ...accounts) {
  const cli = fakeMagpieCli(t, {
    [POOL]: list(...accounts),
    providers: PROVIDERS_TEXT,
    [`${POOL} --accounts ${FIRST}`]: "saved",
    [`${POOL} --accounts ${FIRST},b@example.com`]: "saved",
  });
  const { magpie } = stubMagpie();
  return {
    pausing: new Pausing(() => ({ magpie, cli: true, bin: cli.bin })),
    changes: () => cli.calls().filter((c) => c.includes("--accounts")),
    now: (...next) => fs.writeFileSync(path.join(path.dirname(cli.bin), "0.txt"), list(...next)),
  };
}

test("an account is paused once its card is confirmed, and put back by its whole name", async (t) => {
  const { pausing, changes } = setup(t, FIRST, "b@example.com");
  await pausing.ask(check);
  const { checkId, item } = pausing.shown().pausing;
  assert.equal(checkId, "c1");
  assert.equal(item.status, "pending");
  assert.deepEqual(changes(), []);
  await assert.rejects(pausing.confirm("another"));
  assert.deepEqual(changes(), []);

  await pausing.confirm(item.actionId);
  assert.deepEqual(pausing.shown(), { canPause: true, paused: "b@example.com" });
  assert.deepEqual(changes(), [`${POOL} --accounts ${FIRST}`]);

  await pausing.undo();
  assert.equal(changes().at(-1), `${POOL} --accounts ${FIRST},b@example.com`);
  assert.deepEqual(pausing.shown(), { canPause: true });
  await assert.rejects(pausing.undo());
});

test("a card whose accounts changed in magpie waits to be confirmed again", async (t) => {
  const { pausing, changes, now } = setup(t, FIRST, "c@example.com", "b@example.com");
  await pausing.ask(check);
  const { actionId } = pausing.shown().pausing.item;
  now(FIRST, "b@example.com");
  await pausing.confirm(actionId);
  assert.deepEqual(changes(), []);
  const { item } = pausing.shown().pausing;
  assert.ok(item.stale);
  // The account switched off meanwhile stays off.
  await pausing.confirm(item.actionId);
  assert.deepEqual(changes(), [`${POOL} --accounts ${FIRST}`]);
});

test("the only account in use is not paused, and a canceled card runs nothing", async (t) => {
  const { pausing, changes, now } = setup(t, "b@example.com");
  await assert.rejects(pausing.ask(check));
  assert.equal(pausing.shown().pausing, undefined);
  now(FIRST, "b@example.com");
  await pausing.ask(check);
  const { actionId } = pausing.shown().pausing.item;
  pausing.cancel();
  await assert.rejects(pausing.confirm(actionId));
  assert.deepEqual(changes(), []);
});
