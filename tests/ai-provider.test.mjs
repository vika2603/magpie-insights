// The manage_provider tool: each action's magpie command, checked against `magpie provider --help` (0.1.5550), the
// values before it read through the CLI's read forms only, its card (risk, effect, the self cut-off warning, the cost
// of a test), its undo, and that no provider key reaches the card.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { restartedBy } from "../src/server/ai/cards.ts";
import { AiStore, resolveAction, startAgentTurn } from "../src/server/ai/index.ts";
import { planWriteAction } from "../src/server/tools/index.ts";
import { parsePool } from "../src/server/tools/write/manageProvider.ts";
import { setLangSource } from "../src/shared/i18n.ts";
import { HOUR, ledgerOf, req, stubMagpie as stubTurnMagpie } from "./fixtures.mjs";
import {
  CODEX_SETTINGS,
  CODEX_SHOW,
  fakeMagpieCli,
  GROUPS_TEXT,
  PROVIDERS_TEXT,
  RAW_KEY,
  RELAY_SETTINGS,
  RELAY_SHOW,
  stubMagpie,
} from "./magpie-cli-fixture.mjs";

test.before(() => setLangSource(() => "en"));
test.after(() => setLangSource(() => "zh"));

const ANSWERS = {
  providers: PROVIDERS_TEXT,
  groups: GROUPS_TEXT,
  "provider show relay-1": RELAY_SHOW,
  "provider show codex": CODEX_SHOW,
  "provider pool codex": CODEX_SETTINGS["provider pool codex"],
  "provider account-cap codex dev@example.com": "dev@example.com · capped at 70% of each usage window",
  "provider account-weight codex dev@example.com": "dev@example.com · weight 2",
  "provider account-concurrency relay-1 70a958ae69": RELAY_SETTINGS["provider account-concurrency relay-1"],
  "provider spend-cap codex 70a958ae69": CODEX_SETTINGS["provider spend-cap codex"],
  "provider spend-cap relay-1 70a958ae69": RELAY_SETTINGS["provider spend-cap relay-1 70a958ae69"],
  "provider rpm relay-1": RELAY_SETTINGS["provider rpm relay-1"],
  "provider sessions codex": CODEX_SETTINGS["provider sessions codex"],
  "provider first-token codex": CODEX_SETTINGS["provider first-token codex"],
  "provider rest-cap codex": CODEX_SETTINGS["provider rest-cap codex"],
  "provider quota-rest codex": CODEX_SETTINGS["provider quota-rest codex"],
  "accounts switch-only codex":
    "off · while Codex is connected, its requests go through magpie to fail over between its accounts",
  "group show both": [
    "  Both  group/both",
    "  routing   order",
    "  stays     auto",
    "  models    1 relay-1/claude/claude-opus-5-5  Relay · Claude Opus 5.5",
    "            2 relay-2/claude/claude-opus-5-5  not served: Relay is off now, skipped",
  ].join("\n"),
  "group show opus": [
    "  Opus anywhere  group/opus",
    "  routing   smart",
    "  stays     auto",
    "  models    1 relay-1/claude/claude-opus-5-5  Relay · Claude Opus 5.5",
    "            2 codex/gpt-6-sol  ChatGPT · GPT-6-Sol",
  ].join("\n"),
};

function setup(t, ctx = {}) {
  const cli = fakeMagpieCli(t, ANSWERS);
  const { magpie } = stubMagpie();
  const plan = (args) =>
    planWriteAction("manage_provider", { reason: "test", ...args }, { magpie, cli: true, bin: cli.bin, ...ctx });
  return { cli, plan };
}

/** Commands the plan read with: every one a read form, with no value after the provider and its account or key. */
function onlyReads(calls) {
  const writes = /^provider (on|off|refresh|test|set|key|keys|rm|models \S+ \S)|^accounts switch-only \S+ \S/;
  for (const c of calls) assert.ok(!writes.test(c), `planning ran a change: ${c}`);
}

