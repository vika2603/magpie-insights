// The built service (dist/server.mjs) under the Bun that magpie's plugin host runs it with, against
// a stub magpie. The Bun is $BUN, else the one magpie downloaded, else `bun` on PATH (CI installs one
// close to magpie's); skipped where there is none.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const SERVER = fileURLToPath(new URL("../dist/server.mjs", import.meta.url));
const TOKEN = "0123456789abcdef0123456789abcdef";

/** The newest Bun that magpie keeps in its cache, or "" when there is none. */
function magpieBun() {
  const root = path.join(os.homedir(), ".cache", "magpie", "bun");
  if (!fs.existsSync(root)) return "";
  const versions = fs.readdirSync(root).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  for (const v of versions) {
    const bin = path.join(root, v, "magpie-bun");
    if (fs.existsSync(bin)) return bin;
  }
  return "";
}

function bunOnPath() {
  const name = process.platform === "win32" ? "bun.exe" : "bun";
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (dir && fs.existsSync(path.join(dir, name))) return path.join(dir, name);
  }
  return "";
}

// A $BUN that does not exist fails the test instead of skipping it.
const BUN = process.env.BUN || magpieBun() || bunOnPath();

async function freePort() {
  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const { port } = probe.address();
  await new Promise((r) => probe.close(r));
  return port;
}

const rows = Array.from({ length: 12 }, (_, i) => ({
  t: new Date(Date.now() - (i + 1) * 60_000).toISOString(),
  route_id: `rt${i}`,
  agent: "claude-code",
  agentName: "Claude Code",
  provider: "claude",
  providerName: "Claude",
  providerAccount: "x@a",
  access: "subscription",
  callerKeyId: "k1",
  callerKeyName: "K1",
  model: "stub-model",
  in: 10,
  out: 5,
  cost: 0.5,
  status: 200,
  ms: 900,
}));

/**
 * magpie's usage, quota and model endpoints, and a chat stream that holds its second half until released. The
 * usage records wait until `releaseUsage`, so the startup read stays at its start until then.
 */
async function stubMagpie() {
  let release;
  const released = new Promise((r) => {
    release = r;
  });
  let releaseUsage;
  const usageReleased = new Promise((r) => {
    releaseUsage = r;
  });
  const chats = [];
  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://stub");
    const json = (body) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === "/v1/magpie/usage/requests") {
      await usageReleased;
      const page = url.searchParams.get("limit") === "500" && url.searchParams.get("offset") === "0" ? rows : [];
      return json({ rows: page, calls: rows.length, total: rows.length });
    }
    if (url.pathname === "/v1/magpie/trace") return json({});
    if (url.pathname.startsWith("/v1/magpie/")) return json({ data: [] });
    if (url.pathname === "/v1/models") return json({ data: [{ id: "stub-model" }] });
    if (url.pathname === "/v1/chat/completions" && req.method === "POST") {
      let raw = "";
      req.on("data", (c) => {
        raw += c;
      });
      req.on("end", async () => {
        chats.push(JSON.parse(raw));
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const send = (delta, extra = {}) =>
          res.write(`data: ${JSON.stringify({ model: "stub-model", choices: [{ delta, ...extra }] })}\n\n`);
        send({ content: "Hello " });
        await released;
        send({ content: "from the stub." }, { finish_reason: "stop" });
        res.end("data: [DONE]\n\n");
      });
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end('{"error":{"message":"not found"}}');
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return { addr: `127.0.0.1:${srv.address().port}`, chats, release, releaseUsage, close: () => srv.close() };
}

function request(port, method, p, { body = null, onData = null } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request(
      { host: "127.0.0.1", port, path: p, method, headers: { Origin: "null", "Content-Type": "text/plain" } },
      (res) => {
        let out = "";
        res.setEncoding("utf8");
        res.on("data", (c) => {
          out += c;
          onData?.(out);
        });
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: out }));
      },
    );
    r.on("error", reject);
    r.end(body === null ? undefined : JSON.stringify(body));
  });
}

function getBytes(port, p, headers) {
  return new Promise((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port, path: p, headers }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      })
      .on("error", reject);
  });
}

