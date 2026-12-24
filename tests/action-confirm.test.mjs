// Confirming an action card against a magpie that keeps its state: a card whose values changed in magpie meanwhile
// does not run and shows the values read then; a done change is undone by a card of its own that puts magpie's state
// back, finding what it undoes by what it is; each write kind has its risk; and "Confirm all" leaves the high-risk
// cards to the user. The fake magpie keeps a routing group's patterns apart from the models they match, and a limit's
// reset time when the limit is replaced, as magpie does.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { declineOpenCards } from "../src/server/ai/actions.ts";
import {
  AiStore,
  continueAfterActions,
  resolveAction,
  resolveBatchActions,
  startAgentTurn,
  undoAction,
} from "../src/server/ai/index.ts";
import { Magpie } from "../src/server/magpie.ts";
import { planWriteAction } from "../src/server/tools/index.ts";
import { setLangSource } from "../src/shared/i18n.ts";
import { fakeMagpieCli } from "./magpie-cli-fixture.mjs";

test.before(() => setLangSource(() => "en"));
test.after(() => setLangSource(() => "zh"));

const INITIAL = {
  keys: [
    { id: "k1", name: "team-a", limit: { period: "day", cost: 5 } },
    {
      id: "k2",
      name: "ci",
      maxConcurrency: 4,
      accounts: ["claude/a@x"],
      models: ["claude/claude-sonnet-5-5"],
      limit: { period: "account", account: "claude/a@x", accountWindow: "7 days", usedPct: 80 },
    },
  ],
  groups: [{ id: "g1", name: "core", accounts: ["claude/a@x", "claude/b@x"] }],
  // As magpie stores them: a group's own members, and its patterns in `match`.
  routing: [
    { id: "fast", name: "Fast", members: ["nomi/claude/claude-haiku-5-5"], routing: "order", note: "work" },
    { id: "mix", name: "Mix", members: ["nomi/claude/claude-opus-5-5"], match: ["nomi/claude/claude-haiku-*"] },
    // names a model its own pattern matches too, which magpie leaves out of `matched`
    { id: "both", name: "Both", members: ["nomi/claude/claude-haiku-5-5"], match: ["nomi/claude/claude-haiku-*"] },
  ],
  models: [
    { id: "nomi/claude/claude-haiku-5-5" },
    { id: "nomi/claude/claude-haiku-4-5" },
    { id: "nomi/claude/claude-opus-5-5" },
  ],
};

/** Sets `field` of `obj`, or leaves it out when empty, as magpie's answers leave out empty fields. */
function put(obj, field, v) {
  if (v === undefined || v === null || v === "" || v === 0 || v === false || (Array.isArray(v) && !v.length))
    delete obj[field];
  else obj[field] = v;
}

