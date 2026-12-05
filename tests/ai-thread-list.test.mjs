// The AI page lists every thread the store keeps, and the store keeps MAX_THREADS, evicting the least recently
// updated first.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AiStore, MAX_THREADS } from "../src/server/ai/index.ts";

/** A thread with one question, updated `ago` ms before now. */
function asked(store, n, ago) {
  const th = store.create({ model: "m" });
  th.title = `question ${n}`;
  th.items.push({ role: "user", text: `question ${n}` });
  th.updatedAt = Date.now() - ago;
  return th;
}

test("every thread kept is listed, newest first, and the store keeps MAX_THREADS", () => {
  const store = new AiStore();
  for (let n = 0; n < 20; n++) asked(store, n, n * 1000);
  const listed = store.list();
  assert.equal(listed.length, 20, "no cut at 15");
  assert.deepEqual(
    listed.slice(0, 2).map((x) => x.title),
    ["question 0", "question 1"],
  );

  const full = new AiStore();
  for (let n = 0; n < MAX_THREADS + 5; n++) asked(full, n, (MAX_THREADS + 5 - n) * 1000);
  assert.equal(full.list().length, MAX_THREADS);
  assert.ok(MAX_THREADS >= 50);
});
