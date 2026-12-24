// The assistant's check of magpie's configuration: what points at something off or gone, what the last days' requests
// met of it, and what is no longer used.
import assert from "node:assert/strict";
import { test } from "node:test";
import { executeReadTool } from "../src/server/tools/index.ts";
import { DAY, HOUR } from "../src/shared/constants.ts";
import { fakeCli } from "./fake-cli.mjs";
import { ledgerOf, req, stubMagpie } from "./fixtures.mjs";

const PROVIDERS = `
  Relay      relay    relay.example.com  ● sk-1…01  3 of 3 models · fetched just now  ← Claude Code
  Old relay  relay-2  old.example.com    ○ switched off  2 of 2 models · fetched Nov 1  magpie provider on relay-2
  Claude     claude   Claude Code        ● signed in as x@a.dev  2 of 2 models · fetched just now
  Kimi       kimi     api.kimi.example   ○ no key  1 of 1 models · fetched Dec 1
`;
const GROUPS = `
  Opus    group/opus    smart  relay/opus-5 · relay-2/opus-5 (not served: Old relay is off)
  Sonnet  group/sonnet  smart  claude/sonnet-5 · gone/sonnet-5 (not served: no provider gone)  ← Codex
  Fast    group/fast    smart  relay/fast
  Tired   group/tired   smart no member ready  relay/fast

  found groups are off · magpie group auto on brings them back
`;
const AGENTS = `
  Claude Code  relay/opus-5[1m]  ·  effort high  ·  haiku relay/haiku-3  ·  sonnet group/sonnet  ~/.claude/settings.json
  Codex        gpt-6  ·  effort high  ~/.codex/config.toml
  VS Code      magpie/opus-5
  Zed          deepseek/deepseek-v4  ~/.config/zed/settings.json
  Pi hidden    magpie/relay/gone-1
`;
const KEYS = `
  ID  NAME     STATE     GATEWAY KEY  LIMIT  MODELS                  ACCOUNTS  ACCESS
  k1  Desk     enabled   sk-1…01      none   all                     all       full
  k2  Build    enabled   sk-1…02      none   relay/opus-4,relay/*    all       full
  k3  Phone    enabled   sk-1…03      none   relay/opus-4,re:^old/   all       full
  k4  Retired  disabled  sk-1…04      none   relay/opus-4            all       full
`;
const MODELS = [
  "relay/opus-5",
  "relay/fast",
  "claude/sonnet-5",
  "group/opus",
  "group/sonnet",
  "group/fast",
  "group/tired",
];

function check(t, { outputs, magpie = {}, rows = [], oldest } = {}) {
  const { bin, ran } = fakeCli(t, {
    providers: PROVIDERS,
    "accounts switch-only claude": "on · magpie only moves the sign-in",
    groups: GROUPS,
    ls: AGENTS,
    "gateway-key list": KEYS,
    ...outputs,
  });
  const ledger = ledgerOf(rows);
  if (oldest) ledger.oldest = oldest;
  const ctx = { magpie: stubMagpie({ models: async () => MODELS, ...magpie }), ledger, bin };
  return { run: () => executeReadTool("check_config", {}, ctx), ran };
}

