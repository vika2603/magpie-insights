// A check's questions through the agents' programs, with stand-ins for Codex and Claude Code.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { FingerprintChecks } from "../src/server/fingerprint/checks.ts";
import { Clients, claudeSignIn } from "../src/server/fingerprint/clients.ts";

const CODEX = `
if (process.argv[2] === "--version") return console.log("codex-cli 9.1.0");
const config = fs.readFileSync(process.env.CODEX_HOME + "/config.toml", "utf8");
const file = process.env.CODEX_HOME + "/models.json";
note({ config, home: process.env.CODEX_HOME, catalog: fs.existsSync(file) && JSON.parse(fs.readFileSync(file, "utf8")) });
const say = (o) => console.log(JSON.stringify(o));
const prompt = process.argv.at(-1);
if (prompt === "wait") return setInterval(() => {}, 1000);
if (prompt === "refuse") return say({ type: "turn.failed", error: { message: "unexpected status 404 Not Found: no account" } });
if (prompt === "limited") return say({ type: "turn.failed", error: { message: "exceeded retry limit, last status: 429 Too Many Requests" } });
if (prompt === "out") return say({ type: "turn.failed", error: { message: "unexpected status 401 Unauthorized: Codex is signed out (HTTP 401, signed_out), url: http://127.0.0.1/v1/responses" } });
if (prompt === "omit") say({ type: "item.completed", item: { type: "error", message: "Configured service tier priority is not advertised and will be omitted from requests." } });
if (prompt === "tool") say({ type: "item.completed", item: { type: "command_execution" } });
say({ type: "thread.started", thread_id: "codex-session" });
say({ type: "item.completed", item: { type: "agent_message", text: "1, 2" } });
say({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } });
`;
const CLAUDE = `
if (process.argv[2] === "--version") return console.log("9.2.0 (Claude Code)");
note({ url: process.env.ANTHROPIC_BASE_URL, headers: process.env.ANTHROPIC_CUSTOM_HEADERS });
const say = (o) => console.log(JSON.stringify(o));
for (const text of ["1, ", "2"]) say({ type: "stream_event", event: { delta: { type: "text_delta", text } } });
say({ type: "result", session_id: "claude-session", result: "1, 2", usage: { input_tokens: 3, cache_read_input_tokens: 4, output_tokens: 5 } });
`;

function setUp(t, programs = { codex: CODEX, claude: CLAUDE }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insights-clients-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, "log.jsonl");
  const note = `const fs = require("fs"); const note = (o) => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ ...o, args: process.argv.slice(2), cwd: process.cwd(), keys: Object.keys(process.env).filter((k) => /^ANTHROPIC|^OPENAI/.test(k)) }) + "\\n");`;
  for (const [name, script] of Object.entries(programs))
    fs.writeFileSync(path.join(dir, name), `#!${process.execPath}\n${note}\n(() => {${script}})();`, { mode: 0o755 });
  const folder = path.join(dir, "folder");
  const clients = new Clients({ folder, searched: dir });
  const runs = () =>
    fs
      .readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
  const ask = (id, prompt = "go", more = {}) =>
    clients.ask(id, {
      model: "m",
      prompt,
      effort: "high",
      magpie: { base: "http://127.0.0.1:1", key: "", account: "relay/k" },
      signal: new AbortController().signal,
      onDelta: () => {},
      ...more,
    });
  return { dir, folder, clients, runs, ask };
}

test("Codex runs with settings of its own that pin the account, in an empty folder, and leaves none of them", async (t) => {
  const { folder, runs, ask } = setUp(t);
  assert.deepEqual(await ask("codex"), { text: "1, 2", tokens: 15, session: "codex-session" });
  const [run] = runs();
  assert.match(run.config, /model_reasoning_effort = "high"/);
  assert.match(run.config, /"X-Magpie-Account" = "relay%2Fk"/);
  assert.match(run.config, /shell_tool = false/);
  assert.equal(fs.realpathSync(folder), run.cwd);
  assert.equal(fs.existsSync(run.home), false);
  await assert.rejects(ask("codex", "refuse"), { status: 404 });
  await assert.rejects(ask("codex", "tool"), { status: 502 });
  await assert.rejects(ask("codex", "limited"), { status: 429 });
  await assert.rejects(ask("codex", "out"), { status: 401, message: "Codex is signed out" });
});

