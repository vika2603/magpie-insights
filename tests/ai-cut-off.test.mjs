// What is left of a turn that ends before its answer, and how Continue takes it up: the reply as far as it came stays on
// the page and in the model's history with a line that says so, and nothing is asked or read twice.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AiStore, resumeTurn, startAgentTurn, stopTurn } from "../src/server/ai/index.ts";
import { savedThreadOf, threadOf } from "../src/server/ai/threadsFile.ts";
import { ApiError, NoAnswerError } from "../src/server/magpie.ts";
import { setLangSource } from "../src/shared/i18n.ts";
import { chatGateway, ledgerOf, sse, stubMagpie } from "./fixtures.mjs";

const failures = [];
test.before(() => setLangSource(() => "en"));
test.after(() => setLangSource(() => "zh"));
test.beforeEach((t) => {
  failures.length = 0;
  t.mock.method(console, "error", (line) => failures.push(line));
});

const STOPPED_REPLY =
  "[System notice] The user stopped your reply above before it was finished. Do not go on with it unless the user asks.";
const STOPPED_TURN =
  "[System notice] The user stopped this turn on purpose. Do not take the task up again unless the user asks.";
const BROKE_OFF = "[System notice] Your reply above broke off before it was finished, so it is incomplete.";
const GO_ON_REPLY =
  "[System notice] The user asks you to continue. Go on from exactly where your reply stopped; do not repeat what it says.";
const GO_ON_TASK =
  "[System notice] The user asks you to continue. Go on with the task from where it stopped; tools can be called.";

const user = (content) => ({ role: "user", content });
const assistant = (content) => ({ role: "assistant", content });
const call = (id, name, args = {}) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });
const usageCall = (id) => call(id, "query_usage", { period: "today" });
const chartCall = (id) =>
  call(id, "render_chart", { kind: "kpis", title: "Today", items: [{ label: "Cost", value: "$3" }] });

const until = async (ok, what) => {
  for (const end = Date.now() + 5000; !ok(); await new Promise((r) => setImmediate(r)))
    assert.ok(Date.now() < end, `timed out waiting until ${what}`);
};

const told = (text) => sse({ model: "m", choices: [{ delta: { content: text } }] });

/** A model that answers its n-th request with `script[n]`: a reply, an error to throw, or a function of the request. */
function scripted(script, more = {}) {
  const requests = [];
  const magpie = stubMagpie({
    models: async () => ["m"],
    chatStream: async (opts) => {
      requests.push({ model: opts.model, messages: structuredClone(opts.messages) });
      const next = script[requests.length - 1];
      if (typeof next === "function") return next(opts);
      if (next instanceof Error) throw next;
      // A summary is asked for without a listener.
      if (next.text) opts.onDelta?.(next.text);
      return { text: "", toolCalls: [], ...next };
    },
    ...more,
  });
  return { magpie, requests };
}

/** A chat over `magpie`: `ask` sends a message, `goOn` is the page's Continue, and `shown` is what the thread shows. */
function chat(magpie, more = {}) {
  const store = new AiStore();
  const ctx = { magpie, ledger: ledgerOf([]), store, bin: "", ...more };
  const th = store.create({ model: "m" });
  const events = [];
  th.listeners.add((name) => events.push(name));
  return {
    th,
    store,
    events,
    ask: (userText) => startAgentTurn({ ...ctx, threadId: th.id, userText }),
    goOn: (picked = {}) => resumeTurn({ ...ctx, threadId: th.id, ...picked }),
    ended: () => until(() => !th.running, "the turn ends"),
    shown: () => th.items.map((x) => (x.role === "notice" ? `<${x.kind}>` : (x.text ?? x.name ?? x.role))),
  };
}

