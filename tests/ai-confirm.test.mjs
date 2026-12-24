// A turn that shows action cards waits for the user's decision on each, and goes on with the outcome as the write
// calls' results; a card no turn waits for gets a turn of its own once decided.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { CONFIRM_WAIT_MS } from "../src/server/ai/dispatch.ts";
import { AiStore, issuedKey, resolveAction, startAgentTurn } from "../src/server/ai/index.ts";
import { steered } from "../src/server/ai/notices.ts";
import { savedThreadOf } from "../src/server/ai/threadsFile.ts";
import { MAX_STEPS } from "../src/server/ai/turn.ts";
import { withLang } from "../src/server/lang.ts";
import { createOps } from "../src/server/ops.ts";
import { ledgerOf, stubMagpie } from "./fixtures.mjs";

const RAW_KEY = "sk-issued0123456789";

/** A write call that issues a temporary key named `name`; its output carries the new key. */
const issueCall = (id, name) => ({
  id,
  type: "function",
  function: {
    name: "manage_gateway_key",
    arguments: JSON.stringify({ action: "issue", ttl: "1h", name, reason: "test" }),
  },
});

/** A tool call that draws nothing, unlike the others: its result is an error, which takes a model step all the same. */
const noChart = (id) => ({ id, type: "function", function: { name: "render_chart", arguments: `{"title":"${id}"}` } });

/**
 * A model that answers its n-th request with `script[n]`, or a plain text once the script runs out, keeping a copy of
 * each request's messages; and a magpie that issues keys, noting a name in `issuing` as it starts and in `issued` once
 * it is done, and refuses a key named "refused". `holdIssues()` keeps the issues that start from then on running
 * until the function it returns is called.
 */
function scripted(script) {
  const requests = [];
  const issuing = [];
  const issued = [];
  let held = null;
  const magpie = stubMagpie({
    hasAdmin: true,
    models: async () => ["m"],
    issueKey: async (body) => {
      issuing.push(body.name);
      await held;
      if (body.name === "refused") throw new Error("magpie refused the key");
      issued.push(body.name);
      return { name: body.name, key: RAW_KEY };
    },
    chatStream: async ({ messages }) => {
      requests.push(structuredClone(messages));
      const next = script[requests.length - 1] || { text: "All done." };
      return { text: next.text || "", toolCalls: next.toolCalls || [] };
    },
  });
  const holdIssues = () => {
    let release;
    held = new Promise((r) => {
      release = r;
    });
    return () => release();
  };
  return { magpie, requests, issuing, issued, holdIssues };
}

const ask = (store, magpie, userText, threadId = "") =>
  startAgentTurn({ magpie, ledger: ledgerOf([]), store, threadId, userText, model: "m", canWrite: true, bin: "" });

/** Records the names of the events a thread sends. */
function record(th) {
  const events = [];
  th.listeners.add((name) => events.push(name));
  return events;
}

/** Starts a turn and records the events it sends. */
function start(store, magpie, userText) {
  const th = ask(store, magpie, userText);
  return { th, events: record(th) };
}

/** Operations over `aiStore`, as the service's transports run them. */
const opsOf = (magpie, aiStore) =>
  createOps({
    magpie,
    ledger: ledgerOf([]),
    source: "",
    aiModel: "",
    magpieBin: "",
    aiStore,
    configStore: null,
    onUrlChanged: null,
  });

const confirmOp = (ops, th, actionId) =>
  ops.table.action({ q: new URLSearchParams(), body: { thread: th.id, actionId, approve: "1" } });
const confirmAllOp = (ops, th) => ops.table.batch({ q: new URLSearchParams(), body: { thread: th.id, approve: "1" } });

// Polls without timers, so a test may mock them.
async function until(ok, what) {
  for (const end = Date.now() + 3000; !ok(); await new Promise((r) => setImmediate(r))) {
    assert.ok(Date.now() < end, `timed out waiting until ${what}`);
  }
}

const settle = () => new Promise((r) => setTimeout(r, 30));
const cards = (th) => th.items.filter((x) => x.role === "action");
const toolResults = (messages) =>
  messages.filter((m) => m.role === "tool").map((m) => ({ id: m.tool_call_id, ...JSON.parse(m.content) }));
const userTexts = (messages) => messages.filter((m) => m.role === "user").map((m) => m.content);
const decide = (magpie, store, th, card, approve) =>
  resolveAction({ magpie, store, threadId: th.id, actionId: card.actionId, approve, bin: "" });

