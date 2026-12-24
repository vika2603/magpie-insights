// Saving another magpie address in the settings: no turn and no card of the address left goes on at the new one, and
// each address keeps its own chats.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { AiStore } from "../src/server/ai/index.ts";
import { ConfigStore } from "../src/server/config.ts";
import { createOps } from "../src/server/ops.ts";
import { setLangSource } from "../src/shared/i18n.ts";
import { ledgerOf, stubMagpie } from "./fixtures.mjs";

test.before(() => setLangSource(() => "en"));
test.after(() => setLangSource(() => "zh"));

const NEXT = "https://magpie.example.com";
const call = (name, args) => ({ id: "c1", type: "function", function: { name, arguments: JSON.stringify(args) } });

const until = async (ok, what) => {
  for (const end = Date.now() + 5000; !ok(); await new Promise((r) => setImmediate(r)))
    assert.ok(Date.now() < end, `timed out waiting until ${what}`);
};

/** The service's operations over a settings file, a store of chats per address, and a magpie that says where it is. */
function service(t, more = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-switch-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let at = "";
  const seen = [];
  const stores = { "": new AiStore() };
  const magpie = stubMagpie({
    models: async () => ["m"],
    configure: ({ url }) => {
      at = url;
      seen.push(["configure", url, [...stores[""].threads.values()].some((th) => th.running)]);
    },
    ...more,
    chatStream: (opts) => {
      seen.push(["chat", at]);
      return more.chatStream(opts);
    },
  });
  const ops = createOps({
    magpie,
    ledger: ledgerOf([]),
    source: "",
    aiModel: "m",
    magpieBin: "",
    aiStore: stores[""],
    configStore: new ConfigStore({ file: path.join(dir, "config.json"), defaults: {} }),
    onUrlChanged: ({ url }) => {
      stores[url] ??= new AiStore();
      return { ledger: ledgerOf([]), aiStore: stores[url] };
    },
  });
  const q = new URLSearchParams();
  return {
    seen,
    ops,
    ask: async (text) => (await ops.table.ask({ q, body: { ask: text } })).follow,
    save: (url) => ops.table["save-settings"]({ q, body: { url } }),
    chats: async () => (await ops.table.view({ q: new URLSearchParams("view=ai") })).body.aiMeta.threads.length,
  };
}

test("a turn that runs a tool, or waits for a card, is stopped before the client moves to the new address, and its chat shows again on the old one", async (t) => {
  let finish = () => {};
  const tool = new Promise((r) => {
    finish = r;
  });
  const steps = [call("inspect_quotas", {}), call("manage_gateway_key", { action: "issue", ttl: "1h", name: "ci" })];
  const s = service(t, {
    hasAdmin: true,
    quotas: () => tool.then(() => ({ data: [] })),
    chatStream: async () => ({ text: "", toolCalls: [steps.shift()] }),
  });
  const reading = await s.ask("which quota runs out first?");
  await until(() => reading.messages.at(-1).tool_calls, "the tool runs");
  const waiting = await s.ask("issue a key");
  await until(() => waiting.wait, "the turn waits for its card");

  const saved = await s.save(NEXT);
  assert.equal(saved.body.ok, true, saved.body.error);
  assert.deepEqual([reading.running, waiting.running], [false, false]);
  assert.equal(waiting.items.find((x) => x.role === "action").status, "canceled");
  assert.equal(await s.chats(), 0);
  finish();
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(s.seen, [
    ["chat", ""],
    ["chat", ""],
    ["configure", NEXT, false],
  ]);

  await s.save("");
  assert.equal(await s.chats(), 2);
});

/** A magpie whose issue of a key ends once `ran` is called, which it sets as the issue starts. */
function heldIssue() {
  const issue = { ran: null };
  const issueKey = ({ name }) =>
    new Promise((r) => {
      issue.ran = () => r({ name, key: "sk-issued0123456789" });
    });
  return { issue, magpie: { hasAdmin: true, issueKey } };
}

test("while a confirmed card executes, another address is refused and nothing changes; the same address is saved", async (t) => {
  const { issue, magpie } = heldIssue();
  const s = service(t, {
    ...magpie,
    chatStream: async ({ messages }) =>
      messages.at(-1).role === "tool"
        ? { text: "Done.", toolCalls: [] }
        : { text: "", toolCalls: [call("manage_gateway_key", { action: "issue", ttl: "1h", name: "ci" })] },
  });
  const th = await s.ask("issue a key");
  await until(() => th.wait, "the turn waits for its card");
  const [card] = th.actions.values();
  const confirmed = s.ops.table.action({
    q: new URLSearchParams(),
    body: { thread: th.id, actionId: card.actionId, approve: "1" },
  });
  await until(() => issue.ran, "the card executes");

  const refused = await s.save(NEXT);
  assert.deepEqual(refused, {
    status: 400,
    body: { ok: false, error: "An action the assistant ran is still executing. Save again once it has finished." },
  });
  assert.equal(th.running, true);
  assert.equal((await s.save("")).body.ok, true);
  assert.deepEqual(
    s.seen.map((x) => x.slice(0, 2)),
    [
      ["chat", ""],
      ["configure", ""],
    ],
  );
  issue.ran();
  await confirmed;
  await until(() => !th.running, "the turn ends");
  assert.equal((await s.save(NEXT)).body.config.url, NEXT);
});

test("a card that still executes after its chat was deleted keeps the address as well", async (t) => {
  const { issue, magpie } = heldIssue();
  const s = service(t, {
    ...magpie,
    chatStream: async () => ({
      text: "",
      toolCalls: [call("manage_gateway_key", { action: "issue", ttl: "1h", name: "ci" })],
    }),
  });
  const th = await s.ask("issue a key");
  await until(() => th.wait, "the turn waits for its card");
  const body = { thread: th.id, actionId: [...th.actions.keys()][0], approve: "1" };
  const confirmed = s.ops.table.action({ q: new URLSearchParams(), body });
  await until(() => issue.ran, "the card executes");
  await s.ops.table.delete({ q: new URLSearchParams(), body: { thread: th.id } });
  assert.equal((await s.save(NEXT)).status, 400);
  issue.ran();
  await confirmed;
  assert.equal((await s.save(NEXT)).body.config.url, NEXT);
});