test("Codex is given magpie's entry of the model, so that it asks for fast mode, and a run without it does not count", async (t) => {
  const asked = [];
  const server = http.createServer((rq, res) => {
    asked.push(rq.url);
    res.end(JSON.stringify({ models: [{ slug: "other" }, { slug: "codex/m", service_tiers: [{ id: "priority" }] }] }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const { runs, ask } = setUp(t);
  const magpie = { base: `http://127.0.0.1:${server.address().port}`, key: "", account: "relay/k" };
  await ask("codex", "go", { magpie, fast: true });
  await ask("codex", "go", { magpie });
  const [fast, usual] = runs();
  assert.match(fast.config, /service_tier = "priority"/);
  assert.match(fast.config, /model_catalog_json = ".*models\.json"/);
  assert.deepEqual(fast.catalog.models, [{ slug: "m", service_tiers: [{ id: "priority" }] }]);
  assert.doesNotMatch(usual.config, /service_tier/);
  assert.deepEqual(asked, ["/v1/models?client_version=9.1.0"]);
  await assert.rejects(ask("codex", "omit", { magpie, fast: true }), { status: 400 });
});

test("Claude Code goes to magpie pinned to the account, or by its own sign-in, without keys of the environment", async (t) => {
  process.env.ANTHROPIC_API_KEY = "sk-test";
  t.after(() => delete process.env.ANTHROPIC_API_KEY);
  const { runs, ask } = setUp(t);
  const said = [];
  assert.deepEqual(await ask("claude", "go", { onDelta: (x) => said.push(x) }), {
    text: "1, 2",
    tokens: 12,
    session: "claude-session",
  });
  assert.equal(said.join(""), "1, 2");
  await ask("claude", "go", { magpie: null });
  const [pinned, own] = runs();
  assert.deepEqual([pinned.url, pinned.headers], ["http://127.0.0.1:1", "X-Magpie-Account: relay%2Fk"]);
  assert.ok(pinned.args.includes("--no-session-persistence") && pinned.args.includes("--restricted"));
  assert.deepEqual(own.keys, []);
});

test("a stopped program ends at once", async (t) => {
  const { ask } = setUp(t);
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 300);
  await assert.rejects(ask("codex", "wait", { signal: stop.signal }), { name: "AbortError" });
});

test("a program is found on the PATH or named by the reader, who cannot name another", async (t) => {
  const { dir, clients } = setUp(t, { codex: CODEX, other: "console.log('1.0')" });
  const found = async () => (await clients.list()).map((c) => [c.id, c.version, c.named]);
  assert.deepEqual(await found(), [
    ["codex", "9.1.0", false],
    ["claude", "", false],
  ]);
  await assert.rejects(clients.name("claude", path.join(dir, "other")), { status: 400 });
  await assert.rejects(clients.name("codex", "codex"), { status: 400 });
  await clients.name("codex", path.join(dir, "codex"));
  assert.deepEqual((await found())[0], ["codex", "9.1.0", true]);
});

test("a check asks through the model's agent where it is here, else through the interface", async (t) => {
  const accounts = ["gpt-6-luna", "glm-5.4"].map((id) => ({ id, levels: [] }));
  const own = { pin: "claude/1", provider: "Claude", account: "claude/a", name: "A@x.com", asks: "claude", on: true };
  const listed = [
    {
      pin: "relay/k",
      provider: "Relay",
      account: "relay/k",
      name: "k",
      asks: "relay",
      on: true,
      served: true,
      models: accounts,
    },
    { ...own, served: false, models: [{ id: "claude-opus-5-5", levels: [] }] },
  ];
  const asked = [];
  const magpie = {
    base: "http://127.0.0.1:1",
    key: "",
    remote: false,
    accountModels: async () => listed,
    chatStream: async ({ model }) => {
      asked.push(model);
      return { text: "1", usage: null };
    },
  };
  const figures = { candidates: [], distance: null, fit: 1, used: 1 };
  const detector = {
    id: "stub",
    requests: 1,
    clients: true,
    library: async () => ({ builtAt: "x", models: [] }),
    knownAs: async (m) => m,
    questions: () => [{ id: "1", prompt: "go", maxTokens: 1 }],
    read: async () => ({ ...figures, verdict: "match" }),
    verdict: async () => "match",
  };
  const run = async (clients, model, account, how = {}) => {
    const checks = new FingerprintChecks({
      magpie,
      detectors: [detector],
      clients: () => clients,
      signIn: () => ["a@x.com"],
    });
    await checks.start({ detector: "stub", targets: [{ model, accounts: [account] }], rounds: 1, ...how });
    while (checks.live().running) await new Promise((r) => setTimeout(r, 5));
    const [c] = checks.live().checks;
    return [c.via, c.state];
  };
  const { clients, runs } = setUp(t);
  assert.deepEqual(await run(clients, "gpt-6-luna", "relay/k"), ["codex", "done"]);
  assert.deepEqual(await run(clients, "claude-opus-5.5", "claude/1"), ["claude", "done"]);
  assert.equal(runs()[1].url, undefined);
  assert.equal(runs()[1].args[runs()[1].args.indexOf("--model") + 1], "claude-opus-5-5");
  assert.deepEqual(asked, []);
  assert.deepEqual(await run(clients, "gpt-6-luna", "relay/k", { api: true }), ["api", "done"]);
  assert.deepEqual(await run(clients, "glm-5.4", "relay/k"), ["api", "done"]);
  assert.deepEqual(await run(setUp(t, {}).clients, "gpt-6-luna", "relay/k"), ["api", "done"]);
  assert.equal(asked.length, 3);
});

test("the account Claude Code is signed in to goes by its email, alone or with its organization", (t) => {
  const { dir } = setUp(t);
  assert.deepEqual(claudeSignIn(dir), []);
  const oauthAccount = { emailAddress: "A@x.com", organizationName: "Org" };
  fs.writeFileSync(path.join(dir, ".claude.json"), JSON.stringify({ oauthAccount }));
  assert.deepEqual(claudeSignIn(dir), ["a@x.com", "a@x.com · org"]);
});
