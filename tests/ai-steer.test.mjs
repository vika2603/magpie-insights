// Messages the user sends while a turn runs: held where the page shows them, taken in before the turn's next request in
// words that keep its task going, or answered by the next turn when no request follows. One sent before a card showed
// declines nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CONFIRM_WAIT_MS } from "../src/server/ai/dispatch.ts";
import { AiStore, compactNow, resolveAction, resumeTurn, startAgentTurn, stopTurn } from "../src/server/ai/index.ts";
import { ApiError } from "../src/server/magpie.ts";
import { setLangSource } from "../src/shared/i18n.ts";
import { ledgerOf, stubMagpie } from "./fixtures.mjs";

test.before(() => setLangSource(() => "en"));
test.after(() => setLangSource(() => "zh"));
test.beforeEach((t) => {
  t.mock.method(console, "error", () => {});
});

const steered = (text) =>
  `[System notice] The user sent this message while you were working. Take it into account from here on: answer what it asks, and unless it changes or cancels the task, finish the task as well:\n\n${text}`;
const user = (content) => ({ role: "user", content });
const quotasCall = { id: "c1", type: "function", function: { name: "inspect_quotas", arguments: "{}" } };

const until = async (ok, what) => {
  for (const end = Date.now() + 5000; !ok(); await new Promise((r) => setImmediate(r)))
    assert.ok(Date.now() < end, `timed out waiting until ${what}`);
};

/** A gate: `opened` resolves once `open` is called. */
function gate() {
  let open = () => {};
  const opened = new Promise((r) => {
    open = r;
  });
  return { opened, open };
}

/** A chat whose model answers its n-th request with `script[n]`: a reply, an error to throw, or a function of it. */
function chat(script, more = {}) {
  const requests = [];
  const magpie = stubMagpie({
    models: async () => ["m"],
    chatStream: async (opts) => {
      requests.push(structuredClone(opts.messages));
      const next = script[requests.length - 1];
      const reply = typeof next === "function" ? await next(opts) : next;
      if (reply instanceof Error) throw reply;
      if (reply.text) opts.onDelta?.(reply.text);
      return { text: "", toolCalls: [], ...reply };
    },
    ...more,
  });
  const store = new AiStore();
  const ctx = { magpie, ledger: ledgerOf([]), store, bin: "" };
  const th = store.create({ model: "m" });
  const events = [];
  const held = [];
  th.listeners.add((name, data) => {
    events.push(name);
    if (name === "held") held.push(data.messages.map((m) => m.text));
  });
  return {
    th,
    ctx,
    events,
    held,
    requests,
    ask: (userText, o = {}) => startAgentTurn({ ...ctx, threadId: th.id, userText, ...o }),
    ended: () => until(() => !th.running, "the turn ends"),
    shown: () => th.items.map((x) => (x.role === "notice" ? `<${x.kind}>` : (x.text ?? x.name ?? x.role))),
  };
}

test("messages sent while a tool runs join the turn before its next request, in order, worded so that the task goes on", async () => {
  const tool = gate();
  const c = chat([{ toolCalls: [quotasCall] }, { text: "Claude first; by model: opus." }], {
    quotas: async () => {
      await tool.opened;
      return { data: [] };
    },
  });
  c.ask("Which quota runs out first?");
  await until(() => c.th.messages.at(-1).tool_calls, "the tool runs");
  c.ask("Only for Claude", { model: "other", effort: "high" });
  c.ask("And by model", { viewport: "Usage, today" });
  assert.deepEqual(c.held.at(-1), ["Only for Claude", "And by model"]);
  assert.equal(c.requests.length, 1);
  assert.deepEqual([c.th.model, c.th.effort], ["m", ""], "the running turn keeps its model and effort");

  tool.open();
  await c.ended();
  assert.equal(c.requests.length, 2, "one turn answers all of it");
  const asked = c.requests[1].slice(1);
  assert.deepEqual(
    asked.map((m) => m.role),
    ["user", "assistant", "tool", "user", "system", "user"],
  );
  assert.deepEqual([asked[3], asked[5]], [user(steered("Only for Claude")), user(steered("And by model"))]);
  assert.match(asked[4].content, /Usage, today/);
  assert.deepEqual(c.shown(), [
    "Which quota runs out first?",
    "inspect_quotas",
    "Only for Claude",
    "And by model",
    "Claude first; by model: opus.",
  ]);
  assert.deepEqual(c.held.at(-1), []);
  assert.equal(c.events.filter((x) => x === "done").length, 1);
});

