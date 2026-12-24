// Compaction of an AI thread's history: near its budget the model summarises the earlier conversation, which one
// message then holds; the last turns, any turn whose card is undecided and every tool call's result stay as they were.
import assert from "node:assert/strict";
import { test } from "node:test";
import { compactionPlan, transcriptOf } from "../src/server/ai/compact.ts";
import { historyBudget, toolTokens } from "../src/server/ai/context.ts";
import { ensurePairedMessages, historyTokens, roughTokens } from "../src/server/ai/history.ts";
import { AiStore, startAgentTurn, stopTurn } from "../src/server/ai/index.ts";
import { compactNow } from "../src/server/ai/turn.ts";
import { ConfigStore } from "../src/server/config.ts";
import { createOps } from "../src/server/ops.ts";
import { getToolSchemas } from "../src/server/tools/index.ts";
import { setLangSource } from "../src/shared/i18n.ts";
import { ledgerOf, stubMagpie } from "./fixtures.mjs";

test.before(() => setLangSource(() => "en"));
test.after(() => setLangSource(() => "zh"));

async function until(ok, what) {
  for (const end = Date.now() + 5000; !ok(); await new Promise((r) => setImmediate(r))) {
    assert.ok(Date.now() < end, `timed out waiting until ${what}`);
  }
}

/** A model of a 60K window, whose budget is about 29K once the read tools' schemas and the reply are taken off. */
const MODEL = { id: "m", images: false, window: 60_000, maxOutput: 4_000, reasoning: false, levels: [] };
const BUDGET = historyBudget(MODEL, toolTokens(getToolSchemas(false)));

const SUMMARY = "1. Asked: costs by key.\n2. Found: key k-1 spent $12.30.\n3. Decided: nothing.\n4. Open: the cap.";

const call = (id, name = "query_usage") => ({ id, type: "function", function: { name, arguments: "{}" } });

/** A turn of `tokens` rough tokens: a question, a tool call and its result, and an answer. */
const turn = (n, tokens, extra = []) => [
  { role: "system", content: `[User's current screen snapshot]\nscreen ${n}` },
  { role: "user", content: `question ${n}` },
  { role: "assistant", content: "", tool_calls: [call(`c${n}`), ...extra.map((x) => x.call)] },
  { role: "tool", tool_call_id: `c${n}`, content: `{"rows":"${"r".repeat(Math.max(0, tokens * 3.5 - 200))}"}` },
  ...extra.map((x) => ({ role: "tool", tool_call_id: x.call.id, content: x.result })),
  { role: "assistant", content: `answer ${n}` },
];

/**
 * A model that writes SUMMARY when asked without tools to summarise, else answers; `fail` makes the summary request
 * fail, `cuts` summaries stop at their length limit first, and `steps` gives each request with tools its reply in turn.
 */
function modelOf({ fail = false, cuts = 0, steps = [] } = {}) {
  const requests = [];
  let stepped = 0;
  let cut = 0;
  const magpie = stubMagpie({
    models: async () => ["m"],
    modelEntries: async () => [MODEL],
    chatStream: async ({ model, messages, tools }) => {
      const summarising = String(messages[0]?.content).startsWith("You summarise");
      requests.push({ model, messages: structuredClone(messages), tools: Boolean(tools?.length), summarising });
      if (summarising) {
        if (fail) throw new Error("upstream said no");
        if (cut++ < cuts) return { text: SUMMARY.slice(0, 40), toolCalls: [], finishReason: "length" };
        return { text: SUMMARY, toolCalls: [], finishReason: "stop" };
      }
      if (tools?.length && stepped < steps.length) return steps[stepped++];
      return { text: "Here it is.", toolCalls: [], finishReason: "stop" };
    },
  });
  return { magpie, requests };
}

