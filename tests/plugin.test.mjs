import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import zlib from "node:zlib";
import { AiStore, pickDefaultModel, resolveAction, startAgentTurn, trimMessages } from "../src/server/ai/index.ts";
import { build } from "../src/server/build.ts";
import { ConfigStore, maskKey, normalizeUrl } from "../src/server/config.ts";
import { withLang } from "../src/server/lang.ts";
import { Ledger } from "../src/server/ledger.ts";
import { Magpie } from "../src/server/magpie.ts";
import { createOps } from "../src/server/ops.ts";
import { baseCss, renderPage, tokenCss } from "../src/server/page.ts";
import { createServer } from "../src/server/server.ts";
import { allRows, OTHER, pivot, select, series, total, windowOf } from "../src/server/stats.ts";
import {
  buildChartView,
  buildDashboardView,
  executePendingAction,
  executeReadTool,
  planWriteAction,
  summarizeToolResult,
} from "../src/server/tools/index.ts";
import { localDate as dateBy, dayStart, LOCAL_CLOCK } from "../src/server/util.ts";
import {
  buildAccountLookup,
  buildCopyPacket,
  pace,
  parseFilter,
  previousWindow,
  quotaBurn,
} from "../src/server/views/index.ts";
import { t } from "../src/shared/i18n.ts";
import { atNoon, daySeries, requireBuild } from "./fixtures.mjs";

requireBuild();

/** magpie's date `offset` days after `now` by this process's clock, which a ledger keeps until it reads magpie's. */
const localDate = (offset = 0, now = Date.now()) => dateBy(offset, now, LOCAL_CLOCK);

/** Range pages of more than one day, which the ledger reads to find older days that changed. */
const isRangeCheck = (period) => /^(\d{4}-\d{2}-\d{2})\.\.(?!\1)/.test(period);

/** Records received request headers and answers preset JSON by path. */
async function fakeMagpie(routes) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers });
    const path = req.url.replace(/^\/v1\/magpie\//, "");
    const hit = Object.entries(routes).find(([k]) => path.startsWith(k));
    res.writeHead(hit ? 200 : 404, { "Content-Type": "application/json" });
    let payload = { error: { message: "nope" } };
    if (hit) {
      payload = typeof hit[1] === "function" ? hit[1](new URL(req.url, "http://x").searchParams) : hit[1];
    }
    res.end(JSON.stringify(payload));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { addr: `127.0.0.1:${server.address().port}`, seen, close: () => new Promise((r) => server.close(r)) };
}

test("admin requests carry no Origin or Sec-Fetch-* headers, and the key goes only to admin endpoints", async () => {
  const m = await fakeMagpie({ "admin/gateway-keys": { keys: [] }, "usage/requests": { calls: 0 } });
  try {
    const magpie = new Magpie({ key: "k-1", localAddr: m.addr });
    await magpie.gatewayKeys();
    await magpie.page("today");
    const admin = m.seen.find((s) => s.url.includes("admin/"));
    const usage = m.seen.find((s) => s.url.includes("usage/"));
    assert.equal(admin.headers.authorization, "Bearer k-1");
    assert.ok(!Object.keys(admin.headers).some((h) => h === "origin" || h.startsWith("sec-fetch")));
    // A model-restricted key sees only its own requests on the usage endpoint, so local usage reads send no key.
    assert.equal(usage.headers.authorization, undefined);
  } finally {
    await m.close();
  }
});

test("reading magpie on another machine sends the key to every endpoint", async () => {
  const m = await fakeMagpie({ "usage/requests": { calls: 0 } });
  try {
    const magpie = new Magpie({ url: `http://${m.addr}/`, key: "k-2" });
    await magpie.page("today");
    assert.equal(m.seen[0].headers.authorization, "Bearer k-2");
  } finally {
    await m.close();
  }
});

test("an expired cache entry returns the old value first and is replaced once the background fetch finishes", async () => {
  let n = 0;
  const m = await fakeMagpie({ "usage/requests": () => ({ calls: ++n }) });
  try {
    const magpie = new Magpie({ localAddr: m.addr });
    assert.equal((await magpie.get("usage/requests?a", { ttlMs: 0 })).calls, 1);
    assert.equal((await magpie.get("usage/requests?a", { ttlMs: 0 })).calls, 1);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal((await magpie.get("usage/requests?a", { ttlMs: 60000 })).calls, 2);
  } finally {
    await m.close();
  }
});

const HOUR = 3600000;
/**
 * A timestamp within today and not later than now: one hour ago by default, but not before midnight when run just after
 * midnight, so cases filtered by "today" do not depend on when they run.
 */
const recentToday = (ago = HOUR) => {
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  return Math.max(Date.now() - ago, midnight.getTime());
};
const at = (day, hh = 12, mm = 0) =>
  new Date(`${day}T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:00`).getTime();
let seq = 0;
/** One row from the requests endpoint. */
const req = (t, o = {}) => ({
  t: new Date(t).toISOString(),
  route_id: `r${++seq}`,
  agent: "claude-code",
  agentName: "Claude Code",
  provider: "claude",
  providerName: "Claude",
  providerAccount: "x@a",
  access: "subscription",
  callerKeyId: "k1",
  callerKeyName: "K1",
  model: "m1",
  in: 10,
  out: 5,
  cache_read: 80,
  cache_write: 10,
  cost: 1,
  status: 200,
  ms: 2000,
  ttft_ms: 500,
  ...o,
});

/** A ledger that has finished loading. */
function ledgerOf(rows) {
  const l = new Ledger({ page: async () => ({ rows: [] }) });
  l.merge(rows);
  l.ready = true;
  l.oldest = localDate(-91);
  return l;
}

const stubMagpie = (more = {}) => ({
  hasAdmin: false,
  requests: async () => ({ calls: 0, total: 0, rows: [] }),
  quotas: async () => ({ data: [] }),
  clear() {},
  ...more,
});

/** The data in <script id="state"> of the initial page HTML. */
const stateOf = (html) => JSON.parse(html.match(/<script id="state" type="application\/json">([\s\S]*?)<\/script>/)[1]);

/**
 * Starts the server on a free port. createServer accepts only a Host aimed at its own port, so a port is reserved
 * first to learn its number and then used to create the server.
 * Returns request(method, path, { headers, body }) and close().
 */
async function listenServer(opts) {
  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const { port } = probe.address();
  await new Promise((r) => probe.close(r));
  const srv = createServer({ port, source: "test", ...opts });
  await new Promise((r) => srv.listen(port, "127.0.0.1", r));
  const request = (method, p, { headers = {}, body = null } = {}) =>
    new Promise((resolve, reject) => {
      let payload = null;
      if (body !== null) payload = typeof body === "string" ? body : JSON.stringify(body);
      const h =
        payload === null
          ? headers
          : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload), ...headers };
      const r = http.request({ host: "127.0.0.1", port, path: p, method, headers: h }, (res) => {
        let out = "";
        res.on("data", (c) => {
          out += c;
        });
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: out }));
      });
      r.on("error", reject);
      r.end(payload ?? undefined);
    });
  return { port, request, close: () => new Promise((r) => srv.close(r)) };
}

test("ledger merges by record id: a request rewritten by magpie is updated in place, not counted twice", () => {
  const l = ledgerOf([]);
  const t = recentToday();
  const a = req(t, { route_id: 4242, out: 0, cost: 0 });
  assert.equal(l.merge([a, req(t + 1000)]), 2);
  const v = l.version;
  assert.equal(l.merge([a]), 0);
  assert.equal(l.version, v);
  assert.equal(l.merge([{ ...a, out: 300, cost: 2 }]), 1);
  assert.equal(l.records().length, 2);
  assert.equal(l.records()[0].cost, 2);
});

test("startup reads day by day back from today within the retention days, paging through each day", async () => {
  const now = at("2026-12-03");
  const asked = [];
  const page = async (period, offset) => {
    if (!isRangeCheck(period)) asked.push(`${period}@${offset}`);
    if (period === "all") return { series: [{ time: "2026-11-01" }], rows: [] };
    if (period === "2026-12-03..2026-12-03" && offset === 0)
      return { rows: Array.from({ length: 500 }, (_, i) => req(at("2026-12-03", 9) + i * 1000)) };
    if (period === "2026-12-03..2026-12-03") return { rows: [req(at("2026-12-03", 8))] };
    return { rows: [] };
  };
  const l = new Ledger({ page, now: () => now, keepDays: 3 });
  await l.initial();
  assert.deepEqual(asked, [
    "all@0",
    "2026-12-03..2026-12-03@0",
    "2026-12-03..2026-12-03@500",
    "2026-12-02..2026-12-02@0",
    "2026-12-01..2026-12-01@0",
  ]);
  assert.deepEqual([l.ready, l.status().rows, l.oldest], [true, 501, "2026-12-01"]);
});

test("refetching a whole day drops records magpie no longer has for that day; records past retention are dropped by the periodic sweep", async () => {
  let now = at("2026-12-03", 20);
  const keep = req(at("2026-12-03", 9));
  const gone = req(at("2026-12-03", 10));
  const old = req(at("2026-12-01", 10));
  const day = { "2026-12-03": [keep, gone], "2026-12-02": [], "2026-12-01": [old] };
  const l = new Ledger({
    page: async (period) =>
      period === "all"
        ? { series: [{ time: "2026-12-01" }] }
        : { rows: day[period.slice(0, 10)] || [], series: daySeries(period.slice(0, 10)) },
    now: () => now,
    keepDays: 3,
  });
  await l.initial();
  assert.equal(l.status().rows, 3);
  day["2026-12-03"] = [keep];
  await l.refetchDay("2026-12-03");
  assert.deepEqual(
    l.records().map((r) => r.t),
    [Date.parse(old.t), Date.parse(keep.t)],
  );
  now = at("2026-12-04", 9);
  await l.sweep();
  assert.deepEqual([l.records().length, l.oldest], [1, "2026-12-02"]);
});

test("AI threads are written in the background and atomically, once for the saves asked for during a write, and not when unchanged", async () => {
  const fsp = (await import("node:fs/promises")).default;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-store-"));
  const file = path.join(dir, "threads.json");
  const writes = [];
  let duringFirst = () => {};
  const writeFile = fsp.writeFile;
  fsp.writeFile = (p, ...rest) => {
    if (String(p).startsWith(file) && writes.push(p) === 1) duringFirst();
    return writeFile.call(fsp, p, ...rest);
  };
  try {
    const store = new AiStore(20, file);
    const th = store.create({ model: "m" });
    th.items.push({ role: "user", text: "first", at: "" });
    duringFirst = () => {
      th.items.push({ role: "user", text: "second", at: "" });
      store.save(true);
      store.save(true);
    };
    store.save(true);
    assert.equal(fs.existsSync(file), false, "save returns before the file is written");
    await store.flush();
    assert.equal(writes.length, 2);
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.deepEqual(
      saved.threads[0].items.map((x) => x.text),
      ["first", "second"],
    );
    assert.deepEqual(fs.readdirSync(dir), ["threads.json"]);
    await store.flush();
    const again = new AiStore(20, file);
    await again.flush();
    assert.equal(writes.length, 2, "unchanged threads are not written again");
    assert.equal(again.list().length, 1);
  } finally {
    fsp.writeFile = writeFile;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// During a restart the plugin host starts the new service while the old one still runs, so the new
// service loads the threads file before the old one writes it for the last time. Two stores of one
// file stand for the two services.
test("a service that changed no thread leaves the threads file as another service last wrote it when it stops", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-store-restart-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "threads.json");

  // No file yet: the old service's first thread is still unsaved when the new service starts.
  const old = new AiStore(20, file);
  let next = new AiStore(20, file);
  const th = old.create({ model: "m" });
  th.items.push({ role: "user", text: "the question", at: "" });
  th.running = true;
  old.save(true);
  await old.flush();
  await next.flush();
  assert.match(fs.readFileSync(file, "utf8"), /the question/);

  // The thread was saved while its turn ran: the new service shows it as interrupted, and the old one finishes it.
  next = new AiStore(20, file);
  th.items.push({ role: "assistant", text: "the answer", at: "" });
  th.running = false;
  old.save(true);
  await old.flush();
  const written = fs.readFileSync(file, "utf8");
  await next.flush();
  assert.equal(fs.readFileSync(file, "utf8"), written);
});

test("a service stopped during a reply writes what the turn added since its last save, and one that only loaded the file writes nothing", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-store-running-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "threads.json");
  const store = new AiStore(20, file);
  const th = store.create({ model: "m" });
  th.items.push({ role: "user", text: "the question", at: "" });
  th.running = true;
  store.save(true);
  await store.flush();
  // A turn adds the results of its steps without asking for a save.
  th.items.push({ role: "tool", name: "query_usage", label: "Usage", summary: "the tool result" });
  th.items.push({ role: "assistant", text: "the first step's answer", at: "" });
  await store.flush();
  const saved = fs.readFileSync(file, "utf8");
  assert.match(saved, /the tool result/);
  assert.match(saved, /the first step's answer/);

  // Loaded, the thread is interrupted, not running: the store has nothing of its own to write.
  const loaded = new AiStore(20, file);
  const newer = JSON.stringify({ version: 1, threads: [] });
  fs.writeFileSync(file, newer);
  await loaded.flush();
  assert.equal(fs.readFileSync(file, "utf8"), newer);
});

