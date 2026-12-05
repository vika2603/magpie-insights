// Write actions against a fake magpie that answers its management API as magpie does: what reaches magpie, with
// which key, and what the user is told when magpie refuses.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Magpie } from "../src/server/magpie.ts";
import { runMagpieCli } from "../src/server/tools/cli.ts";
import { executePendingAction, planWriteAction } from "../src/server/tools/index.ts";

/** A magpie on a free port: its state, every request it got, and refusals as its management API words them. */
async function fakeMagpie(t) {
  const state = {
    keys: [{ id: "k1", name: "ci", limit: { period: "day", cost: 5 }, moreLimits: [{ period: "week", tokens: 0 }] }],
    groups: [{ id: "g1", name: "core", accounts: ["claude/a", "claude/b"] }],
    routing: [{ id: "fast", name: "Fast", members: ["nomi/claude/claude-haiku-5-5"] }],
    models: [
      { id: "nomi/claude/claude-haiku-5-5" },
      { id: "nomi/claude/claude-opus-5-5" },
      { id: "nomi/openai/gpt-5" },
      { id: "direct/openai/gpt-5" },
    ],
  };
  const seen = [];
  const srv = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : null;
      seen.push({ method: req.method, path: req.url, auth: req.headers.authorization || "", body });
      const send = (status, v) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(v));
      };
      const p = req.url.replace(/^\/v1\/magpie\//, "");
      if (p.startsWith("admin/") && req.headers.authorization !== "Bearer admin-key")
        return send(401, { error: { message: "a gateway key with admin is required", code: "admin_key_required" } });
      if (req.method === "GET" && p === "admin/gateway-keys") return send(200, { keys: state.keys });
      if (req.method === "GET" && p === "admin/account-groups") return send(200, { groups: state.groups });
      if (req.method === "GET" && p === "admin/routing-groups")
        return send(200, { groups: state.routing, models: state.models });
      if (req.method === "GET" && p === "admin/routing-groups/fast") return send(200, state.routing[0]);
      if (p === "admin/account-groups/remove") return send(400, { error: "a gateway key still uses this group" });
      if (p === "keys")
        return send(201, {
          id: "i1",
          name: body.name,
          key: "sk-magpie-key-0123456789abcdefghijklmnop",
          expires: "2026-12-05T10:00:00Z",
        });
      return send(200, {});
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => srv.close(r)));
  const addr = `127.0.0.1:${srv.address().port}`;
  const magpie = new Magpie({ localAddr: addr, key: "admin-key" });
  const posts = () => seen.filter((x) => x.method === "POST").map((x) => [x.path, x.body]);
  return { magpie, seen, posts, addr };
}

const plan = (magpie, name, args) => planWriteAction(name, { reason: "test", ...args }, { magpie, cli: false });

test("a new limit is added after the key's limits that cap something, as a limit sent without its index would replace them all", async (t) => {
  const { magpie, seen, posts } = await fakeMagpie(t);
  const a = await plan(magpie, "set_key_limit", {
    keyId: "k1",
    action: "add",
    period: "7d",
    tokens: 1000,
    model: "claude/*",
  });
  const res = await executePendingAction(a, { magpie, bin: "" });
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(posts(), [
    [
      "/v1/magpie/admin/gateway-keys/limit-key",
      { key: "k1", limit: { period: "days", days: 7, tokens: 1000, models: ["claude/*"] }, index: 1 },
    ],
  ]);
  assert.ok(
    seen.every((x) => x.auth === "Bearer admin-key"),
    "the admin key goes with every management call",
  );
});

test("an account group is renamed with its members and set with its name: magpie saves a group whole", async (t) => {
  const { magpie, posts } = await fakeMagpie(t);
  for (const args of [
    { action: "rename", name: "core", newName: "core-2" },
    { action: "set", name: "g1", accounts: ["claude/c"] },
  ]) {
    const res = await executePendingAction(await plan(magpie, "manage_account_group", args), { magpie, bin: "" });
    assert.equal(res.ok, true, res.error);
  }
  assert.deepEqual(posts(), [
    ["/v1/magpie/admin/account-groups/save", { id: "g1", name: "core-2", accounts: ["claude/a", "claude/b"] }],
    ["/v1/magpie/admin/account-groups/save", { id: "g1", name: "core", accounts: ["claude/c"] }],
  ]);
});

