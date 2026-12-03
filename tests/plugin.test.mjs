import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import zlib from "node:zlib";
import { AiStore, pickDefaultModel, resolveAction, trimMessages } from "../src/server/ai/index.ts";
import { build } from "../src/server/build.ts";
import { ConfigStore, maskKey, normalizeUrl } from "../src/server/config.ts";
import { Ledger } from "../src/server/ledger.ts";
import { localDate, Magpie } from "../src/server/magpie.ts";
import { baseCss, createServer, renderPage, tokenCss } from "../src/server/server.ts";
import { OTHER, pivot, select, series, total, windowOf } from "../src/server/stats.ts";
import { buildChartView, executePendingAction, executeReadTool, planWriteAction } from "../src/server/tools/index.ts";
import {
  buildAccountLookup,
  buildCopyPacket,
  pace,
  parseFilter,
  previousWindow,
  quotaBurn,
} from "../src/server/views/index.ts";

/** 记录收到的请求头，按路径返回预设的 JSON。 */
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

test("管理接口的请求不带 Origin 和 Sec-Fetch-*，key 只发给管理接口", async () => {
  const m = await fakeMagpie({ "admin/gateway-keys": { keys: [] }, "usage/requests": { calls: 0 } });
  try {
    const magpie = new Magpie({ key: "k-1", localAddr: m.addr });
    await magpie.gatewayKeys();
    await magpie.requests({ period: "today" });
    const admin = m.seen.find((s) => s.url.includes("admin/"));
    const usage = m.seen.find((s) => s.url.includes("usage/"));
    assert.equal(admin.headers.authorization, "Bearer k-1");
    assert.ok(!Object.keys(admin.headers).some((h) => h === "origin" || h.startsWith("sec-fetch")));
    // 受模型限制的 key 调用用量接口只能看到它自己的请求，本机读用量时不带 key。
    assert.equal(usage.headers.authorization, undefined);
  } finally {
    await m.close();
  }
});

test("读其他电脑上的 magpie 时每个接口都带 key", async () => {
  const m = await fakeMagpie({ "usage/requests": { calls: 0 } });
  try {
    const magpie = new Magpie({ url: `http://${m.addr}/`, key: "k-2" });
    await magpie.requests({ period: "today" });
    assert.equal(m.seen[0].headers.authorization, "Bearer k-2");
  } finally {
    await m.close();
  }
});

