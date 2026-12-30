// What sessions and subagents are called in the views that rank them: by magpie's titles and the notes agents keep, by
// magpie's recordings of the gateway where there are none, and not at all once conversations are hidden.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { AiStore } from "../src/server/ai/index.ts";
import { ConfigStore } from "../src/server/config.ts";
import { createOps } from "../src/server/ops.ts";
import { RecordingIndex } from "../src/server/recordings.ts";
import { askedText } from "../src/server/sessions/asked.ts";
import { askedName, createNamer, nameOf, namesOf, saidIn, taskFiles } from "../src/server/sessions/names.ts";
import { HOUR, ledgerOf, req, stubMagpie } from "./fixtures.mjs";
import { recordLine, writeFakeMagpie, writeMagpieSettings } from "./session-fixture.ts";

const KEY = `sk-${"n4me".repeat(6)}`;
const MIN = 60_000;
const said = (text) => ({ role: "user", kind: "text", text });
const answer = (text) => ({ role: "assistant", kind: "text", text });

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insights-names-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("a message is read without what the agent put in it, and what the agent sent alone says nothing", () => {
  assert.equal(
    askedText(`<system-reminder>rules</system-reminder>\nMend the net with ${KEY}`),
    "Mend the net with sk-***",
  );
  assert.equal(askedText("Mend the net\n<ide_selection>cut short"), "Mend the net");
  assert.equal(askedText("Is <b>this</b> bold?"), "Is <b>this</b> bold?", "tags of the user's own stay");
  assert.equal(askedText("[Workflow harness — computed task] How to answer:\n  Look for leaks"), "Look for leaks");
  for (const alone of [
    "quota",
    "Warmup",
    "This session is being continued from a previous conversation that ran out of context.",
    "# AGENTS.md instructions for /work",
    "<system-reminder>rules</system-reminder>",
    "[SUGGESTION MODE: Suggest what the user might type next]",
    "The user stepped away and is coming back. Recap in a sentence.",
    "CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.",
    "Base directory for this skill: /home/ada/.claude/skills/nets",
    "(Re-invocation of /verify — the skill instructions were previously loaded)",
  ])
    assert.equal(askedText(alone), "", alone);
  assert.equal(askedText("The quota page is slow"), "The quota page is slow");
  assert.equal(
    askedText("# Files mentioned by the user:\n\n## net.png: /tmp/net.png\n\n## My request:\nMend the net"),
    "Mend the net",
  );
  assert.equal(
    askedText("<task>\n&lt;task-notification&gt;done&lt;/task-notification&gt;\nMend it"),
    "<task>\n\nMend it",
  );
});

test("a name is the first line that says something, without its marks and cut to length", () => {
  assert.equal(nameOf("\n---\n## Mend   the net\nand then the boat"), "Mend the net");
  assert.equal(nameOf("Repository: /home/ada/boats\nFind the leak"), "Find the leak");
  assert.equal(nameOf("Repository: /home/ada/boats"), "Repository: /home/ada/boats", "where no other line says more");
  assert.equal(nameOf("***\n\n"), "");
  assert.equal(nameOf("x".repeat(200)).length, 80);
  assert.ok(nameOf("x".repeat(200)).endsWith("…"));
  assert.equal(nameOf("x".repeat(200), 300), "x".repeat(200));
});

test("a session is called by the file its task is in, a path by its file, and a line that is only a tag by nothing", () => {
  const dir = "/private/tmp/agent/work";
  assert.deepEqual(taskFiles(`Read ${dir}/common.md first, then ${dir}/mend-net.md. See ${dir}/shot.png and ${dir}`), [
    "common.md",
    "mend-net.md",
  ]);
  assert.deepEqual(taskFiles("Read /home/ada/boats/plan.md"), [], "a file of the user's own is no task");
  assert.equal(askedName(`Read ${dir}/common.md first, then ${dir}/mend-net.md.\nWork alone.`), "mend-net");
  assert.equal(askedName(`Read ${dir}/mend-net.md and do it`), "Read mend-net.md and do it");
  assert.equal(askedName("Why is /home/ada/boats/src/net.ts slow?"), "Why is net.ts slow?");
  assert.equal(nameOf("<task>\nMend the net\n</task>"), "Mend the net");
  assert.equal(nameOf("Look at [the harbour](https://example.com/harbour) now"), "Look at the harbour now");
});

