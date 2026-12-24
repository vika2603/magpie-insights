// The assistant's reads of magpie itself: its status and updates, quotas over time, and the settings it may read.
// None of them hands the model a secret: proxies, telemetry, redaction words or a plugin's options.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { withLang } from "../src/server/lang.ts";
import { readableSetting } from "../src/server/tools/cli.ts";
import { executeReadTool } from "../src/server/tools/index.ts";
import { ledgerOf, stubMagpie } from "./fixtures.mjs";

const SECRET = "hunter2-very-secret";

/**
 * A magpie CLI that answers each command line `answers` names (by its arguments joined with spaces) and logs every
 * call; a state folder for its gateway.json and other state files.
 */
function fakeCli(t, answers) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-system-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, "calls.log");
  const cases = Object.entries(answers)
    .map(([args, out], i) => {
      const file = path.join(dir, `out-${i}.txt`);
      fs.writeFileSync(file, typeof out === "string" ? out : JSON.stringify(out));
      return `  "${args}") cat '${file}' ;;`;
    })
    .join("\n");
  const bin = path.join(dir, "magpie");
  fs.writeFileSync(
    bin,
    `#!/bin/sh\necho "$*" >> '${log}'\ncase "$*" in\n${cases}\n  *) echo "unknown: $*" >&2; exit 2 ;;\nesac\n`,
    {
      mode: 0o755,
    },
  );
  return { bin, dir, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : []) };
}

/** `magpie settings list --json`, settings that may hold credentials or private words among them. */
const SETTINGS_LIST = [
  { key: "theme", type: "text", value: "system", default: "system" },
  { key: "proxy", type: "text", value: `http://me:${SECRET}@proxy.example:8080`, default: "" },
  { key: "pluginProxy", type: "text", value: `socks5://me:${SECRET}@p.example`, default: "" },
  { key: "updateProxy", type: "text", value: `http://${SECRET}@u.example`, default: "" },
  { key: "otel", type: "JSON", value: { endpoint: "https://otel.example", headers: { "x-api-key": SECRET } } },
  { key: "redactWords", type: "list", value: [SECRET], default: [] },
  { key: "redact", type: "on|off", value: true, default: false },
  { key: "gatewayKeepDays", type: "number", value: 14 },
  { key: "fallback", type: "list", value: ["deepseek/deepseek-chat"] },
  { key: "updateChannel", type: "text", value: "daily", default: "" },
  { key: "refusalRetries", type: "number", value: 2 },
];

const SETTINGS_JSON = [
  { key: "updateChannel", value: "stable" },
  { key: "noAutoUpdate", value: false },
  { key: "updateEvery", value: 360 },
  { key: "noAutoDownload", value: true },
  { key: "autoRestart", value: false },
  { key: "proxy", value: `http://me:${SECRET}@proxy.example` },
  { key: "otel", value: { headers: { authorization: SECRET } } },
];

test("settings: operational ones are readable, those that may hold credentials or private words never are", () => {
  for (const k of ["gatewayKeepDays", "hideRequestText", "redact", "updateChannel", "refusalRetries", "groupPatience"])
    assert.equal(readableSetting(k), true, k);
  for (const k of [
    "proxy",
    "pluginProxy",
    "updateProxy",
    "otel",
    "redactWords",
    "redactWordsAnyCase",
    "apiKey",
    "searchKeys",
    "githubToken",
    "unknownSetting",
  ])
    assert.equal(readableSetting(k), false, k);
});

test("list_magpie_config section=settings returns the operational settings and none that may hold a secret", async (t) => {
  const { bin } = fakeCli(t, { "settings list --json": SETTINGS_LIST });
  const res = await executeReadTool(
    "list_magpie_config",
    { section: "settings" },
    { magpie: stubMagpie(), ledger: ledgerOf([]), bin },
  );
  assert.deepEqual(
    res.settings.map((x) => x.key),
    ["theme", "redact", "gatewayKeepDays", "fallback", "updateChannel", "refusalRetries"],
  );
  assert.doesNotMatch(JSON.stringify(res), new RegExp(`${SECRET}|proxy|otel|redactWords`));
});