/** A magpie whose management API changes `state` as magpie does, and the changes it was asked for. */
function fakeMagpie(initial = INITIAL, key = "admin-key") {
  const state = structuredClone(initial);
  const posts = [];
  const json = (v, status = 200) => ({ status, text: JSON.stringify(v) });
  const keyOf = (id) => state.keys.find((k) => k.id === id);
  const limitsOf = (k) => [k.limit, ...(k.moreLimits || [])].filter(Boolean);
  const setLimits = (k, list) => {
    put(k, "limit", list[0]);
    put(k, "moreLimits", list.slice(1));
  };
  /** A routing group as magpie answers for it: `members` also lists the models its patterns match, in `matched`. */
  const shown = (g) => {
    const like = (p) => new RegExp(`^${p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
    const matched = state.models
      .map((m) => m.id)
      .filter((id) => (g.match || []).some((p) => like(p).test(id)) && !(g.members || []).includes(id));
    if (!g.match?.length) return g;
    const patterns = g.match.map((p) => ({
      pattern: p,
      models: state.models.filter((m) => like(p).test(m.id)).length,
    }));
    return { ...g, members: [...(g.members || []), ...matched], matched, patterns };
  };
  const get = async (url) => {
    const p = url.replace(/^.*\/v1\/magpie\//, "");
    if (p === "admin/gateway-keys") return json({ keys: state.keys });
    if (p === "admin/account-groups") return json({ groups: state.groups });
    if (p === "admin/routing-groups") return json({ groups: state.routing.map(shown), models: state.models });
    if (p.startsWith("admin/routing-groups/")) {
      const g = state.routing.find((x) => x.id === decodeURIComponent(p.split("/").pop()));
      return json(g ? shown(g) : {});
    }
    if (p === "admin/providers") return json({ providers: [] });
    if (p === "accounts") return json({ data: [] });
    return json({}, 404);
  };
  const post = async (url, _headers, raw) => {
    const call = url.replace(/^.*\/v1\/magpie\/admin\//, "");
    const b = JSON.parse(raw);
    posts.push([call, b]);
    const k = b.key && keyOf(b.key);
    if (call === "gateway-keys/concurrency-key") put(k, "maxConcurrency", b.maxConcurrency);
    else if (call === "gateway-keys/sessions-key") put(k, "maxSessions", b.maxSessions);
    else if (call === "gateway-keys/models-key") put(k, "models", b.models);
    else if (call === "gateway-keys/accounts-key") put(k, "accounts", b.accounts);
    else if (call === "gateway-keys/access-key") put(k, "readOnly", b.readOnly);
    else if (call === "gateway-keys/quotas-key") put(k, "quotas", b.quotas);
    else if (call === "gateway-keys/limit-key") {
      const list = limitsOf(k);
      if (b.index > list.length || (!b.limit && b.index === list.length))
        return json({ error: "This key has no such limit" }, 400);
      // A limit replaced by one of its period keeps the time its usage was reset; magpie ignores one it is sent.
      const { since: _, ...limit } = b.limit || {};
      const old = list[b.index];
      if (b.limit) list[b.index] = old?.since && old.period === limit.period ? { ...limit, since: old.since } : limit;
      else if (b.index !== undefined) list.splice(b.index, 1);
      else list.length = 0;
      setLimits(k, list);
    } else if (call === "gateway-keys/reset-limit-key") {
      const list = limitsOf(k);
      list[b.index] = { ...list[b.index], since: "2026-12-05T01:20:41.585789+08:00" };
      setLimits(k, list);
    } else if (call === "account-groups/save") {
      const g = state.groups.find((x) => x.id === b.id);
      if (g) Object.assign(g, { name: b.name, accounts: b.accounts });
      else state.groups.push({ id: `g${state.groups.length + 1}`, name: b.name, accounts: b.accounts });
    } else if (call === "account-groups/remove") state.groups = state.groups.filter((g) => g.id !== b.id);
    else if (call === "routing-groups/create") {
      const g = { id: b.name.toLowerCase(), name: b.name };
      put(g, "members", b.members);
      put(g, "match", b.match);
      state.routing.push(g);
    } else if (call === "routing-groups/delete") state.routing = state.routing.filter((g) => g.id !== b.id);
    else if (call === "routing-groups/update") {
      const g = state.routing.find((x) => x.id === b.id);
      for (const [f, v] of Object.entries(b)) if (f !== "id") put(g, f, v);
    } else return json({ error: `no call ${call}` }, 404);
    return json({});
  };
  const magpie = new Magpie({ key, get, post });
  return { magpie, state, posts };
}

const store = () => new AiStore(20, null);

/** Plans a card in a new thread, as a turn does, and returns the thread and its action id. */
async function card(s, magpie, tool, args, ctx = {}) {
  const th = s.create({ model: "m" });
  const plan = await planWriteAction(tool, { reason: "", ...args }, { magpie, cli: false, bin: "", ...ctx });
  th.actions.set(plan.actionId, plan);
  th.items.push({
    role: "action",
    actionId: plan.actionId,
    tool,
    title: plan.title,
    commandPreview: plan.commandPreview,
    status: "pending",
    output: "",
    change: plan.change,
  });
  return { th, id: plan.actionId };
}

const confirm = (s, magpie, th, actionId, bin = "") =>
  resolveAction({ magpie, store: s, threadId: th.id, actionId, approve: true, bin });

test("a card whose before-value changed in magpie since it was shown does not run, shows the value read now, and runs once confirmed again", async () => {
  const { magpie, state, posts } = fakeMagpie();
  const s = store();
  const { th, id } = await card(s, magpie, "set_key_concurrency", { keyId: "team-a", concurrency: "3" });
  assert.equal(th.items[0].title, "Cap key team-a's requests at once at 3");
  // someone sets the cap meanwhile
  state.keys[0].maxConcurrency = 5;
  const first = await confirm(s, magpie, th, id);
  assert.deepEqual(posts, [], "nothing runs");
  assert.equal(first.item.status, "pending");
  assert.deepEqual(first.item.stale, [{ label: "Max concurrent requests", shown: "No cap", now: "5" }]);
  assert.deepEqual(first.item.change.rows, [{ label: "Max concurrent requests", before: "5", after: "3" }]);
  assert.equal(first.item.title, "Lower key team-a's cap on requests at once from 5 to 3");
  assert.deepEqual(first.item.change.undo.args, { keyId: "k1", concurrency: "5" });

  const second = await confirm(s, magpie, th, id);
  assert.equal(second.item.status, "done");
  assert.equal(second.item.stale, undefined);
  assert.deepEqual(posts, [["gateway-keys/concurrency-key", { key: "k1", maxConcurrency: 3 }]]);
  assert.equal(state.keys[0].maxConcurrency, 3);
});

test("a card whose object magpie deleted since it was shown does not run, and shows the deleted values as unknown", async () => {
  const { magpie, state, posts } = fakeMagpie();
  const s = store();
  const { th, id } = await card(s, magpie, "manage_account_group", { action: "rename", name: "core", newName: "main" });
  state.groups = [];
  const res = await confirm(s, magpie, th, id);
  assert.deepEqual(posts, []);
  assert.equal(res.item.status, "pending", "the group's name is now unknown, which the card shows");
  assert.deepEqual(res.item.stale, [{ label: "Name", shown: "core", now: null }]);
});

/**
 * A magpie CLI that prints the table `list` was given for `gateway-key list`, and the text of `limits` for
 * `gateway-key limit <id>`; it notes every other command in `ran()`.
 */
function fakeCli(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insights-confirm-cli-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const table = path.join(dir, "list");
  const shown = path.join(dir, "limits");
  const log = path.join(dir, "runs");
  const bin = path.join(dir, "magpie");
  fs.writeFileSync(
    bin,
    `#!/bin/sh
if [ "$1 $2" = "gateway-key list" ]; then cat '${table}'
elif [ "$1 $2 $#" = "gateway-key limit 3" ]; then cat '${shown}'
else echo "$*" >> '${log}'; fi
`,
    { mode: 0o755 },
  );
  // As magpie prints the table: each column as wide as its widest cell and two spaces; the key cell is masked shorter
  // when the plugin reads it.
  const cols = ["ID", "NAME", "STATE", "GATEWAY KEY", "LIMIT", "MODELS", "ACCOUNTS", "ACCESS"];
  const list = (models, limit = "-") => {
    const row = ["k1", "team-a", "enabled", "sk-magpie-key-0123456789abcd", limit, models, "all", "full"];
    const widths = cols.map((c, i) => Math.max(c.length, row[i].length) + 2);
    const line = (cells) =>
      cells
        .map((c, i) => c.padEnd(widths[i]))
        .join("")
        .trimEnd();
    fs.writeFileSync(table, `${line(cols)}\n${line(row)}\n`);
  };
  const limits = (text) => fs.writeFileSync(shown, text);
  return { bin, list, limits, ran: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : []) };
}

test("without an admin key the local CLI reads the values before a change, at planning and again at confirming; one it cannot read is unknown and the card still runs", async (t) => {
  const { magpie, posts } = fakeMagpie(INITIAL, "");
  const cli = fakeCli(t);
  const s = store();
  cli.list("all");
  const ctx = { cli: true, bin: cli.bin };
  const { th, id } = await card(s, magpie, "set_key_models", { keyId: "team-a", models: ["claude/*"] }, ctx);
  assert.deepEqual(th.items[0].change.rows, [{ label: "Allowed models", before: "All models", after: "claude/*" }]);
  assert.deepEqual(th.items[0].change.undo.args, { keyId: "k1", models: ["all"] });
  assert.equal(th.items[0].change.route, "cli");
  cli.list("none");
  const stale = await confirm(s, magpie, th, id, cli.bin);
  assert.deepEqual(cli.ran(), [], "nothing runs");
  assert.deepEqual(stale.item.stale, [
    { label: "Allowed models", shown: "All models", now: "None (MCP servers only)" },
  ]);
  assert.equal((await confirm(s, magpie, th, id, cli.bin)).item.status, "done");
  assert.deepEqual(cli.ran(), ["gateway-key models k1 claude/*"]);

  // the table shortens a list of models, so a key held to some is read as unknown
  cli.list("claude/claude-son…");
  const unread = await card(s, magpie, "set_key_models", { keyId: "team-a", models: ["all"] }, ctx);
  const item = unread.th.items[0];
  assert.deepEqual(item.change.rows, [{ label: "Allowed models", before: null, after: "All models" }]);
  assert.equal(item.change.undo, undefined);
  assert.equal(item.change.noUndo, "magpie's current value couldn't be read, so the card can't undo this.");
  assert.equal((await confirm(s, magpie, unread.th, unread.id, cli.bin)).item.status, "done");
  assert.deepEqual(cli.ran().at(-1), "gateway-key models k1 all");
  assert.deepEqual(posts, [], "the management API is not called without its key");
});

/**
 * Each reversible change, as a tool call on INITIAL: confirmed, then undone by the card its Undo plans, which is
 * confirmed in turn; magpie's state is then what it was.
 */
const REVERSIBLE = [
  ["set_key_limit", { keyId: "k1", action: "add", period: "week", cost: 50 }],
  ["set_key_limit", { keyId: "k1", action: "add", period: "day", cost: 20 }],
  // fields added to a limit of the same kind go again: undo puts back the whole limit it had
  ["set_key_limit", { keyId: "k1", action: "add", period: "day", tokens: 1000 }],
  ["set_key_limit", { keyId: "k2", action: "account", account: "claude/a@x", window: "7 days", cost: 30 }],
  ["set_key_limit", { keyId: "k1", action: "add", period: "7d", tokens: 1000, model: "claude/*" }],
  ["set_key_limit", { keyId: "k1", action: "account", account: "claude/a@x", window: "7 days", stopAt: 80 }],
  ["set_key_limit", { keyId: "k1", action: "off" }],
  ["set_key_limit", { keyId: "k1", action: "remove", index: 1 }],
  ["set_key_accounts", { keyId: "k2", accounts: ["all"] }],
  ["set_key_accounts", { keyId: "k1", accounts: ["claude/b@x"] }],
  ["set_key_models", { keyId: "k2", models: ["none"] }],
  ["set_key_models", { keyId: "k1", models: ["claude/*"] }],
  ["set_key_concurrency", { keyId: "k2", concurrency: "8", sessions: "2" }],
  ["set_key_concurrency", { keyId: "k1", concurrency: "3" }],
  ["manage_gateway_key", { action: "access", keyId: "k1", value: "read-only" }],
  ["manage_gateway_key", { action: "quotas", keyId: "k2", value: "on" }],
  ["manage_account_group", { action: "add", name: "spare", accounts: ["claude/c@x"] }],
  ["manage_account_group", { action: "set", name: "core", accounts: ["claude/a@x"] }],
  ["manage_account_group", { action: "rename", name: "core", newName: "main" }],
  ["manage_routing_group", { action: "add", idOrName: "Opus", models: "claude-opus-5-5" }],
  ["manage_routing_group", { action: "set", idOrName: "fast", routing: "smart", note: "" }],
  ["manage_routing_group", { action: "set", idOrName: "fast", models: "+=claude-opus-5-5", compact: "200k" }],
  ["manage_routing_group", { action: "set", idOrName: "fast", models: "claude-opus-5-5", stays: "session" }],
  // a pattern stays a pattern: the models it matched are not fixed as members
  ["manage_routing_group", { action: "set", idOrName: "mix", models: "claude-opus-5-5" }],
  ["manage_routing_group", { action: "set", idOrName: "mix", models: "+=claude-haiku-5-5" }],
  ["manage_routing_group", { action: "set", idOrName: "both", models: "claude-opus-5-5" }],
];

test("each reversible change is undone by a card of its own, which runs only once confirmed and puts magpie's state back", async () => {
  for (const [tool, args] of REVERSIBLE) {
    const what = `${tool} ${JSON.stringify(args)}`;
    const { magpie, state } = fakeMagpie();
    const s = store();
    const { th, id } = await card(s, magpie, tool, args);
    assert.ok(th.items[0].change.undo, `${what} offers Undo`);
    assert.equal((await confirm(s, magpie, th, id)).item.status, "done", what);
    assert.notDeepEqual(state, INITIAL, `${what} changes magpie`);
    const changed = structuredClone(state);
    const { item } = await undoAction({ magpie, store: s, threadId: th.id, actionId: id, bin: "" });
    assert.equal(item.status, "pending", what);
    assert.deepEqual(item.undoOf, { actionId: id, title: th.items[0].title }, what);
    assert.equal(th.items[0].undoneBy, item.actionId, what);
    assert.deepEqual(state, changed, `${what}: planning the undo changes nothing`);
    await assert.rejects(
      undoAction({ magpie, store: s, threadId: th.id, actionId: id, bin: "" }),
      /planned already/,
      `${what} is undone once`,
    );
    assert.equal((await confirm(s, magpie, th, item.actionId)).item.status, "done", what);
    assert.deepEqual(state, INITIAL, `${what}: the undo puts magpie's state back`);
    await assert.rejects(
      undoAction({ magpie, store: s, threadId: th.id, actionId: item.actionId, bin: "" }),
      /can't be undone/,
      `${what}: an undo is not undone in turn`,
    );
  }
});

