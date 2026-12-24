// list_magpie_config as the model reads it: keys never come back as an empty list that reads as "no keys", the CLI's
// listings come as JSON without credentials, and the whole answer stays within one tool result's size.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withLang } from "../src/server/lang.ts";
import { executeReadTool } from "../src/server/tools/index.ts";
import { fakeCli } from "./fake-cli.mjs";
import { ledgerOf, req, stubMagpie } from "./fixtures.mjs";

const KEY_SECRET = "sk-live-Zq8mW3nV7tR2pL9xK4cJ6hF1";

const KEY_LIST = `ID                        NAME            STATE    GATEWAY KEY                              LIMIT    MODELS  ACCOUNTS  ACCESS
k_team_a_0001             Team A          enabled  ${KEY_SECRET}  $5/day   all     all       full
k_ci_0002                 CI runner       off      sk-ab…12cd                               -        2       claude/*  read-only
`;

const PROVIDERS = `Nomi          nomi-1    magpie.example.com         ● ${KEY_SECRET}                    54 of 54 models · fetched 1m ago  ← DeepSeek Harness
  Claude Code   claude    api.anthropic.com          ○ switched off                        4 of 16 models · fetched Nov 30   magpie provider on claude
  ChatGPT       codex     chatgpt.com                ● signed in as owner@example.com      8 of 8 models · fetched 56m ago
`;

const GROUPS = `Claude Opus 5.5    group/claude-opus-5-5    smart                  nomi-1/claude/claude-opus-5-5 · claude/claude-opus-5-5 (not served: Claude Code is off)  ← Claude Code
  GPT Image          group/gpt-image          smart no member ready  codex/gpt-image-2 (not served)

  removed: auto-claude-fable-5-2 · magpie group restore <id> brings one back
`;

const AGENTS = `Claude Code       group/claude-opus-5-5  ·  effort xhigh  ·  permission mode bypassPermissions  ~/.claude/settings.json
  Codex             —  ·  effort high                                                       ~/.codex/config.toml
`;

const SETTINGS = JSON.stringify([
  { key: "theme", type: "text", value: "dark", default: "system" },
  { key: "usageAlert", type: "number", value: 80, default: 80 },
  { key: "refusalRetries", type: "number", value: 2, default: 1 },
  { key: "proxy", type: "text", value: "http://admin:hunter2pass@proxy.example.com:8080", default: "" },
  { key: "redactWords", type: "text", value: "project-bluebird", default: "" },
  { key: "otelHeaders", type: "text", value: "authorization=Bearer abc123", default: "" },
]);

const ctxOf = (bin, more = {}) => ({ magpie: stubMagpie(more), ledger: ledgerOf([req(Date.now() - 1000)]), bin });

test("without an admin key the keys come from the CLI's list, without the key column or a key's value", (t) =>
  withLang("en", async () => {
    const cli = fakeCli(t, { "gateway-key list": KEY_LIST });
    const res = await executeReadTool("list_magpie_config", { section: "keys" }, ctxOf(cli.bin));
    assert.deepEqual(res.keys, [
      {
        id: "k_team_a_0001",
        name: "Team A",
        state: "enabled",
        limit: "$5/day",
        models: "all",
        accounts: "all",
        access: "full",
      },
      {
        id: "k_ci_0002",
        name: "CI runner",
        state: "off",
        limit: "-",
        models: "2",
        accounts: "claude/*",
        access: "read-only",
      },
    ]);
    assert.equal(res.keysSource, "magpie CLI: gateway-key list");
    assert.match(res.notes.join(" "), /no admin key/);
    const json = JSON.stringify(res);
    assert.ok(!json.includes("Zq8mW3nV7tR2pL9xK4cJ6hF1"), "the key's value never reaches the model");
    assert.ok(!json.includes("sk-"), "not even masked");
  }));