test("get_magpie_status: version, uptime, health, update policy and plugins, with no update check unless asked", async (t) => {
  const cli = fakeCli(t, {});
  const state = cli.dir;
  fs.writeFileSync(
    path.join(state, "whatsnew-last-update.json"),
    JSON.stringify({ version: "0.1.50", after: "0.1.40" }),
  );
  fs.writeFileSync(
    path.join(state, "plugin-updates.json"),
    JSON.stringify({
      checked: "2026-12-05T03:23:31Z",
      waiting: [
        { spec: "x", package: "@c/agy", version: "1.0.0", latest: "1.1.0", token: SECRET },
        { package: `https://me:${SECRET}@git.example/c/tags.git`, version: "1", latest: "2" },
      ],
      updated: [{ package: "@c/agy", from: "0.9", to: "1.0.0", at: "2026-12-01T00:00:00Z" }],
    }),
  );
  const started = new Date(Date.now() - 5 * 3600_000).toISOString();
  const answers = {
    "status --json": {
      running: true,
      role: "app",
      pid: 1,
      version: "0.1.50",
      started,
      addr: "127.0.0.1:3425",
      file: path.join(state, "gateway.json"),
    },
    healthcheck: "",
    "plugin list --json": {
      loaded: [{ spec: "/opt/plugins/agy" }],
      plugins: [
        { spec: "/opt/plugins/agy", options: { key: SECRET } },
        { spec: "think-tags", off: true, autoUpdate: "on", options: { token: SECRET } },
        { spec: "npm:magpie-insights@0.1.0" },
      ],
      providers: [],
      middleware: {},
    },
    "plugin builtin": "● budget     on           Key limits",
    "settings list --json": SETTINGS_JSON,
    "update check": "magpie 0.1.60 is out",
  };
  const { bin, calls } = fakeCli(t, answers);
  // The state folder is the one gateway.json names.
  const ctx = { magpie: stubMagpie(), ledger: ledgerOf([]), bin };
  const res = await withLang("en", () => executeReadTool("get_magpie_status", {}, ctx));
  assert.equal(res.magpie.version, "0.1.50");
  assert.equal(res.magpie.uptimeHours, 5);
  assert.deepEqual(res.gateway, { answers: true });
  assert.equal(res.plugin.version, JSON.parse(fs.readFileSync("package.json", "utf8")).version);
  assert.deepEqual(res.update.lastInstalled, { version: "0.1.50", from: "0.1.40" });
  assert.equal(res.update.channel, "stable");
  assert.equal(res.update.onNewRelease, "notify");
  assert.match(res.update.newerRelease, /not asked/);
  assert.deepEqual(res.plugins, [
    { spec: "/opt/plugins/agy", on: true, loaded: true },
    { spec: "think-tags", on: false, loaded: false, autoUpdate: "on" },
    { spec: "npm:magpie-insights@0.1.0", on: true, loaded: false },
  ]);
  assert.equal(res.plugin.inMagpie, true, "installed from npm by its name");
  assert.equal(res.plugin.installedAs, "npm:magpie-insights@0.1.0");
  assert.deepEqual(res.pluginUpdates.waiting[0], { package: "@c/agy", version: "1.0.0", latest: "1.1.0" });
  assert.match(res.pluginUpdates.waiting[1].package, /^https:\/\/me:.*@git\.example\/c\/tags\.git$/);
  assert.ok(!calls().includes("update check"), "no update check unless asked");
  assert.doesNotMatch(JSON.stringify(res), new RegExp(`${SECRET}|proxy|otel`));

  const asked = await withLang("en", () => executeReadTool("get_magpie_status", { checkUpdate: true }, ctx));
  assert.ok(calls().includes("update check"));
  assert.match(asked.update.newerRelease.asked, /update server/);
  assert.equal(asked.update.newerRelease.answer, "magpie 0.1.60 is out");
});

test("get_magpie_status names what it cannot read for a remote magpie, without running the CLI", async () => {
  const res = await executeReadTool(
    "get_magpie_status",
    {},
    { magpie: stubMagpie({ remote: true }), ledger: ledgerOf([]), bin: "/nonexistent/magpie" },
  );
  assert.equal(res.magpie, null);
  assert.match(res.unreadable, /unknown, not absent/);
});

const QUOTAS = {
  data: [
    {
      provider: "codex",
      user: "a@x.io",
      kind: "subscription",
      plan: "pro",
      readAt: "2026-12-05T03:00:00Z",
      windows: [
        {
          name: "7 days",
          used: 27.000000001,
          resetsAt: "2026-12-10T08:00:00Z",
          holds: { tokens: 1200000, cost: 48.126, priced: true, used: 25, since: "2026-12-03T08:00:00Z" },
        },
        { name: "5 hours", used: 2, holdsWhy: "low" },
        {
          name: "Spark",
          used: 1,
          holds: { tokens: 9000, priced: false, used: 60, prevAt: "2026-12-04T07:00:00Z" },
        },
      ],
      resets: {
        count: 2,
        until: "2026-12-13T00:00:00Z",
        each: [
          { until: "2026-12-13T00:00:00Z", id: "r1" },
          { until: "2026-12-26T00:00:00Z", id: "r2" },
        ],
      },
    },
    { provider: "claude", user: "b@x.io", alias: "work", windows: [{ name: "5 hours", used: 100 }] },
  ],
};

const HISTORY = {
  data: [
    {
      provider: "codex",
      user: "a@x.io",
      lines: [
        {
          name: "7 days",
          points: Array.from({ length: 80 }, (_, i) => ({
            at: `2026-12-0${1 + Math.floor(i / 20)}T00:${String(i % 60).padStart(2, "0")}:00Z`,
            left: 100 - i,
          })),
        },
      ],
    },
  ],
};

