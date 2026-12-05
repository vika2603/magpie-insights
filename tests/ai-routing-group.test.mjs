// manage_routing_group's settings that only the magpie CLI makes (context window, reasoning levels, weights, fast and
// review members, listed), its pick, copy and restore, and the read-back of a group after a change: their commands,
// checked against `magpie group help` (0.1.5550), their cards and their undo.
import assert from "node:assert/strict";
import test from "node:test";
import { executePendingAction, planWriteAction } from "../src/server/tools/index.ts";
import { setLangSource } from "../src/shared/i18n.ts";
import { fakeMagpieCli, stubMagpie } from "./magpie-cli-fixture.mjs";

test.before(() => setLangSource(() => "en"));
test.after(() => setLangSource(() => "zh"));

const FAST = {
  id: "fast",
  name: "Fast",
  members: ["relay-1/claude/claude-haiku-5-5", "codex/gpt-6-sol"],
  routing: "order",
  context: 600000,
  fast: ["codex/gpt-6-sol"],
};
const ROUTES = {
  "/v1/magpie/admin/routing-groups": {
    groups: [FAST],
    models: [{ id: "relay-1/claude/claude-haiku-5-5" }, { id: "codex/gpt-6-sol" }],
  },
  "/v1/magpie/admin/routing-groups/fast": FAST,
};
const SHOW_FAST = [
  "  Fast  group/fast",
  "  routing   order",
  "  stays     auto",
  "  context   600k",
  "  models    1 relay-1/claude/claude-haiku-5-5  Relay · Claude Haiku 5.5",
  "            2 codex/gpt-6-sol  ChatGPT · GPT-6-Sol",
].join("\n");

function setup(t, { admin = false, model = "" } = {}) {
  const cli = fakeMagpieCli(t, { "group show fast": SHOW_FAST });
  const { magpie } = stubMagpie(ROUTES, { key: admin ? "admin-key" : "" });
  const plan = (args) =>
    planWriteAction("manage_routing_group", { reason: "test", ...args }, { magpie, cli: true, bin: cli.bin, model });
  return { plan, magpie, cli };
}

