// The AI page lists every thread the store keeps, and the store keeps MAX_THREADS, evicting the least recently
// updated first.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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

test("a deleted thread leaves the list and the file at once and its turn stops; restored within its window it comes back whole, after it or a restart it cannot", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-restore-"));
  const onDisk = () => JSON.parse(fs.readFileSync(file, "utf8")).threads.map((x) => x.id);
  const file = path.join(dir, "ai-threads.json");
  try {
    const store = new AiStore(MAX_THREADS, file);
    const kept = asked(store, 1, 2000);
    const gone = asked(store, 2, 1000);
    gone.items.push({ role: "assistant", text: "answer 2", model: "m" });
    gone.messages.push({ role: "user", content: "question 2" });
    gone.running = true;
    gone.ac = new AbortController();
    const before = store.serialize(gone);
    const listed = store.list().find((x) => x.id === gone.id);

    assert.equal(store.remove(gone.id), true);
    assert.ok(gone.ac.signal.aborted, "its running turn stops");
    gone.running = false;
    assert.deepEqual(
      store.list().map((x) => x.id),
      [kept.id],
    );
    assert.equal(store.get(gone.id), null);
    await store.flush();
    assert.deepEqual(onDisk(), [kept.id]);

    assert.equal(store.restore(gone.id), true);
    assert.deepEqual(store.serialize(store.get(gone.id)), { ...before, running: false });
    assert.deepEqual(store.list()[0], { ...listed, running: false });
    assert.deepEqual(store.get(gone.id).messages, [{ role: "user", content: "question 2" }]);
    await store.flush();
    assert.deepEqual(onDisk().sort(), [kept.id, gone.id].sort());
    assert.equal(store.restore(gone.id), false, "a thread not deleted is not restored");

    store.restoreMs = 30;
    store.remove(gone.id);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(store.restore(gone.id), false, "past its window");
    assert.equal(store.get(gone.id), null);
    assert.deepEqual(
      store.list().map((x) => x.id),
      [kept.id],
    );

    store.restoreMs = 60_000;
    store.remove(kept.id);
    await store.flush();
    const restarted = new AiStore(MAX_THREADS, file);
    assert.equal(restarted.restore(kept.id), false, "after a restart");
    assert.equal(restarted.get(kept.id), null);
    assert.equal(store.restore(kept.id), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