test("a stop in the middle of a reply ends the turn at once, keeps what was shown, and the next request says it was stopped", async (t) => {
  const { magpie, chats } = await chatGateway(
    t,
    [{ id: "m" }],
    [
      (res) => res.writeHead(200, { "Content-Type": "text/event-stream" }).write(told("Today you spent $12")),
      { text: "Yesterday it was $9.", finish: "stop" },
    ],
  );
  const c = chat(magpie);
  c.ask("What did I spend today?");
  await until(() => c.th.streamingText, "the reply streams");
  stopTurn(c.th);
  assert.equal(c.th.running, false, "at once, not when the request has ended");
  assert.deepEqual(c.shown(), ["What did I spend today?", "Today you spent $12", "<stopped>"]);
  assert.deepEqual(c.events.slice(-3), ["assistant_done", "notice", "done"]);
  assert.deepEqual(c.th.messages.slice(-2), [assistant("Today you spent $12"), user(STOPPED_REPLY)]);

  c.ask("And yesterday?");
  await c.ended();
  assert.deepEqual(chats[1].messages.slice(1), [
    user("What did I spend today?"),
    assistant("Today you spent $12"),
    user(STOPPED_REPLY),
    user("And yesterday?"),
  ]);
  assert.deepEqual(failures, [], "a stop is no failure");
});

test("a stop while a tool runs ends the turn at once, answers the call, and the tool's late result changes nothing", async () => {
  let finish;
  const quotas = new Promise((r) => {
    finish = () => r({ data: [] });
  });
  const { magpie } = scripted([{ toolCalls: [call("c1", "inspect_quotas"), usageCall("c2")] }], {
    quotas: () => quotas,
  });
  const c = chat(magpie);
  c.ask("Which quota runs out first?");
  await until(() => c.th.messages.at(-1).tool_calls, "the tool runs");
  stopTurn(c.th);
  assert.equal(c.th.running, false);
  assert.deepEqual(c.shown(), ["Which quota runs out first?", "<stopped>"]);
  const left = structuredClone(c.th.messages);
  assert.deepEqual(
    left.slice(-3).map((m) => m.tool_call_id ?? m.content),
    ["c1", "c2", STOPPED_TURN],
  );
  assert.match(left.at(-2).content, /ended before this call finished/);

  finish();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(c.th.messages, left);
  assert.equal(c.th.items.length, 2);
  assert.equal(c.events.filter((x) => x === "done").length, 1);
});

test("a stop while a call after a shown card runs ends the turn at once, cancels the card, and leaves a history any upstream takes", async () => {
  const broken = { ...usageCall("c2"), function: { name: "query_usage", arguments: '{"period":"yester' } };
  const issue = call("w1", "manage_gateway_key", { action: "issue", ttl: "1h", name: "ci", reason: "asked for" });
  const { magpie } = scripted([{ toolCalls: [issue, call("c1", "inspect_quotas"), broken] }], {
    hasAdmin: true,
    quotas: () => new Promise(() => {}),
  });
  const c = chat(magpie, { canWrite: true });
  c.ask("Issue a key for ci");
  await until(() => c.th.wait && c.th.statusText.startsWith("Running"), "the call after the card runs");
  stopTurn(c.th);
  assert.equal(c.th.running, false);
  assert.equal(c.th.items.find((x) => x.role === "action").status, "canceled");
  const [asked, ...results] = c.th.messages.slice(2, -1);
  assert.deepEqual(
    results.map((m) => [m.tool_call_id, JSON.parse(m.content).status ?? "error"]),
    [
      ["w1", "canceled"],
      ["c1", "error"],
      ["c2", "error"],
    ],
  );
  for (const tc of asked.tool_calls) assert.doesNotThrow(() => JSON.parse(tc.function.arguments));
});

