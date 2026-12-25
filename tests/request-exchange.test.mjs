// What a request added to its session and what it answered: read from the file each agent keeps, by the answer's id
// where the agent keeps one and by its time where not, and else from magpie's recording. The conversations are made up.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { exchangeAmong, exchangeIn } from "../src/server/sessions/exchange.ts";
import { FORMATS } from "../src/server/sessions/exchangeFormats.ts";
import { createExchangeReader } from "../src/server/sessions/exchangeReader.ts";
import { createMagpieSessions } from "../src/server/sessions/magpie.ts";
import { openCodeSteps } from "../src/server/sessions/openCode.ts";
import { createSessionReader } from "../src/server/sessions.ts";
import { HOUR, ledgerOf, req } from "./fixtures.mjs";
import { recordLine, writeMagpieSettings } from "./session-fixture.ts";

const T0 = Date.parse("2026-12-20T08:00:00Z");
const iso = (s) => new Date(T0 + s * 1000).toISOString();
const ms = (s) => T0 + s * 1000;

function folder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insights-exchange-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const write = (file, lines) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${lines.map((x) => JSON.stringify(x)).join("\n")}\n`);
  return file;
};
/** Parts as "kind name: text". */
const brief = (parts) => parts.map((p) => `${p.kind}${p.name ? ` ${p.name}` : ""}: ${p.text.replace(/\s+/g, " ")}`);
const both = (x) => x && [brief(x.added), brief(x.answer)];

// The same conversation as each agent writes it: a question, an answer at 5 s that reads a file, and one at 20 s.
const claude = (type, s, more) => ({ type, timestamp: iso(s), ...more });
const block = (id, s, b) => claude("assistant", s, { message: { id, role: "assistant", content: [b] } });
const CLAUDE = [
  claude("user", 0, { message: { role: "user", content: "Where is the lamp?" } }),
  claude("attachment", 0, { attachment: { type: "reminder", content: "Be brief." } }),
  block("msg_1", 4, { type: "thinking", thinking: "Look it up." }),
  block("msg_1", 5, { type: "tool_use", id: "c1", name: "Read", input: { file: "lamp.txt" } }),
  claude("user", 6, {
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "In the tower." }] },
  }),
  block("msg_2", 20, { type: "text", text: "In the tower." }),
];
const item = (s, payload) => ({ timestamp: iso(s), type: "response_item", payload });
const CODEX = [
  item(0, { type: "message", role: "user", content: [{ type: "input_text", text: "Where is the lamp?" }] }),
  item(4, { type: "reasoning", summary: [{ text: "Look it up." }] }),
  item(5, { type: "function_call", name: "Read", call_id: "c1", arguments: '{"file":"lamp.txt"}' }),
  { timestamp: iso(5), type: "token_usage_record", payload: { response_id: "resp_1" } },
  item(6, { type: "function_call_output", call_id: "c1", output: "In the tower." }),
  item(20, { type: "message", role: "assistant", content: [{ type: "output_text", text: "In the tower." }] }),
  { timestamp: iso(20), type: "token_usage_record", payload: { response_id: "resp_2" } },
];
const pi = (s, message) => ({ type: "message", id: `e${s}`, timestamp: iso(s), message });
const PI = [
  pi(0, { role: "user", content: [{ type: "text", text: "Where is the lamp?" }] }),
  pi(5, {
    role: "assistant",
    responseId: "chat-1",
    content: [
      { type: "thinking", thinking: "Look it up." },
      { type: "toolCall", id: "c1", name: "Read", arguments: { file: "lamp.txt" } },
    ],
  }),
  pi(6, { role: "toolResult", toolCallId: "c1", toolName: "Read", content: [{ type: "text", text: "In the tower." }] }),
  pi(20, { role: "assistant", content: [{ type: "text", text: "In the tower." }] }),
];
const event = (s, e) => ({ type: "context.append_loop_event", event: e, time: ms(s) });
const KIMI = [
  { type: "turn.prompt", input: [{ type: "text", text: "Where is the lamp?" }], origin: { kind: "user" }, time: ms(0) },
  event(0, { type: "step.begin" }),
  event(4, { type: "content.part", part: { type: "think", think: "Look it up." } }),
  event(5, { type: "tool.call", toolCallId: "c1", name: "Read", args: { file: "lamp.txt" } }),
  event(6, { type: "tool.result", toolCallId: "c1", result: { output: "In the tower." } }),
  event(20, { type: "content.part", part: { type: "text", text: "In the tower." } }),
];
const update = (s, u) => ({ timestamp: ms(s) / 1000, params: { update: u } });
const GROK = [
  update(0, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Where is " } }),
  update(0, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "the lamp?" } }),
  update(4, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Look it up." } }),
  update(5, { sessionUpdate: "tool_call", toolCallId: "c1", title: "Read", rawInput: { file: "lamp.txt" } }),
  update(5, { sessionUpdate: "tool_call_update", toolCallId: "c1", content: [] }),
  update(6, {
    sessionUpdate: "tool_call_update",
    toolCallId: "c1",
    status: "completed",
    content: [{ type: "content", content: { type: "text", text: "In the tower." } }],
  }),
  update(19, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "In the" } }),
  update(20, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: " tower." } }),
];
const buddy = (s, x) => ({ timestamp: ms(s), providerData: {}, ...x });
const BUDDY = [
  buddy(0, { type: "message", role: "user", content: [{ type: "input_text", text: "Where is the lamp?" }] }),
  buddy(4, { type: "reasoning", summary: [{ text: "Look it up." }] }),
  buddy(5, {
    type: "function_call",
    name: "Read",
    callId: "c1",
    arguments: '{"file":"lamp.txt"}',
    providerData: { usage: {} },
  }),
  buddy(6, { type: "function_call_result", callId: "c1", output: { type: "text", text: "In the tower." } }),
  buddy(20, { type: "message", role: "assistant", content: [{ type: "output_text", text: "In the tower." }] }),
];

const ASKED = "text: Where is the lamp?";
const FIRST = ["thinking: Look it up.", 'tool_use Read: { "file": "lamp.txt" }'];
const SECOND = [["tool_result Read: In the tower."], ["text: In the tower."]];

for (const [agent, lines, id] of [
  ["claude", CLAUDE, "msg_"],
  ["codex", CODEX, "resp_"],
  ["pi", PI, ""],
  ["kimi", KIMI, ""],
  ["grok", GROK, ""],
  ["codebuddy", BUDDY, ""],
])
  test(`${agent}: a request's answer, and what the conversation grew by before it`, async (t) => {
    const file = write(path.join(folder(t), "s.jsonl"), lines);
    const at = (begin, end, named = "") =>
      exchangeIn(file, FORMATS[agent], { id: named, begin: ms(begin), end: ms(end) });
    const first = await at(0, 5);
    assert.deepEqual(both(first), [agent === "claude" ? [ASKED, "context reminder: Be brief."] : [ASKED], FIRST]);
    assert.equal(first.byTime, true);
    assert.deepEqual(both(await at(6, 20)), SECOND);
    assert.equal(await at(40, 50), null, "no answer was written then");
    if (!id) return;
    const named = await at(900, 901, `${id}1`);
    assert.deepEqual([both(named)[1], named.byTime], [FIRST, undefined], "by its id, whatever its time");
    assert.deepEqual(both(await at(0, 5, `${id}2`)), SECOND);
    assert.equal(await at(0, 5, `${id}9`), null, "another answer's time does not make it this one");
  });

