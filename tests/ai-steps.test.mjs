// How long a turn goes on: it calls tools for up to MAX_STEPS steps, until its history fills or while its steps differ,
// then answers once more without tools, saying it was cut off; and how a thread's history is kept within the model's window.
import assert from "node:assert/strict";
import { test } from "node:test";
import { HISTORY_TOKENS, historyTokens, SNAPSHOT_MARK } from "../src/server/ai/history.ts";
import { AiStore, startAgentTurn, trimMessages } from "../src/server/ai/index.ts";
import { MAX_STEPS, readsAsProgressNote, SAME_STEPS } from "../src/server/ai/turn.ts";
import { ledgerOf, stubMagpie } from "./fixtures.mjs";

const usageCall = (id, period = "today") => ({
  id,
  type: "function",
  function: { name: "query_usage", arguments: JSON.stringify({ period }) },
});

/**
 * A model that, while offered tools, always says a few words and calls one more, for the period `periodOf` gives the
 * request; without tools it answers.
 */
function eager(periodOf = (n) => `${n}h`) {
  const requests = [];
  const magpie = stubMagpie({
    models: async () => ["m"],
    chatStream: async ({ messages, tools }) => {
      requests.push({ messages: structuredClone(messages), tools: Boolean(tools?.length) });
      return tools?.length
        ? {
            text: "Checking one more thing.",
            toolCalls: [usageCall(`c${requests.length}`, periodOf(requests.length))],
          }
        : { text: "Here is what the results show.", toolCalls: [] };
    },
  });
  return { magpie, requests };
}

async function until(ok, what) {
  for (const end = Date.now() + 5000; !ok(); await new Promise((r) => setImmediate(r))) {
    assert.ok(Date.now() < end, `timed out waiting until ${what}`);
  }
}

const lastNotice = (messages) =>
  messages.filter((m) => m.role === "user" && String(m.content).startsWith("[System notice]")).at(-1)?.content || "";

test("a turn that still calls tools at its last step answers once more without tools, though that step said a few words", async () => {
  const { magpie, requests } = eager();
  const store = new AiStore();
  const th = startAgentTurn({ magpie, ledger: ledgerOf([]), store, userText: "dig in", model: "m", bin: "" });
  await until(() => !th.running, "the turn ends");
  assert.equal(requests.length, MAX_STEPS + 1, "every step with tools, then one without");
  assert.ok(requests.slice(0, MAX_STEPS).every((r) => r.tools));
  const last = requests.at(-1);
  assert.equal(last.tools, false);
  assert.match(lastNotice(last.messages), new RegExp(`used its ${MAX_STEPS} steps.*continue`));
  assert.equal(last.messages.filter((m) => m.role === "tool").length, MAX_STEPS, "every result reaches the answer");
  assert.equal(th.items.at(-1).role, "assistant");
  assert.equal(th.items.at(-1).text, "Here is what the results show.");
});

test("every request of a turn asks for the model picked, though the answers name the group's member that served them", async () => {
  const asked = [];
  const magpie = stubMagpie({
    models: async () => ["group/m"],
    chatStream: async ({ model, tools }) => {
      asked.push(model);
      return tools?.length
        ? { text: "", toolCalls: [usageCall(`c${asked.length}`, `${asked.length}h`)], model: "member-1" }
        : { text: "Here is what the results show.", toolCalls: [], model: "member-2" };
    },
  });
  const store = new AiStore();
  const th = startAgentTurn({ magpie, ledger: ledgerOf([]), store, userText: "dig in", model: "group/m", bin: "" });
  await until(() => !th.running, "the turn ends");
  assert.equal(asked.length, MAX_STEPS + 1, "every step, then the answer without tools");
  assert.deepEqual([...new Set(asked)], ["group/m"]);
  assert.equal(th.items.at(-1).model, "member-2", "the page names the model that answered");
});

