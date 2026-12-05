// What the assistant knows of the model it runs on, from magpie's /v1/models: its window, reply limit and reasoning
// efforts, as the AI's model picker shows them; and the history a request carries, sized to that window.
import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { historyBudget, offeredToolTokens, replyTokens, toolTokens } from "../src/server/ai/context.ts";
import { AiStore, startAgentTurn, stopTurn } from "../src/server/ai/index.ts";
import { HISTORY_CAP, HISTORY_TOKENS, historyTokens } from "../src/server/ai/store.ts";
import { Magpie } from "../src/server/magpie.ts";
import { createOps } from "../src/server/ops.ts";
import { getToolSchemas } from "../src/server/tools/index.ts";
import { fmtTokens } from "../src/shared/format.ts";
import { ledgerOf, stubMagpie } from "./fixtures.mjs";

async function until(ok, what) {
  for (const end = Date.now() + 5000; !ok(); await new Promise((r) => setImmediate(r))) {
    assert.ok(Date.now() < end, `timed out waiting until ${what}`);
  }
}

/** Model entries as Magpie.modelEntries gives them. */
const entry = (id, window, maxOutput = 0, levels = []) => ({
  id,
  images: false,
  window,
  maxOutput,
  reasoning: levels.length > 0,
  levels,
});

/** A /v1/models answer as magpie's gateway writes it (modelObject, toolsTold), and models listed otherwise. */
const V1_MODELS = {
  object: "list",
  data: [
    {
      id: "claude-opus-5-5",
      object: "model",
      type: "model",
      owned_by: "claude",
      display_name: "Claude Opus 5.5",
      reasoning: true,
      supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }, { effort: "max" }],
      reasoning_levels: ["low", "medium", "high", "max"],
      context_window: 1_000_000,
      context_length: 1_000_000,
      max_input_tokens: 1_000_000,
      max_output_tokens: 128_000,
      modalities: { input: ["text", "image"], output: ["text"] },
      tool_call: true,
      supported_parameters: ["tools", "tool_choice", "reasoning"],
    },
    {
      id: "deepseek-v4",
      object: "model",
      reasoning: false,
      supported_reasoning_levels: [],
      reasoning_levels: [],
      context_length: 128_000,
      tool_call: true,
    },
    // An older magpie, or another gateway: only the objects of the levels, and the window as Anthropic's list names it.
    { id: "relay/gpt-6", max_input_tokens: 272_000, supported_reasoning_levels: [{ effort: "high" }, "xhigh"] },
    { id: "bare" },
    { object: "model" },
  ],
};

const magpieOf = (body = V1_MODELS) =>
  new Magpie({
    get: async (url) =>
      new URL(url).pathname === "/v1/models"
        ? { status: 200, text: JSON.stringify(body) }
        : { status: 404, text: JSON.stringify({ error: "not here" }) },
  });

test("the model list keeps each model's window, reply limit and reasoning levels, as magpie's /v1/models names them", async () => {
  const entries = await magpieOf().modelEntries();
  assert.deepEqual(
    entries.map(({ id, window, maxOutput, reasoning, levels }) => ({ id, window, maxOutput, reasoning, levels })),
    [
      {
        id: "claude-opus-5-5",
        window: 1_000_000,
        maxOutput: 128_000,
        reasoning: true,
        levels: ["low", "medium", "high", "max"],
      },
      { id: "deepseek-v4", window: 128_000, maxOutput: 0, reasoning: false, levels: [] },
      { id: "relay/gpt-6", window: 272_000, maxOutput: 0, reasoning: true, levels: ["high", "xhigh"] },
      { id: "bare", window: 0, maxOutput: 0, reasoning: false, levels: [] },
    ],
  );
  assert.deepEqual(
    entries.map((m) => m.images),
    [true, false, false, false],
    "whether a model reads images is kept as before",
  );
});