test("a confirmed card runs, and the model gets its outcome as the write call's result and finishes the turn", async () => {
  const store = new AiStore();
  const { magpie, requests, issued } = scripted([{ toolCalls: [issueCall("w1", "ci")] }, { text: "Issued the key." }]);
  const { th, events } = start(store, magpie, "issue a key for ci");
  await until(() => cards(th).length === 1, "the card is shown");
  await settle();
  assert.equal(requests.length, 1, "the model is not asked again before the user decides");
  assert.equal(store.serialize(th).waiting, true);

  await decide(magpie, store, th, cards(th)[0], true);
  await until(() => events.includes("done"), "the turn ends");
  assert.deepEqual(issued, ["ci"]);
  assert.equal(requests.length, 2);
  const [result] = toolResults(requests[1]);
  assert.equal(result.id, "w1");
  assert.equal(result.status, "succeeded");
  assert.match(result.output, /ci · sk-\*\*\*/);
  assert.ok(!JSON.stringify(requests[1]).includes(RAW_KEY), "the issued key reaches the model masked");
  // The user copies it from the card; the chat, which is saved and sent to the page, never holds it.
  const [card] = cards(th);
  assert.ok(card.keyUntil > Date.now());
  assert.equal(issuedKey(store, th.id, card.actionId), RAW_KEY);
  assert.equal(issuedKey(store, th.id, "other"), null);
  assert.ok(!JSON.stringify([store.serialize(th), th.messages, [...th.actions.values()]]).includes(RAW_KEY));
  assert.deepEqual(
    th.items.map((x) => x.role),
    ["user", "action", "assistant"],
  );
  assert.equal(th.items.at(-1).text, "Issued the key.");
  assert.equal(th.running, false);
  assert.ok(!th.messages.some((m) => m.role === "user" && m.content.startsWith("[System notice]")));
  // The card is timed when it ran, and the hub lists its change among the events.
  const [action] = th.actions.values();
  assert.ok(action.decidedAt >= Date.now() - 5000);
  assert.deepEqual(
    store.decisions(0).map((d) => [d.thread.id, d.actionId, d.status, d.undo, d.at]),
    [[th.id, action.actionId, "done", false, action.decidedAt]],
  );
  assert.equal(store.list()[0].pending, 0);
});

test("a canceled card runs nothing, and the model is told the user declined it", async () => {
  const store = new AiStore();
  const { magpie, requests, issued } = scripted([{ toolCalls: [issueCall("w1", "ci")] }, { text: "Left it as is." }]);
  const { th, events } = start(store, magpie, "issue a key for ci");
  await until(() => cards(th).length === 1, "the card is shown");

  assert.equal(store.list()[0].pending, 1);
  await decide(magpie, store, th, cards(th)[0], false);
  await until(() => events.includes("done"), "the turn ends");
  assert.deepEqual(issued, []);
  assert.equal(cards(th)[0].status, "canceled");
  // Timed as decided, but no change ran, so the hub lists no event for it.
  assert.ok([...th.actions.values()][0].decidedAt > 0);
  assert.deepEqual(store.decisions(0), []);
  assert.equal(requests.length, 2);
  const [result] = toolResults(requests[1]);
  assert.equal(result.status, "declined");
  assert.match(result.note, /do not propose the same change again/i);
});

test("with two cards from one reply, the model is asked again only once both are decided", async () => {
  const store = new AiStore();
  const { magpie, requests, issued } = scripted([
    { toolCalls: [issueCall("w1", "a"), issueCall("w2", "b")] },
    { text: "Issued a, left b." },
  ]);
  const { th, events } = start(store, magpie, "issue keys a and b");
  await until(() => cards(th).length === 2, "both cards are shown");
  const [a, b] = cards(th);

  await decide(magpie, store, th, a, true);
  await settle();
  assert.equal(requests.length, 1, "the model waits for the second card");
  assert.equal(store.serialize(th).waiting, true);

  await decide(magpie, store, th, b, false);
  await until(() => events.includes("done"), "the turn ends");
  assert.deepEqual(issued, ["a"]);
  assert.equal(requests.length, 2);
  assert.deepEqual(
    toolResults(requests[1]).map((r) => [r.id, r.status]),
    [
      ["w1", "succeeded"],
      ["w2", "declined"],
    ],
  );
});

