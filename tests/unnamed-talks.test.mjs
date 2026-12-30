// Conversations of agents that name no session: put together from magpie's request archive (sessions/unnamed.ts), listed
// and read beside the sessions, and read step by step by the AI's read_request_content. The conversations are made up.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { withLang } from "../src/server/lang.ts";
import { messagesOf } from "../src/server/requestOutline.ts";
import { chainsOf } from "../src/server/sessions/chains.ts";
import { joinedParts } from "../src/server/sessions/joined.ts";
import { createMagpieSessions } from "../src/server/sessions/magpie.ts";
import { UnnamedTalks } from "../src/server/sessions/unnamed.ts";
import { createSessionReader } from "../src/server/sessions.ts";
import { RESULT_CHARS } from "../src/server/tools/fit.ts";
import { executeReadTool } from "../src/server/tools/index.ts";
import { requestsView, viewContext } from "../src/server/views/index.ts";
import { forgetSessionText, privacyRefusal } from "../src/server/web/privacy.ts";
import { ledgerOf, req, stubMagpie } from "./fixtures.mjs";

const SECRET = `sk-ant-api03-${"a1B2".repeat(12)}`;
const GULLS = "Count the gulls that sit on the old harbour wall at noon";
const user = (text) => ({ role: "user", content: [{ type: "text", text }] });
const works = (k, size = 40) => [
  {
    role: "assistant",
    content: [
      { type: "text", text: `Looking at buoy ${k}.` },
      { type: "tool_use", id: `c${k}`, name: "bash", input: { command: `cat buoy-${k}` } },
    ],
  },
  {
    role: "user",
    content: [
      { type: "tool_result", tool_use_id: `c${k}`, content: `buoy ${k} ${"~".repeat(size)}` },
      { type: "text", text: "<system-reminder>The tide is in.</system-reminder>" },
    ],
  },
];
const streamed = (...events) => events.map((e) => `data: ${JSON.stringify(e)}`).join("\n\n");
const ANSWER = streamed(
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Painted, " } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "all of them." } },
  { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "z", name: "edit", input: {} } },
  { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"file":"buoy' } },
  { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '.txt"}' } },
);

function setup(t, { show = () => true, settings = { requestArchiveLocal: true } } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insights-talks-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  t.after(forgetSessionText);
  const source = { archive: path.join(dir, "archive"), settingsFile: path.join(dir, "settings.json") };
  fs.writeFileSync(source.settingsFile, JSON.stringify(settings));
  const now = Date.now();
  const rows = [];
  const times = new Map();
  let route = 500;
  /** A request `ago` seconds ago, archived when it has a body. */
  const send = (ago, body, o = {}, answer = ANSWER) => {
    const at = now - ago * 1000;
    times.set(++route, new Date(Math.floor(at / 1000) * 1000).toISOString());
    rows.push(req(at, { route_id: route, agent: "dsh", agentName: "Harness", session: "", cost: 1, ...o }));
    if (body) {
      const iso = new Date(at).toISOString();
      const folder = path.join(source.archive, iso.slice(0, 10));
      fs.mkdirSync(folder, { recursive: true });
      const text = JSON.stringify({ model: "m", ...body });
      fs.writeFileSync(
        path.join(folder, `${iso.slice(11, 19).replaceAll(":", "")}-${String(route).padStart(16, "0")}.json`),
        JSON.stringify({
          id: "x",
          call: { id: 1, route },
          request: { method: "POST", path: "/v1/messages", headers: {}, body: text, size: text.length },
          response: { status: 200, headers: {}, body: answer },
        }),
      );
    }
    return route;
  };
  const start = (file) => {
    const ledger = ledgerOf(rows);
    const magpie = stubMagpie();
    const talks = new UnnamedTalks({ source, readable: show, file });
    const local = createMagpieSessions({ bin: "", magpie });
    const sources = { recordings: "", ...source };
    const sessions = createSessionReader({
      magpie,
      ledger: () => ledger,
      showText: show,
      sessions: local,
      talks,
      sources,
    });
    const ctx = { magpie, ledger, bin: "", sessions, archive: source };
    return {
      magpie,
      ledger,
      sessions,
      talks,
      tool: (args) => withLang("en", () => executeReadTool("read_request_content", args, ctx)),
      list: (q = "period=all", more = {}) =>
        requestsView(viewContext(magpie, ledger, new URLSearchParams(q)), {
          mode: "sessions",
          sessions: { sessions: local, showText: show, talks },
          ...more,
        }),
      read: async (q) => (await withLang("en", () => sessions(new URLSearchParams(q)))).body,
    };
  };
  /** Drops the archived copy of a request, as magpie does with old ones. */
  const drop = (id) => {
    for (const day of fs.readdirSync(source.archive))
      for (const f of fs.readdirSync(path.join(source.archive, day)))
        if (f.endsWith(`-${String(id).padStart(16, "0")}.json`)) fs.rmSync(path.join(source.archive, day, f));
  };
  return { send, start, drop, rows, times, dir };
}