test("the settings only the CLI makes are set by `group set` with keywords for empty values, and the group is read back", async (t) => {
  const { plan, cli } = setup(t);
  const a = await plan({
    action: "set",
    idOrName: "fast",
    context: "272k",
    levels: "all",
    weight: "relay-1/claude/claude-haiku-5-5=3,codex/gpt-6-sol=1",
    fast: "none",
    review: "codex/gpt-6-sol",
    listed: "no",
  });
  assert.deepEqual(a.steps, [
    {
      cli: [
        "group",
        "set",
        "fast",
        "context=272k",
        "levels=",
        "weight=relay-1/claude/claude-haiku-5-5=3,codex/gpt-6-sol=1",
        "fast=",
        "review=codex/gpt-6-sol",
        "listed=no",
      ],
    },
    { cli: ["group", "show", "fast"] },
  ]);
  // The CLI's view shows the window it has; the others it doesn't show are not known.
  assert.deepEqual(a.change.rows.slice(0, 2), [
    { label: "Context window", before: "600k", after: "272k" },
    { label: "Reasoning levels", before: null, after: "Those every model has" },
  ]);
  assert.match(a.change.effect, /Agents are told requests to the group may be this long/);
  assert.match(a.change.effect, /don't stream and cost a second request/);
  assert.equal(a.change.risk, "medium");
  assert.ok(
    cli.calls().every((c) => c === "group show fast"),
    "planning reads the group only",
  );
});

test("a group named like one of the CLI's group verbs is read by `group show`, never run as that verb", async (t) => {
  const cli = fakeMagpieCli(t, {
    "group show restore": SHOW_FAST.replace("Fast  group/fast", "Restore  group/restore"),
  });
  const { magpie } = stubMagpie({});
  const a = await planWriteAction(
    "manage_routing_group",
    { reason: "test", action: "set", idOrName: "restore", context: "272k" },
    { magpie, cli: true, bin: cli.bin },
  );
  assert.deepEqual(cli.calls(), ["group show restore"]);
  assert.ok(
    a.change.rows.some((r) => r.before === "600k"),
    JSON.stringify(a.change.rows),
  );
  assert.deepEqual(a.steps.at(-1), { cli: ["group", "show", "restore"] });
});

test("with an admin key the API changes what it has calls for, the CLI the rest, and the API reads the group back; undo sets back what magpie showed", async (t) => {
  const { plan, magpie } = setup(t, { admin: true });
  const a = await plan({ action: "set", idOrName: "Fast", routing: "smart", context: "1m" });
  assert.deepEqual(a.steps, [
    { call: "routing-groups/update", body: { id: "fast", routing: "" } },
    { cli: ["group", "set", "fast", "context=1m"] },
    { show: "routing-groups/fast" },
  ]);
  assert.deepEqual(a.change.rows, [
    { label: "Routing", before: "order", after: "smart" },
    { label: "Context window", before: "600k", after: "1m" },
  ]);
  assert.deepEqual(a.change.undo.args, { action: "set", idOrName: "fast", routing: "order", context: "600000" });
  // magpie's answer doesn't show the group's levels, so a change of them can't be undone from the card.
  const levels = await plan({ action: "set", idOrName: "fast", levels: "low,high" });
  assert.match(levels.change.noUndo, /didn't show this setting's value before/);
  const shown = await executePendingAction({ steps: [{ show: "routing-groups/fast" }] }, { magpie, bin: "" });
  assert.deepEqual([shown.ok, JSON.parse(shown.output).context], [true, 600000]);
});

test("compaction and the context window are told apart on the card, and a new group takes the CLI's settings only once it exists", async (t) => {
  const { plan } = setup(t, { admin: true });
  const compact = await plan({ action: "set", idOrName: "fast", compact: "200k" });
  assert.match(compact.change.effect, /the context window agents are told stays as it is/);
  await assert.rejects(
    plan({ action: "add", idOrName: "New", models: "codex/gpt-6-sol", context: "272k" }),
    /set on a group that exists/,
  );
  for (const bad of [
    { context: "--help" },
    { levels: "low;rm" },
    { weight: "a=b" },
    { listed: "maybe" },
    { review: "a b" },
  ])
    await assert.rejects(plan({ action: "set", idOrName: "fast", ...bad }), /Invalid/, JSON.stringify(bad));
});

test("a pick routes the group to one member with no failover, says so when it is this assistant's group, and is undone to the routing it had", async (t) => {
  const { plan } = setup(t, { admin: true, model: "group/fast" });
  const a = await plan({ action: "pick", idOrName: "fast", model: "codex/gpt-6-sol" });
  assert.deepEqual(a.steps, [{ cli: ["group", "pick", "fast", "codex/gpt-6-sol"] }, { show: "routing-groups/fast" }]);
  assert.deepEqual(a.change.rows, [{ label: "Routing", before: "order", after: "manual: codex/gpt-6-sol" }]);
  assert.match(a.change.effect, /no failover/);
  assert.deepEqual(a.change.impact[0].tone, "warn");
  assert.match(a.change.impact[0].text, /this reply may stop/);
  assert.deepEqual(a.change.undo.args, { action: "set", idOrName: "fast", routing: "order" });
});

test("a copy and a restore run their own commands; a restore reads the group back and is undone by removing it again", async (t) => {
  const { plan } = setup(t);
  const copy = await plan({ action: "copy", idOrName: "fast", newName: "Fast 2" });
  assert.deepEqual(copy.steps, [{ cli: ["group", "copy", "fast", "Fast 2"] }]);
  assert.equal(copy.change.risk, "low");
  const back = await plan({ action: "restore", idOrName: "auto-claude-opus-5-5" });
  assert.deepEqual(back.steps, [
    { cli: ["group", "restore", "auto-claude-opus-5-5"] },
    { cli: ["group", "show", "auto-claude-opus-5-5"] },
  ]);
  assert.deepEqual(back.change.undo, {
    tool: "manage_routing_group",
    args: { action: "rm", idOrName: "auto-claude-opus-5-5" },
  });
});