const CASES = [
  [{ provider: "relay-1", action: "off" }, ["provider", "off", "relay-1"]],
  [{ provider: "relay-2", action: "on" }, ["provider", "on", "relay-2"]],
  [{ provider: "relay-1", action: "refresh" }, ["provider", "refresh", "relay-1"]],
  [{ provider: "relay-1", action: "models", models: ["all"] }, ["provider", "models", "relay-1", "all"]],
  [
    { provider: "relay-1", action: "models", models: ["+gpt-6-sol", "-relay-1/claude/claude-opus-5-5"] },
    ["provider", "models", "relay-1", "+gpt-6-sol", "-claude/claude-opus-5-5"],
  ],
  [
    { provider: "relay-1", action: "models", models: ["gpt-6-sol", "deepseek-v4"] },
    ["provider", "models", "relay-1", "gpt-6-sol", "deepseek-v4"],
  ],
  [
    { provider: "relay-1", action: "spend-cap", key: "70a958ae69", value: "20", period: "month" },
    ["provider", "spend-cap", "relay-1", "70a958ae69", "20", "month"],
  ],
  [
    { provider: "relay-1", action: "spend-cap", key: "70a958ae69", value: "15" },
    ["provider", "spend-cap", "relay-1", "70a958ae69", "15", "day"],
  ],
  [
    { provider: "codex", action: "account-cap", account: "dev@example.com", value: "off" },
    ["provider", "account-cap", "codex", "dev@example.com", "off"],
  ],
  [
    { provider: "codex", action: "account-cap", account: "dev@example.com", window: "5 hours", value: "50" },
    ["provider", "account-cap", "codex", "dev@example.com", "--window", "5 hours", "50"],
  ],
  [
    { provider: "codex", action: "pool", accounts: ["dev@example.com"], poolFor: "7d", stop: "on" },
    ["provider", "pool", "codex", "--accounts", "dev@example.com", "--for", "7d", "--stop", "on"],
  ],
  [
    { provider: "codex", action: "pool", cap: "90", careful: "on" },
    ["provider", "pool", "codex", "--cap", "90", "--careful", "on"],
  ],
  [{ provider: "relay-1", action: "rpm", value: "60" }, ["provider", "rpm", "relay-1", "60"]],
  [{ provider: "codex", action: "sessions", value: "4" }, ["provider", "sessions", "codex", "4"]],
  [{ provider: "codex", action: "first-token", value: "20" }, ["provider", "first-token", "codex", "20"]],
  [{ provider: "codex", action: "patience", value: "2m" }, ["provider", "set", "codex", "patience=2m"]],
  [{ provider: "codex", action: "rest-cap", value: "6h" }, ["provider", "rest-cap", "codex", "6h"]],
  [{ provider: "codex", action: "quota-rest", value: "7d" }, ["provider", "quota-rest", "codex", "7d"]],
  [
    { provider: "codex", action: "account-weight", account: "dev@example.com", value: "3" },
    ["provider", "account-weight", "codex", "dev@example.com", "3"],
  ],
  [
    { provider: "relay-1", action: "account-concurrency", key: "70a958ae69", value: "default" },
    ["provider", "account-concurrency", "relay-1", "70a958ae69", "default"],
  ],
  [
    { provider: "relay-1", action: "routing", value: "pace-drain" },
    ["provider", "set", "relay-1", "routing=pace-drain"],
  ],
  [{ provider: "codex", action: "switch-only", value: "on" }, ["accounts", "switch-only", "codex", "on"]],
  [
    { provider: "relay-1", action: "test", as: "claude-code", models: ["relay-1/gpt-6-sol"] },
    ["provider", "test", "relay-1", "--as", "claude-code", "relay-1/gpt-6-sol"],
  ],
];

test("each provider action is planned as the magpie command its help gives, through the CLI by either route, reading nothing but read forms", async (t) => {
  const { plan, cli } = setup(t);
  for (const [args, cmd] of CASES) {
    const a = await plan(args);
    assert.deepEqual(
      a.steps.map((s) => s.cli),
      [cmd],
      JSON.stringify(args),
    );
    assert.equal(a.change.route, "cli");
  }
  onlyReads(cli.calls());
  const { magpie } = stubMagpie({}, { key: "admin-key" });
  const withKey = await planWriteAction(
    "manage_provider",
    { provider: "relay-1", action: "rpm", value: "off", reason: "" },
    { magpie, cli: true, bin: cli.bin },
  );
  assert.deepEqual(withKey.steps, [{ cli: ["provider", "rpm", "relay-1", "off"] }]);
});

