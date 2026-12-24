// The file the assistant's chats are kept in: what becomes of one that is damaged or cannot be read, of chats another
// service wrote meanwhile, of the steps of a turn that never ends, and what the page is told when a save fails.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { AiStore, startAgentTurn } from "../src/server/ai/index.ts";
import { imagesDirOf } from "../src/server/ai/store.ts";
import { DAY, ledgerOf, stubMagpie } from "./fixtures.mjs";

const HOUR_AGO = new Date(Date.now() - 3600_000);

/** A threads file in a directory of its own, and what the service logs of it. */
function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-threads-file-"));
  t.after(() => {
    fs.chmodSync(dir, 0o700);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const logged = [];
  t.mock.method(console, "error", (line) => logged.push(line));
  const file = path.join(dir, "threads.json");
  const setAside = () => fs.readdirSync(dir).filter((n) => n.includes(".damaged-"));
  const textsIn = () => JSON.parse(fs.readFileSync(file, "utf8")).threads.map((th) => th.items.map((x) => x.text));
  return { dir, file, logged, setAside, textsIn };
}

/** Adds a chat of one question to a store, or a question to a chat it holds, as a turn does. */
function ask(store, text, id = "") {
  const th = store.get(id) ?? store.create({ model: "m" });
  th.items.push({ role: "user", text, at: "" });
  store.touch(th);
  return th;
}

async function until(ok, what) {
  for (const end = Date.now() + 5000; !ok(); await new Promise((r) => setTimeout(r, 10)))
    assert.ok(Date.now() < end, `timed out waiting until ${what}`);
}

test("a file that does not parse is set aside whole, with its chats' images, for 30 days, and new chats start a new one", async (t) => {
  const { dir, file, logged, setAside, textsIn } = setup(t);
  const cut = JSON.stringify({ version: 1, threads: [{ id: "aaaaaaaa", items: [{ role: "user", text: "kept?" }] }] });
  fs.writeFileSync(file, cut.slice(0, -20));
  const images = path.join(imagesDirOf(file), "aaaaaaaa");
  fs.mkdirSync(images, { recursive: true });
  fs.utimesSync(images, HOUR_AGO, HOUR_AGO);

  const store = new AiStore(20, file);
  await store.swept;
  assert.equal(store.list().length, 0);
  const [name] = setAside();
  assert.equal(fs.readFileSync(path.join(dir, name), "utf8"), cut.slice(0, -20));
  assert.deepEqual(store.fault(), { setAside: path.join(dir, name) }, "the page can say where it is");
  assert.equal(logged.length, 1);
  assert.ok(!logged[0].includes("kept?"), "the log holds no text of a chat");

  ask(store, "a new question");
  await store.flush();
  assert.deepEqual(textsIn(), [["a new question"]]);
  const later = new AiStore(20, file);
  await later.swept;
  assert.equal(later.fault(), null, "said once, by the service that found it");
  assert.deepEqual(setAside(), [name]);
  assert.ok(fs.existsSync(images), "the images of the chats that may be recovered are kept");

  const old = name.replace(/\d+/, String(Date.now() - 31 * DAY));
  fs.renameSync(path.join(dir, name), path.join(dir, old));
  await new AiStore(20, file).swept;
  assert.deepEqual(setAside(), [], "removed after 30 days");
  assert.ok(!fs.existsSync(images), "and its images with it");
});

test("a file that parses but holds no chats where they belong is set aside too, and the service starts", async (t) => {
  for (const threads of [{ a: 1 }, [null], [{ id: "aaaaaaaa", messages: [null] }], [{ id: "aaaaaaaa", actions: {} }]]) {
    const { file, setAside } = setup(t);
    fs.writeFileSync(file, JSON.stringify({ version: 1, threads }));
    const store = new AiStore(20, file);
    await store.swept;
    assert.equal(store.list().length, 0);
    assert.equal(setAside().length, 1, JSON.stringify(threads));
  }
});

test("a file damaged while the service runs is set aside before the chats are written again", async (t) => {
  const { file, setAside, textsIn } = setup(t);
  const store = new AiStore(20, file);
  const th = ask(store, "first");
  await store.flush();
  fs.writeFileSync(file, '{"version":1,"thre');
  ask(store, "second", th.id);
  await store.flush();
  assert.equal(setAside().length, 1);
  assert.deepEqual(textsIn(), [["first", "second"]]);
});

test("a file that cannot be read is never written over, the page is told, and its chats come back once it can be", {
  skip: process.getuid?.() === 0 && "root reads every file",
}, async (t) => {
  const { file, logged, setAside, textsIn } = setup(t);
  const before = new AiStore(20, file);
  ask(before, "from before");
  await before.flush();
  fs.chmodSync(file, 0o000);

  const store = new AiStore(20, file);
  assert.equal(store.list().length, 0);
  ask(store, "asked meanwhile");
  await store.flush();
  await store.flush();
  assert.match(store.fault().unsaved, /EACCES/);
  assert.equal(logged.filter((x) => /cannot save the AI chats: EACCES/.test(x)).length, 1, "logged once, not each try");
  assert.deepEqual(setAside(), []);

  fs.chmodSync(file, 0o600);
  await store.flush();
  assert.equal(store.fault(), null);
  assert.deepEqual(textsIn().flat().sort(), ["asked meanwhile", "from before"]);
  assert.equal(store.list().length, 2);
});

test("a save that fails is told to the page and tried again on its own", async (t) => {
  const { dir, file, textsIn } = setup(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  fs.writeFileSync(path.join(dir, "not-a-directory"), "");
  const store = new AiStore(20, path.join(dir, "not-a-directory", "threads.json"));
  ask(store, "a question");
  await store.flush();
  assert.match(store.fault().unsaved, /ENOTDIR|EEXIST/);
  fs.rmSync(path.join(dir, "not-a-directory"));
  t.mock.timers.tick(15_000);
  await store.flush();
  assert.equal(store.fault(), null);
  fs.renameSync(path.join(dir, "not-a-directory", "threads.json"), file);
  assert.deepEqual(textsIn(), [["a question"]]);
});

test("a chat another service wrote last is kept as it wrote it, unless this one changed it since", async (t) => {
  const { file, textsIn } = setup(t);
  const clock = t.mock.method(Date, "now", () => 1_000);
  const old = new AiStore(20, file);
  const shared = ask(old, "one");
  const other = ask(old, "two");
  await old.flush();
  const next = new AiStore(20, file);

  // The service being replaced goes on with a chat the new one has loaded, and starts another.
  clock.mock.mockImplementation(() => 2_000);
  ask(old, "answered late", shared.id);
  ask(old, "started late");
  await old.flush();
  clock.mock.mockImplementation(() => 3_000);
  ask(next, "asked of the new service", other.id);
  await next.flush();
  const late = [["one", "answered late"], ["started late"], ["two", "asked of the new service"]];
  assert.deepEqual(textsIn(), late);
  assert.deepEqual(
    next.get(shared.id).items.map((x) => x.text),
    ["one", "answered late"],
    "the new service shows it too",
  );

  clock.mock.mockImplementation(() => 2_500);
  ask(old, "later still, but before the new service's", other.id);
  await old.flush();
  clock.mock.mockImplementation(() => 4_000);
  ask(next, "again", shared.id);
  await next.flush();
  assert.deepEqual(textsIn().at(-1), ["one", "answered late", "again"]);
  assert.deepEqual(next.get(other.id).items.at(-1).text, "asked of the new service", "the newer copy wins");
});

test("each tool call of a turn is saved as it ends, so a service killed at a later step loses that step at most", async (t) => {
  const { file } = setup(t);
  let calls = 0;
  const magpie = stubMagpie({
    models: async () => ["m"],
    chatStream: async () => {
      if (++calls === 3) return new Promise(() => {});
      const fn = { name: "query_usage", arguments: '{"period":"today"}' };
      return { text: "", toolCalls: [{ id: `c${calls}`, type: "function", function: fn }] };
    },
  });
  const store = new AiStore(20, file);
  startAgentTurn({ magpie, ledger: ledgerOf([]), store, userText: "dig in", model: "m", bin: "" });
  const saved = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")).threads[0] : null);
  await until(() => saved()?.items.length === 3, "both results are on disk while the third request hangs");

  const [th] = new AiStore(20, file).threads.values();
  assert.match(th.error, /service restarted/);
  assert.deepEqual(
    th.items.map((x) => x.role),
    ["user", "tool", "tool"],
  );
  assert.deepEqual(
    th.messages.map((m) => m.role),
    ["system", "user", "assistant", "tool", "assistant", "tool"],
  );
});
