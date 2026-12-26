// The assistant's use of magpie beyond its own tools: which commands it runs at once, plans or cannot run, what the
// model gets of a command's output and help, the card of a change only magpie can explain, what such a command asks the
// user for or prints for the user alone, and the guides.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withLang } from "../src/server/lang.ts";
import { ADMIN_CALLS } from "../src/server/tools/adminCalls.ts";
import {
  asksFor,
  mayPlan,
  mayRestart,
  neverEnds,
  onlyReads,
  plannedBy,
  printsSecret,
} from "../src/server/tools/commands.ts";
import { executePendingAction, executeReadTool, planWriteAction, WRITE_TOOLS } from "../src/server/tools/index.ts";
import { ledgerOf, stubMagpie } from "./fixtures.mjs";
import { fakeMagpieCli, RAW_KEY } from "./magpie-cli-fixture.mjs";
import { CHANGES, ENDLESS, OTHERS, READS } from "./magpie-commands.mjs";

const wordsOf = (command) => [...command.matchAll(/"([^"]*)"|\S+/g)].map((m) => m[1] ?? m[0]);
const read = (name, args, bin = "", magpie = {}) =>
  withLang("en", () => executeReadTool(name, args, { magpie: stubMagpie(magpie), bin, ledger: ledgerOf([]) }));
const run = (bin, command, magpie) => read("run_magpie", { command: wordsOf(command) }, bin, magpie);
const plan = (args, { bin = "", ...magpie } = {}) =>
  withLang("en", () =>
    planWriteAction(
      "change_magpie",
      { reason: "test", ...args },
      { magpie: stubMagpie(magpie), cli: Boolean(bin), bin, ledger: ledgerOf([]) },
    ),
  );

test("commands: each of magpie's is read, planned by the tool that makes its change, planned as it is, or never ends", () => {
  const ruled = (command) => {
    const words = wordsOf(command);
    return { command, reads: onlyReads(words), plans: mayPlan(words), by: plannedBy(words) };
  };
  for (const command of READS) assert.deepEqual(ruled(command), { command, reads: true, plans: false, by: "" });
  for (const { tool, command } of CHANGES) {
    const own = tool === "change_magpie";
    assert.deepEqual(ruled(command), { command, reads: false, plans: own, by: own ? "" : tool });
    assert.ok(WRITE_TOOLS.has(tool), tool);
  }
  for (const command of OTHERS) assert.deepEqual(ruled(command), { command, reads: false, plans: true, by: "" });
  for (const command of ENDLESS) {
    assert.deepEqual(ruled(command), { command, reads: false, plans: false, by: "" });
    assert.ok(neverEnds(wordsOf(command)), command);
  }
  assert.ok(mayPlan(["a-later-version", "adds-this"]), "a command the lists don't know");
});

