// The manage_model tool: each action's magpie command, checked against `magpie model help` (0.1.5550), the value
// before it read from the command's read form and set back by its undo, the disable card's warnings, and arguments
// the CLI would read as options refused.
import assert from "node:assert/strict";
import test from "node:test";
import { planWriteAction } from "../src/server/tools/index.ts";
import { priceBefore } from "../src/server/tools/write/manageModel.ts";
import { setLangSource } from "../src/shared/i18n.ts";
import { fakeMagpieCli, PROVIDERS_TEXT, stubMagpie } from "./magpie-cli-fixture.mjs";

test.before(() => setLangSource(() => "en"));
test.after(() => setLangSource(() => "zh"));

const ID = "relay-1/claude/claude-opus-5-5";
const ANSWERS = {
  providers: PROVIDERS_TEXT,
  [`model price ${ID}`]: [
    `$4/$20 per 1M in/out · ${ID}`,
    "  · cache read $0.2, cache write $5 (5 min), $8 (1 hour)",
    `  · what the other magpie counts it at · magpie model price ${ID} <in>,<out>,<cache read>,<cache write> to change it`,
  ].join("\n"),
  "model price relay-1/gpt-6-sol": [
    "$1.25/$10 per 1M in/out · relay-1/gpt-6-sol",
    "  · cache read $0.125, cache write $1.25 (5 min)",
    "  · what you said this model costs · --reset takes that away",
  ].join("\n"),
  [`model context ${ID}`]: `600k · ${ID}\n  · what you set for every model of this provider`,
  "model context relay-1/gpt-6-sol":
    "400k · relay-1/gpt-6-sol\n  · what you said it takes · --reset goes back to the vendor's list",
  [`model output ${ID}`]: `128k · ${ID}\n  · what the vendor's list and models.dev say · magpie model output ${ID} <tokens> to change it`,
  [`model efforts ${ID}`]: "low medium high xhigh max · all offered",
  [`model name ${ID}`]: `Claude Opus 5.5 · ${ID} · its own name`,
  "model alias claude-opus-5-5": "claude-opus-5-5 · counted under its own id",
  [`model spec ${ID}`]: [
    ID,
    "  context    600k               yours for every model of relay-1",
    "  max output 128k               the vendor's list / models.dev",
    "  vision     on                 the vendor's list / models.dev",
    "  reasoning  low,medium,high    yours",
  ].join("\n"),
  "model disabled": "*fable*  relay-1/claude/claude-fable-5-2",
};

function setup(t, model = "") {
  const cli = fakeMagpieCli(t, ANSWERS);
  const { magpie } = stubMagpie();
  const plan = (args) =>
    planWriteAction("manage_model", { reason: "test", ...args }, { magpie, cli: true, bin: cli.bin, model });
  return { plan, cli };
}

const CASES = [
  [{ model: ID, action: "price", value: "3,15,0.3,3.75" }, ["model", "price", ID, "3,15,0.3,3.75"]],
  [{ model: ID, action: "price", value: "reset" }, ["model", "price", ID, "--reset"]],
  [{ model: ID, action: "context", value: "1m" }, ["model", "context", ID, "1m"]],
  [{ model: "relay-1/*", action: "context", value: "272k" }, ["model", "context", "relay-1/*", "272k"]],
  [{ model: ID, action: "output", value: "64k" }, ["model", "output", ID, "64k"]],
  [{ model: ID, action: "efforts", value: "low,medium,high" }, ["model", "efforts", ID, "low,medium,high"]],
  [{ model: ID, action: "efforts", value: "off" }, ["model", "efforts", ID, "off"]],
  [{ model: ID, action: "name", value: "Opus 5.5" }, ["model", "name", ID, "Opus 5.5"]],
  [{ model: "claude-opus-5-5", action: "alias", value: "opus" }, ["model", "alias", "claude-opus-5-5", "opus"]],
  [
    { model: ID, action: "spec", vision: "off", reasoning: "low-high" },
    ["model", "spec", ID, "--vision", "off", "--reasoning", "low-high"],
  ],
  [{ model: "*sonnet*", action: "disable" }, ["model", "disable", "*sonnet*"]],
  [{ model: "*fable*", action: "enable" }, ["model", "enable", "*fable*"]],
];

test("each model action is planned as the magpie command its help gives, reading only read forms", async (t) => {
  const { plan, cli } = setup(t);
  for (const [args, cmd] of CASES) {
    const a = await plan(args);
    assert.deepEqual(a.steps, [{ cli: cmd }], JSON.stringify(args));
    assert.equal(a.change.subject.kind, "model");
  }
  const writes = /^model (price|context|output|efforts|name|alias|spec) \S+ \S|^model (disable|enable) /;
  for (const c of cli.calls()) assert.ok(!writes.test(c), `planning ran a change: ${c}`);
});

