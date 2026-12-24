// How the page follows a running turn (src/ui/turnFollower.ts): from one source at a time, the document or a stream,
// asking again ever less often while the service does not answer.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

globalThis.window = globalThis;
const out = await esbuild.build({
  stdin: {
    contents: 'export * from "./turnFollower"; export { HttpError, NetworkError } from "./transport";',
    resolveDir: fileURLToPath(new URL("../src/ui", import.meta.url)),
    loader: "ts",
  },
  bundle: true,
  format: "esm",
  platform: "node",
  write: false,
  logLevel: "silent",
});
const { createTurnFollower, HttpError, NetworkError } = await import(
  `data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString("base64")}`
);

const greeting = (id) => ["thread", { thread: { id, running: true, items: [] } }];
const done = ["done", { thread: null, threads: [], storage: null }];
const delta = (text) => ["delta", { text }];

/**
 * A follower on a clock the test moves with `pass`, and what it did: the `streams` it asked for, each open until the
 * test calls `cut` or `fail` on it, and the `heard` events, deltas by their text.
 */
function setup(t, { mode = "fetch", answer = () => {} } = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() });
  const streams = [];
  const heard = [];
  const io = {
    mode: async () => mode,
    stream: (_format, params, { body, signal }, onEvent) =>
      new Promise((resolve, reject) => {
        const s = {
          to: body?.thread ?? params.thread,
          ask: body?.ask,
          say: (...event) => onEvent(...event),
          cut: () => resolve(false),
          fail: reject,
          aborted: () => signal.aborted,
        };
        signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        streams.push(s);
        answer(s);
      }),
  };
  const host = {
    onEvent: ({ name, data }) => heard.push(name === "delta" ? data.text : name),
    onGone: () => heard.push("gone"),
    onSilence: () => heard.push("silence"),
    reload: (id) => heard.push(`reload ${id}`),
  };
  const settle = async () => {
    for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
  };
  return {
    follower: createTurnFollower(host, io),
    streams,
    heard,
    settle,
    pass: async (ms) => {
      for (let at = 0; at < ms; at += 100) {
        t.mock.timers.tick(100);
        await settle();
      }
    },
  };
}

test("a service that does not answer is asked again after growing pauses, the page told after the third failure, until the turn ends", async (t) => {
  let down = true;
  const f = setup(t, { answer: (s) => down && s.fail(new NetworkError("refused")) });
  f.follower.follow("a1");
  await f.settle();
  assert.equal(f.streams.length, 1);
  await f.pass(2000);
  assert.deepEqual([f.streams.length, f.heard], [2, []]);
  await f.pass(1000);
  assert.deepEqual([f.streams.length, f.heard], [3, ["silence"]]);
  await f.pass(57_000);
  assert.equal(f.streams.length, 15, "every 5 seconds at the most");
  assert.deepEqual(f.heard, ["silence"], "said once");

  down = false;
  await f.pass(5000);
  const last = f.streams.at(-1);
  last.say(...greeting("a1"));
  last.say(...done);
  assert.deepEqual(f.heard, ["silence", "thread", "done"]);
  await f.pass(20_000);
  assert.equal(f.streams.length, 16);
  assert.equal(f.follower.active(), false);
});

test("an error answer, as a proxy gives while the service restarts, is no reason to stop; that the chat is gone is", async (t) => {
  const f = setup(t);
  f.follower.follow("a1");
  await f.settle();
  f.streams[0].fail(new HttpError(502, "bad gateway"));
  await f.pass(1000);
  assert.equal(f.streams.length, 2);
  f.streams[1].fail(new HttpError(404, "expired"));
  await f.pass(10_000);
  assert.equal(f.streams.length, 2);
  assert.deepEqual(f.heard, ["gone"]);
  assert.equal(f.follower.active(), false);
});

test("a stream that was cut goes on in another one after a moment, however long it had run", async (t) => {
  const f = setup(t);
  f.follower.follow("a1");
  await f.settle();
  f.follower.follow("a1");
  await f.settle();
  assert.equal(f.streams.length, 1, "one source at a time");
  for (let i = 0; i < 4; i++) {
    const s = f.streams.at(-1);
    s.say(...greeting("a1"));
    s.say(...delta(`part ${i}`));
    s.cut();
    await f.pass(1000);
    assert.equal(f.streams.length, i + 2, "each cut is the first again");
  }
  f.follower.leave();
  assert.ok(f.streams.at(-1).aborted());
  await f.pass(10_000);
  assert.equal(f.streams.length, 5);
});