/** Two conversations, a call on its own, and requests of which no copy is kept. */
function harbour(t, o) {
  const s = setup(t, o);
  s.send(900, null);
  s.send(800, null);
  const buoys = [user("Paint the buoys red"), ...works(1)];
  s.send(300, { messages: buoys.slice(0, 1) });
  const early = s.send(200, { messages: buoys });
  const newest = s.send(100, {
    system: "Be brief.",
    tools: [{ name: "bash", input_schema: {} }],
    messages: [...buoys, ...works(2, 200_000), user(`Now the green ones, key ${SECRET}`)],
  });
  const other = s.send(90, { messages: [user(GULLS), ...works(3)] }, { callerKeyId: "k2", callerKeyName: "K2" });
  s.send(80, { messages: [user("Translate: sea")] });
  return { ...s, early, newest, other };
}

test("requests that name no session are listed by conversation, with their figures, and only the rest are left without one", async (t) => {
  const { start, newest } = harbour(t);
  const { list } = start();
  const d = await list();
  assert.deepEqual(
    d.sessions.map((s) => [s.title, s.agent, s.keyName, s.calls, s.cost]),
    [
      [GULLS, "Harness", "K2", 1, 1],
      ["Paint the buoys red", "Harness", "K1", 3, 3],
    ],
  );
  assert.deepEqual([d.sessionTotal, d.noSessionCalls], [2, 3], "the call on its own and those not kept");
  const records = await list("period=all", { mode: "records" });
  const row = records.records.find((r) => r.routeId === newest);
  assert.deepEqual([row.session, row.talk, row.title], ["", d.sessions[1].id, "Paint the buoys red"]);
});

