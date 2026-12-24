// A reply that fails or breaks off on its way: magpie's error events in a 200 stream, connections that end early and
// tool calls whose arguments arrive incomplete.
import assert from "node:assert/strict";
import { test } from "node:test";
import { isOverflow, NoAnswerError } from "../src/server/magpie.ts";
import { setLangSource } from "../src/shared/i18n.ts";
import { chatGateway, sse } from "./fixtures.mjs";

test.before(() => setLangSource(() => "en"));
test.after(() => setLangSource(() => "zh"));

const text = (content) => sse({ model: "m", choices: [{ delta: { content } }] });
const BROKE_OFF = { message: "The connection to magpie broke off in the middle of the reply" };

/** Asks the gateway for one reply, noting the text as it arrives. */
function ask(magpie, seen = []) {
  return magpie.chatStream({
    model: "m",
    messages: [{ role: "user", content: "hi" }],
    onDelta: (delta) => seen.push(delta),
  });
}

test("an error event in a 200 stream fails the reply with its message, and the request ends there", async (t) => {
  let closed;
  const left = new Promise((r) => {
    closed = r;
  });
  const { magpie } = await chatGateway(
    t,
    [],
    [
      (res) => {
        res.on("close", closed);
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const failed = sse({
          error: { message: "relay-1: the reply ended before it was complete", type: "api_error" },
        });
        // The stream stays open: the call must not wait for its end.
        res.write(text("Today you spent $12") + failed + text(" and more"));
      },
      (res) => res.writeHead(200).end(`${sse({ error: { type: "api_error" } })}data: [DONE]\n\n`),
      (res) => res.writeHead(200).end(`${sse({ error: null, choices: [{ delta: { content: "Fine." } }] })}`),
    ],
  );
  const seen = [];
  await assert.rejects(ask(magpie, seen), { message: "relay-1: the reply ended before it was complete" });
  assert.deepEqual(seen, ["Today you spent $12"], "nothing after the error counts");
  await left;
  await assert.rejects(ask(magpie), /api_error/, "an error without a message is shown as it came");
  assert.equal((await ask(magpie)).text, "Fine.", "a null error is none");
});

test("a connection that breaks off fails the reply in plain words, in an answer and in a refusal", async (t) => {
  const { magpie } = await chatGateway(
    t,
    [],
    [
      (res) => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(text("Today you spent $12"), () => res.destroy());
      },
      (res) => {
        res.writeHead(503, { "Content-Type": "application/json", "Content-Length": 500 });
        res.write('{"error":{"mess', () => res.destroy());
      },
    ],
  );
  await assert.rejects(ask(magpie), BROKE_OFF);
  await assert.rejects(ask(magpie), BROKE_OFF);
});

test("a request magpie never answers says so, and an error keeps magpie's code for it", async (t) => {
  const { magpie } = await chatGateway(
    t,
    [],
    [
      (res) => res.destroy(),
      (res) => res.writeHead(400).end('{"error":{"message":"prompt is too long","code":"context_length_exceeded"}}'),
      (res) => res.writeHead(200).end(sse({ error: { message: "context_length_exceeded: too long" } })),
      (res) => res.writeHead(429).end('{"error":{"message":"slow down","code":"rate_limited"}}'),
    ],
  );
  await assert.rejects(ask(magpie), (e) => {
    assert.ok(e instanceof NoAnswerError);
    assert.match(e.message, /^magpie did not answer: ./);
    return true;
  });
  for (const overflow of [true, true, false]) {
    await assert.rejects(ask(magpie), (e) => {
      assert.equal(isOverflow(e), overflow, e.message);
      return true;
    });
  }
});

test("a stream that ends without a finish reason or [DONE] is a whole reply, as some vendors send none", async (t) => {
  const { magpie } = await chatGateway(t, [], [(res) => res.writeHead(200).end(text("Today you spent $12."))]);
  const reply = await ask(magpie);
  assert.deepEqual([reply.text, reply.finishReason], ["Today you spent $12.", ""]);
});

test("a model's thinking arrives apart from its reply", async (t) => {
  const thought = (reasoning_content) =>
    sse({ model: "m", choices: [{ delta: { reasoning_content, content: null } }] });
  const { magpie } = await chatGateway(
    t,
    [],
    [(res) => res.writeHead(200).end(thought("Which key? ") + thought("team-alpha.") + text("team-alpha spent most."))],
  );
  const thoughts = [];
  const reply = await magpie.chatStream({
    model: "m",
    messages: [{ role: "user", content: "hi" }],
    onThinking: (part) => thoughts.push(part),
  });
  assert.deepEqual([reply.text, thoughts], ["team-alpha spent most.", ["Which key? ", "team-alpha."]]);
});

test("a request names the conversation it is of to magpie, or nothing when it is of none", async (t) => {
  const named = [];
  const { magpie } = await chatGateway(
    t,
    [],
    [(res) => named.push(res.req.headers["x-magpie-session"]) && res.writeHead(200).end(text("Fine."))],
  );
  const messages = [{ role: "user", content: "hi" }];
  await magpie.chatStream({ model: "m", messages, session: "insights-1a2b3c4d" });
  await magpie.chatStream({ model: "m", messages });
  assert.deepEqual(named, ["insights-1a2b3c4d", undefined]);
});