test("magpie's refusal reaches the card in its own words, whichever shape its answer has", async (t) => {
  const { magpie, addr } = await fakeMagpie(t);
  const remove = await plan(magpie, "manage_account_group", { action: "remove", name: "core" });
  assert.deepEqual(await executePendingAction(remove, { magpie, bin: "" }), {
    ok: false,
    output: "",
    error: "a gateway key still uses this group",
  });
  const keyless = new Magpie({ localAddr: addr, key: "not-admin" });
  const off = await plan(keyless, "set_key_limit", { keyId: "k1", action: "off" });
  const res = await executePendingAction(off, { magpie: keyless, bin: "" });
  assert.equal(res.error, "a gateway key with admin is required");
});

test("a routing group's models are planned as the catalog's member ids; one offered by several providers is asked for in full, and += adds to the members magpie has when it runs", async (t) => {
  const { magpie, posts } = await fakeMagpie(t);
  const add = await plan(magpie, "manage_routing_group", {
    action: "add",
    idOrName: "Opus",
    models: "claude/claude-opus-5-5, openai/*",
    routing: "smart",
    stays: "session",
    compact: "200k",
  });
  assert.deepEqual(add.steps, [
    {
      call: "routing-groups/create",
      body: {
        name: "Opus",
        members: ["nomi/claude/claude-opus-5-5"],
        match: ["openai/*"],
        routing: "",
        affinity: "session",
        compact: 200000,
      },
    },
  ]);
  await assert.rejects(
    plan(magpie, "manage_routing_group", { action: "add", idOrName: "G", models: "openai/gpt-5" }),
    /several providers; name one of: nomi\/openai\/gpt-5, direct\/openai\/gpt-5/,
  );
  const more = await plan(magpie, "manage_routing_group", {
    action: "set",
    idOrName: "fast",
    models: "+=claude/claude-opus-5-5",
  });
  assert.equal((await executePendingAction(more, { magpie, bin: "" })).ok, true);
  assert.deepEqual(posts().at(-1), [
    "/v1/magpie/admin/routing-groups/update",
    { id: "fast", members: ["nomi/claude/claude-haiku-5-5", "nomi/claude/claude-opus-5-5"] },
  ]);
});

test("a short-lived key is issued by the local magpie as its CLI asks, without a key, and the card shows it masked", async (t) => {
  const { magpie, seen } = await fakeMagpie(t);
  const a = await plan(magpie, "manage_gateway_key", { action: "issue", ttl: "2h", name: "tmp", models: "a/b, c/d" });
  const res = await executePendingAction(a, { magpie, bin: "" });
  const sent = seen.find((x) => x.path === "/v1/magpie/keys");
  assert.deepEqual([sent.auth, sent.body], ["", { ttl: 7200, name: "tmp", models: ["a/b", "c/d"] }]);
  assert.equal(res.ok, true);
  assert.ok(!res.output.includes("0123456789abcdef"), res.output);
  assert.match(res.output, /^tmp · /);
});

test("without an admin key a change is refused when planned, before any card is shown", async (t) => {
  const { addr } = await fakeMagpie(t);
  const none = new Magpie({ localAddr: addr, key: "" });
  await assert.rejects(plan(none, "set_key_models", { keyId: "k1", models: ["all"] }), /needs an admin key/);
});

/** A magpie CLI that notes the arguments of each run in `ran()`, then runs `script`. */
function fakeCli(t, script = "") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insights-cli-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, "runs");
  const bin = path.join(dir, "magpie");
  fs.writeFileSync(bin, `#!/bin/sh\necho "$*" >> '${log}'\n${script}\n`, { mode: 0o755 });
  return { bin, ran: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : []) };
}

/**
 * Each change the management API has a call for: the API steps planned with an admin key, and the magpie CLI
 * commands planned without one when the local CLI can run.
 */