test("such a conversation is read like a session: from its start, at a request, at words, a part whole, and on as it grows", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { send, start, rows, times, early } = harbour(t);
  const { list, read, sessions, ledger } = start();
  const { id } = (await list()).sessions[1];
  const page = await read({ id });
  assert.deepEqual(
    [page.source, page.head.title, page.head.calls, page.start, page.next],
    ["archive", "Paint the buoys red", 3, 0, null],
  );
  assert.deepEqual(
    page.parts.map((p) => [p.role, p.kind, p.name ?? ""]),
    [
      ["user", "text", ""],
      ...[1, 2].flatMap(() => [
        ["assistant", "text", ""],
        ["assistant", "tool_use", "bash"],
        ["tool", "tool_result", "bash"],
        ["user", "context", ""],
      ]),
      ["user", "text", ""],
      ["assistant", "text", ""],
      ["assistant", "tool_use", "edit"],
    ],
  );
  assert.equal(page.parts.at(-2).text, "Painted, all of them.");
  assert.ok(!JSON.stringify(page).includes(SECRET));
  const long = page.parts.find((p) => p.cut);
  assert.equal((await read({ id, src: "archive", part: long.ref })).parts[0].text.length, 60_000);

  const there = await read({ id, time: times.get(early) });
  assert.equal(there.hit, 4, "what the request had asked last");
  // Its questions are known by their places alone.
  const { questions } = (await sessions.questions(new URLSearchParams({ id, src: "archive" }))).body;
  assert.deepEqual(
    questions.map((q) => [q.text.slice(0, 19), q.ref, q.t, q.requests]),
    [
      ["Paint the buoys red", "0", "", 0],
      ["Now the green ones,", "9", "", 0],
    ],
  );
  assert.ok(!JSON.stringify(questions).includes(SECRET));
  assert.deepEqual([(await read({ id, find: "buoy-2" })).hit, (await read({ id, find: "whale" })).found], [6, false]);
  const mark = async () => (await sessions.mark(new URLSearchParams({ id }))).body.mark;
  assert.equal(await mark(), "3:1:0:0");
  send(5, { messages: [user("Paint the buoys red"), ...works(1), ...works(2), user("And the mast")] });
  ledger.merge(rows.slice(-1));
  t.mock.timers.tick(2000);
  assert.equal(await mark(), "4:1:0:0");
  // Read on from where the newest answer began, which this harness did not send back as it was.
  const on = await read({ id, src: "archive", from: String(page.answerAt) });
  assert.deepEqual([page.answerAt, on.start, on.answerAt], [10, 10, 10]);
  const grown = await read({ id });
  assert.deepEqual([grown.head.calls, grown.parts.at(-3).text], [4, "And the mast"]);
});

