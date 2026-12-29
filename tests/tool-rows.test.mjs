// The thread's plain-language row for each read tool call, and the magpie CLI views an action card reads its
// before-values from when there is no admin key.
import assert from "node:assert/strict";
import test from "node:test";
import { parseKeyList, parseRoutingGroup } from "../src/server/tools/change.ts";
import { parseGroupHead, parseGroupShown } from "../src/server/tools/configCli.ts";
import { describeToolCall } from "../src/server/tools/index.ts";
import { setLangSource } from "../src/shared/i18n.ts";

let lang = "en";
test.before(() => setLangSource(() => lang));
test.after(() => setLangSource(() => "zh"));

test("a read tool call is described by what it read, in the page's names for metrics, dimensions and ranges", () => {
  lang = "en";
  const cases = [
    ["query_usage", {}, "Read the usage summary · Today"],
    ["query_usage", { period: "30d" }, "Read the usage summary · Last 30 days"],
    ["query_usage", { period: "2026-12-01..2026-12-03" }, "Read the usage summary · 2026-12-01 to 2026-12-03"],
    ["query_usage", { period: "7d", callerKey: "team-a" }, "Read the usage summary · Last 7 days · Gateway key team-a"],
    ["pivot_usage", { metric: "cost", row: "callerKey" }, "Read estimated cost by gateway key · Today"],
    [
      "pivot_usage",
      { metric: "calls", row: "model", col: "day", period: "6h" },
      "Read requests by model and date · Last 6h",
    ],
    ["inspect_sessions", { session: "0123456789abcdef" }, "Read session 01234567"],
    ["inspect_sessions", { period: "yesterday" }, "Read the top sessions · Yesterday"],
    ["get_live_trace", {}, "Read live traffic and recent routing decisions"],
    ["list_magpie_config", { section: "keys" }, "Read the gateway keys' settings"],
    ["list_magpie_config", {}, "Read magpie's configuration"],
    ["get_model_checks", { model: "gpt-6-luna" }, "Read the model checks of gpt-6-luna"],
    ["read_magpie_log", { filter: "429" }, "Read magpie's log lines that mention 429"],
    ["read_magpie_log", {}, "Read the latest lines of magpie's log"],
    ["inspect_agent_sessions", { mode: "list" }, "List the agents' recent sessions"],
    ["inspect_agent_sessions", { mode: "questions" }, "List what was asked in the agents' sessions, by cost"],
    ["some_new_tool", {}, "Some new tool"],
  ];
  assert.deepEqual(
    cases.map(([name, args]) => [name, args, describeToolCall(name, args, "Some new tool")]),
    cases,
  );
});

test("in Chinese the row reads in Chinese", () => {
  lang = "zh";
  try {
    const row = describeToolCall("pivot_usage", { metric: "cost", row: "callerKey" }, "");
    assert.match(row, /\p{Script=Han}/u);
    assert.doesNotMatch(row, /Read|by/);
  } finally {
    lang = "en";
  }
});

test("the key list is read past the key cell masking shortens, and only the cells the table shows in full", () => {
  const text = [
    "ID                        NAME            STATE    GATEWAY KEY            LIMIT  MODELS              ACCOUNTS  ACCESS",
    "aaefe91f6be017613e6bee92  Insights admin  enabled  sk-***  -      all     all       full",
    "k2                        ci              enabled  sk-***  $5/d   claude/claude-son…  claude/a  read-only",
    "k3                        broken          enabled",
  ].join("\n");
  assert.deepEqual(
    parseKeyList(text).map((k) => [k.id, k.name, k.facts.limits, k.facts.models, k.facts.accounts, k.facts.readOnly]),
    [
      ["aaefe91f6be017613e6bee92", "Insights admin", [], [], [], false],
      ["k2", "ci", null, null, null, true],
    ],
  );
  assert.deepEqual(parseKeyList("magpie: usage: …"), [], "text that is not the table reads as no keys");
});