test("a page that cannot fetch takes its document's events from the first it brought, and loads again once the document has gone silent", async (t) => {
  const f = setup(t, { mode: "navigate" });
  // As the document's scripts call it, before the page follows them and after.
  window.__aiEv(...delta("one"));
  f.follower.readDocument("a1");
  window.__aiEv(...delta("two"));
  assert.deepEqual(f.heard, ["one", "two"]);
  for (let i = 0; i < 5; i++) {
    await f.pass(5000);
    window.__aiEv("ping");
  }
  assert.deepEqual(f.heard, ["one", "two"], "a ping only says that it is still there");
  await f.pass(13_000);
  window.__aiEv(...delta("late"));
  assert.deepEqual([f.heard, f.streams.length], [["one", "two", "reload a1"], 0], "the document is heard no more");
});

test("a document whose pings never came through, as behind a proxy that holds them back, is given up only after a minute", async (t) => {
  const f = setup(t, { mode: "navigate" });
  f.follower.readDocument("a1");
  await f.pass(40_000);
  window.__aiEv(...delta("one"));
  await f.pass(59_000);
  assert.deepEqual(f.heard, ["one"]);
  await f.pass(2000);
  assert.deepEqual(f.heard, ["one", "reload a1"]);
});

test("a page that can fetch leaves its document for a stream, which tells at once when it is cut; not if the turn has ended by then", async (t) => {
  const f = setup(t);
  f.follower.readDocument("a1");
  window.__aiEv(...delta("one"));
  await f.settle();
  assert.deepEqual([f.streams.length, f.streams[0].to], [1, "a1"]);
  window.__aiEv(...delta("one"));
  f.streams[0].say(...greeting("a1"));
  assert.deepEqual(f.heard, ["one", "thread"]);
  f.follower.leave();

  f.follower.readDocument("b2");
  window.__aiEv(...done);
  await f.settle();
  assert.deepEqual([f.streams.length, f.heard.at(-1), f.follower.active()], [1, "done", false]);
});

test("a message's own stream takes over at its first event; one that is refused leaves the source in use alone", async (t) => {
  const f = setup(t);
  f.follower.follow("a1");
  await f.settle();
  const [before] = f.streams;
  before.say(...greeting("a1"));
  const send = (ask) => {
    const took = [];
    const sent = f.follower.send(new URLSearchParams(), { thread: "a1", ask }, (id) => {
      took.push(id);
      return true;
    });
    return { sent, took, stream: f.streams.at(-1) };
  };

  const refused = send("refused");
  before.say(...delta("one"));
  refused.stream.fail(new HttpError(400, "too long"));
  await assert.rejects(refused.sent, /too long/);
  before.say(...delta("two"));
  assert.deepEqual([refused.took, f.heard], [[], ["thread", "one", "two"]]);

  const { sent, took, stream } = send("taken");
  before.say(...delta("three"));
  stream.say(...greeting("a1"));
  await sent;
  before.say(...delta("three"));
  stream.say(...delta("four"));
  assert.deepEqual([took, f.heard.slice(3)], [["a1"], ["three", "thread", "four"]]);
  assert.ok(before.aborted());

  stream.cut();
  await f.pass(1000);
  const next = f.streams.at(-1);
  assert.deepEqual([f.streams.length, next.to, next.ask], [4, "a1", undefined], "followed, not sent again");
  f.follower.leave();
});

test("a message to a chat the page has left is delivered, and its turn not followed", async (t) => {
  const f = setup(t);
  const sent = f.follower.send(new URLSearchParams(), { thread: "a1", ask: "hello" }, () => false);
  f.streams[0].say(...greeting("a1"));
  await sent;
  assert.deepEqual([f.heard, f.follower.active(), f.streams[0].aborted()], [[], false, true]);
  await f.pass(10_000);
  assert.equal(f.streams.length, 1);

  const nothing = f.follower.send(new URLSearchParams(), { thread: "a1", ask: "hello" }, () => true);
  f.streams[1].cut();
  await assert.rejects(nothing, NetworkError, "an answer without an event says nothing of the message");
});

test("a page that cannot fetch loads again to follow a turn, once, and not if it stopped following meanwhile", async (t) => {
  const f = setup(t, { mode: "navigate" });
  f.follower.follow("a1");
  f.follower.leave();
  f.follower.follow("b2");
  await f.pass(10_000);
  f.follower.follow("b2");
  await f.pass(10_000);
  assert.deepEqual([f.heard, f.streams.length], [["reload b2"], 0]);
});
