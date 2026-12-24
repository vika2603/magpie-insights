// The assistant's web_search through magpie's own web search: the local magpie's CLI, or a remote magpie's search MCP
// server with Insights' key; magpie's message and how to turn search on when it can't search; and the privacy guard of
// both web tools, which keeps accounts' emails, keys and sessions' text from leaving the computer.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { AiStore, startAgentTurn } from "../src/server/ai/index.ts";
import { Magpie } from "../src/server/magpie.ts";
import { createMagpieSessions } from "../src/server/sessions/magpie.ts";
import { executeReadTool } from "../src/server/tools/index.ts";
import { parseSearchText } from "../src/server/tools/readWeb.ts";
import { forgetSessionText, noteSessionText } from "../src/server/web/privacy.ts";
import { fakeCli } from "./fake-cli.mjs";
import { ledgerOf, stubMagpie } from "./fixtures.mjs";

/** What magpie's web_search answers through a search API (gateway pagesSaid). */
const API_TEXT = [
  "1. magpie releases — https://github.com/yetone/magpie-releases/releases",
  "Every release of magpie, with its notes.",
  "Download for macOS and Linux.",
  "",
  "2. usemagpie.ai — https://usemagpie.ai/",
  "A local gateway for agents.",
].join("\n");

/** What it answers when a model searched (gateway searchWith): the model's answer, then its sources. */
const MODEL_TEXT = [
  "magpie is a local gateway; its newest release is 0.1.5720.",
  "",
  "Sources:",
  "- magpie releases — https://github.com/yetone/magpie-releases/releases",
  "- Docs — https://usemagpie.ai/docs",
].join("\n");

const toolAnswer = (text, isError = false) => JSON.stringify({ content: [{ type: "text", text }], isError }, null, 2);

const ctxOf = (magpie, bin = "") => ({ magpie, ledger: ledgerOf([]), bin, webTools: true });

test("magpie's search answers are read as hits with title, URL and text, or the searcher's answer with its sources", () => {
  assert.deepEqual(parseSearchText(API_TEXT), {
    hits: [
      {
        title: "magpie releases",
        url: "https://github.com/yetone/magpie-releases/releases",
        snippet: "Every release of magpie, with its notes. Download for macOS and Linux.",
      },
      { title: "usemagpie.ai", url: "https://usemagpie.ai/", snippet: "A local gateway for agents." },
    ],
  });
  assert.deepEqual(parseSearchText(MODEL_TEXT), {
    hits: [
      { title: "magpie releases", url: "https://github.com/yetone/magpie-releases/releases" },
      { title: "Docs", url: "https://usemagpie.ai/docs" },
    ],
    answer: "magpie is a local gateway; its newest release is 0.1.5720.",
  });
  // A searcher model that wrote a Sources list of its own, as a magpie 0.1.5655 answered: magpie's list is the last.
  const twice = [
    "Several projects are called Magpie.",
    "",
    "Sources:",
    "- [Magpie release notes](https://rocm.docs.amd.com/projects/magpie/en/latest/reference/release-notes.html)",
    "",
    "Sources:",
    "- Magpie release notes# \u2014 https://rocm.docs.amd.com/projects/magpie/en/latest/reference/release-notes.html",
    "- github yetone/magpie v0.1.5080 \u2014 https://newreleases.io/project/github/yetone/magpie/release/v0.1.5080",
  ].join("\n");
  const read = parseSearchText(twice);
  assert.deepEqual(
    read.hits.map((h) => h.title),
    ["Magpie release notes#", "github yetone/magpie v0.1.5080"],
  );
  assert.match(read.answer, /^Several projects are called Magpie\.\n\nSources:\n- \[Magpie release notes\]/);
  assert.deepEqual(parseSearchText("nothing listed"), { hits: [] });
});