/** A thread whose history is `turns`, its system prompt first, with a user item per turn. */
function threadOf(store, turns) {
  const th = store.create({ model: "m" });
  th.messages.push({ role: "system", content: "You are the assistant." }, ...turns.flat());
  for (let i = 0; i < turns.length; i++) th.items.push({ role: "user", text: `question ${i + 1}`, at: "" });
  return th;
}

/** Whether every assistant tool call has its result after it, and every result its call before it. */
function paired(messages) {
  const called = new Set();
  for (const m of messages) {
    if (m.role === "assistant") for (const c of m.tool_calls || []) called.add(c.id);
    if (m.role === "tool" && !called.has(m.tool_call_id)) return false;
  }
  const answered = new Set(messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id));
  return [...called].every((id) => answered.has(id));
}

test("a compaction takes whole turns before the last two, a screen snapshot with its question, and never a turn whose card is undecided", () => {
  const messages = [{ role: "system", content: "sys" }, ...turn(1, 3000), ...turn(2, 3000), ...turn(3, 3000)];
  assert.deepEqual(compactionPlan(messages, 100_000), { start: 1, end: 6 }, "turn 1, from its snapshot");
  assert.equal(messages[6].content.startsWith("[User's current screen snapshot]"), true);
  assert.deepEqual(compactionPlan(messages, 100_000, { keep: 1 }), { start: 1, end: 11 });
  assert.deepEqual(
    compactionPlan(messages, 9_000),
    { start: 1, end: 11 },
    "the last two take more than half the budget: only the last is kept",
  );
  assert.equal(compactionPlan(messages, 100_000, { least: 50_000 }), null, "too little to be worth a request");
  assert.equal(compactionPlan(messages.slice(0, 6), 100_000), null, "one turn has nothing before it");

  const card = { call: call("w2", "set_key_concurrency"), result: '{"status":"awaiting_confirmation"}' };
  const held = [{ role: "system", content: "sys" }, ...turn(1, 3000), ...turn(2, 3000, [card]), ...turn(3, 3000)];
  assert.deepEqual(
    compactionPlan(held, 100_000, { keep: 1, open: new Set(["w2"]) }),
    { start: 1, end: 6 },
    "the undecided card's turn and all after it are kept",
  );
  const first = [{ role: "system", content: "sys" }, ...turn(1, 3000, [card]), ...turn(2, 3000)];
  assert.equal(compactionPlan(first, 100_000, { keep: 1, open: new Set(["w2"]) }), null);
});

