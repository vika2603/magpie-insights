// get_concurrency and explain_routing: what runs and waits now per account and key, and where a group's, a key's or a
// session's requests go and why, from magpie's API, its CLI and the ledger, with no key or sign-in in the answer.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withLang } from "../src/server/lang.ts";
import { executeReadTool, summarizeToolResult } from "../src/server/tools/index.ts";
import { fakeCli } from "./fake-cli.mjs";
import { HOUR, ledgerOf, req, stubMagpie } from "./fixtures.mjs";

const SECRET = "sk-live-Zq8mW3nV7tR2pL9xK4cJ6hF1";

const ACCOUNTS = [
  { provider: "nomi-1", kind: "key", id: "fp1", label: "team key", on: true },
  { provider: "claude", kind: "account", id: "c1", user: "x@a", on: true },
];

const run = (name, args, magpie, ledger = ledgerOf([]), bin = "") =>
  withLang("en", () => executeReadTool(name, args, { magpie, ledger, bin }));

test("get_concurrency names the requests in flight, the busiest first, and each account's and key's slots", async () => {
  const now = Date.now();
  const magpie = stubMagpie({
    accounts: async () => ({ data: ACCOUNTS }),
    trace: async () => ({
      routes: [
        {
          id: 501,
          callerKey: "k1",
          callerKeyName: "K1",
          agent: "claude",
          provider: "nomi-1",
          tries: [{ id: "fp1" }],
          folder: "/proj",
        },
      ],
    }),
    concurrency: async () => ({
      active: [
        {
          id: 1,
          agent: "claude",
          model: "group/g1",
          provider: "nomi-1",
          session: "s1",
          ms: 5000,
          phase: "upstream",
          route: 501,
        },
        { id: 2, agent: "codex", model: "codex/gpt", provider: "codex", ms: 90000, phase: "slot", route: 502 },
      ],
      // A lane by upstream key, by signed-in account, and a provider's own.
      data: {
        "nomi-1#fp1": { busy: 2, waiting: 1, limit: 2 },
        "claude@x@a": { busy: 1, waiting: 0, limit: 0 },
        codex: { busy: 0, waiting: 0, limit: 3 },
      },
      keys: { k1: { busy: 1, waiting: 1, limit: 1 } },
      requests: 2,
      waiting: 1,
      tools: 0,
      started: new Date(now).toISOString(),
    }),
  });
  const res = await run("get_concurrency", {}, magpie);
  assert.deepEqual(
    res.active.map((a) => [a.routeId, a.phase, a.elapsedMs]),
    [
      [502, "slot", 90000],
      [501, "upstream", 5000],
    ],
  );
  assert.deepEqual([res.active[1].key, res.active[1].account, res.active[1].folder], ["K1", "team key", "/proj"]);
  assert.deepEqual(res.accounts, [
    { account: "team key", provider: "nomi-1", busy: 2, waiting: 1, limit: 2 },
    { account: "x@a", provider: "claude", busy: 1, waiting: 0, limit: null },
    { provider: "codex", busy: 0, waiting: 0, limit: 3 },
  ]);
  assert.deepEqual(res.keys, [{ key: "K1", keyId: "k1", busy: 1, waiting: 1, limit: 1 }]);
  assert.equal(await withLang("en", () => summarizeToolResult("get_concurrency", res)), "2 in flight · 1 waiting");

  const down = stubMagpie({
    concurrency: async () => {
      throw new Error("connect ECONNREFUSED");
    },
  });
  assert.match(
    (await run("get_concurrency", {}, down)).error,
    /Unable to read \/v1\/magpie\/concurrency: connect ECONNREFUSED/,
  );
});

const GROUP = `Team Opus  group/g1
  routing   smart
  stays     auto
  context   272k
  models    1 nomi-1/claude/opus  Nomi · Opus · Claude Code
            2 claude/opus  not served: Claude Code is off now, skipped
  used by   Claude Code
`;

const PROVIDERS = `Nomi          nomi-1    magpie.example.com         ● ${SECRET}                    54 of 54 models · fetched 1m ago
  Claude Code   claude    api.anthropic.com          ○ switched off                        4 of 16 models · fetched Nov 30   magpie provider on claude
  ChatGPT       codex     chatgpt.com                ● signed in as owner@example.com      8 of 8 models · fetched 56m ago
`;