test("keys no route can read come back as null with the reason, never as an empty list", () =>
  withLang("en", async () => {
    const none = await executeReadTool("list_magpie_config", { section: "keys" }, ctxOf(""));
    assert.equal(none.keys, null);
    assert.match(none.notes[0], /could not be read: the plugin has no admin key/);
    assert.match(none.notes[0], /does not mean there are no keys/);

    const failing = await executeReadTool(
      "list_magpie_config",
      { section: "keys" },
      ctxOf("", {
        hasAdmin: true,
        gatewayKeys: async () => {
          throw new Error("401 unauthorized");
        },
        accountGroups: async () => ({ groups: [] }),
      }),
    );
    assert.equal(failing.keys, null);
    assert.match(failing.notes[0], /management API did not give them \(401 unauthorized\)/);
  }));

test("account groups come from the CLI without an admin key or when its call fails, else as null with the reason", (t) =>
  withLang("en", async () => {
    const read = (bin, magpie) => executeReadTool("list_magpie_config", { section: "accounts" }, ctxOf(bin, magpie));
    const cli = fakeCli(t, {
      "gateway-key groups": [
        "ID        NAME       ACCOUNTS",
        "ag_1a2b   core team  claude/work,relay/First",
        "ag_3c4d   spare      none",
      ].join("\n"),
    });
    const groups = [
      { id: "ag_1a2b", name: "core team", accounts: [{ cliRef: "claude/work" }, { cliRef: "relay/First" }] },
      { id: "ag_3c4d", name: "spare", accounts: [] },
    ];
    const refused = {
      hasAdmin: true,
      gatewayKeys: async () => ({ keys: [] }),
      accountGroups: async () => {
        throw new Error("401 unauthorized");
      },
    };
    for (const magpie of [{}, refused]) assert.deepEqual((await read(cli.bin, magpie)).accountGroups, groups);

    const none = fakeCli(t, {
      "gateway-key groups": "No account groups. Add one: magpie gateway-key groups add <name>\n",
    });
    assert.deepEqual((await read(none.bin)).accountGroups, []);

    for (const [bin, magpie, why] of [
      ["", {}, /no admin key.* no local magpie CLI was found\. This does not mean there are none/],
      ["", refused, /did not give them \(401 unauthorized\)/],
      [cli.bin, { remote: true }, /reads only this computer's magpie/],
      [fakeCli(t, {}).bin, {}, /the magpie CLI could not list them \(.*unknown command/],
    ]) {
      const res = await read(bin, magpie);
      assert.equal(res.accountGroups, null);
      assert.match(res.notes.join(" "), why);
    }
  }));

test("an empty CLI key list is an empty list, and the summary marks unread keys with a dash", (t) =>
  withLang("en", async () => {
    const cli = fakeCli(t, { "gateway-key list": "No gateway keys. Add one: magpie gateway-key add <name>\n" });
    const res = await executeReadTool("list_magpie_config", { section: "keys" }, ctxOf(cli.bin));
    assert.deepEqual(res.keys, []);
    const { summarizeToolResult } = await import("../src/server/tools/index.ts");
    assert.equal(summarizeToolResult("list_magpie_config", { keys: null }), "Keys — · Accounts —");
  }));

test("the CLI's providers, routing groups, agents and settings come as JSON, without keys, sign-ins or secret settings", (t) =>
  withLang("en", async () => {
    const cli = fakeCli(t, {
      providers: PROVIDERS,
      groups: GROUPS,
      ls: AGENTS,
      "settings list --json": SETTINGS,
    });
    const ctx = ctxOf(cli.bin);
    const providers = await executeReadTool("list_magpie_config", { section: "providers" }, ctx);
    assert.deepEqual(providers.providers, [
      {
        name: "Nomi",
        id: "nomi-1",
        host: "magpie.example.com",
        on: true,
        state: "on",
        exposedModels: 54,
        listedModels: 54,
        fetched: "1m ago",
        usedBy: "DeepSeek Harness",
      },
      {
        name: "Claude Code",
        id: "claude",
        host: "api.anthropic.com",
        on: false,
        state: "switched off",
        exposedModels: 4,
        listedModels: 16,
        fetched: "Nov 30",
      },
      {
        name: "ChatGPT",
        id: "codex",
        host: "chatgpt.com",
        on: true,
        state: "on",
        exposedModels: 8,
        listedModels: 8,
        fetched: "56m ago",
      },
    ]);

    const groups = await executeReadTool("list_magpie_config", { section: "groups" }, ctx);
    assert.deepEqual(groups.routingGroups[0], {
      name: "Claude Opus 5.5",
      id: "claude-opus-5-5",
      routing: "smart",
      members: [
        { model: "nomi-1/claude/claude-opus-5-5" },
        { model: "claude/claude-opus-5-5", notServed: "Claude Code is off" },
      ],
      usedBy: "Claude Code",
    });
    assert.deepEqual(groups.routingGroups[1].members, [{ model: "codex/gpt-image-2", notServed: "not served" }]);
    assert.equal(groups.routingGroups[1].note, "no member ready");
    assert.match(groups.routingGroupNotes[0], /^removed: auto-claude-fable-5-2/);
    assert.match(groups.notes.join(" "), /notServed still belongs to the group/);

    const agents = await executeReadTool("list_magpie_config", { section: "agents" }, ctx);
    assert.deepEqual(agents.agents[0], {
      id: "claude",
      agent: "Claude Code",
      settings: ["group/claude-opus-5-5", "effort xhigh", "permission mode bypassPermissions"],
      config: "~/.claude/settings.json",
    });

    const settings = await executeReadTool("list_magpie_config", { section: "settings" }, ctx);
    assert.deepEqual(settings.settings, [
      { key: "theme", value: "dark", default: "system" },
      { key: "usageAlert", value: 80 },
      { key: "refusalRetries", value: 2, default: 1 },
    ]);

    const json = JSON.stringify([providers, groups, agents, settings]);
    for (const secret of ["Zq8mW3nV7tR2pL9xK4cJ6hF1", "owner@example.com", "hunter2pass", "project-bluebird", "abc123"])
      assert.ok(!json.includes(secret), secret);
  }));

test("accounts carry each window once, without its sparkline, and section all counts a provider's models", () =>
  withLang("en", async () => {
    const quotas = [
      {
        provider: "claude",
        name: "Claude",
        user: "x@a",
        plan: "max",
        windows: [
          { name: "5 hours", used: 40, resetsAt: new Date(Date.now() + 3600000).toISOString() },
          { name: "7 days", used: 70, resetsAt: new Date(Date.now() + 86400000).toISOString() },
        ],
      },
    ];
    const magpie = {
      quotas: async () => ({ data: quotas }),
      hasAdmin: true,
      gatewayKeys: async () => ({ keys: [] }),
      accountGroups: async () => ({ groups: [] }),
      adminRead: async (path) =>
        path === "providers"
          ? { providers: [{ id: "or", name: "OpenRouter", models: Array.from({ length: 300 }, (_, i) => `m${i}`) }] }
          : { groups: [] },
    };
    const all = await executeReadTool("list_magpie_config", { section: "all" }, ctxOf("", magpie));
    const account = all.accounts.find((a) => a.email === "x@a");
    assert.equal(account.headlineWindow, "7 days");
    assert.deepEqual(
      account.windows.map((w) => [w.name, w.usedPct]),
      [
        ["5 hours", 40],
        ["7 days", 70],
      ],
    );
    assert.ok(!JSON.stringify(all).includes('"curve"'), "no sparkline");
    assert.equal(account.quota, undefined, "the headline window is not repeated");
    assert.deepEqual(
      all.providers.map((p) => [p.id, p.exposedModels, p.models]),
      [["or", 300, undefined]],
    );
    const one = await executeReadTool("list_magpie_config", { section: "providers" }, ctxOf("", magpie));
    assert.deepEqual([one.providers[0].models.length, one.providers[0].moreModels], [40, 260]);
  }));