test("the AI lists what was done under a key and reads a long request step by step, no answer larger than it reads well", async (t) => {
  const { start, newest, other } = harbour(t);
  const { tool, magpie } = start();
  const all = await tool({ mode: "conversations" });
  assert.deepEqual(
    all.conversations.map((c) => [c.routeId, c.key, c.opened, c.requests]),
    [
      [other, "K2", GULLS, 1],
      [newest, "K1", "Paint the buoys red", 3],
    ],
  );
  assert.deepEqual([all.callsOnTheirOwn.count, all.requestsNotKept], [1, 2]);
  assert.match(all.notes.join(" "), /2 requests name no session and are not in magpie's request archive/);
  const mine = await tool({ mode: "conversations", callerKey: "K2" });
  assert.deepEqual([mine.total, mine.conversations[0].routeId, mine.requestsNotKept], [1, other, undefined]);

  const o = await tool({ mode: "outline", routeId: newest });
  assert.deepEqual([o.messages, o.userTexts, o.toolCalls, o.tools.names], [6, 2, { bash: 2 }, ["bash"]]);
  assert.deepEqual(
    o.userText.map((x) => x.ref),
    ["1.1", "6.1"],
  );
  assert.deepEqual(
    o.answer.map((x) => [x.kind, x.text]),
    [
      ["text", "Painted, all of them."],
      ["tool_use", '{ "file": "buoy.txt" }'],
    ],
  );
  const asked = await tool({ mode: "user_text", conversation: all.conversations[1].conversation });
  assert.deepEqual([asked.routeId, asked.entries.length, asked.next], [newest, 2, null]);
  const page = await tool({ mode: "page", routeId: newest, from: "4" });
  assert.deepEqual([page.entries[0].ref, page.entries.at(-1).ref, page.next], ["4.1", "6.1", null]);
  const text = await tool({ mode: "text", routeId: newest, of: "5.1", offset: 100_000 });
  assert.deepEqual([text.chars > 200_000, text.nextOffset], [true, 100_000 + text.text.length]);
  const hits = await tool({ mode: "find", routeId: newest, find: "GREEN" });
  assert.deepEqual([hits.count, hits.hits[0].ref], [1, "6.1"]);
  for (const x of [all, o, asked, page, text, hits]) {
    assert.ok(JSON.stringify(x).length <= RESULT_CHARS && !("cut" in x), x.mode);
    assert.ok(!JSON.stringify(x).includes(SECRET), x.mode);
  }
  assert.equal(await privacyRefusal("how to paint a buoy that is out at sea", "query", magpie), null);
  assert.match(await privacyRefusal(`${GULLS} today`, "query", magpie), /a passage of a session's conversation/);
});

test("what a harness puts in the user's place is not taken for the user's words: summaries, other agents' messages, notices", async (t) => {
  const s = setup(t);
  const texts = (...x) => ({ role: "user", content: x.map((text) => ({ type: "text", text })) });
  const main = s.send(30, {
    messages: [
      texts(
        "This is an automatically generated checkpoint of it.\n\n<compacted-summary>",
        "The harbour is half painted.",
        "</compacted-summary>",
      ),
      { role: "assistant", content: "Going on." },
      texts("Values written like {{NAME_1}} are placeholders", "Use blue for the pier"),
      texts("background job b-1 (bash: paint) finished [status: completed]"),
    ],
  });
  const helper = s.send(20, {
    messages: [
      texts("Agent lead sent a message: ", "Paint only the pier.", "Your final answer is delivered automatically."),
      { role: "assistant", content: "On it." },
    ],
  });
  const { tool, list, read } = s.start();
  const { sessions } = await list();
  assert.deepEqual(
    sessions.map((x) => x.title),
    ["Paint only the pier.", "Use blue for the pier"],
  );
  const o = await tool({ mode: "outline", routeId: main });
  assert.deepEqual(
    [o.userText, o.summaryOfBefore],
    [[{ ref: "3.2", text: "Use blue for the pier" }], { ref: "1.1", chars: 28 }],
  );
  assert.equal((await tool({ mode: "text", routeId: main, of: "1.1" })).text, "The harbour is half painted.");
  const { entries } = await tool({ mode: "user_text", routeId: helper });
  assert.deepEqual(entries, [{ ref: "1.1", from: "agent lead, not the user", text: "Paint only the pier." }]);
  const reported = messagesOf({
    messages: [
      texts(
        "Background subagent pier-1 finished and will do no further work.",
        "Its closing message:",
        "The pier is blue.",
      ),
      texts("Its closing message: is what I want to read"),
    ],
  }).map((m) => m.parts.map((p) => [p.by ?? p.kind, p.text.slice(0, 20)]));
  assert.deepEqual(reported, [
    [
      ["context", "Background subagent "],
      ["pier-1", "The pier is blue."],
    ],
    [["text", "Its closing message:"]],
  ]);
  const { parts } = await read({ id: sessions[0].id });
  assert.deepEqual([parts[0].by, parts[0].kind, parts[1].kind], ["lead", "text", "context"]);

  const kinds = messagesOf({
    messages: [
      texts("This is an automatically generated checkpoint of it.\n\nThe harbour is half painted.", "Now the pier"),
      texts("Current runtime context. This snapshot supersedes earlier ones.\nDirectory: /harbour", "And the mast"),
      texts("[model changed: assistant turns above this point were generated by m1]"),
      texts("Background subagent paint-pier failed before it finished."),
      texts(
        "Time sampled while preparing turn 8, step 1: 2026-12-28T11:10:31Z",
        "Agent a-1 sent a message: The pier is done.",
      ),
    ],
  }).map((m) => m.parts.map((p) => p.name ?? (p.by ? `${p.by}: ${p.text}` : p.kind)));
  assert.deepEqual(
    kinds,
    [["compaction", "text"], ["context", "text"], ["context"], ["context"], ["context", "a-1: The pier is done."]],
    "as it writes them since",
  );
});

test("the pictures of such a conversation are shown, by names that hold as it goes on", async (t) => {
  const { send, start } = setup(t);
  const png = (k) => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, k]).toString("base64");
  const image = (k) => ({ type: "image", source: { type: "base64", media_type: "image/png", data: png(k) } });
  const [call, answer] = works(1);
  const messages = [
    { role: "user", content: [image(1), { type: "text", text: "Paint the buoys like this" }] },
    call,
    answer,
    { role: "user", content: [image(2)] },
  ];
  const first = send(60, { messages });
  const namesIn = (page) => page.parts.flatMap((p) => p.pictures ?? []);
  const { list, sessions } = start();
  await list();
  const at = async (id, name) => (await sessions.picture(new URLSearchParams({ id, name }))).body;
  const id = (await list()).sessions.find((s) => s.id.startsWith("talk-")).id;
  const read = async (from) => (await from.sessions(new URLSearchParams({ id }))).body;
  const names = namesIn(await read({ sessions }));
  assert.equal(names.length, 2);
  assert.deepEqual(
    [await at(id, names[0]), await at(id, names[1])],
    [{ url: `data:image/png;base64,${png(1)}` }, { url: `data:image/png;base64,${png(2)}` }],
  );
  assert.deepEqual(await at(id, `${first}-${"x".repeat(20)}`), { error: "no such picture" });

  send(30, { messages: [...messages, ...works(2)] });
  const later = start();
  await later.list();
  assert.deepEqual(namesIn(await read(later)), names);
});

