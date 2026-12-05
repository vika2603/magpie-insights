// The manage_magpie and manage_quota write tools: each action plans the magpie command its help text gives, with a card
// that says what it does, how risky it is and whether it can be undone; an update ends the assistant's turn.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { restartedBy } from "../src/server/ai/dispatch.ts";
import { AiStore, resolveAction, startAgentTurn } from "../src/server/ai/index.ts";
import { withLang } from "../src/server/lang.ts";
import { executePendingAction, planWriteAction } from "../src/server/tools/index.ts";
import { ledgerOf, stubMagpie } from "./fixtures.mjs";

/** A magpie CLI answering the command lines `answers` names, logging every call. */
function fakeCli(t, answers) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-manage-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, "calls.log");
  const cases = Object.entries(answers)
    .map(([args, out], i) => {
      const file = path.join(dir, `out-${i}.txt`);
      fs.writeFileSync(file, typeof out === "string" ? out : JSON.stringify(out));
      return `  "${args}") cat '${file}' ;;`;
    })
    .join("\n");
  const bin = path.join(dir, "magpie");
  fs.writeFileSync(
    bin,
    `#!/bin/sh\necho "$*" >> '${log}'\ncase "$*" in\n${cases}\n  *) echo "unknown: $*" >&2; exit 2 ;;\nesac\n`,
    { mode: 0o755 },
  );
  return { bin, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : []) };
}

const plan = (tool, args, magpie, bin = "") =>
  withLang("en", () =>
    planWriteAction(tool, { reason: "test", ...args }, { magpie, cli: Boolean(bin), bin, ledger: ledgerOf([]) }),
  );
const cliOf = (p) => p.steps.map((s) => s.cli);

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

test("lift-rest ends a cooling account's rest through magpie's API by the rest's name, local magpie only", async () => {
  const until = new Date(Date.now() + 3600_000).toISOString();
  const lifted = [];
  const magpie = stubMagpie({
    trace: async () => ({ lifted: { "claude@b@x.io": until, "codex@old@x.io": "2020-01-01T00:00:00Z" } }),
    accounts: async () => ({ data: [{ provider: "claude", user: "b@x.io", label: "work" }] }),
    unrest: async (body) => lifted.push(body),
  });
  const p = await plan("manage_magpie", { action: "lift-rest", account: "work" }, magpie);
  assert.deepEqual(p.steps, [{ unrest: { key: "claude@b@x.io" } }]);
  assert.equal(p.change.risk, "low");
  assert.equal(p.change.notes[0].time, until);
  assert.match(p.change.noUndo, /rests the account again by itself/);
  assert.equal((await executePendingAction(p, { magpie, bin: "" })).ok, true);
  assert.deepEqual(lifted, [{ key: "claude@b@x.io" }]);

  await assert.rejects(
    plan("manage_magpie", { action: "lift-rest", account: "old@x.io" }, magpie),
    /not cooling down now\. Accounts cooling down: work \(b@x\.io\)/,
  );
  await assert.rejects(
    plan("manage_magpie", { action: "lift-rest", account: "work" }, stubMagpie({ remote: true })),
    /only when a program on its own computer asks/,
  );
});

test("update installs the newest release with a high-risk card that ends the turn, and force cuts requests at once", async (t) => {
  const { bin } = fakeCli(t, { "status --json": { version: "0.1.50" } });
  const magpie = stubMagpie({ trace: async () => ({ routes: [{ done: false }, { done: true }] }) });
  const p = await plan("manage_magpie", { action: "update" }, magpie, bin);
  assert.deepEqual(cliOf(p), [["update"]]);
  assert.ok(p.steps[0].timeoutMs >= 11 * 60_000, "the step outlasts magpie's 10 minutes' wait");
  assert.equal(p.change.risk, "high");
  assert.ok(p.change.endsTurn, "a restart ends the turn");
  assert.deepEqual(p.change.rows, [{ label: "Version", before: "0.1.50", after: "The newest release" }]);
  assert.match(p.change.effect, /waiting up to 10 minutes/);
  assert.ok(p.change.impact.some((l) => l.tone === "danger" && /this reply ends once you confirm/.test(l.text)));
  assert.ok(p.change.impact.some((l) => l.text === "1 request is in flight now."));
  const forced = await plan("manage_magpie", { action: "update", force: true }, magpie, bin);
  assert.deepEqual(cliOf(forced), [["update", "--force"]]);
  assert.match(forced.change.effect, /at once, cutting the requests in flight/);
});