test("the page's AI meta and the AI view tell each model's window and reasoning", async () => {
  const magpie = magpieOf();
  const ops = createOps({
    magpie,
    ledger: ledgerOf([]),
    source: "",
    aiModel: "",
    magpieBin: "",
    aiStore: new AiStore(20),
    configStore: null,
    onUrlChanged: null,
  });
  const page = (await ops.table.view({ q: new URLSearchParams("view=ai") })).body;
  const want = {
    window: 1_000_000,
    maxOutput: 128_000,
    reasoning: true,
    levels: ["low", "medium", "high", "max"],
    budget: HISTORY_CAP,
  };
  assert.deepEqual(page.aiMeta.facts["claude-opus-5-5"], want);
  assert.deepEqual(page.data.facts["claude-opus-5-5"], want);
  // This connection cannot write: its turns offer the read tools only, whose schemas the budget leaves room for.
  const tools = offeredToolTokens(false);
  assert.ok(tools < offeredToolTokens(true));
  assert.deepEqual(page.aiMeta.facts["deepseek-v4"], {
    window: 128_000,
    maxOutput: 0,
    reasoning: false,
    levels: [],
    budget: historyBudget({ window: 128_000, maxOutput: 0 }, tools),
  });
  assert.equal(page.aiMeta.facts.bare.budget, HISTORY_TOKENS, "a model without a window gets 90K");
});

test("a window is written as models' windows are named", () => {
  assert.equal(fmtTokens(1_000_000), "1M");
  assert.equal(fmtTokens(1_048_576), "1M");
  assert.equal(fmtTokens(1_050_000), "1.05M");
  assert.equal(fmtTokens(200_000), "200K");
  assert.equal(fmtTokens(131_072), "128K");
  assert.equal(fmtTokens(128_000), "128K");
  assert.equal(fmtTokens(32_768), "32K");
  assert.equal(fmtTokens(900), "900");
  assert.equal(fmtTokens(0), "0");
});

test("the history's budget is a share of the model's window less the tools and the reply, capped, and 90K when the window is unknown", () => {
  const tools = toolTokens(getToolSchemas(true));
  assert.ok(tools > 5_000, "the tool schemas are measured, not ignored");
  assert.equal(historyBudget(undefined, tools), HISTORY_TOKENS);
  assert.equal(historyBudget({ window: 0, maxOutput: 64_000 }, tools), HISTORY_TOKENS);
  assert.equal(historyBudget({ window: 1_000_000, maxOutput: 128_000 }, tools), HISTORY_CAP, "a 1M window is capped");
  assert.equal(HISTORY_CAP, 160_000);
  assert.equal(
    historyBudget({ window: 200_000, maxOutput: 64_000 }, 20_000),
    170_000 - 20_000 - 32_768,
    "200K: 85% of it, less the tools and a reply of 32K",
  );
  assert.equal(historyBudget({ window: 128_000, maxOutput: 16_000 }, 20_000), 108_800 - 20_000 - 16_000);
  assert.equal(historyBudget({ window: 16_000, maxOutput: 0 }, 20_000), 8_000, "a tiny window leaves the least");
  const small = historyBudget({ window: 128_000, maxOutput: 16_000 }, tools);
  const large = historyBudget({ window: 272_000, maxOutput: 128_000 }, tools);
  assert.ok(small < HISTORY_TOKENS && large > HISTORY_TOKENS, "sized to the window, not fixed");

  assert.equal(replyTokens(undefined), 8_192, "a model without a listed limit");
  assert.equal(replyTokens({ window: 1_000_000, maxOutput: 128_000 }), 32_768, "bounded at 32K");
  assert.equal(replyTokens({ window: 200_000, maxOutput: 16_000 }), 16_000, "the model's own when lower");
  assert.equal(replyTokens({ window: 16_000, maxOutput: 16_000 }), 4_000, "a quarter of a small window at most");
});

/** A thread with earlier turns of about `tokens` rough tokens, and a model that answers at once. */
function historyOf(tokens, entries) {
  const requests = [];
  const magpie = stubMagpie({
    models: async () => entries.map((m) => m.id),
    modelEntries: async () => entries,
    chatStream: async ({ messages }) => {
      requests.push(messages);
      return { text: "ok", toolCalls: [] };
    },
  });
  const store = new AiStore();
  const th = store.create({ model: entries[0]?.id || "m" });
  th.messages.push({ role: "system", content: "sys" });
  const turns = Math.ceil(tokens / 10_000);
  for (let i = 0; i < turns; i++) {
    th.messages.push(
      { role: "user", content: `question ${i}` },
      { role: "assistant", content: `answer ${i} ${"w ".repeat(17_500)}` },
    );
  }
  th.items.push({ role: "user", text: "question 0", at: "" });
  return { magpie, store, th, requests };
}

