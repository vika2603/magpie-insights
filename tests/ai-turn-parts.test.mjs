// The parts of a turn on their own: one model step with its length continuation, a step's tool calls, the wait for
// the user's decisions on its cards, and the answer once more without tools when its steps or room run out.
import assert from "node:assert/strict";
import { test } from "node:test";
import { decide, waitForCard } from "../src/server/ai/cards.ts";
import { dispatchTools, settleCards } from "../src/server/ai/dispatch.ts";
import { AiStore } from "../src/server/ai/index.ts";
import { steered } from "../src/server/ai/notices.ts";
import { modelStep, newRun } from "../src/server/ai/run.ts";
import { closingSummary } from "../src/server/ai/turn.ts";
import { t as tr } from "../src/shared/i18n.ts";
import { chatSession } from "../src/shared/session.ts";
import { ledgerOf, stubMagpie } from "./fixtures.mjs";

/** A running turn on a new thread whose history holds one question, and the requests its model was sent. */
function running(answers = [], { canWrite = false } = {}) {
  const requests = [];
  const magpie = stubMagpie({
    chatStream: async ({ messages, tools, session }) => {
      requests.push({ messages: structuredClone(messages), tools: Boolean(tools?.length), session });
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
  assert.deepEqual(
    requests.map((r) => r.session),
    [chatSession(th.id), chatSession(th.id)],
  );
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
  await dispatchTools(run, calls);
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

const raw = (id, name, args) => ({ id, type: "function", function: { name, arguments: args } });

test("a call whose arguments are cut off or no JSON object runs nothing and is asked for again, and the history never holds arguments that do not parse", async () => {
  const calls = [
    raw("c1", "query_usage", '{"period":"yesterday","key":"te'),
    raw("c2", "render_chart", '{"kind":"kpis",}'),
    raw("c3", "manage_gateway_key", '{"action":"issue","ttl":"1h"'),
    raw("c4", "query_usage", '["7d"]'),
    raw("c5", "query_usage", '{"period":"today"}'),
  ];
  const { run, th } = running([{ toolCalls: calls }], { canWrite: true });
  const { toolCalls } = await modelStep(run, run.tools, "status");
  assert.deepEqual(
    th.messages.at(-1).tool_calls.map((tc) => tc.function.arguments),
    ["{}", "{}", "{}", "{}", '{"period":"today"}'],
    "before any of them is answered, as a stop may leave them so",
  );
  await dispatchTools(run, toolCalls);
  assert.deepEqual(
    th.items.map((x) => [x.name, x.args]),
    [["query_usage", { period: "today" }]],
    "only the whole one ran, and no card or chart is shown",
  );
  assert.equal(th.wait, null);
  const results = th.messages.filter((m) => m.role === "tool");
  assert.deepEqual(
    results.map((m) => m.tool_call_id),
    ["c1", "c2", "c3", "c4", "c5"],
  );
  for (const m of results.slice(0, 4))
    assert.match(JSON.parse(m.content).error, /not a complete JSON object, so nothing ran/);
});

test("no arguments at all are none, not broken ones", async () => {
  const { run, th } = running();
  await dispatchTools(run, [raw("c5", "query_usage", ""), raw("c6", "query_usage", "null")]);
  assert.deepEqual(
    th.items.map((x) => [x.name, x.args]),
    [
      ["query_usage", {}],
      ["query_usage", {}],
    ],
  );
});

test("a reply cut at its length limit runs its calls but the last, which may lack arguments no check can miss", async () => {
  const { run, th } = running();
  await dispatchTools(run, [call("c1", "query_usage", { period: "today" }), raw("c2", "query_usage", "")], true);
  assert.deepEqual(
    th.items.map((x) => [x.name, x.args]),
    [["query_usage", { period: "today" }]],
  );
  assert.match(JSON.parse(th.messages.at(-1).content).error, /length limit inside this call, so it did not run/);

  await dispatchTools(run, [raw("c3", "query_usage", '{"period":"7')], true);
  assert.match(JSON.parse(th.messages.at(-1).content).error, /length limit inside this call/);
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
  waitForCard(th, action, reply);
  return { action, status: () => JSON.parse(reply.content).status };
}

test("a step's wait goes on until each of its cards is decided, a message declining those still open", async () => {
  const { run, th } = running();
  const [a, b] = [openCard(th, "a"), openCard(th, "b")];
  const { wait } = th;
  const events = [];
  th.listeners.add((event, data) => events.push({ event, ...data }));
  const settled = settleCards(run, wait);
  await new Promise((r) => setImmediate(r));
  assert.ok(
    events.some((e) => e.event === "status" && e.waiting),
    "the page is told the turn waits",
  );

  a.action.status = "done";
  decide(wait.cards.get("a"), { status: "done", output: "ok" });
  assert.deepEqual([a.status(), b.status()], ["succeeded", "awaiting_confirmation"]);
  wait.wake();
  await new Promise((r) => setImmediate(r));
  assert.equal(th.wait, wait, "b is still open");

  th.held.push({ text: "Not this one.", at: "", viewport: "" });
  wait.wake();
  assert.equal(await settled, "decided");
  assert.deepEqual([b.action.status, b.status()], ["canceled", "declined"]);
  assert.equal(th.wait, null);
  assert.equal(th.messages.at(-1).content, steered("Not this one."), "the message sent meanwhile follows the results");
});

test("a stopped turn takes in no message sent after the stop: the next turn does", async () => {
  const { run, th, ac } = running();
  openCard(th, "a");
  const settled = settleCards(run, th.wait);
  th.held.push({ text: "after the stop", at: "", viewport: "" });
  ac.abort();
  assert.equal(await settled, "stopped");
  assert.deepEqual(
    th.held.map((m) => m.text),
    ["after the stop"],
  );
});

test("a reply that reaches its length limit before any text is asked for again, without an empty reply in the history", async () => {
  const { run, th, requests } = running([
    { text: "", finishReason: "length" },
    { text: "You spent $3.", finishReason: "stop" },
  ]);
  const reply = await modelStep(run, run.tools, "status");
  assert.equal(reply.text, "You spent $3.");
  assert.deepEqual(
    requests[1].messages.slice(1).map((m) => m.role),
    ["user", "user"],
  );
  assert.match(requests[1].messages.at(-1).content, /length limit of one reply before it said anything/);
  assert.deepEqual(th.messages.at(-1), { role: "assistant", content: "You spent $3." });
});

test("a turn that ends before the model was done answers once more without tools, told why; an empty answer is an error", async () => {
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
  assert.match((await asked("repeat", { text: "Summary." }))[0].messages.at(-1).content, /the same calls 5 steps/);
  await assert.rejects(asked("steps", { text: " " }), { text: "The model returned an empty reply" });
});

test("what the model thinks shows while it thinks, and is neither said nor kept in the history", async () => {
  const { run, th } = running();
  const seen = [];
  th.listeners.add((event, data) => seen.push([event, data.text]));
  const during = [];
  run.ctx.magpie.chatStream = async ({ onThinking, onDelta }) => {
    onThinking("Which key? ");
    onThinking("team-alpha.");
    during.push([th.statusText, run.ctx.store.serialize(th).thinkingText]);
    onDelta("It is ");
    during.push([th.statusText, th.thinkingText, th.streamingText]);
    onThinking("Say it plainly.");
    during.push([th.statusText, th.thinkingText, th.streamingText]);
    onDelta("team-alpha.");
    return { text: "It is team-alpha.", toolCalls: [], finishReason: "stop" };
  };
  await modelStep(run, run.tools, "Analyzing");
  assert.deepEqual(during, [
    [tr("Thinking…"), "Which key? team-alpha."],
    ["", "", "It is "],
    [tr("Thinking…"), "Say it plainly.", "It is "],
  ]);
  assert.deepEqual(
    seen.filter(([event]) => event === "thinking").map(([, text]) => text),
    ["Which key? ", "team-alpha.", "Say it plainly."],
  );
  assert.equal(th.thinkingText, "");
  assert.doesNotMatch(JSON.stringify([th.items, th.messages]), /Which key|plainly/);
});
