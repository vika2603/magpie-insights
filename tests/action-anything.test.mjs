// What the assistant can do for the user beyond changing settings: a new gateway key made and limited by one card, and
// any magpie command, with what it asks for typed by the user and what it prints of a secret given to the user alone.
// Neither reaches the chat, its file or the model.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { issuedKey } from "../src/server/ai/actions.ts";
import { AiStore, resolveAction } from "../src/server/ai/index.ts";
import { Magpie } from "../src/server/magpie.ts";
import { planWriteAction } from "../src/server/tools/index.ts";
import { setLangSource } from "../src/shared/i18n.ts";

test.before(() => setLangSource(() => "en"));
test.after(() => setLangSource(() => "zh"));

async function until(is, what) {
  for (let i = 0; i < 400; i++) {
    if (is()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`never came: ${what}`);
}

const NEW_SECRET = `sk-magpie-${"0a1b".repeat(8)}`;
const TYPED = `pk-${"9z8y".repeat(8)}`;

/** A magpie whose management API makes, changes and deletes gateway keys; `fails` names a call it refuses. */
function api({ keys = [{ id: "k1", name: "team-a" }], fails = "" } = {}) {
  const posts = [];
  const json = (v, status = 200) => ({ status, text: JSON.stringify(v) });
  const get = async (url) => {
    const p = url.replace(/^.*\/v1\/magpie\//, "");
    if (p === "admin/gateway-keys") return json({ keys });
    if (p === "admin/account-groups") return json({ groups: [] });
    if (p === "accounts") return json({ data: [] });
    return json({}, 404);
  };
  const post = async (url, _headers, raw) => {
    const call = url.replace(/^.*\/v1\/magpie\/admin\/gateway-keys\//, "");
    const body = JSON.parse(raw);
    posts.push([call, body]);
    if (call === fails) return json({ error: "magpie refuses this" }, 400);
    if (call === "add-key") {
      keys.push({ id: `k${keys.length + 1}`, name: body.name });
      return json({ keys, secret: NEW_SECRET });
    }
    if (call === "remove-key") {
      const at = keys.findIndex((k) => k.id === body.key);
      keys.splice(at, 1);
    }
    return json({ keys });
  };
  return { magpie: new Magpie({ key: "admin-key", get, post }), posts, keys };
}

/** A magpie CLI that runs `cases`, shell code by the command it answers, in a folder of its own ($D). */
function cli(t, cases) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insights-anything-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "magpie");
  const arms = Object.entries(cases).map(([command, code]) => `  '${command}') ${code} ;;`);
  fs.writeFileSync(
    bin,
    ["#!/bin/sh", `D='${dir}'`, 'echo "$*" >> "$D/calls"', 'case "$*" in', ...arms, "  *--help) ;;", "esac", ""].join(
      "\n",
    ),
    { mode: 0o755 },
  );
  const read = (name) => (fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name), "utf8") : "");
  const reads = /^$|--help$|^gateway-key (list|groups)$/;
  const calls = () =>
    read("calls")
      .split("\n")
      .filter((l) => !reads.test(l));
  return { bin, dir, read, calls };
}

const keyless = () => new Magpie({ key: "", get: async () => ({ status: 404, text: "{}" }), post: async () => ({}) });

/** A card planned in a thread of its own, and how the user decides on it. */
async function card(tool, args, { magpie = keyless(), bin = "" } = {}) {
  const store = new AiStore(20, null);
  const th = store.create({ model: "m" });
  const plan = await planWriteAction(tool, { reason: "", ...args }, { magpie, cli: Boolean(bin), bin });
  const { actionId, title, commandPreview, change } = plan;
  th.actions.set(actionId, plan);
  th.items.push({ role: "action", actionId, tool, title, commandPreview, status: "pending", output: "", change });
  const confirm = (typed) =>
    resolveAction({ magpie, store, threadId: th.id, actionId, approve: true, typed, bin }).then((r) => r.item);
  const held = () => issuedKey(store, th.id, actionId);
  /** All that is saved of the chat, sent to the page or told to the model. */
  const kept = () => JSON.stringify([store.serialize(th), th.items, th.messages, [...th.actions.values()]]);
  return { th, plan, change, confirm, held, kept };
}

const command = (text, more = {}) => ({ command: text.split(" "), ...more });

const LASTING = {
  action: "create",
  name: "laptop",
  models: "group/opus, group/fable",
  period: "week",
  cost: 500,
};