test("stopping a turn that waits cancels its cards and ends it, and a late confirmation runs nothing", async () => {
  const store = new AiStore();
  const { magpie, requests, issued } = scripted([{ toolCalls: [issueCall("w1", "ci")] }]);
  const { th, events } = start(store, magpie, "issue a key for ci");
  await until(() => cards(th).length === 1, "the card is shown");
  const card = cards(th)[0];

  // As the stop operation does
  th.ac.abort();
  await until(() => events.includes("done"), "the turn ends");
  assert.equal(th.running, false);
  assert.equal(card.status, "canceled");
  assert.equal(th.actions.get(card.actionId).status, "canceled");
  assert.equal(requests.length, 1);
  const [result] = toolResults(th.messages);
  assert.equal(result.status, "canceled");
  assert.match(result.note, /stopped the turn/);

  await decide(magpie, store, th, card, true);
  assert.deepEqual(issued, []);
});

test("a message sent while a turn waits declines its card with that message, which the same turn then answers", async () => {
  const store = new AiStore();
  const { magpie, requests, issued } = scripted([{ toolCalls: [issueCall("w1", "ci")] }, { text: "Not issuing it." }]);
  const { th, events } = start(store, magpie, "issue a key for ci");
  await until(() => cards(th).length === 1, "the card is shown");

  assert.equal(ask(store, magpie, "No, do not issue keys", th.id), th);
  await until(() => events.includes("done"), "the turn ends");
  assert.deepEqual(issued, []);
  assert.equal(cards(th)[0].status, "canceled");
  assert.equal(requests.length, 2);
  const [result] = toolResults(requests[1]);
  assert.equal(result.status, "declined");
  assert.equal(result.userMessage, "No, do not issue keys");
  assert.deepEqual(userTexts(requests[1]), ["issue a key for ci", steered("No, do not issue keys")]);
  assert.equal(requests[1].at(-1).role, "user", "the message follows the call's result");
  assert.deepEqual(
    th.items.map((x) => (x.role === "user" ? x.text : x.role)),
    ["issue a key for ci", "action", "No, do not issue keys", "assistant"],
  );
  assert.equal(events.filter((name) => name === "done").length, 1);
});

test("on a turn's last model step, a write call still waits, and the model is asked once more with the outcome or the message sent instead", async () => {
  const before = Array.from({ length: MAX_STEPS - 1 }, (_, i) => ({ toolCalls: [noChart(`c${i}`)] }));
  const run = async (decideOn) => {
    const store = new AiStore();
    const script = [...before, { text: "Issuing a key.", toolCalls: [issueCall("w1", "ci")] }, { text: "Reported." }];
    const { magpie, requests, issued } = scripted(script);
    const { th, events } = start(store, magpie, "check, then issue a key for ci");
    await until(() => cards(th).length === 1, "the card is shown");
    assert.equal(requests.length, MAX_STEPS);
    await decideOn({ magpie, store, th });
    await until(() => events.includes("done"), "the turn ends");
    assert.equal(requests.length, MAX_STEPS + 1, "the model is asked once more after the step budget");
    assert.equal(th.items.at(-1).text, "Reported.");
    // Told that its steps ran out, it answers from what comes before.
    assert.match(requests[MAX_STEPS].at(-1).content, /used its 50 steps/);
    return { last: requests[MAX_STEPS].slice(0, -1), issued };
  };

  const confirmed = await run(({ magpie, store, th }) => decide(magpie, store, th, cards(th)[0], true));
  assert.deepEqual(confirmed.issued, ["ci"]);
  assert.equal(toolResults(confirmed.last).at(-1).status, "succeeded");

  const answered = await run(async ({ magpie, store, th }) => ask(store, magpie, "Stop, use the existing key", th.id));
  assert.deepEqual(answered.issued, []);
  assert.equal(toolResults(answered.last).at(-1).status, "declined");
  assert.deepEqual(answered.last.at(-1), { role: "user", content: steered("Stop, use the existing key") });
});