test("update-channel and update-auto read the values before, and the card undoes them", async (t) => {
  const { bin } = fakeCli(t, {
    "settings get updateChannel --json": '""',
    "settings get noAutoUpdate --json": "false",
    "settings get noAutoDownload --json": "true",
    "settings get updateEvery --json": "360",
  });
  const magpie = stubMagpie();
  const ch = await plan("manage_magpie", { action: "update-channel", channel: "stable" }, magpie, bin);
  assert.deepEqual(cliOf(ch), [["update", "channel", "stable"]]);
  assert.deepEqual(ch.change.rows, [{ label: "Update channel", before: "every", after: "stable" }]);
  assert.deepEqual(ch.change.undo, { tool: "manage_magpie", args: { action: "update-channel", channel: "every" } });
  await assert.rejects(
    plan("manage_magpie", { action: "update-channel", channel: "nightly" }, magpie, bin),
    /channel must be/,
  );

  const auto = await plan("manage_magpie", { action: "update-auto", auto: false }, magpie, bin);
  assert.deepEqual(cliOf(auto), [["update", "auto", "off"]]);
  assert.deepEqual(auto.change.undo.args, { action: "update-auto", auto: true, mode: "notify", every: "6h" });
  const often = await plan(
    "manage_magpie",
    { action: "update-auto", auto: true, mode: "download", every: "1h" },
    magpie,
    bin,
  );
  assert.deepEqual(cliOf(often), [["update", "auto", "on", "download", "1h"]]);
});

test("plugins: turn one off with an undo, and never turn Insights itself off, however magpie names it", async (t) => {
  const forms = [
    ROOT,
    "magpie-insights",
    "npm:magpie-insights",
    "npm:magpie-insights@0.2.0",
    "github:vika2603/magpie-insights",
  ];
  for (const own of forms) {
    const { bin } = fakeCli(t, {
      "plugin list --json": {
        plugins: [{ spec: own, options: { key: "sk-secret-1234567890" } }, { spec: "think-tags" }],
      },
    });
    const magpie = stubMagpie();
    const self = await plan("manage_magpie", { action: "plugin-off", plugin: own }, magpie, bin);
    assert.match(self.change.blocked ?? "", /This is Insights itself/, own);
    const off = await plan("manage_magpie", { action: "plugin-off", plugin: "think-tags" }, magpie, bin);
    assert.deepEqual(cliOf(off), [["plugin", "off", "think-tags"]]);
    assert.equal(off.change.risk, "high");
    assert.equal(off.change.blocked, undefined);
    assert.deepEqual(off.change.undo, { tool: "manage_magpie", args: { action: "plugin-on", plugin: "think-tags" } });
    assert.doesNotMatch(JSON.stringify([self, off]), /sk-secret/);
  }
  const { bin } = fakeCli(t, { "plugin list --json": { plugins: [{ spec: "/elsewhere/magpie-insights-fork" }] } });
  const other = await plan(
    "manage_magpie",
    { action: "plugin-off", plugin: "/elsewhere/magpie-insights-fork" },
    stubMagpie(),
    bin,
  );
  assert.equal(other.change.blocked, undefined, "another folder is not Insights");
  await assert.rejects(
    plan("manage_magpie", { action: "plugin-on", plugin: "nope" }, stubMagpie(), bin),
    /No plugin named nope/,
  );
});