const KEYS = `ID          NAME        STATE    GATEWAY KEY                        LIMIT  MODELS  ACCOUNTS  ACCESS
k_ci        CI runner   enabled  ${SECRET}  -      all     all       read-only
`;

const AGENTS = "Claude Code       group/g1  ·  effort xhigh  ~/.claude/settings.json\n";

function routingLedger() {
  const t = Date.now() - HOUR;
  return ledgerOf([
    req(t, { req: "group/g1", model: "opus", provider: "nomi-1", providerAccount: "", providerKeyId: "fp1" }),
    req(t + 1000, {
      req: "group/g1",
      model: "opus",
      provider: "nomi-1",
      providerAccount: "",
      providerKeyId: "fp1",
      status: 529,
      err_type: "overloaded",
      err: "busy",
    }),
    req(t + 2000, {
      req: "group/g1",
      callerKeyId: "k_ci",
      callerKeyName: "CI runner",
      provider: "",
      providerName: "",
      providerAccount: "",
      status: 403,
      rejected: true,
      err: "the gateway key may not use it",
    }),
  ]);
}

const traceOf = () => ({
  lifted: { "claude@x@a": new Date(Date.now() + HOUR).toISOString() },
  routes: [
    {
      id: 77,
      time: new Date(Date.now() - 60000).toISOString(),
      done: true,
      status: 200,
      model: "group/g1",
      callerKey: "k1",
      callerKeyName: "K1",
      agent: "claude",
      provider: "nomi-1",
      group: { id: "g1", ref: "group/g1", name: "Team Opus", members: ["nomi-1/claude/opus", "claude/opus"] },
      order: [{ provider: "nomi-1", id: "fp1", used: 40 }],
      left: [{ provider: "claude", who: "x@a", used: 97, heldBy: "cooldown" }],
      tries: [{ id: "fp1" }],
    },
  ],
});

test("explain_routing without an admin key: the group's members and why one is skipped, the providers, decisions, retries, the key's scope and magpie's own refusal", (t) =>
  withLang("en", async () => {
    const cli = fakeCli(t, { "group show g1": GROUP, providers: PROVIDERS, "gateway-key list": KEYS, ls: AGENTS });
    const magpie = stubMagpie({
      accounts: async () => ({ data: ACCOUNTS }),
      quotas: async () => ({
        data: [{ provider: "claude", name: "Claude", user: "x@a", windows: [{ name: "5 hours", used: 97 }] }],
      }),
      trace: async () => traceOf(),
      sessionRoute: async (s) => ({
        session: s,
        route: {
          id: 78,
          asked: "group/g1",
          group: "g1",
          model: "nomi-1/claude/opus",
          tries: [
            { model: "claude/opus", done: true },
            { model: "nomi-1/claude/opus", done: false },
          ],
          done: false,
        },
      }),
      routeEvents: async () => ({
        routes: [{ id: "r1", provider: "nomi-1", model: "claude/opus", attempt: 2, fallback: false, phase: "attempt" }],
      }),
    });
    const res = await executeReadTool(
      "explain_routing",
      { group: "g1", key: "k_ci", session: "sess-1", agent: "claude" },
      { magpie, ledger: routingLedger(), bin: cli.bin },
    );
    assert.equal(res.target, "group/g1");
    assert.deepEqual(res.group.members, [
      { model: "nomi-1/claude/opus", detail: "Nomi · Opus · Claude Code" },
      { model: "claude/opus", notServed: "Claude Code is off now" },
    ]);
    assert.deepEqual([res.group.routing, res.group.context], ["smart", "272k"]);
    assert.deepEqual(
      res.providers.map((p) => [p.id, p.on]),
      [
        ["nomi-1", true],
        ["claude", false],
      ],
    );
    assert.deepEqual(res.sessionRoute.tries.length, 2);
    assert.deepEqual(res.recentDecisions[0].skipped, [{ account: "x@a", usedPct: 97, heldBy: "cooldown" }]);
    assert.equal(res.retryingNow[0].attempt, 2);
    assert.equal(res.key.access, "read-only");
    assert.deepEqual([res.rejectionsLast7d.count, res.rejectionsLast7d.message], [1, "the gateway key may not use it"]);
    assert.equal(res.agent.agent, "Claude Code");
    assert.ok(res.last24h.some((g) => g.failed === 1 && g.lastError === "overloaded"));
    const findings = res.findings.join("\n");
    for (const f of [
      /The session's latest request took 2 tries: claude\/opus → nomi-1\/claude\/opus/,
      /1 of 2 members are not served now and are skipped: claude\/opus \(Claude Code is off now\)/,
      /Provider claude is switched off/,
      /x@a cools down until/,
      /CI runner is read-only/,
      /magpie refused 1 of this key's requests for group\/g1/,
    ])
      assert.match(findings, f);
    const json = JSON.stringify(res);
    assert.ok(!json.includes("Zq8mW3nV7tR2pL9xK4cJ6hF1") && !json.includes("owner@example.com"));
    assert.ok(json.length <= 12000);
    assert.match(summarizeToolResult("explain_routing", res), /^Routing of group\/g1 · \d+ findings$/);
    assert.ok(cli.ran().includes("group show g1"), cli.ran().join("\n"));
  }));

