// How a thread's token figures follow the gateway's count: each counted request gives the ratio of its prompt tokens to
// the rough tokens of what it sent, which sizes the thread's history budget, when it compacts and the page's meter.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import {
  historyBudget,
  RATIO_MAX,
  RATIO_MIN,
  replyTokens,
  sizing,
  tokenRatio,
  toolTokens,
} from "../src/server/ai/context.ts";
import { HISTORY_CAP, HISTORY_TOKENS, historyTokens } from "../src/server/ai/history.ts";
import { AiStore, startAgentTurn } from "../src/server/ai/index.ts";
import { getToolSchemas } from "../src/server/tools/index.ts";
import { AI_COMPACT_AT } from "../src/shared/constants.ts";
import { ledgerOf, stubMagpie } from "./fixtures.mjs";

const MODEL = { id: "m", images: false, window: 200_000, maxOutput: 32_768, reasoning: false, levels: [] };
/** Rough tokens of the schemas a turn offers without the write tools. */
const TOOLS = toolTokens(getToolSchemas(false));

async function until(ok, what) {
  for (const end = Date.now() + 5000; !ok(); await new Promise((r) => setImmediate(r))) {
    assert.ok(Date.now() < end, `timed out waiting until ${what}`);
  }
}

/** A gateway that counts `ratio` tokens for each rough token a request sends, its history and tool schemas. */
function counting(ratio) {
  const requests = [];
  const magpie = stubMagpie({
    models: async () => ["m"],
    modelEntries: async () => [MODEL],
    chatStream: async ({ messages, tools }) => {
      const rough = historyTokens(messages) + toolTokens(tools);
      const summarising = String(messages[0]?.content).startsWith("You summarise");
      requests.push({ rough, summarising });
      return {
        text: summarising ? "1. Asked: costs." : "Done.",
        toolCalls: [],
        finishReason: "stop",
        usage: { prompt_tokens: Math.round(rough * ratio), completion_tokens: 5 },
      };
    },
  });
  return { magpie, requests };
}

/** A turn of about `tokens` rough tokens: a question, a tool call and its result, and an answer. */
const turn = (n, tokens) => [
  { role: "user", content: `question ${n}` },
  {
    role: "assistant",
    content: "",
    tool_calls: [{ id: `c${n}`, type: "function", function: { name: "query_usage", arguments: "{}" } }],
  },
  { role: "tool", tool_call_id: `c${n}`, content: "r".repeat(Math.round(tokens * 3.5)) },
  { role: "assistant", content: `answer ${n}` },
];

const ask = async (magpie, store, threadId, userText) => {
  const th = startAgentTurn({ magpie, ledger: ledgerOf([]), store, threadId, userText, model: "m", bin: "" });
  await until(() => !th.running, "the turn ends");
  return th;
};

test("a request's ratio of counted to rough tokens stays within its bounds, and is unknown without a count", () => {
  assert.equal(tokenRatio(39_000, 27_886).toFixed(2), "1.40");
  assert.equal(tokenRatio(100, 1_000), RATIO_MIN);
  assert.equal(tokenRatio(10_000, 1_000), RATIO_MAX);
  assert.equal(tokenRatio(0, 1_000), null);
  assert.equal(tokenRatio(undefined, 1_000), null);
  assert.equal(tokenRatio(1_000, 0), null);
});

test("a ratio of 1 sizes a request as before; a higher one keeps the tools, history and reply within the window as counted", () => {
  for (const model of [MODEL, undefined, { window: 60_000, maxOutput: 4_000 }]) {
    const budget = historyBudget(model, TOOLS);
    assert.deepEqual(sizing(model, TOOLS), { budget, counted: budget, maxTokens: replyTokens(model, TOOLS) });
  }
  const rough = sizing(MODEL, 24_000);
  assert.ok(
    (rough.budget + 24_000) * 1.4 + rough.maxTokens > MODEL.window,
    "by rough tokens, a full history counted at 1.4 would not fit the window",
  );
  const counted = sizing(MODEL, 24_000, 1.4);
  assert.ok(24_000 * 1.4 + counted.counted + counted.maxTokens <= MODEL.window * 0.85);
  assert.equal(counted.budget, Math.floor(counted.counted / 1.4));
  assert.equal(sizing(undefined, TOOLS, 1.5).counted, HISTORY_TOKENS, "an unlisted model's history keeps its 90K");
});

