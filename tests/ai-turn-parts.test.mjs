// The parts of a turn on their own: one model step with its length continuation, a step's tool calls, the wait for
// the user's decisions on its cards, and the answer once more without tools when its steps or room run out.
import assert from "node:assert/strict";
import { test } from "node:test";
import { dispatchTools, settleCards } from "../src/server/ai/dispatch.ts";
import { AiStore } from "../src/server/ai/index.ts";
import { modelStep, newRun } from "../src/server/ai/run.ts";
import { closingSummary } from "../src/server/ai/turn.ts";
import { ledgerOf, stubMagpie } from "./fixtures.mjs";

/** A running turn on a new thread whose history holds one question, and the requests its model was sent. */
function running(answers = [], { canWrite = false } = {}) {
  const requests = [];
  const magpie = stubMagpie({
    chatStream: async ({ messages, tools }) => {
      requests.push({ messages: structuredClone(messages), tools: Boolean(tools?.length) });
      return { text: "", toolCalls: [], finishReason: "stop", ...answers[requests.length - 1] };
    },
  });
  const store = new AiStore();
  const th = store.create({ model: "m" });
  th.messages = [
    { role: "system", content: "sys" },
    { role: "user", content: "question" },
  ];
  th.running = true;
  const ac = new AbortController();
  th.ac = ac;
  const run = newRun(th, { magpie, ledger: ledgerOf([]), store, bin: "", canWrite }, ac);
  return { run, th, ac, requests };
}

const call = (id, name, args = {}) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });

test("a model step whose reply stops at its length limit goes on once a turn, and shows the parts as one reply", async () => {
  const { run, th, requests } = running([
    { text: "First half, ", finishReason: "length" },
    { text: "second half.", finishReason: "stop" },
    { text: "Cut again", finishReason: "length" },
  ]);
  const reply = await modelStep(run, run.tools, "status");
  assert.equal(reply.text, "First half, second half.");
  assert.equal(requests.length, 2);
  assert.match(requests[1].messages.at(-1).content, /stopped at the length limit/);
  assert.deepEqual(
    th.items.filter((x) => x.role === "assistant").map((x) => x.text),
    ["First half, second half."],
  );
  assert.deepEqual(
    th.messages.at(-1),
    { role: "assistant", content: "First half, second half." },
    "the history holds the reply as the page shows it, without the line that asked for the rest",
  );
  assert.equal(th.messages.length, 3);

  const again = await modelStep(run, run.tools, "status");
  assert.equal(again.text, "Cut again");
  assert.equal(requests.length, 3, "a second cut reply in the same turn is not asked to go on");
  assert.equal(th.items.at(-1).kind, "cut");
});

test("a step's tool calls each get a result in order: a read tool's with its item, an unknown tool's and a refused write call's as errors", async () => {
  const { run, th } = running();
  const calls = [
    call("c1", "query_usage", { period: "today" }),
    call("c2", "no_such_tool"),
    call("c3", "manage_gateway_key", { action: "issue", ttl: "1h", name: "x", reason: "test" }),
  ];
  const cards = await dispatchTools(run, calls);
  assert.equal(cards.size, 0);
  assert.equal(th.wait, null, "no card waits");
  const results = th.messages.filter((m) => m.role === "tool");
  assert.deepEqual(
    results.map((m) => m.tool_call_id),
    ["c1", "c2", "c3"],
  );
  assert.doesNotMatch(results[0].content, /"error"/);
  assert.match(results[1].content, /Unknown tool: no_such_tool/);
  assert.match(results[2].content, /cannot modify the magpie configuration/);
  assert.deepEqual(
    th.items.filter((x) => x.role === "tool").map((x) => x.name),
    ["query_usage"],
  );
});

test("a call whose arguments are cut off or no JSON object runs nothing and is asked for again, and the history keeps arguments that parse", async () => {
  const { run, th } = running([], { canWrite: true });
  const broken = (id, name, args) => ({ id, type: "function", function: { name, arguments: args } });
  const calls = [
    broken("c1", "query_usage", '{"period":"yesterday","key":"te'),
    broken("c2", "render_chart", '{"kind":"kpis",}'),
    broken("c3", "manage_gateway_key", '{"action":"issue","ttl":"1h"'),
    broken("c4", "query_usage", '["7d"]'),
  ];
  th.messages.push({ role: "assistant", content: "", tool_calls: calls });
  const cards = await dispatchTools(run, calls);
  assert.deepEqual([cards.size, th.items.length, th.wait], [0, 0, null], "no tool ran, and no card or chart is shown");
  const results = th.messages.filter((m) => m.role === "tool");
  assert.deepEqual(
    results.map((m) => m.tool_call_id),
    ["c1", "c2", "c3", "c4"],
  );
  for (const m of results) assert.match(JSON.parse(m.content).error, /not a complete JSON object, so nothing ran/);
  assert.deepEqual(
    th.messages.find((m) => m.tool_calls).tool_calls.map((tc) => tc.function.arguments),
    ["{}", "{}", "{}", "{}"],
  );

  await dispatchTools(run, [broken("c5", "query_usage", ""), broken("c6", "query_usage", "null")]);
  assert.deepEqual(
    th.items.map((x) => [x.name, x.args]),
    [
      ["query_usage", {}],
      ["query_usage", {}],
    ],
    "no arguments at all are none, not broken ones",
  );
});