test("a provider action is refused when the CLI cannot run here, and arguments that the CLI would read as options or keys are refused", async (t) => {
  const { magpie } = stubMagpie({}, { url: "http://far.example:3425", key: "admin-key" });
  await assert.rejects(
    planWriteAction("manage_provider", { provider: "relay-1", action: "off" }, { magpie, cli: false, bin: "" }),
    /magpie CLI cannot run here/,
  );
  const { plan } = setup(t);
  for (const [args, err] of [
    [{ provider: "relay-1", action: "keys" }, /Unknown provider action/],
    [{ provider: "relay-1", action: "rm" }, /Unknown provider action/],
    [{ provider: "-h", action: "off" }, /invalid/],
    [{ provider: "nope", action: "off" }, /No provider "nope"/],
    [{ provider: "relay-1", action: "models", models: ["-h"] }, /Invalid model/],
    [{ provider: "relay-1", action: "models", models: ["gpt-6-sol", "+deepseek-v4"] }, /not both/],
    [{ provider: "relay-1", action: "rpm", value: "--json" }, /must be a whole number, or off/],
    [{ provider: "relay-1", action: "spend-cap", key: "--all", value: "5" }, /invalid/],
    [{ provider: "relay-1", action: "routing", value: "random" }, /must be smart/],
    [{ provider: "relay-1", action: "switch-only", value: "on" }, /switch-only is for the providers/],
  ])
    await assert.rejects(plan(args), err, JSON.stringify(args));
  // magpie's own reason a setting does not apply to this kind of provider reaches the model.
  await assert.rejects(
    plan({ provider: "codex", action: "spend-cap", key: "70a958ae69", value: "5" }),
    /a spend cap is for an API key .*account-cap/,
  );
});

test("switching a provider off is a high-risk card that names its groups, its recent traffic, and that this reply stops when it is the assistant's only provider", async (t) => {
  const now = Date.now();
  const ledger = ledgerOf([req(now - 2 * HOUR, { provider: "relay-1", providerName: "Relay", cost: 2 })]);
  const alone = await setup(t, { ledger, now, model: "relay-1/claude/claude-opus-5-5" }).plan({
    provider: "relay-1",
    action: "off",
  });
  assert.equal(alone.title, "Switch off provider Relay (relay-1)");
  assert.equal(alone.change.risk, "high");
  assert.deepEqual(alone.change.rows, [{ label: "State", before: "On", after: "Switched off" }]);
  assert.match(alone.change.effect, /keeps the provider but no agent or request uses it/);
  assert.deepEqual(
    alone.change.impact.map((l) => [l.tone, l.text]),
    [
      [
        "danger",
        "This assistant answers through relay-1/claude/claude-opus-5-5, which only Relay (relay-1) serves: once this runs, this reply may stop.",
      ],
      [
        "warn",
        "Routing groups with its models: group/opus; each goes on with its other members that are on, if it has any.",
      ],
      ["warn", "Last 7 days: 1 request ($2.00) went through Relay (relay-1)"],
    ],
  );
  assert.deepEqual(alone.change.undo, { tool: "manage_provider", args: { provider: "relay-1", action: "on" } });
  // Once it has run, the turn ends: its next request would go nowhere. A failed run ends nothing.
  assert.deepEqual(alone.change.endsTurn, { cutOff: true });
  assert.equal(restartedBy(alone, { status: "done", output: "" }), true);
  assert.equal(restartedBy(alone, { status: "failed", output: "" }), false);

  // Through a group that codex also serves, the reply goes on through the other member; a member whose provider is
  // switched off carries nothing.
  const shared = await setup(t, { model: "group/opus" }).plan({ provider: "relay-1", action: "off" });
  assert.equal(shared.change.impact[0].tone, "warn");
  assert.match(shared.change.impact[0].text, /serves among others/);
  assert.equal(shared.change.endsTurn, undefined);
  const onlyOn = await setup(t, { model: "group/both" }).plan({ provider: "relay-1", action: "off" });
  assert.equal(onlyOn.change.impact[0].tone, "danger");
  assert.deepEqual(onlyOn.change.endsTurn, { cutOff: true });
  const other = await setup(t, { model: "codex/gpt-6-sol" }).plan({ provider: "relay-1", action: "off" });
  assert.ok(!other.change.impact.some((l) => /This assistant/.test(l.text)));
  assert.equal(other.change.endsTurn, undefined);
  // Exposing no model of the provider that alone serves the assistant's model stops it too.
  const none = await setup(t, { model: "relay-1/gpt-6-sol" }).plan({
    provider: "relay-1",
    action: "models",
    models: ["none"],
  });
  assert.deepEqual([none.change.impact[0].tone, none.change.endsTurn], ["danger", { cutOff: true }]);
  // A cap on the provider the assistant uses holds its requests too.
  const held = await setup(t, { model: "relay-1/gpt-6-sol" }).plan({ provider: "relay-1", action: "rpm", value: "5" });
  assert.match(held.change.impact[0].text, /own requests go through Relay \(relay-1\) too/);
});