test("inspect_quotas: one account's windows, reset credits, latest history and policies, without a refresh unless asked", async (t) => {
  const paths = [];
  const magpie = stubMagpie({
    quotas: async () => QUOTAS,
    fetchJson: async () => {
      throw new Error("not read again without refresh");
    },
    get: async (p) => {
      paths.push(p);
      return HISTORY;
    },
    accounts: async () => ({ data: [] }),
  });
  const policies = {
    "quota auto-reset": "no ChatGPT account uses a reset by itself",
    "quota auto-reset lead": "a reset about to expire unused is used 30m before it expires (the default)",
    "quota auto-reset days": "a reset is used by itself whatever days it has left (the default)",
    "quota auto-reset wait": "a reset is used by itself for a used-up week however soon it renews (the default)",
    "quota credits": "every ChatGPT account spends its credits once its allowance is used up",
    "quota alert": "no usage alert; no balance alert",
  };
  const { bin, calls } = fakeCli(t, { ...policies, "quota refresh codex a@x.io --json": "[]" });
  const ctx = { magpie, ledger: ledgerOf([]), bin };
  const res = await withLang("en", () => executeReadTool("inspect_quotas", { account: "a@x.io", days: 99 }, ctx));
  assert.deepEqual(paths, ["quotas/history?days=45"]);
  assert.equal(res.accounts.length, 1);
  const [a] = res.accounts;
  assert.equal(a.windows[0].usedPct, 27);
  assert.deepEqual(
    a.windows.map((w) => w.wholeWindow ?? w.wholeWindowUnknown),
    [
      { tokens: 1200000, apiCostUsd: 48.13, fromUsedPct: 25 },
      "less than 5% of the window is used",
      { tokens: 9000, fromUsedPct: 60, of: "the window before this one, last reckoned 2026-12-04T07:00:00Z" },
    ],
  );
  assert.ok(!("held" in a.windows[1]), "an unused window doesn't read as an account on hold");
  assert.equal(a.resetCredits.count, 2);
  assert.equal(a.resetCredits.expires.length, 2);
  assert.equal(a.history[0].readings, 80);
  assert.equal(a.history[0].points.length, 60);
  assert.equal(a.history[0].points.at(-1)[1], 21, "the latest readings are kept");
  assert.equal(res.policies.credits, policies["quota credits"]);
  assert.ok(!calls().some((c) => c.startsWith("quota refresh")), "no refresh unless asked");

  // An alias names the account too.
  const byAlias = await executeReadTool("inspect_quotas", { account: "claude/work", history: false }, ctx);
  assert.deepEqual(
    byAlias.accounts.map((x) => x.provider),
    ["claude"],
  );
});

test("inspect_quotas refresh reads the card again with the CLI and says a Claude account spent a request", async (t) => {
  const { bin, calls } = fakeCli(t, { "quota refresh claude b@x.io --json": "[]" });
  let fresh = 0;
  const magpie = stubMagpie({
    quotas: async () => QUOTAS,
    fetchJson: async (p) => {
      fresh++;
      assert.equal(p, "quotas");
      return QUOTAS;
    },
    get: async () => ({ data: [] }),
    accounts: async () => ({ data: [{ provider: "claude", user: "b@x.io", label: "work" }] }),
  });
  const ctx = { magpie, ledger: ledgerOf([]), bin };
  const res = await withLang("en", () =>
    executeReadTool("inspect_quotas", { account: "b@x.io", provider: "claude", refresh: true }, ctx),
  );
  assert.ok(calls().includes("quota refresh claude b@x.io --json"));
  assert.equal(fresh, 1, "quotas read again, not from the cache");
  assert.match(res.refreshed.spent, /spent a request/);
  assert.equal(res.accounts.length, 1);

  const none = await executeReadTool("inspect_quotas", { refresh: true }, ctx);
  assert.match(none.error, /needs a provider or an account/);
});

test("inspect_quotas refresh finds the account by a bare alias, and refuses one it cannot tell or that is remote", async (t) => {
  const { bin, calls } = fakeCli(t, { "quota refresh claude b@x.io --json": "[]" });
  const data = [
    ...QUOTAS.data,
    { provider: "codex", user: "w@x.io", alias: "twin" },
    { provider: "claude", user: "t@x.io", alias: "twin" },
    { provider: "nomi-1/claude", user: "r@x.io", alias: "far", from: "nomi-1" },
  ];
  const magpie = stubMagpie({
    quotas: async () => ({ data }),
    fetchJson: async () => ({ data }),
    get: async () => ({ data: [] }),
    accounts: async () => ({ data: [] }),
  });
  const ctx = { magpie, ledger: ledgerOf([]), bin };
  await executeReadTool("inspect_quotas", { account: "work", refresh: true }, ctx);
  assert.deepEqual(
    calls().filter((c) => c.startsWith("quota refresh")),
    ["quota refresh claude b@x.io --json"],
  );
  const unknown = await executeReadTool("inspect_quotas", { account: "nobody", refresh: true }, ctx);
  assert.match(unknown.error, /No quota entry is named nobody/);
  const twins = await executeReadTool("inspect_quotas", { account: "twin", refresh: true }, ctx);
  assert.match(twins.error, /names 2 accounts .*: give the provider too/);
  const far = await executeReadTool("inspect_quotas", { account: "far", refresh: true }, ctx);
  assert.match(far.error, /remote magpie nomi-1/);
  assert.equal(calls().filter((c) => c.startsWith("quota refresh")).length, 1, "nothing else was refreshed");
});