test("a request of Claude Code's for a title gives the title it was answered with, in JSON or plain", () => {
  const ask = said("<session>Mend the net, please</session>");
  const record = (parts) => ({ parts });
  const output = (text) => ({ ...answer(text), output: true });
  assert.deepEqual(saidIn(record([ask, output('{"title":"Net repair"}')])), {
    title: "Net repair",
    text: "Mend the net, please",
  });
  assert.equal(saidIn(record([ask, output("Net repair")])).title, "Net repair");
  assert.deepEqual(saidIn(record([said("quota"), said("Mend the net"), output("Done")])), {
    title: "",
    text: "Mend the net",
  });
  assert.deepEqual(saidIn(record([output("Done")])), { title: "", text: "" });
});

test("subagents whose tasks begin alike go by where they part, and the same tasks are numbered", () => {
  const names = (tasks) => [...namesOf(new Map(Object.entries(tasks))).values()];
  const same = "Review the change in the harbour module as an independent reader.";
  assert.deepEqual(names({ a: `${same}\n\nAngle: the ropes`, b: `${same}\n\nAngle: the anchors`, c: "Count gulls" }), [
    "…Angle: the ropes",
    "…Angle: the anchors",
    "Count gulls",
  ]);
  assert.deepEqual(names({ a: "Read the logs of pier 11", b: "Read the logs of pier 12" }), [
    "Read the logs of pier 11",
    "Read the logs of pier 12",
  ]);
  assert.deepEqual(names({ a: same, b: same, c: same }), [same, `#2 ${same}`, `#3 ${same}`]);
});

/** A namer over `rows`, with magpie's list of sessions as `list` gives it and its recordings in `dir`. */
function namerOver(
  dir,
  rows,
  { list = async () => ({ ok: false }), chatTitle, remote = false, shown = true, file } = {},
) {
  const ledger = ledgerOf(rows);
  let asked = 0;
  const namer = createNamer({
    ledger: () => ledger,
    magpie: { remote },
    sessions: {
      list: () => {
        asked++;
        return list();
      },
    },
    showText: () => shown,
    chatTitle,
    index: new RecordingIndex(path.join(dir, "recordings")),
    settingsFile: path.join(dir, "settings.json"),
    file,
  });
  const read = async (sessions, subagents) => {
    const reading = namer.want({ sessions, subagents });
    await namer.idle();
    return reading;
  };
  const named = () => ({
    sessions: Object.fromEntries(ledger.titles.sessions),
    subagents: Object.fromEntries(ledger.titles.subagents),
  });
  const whole = (id) => ledger.titles.whole?.get(id);
  return { ledger, namer, read, named, whole, asked: () => asked, show: (on) => (shown = on) };
}

test("names are kept over a restart, and gone once conversations are hidden", async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "kept", "names.json");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const over = (o) => namerOver(dir, [req(Date.now() - HOUR, { session: "chat" })], { file, ...o });
  const first = over({ chatTitle: () => "Cost of the harbour" });
  await first.read(["chat"], []);
  t.mock.timers.tick(5000);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const next = over();
  assert.equal(await next.read([], []), false);
  assert.deepEqual(next.named().sessions, { chat: "Cost of the harbour" }, "though nothing tells it any more");
  over({ shown: false });
  assert.equal(fs.existsSync(file), false);
  next.namer.forget();
  assert.deepEqual(next.named().sessions, {});
});

test("names come from magpie's titles, the assistant's chats and Claude Code's notes, and are read once", async (t) => {
  const dir = tempDir(t);
  const at = Date.now() - HOUR;
  const file = path.join(dir, "s1.jsonl");
  fs.mkdirSync(path.join(dir, "s1", "subagents"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "s1", "subagents", "agent-a1.meta.json"),
    JSON.stringify({ description: "Find the leak", agentType: "Explore" }),
  );
  const own = { agent: "claude", session: "s1" };
  const n = namerOver(
    dir,
    [
      req(at, own),
      req(at + MIN, { ...own, subagent: "a1" }),
      req(at + 2 * MIN, { ...own, subagent: "a2" }),
      req(at, { session: "chat" }),
    ],
    {
      list: async () => ({ ok: true, value: [{ id: "s1", agent: "claude", title: "Mend the net", file }] }),
      chatTitle: (id) => (id === "chat" ? "Cost of the harbour" : ""),
    },
  );
  const version = n.ledger.version;
  // The session of a subagent is named with it.
  assert.equal(await n.read(["chat"], ["a1", "a2"]), true);
  assert.deepEqual(n.named(), {
    sessions: { chat: "Cost of the harbour", s1: "Mend the net" },
    subagents: { a1: "Find the leak" },
  });
  assert.ok(n.ledger.changedSince(version, []), "every view is built again with the names");
  assert.equal(await n.read(["chat", "s1"], ["a1", "a2"]), false, "one without a name is not looked for again at once");
  assert.equal(n.asked(), 1);
});

