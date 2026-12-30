// A session's questions: when each was asked, read from the agent's own file, what the requests made for it cost, and
// opening the conversation at one; and reading a session the ledger does not have.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import zlib from "node:zlib";
import { createMagpieSessions } from "../src/server/sessions/magpie.ts";
import { createSessionReader } from "../src/server/sessions.ts";
import { HOUR, ledgerOf, req } from "./fixtures.mjs";
import { writeFakeMagpie } from "./session-fixture.ts";

const KEY = `sk-${"q7rt".repeat(6)}`;
const MIN = 60_000;

function setup(t, { rows = [], sessions, showText = () => true, denied }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insights-asked-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { bin, calls } = writeFakeMagpie(dir, sessions(dir), denied);
  const magpie = { remote: false };
  const ledger = ledgerOf(rows);
  const read = createSessionReader({
    magpie,
    ledger: () => ledger,
    showText,
    sessions: createMagpieSessions({ bin, magpie }),
    sources: { recordings: "", settingsFile: "" },
  });
  const of = (answer) => async (q) => {
    const r = await answer(new URLSearchParams(q));
    return { status: r.status, ...r.body };
  };
  return { dir, calls, read: of(read), questions: of(read.questions) };
}

const line = (v) => `${JSON.stringify(v)}\n`;
const text = (role, s) => ({ role, kind: "text", text: s });
const iso = (ms) => new Date(ms).toISOString();

/**
 * A Claude Code session as its file and as magpie gives it: at each minute of `plan` a message of the user's, an answer
 * with a tool call and its result, and among them what Claude Code writes itself.
 */
function claudeSession(start, plan) {
  const lines = [];
  const parts = [];
  const say = (type, content, at, more = {}) =>
    lines.push(line({ type, message: { role: type, content }, timestamp: iso(at), isSidechain: false, ...more }));
  plan.forEach(([minute, words], k) => {
    const at = start + minute * MIN;
    lines.push(line({ type: "attachment", note: '"type":"user"', timestamp: iso(at) }));
    say("user", "Only for the model", at, { isMeta: true });
    say("user", k % 2 ? [{ type: "text", text: words }] : words, at);
    parts.push(text("user", words));
    say("user", "A subagent's task", at + 1, { isSidechain: true });
    parts.push(text("user", "A subagent's task"));
    say("assistant", [{ type: "thinking", thinking: "" }], at + 1000);
    say("assistant", [{ type: "tool_use", name: "Bash", input: { command: "ls" } }], at + 2000);
    parts.push({ role: "assistant", kind: "tool_use", name: "Bash", text: "{}" });
    say("user", [{ type: "tool_result", content: "a\nb" }], at + 3000);
    parts.push({ role: "tool", kind: "tool_result", text: "a\nb" });
    say("user", [{ type: "tool_result", content: [{ type: "tool_reference", tool_name: "X" }] }], at + 3500);
    say("assistant", [{ type: "text", text: `Answer ${k}` }], at + 4000);
    parts.push(text("assistant", `Answer ${k}`));
  });
  say("user", "<task-notification>done</task-notification>", start + 200 * MIN);
  parts.push({ role: "user", kind: "context", text: "done" });
  say("user", [{ type: "text", text: "[Request interrupted by user]" }], start + 201 * MIN);
  parts.push(text("user", "[Request interrupted by user]"));
  return { file: `${lines.join("")}{"type":"user","message":{"role":"us`, parts };
}

