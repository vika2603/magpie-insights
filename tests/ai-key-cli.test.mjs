// Changes of a gateway key by the magpie CLI: what its commands tell of the key before one, a limit changed in place,
// and the keys magpie's management API leaves to the CLI.
import assert from "node:assert/strict";
import test from "node:test";
import { withLang } from "../src/server/lang.ts";
import { parseKeyLimits } from "../src/server/tools/cliKey.ts";
import { planWriteAction } from "../src/server/tools/index.ts";
import { fakeMagpieCli, stubMagpie } from "./magpie-cli-fixture.mjs";

const LIST = [
  "ID  NAME    STATE    GATEWAY KEY  LIMIT                 MODELS  ACCOUNTS  ACCESS",
  "k1  team-a  enabled  sk-a…cd      $3.00/$20.00 per day  all     all       full",
].join("\n");

/** `magpie gateway-key limit k1` with a daily limit alone, as gatewayKeyLimit in magpie prints it. */
const DAILY = [
  "Key     team-a (k1)",
  "Window  this day, 2026-12-24 00:00 – 2026-12-25 00:00 (local time)",
  "Tokens  1200 used of 5000000, 4998800 left (input, output and cache writes, and cache reads)",
  "Cost    $3.00 used of $20.00, $17.00 left (estimate at Usage prices)",
  "State   open",
].join("\n");

const SEVERAL = [
  "Key      team-a (k1)",
  "         ",
  "Limit 1  every 5 hours, all must have something left",
  "Models   openai/*, claude/opus: only their calls count, and only requests for them are refused once it is spent",
  "Window   this 5-hour cycle, 2026-12-24 08:00 – 2026-12-24 13:00 (local time)",
  "Tokens   0 used, no cap",
  "Cost     $0.10 used of $2.50, $2.40 left (estimate at Usage prices, 3 calls without a known price not in it)",
  "State    open",
  "         ",
  "Limit 2  per claude/me@example.com 7 days window, all must have something left",
  "Window   this claude/me@example.com 7 days window, 2026-12-20 08:00 – when the account's window resets (not readable now; counted from the earliest it can have begun) (local time)",
  "Tokens   10 used, no cap",
  "Cost     $0.00 used, no cap (estimate)",
  "Stop     at 80% of the account's window, 12% used as last read",
  "State    open",
].join("\n");

test("a key's limits are read in full from the CLI, one or several, and not at all from a form it does not know", () => {
  assert.deepEqual(parseKeyLimits(DAILY), {
    limits: [{ period: "day", cost: 20, tokens: 5000000, cacheReads: true }],
    used: [{ period: "day", cost: 3, costLimit: 20, tokens: 1200, tokenLimit: 5000000 }],
  });
  assert.deepEqual(parseKeyLimits(SEVERAL).limits, [
    { period: "hours", hours: 5, cost: 2.5, models: ["openai/*", "claude/opus"] },
    { period: "account", account: "claude/me@example.com", accountWindow: "7 days", usedPct: 80 },
  ]);
  assert.deepEqual(parseKeyLimits("team-a: no limit"), { limits: [], used: [] });
  assert.equal(parseKeyLimits(DAILY.replace("this day", "this fortnight")), null);
  assert.equal(parseKeyLimits("magpie: Key not found"), null);
});

function setup(t, answers, magpie = stubMagpie().magpie) {
  const cli = fakeMagpieCli(t, { "gateway-key list": LIST, ...answers });
  const plan = (name, args, ctx = {}) =>
    withLang("en", () =>
      planWriteAction(name, { reason: "test", ...args }, { magpie, cli: true, bin: cli.bin, ...ctx }),
    );
  return { cli, plan };
}