test("a reply cut at its length limit runs its calls but the last, which may lack arguments no check can miss", async () => {
  const { run, th } = running();
  const cutShort = { id: "c2", type: "function", function: { name: "query_usage", arguments: "" } };
  await dispatchTools(run, [call("c1", "query_usage", { period: "today" }), cutShort], true);
  assert.deepEqual(
    th.items.map((x) => [x.name, x.args]),
    [["query_usage", { period: "today" }]],
  );
  assert.match(JSON.parse(th.messages.at(-1).content).error, /length limit inside this call, so it did not run/);

  const broken = { id: "c3", type: "function", function: { name: "query_usage", arguments: '{"period":"7' } };
  await dispatchTools(run, [broken], true);
  assert.match(JSON.parse(th.messages.at(-1).content).error, /length limit inside this call/);
  assert.equal(broken.function.arguments, "{}");
});

test("a stopped turn answers its step's tool calls with an error, so they stay paired, and runs none", async () => {
  const { run, th, ac } = running();
  ac.abort();
  await dispatchTools(run, [call("c1", "query_usage"), call("c2", "render_chart")]);
  assert.deepEqual(
    th.messages.filter((m) => m.role === "tool").map((m) => [m.tool_call_id, JSON.parse(m.content).error]),
    [
      ["c1", "The user stopped this turn before this call ran."],
      ["c2", "The user stopped this turn before this call ran."],
    ],
  );
  assert.equal(th.items.length, 0);
});

/** A card the turn waits for, as a write call planned it, with its open result in the history. */
function openCard(th, id) {
  const action = {
    actionId: id,
    tool: "manage_gateway_key",
    title: `Card ${id}`,
    reason: "",
    steps: [],
    commandPreview: `magpie do ${id}`,
    status: "pending",
    output: "",
    toolCallId: `call-${id}`,
  };
  th.actions.set(id, action);
  const reply = { role: "tool", tool_call_id: action.toolCallId, content: '{"status":"awaiting_confirmation"}' };
  th.messages.push(reply);
  th.wait ??= { ids: [], outcomes: new Map(), wake: () => {} };
  th.wait.ids.push(id);
  return [id, { action, reply }];
}

test("the wait for a step's cards rewrites each result as its card is decided, and ends once all are", async () => {
  const { run, th } = running();
  const cards = new Map([openCard(th, "a"), openCard(th, "b")]);
  const wait = th.wait;
  const events = [];
  th.listeners.add((event, data) => events.push({ event, ...data }));
  const settled = settleCards(run, wait, cards);
  await new Promise((r) => setImmediate(r));
  assert.ok(
    events.some((e) => e.event === "status" && e.waiting),
    "the page is told the turn waits",
  );

  th.actions.get("a").status = "done";
  wait.outcomes.set("a", { status: "done", output: "ok" });
  wait.wake();
  await new Promise((r) => setImmediate(r));
  assert.equal(JSON.parse(cards.get("a").reply.content).status, "succeeded");
  assert.equal(JSON.parse(cards.get("b").reply.content).status, "awaiting_confirmation", "b is still open");

  th.held.push({ text: "Not this one.", at: "", viewport: "" });
  wait.wake();
  assert.deepEqual(await settled, { expired: false, restarted: false });
  assert.deepEqual(JSON.parse(cards.get("b").reply.content).userMessage, "Not this one.");
  assert.equal(th.actions.get("b").status, "canceled");
  assert.equal(th.wait, null);
  assert.equal(th.messages.at(-1).content, "Not this one.", "the message sent meanwhile follows the results");
});

test("a stop during the wait cancels the cards still open and leaves the messages sent after it to the next turn", async () => {
  const { run, th, ac } = running();
  const cards = new Map([openCard(th, "a"), openCard(th, "b")]);
  const wait = th.wait;
  const settled = settleCards(run, wait, cards);
  th.held.push({ text: "after the stop", at: "", viewport: "" });
  th.actions.get("a").status = "running";
  ac.abort();
  wait.outcomes.set("a", { status: "done", output: "ok" });
  wait.wake();
  assert.equal(await settled, null);
  assert.deepEqual(
    th.held.map((m) => m.text),
    ["after the stop"],
  );
  assert.equal(JSON.parse(cards.get("a").reply.content).status, "succeeded", "the card that ran keeps its outcome");
  assert.equal(JSON.parse(cards.get("b").reply.content).status, "canceled");
  assert.ok(!th.messages.some((m) => m.content === "after the stop"), "the next turn adds it");
});

test("a turn whose steps or room ran out answers once more without tools, told which it was; an empty answer is an error", async () => {
  const asked = async (why, answer) => {
    const { run, requests } = running([answer]);
    await closingSummary(run, why);
    return requests;
  };
  const room = await asked("room", { text: "Summary." });
  assert.equal(room.length, 1);
  assert.equal(room[0].tools, false);
  assert.match(room[0].messages.at(-1).content, /filled the room/);
  assert.match((await asked("steps", { text: "Summary." }))[0].messages.at(-1).content, /used its 50 steps/);
  await assert.rejects(asked("steps", { text: " " }), { text: "The model returned an empty reply" });
});