const SUMMARY = "The user wants the pier painted blue. Planks 1 to 3 are done, and the rail is still to do.";
const ASK = "You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM.";
const said = (text) =>
  streamed(
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
  );
/** As DeepSeek Harness sends it. */
const summed = (text = SUMMARY) => ({
  role: "user",
  content: [
    "This is an automatically generated checkpoint condensing an earlier span.\n\n<compacted-summary>",
    text,
    "</compacted-summary>",
  ].map((x) => ({ type: "text", text: x })),
});
const plank = (k, id = `toolu_01Plank${String(k).padStart(12, "0")}`) => [
  { role: "assistant", content: [{ type: "tool_use", id, name: "bash", input: { command: `paint plank-${k}` } }] },
  { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: `plank ${k} is blue` }] },
];
const PIER = [user("Paint the pier blue"), ...plank(1), ...plank(2), ...plank(3)];
const told = (parts) =>
  parts.map((p) => (p.name === "compaction" ? "summary" : /plank[- ]?\d/.exec(p.text)?.[0] || p.text.slice(0, 20)));

test("a conversation its agent sums up goes on as the same session, read through from its start", async (t) => {
  const { send, start, drop, times } = setup(t);
  const early = send(300, { messages: PIER.slice(0, 5) });
  const asked = send(200, { messages: [...PIER, user(ASK)] }, {}, said(SUMMARY));
  const before = await start().list();
  const { id } = before.sessions[0];
  // The agent keeps the last call beside the summary.
  send(100, { messages: [summed(), ...plank(3), user("And the rail"), ...plank(4)] }, {}, said("The rail is blue."));
  const { list, read, sessions } = start();
  const d = await list();
  assert.deepEqual(
    d.sessions.map((x) => [x.id, x.title, x.calls, x.cost]),
    [[id, "Paint the pier blue", 3, 3]],
  );
  const page = await read({ id });
  const whole = ["Paint the pier blue", "plank-1", "plank 1", "plank-2", "plank 2", "plank-3", "plank 3"];
  const after = ["And the rail", "plank-4", "plank 4", "The rail is blue."];
  assert.deepEqual(told(page.parts), [...whole, "summary", ...after]);
  assert.deepEqual([page.start, page.next, page.head.calls], [0, null, 3]);
  assert.equal(new Set(page.parts.map((p) => p.at)).size, page.parts.length);
  assert.deepEqual(
    page.parts.map((p) => p.at),
    page.parts.map((p) => p.at).toSorted((a, b) => a - b),
  );

  const { questions } = (await sessions.questions(new URLSearchParams({ id, src: "archive" }))).body;
  assert.deepEqual(
    questions.map((q) => q.text),
    ["Paint the pier blue", "And the rail"],
  );
  const placeOf = (text) => page.parts.find((p) => p.text === text).at;
  assert.equal((await read({ id, src: "archive", from: questions[1].ref })).parts[0].text, "And the rail");
  assert.equal((await read({ id, find: "rail blue" })).hit, placeOf("The rail is blue."));
  assert.equal((await read({ id, time: times.get(early) })).hit, page.parts[4].at, "what the first request held");
  const back = await read({ id, src: "archive", before: String(placeOf("And the rail")) });
  assert.deepEqual([told(back.parts), back.start], [[...whole, "summary"], 0]);

  // Once the archive has dropped what was before, the rest is where it was.
  drop(asked);
  const left = await read({ id });
  assert.deepEqual(told(left.parts), ["summary", "plank-3", "plank 3", ...after]);
  assert.deepEqual([left.start, left.parts.at(-1).at], [0, page.parts.at(-1).at]);
});