test("a store that writes its threads keeps those another service wrote that it never held, and leaves out those it deleted", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-store-merge-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "threads.json");
  const saved = { id: "0000000a", title: "Deleted", updatedAt: 1, items: [{ role: "user", text: "deleted", at: "" }] };
  fs.writeFileSync(file, JSON.stringify({ version: 1, threads: [saved] }));
  const next = new AiStore(20, file);
  const old = new AiStore(20, file);
  const late = old.create({ model: "m" });
  late.items.push({ role: "user", text: "asked in the old service", at: "" });
  old.save(true);
  await old.flush();

  assert.equal(next.remove(saved.id), true);
  const own = next.create({ model: "m" });
  own.items.push({ role: "user", text: "asked in the new service", at: "" });
  next.save(true);
  await next.flush();
  const threads = JSON.parse(fs.readFileSync(file, "utf8")).threads;
  assert.deepEqual(threads.map((x) => x.items[0].text).sort(), [
    "asked in the new service",
    "asked in the old service",
  ]);
});

test("AI threads saved with actions from before steps load their CLI commands as steps, which run in order once confirmed", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-store-actions-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, "runs");
  const bin = path.join(dir, "fake-magpie");
  fs.writeFileSync(bin, `#!/bin/sh\necho "$*" >> '${log}'\n`, { mode: 0o755 });
  const file = path.join(dir, "threads.json");
  const action = (actionId, commands) => ({
    actionId,
    tool: "set_key_limit",
    title: actionId,
    reason: "",
    commandPreview: "",
    status: "pending",
    output: "",
    ...commands,
  });
  const concurrency = ["gateway-key", "concurrency", "k1", "4"];
  const thread = {
    id: "0a1b2c3d",
    title: "Saved actions",
    items: ["one", "two"].map((actionId) => ({ role: "action", actionId, status: "pending" })),
    actions: [
      action("one", { cliArgs: ["gateway-key", "limit", "k1", "off"] }),
      action("two", { cliArgs: concurrency, cliCommands: [concurrency, ["gateway-key", "sessions", "k1", "2"]] }),
    ],
  };
  fs.writeFileSync(file, JSON.stringify({ version: 1, threads: [thread] }));
  const store = new AiStore(20, file);
  for (const actionId of ["one", "two"]) {
    const { item } = await resolveAction({
      magpie: stubMagpie(),
      store,
      threadId: thread.id,
      actionId,
      approve: true,
      bin,
    });
    assert.equal(item.status, "done", item.output);
  }
  assert.deepEqual(fs.readFileSync(log, "utf8").trim().split("\n"), [
    "gateway-key limit k1 off",
    "gateway-key concurrency k1 4",
    "gateway-key sessions k1 2",
  ]);
  assert.deepEqual(
    [...store.get(thread.id).actions.values()].map((a) => a.status),
    ["done", "done"],
  );
});

test("after a failed startup read (magpie not up yet), the next scheduled read starts over", async () => {
  let up = false;
  // Startup reads today and yesterday; both pages carry the same record, which merges into one row.
  const row = req(Date.now() - 1000);
  const l = new Ledger({
    page: async (period) => {
      if (!up) throw new Error("ECONNREFUSED");
      return period === "all" ? { series: [] } : { rows: [row] };
    },
  });
  await l.initial();
  assert.deepEqual([l.ready, l.error], [false, "ECONNREFUSED"]);
  up = true;
  await l.poll();
  assert.deepEqual([l.ready, l.error, l.status().rows], [true, "", 1]);
});