test("commands: what prints a secret, asks the user for one or may restart magpie is known by its form", () => {
  const all = [...READS, ...CHANGES.map((c) => c.command), ...OTHERS];
  const those = (is) => all.filter((command) => is(wordsOf(command)));
  assert.deepEqual(
    those((w) => printsSecret(w) && onlyReads(w)),
    [],
    "what only reads runs at once, so it prints none",
  );
  for (const command of [
    "gateway-key rotate abc",
    "gateway-key add x --read-only",
    "gateway-key issue ci --ttl 1h",
    "provider keys openai",
    "settings",
    "settings get proxy",
    "settings get",
    "daemon web",
    "accounts export codex",
    "claude env",
    "webdav",
  ])
    assert.ok(printsSecret(wordsOf(command)), command);
  for (const command of ["provider keys openai add -", "webdav now", "settings set usageAlert on", "gateway-key rm x"])
    assert.ok(!printsSecret(wordsOf(command)), command);

  const asked = (command) => {
    const asks = asksFor(wordsOf(command));
    return asks && `${asks.fields.join("+")} ${asks.as}`;
  };
  for (const [command, says] of [
    ["provider add deepseek -", "key stdin"],
    ["provider add Relay url=https://relay.example.com/v1 key=-", "key word"],
    ["provider key openai -", "key stdin"],
    ["provider keys openai add -", "key stdin"],
    ["gateway-key rotate abc --key -", "key stdin"],
    ["search add brave -", "key word"],
    ["backup", "passphrase stdin"],
    ["restore magpie.backup", "passphrase stdin"],
    ["webdav on https://dav.example.com user=me password= passphrase=", "password+passphrase stdin"],
    ["github on github://me/setup passphrase= token=", "password+passphrase stdin"],
    ["s3 set secret=", "password stdin"],
    ["drive on passphrase=", "passphrase stdin"],
    // magpie may or may not ask for these, by what it has saved: a line too many would become the passphrase
    ["webdav on https://dav.example.com user=me", null],
    ["webdav on", null],
    ["provider add deepseek", null],
    ["provider queue openai -", null],
  ])
    assert.equal(asked(command), says, command);

  for (const command of [
    "update --force",
    "restore x1",
    "lan on",
    "daemon restart",
    "plugin add x1",
    "uninstall --yes",
  ])
    assert.ok(mayRestart(wordsOf(command)), command);
  assert.deepEqual(
    those((w) => mayRestart(w) && onlyReads(w)),
    [],
  );
});

test("commands: a value cannot be an option, name a setting that may hold a secret, or ask for a log without end", () => {
  const reads = (command) => onlyReads(wordsOf(command));
  assert.deepEqual(["settings get usageAlert", "settings get groupPatience", "log -n 50"].map(reads), [
    true,
    true,
    true,
  ]);
  for (const command of [
    "settings get proxy",
    "settings get redactWords",
    "log -n 99999",
    "log -n all",
    "provider rpm --json",
    'provider rpm ""',
    "provider rpm openai --json",
  ])
    assert.equal(reads(command), false, command);
});

test("run_magpie runs what only reads, masks keys, keeps both ends of a long output, and says what magpie said of a failure", async (t) => {
  const { bin, calls } = fakeMagpieCli(t, {
    "provider queue codex": `codex · 10 waiting · ${RAW_KEY}`,
    models: Array.from({ length: 900 }, (_, i) => `provider/model-${i} · served`).join("\n"),
    profiles: "x".repeat(30_000),
    data: "",
    "provider rpm nope": { err: "magpie: no provider nope" },
  });
  const queue = await run(bin, "magpie provider queue codex --json");
  assert.equal(queue.command, "magpie provider queue codex");
  assert.match(queue.output, /^codex · 10 waiting · /);
  assert.ok(!queue.output.includes(RAW_KEY));

  const lines = (await run(bin, "models")).output.split("\n");
  const gap = lines.findIndex((l) => /^\[… \d+ lines left out here\]$/.test(l));
  assert.equal(lines[0], "provider/model-0 · served");
  assert.equal(lines.at(-1), "provider/model-899 · served");
  assert.equal(lines.length - 1 + Number(/\d+/.exec(lines[gap])[0]), 900);
  assert.match((await run(bin, "profiles")).output, /^x{10000}\n\[… 20000 characters left out\]$/);
  assert.equal((await run(bin, "data")).output, "(it printed nothing)");
  assert.equal(
    (await run(bin, "provider rpm nope")).error,
    "magpie provider rpm nope failed: magpie: no provider nope",
  );
  assert.deepEqual(calls(), ["provider queue codex", "models", "profiles", "data", "provider rpm nope"]);
});

