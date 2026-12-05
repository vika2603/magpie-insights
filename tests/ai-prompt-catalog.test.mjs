// The diagnosis order's lines on providers, models and prices: each names group B's tools only while they are
// registered, and a write tool only while the connection may change magpie.
import assert from "node:assert/strict";
import { test } from "node:test";
import { diagnosisRules } from "../src/server/ai/prompt.ts";

const GROUP_B = ["inspect_provider", "inspect_models", "manage_provider", "manage_model"];
const rules = (canWrite, names) => diagnosisRules(canWrite, (n) => names.includes(n)).join("\n");

test("without group B's tools the diagnosis order names none of them and keeps main's fallbacks", () => {
  for (const canWrite of [true, false]) {
    const text = rules(canWrite, []);
    for (const name of GROUP_B) assert.doesNotMatch(text, new RegExp(name), `${name} (canWrite ${canWrite})`);
    assert.match(text, /list_magpie_config section=providers/);
    assert.match(text, /give the magpie provider test command/);
    assert.match(text, /say what cannot be read here and give the magpie model and group commands/);
    assert.doesNotMatch(text, /this reply may stop|notApplicable|what=prices/);
  }
});

test("with group B's tools the order says how to tell off from gone, cap keyless traffic, change a window and explain a cost", () => {
  const text = rules(true, GROUP_B);
  assert.match(text, /provider's state \(inspect_provider\)/);
  assert.match(text, /manage_provider test card .* real requests, billed or counted against the quota, .* and say so/);
  assert.match(text, /inspect_provider for its provider tells one switched off, not exposed or disabled from one gone/);
  assert.match(text, /Never propose removing a member or a model before that/);
  assert.match(text, /no gateway key: manage_provider action=spend-cap for an API key, account-cap or pool/);
  assert.match(text, /inspect_models what=settings with the model/);
  assert.match(text, /manage_model action=context .* or manage_routing_group context, never with compact/);
  assert.match(text, /inspect_models what=prices with the model; it says which price magpie applies/);
  assert.match(text, /A card that says this reply may stop: .* that card last; .* the turn ends/);
});

test("read-only, group B's read tools are named and its write tools are not", () => {
  const text = rules(false, GROUP_B);
  assert.doesNotMatch(text, /manage_provider|manage_model|manage_routing_group|this reply may stop/);
  assert.match(text, /give the magpie provider test command/);
  assert.match(text, /inspect_provider for its provider tells one switched off/);
  assert.match(text, /inspect_models what=settings/);
  assert.match(text, /inspect_models what=prices/);
});
