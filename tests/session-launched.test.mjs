// Which session launched another: told by the temporary file a session's first question names and the command that named
// it before, from magpie's recordings, and shown in the sessions list and in the session that did.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { AiStore } from "../src/server/ai/index.ts";
import { ConfigStore } from "../src/server/config.ts";
import { createOps } from "../src/server/ops.ts";
import { RecordingIndex } from "../src/server/recordings.ts";
import { createLaunches } from "../src/server/sessions/launched.ts";
import { atNoon, ledgerOf, req, stubMagpie } from "./fixtures.mjs";
import { recordLine, writeMagpieSettings } from "./session-fixture.ts";

const MIN = 60_000;
const WORK = "/private/tmp/claude-502/s/1/work";
const said = (text) => ({ role: "user", kind: "text", text });
const ran = (command) => ({ role: "assistant", kind: "tool_use", name: "Bash", text: JSON.stringify({ command }) });

/** Records `requests`, each [session, minute, what was said, what was run, more of its row], and gives their ledger. */
function record(t, requests, { on = true, begin = Date.now() - 120 * MIN } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insights-launched-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const recordings = path.join(dir, "recordings");
  const settingsFile = path.join(dir, "settings.json");
  writeMagpieSettings(settingsFile, on);
  const rows = requests.map(([session, minute, words, command, more = {}]) => {
    const time = begin + minute * MIN;
    const file = path.join(recordings, new Date(time).toISOString().slice(0, 10), session, "turns.jsonl");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const input = words ? [said(words)] : [];
    fs.appendFileSync(file, recordLine({ session, time, input, output: command ? [ran(command)] : [] }));
    return req(time, { agent: "claude", session, cost: 1, ...more });
  });
  return { dir, recordings, settingsFile, rows };
}

const task = (name) => `Read ${WORK}/common.md first, then ${WORK}/${name}.md, and do what it says.`;
const launch = (name) => `cat > ${WORK}/${name}.md && agent start "$(cat ${WORK}/${name}.md)"`;

/** A session that launches two others, one of which launches a third; and one that only shares their common file. */
const FLEET = [
  ["main", 0, "Mend the whole fleet", `cat > ${WORK}/common.md`],
  ["main", 1, "", launch("nets")],
  ["nets", 1.5, task("nets"), `cat ${WORK}/common.md ${WORK}/nets.md`],
  ["main", 2, "", launch("sails")],
  ["sails", 2.5, task("sails"), launch("ropes")],
  ["ropes", 3, task("ropes"), "ls"],
  ["alone", 40, task("anchor"), "ls"],
  ["asks", 41, "Where is the lighthouse?", "ls"],
];

const launchesOver = ({ recordings, settingsFile, rows }, { remote = false, shown = true } = {}) => {
  const ledger = ledgerOf(rows);
  return createLaunches({
    ledger: () => ledger,
    magpie: { remote },
    showText: () => shown,
    index: new RecordingIndex(recordings),
    settingsFile,
  });
};
const all = ["main", "nets", "sails", "ropes", "alone", "asks"];

test("a session is launched by the one whose command named its task file last before it began", async (t) => {
  const launches = launchesOver(record(t, FLEET));
  assert.equal(launches.want(all), true);
  await launches.idle();
  assert.deepEqual(
    all.map((id) => launches.topOf(id)),
    ["", "main", "main", "main", "", ""],
  );
  assert.deepEqual(launches.under("main").sort(), ["nets", "ropes", "sails"]);
  assert.equal(launches.want(all), false, "each is looked for once");
});

test("a session of another gateway key, or whose file was named long before, was launched by none", async (t) => {
  const other = { callerKeyId: "k2", callerKeyName: "Desk" };
  const launches = launchesOver(
    record(t, [
      ["main", 0, "Mend the whole fleet", launch("nets")],
      ["nets", 0.5, task("nets"), "ls", other],
      ["main", 1, "", launch("sails")],
      ["sails", 20, task("sails"), "ls"],
    ]),
  );
  launches.want(["nets", "sails"]);
  await launches.idle();
  assert.deepEqual([launches.topOf("nets"), launches.topOf("sails")], ["", ""]);
});

test("nothing is looked for where conversations are hidden, magpie is on another machine or records nothing", async (t) => {
  const recorded = record(t, FLEET);
  assert.equal(launchesOver(recorded, { shown: false }).want(all), false);
  assert.equal(launchesOver(recorded, { remote: true }).want(all), false);
  const off = launchesOver(record(t, FLEET, { on: false }));
  off.want(all);
  await off.idle();
  assert.equal(off.topOf("nets"), "");
});