test("a stop answers the call it cut off though an earlier one had the same id, as some providers number them", async () => {
  let asked = 0;
  const { magpie } = scripted(
    [{ toolCalls: [call("call_0", "inspect_quotas")] }, { toolCalls: [call("call_0", "inspect_quotas")] }],
    { quotas: () => (asked++ ? new Promise(() => {}) : Promise.resolve({ data: [] })) },
  );
  const c = chat(magpie);
  c.ask("Which quota runs out first?");
  await until(() => asked === 2, "the second call runs");
  stopTurn(c.th);
  assert.deepEqual(
    c.th.messages.slice(2).map((m) => m.role),
    ["assistant", "tool", "assistant", "tool", "user"],
  );
});

test("a reply that breaks off stays, and Continue goes on from it without asking again", async (t) => {
  const { magpie, chats } = await chatGateway(
    t,
    [{ id: "m" }],
    [
      (res) =>
        res
          .writeHead(200, { "Content-Type": "text/event-stream" })
          .end(told("Most of it went to ") + sse({ error: { message: "relay-1: cut short" } })),
      { text: "Claude.", finish: "stop" },
    ],
  );
  const c = chat(magpie);
  c.ask("Where did the money go?");
  await c.ended();
  assert.deepEqual(c.shown(), ["Where did the money go?", "Most of it went to "]);
  assert.equal(c.th.error, "relay-1: cut short");
  assert.equal(failures.length, 1);
  assert.match(failures[0], /AI turn failed: chat [0-9a-f]{8}, model m, request 1, after 0 s: relay-1: cut short$/);

  assert.equal(c.goOn().thread, c.th);
  await c.ended();
  assert.deepEqual(chats[1].messages.slice(1), [
    user("Where did the money go?"),
    assistant("Most of it went to "),
    user(BROKE_OFF),
    user(GO_ON_REPLY),
  ]);
  assert.deepEqual(c.shown(), ["Where did the money go?", "Most of it went to ", "<failed>", "Claude."]);
  assert.equal(c.th.items[2].error, "relay-1: cut short", "the thread keeps why the reply is in two parts");
  assert.equal(c.th.error, "");
});

test("Continue after a later step failed sends the same history again, however often it fails, and reads nothing twice", async () => {
  const down = new ApiError(502, "upstream is down");
  const { magpie, requests } = scripted([{ toolCalls: [usageCall("c1")] }, down, down, { text: "You spent $3." }]);
  const c = chat(magpie);
  c.ask("What did I spend today?");
  await c.ended();
  for (const error of ["upstream is down", ""]) {
    c.goOn();
    await c.ended();
    assert.equal(c.th.error, error);
  }
  assert.deepEqual(requests[2].messages, requests[1].messages);
  assert.deepEqual(requests[3].messages, requests[1].messages);
  assert.deepEqual(c.shown(), ["What did I spend today?", "query_usage", "You spent $3."]);
});

test("Continue takes a stopped task up with a line that says so, once, on the model and effort picked meanwhile", async () => {
  let asked = false;
  const hang = () => {
    asked = true;
    return new Promise(() => {});
  };
  const { magpie, requests } = scripted([
    { toolCalls: [usageCall("c1")] },
    hang,
    new ApiError(502, "down"),
    { text: "You spent $3." },
  ]);
  const c = chat(magpie);
  c.ask("What did I spend today?");
  await until(() => asked, "the second step is asked for");
  stopTurn(c.th);
  assert.deepEqual(c.th.messages.at(-1), user(STOPPED_TURN));
  c.goOn({ model: "other", effort: "high" });
  await c.ended();
  c.goOn();
  await c.ended();
  assert.deepEqual([requests[2].model, c.th.effort], ["other", "high"]);
  assert.deepEqual(requests[2].messages.slice(-2), [user(STOPPED_TURN), user(GO_ON_TASK)]);
  assert.deepEqual(requests[3].messages, requests[2].messages, "the line is there already");
  assert.deepEqual(c.shown(), ["What did I spend today?", "query_usage", "<stopped>", "You spent $3."]);
});