test("run_magpie runs nothing else: it names the tool that plans it, the command without its options, or says that it never ends", async (t) => {
  const { bin, calls } = fakeMagpieCli(t, {});
  for (const [command, says] of [
    ["gateway-key limit abc off", /changes magpie, so it did not run\. set_key_limit plans that change/],
    ["provider queue codex 10", /not one that is known to only read, so it did not run\. Plan it with change_magpie/],
    ["update check --proxy=x", /Options are not taken here\. Run magpie update check instead/],
    ["gateway-key add x", /did not run\. manage_gateway_key plans that change/],
    ["gateway-key rotate x", /did not run\. Plan it with change_magpie/],
    ["claude run --help", /runs until it is stopped.*Write it in your answer/],
    [`provider rpm ${RAW_KEY}`, /holds what looks like a key\. Write - in its place/],
    ["", /must be the words after "magpie"/],
  ])
    assert.match((await run(bin, command)).error, says, command);
  assert.match((await read("run_magpie", { command: "status" }, bin)).error, /must be the words after "magpie"/);
  assert.match((await read("run_magpie", { command: ["log", "-n\n5"] }, bin)).error, /must be the words after/);
  for (const [at, magpie] of [
    ["", {}],
    [bin, { remote: true }],
  ])
    assert.match((await run(at, "status", magpie)).error, /cannot run here.*Give the user the command/);
  assert.deepEqual(calls(), []);
});

test("run_magpie reads help: of a form what is said of it, of a long command its forms alone, without the columns", async (t) => {
  const form = (name, about, more = []) => [
    `  magpie ${name.padEnd(40)}${about}`,
    ...more.map((l) => " ".repeat(42) + l),
  ];
  const many = Array.from({ length: 300 }, (_, i) => form(`provider x${i} <id>`, "says something of it"));
  const help = [
    "usage:",
    ...form("provider rpm <id> [off | <n>]", "requests a minute", ["off lifts it", "each key has its own"]),
    ...form("provider set <id> k=v…", "change its settings", Array(400).fill("one of its many settings")),
    ...many.flat(),
  ].join("\n");
  const { bin } = fakeMagpieCli(t, {
    "provider rpm --help": help,
    "provider set --help": help,
    "provider --help": help,
    "nothing --help": "",
  });
  const helpOf = async (command) => {
    const { command: ran, output } = await run(bin, command);
    return { command: ran, output };
  };
  assert.deepEqual(await helpOf("provider rpm --help"), {
    command: "magpie provider rpm --help",
    output: [
      "  magpie provider rpm <id> [off | <n>]  requests a minute",
      "    off lifts it",
      "    each key has its own",
    ].join("\n"),
  });
  assert.deepEqual(
    await helpOf("provider rpm help"),
    await helpOf("provider rpm --help"),
    "as magpie's help writes it",
  );
  const set = await run(bin, "provider set --help");
  assert.match(set.output, /^ {2}magpie provider set <id> k=v… {2}change its settings\n {4}one of its many settings\n/);
  assert.match(set.output, /lines left out here\]/);
  assert.equal(set.note, undefined);
  const all = await run(bin, "provider --help");
  assert.equal(all.output.split("\n").length, 302);
  assert.ok(!all.output.includes("off lifts it"));
  assert.match(all.note, /add a form's second word before --help/);
  assert.match((await run(bin, "nothing --help")).error, /printed nothing/);
});