test("a turn whose steps repeat the same call ends with an answer, and one whose calls differ goes on", async () => {
  const store = new AiStore();
  const ask = async (periodOf) => {
    const { magpie, requests } = eager((n) => periodOf(n, () => startAgentTurn({ ...ctx, threadId: th.id })));
    const ctx = { magpie, ledger: ledgerOf([]), store, userText: "dig in", model: "m", bin: "" };
    const th = startAgentTurn(ctx);
    await until(() => !th.running, "the turn ends");
    return requests;
  };
  const stuck = await ask(() => "today");
  assert.deepEqual(
    stuck.map((r) => r.tools),
    [...Array(SAME_STEPS).fill(true), false],
  );
  assert.match(lastNotice(stuck.at(-1).messages), new RegExp(`the same calls ${SAME_STEPS} steps in a row.*continue`));
  assert.equal((await ask((n) => (n % 2 ? "today" : "7d"))).length, MAX_STEPS + 1);
  const asked = await ask((n, askMore) => {
    if (n === SAME_STEPS - 1) askMore();
    return "today";
  });
  assert.equal(asked.length, 2 * SAME_STEPS, "a message from the user starts the count again");
});

test("a turn whose history fills stops calling tools at once and says so", async () => {
  const requests = [];
  // The first step's words alone take more than the history's room.
  const flood = "x ".repeat(Math.ceil(HISTORY_TOKENS * 4));
  const magpie = stubMagpie({
    models: async () => ["m"],
    chatStream: async ({ messages, tools }) => {
      requests.push({ messages, tools: Boolean(tools?.length) });
      return tools?.length
        ? { text: flood, toolCalls: [usageCall(`c${requests.length}`)] }
        : { text: "Here is what the results show.", toolCalls: [] };
    },
  });
  const store = new AiStore();
  const th = startAgentTurn({ magpie, ledger: ledgerOf([]), store, userText: "dig in", model: "m", bin: "" });
  await until(() => !th.running, "the turn ends");
  assert.equal(requests.length, 2, "one step with tools, then the answer without");
  assert.equal(requests[1].tools, false);
  assert.match(lastNotice(requests[1].messages), /filled the room/);
});

test("a history over its budget cuts the tool results of earlier turns first, then drops the earliest turns, never the last", () => {
  const turn = (n, result) => [
    { role: "user", content: `question ${n}` },
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id: `t${n}`, type: "function", function: { name: "q", arguments: "{}" } }],
    },
    { role: "tool", tool_call_id: `t${n}`, content: result },
    { role: "assistant", content: `answer ${n}` },
  ];
  const long = "y".repeat(35_000); // about 10K tokens each
  const history = [{ role: "system", content: "sys" }, ...turn(1, long), ...turn(2, long), ...turn(3, long)];

  const cut = trimMessages(history, 400, 15_000);
  assert.equal(cut.length, history.length, "cutting the earlier results is enough");
  assert.match(cut[3].content, /^\[An earlier result, cut from 35000 characters/);
  assert.match(cut[7].content, /^\[An earlier result, cut/);
  assert.equal(cut[11].content, long, "the last turn keeps its result whole");
  assert.equal(history[3].content, long, "the history passed in is left as it was");
  assert.deepEqual(
    trimMessages(cut, 400, 15_000).map((m) => m.content),
    cut.map((m) => m.content),
    "cut once only",
  );

  const dropped = trimMessages(history, 400, 9_000);
  assert.deepEqual(
    dropped.map((m) => m.role),
    ["system", "user", "assistant", "tool", "assistant"],
    "the earlier turns are dropped whole, the last kept",
  );
  assert.equal(dropped[1].content, "question 3");
  assert.ok(historyTokens(trimMessages(history)) < HISTORY_TOKENS);
  assert.equal(trimMessages(history), history, "a history within its budget is returned as it is");

  const notice = [
    ...turn(1, long),
    { role: "user", content: "[System notice] something" },
    { role: "assistant", content: "x" },
  ];
  assert.equal(trimMessages(notice, 400, 9_000)[0].content, "question 1", "a system notice starts no turn");
});

test("the screen a question was asked from stays with it when the turns before it are dropped", () => {
  const asked = (n) => [
    { role: "system", content: `${SNAPSHOT_MARK}\nscreen ${n}` },
    { role: "user", content: `what is this? ${n}` },
  ];
  const long = { role: "assistant", content: "w".repeat(35_000) };
  const history = [{ role: "system", content: "sys" }, ...asked(1), long, ...asked(2)];
  assert.deepEqual(trimMessages(history, 400, 2_000), [history[0], ...asked(2)]);
});