test("session questions: each has its first words, time and duration, and the cost of the requests made for it", async (t) => {
  const start = Date.now() - 5 * HOUR;
  const plan = [
    [0, `Mend the net with ${KEY}`],
    [10, "Go on"],
    [30, "Paint the boat"],
    [40, "Go on"],
  ];
  const { file, parts } = claudeSession(start, plan);
  const at = (minute, cost, more = {}) =>
    req(start + minute * MIN, { agent: "claude", session: "s1", cost, ms: 30_000, ...more });
  const rows = [
    at(-1, 0.125),
    at(1, 1),
    at(5, 2, { subagent: "agent-a" }),
    at(10, 4),
    // The subagent goes on after the next question was asked.
    at(12, 32, { subagent: "agent-a" }),
    at(31, 8, { rejected: true }),
    at(300, 16),
  ];
  const { questions, read, dir } = setup(t, {
    rows,
    sessions: (d) => ({ "claude:s1": { path: path.join(d, "s1.jsonl"), parts } }),
  });
  fs.writeFileSync(path.join(dir, "s1.jsonl"), file);

  const q = await questions("id=s1");
  assert.equal(q.status, 200);
  assert.deepEqual(
    q.questions.map((x) => [x.at, x.text, x.cost, x.requests, x.durationMs]),
    [
      [0, "Mend the net with sk-***", 35, 3, 12.5 * MIN],
      [1, "Go on", 4, 1, 0.5 * MIN],
      [2, "Paint the boat", 8, 0, 1.5 * MIN],
      [3, "Go on", 16, 1, 260.5 * MIN],
    ],
  );
  assert.equal(Date.parse(q.questions[1].t), Math.floor((start + 10 * MIN) / 1000) * 1000);
  assert.deepEqual(q.before, { cost: 0.125, requests: 1 });
  const { head } = await read("id=s1");
  assert.equal(q.before.cost + q.questions.reduce((n, x) => n + x.cost, 0), head.cost);

  // The same words asked twice open where each was asked; a request's time opens the question it was made for.
  assert.equal((await read("id=s1&question=1")).hit, 5);
  assert.equal((await read("id=s1&question=3")).hit, 15);
  assert.equal((await read(`id=s1&time=${encodeURIComponent(iso(start + 31 * MIN))}`)).hit, 10);
  assert.equal((await read(`id=s1&time=${encodeURIComponent(iso(start - MIN))}`)).hit, 0);
  assert.deepEqual([(await read("id=s1&question=99")).start, (await read("id=s1&question=x")).status], [0, 400]);
});

test("session questions: a question counted some parts off opens at its own words, the nearest of them", async (t) => {
  const start = Date.now() - 5 * HOUR;
  const { file, parts } = claudeSession(
    start,
    Array.from({ length: 30 }, (_, k) => [k, k % 10 === 5 ? "Go on" : `Question ${k}`]),
  );
  // Parts magpie counts that the file does not tell of.
  const more = Array.from({ length: 7 }, (_, k) => ({ role: "tool", kind: "tool_result", text: `more ${k}` }));
  const { read, dir } = setup(t, {
    sessions: (d) => ({ "claude:s1": { path: path.join(d, "s1.jsonl"), parts: [...more, ...parts] } }),
  });
  fs.writeFileSync(path.join(dir, "s1.jsonl"), file);
  for (const k of [0, 5, 15, 25, 29]) {
    const page = await read(`id=s1&question=${k}`);
    assert.equal(page.hit, 7 + 5 * k, `question ${k + 1}`);
  }
});

test("session questions: one that starts with a mark of the agent's is shown in the user's own words, not as context", async (t) => {
  const start = Date.now() - 2 * HOUR;
  const said = [
    '<pasted_content id="p1">a chart</pasted_content>\nMend the nets on it',
    "<command-message>tide</command-message>\n<command-name>/tide</command-name>\n<command-args>at noon</command-args>",
    "<command-name>/clear</command-name>\n<command-message>clear</command-message>",
    "Paint the boat",
  ];
  const file = said
    .map((content, k) => line({ type: "user", message: { role: "user", content }, timestamp: iso(start + k * MIN) }))
    .join("");
  const { questions, read, dir } = setup(t, {
    sessions: (d) => ({
      "claude:s1": {
        path: path.join(d, "s1.jsonl"),
        parts: said.map((x) => ({ role: "user", kind: x.startsWith("<") ? "context" : "text", text: x })),
      },
    }),
  });
  fs.writeFileSync(path.join(dir, "s1.jsonl"), file);
  const asked = ["a chart\nMend the nets on it", "/tide at noon", "Paint the boat"];
  assert.deepEqual(
    (await questions("id=s1")).questions.map((q) => q.text),
    asked,
  );
  assert.deepEqual(
    (await read("id=s1")).parts.map((p) => [p.kind, p.question, p.question === undefined ? "" : p.text]),
    [
      ["text", 0, asked[0]],
      ["text", 1, asked[1]],
      ["context", undefined, ""],
      ["text", 2, asked[2]],
    ],
  );
  assert.deepEqual(await Promise.all([0, 1, 2].map(async (k) => (await read(`id=s1&question=${k}`)).hit)), [0, 1, 3]);
});

