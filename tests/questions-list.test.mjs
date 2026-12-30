// The questions list of the requests view: what was asked in any session, read from the agents' own files, by what the
// requests made for it in the range came to; and the same as the assistant's tool and its snapshot of the page have it.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { AiStore } from "../src/server/ai/index.ts";
import { ConfigStore } from "../src/server/config.ts";
import { withLang } from "../src/server/lang.ts";
import { createOps } from "../src/server/ops.ts";
import { createMagpieSessions } from "../src/server/sessions/magpie.ts";
import { createSessionReader } from "../src/server/sessions.ts";
import { executeReadTool } from "../src/server/tools/index.ts";
import { buildViewportContext } from "../src/shared/viewport.ts";
import { atNoon, HOUR, ledgerOf, req, stubMagpie } from "./fixtures.mjs";
import { writeFakeMagpie } from "./session-fixture.ts";

const MIN = 60_000;
const iso = (ms) => new Date(ms).toISOString();

/** A Claude Code session's file: at each time a message of the user's, and an answer. */
const fileOf = (asked) =>
  asked
    .flatMap(([time, content]) => [
      { type: "user", message: { role: "user", content }, timestamp: iso(time) },
      { type: "assistant", message: { role: "assistant", content: "Done" }, timestamp: iso(time + 1000) },
    ])
    .map((x) => `${JSON.stringify(x)}\n`)
    .join("");

/** Two sessions with questions, one of an agent whose files are not known, and a request without a session. */
function setup(t, { remote = false } = {}) {
  const now = Date.now();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insights-questions-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = {
    boats: [
      [now - 30 * HOUR, "Paint the harbour\nin blue"],
      [now - 3 * HOUR, "Mend the net"],
      [now - 2 * HOUR, "Never mind the net"],
    ],
    shells: [[now - 5 * HOUR, "Sort the shells"]],
  };
  for (const [id, asked] of Object.entries(files)) fs.writeFileSync(path.join(dir, `${id}.jsonl`), fileOf(asked));
  const session = (id, title, cwd) => ({
    title,
    cwd,
    last: now - HOUR,
    path: path.join(dir, `${id}.jsonl`),
    parts: [],
  });
  const { bin } = writeFakeMagpie(dir, {
    "claude:boats": session("boats", "Harbour picture", "/home/ada/work/boats"),
    "claude:shells": session("shells", "", "/home/ada/beach"),
    "gemini:other": session("other", "Another agent's", "/home/ada/beach"),
  });
  const at = (time, id, cost, more = {}) =>
    req(time, { agent: "claude", session: id, model: "m1", cost, ms: 30_000, in: 1000, ...more });
  const rows = [
    // Of the question asked yesterday, before its range and in it.
    at(now - 29 * HOUR, "boats", 1),
    at(now - 11 * HOUR, "boats", 2),
    at(now - 3 * HOUR + MIN, "boats", 4, { in: 5000 }),
    at(now - 3 * HOUR + 2 * MIN, "boats", 8, { subagent: "a1", model: "m2" }),
    at(now - 2 * HOUR + MIN, "boats", 0.5),
    // A subagent of the question before, which goes on after the next one was asked.
    at(now - 2 * HOUR + 5 * MIN, "boats", 16, { subagent: "a1", model: "m2" }),
    at(now - 6 * HOUR, "shells", 0.25),
    at(now - 5 * HOUR + MIN, "shells", 3, { error: "boom", status: 500 }),
    at(now - HOUR, "other", 32),
    at(now - HOUR, "", 64),
  ];
  const ledger = ledgerOf(rows);
  const magpie = stubMagpie({ remote });
  const configStore = new ConfigStore({ file: path.join(dir, "config.json"), defaults: {} });
  const sources = { bin, recordings: "", settingsFile: "" };
  const ops = createOps({
    magpie,
    ledger,
    source: "",
    aiModel: "",
    magpieBin: "",
    aiStore: new AiStore(20),
    configStore,
    onUrlChanged: null,
    sessions: sources,
  });
  const page = async (q) =>
    (await ops.table.view({ q: new URLSearchParams(`view=requests&mode=questions&lang=en&${q}`) })).body;
  const tool = (args) => {
    const sessions = createSessionReader({
      magpie,
      ledger: () => ledger,
      showText: () => true,
      sessions: createMagpieSessions({ bin, magpie }),
      sources,
    });
    return withLang("en", () => executeReadTool("inspect_agent_sessions", args, { magpie, ledger, bin, sessions }));
  };
  return { now, page, tool, configStore, view: async (q) => (await page(q)).data };
}

const texts = (d) => d.questions.map((q) => q.text);

