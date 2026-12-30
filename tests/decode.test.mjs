// How fast a reply was written (src/server/decode.ts), by magpie's rule: its cases are those of usage.DecodeOf.
import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeOf } from "../src/server/decode.ts";
import { compact } from "../src/server/ledger/rows.ts";
import { req } from "./fixtures.mjs";

const reply = (out, ms, ttft, more = {}) => ({ out, reasoning: 0, ms, ttft, ...more });
const speed = (r) => {
  const { decOut, decMs } = decodeOf(r);
  return decMs ? Math.round((decOut * 1000) / decMs) : 0;
};

test("a reply that streamed is timed from its first output to its end, its reasoning included", () => {
  assert.equal(speed(reply(300, 4000, 1000)), 100);
  assert.equal(speed(reply(300, 4000, 1000, { firstText: 1000, flow: 2900 })), 100);
  const thought = { reasoning: 200, firstText: 3000, firstReasoning: 1000 };
  assert.equal(speed(reply(400, 5000, 3000, thought)), 100, "from the first sign of its reasoning");
  assert.equal(speed(reply(543, 9453, 9358, { firstReasoning: 14, flow: 90 })), 58, "which its usage may leave out");
  const unseen = { reasoning: 2000, firstText: 1000 };
  assert.equal(speed(reply(2200, 2500, 1000, unseen)), 133, "nobody saw it reason: its answer alone");
});

test("a reply that was held back and let go in a burst tells no speed", () => {
  for (const [name, r] of [
    ["the whole of it in a moment after a long wait", reply(738, 12649, 12507, { firstReasoning: 12503, flow: 148 })],
    ["its reasoning's start sent with it", reply(309, 6795, 6784, { reasoning: 231, firstReasoning: 6762, flow: 8 })],
    ["its content in a small part of its time", reply(528, 12000, 2000, { flow: 236 })],
    ["392 tokens a quarter of a second after 8.2 s", reply(392, 8450, 8200)],
    [
      "a few tokens of reasoning, then a burst",
      reply(550, 12236, 1500, { reasoning: 22, firstReasoning: 1500, firstText: 12000 }),
    ],
    ["over next to no time", reply(8264, 5001, 5000)],
    ["reasoning that shows no start, and no text", reply(500, 9000, 2000, { reasoning: 400 })],
    ["no first token", reply(500, 9000, 0)],
    ["a Codex session file's turn that came in one push", reply(900, 7600, 6800, { codexLog: true })],
  ])
    assert.equal(speed(r), 0, name);
});

test("a row of magpie's keeps what tells its speed, and a try or a short answer that tells none keeps nothing", () => {
  const at = Date.now();
  const of = (more) => {
    const { decOut, decMs } = compact(req(at, more));
    return [decOut, decMs];
  };
  assert.deepEqual(of({ out: 300, ms: 4000, ttft_ms: 1000 }), [300, 3000]);
  assert.deepEqual(of({ out: 738, ms: 12649, ttft_ms: 12507, first_reasoning_ms: 12503, flow_ms: 148 }), [0, 0]);
  assert.deepEqual(of({ out: 90, ms: 9000, ttft_ms: 1000, agent: "codex", source: "log" }), [0, 0]);
});
