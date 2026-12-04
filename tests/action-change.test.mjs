// What each write action's card says it changes: the object, the fields before and after read from magpie when it
// is planned, the effect, the risk, the impact on recent traffic and the call that undoes it, by the management API
// with an admin key and by the magpie CLI without one.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Magpie } from "../src/server/magpie.ts";
import { planWriteAction } from "../src/server/tools/index.ts";
import { setLangSource } from "../src/shared/i18n.ts";
import { HOUR, ledgerOf, req } from "./fixtures.mjs";

test.before(() => setLangSource(() => "en"));
test.after(() => setLangSource(() => "zh"));

/** A magpie on a free port that answers its management API reads with `state`; it accepts no change. */
async function fakeMagpie(t, more = {}) {
  const state = {
    keys: [
      {
        id: "k1",
        name: "Insights admin",
        masked: "sk-…abcd",
        limit: { period: "day", cost: 5 },
        moreLimits: [{ period: "week", tokens: 0 }],
        models: ["claude/claude-sonnet-5-5"],
      },
      { id: "k2", name: "ci", maxConcurrency: 4, maxSessions: 2, readOnly: true, accounts: ["@g1"] },
    ],
    groups: [{ id: "g1", name: "core", accounts: ["claude/a@x", "claude/b@x"] }],
    routing: {
      groups: [{ id: "fast", name: "Fast", members: ["nomi/claude/claude-haiku-5-5"], routing: "order" }],
      models: [{ id: "nomi/claude/claude-haiku-5-5" }, { id: "nomi/claude/claude-opus-5-5" }],
    },
    providers: [{ id: "nomi", name: "Nomi", key: "secret-not-shown", fallback: ["or/claude/x"] }],
    ...more,
  };
  const seen = [];
  const srv = http.createServer((q, res) => {
    seen.push(`${q.method} ${q.url}`);
    const send = (status, v) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(v));
    };
    const p = q.url.replace(/^\/v1\/magpie\//, "");
    if (p.startsWith("admin/") && q.headers.authorization !== "Bearer admin-key")
      return send(401, { error: { message: "a gateway key with admin is required" } });
    if (p === "admin/gateway-keys") return send(200, { keys: state.keys });
    if (p === "admin/account-groups") return send(200, { groups: state.groups });
    if (p === "admin/routing-groups") return send(200, state.routing);
    if (p === "admin/providers") return send(200, { providers: state.providers });
    if (p === "accounts")
      return send(200, { data: [{ provider: "claude", id: "a1", user: "a@x", label: "Alpha", pin: "claude/a1" }] });
    return send(404, { error: "not here" });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => srv.close(r)));
  const addr = `127.0.0.1:${srv.address().port}`;
  return {
    admin: new Magpie({ localAddr: addr, key: "admin-key" }),
    keyless: new Magpie({ localAddr: addr, key: "" }),
    changed: () => seen.filter((s) => !s.startsWith("GET")),
  };
}

/** A magpie CLI that answers reads with `out` and records nothing else. */
function fakeCli(t, out) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insights-card-cli-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "magpie");
  fs.writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' '${out}'\n`, { mode: 0o755 });
  return bin;
}

const plan = (magpie, name, args, ctx = {}) =>
  planWriteAction(name, { reason: "test", ...args }, { magpie, cli: !magpie.hasAdmin, ...ctx });