test("plugin-update says when it restarts Insights itself, which came from npm, and then ends the turn", async (t) => {
  const fromNpm = fakeCli(t, {
    "plugin list --json": { plugins: [{ spec: "magpie-insights" }, { spec: "think-tags" }] },
  });
  const p = await plan("manage_magpie", { action: "plugin-update" }, stubMagpie(), fromNpm.bin);
  assert.deepEqual(cliOf(p), [["plugin", "update"]]);
  assert.equal(p.change.risk, "high");
  assert.ok(p.change.impact.some((l) => l.tone === "danger" && /its page and this reply restart/.test(l.text)));
  assert.ok(restartedBy(p, { status: "done", output: "updated magpie-insights 0.1.0 → 0.2.0" }));
  assert.ok(!restartedBy(p, { status: "done", output: "up to date:    magpie-insights 0.1.0" }));
  assert.ok(!restartedBy(p, { status: "done", output: "updated think-tags 1.0 → 1.1" }), "only another plugin updated");

  const fromFolder = fakeCli(t, { "plugin list --json": { plugins: [{ spec: ROOT }, { spec: "think-tags" }] } });
  const q = await plan("manage_magpie", { action: "plugin-update" }, stubMagpie(), fromFolder.bin);
  assert.equal(q.change.risk, "medium");
  assert.equal(q.change.endsTurn, undefined, "a folder install is not updated");
  const unread = fakeCli(t, {});
  const u = await plan("manage_magpie", { action: "plugin-update" }, stubMagpie(), unread.bin);
  assert.ok(u.change.impact.some((l) => l.tone === "warn" && /couldn't be read/.test(l.text)));
});

const CODEX = {
  data: [
    { provider: "codex", user: "a@x.io", alias: "main", resets: { count: 2, until: "2026-12-13T00:00:00Z" } },
    { provider: "codex", user: "c@x.io", resets: { count: 0 } },
    { provider: "claude", user: "b@x.io" },
  ],
};

test("reset spends a Codex reset credit with a high-risk card that cannot be undone, and refuses an account without one", async (t) => {
  const { bin } = fakeCli(t, {});
  const magpie = stubMagpie({ quotas: async () => CODEX });
  const p = await plan("manage_quota", { action: "reset", account: "main" }, magpie, bin);
  assert.deepEqual(cliOf(p), [["quota", "reset", "a@x.io", "--yes"]]);
  assert.equal(p.change.risk, "high");
  assert.deepEqual(p.change.rows, [{ label: "Reset credits held", before: "2", after: "1" }]);
  assert.match(p.change.noUndo, /spent is gone/);
  assert.equal(p.change.undo, undefined);
  const second = await plan("manage_quota", { action: "reset", account: "a@x.io", card: 2 }, magpie, bin);
  assert.deepEqual(cliOf(second), [["quota", "reset", "a@x.io", "--card", "2", "--yes"]]);
  const none = await plan("manage_quota", { action: "reset", account: "c@x.io" }, magpie, bin);
  assert.match(none.change.blocked, /holds no reset credit/);
  await assert.rejects(
    plan("manage_quota", { action: "reset", account: "b@x.io" }, magpie, bin),
    /No Codex account named b@x\.io/,
  );
});

test("auto-reset, its timing, credits and alerts plan the CLI's commands with the values before for undo", async (t) => {
  const { bin } = fakeCli(t, {
    "quota auto-reset": "no ChatGPT account uses a reset by itself · magpie quota auto-reset <account> on",
    "quota auto-reset lead": "a reset about to expire unused is used 30m before it expires (the default)",
    "quota auto-reset wait": "a reset is used by itself for a used-up week however soon it renews (the default)",
    "quota credits":
      "every ChatGPT account spends its credits once its allowance is used up · magpie quota credits <account> first|last|off",
    "settings get usageAlert --json": "0",
    "settings get balanceAlert --json": "5",
  });
  const magpie = stubMagpie({ quotas: async () => CODEX });
  const on = await plan("manage_quota", { action: "auto-reset", account: "main", on: true, part: "week" }, magpie, bin);
  assert.deepEqual(cliOf(on), [["quota", "auto-reset", "a@x.io", "week", "on"]]);
  assert.deepEqual(on.change.rows, [{ label: "Spends reset credits by itself", before: "Off", after: "On" }]);
  assert.deepEqual(on.change.undo.args, { action: "auto-reset", account: "a@x.io", on: false });
  assert.equal(on.change.risk, "medium");

  const lead = await plan("manage_quota", { action: "auto-reset-lead", value: "2h" }, magpie, bin);
  assert.deepEqual(cliOf(lead), [["quota", "auto-reset", "lead", "2h"]]);
  assert.deepEqual(lead.change.undo.args, { action: "auto-reset-lead", value: "default" });
  const wait = await plan("manage_quota", { action: "auto-reset-wait", value: "24h" }, magpie, bin);
  assert.deepEqual(cliOf(wait), [["quota", "auto-reset", "wait", "24h"]]);
  assert.deepEqual(wait.change.undo.args, { action: "auto-reset-wait", value: "off" });
  await assert.rejects(
    plan("manage_quota", { action: "auto-reset-days", value: "-7" }, magpie, bin),
    /must be least-most/,
  );

  const credits = await plan("manage_quota", { action: "credits", account: "main", value: "off" }, magpie, bin);
  assert.deepEqual(cliOf(credits), [["quota", "credits", "a@x.io", "off"]]);
  assert.deepEqual(credits.change.undo.args, { action: "credits", account: "a@x.io", value: "on" });

  const alert = await plan("manage_quota", { action: "alert", percent: "80" }, magpie, bin);
  assert.deepEqual(cliOf(alert), [["quota", "alert", "80"]]);
  assert.deepEqual(alert.change.rows, [{ label: "Usage alert", before: "Off", after: "80%" }]);
  assert.deepEqual(alert.change.undo.args, { action: "alert", percent: "off" });
  const zero = await plan("manage_quota", { action: "alert", percent: "0" }, magpie, bin);
  assert.deepEqual(cliOf(zero), [["quota", "alert", "off"]], "0 is no alert");
  await assert.rejects(
    plan("manage_quota", { action: "alert", percent: "-1" }, magpie, bin),
    /above 0 and up to 100, or off/,
  );
  const balance = await plan("manage_quota", { action: "alert", balance: "off" }, magpie, bin);
  assert.deepEqual(cliOf(balance), [["quota", "alert", "--balance", "off"]]);
  await assert.rejects(plan("manage_quota", { action: "alert" }, magpie, bin), /needs percent, balance or both/);
});

/** A turn whose model asks for a magpie update, confirmed by the user; `update` prints `output`. */
async function confirmedUpdate(t, output) {
  const { bin, calls } = fakeCli(t, { "status --json": { version: "0.1.50" }, update: output });
  const requests = [];
  const magpie = stubMagpie({
    models: async () => ["m"],
    trace: async () => ({ routes: [] }),
    chatStream: async ({ messages }) => {
      requests.push(structuredClone(messages));
      return requests.length === 1
        ? {
            text: "",
            toolCalls: [
              {
                id: "u1",
                type: "function",
                function: {
                  name: "manage_magpie",
                  arguments: JSON.stringify({ action: "update", reason: "new release" }),
                },
              },
            ],
          }
        : { text: "magpie is already at its newest release." };
    },
  });
  const store = new AiStore();
  const th = startAgentTurn({
    magpie,
    ledger: ledgerOf([]),
    store,
    userText: "update magpie",
    model: "m",
    canWrite: true,
    bin,
  });
  for (
    const end = Date.now() + 3000;
    !th.items.some((x) => x.role === "action");
    await new Promise((r) => setTimeout(r, 5))
  )
    assert.ok(Date.now() < end, "the card is shown");
  const card = th.items.find((x) => x.role === "action");
  await resolveAction({ magpie, store, threadId: th.id, actionId: card.actionId, approve: true, bin });
  for (const end = Date.now() + 3000; th.running; await new Promise((r) => setTimeout(r, 5)))
    assert.ok(Date.now() < end, "the turn ends");
  assert.ok(calls().includes("update"));
  return { requests, result: JSON.parse(th.messages.find((m) => m.role === "tool").content) };
}

test("a confirmed update that installs ends the turn: the model is not asked again, and its history says why", async (t) => {
  const { requests, result } = await confirmedUpdate(t, "downloading magpie 0.1.60 … restarting into it");
  assert.equal(requests.length, 1, "no model request after magpie restarts");
  assert.equal(result.status, "succeeded");
  assert.match(result.note, /this turn ended/);
});

test("a confirmed update that found nothing newer keeps the turn going", async (t) => {
  const { requests, result } = await confirmedUpdate(t, "magpie 0.1.50 is up to date on the daily channel");
  assert.equal(requests.length, 2, "the model answers the outcome");
  assert.doesNotMatch(result.note, /this turn ended/);
});

test("a card that ran when magpie restarted shows as interrupted, asking for magpie's version to be checked", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-restart-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "threads.json");
  const action = {
    actionId: "a1",
    tool: "manage_magpie",
    title: "Update magpie and restart it",
    reason: "",
    steps: [{ cli: ["update"], timeoutMs: 900000 }],
    commandPreview: "magpie update",
    status: "running",
    output: "",
    toolCallId: "u1",
    change: {
      subject: { kind: "magpie", name: "magpie" },
      rows: [],
      effect: "",
      impact: [],
      risk: "high",
      route: "cli",
      endsTurn: {},
    },
  };
  const thread = {
    id: "0000abcd",
    title: "update",
    running: true,
    messages: [
      { role: "system", content: "s" },
      { role: "user", content: "update magpie" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "u1", type: "function", function: { name: "manage_magpie", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "u1", content: "{}" },
    ],
    items: [
      {
        role: "action",
        actionId: "a1",
        title: action.title,
        commandPreview: action.commandPreview,
        status: "running",
        change: action.change,
      },
    ],
    actions: [action],
  };
  fs.writeFileSync(file, JSON.stringify({ version: 1, threads: [thread] }));
  const store = new AiStore(20, file);
  const th = store.get("0000abcd");
  assert.equal(th.actions.get("a1").status, "interrupted");
  assert.equal(th.items[0].status, "interrupted");
  assert.match(
    JSON.parse(th.messages.at(-1).content).note,
    /magpie or Insights restarted while it ran, as an update does\. Check magpie's version/,
  );
});