test("a turn on a model with a large window sends a history over 90K whole, and one on an unlisted model cuts it to 90K", async () => {
  for (const [entries, whole] of [
    [[entry("big", 1_000_000, 128_000)], true],
    [[], false],
  ]) {
    const { magpie, store, th, requests } = historyOf(120_000, entries);
    assert.ok(historyTokens(th.messages) > 110_000);
    startAgentTurn({
      magpie,
      ledger: ledgerOf([]),
      store,
      threadId: th.id,
      userText: "go on",
      model: entries[0]?.id || "m",
      bin: "",
    });
    await until(() => !th.running, "the turn ends");
    const sent = requests[0];
    assert.equal(
      sent.some((m) => m.content === "question 0"),
      whole,
      whole ? "the first turn is kept" : "the first turn is dropped",
    );
    assert.ok(historyTokens(sent) <= (whole ? HISTORY_CAP : HISTORY_TOKENS));
  }
});

test("a thread is saved and loaded within the largest budget, not cut to 90K for a model with a large window", async (t) => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-context-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "threads.json");
  const store = new AiStore(20, file);
  const { th } = historyOf(120_000, []);
  store.threads.set(th.id, th);
  store.save(true);
  await store.flush();
  const again = new AiStore(20, file);
  await again.swept;
  assert.equal(again.get(th.id).messages.length, th.messages.length, "every turn is kept");
});

/**
 * A magpie gateway on a local port: /v1/models lists `models`, and each chat completion streams the next of `replies`
 * (the last again once they run out), each a text and a finish reason. `chats` holds the requests' bodies.
 */
async function gateway(t, models, replies) {
  const chats = [];
  const srv = http.createServer((req, res) => {
    const url = new URL(req.url, "http://gateway");
    if (url.pathname === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: models }));
      return;
    }
    if (url.pathname !== "/v1/chat/completions") {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end('{"error":{"message":"not found"}}');
      return;
    }
    let raw = "";
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      const body = JSON.parse(raw);
      chats.push(body);
      const reply = replies[chats.length - 1] ?? replies.at(-1);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const send = (choice) => res.write(`data: ${JSON.stringify({ model: body.model, choices: [choice] })}\n\n`);
      send({ delta: { content: reply.text } });
      send({ delta: {}, finish_reason: reply.finish });
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => srv.close(r)));
  return { magpie: new Magpie({ localAddr: `127.0.0.1:${srv.address().port}` }), chats };
}

const LISTED = [
  { id: "big", context_window: 1_000_000, max_output_tokens: 128_000 },
  { id: "small", context_length: 128_000, max_output_tokens: 16_000 },
  { id: "bare" },
];

/** Runs one turn of a new thread on `model` and waits until it ends. */
async function turnOn(magpie, model, userText = "hello") {
  const store = new AiStore();
  const th = startAgentTurn({ magpie, ledger: ledgerOf([]), store, userText, model, bin: "" });
  await until(() => !th.running, "the turn ends");
  return th;
}

test("a request asks for the model's own reply limit up to 32K, and 8K for a model whose limit is not listed, not 4096", async (t) => {
  const { magpie, chats } = await gateway(t, LISTED, [{ text: "Fine.", finish: "stop" }]);
  for (const model of ["big", "small", "bare"]) await turnOn(magpie, model);
  assert.deepEqual(
    chats.map((c) => [c.model, c.max_tokens]),
    [
      ["big", 32_768],
      ["small", 16_000],
      ["bare", 8_192],
    ],
  );
});