test("a key's concurrency: the value magpie has now, the new one, what it does to traffic, and the call that sets it back", async (t) => {
  const { admin, keyless, changed } = await fakeMagpie(t);
  const now = Date.now();
  const ledger = ledgerOf([
    req(now - 2 * HOUR, { ms: 600000 }),
    req(now - 2 * HOUR + 1000, { ms: 600000 }),
    req(now - 2 * HOUR + 2000, { ms: 600000 }),
    req(now - 2 * HOUR + 3000, { ms: 600000 }),
  ]);
  const a = await plan(admin, "set_key_concurrency", { keyId: "Insights admin", concurrency: "3" }, { ledger, now });
  assert.deepEqual(a.change, {
    subject: { kind: "key", name: "Insights admin" },
    rows: [{ label: "Max concurrent requests", before: "No cap", after: "3" }],
    effect: "At most 3 of the key's requests run at once; the rest wait their turn.",
    impact: [
      {
        tone: "warn",
        text: "Last 7 days: up to 4 requests at once; 10 min above 3, when the extra ones would wait",
      },
    ],
    risk: "medium",
    undo: { tool: "set_key_concurrency", args: { keyId: "k1", concurrency: "off" } },
    route: "api",
  });
  assert.equal(a.commandPreview, 'admin gateway-keys/concurrency-key {"key":"k1","maxConcurrency":3}');
  assert.deepEqual(a.args, { reason: "test", keyId: "Insights admin", concurrency: "3" });

  // raising a cap is low; the unchanged field is left out
  const raise = await plan(admin, "set_key_concurrency", { keyId: "k2", concurrency: "8", sessions: "2" });
  assert.deepEqual(
    [raise.change.rows, raise.change.risk, raise.change.undo.args],
    [
      [{ label: "Max concurrent requests", before: "4", after: "8" }],
      "low",
      { keyId: "k2", concurrency: "4", sessions: "2" },
    ],
  );
  const same = await plan(admin, "set_key_concurrency", { keyId: "k2", concurrency: "4" });
  assert.deepEqual(same.change.rows, []);
  assert.deepEqual(same.change.impact[0], {
    tone: "ok",
    text: "magpie already has these values; confirming changes nothing",
  });

  // the CLI route cannot read magpie's values: no value before and nothing to undo with
  const cli = await plan(keyless, "set_key_concurrency", { keyId: "k1", concurrency: "3" });
  assert.deepEqual(
    [cli.change.route, cli.change.rows, cli.change.undo, cli.commandPreview],
    [
      "cli",
      [{ label: "Max concurrent requests", before: null, after: "3" }],
      undefined,
      "magpie gateway-key concurrency k1 3",
    ],
  );
  // without magpie's key list, a name is found in the last 7 days of usage records, so the card never shows an id
  const named = await plan(keyless, "set_key_concurrency", { keyId: "K1", concurrency: "3" }, { ledger, now });
  assert.deepEqual(
    [named.change.subject.name, named.commandPreview, named.change.impact[0].tone],
    ["K1", "magpie gateway-key concurrency k1 3", "warn"],
  );
  assert.deepEqual(changed(), [], "planning changes nothing");
});

test("a key's limits are listed by kind before and after; undo puts back the limit a change replaced or removes the one it added, found by what it is, and spend over it raises the risk", async (t) => {
  const { admin, keyless } = await fakeMagpie(t);
  const now = Date.now();
  const ledger = ledgerOf([0, 1, 2, 3, 4].map((d) => req(now - d * 24 * HOUR - HOUR, { cost: 30 })));
  const add = await plan(
    admin,
    "set_key_limit",
    { keyId: "k1", action: "add", period: "day", cost: 20 },
    { ledger, now },
  );
  // magpie keeps one limit of a kind, so a new daily limit changes the key's daily limit
  assert.equal(add.title, "Raise key Insights admin's daily spend limit from $5 to $20");
  assert.deepEqual(add.steps, [
    { call: "gateway-keys/limit-key", body: { key: "k1", limit: { period: "day", cost: 20 }, index: 0 } },
  ]);
  assert.deepEqual(add.change.rows, [{ label: "Daily spend limit", before: "$5", after: "$20" }]);
  assert.equal(
    add.change.effect,
    "Once the key has used this much in a period, magpie answers its requests with an error that says when the limit resets.",
  );
  assert.deepEqual(add.change.undo, {
    tool: "set_key_limit",
    args: { keyId: "k1", action: "put", limit: { period: "day", cost: 5 }, from: { period: "day", cost: 20 } },
  });
  const weekly = await plan(admin, "set_key_limit", { keyId: "k1", action: "add", period: "week", cost: 50 });
  assert.equal(weekly.title, "Limit key Insights admin to $50 per week");
  assert.deepEqual(weekly.change.undo, {
    tool: "set_key_limit",
    args: { keyId: "k1", action: "drop", limit: { period: "week", cost: 50 } },
  });
  assert.deepEqual(add.change.impact, [
    { tone: "danger", text: "Last 7 days: $21.43 a day on average; 5 of 7 days over $20" },
  ]);
  assert.equal(add.change.risk, "high", "a limit most days pass blocks a class of traffic");

  const off = await plan(admin, "set_key_limit", { keyId: "k1", action: "off" });
  assert.deepEqual(
    [off.change.rows, off.change.risk, off.change.undo],
    [
      [{ label: "Daily spend limit", before: "$5", after: "None" }],
      "medium",
      { tool: "set_key_limit", args: { keyId: "k1", action: "restore", limit: { period: "day", cost: 5 }, at: 0 } },
    ],
  );
  const remove = await plan(admin, "set_key_limit", { keyId: "k1", action: "remove", index: 1 });
  assert.deepEqual(remove.change.undo.args, {
    keyId: "k1",
    action: "restore",
    limit: { period: "day", cost: 5 },
    at: 0,
  });

  const account = await plan(admin, "set_key_limit", {
    keyId: "k2",
    action: "account",
    account: "claude/a@x",
    window: "7 days",
    stopAt: 80,
  });
  assert.deepEqual(account.change.rows, [
    { label: "Account window limit", before: "None", after: "claude/a@x · 7 days · stop at 80%" },
  ]);
  assert.equal(
    account.change.effect,
    "When the 7 days window of account claude/Alpha reaches 80%, magpie stops the key.",
  );

  const cli = await plan(keyless, "set_key_limit", { keyId: "k1", action: "add", period: "7d", tokens: 1000000 });
  assert.deepEqual(
    [cli.change.route, cli.change.rows, cli.change.undo],
    ["cli", [{ label: "Token limit per 7 days", before: null, after: "1.0M tokens" }], undefined],
  );
});

