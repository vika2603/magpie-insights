// The provider and model read tools: what they parse from the magpie CLI's output and the gateway's model list, what
// they say a model's or a provider's state is and why, the size of their answers, and that no credential reaches the
// model.
import assert from "node:assert/strict";
import test from "node:test";
import { executeReadTool } from "../src/server/tools/index.ts";
import { parseProviders } from "../src/server/tools/providers.ts";
import {
  catalogModel,
  disabledBy,
  groupsWith,
  parseAgentModels,
  parseDisabled,
  parseProviderShow,
  resolveModel,
  safeUrl,
} from "../src/server/tools/readCatalog.ts";
import { setLangSource } from "../src/shared/i18n.ts";
import { ledgerOf } from "./fixtures.mjs";
import {
  CODEX_SETTINGS,
  CODEX_SHOW,
  fakeMagpieCli,
  GROUPS_TEXT,
  PROVIDERS_TEXT,
  RAW_KEY,
  RELAY_SETTINGS,
  RELAY_SHOW,
  RELAY2_SHOW,
  stubMagpie,
  V1_MODELS,
} from "./magpie-cli-fixture.mjs";

test.before(() => setLangSource(() => "en"));
test.after(() => setLangSource(() => "zh"));

const BASE = {
  providers: PROVIDERS_TEXT,
  groups: GROUPS_TEXT,
  "model disabled": "no model is disabled · magpie model disable <model> turns one off",
  "provider show relay-1": RELAY_SHOW,
  "provider show relay-2": RELAY2_SHOW,
  "provider show codex": CODEX_SHOW,
  ...CODEX_SETTINGS,
  ...RELAY_SETTINGS,
};

function setup(t, more = {}, routes = { "/v1/models": V1_MODELS }) {
  const cli = fakeMagpieCli(t, { ...BASE, ...more });
  const { magpie } = stubMagpie(routes);
  const ctx = { magpie, ledger: ledgerOf([]), bin: cli.bin };
  return { ctx, cli, run: (name, args = {}) => executeReadTool(name, args, ctx) };
}

const WRITES = new Set(["keys", "key", "on", "off", "test", "rm", "refresh", "disable", "enable", "set", "add"]);

/** Settings commands run with a provider's id and nothing after it: their read forms, which change nothing. */
function onlyReads(calls) {
  for (const c of calls) {
    const w = c.split(" ");
    if (w[0] === "provider" && w.length > 2) assert.ok(w.length === 3 || w[1] === "spend-cap", `not a read: ${c}`);
    assert.ok(!WRITES.has(w[1]) && !WRITES.has(w[0]), `not a read: ${c}`);
  }
}

test("magpie's provider list and one provider's view are read into their parts, a key or proxy line by its label only", () => {
  const list = parseProviders(PROVIDERS_TEXT);
  assert.deepEqual(
    list.map((p) => [p.id, p.on, p.state, p.exposedModels, p.listedModels, p.fetched]),
    [
      ["relay-2", false, "switched off", 59, 59, "Dec 1"],
      ["relay-1", true, "on", 3, 5, "just now"],
      ["codex", true, "on", 2, 2, "55m ago"],
    ],
  );
  assert.deepEqual(
    list.map((p) => p.usedBy),
    ["Claude Code", "Harness", undefined],
    "a switched-off provider's agents are read past its hint",
  );
  assert.ok(!JSON.stringify(list).includes("dev@example.com"), "the cell naming the key or sign-in is left out");
  const shown = parseProviderShow(RELAY_SHOW);
  assert.deepEqual(shown.summary, { exposed: 3, listed: 5, from: "relay.example.com", fetched: "just now" });
  assert.deepEqual(shown.models, [
    { id: "relay-1/claude/claude-opus-5-5", name: "Claude Opus 5.5" },
    { id: "relay-1/gpt-6-sol", name: "GPT-6-Sol" },
  ]);
  assert.equal(shown.moreModels, 1);
  assert.deepEqual(shown.hidden.models, ["relay-1/old-a", "relay-1/old-b"]);
  assert.match(shown.hidden.why[0], /best in family/);
  assert.deepEqual(
    groupsWith(GROUPS_TEXT, "relay-2").map((g) => [g.group, g.members]),
    [["group/opus", [{ model: "relay-2/claude/claude-opus-5-5", notServed: "Relay is off" }]]],
  );
  assert.equal(safeUrl(`https://u:p@relay.example.com/v1?token=${RAW_KEY}#x`), "https://relay.example.com/v1");
});

