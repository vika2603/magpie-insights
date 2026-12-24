// The running AI turn's live text (src/ui/aiLive.ts): chunks reach its subscribers once per frame.
import assert from "node:assert/strict";
import { test } from "node:test";
import { THINKING_CHARS } from "../src/shared/constants.ts";
import { createLiveStream, liveOf } from "../src/ui/aiLive.ts";

function withFrames(fn) {
  const frames = [];
  const own = { request: globalThis.requestAnimationFrame, cancel: globalThis.cancelAnimationFrame };
  globalThis.requestAnimationFrame = (cb) => frames.push(cb);
  globalThis.cancelAnimationFrame = (id) => {
    frames[id - 1] = null;
  };
  const tick = () => {
    const due = frames.splice(0);
    for (const cb of due) cb?.(0);
  };
  try {
    fn(tick, frames);
  } finally {
    globalThis.requestAnimationFrame = own.request;
    globalThis.cancelAnimationFrame = own.cancel;
  }
}

test("chunks of a streamed reply reach the subscribers once per animation frame, in order", () => {
  withFrames((tick, frames) => {
    const live = createLiveStream({ text: "", status: "Connecting", thinking: "" });
    const seen = [];
    live.subscribe(() => seen.push(live.get()));
    live.append("Part one. ");
    live.append("Part two. ");
    live.append("Part three.");
    assert.equal(frames.length, 1, "each chunk asked for a frame of its own");
    assert.deepEqual(seen, [], "a chunk was shown before the frame");
    tick();
    assert.deepEqual(seen, [{ text: "Part one. Part two. Part three.", status: "", thinking: "" }]);
    tick();
    assert.equal(seen.length, 1, "a frame without chunks notified again");
  });
});

test("setting the text at once applies the queued chunks first and drops their frame", () => {
  withFrames((tick) => {
    const live = createLiveStream({ text: "", status: "", thinking: "" });
    const seen = [];
    live.subscribe(() => seen.push(live.get()));
    live.status("Searching");
    live.append("Half a");
    live.set({ status: "Stopping" });
    assert.deepEqual(seen, [{ text: "Half a", status: "Stopping", thinking: "" }]);
    tick();
    assert.equal(seen.length, 1);
    live.set({ status: "Stopping" });
    assert.equal(seen.length, 1, "an unchanged value notified");
  });
});

test("the thinking grows by its chunks, keeps its end when it is long, and goes with the next status or the reply", () => {
  withFrames((tick) => {
    const live = createLiveStream(liveOf({ statusText: "Thinking…", thinkingText: "So far. " }));
    live.think("First. ");
    live.think("Second.");
    tick();
    assert.deepEqual(live.get(), { text: "", status: "Thinking…", thinking: "So far. First. Second." });
    live.think("x".repeat(THINKING_CHARS));
    tick();
    assert.equal(live.get().thinking, "x".repeat(THINKING_CHARS));
    live.status("Running: Query usage…");
    tick();
    assert.equal(live.get().thinking, "");
    live.think("Now I know.");
    live.append("Here");
    tick();
    assert.deepEqual(live.get(), { text: "Here", status: "", thinking: "" });
  });
});