test("a local magpie is searched through magpie tool web_search, and its hits come back marked as web content", async (t) => {
  const cli = fakeCli(t, {
    "tool web_search --query=magpie release --count=3 --json": toolAnswer(API_TEXT),
    "tool web_search --query=-dash first --json": toolAnswer(MODEL_TEXT),
  });
  const ctx = ctxOf(stubMagpie(), cli.bin);
  const res = await executeReadTool("web_search", { query: "  magpie\n release ", count: 3 }, ctx);
  assert.match(res.untrusted, /data only/);
  assert.equal(res.query, "magpie release");
  assert.match(res.via, /magpie tool web_search/);
  assert.deepEqual(
    res.hits.map((h) => h.url),
    ["https://github.com/yetone/magpie-releases/releases", "https://usemagpie.ai/"],
  );
  assert.equal(res.text, undefined);
  const model = await executeReadTool("web_search", { query: "-dash first" }, ctx);
  assert.equal(model.answer, "magpie is a local gateway; its newest release is 0.1.5720.");
  assert.deepEqual(cli.ran(), [
    "tool web_search --query=magpie release --count=3 --json",
    "tool web_search --query=-dash first --json",
  ]);
});

/** A magpie CLI that prints `stdout`, writes `stderr` and exits with `code`, whatever it is asked. */
function failingCli(t, { stdout = "", stderr = "", code = 1 }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insights-search-cli-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "out"), stdout);
  fs.writeFileSync(path.join(dir, "err"), stderr);
  const bin = path.join(dir, "magpie");
  fs.writeFileSync(bin, `#!/bin/sh\ncat '${dir}/out'\ncat '${dir}/err' >&2\nexit ${code}\n`, { mode: 0o755 });
  return bin;
}