test("a summary alone ties what follows it to the conversation it is of", async (t) => {
  const { send, start } = setup(t);
  const done = [{ role: "assistant", content: "All planks are blue." }, user("Good")];
  send(200, { messages: [...PIER, ...done, user(ASK)] }, {}, said(SUMMARY));
  // Of what was before, the agent keeps the last words.
  send(100, { messages: [summed(), ...done, user("And the rail"), ...plank(4)] });
  const { list, read } = start();
  const { sessions } = await list();
  assert.deepEqual([sessions.length, sessions[0].title, sessions[0].calls], [1, "Paint the pier blue", 2]);
  assert.deepEqual(told((await read({ id: sessions[0].id })).parts).slice(6, 12), [
    "plank 3",
    "All planks are blue.",
    "Good",
    "summary",
    "And the rail",
    "plank-4",
  ]);
});

test("of calls made at once, a new one is kept where the answer to another is in both", () => {
  const id = (k) => `toolu_01Plank${String(k).padStart(12, "0")}`;
  const use = (k) => ({ role: "assistant", kind: "tool_use", call: id(k), text: `use ${k}` });
  const got = (k) => ({ role: "tool", kind: "tool_result", call: id(k), text: `got ${k}` });
  const text = (said, kind = "text") => ({ role: "assistant", kind, text: said });
  const at = (from, parts) => parts.map((part, k) => ({ at: from + k, part }));
  const joined = joinedParts([
    at(0, [text("start"), use(1), got(1), text("hm", "thinking"), text("so far")]),
    at(100, [text("sum"), use(1), use(2), got(1), text("so far"), got(2), text("so far")]),
  ]);
  assert.deepEqual(
    joined.map((x) => x.part.text),
    ["start", "use 1", "got 1", "hm", "so far", "use 2", "got 2", "so far"],
  );
});

test("what is kept through one summary after another is shown once", () => {
  const text = (said, more = {}) => ({ role: "assistant", kind: "text", text: said, ...more });
  const sum = (k) => text(`sum ${k}`, { kind: "context", name: "compaction" });
  const at = (from, parts) => parts.map((part, k) => ({ at: from + k, part }));
  const joined = joinedParts([
    at(0, [text("start"), text("kept")]),
    at(100, [sum(1), text("kept")]),
    at(200, [sum(2), text("kept"), text("on")]),
    at(300, [sum(2), text("kept"), text("on"), text("and on")]),
  ]);
  assert.deepEqual(
    joined.map((x) => x.part.text),
    ["start", "kept", "sum 1", "sum 2", "on", "and on"],
  );
});