test("Continue follows a turn that runs already, and is refused for a finished reply, an open card and a chat that is gone", async () => {
  const { magpie } = scripted([{ text: "Hello." }, () => new Promise(() => {})]);
  const c = chat(magpie);
  c.ask("Hi");
  await c.ended();
  assert.match(c.goOn().error, /nothing to continue/);
  c.ask("Again");
  assert.equal(c.goOn().thread, c.th);
  stopTurn(c.th);
  c.th.actions.set("a", { actionId: "a", status: "pending" });
  assert.match(c.goOn().error, /Confirm or cancel the open card first/);
  assert.match(c.goOn({ threadId: "00000000" }).error, /expired/);
});

test("a failure stays in the chat as a line once the user asks something else", async () => {
  const { magpie, requests } = scripted([new ApiError(502, "upstream is down"), { text: "Hello." }]);
  const c = chat(magpie);
  c.ask("What did I spend today?");
  await c.ended();
  assert.deepEqual([c.shown(), c.th.error], [["What did I spend today?"], "upstream is down"]);
  c.ask("Hi");
  await c.ended();
  assert.deepEqual(c.shown(), ["What did I spend today?", "<failed>", "Hi", "Hello."]);
  assert.deepEqual(requests[1].messages.slice(1), [user("What did I spend today?"), user("Hi")]);
});

test("an empty reply after tools is asked for once more; one that stays empty is an error; none is kept in the history", async () => {
  const answered = scripted([{ toolCalls: [usageCall("c1")] }, {}, { text: "You spent $3." }]);
  const a = chat(answered.magpie);
  a.ask("What did I spend today?");
  await a.ended();
  assert.deepEqual(a.shown(), ["What did I spend today?", "query_usage", "You spent $3."]);
  assert.match(answered.requests[2].messages.at(-1).content, /^\[System notice\] Your last reply was empty/);

  const silent = scripted([{ text: "Let me look.", toolCalls: [usageCall("c1")] }, {}, {}]);
  const s = chat(silent.magpie);
  s.ask("What did I spend today?");
  await s.ended();
  assert.equal(silent.requests.length, 3);
  assert.equal(s.th.error, "The model returned an empty reply");

  const first = scripted([{ text: "\n" }]);
  const f = chat(first.magpie);
  f.ask("Hi");
  await f.ended();
  assert.equal(first.requests.length, 1, "magpie has asked again itself");
  assert.equal(f.th.error, "The model returned an empty reply");
  for (const { th } of [a, s, f])
    assert.ok(!th.messages.some((m) => m.role === "assistant" && !m.content.trim() && !m.tool_calls));
});

test("an empty reply ends the turn quietly after a chart, or after calls whose reply said it all", async () => {
  const words = `You spent $3 today, most of it on one model. ${"Here is how it splits by hour. ".repeat(10)}`;
  for (const step of [{ toolCalls: [chartCall("c1")] }, { text: words, toolCalls: [usageCall("c1")] }]) {
    const { magpie, requests } = scripted([step, {}]);
    const c = chat(magpie);
    c.ask("Show me today");
    await c.ended();
    assert.equal(requests.length, 2);
    assert.equal(c.th.error, "");
  }
});

test("a reply the provider's content filter ended is kept as far as it came, runs none of its calls and says why", async (t) => {
  const { magpie, chats } = await chatGateway(
    t,
    [{ id: "m" }],
    [
      (res) =>
        res.writeHead(200, { "Content-Type": "text/event-stream" }).end(
          told("The session was about ") +
            sse({
              choices: [{ delta: { tool_calls: [{ index: 0, ...usageCall("c1") }] }, finish_reason: "content_filter" }],
            }),
        ),
    ],
  );
  const c = chat(magpie);
  c.ask("What was that session about?");
  await c.ended();
  assert.equal(chats.length, 1);
  assert.deepEqual(c.shown(), ["What was that session about?", "The session was about "]);
  assert.match(c.th.error, /content filter/);
  assert.ok(!c.th.messages.some((m) => m.tool_calls));
});