/** The page's list and sessions over what `record` gives, and a wait for an answer that is `done`. */
function pageOver({ dir, recordings, settingsFile, rows }) {
  const ops = createOps({
    magpie: stubMagpie(),
    ledger: ledgerOf(rows),
    source: "",
    aiModel: "",
    magpieBin: "",
    aiStore: new AiStore(20),
    configStore: new ConfigStore({ file: path.join(dir, "config.json"), defaults: {} }),
    onUrlChanged: null,
    sessions: { bin: "", recordings, settingsFile },
  });
  const view = async (q) =>
    (await ops.table.view({ q: new URLSearchParams(`view=requests&mode=sessions&period=today&${q}`) })).body;
  const settled = async (read, done) => {
    for (let k = 0; k < 100; k++) {
      const got = await read();
      if (done(got)) return got;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error("not settled");
  };
  return { ops, view, settled };
}

test("the list leaves a launched session to the one that launched it, a search finds it, and each leads to the other", async (t) => {
  atNoon(t);
  const recorded = record(t, [
    ...FLEET,
    ...all.flatMap((id) => [
      [id, 50, "", "ls"],
      [id, 51, "", "ls"],
    ]),
  ]);
  const { ops, view, settled } = pageOver(recorded);
  assert.equal((await view("sort=cost")).partial, true, "asked for again while it is looked for");
  const { data } = await settled(
    () => view("sort=cost"),
    (v) => !v.partial,
  );
  assert.deepEqual(data.sessions.map((s) => s.id).sort(), ["alone", "asks", "main"]);
  assert.deepEqual(data.sessions.find((s) => s.id === "main").launched, { n: 3, cost: 9 });
  assert.equal(data.sessionTotal, 3);
  assert.ok((await view("q=nets")).data.sessions.some((s) => s.id === "nets"));

  const agents = await settled(
    async () => (await ops.table.agents({ q: new URLSearchParams("id=main") })).body,
    (a) => !a.naming,
  );
  assert.deepEqual(agents.launched.map((x) => [x.title, x.requests, x.cost]).sort(), [
    ["nets", 3, 3],
    ["ropes", 3, 3],
    ["sails", 3, 3],
  ]);
  const head = async (id) => (await ops.table.session({ q: new URLSearchParams({ id }) })).body.head;
  assert.deepEqual((await head("main")).launched, { n: 3, cost: 9 });
  assert.deepEqual((await head("ropes")).parent, { id: "main", title: "Mend the whole fleet" });
  assert.equal((await head("alone")).parent, undefined);
});

test("the latest first, a session of the range counts those it launched in the range, as in any other order", async (t) => {
  atNoon(t);
  const day = 24 * 60;
  const more = (id, from) => [1, 2].map((k) => [id, from + k, "", "ls"]);
  const recorded = record(
    t,
    [
      ["main", 0, "Mend the whole fleet", launch("ropes")],
      ["ropes", 0.5, task("ropes"), "ls"],
      ...more("ropes", 1),
      ["main", day, "", launch("nets")],
      ["nets", day + 0.5, task("nets"), "ls"],
      ...more("nets", day + 1),
      ...more("main", day + 1),
    ],
    { begin: Date.now() - 26 * 60 * MIN },
  );
  const { view, settled } = pageOver(recorded);
  for (const sort of ["recent", "cost"]) {
    const { data } = await settled(
      () => view(`sort=${sort}`),
      (v) => !v.partial,
    );
    assert.deepEqual(
      data.sessions.map((s) => [s.id, s.launched]),
      [["main", { n: 1, cost: 3 }]],
      sort,
    );
  }
});

test("a launcher of a request or two stays in the list for what it launched, and the tab counts it", async (t) => {
  atNoon(t);
  const recorded = record(t, [
    ["main", 0, "Mend the whole fleet", launch("nets")],
    ["main", 1, "", "ls"],
    ["nets", 1.5, task("nets"), "ls"],
    ...[2, 3, 4].map((k) => ["nets", k, "", "ls"]),
    ["asks", 5, "Where is the lighthouse?", "ls"],
  ]);
  const { view, settled } = pageOver(recorded);
  const { data } = await settled(
    () => view("sort=cost"),
    (v) => !v.partial,
  );
  assert.deepEqual(
    data.sessions.map((s) => [s.id, s.launched]),
    [["main", { n: 1, cost: 4 }]],
  );
  assert.deepEqual([data.sessionTotal, data.brief.n], [1, 1]);
});

test("a session at work today stays in today's list, though its launcher rests since yesterday", async (t) => {
  atNoon(t);
  const recorded = record(
    t,
    [
      ["main", 0, "Mend the whole fleet", "ls"],
      ["main", 1, "", "ls"],
      ["main", 2, "", launch("nets")],
      ["nets", 2.5, task("nets"), "ls"],
      ...[1, 2, 3].map((k) => ["nets", 24 * 60 + k, "", "ls"]),
    ],
    { begin: Date.now() - 26 * 60 * MIN },
  );
  const { view, settled } = pageOver(recorded);
  const { data } = await settled(
    () => view("sort=recent"),
    (v) => !v.partial,
  );
  assert.deepEqual(
    data.sessions.map((s) => [s.id, Boolean(s.earlier), s.launched]),
    [
      ["nets", false, undefined],
      ["main", true, undefined],
    ],
  );
});

test("once conversations are hidden nothing tells which session launched which", async (t) => {
  atNoon(t);
  const { ops, view, settled } = pageOver(record(t, [...FLEET, ["nets", 50, "", "ls"], ["nets", 51, "", "ls"]]));
  await settled(
    () => view("sort=cost"),
    (v) => !v.partial,
  );
  const head = async (id) => (await ops.table.session({ q: new URLSearchParams({ id }) })).body.head;
  assert.equal((await head("nets")).parent.id, "main");
  await ops.table["save-settings"]({ q: new URLSearchParams(), body: { showConversation: false } });
  assert.equal((await head("nets")).parent, undefined);
  assert.equal((await head("main")).launched, undefined);
  assert.deepEqual((await ops.table.agents({ q: new URLSearchParams("id=main") })).body.launched, []);
  await ops.table["save-settings"]({ q: new URLSearchParams(), body: { showConversation: true } });
  await settled(
    () => view("sort=cost"),
    (v) => !v.partial,
  );
  assert.equal((await head("nets")).parent.id, "main", "looked for again");
});