test("the transcript a summary is written from names each tool call and cuts long results", () => {
  const text = transcriptOf(turn(1, 3000), 100_000);
  assert.match(text, /^\[Screen the user shared\] screen 1/);
  assert.match(text, /\[User\] question 1/);
  assert.match(text, /\[Assistant called query_usage\] \{\}/);
  assert.match(text, /\[Result of query_usage\] \{"rows":"r+ \[… \d+ more characters\]/);
  assert.ok(text.length < 3_000);
  const long = transcriptOf([...turn(1, 3000), ...turn(2, 3000), ...turn(3, 3000)], 800);
  assert.match(long, /^\[The start of the conversation is left out\]/);
  assert.match(long, /answer 3$/);
});

test("a turn that starts near the budget compacts the earlier turns into one summary first, keeping the last two turns whole", async () => {
  const { magpie, requests } = modelOf();
  const store = new AiStore();
  const each = Math.ceil((BUDGET * 0.85) / 3);
  const th = threadOf(store, [turn(1, each), turn(2, each), turn(3, each)]);
  assert.ok(historyTokens(th.messages) > BUDGET * 0.8);
  startAgentTurn({ magpie, ledger: ledgerOf([]), store, threadId: th.id, userText: "and now?", model: "m", bin: "" });
  await until(() => !th.running, "the turn ends");

  const summarising = requests.filter((r) => r.summarising);
  assert.equal(summarising.length, 1, "asked once");
  assert.equal(summarising[0].tools, false, "without tools");
  assert.match(summarising[0].messages[1].content, /question 1/);
  assert.match(summarising[0].messages[1].content, /Asked:[\s\S]*Found:[\s\S]*Decided or changed:[\s\S]*Open:/);
  assert.doesNotMatch(summarising[0].messages[1].content, /question 3/, "the kept turns are not summarised");

  const answer = requests.find((r) => !r.summarising);
  const sent = answer.messages;
  assert.equal(sent[0].role, "system", "the system prompt stays first");
  assert.match(sent[1].content, /^\[System notice\] The conversation before this point was compacted/);
  assert.ok(sent[1].content.endsWith(SUMMARY));
  assert.deepEqual(
    sent.filter((m) => m.role === "user" && !m.content.startsWith("[System notice]")).map((m) => m.content),
    ["question 3", "and now?"],
    "the last two turns, the new question among them, are whole",
  );
  assert.ok(
    sent.some((m) => m.role === "tool" && m.tool_call_id === "c3"),
    "the kept turn keeps its result",
  );
  assert.ok(paired(sent));
  assert.ok(historyTokens(sent) < BUDGET * 0.8);

  const notice = th.items.find((x) => x.role === "notice");
  assert.equal(notice.kind, "compacted");
  assert.equal(notice.summary, SUMMARY);
  assert.ok(notice.before > notice.after);
  assert.equal(th.items.at(-1).role, "assistant");
});

test("a turn whose steps fill its history compacts the earlier turns on its way, before the cut, keeping its own steps whole and paired", async () => {
  // Each step's reply is long: after the first, the history passes 80% of its budget.
  const long = "x".repeat(Math.ceil(BUDGET * 0.36 * 3.5));
  const steps = [
    { text: long, toolCalls: [call("s1")], finishReason: "tool_calls", model: "member-1" },
    { text: long, toolCalls: [call("s2")], finishReason: "tool_calls", model: "member-1" },
  ];
  const { magpie, requests } = modelOf({ steps });
  const store = new AiStore();
  const th = threadOf(store, [turn(1, Math.ceil(BUDGET * 0.25)), turn(2, Math.ceil(BUDGET * 0.2))]);
  startAgentTurn({ magpie, ledger: ledgerOf([]), store, threadId: th.id, userText: "dig", model: "m", bin: "" });
  await until(() => !th.running, "the turn ends");

  const at = requests.findIndex((r) => r.summarising);
  assert.equal(at, 1, "compacted after the turn's first step, before its second");
  assert.equal(requests.filter((r) => r.summarising).length, 1, "once on its way");
  assert.equal(requests[at].model, "m", "asked of the model picked, not of the one the first step's answer named");
  assert.match(requests[at].messages[1].content, /question 1[\s\S]*question 2/, "both earlier turns summarised");
  assert.doesNotMatch(requests[at].messages[1].content, /\[User\] dig/, "the running turn is not");
  const next = requests[at + 1].messages;
  assert.match(next[1].content, /^\[System notice\] The conversation before this point was compacted/);
  assert.deepEqual(
    next.filter((m) => m.role === "user").map((m) => m.content.slice(0, 20)),
    ["[System notice] The ", "dig"],
  );
  assert.ok(
    next.some((m) => m.role === "tool" && m.tool_call_id === "s1"),
    "the first step's result is kept",
  );
  assert.ok(paired(next));
  assert.equal(requests.at(-1).summarising, false);
  assert.ok(paired(th.messages));
  assert.equal(th.items.filter((x) => x.role === "notice").length, 1);
  assert.equal(th.items.at(-1).text, "Here it is.");
});

test("a compaction that fails leaves the history as it was and says so", async () => {
  const { magpie, requests } = modelOf({ fail: true });
  const store = new AiStore();
  const each = Math.ceil((BUDGET * 0.85) / 3);
  const th = threadOf(store, [turn(1, each), turn(2, each), turn(3, each)]);
  startAgentTurn({ magpie, ledger: ledgerOf([]), store, threadId: th.id, userText: "and now?", model: "m", bin: "" });
  await until(() => !th.running, "the turn ends");
  const answer = requests.find((r) => !r.summarising);
  assert.ok(
    answer.messages.some((m) => m.content === "question 1"),
    "nothing was replaced",
  );
  assert.ok(!answer.messages.some((m) => String(m.content).includes("was compacted")));
  const notice = th.items.find((x) => x.role === "notice");
  assert.deepEqual([notice.kind, notice.error], ["compact_failed", "upstream said no"]);
  assert.equal(th.error, "", "the turn itself goes on");
  assert.equal(th.items.at(-1).text, "Here it is.");
});

test("a summary that stops at its length limit is asked for once more, shorter, and never kept cut off", async () => {
  for (const [cuts, kept] of [
    [1, { kind: "compacted", summary: SUMMARY }],
    [2, { kind: "compact_failed", error: "The summary did not fit the length limit of one reply." }],
  ]) {
    const { magpie, requests } = modelOf({ cuts });
    const store = new AiStore();
    const th = threadOf(store, [turn(1, 400), turn(2, 400)]);
    compactNow({ magpie, ledger: ledgerOf([]), store, threadId: th.id, bin: "" });
    await until(() => !th.running, "the compaction ends");
    assert.equal(requests.length, 2);
    assert.match(requests[1].messages[1].content, /at most 600 words/);
    assert.partialDeepStrictEqual(th.items.at(-1), kept);
    assert.equal(
      th.messages.some((m) => m.content === "question 1"),
      kept.kind === "compact_failed",
    );
  }
});

test("with automatic compaction off, a history near its budget is not summarised", async () => {
  const { magpie, requests } = modelOf();
  const store = new AiStore();
  const each = Math.ceil((BUDGET * 0.85) / 3);
  const th = threadOf(store, [turn(1, each), turn(2, each), turn(3, each)]);
  startAgentTurn({
    magpie,
    ledger: ledgerOf([]),
    store,
    threadId: th.id,
    userText: "and now?",
    model: "m",
    bin: "",
    autoCompact: false,
  });
  await until(() => !th.running, "the turn ends");
  assert.equal(requests.filter((r) => r.summarising).length, 0);
  assert.ok(!th.items.some((x) => x.role === "notice"));
});

test("Compact now summarises all but the last turn, keeps an undecided card's turn with its result, and refuses while a reply runs or with one turn", async () => {
  const { magpie, requests } = modelOf();
  const store = new AiStore();
  const card = { call: call("w2", "set_key_concurrency"), result: '{"status":"awaiting_confirmation"}' };
  const th = threadOf(store, [turn(1, 500), turn(2, 500, [card]), turn(3, 500)]);
  th.actions.set("a1", { actionId: "a1", toolCallId: "w2", status: "pending", title: "Cap", steps: [] });
  const ctx = { magpie, ledger: ledgerOf([]), store, bin: "", threadId: th.id };

  const started = compactNow(ctx);
  assert.equal(started.thread, th);
  assert.equal(th.running, true);
  assert.deepEqual(compactNow(ctx), {
    error: "Wait for the reply to finish, or stop it, before compacting the conversation.",
  });
  await until(() => !th.running, "the compaction ends");
  assert.equal(requests.length, 1, "one request, for the summary only");
  assert.ok(requests[0].summarising);
  assert.match(requests[0].messages[1].content, /question 1/);
  assert.doesNotMatch(requests[0].messages[1].content, /question 2/);
  assert.deepEqual(
    th.messages.filter((m) => m.role === "user").map((m) => m.content.slice(0, 40)),
    ["[System notice] The conversation before ", "question 2", "question 3"],
  );
  assert.ok(
    th.messages.some((m) => m.role === "tool" && m.tool_call_id === "w2"),
    "the open card keeps its result",
  );
  assert.ok(paired(th.messages));
  assert.equal(th.items.at(-1).kind, "compacted");

  const single = threadOf(store, [turn(1, 500)]);
  assert.deepEqual(compactNow({ ...ctx, threadId: single.id }), {
    error: "Nothing to compact yet: the conversation holds only its last exchange.",
  });
  ensurePairedMessages(single.messages);
});

test("the service's compact operation starts it and answers the running thread, and refuses a thread with nothing to compact", async () => {
  const { magpie } = modelOf();
  const store = new AiStore();
  const ops = createOps({
    magpie,
    ledger: ledgerOf([]),
    source: "",
    aiModel: "",
    magpieBin: "",
    aiStore: store,
    configStore: null,
    onUrlChanged: null,
  });
  const th = threadOf(store, [turn(1, 500), turn(2, 500)]);
  const res = await ops.table.compact({ q: new URLSearchParams(`thread=${th.id}`) });
  assert.equal(res.status, 200);
  assert.equal(res.body.thread.running, true);
  await until(() => !th.running, "the compaction ends");
  assert.equal(th.items.at(-1).kind, "compacted");
  const again = await ops.table.compact({ q: new URLSearchParams(`thread=${th.id}`) });
  assert.equal(again.status, 409);
  assert.match(again.body.error, /Nothing to compact yet/);
});

test("the setting turns automatic compaction off, saved with the settings or as magpie's plugin option, and the service's turns follow it", async (t) => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-compact-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "config.json");
  const configStore = new ConfigStore({ file, defaults: {} });
  assert.equal(configStore.publicView().autoCompact, true, "on by default");
  configStore.save({ autoCompact: false });
  assert.equal(configStore.publicView().autoCompact, false);
  assert.equal(new ConfigStore({ file, defaults: {} }).effective().compact, "off", "kept in the settings file");
  assert.equal(new ConfigStore({ file: "", defaults: { compact: "off" } }).publicView().autoCompact, false);

  const { magpie, requests } = modelOf();
  const store = new AiStore();
  const ops = createOps({
    magpie,
    ledger: ledgerOf([]),
    source: "",
    aiModel: "",
    magpieBin: "",
    aiStore: store,
    configStore,
    onUrlChanged: null,
  });
  const each = Math.ceil((BUDGET * 0.85) / 3);
  const th = threadOf(store, [turn(1, each), turn(2, each), turn(3, each)]);
  await ops.table.ask({ q: new URLSearchParams(`thread=${th.id}&ask=more&am=m`) });
  await until(() => !th.running, "the turn ends");
  assert.equal(requests.filter((r) => r.summarising).length, 0, "the turn did not compact");
  configStore.save({ autoCompact: true });
  await ops.table.ask({ q: new URLSearchParams(`thread=${th.id}&ask=more again&am=m`) });
  await until(() => !th.running, "the turn ends");
  assert.equal(requests.filter((r) => r.summarising).length, 1, "on again, it does");
});