test("a key's models and accounts: what it may use now and after, the models its traffic would lose, and the list to restore", async (t) => {
  const { admin, keyless } = await fakeMagpie(t);
  const now = Date.now();
  const ledger = ledgerOf([
    req(now - HOUR, { model: "claude-sonnet-5-5" }),
    req(now - 2 * HOUR, { provider: "openai", model: "gpt-6.2-sol" }),
    req(now - 3 * HOUR, { provider: "openai", model: "gpt-6.2-sol" }),
  ]);
  const models = await plan(admin, "set_key_models", { keyId: "k1", models: ["claude/*"] }, { ledger, now });
  assert.deepEqual(models.change.rows, [
    { label: "Allowed models", before: "claude/claude-sonnet-5-5", after: "claude/*" },
  ]);
  assert.equal(
    models.change.effect,
    "Requests for any other model are refused with an error that names the models the key may use.",
  );
  assert.deepEqual(models.change.impact, [
    { tone: "danger", text: "Last 7 days: 2 requests used models the new list leaves out: openai/gpt-6.2-sol (2)" },
  ]);
  assert.equal(models.change.risk, "high");
  assert.deepEqual(models.change.undo.args, { keyId: "k1", models: ["claude/claude-sonnet-5-5"] });
  const none = await plan(admin, "set_key_models", { keyId: "k2", models: ["none"] });
  assert.deepEqual(
    [none.change.rows, none.change.risk, none.change.undo.args],
    [
      [{ label: "Allowed models", before: "All models", after: "None (MCP servers only)" }],
      "high",
      { keyId: "k2", models: ["all"] },
    ],
  );
  const all = await plan(keyless, "set_key_models", { keyId: "k1", models: ["all"] });
  assert.deepEqual([all.change.risk, all.change.route, all.change.rows[0].before], ["medium", "cli", null]);

  const accounts = await plan(admin, "set_key_accounts", { keyId: "k2", accounts: ["claude/a@x"] }, { ledger, now });
  assert.deepEqual(accounts.change.rows, [{ label: "Allowed accounts", before: "@core", after: "claude/Alpha" }]);
  assert.deepEqual(accounts.change.undo.args, { keyId: "k2", accounts: ["@g1"] });
  assert.equal(accounts.change.risk, "medium");
  const restricted = await plan(admin, "set_key_accounts", { keyId: "k1", accounts: ["claude/b@x"] }, { ledger, now });
  assert.deepEqual(restricted.change.rows[0].before, "All accounts");
  assert.equal(restricted.change.impact[0].tone, "danger", "every request of the key went through claude/x@a");
});