test("check_config: finds what points at something off or gone, with why and the week's requests that met it, those with failures first", async (t) => {
  const now = Date.now();
  const rows = [
    req(now - HOUR, { req: "group/sonnet", model: "sonnet-5", status: 503, error: "no member", callerKeyId: "k1" }),
    req(now - 2 * HOUR, { req: "group/opus", provider: "relay", model: "opus-5", callerKeyId: "k1" }),
    req(now - 3 * HOUR, { req: "group/opus", provider: "relay", model: "opus-5", callerKeyId: "k2" }),
    req(now - 9 * DAY, { req: "relay/haiku-3", provider: "relay", model: "haiku-3", callerKeyId: "k1" }),
  ];
  const { run, ran } = check(t, { rows });
  const { findings, unused, checked, notes } = await run();
  assert.deepEqual(
    findings.map((f) => [f.kind, f.what, f.broken ?? [], f.requests7d, f.failed7d]),
    [
      [
        "group",
        "group/sonnet",
        [
          "claude/sonnet-5: Claude is kept to Claude Code's own sign-in (switch-only)",
          "gone/sonnet-5: there is no provider gone",
        ],
        1,
        1,
      ],
      ["group", "group/opus", ["relay-2/opus-5: Old relay is switched off"], 2, 0],
      ["key", "Build (k2)", ["relay/opus-4"], 1, 0],
      ["group", "group/tired", [], 0, 0],
      ["agent", "Claude Code", ["relay/haiku-3"], 0, 0],
      ["key", "Phone (k3)", ["relay/opus-4", "re:^old/"], 0, 0],
      ["provider", "kimi", [], 0, 0],
    ],
  );
  const problem = Object.fromEntries(findings.map((f) => [f.what, f.problem]));
  assert.match(problem["group/sonnet"], /none of its members can serve/);
  assert.match(problem["group/opus"], /1 of 2; the others serve it/);
  assert.match(problem["group/tired"], /none of its members is ready now/);
  assert.match(problem["Phone (k3)"], /none of the models it may use/);
  assert.equal(problem.kimi, "no key");
  assert.equal(findings[0].usedBy, "Codex");
  assert.deepEqual(unused, { days: 30, keys: ["Phone (k3)"], providers: [] });
  assert.match(checked, /providers \(4\), routing groups \(4\), gateway keys \(4\), agents \(5\)/);
  assert.equal(notes, undefined);
  assert.ok(!JSON.stringify({ findings, unused }).includes("sk-1"));
  assert.deepEqual(ran().sort(), ["accounts switch-only claude", "gateway-key list", "groups", "ls", "providers"]);
});

test("check_config: a configuration in order has no findings, and records too few days to tell name nothing unused", async (t) => {
  const outputs = {
    providers: PROVIDERS.split("\n").slice(0, 2).join("\n"),
    groups: "  Fast  group/fast  smart  relay/fast\n",
    ls: "  Claude Code  relay/opus-5\n",
    "gateway-key list": KEYS.split("\n").slice(0, 3).join("\n"),
  };
  const { run } = check(t, { outputs, oldest: new Date(Date.now() - 3 * DAY).toISOString().slice(0, 10) });
  const { findings, unused } = await run();
  assert.deepEqual([findings, unused], [[], undefined]);
});

test("check_config: with an admin key it reads magpie's API, and says what it could not check", async (t) => {
  const answers = {
    providers: {
      providers: [
        {
          id: "relay",
          name: "Relay",
          ready: true,
          fallback: ["relay/opus-3"],
          models: ["opus-5", { id: "fast", on: false }],
        },
        { id: "relay-2", name: "Old relay", off: true, models: ["opus-5"] },
      ],
    },
    "routing-groups": {
      groups: [
        { id: "opus", members: ["relay/opus-5", "relay/fast", "relay-2/opus-5", "group/none"], ready: true },
        { id: "fine", members: ["relay/opus-5"], ready: true },
      ],
    },
  };
  const magpie = {
    remote: true,
    hasAdmin: true,
    adminRead: async (path) => answers[path],
    gatewayKeys: async () => ({
      keys: [
        { id: "k1", name: "Desk", models: ["relay/opus-4"] },
        { id: "k2", name: "Any" },
      ],
    }),
  };
  const { run, ran } = check(t, { magpie });
  const { findings, notes } = await run();
  assert.deepEqual(
    findings.map((f) => [f.what, f.broken]),
    [
      [
        "group/opus",
        [
          "relay/fast: Relay does not offer it: hidden there, or no longer listed",
          "relay-2/opus-5: Old relay is switched off",
          "group/none: there is no such group",
        ],
      ],
      ["Desk (k1)", ["relay/opus-4"]],
      ["relay", ["relay/opus-3"]],
    ],
  );
  assert.match(notes.join(" "), /Not checked: agents\./);
  assert.deepEqual(ran(), []);
});