test("requests are followed by the cache each read of the one before, not where two may be meant", () => {
  let at = 0;
  const step = (o) => {
    at += 60_000;
    const x = { who: "k", model: "m", at, end: at + 5000, read: 0, written: 0, out: 100, ...o };
    return { ...x, sent: x.sent ?? x.read + x.written + 2 };
  };
  const told = [
    step({ written: 30_000 }),
    step({ written: 40_000 }),
    step({ read: 30_000, written: 500 }),
    step({ read: 40_000, written: 700 }),
    step({ read: 30_500, written: 100, who: "other" }),
    step({ read: 30_500, written: 100, model: "m2" }),
    step({ read: 30_500, written: 100 }),
    // One whose cache ran out, and a call that sends the same again.
    step({ read: 9000, written: 32_000 }),
    step({ read: 41_000 }),
  ];
  assert.deepEqual(chainsOf(told), [[0, 2, 6], [1, 3], [4], [5], [7], [8]]);

  const blocks = [
    step({ sent: 20_000 }),
    step({ sent: 50_000 }),
    step({ read: 19_456, sent: 21_000 }),
    step({ read: 49_920, sent: 52_000 }),
    // Two of about the same length, and what may be instructions alone.
    step({ sent: 52_050 }),
    step({ read: 51_968, sent: 53_000 }),
    step({ sent: 5000 }),
    step({ read: 4992, sent: 5600 }),
  ];
  assert.deepEqual(chainsOf(blocks), [[0, 2], [1, 3], [4], [5], [6], [7]]);
  const early = step({ written: 30_000 });
  assert.deepEqual(chainsOf([early, { ...early, at: early.at + 1000, read: 30_000 }]), [[0], [1]], "it was not done");
});

test("requests the archive has dropped are put to their conversations by the cache, and to ones named by their time", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { send, start, rows } = setup(t);
  const cached = (read, written) => ({ in: 2, cache_read: read, cache_write: written });
  send(900, null, cached(0, 30_000));
  send(800, null, cached(30_000, 500));
  send(700, null, cached(0, 80_000));
  send(600, null, cached(80_000, 900));
  send(500, null, cached(0, 9000));
  const { list, read, ledger } = start();
  const names = (d) => d.sessions.map((x) => [x.title.replace(/[\d:-]+ [\d:]+$/, "…"), x.calls]);
  const before = await withLang("en", () => list());
  assert.deepEqual(names(before), [
    ["Conversation from …", 2],
    ["Conversation from …", 2],
  ]);
  assert.equal(before.noSessionCalls, 1);
  const { source, why, head } = await read({ id: before.sessions[1].id });
  assert.deepEqual([source, why, head.calls], ["timeline", "dropped", 2]);

  // The next request of the first is kept: what was asked in it names all of them.
  send(400, { messages: PIER }, cached(30_500, 100));
  send(300, null, cached(30_600, 100));
  ledger.merge(rows.slice(-2));
  t.mock.timers.tick(2000);
  const after = await withLang("en", () => list());
  assert.deepEqual(names(after), [
    ["Paint the pier blue", 4],
    ["Conversation from …", 2],
  ]);
  assert.equal(after.sessions[0].id, before.sessions[1].id, "under the id it had");
  assert.equal(told((await read({ id: after.sessions[0].id })).parts)[0], "Paint the pier blue");
});

test("the times an agent writes into a conversation join its parts, not those of one at work meanwhile", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { send, start, rows } = setup(t);
  const cached = (read, written) => ({ in: 2, cache_read: read, cache_write: written });
  const began = (ago) => {
    const at = new Date(Date.now() - ago * 1000).toISOString().slice(0, 19);
    return user(`<system-reminder>\nTime sampled while preparing turn 2, step 1: ${at}+00:00[UTC]\n</system-reminder>`);
  };
  send(9000, null, cached(0, 30_000));
  send(8900, null, cached(30_000, 500));
  send(5000, null, cached(0, 41_000));
  // Another conversation, begun as the second part of this one was and still going at its last.
  send(4999, null, cached(0, 60_000));
  send(4900, null, cached(41_000, 300));
  send(3000, null, cached(0, 45_000));
  const { list, read, ledger } = start();
  const before = await withLang("en", () => list());
  assert.deepEqual(
    before.sessions.map((x) => x.calls),
    [2, 2],
  );
  send(100, { messages: [...PIER, began(9000), began(5000), began(3000), began(100)] }, cached(0, 50_000));
  send(50, null, cached(60_000, 100));
  ledger.merge(rows.slice(-2));
  t.mock.timers.tick(2000);
  const { sessions, noSessionCalls } = await withLang("en", () => list());
  assert.deepEqual(
    sessions.map((x) => [x.title.replace(/[\d:-]+ [\d:]+$/, "…"), x.calls]),
    [
      ["Conversation from …", 2],
      ["Paint the pier blue", 6],
    ],
  );
  assert.equal(noSessionCalls, 0);
  const { parts, head } = await read({ id: sessions[1].id });
  assert.deepEqual([told(parts)[0], head.calls], ["Paint the pier blue", 6]);
  // What another part was listed as leads to it still.
  assert.equal((await read({ id: before.sessions[0].id })).head.calls, 6);
});