async function until(what, fn, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

function skipReason() {
  if (!BUN) return "no Bun: set BUN, or let magpie download its Bun to ~/.cache/magpie/bun";
  if (!fs.existsSync(SERVER)) return "run pnpm run build first";
  return false;
}

// A service that buffers the event stream never shows the first fragment, so the stub never finishes: the timeout fails it.
test("the built service runs under magpie's Bun: ping, a JSON view and a streamed AI reply", {
  skip: skipReason(),
  timeout: 30000,
}, async () => {
  assert.ok(fs.existsSync(BUN), `no Bun at ${BUN}`);
  const magpie = await stubMagpie();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "insights-runtime-"));
  // A token from 8 days ago in a file others can read: the service replaces it when it starts.
  const tokenFile = path.join(tmp, "magpie-insights", "token");
  fs.mkdirSync(path.dirname(tokenFile));
  fs.writeFileSync(tokenFile, TOKEN, { mode: 0o644 });
  const old = new Date(Date.now() - 8 * 86400000);
  fs.utimesSync(tokenFile, old, old);
  const port = await freePort();
  let stderr = "";
  const child = spawn(BUN, [SERVER], {
    stdio: ["pipe", "ignore", "pipe"],
    env: {
      ...process.env,
      MAGPIE_ADDR: magpie.addr,
      // Not the magpie installed here, whose sessions are its user's own.
      MAGPIE_EXE: "/usr/bin/false",
      MAGPIE_INSIGHTS_PORT: String(port),
      MAGPIE_INSIGHTS_CACHE: tmp,
      MAGPIE_INSIGHTS_CONFIG: path.join(tmp, "config.json"),
      MAGPIE_INSIGHTS_URL: "",
      MAGPIE_INSIGHTS_KEY: "",
      MAGPIE_INSIGHTS_AI_MODEL: "stub-model",
    },
  });
  child.stderr.on("data", (c) => {
    stderr += c;
  });
  const exited = new Promise((r) => child.on("exit", (code) => r(code)));
  let code;
  let threads = "";
  try {
    let token = "";
    const ping = await until("ping", async () => {
      token = fs.readFileSync(tokenFile, "utf8");
      const r = await request(port, "GET", `/?format=ping&token=${token}`);
      return r.status === 200 && r;
    });
    assert.deepEqual(JSON.parse(ping.body), { ok: true });
    assert.equal(ping.headers["access-control-allow-origin"], "null");
    assert.notEqual(token, TOKEN, "the old token was kept");
    if (process.platform !== "win32") assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600);
    const stale = await request(port, "GET", `/?format=ping&token=${TOKEN}`);
    assert.equal(stale.status, 403);
    assert.equal(JSON.parse(stale.body).code, "token_expired");

    // A view asked for while the startup read goes on is answered with the records read so far, and says that the
    // read goes on, so the page shows that and asks again.
    const requestsView = () => request(port, "GET", `/?format=json&view=requests&lang=en&token=${token}`);
    const early = await requestsView();
    assert.equal(early.status, 200, early.body);
    const loading = JSON.parse(early.body);
    assert.equal(loading.view, "requests");
    assert.ok(loading.data, "the view is answered while the startup read goes on");
    assert.deepEqual([loading.ledger?.ready, loading.ledger?.rows], [false, 0]);
    magpie.releaseUsage();

    const view = await until("the synced requests view", async () => {
      const r = await requestsView();
      const state = JSON.parse(r.body);
      const l = state.ledger;
      return r.status === 200 && state.data && l?.ready && l.progress.done >= l.progress.total && state;
    });
    assert.equal(view.ledger.rows, rows.length, stderr);

    const page = await getBytes(port, "/?view=usage&lang=en", { "Accept-Encoding": "gzip, br" });
    assert.equal(page.headers["content-encoding"], "br");
    assert.match(zlib.brotliDecompressSync(page.body).toString(), /^<!doctype html>[\s\S]*<\/html>\n?$/);

    let firstDeltaSeen = false;
    const chat = await request(port, "POST", `/?format=ai-chat&lang=en&token=${token}`, {
      body: { ask: "How many requests today?", am: "stub-model", shareVision: false },
      onData: (text) => {
        if (!firstDeltaSeen && text.includes('event: delta\ndata: {"text":"Hello "}')) {
          firstDeltaSeen = true;
          magpie.release();
        }
      },
    });
    assert.equal(chat.status, 200, chat.body);
    assert.equal(chat.headers["content-type"], "text/event-stream; charset=utf-8");
    assert.ok(firstDeltaSeen, "the first fragment reaches the page while the model is still answering");
    const done = JSON.parse(chat.body.match(/event: done\ndata: ([^\n]+)/)[1]);
    assert.equal(done.thread.running, false);
    assert.equal(done.thread.error, "");
    assert.match(JSON.stringify(done.thread.items), /Hello from the stub\./);
    assert.equal(magpie.chats[0]?.stream, true);
  } finally {
    // The plugin host stops the service by closing its stdin.
    child.stdin.end();
    code = await Promise.race([exited, new Promise((r) => setTimeout(() => r("timeout"), 5000))]);
    if (code === "timeout") child.kill("SIGKILL");
    magpie.close();
    const threadsFile = fs.readdirSync(path.join(tmp, "magpie-insights")).find((n) => /^ai-threads-.*\.json$/.test(n));
    threads = threadsFile ? fs.readFileSync(path.join(tmp, "magpie-insights", threadsFile), "utf8") : "";
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  // Asserted after the cleanup, not in it, so that an earlier failure is the one reported.
  assert.equal(code, 0, `the service exits when its stdin closes\n${stderr}`);
  assert.match(threads, /Hello from the stub\./, "the threads are on disk when the service has exited");
});