test("a routing group is read from the CLI's view of it: its own models, groups among them, and its patterns apart from the models they match", () => {
  const text = [
    "  Gemini 4 Neon  group/gemini-4-neon",
    "  routing   order",
    "  stays     auto",
    "  models    1 nomi-2/agy-cli/gemini-4-neon  not served: Nomi is off now, skipped",
    "            2 group/claude-opus-5-5  routing group Claude Opus 5.5   smart   nomi-1/claude/claude-opus-5-5",
  ].join("\n");
  assert.deepEqual(parseRoutingGroup(text), {
    id: "gemini-4-neon",
    name: "Gemini 4 Neon",
    routing: "order",
    stays: "auto",
    models: ["nomi-2/agy-cli/gemini-4-neon", "group/claude-opus-5-5"],
    patterns: [],
  });
  // as magpie 2026-12 prints a group with a pattern
  const mixed = [
    "  Insights probe mixed  group/insights-probe-mixed",
    "  routing   smart",
    "  stays     auto",
    "  models    1 nomi-1/codex/gpt-6.2-sol  Nomi · GPT-6.2-Sol",
    "            2 nomi-1/claude/claude-haiku-5-5  Nomi · Claude Haiku 5.5 · by pattern",
    "            3 nomi-1/claude/claude-haiku-4-5  Nomi · Claude Haiku 4.5 (latest) · by pattern",
    "  patterns  nomi-1/claude/claude-haiku-*  3 models",
    "            nomi-1/codex/gpt-6*  1 model",
  ].join("\n");
  assert.deepEqual(parseRoutingGroup(mixed), {
    id: "insights-probe-mixed",
    name: "Insights probe mixed",
    routing: "smart",
    stays: "auto",
    models: ["nomi-1/codex/gpt-6.2-sol"],
    patterns: ["nomi-1/claude/claude-haiku-*", "nomi-1/codex/gpt-6*"],
  });
  assert.equal(parseRoutingGroup("magpie: no group fast"), null);
});

test("a group magpie found, or one removed, is read past the note magpie prints after its id", () => {
  // as showGroup in magpie's internal/cli/groups_cli.go prints them
  const found = [
    "  Claude Sonnet 5.5  group/auto-claude-sonnet-5-5  found by magpie — changing it makes it yours",
    "  routing   smart",
    "  stays     session",
    "  models    1 claude/claude-sonnet-5-5  Claude Code · Claude Sonnet 5.5",
    "            2 copilot/claude-sonnet-5.5  Copilot · Claude Sonnet 5.5",
  ].join("\n");
  const removed = [
    "  Fast  group/fast  removed · magpie group restore fast",
    "  routing   order",
    "  stays     auto",
    "  models    1 codex/gpt-6.2-sol  ChatGPT · GPT-6.2-Sol",
  ].join("\n");
  assert.deepEqual(parseGroupHead(found.split("\n")[0]), {
    name: "Claude Sonnet 5.5",
    id: "auto-claude-sonnet-5-5",
    found: true,
    removed: false,
  });
  assert.deepEqual(parseRoutingGroup(found), {
    id: "auto-claude-sonnet-5-5",
    name: "Claude Sonnet 5.5",
    routing: "smart",
    stays: "session",
    models: ["claude/claude-sonnet-5-5", "copilot/claude-sonnet-5.5"],
    patterns: [],
  });
  const shown = parseGroupShown(removed);
  assert.deepEqual(
    shown && {
      id: shown.id,
      name: shown.name,
      found: shown.found,
      removed: shown.removed,
      routing: shown.fields.routing,
    },
    { id: "fast", name: "Fast", found: undefined, removed: true, routing: "order" },
  );
  assert.deepEqual(
    shown?.members.map((m) => m.model),
    ["codex/gpt-6.2-sol"],
  );
  assert.deepEqual(parseGroupHead("  Plain  group/plain"), {
    name: "Plain",
    id: "plain",
    found: false,
    removed: false,
  });
  assert.equal(parseGroupHead("magpie: no group fast"), null);
});