test("explain_routing with an admin key reads the key's model list and spent limits, and no provider key reaches the model", () =>
  withLang("en", async () => {
    const magpie = stubMagpie({
      hasAdmin: true,
      accounts: async () => ({ data: ACCOUNTS }),
      accountGroups: async () => ({ groups: [] }),
      trace: async () => traceOf(),
      routeEvents: async () => ({ routes: [] }),
      gatewayKeys: async () => ({
        keys: [
          {
            id: "k9",
            name: "Nine",
            masked: "sk-ab…cd",
            models: ["codex/*"],
            accounts: null,
            usedAll: [
              { period: "day", cost: 5, costLimit: 5, spent: true, reset: new Date(Date.now() + HOUR).toISOString() },
            ],
          },
        ],
      }),
      adminRead: async (path) =>
        path === "providers"
          ? { providers: [{ id: "nomi-1", name: "Nomi", key: SECRET, off: false, ready: true, routing: "order" }] }
          : {
              groups: [{ id: "g1", name: "Team Opus", members: ["nomi-1/claude/opus"], routing: "smart", ready: true }],
            },
    });
    const res = await run("explain_routing", { model: "group/g1", key: "Nine" }, magpie, routingLedger());
    assert.deepEqual(res.group.members, [{ model: "nomi-1/claude/opus" }]);
    assert.deepEqual(res.providers, [{ id: "nomi-1", name: "Nomi", on: true, ready: true, routing: "order" }]);
    assert.deepEqual([res.key.models, res.key.modelScopeAllows], [["codex/*"], false]);
    const findings = res.findings.join("\n");
    assert.match(findings, /Nine has spent its day limit/);
    assert.match(findings, /Nine's model list does not name group\/g1 or any of its members/);
    assert.ok(!JSON.stringify(res).includes("Zq8mW3nV7tR2pL9xK4cJ6hF1"));

    const allowed = await run(
      "explain_routing",
      { model: "group/g1", key: "Nine" },
      stubMagpie({
        ...magpie,
        gatewayKeys: async () => ({ keys: [{ id: "k9", name: "Nine", models: ["nomi-1/*"] }] }),
      }),
      routingLedger(),
    );
    assert.deepEqual([allowed.key.modelScopeAllows, allowed.key.matchedBy], [true, ["nomi-1/claude/opus"]]);
    assert.match(
      (await run("explain_routing", {}, magpie)).error,
      /Name a model, routing group, gateway key, agent or session/,
    );
  }));

test("explain_routing shows a group whose id is one of the CLI's group verbs, and never runs the verb", (t) =>
  withLang("en", async () => {
    const shown = GROUP.replace("Team Opus  group/g1", "Templates  group/template");
    const cli = fakeCli(t, { "group show template": shown, providers: PROVIDERS });
    const magpie = stubMagpie({
      accounts: async () => ({ data: ACCOUNTS }),
      trace: async () => ({ routes: [] }),
      routeEvents: async () => ({ routes: [] }),
    });
    const res = await executeReadTool(
      "explain_routing",
      { group: "template" },
      { magpie, ledger: routingLedger(), bin: cli.bin },
    );
    assert.deepEqual([res.group.id, res.group.name], ["template", "Templates"]);
    assert.equal(res.group.members.length, 2);
    const groupRuns = cli.ran().filter((args) => args.startsWith("group"));
    assert.deepEqual(groupRuns, ["group show template"], "the id goes after show, never as the verb");
  }));