test("by the CLI, a limit of a kind the key has is changed in place with the caps not named, and undone the same way", async (t) => {
  const { plan } = setup(t, { "gateway-key limit k1": DAILY });
  const raise = await plan("set_key_limit", { keyId: "team-a", action: "add", period: "day", cost: 50 });
  assert.equal(raise.title, "Raise key team-a's daily spend limit from $20 to $50");
  // magpie refuses "add" for a window the key has a limit of.
  assert.equal(raise.commandPreview, "magpie gateway-key limit k1 day --cost 50 --tokens 5000000 --cache-reads");
  assert.equal(raise.change.undo.args.action, "put");
  const changed = setup(t, { "gateway-key limit k1": DAILY.replace("$20.00", "$50.00") });
  const undo = await changed.plan("set_key_limit", raise.change.undo.args, { undo: true });
  assert.equal(undo.commandPreview, "magpie gateway-key limit k1 day --cost 20 --tokens 5000000 --cache-reads");

  const weekly = await plan("set_key_limit", { keyId: "team-a", action: "add", period: "week", cost: 70 });
  assert.equal(weekly.commandPreview, "magpie gateway-key limit k1 add week --cost 70");
  assert.equal(weekly.change.undo.args.action, "drop");
  // The CLI shows costs to the cent, so a finer one is not found again.
  const fine = await plan("set_key_limit", { keyId: "team-a", action: "add", period: "week", cost: 0.125 });
  assert.match(fine.change.noUndo, /to the cent/);
  const reset = await plan("set_key_limit", { keyId: "team-a", action: "reset" });
  assert.equal(reset.change.rows[0].before, "$3 / $20, 1.2K tokens / 5.0M tokens");
});

test("the CLI tells a key's quotas and memory switches, and a provider's fallback, before a change of them", async (t) => {
  const { plan } = setup(t, {
    "gateway-key quotas k1": "team-a: told no quotas when held to a budget, models or accounts",
    "gateway-key memory k1": "team-a: its agents on other computers may read and save Magpie Memory, and are given …",
    "provider fallback codex": "ChatGPT has no fallback · magpie provider fallback codex <provider/model>…",
    "provider fallback relay":
      "✓ Relay falls back to codex/gpt-6-sol → group/fast · when out of quota, rate limited or down",
    providers: "  Relay  relay  relay.example.com  ● sk-…KLMN  3 of 5 models",
  });
  const quotas = await plan("manage_gateway_key", { action: "quotas", keyId: "team-a", value: "on" });
  assert.deepEqual([quotas.change.rows[0].before, quotas.change.undo.args.value], ["Off", "off"]);
  const memory = await plan("manage_gateway_key", { action: "memory", keyId: "team-a", value: "off" });
  assert.deepEqual([memory.change.rows[0].before, memory.change.undo.args.value], ["On", "on"]);
  const none = await plan("set_provider_fallback", { providerId: "codex", fallbacks: ["group/fast"] });
  assert.deepEqual([none.change.rows[0].before, none.change.undo.args.fallbacks], ["None", ["none"]]);
  const two = await plan("set_provider_fallback", { providerId: "relay", fallbacks: ["none"] });
  assert.deepEqual(two.change.undo.args.fallbacks, ["codex/gpt-6-sol", "group/fast"]);
});

test("a key that may manage magpie or use Magpie Memory is changed by the CLI, as the management API refuses to, unless it is the plugin's own", async (t) => {
  const keys = [
    { id: "own", name: "Insights", masked: "sk-ad…min", admin: "local" },
    { id: "other", name: "Ops", masked: "sk-zz…zz", admin: "local" },
    { id: "mem", name: "Laptop", masked: "sk-yy…yy", memory: true },
    { id: "plain", name: "CI", masked: "sk-xx…xx" },
  ];
  const { magpie } = stubMagpie(
    { "/v1/magpie/admin/gateway-keys": { keys } },
    { url: "http://127.0.0.1:3425", key: "sk-admin" },
  );
  const { plan } = setup(t, {}, magpie);
  const cap = (keyId, ctx) => plan("set_key_concurrency", { keyId, concurrency: "3" }, ctx);
  const routes = {};
  for (const { id } of keys) routes[id] = (await cap(id)).change.route;
  assert.deepEqual(routes, { own: "api", other: "cli", mem: "cli", plain: "api" });
  // Its settings are still read in full.
  assert.equal((await cap("other")).change.rows[0].before, "No cap");
  await assert.rejects(cap("mem", { cli: false, bin: "" }), /Key Laptop may manage magpie or use Magpie Memory/);
});