test("a long turn over the budget cuts its earlier steps' results, never its newest step's, and drops nothing", () => {
  const step = (n) => [
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id: `s${n}`, type: "function", function: { name: "q", arguments: "{}" } }],
    },
    { role: "tool", tool_call_id: `s${n}`, content: "z".repeat(35_000) },
  ];
  const history = [{ role: "user", content: "a long question" }, ...step(1), ...step(2), ...step(3), ...step(4)];
  const cut = trimMessages(history, 400, 15_000);
  assert.equal(cut.length, history.length, "nothing is dropped");
  assert.match(cut[2].content, /^\[An earlier result, cut/, "the first step's result is cut");
  assert.equal(cut[8].content, history[8].content, "the newest step's result is whole");
  assert.ok(historyTokens(cut) <= 15_000);
});

test("a history over its budget is cut down to a lower mark, so the next steps leave its start as it is; no turn is dropped for that", () => {
  const step = (n) => [
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id: `s${n}`, type: "function", function: { name: "q", arguments: "{}" } }],
    },
    { role: "tool", tool_call_id: `s${n}`, content: "z".repeat(35_000) },
  ];
  const long = [{ role: "user", content: "a long question" }, ...step(1), ...step(2), ...step(3), ...step(4)];
  const cut = trimMessages(long, 400, 35_000, 21_000);
  assert.ok(historyTokens(cut) <= 21_000);
  const next = [...cut, ...step(5)];
  assert.equal(trimMessages(next, 400, 35_000, 21_000), next, "one more step fits as it is");

  const turns = [{ role: "user", content: "first" }, ...step(1), { role: "user", content: "second" }, ...step(2)];
  const kept = trimMessages(turns, 400, 15_000, 5_000);
  assert.equal(kept.length, turns.length, "within the budget once results are cut, every turn stays");
});

test("a reply counts the tokens its requests read from the provider's prompt cache", async () => {
  let n = 0;
  const magpie = stubMagpie({
    models: async () => ["m"],
    chatStream: async () => {
      n++;
      return n === 1
        ? { text: "", toolCalls: [usageCall("c1")], usage: { prompt_tokens: 100, completion_tokens: 5 } }
        : {
            text: "Nothing was used today.",
            toolCalls: [],
            usage: { prompt_tokens: 300, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 90 } },
          };
    },
  });
  const store = new AiStore();
  const th = startAgentTurn({ magpie, ledger: ledgerOf([]), store, userText: "today?", model: "m", bin: "" });
  await until(() => !th.running, "the turn ends");
  assert.deepEqual(th.items.at(-1).usage, { prompt_tokens: 400, completion_tokens: 12, cached_tokens: 90 });
});

test("a turn that closes on what it is about to do is asked once to go on, and a short answer is not", async () => {
  const notes = [
    "体检的读数已经查完，总览看板也画出来了，现在在整理逐项检查结果和按优先级排序的问题清单。",
    "I've read every account. Now I'll put together the list of problems.",
  ];
  for (const note of notes) {
    assert.ok(readsAsProgressNote(note), note);
    const requests = [];
    const magpie = stubMagpie({
      models: async () => ["m"],
      chatStream: async ({ messages }) => {
        requests.push(structuredClone(messages));
        if (requests.length === 1) return { text: "", toolCalls: [usageCall("c1")] };
        if (requests.length === 2) return { text: note, toolCalls: [] };
        return { text: "1. Account a is over its cap.\n2. Key k has no limit.", toolCalls: [] };
      },
    });
    const th = startAgentTurn({
      magpie,
      ledger: ledgerOf([]),
      store: new AiStore(),
      userText: "checkup",
      model: "m",
      bin: "",
    });
    await until(() => !th.running, "the turn ends");
    assert.equal(requests.length, 3, "asked once more after the progress note");
    assert.match(lastNotice(requests[2]), /says what you are about to do/);
    assert.equal(th.items.at(-1).text, "1. Account a is over its cap.\n2. Key k has no limit.");
  }
  for (const answer of ["没有发现问题，所有账号都正常。", "Every account is fine; nothing needs you.", ""]) {
    assert.equal(readsAsProgressNote(answer), false, answer);
  }
  assert.equal(
    readsAsProgressNote(`${"Long answer. ".repeat(30)}Now I'll check more.`),
    false,
    "a long reply is an answer",
  );
});
