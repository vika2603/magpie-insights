// The service process (src/server/main.ts) stopping as the plugin host stops it: it writes the
// rows synced since its last save before it exits, within a bounded time.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Ledger } from "../src/server/ledger.ts";

const MAIN = fileURLToPath(new URL("../src/server/main.ts", import.meta.url));
/** main.ts exits at most this long after it was asked to, whatever is left to write. */
const EXIT_MS = 3000;

let seq = 0;
const row = (t) => ({
  t: new Date(t).toISOString(),
  route_id: ++seq,
  agent: "claude-code",
  provider: "claude",
  providerAccount: "x@a",
  callerKeyId: "k1",
  model: "m1",
  in: 10,
  out: 5,
  cost: 0.5,
  status: 200,
  ms: 900,
});

/**
 * magpie's usage endpoints over `rows`, newest first; while `hang` is set, requests for rows get no
 * answer.
 */
async function stubMagpie() {
  const state = { rows: [], hang: false, hung: 0 };
  const srv = http.createServer((req, res) => {
    const url = new URL(req.url, "http://stub");
    const json = (body) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === "/v1/magpie/usage/requests") {
      if (state.hang) {
        state.hung++;
        return;
      }
      const limit = Number(url.searchParams.get("limit") || 500);
      const offset = Number(url.searchParams.get("offset") || 0);
      const rows = [...state.rows].sort((a, b) => Date.parse(b.t) - Date.parse(a.t));
      return json({ rows: rows.slice(offset, offset + limit), calls: rows.length, total: rows.length });
    }
    if (url.pathname.startsWith("/v1/magpie/")) return json({ data: [] });
    if (url.pathname === "/v1/models") return json({ data: [] });
    res.writeHead(404).end();
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return {
    state,
    addr: `127.0.0.1:${srv.address().port}`,
    close: () => {
      srv.closeAllConnections();
      srv.close();
    },
  };
}

async function freePort() {
  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const { port } = probe.address();
  await new Promise((r) => probe.close(r));
  return port;
}

function get(port, p) {
  return new Promise((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port, path: p }, (res) => {
        let body = "";
        res.on("data", (c) => {
          body += c;
        });
        res.on("end", () => resolve({ status: res.statusCode, body }));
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

/** The service on a stub magpie, synced, and a row it polled after its startup load saved the copy. */
async function syncedService(t) {
  const magpie = await stubMagpie();
  const now = Date.now();
  magpie.state.rows = Array.from({ length: 12 }, (_, i) => row(now - (i + 2) * 60_000));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "insights-shutdown-"));
  const port = await freePort();
  let stderr = "";
  const child = spawn(process.execPath, [MAIN], {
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
      MAGPIE_INSIGHTS_AI_MODEL: "",
    },
  });
  child.stderr.on("data", (c) => {
    stderr += c;
  });
  const exited = new Promise((r) => child.on("exit", (code) => r({ code, at: Date.now() })));
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    magpie.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const dir = path.join(tmp, "magpie-insights");
  const token = await until("the token", async () => fs.readFileSync(path.join(dir, "token"), "utf8"));
  const view = (more = "") => get(port, `/?format=json&view=analysis&lang=en&token=${token}${more}`);
  await until("the startup load", async () => {
    const st = JSON.parse((await view()).body);
    return st.ledger?.rows === 12 && st.ledger.syncedAt;
  });
  const late = row(Date.now() - 30_000);
  magpie.state.rows.push(late);
  const polled = JSON.parse((await view("&sync=1")).body);
  assert.equal(polled.ledger.rows, 13, stderr);
  /** The saved copy's rows, as the next start restores them. */
  const saved = async () => {
    const name = fs.readdirSync(dir).find((n) => /^requests-[0-9a-f]+$/.test(n));
    const l = new Ledger({ dir: path.join(dir, name), source: "local", page: async () => ({ rows: [] }) });
    assert.ok(await l.restore(), "a copy was saved");
    return l.records();
  };
  return { child, exited, magpie, late, view, saved, stderr: () => stderr };
}

test("on SIGTERM the service writes the rows synced since its last save and exits in bounded time, even with a read of magpie that never returns", {
  timeout: 30000,
}, async (t) => {
  const s = await syncedService(t);
  s.magpie.state.hang = true;
  s.view("&sync=1").catch(() => {});
  await until("a poll that magpie does not answer", async () => s.magpie.state.hung > 0);
  const asked = Date.now();
  s.child.kill("SIGTERM");
  const { code, at } = await s.exited;
  assert.equal(code, 0, s.stderr());
  assert.ok(at - asked < EXIT_MS + 1000, `exited ${at - asked} ms after SIGTERM`);
  const rows = await s.saved();
  assert.equal(rows.length, 13);
  assert.ok(rows.some((r) => r.routeId === s.late.route_id));
});

test("when the plugin host closes its stdin the service writes the rows synced since its last save before it exits", {
  timeout: 30000,
}, async (t) => {
  const s = await syncedService(t);
  const asked = Date.now();
  s.child.stdin.end();
  const { code, at } = await s.exited;
  assert.equal(code, 0, s.stderr());
  assert.ok(at - asked < EXIT_MS + 1000, `exited ${at - asked} ms after stdin closed`);
  const rows = await s.saved();
  assert.ok(rows.some((r) => r.routeId === s.late.route_id));
});