test("a reply that stops at its length limit is asked once to go on, and the page shows the two parts as one reply", async (t) => {
  const { magpie, chats } = await gateway(t, LISTED, [
    { text: "The first half, ", finish: "length" },
    { text: "and the rest.", finish: "stop" },
  ]);
  const th = await turnOn(magpie, "small");
  assert.equal(chats.length, 2);
  const asked = chats[1].messages.slice(-2);
  assert.deepEqual(asked[0], { role: "assistant", content: "The first half, " });
  assert.equal(asked[1].role, "user");
  assert.match(asked[1].content, /^\[System notice\] Your reply stopped at the length limit/);
  const shown = th.items.filter((x) => x.role !== "user");
  assert.deepEqual(
    shown.map((x) => [x.role, x.text]),
    [["assistant", "The first half, and the rest."]],
    "one reply, and no line saying it was cut",
  );
});

test("a reply still cut after it went on once says plainly that it was cut", async (t) => {
  const { magpie, chats } = await gateway(t, LISTED, [{ text: "More and more ", finish: "length" }]);
  const th = await turnOn(magpie, "big");
  assert.equal(chats.length, 2, "asked to go on once only");
  assert.deepEqual(
    th.items.filter((x) => x.role !== "user").map((x) => [x.role, x.text ?? x.kind]),
    [
      ["assistant", "More and more More and more "],
      ["notice", "cut"],
    ],
  );
  assert.equal(th.messages.at(-1).role, "assistant", "the history ends on the reply");
});

test("a reply that went on past its length limit is judged whole: a long answer whose second part closes on what comes next is not asked to go on again", async () => {
  const requests = [];
  const replies = [
    { text: "", toolCalls: [{ id: "c1", type: "function", function: { name: "query_usage", arguments: "{}" } }] },
    { text: `${"Key k-1 spent the most. ".repeat(20)}And `, toolCalls: [], finishReason: "length" },
    { text: "the rest. Now I'll check the other keys.", toolCalls: [], finishReason: "stop" },
    { text: "Asked again.", toolCalls: [], finishReason: "stop" },
  ];
  const magpie = stubMagpie({
    models: async () => ["m"],
    chatStream: async ({ messages }) => {
      requests.push(messages);
      return replies[requests.length - 1];
    },
  });
  const th = startAgentTurn({
    magpie,
    ledger: ledgerOf([]),
    store: new AiStore(),
    userText: "who spent most?",
    model: "m",
    bin: "",
  });
  await until(() => !th.running, "the turn ends");
  assert.equal(requests.length, 3, "the tool step, the reply and its continuation; no nudge");
  assert.ok(th.items.at(-1).text.endsWith("And the rest. Now I'll check the other keys."));
});

test("a message asks for the reasoning effort picked, as magpie takes it on a chat request, and the thread keeps it; the model's default sends none", async (t) => {
  const models = [
    {
      id: "thinker",
      context_window: 200_000,
      max_output_tokens: 64_000,
      reasoning: true,
      reasoning_levels: ["low", "high"],
    },
    { id: "plain", context_window: 200_000 },
  ];
  const { magpie, chats } = await gateway(t, models, [{ text: "Fine.", finish: "stop" }]);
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
  const ask = async (query) => {
    const res = await ops.table.ask({ q: new URLSearchParams(query) });
    await until(() => !res.follow.running, "the turn ends");
    return res.follow;
  };
  const th = await ask("ask=one&am=thinker&ae=high");
  assert.equal(th.effort, "high");
  await ask(`thread=${th.id}&ask=two&am=thinker`);
  await ask(`thread=${th.id}&ask=three&am=thinker&ae=default`);
  assert.equal(th.effort, "");
  await ask(`thread=${th.id}&ask=four&am=thinker&ae=low`);
  await ask(`thread=${th.id}&ask=five&am=plain`);
  assert.deepEqual(
    chats.map((c) => [c.messages.at(-1).content, c.reasoning_effort]),
    [
      ["one", "high"],
      ["two", "high"],
      ["three", undefined],
      ["four", "low"],
      ["five", undefined],
    ],
    "kept by the thread without a new pick; the default, or a model without that level, sends none",
  );
  assert.equal(store.serialize(th).effort, "low", "the page is told the thread's effort");
});