test("one card makes a lasting key with its models and limit through the management API, and only the user gets the key", async () => {
  const { magpie, posts, keys } = api();
  const c = await card("manage_gateway_key", LASTING, { magpie });
  assert.equal(c.plan.title, "Create key laptop, limited to $500 per week");
  assert.deepEqual(c.change.rows, [
    { label: "Allowed models", before: "", after: "group/opus, group/fable" },
    { label: "Allowed accounts", before: "", after: "All accounts" },
    { label: "Weekly spend limit", before: "", after: "$500" },
  ]);
  assert.deepEqual([c.change.risk, c.change.route, c.change.notes.length], ["medium", "api", 1]);
  assert.deepEqual(posts, [], "nothing is made before the user confirms");

  const item = await c.confirm();
  assert.equal(item.status, "done", item.output);
  assert.deepEqual(posts, [
    ["add-key", { name: "laptop" }],
    ["models-key", { key: "k2", models: ["group/opus", "group/fable"] }],
    ["limit-key", { key: "k2", limit: { period: "week", cost: 500 } }],
  ]);
  assert.equal(keys.length, 2);
  assert.equal(item.output, "laptop · k2", "the model can name the key in later calls");
  assert.ok(item.keyUntil > Date.now());
  assert.equal(c.held(), NEW_SECRET);
  assert.ok(!c.kept().includes(NEW_SECRET));
});

test("a new key whose limit magpie refuses is deleted again, as it would let its holder do more than the card said", async () => {
  const { magpie, posts, keys } = api({ fails: "limit-key" });
  const c = await card("manage_gateway_key", LASTING, { magpie });
  const item = await c.confirm();
  assert.equal(item.status, "failed");
  assert.match(item.output, /magpie refuses this\nThe new key was deleted again, so nothing changed\.$/);
  assert.deepEqual(posts.at(-1), ["remove-key", { key: "k2" }]);
  assert.deepEqual(keys, [{ id: "k1", name: "team-a" }]);
  assert.equal(c.held(), null);
});

test("without an admin key the local CLI makes the key, finds it by its id being new, and sets the rest on it", async (t) => {
  const row = (id, name) => `${id}  ${name}  enabled  sk-…abcd  -  all  all  full`;
  const head = "ID  NAME  STATE  GATEWAY KEY  LIMIT  MODELS  ACCOUNTS  ACCESS";
  const { bin, calls } = cli(t, {
    "gateway-key groups": "true",
    "gateway-key list": `echo '${head}'; echo '${row("k1", "team-a")}'; [ -f "$D/made" ] && echo '${row("k9", "ro")}'; true`,
    "gateway-key add ro --read-only": `touch "$D/made"; echo '${NEW_SECRET}'`,
  });
  const args = { action: "create", name: "ro", models: "none", accounts: "@core", readOnly: true, period: "7d" };
  const c = await card("manage_gateway_key", { ...args, tokens: 1000 }, { bin });
  assert.equal(c.change.route, "cli");
  const item = await c.confirm();
  assert.equal(item.status, "done", item.output);
  assert.deepEqual(calls(), [
    "gateway-key add ro --read-only",
    "gateway-key models k9 none",
    "gateway-key accounts k9 @core",
    "gateway-key limit k9 add 7d --tokens 1000",
  ]);
  assert.equal(c.held(), NEW_SECRET);
  assert.ok(!c.kept().includes(NEW_SECRET));
});

test("a new key takes a name no other has, a limit with its period, and says when it has no spend limit", async () => {
  const { magpie, posts } = api();
  const refused = (args, says) =>
    assert.rejects(card("manage_gateway_key", { action: "create", ...args }, { magpie }), says);
  await refused({}, /name/);
  await refused({ name: "Team-A" }, /already a gateway key named team-a/);
  await refused({ name: "x", cost: 5 }, /takes a period/);
  await refused({ name: "x", period: "week" }, /takes a period/);
  await refused({ name: "x", period: "fortnight", cost: 5 }, /Unsupported limit period/);
  const open = await card("manage_gateway_key", { action: "create", name: "open" }, { magpie });
  assert.match(open.change.notes[0].text, /no spend limit/);
  assert.deepEqual(posts, []);
});