test("an answer with an id Pi kept is told by it, and one without by its time", async (t) => {
  const file = write(path.join(folder(t), "s.jsonl"), PI);
  const at = (id, end) => exchangeIn(file, FORMATS.pi, { id, begin: ms(0), end: ms(end) });
  assert.equal((await at("chat-1", 20)).byTime, undefined);
  assert.equal((await at("chat-2", 20)).byTime, true, "the file has no id of the answer at 20 s");
  assert.equal(await at("chat-2", 5), null, "the one at 5 s has another");
});

test("results that come between the lines of an answer are the next request's", async () => {
  const steps = [
    { given: [{ role: "user", kind: "text", text: "go" }] },
    { id: "a", said: [{ role: "assistant", kind: "tool_use", name: "Bash", call: "c", text: "ls" }] },
    { given: [{ role: "tool", kind: "tool_result", call: "c", text: "files" }] },
    { id: "a", said: [{ role: "assistant", kind: "text", text: "and" }] },
    { id: "b", said: [{ role: "assistant", kind: "text", text: "done" }] },
  ];
  const of = async (id) => both(await exchangeAmong(steps, { id, begin: 0, end: 0 }, true));
  assert.deepEqual(await of("a"), [["text: go"], ["tool_use Bash: ls", "text: and"]]);
  assert.deepEqual(await of("b"), [["tool_result Bash: files"], ["text: done"]]);
});