test("inspect_provider without a provider lists each with its state, and with one tells off from on, its models, groups, settings and what it left out, without a credential", async (t) => {
  const { run, cli } = setup(t);
  const all = await run("inspect_provider");
  assert.deepEqual(
    all.providers.map((p) => `${p.id}:${p.state}`),
    ["relay-2:switched off", "relay-1:on", "codex:on"],
  );

  const relay = await run("inspect_provider", { provider: "relay-1" });
  const text = JSON.stringify(relay);
  for (const secret of [RAW_KEY, "hunter2", "pa55word", "X-Api-Key"]) assert.ok(!text.includes(secret), secret);
  assert.deepEqual(relay.endpoints, {
    chat: "https://relay.example.com/v1",
    responses: "https://relay.example.com/v1",
  });
  assert.deepEqual(relay.leftOut, ["field key", "field header", "field proxy"]);
  assert.equal(relay.info["used by"], "Harness");
  assert.equal(relay.provider.on, true);
  // The view names two of the three exposed models; the gateway's list names the third.
  assert.deepEqual(
    relay.models.list.map((m) => [m.id, m.inGatewayList]),
    [
      ["relay-1/claude/claude-opus-5-5", true],
      ["relay-1/gpt-6-sol", true],
      ["relay-1/deepseek-v4", true],
    ],
  );
  assert.deepEqual([relay.models.exposed, relay.models.listedByVendor], [3, 5]);
  assert.deepEqual(relay.inGroups[0].group, "group/opus");
  assert.deepEqual(relay.routingSettings.rpm, ["each account or key: at most 30 requests a minute"]);
  assert.match(relay.routingSettings["spend-cap"][0], /^sk-\*\*\* 70a958ae69 · no spend cap$/);
  assert.match(relay.notApplicable["account-cap"], /keys with no usage windows/);
  assert.equal(relay.recentHour.requests, 0);

  const off = await run("inspect_provider", { provider: "relay-2" });
  assert.deepEqual([off.provider.on, off.provider.state], [false, "switched off"]);
  assert.deepEqual(off.models.list, [
    {
      id: "relay-2/claude/claude-opus-5-5",
      name: "Claude Opus 5.5",
      inGatewayList: false,
      why: "provider switched off",
    },
  ]);
  assert.match(off.notes[0], /not removed/);

  const sub = await run("inspect_provider", { provider: "codex" });
  assert.deepEqual(sub.routingSettings["account-cap"], ["dev@example.com · no cap: used to 100%"]);
  assert.match(sub.notApplicable["spend-cap"], /subscription/);
  onlyReads(cli.calls());

  const none = await run("inspect_provider", { provider: "nope" });
  assert.match(none.error, /no fixture|No provider/);
  assert.match((await run("inspect_provider", { provider: "-x" })).error, /Invalid provider id/);
});