/** Writes `records`, [session, time, input, output, model], as magpie's recordings of the gateway, turned on. */
function writeRecordings(dir, records) {
  writeMagpieSettings(path.join(dir, "settings.json"), true);
  for (const [session, time, input, output, model] of records) {
    const file = path.join(dir, "recordings", new Date(time).toISOString().slice(0, 10), session, "turns.jsonl");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, recordLine({ session, time, model, input: input.map(said), output: output.map(answer) }));
  }
}

/** Two sessions on other computers: one titled by Claude Code with a subagent, one that only has what was asked. */
function elsewhere(dir) {
  const at = Date.now() - 2 * HOUR;
  const small = "claude/m-small";
  writeRecordings(dir, [
    ["s1", at, ["quota"], []],
    ["s1", at + MIN, ["Please mend the net"], ["Looking"]],
    ["s1", at + 2 * MIN, ["<session>Please mend the net</session>"], ['{"title":"Net repair"}']],
    ["s1", at + 3 * MIN, ["Find the leak in the net"], ["Found"], small],
    ["s2", at, [`Count the gulls ${KEY}`], ["Nine"]],
  ]);
  const row = (session, time, more) => req(time + 2, { agent: "claude", session, req: "claude/m1", ...more });
  return [
    row("s1", at),
    row("s1", at + MIN),
    row("s1", at + 2 * MIN),
    row("s1", at + 3 * MIN, { req: small, model: "m-small", subagent: "a1" }),
    row("s2", at),
  ];
}
const RECORDED = {
  sessions: { s1: "Net repair", s2: "Count the gulls sk-***" },
  subagents: { a1: "Find the leak in the net" },
};

test("where magpie has none of the agents' files, names come from its recordings of the gateway", async (t) => {
  const dir = tempDir(t);
  const rows = elsewhere(dir);
  const n = namerOver(dir, rows);
  await n.read(["s2"], ["a1"]);
  assert.deepEqual(n.named(), RECORDED);

  const far = namerOver(dir, rows, { remote: true });
  await far.read(["s2"], ["a1"]);
  assert.deepEqual(far.named(), { sessions: {}, subagents: {} }, "the recordings here are not another magpie's");
  writeMagpieSettings(path.join(dir, "settings.json"), false);
  const off = namerOver(dir, rows);
  await off.read(["s2"], ["a1"]);
  assert.deepEqual(off.named(), { sessions: {}, subagents: {} }, "with recording off, what was kept is left alone");
});

test("a session is not called by what its subagent was asked, but by a recap where its user is not heard", async (t) => {
  const dir = tempDir(t);
  const at = Date.now() - 2 * HOUR;
  const small = "claude/m-small";
  const recap = "The user stepped away and is coming back. Recap in one sentence.";
  writeRecordings(dir, [
    ["s3", at, ["Find the leak in the net"], ["Found"], small],
    ["s3", at + MIN, ["<transcript>", '{"user":"Mend it"}'], ["no"]],
    ...Array.from({ length: 10 }, (_, k) => ["s3", at + (k + 2) * MIN, [], ["Working"]]),
    ["s3", at + 20 * MIN, [recap], ["Mending the nets; the sails are next."]],
    ["s3", at + 21 * MIN, ["The coordinator sent a message while you were working:\nCome home"], ["Yes"], small],
  ]);
  const own = { agent: "claude", session: "s3", req: "claude/m1" };
  const rows = [
    req(at + 2, { ...own, req: small, model: "m-small", subagent: "a3" }),
    ...Array.from({ length: 11 }, (_, k) => req(at + (k + 1) * MIN + 2, own)),
    req(at + 20 * MIN + 2, own),
  ];
  const n = namerOver(dir, rows);
  await n.read(["s3"], ["a3"]);
  assert.deepEqual(n.named(), {
    sessions: { s3: "Mending the nets; the sails are next." },
    subagents: { a3: "Find the leak in the net" },
  });
});