test("缓存过期后先返回旧值，后台取到新值后再替换", async () => {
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
/** 今天之内、不晚于此刻的时间戳：默认一小时前，凌晨运行时不早于今天 0 点，按「今天」筛选的用例因此与运行时刻无关。 */
const recentToday = (ago = HOUR) => {
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  return Math.max(Date.now() - ago, midnight.getTime());
};
const at = (day, hh = 12, mm = 0) =>
  new Date(`${day}T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:00`).getTime();
let seq = 0;
/** 请求接口的一行。 */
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

/** 已经读好的账本。 */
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

/** 首屏 HTML 里 <script id="state"> 的数据。 */
const stateOf = (html) => JSON.parse(html.match(/<script id="state" type="application\/json">([\s\S]*?)<\/script>/)[1]);

/**
 * 在一个空闲端口上启动服务。createServer 只接受发往自身端口的 Host，因此先占一个端口拿到号再用它创建。
 * 返回 request(method, path, { headers, body }) 和 close()。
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

test("账本按记录标识合并：同一请求被 magpie 改写时原地更新，不重复计", () => {
  const l = ledgerOf([]);
  const t = recentToday();
  const a = req(t, { route_id: "same", out: 0, cost: 0 });
  assert.equal(l.merge([a, req(t + 1000)]), 2);
  const v = l.version;
  assert.equal(l.merge([a]), 0);
  assert.equal(l.version, v);
  assert.equal(l.merge([{ ...a, out: 300, cost: 2 }]), 1);
  assert.equal(l.all().length, 2);
  assert.equal(l.all()[0].cost, 2);
});

test("启动时从今天往前逐天读，不超过保留天数，每天翻页读完", async () => {
  const now = at("2026-12-03");
  const asked = [];
  const page = async (period, offset) => {
    asked.push(`${period}@${offset}`);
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

test("整天重取时去掉 magpie 那天已经没有的记录；超出保留期的在定时整理时丢掉", async () => {
  let now = at("2026-12-03", 20);
  const keep = req(at("2026-12-03", 9));
  const gone = req(at("2026-12-03", 10));
  const old = req(at("2026-12-01", 10));
  const day = { "2026-12-03": [keep, gone], "2026-12-02": [], "2026-12-01": [old] };
  const l = new Ledger({
    page: async (period) =>
      period === "all" ? { series: [{ time: "2026-12-01" }] } : { rows: day[period.slice(0, 10)] || [] },
    now: () => now,
    keepDays: 3,
  });
  await l.initial();
  assert.equal(l.status().rows, 3);
  day["2026-12-03"] = [keep];
  await l.refetchDay("2026-12-03");
  assert.deepEqual(
    l.all().map((r) => r.t),
    [Date.parse(old.t), Date.parse(keep.t)],
  );
  now = at("2026-12-04", 9);
  await l.sweep();
  assert.deepEqual([l.all().length, l.oldest], [1, "2026-12-02"]);
});

test("启动时读取失败（magpie 还没起来）后，下一次定时读取重新开始", async () => {
  let up = false;
  const l = new Ledger({
    page: async (period) => {
      if (!up) throw new Error("ECONNREFUSED");
      return period === "all" ? { series: [] } : { rows: [req(Date.now() - 1000)] };
    },
  });
  await l.initial();
  assert.deepEqual([l.ready, l.error], [false, "ECONNREFUSED"]);
  up = true;
  await l.poll();
  assert.deepEqual([l.ready, l.error, l.status().rows], [true, "", 1]);
});

test("副本：重启后载入上次保存的记录，只补读保存前一天到今天；来源不同时不载入", async () => {
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const dir = await fs.mkdtemp(`${os.tmpdir()}/ledger-test-`);
  try {
    const file = `${dir}/requests.json.gz`;
    let now = at("2026-12-03", 20);
    const old = req(at("2026-11-30", 9), { err: "bad sk-abcdefghijk", status: 502, rejected: false });
    const first = new Ledger({
      file,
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
      file,
      source: "local",
      now: () => now,
      keepDays: 10,
      page: async (period) => {
        asked.push(period);
        return { rows: period.startsWith("2026-12-05") ? [fresh] : [] };
      },
    });
    await second.initial();
    assert.deepEqual(asked, [
      "2026-12-05..2026-12-05",
      "2026-12-04..2026-12-04",
      "2026-12-03..2026-12-03",
      "2026-12-02..2026-12-02",
    ]);
    const [a, b] = second.all();
    assert.deepEqual(
      [a.t, a.err, a.status, a.priced, a.rejected, a.day, second.oldest],
      [Date.parse(old.t), "bad sk-***", 502, true, false, "2026-11-30", "2026-11-30"],
    );
    assert.equal(b.t, Date.parse(fresh.t));
    const other = new Ledger({
      file,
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

test("合计：本地拦截的不进用量，中断和失败分开计，耗时只算成功的", () => {
  const t = Date.now();
  const rows = ledgerOf([
    req(t, { cost: 2, ms: 3000, ttft_ms: 1000, out: 100 }),
    req(t + 1, { status: 502, err: "bad gateway", cost: 0, ms: 9000 }),
    req(t + 2, { status: 499, err: "agent_canceled", cost: 0.5 }),
    req(t + 3, { provider: "", status: 429, rejected: true, cost: 0 }),
  ]).all();
  const s = total(rows);
  assert.deepEqual([s.calls, s.errors, s.canceled, s.rejected, s.cost], [3, 1, 1, 1, 2.5]);
  assert.equal(s.avgMs, 3000);
  assert.equal(s.tps, 50);
  assert.equal(s.hitRate, 80 / 100);
});

test("窗口左闭右开，筛选按维度取值比较", () => {
  const l = ledgerOf([
    req(at("2026-12-02", 23, 59)),
    req(at("2026-12-03", 0)),
    req(at("2026-12-03", 1), { model: "m2" }),
  ]);
  const win = windowOf({ range: "custom", from: "2026-12-03", to: "2026-12-03" }, at("2026-12-05"));
  assert.equal(select(l.all(), win).length, 2);
  assert.equal(select(l.all(), win, { model: "m2" }).length, 1);
  assert.equal(select(l.all(), win, { account: "claude/x@a", model: "m1" }).length, 1);
});

test("按小时的序列包含没有请求的小时", () => {
  const l = ledgerOf([req(at("2026-12-03", 1, 30)), req(at("2026-12-03", 4, 10), { callerKeyId: "k2" })]);
  const s = series(l.all(), { start: at("2026-12-03", 0), end: at("2026-12-03", 6) }, ["callerKey"]);
  assert.equal(s.bucket, "hour");
  assert.deepEqual(
    s.buckets.map((b) => b.calls),
    [0, 1, 0, 0, 1, 0],
  );
  assert.deepEqual(Object.keys(s.buckets[4].callerKey), ["k2"]);
});

test("透视：超出的行和列合为「其他」，比率由合并后的累加器重新算；时间列按时间排且不截断", () => {
  const t = recentToday();
  const rows = ledgerOf([
    req(t, { model: "a", cost: 5, in: 0, cache_read: 100, cache_write: 0 }),
    req(t + 1, { model: "b", cost: 3, in: 100, cache_read: 0, cache_write: 0 }),
    req(t + 2, { model: "c", cost: 1, in: 100, cache_read: 100, cache_write: 0, callerKeyId: "k2" }),
  ]).all();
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
    ledgerOf([req(at("2026-12-03")), req(at("2026-12-01")), req(at("2026-12-02"))]).all(),
    "model",
    "day",
    { maxCols: 1 },
  );
  assert.deepEqual(
    byDay.columns.map((c) => c.id),
    ["2026-12-01", "2026-12-02", "2026-12-03"],
  );
});

test("上一段时间：今天比昨天同时段，7 天比前 7 天，自定义比前面同样长的一段", () => {
  const now = new Date().setHours(13, 20, 0, 0);
  const prev = (ui) => previousWindow(ui, windowOf(ui, now), now);
  const today = prev({ range: "today" });
  assert.deepEqual([today.end, today.label], [now - 24 * HOUR, "昨天同时段"]);
  assert.equal(prev({ range: "7d" }).end, windowOf({ range: "7d" }, now).start);
  const custom = prev({ range: "custom", from: "2026-11-10", to: "2026-11-12" });
  assert.deepEqual([custom.start, custom.label], [at("2026-11-07", 0), "前 3 天"]);
  assert.equal(prev({ range: "all" }), null);
});

test("账本后台拉取未完成时不阻塞页面，直接按已有记录返回正常视图", async () => {
  const l = new Ledger({ page: async () => ({ rows: [] }) });
  const s = await build(stubMagpie(), l, "overview", new URLSearchParams());
  assert.ok(s.data?.kpi);
  assert.equal(s.ledger.ready, false);
});

test("总览：只在筛选都是 magpie 认得的维度时向它要请求数，带同样的筛选", async () => {
  const asked = [];
  const magpie = stubMagpie({
    requests: async (f) => {
      asked.push(f);
      return { calls: 7, errors: 1, canceled: 0, retried: 2 };
    },
  });
  const l = ledgerOf([req(recentToday(), { effort: "high" }), req(recentToday() + 1, { model: "m2" })]);
  const a = await build(magpie, l, "overview", new URLSearchParams("period=7d&account=claude/x@a"));
  assert.deepEqual(asked, [{ period: "7d", account: "x@a" }]);
  assert.deepEqual([a.data.counts.calls, a.data.kpi.calls], [7, 2]);
  const b = await build(magpie, l, "overview", new URLSearchParams("period=7d&effort=high"));
  assert.equal(asked.length, 1);
  assert.deepEqual([b.data.counts, b.data.kpi.calls], [null, 1]);
});

test("多维分析：点「其他」行只看没有单独列出的取值", async () => {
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

test("失败与重试：同一原因跨 Key 归为一组，数字不参与区分；默认不含客户端中断", async () => {
  const t = recentToday();
  const l = ledgerOf([
    req(t, { status: 429, err: "limit, resets in 3h (sk-zyxwvutsrqp)", callerKeyId: "k1" }),
    req(t + 1000, { status: 429, err: "limit, resets in 2h (sk-abcdefghijk)", callerKeyId: "k2", callerKeyName: "K2" }),
    req(t + 2000, { status: 404, err: "unknown model", provider: "", rejected: true, callerKeyId: "k2" }),
    req(t + 3000, { status: 499, err: "agent_canceled", callerKeyId: "" }),
    req(t + 4000),
  ]);
  const magpie = stubMagpie({
    requests: async (_f, extra) =>
      extra?.retried ? { total: 2, rows: [req(t, { model: "m9" }), req(t + 1, { status: 502, err: "bad" })] } : {},
  });
  const d = (await build(magpie, l, "anomalies", new URLSearchParams("period=7d"))).data;
  assert.deepEqual(d.counts, { problems: 3, error: 2, rejected: 1, canceled: 1, retried: 2, retriedOk: 1 });
  assert.deepEqual(
    d.groups.map((g) => [g.kind, g.count]),
    [
      ["error", 2],
      ["rejected", 1],
    ],
  );
  const g = d.groups[0];
  assert.deepEqual(
    [g.message, g.keys.n, g.accounts.top[0].id, g.active],
    ["limit, resets in 2h (sk-***)", 2, "claude/x@a", true],
  );
  assert.equal(
    g.series.reduce((a, b) => a + b, 0),
    2,
  );
  assert.equal(d.failureRate, 2 / 4);
  const one = (await build(magpie, l, "anomalies", new URLSearchParams(`period=7d&group=${encodeURIComponent(g.id)}`)))
    .data;
  assert.deepEqual([one.groups.length, one.shownTotal, one.group.parts.callerKey.length], [2, 2, 2]);
  const canceled = (await build(magpie, l, "anomalies", new URLSearchParams("period=7d&kind=canceled"))).data;
  assert.equal(canceled.groups[0].keys.top[0].id, "none");
  const retried = (await build(magpie, l, "anomalies", new URLSearchParams("period=7d&kind=retried"))).data;
  assert.deepEqual(retried.groups.map((x) => x.message).sort(), ["bad", "重试后成功"]);
});

test("账号视图按 Key 筛选时只列出这个 Key 用过的账号，费用是它在该账号上的那一份", async () => {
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

test("额度窗口：剩余少或明显快于时间进度时提示", () => {
  const now = Date.parse("2026-12-03T12:00:00+08:00");
  const w = (used, since, reset) => ({ name: "7 days", used, resetsAt: reset, holds: { since } });
  assert.equal(pace(w(90, "2026-12-01T00:00:00+08:00", "2026-12-08T00:00:00+08:00"), now).status, "danger");
  assert.equal(pace(w(60, "2026-12-03T00:00:00+08:00", "2026-12-10T00:00:00+08:00"), now).status, "warn");
  assert.equal(pace(w(20, "2026-12-01T00:00:00+08:00", "2026-12-08T00:00:00+08:00"), now).status, "ok");
});

test("时间范围换成 magpie 原生的 period：日期区间、带时刻的区间和最近 N 小时", () => {
  const q = (s, now) => parseFilter(new URLSearchParams(s), now);
  const y = localDate(-1);
  assert.deepEqual(q("period=yesterday&callerKey=a").api, { period: `${y}..${y}`, callerKey: "a" });
  assert.equal(q("period=24h").api.period, "last:24h");
  assert.equal(q("period=hours&hours=6").api.period, "last:6h");
  assert.equal(q("period=hours&hours=0").ui.range, "today");
  assert.equal(q(`period=day&day=${localDate(-40)}`).api.period, `${localDate(-40)}..${localDate(-40)}`);
  assert.equal(
    q(`period=custom&from=${localDate(-9)}&to=${localDate(-2)}&fromAt=09:00&toAt=18:30`).api.period,
    `${localDate(-9)}T09:00..${localDate(-2)}T18:30`,
  );
  assert.equal(q(`period=custom&from=${localDate(-2)}&to=${localDate(-9)}`).ui.range, "today");
  assert.equal(q(`period=custom&from=${localDate(-2)}&to=${localDate(-2)}&fromAt=12:00&toAt=11:00`).ui.range, "today");
  assert.equal(q(`period=custom&from=${localDate(0)}&to=${localDate(1)}`).ui.range, "today");
  assert.deepEqual(q("period=all").api, { period: "all" });
  assert.deepEqual(q("period=bogus").api, { period: "today" });
});

test("今晚从最近的 18:00 起；还没到 18:00 时从昨天 18:00 起，并在零点分开", () => {
  const at = (h, m = 0) => new Date().setHours(h, m, 0, 0);
  const evening = parseFilter(new URLSearchParams("period=tonight"), at(21, 5));
  assert.equal(evening.api.period, `${localDate(0)}T18:00..${localDate(0)}`);
  assert.equal(evening.ui.split, undefined);
  const night = parseFilter(new URLSearchParams("period=tonight"), at(2, 30));
  assert.equal(night.api.period, `${localDate(-1, at(2, 30))}T18:00..${localDate(0, at(2, 30))}`);
  assert.equal(night.ui.split, at(0));
});

test("页面数据里的 </script> 不会提前结束脚本", () => {
  const html = renderPage({ view: "overview", error: "</script><script>alert(1)</script>" });
  const state = html.match(/<script id="state" type="application\/json">([\s\S]*?)<\/script>/)[1];
  assert.equal(JSON.parse(state).error, "</script><script>alert(1)</script>");
});

test("基础样式里的 </style> 不会结束样式块，数据里的占位符文本不会被替换", () => {
  const css = baseCss(Buffer.from(":where(html){color:red}</style><script>alert(1)</script>").toString("base64"));
  const html = renderPage({ view: "overview", error: "/*SCRIPT*/" }, css);
  const style = html.match(/<style data-magpie="base">([\s\S]*?)<\/style>/)[1];
  assert.ok(style.startsWith(":where(html){color:red}"));
  assert.ok(!style.includes("<"));
  const state = html.match(/<script id="state" type="application\/json">([\s\S]*?)<\/script>/)[1];
  assert.equal(JSON.parse(state).error, "/*SCRIPT*/");
});