test("a command that reads a key gets it from the card on stdin or in its place, and nothing else ever holds it", async (t) => {
  const { bin, read, calls } = cli(t, {
    "provider key openai -": `cat > "$D/stdin"; echo "OpenAI key set to $(cat "$D/stdin")"`,
    "webdav on https://dav.example.com user=me password= passphrase=": `cat > "$D/two"`,
    "google-drive on": `cat > "$D/later"`,
    "gateway-key rotate k1 --key -": `cat`,
    "provider queue openai": `cat "$D/stdin"`,
    "provider keys openai add -": `cat > /dev/null; echo "1 keys added to OpenAI" >&2`,
  });
  const c = await card("change_magpie", command("provider key openai -"), { bin });
  assert.deepEqual([c.change.asks, c.change.risk], [["key"], "high"]);
  await assert.rejects(c.confirm(), /Type it on the card first/);
  await assert.rejects(c.confirm(`${TYPED}\nmore`), /Type it on the card first/);
  assert.deepEqual(calls(), []);
  const item = await c.confirm(TYPED);
  assert.deepEqual([item.status, item.output], ["done", "OpenAI key set to ***"]);
  assert.equal(read("stdin"), `${TYPED}\n`);
  assert.ok(!c.kept().includes(TYPED));

  const checked = command("provider key openai -", { check: ["provider", "queue", "openai"] });
  const after = await card("change_magpie", checked, { bin });
  assert.equal((await after.confirm("plain words")).output, "OpenAI key set to ***\n***", "nor its check's output");

  const word = await card("change_magpie", command("search add brave -"), { bin });
  assert.equal((await word.confirm(TYPED)).status, "done");
  assert.equal(calls().at(-1), `search add brave ${TYPED}`);
  const field = await card("change_magpie", command("provider add Relay url=https://r.example.com key=-"), { bin });
  assert.equal((await field.confirm("$1$&")).status, "done");
  assert.equal(calls().at(-1), "provider add Relay url=https://r.example.com key=$1$&");
  assert.ok(!(word.kept() + field.kept()).includes(TYPED));

  const sync = "webdav on https://dav.example.com user=me password= passphrase=";
  const two = await card("change_magpie", command(sync), { bin });
  assert.deepEqual(two.change.asks, ["password", "passphrase"]);
  assert.equal((await two.confirm("pass word\nphrase ")).status, "done");
  assert.equal(read("two"), "pass word\nphrase \n");

  const own = await card("change_magpie", command("gateway-key rotate k1 --key -"), { bin });
  assert.equal((await own.confirm(TYPED)).status, "done");
  assert.deepEqual([own.held(), own.kept().includes(TYPED)], [TYPED, false], "one it takes and prints");

  const said = await card("change_magpie", command("provider keys openai add -"), { bin });
  assert.equal((await said.confirm(TYPED)).output, "1 keys added to OpenAI", "what magpie says on stderr alone");

  const later = await card("change_magpie", command("google-drive on", { asks: ["passphrase"] }), { bin });
  assert.equal((await later.confirm("phrase")).status, "done", "a command the lists don't know");
  assert.equal(read("later"), "phrase\n");
});

test("a command that prints a key gives it to the user alone, and one that fails says why", async (t) => {
  const { bin } = cli(t, {
    "gateway-key rotate k1": `echo '${NEW_SECRET}'`,
    "accounts export codex": `echo '${NEW_SECRET}'; echo "no such account" >&2; exit 1`,
  });
  const c = await card("change_magpie", command("gateway-key rotate k1"), { bin });
  const item = await c.confirm();
  assert.equal(item.status, "done");
  assert.match(item.output, /for you alone: copy it from this card/);
  assert.equal(c.held(), NEW_SECRET);
  assert.ok(!c.kept().includes(NEW_SECRET));

  const failed = await card("change_magpie", command("accounts export codex"), { bin });
  assert.deepEqual([(await failed.confirm()).output, failed.held()], ["no such account", null]);
  assert.ok(!failed.kept().includes(NEW_SECRET.slice(12)));
});

test("a sign-in accepts the vendor's risk the card names, shows its page while it waits, and ends when the turn is stopped", async (t) => {
  const { bin, read } = cli(t, {
    "accounts add claude": `read a; echo "$a" > "$D/answer"; echo "go to https://claude.example.com/login?state=a1b2c3d4e5f6g7h8"; while [ ! -f "$D/signed" ]; do sleep 0.05; done; echo "added me"`,
    "accounts add codex": `echo "go to https://openai.example.com"; exec sleep 30`,
  });
  const c = await card("change_magpie", command("accounts add claude"), { bin });
  assert.match(c.change.notes[0].text, /^Anthropic may suspend an account .* Confirming accepts that/);
  const running = c.confirm();
  await until(() => c.th.items[0].live, "the card shows the page's address");
  assert.equal(c.th.items[0].status, "running");
  assert.match(c.th.items[0].live, /https:\/\/claude\.example\.com\/login\?state=a1b2c3d4e5f6g7h8/);
  fs.writeFileSync(path.join(path.dirname(bin), "signed"), "");
  const item = await running;
  assert.deepEqual([item.status, item.live, read("answer")], ["done", undefined, "y\n"]);

  const other = await card("change_magpie", command("accounts add codex"), { bin });
  assert.equal(other.change.notes, undefined);
  other.th.ac = new AbortController();
  const waiting = other.confirm();
  await until(() => other.th.items[0].live, "it waits for the user");
  other.th.ac.abort();
  const stopped = await waiting;
  assert.deepEqual([stopped.status, stopped.live], ["failed", undefined]);
});

test("a command that may restart magpie ends the turn, and one another tool plans runs as written when that tool can't make it", async (t) => {
  const { bin, calls } = cli(t, {});
  const restart = await card("change_magpie", command("daemon restart"), { bin });
  assert.deepEqual(restart.change.endsTurn, {});
  const queue = await card("change_magpie", command("provider queue codex 20"), { bin });
  assert.equal(queue.change.endsTurn, undefined);
  const limit = "gateway-key limit k1 add month --cost 5 --from 15";
  await assert.rejects(card("change_magpie", command(limit), { bin }), /call change_magpie again with anyway: true/);
  const anyway = await card("change_magpie", command(limit, { anyway: true }), { bin });
  assert.equal((await anyway.confirm()).status, "done");
  assert.deepEqual(calls(), [limit]);
});