test("a message that comes during the last reply starts the next turn at once, as a message of its own", async () => {
  const reply = gate();
  const c = chat([() => reply.opened.then(() => ({ text: "You spent $3." })), { text: "Yesterday $2." }]);
  c.ask("What did I spend today?");
  await until(() => c.requests.length === 1, "the reply is asked for");
  c.ask("And yesterday?");
  reply.open();
  await until(() => c.requests.length === 2, "the next turn starts");
  await c.ended();
  assert.equal(c.events.filter((x) => x === "done").length, 1, "the page follows both turns without a gap");
  assert.deepEqual(c.requests[1].slice(1), [
    user("What did I spend today?"),
    { role: "assistant", content: "You spent $3." },
    user("And yesterday?"),
  ]);
  assert.deepEqual(c.shown(), ["What did I spend today?", "You spent $3.", "And yesterday?", "Yesterday $2."]);
});

test("a message taken in after the model's words beside a call is still answered when the next reply is empty", async () => {
  const tool = gate();
  const c = chat(
    [{ text: "Here is a long account of it. ".repeat(20), toolCalls: [quotasCall] }, {}, { text: "Yes." }],
    {
      quotas: () => tool.opened.then(() => ({ data: [] })),
    },
  );
  c.ask("Which quota runs out first?");
  await until(() => c.th.messages.at(-1).tool_calls, "the tool runs");
  c.ask("Is that sure?");
  tool.open();
  await c.ended();
  assert.equal(c.requests.length, 3);
  assert.equal(c.shown().at(-1), "Yes.");
});

test("a message sent before the turn fails stays in the chat unanswered, and Continue answers it with the rest", async () => {
  const reply = gate();
  const c = chat([() => reply.opened.then(() => new ApiError(502, "upstream is down")), { text: "Both: $5." }]);
  c.ask("What did I spend today?");
  await until(() => c.requests.length === 1, "the reply is asked for");
  c.ask("And yesterday?");
  reply.open();
  await c.ended();
  assert.equal(c.requests.length, 1, "a service that is down is not asked again by itself");
  assert.equal(c.th.error, "upstream is down");
  assert.deepEqual(c.shown(), ["What did I spend today?", "And yesterday?"]);
  resumeTurn({ ...c.ctx, threadId: c.th.id });
  await c.ended();
  assert.deepEqual(c.requests[1].slice(1), [user("What did I spend today?"), user("And yesterday?")]);
});

test("a stop drops the messages sent before it; one sent after it is answered", async () => {
  const c = chat([() => new Promise(() => {}), { text: "Hello." }]);
  c.ask("What did I spend today?");
  await until(() => c.requests.length === 1, "the reply is asked for");
  c.ask("And yesterday?");
  stopTurn(c.th);
  assert.equal(c.th.running, false);
  assert.deepEqual(c.shown(), ["What did I spend today?", "And yesterday?", "<stopped>"]);
  assert.deepEqual(c.th.held, []);
  c.ask("Hi");
  await c.ended();
  assert.deepEqual(c.requests[1].slice(1), [
    user("What did I spend today?"),
    user("And yesterday?"),
    user(
      "[System notice] The user stopped the turn before the message above was answered; answer only if the user asks again.",
    ),
    user("Hi"),
  ]);
});

test("a message sent while the conversation is compacted on request is answered once the summary is in", async () => {
  const summary = gate();
  const c = chat([
    { text: "First answer." },
    { text: "Second answer." },
    () => summary.opened.then(() => ({ text: "They asked two things." })),
    { text: "Third answer." },
  ]);
  for (const text of ["First", "Second"]) {
    c.ask(text);
    await c.ended();
  }
  compactNow({ ...c.ctx, threadId: c.th.id });
  await until(() => c.requests.length === 3, "the summary is asked for");
  c.ask("Third");
  summary.open();
  await until(() => c.requests.length === 4, "the message is answered");
  await c.ended();
  assert.match(JSON.stringify(c.requests[3]), /They asked two things/);
  assert.deepEqual(c.requests[3].at(-1), user("Third"));
  assert.deepEqual(c.shown(), [
    "First",
    "First answer.",
    "Second",
    "Second answer.",
    "<compacted>",
    "Third",
    "Third answer.",
  ]);
});