test("session questions: a message sent during a reply is put where it came, has its share of the cost, and is opened and found", async (t) => {
  const start = Date.now() - 2 * HOUR;
  const said = (type, content, minute) =>
    line({ type, message: { role: type, content }, timestamp: iso(start + minute * MIN), isSidechain: false });
  const queued = (prompt, minute, more = {}) =>
    line({
      attachment: { type: "queued_command", prompt, commandMode: "prompt", origin: { kind: "human" }, ...more },
      type: "attachment",
      isSidechain: false,
      timestamp: iso(start + minute * MIN),
    });
  const step = (minute) => [
    said("assistant", [{ type: "tool_use", name: "Bash", input: {} }], minute),
    said("user", [{ type: "tool_result", content: "ok" }], minute),
  ];
  const file = [
    said("user", "Mend the nets", 0),
    ...step(1),
    queued(`Mind the wind, with ${KEY}`, 2),
    queued([{ type: "text", text: "And the tide" }, { type: "image" }], 2),
    queued("<task-notification>done</task-notification>", 2, { commandMode: "task-notification" }),
    queued("Go on by yourself", 2, { origin: { kind: "schedule" } }),
    ...step(3),
    said("assistant", [{ type: "text", text: "Mended" }], 4),
    queued("Too late", 5),
  ];
  const call = { role: "assistant", kind: "tool_use", name: "Bash", text: "{}" };
  const result = { role: "tool", kind: "tool_result", text: "ok" };
  const parts = [text("user", "Mend the nets"), call, result, call, result, text("assistant", "Mended")];
  const at = (minute, cost) => req(start + minute * MIN, { agent: "claude", session: "s1", cost });
  const { questions, read, dir } = setup(t, {
    rows: [at(1, 1), at(3, 2), at(4, 4)],
    sessions: (d) => ({ "claude:s1": { path: path.join(d, "s1.jsonl"), parts } }),
  });
  fs.writeFileSync(path.join(dir, "s1.jsonl"), file.join(""));

  assert.deepEqual(
    (await questions("id=s1")).questions.map((q) => [q.text, q.cost, q.requests]),
    [
      ["Mend the nets", 1, 1],
      ["Mind the wind, with sk-***", 0, 0],
      ["And the tide", 6, 2],
    ],
  );
  const page = await read("id=s1");
  assert.deepEqual(
    page.parts.map((p) => [p.at, p.kind, p.question, p.midTurn]),
    [
      [0, "text", 0, undefined],
      [1, "tool_use", undefined, undefined],
      [2, "tool_result", undefined, undefined],
      [3, "text", 1, true],
      [3, "text", 2, true],
      [3, "tool_use", undefined, undefined],
      [4, "tool_result", undefined, undefined],
      [5, "text", undefined, undefined],
    ],
  );
  assert.ok(!JSON.stringify(page).includes(KEY));
  const place = ({ found, hit, question }) => [found, hit, question];
  assert.deepEqual(place(await read("id=s1&question=2")), [undefined, 3, 2]);
  assert.deepEqual(place(await read("id=s1&find=wind%20MIND")), [true, 3, 1], "words no part of magpie's has");
  assert.deepEqual(place(await read("id=s1&find=mended")), [true, 5, undefined]);
  assert.deepEqual(place(await read("id=s1&find=late")), [false, undefined, undefined], "until a part follows it");
  fs.appendFileSync(path.join(dir, "s1.jsonl"), said("assistant", [{ type: "text", text: "Yes?" }], 6));
  assert.equal((await questions("id=s1")).questions.at(-1).text, "Too late");
});