const BOTH_ROUTES = [
  [
    "set_key_limit",
    { keyId: "k1", action: "add", period: "month", cost: 5 },
    [{ addLimit: { key: "k1", limit: { period: "month", cost: 5 } } }],
    [["gateway-key", "limit", "k1", "add", "month", "--cost", "5"]],
  ],
  [
    "set_key_limit",
    { keyId: "k1", action: "add", period: "day", cost: 20 },
    // magpie keeps one limit of a kind: the key's daily limit is changed in place
    [{ call: "gateway-keys/limit-key", body: { key: "k1", limit: { period: "day", cost: 20 }, index: 0 } }],
    [["gateway-key", "limit", "k1", "add", "day", "--cost", "20"]],
  ],
  [
    "set_key_limit",
    { keyId: "k1", action: "add", period: "7d", tokens: 1000, model: "claude/*" },
    [{ addLimit: { key: "k1", limit: { period: "days", days: 7, tokens: 1000, models: ["claude/*"] } } }],
    [["gateway-key", "limit", "k1", "add", "7d", "--tokens", "1000", "--model", "claude/*"]],
  ],
  [
    "set_key_limit",
    { keyId: "k1", action: "account", account: "claude/a", window: "7 days", stopAt: 80 },
    [
      {
        addLimit: {
          key: "k1",
          limit: { period: "account", account: "claude/a", accountWindow: "7 days", usedPct: 80 },
        },
      },
    ],
    [
      [
        "gateway-key",
        "limit",
        "k1",
        "add",
        "account",
        "--account",
        "claude/a",
        "--window",
        "7 days",
        "--stop-at",
        "80",
      ],
    ],
  ],
  [
    "set_key_limit",
    { keyId: "k1", action: "off" },
    [{ call: "gateway-keys/limit-key", body: { key: "k1" } }],
    [["gateway-key", "limit", "k1", "off"]],
  ],
  [
    "set_key_limit",
    { keyId: "k1", action: "reset", index: 2 },
    [{ call: "gateway-keys/reset-limit-key", body: { key: "k1", index: 1 } }],
    [["gateway-key", "limit", "k1", "reset", "2"]],
  ],
  [
    "set_key_limit",
    { keyId: "k1", action: "remove", index: 2 },
    [{ call: "gateway-keys/limit-key", body: { key: "k1", index: 1 } }],
    [["gateway-key", "limit", "k1", "remove", "2"]],
  ],
  [
    "set_key_accounts",
    { keyId: "k1", accounts: ["@core", "claude/a"] },
    [{ call: "gateway-keys/accounts-key", body: { key: "k1", accounts: ["@core", "claude/a"] } }],
    [["gateway-key", "accounts", "k1", "@core", "claude/a"]],
  ],
  [
    "set_key_models",
    { keyId: "k1", models: ["none"] },
    [{ call: "gateway-keys/models-key", body: { key: "k1", models: ["-"] } }],
    [["gateway-key", "models", "k1", "none"]],
  ],
  [
    "set_key_concurrency",
    { keyId: "k1", concurrency: "4", sessions: "off" },
    [
      { call: "gateway-keys/concurrency-key", body: { key: "k1", maxConcurrency: 4 } },
      { call: "gateway-keys/sessions-key", body: { key: "k1", maxSessions: 0 } },
    ],
    [
      ["gateway-key", "concurrency", "k1", "4"],
      ["gateway-key", "sessions", "k1", "off"],
    ],
  ],
  [
    "manage_gateway_key",
    { action: "access", keyId: "k1", value: "read-only" },
    [{ call: "gateway-keys/access-key", body: { key: "k1", readOnly: true } }],
    [["gateway-key", "access", "k1", "read-only"]],
  ],
  [
    "manage_gateway_key",
    { action: "quotas", keyId: "k1", value: "on" },
    [{ call: "gateway-keys/quotas-key", body: { key: "k1", quotas: true } }],
    [["gateway-key", "quotas", "k1", "on"]],
  ],
  [
    "manage_account_group",
    { action: "add", name: "spare", accounts: ["claude/a", "claude/b"] },
    [{ accountGroup: { action: "add", ref: "spare", accounts: ["claude/a", "claude/b"] } }],
    [["gateway-key", "groups", "add", "spare", "claude/a", "claude/b"]],
  ],
  [
    "manage_account_group",
    { action: "set", name: "core", accounts: ["claude/c"] },
    [{ accountGroup: { action: "set", ref: "core", accounts: ["claude/c"] } }],
    [["gateway-key", "groups", "set", "core", "claude/c"]],
  ],
  [
    "manage_account_group",
    { action: "rename", name: "core", newName: "core-2" },
    [{ accountGroup: { action: "rename", ref: "core", name: "core-2" } }],
    [["gateway-key", "groups", "rename", "core", "core-2"]],
  ],
  [
    "manage_account_group",
    { action: "remove", name: "core" },
    [{ accountGroup: { action: "remove", ref: "core" } }],
    [["gateway-key", "groups", "remove", "core"]],
  ],
  [
    "manage_routing_group",
    { action: "rm", idOrName: "fast" },
    [{ call: "routing-groups/delete", body: { id: "fast" } }],
    [["group", "rm", "fast"]],
  ],
  [
    "manage_routing_group",
    { action: "add", idOrName: "Opus", models: "claude/claude-opus-5-5", routing: "smart", compact: "200k" },
    [
      {
        call: "routing-groups/create",
        body: { name: "Opus", members: ["nomi/claude/claude-opus-5-5"], match: [], routing: "", compact: 200000 },
      },
    ],
    [["group", "add", "Opus", "models=claude/claude-opus-5-5", "routing=smart", "compact=200k"]],
  ],
  [
    "manage_routing_group",
    { action: "set", idOrName: "fast", models: "+=claude/claude-opus-5-5", note: "for work" },
    [
      { call: "routing-groups/update", body: { id: "fast", note: "for work" } },
      { groupMembers: { id: "fast", add: ["nomi/claude/claude-opus-5-5"], remove: [] } },
      { show: "routing-groups/fast" },
    ],
    [
      ["group", "set", "fast", "models+=claude/claude-opus-5-5", "note=for work"],
      ["group", "show", "fast"],
    ],
  ],
];

