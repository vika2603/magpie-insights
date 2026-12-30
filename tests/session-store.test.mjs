// What the plugin keeps of sessions from magpie's request archive (src/server/sessions/store.ts): each thing once, masked
// and packed, shown once the archive has let go of it, the oldest deleted first past the size allowed.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ConfigStore } from "../src/server/config.ts";
import { HeldReader } from "../src/server/sessions/heldReader.ts";
import { SessionStore } from "../src/server/sessions/store.ts";
import { sessionTurns } from "../src/server/sessions/turns.ts";
import { ledgerOf, req } from "./fixtures.mjs";

const KEY = `sk-${"m4sk".repeat(6)}`;
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const MIN = 60_000;

const text = (words) => ({ type: "text", text: words });
const user = (...content) => ({ role: "user", content });
const model = (...content) => ({ role: "assistant", content });
const use = (id, command) => ({ type: "tool_use", id, name: "Bash", input: { command } });
const result = (id, words) => ({ type: "tool_result", tool_use_id: id, content: words });
const image = { type: "image", source: { type: "base64", media_type: "image/png", data: PNG } };

function setUp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insights-store-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const [kept, archive] = [path.join(dir, "kept"), path.join(dir, "archive")];
  const rows = [];
  const state = { ledger: ledgerOf([]), limit: 1 << 30, may: true };
  /** A request of `session` with `messages`, archived and in the ledger. */
  const send = (session, messages, { ago = 5, subagent } = {}) => {
    const time = Date.now() - ago * MIN;
    const at = new Date(time).toISOString();
    const route = rows.length + 1;
    const file = path.join(archive, at.slice(0, 10), `${at.slice(11, 19).replaceAll(":", "")}-${route}.json`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const call = { id: route, route };
    fs.writeFileSync(file, JSON.stringify({ call, request: { body: JSON.stringify({ messages }) }, response: {} }));
    rows.push(req(time, { session, route_id: route, agent: "claude", ...(subagent ? { subagent } : {}) }));
    state.ledger = ledgerOf(rows);
  };
  const open = () =>
    new SessionStore({
      dir: kept,
      archive,
      ledger: () => state.ledger,
      may: () => state.may,
      limit: () => state.limit,
    });
  const files = () =>
    fs.existsSync(kept)
      ? fs
          .readdirSync(kept, { recursive: true, withFileTypes: true })
          .filter((x) => x.isFile())
          .map((x) => path.join(x.parentPath, x.name))
      : [];
  return { kept, archive, state, send, open, files };
}

const LONG = "a plank and a rope ".repeat(200);
const talk = [
  user(text("Mend the net [Image #1]"), image),
  model(text("I look"), use("a", "ls")),
  user(result("a", LONG)),
  model(use("b", "cat key")),
  user(result("b", `The key is ${KEY}`)),
];

test("what the archive has of a session is kept once, masked, and shown when the archive has let go of it", async (t) => {
  const { archive, state, send, open, files } = setUp(t);
  send("s", talk);
  send("s", [user(text("Look at the hull")), model(use("c", "ls")), user(result("c", "a hole"))], { subagent: "x" });
  const store = open();
  await store.run();
  const size = await store.used();
  assert.ok(size > 0);
  assert.equal(
    size,
    files().reduce((sum, x) => sum + fs.statSync(x).size, 0),
  );
  for (const x of files()) assert.equal(fs.statSync(x).mode & 0o777, 0o600);
  const before = files().length;
  send("s", [...talk, model(text("Done"))], { ago: 4 });
  const again = open();
  await again.run();
  assert.equal(files().length, before);
  const notes = await again.notes("s", "");
  assert.equal(new Set(notes.map((x) => x.id)).size, notes.length, "each once, after a new start too");
  assert.ok(!JSON.stringify(notes).includes(KEY));

  fs.rmSync(archive, { recursive: true });
  const reader = new HeldReader({ archive, settingsFile: "" }, again);
  const turns = sessionTurns(state.ledger, "s");
  const own = turns.filter((x) => !x.subagent);
  const part = (at, role, kind, words) => ({ at, role, kind, text: words });
  const call = (at, command) => part(at, "assistant", "tool_use", JSON.stringify({ command }));
  const { parts } = await reader.fill(
    "s",
    [part(0, "user", "text", "Mend the net [Image #1]"), part(0, "assistant", "text", "I look"), call(0, "ls")],
    own,
  );
  assert.ok(parts[2].result.text.startsWith("a plank"));
  assert.ok(parts[2].result.cut > 0);
  assert.equal((await reader.whole("s", own, parts[2].result.ref)).text, LONG);
  assert.equal(await reader.read("s", parts[0].pictures[0], turns, undefined), `data:image/png;base64,${PNG}`);
  assert.equal(await reader.read("other", parts[0].pictures[0], turns, undefined), null, "of another session");
  const sub = await reader.fill(
    "s",
    [call(0, "ls")],
    turns.filter((x) => x.subagent),
  );
  assert.equal(sub.parts[0].result.text, "a hole", "each agent's own");
});

test("a write that was cut short is given up, and what comes after it is found", async (t) => {
  const { send, open, files } = setUp(t);
  send("s", talk);
  await open().run();
  const [file] = files().filter((x) => x.endsWith(".notes"));
  const whole = fs.statSync(file).size;
  fs.appendFileSync(file, Buffer.from([0, 0, 9, 9, 1, 2, 3]));
  const store = open();
  const had = (await store.notes("s", "")).length;
  send("s", [...talk, model(use("d", "date")), user(result("d", "noon"))], { ago: 4 });
  await store.run();
  const notes = await store.notes("s", "");
  assert.ok(fs.statSync(file).size > whole);
  assert.ok(notes.length > had);
  assert.ok(notes.some((x) => x.text === "noon"));
});

test("past the size allowed the oldest goes first, and with none allowed all of it", async (t) => {
  const { kept, state, send, open } = setUp(t);
  const folder = (day, name, bytes, age) => {
    const at = path.join(kept, day, name);
    fs.mkdirSync(at, { recursive: true });
    fs.writeFileSync(path.join(at, "x.notes"), Buffer.alloc(bytes));
    fs.utimesSync(at, new Date(Date.now() - age * MIN), new Date(Date.now() - age * MIN));
  };
  folder("2026-01-01", "b", 4000, 10);
  folder("2026-01-01", "a", 4000, 20);
  folder("2026-01-02", "c", 4000, 5);
  state.limit = 10_000;
  const store = open();
  await store.run();
  const left = () => fs.readdirSync(kept, { recursive: true }).filter((x) => x.endsWith(".notes"));
  assert.deepEqual(left().sort(), ["2026-01-01/b/x.notes", "2026-01-02/c/x.notes"]);
  assert.equal(await store.used(), 8000);

  state.may = false;
  send("s", talk);
  await store.run();
  assert.equal(await store.used(), 8000, "nothing is read while conversations are hidden");
  state.limit = 0;
  await store.run();
  assert.deepEqual([fs.existsSync(kept), await store.used()], [false, 0]);
  assert.deepEqual(await store.notes("s", ""), []);
});

test("the size to keep is one of those offered, none by default", (t) => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "insights-keep-")), "config.json");
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  const config = new ConfigStore({ file, defaults: {} });
  assert.equal(config.publicView().keepGb, 0);
  config.save({ keepGb: 5 });
  assert.equal(new ConfigStore({ file, defaults: {} }).publicView().keepGb, 5);
  config.save({ keepGb: 7 });
  assert.equal(config.publicView().keepGb, 0);
  assert.equal(new ConfigStore({ file: "", defaults: { keep: "20" } }).publicView().keepGb, 20);
});