test("a value before a change is read with its source: one the user set is set back, one from the vendor or the provider is taken off again", async (t) => {
  const { plan } = setup(t);
  const ctx = await plan({ model: ID, action: "context", value: "1m" });
  assert.deepEqual(ctx.change.rows, [{ label: "Context window", before: "600k", after: "1m" }]);
  assert.deepEqual(ctx.change.undo.args, { model: ID, action: "context", value: "reset" });
  assert.match(ctx.change.effect, /where an agent compacts a conversation is a separate setting/);
  const own = await plan({ model: "relay-1/gpt-6-sol", action: "context", value: "1m" });
  assert.deepEqual(own.change.undo.args.value, "400k");

  const price = await plan({ model: "relay-1/gpt-6-sol", action: "price", value: "2,8,0.2,2" });
  assert.deepEqual(price.change.undo.args.value, "1.25,10,0.125,1.25");
  assert.equal(price.change.risk, "low");
  const remote = await plan({ model: ID, action: "price", value: "3,15,0.3,3.75" });
  assert.deepEqual(remote.change.rows, [
    {
      label: "Price per 1M tokens",
      before: "$4/$20 per 1M in/out · cache read $0.2, cache write $5 (5 min), $8 (1 hour)",
      after: "3,15,0.3,3.75",
    },
  ]);
  assert.deepEqual(remote.change.undo.args.value, "reset");
  assert.equal(priceBefore(null), null);

  const spec = await plan({ model: ID, action: "spec", vision: "off", reasoning: "low-high" });
  assert.deepEqual(spec.change.rows, [
    { label: "Vision", before: "on", after: "off" },
    { label: "Reasoning levels", before: "low,medium,high", after: "low-high" },
  ]);
  assert.deepEqual(spec.change.undo.args, { model: ID, action: "spec", vision: "auto", reasoning: "low,medium,high" });

  const name = await plan({ model: ID, action: "name", value: "Opus" });
  assert.deepEqual([name.change.rows[0].before, name.change.undo.args.value], ["Claude Opus 5.5", "reset"]);
});

test("disabling a model is a high-risk card that says the gateway refuses it on every route, and stops this reply when it is the assistant's model", async (t) => {
  const { plan } = setup(t, ID);
  const a = await plan({ model: "claude-opus-5-5", action: "disable" });
  assert.equal(a.title, "Disable model claude-opus-5-5 everywhere");
  assert.equal(a.change.risk, "high");
  assert.match(a.change.effect, /refuses the model on every route with a 403/);
  assert.deepEqual(a.change.rows, [{ label: "State", before: "Enabled", after: "Disabled" }]);
  assert.equal(a.change.impact[0].tone, "danger");
  assert.match(a.change.impact[0].text, /this reply may stop/);
  assert.deepEqual(a.change.undo.args, { model: "claude-opus-5-5", action: "enable" });
  assert.deepEqual(a.change.endsTurn, { cutOff: true }, "its next request would be refused");
  const other = await setup(t, "relay-1/gpt-6-sol").plan({ model: "claude-opus-5-5", action: "disable" });
  assert.deepEqual([other.change.impact, other.change.endsTurn], [[], undefined]);
  const glob = await plan({ model: "*sonnet*", action: "disable" });
  assert.match(glob.change.notes[0].text, /now and later/);
  await assert.rejects(
    plan({ model: "claude-opus-5-5", action: "enable" }),
    /not on magpie's disabled list \(\*fable\*\)/,
  );
});

test("model arguments the CLI would read as options, and globs where a model is needed, are refused", async (t) => {
  const { plan } = setup(t);
  for (const [args, err] of [
    [{ model: "--help", action: "context", value: "1m" }, /invalid/],
    [{ model: ID, action: "context", value: "--reset" }, /must be a size/],
    [{ model: ID, action: "price", value: "1,2" }, /must be in,out,cache read,cache write/],
    [{ model: ID, action: "name", value: "-x" }, /may not start with -/],
    [{ model: "*opus*", action: "context", value: "1m" }, /Only disable and enable take a glob/],
    [{ model: ID, action: "spec" }, /Give vision or reasoning/],
    [{ model: ID, action: "wire", value: "x" }, /Unknown model action/],
  ])
    await assert.rejects(plan(args), err, JSON.stringify(args));
  const { magpie } = stubMagpie({}, { url: "http://far.example:3425", key: "admin-key" });
  await assert.rejects(
    planWriteAction("manage_model", { model: ID, action: "context", value: "1m" }, { magpie, cli: false, bin: "" }),
    /magpie CLI cannot run here/,
  );
});