test("a change the management API makes is planned as its calls with an admin key, as the magpie CLI's commands without one when the CLI runs here, and is refused without either", async (t) => {
  const { magpie, addr, seen } = await fakeMagpie(t);
  const keyless = new Magpie({ localAddr: addr, key: "" });
  const planned = (m, name, args, cli) => planWriteAction(name, { reason: "test", ...args }, { magpie: m, cli });
  for (const [name, args, api, cli] of BOTH_ROUTES) {
    const what = `${name} ${JSON.stringify(args)}`;
    assert.deepEqual((await planned(magpie, name, args, true)).steps, api, what);
    assert.deepEqual(
      (await planned(keyless, name, args, true)).steps,
      cli.map((c) => ({ cli: c })),
      what,
    );
    await assert.rejects(planned(keyless, name, args, false), /needs an admin key.*magpie CLI would also do/, what);
  }
  assert.ok(
    seen.every((x) => x.method === "GET"),
    "planning changes nothing",
  );
});

test("a change planned for the magpie CLI runs its commands in order once confirmed, and calls no management API", async (t) => {
  const { addr, seen } = await fakeMagpie(t);
  const keyless = new Magpie({ localAddr: addr, key: "" });
  const { bin, ran } = fakeCli(t);
  const a = await planWriteAction(
    "set_key_concurrency",
    { keyId: "k1", concurrency: "4", sessions: "2", reason: "test" },
    { magpie: keyless, cli: true },
  );
  assert.equal(a.commandPreview, "magpie gateway-key concurrency k1 4 && magpie gateway-key sessions k1 2");
  const res = await executePendingAction(a, { magpie: keyless, bin });
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(ran(), ["gateway-key concurrency k1 4", "gateway-key sessions k1 2"]);
  assert.ok(!seen.some((x) => x.path.startsWith("/v1/magpie/admin/")));
});

test("the magpie CLI's output reaches its caller with keys masked, whether the command succeeds or fails", async (t) => {
  const ok = fakeCli(t, "echo 'issued sk-abcdef1234567890'");
  assert.deepEqual(await runMagpieCli(["gateway-key", "list"], { bin: ok.bin }), {
    ok: true,
    stdout: "issued sk-***",
    stderr: "",
  });
  const failed = fakeCli(t, "echo 'bad key mstats-abcdef1234567890' >&2\nexit 3");
  assert.deepEqual(await runMagpieCli(["gateway-key", "list"], { bin: failed.bin }), {
    ok: false,
    stdout: "",
    stderr: "bad key mstats-***",
  });
});