test("a key's access, quota visibility and memory switch, and a short-lived key", async (t) => {
  const { admin } = await fakeMagpie(t);
  const now = Date.now();
  const ledger = ledgerOf([req(now - HOUR, { cost: 3 })]);
  const ro = await plan(
    admin,
    "manage_gateway_key",
    { action: "access", keyId: "k1", value: "read-only" },
    { ledger, now },
  );
  assert.deepEqual(
    [ro.change.rows, ro.change.risk, ro.change.undo.args, ro.change.impact],
    [
      [{ label: "Access", before: "Full access", after: "Read-only" }],
      "high",
      { action: "access", keyId: "k1", value: "full" },
      [{ tone: "danger", text: "Last 7 days: 1 request to models ($3.00); a read-only key can make none of them" }],
    ],
  );
  const full = await plan(admin, "manage_gateway_key", { action: "access", keyId: "k2", value: "full" });
  assert.deepEqual([full.change.risk, full.change.undo.args.value], ["medium", "read-only"]);
  const quotas = await plan(admin, "manage_gateway_key", { action: "quotas", keyId: "k1", value: "on" });
  assert.deepEqual(
    [quotas.change.rows, quotas.change.risk, quotas.change.route],
    [[{ label: "Told its quotas", before: "Off", after: "On" }], "low", "api"],
  );
  const issue = await plan(admin, "manage_gateway_key", { action: "issue", ttl: "2h", cost: 5 });
  assert.deepEqual(issue.change, {
    subject: { kind: "key", name: "New short-lived key" },
    rows: [
      { label: "Valid for", before: "", after: "2h" },
      { label: "Spend limit", before: "", after: "$5" },
    ],
    effect: "magpie makes a new key that stops working by itself after 2h.",
    impact: [],
    // a key that can call models can spend until it expires
    risk: "medium",
    noUndo:
      "The key's secret is shown once, and the card can't take the key back; it stops working by itself after 2h.",
    route: "api",
  });
});

test("account and routing groups: their members before and after, deletions as high risk, and the keys that still name a group", async (t) => {
  const { admin, keyless } = await fakeMagpie(t);
  const now = Date.now();
  const ledger = ledgerOf([
    req(now - HOUR, { callerKeyId: "k2", providerAccount: "b@x", cost: 2 }),
    req(now - 2 * HOUR, { callerKeyId: "k2", providerAccount: "a@x", cost: 1 }),
    req(now - 3 * HOUR, { callerKeyId: "k1", req: "group/fast" }),
  ]);
  const set = await plan(
    admin,
    "manage_account_group",
    { action: "set", name: "core", accounts: ["claude/a@x"] },
    { ledger, now },
  );
  assert.deepEqual(set.change.subject, { kind: "accountGroup", name: "core" });
  assert.deepEqual(set.change.rows, [{ label: "Members", before: "claude/Alpha, claude/b@x", after: "claude/Alpha" }]);
  assert.deepEqual(set.change.undo.args, { action: "set", name: "core", accounts: ["claude/a@x", "claude/b@x"] });
  assert.deepEqual(set.change.impact, [
    {
      tone: "danger",
      text: "Last 7 days: 1 request ($2.00) went through accounts this change leaves out: claude/b@x (1)",
    },
  ]);
  const rm = await plan(admin, "manage_account_group", { action: "remove", name: "core" });
  assert.deepEqual(
    [rm.change.risk, rm.change.impact, rm.change.undo, rm.change.noUndo],
    [
      "high",
      [{ tone: "warn", text: "Still named by gateway keys ci: take it off them first" }],
      undefined,
      "A deleted group can't be restored from the card.",
    ],
  );
  const added = await plan(admin, "manage_account_group", { action: "add", name: "spare", accounts: ["claude/b@x"] });
  assert.deepEqual(
    [added.change.rows, added.change.risk, added.change.undo.args],
    [[{ label: "Members", before: "", after: "claude/b@x" }], "low", { action: "remove", name: "spare" }],
  );
  const rename = await plan(admin, "manage_account_group", { action: "rename", name: "g1", newName: "main" });
  assert.deepEqual(
    [rename.change.rows, rename.change.risk, rename.change.undo.args],
    [[{ label: "Name", before: "core", after: "main" }], "low", { action: "rename", name: "main", newName: "core" }],
  );
  const cliRename = await plan(keyless, "manage_account_group", { action: "rename", name: "core", newName: "main" });
  assert.deepEqual(
    [cliRename.change.rows, cliRename.change.route, cliRename.change.undo],
    [[{ label: "Name", before: null, after: "main" }], "cli", undefined],
  );

  const routing = await plan(admin, "manage_routing_group", {
    action: "set",
    idOrName: "fast",
    routing: "smart",
    note: "work",
  });
  assert.deepEqual(routing.change.rows, [
    { label: "Routing", before: "order", after: "smart" },
    { label: "Note", before: "None", after: "work" },
  ]);
  assert.deepEqual(routing.change.undo.args, { action: "set", idOrName: "fast", routing: "order", note: "" });
  assert.equal(routing.change.risk, "medium");
  const more = await plan(admin, "manage_routing_group", {
    action: "set",
    idOrName: "fast",
    models: "+=claude-opus-5-5",
  });
  assert.deepEqual(more.change.rows, [
    {
      label: "Models",
      before: "nomi/claude/claude-haiku-5-5",
      after: "nomi/claude/claude-haiku-5-5, nomi/claude/claude-opus-5-5",
    },
  ]);
  assert.deepEqual(more.change.undo.args, { action: "set", idOrName: "fast", models: "nomi/claude/claude-haiku-5-5" });
  const gone = await plan(admin, "manage_routing_group", { action: "rm", idOrName: "fast" }, { ledger, now });
  assert.deepEqual(
    [gone.change.risk, gone.change.rows, gone.change.impact],
    [
      "high",
      [{ label: "Models", before: "nomi/claude/claude-haiku-5-5", after: "Deleted" }],
      [{ tone: "warn", text: "Last 7 days: 1 request ($1.00) asked for group/fast" }],
    ],
  );
  const fresh = await plan(admin, "manage_routing_group", {
    action: "add",
    idOrName: "Opus",
    models: "claude-opus-5-5",
  });
  assert.deepEqual(
    [fresh.change.rows, fresh.change.risk],
    [[{ label: "Models", before: "", after: "nomi/claude/claude-opus-5-5" }], "low"],
  );
  const cliGroup = await plan(keyless, "manage_routing_group", { action: "set", idOrName: "fast", models: "-=x/y" });
  assert.deepEqual(cliGroup.change.rows, [{ label: "Models", before: null, after: "Drops x/y" }]);
});