test("the meter's counted budget is the one the server keeps the history within, after the cap, so its mark is where it compacts", () => {
  const capped = sizing({ window: 1_000_000, maxOutput: 32_768 }, TOOLS, RATIO_MIN);
  assert.equal(capped.budget, HISTORY_CAP);
  assert.equal(capped.counted, Math.round(HISTORY_CAP * RATIO_MIN), "128K counted, not the 160K the window leaves");
  for (const ratio of [RATIO_MIN, 1, 1.4, RATIO_MAX])
    for (const model of [MODEL, { window: 1_000_000, maxOutput: 32_768 }, undefined]) {
      const { budget, counted } = sizing(model, TOOLS, ratio);
      assert.ok(
        Math.abs(counted * AI_COMPACT_AT - budget * AI_COMPACT_AT * ratio) <= 1,
        `${ratio}: ${counted} ${budget}`,
      );
    }
});

test("a thread keeps the ratio its gateway counted for each model, and the meter shows its history and budget as counted", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-calibrate-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "threads.json");
  const { magpie, requests } = counting(1.5);
  const store = new AiStore(50, file);
  const th = await ask(magpie, store, "", "how much today?");

  const ratio = th.fit.m.ratio;
  assert.ok(Math.abs(ratio - 1.5) < 0.001, `ratio ${ratio}`);
  assert.equal(requests.length, 1);
  const view = store.serialize(th);
  assert.equal(view.context, historyTokens(th.messages), "rough, for the page to scale by the model it names");
  assert.deepEqual(view.fit, { m: { ratio, budget: Math.round(sizing(MODEL, TOOLS, ratio).budget * ratio) } });
  assert.ok(view.fit.m.budget < historyBudget(MODEL, TOOLS), "the tool schemas take more of the window as counted");

  await store.flush();
  const loaded = new AiStore(50, file).get(th.id);
  assert.deepEqual(loaded.fit, th.fit, "saved and loaded with the thread");
});

/** The page's meter module, bundled as the page bundles it. */
async function meterModule() {
  const out = await esbuild.build({
    stdin: {
      contents: `export * from "./src/ui/aiMeter.ts";`,
      resolveDir: fileURLToPath(new URL("..", import.meta.url)),
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    platform: "neutral",
    write: false,
    logLevel: "silent",
  });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString("base64")}`);
}

test("the meter scales the chat's tokens by the ratio of the model the picker names, against that model's own budget", async () => {
  const { contextMeter } = await meterModule();
  const thread = {
    id: "t1",
    model: "a",
    context: 10_000,
    items: [],
    fit: { a: { ratio: 1.5, budget: 90_000 }, b: { ratio: 0.9, budget: 120_000 } },
  };
  const facts = { a: { budget: 110_000 }, b: { budget: 130_000 }, c: { budget: 50_000 } };
  assert.deepEqual(contextMeter(thread, "a", facts, true), {
    tokens: 15_000,
    budget: 90_000,
    auto: true,
    counted: true,
  });
  assert.deepEqual(
    contextMeter(thread, "b", facts, true),
    { tokens: 9_000, budget: 120_000, auto: true, counted: true },
    "a model switched to in the picker keeps its own ratio and budget",
  );
  assert.deepEqual(
    contextMeter(thread, "c", facts, false),
    { tokens: 10_000, budget: 50_000, auto: false, counted: false },
    "a model never counted in the chat is rough against its facts",
  );
  assert.equal(contextMeter({ ...thread, context: 0 }, "a", facts, true), null);
  assert.equal(contextMeter(null, "a", facts, true), null);
});

test("a ratio the gateway counted on one turn compacts at the next turn's start a history rough tokens leave under the trigger", async () => {
  const rough = sizing(MODEL, TOOLS).budget;
  const history = (store) => {
    const th = store.create({ model: "m" });
    const each = Math.round((rough * 0.7) / 3);
    th.messages.push({ role: "system", content: "You are the assistant." }, ...turn(1, each), ...turn(2, each));
    th.messages.push(...turn(3, each));
    th.items.push({ role: "user", text: "question 1", at: "" });
    return th;
  };
  for (const [ratio, compacts] of [
    [1.5, true],
    [1, false],
  ]) {
    const { magpie, requests } = counting(ratio);
    const store = new AiStore();
    const th = history(store);
    assert.ok(historyTokens(th.messages) < rough * 0.8);
    await ask(magpie, store, th.id, "and now?");
    assert.equal(requests.filter((r) => r.summarising).length, 0, "the first turn knows no ratio when it starts");
    await ask(magpie, store, th.id, "and then?");
    assert.equal(
      requests.filter((r) => r.summarising).length,
      compacts ? 1 : 0,
      `counted at ${ratio}, the second turn ${compacts ? "compacts" : "does not"}`,
    );
    if (compacts) assert.ok(requests.at(-1).rough < requests.at(-3).rough, "the answer goes on the compacted history");
  }
});
