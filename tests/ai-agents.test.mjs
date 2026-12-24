// The set_agent_model tool: which agents and fields it takes, what its card says of the change, and that planning it
// runs no command that could set anything.
import assert from "node:assert/strict";
import test from "node:test";
import { withLang } from "../src/server/lang.ts";
import { planWriteAction } from "../src/server/tools/index.ts";
import { stubMagpie } from "./fixtures.mjs";
import { fakeMagpieCli } from "./magpie-cli-fixture.mjs";

const LS = [
  "  Claude Code      nomi-1/opus  ·  effort high  ·  opus nomi-1/opus  ·  permission mode plan  ~/.claude/settings.json",
  "  Antigravity CLI  —  ·  effort —  ~/.gemini/antigravity-cli/settings.json",
  "  VS Code          magpie/nomi-1/opus  ~/Library/Application Support/Code/User/settings.json",
].join("\n");

function setup(t) {
  const cli = fakeMagpieCli(t, {
    ls: LS,
    "claude --help":
      "Claude Code\n\n  magpie claude <field>  show one field\n\nfields: model, effort, opus, permission_mode",
    "agy --help": "Antigravity CLI\n\nfields: model, effort",
    "vscode --help": "VS Code\n\nfields: model",
  });
  const plan = (args) =>
    withLang("en", () =>
      planWriteAction(
        "set_agent_model",
        { reason: "test", ...args },
        { magpie: stubMagpie(), cli: true, bin: cli.bin },
      ),
    );
  return { cli, plan };
}

test("an agent's card shows the field as it is now, without asking magpie by a word that would set it", async (t) => {
  const { cli, plan } = setup(t);
  // `magpie claude opus` alone would make opus the model of Claude Code and take magpie out of it.
  const tier = await plan({ agent: "claude", field: "opus", value: "nomi-1/sonnet" });
  assert.deepEqual(tier.steps, [{ cli: ["claude", "opus", "nomi-1/sonnet"] }]);
  assert.deepEqual(tier.change.rows, [{ label: "opus", before: "nomi-1/opus", after: "nomi-1/sonnet" }]);
  const mode = await plan({ agent: "claude", field: "permission_mode", value: "default" });
  assert.deepEqual(mode.change.undo.args, { agent: "claude", field: "permission_mode", value: "plan" });
  assert.deepEqual([...new Set(cli.calls())], ["ls", "claude --help"]);
});

test("any agent magpie lists can be set, by its id or name, and a setting it does not have yet is undone to its default", async (t) => {
  const { plan } = setup(t);
  const vscode = await plan({ agent: "VS Code", model: "group/fast" });
  assert.deepEqual(vscode.steps, [{ cli: ["vscode", "model", "group/fast"] }]);
  assert.equal(vscode.title, "Switch VS Code from magpie/nomi-1/opus to group/fast");
  const agy = await plan({ agent: "agy", model: "group/fast" });
  assert.deepEqual(agy.change.rows, [{ label: "Model", before: "default", after: "group/fast" }]);
  assert.deepEqual(agy.change.undo.args, { agent: "agy", model: "default" });
  await assert.rejects(plan({ agent: "web", model: "group/fast" }), /finds no agent "web".*claude, agy, vscode/);
  await assert.rejects(
    plan({ agent: "vscode", field: "effort", value: "high" }),
    /VS Code has no field "effort"; its fields are model/,
  );
});

test("a model of the agent's own says that the agent stops going through magpie", async (t) => {
  const { plan } = setup(t);
  const own = await plan({ agent: "claude", model: "sonnet" });
  assert.match(own.change.impact[0].text, /not one of magpie's models: Claude Code stops going through magpie/);
  const other = await plan({ agent: "claude", model: "nomi-1/sonnet" });
  assert.ok(!other.change.impact?.some((l) => /stops going through magpie/.test(l.text)));
});
