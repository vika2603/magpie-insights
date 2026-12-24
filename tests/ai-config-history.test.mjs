// The configuration history: readings of magpie's configuration are kept when they differ, compared field by field,
// bounded on disk, joined with the confirmed action cards, and never hold a key or a secret setting.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { AiStore, resolveAction } from "../src/server/ai/index.ts";
import { ConfigHistory, configHistory, setConfigHistory } from "../src/server/configHistory.ts";
import { withLang } from "../src/server/lang.ts";
import { executeReadTool, planWriteAction } from "../src/server/tools/index.ts";
import { ledgerOf, stubMagpie } from "./fixtures.mjs";

const SECRET = "sk-live-0123456789abcdefSECRET";

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "config-history-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A fresh in-memory history for the test, the service's own put back after it. */
function freshHistory(t, file = null) {
  const before = configHistory();
  const h = new ConfigHistory(file);
  setConfigHistory(h);
  t.after(() => setConfigHistory(before));
  return h;
}

const keys = (models, limitCost = 5) => ({
  keys: [
    {
      id: "k1",
      name: "team-a",
      key: SECRET,
      masked: "sk-…SECRET",
      models,
      limit: { period: "day", cost: limitCost, since: "2026-12-01T00:00:00Z" },
      spend: { today: { cost: Math.random() } },
      used: { period: "day", cost: Math.random() },
    },
  ],
});

test("a reading is kept only when it differs, and its changes come field by field without keys or usage", (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, "config-history.json");
  const h = new ConfigHistory(file);
  h.noteAnswer("admin/gateway-keys", keys(["a/x", "a/y"]), { at: 1000 });
  h.noteAnswer("admin/gateway-keys", keys(["a/x", "a/y"]), { at: 2000 });
  assert.equal(h.coverage().keys.readings, 1, "usage and spend changing is no configuration change");
  h.noteAnswer("admin/gateway-keys", keys(["a/x", "a/z"], 8), { at: 3000 });
  h.noteAnswer("quotas", { data: [] }, { at: 3000 });
  assert.deepEqual(h.changes(0, 4000), [
    {
      section: "keys",
      seenAt: 3000,
      since: 1000,
      id: "k1",
      item: "team-a",
      change: "changed",
      fields: [
        { field: "limits", added: [{ period: "day", cost: 8 }], removed: [{ period: "day", cost: 5 }] },
        { field: "models", added: ["a/z"], removed: ["a/y"] },
      ],
    },
  ]);
  const saved = fs.readFileSync(file, "utf8");
  assert.doesNotMatch(saved, /SECRET|masked|spend/);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(new ConfigHistory(file).changes(0, 4000), h.changes(0, 4000), "kept across restarts");
});

test("groups and providers: added, removed and renamed items, a provider turned off, and the readings bounded", () => {
  const h = new ConfigHistory(null);
  const groups = (members, extra = []) => ({
    groups: [{ id: "g1", name: "Opus", members, matched: ["x"], ready: true }, ...extra],
  });
  h.noteAnswer("admin/routing-groups", groups(["p/a", "p/b"]), { at: 1000 });
  h.noteAnswer("admin/routing-groups", groups(["p/a"], [{ id: "g2", name: "New", routing: "order" }]), { at: 2000 });
  h.noteAnswer(
    "admin/providers",
    { providers: [{ id: "p", name: "P", key: SECRET, models: ["b", { id: "a" }] }] },
    { at: 1000 },
  );
  h.noteAnswer(
    "admin/providers",
    { providers: [{ id: "p", name: "P2", off: true, key: SECRET, models: ["a", "b"] }] },
    { at: 2000 },
  );
  const changes = h.changes(1500, 2500);
  assert.deepEqual(
    changes.map((c) => [c.section, c.item, c.change, c.fields]),
    [
      ["routingGroups", "Opus", "changed", [{ field: "members", added: [], removed: ["p/b"] }]],
      ["routingGroups", "New", "added", [{ field: "routing", before: null, after: "order" }]],
      [
        "providers",
        "P2",
        "changed",
        [
          { field: "name", before: "P", after: "P2" },
          { field: "off", before: null, after: true },
        ],
      ],
    ],
  );
  assert.doesNotMatch(JSON.stringify(changes), /SECRET/);
  for (let i = 0; i < 40; i++) h.record("settings", { theme: { name: "theme", fields: { value: i } } }, 3000 + i);
  assert.equal(h.coverage().settings.readings, 30);
});

test("a model the vendor adds is no change until magpie offers it, and readings that kept every listed model are dropped", (t) => {
  const file = path.join(tmpDir(t), "config-history.json");
  const reading = (at, models) => ({ at, items: { p: { name: "P", fields: { models } } } });
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      sections: { providers: [reading(500, ["a", "b", "old"])], settings: [reading(500, [])] },
      decisions: [{ at: 500, tool: "manage_provider", title: "x", status: "done", subject: "P" }],
    }),
  );
  const h = new ConfigHistory(file);
  assert.deepEqual(Object.keys(h.coverage()), ["settings"]);
  const note = (at, models, extra = {}) =>
    h.noteAnswer("admin/providers", { providers: [{ id: "p", name: "P", models, ...extra }] }, { at });
  note(1000, [{ id: "a", on: true }]);
  note(2000, [
    { id: "a", on: true },
    { id: "new", on: false },
  ]);
  assert.deepEqual(h.changes(0, 9000), []);
  note(
    3000,
    [
      { id: "a", on: true },
      { id: "new", on: true },
    ],
    { switchOnly: true },
  );
  assert.deepEqual(h.changes(0, 9000)[0].fields, [
    { field: "models", added: ["new"], removed: [] },
    { field: "switchOnly", before: null, after: true },
  ]);
});

