// The running AI turn's live text (src/ui/aiLive.ts): chunks reach its subscribers once per frame.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createLiveStream } from "../src/ui/aiLive.ts";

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
    const live = createLiveStream({ text: "", status: "Connecting" });
    const seen = [];
    live.subscribe(() => seen.push(live.get()));
    live.append("Part one. ");
    live.append("Part two. ");
    live.append("Part three.");
    assert.equal(frames.length, 1, "each chunk asked for a frame of its own");
    assert.deepEqual(seen, [], "a chunk was shown before the frame");
    tick();
    assert.deepEqual(seen, [{ text: "Part one. Part two. Part three.", status: "" }]);
    tick();
    assert.equal(seen.length, 1, "a frame without chunks notified again");
  });
});

test("setting the text at once applies the queued chunks first and drops their frame", () => {
  withFrames((tick) => {
    const live = createLiveStream({ text: "", status: "" });
    const seen = [];
    live.subscribe(() => seen.push(live.get()));
    live.status("Searching");
    live.append("Half a");
    live.set({ status: "Stopping" });
    assert.deepEqual(seen, [{ text: "Half a", status: "Stopping" }]);
    tick();
    assert.equal(seen.length, 1);
    live.set({ status: "Stopping" });
    assert.equal(seen.length, 1, "an unchanged value notified");
  });
});