test("a history longer than the model's window is compacted and the step asked for again, once a turn", async () => {
  const tooLong = new ApiError(400, "prompt is too long", "context_length_exceeded");
  const long = "y".repeat(30_000);
  const history = (th) => {
    th.messages.push({ role: "system", content: "sys" });
    for (const n of [1, 2, 3])
      th.messages.push(
        user(`question ${n}`),
        { role: "assistant", content: "", tool_calls: [usageCall(`t${n}`)] },
        { role: "tool", tool_call_id: `t${n}`, content: long },
        assistant(`answer ${n}`),
      );
    return th.messages.length;
  };

  const compacted = scripted([tooLong, { text: "Summary of it all." }, { text: "You spent $3." }]);
  const a = chat(compacted.magpie);
  history(a.th);
  a.ask("And today?");
  await a.ended();
  assert.deepEqual(a.shown(), ["And today?", "<compacted>", "You spent $3."]);
  assert.match(JSON.stringify(compacted.requests[2].messages), /Summary of it all/);
  assert.ok(!JSON.stringify(compacted.requests[2].messages).includes(long));

  const cut = scripted([tooLong, { text: "You spent $3." }]);
  const b = chat(cut.magpie, { autoCompact: false });
  history(b.th);
  b.ask("And today?");
  await b.ended();
  const size = (r) => JSON.stringify(r.messages).length;
  assert.ok(size(cut.requests[1]) < 0.7 * size(cut.requests[0]), "cut without a summary where that is turned off");
  assert.deepEqual(cut.requests[1].messages.at(-1), user("And today?"));

  const never = scripted([tooLong, tooLong]);
  const c = chat(never.magpie, { autoCompact: false });
  history(c.th);
  c.ask("And today?");
  await c.ended();
  assert.equal(never.requests.length, 2);
  assert.equal(c.th.error, "prompt is too long");
});

test("only a request magpie never answered is sent again by itself, once a turn", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const gone = new NoAnswerError(new Error("connect ECONNREFUSED"));
  const { magpie, requests } = scripted([gone, { toolCalls: [usageCall("c1")] }, gone]);
  const c = chat(magpie);
  c.ask("What did I spend today?");
  await until(() => c.th.statusText.includes("trying again"), "the wait is shown");
  assert.equal(requests.length, 1);
  t.mock.timers.tick(2000);
  await c.ended();
  assert.equal(requests.length, 3);
  assert.equal(c.th.error, "magpie did not answer: connect ECONNREFUSED");
});

test("a service that stops in the middle of a reply leaves the text to the next one, which can continue it", async (t) => {
  const { magpie } = await chatGateway(
    t,
    [{ id: "m" }],
    [(res) => res.writeHead(200, { "Content-Type": "text/event-stream" }).write(told("Today you spent $12"))],
  );
  const c = chat(magpie);
  c.ask("What did I spend today?");
  await until(() => c.th.streamingText, "the reply streams");
  c.ask("And yesterday?");
  const next = threadOf(JSON.parse(JSON.stringify(savedThreadOf(c.th))), c.th.id);
  assert.deepEqual(
    next.items.map((x) => x.text),
    ["What did I spend today?", "Today you spent $12", "And yesterday?"],
  );
  assert.deepEqual(next.messages.slice(1), [
    user("What did I spend today?"),
    assistant("Today you spent $12"),
    user(BROKE_OFF),
    user("And yesterday?"),
  ]);
  assert.match(next.error, /service restarted/);
  assert.equal(c.th.items.length, 1, "the running thread is as it was");

  c.th.pendingSystemNotes.push("[System notice] The user canceled the action: Cap team-alpha");
  assert.equal(
    savedThreadOf(c.th).messages.at(-2).content,
    c.th.pendingSystemNotes[0],
    "and so does the outcome of a card the turn does not wait for",
  );
  stopTurn(c.th);
});