test("a message sent while a confirmed card executes, by any route, waits for its outcome and goes to the same turn", async () => {
  const store = new AiStore();
  const { magpie, requests, issuing, issued, holdIssues } = scripted([
    { toolCalls: [issueCall("w1", "ci")] },
    { text: "Issued ci; not issuing more." },
  ]);
  const ops = opsOf(magpie, store);
  const { th, events } = start(store, magpie, "issue a key for ci");
  await until(() => cards(th).length === 1, "the card is shown");
  const release = holdIssues();
  const confirming = decide(magpie, store, th, cards(th)[0], true);
  await until(() => issuing.length, "the card executes");
  assert.equal(store.serialize(th).waiting, true, "a message still goes to the waiting turn");

  // The operation the fetch and navigation transports, another tab and any other client of the API run.
  const ac = th.ac;
  const asked = await ops.table.ask({ q: new URLSearchParams(), body: { thread: th.id, ask: "No more keys" } });
  assert.equal(asked.follow, th);
  await settle();
  assert.equal(th.ac, ac, "no second turn starts");
  assert.equal(requests.length, 1);

  assert.equal(cards(th)[0].status, "running", "the card shows it executes");
  release();
  await confirming;
  await until(() => events.includes("done"), "the turn ends");
  assert.deepEqual(issued, ["ci"]);
  assert.equal(requests.length, 2);
  const [result] = toolResults(requests[1]);
  assert.equal(result.status, "succeeded", "the real outcome is kept");
  assert.equal(requests[1].at(-1).content, steered("No more keys"));
  assert.deepEqual(
    th.items.map((x) => (x.role === "user" ? x.text : x.role)),
    ["issue a key for ci", "action", "No more keys", "assistant"],
  );
  assert.equal(events.filter((name) => name === "done").length, 1);

  // A stop while a card executes ends the turn once the outcome is in, with that outcome as the result.
  const second = scripted([{ toolCalls: [issueCall("w2", "cd")] }]);
  const other = start(store, second.magpie, "issue a key for cd");
  await until(() => cards(other.th).length === 1, "the card is shown");
  const releaseSecond = second.holdIssues();
  const running = decide(second.magpie, store, other.th, cards(other.th)[0], true);
  await until(() => second.issuing.length, "the card executes");
  other.th.ac.abort();
  await settle();
  assert.equal(other.th.running, true, "the turn waits for the outcome");
  releaseSecond();
  await running;
  await until(() => other.events.includes("done"), "the turn ends");
  assert.equal(toolResults(other.th.messages)[0].status, "succeeded");
  assert.equal(second.requests.length, 1);
});

test("an action a restart cut off while it ran is interrupted: never run again, and decided as far as continuing goes", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-confirm-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "threads.json");
  const action = (actionId, name, status) => ({
    actionId,
    tool: "manage_gateway_key",
    title: `Issue ${name}`,
    reason: "",
    steps: [{ issue: { ttl: 3600, name } }],
    commandPreview: `keys {"ttl":3600,"name":"${name}"}`,
    status,
    output: "",
  });
  const actions = [action("a1", "a", "running"), action("a2", "b", "pending")];
  const open = (id) => ({
    role: "tool",
    tool_call_id: id,
    content: JSON.stringify({ status: "awaiting_confirmation" }),
  });
  const saved = {
    id: "0a1b2c3d",
    title: "Issue keys",
    model: "m",
    running: true,
    messages: [
      { role: "system", content: "sys" },
      { role: "user", content: "issue keys a and b" },
      { role: "assistant", content: "", tool_calls: [issueCall("w1", "a"), issueCall("w2", "b")] },
      open("w1"),
      open("w2"),
    ],
    items: [
      { role: "user", text: "issue keys a and b", at: "" },
      ...actions.map(({ steps: _, ...a }) => ({ role: "action", ...a })),
    ],
    actions,
  };
  fs.writeFileSync(file, JSON.stringify({ version: 1, threads: [saved] }));
  const store = new AiStore(20, file);
  const { magpie, requests, issued } = scripted([{ text: "b is issued; a needs a check." }]);
  const th = store.get(saved.id);
  const events = record(th);
  assert.equal(th.actions.get("a1").status, "interrupted");
  assert.equal(cards(th)[0].status, "interrupted");
  assert.match(th.messages.at(-1).content, /^\[System notice\] The service restarted while the action "Issue a"/);

  const again = await decide(magpie, store, th, { actionId: "a1" }, true);
  assert.equal(again.item.status, "interrupted");
  assert.deepEqual(issued, [], "an interrupted action is not run again");

  const res = await confirmOp(opsOf(magpie, store), th, "a2");
  assert.equal(res.body.thread.running, true, "the other card's decision continues the thread");
  await until(() => events.includes("done"), "the turn ends");
  assert.deepEqual(issued, ["b"]);
  assert.equal(requests.length, 1);
  const notes = userTexts(requests[0]).slice(1);
  assert.equal(notes.length, 2);
  assert.match(notes[0], /restarted while the action "Issue a"/);
  assert.match(notes[1], /confirmed and executed "Issue b"/);
  await store.flush();
});