test("sessions asked by one template go by where they part, in a list alone, and one named before keeps its name", async (t) => {
  const dir = tempDir(t);
  const at = Date.now() - 2 * HOUR;
  const rules = "Check the boats before they leave, one by one, and write down each fault.\n\nThe rules follow.\n";
  const asks = { s5: `${rules}Boat: Gull`, s6: `${rules}Boat: Tern`, s7: "Where is the lighthouse?" };
  const ids = Object.keys(asks);
  writeRecordings(
    dir,
    ids.map((id, k) => [id, at + k * MIN, [asks[id]], ["Looking"]]),
  );
  const n = namerOver(
    dir,
    ids.map((id, k) => req(at + k * MIN + 2, { agent: "claude", session: id, req: "claude/m1" })),
  );
  await n.read(["s5"], []);
  assert.match(n.named().sessions.s5, /^Check the boats/, "none like it yet");
  await n.read(["s6", "s7"], []);
  const { s5, ...later } = n.named().sessions;
  assert.match(s5, /^Check the boats/);
  assert.deepEqual(later, { s6: "…Boat: Tern", s7: "Where is the lighthouse?" });
  assert.match(n.whole("s6"), /^Check the boats before they leave/);
});

test("with conversations hidden no name is read or kept, one being read included, and they come back once shown", async (t) => {
  const dir = tempDir(t);
  const n = namerOver(dir, elsewhere(dir));
  await n.read(["s2"], ["a1"]);
  n.show(false);
  n.namer.forget();
  assert.deepEqual(n.named(), { sessions: {}, subagents: {} });
  assert.equal(await n.read(["s2"], ["a1"]), false);
  assert.equal(n.asked(), 1);

  n.show(true);
  n.namer.want({ sessions: ["s2"], subagents: ["a1"] });
  n.show(false);
  n.namer.forget();
  await n.namer.idle();
  assert.deepEqual(n.named(), { sessions: {}, subagents: {} });

  n.show(true);
  assert.equal(await n.read(["s2"], ["a1"]), true, "read again at once");
  assert.deepEqual(n.named(), RECORDED);
});

test("Usage split by subagent names each with its session, for the filters too, until conversations are hidden", async (t) => {
  const dir = tempDir(t);
  const { bin } = writeFakeMagpie(dir, {
    "claude:s1": { title: "Mend the net", path: path.join(dir, "s1.jsonl"), parts: [said("Mend the net")] },
  });
  fs.mkdirSync(path.join(dir, "s1", "subagents"), { recursive: true });
  fs.writeFileSync(path.join(dir, "s1", "subagents", "agent-a1.meta.json"), '{"description":"Find the leak"}');
  const at = Date.now() - 2 * 24 * HOUR;
  const own = { agent: "claude", session: "s1" };
  const ledger = ledgerOf([req(at, own), req(at + MIN, { ...own, subagent: "a1", cost: 3 })]);
  const configStore = new ConfigStore({ file: path.join(dir, "config.json"), defaults: {} });
  const ops = createOps({
    magpie: stubMagpie({ remote: false }),
    ledger,
    source: "",
    aiModel: "",
    magpieBin: "",
    aiStore: new AiStore(20),
    configStore,
    onUrlChanged: null,
    sessions: { bin, recordings: "", settingsFile: "" },
  });
  const view = async () =>
    (await ops.table.view({ q: new URLSearchParams("view=usage&period=7d&trend=subagent&subagent=a1") })).body;
  const settled = async () => {
    for (let k = 0; k < 100; k++) {
      const page = await view();
      if (!page.partial) return page;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.fail("the names never came");
  };
  assert.equal((await view()).partial, true, "asked for again shortly, as its names follow");
  const page = await settled();
  const item = ({ data }) => data.trend.items.map((x) => [x.id, x.name, x.extra, x.session]);
  assert.deepEqual(item(page), [["a1", "Find the leak", "Mend the net", "s1"]]);
  assert.deepEqual(page.named, { a1: "Find the leak" });
  assert.deepEqual(page.data.trend.subagents, {
    count: 1,
    cost: 3,
    sessions: 1,
    top: { id: "s1", name: "Mend the net", cost: 3 },
  });

  await ops.table["save-settings"]({ q: new URLSearchParams(), body: { showConversation: false } });
  const hidden = await view();
  assert.deepEqual(item(hidden), [["a1", "a1", "s1", "s1"]]);
  assert.equal(hidden.named, undefined);
  assert.ok(!JSON.stringify(hidden).includes("Mend the net"));
});