test("copy: after a restart, loads the saved records and reads only from the day before the save to today; a different source is not loaded", async () => {
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const dir = await fs.mkdtemp(`${os.tmpdir()}/ledger-test-`);
  try {
    const store = `${dir}/requests`;
    let now = at("2026-12-03", 20);
    const old = req(at("2026-11-30", 9), { err: "bad sk-abcdefghijk", status: 502, rejected: false });
    const first = new Ledger({
      dir: store,
      source: "local",
      now: () => now,
      keepDays: 10,
      page: async (period) =>
        period === "all"
          ? { series: [{ time: "2026-11-30" }] }
          : { rows: period.startsWith("2026-11-30") ? [old] : [] },
    });
    await first.initial();
    now = at("2026-12-05", 9);
    const asked = [];
    const fresh = req(at("2026-12-05", 8));
    const second = new Ledger({
      dir: store,
      source: "local",
      now: () => now,
      keepDays: 10,
      page: async (period) => {
        if (!isRangeCheck(period)) asked.push(period);
        return { rows: period.startsWith("2026-12-05") ? [fresh] : [] };
      },
    });
    await second.initial();
    // The copy begins after the limit, so magpie's first day is read too.
    assert.deepEqual(asked, [
      "all",
      "2026-12-05..2026-12-05",
      "2026-12-04..2026-12-04",
      "2026-12-03..2026-12-03",
      "2026-12-02..2026-12-02",
    ]);
    const [a, b] = second.records();
    assert.deepEqual(
      [a.t, a.err, a.status, a.priced, a.rejected, a.day, second.oldest],
      [Date.parse(old.t), "bad sk-***", 502, true, false, "2026-11-30", "2026-11-30"],
    );
    assert.equal(b.t, Date.parse(fresh.t));
    const other = new Ledger({
      dir: store,
      source: "http://other",
      now: () => now,
      keepDays: 10,
      page: async () => ({ series: [], rows: [] }),
    });
    await other.initial();
    assert.equal(other.status().rows, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("totals: local rejections stay out of usage, cancellations and failures count separately, and latency counts only successes", () => {
  const t = Date.now();
  const rows = allRows(
    ledgerOf([
      req(t, { cost: 2, ms: 3000, ttft_ms: 1000, out: 100 }),
      req(t + 1, { status: 502, err: "bad gateway", cost: 0, ms: 9000 }),
      req(t + 2, { status: 499, err_type: "agent_canceled", err: "the agent canceled the request", cost: 0.5 }),
      req(t + 3, { provider: "", status: 429, rejected: true, cost: 0 }),
    ]).rows,
  );
  const s = total(rows);
  assert.deepEqual([s.calls, s.errors, s.canceled, s.rejected, s.cost], [3, 1, 1, 1, 2.5]);
  assert.equal(s.avgMs, 3000);
  assert.equal(s.tps, 50);
  assert.equal(s.hitRate, 80 / 100);
});

test("windows are half-open, and filters compare dimension values", () => {
  const l = ledgerOf([
    req(at("2026-12-02", 23, 59)),
    req(at("2026-12-03", 0)),
    req(at("2026-12-03", 1), { model: "m2" }),
  ]);
  const win = windowOf({ range: "custom", from: "2026-12-03", to: "2026-12-03" }, LOCAL_CLOCK, at("2026-12-05"));
  assert.equal(select(l.rows, win).idx.length, 2);
  assert.equal(select(l.rows, win, { model: "m2" }).idx.length, 1);
  assert.equal(select(l.rows, win, { account: "claude/x@a", model: "m1" }).idx.length, 1);
});

test("hourly series include hours without requests", () => {
  const l = ledgerOf([req(at("2026-12-03", 1, 30)), req(at("2026-12-03", 4, 10), { callerKeyId: "k2" })]);
  const s = series(allRows(l.rows), { start: at("2026-12-03", 0), end: at("2026-12-03", 6) }, ["callerKey"]);
  assert.equal(s.bucket, "hour");
  assert.deepEqual(
    s.buckets.map((b) => b.calls),
    [0, 1, 0, 0, 1, 0],
  );
  assert.deepEqual(Object.keys(s.buckets[4].callerKey), ["k2"]);
});

test("pivot: overflow rows and columns merge into Other with ratios recomputed from the merged accumulator; time columns sort by time and are not truncated", () => {
  const t = recentToday();
  const rows = allRows(
    ledgerOf([
      req(t, { model: "a", cost: 5, in: 0, cache_read: 100, cache_write: 0 }),
      req(t + 1, { model: "b", cost: 3, in: 100, cache_read: 0, cache_write: 0 }),
      req(t + 2, { model: "c", cost: 1, in: 100, cache_read: 100, cache_write: 0, callerKeyId: "k2" }),
    ]).rows,
  );
  const p = pivot(rows, "model", "callerKey", { maxRows: 1, maxCols: 1 });
  assert.deepEqual(
    p.rows.map((r) => r.id),
    ["a", OTHER],
  );
  assert.equal(p.rows[1].stat.hitRate, 100 / 300);
  assert.deepEqual(
    p.columns.map((c) => c.id),
    ["k1", OTHER],
  );
  assert.equal(p.rows[1].cells[OTHER].cost, 1);
  const byDay = pivot(
    allRows(ledgerOf([req(at("2026-12-03")), req(at("2026-12-01")), req(at("2026-12-02"))]).rows),
    "model",
    "day",
    { maxCols: 1 },
  );
  assert.deepEqual(
    byDay.columns.map((c) => c.id),
    ["2026-12-01", "2026-12-02", "2026-12-03"],
  );
});

test("previous window: today compares with the same time yesterday, 7d with the previous 7 days, custom with the preceding span of equal length", () => {
  const now = new Date().setHours(13, 20, 0, 0);
  const prev = (ui) => previousWindow(ui, windowOf(ui, LOCAL_CLOCK, now), LOCAL_CLOCK, now);
  const today = prev({ range: "today" });
  assert.deepEqual([today.end, today.label], [now - 24 * HOUR, t("Same time yesterday")]);
  assert.equal(prev({ range: "7d" }).end, windowOf({ range: "7d" }, LOCAL_CLOCK, now).start);
  const custom = prev({ range: "custom", from: "2026-11-10", to: "2026-11-12" });
  assert.deepEqual([custom.start, custom.label], [at("2026-11-07", 0), t("Previous {n}d", { n: 3 })]);
  assert.equal(prev({ range: "all" }), null);
});

test("an unfinished background ledger fetch does not block the page; the normal view uses the records already loaded", async () => {
  const l = new Ledger({ page: async () => ({ rows: [] }) });
  const s = await build(stubMagpie(), l, "usage", new URLSearchParams());
  assert.ok(s.data?.kpi);
  assert.equal(s.ledger.ready, false);
});

test("Usage counts requests from the ledger under any filter: a try handed on to a later try is a try, not a request or a failure", async () => {
  const t = recentToday();
  const l = ledgerOf([
    req(t, { status: 429, err: "limited", handed_on: true, effort: "high", in: 0, out: 0, cost: 0 }),
    req(t + 1, { tries: 2, effort: "high" }),
    req(t + 2, { status: 502, err: "bad", effort: "high" }),
    req(t + 3, { model: "m2" }),
  ]);
  const magpie = stubMagpie({ requests: async () => assert.fail("request counts come from the ledger") });
  const { kpi } = (await build(magpie, l, "usage", new URLSearchParams("period=7d&effort=high"))).data;
  assert.deepEqual(
    [kpi.calls, kpi.tries, kpi.handedOn, kpi.errors, kpi.retried, kpi.failureRate],
    [2, 3, 1, 1, 1, 1 / 2],
  );
  assert.deepEqual([kpi.canceled, kpi.retriedOk, kpi.unpriced], [0, 1, 0]);
});

test("analysis: selecting the Other row shows only values not listed separately", async () => {
  const t = recentToday();
  const rows = Array.from({ length: 45 }, (_, i) =>
    req(t + i, { model: `m${String(i).padStart(2, "0")}`, cost: 100 - i }),
  );
  const s = await build(
    stubMagpie(),
    ledgerOf(rows),
    "analysis",
    new URLSearchParams(`period=7d&rows=model&cols=none&cell=${encodeURIComponent(OTHER)}`),
  );
  assert.equal(s.data.colDim, "");
  assert.equal(s.data.rows.length, 41);
  assert.deepEqual([s.data.cell.calls, s.data.cell.cost], [5, 56 + 57 + 58 + 59 + 60]);
});

test("failures and retries: one message of a cause across keys regardless of numbers, and client cancellations under their own cause", async (ctx) => {
  atNoon(ctx);
  const at = recentToday();
  const l = ledgerOf([
    req(at, { status: 429, err: "limit, resets in 3h (sk-zyxwvutsrqp)", callerKeyId: "k1" }),
    req(at + 1000, {
      status: 429,
      err: "limit, resets in 2h (sk-abcdefghijk)",
      callerKeyId: "k2",
      callerKeyName: "K2",
    }),
    req(at + 2000, { status: 404, err: "unknown model", provider: "", rejected: true, callerKeyId: "k2" }),
    req(at + 3000, { status: 499, err_type: "agent_canceled", err: "the agent canceled the request", callerKeyId: "" }),
    req(at + 4000),
  ]);
  const magpie = stubMagpie();
  const d = (await build(magpie, l, "anomalies", new URLSearchParams("period=7d"))).data;
  const h = d.health;
  assert.deepEqual([h.failed, h.blocked, h.canceled, h.failureRate], [2, 1, 1, 2 / 4]);
  // The unknown model, blocked within the last hour, needs the reader, so its cause comes first.
  assert.deepEqual(
    d.causes.map((g) => [g.cause, g.failed + g.blocked + g.canceled, g.openItems]),
    [
      ["clientSetup", 1, 1],
      ["limitHit", 2, 0],
      ["canceled", 1, 0],
    ],
  );
  const g = d.causes[1];
  assert.deepEqual(
    [g.messages.length, g.messages[0].message, g.messages[0].count, g.keys.n, g.accounts.top[0].id],
    [1, "limit, resets in 2h (sk-***)", 2, 2, "claude/x@a"],
  );
  assert.equal(
    g.series.reduce((a, b) => a + b, 0),
    2,
  );
  const one = (
    await build(
      magpie,
      l,
      "anomalies",
      new URLSearchParams(`period=7d&msg=${encodeURIComponent(g.messages[0].id)}&records=1`),
    )
  ).data;
  assert.equal(one.shownTotal, 2);
  assert.equal(d.causes.find((x) => x.cause === "canceled").keys.top[0].id, "none");
});

test("accounts view filtered by key lists only the accounts that key used, with its own share of the cost on each", async () => {
  const t = recentToday();
  const l = ledgerOf([
    req(t, { providerAccount: "x@a", callerKeyId: "k1", cost: 3 }),
    req(t + 1, { providerAccount: "x@a", callerKeyId: "k2", callerKeyName: "K2", cost: 7 }),
    req(t + 2, { providerAccount: "y@a", callerKeyId: "k2", callerKeyName: "K2", cost: 5 }),
  ]);
  const d = (await build(stubMagpie(), l, "accounts", new URLSearchParams("period=7d&callerKey=k1"))).data;
  assert.deepEqual(
    d.accounts.map((a) => [a.account, a.cost]),
    [["x@a", 3]],
  );
  assert.deepEqual(
    d.accounts[0].byKey.map((k) => [k.id, k.share]),
    [
      ["k2", 0.7],
      ["k1", 0.3],
    ],
  );
});

test("quota window warns when little remains or usage clearly outpaces elapsed time", () => {
  const now = Date.parse("2026-12-03T12:00:00+08:00");
  const w = (used, since, reset) => ({ name: "7 days", used, resetsAt: reset, holds: { since } });
  assert.equal(pace(w(90, "2026-12-01T00:00:00+08:00", "2026-12-08T00:00:00+08:00"), now).status, "danger");
  assert.equal(pace(w(60, "2026-12-03T00:00:00+08:00", "2026-12-10T00:00:00+08:00"), now).status, "warn");
  assert.equal(pace(w(20, "2026-12-01T00:00:00+08:00", "2026-12-08T00:00:00+08:00"), now).status, "ok");
});

test("time ranges: date ranges, ranges with times, and the last N hours", () => {
  const q = (s, now) => parseFilter(new URLSearchParams(s), LOCAL_CLOCK, now).ui;
  const y = localDate(-1);
  assert.deepEqual(q("period=yesterday&callerKey=a"), { range: "yesterday", from: y, to: y, callerKey: "a" });
  assert.deepEqual(q("period=24h"), { range: "24h" });
  assert.deepEqual(q("period=hours&hours=6"), { range: "hours", hours: 6 });
  assert.equal(q("period=hours&hours=0").range, "today");
  const d = localDate(-40);
  assert.deepEqual(q(`period=day&day=${d}`), { range: "custom", from: d, to: d, fromAt: "", toAt: "" });
  assert.deepEqual(q(`period=custom&from=${localDate(-9)}&to=${localDate(-2)}&fromAt=09:00&toAt=18:30`), {
    range: "custom",
    from: localDate(-9),
    to: localDate(-2),
    fromAt: "09:00",
    toAt: "18:30",
  });
  assert.equal(q(`period=custom&from=${localDate(-2)}&to=${localDate(-9)}`).range, "today");
  assert.equal(q(`period=custom&from=${localDate(-2)}&to=${localDate(-2)}&fromAt=12:00&toAt=11:00`).range, "today");
  assert.equal(q(`period=custom&from=${localDate(0)}&to=${localDate(1)}`).range, "today");
  assert.deepEqual(q("period=all"), { range: "all" });
  assert.deepEqual(q("period=bogus"), { range: "today" });
});

test("tonight starts at the latest 18:00; before 18:00 it starts at 18:00 yesterday and splits at midnight", () => {
  const at = (h, m = 0) => new Date().setHours(h, m, 0, 0);
  const evening = parseFilter(new URLSearchParams("period=tonight"), LOCAL_CLOCK, at(21, 5)).ui;
  assert.equal(evening.start, at(18));
  assert.equal(evening.split, undefined);
  const night = parseFilter(new URLSearchParams("period=tonight"), LOCAL_CLOCK, at(2, 30)).ui;
  assert.equal(localDate(0, night.start), localDate(-1, at(2, 30)));
  assert.equal(new Date(night.start).getHours(), 18);
  assert.equal(night.split, at(0));
});

test("a </script> in page data does not end the script early", () => {
  const html = renderPage({ view: "usage", error: "</script><script>alert(1)</script>" });
  const state = html.match(/<script id="state" type="application\/json">([\s\S]*?)<\/script>/)[1];
  assert.equal(JSON.parse(state).error, "</script><script>alert(1)</script>");
});

test("a </style> in base styles does not end the style block, and placeholder text in data is not replaced", () => {
  const css = baseCss(Buffer.from(":where(html){color:red}</style><script>alert(1)</script>").toString("base64"));
  const html = renderPage({ view: "usage", error: "/*SCRIPT*/" }, css);
  const style = html.match(/<style data-magpie="base">([\s\S]*?)<\/style>/)[1];
  assert.ok(style.startsWith(":where(html){color:red}"));
  assert.ok(!style.includes("<"));
  const state = html.match(/<script id="state" type="application\/json">([\s\S]*?)<\/script>/)[1];
  assert.equal(JSON.parse(state).error, "/*SCRIPT*/");
});

test("answers only requests addressed to the local host", async () => {
  const server = createServer({ magpie: stubMagpie(), ledger: ledgerOf([]), port: 1, source: "test" });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const { port } = server.address();
    const res = await new Promise((resolve) =>
      http.get({ host: "127.0.0.1", port, path: "/", headers: { Host: "evil.example" } }, resolve),
    );
    assert.equal(res.statusCode, 421);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("accepts cross-origin requests only from the sandboxed page and the service itself; other sites are refused and get no page", async () => {
  const { request, port, close } = await listenServer({ magpie: stubMagpie(), ledger: ledgerOf([]) });
  try {
    const foreign = await request("GET", "/", { headers: { Origin: "https://evil.example" } });
    assert.equal(foreign.status, 403);
    assert.ok(!foreign.body.includes('"token"'));
    assert.equal(foreign.headers["access-control-allow-origin"], undefined);
    const preflight = await request("OPTIONS", "/?format=json", { headers: { Origin: "https://evil.example" } });
    assert.equal(preflight.status, 403);

    const sandboxed = await request("OPTIONS", "/?format=json", { headers: { Origin: "null" } });
    assert.equal(sandboxed.status, 204);
    assert.equal(sandboxed.headers["access-control-allow-origin"], "null");
    const own = await request("GET", "/", { headers: { Origin: `http://127.0.0.1:${port}` } });
    assert.equal(own.status, 200);
  } finally {
    await close();
  }
});

test("recent failures in single-key detail keep their real kind instead of the array index", async (ctx) => {
  atNoon(ctx);
  const t = recentToday();
  const l = ledgerOf([
    req(t, { callerKeyId: "k1", status: 502, err: "upstream down" }),
    req(t + 1000, { callerKeyId: "k1", provider: "", status: 404, rejected: true, err: "unknown model" }),
    req(t + 2000, {
      callerKeyId: "k1",
      status: 499,
      err_type: "agent_canceled",
      err: "the agent canceled the request",
    }),
  ]);
  const d = (await build(stubMagpie(), l, "usage", new URLSearchParams("period=7d&callerKey=k1"))).data;
  assert.deepEqual(
    d.key.failed.map((e) => e.kind),
    ["canceled", "rejected", "error"],
  );
});

test("Usage compares each key's cost with the previous period", async () => {
  const now = Date.now();
  const l = ledgerOf([
    req(now - 36 * HOUR, { callerKeyId: "k1", cost: 4 }),
    req(now - 30 * 60000, { callerKeyId: "k1", cost: 10, status: 502, err: "err" }),
  ]);
  const d = (await build(stubMagpie(), l, "usage", new URLSearchParams("period=24h"))).data;
  assert.equal(d.keys[0].cost, 10);
  assert.equal(d.keys[0].prevCost, 4);
});

test("the share of the system prompt and tools is given only where most of what was sent came with its parts", async (ctx) => {
  atNoon(ctx);
  const t = recentToday();
  const share = async (rest) => {
    const parted = req(t, { up_bytes: 1000, up_parts: { system: 200, tools: 300 } });
    const l = ledgerOf([parted, req(t + 1000, { up_bytes: rest })]);
    return (await build(stubMagpie(), l, "usage", new URLSearchParams("period=7d"))).data.kpi.overheadShare;
  };
  assert.deepEqual([await share(0), await share(900), await share(9000)], [0.5, 0.5, null]);
});

test("records and sessions: ranks session aggregates and supports sorting by cost/cache write and search", async (ctx) => {
  atNoon(ctx);
  const t = recentToday();
  const l = ledgerOf([
    req(t, {
      session: "sess-aaa-111",
      model: "m1",
      cost: 2,
      in: 100,
      cache_read: 900,
      cache_write: 50,
      stop: "tool_use",
      up_bytes: 1000,
      up_parts: { system: 200, tools: 300 },
    }),
    req(t + 1000, {
      session: "sess-aaa-111",
      model: "m2",
      cost: 5,
      in: 200,
      cache_read: 1800,
      cache_write: 500,
      stop: "end_turn",
    }),
    req(t + 2000, { session: "sess-bbb-222", model: "m1", cost: 1 }),
    req(t + 3000, { session: "", model: "m3", cost: 9, cache_write: 2000 }),
  ]);
  const s = (await build(stubMagpie(), l, "requests", new URLSearchParams("period=7d&mode=sessions&sort=cost"))).data;
  assert.equal(s.mode, "sessions");
  assert.equal(s.sessionCount, 2);
  assert.equal(s.noSessionCalls, 1);
  assert.deepEqual(
    s.sessions.map((x) => [x.id, x.calls, x.cost, x.maxContext]),
    [
      ["sess-aaa-111", 2, 7, 2500],
      ["sess-bbb-222", 1, 1, 100],
    ],
  );
  const r = (await build(stubMagpie(), l, "requests", new URLSearchParams("period=7d&mode=records&sort=cw"))).data;
  assert.equal(r.records[0].cw, 2000);
  const filtered = (await build(stubMagpie(), l, "requests", new URLSearchParams("period=7d&session=sess-aaa-111")))
    .data;
  assert.equal(filtered.mode, "records");
  assert.equal(filtered.records.length, 2);
  assert.equal(filtered.records[1].overhead, 0.5);
});

test("quota burn history: fast burn before reset gives an exhaustion forecast; slow burn raises no false alarm", () => {
  const now = Date.parse("2026-12-03T12:00:00+08:00");
  const reset = "2026-12-04T12:00:00+08:00";
  const fast = quotaBurn(
    [
      { at: "2026-12-03T10:00:00+08:00", left: 50, resetsAt: reset },
      { at: "2026-12-03T10:30:00+08:00", left: 42, resetsAt: reset },
      { at: "2026-12-03T11:00:00+08:00", left: 35, resetsAt: reset },
      { at: "2026-12-03T11:30:00+08:00", left: 27, resetsAt: reset },
      { at: "2026-12-03T12:00:00+08:00", left: 20, resetsAt: reset },
    ],
    reset,
    now,
    LOCAL_CLOCK,
  );
  assert.ok(fast.etaAt);
  assert.deepEqual(fast.curve, [50, 58, 65, 73, 80]);
  const slow = quotaBurn(
    [
      { at: "2026-12-03T10:00:00+08:00", left: 90, resetsAt: reset },
      { at: "2026-12-03T12:00:00+08:00", left: 88, resetsAt: reset },
    ],
    reset,
    now,
    LOCAL_CLOCK,
  );
  assert.equal(slow.etaAt, null);
});

test("accounts view marks disabled/removed state, errors in the last hour and the burn curve", async () => {
  const now = Date.now();
  const reset = new Date(now + 24 * HOUR).toISOString();
  const l = ledgerOf([
    req(now - 30 * 60000, { provider: "claude", providerAccount: "live@x", cost: 5, status: 502, err: "auth fail" }),
    req(now - 20 * 60000, { provider: "claude", providerAccount: "live@x", cost: 0, status: 502, err: "auth fail" }),
    req(now - 10 * 60000, { provider: "claude", providerAccount: "live@x", cost: 0, status: 502, err: "auth fail" }),
    req(now - 40 * 60000, { provider: "claude", providerAccount: "gone@x", cost: 2 }),
  ]);
  const magpie = stubMagpie({
    quotas: async () => ({
      data: [{ provider: "claude", user: "live@x", windows: [{ name: "7 days", used: 70, resetsAt: reset }] }],
    }),
    accounts: async () => ({ data: [{ provider: "claude", user: "live@x", on: true, label: "Main account" }] }),
    quotasHistory: async () => ({
      data: [
        {
          provider: "claude",
          user: "live@x",
          lines: [
            {
              name: "7 days",
              points: [60, 52, 45, 37, 30].map((left, i) => ({
                at: new Date(now - 4 * HOUR + i * HOUR).toISOString(),
                left,
                resetsAt: reset,
              })),
            },
          ],
        },
      ],
    }),
  });
  const d = (await build(magpie, l, "accounts", new URLSearchParams("period=7d"))).data;
  const live = d.accounts.find((a) => a.account === "live@x");
  const gone = d.accounts.find((a) => a.account === "gone@x");
  assert.equal(live.state, "active");
  assert.equal(live.alias, "Main account");
  assert.equal(live.recentErrors, 3);
  assert.deepEqual(live.quota.curve, [40, 48, 55, 63, 70]);
  assert.ok(live.quota.etaAt);
  assert.equal(gone.state, "removed");
});

test("a cached view lasts until rows change in its window, its previous period or what a window ending now reaches", async (t) => {
  // Ten minutes into the day: today's rows are in the hour yesterday ends at, and twenty seconds on is
  // still the same day.
  t.mock.timers.enable({ apis: ["Date"], now: new Date().setHours(0, 10, 0, 0) });
  const today = dayStart(localDate(0), LOCAL_CLOCK);
  const recent = (ago) => Math.max(Date.now() - ago, today);
  const l = ledgerOf([req(today - 30 * HOUR), req(today - 6 * HOUR), req(recent(60000))]);
  const ops = createOps({
    magpie: stubMagpie(),
    ledger: l,
    source: "",
    aiModel: "",
    magpieBin: "",
    aiStore: new AiStore(20),
    configStore: null,
    onUrlChanged: null,
  });
  const state = async (qs) => (await ops.table.view({ q: new URLSearchParams(qs) })).body;
  const realNow = Date.now;
  let ahead = 0;
  Date.now = () => realNow() + ahead;
  try {
    const yesterday = (await state("view=analysis&period=yesterday")).data;
    const recordsYesterday = (await state("view=requests&period=yesterday&mode=records")).data;
    const todays = (await state("view=analysis&period=today")).data;

    // A new row today: views of yesterday stay, today's is built again, and a kept view carries the
    // current ledger version.
    l.merge([req(recent(30000))]);
    const kept = await state("view=analysis&period=yesterday");
    assert.equal(kept.data, yesterday);
    assert.equal(kept.ledgerVersion, l.version);
    assert.equal((await state("view=requests&period=yesterday&mode=records")).data, recordsYesterday);
    const rebuilt = (await state("view=analysis&period=today")).data;
    assert.notEqual(rebuilt, todays);
    assert.equal(rebuilt.total.calls, 2);

    // A row in the day before yesterday changes the analysis' previous period, not the records.
    l.merge([req(today - 29 * HOUR)]);
    const compared = (await state("view=analysis&period=yesterday")).data;
    assert.notEqual(compared, yesterday);
    assert.equal(compared.compare.total, 2);
    assert.equal((await state("view=requests&period=yesterday&mode=records")).data, recordsYesterday);

    // A row after the moment today's view was built, read once the window has reached it.
    l.merge([req(Date.now() + 2000)]);
    ahead = 3000;
    assert.equal((await state("view=analysis&period=today")).data.total.calls, 3);

    // Past the TTL a view with magpie's data is built again; one of the ledger alone over a past
    // window stays until the window becomes another day.
    ahead = 20000;
    assert.notEqual((await state("view=requests&period=yesterday&mode=records")).data, recordsYesterday);
    assert.equal((await state("view=analysis&period=yesterday")).data, compared);
    ahead = 86400000;
    assert.notEqual((await state("view=analysis&period=yesterday")).data, compared);
  } finally {
    Date.now = realNow;
  }
});

test("a view asked for when the last poll is older than three seconds polls first", async (ctx) => {
  atNoon(ctx);
  const today = dayStart(localDate(0), LOCAL_CLOCK);
  const recent = (ago) => Math.max(Date.now() - ago, today);
  let latest = [];
  const l = new Ledger({ page: async (period) => ({ rows: period.startsWith("last:") ? latest : [] }) });
  l.merge([req(recent(60000))]);
  l.ready = true;
  l.oldest = localDate(-91);
  const ops = createOps({
    magpie: stubMagpie(),
    ledger: l,
    source: "",
    aiModel: "",
    magpieBin: "",
    aiStore: new AiStore(20),
    configStore: null,
    onUrlChanged: null,
  });
  const calls = async () =>
    (await ops.table.view({ q: new URLSearchParams("view=analysis&period=today") })).body.data.total.calls;
  const realNow = Date.now;
  let ahead = 0;
  Date.now = () => realNow() + ahead;
  try {
    assert.equal(await calls(), 1);
    latest = [req(recent(1000))];
    assert.equal(await calls(), 1, "polled a moment ago");
    ahead = 3500;
    assert.equal(await calls(), 2);
  } finally {
    Date.now = realNow;
  }
});

test("JSON endpoint checks the random token and omits lists by their version; without a token it returns 403 and no CORS", async () => {
  const l = ledgerOf([req(Date.now() - 1000)]);
  const server = createServer({ magpie: stubMagpie(), ledger: l, port: 0, source: "test" });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  // port is 0 above; create a server bound to the real port to test the Host check and the token
  await new Promise((r) => server.close(r));
  const s2 = createServer({ magpie: stubMagpie(), ledger: l, port, source: "test" });
  await new Promise((r) => s2.listen(port, "127.0.0.1", r));
  try {
    const fetchRaw = (p, headers = {}) =>
      new Promise((resolve) => {
        http.get({ host: "127.0.0.1", port, path: p, headers }, (res) => {
          let body = "";
          res.on("data", (c) => {
            body += c;
          });
          res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
        });
      });
    const denied = await fetchRaw("/?format=json", { Origin: "https://evil.example" });
    assert.equal(denied.status, 403);
    assert.equal(denied.headers["access-control-allow-origin"], undefined);

    // Usage, a view with filters: the hub, which an address without a view opens, sends no option lists.
    const page = await fetchRaw("/?view=usage");
    const state = JSON.parse(page.body.match(/<script id="state" type="application\/json">([\s\S]*?)<\/script>/)[1]);
    assert.ok(state.token);

    const ok = await fetchRaw(`/?view=usage&format=json&token=${state.token}&ls=${state.lists.version}`, {
      Origin: "null",
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers["access-control-allow-origin"], "null");
    const json = JSON.parse(ok.body);
    assert.equal(json.lists, undefined);
    assert.equal(json.token, undefined);

    // The page in navigation mode probes with its token; a token the service never issued is refused.
    // The sandboxed page can read both answers only with CORS headers.
    const ping = await fetchRaw(`/?format=ping&token=${state.token}`, { Origin: "null" });
    assert.equal(ping.status, 200);
    assert.equal(ping.headers["access-control-allow-origin"], "null");
    const stale = await fetchRaw("/?format=ping&token=stale", { Origin: "null" });
    assert.equal(stale.status, 403);
    assert.equal(stale.headers["access-control-allow-origin"], "null");
  } finally {
    await new Promise((r) => s2.close(r));
  }
});

test("AI assistant: read-only tools, allowlisted write action cards, POST SSE, batch approval, deletion and restore after restart", async (ctx) => {
  atNoon(ctx);
  assert.equal(pickDefaultModel(["foo", "claude-haiku-5-5", "claude-sonnet-5-5"]), "claude-sonnet-5-5");
  assert.equal(pickDefaultModel(["foo", "bar"], "bar"), "bar");

  // trimMessages keeps the system message and never starts at an orphaned tool message
  const longMsgs = [{ role: "system", content: "sys" }];
  for (let i = 0; i < 20; i++) {
    longMsgs.push({ role: "user", content: `u${i}` });
    longMsgs.push({ role: "assistant", content: "", tool_calls: [{ id: `c${i}` }] });
    longMsgs.push({ role: "tool", tool_call_id: `c${i}`, content: "ok" });
    longMsgs.push({ role: "assistant", content: `a${i}` });
  }
  const trimmed = trimMessages(longMsgs, 10);
  assert.equal(trimmed[0].role, "system");
  assert.equal(trimmed[1].role, "user");
  assert.ok(trimmed.every((m, idx) => m.role !== "tool" || trimmed[idx - 1]?.tool_calls?.length));

  const t = recentToday();
  const futureCooldown = new Date(Date.now() + 30 * 60000).toISOString();
  const pastCooldown = new Date(Date.now() - 30 * 60000).toISOString();
  const l = ledgerOf([
    req(t, { session: "sess-1", callerKeyId: "k1", callerKeyName: "Test Key", model: "claude-opus-5-5", cost: 12 }),
    req(t + 1000, {
      callerKeyId: "k2",
      callerKeyName: "Other Key",
      providerAccount: "expired@a",
      status: 502,
      err: "bad key sk-secret12345678",
      cost: 0,
    }),
  ]);
  const stub = stubMagpie({
    hasAdmin: true,
    gatewayKeys: async () => ({
      keys: [{ id: "k1", name: "Test Key", limits: [], accounts: [], models: null, spend: {} }],
    }),
    accountGroups: async () => ({ groups: [] }),
    trace: async () => ({
      now: new Date().toISOString(),
      lifted: { "claude@x@a": futureCooldown, "claude@expired@a": pastCooldown },
      routes: [],
    }),
  });

  // The accounts view marks active cooldowns and drops expired ones
  const ac = (await build(stub, l, "accounts", new URLSearchParams("period=7d"))).data;
  const activeAcc = ac.accounts.find((a) => a.account === "x@a");
  const expiredAcc = ac.accounts.find((a) => a.account === "expired@a");
  assert.equal(activeAcc.cooldownUntil, futureCooldown);
  assert.equal(expiredAcc.cooldownUntil, null);

  // The data packet is redacted
  const pktText = await buildCopyPacket({
    magpie: stub,
    ledger: l,
    ui: { range: "today" },
    win: { start: t - 1000, end: Date.now() },
    clock: l.clock,
  });
  assert.ok(!pktText.includes("sk-secret12345678"));
  assert.ok(pktText.includes("sess-1"));

  // Read-only tools resolve a key by name; a write action with two parameters runs both commands in order
  const usageByName = await executeReadTool(
    "query_usage",
    { period: "today", callerKey: "Test Key" },
    { magpie: stub, ledger: l, bin: "" },
  );
  assert.equal(usageByName.kpi.costUsd, 12);
  const plan = await planWriteAction(
    "set_key_limit",
    { keyId: "Test Key", action: "add", period: "day", cost: 200, reason: "budget control" },
    { magpie: stub, cli: false },
  );
  assert.deepEqual(plan.steps, [{ addLimit: { key: "k1", limit: { period: "day", cost: 200 } } }]);
  const bothConc = await planWriteAction(
    "set_key_concurrency",
    { keyId: "Test Key", concurrency: "4", sessions: "2", reason: "cap concurrency" },
    { magpie: stub, cli: false },
  );
  const calls = [];
  const recording = { ...stub, admin: async (call, body) => calls.push([call, body]) };
  const bothExec = await executePendingAction(bothConc, { magpie: recording, bin: "" });
  assert.equal(bothExec.ok, true);
  assert.deepEqual(calls, [
    ["gateway-keys/concurrency-key", { key: "k1", maxConcurrency: 4 }],
    ["gateway-keys/sessions-key", { key: "k1", maxSessions: 2 }],
  ]);
  await assert.rejects(() =>
    planWriteAction(
      "set_magpie_setting",
      { action: "set", key: "badSecretKey", value: "1", reason: "x" },
      { magpie: stub, cli: true },
    ),
  );

  // End to end: POST SSE -> tool calls (with detail) -> several pending cards -> single/batch execution -> restore after restart -> delete thread
  let turnStep = 0;
  const adminCalls = [];
  const magpie = stubMagpie({
    hasAdmin: true,
    gatewayKeys: async () => ({
      keys: [{ id: "k1", name: "Test Key", limits: [], accounts: [], models: null, spend: {} }],
    }),
    // the key has one limit already, so the new one is added after it
    adminRead: async () => ({ keys: [{ id: "k1", name: "Test Key", limit: { period: "week", cost: 50 } }] }),
    admin: async (call, body) => adminCalls.push([call, body]),
    accountGroups: async () => ({ groups: [] }),
    models: async () => ["claude-sonnet-5-5"],
    chatStream: async ({ model, onDelta }) => {
      turnStep++;
      if (turnStep === 1) {
        return {
          text: "",
          toolCalls: [
            {
              id: "tc1",
              type: "function",
              function: { name: "query_usage", arguments: JSON.stringify({ period: "today", callerKey: "Test Key" }) },
            },
            {
              id: "tc2",
              type: "function",
              function: {
                name: "set_key_limit",
                arguments: JSON.stringify({
                  keyId: "Test Key",
                  action: "add",
                  period: "day",
                  cost: 300,
                  reason: "prevent overspend",
                }),
              },
            },
            {
              id: "tc3",
              type: "function",
              function: {
                name: "set_key_concurrency",
                arguments: JSON.stringify({ keyId: "Test Key", concurrency: "3", reason: "control concurrency" }),
              },
            },
          ],
          finishReason: "tool_calls",
          model,
          usage: { prompt_tokens: 80, completion_tokens: 30 },
        };
      }
      const reply = "Usage checked and 2 cards prepared; please confirm.";
      onDelta(reply);
      return {
        text: reply,
        toolCalls: [],
        finishReason: "stop",
        model,
        usage: { prompt_tokens: 120, completion_tokens: 20 },
      };
    },
  });
  const tmp = createServer({ magpie, ledger: l, port: 0, source: "test", magpieBin: "/bin/echo" });
  await new Promise((r) => tmp.listen(0, "127.0.0.1", r));
  const { port } = tmp.address();
  await new Promise((r) => tmp.close(r));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-ai-test-"));
  const aiFile = path.join(tmpDir, "ai-threads.json");
  const aiStore = new AiStore(20, aiFile);
  const srv = createServer({ magpie, ledger: l, port, source: "test", magpieBin: "/bin/echo", aiStore });
  await new Promise((r) => srv.listen(port, "127.0.0.1", r));
  let savedTid = "";
  try {
    const fetchRaw = (p, headers = {}, body = null) =>
      new Promise((resolve) => {
        const reqOpts = { host: "127.0.0.1", port, path: p, method: body !== null ? "POST" : "GET", headers };
        const r = http.request(reqOpts, (res) => {
          let out = "";
          res.on("data", (c) => {
            out += c;
          });
          res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: out }));
        });
        if (body !== null) r.write(body);
        r.end();
      });
    assert.equal((await fetchRaw("/?format=ai-chat")).status, 403);
    const page = await fetchRaw("/?view=ai");
    const st = JSON.parse(page.body.match(/<script id="state" type="application\/json">([\s\S]*?)<\/script>/)[1]);
    assert.equal(st.data.canWrite, true);

    // POST SSE with a long question; the turn waits on its 2 cards, so the stream stays open until they are decided
    let sseText = "";
    const sseEnd = new Promise((resolve) => {
      const r = http.request(
        {
          host: "127.0.0.1",
          port,
          path: `/?format=ai-chat&token=${st.token}`,
          method: "POST",
          headers: { Origin: "null", "Content-Type": "text/plain;charset=UTF-8" },
        },
        (res) => {
          assert.equal(res.statusCode, 200);
          res.on("data", (c) => {
            sseText += c;
          });
          res.on("end", resolve);
        },
      );
      r.end(JSON.stringify({ am: "claude-sonnet-5-5", ask: `Set a limit and concurrency ${"x".repeat(2500)}` }));
    });
    for (const end = Date.now() + 5000; sseText.split("event: action").length < 3; ) {
      assert.ok(Date.now() < end, "both cards are shown");
      await new Promise((r) => setTimeout(r, 10));
    }
    savedTid = JSON.parse(sseText.match(/event: thread\ndata: ([^\n]+)/)[1]).thread.id;
    assert.ok(sseText.includes("event: tool"));
    assert.ok(!sseText.includes("event: done"));

    // Batch-approve and execute the 2 cards; the turn then goes on to its reply
    const batchRes = await fetchRaw(
      "/?format=ai-batch-action",
      { Origin: "null" },
      JSON.stringify({ thread: savedTid, approve: "1", pageToken: st.token }),
    );
    assert.equal(batchRes.status, 200);
    const batchJson = JSON.parse(batchRes.body);
    assert.equal(batchJson.ok, 2);
    assert.equal(batchJson.failed, 0);
    assert.deepEqual(adminCalls, [
      ["gateway-keys/limit-key", { key: "k1", limit: { period: "day", cost: 300 }, index: 1 }],
      ["gateway-keys/concurrency-key", { key: "k1", maxConcurrency: 3 }],
    ]);
    await sseEnd;
    const done = JSON.parse(sseText.match(/event: done\ndata: ([^\n]+)/)[1]);
    const toolItem = done.thread.items.find((x) => x.role === "tool");
    assert.ok(toolItem.detail?.includes("costUsd"));
    assert.deepEqual(
      done.thread.items.filter((x) => x.role === "action").map((x) => x.status),
      ["done", "done"],
    );

    // Plain navigation with a 303 answer (works behind Cloudflare Access)
    const navRun = await fetchRaw(
      `/?view=ai&run=1&am=claude-sonnet-5-5&ask=${encodeURIComponent("Check again")}&token=${encodeURIComponent(st.token)}`,
    );
    assert.equal(navRun.status, 303);
    assert.ok(navRun.headers.location.includes("thread="));
  } finally {
    await new Promise((r) => srv.close(r));
    await aiStore.flush();
  }

  // After a restart, threads and executed action cards are restored from aiFile, and a thread can be deleted
  const srv2 = createServer({ magpie, ledger: l, port: port + 1, source: "test", magpieBin: "/bin/echo", aiFile });
  await new Promise((r) => srv2.listen(port + 1, "127.0.0.1", r));
  try {
    const html = await new Promise((resolve) => {
      http.get({ host: "127.0.0.1", port: port + 1, path: `/?view=ai&thread=${savedTid}` }, (res) => {
        let body = "";
        res.on("data", (c) => {
          body += c;
        });
        res.on("end", () => resolve(body));
      });
    });
    const st2 = JSON.parse(html.match(/<script id="state" type="application\/json">([\s\S]*?)<\/script>/)[1]);
    assert.equal(st2.data.activeThread.id, savedTid);
    assert.equal(st2.data.activeThread.items.filter((x) => x.role === "action" && x.status === "done").length, 2);

    const delRes = await new Promise((resolve) => {
      http.get(
        { host: "127.0.0.1", port: port + 1, path: `/?format=ai-delete&token=${st2.token}&thread=${savedTid}` },
        (res) => {
          let body = "";
          res.on("data", (c) => {
            body += c;
          });
          res.on("end", () => resolve(JSON.parse(body)));
        },
      );
    });
    assert.equal(delRes.ok, true);
    assert.ok(!delRes.threads.some((x) => x.id === savedTid));
  } finally {
    await new Promise((r) => srv2.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("requests under way, costly-session folder link, multiple account windows, newer write tools and streamed HTML push", async () => {
  const t = recentToday();
  const futureCooldown = new Date(Date.now() + 20 * 60000).toISOString();
  const l = ledgerOf([
    req(t, { session: "sess-live-1", callerKeyId: "k1", callerKeyName: "K1", model: "claude-opus-5-5", cost: 18 }),
  ]);
  const stub = stubMagpie({
    hasAdmin: true,
    gatewayKeys: async () => ({ keys: [{ id: "k1", name: "K1", limits: [], accounts: [], models: null, spend: {} }] }),
    accountGroups: async () => ({ groups: [] }),
    quotas: async () => ({
      data: [
        {
          provider: "claude",
          name: "Claude",
          user: "x@a",
          windows: [
            { name: "5 hours", used: 42 },
            { name: "7 days", used: 78 },
          ],
        },
      ],
    }),
    trace: async () => ({
      now: new Date().toISOString(),
      lifted: { "claude@x@a": futureCooldown },
      routes: [
        {
          id: 99,
          time: new Date().toISOString(),
          done: false,
          callerKey: "k1",
          callerKeyName: "K1",
          agent: "claude",
          model: "claude-opus-5-5",
          provider: "claude",
          folder: "projects/app",
          session: "sess-live-1",
          order: [{ who: "x@a", used: 1.9671366797237997, pace: 2.1 }],
          left: [{ who: "y@b", used: 30.5, held: true }],
          prompt: {
            tokens: 120000,
            window: 1000000,
            turns: 4,
            parts: [{ kind: "files", tokens: 60000, items: [{ name: "app.js", tokens: 40000 }] }],
          },
        },
      ],
    }),
  });

  // Costly sessions are linked to the trace folder
  const sessRes = await build(stub, l, "requests", new URLSearchParams("mode=sessions"));
  assert.equal(sessRes.data.sessions[0].folder, "projects/app");
  assert.equal(sessRes.data.liveCount, 1);

  // The newest records come with the requests under way; a link to the former live traffic opens them.
  const { data: log } = await build(stub, l, "requests", new URLSearchParams("mode=live"));
  assert.deepEqual([log.mode, log.live, log.records.length, log.running.length], ["records", true, 1, 1]);
  assert.equal(log.running[0].prompt.parts[0].kind, "files");
  for (const q of ["sort=cost", "period=yesterday"]) {
    const { data: d } = await build(stub, l, "requests", new URLSearchParams(`mode=records&${q}`));
    assert.deepEqual([d.live, d.running], [false, []], q);
  }
  // a quota's used share comes in whole percent, as magpie shows it, whatever digits the provider sent
  assert.deepEqual([log.running[0].picked.used, log.running[0].skipped[0].used], [2, 31]);

  // A filter on one session keeps the mode picked: the records have that session's requests under way, the sessions
  // that one session; an address naming no mode shows its records.
  const one = (q) => build(stub, l, "requests", new URLSearchParams(`session=sess-live-1&${q}`));
  assert.deepEqual(
    (await one("mode=records")).data.running.map((r) => r.session),
    ["sess-live-1"],
  );
  assert.equal(
    (await build(stub, l, "requests", new URLSearchParams("session=other&mode=records"))).data.running.length,
    0,
  );
  const sessOne = await one("mode=sessions");
  assert.deepEqual([sessOne.data.mode, sessOne.data.sessions.map((s) => s.id)], ["sessions", ["sess-live-1"]]);
  assert.equal((await one("")).data.mode, "records");

  // The accounts view returns the full windows list
  const acRes = await build(stub, l, "accounts", new URLSearchParams("period=today"));
  assert.equal(acRes.data.accounts[0].windows.length, 2);

  // Planning for the newer write tools
  const accLim = await planWriteAction(
    "set_key_limit",
    { keyId: "K1", action: "account", account: "claude/x@a", window: "7 days", stopAt: 80, reason: "protect account" },
    { magpie: stub, cli: false },
  );
  assert.deepEqual(accLim.steps, [
    {
      addLimit: {
        key: "k1",
        limit: { period: "account", account: "claude/x@a", accountWindow: "7 days", usedPct: 80 },
      },
    },
  ]);
  const issueKey = await planWriteAction(
    "manage_gateway_key",
    { action: "issue", ttl: "24h", name: "temp-ci", cost: 10, readOnly: true, reason: "temporary access" },
    { magpie: stub, cli: false },
  );
  assert.deepEqual(issueKey.steps, [{ issue: { ttl: 86400, name: "temp-ci", cost: 10, readOnly: true } }]);
  // magpie's management API has no call for a provider's fallback: it takes the local CLI, and is refused without
  const fbArgs = { providerId: "claude", fallbacks: ["openrouter/claude-sonnet"], reason: "failover" };
  const fb = await planWriteAction("set_provider_fallback", fbArgs, { magpie: stub, cli: true });
  assert.deepEqual(fb.steps, [{ cli: ["provider", "fallback", "claude", "openrouter/claude-sonnet"] }]);
  await assert.rejects(
    () => planWriteAction("set_provider_fallback", fbArgs, { magpie: stub, cli: false }),
    /magpie CLI cannot run here/,
  );

  // Streamed HTML push (no reload flicker): the HTML page of a running thread carries __aiEv script pushes until done
  const slowMagpie = stubMagpie({
    models: async () => ["claude-sonnet-5-5"],
    chatStream: async ({ model, onDelta }) => {
      await new Promise((r) => setTimeout(r, 80));
      onDelta("streamed ");
      await new Promise((r) => setTimeout(r, 40));
      onDelta("reply");
      return {
        text: "streamed reply",
        toolCalls: [],
        finishReason: "stop",
        model,
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      };
    },
  });
  const tmp = createServer({ magpie: slowMagpie, ledger: l, port: 0, source: "test" });
  await new Promise((r) => tmp.listen(0, "127.0.0.1", r));
  const { port } = tmp.address();
  await new Promise((r) => tmp.close(r));
  const srv = createServer({ magpie: slowMagpie, ledger: l, port, source: "test" });
  await new Promise((r) => srv.listen(port, "127.0.0.1", r));
  try {
    const get = (p) =>
      new Promise((resolve) => {
        http.get({ host: "127.0.0.1", port, path: p }, (res) => {
          let body = "";
          res.on("data", (c) => {
            body += c;
          });
          res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
        });
      });
    const token = stateOf((await get("/?view=ai")).body).token;
    const r303 = await get(
      `/?view=ai&run=1&am=claude-sonnet-5-5&ask=${encodeURIComponent("test streamed HTML")}&token=${encodeURIComponent(token)}`,
    );
    assert.equal(r303.status, 303);
    const streamed = await get(`/${r303.headers.location}`);
    assert.equal(streamed.status, 200);
    assert.equal(streamed.headers["x-accel-buffering"], "no");
    assert.ok(streamed.body.includes("window.__aiEv"));
    assert.ok(streamed.body.includes("streamed reply"));
    assert.ok(streamed.body.includes("</body>") && streamed.body.includes("</html>"));
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test("account alias mapping, the render_chart tool and front-end bundle assembly", async () => {
  // 1. buildAccountLookup translates internal pin hashes, negated groups and negated account exclusions
  const accList = [
    {
      provider: "claude",
      id: "436b3a0d41982422",
      pin: "claude/436b3a0d41982422",
      label: "1 · 12-07",
      user: "a1@example.com",
      plan: "ultra",
      on: true,
    },
    {
      provider: "claude",
      id: "99ab12cd34ef5678",
      pin: "claude/99ab12cd34ef5678",
      label: "5 · 12-30",
      user: "a5@example.com",
      plan: "ultra",
      on: true,
    },
  ];
  const lookup = buildAccountLookup(accList);
  assert.equal(lookup.labelFor("claude/436b3a0d41982422"), "1 · 12-07 (a1@example.com)");
  assert.equal(lookup.labelFor("claude", "a5@example.com"), "5 · 12-30 (a5@example.com)");
  assert.equal(lookup.formatRef("claude/436b3a0d41982422"), "claude/1 · 12-07");
  assert.equal(lookup.formatRef("claude/!99ab12cd34ef5678"), "claude/!5 · 12-30");

  // 2. list_magpie_config translates pins in accountGroups to { cliRef, alias, email, pin }, and gatewayKeys translates accounts and group names
  const today = localDate();
  const l = ledgerOf([req(at(today, 0, 0), { providerAccount: "a5@example.com", cost: 12 })]);
  const cfgStub = stubMagpie({
    hasAdmin: true,
    // the management API's provider holds its key, which never reaches the model
    adminRead: async (p) =>
      p === "providers"
        ? {
            providers: [
              {
                id: "or",
                name: "OpenRouter",
                key: "sk-or-v1-0123456789abcdefghij",
                fallback: ["claude/x"],
                models: ["a/b"],
              },
            ],
          }
        : {
            groups: [
              { id: "fast", name: "Fast", members: ["or/a/b"], patterns: [], affinity: "turn", memberInfo: [{}] },
            ],
          },
    accounts: async () => ({ data: accList }),
    accountGroups: async () => ({
      groups: [{ id: "g1", name: "team-core", accounts: ["claude/436b3a0d41982422", "claude/99ab12cd34ef5678"] }],
    }),
    gatewayKeys: async () => ({
      keys: [
        {
          id: "k1",
          name: "tt cc extend",
          limits: [],
          accounts: ["@g1", "!@g1", "claude/!99ab12cd34ef5678"],
          models: null,
          spend: {},
        },
      ],
    }),
    quotas: async () => ({
      data: [
        {
          provider: "claude",
          name: "Claude",
          user: "a5@example.com",
          label: "5 · 12-30",
          pin: "claude/99ab12cd34ef5678",
          windows: [{ name: "7 days", used: 84 }],
        },
      ],
    }),
  });
  const cfg = await executeReadTool("list_magpie_config", { section: "all" }, { magpie: cfgStub, ledger: l, bin: "" });
  assert.equal(cfg.accountGroups[0].accounts[0].alias, "1 · 12-07");
  assert.equal(cfg.accountGroups[0].accounts[0].cliRef, "claude/1 · 12-07");
  assert.equal(cfg.accountGroups[0].accounts[0].email, "a1@example.com");
  assert.equal(cfg.accountGroups[0].accounts[0].pin, "claude/436b3a0d41982422");
  assert.deepEqual(
    [cfg.accounts[0].displayName, cfg.accounts[0].cliRef, cfg.accounts[0].email],
    ["5 · 12-30", "claude/5 · 12-30", "a5@example.com"],
  );
  assert.deepEqual(cfg.keys[0].accounts, ["@team-core", "!@team-core", "claude/!5 · 12-30"]);
  // section all counts a provider's models; section providers lists them
  assert.deepEqual(cfg.providers, [
    {
      id: "or",
      name: "OpenRouter",
      on: true,
      state: "on",
      routing: "smart",
      fallback: ["claude/x"],
      exposedModels: 1,
      listedModels: 1,
    },
  ]);
  // as the model is sent them, without the fields that are not set
  assert.deepEqual(JSON.parse(JSON.stringify(cfg.routingGroups)), [
    { id: "fast", name: "Fast", members: ["or/a/b"], stays: "turn" },
  ]);

  // 3. buildChartView accepts valid input and rejects invalid input
  const bar = buildChartView({
    kind: "bar",
    title: "Key cost ranking today",
    unit: "usd",
    items: [{ label: "tt cc extend", value: 42.5, sub: "68% share", tone: "warn" }],
  });
  assert.equal(bar.role, "visual");
  assert.equal(bar.kind, "bar");
  assert.equal(bar.items[0].value, 42.5);
  assert.throws(
    () => buildChartView({ kind: "invalid", title: "x", items: [{ label: "a" }] }),
    /Unsupported chart kind/,
  );
  assert.throws(() => buildChartView({ kind: "bar", title: "x", items: [] }), /Chart items must not be empty/);

  // 4. End-to-end SSE: render_chart -> event: visual, persisted to thread.items
  let turn = 0;
  const chartMagpie = stubMagpie({
    models: async () => ["claude-sonnet-5-5"],
    chatStream: async ({ model, onDelta }) => {
      turn++;
      if (turn === 1) {
        return {
          text: "",
          toolCalls: [
            {
              id: "tc-chart-1",
              type: "function",
              function: {
                name: "render_chart",
                arguments: JSON.stringify({
                  kind: "progress",
                  title: "Account 7-day quota",
                  items: [{ label: "5 · 12-30", pct: 84, elapsedPct: 48, sub: "16% left", tone: "danger" }],
                }),
              },
            },
          ],
          finishReason: "tool_calls",
          model,
          usage: { prompt_tokens: 100, completion_tokens: 40 },
        };
      }
      onDelta("5 · 12-30 is burning fast; consider shifting load.");
      return {
        text: "5 · 12-30 is burning fast; consider shifting load.",
        toolCalls: [],
        finishReason: "stop",
        model,
        usage: { prompt_tokens: 150, completion_tokens: 20 },
      };
    },
  });
  const tmp = createServer({ magpie: chartMagpie, ledger: l, port: 0, source: "test" });
  await new Promise((r) => tmp.listen(0, "127.0.0.1", r));
  const { port } = tmp.address();
  await new Promise((r) => tmp.close(r));
  const srv = createServer({ magpie: chartMagpie, ledger: l, port, source: "test" });
  await new Promise((r) => srv.listen(port, "127.0.0.1", r));
  try {
    const get = (p) =>
      new Promise((resolve) => {
        http.get({ host: "127.0.0.1", port, path: p }, (res) => {
          let body = "";
          res.on("data", (c) => {
            body += c;
          });
          res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
        });
      });
    const token = stateOf((await get("/?view=ai")).body).token;
    const r303 = await get(
      `/?view=ai&run=1&am=claude-sonnet-5-5&ask=${encodeURIComponent("chart the account quotas")}&token=${encodeURIComponent(token)}`,
    );
    assert.equal(r303.status, 303);
    const streamed = await get(`/${r303.headers.location}`);
    assert.equal(streamed.status, 200);
    assert.ok(streamed.body.includes('"visual"'));
    assert.ok(streamed.body.includes("Account 7-day quota"));
    assert.ok(streamed.body.includes("5 · 12-30 is burning fast"));
  } finally {
    await new Promise((r) => srv.close(r));
  }

  // 5. renderPage outputs the compiled single-file React + TSX bundle, with the server-rendered theme and synchronous mounting for streaming
  const html = renderPage({ ready: true, view: "ai", data: {} }, "", "dark");
  assert.ok(html.includes('<html lang="zh-CN" data-theme="dark"'));
  assert.ok(html.includes('id="state"'));
  assert.ok(html.includes("__aiEv"));
  assert.ok(html.includes("cfg-modal"));
  const mainSrc = fs.readFileSync(new URL("../src/ui/main.tsx", import.meta.url), "utf8");
  assert.ok(!mainSrc.includes('addEventListener("DOMContentLoaded"'));
});

test("render_dashboard checks every panel as a chart, gives each a span of 1 to 4 columns, and its dashboard is kept in the saved thread", async () => {
  const panel = (kind, more = {}) => ({
    kind,
    title: `A ${kind} panel`,
    unit: "usd",
    items: [{ label: "team-alpha", value: 4.2, pct: 62, valueText: "$4.20" }],
    ...more,
  });

  // A panel is the chart render_chart would draw from the same arguments, with a span by its kind unless given.
  const dash = buildDashboardView({
    title: "Today's checkup",
    subtitle: "Today",
    panels: [
      panel("kpis"),
      panel("bar"),
      panel("donut"),
      panel("trend"),
      panel("progress"),
      panel("bar", { span: 9 }),
      panel("trend", { span: 0 }),
      panel("donut", { span: "2.4" }),
    ],
  });
  assert.equal(dash.role, "dashboard");
  assert.deepEqual([dash.title, dash.subtitle], ["Today's checkup", "Today"]);
  assert.deepEqual(
    dash.panels.map((p) => p.span),
    [4, 3, 1, 3, 1, 4, 1, 2],
  );
  const { role, ...bar } = buildChartView(panel("bar"));
  assert.equal(role, "visual");
  assert.deepEqual(dash.panels[1], { ...bar, span: 3, w: 9, h: 1 });

  assert.throws(() => buildDashboardView({ title: "x", panels: [] }), /Dashboard panels must not be empty/);
  assert.throws(() => buildDashboardView({ title: "x" }), /Dashboard panels must not be empty/);
  assert.throws(
    () => buildDashboardView({ title: "x", panels: Array.from({ length: 17 }, () => panel("bar")) }),
    /at most 16 panels, got 17/,
  );
  assert.throws(() => buildDashboardView({ panels: [panel("bar")] }), /The dashboard has no title/);
  assert.throws(
    () => buildDashboardView({ title: "x", panels: [panel("kpis"), panel("bar"), panel("pie")] }),
    /Panel "A pie panel" is invalid: Unsupported panel kind: pie/,
  );
  assert.throws(
    () => buildDashboardView({ title: "x", panels: [panel("bar", { items: [] })] }),
    /Panel "A bar panel" is invalid: Chart items must not be empty/,
  );

  // In a turn: an invalid panel goes back to the model, which fixes it; the dashboard drawn is pushed and saved.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-dashboard-"));
  const file = path.join(dir, "threads.json");
  try {
    const store = new AiStore(20, file);
    const good = { title: "Today's checkup", panels: [panel("kpis"), panel("bar"), panel("donut")] };
    const toolCall = (id, args) => ({
      id,
      type: "function",
      function: { name: "render_dashboard", arguments: JSON.stringify(args) },
    });
    const replies = [];
    let step = 0;
    const magpie = stubMagpie({
      models: async () => ["m"],
      chatStream: async ({ messages }) => {
        step++;
        if (step > 1) replies.push(JSON.parse(messages.at(-1).content));
        if (step === 1) return { text: "", toolCalls: [toolCall("tc-1", { ...good, panels: [panel("pie")] })] };
        if (step === 2) return { text: "", toolCalls: [toolCall("tc-2", good)] };
        return { text: "Spend is on track.", toolCalls: [] };
      },
    });
    const th = startAgentTurn({ magpie, ledger: null, store, userText: "run a checkup", model: "m", bin: "" });
    const events = [];
    await new Promise((resolve) =>
      th.listeners.add((name, data) => {
        events.push([name, data]);
        if (name === "done") resolve();
      }),
    );
    assert.match(replies[0].error, /Panel "A pie panel" is invalid: Unsupported panel kind: pie/);
    assert.deepEqual([replies[1].status, replies[1].title, replies[1].panels], ["rendered", "Today's checkup", 3]);
    assert.match(replies[1].note, /The dashboard has been drawn/);
    const drawn = buildDashboardView(good);
    assert.deepEqual(
      events.filter(([name]) => name === "visual").map(([, data]) => data),
      [drawn],
    );
    assert.deepEqual(
      th.items.map((x) => x.role),
      ["user", "dashboard", "assistant"],
    );
    assert.equal(
      withLang("en", () => summarizeToolResult("render_dashboard", replies[1])),
      "Dashboard · Today's checkup · 3 panels",
    );

    await store.flush();
    assert.deepEqual(new AiStore(20, file).get(th.id).items[1], drawn);

    // A file saved before dashboards existed still loads as it was.
    const before = {
      version: 1,
      threads: [
        {
          id: "0a1b2c3d",
          title: "Old chart",
          items: [
            { role: "user", text: "chart the keys", at: "" },
            { role: "visual", ...bar },
            { role: "assistant", text: "Done." },
          ],
        },
      ],
    };
    fs.writeFileSync(file, JSON.stringify(before));
    assert.deepEqual(new AiStore(20, file).get("0a1b2c3d").items, before.threads[0].items);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("settings persistence (ConfigStore) and the GET/POST ?format=settings endpoint", async () => {
  // 1. maskKey and normalizeUrl
  assert.equal(maskKey("mstats-abcdef1234567890"), "mstats-••••7890");
  assert.equal(maskKey(""), "");
  assert.equal(normalizeUrl("https://example.com///"), "https://example.com");
  assert.throws(() => normalizeUrl("ftp://bad.host"), { message: t("Remote URL only supports http:// or https://") });
  assert.throws(() => normalizeUrl("not-a-url"), {
    message: t("Invalid remote URL format. Enter a full http:// or https:// URL."),
  });

  // 2. ConfigStore merges defaults, writes the file with mode 0600, keeps the saved key when none is given, and clearKey clears it
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-cfg-test-"));
  const cfgPath = path.join(tmpDir, "config.json");
  try {
    const store = new ConfigStore({
      file: cfgPath,
      defaults: { url: "", key: "mstats-default1234", aiModel: "claude-sonnet-5-5" },
    });
    assert.equal(store.publicView().hasKey, true);
    assert.equal(store.publicView().source.key, "plugin-options");
    assert.ok(!JSON.stringify(store.publicView()).includes("mstats-default1234"));

    // Changing only aiModel without a key keeps the existing key
    store.save({ aiModel: "gemini-4-neon" });
    assert.equal(store.effective().key, "mstats-default1234");
    assert.equal(store.effective().aiModel, "gemini-4-neon");
    assert.equal(fs.statSync(cfgPath).mode & 0o777, 0o600);

    // Save a new key, then reload it from the file
    store.save({ key: "mstats-newsecret9999" });
    const reloaded = new ConfigStore({
      file: cfgPath,
      defaults: { url: "", key: "mstats-default1234", aiModel: "claude-sonnet-5-5" },
    });
    assert.equal(reloaded.effective().key, "mstats-newsecret9999");
    assert.equal(reloaded.publicView().keyMasked, "mstats-••••9999");
    assert.equal(reloaded.publicView().source.key, "file");

    // An explicit clearKey clears the key even when a default exists
    reloaded.save({ clearKey: true });
    assert.equal(reloaded.effective().key, "");
    assert.equal(reloaded.publicView().hasKey, false);

    // 3. HTTP endpoint: 403 without a token, GET returns the masked config, POST test and save take effect immediately
    const fake = await fakeMagpie({
      "usage/requests": { calls: 1, total: 1, rows: [] },
      "admin/gateway-keys": { keys: [{ id: "k1", name: "K1" }] },
    });
    const m = new Magpie({ localAddr: fake.addr });
    const l = ledgerOf([]);
    const srvStore = new ConfigStore({ file: path.join(tmpDir, "srv-config.json") });
    const tmp = createServer({ magpie: m, ledger: l, port: 0, source: "local magpie", configStore: srvStore });
    await new Promise((r) => tmp.listen(0, "127.0.0.1", r));
    const { port } = tmp.address();
    await new Promise((r) => tmp.close(r));
    const srv = createServer({ magpie: m, ledger: l, port, source: "local magpie", configStore: srvStore });
    await new Promise((r) => srv.listen(port, "127.0.0.1", r));
    try {
      const reqHttp = (method, p, bodyObj = null, headers = {}) =>
        new Promise((resolve) => {
          const payload = bodyObj ? JSON.stringify(bodyObj) : "";
          const r = http.request(
            {
              host: "127.0.0.1",
              port,
              path: p,
              method,
              headers: payload
                ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload), ...headers }
                : headers,
            },
            (res) => {
              let buf = "";
              res.on("data", (c) => {
                buf += c;
              });
              res.on("end", () => resolve({ status: res.statusCode, body: buf }));
            },
          );
          if (payload) r.write(payload);
          r.end();
        });

      // No token must give 403
      const denied = await reqHttp("GET", "/?format=settings");
      assert.equal(denied.status, 403);

      // Take the token from the initial page HTML
      const home = await reqHttp("GET", "/?view=usage");
      const tk = home.body.match(/"token":"([a-f0-9]+)"/)?.[1];
      assert.ok(tk);

      // GET settings
      const g = await reqHttp("GET", `/?format=settings&token=${tk}`);
      assert.equal(g.status, 200);
      const gd = JSON.parse(g.body);
      assert.equal(gd.config.hasKey, false);

      // POST test
      const tRes = await reqHttp("POST", "/?format=settings", {
        action: "test",
        key: "mstats-livekey1234",
        pageToken: tk,
      });
      assert.equal(tRes.status, 200);
      const td = JSON.parse(tRes.body);
      assert.equal(td.ok, true);
      assert.equal(td.checks.reachable, true);
      assert.equal(td.checks.adminOk, true);

      // POST save updates the Magpie instance immediately
      const sRes = await reqHttp("POST", "/?format=settings", {
        action: "save",
        key: "mstats-livekey1234",
        aiModel: "claude-sonnet-5-5",
        pageToken: tk,
      });
      assert.equal(sRes.status, 200);
      const sd = JSON.parse(sRes.body);
      assert.equal(sd.ok, true);
      assert.equal(sd.hasAdmin, true);
      assert.equal(sd.config.keyMasked, "mstats-••••1234");
      assert.equal(m.hasAdmin, true);
      assert.equal(m.key, "mstats-livekey1234");
    } finally {
      await new Promise((r) => srv.close(r));
      await fake.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("navigation write actions require the token; an unparseable path returns 400 and the service keeps responding", async () => {
  const s = await listenServer({ magpie: stubMagpie({ models: async () => [] }), ledger: ledgerOf([]) });
  try {
    assert.equal((await s.request("GET", "/?view=ai&run=1&ask=hi")).status, 403);
    assert.equal((await s.request("GET", "//")).status, 400);
    assert.equal((await s.request("GET", "/")).status, 200);
  } finally {
    await s.close();
  }
});

test("concurrent approvals of the same pending action run the command once", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-action-test-"));
  try {
    const counter = path.join(dir, "calls");
    const bin = path.join(dir, "fake-magpie");
    fs.writeFileSync(bin, `#!/bin/sh\necho "$*" >> '${counter}'\n/bin/sleep 0.05\n`, { mode: 0o755 });
    const store = new AiStore();
    const thread = store.create();
    thread.actions.set("a1", {
      actionId: "a1",
      title: "Disable key",
      commandPreview: "magpie gateway-key off k1",
      steps: [{ cli: ["gateway-key", "off", "k1"] }],
      status: "pending",
    });
    thread.items.push({ role: "action", actionId: "a1", status: "pending" });
    await Promise.all(
      [1, 2, 3].map(() =>
        resolveAction({ magpie: stubMagpie(), store, threadId: thread.id, actionId: "a1", approve: true, bin }),
      ),
    );
    assert.deepEqual(fs.readFileSync(counter, "utf8").trim().split("\n"), ["gateway-key off k1"]);
    assert.equal(thread.actions.get("a1").status, "done");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("settings connection test against a different address does not send the saved admin key unless the request gives one", async () => {
  const saved = await fakeMagpie({ "usage/requests": { calls: 0, total: 0, rows: [] } });
  const other = await fakeMagpie({
    "usage/requests": { calls: 0, total: 0, rows: [] },
    "admin/gateway-keys": { keys: [] },
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-cfg-target-test-"));
  try {
    const storedKey = "mstats-storedsecret1234";
    const configStore = new ConfigStore({
      file: path.join(dir, "config.json"),
      defaults: { url: `http://${saved.addr}`, key: storedKey },
    });
    const m = new Magpie({ url: `http://${saved.addr}`, key: storedKey });
    const s = await listenServer({ magpie: m, ledger: ledgerOf([]), configStore });
    try {
      const token = stateOf((await s.request("GET", "/?view=usage")).body).token;
      const r = await s.request("POST", "/?format=settings", {
        body: { action: "test", url: `http://${other.addr}`, pageToken: token },
      });
      assert.equal(r.status, 200);
      assert.equal(JSON.parse(r.body).ok, true);
      assert.ok(other.seen.length > 0);
      assert.ok(other.seen.every((x) => x.headers.authorization === undefined));

      other.seen.length = 0;
      const explicit = await s.request("POST", "/?format=settings", {
        body: { action: "test", url: `http://${other.addr}`, key: "mstats-explicit5678", pageToken: token },
      });
      assert.equal(explicit.status, 200);
      assert.ok(other.seen.some((x) => x.headers.authorization === "Bearer mstats-explicit5678"));
      assert.ok(other.seen.every((x) => x.headers.authorization !== `Bearer ${storedKey}`));
    } finally {
      await s.close();
    }
  } finally {
    await saved.close();
    await other.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a saved setting and magpie's plugin option: the later one wins, value by value, and the saved key goes with the saved address", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-cfg-later-test-"));
  const file = path.join(dir, "config.json");
  const options = { url: "http://a.example", key: "mstats-hostA1234", aiModel: "model-a" };
  try {
    // Saved after the options: the file wins over the same options at the next start.
    new ConfigStore({ file, defaults: options }).save({ aiModel: "model-saved", key: "mstats-hostC5678" });
    const same = new ConfigStore({ file, defaults: options });
    assert.deepEqual(same.effective(), {
      url: "http://a.example",
      key: "mstats-hostC5678",
      aiModel: "model-saved",
      conversation: "",
      compact: "",
      webTools: "",
      review: "",
      reviewModel: "",
      keep: "",
    });
    assert.ok(!fs.readFileSync(file, "utf8").includes("mstats-hostA1234"), "the options' key is not written down");

    // The model option changed after the save: it wins, and the saved key still stands.
    const newModel = { ...options, aiModel: "model-b" };
    const later = new ConfigStore({ file, defaults: newModel });
    assert.deepEqual(later.effective(), {
      url: "http://a.example",
      key: "mstats-hostC5678",
      aiModel: "model-b",
      conversation: "",
      compact: "",
      webTools: "",
      review: "",
      reviewModel: "",
      keep: "",
    });
    assert.equal(later.sourceOf("aiModel"), "plugin-options");
    // and stays the winner when the option goes back: the file no longer holds the old save
    assert.equal(new ConfigStore({ file, defaults: options }).effective().aiModel, "model-a");

    // The address option changed: the saved key belonged to the old address and goes with it.
    const moved = new ConfigStore({ file, defaults: { ...newModel, url: "http://b.example", key: "" } });
    assert.deepEqual([moved.effective().url, moved.effective().key], ["http://b.example", ""]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a save through magpie's window wins over the file for the address and the model, and for the key only when it set or cleared it", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-cfg-form-test-"));
  const file = path.join(dir, "config.json");
  const options = { url: "http://b.example", key: "", aiModel: "model-a" };
  try {
    // saved in the file: another address with its key, and a model
    new ConfigStore({ file, defaults: options }).save({
      url: "http://a.example",
      key: "mstats-hostC5678",
      aiModel: "model-saved",
    });

    // The form changed the model only: it writes the address in effect and leaves the key alone.
    const modelOnly = { url: "http://a.example", key: "", aiModel: "model-c" };
    const one = new ConfigStore({ file, defaults: modelOnly, formSaves: { all: "t1" } });
    assert.deepEqual(one.effective(), {
      url: "http://a.example",
      key: "mstats-hostC5678",
      aiModel: "model-c",
      conversation: "",
      compact: "",
      webTools: "",
      review: "",
      reviewModel: "",
      keep: "",
    });

    // The form cleared the key, though the key option was already empty.
    const cleared = new ConfigStore({ file, defaults: modelOnly, formSaves: { all: "t2", key: "t2" } });
    assert.deepEqual(cleared.effective(), {
      url: "http://a.example",
      key: "",
      aiModel: "model-c",
      conversation: "",
      compact: "",
      webTools: "",
      review: "",
      reviewModel: "",
      keep: "",
    });

    // A start with the same options keeps what the last save made.
    assert.deepEqual(new ConfigStore({ file, defaults: modelOnly, formSaves: { all: "t2", key: "t2" } }).effective(), {
      url: "http://a.example",
      key: "",
      aiModel: "model-c",
      conversation: "",
      compact: "",
      webTools: "",
      review: "",
      reviewModel: "",
      keep: "",
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a settings file from before the options were noted keeps its values beside the options of its first start", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-cfg-legacy-test-"));
  const file = path.join(dir, "config.json");
  try {
    fs.writeFileSync(file, JSON.stringify({ aiModel: "model-saved" }), { mode: 0o600 });
    const options = { url: "", key: "", aiModel: "model-a" };
    assert.equal(new ConfigStore({ file, defaults: options }).effective().aiModel, "model-saved");
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(new ConfigStore({ file, defaults: options }).effective().aiModel, "model-saved");
    assert.equal(
      new ConfigStore({ file, defaults: { ...options, aiModel: "model-b" } }).effective().aiModel,
      "model-b",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("saving a different address without a new key clears the saved key instead of carrying it to the new address", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-cfg-url-test-"));
  try {
    const file = path.join(dir, "config.json");
    const store = new ConfigStore({ file, defaults: { url: "http://a.example", key: "mstats-hostA1234" } });
    store.save({ url: "http://a.example/" });
    assert.equal(store.effective().key, "mstats-hostA1234");
    store.save({ url: "http://b.example" });
    assert.deepEqual([store.effective().url, store.effective().key], ["http://b.example", ""]);
    assert.equal(
      new ConfigStore({ file, defaults: { url: "http://a.example", key: "mstats-hostA1234" } }).effective().key,
      "",
    );
    store.save({ url: "http://c.example", key: "mstats-hostC5678" });
    assert.equal(store.effective().key, "mstats-hostC5678");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("after ledger.stop(), an in-progress startup sync reads no further pages and writes no copy", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-stop-test-"));
  try {
    const store = path.join(dir, "requests");
    const asked = [];
    let release;
    const gate = new Promise((r) => {
      release = r;
    });
    const page = async (period, offset) => {
      asked.push(`${period}@${offset}`);
      if (period === "all") return { series: [{ time: "2026-12-01" }] };
      await gate;
      return { rows: Array.from({ length: 500 }, (_, i) => req(at("2026-12-03", 9) + i * 1000)) };
    };
    const l = new Ledger({ dir: store, source: "local", page, now: () => at("2026-12-03", 20), keepDays: 3 });
    const run = l.initial();
    while (asked.length < 2) await new Promise((r) => setImmediate(r));
    l.stop();
    release();
    await run;
    assert.deepEqual(asked, ["all@0", "2026-12-03..2026-12-03@0"]);
    assert.equal(l.status().rows, 0);
    assert.equal(fs.existsSync(store), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("SSR tokenCss injects only allowlisted theme variables and filters injected characters", () => {
  const tk = Buffer.from(
    JSON.stringify({
      bg: "#161619",
      accent: "#3b82f6",
      evil: "red",
      fg: "red; } body { background: url(https://evil.example)",
      card: "</style><script>alert(1)</script>",
    }),
  ).toString("base64");
  const css = tokenCss(tk);
  assert.match(css, /--magpie-bg:#161619/);
  assert.match(css, /--magpie-accent:#3b82f6/);
  assert.doesNotMatch(css, /evil|url\(|<\/style|<script/);
});

test("CSP allows no remote script or analytics host, and HTML is gzip-compressed per Accept-Encoding", async () => {
  const s = await listenServer({ magpie: stubMagpie({ models: async () => [] }), ledger: ledgerOf([]) });
  try {
    const tk = Buffer.from(JSON.stringify({ bg: "#161619", fg: "#f4f4f5" })).toString("base64");
    const rawRes = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: s.port,
          path: `/?view=usage&theme=dark&tk=${encodeURIComponent(tk)}`,
          headers: { "Accept-Encoding": "gzip, deflate" },
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, buf: Buffer.concat(chunks) }));
        },
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(rawRes.status, 200);
    assert.equal(rawRes.headers["content-encoding"], "gzip");
    const policy = String(rawRes.headers["content-security-policy"]);
    assert.match(policy, /script-src 'unsafe-inline' 'self' /);
    assert.doesNotMatch(policy, /cloudflareinsights\.com/, "the page loads or reports to no Cloudflare host");
    assert.doesNotMatch(policy, /connect-src[^;]* https:(;| |$)/, "the page may send to any https host");
    const html = zlib.gunzipSync(rawRes.buf).toString("utf8");
    assert.match(html, /--magpie-bg:#161619/);
    assert.match(html, /<\/html>/);
  } finally {
    await s.close();
  }
});

test("loading the copy again (retry after a failed startup read) does not duplicate records", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-restore-test-"));
  try {
    const store = path.join(dir, "requests");
    const src = new Ledger({ dir: store, source: "local", page: async () => ({ rows: [] }) });
    src.merge([req(Date.now() - 2000), req(Date.now() - 1000)]);
    src.ready = true;
    await src.save();
    const l = new Ledger({ dir: store, source: "local", page: async () => ({ rows: [] }) });
    assert.ok(await l.restore());
    assert.ok(await l.restore());
    assert.deepEqual([l.records().length, l.status().rows], [2, 2]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("model stream: the last line parses without a trailing newline; a provider resending the full tool name is not appended twice", async () => {
  const events = [
    { model: "m-x", choices: [{ delta: { content: "Checking first" } }] },
    {
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id: "c1", type: "function", function: { name: "query_", arguments: "" } },
              { index: 1, id: "c2", type: "function", function: { name: "render", arguments: "{}" } },
            ],
          },
        },
      ],
    },
    {
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, function: { name: "query_usage", arguments: '{"period":' } },
              { index: 1, function: { name: "_chart" } },
            ],
          },
        },
      ],
    },
    {
      choices: [
        {
          delta: { tool_calls: [{ index: 0, function: { name: "query_usage", arguments: '"today"}' } }] },
          finish_reason: "tool_calls",
        },
      ],
      usage: { prompt_tokens: 3 },
    },
  ];
  const lines = events.map((e) => `data: ${JSON.stringify(e)}`);
  const server = http.createServer((r, res) => {
    r.resume();
    r.on("end", () => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(
        lines
          .slice(0, -1)
          .map((x) => `${x}\n\n`)
          .join("") + lines.at(-1),
      );
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const m = new Magpie({ localAddr: `127.0.0.1:${server.address().port}` });
    const out = await m.chatStream({ model: "m", messages: [{ role: "user", content: "hi" }] });
    assert.equal(out.text, "Checking first");
    assert.deepEqual(
      out.toolCalls.map((x) => [x.function.name, x.function.arguments]),
      [
        ["query_usage", '{"period":"today"}'],
        ["render_chart", "{}"],
      ],
    );
    assert.equal(out.finishReason, "tool_calls");
    assert.deepEqual(out.usage, { prompt_tokens: 3 });
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("ai-chat sends the screen snapshot to the model only as a redacted system message, not in the user bubble", async () => {
  let sent = null;
  const magpie = stubMagpie({
    models: async () => ["claude-sonnet-5-5"],
    chatStream: async ({ model, messages }) => {
      sent = messages.map((m) => ({ ...m }));
      return {
        text: "OK",
        toolCalls: [],
        finishReason: "stop",
        model,
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      };
    },
  });
  const { request, close } = await listenServer({ magpie, ledger: ledgerOf([req(recentToday(2 * HOUR))]) });
  try {
    const token = stateOf((await request("GET", "/?view=ai")).body).token;
    const sse = await request("POST", `/?format=ai-chat&token=${token}`, {
      headers: { Origin: "null" },
      body: {
        ask: "Why is this high?",
        am: "claude-sonnet-5-5",
        viewport: "View: Overview, error contains sk-secret999999",
      },
    });
    const done = JSON.parse(sse.body.match(/event: done\ndata: ([^\n]+)/)[1]);
    const snapshot = sent.find((m) => m.role === "system" && m.content.startsWith("[User's current screen snapshot]"));
    assert.ok(snapshot?.content.includes("sk-***"));
    assert.ok(!JSON.stringify(sent).includes("sk-secret999999"));
    assert.equal(sent[sent.indexOf(snapshot) + 1].content, "Why is this high?");
    assert.deepEqual(
      done.thread.items.filter((x) => x.role === "user").map((x) => x.text),
      ["Why is this high?"],
    );
  } finally {
    await close();
  }
});

test("sandbox navigation with in-place co-view (coai=1&run=1) stays on the current view and builds a full-page pivot snapshot", async () => {
  let sent = null;
  const magpie = stubMagpie({
    models: async () => ["claude-sonnet-5-5"],
    chatStream: async ({ model, messages }) => {
      sent = messages.map((m) => ({ ...m }));
      return {
        text: "Saw the analysis matrix",
        toolCalls: [],
        finishReason: "stop",
        model,
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      };
    },
  });
  // Route ids keep the two calls apart in the first hour of the day, when recentToday puts both at
  // midnight: rows without one are told apart by their time and tokens.
  const rows = [
    req(recentToday(2 * HOUR), {
      route_id: 1,
      callerKeyId: "ka",
      callerKeyName: "team-a",
      model: "claude-opus-5-5",
      cost: 12.5,
    }),
    req(recentToday(), { route_id: 2, callerKeyId: "kb", callerKeyName: "team-b", model: "gemini-4-neon", cost: 3.25 }),
  ];
  const { request, close } = await listenServer({ magpie, ledger: ledgerOf(rows) });
  try {
    const first = stateOf((await request("GET", "/?view=analysis")).body);
    assert.equal(first.aiMeta.model, "claude-sonnet-5-5");
    assert.deepEqual(first.aiMeta.models, ["claude-sonnet-5-5"]);

    const nav = await request(
      "GET",
      `/?view=analysis&lang=en&coai=1&run=1&token=${first.token}&am=claude-sonnet-5-5&ask=${encodeURIComponent("What do you see")}`,
    );
    assert.equal(nav.status, 303);
    const loc = nav.headers.location || "";
    assert.ok(
      loc.includes("view=analysis"),
      `should stay on the analysis view instead of switching to ai, got: ${loc}`,
    );
    assert.ok(loc.includes("coai=1") && loc.includes("thread="));

    const landed = stateOf((await request("GET", `/${loc}`)).body);
    assert.equal(landed.view, "analysis");
    assert.ok(landed.coAiThread?.id);
    const snapshot = sent?.find((m) => m.role === "system" && m.content.startsWith("[User's current screen snapshot]"));
    assert.ok(snapshot, "the server should inject a full-page analysis snapshot");
    assert.ok(snapshot.content.includes("Row dimension: Gateway key"));
    assert.ok(snapshot.content.includes("team-a") && snapshot.content.includes("$12.50"));
    assert.ok(!snapshot.content.includes("row total $0,"));
  } finally {
    await close();
  }
});

test("sandboxed iframe (Origin: null) calling the JSON endpoint gets CORS headers allowing credentials; without a token it gets a readable token_expired refusal", async () => {
  const { request, close } = await listenServer({
    magpie: stubMagpie({ models: async () => ["claude-sonnet-5-5"] }),
    ledger: ledgerOf([req(recentToday(2 * HOUR), { callerKeyName: "team-a", cost: 4.5 })]),
  });
  try {
    const token = stateOf((await request("GET", "/?view=usage")).body).token;
    const ok = await request("GET", `/?view=anomalies&format=json&token=${token}`, {
      headers: { Origin: "null" },
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers["access-control-allow-origin"], "null");
    assert.equal(ok.headers["access-control-allow-credentials"], "true");
    const denied = await request("GET", "/?view=anomalies&format=json", {
      headers: { Origin: "null" },
    });
    assert.equal(denied.status, 403);
    assert.equal(denied.headers["access-control-allow-origin"], "null");
    assert.equal(JSON.parse(denied.body).code, "token_expired");
  } finally {
    await close();
  }
});

test("a page keeps working across a service restart when the token is carried over", async () => {
  const apiToken = "0123456789abcdef0123456789abcdef";
  const opts = () => ({
    apiToken,
    magpie: stubMagpie(),
    ledger: ledgerOf([req(recentToday(2 * HOUR), { callerKeyName: "team-a", cost: 1 })]),
  });
  const first = await listenServer(opts());
  let token;
  try {
    token = stateOf((await first.request("GET", "/?view=usage")).body).token;
  } finally {
    await first.close();
  }
  assert.equal(token, apiToken);
  const second = await listenServer(opts());
  try {
    const res = await second.request("GET", `/?view=usage&format=json&token=${token}`, {
      headers: { Origin: "null" },
    });
    assert.equal(res.status, 200);
  } finally {
    await second.close();
  }
});