test("questions list: every question with requests in the range, the costliest first, with the figures of its requests there", async (t) => {
  atNoon(t);
  const { view, now } = setup(t);
  const d = await view("period=today");
  assert.deepEqual([d.mode, d.sort, d.desc, d.shownTotal, d.why], ["questions", "cost", true, 4, undefined]);
  assert.deepEqual(
    d.questions.map((q) => [q.session, q.at, q.text, q.cost, q.calls, q.earlier]),
    [
      ["boats", 1, "Mend the net", 28, 3, undefined],
      ["shells", 0, "Sort the shells", 3, 1, undefined],
      ["boats", 0, "Paint the harbour\nin blue", 2, 1, true],
      ["boats", 2, "Never mind the net", 0.5, 1, undefined],
    ],
    "a subagent's requests are of the question it was started for, however late they come",
  );
  const [net] = d.questions;
  assert.equal(Date.parse(net.t), Math.floor((now - 3 * HOUR) / 1000) * 1000);
  assert.deepEqual(
    [net.title, net.agent, net.folder, net.topModel, net.modelsCount, net.maxContext, net.ms],
    ["Harbour picture", "Claude Code", "work/boats", "m2", 2, 5090, HOUR + 5.5 * MIN],
  );
  assert.equal(d.otherCost, 96.25, "of no session, of another agent, and before a session's first question");
  assert.equal(d.kpi.cost, d.otherCost + d.questions.reduce((n, q) => n + q.cost, 0));
  assert.equal(d.top, null, "the questions did not come to half of the cost");

  const all = await view("period=all");
  assert.deepEqual(all.questions.map((q) => [q.text.split("\n")[0], q.cost, q.earlier]).slice(1, 3), [
    ["Sort the shells", 3, undefined],
    ["Paint the harbour", 3, undefined],
  ]);
});

test("questions list: sorted by its columns, narrowed by the filters and by words", async (t) => {
  atNoon(t);
  const { view } = setup(t);
  assert.deepEqual(
    texts(await view("period=today&sort=recent")).map((x) => x.split(" ")[0]),
    ["Never", "Mend", "Sort", "Paint"],
  );
  assert.deepEqual(texts(await view("period=today&sort=calls"))[0], "Mend the net");
  assert.deepEqual(texts(await view("period=today&sort=ms:asc"))[0], "Sort the shells");

  const m2 = await view("period=today&model=m2");
  assert.deepEqual(
    m2.questions.map((q) => [q.text, q.cost, q.calls]),
    [["Mend the net", 24, 2]],
  );
  assert.deepEqual([m2.top, m2.otherCost], [null, 0]);
  assert.deepEqual((await view("period=today&agent=claude&folder=work%2Fboats")).shownTotal, 3);

  const found = await view("period=today&q=NET%20harbour");
  assert.deepEqual(
    texts(found),
    ["Mend the net", "Never mind the net"],
    "the words are in the question or its session",
  );
  assert.equal(found.search, "NET harbour");
  assert.equal((await view("period=today&q=zeppelin")).shownTotal, 0);
});

test("questions list: how few questions took half of the cost", async (t) => {
  atNoon(t);
  const { view } = setup(t);
  const d = await view("period=today&session=boats");
  assert.deepEqual(d.top, { n: 1, share: 28 / 30.5 });
});

test("questions list: with content off, or a magpie elsewhere, there is none, and the view says why", async (t) => {
  atNoon(t);
  const { view, configStore } = setup(t);
  configStore.save({ showConversation: false });
  const off = await view("period=today");
  assert.deepEqual([off.shownTotal, off.why, off.kpi.calls > 0], [0, "off", true]);

  const away = setup(t, { remote: true });
  const d = await away.view("period=today");
  assert.deepEqual([d.shownTotal, d.why], [0, "remote"]);
});

test("questions list: the assistant sees the questions on the page", async (t) => {
  atNoon(t);
  const { page } = setup(t);
  const state = await page("period=today");
  const { summary, suggestions } = withLang("en", () => buildViewportContext({ view: "requests", ...state }));
  assert.match(summary, /\[Questions\]\n- Rows loaded: 4 of 4; listed below: 4/);
  assert.match(summary, /\| Mend the net \| session=boats Harbour picture \| m2\/Claude Code .*\$28\.00 · 3 requests/);
  assert.match(summary, /\| Paint the harbour in blue \|/);
  assert.equal(suggestions.length, 2);
});

test("inspect_agent_sessions lists the questions by cost, and those with words", async (t) => {
  atNoon(t);
  const { tool } = setup(t);
  const r = await tool({ mode: "questions", limit: 1 });
  assert.deepEqual([r.total, r.costUsd, r.otherCostUsd], [4, 33.5, 96.25]);
  assert.partialDeepStrictEqual(r.questions, [
    { session: "boats", title: "Harbour picture", question: "Mend the net", costUsd: 28, requests: 3, minutes: 65.5 },
  ]);
  assert.match(r.notes.join(" "), /3 more match/);
  assert.deepEqual(
    (await tool({ mode: "questions", days: "7", find: "shells" })).questions.map((q) => q.question),
    ["Sort the shells"],
  );
});