/**
 * A chat whose last turn left a card open that no turn waits for, being compacted on request: its card is canceled
 * while the summary is asked for, which `release` lets come in.
 */
async function decidedWhileCompacting() {
  let release;
  const held = new Promise((r) => {
    release = r;
  });
  const requests = [];
  const magpie = stubMagpie({
    models: async () => ["m"],
    modelEntries: async () => [MODEL],
    chatStream: async ({ messages }) => {
      const summarising = String(messages[0]?.content).startsWith("You summarise");
      requests.push({ messages: structuredClone(messages), summarising });
      if (summarising) {
        await held;
        return { text: SUMMARY, toolCalls: [], finishReason: "stop" };
      }
      return { text: "Understood: the cap stays as it was.", toolCalls: [], finishReason: "stop" };
    },
  });
  const store = new AiStore();
  const ops = createOps({
    magpie,
    ledger: ledgerOf([]),
    source: "",
    aiModel: "",
    magpieBin: "",
    aiStore: store,
    configStore: null,
    onUrlChanged: null,
  });
  const card = { call: call("w3", "set_key_concurrency"), result: '{"status":"awaiting_confirmation"}' };
  const th = threadOf(store, [turn(1, 500), turn(2, 500), turn(3, 500, [card])]);
  th.actions.set("a3", { actionId: "a3", toolCallId: "w3", status: "pending", title: "Cap team-alpha", steps: [] });

  const started = await ops.table.compact({ q: new URLSearchParams(`thread=${th.id}`) });
  assert.equal(started.status, 200);
  await until(() => requests.length === 1, "the summary is asked for");
  const decided = await ops.table.action({
    q: new URLSearchParams(),
    body: { thread: th.id, actionId: "a3", approve: "0" },
  });
  assert.equal(decided.status, 200);
  assert.equal(th.running, true, "the compaction still runs");
  return { th, requests, release };
}