test("far into a long file the answer is found by its id, and says that the one before was not read", async (t) => {
  const filler = Array.from({ length: 24 }, (_, k) =>
    block(`msg_x${k}`, k, { type: "text", text: "z".repeat(1 << 19) }),
  );
  const file = write(path.join(folder(t), "s.jsonl"), [...filler, ...CLAUDE]);
  const at = (id) => exchangeIn(file, FORMATS.claude, { id, begin: 0, end: 0 });
  assert.deepEqual(both(await at("msg_2")), SECOND);
  assert.equal((await at("msg_2")).partial, undefined);
  const long = write(path.join(folder(t), "s.jsonl"), [
    claude("user", 0, { message: { role: "user", content: "x".repeat(12 << 20) } }),
    claude("user", 1, { message: { role: "user", content: "Where?" } }),
    block("msg_1", 2, { type: "text", text: "There." }),
  ]);
  const cut = await exchangeIn(long, FORMATS.claude, { id: "msg_1", begin: 0, end: 0 });
  assert.deepEqual([both(cut), cut.partial], [[["text: Where?"], ["text: There."]], true]);
});

/** OpenCode's database as it was before version 2, or since. */
function openCode(t, since2) {
  const file = path.join(folder(t), "opencode.db");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE message (id text PRIMARY KEY, session_id text, time_created integer, data text)");
  db.exec("CREATE TABLE part (id text PRIMARY KEY, message_id text, data text)");
  const tool = (output) => ({
    type: "tool",
    ...(since2 ? { name: "Read" } : { tool: "Read" }),
    time: { created: ms(5) },
    state: {
      input: { file: "lamp.txt" },
      time: { start: ms(5) },
      ...(since2 ? { content: [{ type: "text", text: output }] } : { output }),
    },
  });
  const told = (s, text) => ({ type: "text", text, time: { end: ms(s), completed: ms(s) } });
  const messages = [
    ["user", 0, [{ type: "text", text: "Where is the lamp?" }]],
    ["assistant", 1, [{ type: "reasoning", text: "Look it up.", time: { end: ms(4) } }, tool("In the tower.")], 12],
    ["assistant", 13, [told(20, "In the tower.")], 20],
  ];
  if (since2) {
    db.exec(
      "CREATE TABLE session_message (id text, session_id text, type text, seq integer, time_created integer, data text)",
    );
    messages.forEach(([type, s, content, done], k) => {
      const data = type === "user" ? { text: content[0].text } : { content, time: { completed: ms(done) } };
      db.prepare("INSERT INTO session_message VALUES (?,?,?,?,?,?)").run(
        `m${k}`,
        "ses",
        type,
        k,
        ms(s),
        JSON.stringify(data),
      );
    });
  } else
    messages.forEach(([role, s, parts, done], k) => {
      const data = { role, time: { created: ms(s), completed: done && ms(done) } };
      db.prepare("INSERT INTO message VALUES (?,?,?,?)").run(`m${k}`, "ses", ms(s), JSON.stringify(data));
      parts.forEach((p, j) => {
        db.prepare("INSERT INTO part VALUES (?,?,?)").run(`p${k}${j}`, `m${k}`, JSON.stringify(p));
      });
    });
  db.close();
  return file;
}

for (const since2 of [false, true])
  test(`OpenCode${since2 ? " 2" : ""}: a message is an answer that ends as its last tool starts, whose results are the next request's`, async (t) => {
    const file = openCode(t, since2);
    const at = async (begin, end) => {
      const want = { id: "x", begin: ms(begin), end: ms(end) };
      return both(await exchangeAmong(await openCodeSteps(file, "ses", want.end), want));
    };
    assert.deepEqual(await at(1, 5), [[ASKED], FIRST]);
    assert.deepEqual(await at(13, 20), SECOND);
    assert.deepEqual(await openCodeSteps(file, "other", ms(20)), []);
  });

/** A reader over the ledger `rows`, magpie's own of which name their answers, and the sessions `listed`. */
function reader(rows, listed) {
  const ledger = ledgerOf(rows);
  const asked = [];
  const page = async (period) => {
    asked.push(period);
    return { period, rows };
  };
  const read = createExchangeReader({
    ledger: () => ledger,
    magpie: { remote: false, page },
    listed: async (id) => listed[id],
    recorded: async () => ({ why: "none" }),
  });
  const of = (r) =>
    read({ session: r.session, route: r.route_id, time: Math.floor(Date.parse(r.t) / 1000) * 1000, ms: r.ms });
  return { of, read, asked };
}