test("a thread's effort is saved and loaded with it", async (t) => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-effort-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "threads.json");
  const store = new AiStore(20, file);
  const th = store.create({ model: "thinker" });
  th.effort = "high";
  th.items.push({ role: "user", text: "q", at: "" });
  store.save(true);
  await store.flush();
  const again = new AiStore(20, file);
  await again.swept;
  assert.equal(again.get(th.id).effort, "high");
});

test("a thread as the page is sent it counts its history's rough tokens, for the composer's meter", () => {
  const store = new AiStore();
  const th = store.create({ model: "m" });
  assert.equal(store.serialize(th).context, 0);
  th.messages.push({ role: "system", content: "s".repeat(350) }, { role: "user", content: "q".repeat(35) });
  assert.equal(store.serialize(th).context, historyTokens(th.messages));
  assert.equal(store.serialize(th).context, 4 + 100 + 4 + 10);
});

test("a small window's reply limit leaves room for the tool schemas and the least history; a large window's is as before", () => {
  const tools = 24_000;
  assert.equal(replyTokens({ window: 32_000, maxOutput: 8_192 }, tools), 1_024, "32K: the least reply, not 8K");
  assert.equal(replyTokens({ window: 64_000, maxOutput: 8_192 }, tools), 8_192, "64K: room for its own");
  assert.equal(replyTokens({ window: 48_000, maxOutput: 16_000 }, tools), 48_000 * 0.85 - tools - 8_000);
  const listed = offeredToolTokens(true);
  for (const [window, maxOutput] of [
    [1_000_000, 128_000],
    [200_000, 64_000],
    [272_000, 128_000],
  ]) {
    assert.equal(replyTokens({ window, maxOutput }, listed), 32_768, `${window}: unchanged`);
    const share = Math.min(HISTORY_CAP, window * 0.85 - listed - 32_768);
    assert.equal(historyBudget({ window, maxOutput }, listed), share, `${window}: budget unchanged`);
  }
});

/** A model whose first reply stops at its length limit, and whose continuation `then` answers. */
function cutThen(then) {
  const requests = [];
  const magpie = stubMagpie({
    models: async () => ["m"],
    chatStream: async (opts) => {
      requests.push(structuredClone(opts.messages));
      return requests.length === 1 ? { text: "First part, ", toolCalls: [], finishReason: "length" } : then(opts);
    },
  });
  return { magpie, requests };
}

test("a continuation that fails shows the first part with the line saying it was cut, and the history ends on that part", async () => {
  const { magpie, requests } = cutThen(async () => {
    throw new Error("upstream reset");
  });
  const th = startAgentTurn({
    magpie,
    ledger: ledgerOf([]),
    store: new AiStore(),
    userText: "long one",
    model: "m",
    bin: "",
  });
  await until(() => !th.running, "the turn ends");
  assert.equal(requests.length, 2);
  assert.deepEqual(
    th.items.filter((x) => x.role !== "user").map((x) => [x.role, x.text ?? x.kind]),
    [
      ["assistant", "First part, "],
      ["notice", "cut"],
    ],
  );
  assert.deepEqual(th.messages.at(-1), { role: "assistant", content: "First part, " });
  assert.ok(!th.messages.some((m) => String(m.content).includes("stopped at the length limit")), "no notice left");
  assert.equal(th.error, "");
});

test("a stop during a continuation leaves the first part shown and no notice asking to go on at the history's end", async () => {
  let asked = false;
  const { magpie } = cutThen(
    ({ signal }) =>
      new Promise((_, reject) => {
        asked = true;
        signal.addEventListener("abort", () => reject(new Error("Stopped")), { once: true });
      }),
  );
  const th = startAgentTurn({
    magpie,
    ledger: ledgerOf([]),
    store: new AiStore(),
    userText: "long one",
    model: "m",
    bin: "",
  });
  await until(() => asked, "the continuation is asked for");
  stopTurn(th);
  await until(() => !th.running, "the turn ends");
  assert.deepEqual(th.messages.at(-1), { role: "assistant", content: "First part, " });
  assert.ok(!th.messages.some((m) => String(m.content).includes("stopped at the length limit")));
  assert.deepEqual(
    th.items.filter((x) => x.role !== "user").map((x) => [x.role, x.text ?? x.kind]),
    [["assistant", "First part, "]],
    "a stop says nothing more",
  );
});