test("inspect_provider says when neither the admin key nor the CLI can read providers, instead of an empty list", async () => {
  const { magpie } = stubMagpie({}, { url: "http://far.example:3425" });
  const ctx = { magpie, ledger: ledgerOf([]), bin: "/nowhere/magpie" };
  const all = await executeReadTool("inspect_provider", {}, ctx);
  assert.deepEqual(all.providers, []);
  assert.match(all.error, /no admin key and the magpie CLI cannot run here/);
  const one = await executeReadTool("inspect_provider", { provider: "relay-1" }, ctx);
  assert.match(one.error, /can't be read here/);
});

/** A provider as magpie's management API gives it: every model its vendor lists by its id there, `on` when offered. */
const API_PROVIDER = {
  id: "claude",
  name: "Claude Code",
  key: RAW_KEY,
  ready: true,
  models: [
    { id: "claude-opus-5-5", on: true },
    { id: "claude-haiku-5-5", on: true },
    { id: "claude-opus-4-8", on: false },
  ],
};

test("with an admin key a provider's exposed models are those magpie offers, by the ids agents ask for", async () => {
  const { magpie } = stubMagpie(
    {
      "/v1/models": { data: [{ id: "claude/claude-opus-5-5" }, { id: "claude/claude-haiku-5-5" }] },
      "/v1/magpie/admin/providers": { providers: [API_PROVIDER] },
    },
    { url: "http://far.example:3425", key: "sk-admin" },
  );
  const run = (name, args) => executeReadTool(name, args, { magpie, ledger: ledgerOf([]), bin: "" });
  const { models } = await run("inspect_provider", { provider: "claude" });
  assert.deepEqual([models.exposed, models.listedByVendor, models.inGatewayList], [2, 3, 2]);
  const { providers } = await run("list_magpie_config", { section: "providers" });
  assert.deepEqual(providers[0].models, ["claude/claude-opus-5-5", "claude/claude-haiku-5-5"]);
  assert.ok(!JSON.stringify([models, providers]).includes(RAW_KEY));
});

test("a provider kept to its agent's own sign-in reads as serving nothing, by the CLI and by the management API", async (t) => {
  const signedIn =
    "  Claude Code   claude    api.anthropic.com          ● signed in as dev@example.com        2 of 3 models · fetched 5m ago";
  const says = (on) =>
    on
      ? "on · magpie only switches Claude Code's sign-in; it serves no requests on the Claude accounts"
      : "off · magpie serves requests on the Claude accounts that are on";
  const cliOf = (on) => fakeMagpieCli(t, { providers: signedIn, "accounts switch-only claude": says(on) }).bin;
  const admin = (body) =>
    stubMagpie({ "/v1/magpie/admin/providers": { providers: [body] } }, { url: "http://far.example:3425", key: "k" });
  const list = (magpie, bin) =>
    executeReadTool("inspect_provider", {}, { magpie, ledger: ledgerOf([]), bin }).then((r) => ({
      ...r,
      claude: r.providers.find((p) => p.id === "claude"),
    }));
  for (const [magpie, bin] of [
    [stubMagpie().magpie, cliOf(true)],
    [admin({ ...API_PROVIDER, switchOnly: true, keptTo: "Claude Code" }).magpie, ""],
  ]) {
    const kept = await list(magpie, bin);
    assert.deepEqual([kept.claude.on, kept.claude.state], [false, "kept to Claude Code's own sign-in (switch-only)"]);
    assert.match(kept.note, /action=switch-only value=off/);
  }
  const serving = await list(stubMagpie().magpie, cliOf(false));
  assert.deepEqual([serving.claude.on, serving.claude.state], [true, "on"]);
  assert.doesNotMatch(serving.note, /switch-only/);
});

test("a provider with many models keeps its answer under 12K characters and says what it left out", async (t) => {
  const many = {
    data: Array.from({ length: 220 }, (_, i) => ({
      id: `relay-1/vendor-${i}/a-rather-long-model-name-${i}-with-a-suffix`,
      context_length: 128000,
    })),
  };
  const { run } = setup(t, {}, { "/v1/models": many });
  for (const models of [false, true]) {
    const res = await run("inspect_provider", { provider: "relay-1", models });
    assert.ok(JSON.stringify(res).length <= 12000, `models=${models}: ${JSON.stringify(res).length}`);
    assert.ok(res.models.unlisted > 0 || res.leftOut?.some((l) => /exposed models/.test(l)));
  }
});

test("the gateway's model list gives each model's window, output, levels and price per 1M tokens", async (t) => {
  assert.deepEqual(catalogModel(V1_MODELS.data[0]), {
    id: "group/opus",
    name: "Opus anywhere",
    context: 600000,
    maxOutput: 128000,
    vision: true,
    levels: "low,medium,high",
    price: [4, 20, 0.2, 5],
  });
  const { run } = setup(t);
  const all = await run("inspect_models");
  assert.equal(all.what, "catalog");
  assert.equal(all.total, 4);
  assert.match(all.notes.join(" "), /separate settings/);
  const some = await run("inspect_models", { what: "catalog", model: "*opus*" });
  assert.deepEqual(
    some.models.map((m) => m.id),
    ["group/opus", "relay-1/claude/claude-opus-5-5"],
  );
  const ids = ["relay-1/claude/claude-opus-5-5", "relay-1/codex/gpt-6-sol", "group/opus"];
  const named = (ref) => resolveModel(ref, ids, ["relay-1", "codex"]);
  // A bare id names the models whose id ends in it, else those with it in their id.
  assert.deepEqual(named("claude-opus-5-5"), ["relay-1/claude/claude-opus-5-5"]);
  assert.deepEqual(named("opus"), ["group/opus"]);
  assert.deepEqual(named("opus-5"), ["relay-1/claude/claude-opus-5-5"]);
  // codex is a provider of its own, whose model the gateway's list does not have; claude is none here.
  assert.deepEqual(named("codex/gpt-6-sol"), ["codex/gpt-6-sol"]);
  assert.deepEqual(named("claude/claude-opus-5-5"), ["relay-1/claude/claude-opus-5-5"]);
});

const AGENT_MODELS = [
  "  Routing groups",
  "  group/opus                       Opus anywhere  low/medium/high",
  "  Relay",
  "  relay-1/gpt-6-sol                GPT-6-Sol  low/medium/high",
  "  2 taken out of claude's list on the Agents page",
  "  claude is shown every provider's models · magpie visible claude <family>,… narrows it",
  "  http://127.0.0.1:3425/v1",
].join("\n");

test("inspect_models tells which models an agent is shown and why a model is not: kept from its list, its provider off, or disabled", async (t) => {
  assert.deepEqual(parseAgentModels(AGENT_MODELS), {
    shown: ["group/opus", "relay-1/gpt-6-sol"],
    why: [
      "2 taken out of claude's list on the Agents page",
      "claude is shown every provider's models · magpie visible claude <family>,… narrows it",
    ],
  });
  assert.deepEqual(parseDisabled("*fable*  relay-1/claude/claude-fable-5-2\nturns off: 1 model"), ["*fable*"]);
  assert.equal(disabledBy("*fable*", "relay-1/claude/claude-fable-5-2"), true);
  assert.equal(disabledBy("claude-opus-5-5", "relay-1/claude/claude-opus-5-5"), true);
  assert.equal(disabledBy("relay-2/*", "relay-1/claude/claude-opus-5-5"), false);
  const { run } = setup(t, {
    "models claude": AGENT_MODELS,
    visible: "  claude-desktop  only models picked  4 shown, 59 not",
    "model disabled": "*deepseek*  relay-1/deepseek-v4",
  });
  const res = await run("inspect_models", { agent: "claude", model: "deepseek-v4" });
  assert.equal(res.what, "visibility");
  assert.deepEqual(res.model.matches, [
    {
      id: "relay-1/deepseek-v4",
      shownToAgent: false,
      inGatewayList: true,
      provider: "relay-1",
      providerState: "on",
      disabledBy: "*deepseek*",
    },
  ]);
  const off = await run("inspect_models", { agent: "claude", model: "relay-2/claude/claude-opus-5-5" });
  assert.deepEqual([off.model.matches[0].inGatewayList, off.model.matches[0].providerState], [false, "switched off"]);
});

test("inspect_models reads one model's settings with where each comes from, and prices with why costs differ", async (t) => {
  const id = "relay-1/claude/claude-opus-5-5";
  const { run, cli } = setup(t, {
    [`model spec ${id}`]: [
      id,
      "  context    600k               yours for every model of relay-1",
      "  max output 128k               the vendor's list / models.dev",
    ].join("\n"),
    [`model context ${id}`]: `600k · ${id}\n  · what you set for every model of this provider`,
    [`model output ${id}`]: `128k · ${id}\n  · what the vendor's list and models.dev say`,
    [`model efforts ${id}`]: "low medium high · all offered",
    [`model price ${id}`]: `$4/$20 per 1M in/out · ${id}\n  · cache read $0.2, cache write $5 (5 min), $8 (1 hour)`,
    [`model name ${id}`]: `Claude Opus 5.5 · ${id} · its own name`,
    "model alias claude-opus-5-5": "claude-opus-5-5 · counted under its own id",
    "model compact": "off · Codex, Claude Code and Grok Build run a conversation to the model's whole window",
    "model context-cap": "off · every model takes its own window · magpie model context-cap <size>",
    "model prices": "no model is priced by you yet",
  });
  const res = await run("inspect_models", { model: "claude-opus-5-5" });
  assert.equal(res.what, "settings");
  const s = res.settings[id];
  assert.deepEqual(s.context, [`600k · ${id}`, "· what you set for every model of this provider"]);
  assert.equal(s.catalog.context, 600000);
  assert.deepEqual(res.lists["model compact"], [
    "off · Codex, Claude Code and Grok Build run a conversation to the model's whole window",
  ]);
  const prices = await run("inspect_models", { what: "prices", model: "claude-opus-5-5" });
  assert.deepEqual(prices.settings[id].magpie[0], `$4/$20 per 1M in/out · ${id}`);
  assert.match(prices.notes[0], /key-rate/);
  // A group's price is its members': only the one agents are told is given.
  const group = await run("inspect_models", { what: "prices", model: "group/opus" });
  assert.deepEqual(group.settings["group/opus"], { catalogPrice: [4, 20, 0.2, 5] });
  onlyReads(cli.calls());
});

test("an agent or provider named like a CLI value or verb is only read: compaction by agent only for its agents, a provider by show", async (t) => {
  const { run, cli } = setup(t, {
    "model spec relay-1/gpt-6-sol": "relay-1/gpt-6-sol",
    "model compact": "on · compact at 500K",
    "model context-cap": "off",
    "model window on": { err: 'magpie: no agent "on"' },
    "model window claude": "claude is told each model's own window",
    "model compact claude": "every · claude follows every agent's",
    "model compact-pct claude": "default · claude compacts where it does itself",
    "model window qwen": "qwen is told each model's own window",
    "model compact-pct qwen": "default · qwen compacts where it does itself",
    "provider show test": "  Test  test\n  chat  https://test.example/v1",
  });
  for (const agent of ["on", "500k", "claude", "qwen"])
    await run("inspect_models", { what: "settings", model: "relay-1/gpt-6-sol", agent });
  const ran = cli.calls();
  // `model compact <x>` sets compaction unless x is codex, claude or grok; compact-pct takes those and qwen only.
  for (const set of ["model compact on", "model compact 500k", "model compact-pct on", "model compact-pct 500k"])
    assert.ok(!ran.includes(set), `ran ${set}`);
  assert.ok(!ran.includes("model compact qwen"));
  for (const read of ["model compact claude", "model compact-pct claude", "model compact-pct qwen", "model window on"])
    assert.ok(ran.includes(read), `did not run ${read}`);

  const res = await run("inspect_provider", { provider: "test" });
  assert.equal(res.provider.name, "Test");
  const calls = cli.calls();
  assert.ok(calls.includes("provider show test"));
  assert.ok(!calls.some((c) => c.startsWith("provider test")), "the id goes after show, never as the verb");
});

test("inspect_models says what the CLI alone reads when it cannot run here, and still gives the gateway's prices", async () => {
  const { magpie } = stubMagpie({ "/v1/models": V1_MODELS }, { url: "http://far.example:3425" });
  const ctx = { magpie, ledger: ledgerOf([]), bin: "" };
  const settings = await executeReadTool("inspect_models", { model: "claude-opus-5-5" }, ctx);
  assert.match(settings.error, /local magpie CLI, which cannot run here/);
  const prices = await executeReadTool("inspect_models", { what: "prices", model: "claude-opus-5-5" }, ctx);
  assert.deepEqual(
    prices.models.map((m) => [m.id, m.price]),
    [["relay-1/claude/claude-opus-5-5", [4, 20, 0.2, 5]]],
  );
  assert.match((await executeReadTool("inspect_models", { what: "everything" }, ctx)).error, /Unknown what/);
});