test("a request is matched to its session's file, or its subagent's own, by the id magpie noted, and what it says is masked", async (t) => {
  const dir = folder(t);
  const now = Date.now() - HOUR;
  const secret = `sk-ant-api03-${"a1B2".repeat(12)}`;
  const main = write(path.join(dir, "p", "main.jsonl"), [
    claude("user", 0, { message: { content: `The key is ${secret}` } }),
    block("msg_1", 1, { type: "text", text: "Noted." }),
  ]);
  write(path.join(dir, "p", "main", "subagents", "w", "agent-sub1.jsonl"), [
    claude("user", 0, { message: { content: "Count the boats." } }),
    block("msg_7", 1, { type: "text", text: "Seven." }),
  ]);
  const roll = path.join(dir, "sessions", "2026", "12", "20");
  const root = write(path.join(roll, "rollout-1-root.jsonl"), []);
  write(path.join(roll, "rollout-2-child.jsonl"), CODEX);
  const row = (k, o) => req(now + k * 1000, { agent: "claude", session: "main", ...o });
  const rows = [
    row(0, { response_id: "msg_1" }),
    row(1, { response_id: "msg_7", subagent: "sub1" }),
    row(2, { response_id: "msg_404" }),
    row(3, { agent: "codex", session: "root", subagent: "child", response_id: "resp_2" }),
    row(4, { agent: "dsh", session: "boat" }),
    row(5, { session: "away" }),
  ];
  const { of, read, asked } = reader(rows, {
    main: { id: "main", agent: "claude", file: main },
    root: { id: "root", agent: "codex", file: root },
    boat: { id: "boat", agent: "dsh", file: main },
  });
  const { exchange } = await of(rows[0]);
  assert.equal(exchange.from, "agent");
  assert.match(exchange.added[0].text, /^The key is /);
  assert.ok(!exchange.added[0].text.includes(secret));
  assert.match(
    asked[0],
    /^\d{4}-\d\d-\d\dT\d\d:\d\d\.\.\d{4}-\d\d-\d\dT\d\d:\d\d$/,
    "one minute of records is asked for",
  );
  assert.deepEqual(both((await of(rows[1])).exchange), [["text: Count the boats."], ["text: Seven."]]);
  assert.deepEqual(await of(rows[2]), { exchangeWhy: "absent" });
  assert.deepEqual(both((await of(rows[3])).exchange), SECOND);
  assert.deepEqual(await of(rows[4]), { exchangeWhy: "agent" });
  assert.deepEqual(await of(rows[5]), { exchangeWhy: "gone" });
  assert.deepEqual(await read({ session: "", route: 1, time: 0, ms: 0 }), { exchangeWhy: "unnamed" });
});

test("magpie notes the start of a request it served and the end of one it read in an agent's file", async (t) => {
  const file = write(path.join(folder(t), "s.jsonl"), KIMI);
  const served = req(ms(6), { agent: "kimi", session: "s", ms: 14_000 });
  const logged = req(ms(20), { agent: "kimi", session: "s", ms: 14_000, route_id: 0, status: 0 });
  const listed = { s: { id: "s", agent: "kimi", file } };
  for (const row of [served, logged]) assert.deepEqual(both((await reader([row], listed).of(row)).exchange), SECOND);
});

test("without the agent's file magpie's recording of the request tells, of any agent, with its system prompt", async (t) => {
  const dir = folder(t);
  const [recordings, settingsFile] = [path.join(dir, "rec"), path.join(dir, "settings.json")];
  writeMagpieSettings(settingsFile, true);
  const now = Date.now() - HOUR;
  const rows = [0, 1].map((k) => req(now + k * 60_000, { agent: "dsh", session: "s", model: "m1", req: "m1" }));
  rows.forEach((r, k) => {
    const time = Date.parse(r.t) - 2;
    const input = [
      { role: "system", kind: "context", name: "system", text: "Be brief." },
      { role: "user", kind: "text", text: `Ask ${k}` },
    ];
    const line = recordLine({
      session: "s",
      time,
      input,
      output: [{ role: "assistant", kind: "text", text: `Say ${k}` }],
    });
    const file = path.join(recordings, new Date(time).toISOString().slice(0, 10), "x", "turns.jsonl");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, line);
  });
  const ledger = ledgerOf(rows);
  const magpie = { remote: false, page: async () => ({}) };
  const sessions = createMagpieSessions({ bin: "", magpie });
  const sources = { recordings, settingsFile };
  const read = createSessionReader({ magpie, ledger: () => ledger, showText: () => true, sessions, sources });
  const { exchange } = await read.exchange({
    session: "s",
    route: rows[1].route_id,
    time: Math.floor(Date.parse(rows[1].t) / 1000) * 1000,
    ms: rows[1].ms,
  });
  assert.equal(exchange.from, "recording");
  assert.deepEqual(both(exchange), [["context system: Be brief.", "text: Ask 1"], ["text: Say 1"]]);
});