const issueCall = (id, name) => ({
  id,
  type: "function",
  function: {
    name: "manage_gateway_key",
    arguments: JSON.stringify({ action: "issue", ttl: "1h", name, reason: "asked for" }),
  },
});
const issuesKeys = { hasAdmin: true, issueKey: async ({ name }) => ({ name, key: "sk-issued0123456789" }) };
const card = (th) => th.items.find((x) => x.role === "action");
const cardResult = (messages) => JSON.parse(messages.find((m) => m.role === "tool").content);

test("a message sent before the model planned its card declines nothing: the card waits, and the model gets both", async () => {
  const plan = gate();
  const c = chat(
    [() => plan.opened.then(() => ({ toolCalls: [issueCall("w1", "ci")] })), { text: "Issued." }],
    issuesKeys,
  );
  c.ask("Issue a key for ci", { canWrite: true });
  await until(() => c.requests.length === 1, "the reply is asked for");
  c.ask("It is for the nightly build");
  plan.open();
  await until(() => c.th.wait, "the card is shown");
  await new Promise((r) => setImmediate(r));
  assert.equal(card(c.th).status, "pending");
  assert.deepEqual(c.held.at(-1), ["It is for the nightly build"], "the page shows it as not read yet");

  await resolveAction({ ...c.ctx, threadId: c.th.id, actionId: card(c.th).actionId, approve: true });
  await c.ended();
  assert.equal(card(c.th).status, "done");
  assert.equal(cardResult(c.requests[1]).status, "succeeded");
  assert.deepEqual(c.requests[1].at(-1), user(steered("It is for the nightly build")));
  assert.equal(c.shown().at(-1), "Issued.");
});

test("a card nobody decides on stays open while the message sent before it is answered by a turn of its own", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const plan = gate();
  const c = chat(
    [() => plan.opened.then(() => ({ toolCalls: [issueCall("w1", "ci")] })), { text: "Noted." }],
    issuesKeys,
  );
  c.ask("Issue a key for ci", { canWrite: true });
  await until(() => c.requests.length === 1, "the reply is asked for");
  c.ask("It is for the nightly build");
  plan.open();
  await until(() => c.ctx.store.serialize(c.th).waiting, "the turn waits");
  await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(CONFIRM_WAIT_MS);
  await until(() => c.requests.length === 2, "the message is answered");
  await c.ended();
  assert.equal(card(c.th).status, "pending");
  assert.equal(cardResult(c.requests[1]).status, "awaiting_confirmation");
  assert.deepEqual(c.requests[1].at(-1), user("It is for the nightly build"));
});

test("a message sent while the turn reads its model's window joins the first request, and never one of a turn stopped before", async () => {
  const windows = [gate(), gate()];
  let asked = 0;
  const c = chat([{ text: "Both: $5." }], { modelEntries: () => windows[asked++].opened.then(() => []) });
  c.ask("What did I spend today?");
  await until(() => asked === 1, "the first turn asks for the window");
  stopTurn(c.th);
  c.ask("And yesterday?");
  await until(() => asked === 2, "the second turn asks for it");
  c.ask("In dollars");
  windows[0].open();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(c.held.at(-1), ["In dollars"], "the stopped turn leaves it");
  windows[1].open();
  await c.ended();
  assert.equal(c.requests.length, 1);
  assert.deepEqual(c.requests[0].slice(-2), [user("And yesterday?"), user(steered("In dollars"))]);
});

test("the turn a message starts once the running one is over asks for the model picked with it", async () => {
  const reply = gate();
  const models = [];
  const c = chat([
    (o) => reply.opened.then(() => models.push(o.model) && { text: "You spent $3." }),
    (o) => models.push(o.model) && { text: "Yesterday $2." },
  ]);
  c.ask("What did I spend today?");
  await until(() => c.requests.length === 1, "the reply is asked for");
  c.ask("And yesterday?", { model: "other", effort: "high" });
  reply.open();
  await until(() => c.requests.length === 2, "the next turn starts");
  await c.ended();
  assert.deepEqual(models, ["m", "other"]);
  assert.deepEqual([c.th.model, c.th.effort], ["other", "high"]);
});
