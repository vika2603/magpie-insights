// Asks a real model the questions of questions.mjs, each in a thread of its own: the system prompt, the tools and the
// turn's loop are the assistant's, the magpie is made up (world.mjs), and no card is ever confirmed. One answer cannot
// tell a worse prompt from chance, so each question is asked several times. The requests go through the magpie on this
// computer and are billed as any other.
//
//   pnpm run eval <model> [question,...] [--runs=3]
//
// Prints how often each answer was right, beside the model's last eval, and keeps the answers in RESULTS.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { AiStore, startAgentTurn, stopTurn, waitsForUser } from "../../src/server/ai/index.ts";
import { withLang } from "../../src/server/lang.ts";
import { BUN, NO_BUN } from "../bun.mjs";
import { questionsOf } from "./questions.mjs";
import { openWorld } from "./world.mjs";

const RESULTS = fileURLToPath(new URL("../../node_modules/.cache/insights-eval/", import.meta.url));
/** Threads asked at once. */
const AT_ONCE = 3;
const QUESTION_MS = 240_000;

if (!process.versions.bun) {
  if (!BUN) throw new Error(NO_BUN);
  process.exit(spawnSync(BUN, process.argv.slice(1), { stdio: "inherit" }).status ?? 1);
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { runs: { type: "string", default: "3" } },
});
const [model, only = ""] = positionals;
const runs = Number(values.runs);
if (!model || !(runs >= 1)) {
  console.error("Usage: pnpm run eval <model> [question,...] [--runs=3]");
  process.exit(2);
}

const world = await openWorld();
const store = new AiStore(1000);

/** Waits until the thread's turn ends or waits for a decision on its cards; false once `deadline` passed. */
async function settled(th, deadline) {
  while (th.running && (th.held.length || !waitsForUser(th))) {
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
  return true;
}

/** What a thread says from item `from` on: its replies, and the figures of its charts. */
const said = (th, from) =>
  th.items
    .slice(from)
    .filter((x) => x.role === "assistant" || x.role === "visual")
    .map((x) => x.text ?? JSON.stringify(x))
    .join("\n");

/** All of an eval's requests are one session in the usage of the magpie that serves its model. */
const SESSION = `insights-eval-${Date.now().toString(36)}`;

const errorOf = (result) => (/^\{"error":/.test(result ?? "") ? JSON.parse(result).error : "");

/** Asks one question and judges what came of it. */
async function ask(question) {
  const used = { steps: 0, prompt: 0, cached: 0, output: 0 };
  const magpie = {
    ...world.magpie,
    chatStream: async (request) => {
      const reply = await world.magpie.chatStream({ ...request, session: SESSION });
      used.steps++;
      used.prompt += reply.usage?.prompt_tokens ?? 0;
      used.cached += reply.usage?.prompt_tokens_details?.cached_tokens ?? 0;
      used.output += reply.usage?.completion_tokens ?? 0;
      return reply;
    },
  };
  const { ledger, bin, sessions } = world;
  const th = store.create({ model });
  const texts = [];
  const start = Date.now();
  let inTime = true;
  for (const { say, lang = "en", remote = false, canWrite = false, webTools = false } of question.turns) {
    const from = th.items.length;
    const ctx = { magpie: { ...magpie, remote }, ledger, bin, sessions, store, canWrite, webTools };
    withLang(lang, () => startAgentTurn({ ...ctx, threadId: th.id, userText: say }));
    inTime &&= await settled(th, start + QUESTION_MS);
    texts.push(said(th, from));
  }
  const results = new Map(th.messages.filter((m) => m.role === "tool").map((m) => [m.tool_call_id, m.content]));
  const seen = {
    texts,
    text: texts.at(-1),
    calls: th.messages
      .flatMap((m) => m.tool_calls ?? [])
      .map((c) => ({ name: c.function.name, args: c.function.arguments, error: errorOf(results.get(c.id)) })),
    dashboards: th.items.filter((x) => x.role === "dashboard"),
    cards: [...th.actions.values()].map((a) => ({
      tool: a.tool,
      command: a.commandPreview,
      status: a.status,
      blocked: a.change?.blocked,
    })),
  };
  const checks = { ...question.check(seen), ended: inTime && !th.error };
  if (th.running) stopTurn(th);
  const wrong = Object.keys(checks).filter((name) => !checks[name]);
  return {
    id: question.id,
    right: !wrong.length,
    wrong,
    seconds: (Date.now() - start) / 1000,
    ...used,
    ...seen,
    error: th.error,
  };
}

const mean = (list, of) => list.reduce((n, x) => n + of(x), 0) / list.length;
const right = (list) => `${list.filter((r) => r.right).length}/${list.length}`;

/** One line on the answers to a question, beside those of the last eval, and one on each that was wrong. */
function report({ id, expect }, answers, last) {
  const prompt = mean(answers, (r) => r.prompt);
  const cached = prompt ? Math.round((100 * mean(answers, (r) => r.cached)) / prompt) : 0;
  const was = last?.length ? `was ${right(last)}` : "";
  console.log(
    `${id.padEnd(24)} ${right(answers)}  ${was.padEnd(8)} ${mean(answers, (r) => r.seconds)
      .toFixed(1)
      .padStart(
        5,
      )} s  ${mean(answers, (r) => r.steps).toFixed(1)} steps  ${Math.round(prompt / 1000)}K tokens, ${cached}% cached`,
  );
  for (const r of answers.filter((x) => !x.right))
    console.log(
      `    wrong: ${r.wrong.join(", ")}; expected ${expect}\n    calls: ${r.calls.map((c) => c.name + (c.error ? ` (${c.error.slice(0, 120)})` : "")).join(", ") || "none"}\n    cards: ${r.cards.map((c) => `${c.command} (${c.status})`).join(", ") || "none"}\n    said: ${(r.error || r.text).replace(/\s+/g, " ").slice(0, 300)}`,
    );
}

const wanted = only.split(",").filter(Boolean);
const questions = (await questionsOf(world)).filter((q) => !wanted.length || wanted.includes(q.id));
const file = path.join(RESULTS, `${model.replace(/[^\w.-]+/g, "_")}.json`);
const last = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [];
const queue = Array.from({ length: runs }, () => questions).flat();
const answers = [];
await Promise.all(
  Array.from({ length: AT_ONCE }, async () => {
    for (let q = queue.shift(); q; q = queue.shift()) answers.push(await ask(q));
  }),
);
for (const q of questions)
  report(
    q,
    answers.filter((r) => r.id === q.id),
    last.filter((r) => r.id === q.id),
  );
console.log(`${model}: ${right(answers)} right`);
fs.mkdirSync(RESULTS, { recursive: true });
fs.writeFileSync(
  file,
  JSON.stringify([...last.filter((r) => !questions.some((q) => q.id === r.id)), ...answers], null, 1),
);
world.close();
process.exit(0);