test("changes only the CLI makes read magpie's values through the CLI; without it they show none and cannot be undone", async (t) => {
  const { admin, keyless } = await fakeMagpie(t);
  const fallback = await plan(
    keyless,
    "set_provider_fallback",
    { providerId: "nomi", fallbacks: ["none"] },
    { cli: true },
  );
  assert.deepEqual(
    [fallback.change.rows, fallback.change.undo, fallback.change.effect],
    [[{ label: "Fallback models", before: null, after: "None" }], undefined, "The provider gets no fallback."],
  );
  const withAdmin = await plan(
    admin,
    "set_provider_fallback",
    { providerId: "nomi", fallbacks: ["or/a/b"] },
    { cli: true },
  );
  assert.deepEqual(
    [withAdmin.change.subject, withAdmin.change.rows, withAdmin.change.undo.args, withAdmin.change.route],
    [
      { kind: "provider", name: "Nomi" },
      [{ label: "Fallback models", before: "or/claude/x", after: "or/a/b" }],
      { providerId: "nomi", fallbacks: ["or/claude/x"] },
      "cli",
    ],
  );
  assert.ok(!JSON.stringify(withAdmin).includes("secret-not-shown"), "a provider's key stays out of the card");

  const setting = await plan(
    keyless,
    "set_magpie_setting",
    { action: "set", key: "theme", value: "dark" },
    { bin: fakeCli(t, '"system"') },
  );
  assert.deepEqual(
    [setting.change.rows, setting.change.risk, setting.change.undo.args],
    // a display setting blocks no traffic and is put back from the card
    [[{ label: "theme", before: "system", after: "dark" }], "low", { action: "set", key: "theme", value: "system" }],
  );
  const agent = await plan(
    keyless,
    "set_agent_model",
    { agent: "claude", model: "group/fast" },
    { bin: fakeCli(t, "Claude Code model claude/claude-opus-5-5") },
  );
  assert.deepEqual(
    [agent.change.subject, agent.change.rows, agent.change.risk, agent.change.undo.args],
    [
      { kind: "agent", name: "claude" },
      [{ label: "Model", before: "claude/claude-opus-5-5", after: "group/fast" }],
      "high",
      { agent: "claude", model: "claude/claude-opus-5-5" },
    ],
  );
  const unread = await plan(keyless, "set_agent_model", { agent: "codex", field: "effort", value: "high" });
  assert.deepEqual(
    [unread.change.rows, unread.change.undo],
    [[{ label: "effort", before: null, after: "high" }], undefined],
  );

  const alias = await plan(keyless, "manage_account", {
    action: "alias",
    agent: "claude",
    email: "a@x",
    alias: "--clear",
  });
  assert.deepEqual(
    [alias.change.rows, alias.change.risk, alias.change.undo.args],
    [
      [{ label: "Alias", before: "Alpha", after: "None" }],
      "low",
      { action: "alias", agent: "claude", email: "a@x", alias: "Alpha" },
    ],
  );
  const sync = await plan(keyless, "set_magpie_setting", { action: "sync" });
  assert.deepEqual([sync.change.risk, sync.change.rows, sync.basis], ["low", [], "null"]);
});