test("a thread saved while its turn waits keeps the card open after a restart, for a later decision or a message instead", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-confirm-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "threads.json");
  const before = new AiStore(20, file);
  const first = scripted([{ toolCalls: [issueCall("w1", "ci")] }]);
  const { th } = start(before, first.magpie, "issue a key for ci");
  await until(() => cards(th).length === 1, "the card is shown");
  await before.flush();
  const savedText = fs.readFileSync(file, "utf8");
  th.ac.abort();
  await before.flush();

  /** The thread as a service started on the file saved during the wait has it. */
  const restarted = (name) => {
    const copy = path.join(dir, name);
    fs.writeFileSync(copy, savedText);
    const store = new AiStore(20, copy);
    const thread = store.get(th.id);
    return { store, thread, events: record(thread) };
  };
  const notAborted = (messages) => assert.ok(!JSON.stringify(messages).includes("This turn was aborted"));

  // Confirmed later: the card runs, and a turn answers the outcome with no new message.
  const later = restarted("later.json");
  assert.equal(cards(later.thread)[0].status, "pending");
  assert.match(
    withLang("en", () => later.store.serialize(later.thread).error),
    /^The service restarted while this reply waited for your decision\. Confirm or cancel the open card to continue\.$/,
    "the banner leads to the card, as a follow-up would decline it",
  );
  assert.deepEqual(
    toolResults(later.thread.messages).map((r) => [r.id, r.status]),
    [["w1", "awaiting_confirmation"]],
    "the write call has the card's result",
  );
  const second = scripted([{ text: "The key ci is issued." }]);
  const res = await confirmOp(opsOf(second.magpie, later.store), later.thread, cards(later.thread)[0].actionId);
  assert.equal(res.body.item.status, "done");
  await until(() => later.events.includes("done"), "the turn ends");
  assert.deepEqual(second.issued, ["ci"]);
  const [sent] = second.requests;
  notAborted(sent);
  assert.deepEqual(
    sent.slice(2).map((m) => m.role),
    ["assistant", "tool", "user"],
  );
  assert.match(sent.at(-1).content, /^\[System notice\] The user confirmed and executed/);
  assert.deepEqual(
    later.thread.items.map((x) => x.role),
    ["user", "action", "assistant"],
  );
  await later.store.flush();

  // A message instead: it declines the card, as during a live wait.
  const instead = restarted("instead.json");
  const third = scripted([{ text: "Not issuing it." }]);
  ask(instead.store, third.magpie, "No, do not issue keys", instead.thread.id);
  await until(() => instead.events.includes("done"), "the turn ends");
  assert.deepEqual(third.issued, []);
  assert.equal(cards(instead.thread)[0].status, "canceled");
  const [declined] = third.requests;
  notAborted(declined);
  assert.equal(toolResults(declined)[0].status, "awaiting_confirmation");
  assert.deepEqual(userTexts(declined).slice(1), [
    `[System notice] The user declined the action "${cards(instead.thread)[0].title}" by sending the next message instead; nothing was changed.`,
    "No, do not issue keys",
  ]);
  await instead.store.flush();
});

test("a turn left without a decision for CONFIRM_WAIT_MS ends with its card open, and a later decision continues it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const store = new AiStore();
  const { magpie, requests, issued } = scripted([{ toolCalls: [issueCall("w1", "ci")] }, { text: "Issued it." }]);
  const { th, events } = start(store, magpie, "issue a key for ci");
  await until(() => store.serialize(th).waiting && cards(th).length === 1, "the turn waits");

  t.mock.timers.tick(CONFIRM_WAIT_MS - 1);
  await new Promise((r) => setImmediate(r));
  assert.equal(th.running, true);
  t.mock.timers.tick(1);
  await until(() => events.includes("done"), "the turn ends");
  assert.equal(th.running, false);
  assert.equal(th.error, "");
  assert.equal(cards(th)[0].status, "pending");
  assert.equal(toolResults(th.messages)[0].status, "awaiting_confirmation");
  assert.equal(requests.length, 1);

  const res = await confirmOp(opsOf(magpie, store), th, cards(th)[0].actionId);
  assert.equal(res.body.thread.running, true);
  await until(() => events.filter((name) => name === "done").length === 2, "the continuation ends");
  assert.deepEqual(issued, ["ci"]);
  assert.equal(requests.length, 2);
  assert.match(requests[1].at(-1).content, /^\[System notice\] The user confirmed and executed/);
  assert.equal(th.items.at(-1).text, "Issued it.");
});