test("session questions: Codex's files are read too, packed or not, and again only when they change", async (t) => {
  const start = Date.now() - 2 * HOUR;
  const item = (payload, at) => line({ timestamp: iso(at), ordinal: 1, type: "response_item", payload });
  const user = (id, ...texts) => ({
    type: "message",
    id,
    role: "user",
    content: texts.map((x) => ({ type: "input_text", text: x })),
  });
  const file = [
    line({ timestamp: iso(start), type: "session_meta", payload: { id: "c1" } }),
    item({ type: "message", role: "developer", content: [{ type: "input_text", text: "Rules" }] }, start),
    item(user("m0", "# AGENTS.md instructions", "<environment_context>x</environment_context>"), start),
    item(user("m1", "Count the oars"), start + MIN),
    item({ type: "reasoning", summary: [], encrypted_content: "x" }, start + MIN),
    item({ type: "function_call", name: "exec", arguments: "{}", call_id: "1" }, start + MIN),
    item({ type: "function_call_output", call_id: "1", output: "12" }, start + MIN),
    // Told to no one, so magpie counts none of these: a search's call, an answer of a tool's that says nothing.
    item({ type: "web_search_call", action: { query: "oars" } }, start + MIN),
    item({ type: "function_call", name: "exec", arguments: "{}", call_id: "2" }, start + MIN),
    item({ type: "function_call_output", call_id: "2", output: "\n" }, start + MIN),
    item(
      {
        type: "message",
        encrypted_content: "x".repeat(900),
        role: "assistant",
        content: [{ type: "output_text", text: "12" }],
      },
      start + MIN,
    ),
    item(user("m2", "<image name=[Image #1]>", "</image>", "And the sails"), start + 5 * MIN),
  ].join("");
  const parts = [
    { role: "user", kind: "context", text: "x" },
    text("user", "Count the oars"),
    { role: "assistant", kind: "tool_use", name: "exec", text: "{}" },
    { role: "tool", kind: "tool_result", text: "12" },
    { role: "assistant", kind: "tool_use", name: "exec", text: "{}" },
    text("assistant", "12"),
    { role: "user", kind: "context", text: "<image name=[Image #1]>\n</image>\nAnd the sails" },
  ];
  const at = (minute, cost) => req(start + minute * MIN, { agent: "codex", session: "c1", cost });
  const { questions, read, dir } = setup(t, {
    rows: [at(2, 1), at(6, 2)],
    sessions: (d) => ({
      "codex:c1": { path: path.join(d, "c1.jsonl.zst"), parts },
      "pi:p1": { path: path.join(d, "c1.jsonl.zst"), parts },
    }),
    denied: [],
  });
  const packed = path.join(dir, "c1.jsonl.zst");
  fs.writeFileSync(packed, zlib.zstdCompressSync(Buffer.from(file)));
  const asked = async (id) => (await questions(`id=${id}`)).questions.map((x) => [x.text, x.cost]);
  assert.deepEqual(await asked("c1"), [
    ["Count the oars", 1],
    ["And the sails", 2],
  ]);
  const second = await read("id=c1&question=1");
  assert.equal(second.hit, 6);
  assert.deepEqual([second.parts.at(-1).kind, second.parts.at(-1).text], ["text", "And the sails"]);
  assert.deepEqual(await asked("p1"), [], "a file of another agent is not guessed at");
  // The list of files Codex's app puts before a message is none of the user's words.
  const files = "# Files mentioned by the user:\n\n## mast.png: /tmp/mast.png\n\n## My request:\nAnd the masts";
  fs.writeFileSync(packed, `${file}${item(user("m3", files), start + 7 * MIN)}`);
  assert.deepEqual((await asked("c1")).at(-1), ["And the masts", 0]);
  fs.rmSync(packed);
  assert.deepEqual(await asked("c1"), []);
});

test("sessions: one the ledger does not have is read, its head from what magpie lists of it", async (t) => {
  const last = Date.now() - HOUR;
  let show = true;
  const { read, questions, calls } = setup(t, {
    showText: () => show,
    denied: ["pi"],
    sessions: () => ({
      "codex:c9": {
        title: "Varnish the mast",
        cwd: "/home/ada/work/boats",
        start: last - 20 * MIN,
        last,
        models: [{ model: "m-big", cost: 1.5 }],
        parts: [text("user", "Which varnish?")],
      },
      "pi:p9": { parts: [text("user", "hidden")] },
    }),
  });
  const page = await read("id=c9");
  assert.deepEqual([page.source, page.parts.length], ["cli", 1]);
  assert.deepEqual(
    [page.head.title, page.head.folder, page.head.cwd, page.head.models, page.head.cost, page.head.durationMs],
    ["Varnish the mast", "work/boats", "/home/ada/work/boats", ["m-big"], 1.5, 20 * MIN],
  );
  assert.deepEqual([page.head.estimated, page.head.calls, page.head.errors], [true, null, null]);
  assert.equal(page.head.resume, "codex --resume c9");
  assert.equal((await read("id=c9&find=varnish")).hit, 0);
  assert.deepEqual([(await read("id=nobody")).status, (await read("id=nobody")).code], [404, "no_session"]);
  assert.match((await read("id=p9")).error, /not allowed/);

  show = false;
  const before = calls().length;
  const off = await read("id=c9");
  assert.deepEqual([off.source, off.why, off.head.title, off.parts.length, off.total], ["timeline", "off", "", 0, 0]);
  assert.equal((await questions("id=c9")).questions.length, 0);
  assert.ok(
    !calls()
      .slice(before)
      .some((c) => c[1] === "show"),
  );
});