test("values before a change are read from magpie's read forms, shown in words, and undone to what they were", async (t) => {
  const { plan } = setup(t);
  const rpm = await plan({ provider: "relay-1", action: "rpm", value: "off" });
  assert.deepEqual(rpm.change.rows, [
    { label: "Requests a minute per account or key", before: "30 requests a minute", after: "No limit" },
  ]);
  assert.deepEqual(rpm.change.undo.args, { provider: "relay-1", action: "rpm", value: "30" });
  assert.equal(rpm.title, "Set provider Relay (relay-1)'s requests a minute per account or key to No limit");

  const rest = await plan({ provider: "codex", action: "rest-cap", value: "6h" });
  assert.deepEqual(rest.change.rows[0].before, "magpie's default");
  assert.deepEqual(rest.change.undo.args.value, "default");

  const cap = await plan({ provider: "codex", action: "account-cap", account: "dev@example.com", value: "off" });
  assert.deepEqual(cap.change.rows, [
    { label: "Cap of account dev@example.com", before: "70% of each usage window", after: "No cap" },
  ]);
  assert.deepEqual(cap.change.undo.args, {
    provider: "codex",
    action: "account-cap",
    account: "dev@example.com",
    value: "70",
  });

  const weight = await plan({ provider: "codex", action: "account-weight", account: "dev@example.com", value: "3" });
  assert.deepEqual(weight.change.undo.args.value, "2");

  const pool = await plan({ provider: "codex", action: "pool", stop: "on" });
  assert.deepEqual(pool.change.rows, [{ label: "Stop at the caps", before: "Off", after: "On" }]);
  assert.deepEqual(pool.change.undo.args, { provider: "codex", action: "pool", stop: "off" });
  assert.deepEqual(parsePool(CODEX_SETTINGS["provider pool codex"]), {
    accounts: ["dev@example.com"],
    stop: "off",
    careful: "off",
  });
  // As magpie prints accounts whose names hold spaces and dots, and one that is back later.
  const named = parsePool(
    [
      "1. on  a@example.com · 100X · capped on some windows",
      "2. on  a@example.com · Team · capped at 70%",
      "3. off b@example.com · back Jan 2 15:04 · no cap: used to 100%",
      "4. on  Claude setup-token 0a1b2c · no cap: used to 100%",
    ].join("\n"),
  );
  assert.deepEqual(named.accounts, ["a@example.com · 100X", "a@example.com · Team", "Claude setup-token 0a1b2c"]);
  // The one account in use can't be left out, nor one that is not in use.
  await assert.rejects(plan({ provider: "codex", action: "pool", leaveOut: "dev@example.com" }), /only account in use/);
  await assert.rejects(plan({ provider: "codex", action: "pool", leaveOut: "x@example.com" }), /not in use/);

  const models = await plan({ provider: "relay-1", action: "models", models: ["-relay-1/gpt-6-sol"] });
  assert.deepEqual(models.change.rows, [
    { label: "Exposed models", before: "3 of 5 models", after: "Drops relay-1/gpt-6-sol" },
  ]);
  assert.deepEqual(models.change.undo.args.models, ["+gpt-6-sol"]);
  const none = await plan({ provider: "relay-1", action: "models", models: ["none"] });
  assert.equal(none.change.risk, "high");
  assert.match(none.change.noUndo, /can't name every model/);
});

test("a spend cap's card holds no provider key, though magpie's read of it names the key", async (t) => {
  const { plan } = setup(t);
  const a = await plan({ provider: "relay-1", action: "spend-cap", key: "70a958ae69", value: "20", period: "month" });
  const text = JSON.stringify(a);
  assert.ok(!text.includes(RAW_KEY));
  assert.equal(a.title, "Cap key 70a958ae69 of provider Relay (relay-1) at $20 a month");
  assert.deepEqual(a.change.rows, [{ label: "Spend cap of key 70a958ae69", before: "No cap", after: "$20 a month" }]);
  assert.deepEqual(a.change.undo.args, { provider: "relay-1", action: "spend-cap", key: "70a958ae69", value: "off" });
  assert.match(a.change.effect, /goes on to the provider's other keys and the fallbacks/);
  const conc = await plan({ provider: "relay-1", action: "account-concurrency", key: "70a958ae69", value: "2" });
  assert.ok(!JSON.stringify(conc).includes(RAW_KEY));
  assert.deepEqual(conc.change.rows, [
    { label: "Requests at once of 70a958ae69", before: "4 at once", after: "2 at once" },
  ]);
});

test("a provider test says it spends real requests, and switch-only is a high-risk card that ends the reply on its own provider", async (t) => {
  const { plan } = setup(t, { model: "codex/gpt-6-sol" });
  const probe = await plan({ provider: "relay-1", action: "test" });
  // A test waits for a reply from each endpoint, longer than a setting is saved in.
  assert.deepEqual(probe.steps, [{ cli: ["provider", "test", "relay-1"], timeoutMs: 120_000 }]);
  assert.deepEqual(probe.change.impact, [
    { tone: "warn", text: "This spends 2 real requests, billed or counted against the quota as any request is." },
  ]);
  assert.equal(probe.change.risk, "medium");
  assert.match(probe.change.noUndo, /requests it sends are spent/);
  const only = await plan({ provider: "codex", action: "switch-only", value: "on" });
  assert.equal(only.change.risk, "high");
  assert.deepEqual(only.change.rows, [{ label: "Switch only", before: "Off", after: "On" }]);
  assert.equal(only.change.impact[0].tone, "danger");
  assert.match(only.change.effect, /go straight to the vendor/);
  assert.deepEqual(only.change.undo.args, { provider: "codex", action: "switch-only", value: "off" });
  assert.deepEqual(only.change.endsTurn, { cutOff: true });
});

test("a confirmed card that switches off the assistant's only provider ends the turn, and the model is told what stopped", async (t) => {
  const model = "relay-1/claude/claude-opus-5-5";
  const cli = fakeMagpieCli(t, { ...ANSWERS, "provider off relay-1": "relay-1 is switched off" });
  const requests = [];
  const magpie = stubTurnMagpie({
    models: async () => [model],
    chatStream: async ({ messages }) => {
      requests.push(messages.length);
      if (requests.length > 1) return { text: "Relay is off." };
      const args = { provider: "relay-1", action: "off", reason: "it keeps failing" };
      return {
        text: "",
        toolCalls: [
          { id: "p1", type: "function", function: { name: "manage_provider", arguments: JSON.stringify(args) } },
        ],
      };
    },
  });
  const store = new AiStore();
  const th = startAgentTurn({
    magpie,
    ledger: ledgerOf([]),
    store,
    userText: "turn relay off",
    model,
    canWrite: true,
    bin: cli.bin,
  });
  for (
    const end = Date.now() + 3000;
    !th.items.some((x) => x.role === "action");
    await new Promise((r) => setTimeout(r, 5))
  )
    assert.ok(Date.now() < end, "the card is shown");
  const card = th.items.find((x) => x.role === "action");
  assert.deepEqual(card.change.endsTurn, { cutOff: true });
  await resolveAction({ magpie, store, threadId: th.id, actionId: card.actionId, approve: true, bin: cli.bin });
  for (const end = Date.now() + 3000; th.running; await new Promise((r) => setTimeout(r, 5)))
    assert.ok(Date.now() < end, "the turn ends");
  assert.ok(cli.calls().includes("provider off relay-1"));
  assert.equal(requests.length, 1, "no model request once its provider is off");
  const result = JSON.parse(th.messages.find((m) => m.role === "tool").content);
  assert.equal(result.status, "succeeded");
  assert.match(result.note, /stopped what served the model this assistant's requests go through, so this turn ended/);
  assert.doesNotMatch(result.note, /restarts|get_magpie_status/);
});

test("a cut-off card that a restart interrupted is not taken for the restart's cause", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-cutoff-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "threads.json");
  const change = {
    subject: { kind: "provider", name: "Relay (relay-1)" },
    rows: [],
    effect: "",
    impact: [],
    risk: "high",
    route: "cli",
    endsTurn: { cutOff: true },
  };
  const action = {
    actionId: "a1",
    tool: "manage_provider",
    title: "Switch off provider Relay (relay-1)",
    reason: "",
    steps: [{ cli: ["provider", "off", "relay-1"] }],
    commandPreview: "magpie provider off relay-1",
    status: "running",
    output: "",
    toolCallId: "p1",
    change,
  };
  const call = { id: "p1", type: "function", function: { name: "manage_provider", arguments: "{}" } };
  const thread = {
    id: "0000abcd",
    title: "off",
    running: true,
    messages: [
      { role: "system", content: "s" },
      { role: "user", content: "turn relay off" },
      { role: "assistant", content: "", tool_calls: [call] },
      { role: "tool", tool_call_id: "p1", content: "{}" },
    ],
    items: [
      {
        role: "action",
        actionId: "a1",
        title: action.title,
        commandPreview: action.commandPreview,
        status: "running",
        change,
      },
    ],
    actions: [action],
  };
  fs.writeFileSync(file, JSON.stringify({ version: 1, threads: [thread] }));
  const th = new AiStore(20, file).get("0000abcd");
  assert.equal(th.actions.get("a1").status, "interrupted");
  const note = JSON.parse(th.messages.at(-1).content).note;
  assert.match(note, /the service restarted while it ran\. Its outcome is unknown/);
  assert.doesNotMatch(note, /as an update does/);
});