test("a message sent after Stop while a confirmed card executes is a new request, answered once the stopped turn settles", async () => {
  const store = new AiStore();
  const { magpie, requests, issuing, issued, holdIssues } = scripted([
    { toolCalls: [issueCall("w1", "ci")] },
    { text: "You spent $3 today." },
  ]);
  const ops = opsOf(magpie, store);
  const { th, events } = start(store, magpie, "issue a key for ci");
  await until(() => cards(th).length === 1, "the card is shown");
  const release = holdIssues();
  const confirming = decide(magpie, store, th, cards(th)[0], true);
  await until(() => issuing.length, "the card executes");
  await ops.table.stop({ q: new URLSearchParams(), body: { thread: th.id } });
  await ops.table.ask({ q: new URLSearchParams(), body: { thread: th.id, ask: "what is my spend today?" } });
  await settle();
  assert.equal(requests.length, 1, "the model is not asked before the stopped turn settles");

  release();
  await confirming;
  await until(() => events.includes("done"), "the request is answered");
  assert.deepEqual(issued, ["ci"]);
  assert.equal(requests.length, 2, "the message gets a model call");
  assert.equal(toolResults(requests[1])[0].status, "succeeded", "the stopped turn kept the card's outcome");
  assert.deepEqual(requests[1].at(-1), { role: "user", content: "what is my spend today?" });
  assert.deepEqual(
    th.items.map((x) => (x.role === "user" ? x.text : (x.kind ?? x.role))),
    ["issue a key for ci", "action", "stopped", "what is my spend today?", "assistant"],
  );
  assert.equal(th.items.at(-1).text, "You spent $3 today.");
  assert.equal(events.filter((name) => name === "done").length, 1, "the thread's stream runs on to the answer");
  assert.equal(th.running, false);
});

test("a stop before a confirmed card has started cancels it; one that executes ends the turn with its outcome, though a later call still runs", async () => {
  const quotasCall = { id: "r1", type: "function", function: { name: "inspect_quotas", arguments: "{}" } };
  const reply = { toolCalls: [issueCall("w1", "ci"), quotasCall] };
  const store = new AiStore();
  const waiting = async () => {
    const magpie = scripted([reply]);
    magpie.magpie.quotas = () => new Promise(() => {});
    const { th, events } = start(store, magpie.magpie, "issue a key for ci");
    await until(() => th.wait, "the card is shown, and the call after it runs");
    return { ...magpie, th, events, card: cards(th)[0] };
  };

  const early = await waiting();
  const confirming = decide(early.magpie, store, early.th, early.card, true);
  assert.equal(early.card.status, "running", "magpie's values are read again first");
  early.th.ac.abort();
  assert.equal((await confirming).item.status, "canceled");
  assert.deepEqual(early.issuing, []);
  assert.equal(early.th.running, false);
  assert.equal(toolResults(early.th.messages)[0].status, "canceled");

  const late = await waiting();
  const release = late.holdIssues();
  const executing = decide(late.magpie, store, late.th, late.card, true);
  await until(() => late.issuing.length, "the card executes");
  late.th.ac.abort();
  assert.equal(late.th.running, true);
  release();
  await executing;
  assert.equal(late.th.running, false);
  assert.equal(toolResults(late.th.messages)[0].status, "succeeded");
  assert.deepEqual(late.issued, ["ci"]);
  assert.equal(late.events.filter((name) => name === "done").length, 1);
});

test("a decided card's outcome is in the history at once, so a service that stops while the step's next call runs keeps it", async () => {
  const quotasCall = { id: "r1", type: "function", function: { name: "inspect_quotas", arguments: "{}" } };
  const store = new AiStore();
  const { magpie, issued } = scripted([{ toolCalls: [issueCall("w1", "ci"), quotasCall] }]);
  magpie.quotas = () => new Promise(() => {});
  const { th } = start(store, magpie, "issue a key for ci");
  await until(() => th.wait, "the card is shown");
  await decide(magpie, store, th, cards(th)[0], true);
  assert.deepEqual(issued, ["ci"]);
  const [saved] = toolResults(savedThreadOf(th).messages);
  assert.equal(saved.status, "succeeded");
  th.ac.abort();
});