test("a card decided while Compact now runs is answered once the compaction ends, as it is without one", async () => {
  const { th, requests, release } = await decidedWhileCompacting();
  release();
  await until(() => requests.length === 2 && !th.running, "the outcome is answered");
  const asked = requests[1].messages;
  assert.equal(requests[1].summarising, false);
  assert.match(asked.at(-1).content, /^\[System notice\] The user canceled the action: Cap team-alpha/);
  assert.match(asked[1].content, /^\[System notice\] The conversation before this point was compacted/);
  assert.equal(th.items.at(-1).text, "Understood: the cap stays as it was.");
});

test("Compact now stopped after a card was decided asks the model nothing more, and the history keeps the outcome", async () => {
  const { th, requests } = await decidedWhileCompacting();
  stopTurn(th);
  await new Promise((r) => setImmediate(r));
  assert.equal(th.running, false);
  assert.equal(requests.length, 1);
  assert.match(th.messages.at(-1).content, /The user canceled the action: Cap team-alpha/);
});

test("a transcript over its tokens keeps its newest part within them, counted as Chinese counts, a token a character", () => {
  // Written as code points: the source holds no Chinese text.
  const zh = (n) => "\u7528\u91cf".repeat(n / 2);
  const messages = Array.from({ length: 10 }, (_, i) => [
    { role: "user", content: `${i}: ${zh(1000)}` },
    { role: "assistant", content: `${i} ${zh(1000)}` },
  ]).flat();
  const text = transcriptOf(messages, 3_000);
  assert.ok(roughTokens(text) <= 3_000, `${roughTokens(text)} rough tokens`);
  assert.ok(roughTokens(text) > 2_500, "it uses the room it has");
  assert.match(text, /^\[The start of the conversation is left out\]/);
  assert.ok(text.endsWith(`[Assistant] 9 ${zh(1000)}`), "the newest message is whole");
  const one = transcriptOf([{ role: "user", content: zh(10_000) }], 1_000);
  assert.ok(roughTokens(one) <= 1_000, "one message over the limit keeps its end");
});

test("compacting again keeps the earlier summary whole in the transcript the new one is written from", () => {
  // As long as a summary of SUMMARY_TOKENS may be: past the 12,000 characters another message keeps.
  const earlier = `${"Found: key k-1 spent $12.30 on 2026-12-01. ".repeat(700)}Open: the cap.`;
  assert.ok(earlier.length > 28_000);
  const messages = [
    {
      role: "user",
      content: `[System notice] The conversation before this point was compacted to keep within the model's window. This summary takes its place.\n\n${earlier}`,
    },
    ...turn(4, 500),
  ];
  const text = transcriptOf(messages, 100_000);
  assert.ok(text.includes(earlier), "the earlier summary, every word of it");
  assert.doesNotMatch(text.split("[Screen the user shared]")[0], /more characters\]/);
});