test("conversations that share no more than a numbered call, or are of two keys, stay apart", async (t) => {
  const { send, start } = setup(t);
  send(400, { messages: [user("Paint the pier blue"), ...plank(1, "call_0")] });
  send(300, { messages: [user("Mend the nets by the shed"), ...plank(1, "call_0")] });
  send(200, { messages: [user("Oil the winch"), ...plank(2)] });
  send(100, { messages: [summed(), ...plank(2)] }, { callerKeyId: "k2", callerKeyName: "K2" });
  assert.equal((await start().list()).sessions.length, 4);
});

test("conversations are noted over a restart, with the requests the archive has dropped, until conversations are hidden", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  let show = true;
  const { send, start, drop, dir } = setup(t, { show: () => show });
  const file = path.join(dir, "cache", "talks.json");
  const old = [send(300, { messages: PIER.slice(0, 3) }), send(200, { messages: PIER })];
  const { id } = (await start(file).list()).sessions[0];
  t.mock.timers.tick(5000);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  for (const route of old) drop(route);
  const last = send(100, { messages: [summed(), ...plank(3), user("And the rail")] });
  const { list, talks } = start(file);
  assert.deepEqual(
    (await list()).sessions.map((x) => [x.id, x.title, x.calls]),
    [[id, "Paint the pier blue", 3]],
  );
  assert.deepEqual([talks.get(id).routeId, talks.get(talks.get(id).stretches[1].id).id], [last, id]);
  t.mock.timers.tick(5000);
  talks.forget();
  assert.equal(fs.existsSync(file), false);
  assert.equal(talks.get(id), undefined);
  fs.writeFileSync(file, "[]");
  show = false;
  start(file);
  assert.equal(fs.existsSync(file), false);
});

test("a long conversation is paged to its end without a gap", async (t) => {
  const s = setup(t);
  const messages = Array.from({ length: 60 }, (_, k) => [user(`${k} ${"wave ".repeat(200)}`), ...works(k)]).flat();
  const routeId = s.send(10, { messages });
  const { tool } = s.start();
  for (const mode of ["user_text", "page"]) {
    const refs = [];
    let from = "1";
    while (from) {
      const got = await tool({ mode, routeId, from });
      assert.ok(JSON.stringify(got).length <= RESULT_CHARS);
      refs.push(...got.entries.map((e) => e.ref));
      from = got.next;
    }
    assert.deepEqual([refs.length, new Set(refs).size], mode === "page" ? [300, 300] : [60, 60], mode);
  }
  const o = await tool({ mode: "outline", routeId });
  assert.deepEqual([o.userTexts, o.userText.length], [60, 25]);
  assert.match(o.note, /35 of the user's texts between/);
});

test("nothing is read while conversation content is off, and a request without a copy says why", async (t) => {
  const off = harbour(t, { show: () => false }).start();
  assert.match((await off.tool({ mode: "conversations" })).error, /turned off/);
  assert.equal((await off.list()).sessions.length, 0);
  const s = setup(t, { settings: {} });
  const routeId = s.send(10, null);
  const { tool } = s.start();
  assert.match((await tool({ mode: "outline", routeId })).error, /turn on "Request archive".*named no session/);
  assert.match((await tool({ mode: "outline", routeId: 9 })).error, /No request in this period has route number 9/);
  assert.match((await tool({ mode: "outline" })).error, /Give the routeId/);
});