test("a chat deleted while Confirm all runs its cards runs no more of them, and has them open again once restored", async () => {
  const store = new AiStore();
  const { magpie, issuing, issued, holdIssues } = scripted([
    { toolCalls: [issueCall("w1", "a"), issueCall("w2", "b")] },
  ]);
  const { th } = start(store, magpie, "issue keys a and b");
  await until(() => cards(th).length === 2, "both cards are shown");
  // As once the turn's wait ran out: no turn waits for the cards.
  const open = [...th.actions.values()].map((a) => ({ ...a }));
  th.ac.abort();
  for (const [i, a] of open.entries()) {
    th.actions.set(a.actionId, a);
    cards(th)[i].status = "pending";
  }

  const release = holdIssues();
  const batch = confirmAllOp(opsOf(magpie, store), th);
  await until(() => issuing.length, "the first card executes");
  store.remove(th.id);
  release();
  await batch;
  assert.ok(store.restore(th.id));
  assert.deepEqual(issued, ["a"]);
  assert.deepEqual(
    cards(th).map((x) => x.status),
    ["done", "pending"],
  );
  assert.equal(open[1].status, "pending");
});

test("Confirm all approves every card at the click, so a message sent while the first runs declines none of them", async () => {
  const store = new AiStore();
  const { magpie, requests, issuing, issued, holdIssues } = scripted([
    { toolCalls: [issueCall("w1", "a"), issueCall("w2", "b")] },
    { text: "Issued a and b." },
  ]);
  const ops = opsOf(magpie, store);
  const { th, events } = start(store, magpie, "issue keys a and b");
  await until(() => cards(th).length === 2, "both cards are shown");
  const release = holdIssues();
  const batch = confirmAllOp(ops, th);
  await until(() => issuing.length, "the first card executes");
  assert.equal(cards(th)[1].status, "queued", "the second card is approved and waits its turn");
  ask(store, magpie, "and tell me today's spend", th.id);
  await settle();
  release();

  const { body } = await batch;
  assert.deepEqual([body.count, body.ok, body.failed, body.canceled], [2, 2, 0, 0], "the counts the toast shows");
  await until(() => events.includes("done"), "the turn ends");
  assert.deepEqual(issued, ["a", "b"]);
  assert.deepEqual(
    cards(th).map((x) => x.status),
    ["done", "done"],
  );
  assert.deepEqual(
    toolResults(requests[1]).map((r) => r.status),
    ["succeeded", "succeeded"],
  );
  assert.equal(requests[1].at(-1).content, steered("and tell me today's spend"));
});

test("Confirm all reports the cards that failed, and those a stop canceled before they ran", async () => {
  const failing = scripted([{ toolCalls: [issueCall("w1", "a"), issueCall("w2", "refused")] }]);
  const store = new AiStore();
  const one = start(store, failing.magpie, "issue keys a and refused");
  await until(() => cards(one.th).length === 2, "both cards are shown");
  const failed = (await confirmAllOp(opsOf(failing.magpie, store), one.th)).body;
  assert.deepEqual([failed.count, failed.ok, failed.failed, failed.canceled], [2, 1, 1, 0]);
  await until(() => one.events.includes("done"), "the turn ends");

  const stopping = scripted([{ toolCalls: [issueCall("w1", "a"), issueCall("w2", "b")] }]);
  const two = start(store, stopping.magpie, "issue keys a and b");
  await until(() => cards(two.th).length === 2, "both cards are shown");
  const release = stopping.holdIssues();
  const batch = confirmAllOp(opsOf(stopping.magpie, store), two.th);
  await until(() => stopping.issuing.length, "the first card executes");
  two.th.ac.abort();
  release();
  const stopped = (await batch).body;
  assert.deepEqual([stopped.count, stopped.ok, stopped.failed, stopped.canceled], [2, 1, 0, 1]);
  assert.deepEqual(stopping.issued, ["a"]);
  assert.deepEqual(
    cards(two.th).map((x) => x.status),
    ["done", "canceled"],
  );
  await until(() => two.events.includes("done"), "the turn ends");
});

test("each write call's result follows its card as decided, and a restart leaves one that ran saying its outcome is unknown", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-confirm-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "threads.json");
  const store = new AiStore(20, file);
  const { magpie, issuing, holdIssues } = scripted([{ toolCalls: [issueCall("w1", "a"), issueCall("w2", "b")] }]);
  const { th, events } = start(store, magpie, "issue keys a and b");
  await until(() => cards(th).length === 2, "both cards are shown");
  const [a, b] = cards(th);
  await decide(magpie, store, th, a, true);
  const release = holdIssues();
  const running = decide(magpie, store, th, b, true);
  await until(() => issuing.includes("b"), "the second card executes");
  await store.flush();
  const saved = fs.readFileSync(file, "utf8");
  release();
  await running;
  await until(() => events.includes("done"), "the turn ends");
  await store.flush();

  // As a service started on the file saved while the second card ran has the thread
  fs.writeFileSync(file, saved);
  const after = new AiStore(20, file).get(th.id);
  assert.deepEqual(
    cards(after).map((x) => x.status),
    ["done", "interrupted"],
  );
  const [first, second] = toolResults(after.messages);
  assert.deepEqual([first.id, first.status], ["w1", "succeeded"], "a decided card's result is saved at once");
  assert.deepEqual([second.id, second.status], ["w2", "interrupted"]);
  assert.match(second.note, /outcome is unknown/);
  assert.ok(!JSON.stringify(after.messages).includes("nothing has changed"));
  assert.ok(!userTexts(after.messages).some((m) => m.startsWith("[System notice]")), "the result says it all");
  assert.equal(
    withLang("en", () => new AiStore(20, file).serialize(after).error),
    "The service restarted and interrupted this reply. You can send a follow-up to continue.",
    "with no card open, a follow-up continues",
  );
});