test("a history bound to one magpie address keeps no reading sent to another", () => {
  const h = new ConfigHistory(null, "http://127.0.0.1:3425");
  h.noteAnswer(
    "admin/account-groups",
    { groups: [{ id: "a", name: "A" }] },
    { at: 1000, from: "https://remote.example" },
  );
  assert.equal(h.coverage().accountGroups, undefined, "an answer from the address read before a switch");
  h.noteAnswer(
    "admin/account-groups",
    { groups: [{ id: "a", name: "A" }] },
    { at: 2000, from: "http://127.0.0.1:3425" },
  );
  assert.equal(h.coverage().accountGroups.readings, 1);
});

const SETTINGS = [
  { key: "theme", value: "dark" },
  { key: "gatewayKeepDays", value: 14 },
  { key: "proxy", value: `http://me:${SECRET}@p.example` },
  { key: "otel", value: { headers: { authorization: SECRET } } },
  { key: "redactWords", value: [SECRET] },
];

test("config_changes reads everything again, then lists the changes newest first beside the cards confirmed", async (t) => {
  const history = freshHistory(t);
  const dir = tmpDir(t);
  const bin = path.join(dir, "magpie");
  const settingsFile = path.join(dir, "settings.json");
  fs.writeFileSync(settingsFile, JSON.stringify(SETTINGS));
  fs.writeFileSync(bin, `#!/bin/sh\ncat '${settingsFile}'\n`, { mode: 0o755 });
  const state = {
    "gateway-keys": keys(["a/x"]),
    "account-groups": { groups: [{ id: "ag", name: "core", accounts: ["codex/a"] }] },
    "routing-groups": { groups: [{ id: "g1", name: "Opus", members: ["p/a", "p/b"] }] },
    providers: { providers: [{ id: "p", name: "P", key: SECRET, models: ["a"] }] },
  };
  const magpie = stubMagpie({ hasAdmin: true, adminRead: async (p) => structuredClone(state[p]) });
  const ctx = { magpie, ledger: ledgerOf([]), bin };
  const first = await withLang("en", () => executeReadTool("config_changes", {}, ctx));
  assert.deepEqual(first.changes, [], "a first reading has nothing to compare with");
  assert.equal(first.unread, undefined);
  assert.deepEqual(Object.keys(first.coverage).sort(), [
    "accountGroups",
    "keys",
    "providers",
    "routingGroups",
    "settings",
  ]);

  state["routing-groups"].groups[0].members = ["p/a"];
  state.providers.providers[0].off = true;
  SETTINGS[1].value = 30;
  fs.writeFileSync(settingsFile, JSON.stringify(SETTINGS));
  history.noteDecision({
    at: Date.now(),
    tool: "manage_routing_group",
    title: "Remove p/b from Opus",
    status: "done",
    subject: "Opus",
  });
  const second = await withLang("en", () => executeReadTool("config_changes", { days: 2 }, ctx));
  assert.deepEqual(second.changes.map((c) => [c.section, c.item, c.change]).sort(), [
    ["providers", "P", "changed"],
    ["routingGroups", "Opus", "changed"],
    ["settings", "gatewayKeepDays", "changed"],
  ]);
  assert.deepEqual(second.changes.find((c) => c.section === "settings").fields, [
    { field: "value", before: 14, after: 30 },
  ]);
  assert.deepEqual(
    second.cardsConfirmed.map((c) => c.title),
    ["Remove p/b from Opus"],
  );
  assert.match(second.note, /a change happened after `since` and by `seenAt`/);
  assert.doesNotMatch(JSON.stringify([first, second]), /SECRET|proxy|otel|redactWords/);

  const keyless = await executeReadTool("config_changes", {}, { magpie: stubMagpie(), ledger: ledgerOf([]), bin: "" });
  assert.equal(keyless.unread.length, 2, "without an admin key or the CLI, it says what it could not read again");
});

test("a confirmed card is noted in the history as it ran", async (t) => {
  const history = freshHistory(t);
  const dir = tmpDir(t);
  const bin = path.join(dir, "magpie");
  fs.writeFileSync(
    bin,
    `#!/bin/sh\ncase "$*" in\n  "settings get updateChannel --json") echo '"daily"' ;;\n  *) echo ok ;;\nesac\n`,
    {
      mode: 0o755,
    },
  );
  const magpie = stubMagpie();
  const store = new AiStore();
  const th = store.create({});
  const plan = await withLang("en", () =>
    planWriteAction(
      "manage_magpie",
      { action: "update-channel", channel: "stable", reason: "" },
      { magpie, cli: true, bin },
    ),
  );
  th.actions.set(plan.actionId, plan);
  th.items.push({
    role: "action",
    actionId: plan.actionId,
    title: plan.title,
    commandPreview: plan.commandPreview,
    status: "pending",
    change: plan.change,
  });
  await resolveAction({ magpie, store, threadId: th.id, actionId: plan.actionId, approve: true, bin });
  const [d] = history.decisions(0);
  assert.equal(d.tool, "manage_magpie");
  assert.equal(d.status, "done");
  assert.equal(d.subject, "magpie");
});