test("change_magpie plans a command as it is: the card has the command, what magpie says now and its help, and only confirming runs it", async (t) => {
  const { bin, calls } = fakeMagpieCli(t, {
    "provider queue codex": "codex · at most 10 waiting",
    "provider queue codex 20": "codex · at most 20 waiting",
    "provider queue --help":
      "usage:\n  magpie provider rpm <id>  requests\n  magpie provider queue <id> <n>  how many wait",
    "gateway-key aliases --help": "",
    "gateway-key aliases k1 none": "ci · no aliases",
  });
  const card = await plan(
    { command: wordsOf("provider queue codex 20"), check: wordsOf("provider queue codex"), reason: "More may wait" },
    { bin },
  );
  const { subject, rows, raw, risk, route, noUndo, impact } = card.change;
  assert.deepEqual([card.title, card.reason], ["Run magpie provider queue codex 20", "More may wait"]);
  assert.deepEqual(
    { subject, rows, risk, route, impact },
    { subject: { kind: "provider", name: "codex" }, rows: [], risk: "high", route: "cli", impact: [] },
  );
  assert.deepEqual(raw, {
    command: "magpie provider queue codex 20",
    now: { command: "magpie provider queue codex", output: "codex · at most 10 waiting" },
    help: "  magpie provider queue <id> <n>  how many wait",
  });
  assert.match(noUndo, /doesn't know the way back/);
  assert.ok(!calls().includes("provider queue codex 20"), "nothing changes before the user confirms");
  const done = await executePendingAction(card, { magpie: stubMagpie(), bin });
  assert.deepEqual([done.ok, calls().slice(-2)], [true, ["provider queue codex 20", "provider queue codex"]]);

  const keys = { hasAdmin: true, adminRead: async () => ({ keys: [{ id: "k1", name: "ci" }] }) };
  const named = await plan({ command: wordsOf("gateway-key aliases k1 none") }, { bin, ...keys });
  assert.deepEqual(
    named.change.subject,
    { kind: "key", name: "ci" },
    "a key by its name, as the command has only its id",
  );
  assert.deepEqual([named.change.route, named.change.raw], ["cli", { command: "magpie gateway-key aliases k1 none" }]);
});

test("change_magpie plans no command that only reads, that another tool plans, that never ends, or whose check changes something", async (t) => {
  const { bin, calls } = fakeMagpieCli(t, {
    "provider queue --help": "",
    "provider queue nope": { err: "no provider nope" },
    "gateway-key limit --help": "",
  });
  const queue = wordsOf("provider queue codex 20");
  for (const [args, says] of [
    [{}, /either command or call/],
    [{ command: queue, call: "gateway-keys/off-key", body: { key: "k1" } }, /either command or call/],
    [{ command: wordsOf("provider queue codex") }, /only reads: run it with run_magpie/],
    [{ command: wordsOf("gateway-key limit abc off") }, /set_key_limit plans this change/],
    [{ command: wordsOf("claude run") }, /runs until it is stopped/],
    [{ command: wordsOf("provider queue codex -") }, /- stands for a key only in these commands: provider add/],
    [{ command: ["provider", "key", "openai", RAW_KEY] }, /holds what looks like a key\. Write - in its place/],
    [{ command: queue, asks: ["pin"] }, /asks lists each of key, password, passphrase at most once/],
    [{ command: queue, check: wordsOf("provider queue codex 10") }, /check must be a command that only reads/],
    [{ command: queue, check: wordsOf("provider queue nope") }, /failed, so nothing was planned: .*no provider nope/],
  ])
    await assert.rejects(plan(args, { bin }), says, JSON.stringify(args));
  await assert.rejects(plan({ command: queue }), /cannot run here/);
  assert.ok(
    calls().every((c) => onlyReads(wordsOf(c)) || c.endsWith("--help")),
    calls().join("; "),
  );
});

/** A magpie with an admin key whose management API answers the lists of `state` and notes each call. */
function admin(state) {
  const sent = [];
  return {
    sent,
    magpie: {
      hasAdmin: true,
      adminRead: async (path) => state[path] ?? {},
      admin: async (call, body) => sent.push([call, body]),
    },
  };
}

test("change_magpie plans a call of the management API: a row a field that changes, with magpie's value now, and the call itself", async () => {
  const { sent, magpie } = admin({
    "gateway-keys": { keys: [{ id: "k1", name: "ci", mcp: ["files"] }] },
    "routing-groups": { groups: [{ id: "g1", name: "Coding", patience: 30, sink: true }] },
    providers: { providers: [{ id: "relay", name: "Relay", keyList: [{ id: "r1", name: "work", weight: 1 }] }] },
  });
  const body = { key: "k1", mcp: ["files", "web/search"] };
  const mcp = await plan({ call: "gateway-keys/mcp-key", body }, magpie);
  assert.deepEqual(mcp.change.subject, { kind: "key", name: "ci" });
  assert.deepEqual(mcp.change.rows, [{ label: "mcp", before: "files", after: "files, web/search" }]);
  assert.deepEqual([mcp.change.risk, mcp.change.route], ["high", "api"]);
  assert.deepEqual(mcp.change.raw, { command: `admin gateway-keys/mcp-key ${JSON.stringify(body)}` });
  assert.equal((await executePendingAction(mcp, { magpie: stubMagpie(magpie), bin: "" })).ok, true);
  assert.deepEqual(sent, [["gateway-keys/mcp-key", body]]);

  const rows = async (call, fields) => {
    const { change } = await plan({ call, body: fields }, magpie);
    return [change.subject.name, change.rows, change.impact.map((l) => l.text)];
  };
  assert.deepEqual(await rows("routing-groups/update", { id: "g1", patience: 60, sink: true, note: "x" }), [
    "Coding",
    [
      { label: "patience", before: "30", after: "60" },
      { label: "note", before: "Not set", after: "x" },
    ],
    [],
  ]);
  assert.deepEqual(await rows("keys/weight", { id: "relay", ref: "r1", weight: 3 }), [
    "Relay · work",
    [{ label: "weight", before: "1", after: "3" }],
    [],
  ]);
  assert.deepEqual(await rows("gateway-keys/off-key", { key: "k1" }), ["ci", [], []], "a call whose name says it all");
  assert.deepEqual(await rows("gateway-keys/mcp-key", { key: "k1", mcp: ["files"] }), [
    "ci",
    [],
    ["magpie already has these values; confirming changes nothing"],
  ]);
});

test("change_magpie checks a call as magpie does not: its name, every field and its kind, what it acts on, and the admin key", async () => {
  const { sent, magpie } = admin({ "gateway-keys": { keys: [{ id: "k1", name: "ci" }] } });
  for (const [call, body, says] of [
    ["gateway-keys/limit-key", { key: "k1" }, /is not a call this tool plans/],
    ["save", {}, /is not a call this tool plans/],
    ["gateway-keys/mcp-key", undefined, /body must be an object/],
    ["gateway-keys/mcp-key", { key: "k1", servers: [] }, /has no field servers\. It takes: key \(text\), mcp \(list\)/],
    ["gateway-keys/mcp-key", { key: "k1" }, /Missing or wrong: mcp/],
    ["gateway-keys/mcp-key", { key: "k1", mcp: "files" }, /Missing or wrong: mcp/],
    ["gateway-keys/tier-key", { key: "k1", serviceTier: "quick" }, /Missing or wrong: serviceTier/],
    ["routing-groups/update", { id: "g1" }, /Give at least one field to change/],
    ["gateway-keys/off-key", { key: "ci" }, /no gateway key with the id "ci"/],
  ])
    await assert.rejects(plan({ call, body }, magpie), says, call);
  await assert.rejects(
    plan({ call: "gateway-keys/off-key", body: { key: "k1" } }),
    /needs an admin key.*plan that command instead/,
  );
  assert.deepEqual(sent, []);
});

test("read_guide gives each guide, the management API's with every call and its fields", async () => {
  const guide = (name) => read("read_guide", { guide: name });
  assert.match((await guide("command-line")).text, /^# Writing a magpie command/);
  const api = await guide("management-api");
  assert.equal(api.calls, ADMIN_CALLS);
  for (const area of new Set(ADMIN_CALLS.split("\n").map((l) => l.slice(0, l.indexOf("/") + 1))))
    assert.ok(api.text.includes(`## ${area}\n`), area);
  assert.match((await guide("cooking")).error, /guide is one of command-line, management-api/);
});