test("只回答发往本机地址的请求", async () => {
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

test("只接受沙箱页面和本服务自身的跨域来源，其他网站的请求被拒绝且拿不到页面", async () => {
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

test("单 Key 详情的最近失败保持真实类型，不会把数组下标当类型", async () => {
  const t = recentToday();
  const l = ledgerOf([
    req(t, { callerKeyId: "k1", status: 502, err: "upstream down" }),
    req(t + 1000, { callerKeyId: "k1", provider: "", status: 404, rejected: true, err: "unknown model" }),
    req(t + 2000, { callerKeyId: "k1", status: 499, err: "agent_canceled" }),
  ]);
  const d = (await build(stubMagpie(), l, "overview", new URLSearchParams("period=7d&callerKey=k1"))).data;
  assert.deepEqual(
    d.key.failed.map((e) => e.kind),
    ["canceled", "rejected", "error"],
  );
});

test("总览输出顶部预警与较上周期的 Key 费用对比", async () => {
  const now = Date.now();
  const l = ledgerOf([
    req(now - 36 * HOUR, { callerKeyId: "k1", cost: 4 }),
    req(now - 30 * 60000, { callerKeyId: "k1", cost: 10, status: 502, err: "err" }),
    req(now - 20 * 60000, { callerKeyId: "k1", cost: 0, status: 502, err: "err" }),
    req(now - 10 * 60000, { callerKeyId: "k1", cost: 0, status: 502, err: "err" }),
  ]);
  const magpie = stubMagpie({
    quotas: async () => ({ data: [{ provider: "claude", user: "a@x", windows: [{ name: "7 days", used: 90 }] }] }),
  });
  const d = (await build(magpie, l, "overview", new URLSearchParams("period=24h"))).data;
  assert.equal(d.alerts.length, 2);
  assert.equal(d.alerts[0].level, "danger");
  assert.equal(d.alerts[1].level, "warn");
  assert.equal(d.keys[0].prevCost, 4);
});

test("明细与会话：按会话聚合排行，并支持按费用/缓存写排序与搜索", async () => {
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
  const s = (await build(stubMagpie(), l, "requests", new URLSearchParams("period=7d&mode=sessions"))).data;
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

test("额度消耗历史：高速消耗早于重置时给出触顶预测，缓慢消耗不误报", () => {
  const now = Date.parse("2026-12-03T12:00:00+08:00");
  const reset = "2026-12-04T12:00:00+08:00";
  const fast = quotaBurn(
    [
      { at: "2026-12-03T10:00:00+08:00", left: 50, resetsAt: reset },
      { at: "2026-12-03T12:00:00+08:00", left: 20, resetsAt: reset },
    ],
    reset,
    now,
  );
  assert.ok(fast.etaAt);
  assert.deepEqual(fast.curve, [50, 80]);
  const slow = quotaBurn(
    [
      { at: "2026-12-03T10:00:00+08:00", left: 90, resetsAt: reset },
      { at: "2026-12-03T12:00:00+08:00", left: 88, resetsAt: reset },
    ],
    reset,
    now,
  );
  assert.equal(slow.etaAt, null);
});

test("账号视图标出已停用/已移除状态、近 1 小时报错和消耗曲线", async () => {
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
    accounts: async () => ({ data: [{ provider: "claude", user: "live@x", on: true, label: "主账号" }] }),
    quotasHistory: async () => ({
      data: [
        {
          provider: "claude",
          user: "live@x",
          lines: [
            {
              name: "7 days",
              points: [
                { at: new Date(now - 2 * HOUR).toISOString(), left: 60, resetsAt: reset },
                { at: new Date(now).toISOString(), left: 30, resetsAt: reset },
              ],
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
  assert.equal(live.alias, "主账号");
  assert.equal(live.recentErrors, 3);
  assert.deepEqual(live.quota.curve, [40, 70]);
  assert.ok(live.quota.etaAt);
  assert.equal(gone.state, "removed");
});

test("JSON 接口校验随机令牌并按账本版本省略 lists，无令牌返回 403 且无 CORS", async () => {
  const l = ledgerOf([req(Date.now() - 1000)]);
  const server = createServer({ magpie: stubMagpie(), ledger: l, port: 0, source: "test" });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  // 测试里 port 为 0，新建一个绑定真实端口的 server 测试 Host 校验与 token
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

    const page = await fetchRaw("/");
    const state = JSON.parse(page.body.match(/<script id="state" type="application\/json">([\s\S]*?)<\/script>/)[1]);
    assert.ok(state.token);

    const ok = await fetchRaw(`/?format=json&token=${state.token}&lv=${state.ledgerVersion}`, { Origin: "null" });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers["access-control-allow-origin"], "null");
    const json = JSON.parse(ok.body);
    assert.equal(json.lists, undefined);
    assert.equal(json.token, undefined);
  } finally {
    await new Promise((r) => s2.close(r));
  }
});

test("AI 助手：只读调查工具、白名单写操作卡片、POST SSE、批量确认、删除与重启恢复", async () => {
  assert.equal(pickDefaultModel(["foo", "claude-haiku-5-5", "claude-sonnet-5-5"]), "claude-sonnet-5-5");
  assert.equal(pickDefaultModel(["foo", "bar"], "bar"), "bar");

  // trimMessages 保留 system 且不会截断在孤立的 tool 消息上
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
    req(t, { session: "sess-1", callerKeyId: "k1", callerKeyName: "测试Key", model: "claude-opus-5-5", cost: 12 }),
    req(t + 1000, {
      callerKeyId: "k2",
      callerKeyName: "其他Key",
      providerAccount: "expired@a",
      status: 502,
      err: "bad key sk-secret12345678",
      cost: 0,
    }),
  ]);
  const stub = stubMagpie({
    hasAdmin: true,
    gatewayKeys: async () => ({
      keys: [{ id: "k1", name: "测试Key", limits: [], accounts: [], models: null, spend: {} }],
    }),
    accountGroups: async () => ({ groups: [] }),
    trace: async () => ({
      now: new Date().toISOString(),
      lifted: { "claude@x@a": futureCooldown, "claude@expired@a": pastCooldown },
      routes: [],
    }),
  });

  // 账号视图标出活跃冷却，并过滤已过期冷却
  const ac = (await build(stub, l, "accounts", new URLSearchParams("period=7d"))).data;
  const activeAcc = ac.accounts.find((a) => a.account === "x@a");
  const expiredAcc = ac.accounts.find((a) => a.account === "expired@a");
  assert.equal(activeAcc.cooldownUntil, futureCooldown);
  assert.equal(expiredAcc.cooldownUntil, null);

  // 数据包脱敏
  const pktText = await buildCopyPacket({
    magpie: stub,
    ledger: l,
    api: { period: "today" },
    ui: { range: "today" },
    win: { start: t - 1000, end: Date.now() },
  });
  assert.ok(!pktText.includes("sk-secret12345678"));
  assert.ok(pktText.includes("sess-1"));

  // 只读工具支持按 Key 名称解析 & 写操作双参数顺序执行
  const usageByName = await executeReadTool(
    "query_usage",
    { period: "today", callerKey: "测试Key" },
    { magpie: stub, ledger: l, bin: "" },
  );
  assert.equal(usageByName.kpi.costUsd, 12);
  const plan = await planWriteAction(
    "set_key_limit",
    { keyId: "测试Key", action: "add", period: "day", cost: 200, reason: "控预算" },
    { magpie: stub },
  );
  assert.deepEqual(plan.cliArgs, ["gateway-key", "limit", "k1", "add", "day", "--cost", "200"]);
  const bothConc = await planWriteAction(
    "set_key_concurrency",
    { keyId: "测试Key", concurrency: "4", sessions: "2", reason: "限并发" },
    { magpie: stub },
  );
  assert.equal(bothConc.cliCommands.length, 2);
  const bothExec = await executePendingAction(bothConc, { magpie: stub, bin: "/bin/echo" });
  assert.equal(bothExec.ok, true);
  assert.ok(bothExec.output.includes("concurrency k1 4") && bothExec.output.includes("sessions k1 2"));
  await assert.rejects(() =>
    planWriteAction(
      "set_magpie_setting",
      { action: "set", key: "badSecretKey", value: "1", reason: "x" },
      { magpie: stub },
    ),
  );

  // 端到端测试：POST SSE -> 工具调用(含明细) -> 多张待确认卡片 -> 单条/批量执行 -> 重启恢复 -> 删除对话
  let turnStep = 0;
  const magpie = stubMagpie({
    hasAdmin: true,
    gatewayKeys: async () => ({
      keys: [{ id: "k1", name: "测试Key", limits: [], accounts: [], models: null, spend: {} }],
    }),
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
              function: { name: "query_usage", arguments: JSON.stringify({ period: "today", callerKey: "测试Key" }) },
            },
            {
              id: "tc2",
              type: "function",
              function: {
                name: "set_key_limit",
                arguments: JSON.stringify({
                  keyId: "测试Key",
                  action: "add",
                  period: "day",
                  cost: 300,
                  reason: "防超支",
                }),
              },
            },
            {
              id: "tc3",
              type: "function",
              function: {
                name: "set_key_concurrency",
                arguments: JSON.stringify({ keyId: "测试Key", concurrency: "3", reason: "控并发" }),
              },
            },
          ],
          finishReason: "tool_calls",
          model,
          usage: { prompt_tokens: 80, completion_tokens: 30 },
        };
      }
      const reply = "已查清用量并准备好 2 张卡片，请确认。";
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
  const srv = createServer({ magpie, ledger: l, port, source: "test", magpieBin: "/bin/echo", aiFile });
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

    // POST 长文本 SSE
    const sse = await fetchRaw(
      `/?format=ai-chat&token=${st.token}`,
      { Origin: "null", "Content-Type": "text/plain;charset=UTF-8" },
      JSON.stringify({ am: "claude-sonnet-5-5", ask: `帮我设限额和并发 ${"x".repeat(2500)}` }),
    );
    assert.equal(sse.status, 200);
    assert.ok(sse.body.includes("event: tool"));
    assert.ok(sse.body.includes("event: action"));
    const done = JSON.parse(sse.body.match(/event: done\ndata: ([^\n]+)/)[1]);
    savedTid = done.thread.id;
    const toolItem = done.thread.items.find((x) => x.role === "tool");
    assert.ok(toolItem.detail?.includes("costUsd"));
    const actItems = done.thread.items.filter((x) => x.role === "action");
    assert.equal(actItems.length, 2);

    // 批量确认执行 2 张卡片
    const batchRes = await fetchRaw(`/?format=ai-batch-action&token=${st.token}&thread=${savedTid}&approve=1`, {
      Origin: "null",
    });
    assert.equal(batchRes.status, 200);
    const batchJson = JSON.parse(batchRes.body);
    assert.equal(batchJson.ok, 2);
    assert.equal(batchJson.failed, 0);

    // 纯导航 303 模式（兼容 Cloudflare Access）
    const navRun = await fetchRaw(
      `/?view=ai&run=1&am=claude-sonnet-5-5&ask=${encodeURIComponent("再查一次")}&token=${encodeURIComponent(st.token)}`,
    );
    assert.equal(navRun.status, 303);
    assert.ok(navRun.headers.location.includes("thread="));
  } finally {
    await new Promise((r) => srv.close(r));
  }

  // 验证重启后仍能从 aiFile 恢复历史对话、已执行的操作卡片，并可删除对话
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

test("第 2 步增强：实时流量分段、高耗会话目录关联、账号多窗口、新增写工具与流式 HTML 推送", async () => {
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
          order: [{ who: "x@a", used: 78, pace: 2.1 }],
          left: [{ who: "y@b", used: 30, held: true }],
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

  // 高耗会话关联 trace 的 folder
  const sessRes = await build(stub, l, "requests", new URLSearchParams("mode=sessions"));
  assert.equal(sessRes.data.sessions[0].folder, "projects/app");
  assert.equal(sessRes.data.liveCount, 1);

  // 实时流量分段返回进行中请求、活跃冷却和 Prompt 拆解
  const liveRes = await build(stub, l, "requests", new URLSearchParams("mode=live"));
  assert.equal(liveRes.data.mode, "live");
  assert.equal(liveRes.data.live.inFlight.length, 1);
  assert.equal(liveRes.data.live.cooldowns.length, 1);
  assert.equal(liveRes.data.live.routes[0].prompt.parts[0].kind, "files");

  // 账号视图返回完整 windows 列表
  const acRes = await build(stub, l, "accounts", new URLSearchParams("period=today"));
  assert.equal(acRes.data.accounts[0].windows.length, 2);

  // 新增写工具规划校验
  const accLim = await planWriteAction(
    "set_key_limit",
    { keyId: "K1", action: "account", account: "claude/x@a", window: "7 days", stopAt: 80, reason: "保号" },
    { magpie: stub },
  );
  assert.deepEqual(accLim.cliArgs, [
    "gateway-key",
    "limit",
    "k1",
    "add",
    "account",
    "--account",
    "claude/x@a",
    "--window",
    "7 days",
    "--stop-at",
    "80",
  ]);
  const issueKey = await planWriteAction(
    "manage_gateway_key",
    { action: "issue", ttl: "24h", name: "temp-ci", cost: 10, readOnly: true, reason: "临时访问" },
    { magpie: stub },
  );
  assert.deepEqual(issueKey.cliArgs, [
    "gateway-key",
    "issue",
    "--ttl",
    "24h",
    "--name",
    "temp-ci",
    "--cost",
    "10",
    "--read-only",
  ]);
  const fb = await planWriteAction(
    "set_provider_fallback",
    { providerId: "claude", fallbacks: ["openrouter/claude-sonnet"], reason: "容灾" },
    { magpie: stub },
  );
  assert.deepEqual(fb.cliArgs, ["provider", "fallback", "claude", "openrouter/claude-sonnet"]);

  // 流式 HTML 推送（零刷新闪烁）验证：运行中的 thread 打开 HTML 页时直接附带 __aiEv 脚本推送直至 done
  const slowMagpie = stubMagpie({
    models: async () => ["claude-sonnet-5-5"],
    chatStream: async ({ model, onDelta }) => {
      await new Promise((r) => setTimeout(r, 80));
      onDelta("流式");
      await new Promise((r) => setTimeout(r, 40));
      onDelta("到达");
      return {
        text: "流式到达",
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
      `/?view=ai&run=1&am=claude-sonnet-5-5&ask=${encodeURIComponent("测试流式HTML")}&token=${encodeURIComponent(token)}`,
    );
    assert.equal(r303.status, 303);
    const streamed = await get(`/${r303.headers.location}`);
    assert.equal(streamed.status, 200);
    assert.equal(streamed.headers["x-accel-buffering"], "no");
    assert.ok(streamed.body.includes("window.__aiEv"));
    assert.ok(streamed.body.includes("流式到达"));
    assert.ok(streamed.body.includes("</body>") && streamed.body.includes("</html>"));
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test("账号别名映射、render_chart 数据图表工具与前端模块拼装", async () => {
  // 1. buildAccountLookup 正确翻译内部 pin 哈希、反向组和反向账号排除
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

  // 2. list_magpie_config 将 accountGroups 内的 pin 翻译为 { cliRef, alias, email, pin }，且 gatewayKeys 翻译账号与组名
  const today = localDate();
  const l = ledgerOf([req(at(today, 10, 0), { providerAccount: "a5@example.com", cost: 12 })]);
  const cfgStub = stubMagpie({
    hasAdmin: true,
    accounts: async () => ({ data: accList }),
    accountGroups: async () => ({
      groups: [{ id: "g1", name: "team-core", accounts: ["claude/436b3a0d41982422", "claude/99ab12cd34ef5678"] }],
    }),
    gatewayKeys: async () => ({
      keys: [
        {
          id: "k1",
          name: "tt cc 续命",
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
  const cfg = await executeReadTool("list_magpie_config", { section: "all" }, { magpie: cfgStub, ledger: l });
  assert.equal(cfg.accountGroups[0].accounts[0].alias, "1 · 12-07");
  assert.equal(cfg.accountGroups[0].accounts[0].cliRef, "claude/1 · 12-07");
  assert.equal(cfg.accountGroups[0].accounts[0].email, "a1@example.com");
  assert.equal(cfg.accountGroups[0].accounts[0].pin, "claude/436b3a0d41982422");
  assert.equal(cfg.accounts[0].displayName, "5 · 12-30 (a5@example.com)");
  assert.deepEqual(cfg.keys[0].accounts, ["@team-core", "!@team-core", "claude/!5 · 12-30"]);

  // 3. buildChartView 校验合法与非法输入
  const bar = buildChartView({
    kind: "bar",
    title: "今日 Key 费用排行",
    unit: "usd",
    items: [{ label: "tt cc 续命", value: 42.5, sub: "占比 68%", tone: "warn" }],
  });
  assert.equal(bar.role, "visual");
  assert.equal(bar.kind, "bar");
  assert.equal(bar.items[0].value, 42.5);
  assert.throws(() => buildChartView({ kind: "invalid", title: "x", items: [{ label: "a" }] }), /不支持的图表类型/);
  assert.throws(() => buildChartView({ kind: "bar", title: "x", items: [] }), /items 不能为空/);

  // 4. 端到端 SSE 推送 render_chart -> event: visual 并落盘到 thread.items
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
                  title: "账号 7 天额度",
                  items: [{ label: "5 · 12-30", pct: 84, elapsedPct: 48, sub: "剩余 16%", tone: "danger" }],
                }),
              },
            },
          ],
          finishReason: "tool_calls",
          model,
          usage: { prompt_tokens: 100, completion_tokens: 40 },
        };
      }
      onDelta("5 · 12-30 消耗偏快，建议分流。");
      return {
        text: "5 · 12-30 消耗偏快，建议分流。",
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
      `/?view=ai&run=1&am=claude-sonnet-5-5&ask=${encodeURIComponent("画一下账号额度图")}&token=${encodeURIComponent(token)}`,
    );
    assert.equal(r303.status, 303);
    const streamed = await get(`/${r303.headers.location}`);
    assert.equal(streamed.status, 200);
    assert.ok(streamed.body.includes('"visual"'));
    assert.ok(streamed.body.includes("账号 7 天额度"));
    assert.ok(streamed.body.includes("5 · 12-30 消耗偏快"));
  } finally {
    await new Promise((r) => srv.close(r));
  }

  // 5. renderPage 正确输出编译后的纯 React + TSX 单文件产物，并支持服务端直出主题与流式同步挂载
  const html = renderPage({ ready: true, view: "ai", data: {} }, "", "dark");
  assert.ok(html.includes('<html lang="zh-CN" data-theme="dark"'));
  assert.ok(html.includes('id="state"'));
  assert.ok(html.includes("__aiEv"));
  assert.ok(html.includes("cfg-modal"));
  const mainSrc = fs.readFileSync(new URL("../src/ui/main.tsx", import.meta.url), "utf8");
  assert.ok(!mainSrc.includes('addEventListener("DOMContentLoaded"'));
});

test("可视化设置持久化（ConfigStore）与 GET/POST ?format=settings 接口", async () => {
  // 1. maskKey 与 normalizeUrl 校验
  assert.equal(maskKey("mstats-abcdef1234567890"), "mstats-••••7890");
  assert.equal(maskKey(""), "");
  assert.equal(normalizeUrl("https://example.com///"), "https://example.com");
  assert.throws(() => normalizeUrl("ftp://bad.host"), /只支持 http/);
  assert.throws(() => normalizeUrl("not-a-url"), /格式无效/);

  // 2. ConfigStore 合并默认值、0600 落盘、留空不覆盖已有 Key、clearKey 清除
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

    // 仅改 aiModel，不传 key 时保留原 key
    store.save({ aiModel: "gemini-4-neon" });
    assert.equal(store.effective().key, "mstats-default1234");
    assert.equal(store.effective().aiModel, "gemini-4-neon");
    assert.equal(fs.statSync(cfgPath).mode & 0o777, 0o600);

    // 写入新 key 并持久化重新加载
    store.save({ key: "mstats-newsecret9999" });
    const reloaded = new ConfigStore({ file: cfgPath, defaults: { key: "mstats-default1234" } });
    assert.equal(reloaded.effective().key, "mstats-newsecret9999");
    assert.equal(reloaded.publicView().keyMasked, "mstats-••••9999");
    assert.equal(reloaded.publicView().source.key, "file");

    // 显式 clearKey 清空即使有默认值也生效
    reloaded.save({ clearKey: true });
    assert.equal(reloaded.effective().key, "");
    assert.equal(reloaded.publicView().hasKey, false);

    // 3. HTTP 接口测试：无 token 403、GET 读取脱敏配置、POST test & save 热生效
    const fake = await fakeMagpie({
      "usage/requests": { calls: 1, total: 1, rows: [] },
      "admin/gateway-keys": { keys: [{ id: "k1", name: "K1" }] },
    });
    const m = new Magpie({ localAddr: fake.addr });
    const l = ledgerOf([]);
    const srvStore = new ConfigStore({ file: path.join(tmpDir, "srv-config.json") });
    const tmp = createServer({ magpie: m, ledger: l, port: 0, source: "本机 magpie", configStore: srvStore });
    await new Promise((r) => tmp.listen(0, "127.0.0.1", r));
    const { port } = tmp.address();
    await new Promise((r) => tmp.close(r));
    const srv = createServer({ magpie: m, ledger: l, port, source: "本机 magpie", configStore: srvStore });
    await new Promise((r) => srv.listen(port, "127.0.0.1", r));
    try {
      const reqHttp = (method, p, bodyObj = null) =>
        new Promise((resolve) => {
          const payload = bodyObj ? JSON.stringify(bodyObj) : "";
          const r = http.request(
            {
              host: "127.0.0.1",
              port,
              path: p,
              method,
              headers: payload
                ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }
                : {},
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

      // 无 token 必须 403
      const denied = await reqHttp("GET", "/?format=settings");
      assert.equal(denied.status, 403);

      // 获取首屏 HTML 拿 token
      const home = await reqHttp("GET", "/?view=overview");
      const tk = home.body.match(/"token":"([a-f0-9]+)"/)?.[1];
      assert.ok(tk);

      // GET settings
      const g = await reqHttp("GET", `/?format=settings&token=${tk}`);
      assert.equal(g.status, 200);
      const gd = JSON.parse(g.body);
      assert.equal(gd.config.hasKey, false);

      // POST test
      const tRes = await reqHttp("POST", `/?format=settings&token=${tk}`, {
        action: "test",
        key: "mstats-livekey1234",
      });
      assert.equal(tRes.status, 200);
      const td = JSON.parse(tRes.body);
      assert.equal(td.ok, true);
      assert.equal(td.checks.reachable, true);
      assert.equal(td.checks.adminOk, true);

      // POST save 并立即热更新 Magpie 实例
      const sRes = await reqHttp("POST", `/?format=settings&token=${tk}`, {
        action: "save",
        key: "mstats-livekey1234",
        aiModel: "claude-sonnet-5-5",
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

test("导航写操作须带令牌；无法解析的路径返回 400 且服务继续响应", async () => {
  const s = await listenServer({ magpie: stubMagpie({ models: async () => [] }), ledger: ledgerOf([]) });
  try {
    assert.equal((await s.request("GET", "/?view=ai&run=1&ask=hi")).status, 403);
    assert.equal((await s.request("GET", "//")).status, 400);
    assert.equal((await s.request("GET", "/")).status, 200);
  } finally {
    await s.close();
  }
});

test("同一待定操作被并发确认时只执行一次命令", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-action-test-"));
  try {
    const counter = path.join(dir, "calls");
    const bin = path.join(dir, "fake-magpie");
    fs.writeFileSync(bin, `#!/bin/sh\necho "$*" >> '${counter}'\n/bin/sleep 0.05\n`, { mode: 0o755 });
    const store = new AiStore();
    const thread = store.create();
    thread.actions.set("a1", {
      actionId: "a1",
      title: "停用 Key",
      commandPreview: "magpie gateway-key off k1",
      cliArgs: ["gateway-key", "off", "k1"],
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

test("设置的连通测试换了地址时不发送已保存的管理 key，除非请求里显式给出", async () => {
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
      const token = stateOf((await s.request("GET", "/?view=overview")).body).token;
      const r = await s.request("POST", `/?format=settings&token=${token}`, {
        body: { action: "test", url: `http://${other.addr}` },
      });
      assert.equal(r.status, 200);
      assert.equal(JSON.parse(r.body).ok, true);
      assert.ok(other.seen.length > 0);
      assert.ok(other.seen.every((x) => x.headers.authorization === undefined));

      other.seen.length = 0;
      const explicit = await s.request("POST", `/?format=settings&token=${token}`, {
        body: { action: "test", url: `http://${other.addr}`, key: "mstats-explicit5678" },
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

test("设置保存了不同的地址且没有给新 key 时清除已保存的 key，不带到新地址", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-cfg-url-test-"));
  try {
    const file = path.join(dir, "config.json");
    const store = new ConfigStore({ file, defaults: { url: "http://a.example", key: "mstats-hostA1234" } });
    store.save({ url: "http://a.example/" });
    assert.equal(store.effective().key, "mstats-hostA1234");
    store.save({ url: "http://b.example" });
    assert.deepEqual([store.effective().url, store.effective().key], ["http://b.example", ""]);
    assert.equal(new ConfigStore({ file, defaults: { key: "mstats-hostA1234" } }).effective().key, "");
    store.save({ url: "http://c.example", key: "mstats-hostC5678" });
    assert.equal(store.effective().key, "mstats-hostC5678");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ledger.stop() 后进行中的启动同步不再读取下一页，也不写副本", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-stop-test-"));
  try {
    const file = path.join(dir, "requests.json.gz");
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
    const l = new Ledger({ file, source: "local", page, now: () => at("2026-12-03", 20), keepDays: 3 });
    const run = l.initial();
    while (asked.length < 2) await new Promise((r) => setImmediate(r));
    l.stop();
    release();
    await run;
    assert.deepEqual(asked, ["all@0", "2026-12-03..2026-12-03@0"]);
    assert.equal(l.status().rows, 0);
    assert.equal(fs.existsSync(file), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("SSR tokenCss 仅注入白名单主题变量并过滤恶意注入字符", () => {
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

test("CSP 允许 Cloudflare Web Analytics beacon，并按 Accept-Encoding 返回 gzip 压缩 HTML", async () => {
  const s = await listenServer({ magpie: stubMagpie({ models: async () => [] }), ledger: ledgerOf([]) });
  try {
    const tk = Buffer.from(JSON.stringify({ bg: "#161619", fg: "#f4f4f5" })).toString("base64");
    const rawRes = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: s.port,
          path: `/?view=overview&theme=dark&tk=${encodeURIComponent(tk)}`,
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
    assert.match(
      String(rawRes.headers["content-security-policy"]),
      /script-src 'unsafe-inline' https:\/\/static\.cloudflareinsights\.com/,
    );
    const html = zlib.gunzipSync(rawRes.buf).toString("utf8");
    assert.match(html, /--magpie-bg:#161619/);
    assert.match(html, /<\/html>/);
  } finally {
    await s.close();
  }
});

test("副本重复载入（启动读取失败后重来）不会让记录重复", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-restore-test-"));
  try {
    const file = path.join(dir, "requests.json.gz");
    const src = new Ledger({ file, source: "local", page: async () => ({ rows: [] }) });
    src.merge([req(Date.now() - 2000), req(Date.now() - 1000)]);
    src.ready = true;
    await src.save();
    const l = new Ledger({ file, source: "local", page: async () => ({ rows: [] }) });
    assert.ok(await l.restore());
    assert.ok(await l.restore());
    assert.deepEqual([l.all().length, l.status().rows], [2, 2]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("模型流式回复：最后一行没有换行也会解析；供应商重发完整工具名时不重复拼接", async () => {
  const events = [
    { model: "m-x", choices: [{ delta: { content: "先查一下" } }] },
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
    assert.equal(out.text, "先查一下");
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

test("ai-chat 的屏幕共视快照只作为脱敏后的 system 消息发给模型，不进入用户气泡", async () => {
  let sent = null;
  const magpie = stubMagpie({
    models: async () => ["claude-sonnet-5-5"],
    chatStream: async ({ model, messages }) => {
      sent = messages.map((m) => ({ ...m }));
      return {
        text: "好的",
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
      body: { ask: "这个为什么高？", am: "claude-sonnet-5-5", viewport: "视图：总览，报错含 sk-secret999999" },
    });
    const done = JSON.parse(sse.body.match(/event: done\ndata: ([^\n]+)/)[1]);
    const snapshot = sent.find((m) => m.role === "system" && m.content.startsWith("[当前用户屏幕共视快照]"));
    assert.ok(snapshot?.content.includes("sk-***"));
    assert.ok(!JSON.stringify(sent).includes("sk-secret999999"));
    assert.equal(sent[sent.indexOf(snapshot) + 1].content, "这个为什么高？");
    assert.deepEqual(
      done.thread.items.filter((x) => x.role === "user").map((x) => x.text),
      ["这个为什么高？"],
    );
  } finally {
    await close();
  }
});

test("沙箱导航原地共视（coai=1&run=1）：留在当前视图并自动生成整页多维透视快照", async () => {
  let sent = null;
  const magpie = stubMagpie({
    models: async () => ["claude-sonnet-5-5"],
    chatStream: async ({ model, messages }) => {
      sent = messages.map((m) => ({ ...m }));
      return {
        text: "已看到多维分析矩阵",
        toolCalls: [],
        finishReason: "stop",
        model,
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      };
    },
  });
  const rows = [
    req(recentToday(2 * HOUR), { callerKeyId: "ka", callerKeyName: "team-a", model: "claude-opus-5-5", cost: 12.5 }),
    req(recentToday(), { callerKeyId: "kb", callerKeyName: "team-b", model: "gemini-4-neon", cost: 3.25 }),
  ];
  const { request, close } = await listenServer({ magpie, ledger: ledgerOf(rows) });
  try {
    const first = stateOf((await request("GET", "/?view=analysis")).body);
    assert.equal(first.aiMeta.model, "claude-sonnet-5-5");
    assert.deepEqual(first.aiMeta.models, ["claude-sonnet-5-5"]);

    const nav = await request(
      "GET",
      `/?view=analysis&coai=1&run=1&token=${first.token}&am=claude-sonnet-5-5&ask=${encodeURIComponent("你看到了啥")}`,
    );
    assert.equal(nav.status, 303);
    const loc = nav.headers.location || "";
    assert.ok(loc.includes("view=analysis"), `应留在 analysis 视图而非跳去 ai，实际：${loc}`);
    assert.ok(loc.includes("coai=1") && loc.includes("thread="));

    const landed = stateOf((await request("GET", `/${loc}`)).body);
    assert.equal(landed.view, "analysis");
    assert.ok(landed.coAiThread?.id);
    const snapshot = sent?.find((m) => m.role === "system" && m.content.startsWith("[当前用户屏幕共视快照]"));
    assert.ok(snapshot, "服务端应自动注入多维分析整页共视快照");
    assert.ok(snapshot.content.includes("行维度：网关 Key"));
    assert.ok(snapshot.content.includes("team-a") && snapshot.content.includes("$12.50"));
    assert.ok(!snapshot.content.includes("行合计 $0/—次"));
  } finally {
    await close();
  }
});

test("沙箱 iframe（Origin: null）直连 JSON 接口返回允许凭证的 CORS 头，无 token 时拒绝且不回显 CORS", async () => {
  const { request, close } = await listenServer({
    magpie: stubMagpie({ models: async () => ["claude-sonnet-5-5"] }),
    ledger: ledgerOf([req(recentToday(2 * HOUR), { callerKeyName: "team-a", cost: 4.5 })]),
  });
  try {
    const token = stateOf((await request("GET", "/?view=overview")).body).token;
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
    assert.equal(denied.headers["access-control-allow-origin"], undefined);
  } finally {
    await close();
  }
});