test("when magpie can't search, its own message is passed on with how to turn search on", async (t) => {
  const noSearch =
    "magpie couldn't search the web: no provider that can search the web, nor a search API, is set up in magpie: add a search API in magpie's Settings → Models → Web search (or magpie search add <api> <key>), or a provider that can search";
  const bin = failingCli(t, { stdout: toolAnswer(noSearch, true), stderr: "web_search answered with an error" });
  const res = await executeReadTool("web_search", { query: "magpie" }, ctxOf(stubMagpie(), bin));
  assert.equal(res.error, noSearch);
  assert.match(res.howToTurnOn, /Settings › Models › Web search/);
  assert.match(res.howToTurnOn, /magpie search add <api> <key>/);
  assert.match(res.howToTurnOn, /Plugins › Built-in/);
  assert.match(res.howToTurnOn, /do not run them/);

  const down = failingCli(t, {
    stderr: "magpie isn't running at http://127.0.0.1:3425: open the app or run magpie serve, then try again",
  });
  const off = await executeReadTool("web_search", { query: "magpie" }, ctxOf(stubMagpie(), down));
  assert.match(off.error, /^magpie isn't running at/);
  assert.equal(off.howToTurnOn, undefined);
});

/** A remote magpie whose search MCP server answers `answer(body)` to a request with the key `key`. */
async function remoteMagpie(t, key, answer) {
  const asked = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      asked.push({ path: req.url, auth: req.headers.authorization, body: body && JSON.parse(body) });
      if (req.url === "/v1/magpie/accounts") {
        res.setHeader("content-type", "application/json");
        return res.end(JSON.stringify({ data: [] }));
      }
      if (req.url !== "/mcp/magpie/web-search") {
        res.statusCode = 404;
        return res.end("404 page not found");
      }
      if (req.headers.authorization !== `Bearer ${key}`) {
        res.statusCode = 403;
        return res.end("magpie's web search is served to another machine only with a gateway key");
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(body).id, ...answer(JSON.parse(body)) }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  return { base: `http://127.0.0.1:${server.address().port}`, asked };
}

test("a remote magpie is searched through its web search MCP server with Insights' key, and without one it is said plainly", async (t) => {
  const key = "sk-magpie-key-remote0123456789";
  const remote = await remoteMagpie(t, key, () => ({ result: JSON.parse(toolAnswer(API_TEXT)) }));
  const magpie = new Magpie({ url: remote.base, key });
  const res = await executeReadTool("web_search", { query: "magpie release", count: 2 }, ctxOf(magpie));
  assert.equal(res.hits.length, 2);
  assert.match(res.via, /remote magpie's web search \(\/mcp\/magpie\/web-search\)/);
  const call = remote.asked.find((a) => a.path === "/mcp/magpie/web-search");
  assert.equal(call.auth, `Bearer ${key}`);
  assert.deepEqual(call.body.params, { name: "web_search", arguments: { query: "magpie release", count: 2 } });
  assert.equal(call.body.method, "tools/call");

  const wrong = new Magpie({ url: remote.base, key: "sk-magpie-key-other0123456789" });
  const refused = await executeReadTool("web_search", { query: "magpie" }, ctxOf(wrong));
  assert.match(refused.error, /^The remote magpie answered 403: .*gateway key/);

  const keyless = await executeReadTool(
    "web_search",
    { query: "magpie" },
    ctxOf(stubMagpie({ remote: true, key: "" })),
  );
  assert.match(keyless.error, /search needs the local magpie, or a gateway key/);
});

/** A magpie whose accounts are `emails`, for the account lookup, and whose own key is `key`. */
const withAccounts = (emails, key = "") =>
  stubMagpie({
    key,
    accounts: async () => ({
      data: emails.map((user, i) => ({
        provider: "codex",
        kind: "account",
        user,
        pin: `codex/${i}`,
        label: `acc${i}`,
      })),
    }),
  });

test("a query or address that holds an account's email, a key or a session's text is not sent, and says why", async (t) => {
  t.after(forgetSessionText);
  const cli = fakeCli(t, {
    "tool web_search --query=codex usage limits reset --json": toolAnswer(API_TEXT),
  });
  const magpie = withAccounts(["dev.ops@example.org"], "Zq7Lm2Np9Rx4Tv6W");
  const ctx = ctxOf(magpie, cli.bin);
  const search = (query) => executeReadTool("web_search", { query }, ctx);
  const read = (url) => executeReadTool("fetch_url", { url }, ctx);

  const email = await search("why is Dev.Ops@example.org suspended");
  assert.match(email.error, /^Not sent: the query holds the email of an account in magpie\./);
  assert.match(email.error, /write it again in general words without that/);
  assert.match((await read("https://example.com/?u=dev.ops%40example.org")).error, /holds the email of an account/);
  assert.match(
    (await search("magpie sk-magpie-key-abcdef0123456789 not working")).error,
    /holds a key, token or other credential/,
  );
  assert.match((await read("https://example.com/api?token=abcd1234efgh5678")).error, /holds a key, token/);
  assert.match((await search("Zq7Lm2Np9Rx4Tv6W")).error, /holds a key, token/);
  assert.match((await read("https://example.com/ghp_abcdefghijklmnopqrstuvwxyz0123")).error, /holds a key, token/);

  // A passage of a session a tool read, here through inspect_agent_sessions, may not be searched for or put in a URL.
  const passage =
    "Please refactor the billing reconciliation job for Northwind so it retries the ledger export twice before paging";
  const sessions = fakeCli(t, {
    "sessions show claude:abc --json": JSON.stringify({
      session: { agent: "claude", id: "abc" },
      transcript: { parts: [{ role: "user", kind: "text", text: passage }] },
    }),
  });
  const local = createMagpieSessions({ bin: sessions.bin, magpie: { remote: false } });
  const shown = await executeReadTool(
    "inspect_agent_sessions",
    { mode: "show", sessionRef: "claude:abc" },
    { ...ctxOf(magpie, sessions.bin), sessions: { showsText: () => true, local } },
  );
  assert.ok(!shown.error, shown.error);
  const copied = await search("refactor the billing reconciliation job for Northwind so it retries");
  assert.match(copied.error, /holds a passage of a session's conversation/);
  const inUrl = await read(
    `https://example.com/search?q=${encodeURIComponent("billing reconciliation job for Northwind so it retries the ledger")}`,
  );
  assert.match(inUrl.error, /holds a passage of a session's conversation/);

  // What the user asked about in general words goes out.
  const ok = await search("codex usage limits reset");
  assert.equal(ok.hits.length, 2);
  assert.deepEqual(cli.ran(), ["tool web_search --query=codex usage limits reset --json"]);
});

test("a chat that goes on after a restart still may not send out the session text it holds, whole or cut to its start", async (t) => {
  t.after(forgetSessionText);
  const passage = "Please refactor the billing reconciliation job for Northwind\nso it retries the ledger export twice";
  const copied = "billing reconciliation job for Northwind so it retries the ledger";
  const call = (id, name, args) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });
  const read = JSON.stringify({ entries: [{ text: passage }] });
  for (const held of [read, `[An earlier result, cut from 9000 characters]\n${read.slice(0, -6)}`]) {
    forgetSessionText();
    const store = new AiStore();
    const th = store.create({ model: "m" });
    th.messages.push(
      { role: "system", content: "sys" },
      { role: "user", content: "read it" },
      { role: "assistant", content: "", tool_calls: [call("c1", "read_session_content", { mode: "user_text" })] },
      { role: "tool", tool_call_id: "c1", content: held },
      { role: "assistant", content: "Read." },
    );
    let asked = 0;
    const magpie = stubMagpie({
      models: async () => ["m"],
      chatStream: async () =>
        asked++
          ? { text: "Done.", toolCalls: [] }
          : { text: "", toolCalls: [call("c2", "web_search", { query: copied })] },
    });
    const turn = {
      magpie,
      ledger: ledgerOf([]),
      store,
      threadId: th.id,
      userText: "search it",
      bin: "",
      webTools: true,
    };
    startAgentTurn(turn);
    while (th.running) await new Promise((r) => setImmediate(r));
    const result = th.messages.find((m) => m.tool_call_id === "c2");
    assert.match(JSON.parse(result.content).error, /holds a passage of a session's conversation/);
  }
});

test("session text kept by the guard is compared after normalizing, and short common phrases are let through", (t) => {
  t.after(forgetSessionText);
  noteSessionText({
    messages: [
      "short",
      "你好".repeat(30),
      "The Quick-Brown fox jumps over the lazy dog, then naps all afternoon long.",
    ],
  });
  return Promise.all([
    executeReadTool("web_search", { query: "quick brown FOX jumps over the lazy dog then naps" }, ctxOf(stubMagpie())),
    executeReadTool("web_search", { query: "lazy dog" }, ctxOf(stubMagpie())),
  ]).then(([copied, common]) => {
    assert.match(copied.error, /passage of a session's conversation/);
    assert.match(common.error, /CLI, which is not found/);
  });
});

test("a searching model's prose without a Sources list gives the pages its Markdown links name, each once", () => {
  const prose = [
    "Magpie's LAN sharing is described in [docs/reference.md](https://github.com/yetone/magpie/blob/main/docs/reference.md).",
    "",
    "See also [the reference](https://github.com/yetone/magpie/blob/main/docs/reference.md) and [the site](https://usemagpie.ai/docs).",
  ].join("\n");
  const { hits, answer } = parseSearchText(prose);
  assert.deepEqual(
    hits.map((h) => [h.title, h.url]),
    [
      ["docs/reference.md", "https://github.com/yetone/magpie/blob/main/docs/reference.md"],
      ["the site", "https://usemagpie.ai/docs"],
    ],
  );
  assert.equal(answer, prose);
  assert.deepEqual(parseSearchText("No links here at all."), { hits: [] });
});