test("a change that cannot be undone says why on its card before it is confirmed, and offers no Undo once done", async () => {
  const { magpie } = fakeMagpie();
  const twoLimits = {
    ...INITIAL,
    keys: [{ id: "k1", name: "team-a", limit: { period: "day", cost: 5 }, moreLimits: [{ period: "week", cost: 9 }] }],
  };
  const cases = [
    [magpie, "manage_gateway_key", { action: "issue", ttl: "1h" }, /can't take the key back/],
    [magpie, "manage_account_group", { action: "remove", name: "core" }, /deleted group can't be restored/],
    [magpie, "manage_routing_group", { action: "rm", idOrName: "fast" }, /its rules and other settings/],
    [magpie, "manage_routing_group", { action: "add", idOrName: "fast", models: "claude-opus-5-5" }, /replaces/],
    [magpie, "set_key_limit", { keyId: "k1", action: "reset" }, /can't be put back/],
    [fakeMagpie(twoLimits).magpie, "set_key_limit", { keyId: "k1", action: "off" }, /2 limits/],
  ];
  for (const [m, tool, args, why] of cases) {
    const { th, id } = await card(store(), m, tool, args);
    const { change } = th.items[0];
    assert.equal(change.undo, undefined, tool);
    assert.match(change.noUndo, why, `${tool} ${JSON.stringify(args)}`);
    if (tool === "manage_routing_group" && args.action === "rm") {
      const own = fakeMagpie().magpie;
      const s = store();
      const done = await card(s, own, tool, args);
      assert.equal((await confirm(s, own, done.th, done.id)).item.status, "done");
      await assert.rejects(
        undoAction({ magpie: own, store: s, threadId: done.th.id, actionId: done.id, bin: "" }),
        /can't be undone/,
      );
    }
    assert.ok(id);
  }
});

test("each write kind has its risk: low blocks nothing and is undone from the card, medium can block or slow part of the traffic or let spend grow, high blocks a class of traffic or cannot be restored", async (t) => {
  const agents = fakeMagpieCli(t, { ls: "Claude Code  group/x  ~/.claude/a\nCodex  gpt-6  ·  effort low  ~/.codex/b" });
  const { magpie } = fakeMagpie({
    ...INITIAL,
    keys: [
      ...INITIAL.keys,
      { id: "k3", name: "two", limit: { period: "day", cost: 5 }, moreLimits: [{ period: "week", cost: 9 }] },
    ],
  });
  const RISKS = [
    ["set_key_limit", { keyId: "k1", action: "add", period: "week", cost: 50 }, "medium"],
    ["set_key_limit", { keyId: "k1", action: "off" }, "medium"],
    ["set_key_limit", { keyId: "k3", action: "off" }, "high"],
    ["set_key_limit", { keyId: "k1", action: "reset" }, "medium"],
    ["set_key_limit", { keyId: "k1", action: "remove", index: 1 }, "medium"],
    ["set_key_accounts", { keyId: "k2", accounts: ["all"] }, "medium"],
    ["set_key_accounts", { keyId: "k1", accounts: ["claude/b@x"] }, "medium"],
    ["set_key_models", { keyId: "k2", models: ["all"] }, "medium"],
    ["set_key_models", { keyId: "k1", models: ["claude/*"] }, "medium"],
    ["set_key_models", { keyId: "k1", models: ["none"] }, "high"],
    ["set_key_concurrency", { keyId: "k2", concurrency: "8" }, "low"],
    ["set_key_concurrency", { keyId: "k2", concurrency: "2" }, "medium"],
    ["set_key_concurrency", { keyId: "k1", concurrency: "3" }, "medium"],
    ["set_key_concurrency", { keyId: "k2", concurrency: "off" }, "medium"],
    ["manage_gateway_key", { action: "access", keyId: "k1", value: "read-only" }, "high"],
    ["manage_gateway_key", { action: "access", keyId: "k1", value: "full" }, "medium"],
    ["manage_gateway_key", { action: "quotas", keyId: "k1", value: "on" }, "low"],
    ["manage_gateway_key", { action: "memory", keyId: "k1", value: "on" }, "medium"],
    ["manage_gateway_key", { action: "issue", ttl: "1h", readOnly: true }, "low"],
    ["manage_gateway_key", { action: "issue", ttl: "1h", cost: 5 }, "medium"],
    ["manage_account_group", { action: "add", name: "spare", accounts: ["claude/c@x"] }, "low"],
    ["manage_account_group", { action: "set", name: "core", accounts: ["claude/a@x"] }, "medium"],
    ["manage_account_group", { action: "rename", name: "core", newName: "main" }, "low"],
    ["manage_account_group", { action: "remove", name: "core" }, "high"],
    ["manage_routing_group", { action: "add", idOrName: "Opus", models: "claude-opus-5-5" }, "low"],
    ["manage_routing_group", { action: "add", idOrName: "fast", models: "claude-opus-5-5" }, "high"],
    ["manage_routing_group", { action: "set", idOrName: "fast", routing: "smart" }, "medium"],
    ["manage_routing_group", { action: "set", idOrName: "fast", note: "for work" }, "low"],
    ["manage_routing_group", { action: "rm", idOrName: "fast" }, "high"],
    ["manage_account", { action: "alias", agent: "claude", email: "a@x", alias: "Work" }, "low"],
    ["manage_account", { action: "switch", agent: "claude", email: "next" }, "medium"],
    ["manage_account", { action: "checkin" }, "low"],
    ["manage_account", { action: "refresh" }, "low"],
    ["set_provider_fallback", { providerId: "nomi", fallbacks: ["or/claude/x"] }, "medium"],
    ["set_agent_model", { agent: "claude", model: "group/fast" }, "high"],
    ["set_agent_model", { agent: "codex", field: "effort", value: "high" }, "medium"],
    ["set_magpie_setting", { action: "set", key: "theme", value: "dark" }, "low"],
    ["set_magpie_setting", { action: "set", key: "dayStart", value: "4" }, "medium"],
    ["set_magpie_setting", { action: "sync" }, "low"],
  ];
  const got = [];
  for (const [tool, args] of RISKS) {
    const plan = await planWriteAction(
      tool,
      { reason: "", ...args },
      { magpie, cli: true, bin: tool === "set_agent_model" ? agents.bin : "" },
    );
    got.push([tool, args, plan.change.risk]);
  }
  assert.deepEqual(got, RISKS);
});

test('"Confirm all" leaves the high-risk cards for the user to decide one by one, and canceling all covers them', async () => {
  const { magpie, posts } = fakeMagpie();
  const s = store();
  const th = s.create({ model: "m" });
  const plans = [];
  for (const [tool, args] of [
    ["set_key_concurrency", { keyId: "k1", concurrency: "3" }],
    ["manage_gateway_key", { action: "access", keyId: "k2", value: "read-only" }],
    ["manage_gateway_key", { action: "quotas", keyId: "k1", value: "on" }],
  ]) {
    const plan = await planWriteAction(tool, { reason: "", ...args }, { magpie, cli: false, bin: "" });
    th.actions.set(plan.actionId, plan);
    th.items.push({
      role: "action",
      actionId: plan.actionId,
      title: plan.title,
      status: "pending",
      change: plan.change,
    });
    plans.push(plan);
  }
  const all = await resolveBatchActions({ magpie, store: s, threadId: th.id, approve: true, bin: "" });
  assert.deepEqual([all.count, all.ok, all.skipped, all.stale], [2, 2, 1, 0]);
  assert.deepEqual(
    posts.map(([call]) => call),
    ["gateway-keys/concurrency-key", "gateway-keys/quotas-key"],
  );
  assert.deepEqual(
    th.items.map((x) => x.status),
    ["done", "pending", "done"],
    "the read-only card is still open",
  );
  const cancel = await resolveBatchActions({ magpie, store: s, threadId: th.id, approve: false, bin: "" });
  assert.deepEqual([cancel.count, cancel.canceled, th.items[1].status], [1, 1, "canceled"]);
  assert.equal(posts.length, 2);
  assert.equal(plans[1].change.risk, "high");
});

test("an undo card's outcome goes into the model's history without asking the model, and its cancellation not at all", async () => {
  const { magpie } = fakeMagpie();
  const s = store();
  const notes = (th) => th.messages.filter((m) => m.role === "user").map((m) => m.content);
  const done = async () => {
    const { th, id } = await card(s, magpie, "set_key_concurrency", { keyId: "k1", concurrency: "3" });
    const first = await confirm(s, magpie, th, id);
    assert.equal(first.noted, true, "a card no turn waits for is answered");
    const { item } = await undoAction({ magpie, store: s, threadId: th.id, actionId: id, bin: "" });
    return { th, undo: item.actionId, before: notes(th).length };
  };

  const ran = await done();
  const res = await confirm(s, magpie, ran.th, ran.undo);
  assert.equal(res.item.status, "done");
  assert.equal(res.noted, false, "the model is not asked about the undo");
  assert.equal(notes(ran.th).length, ran.before + 1);
  assert.match(notes(ran.th).at(-1), /executed "Remove key team-a's cap on requests at once"/);

  const canceled = await done();
  const out = await resolveAction({
    magpie,
    store: s,
    threadId: canceled.th.id,
    actionId: canceled.undo,
    approve: false,
    bin: "",
  });
  assert.deepEqual([out.item.status, out.noted, notes(canceled.th).length], ["canceled", false, canceled.before]);
});

const undo = (s, magpie, th, actionId) => undoAction({ magpie, store: s, threadId: th.id, actionId, bin: "" });

/** k1 with its daily limit, a weekly one added by a confirmed card, and that card's thread. */
async function weeklyAdded() {
  const fake = fakeMagpie();
  const s = store();
  const { th, id } = await card(s, fake.magpie, "set_key_limit", {
    keyId: "k1",
    action: "add",
    period: "week",
    cost: 50,
  });
  assert.equal((await confirm(s, fake.magpie, th, id)).item.status, "done");
  assert.deepEqual(fake.state.keys[0].moreLimits, [{ period: "week", cost: 50 }]);
  return { ...fake, s, th, id };
}

test("undoing an added limit removes that limit, found by what it is, even after other changes moved it", async () => {
  const { magpie, state, posts, s, th, id } = await weeklyAdded();
  // someone drops the daily limit and adds a monthly one: the weekly limit is now #1 and #2 is the monthly
  state.keys[0].limit = { period: "week", cost: 50 };
  state.keys[0].moreLimits = [{ period: "month", cost: 100 }];
  const { item } = await undo(s, magpie, th, id);
  assert.equal(item.title, "Remove key team-a's limit of $50 per week");
  assert.deepEqual(item.change.rows, [{ label: "Weekly spend limit", before: "$50", after: "None" }]);
  assert.equal((await confirm(s, magpie, th, item.actionId)).item.status, "done");
  assert.deepEqual(posts.at(-1), ["gateway-keys/limit-key", { key: "k1", index: 0 }]);
  assert.deepEqual([state.keys[0].limit, state.keys[0].moreLimits], [{ period: "month", cost: 100 }, undefined]);
});

test("an undo whose limit is gone or was changed says so and runs nothing, also when that happens after it was planned", async () => {
  const cases = [
    ["changed", (k) => (k.moreLimits = [{ period: "week", cost: 60 }]), /was changed since: it is now \$60 per week/],
    ["gone", (k) => delete k.moreLimits, /no longer has its limit of \$50 per week, so there is nothing to undo/],
  ];
  for (const [what, change, why] of cases) {
    // before the undo is planned
    const early = await weeklyAdded();
    change(early.state.keys[0]);
    const sent = early.posts.length;
    const { item } = await undo(early.s, early.magpie, early.th, early.id);
    assert.match(item.change.blocked, why, what);
    assert.deepEqual([item.change.undo, item.change.noUndo, item.commandPreview], [undefined, undefined, ""], what);
    await assert.rejects(confirm(early.s, early.magpie, early.th, item.actionId), why, what);
    const all = await resolveBatchActions({ ...early, store: early.s, threadId: early.th.id, approve: true, bin: "" });
    assert.deepEqual([all.count, all.ok, all.skipped], [0, 0, 0], `${what}: Confirm all leaves it, not as high-risk`);
    assert.equal(early.posts.length, sent, `${what}: nothing ran`);

    // after it was planned, before it is confirmed
    const late = await weeklyAdded();
    const planned = await undo(late.s, late.magpie, late.th, late.id);
    assert.equal(planned.item.change.blocked, undefined);
    change(late.state.keys[0]);
    const sentLate = late.posts.length;
    const res = await confirm(late.s, late.magpie, late.th, planned.item.actionId);
    assert.equal(res.item.status, "pending", what);
    assert.match(res.item.change.blocked, why, what);
    assert.equal(late.posts.length, sentLate, `${what}: nothing ran`);
  }
});

test("undoing a removed limit adds it back after the key's other limits, and says so and that its usage counts from the start of its period, a reset dropped", async () => {
  const twoLimits = {
    ...INITIAL,
    keys: [
      {
        id: "k1",
        name: "team-a",
        limit: { period: "day", cost: 5, since: "2026-12-05T01:20:41.585789+08:00" },
        moreLimits: [{ period: "week", cost: 50 }],
      },
    ],
  };
  const { magpie, state } = fakeMagpie(twoLimits);
  const s = store();
  const { th, id } = await card(s, magpie, "set_key_limit", { keyId: "k1", action: "remove", index: 1 });
  assert.equal((await confirm(s, magpie, th, id)).item.status, "done");
  const { item } = await undo(s, magpie, th, id);
  assert.equal(item.title, "Add back key team-a's limit of $5 per day");
  assert.deepEqual(item.change.notes, [
    {
      text: "Its usage counts from the start of its period again, not from its reset at {time}.",
      time: "2026-12-05T01:20:41.585789+08:00",
    },
    { text: "magpie adds it after the key's other limits, as limit #2; it was #1." },
  ]);
  assert.equal((await confirm(s, magpie, th, item.actionId)).item.status, "done");
  assert.deepEqual(
    [state.keys[0].limit, state.keys[0].moreLimits],
    [{ period: "week", cost: 50 }, [{ period: "day", cost: 5 }]],
  );

  // the last limit goes back to its own place; its usage note stays
  const last = fakeMagpie(twoLimits);
  const lastCard = await card(s, last.magpie, "set_key_limit", { keyId: "k1", action: "remove", index: 2 });
  await confirm(s, last.magpie, lastCard.th, lastCard.id);
  const back = await undo(s, last.magpie, lastCard.th, lastCard.id);
  assert.deepEqual(back.item.change.notes, [
    { text: "Its usage counts from the start of its period, including what the key used while it was removed." },
  ]);
  await confirm(s, last.magpie, lastCard.th, back.item.actionId);
  assert.deepEqual(last.state.keys[0].moreLimits, [{ period: "week", cost: 50 }]);
});

test("two Undo requests at once plan one undo card, and a plan that fails leaves Undo free", async () => {
  const { magpie } = fakeMagpie();
  const s = store();
  const { th, id } = await card(s, magpie, "set_key_concurrency", { keyId: "k1", concurrency: "3" });
  await confirm(s, magpie, th, id);
  const action = th.actions.get(id);
  const inverse = action.change.undo;
  action.change.undo = { tool: "no_such_tool", args: {} };
  await assert.rejects(undo(s, magpie, th, id), /Unknown write tool/);
  action.change.undo = inverse;

  const both = await Promise.allSettled([undo(s, magpie, th, id), undo(s, magpie, th, id)]);
  assert.deepEqual(
    both.map((r) => r.status),
    ["fulfilled", "rejected"],
  );
  assert.match(both[1].reason.message, /planned already/);
  assert.equal(th.items.filter((x) => x.undoOf).length, 1);
});

test("an open undo card does not hold back the reply to the cards the model planned", async () => {
  const { magpie } = fakeMagpie();
  const asked = [];
  magpie.chatStream = async ({ messages }) => {
    asked.push(messages.filter((m) => m.role === "user").map((m) => m.content));
    return { text: "Both are set.", toolCalls: [], usage: { prompt_tokens: 1, completion_tokens: 1 } };
  };
  const s = store();
  // two cards no turn waits for, as after a restart
  const th = s.create({ model: "m" });
  th.messages.push({ role: "user", content: "cap both keys" });
  const ids = [];
  for (const args of [
    { keyId: "k1", concurrency: "3" },
    { keyId: "k2", concurrency: "2" },
  ]) {
    const plan = await planWriteAction("set_key_concurrency", { reason: "", ...args }, { magpie, cli: false, bin: "" });
    th.actions.set(plan.actionId, plan);
    th.items.push({
      role: "action",
      actionId: plan.actionId,
      title: plan.title,
      status: "pending",
      change: plan.change,
    });
    ids.push(plan.actionId);
  }
  const ctx = { magpie, store: s, threadId: th.id, canWrite: true, bin: "" };
  const decide = async (actionId) => {
    const res = await confirm(s, magpie, th, actionId);
    return res.noted ? continueAfterActions(ctx) : null;
  };
  assert.equal(await decide(ids[0]), null, "B is still open");
  const { item } = await undo(s, magpie, th, ids[0]);
  assert.ok(await decide(ids[1]), "the reply starts with the undo card still open");
  for (let i = 0; i < 100 && th.running; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(asked.length, 1);
  assert.equal(asked[0].filter((x) => x.includes("[System notice] The user confirmed")).length, 2);
  assert.equal(th.items.at(-1).text, "Both are set.");

  assert.equal((await confirm(s, magpie, th, item.actionId)).noted, false);
  assert.equal(asked.length, 1, "the undo card's outcome asks the model nothing");
});

test("a card reading magpie's values again before it runs is saved as pending, so a restart then leaves it to be confirmed", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insights-confirm-save-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ai-threads.json");
  const { magpie, posts } = fakeMagpie();
  const s = new AiStore(20, file);
  const { th, id } = await card(s, magpie, "set_key_concurrency", { keyId: "k1", concurrency: "3" });
  let open = () => {};
  const gate = new Promise((r) => {
    open = r;
  });
  const read = magpie.adminRead.bind(magpie);
  magpie.adminRead = async (p) => {
    await gate;
    return read(p);
  };
  const confirming = confirm(s, magpie, th, id);
  assert.equal(th.items[0].status, "running", "the page shows it running");
  s.save(true);
  await s.flush();
  const saved = JSON.parse(fs.readFileSync(file, "utf8")).threads[0];
  assert.deepEqual([saved.actions[0].status, saved.items[0].status], ["pending", "pending"]);
  assert.equal(saved.actions[0].rechecking, undefined);
  const restarted = new AiStore(20, file).get(th.id);
  assert.deepEqual([restarted.actions.get(id).status, restarted.items[0].status], ["pending", "pending"]);

  open();
  assert.equal((await confirming).item.status, "done");
  assert.equal(posts.length, 1);
  await s.flush();
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).threads[0].actions[0].status, "done");
});

test("a message sent instead of deciding declines the model's open cards with a note, and an open undo card without one", async () => {
  const { magpie } = fakeMagpie();
  const s = store();
  const { th, id } = await card(s, magpie, "set_key_concurrency", { keyId: "k1", concurrency: "3" });
  await confirm(s, magpie, th, id);
  const { item } = await undo(s, magpie, th, id);
  const plan = await planWriteAction(
    "set_key_concurrency",
    { reason: "", keyId: "k2", concurrency: "2" },
    { magpie, cli: false, bin: "" },
  );
  th.actions.set(plan.actionId, plan);
  th.items.push({ role: "action", actionId: plan.actionId, title: plan.title, status: "pending", change: plan.change });
  const before = th.messages.length;
  declineOpenCards(s, th);
  assert.deepEqual(
    [th.actions.get(item.actionId).status, th.actions.get(plan.actionId).status],
    ["canceled", "canceled"],
  );
  assert.deepEqual(
    th.messages.slice(before).map((m) => m.content),
    [
      `[System notice] The user declined the action "${plan.title}" by sending the next message instead; nothing was changed.`,
    ],
  );
});

test("a cap added to a limit of its kind is titled as added, and its undo puts back the limit without it, titled as removed", async () => {
  const { magpie, state } = fakeMagpie();
  const s = store();
  const { th, id } = await card(s, magpie, "set_key_limit", {
    keyId: "k1",
    action: "add",
    period: "day",
    tokens: 1000,
  });
  assert.equal(th.items[0].title, "Add a daily token limit of 1.0K tokens to key team-a");
  await confirm(s, magpie, th, id);
  assert.deepEqual(state.keys[0].limit, { period: "day", cost: 5, tokens: 1000 });
  const { item } = await undo(s, magpie, th, id);
  assert.equal(item.title, "Remove key team-a's daily token limit of 1.0K tokens");
  assert.deepEqual(item.change.rows, [{ label: "Daily token limit", before: "1.0K tokens", after: "None" }]);
  assert.equal((await confirm(s, magpie, th, item.actionId)).item.status, "done");
  assert.deepEqual(state.keys[0].limit, { period: "day", cost: 5 });
});

test("without an admin key, a limit added through the CLI is removed again by its Undo, found by what it is", async (t) => {
  const { magpie, posts } = fakeMagpie({ ...INITIAL, keys: [{ id: "k1", name: "team-a" }] }, "");
  const cli = fakeCli(t);
  cli.list("all");
  const s = store();
  const ctx = { cli: true, bin: cli.bin };
  const { th, id } = await card(
    s,
    magpie,
    "set_key_limit",
    { keyId: "team-a", action: "add", period: "week", cost: 50 },
    ctx,
  );
  const { change } = th.items[0];
  assert.deepEqual(
    [change.route, change.rows, change.undo.args.action],
    ["cli", [{ label: "Weekly spend limit", before: "None", after: "$50" }], "drop"],
  );
  assert.equal((await confirm(s, magpie, th, id, cli.bin)).item.status, "done");
  assert.deepEqual(cli.ran(), ["gateway-key limit k1 add week --cost 50"]);
  // as magpie lists the key now
  cli.list("all", "$0.00/$50.00 per week");
  cli.limits(
    [
      "Key     team-a (k1)",
      "Window  this week, 2026-12-21 00:00 – 2026-12-28 00:00 (local time)",
      "Tokens  0 used, no cap",
      "Cost    $0.00 used of $50.00, $50.00 left (estimate at Usage prices)",
      "State   open",
    ].join("\n"),
  );
  const { item } = await undoAction({ magpie, store: s, threadId: th.id, actionId: id, bin: cli.bin });
  assert.equal((await confirm(s, magpie, th, item.actionId, cli.bin)).item.status, "done");
  assert.equal(cli.ran().at(-1), "gateway-key limit k1 remove 1");
  assert.deepEqual(posts, []);
});

test("without an admin key, a limit removed through the API goes back through the CLI with its cache reads and every model", async (t) => {
  const limit = { period: "week", cost: 50, cacheReads: true, models: ["claude/a", "claude/b"] };
  const { magpie } = fakeMagpie({ ...INITIAL, keys: [{ id: "k1", name: "team-a", limit }] });
  const s = store();
  const { th, id } = await card(s, magpie, "set_key_limit", { keyId: "k1", action: "remove", index: 1 });
  await confirm(s, magpie, th, id);
  // the admin key is gone from the settings afterwards
  const keyless = fakeMagpie({ ...INITIAL, keys: [{ id: "k1", name: "team-a" }] }, "").magpie;
  const cli = fakeCli(t);
  cli.list("all");
  const { item } = await undoAction({ magpie: keyless, store: s, threadId: th.id, actionId: id, bin: cli.bin });
  assert.equal(
    item.commandPreview,
    "magpie gateway-key limit k1 add week --cost 50 --cache-reads --model claude/a --model claude/b",
  );
  assert.deepEqual([item.change.route, item.change.undo.args.action], ["cli", "drop"]);
  assert.equal((await confirm(s, keyless, th, item.actionId, cli.bin)).item.status, "done");
  assert.deepEqual(cli.ran(), [
    "gateway-key limit k1 add week --cost 50 --cache-reads --model claude/a --model claude/b",
  ]);
});

test("the model cannot plan the undo-only limit actions: each call gets an error and no card", async () => {
  const { magpie, posts } = fakeMagpie();
  const requests = [];
  const limit = { period: "day", cost: 5 };
  const calls = [
    { action: "put", limit: { period: "day", cost: 500, extra: "hidden" }, from: limit },
    { action: "drop", limit },
    { action: "restore", limit: { period: "month", cost: 1 }, at: 0 },
  ].map((args, i) => ({
    id: `tc-${i}`,
    type: "function",
    function: { name: "set_key_limit", arguments: JSON.stringify({ keyId: "k1", reason: "", ...args }) },
  }));
  magpie.chatStream = async ({ messages }) => {
    requests.push(structuredClone(messages));
    return requests.length === 1
      ? { text: "", toolCalls: calls }
      : { text: "Those are not actions I can plan.", toolCalls: [] };
  };
  const s = store();
  const th = startAgentTurn({ magpie, store: s, userText: "tidy the limits", model: "m", canWrite: true, bin: "" });
  for (let i = 0; i < 200 && th.running; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(th.running, false);
  assert.deepEqual(
    th.items.filter((x) => x.role === "action"),
    [],
  );
  assert.equal(th.actions.size, 0);
  const results = requests[1].filter((m) => m.role === "tool").map((m) => JSON.parse(m.content).error);
  assert.deepEqual(results, [
    "Unknown limit action: put. Use one of: add, account, off, reset, remove",
    "Unknown limit action: drop. Use one of: add, account, off, reset, remove",
    "Unknown limit action: restore. Use one of: add, account, off, reset, remove",
  ]);
  assert.deepEqual(posts, []);
});

test("a limit with a field magpie does not store is refused, and a limit read from magpie with one the card does not know offers no Undo", async () => {
  const { magpie } = fakeMagpie();
  const plan = (args) =>
    planWriteAction("set_key_limit", { reason: "", keyId: "k1", ...args }, { magpie, cli: false, bin: "", undo: true });
  for (const limit of [
    { period: "day", cost: 500, extra: "hidden" },
    { period: "day", cost: "500" },
    { period: "forever", cost: 5 },
    { period: "day", cost: 5, models: ["--all"] },
    ["day", 5],
  ])
    await assert.rejects(
      plan({ action: "put", limit, from: { period: "day", cost: 5 } }),
      /only the fields magpie stores/,
      JSON.stringify(limit),
    );
  await assert.rejects(
    plan({ action: "restore", limit: { period: "week", cost: 9, burst: 2 }, at: 0 }),
    /only the fields/,
  );

  const odd = fakeMagpie({
    ...INITIAL,
    keys: [{ id: "k1", name: "team-a", limit: { period: "day", cost: 5, burst: 2 } }],
  });
  const ctx = { magpie: odd.magpie, cli: false, bin: "" };
  const removed = await planWriteAction("set_key_limit", { reason: "", keyId: "k1", action: "remove", index: 1 }, ctx);
  const raised = await planWriteAction(
    "set_key_limit",
    { reason: "", keyId: "k1", action: "add", period: "day", cost: 9 },
    ctx,
  );
  for (const p of [removed, raised]) {
    assert.equal(p.change.undo, undefined, p.title);
    assert.equal(p.change.noUndo, "This limit has settings the card doesn't know, so it can't put it back as it was.");
  }
});

test("adding a limit back says how its usage counts again, by its period: a day's from the period's start, a total's, a rolling one's and an account window's from zero", async () => {
  const since = "2026-12-05T02:06:16.93315+08:00";
  const cases = [
    [
      { period: "total", cost: 100, since },
      {
        text: "It counts from zero again when it is added back: what the key used since {time} no longer counts toward it.",
        time: since,
      },
    ],
    [
      { period: "days", days: 7, cost: 9, since },
      {
        text: "It counts from zero again when it is added back: what the key used since {time} no longer counts toward it.",
        time: since,
      },
    ],
    [
      { period: "account", account: "claude/a@x", accountWindow: "5h", cost: 3, since },
      {
        text: "It counts from zero again when it is added back: what the key used since {time} no longer counts toward it.",
        time: since,
      },
    ],
    [{ period: "account", account: "claude/a@x", accountWindow: "5h", usedPct: 80, since }, undefined],
    [
      { period: "month", cost: 12.345 },
      { text: "Its usage counts from the start of its period, including what the key used while it was removed." },
    ],
  ];
  for (const [limit, note] of cases) {
    const { magpie } = fakeMagpie({ ...INITIAL, keys: [{ id: "k1", name: "team-a", limit }] });
    const p = await planWriteAction(
      "set_key_limit",
      { reason: "", keyId: "k1", action: "restore", limit, at: 0 },
      { magpie, cli: false, bin: "", undo: true },
    );
    assert.deepEqual(p.change.notes, undefined, `${limit.period}: the limit is there already`);
    const none = fakeMagpie({ ...INITIAL, keys: [{ id: "k1", name: "team-a" }] }).magpie;
    const back = await planWriteAction(
      "set_key_limit",
      { reason: "", keyId: "k1", action: "restore", limit, at: 0 },
      { magpie: none, cli: false, bin: "", undo: true },
    );
    assert.deepEqual(back.change.notes, note ? [note] : undefined, limit.period);
  }
});

test("a limit of every period kind is worded in English and Chinese: its title, row labels and effect name the period, never a raw period id, and say nothing of a reset where nothing resets", async () => {
  const since = "2026-12-05T02:06:16.93315+08:00";
  const account = { period: "account", account: "claude/a@x", accountWindow: "weekly", since };
  const KINDS = [
    ["day", { period: "day", cost: 9 }, { period: "day", cost: 9 }],
    ["week", { period: "week", tokens: 1000 }, { period: "week", tokens: 1000 }],
    ["month", { period: "month", cost: 9, tokens: 1000 }, { period: "month", cost: 9, tokens: 1000 }],
    ["total", { period: "total", cost: 9, since }, null],
    ["7d", { period: "days", days: 7, cost: 9, since }, { period: "7d", cost: 9 }],
    ["24h", { period: "hours", hours: 24, tokens: 1000, since }, { period: "24h", tokens: 1000 }],
    [
      "account stop",
      { ...account, usedPct: 80 },
      { action: "account", account: "claude/a@x", window: "weekly", stopAt: 80 },
    ],
    ["account cost", { ...account, cost: 3 }, { action: "account", account: "claude/a@x", window: "weekly", cost: 3 }],
  ];
  const RAW = {
    // as the fallbacks would show one: "per total", "$9 total", "(7d)", "7d"
    en: /\b\d+[dh]\b|\bper (total|account|days|hours)\b|\d (total|account)\b|\((day|week|month|total|days|hours|account)\)/,
    zh: /\b(day|week|month|total|days|hours|account)\b|\b\d+[dh]\b/,
  };
  const RESET = { en: /reset/i, zh: /重置/ };
  const ctx = (magpie) => ({ magpie, cli: false, bin: "", undo: true });
  try {
    for (const lang of ["en", "zh"]) {
      setLangSource(() => lang);
      for (const [kind, limit, add] of KINDS) {
        const withIt = fakeMagpie({ ...INITIAL, keys: [{ id: "k1", name: "team-a", limit }] }).magpie;
        const without = fakeMagpie({ ...INITIAL, keys: [{ id: "k1", name: "team-a" }] }).magpie;
        const plan = (magpie, args) =>
          planWriteAction("set_key_limit", { reason: "", keyId: "k1", ...args }, ctx(magpie));
        const plans = [
          ["remove", await plan(withIt, { action: "remove", index: 1 })],
          ["add back", await plan(without, { action: "restore", limit, at: 0 })],
        ];
        if (add) plans.push(["add", await plan(without, add.action ? add : { action: "add", ...add })]);
        for (const [what, p] of plans) {
          const texts = [p.title, ...p.change.rows.map((r) => r.label), p.change.effect];
          const at = `${lang} ${kind} ${what}: ${texts.join(" | ")}`;
          assert.ok(
            texts.every((x) => x && !RAW[lang].test(x)),
            at,
          );
          if (kind === "total" || kind === "account stop")
            assert.ok(
              texts.every((x) => !RESET[lang].test(x)),
              `${at}: nothing resets`,
            );
        }
      }
    }
  } finally {
    setLangSource(() => "en");
  }
  // as the card reads in English
  const total = { period: "total", cost: 9, since };
  const none = fakeMagpie({ ...INITIAL, keys: [{ id: "k1", name: "team-a" }] }).magpie;
  const back = await planWriteAction(
    "set_key_limit",
    { reason: "", keyId: "k1", action: "restore", limit: total, at: 0 },
    ctx(none),
  );
  assert.deepEqual(
    [back.title, back.change.rows, back.change.effect, back.change.impact],
    [
      "Add back key team-a's limit of $9 in total",
      [{ label: "Total spend limit", before: "None", after: "$9" }],
      "Once the key has used this much in all, magpie answers its requests with an error; the limit does not start over by itself.",
      [],
    ],
  );
});