/**
 * Starts a turn whose card the user confirmed and that still executes, with operations over its store; `finish()`
 * lets the execution end and waits for the turn to end.
 */
async function executing(script) {
  const store = new AiStore();
  const scriptedMagpie = scripted(script);
  const ops = opsOf(scriptedMagpie.magpie, store);
  const { th, events } = start(store, scriptedMagpie.magpie, "issue a key for ci");
  await until(() => cards(th).length === 1, "the card is shown");
  const release = scriptedMagpie.holdIssues();
  const confirming = decide(scriptedMagpie.magpie, store, th, cards(th)[0], true);
  await until(() => scriptedMagpie.issuing.length, "the card executes");
  const q = new URLSearchParams();
  return {
    ...scriptedMagpie,
    store,
    th,
    events,
    send: (text) => ops.table.ask({ q, body: { thread: th.id, ask: text } }),
    stop: () => ops.table.stop({ q, body: { thread: th.id } }),
    finish: async () => {
      release();
      await confirming;
      await until(() => events.includes("done"), "the turn ends");
      await settle();
    },
  };
}

test("a Stop cancels the messages sent before it while a card executes: Send then Stop, or Stop, Send, Stop, leaves them unanswered", async () => {
  for (const order of [
    ["send", "stop"],
    ["stop", "send", "stop"],
  ]) {
    const run = await executing([
      { toolCalls: [issueCall("w1", "ci")] },
      { text: "You spent $3 today." },
      { text: "Hi." },
    ]);
    for (const step of order) await (step === "send" ? run.send("what is my spend today?") : run.stop());
    await run.finish();
    const at = order.join(", ");
    assert.equal(run.requests.length, 1, `${at}: no model call answers the message`);
    assert.equal(run.events.filter((name) => name === "done").length, 1, `${at}: one done`);
    assert.equal(run.th.running, false);
    assert.deepEqual(run.issued, ["ci"], `${at}: the card that executed finished`);
    assert.deepEqual(
      run.th.items.map((x) => (x.role === "user" ? x.text : (x.kind ?? x.role))),
      ["issue a key for ci", "action", "what is my spend today?", "stopped"],
      `${at}: the message stays in the thread as sent`,
    );

    // The next message gets an answer from a history that keeps the stopped one, unanswered.
    run.send("hello");
    await until(() => run.events.filter((name) => name === "done").length === 2, "the next turn ends");
    assert.equal(run.requests.length, 2);
    assert.deepEqual(userTexts(run.requests[1]).slice(1), [
      "what is my spend today?",
      "[System notice] The user stopped the turn before the message above was answered; answer only if the user asks again.",
      "hello",
    ]);
    assert.equal(toolResults(run.requests[1])[0].status, "succeeded");
  }
});

test("a message sent while a card executes reaches the pages following the turn at once, as held until the turn takes it in", async () => {
  const run = await executing([{ toolCalls: [issueCall("w1", "ci")] }, { text: "You spent $3 today." }]);
  const seen = [];
  run.th.listeners.add((name, data) => {
    if (name === "held") seen.push([name, data.messages.map((m) => m.text)]);
    if (name === "user" || name === "assistant_done") seen.push([name, data.text]);
  });
  await run.send("what is my spend today?");
  assert.deepEqual(seen, [["held", ["what is my spend today?"]]]);
  assert.deepEqual(
    run.store.serialize(run.th).held.map((m) => m.text),
    ["what is my spend today?"],
    "a page that opens now shows it too",
  );
  await run.finish();
  assert.deepEqual(seen.slice(1), [
    ["held", []],
    ["user", "what is my spend today?"],
    ["assistant_done", "You spent $3 today."],
  ]);
});
