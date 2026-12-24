// What the events of a turn and the reader's own messages make of the shown conversation (src/ui/aiThreadState.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { afterEvent, withSending } from "../src/ui/aiThreadState.ts";

const user = (text) => ({ role: "user", text, at: "" });
const card = (status) => ({ role: "action", actionId: "x1", title: "Issue a key", commandPreview: "", status });

test("an event adds its item, changes the card it is about, or says how the turn stands", () => {
  const events = [
    ["held", { messages: [user("And yesterday?")] }],
    ["action", card("pending")],
    ["status", { text: "Waiting for your confirmation…", waiting: true }],
    ["action", card("done")],
    ["status", { text: "Working" }],
    ["held", { messages: [] }],
    ["user", user("And yesterday?")],
    ["assistant_done", { role: "assistant", text: "$3", model: "m" }],
    ["error", { message: "upstream is down" }],
  ];
  const start = { id: "a1", running: true, items: [user("What did I spend?")] };
  const seen = [];
  const end = events.reduce((th, [name, data]) => {
    const next = afterEvent(th, { name, data });
    seen.push([next.held?.length ?? 0, Boolean(next.waiting), next.items.length]);
    return next;
  }, start);
  assert.deepEqual(seen, [
    [1, false, 1],
    [1, false, 2],
    [1, true, 2],
    [1, true, 2],
    [1, false, 2],
    [0, false, 2],
    [0, false, 3],
    [0, false, 4],
    [0, false, 4],
  ]);
  assert.deepEqual(end.items[1], card("done"));
  assert.equal(end.error, "upstream is down");
  assert.deepEqual(start.items, [user("What did I spend?")], "the thread before is left as it was");
  assert.equal(afterEvent(end, { name: "status", data: { text: "Working on" } }), end, "nothing to draw again");
});

test("a message on its way shows as the one that starts a turn, or as unread where one runs; the service's thread is not touched", () => {
  assert.equal(withSending(null, [], "m"), null);
  const fresh = withSending(null, [user("First"), user("Second")], "m");
  assert.deepEqual([fresh.id, fresh.title, fresh.running], ["", "First", true]);
  assert.deepEqual([fresh.items, fresh.held], [[user("First")], [user("Second")]]);

  const failed = { id: "a1", running: false, waiting: false, error: "upstream is down", items: [user("First")] };
  const again = withSending(failed, [user("Second")], "m");
  assert.deepEqual([again.id, again.running, again.error, again.items.length], ["a1", true, "", 2]);

  const running = { id: "a1", running: true, waiting: true, items: [user("First")], held: [user("Second")] };
  const more = withSending(running, [user("Third")], "m");
  assert.deepEqual([more.waiting, more.items, more.held], [true, running.items, [user("Second"), user("Third")]]);
  assert.equal(withSending(running, [], "m"), running);
});
