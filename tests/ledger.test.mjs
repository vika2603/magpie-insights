// Ledger storage and sync, and the statistics computed from ledger rows.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import { test } from "node:test";
import zlib from "node:zlib";
import { build } from "../src/server/build.ts";
import { Hist, latencyBucket } from "../src/server/latency.ts";
import { compact } from "../src/server/ledger/rows.ts";
import { encodeSegment } from "../src/server/ledger/store.ts";
import { Ledger } from "../src/server/ledger.ts";
import { allRows, DIMENSIONS, group, OTHER, pivot, select, series, total, windowOf } from "../src/server/stats.ts";
import { localDate as dateBy, LOCAL_CLOCK, localStamp } from "../src/server/util.ts";
import { dayOptions, filterOptions, parseFilter } from "../src/server/views/filter.ts";
import { t } from "../src/shared/i18n.ts";
import { atNoon, daySeries, HOUR, lastHourSeries, zoned } from "./fixtures.mjs";

/** magpie's date `offset` days after `now` by this process's clock, which a ledger keeps until it reads magpie's. */
const localDate = (offset = 0, now = Date.now()) => dateBy(offset, now, LOCAL_CLOCK);

/** Range pages of more than one day, which the ledger reads to find older days that changed. */
const isRangeCheck = (period) => /^(\d{4}-\d{2}-\d{2})\.\.(?!\1)/.test(period);

const at = (day, hh = 12, mm = 0) =>
  new Date(`${day}T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:00`).getTime();
let seq = 0;
/** One row from the requests endpoint. */
const req = (t, o = {}) => ({
  t: new Date(t).toISOString(),
  route_id: ++seq,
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

/** A timestamp within today and not later than now, so cases filtered by "today" do not depend on when they run. */
const recentToday = (ago = 3600000) => Math.max(Date.now() - ago, new Date().setHours(0, 0, 0, 0));
/** A ledger's rows with only the stored fields, as compact() gives them. */
const stored = (l) => l.records().map(({ day, hour, upKeyLabel, ...r }) => r);

/** A ledger that has finished loading. */
function ledgerOf(rows) {
  const l = new Ledger({ page: async () => ({ rows: [] }) });
  l.merge(rows);
  l.ready = true;
  l.oldest = localDate(-91);
  return l;
}

const stubMagpie = () => ({ hasAdmin: false, quotas: async () => ({ data: [] }), clear() {} });
const view = async (l, name, query) => (await build(stubMagpie(), l, name, new URLSearchParams(query))).data;

/** A request magpie answered on its second try: the first try failed with 429 and was handed on. */
const retriedPair = (t0, o = {}) => [
  req(t0, { route_id: 500 + t0, status: 429, err: "limit", handed_on: true, in: 0, out: 0, cost: 0, ...o }),
  req(t0 + 10, { route_id: 500 + t0, tries: 2, ...o }),
];

async function withDir(fn) {
  const dir = await fs.mkdtemp(`${os.tmpdir()}/ledger-test-`);
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/** A ledger saved to the directory `store` with `rows`, as the first run would leave it. */
async function savedLedger(store, rows, now) {
  const l = new Ledger({ dir: store, source: "local", now: () => now, page: async () => ({ rows: [] }) });
  l.merge(rows);
  l.ready = true;
  l.oldest = "2026-11-01";
  await l.save();
  return l;
}

test("copy: every field survives a save and restore, and restored rows have the same fields in the same order", async () => {
  await withDir(async (dir) => {
    const store = `${dir}/requests`;
    const now = at("2026-12-03", 20);
    const tried = req(at("2026-12-03", 9), {
      route_id: 77,
      status: 429,
      err: "rate limited",
      err_type: "rate_limit_error",
      handed_on: true,
      providerAccount: "",
      providerKeyId: "fp1",
      providerKeyName: "main",
      in: 0,
      out: 0,
      cost: 0,
    });
    const final = req(at("2026-12-03", 9, 1), {
      route_id: 77,
      tries: 2,
      kind: "review",
      subagent: "sub-1",
      tier_served: "priority",
      source: "log",
      req: "group-a",
      queued_ms: 120,
      cost: 1 / 3,
      up_bytes: 2 ** 40,
    });
    const first = await savedLedger(store, [tried, final], now);
    const index = JSON.parse(await fs.readFile(`${store}/index.json`, "utf8"));
    assert.equal(index.format, 4);
    const segment = `${new Date(at("2026-12-03", 9)).toISOString().slice(0, 10)}.seg`;
    assert.deepEqual((await fs.readdir(store)).sort(), [segment, "index.json"].sort());
    const second = new Ledger({ dir: store, source: "local", now: () => now, page: async () => ({ rows: [] }) });
    assert.ok((await second.restore()) > 0);
    assert.deepEqual(second.records(), first.records());
    assert.deepEqual(Object.keys(second.records()[0]), [...Object.keys(compact(final)), "day", "hour", "upKeyLabel"]);
    const [a, b] = second.records();
    assert.deepEqual(
      [a.handedOn, a.upKey, a.upKeyName, a.errType, b.tries, b.purpose, b.subagent, b.tier, b.source, b.req, b.queued],
      [true, "fp1", "main", "rate_limit_error", 2, "review", "sub-1", "priority", "log", "group-a", 120],
    );
    // A refetch of the same rows after the restart changes nothing.
    assert.equal(second.merge([tried, final]), 0);
  });
});

test("canceled is magpie's: its rule on status, error type and message, else its API's flag, which a save and restore keep", async () => {
  await withDir(async (dir) => {
    const store = `${dir}/requests`;
    const now = at("2026-12-03", 20);
    const t0 = at("2026-12-03", 9);
    const rows = [
      // The agent's cancel: by its error type whatever the message, or by magpie's message in older records.
      req(t0, { status: 499, err_type: "agent_canceled", err: "the client went away" }),
      req(t0 + 1, { status: 499, err: "the agent canceled the request" }),
      // magpie's own limit running out is logged 499 too and stays a failure.
      req(t0 + 2, { status: 499, err: "magpie stopped waiting: its search had no answer in 2m0s" }),
      // The API's flag decides where it is sent.
      req(t0 + 3, { status: 499, err: "stopped", canceled: true }),
      req(t0 + 4, { status: 499, err_type: "agent_canceled", canceled: false }),
    ];
    const counts = (l) => {
      const s = total(allRows(l.rows));
      return [s.calls, s.canceled, s.errors];
    };
    const first = await savedLedger(store, rows, now);
    assert.deepEqual(counts(first), [5, 3, 2]);
    const second = new Ledger({ dir: store, source: "local", now: () => now, page: async () => ({ rows: [] }) });
    await second.restore();
    assert.deepEqual(counts(second), [5, 3, 2]);

    // A segment written before segments named their columns lacks `canceled`: magpie's rule decides.
    const zlib = await import("node:zlib");
    const [file] = (await fs.readdir(store)).filter((n) => n.endsWith(".seg"));
    const buf = zlib.brotliDecompressSync(await fs.readFile(`${store}/${file}`));
    const headLen = buf.readUInt32LE(0);
    const head = JSON.parse(buf.subarray(4, 4 + headLen).toString("utf8"));
    assert.deepEqual(head.cols.slice(-4), ["canceled", "served", "decOut", "decMs"]);
    delete head.cols;
    const oldHead = Buffer.from(JSON.stringify(head));
    const len = Buffer.alloc(4);
    len.writeUInt32LE(oldHead.length, 0);
    const body = buf.subarray(4 + headLen, beforeLast(buf, 4 * rows.length));
    await fs.writeFile(`${store}/${file}`, zlib.brotliCompressSync(Buffer.concat([len, oldHead, body])));
    const third = new Ledger({ dir: store, source: "local", now: () => now, page: async () => ({ rows: [] }) });
    await third.restore();
    assert.deepEqual([third.records().length, third.pending.size], [5, 0]);
    assert.deepEqual(
      third.records().map((r) => r.canceled),
      [true, true, false, false, true],
    );
  });
});

/** Where the last `n` values of a segment begin: bytes of 128 and more go on into the next. */
function beforeLast(buf, n) {
  let at = buf.length;
  for (let k = 0; k < n; k++) {
    at--;
    while (buf[at - 1] >= 128) at--;
  }
  return at;
}

/** Rewrites every saved segment of `store` as one from before its last columns were kept, `served` and those after it. */
async function dropLater(store) {
  const zlib = await import("node:zlib");
  for (const file of (await fs.readdir(store)).filter((n) => n.endsWith(".seg"))) {
    const buf = zlib.brotliDecompressSync(await fs.readFile(`${store}/${file}`));
    const headLen = buf.readUInt32LE(0);
    const head = JSON.parse(buf.subarray(4, 4 + headLen).toString("utf8"));
    const dropped = head.cols.splice(head.cols.indexOf("served"));
    const old = Buffer.from(JSON.stringify(head));
    const len = Buffer.alloc(4);
    len.writeUInt32LE(old.length, 0);
    const body = buf.subarray(4 + headLen, beforeLast(buf, dropped.length * head.rows));
    await fs.writeFile(`${store}/${file}`, zlib.brotliCompressSync(Buffer.concat([len, old, body])));
  }
}

test("the model that answered is kept where magpie says it is another, and read again for recent days saved without it", async () => {
  await withDir(async (dir) => {
    const store = `${dir}/requests`;
    const now = at("2026-12-20", 20);
    const swapped = { model: "opus", served: "gpt", swapped: true };
    const day = {
      "2026-12-18": [
        req(at("2026-12-18", 9), { route_id: 1, ...swapped }),
        req(at("2026-12-18", 10), { route_id: 2, model: "opus", served: "opus-20260101" }),
        // The newest version a name stands for is the model asked for.
        req(at("2026-12-18", 11), { route_id: 3, model: "x/jev-latest", served: "jev-4.5", swapped: true }),
      ],
      "2026-12-10": [req(at("2026-12-10", 9), { route_id: 4, ...swapped, first_reasoning_ms: 200 })],
      "2026-11-01": [req(at("2026-11-01", 9), { route_id: 5, ...swapped })],
    };
    // magpie no longer has this row of a day it still has.
    const gone = req(at("2026-12-18", 8), { route_id: 6 });
    const first = await savedLedger(store, [gone, ...Object.values(day).flat()], now);
    const served = (l) => Object.fromEntries(l.records().map((r) => [r.routeId, r.served]));
    assert.deepEqual(served(first), { 1: "gpt", 2: "", 3: "", 4: "gpt", 5: "gpt", 6: "" });
    const asked = [];
    const open = async () => {
      const l = new Ledger({
        dir: store,
        source: "local",
        now: () => now,
        page: async (period) => {
          asked.push(period);
          return { rows: day[period.slice(0, 10)] || [] };
        },
      });
      await l.restore();
      return l;
    };
    const kept = await open();
    assert.deepEqual([served(kept), kept.lacking], [served(first), []]);

    await dropLater(store);
    const old = await open();
    assert.deepEqual(old.lacking, ["2026-12-18", "2026-12-10"], "the recent days, newest first");
    assert.deepEqual(new Set(Object.values(served(old))), new Set(["?"]));
    old.markReady();
    await old.sync.fillLacking();
    assert.deepEqual(asked, ["2026-12-18..2026-12-18", "2026-12-10..2026-12-10"]);
    const filled = await open();
    assert.deepEqual(Object.values(served(filled)).length, 6, "no row is lost");
    assert.deepEqual([served(filled)[1], served(filled)[2], served(filled)[4]], ["gpt", "", "gpt"]);
    assert.deepEqual([served(filled)[5], served(filled)[6]], ["?", "?"], "an older day, and a row magpie lacks");
    const timed = (l) => l.records().find((r) => r.routeId === 4).decMs;
    assert.deepEqual([timed(first), timed(old), timed(filled)], [1800, 1800, 1800]);
    assert.deepEqual(filled.lacking, []);
  });
});

test("the model that answered is a dimension and a filter, also where it was the one sent or is not known", () => {
  const t0 = recentToday();
  const l = ledgerOf([
    req(t0, { model: "opus", served: "gpt", swapped: true }),
    req(t0 + 1, { model: "opus", served: "opus" }),
    req(t0 + 2, { model: "opus" }),
  ]);
  const rows = allRows(l.rows);
  assert.deepEqual(
    Array.from(rows.idx, (i) => [DIMENSIONS.served.id(rows.tb, i), DIMENSIONS.served.name(rows.tb, i)]),
    [["gpt", "gpt"], ...Array(2).fill(["same", t("(the model sent)")])],
  );
  const { ui } = parseFilter(new URLSearchParams("period=7d&served=!same,?"), LOCAL_CLOCK);
  assert.equal(select(l.rows, { start: 0, end: Date.now() + 1 }, ui).idx.length, 1);
});

test("copy: rows told apart only by microseconds stay apart across a save and restore", async () => {
  await withDir(async (dir) => {
    const store = `${dir}/requests`;
    const base = "2026-12-03T09:00:00.123";
    // Rows read from agent session files have no route id.
    const rows = ["456+08:00", "789+08:00"].map((tail) => req(0, { t: `${base}${tail}`, route_id: undefined }));
    const first = await savedLedger(store, rows, at("2026-12-03", 20));
    assert.equal(first.records().length, 2);
    const second = new Ledger({ dir: store, source: "local", page: async () => ({ rows: [] }) });
    await second.restore();
    assert.equal(second.records().length, 2);
    assert.equal(second.merge(rows), 0);
  });
});

test("rows from agent session files at one time and session are told apart by tokens; one whose tokens change is replaced when its day is read again", async () => {
  await withDir(async (dir) => {
    const store = `${dir}/requests`;
    const now = at("2026-12-03", 20);
    // Codex's session files give many calls of a session one time.
    const t = "2026-12-03T09:00:00.123+08:00";
    const call = (o) => req(0, { t, route_id: undefined, agent: "codex", session: "s1", ...o });
    const rows = [call({ in: 10, out: 5 }), call({ in: 20, out: 7 }), call({ in: 30, out: 9 })];
    const first = await savedLedger(store, rows, now);
    assert.equal(first.records().length, 3);
    const second = new Ledger({ dir: store, source: "local", now: () => now, page: async () => ({ rows: [] }) });
    await second.restore();
    assert.deepEqual([second.records().length, second.merge(rows)], [3, 0]);
    const span = [Date.parse(t) - HOUR, Date.parse(t) + HOUR];
    second.mergeDay([rows[0], rows[1], call({ in: 30, out: 11 })], span);
    assert.deepEqual(
      second
        .records()
        .map((r) => r.out)
        .sort((a, b) => a - b),
      [5, 7, 11],
    );
  });
});

test("copy: local date and hour are worked out again on restore in the current time zone", async () => {
  const tz = process.env.TZ;
  await withDir(async (dir) => {
    const store = `${dir}/requests`;
    const t = Date.parse("2026-12-03T23:30:00Z");
    try {
      process.env.TZ = "Asia/Shanghai";
      const first = await savedLedger(store, [req(t)], t);
      assert.deepEqual([first.records()[0].day, first.records()[0].hour], ["2026-12-04", 7]);
      process.env.TZ = "America/New_York";
      const second = new Ledger({ dir: store, source: "local", page: async () => ({ rows: [] }) });
      await second.restore();
      assert.deepEqual([second.records()[0].day, second.records()[0].hour], ["2026-12-03", 18]);
    } finally {
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    }
  });
});

/** A copy in format 2, which kept magpie's time string at the start of each id and lacked the later fields. */
function formatTwoCopy(rows, savedAt, oldest) {
  const strings = [];
  const at = (v) => {
    let i = strings.indexOf(v || "");
    if (i < 0) i = strings.push(v || "") - 1;
    return i;
  };
  const text = { agent: "agent", provider: "provider", providerName: "providerName", account: "providerAccount" };
  Object.assign(text, { key: "callerKeyId", keyName: "callerKeyName", model: "model", err: "err" });
  const nums = { in: "in", out: "out", cr: "cache_read", cw: "cache_write", cost: "cost", status: "status" };
  const cols = { id: [], routeId: [], t: [], day: [], hour: [], priced: [], rejected: [], canceled: [] };
  for (const f of [...Object.keys(text), ...Object.keys(nums)]) cols[f] = [];
  for (const r of rows) {
    const t = Date.parse(r.t);
    cols.id.push(`${r.t}|${r.route_id}`);
    cols.routeId.push(r.route_id);
    cols.t.push(t);
    cols.day.push(at(localDate(0, t)));
    cols.hour.push(new Date(t).getHours());
    for (const [f, raw] of Object.entries(text)) cols[f].push(at(r[raw]));
    for (const [f, raw] of Object.entries(nums)) cols[f].push(r[raw] || 0);
    cols.priced.push(1);
    cols.rejected.push(0);
    cols.canceled.push(0);
  }
  return { format: 2, source: "local", savedAt, oldest, strings, cols };
}

test("copy: a format-2 copy is converted; days magpie still has are fetched again, older ones and one that keeps failing are kept", async () => {
  await withDir(async (dir) => {
    const store = `${dir}/requests`;
    const now = at("2026-12-03", 20);
    // Times with microseconds, as magpie writes them; the old ids kept them.
    const stamp = (d, hh) => new Date(at(d, hh)).toISOString().replace(".000Z", ".000456Z");
    const before = req(0, { t: stamp("2026-11-25", 10), route_id: 1, cost: 3 });
    const cutOff = req(0, { t: stamp("2026-11-30", 1), route_id: 2 });
    const failing = req(0, { t: stamp("2026-12-01", 10), route_id: 3 });
    const kept = req(0, { t: stamp("2026-12-02", 10), route_id: 4 });
    const zlib = await import("node:zlib");
    const old = formatTwoCopy([before, cutOff, failing, kept], now - 3600000, "2026-11-20");
    await fs.writeFile(`${store}.json.gz`, zlib.gzipSync(JSON.stringify(old)));
    const magpie = {
      // magpie's retention starts partway through 11-30, after the row at 01:00.
      "2026-11-30": [req(0, { t: stamp("2026-11-30", 12), route_id: 5 })],
      "2026-12-02": [{ ...kept, tries: 2, subagent: "sub-1" }],
      "2026-12-03": [],
    };
    const page = async (period) => {
      if (period === "all") return { series: [{ time: "2026-11-30" }] };
      const d = period.slice(0, 10);
      if (d === "2026-12-01") throw new Error("this day fails every time");
      return { rows: magpie[d] || [] };
    };
    const l = new Ledger({ dir: store, source: "local", now: () => now, page });
    await l.initial();
    assert.equal(l.ready, true);
    assert.deepEqual(
      l.records().map((r) => [r.day, r.routeId, r.us]),
      [
        ["2026-11-25", 1, 456],
        ["2026-11-30", 2, 456],
        ["2026-11-30", 5, 456],
        ["2026-12-01", 3, 456],
        ["2026-12-02", 4, 456],
      ],
    );
    const refreshed = l.records().find((r) => r.routeId === 4);
    assert.deepEqual([refreshed.tries, refreshed.subagent], [2, "sub-1"]);
    assert.equal(l.records()[0].cost, 3);
    assert.equal(l.oldest, "2026-11-20");
    assert.deepEqual([...l.pending], ["2026-12-01"]);
    const index = JSON.parse(await fs.readFile(`${store}/index.json`, "utf8"));
    assert.deepEqual([index.format, index.missing], [4, ["2026-12-01"]]);
    await assert.rejects(fs.stat(`${store}.json.gz`), { code: "ENOENT" });
    const again = new Ledger({ dir: store, source: "local", now: () => now, page });
    await again.restore();
    assert.deepEqual(again.records(), l.records());
  });
});

/** A single-file copy in format 3, as the ledger saved it before it kept segments. */
function formatThreeCopy(raw, savedAt, oldest, missing) {
  const rows = raw.map((r) => compact(r)).sort((a, b) => a.t - b.t);
  const derived = ["day", "hour", "upKeyLabel", "canceled"];
  const strings = [];
  const cols = {};
  for (const f of Object.keys(rows[0]).filter((k) => !derived.includes(k))) {
    cols[f] = rows.map((r) => {
      const v = r[f];
      if (typeof v === "boolean") return v ? 1 : 0;
      if (typeof v !== "string") return v;
      const i = strings.indexOf(v);
      return i < 0 ? strings.push(v) - 1 : i;
    });
  }
  return { format: 3, source: "local", savedAt, oldest, missing, strings, cols };
}

test("copy: a format-3 copy is converted without losing a row and then removed; the converted copy loads the same rows", async () => {
  await withDir(async (dir) => {
    const store = `${dir}/requests`;
    const now = at("2026-12-03", 20);
    const raw = [
      req(at("2026-11-25", 10), { cost: 1 / 7, session: "s1" }),
      req(0, { t: "2026-12-01T09:00:00.000456+08:00", route_id: undefined, session: "s2" }),
      req(0, { t: "2026-12-01T09:00:00.000789+08:00", route_id: undefined, session: "s2" }),
      req(at("2026-12-02", 23, 59), { status: 499, err: "canceled" }),
      req(at("2026-12-03", 9), { handed_on: true, providerAccount: "", providerKeyId: "fp", up_bytes: 2 ** 33 }),
    ];
    const zlib = await import("node:zlib");
    const old = formatThreeCopy(raw, now - 3600000, "2026-11-20", ["2026-11-30"]);
    await fs.writeFile(`${store}.json.gz`, zlib.gzipSync(JSON.stringify(old)));
    const asked = [];
    const page = async (period) => {
      if (!isRangeCheck(period)) asked.push(period.slice(0, 10));
      return { rows: [] };
    };
    const l = new Ledger({ dir: store, source: "local", now: () => now, page });
    await l.initial();
    // Such a copy does not tell which model answered.
    const expected = raw.map((r) => ({ ...compact(r), served: "?" })).sort((a, b) => a.t - b.t);
    assert.deepEqual(stored(l), expected);
    // The copy begins after the limit, so magpie's first day is read too.
    assert.deepEqual(asked, ["all", "2026-12-03", "2026-12-02", "2026-11-30"]);
    await assert.rejects(fs.stat(`${store}.json.gz`), { code: "ENOENT" });
    const again = new Ledger({ dir: store, source: "local", now: () => now, page });
    assert.ok((await again.restore()) > 0);
    assert.deepEqual([stored(again), again.oldest], [expected, "2026-11-20"]);
  });
});

test("copy: a segment that cannot be read leaves the days it holds pending, and they are fetched again", async () => {
  await withDir(async (dir) => {
    const store = `${dir}/requests`;
    const now = at("2026-12-03", 20);
    const rowOn = (d) => req(at(d, 9), { route_id: Number(d.replaceAll("-", "")) });
    await savedLedger(store, [rowOn("2026-11-25"), rowOn("2026-11-28")], now);
    await fs.writeFile(`${store}/${new Date(at("2026-11-25", 9)).toISOString().slice(0, 10)}.seg`, "not a segment");
    const page = async (period) => ({ rows: period.startsWith("2026-11-25") ? [rowOn("2026-11-25")] : [] });
    const l = new Ledger({ dir: store, source: "local", now: () => now, page });
    await l.initial();
    assert.deepEqual(
      l.records().map((r) => r.day),
      ["2026-11-25", "2026-11-28"],
    );
    assert.deepEqual([...l.pending], []);
    const again = new Ledger({ dir: store, source: "local", now: () => now, page });
    await again.restore();
    assert.equal(again.records().length, 2);
  });
});

/** The delta files of the copy at `store`, in the order written; with `day`, only those of that UTC day. */
const deltaFiles = async (store, day = "") =>
  (await fs.readdir(store))
    .filter((n) => n.endsWith(".delta") && n.startsWith(day))
    .sort((a, b) => Number(a.split(".").at(-2)) - Number(b.split(".").at(-2)));

const utcDayOf = (t) => new Date(t).toISOString().slice(0, 10);

test("copy: a saved day gets a delta of the rows added or changed since, and a restore reads its segment and then its deltas in order", async () => {
  await withDir(async (dir) => {
    const store = `${dir}/requests`;
    const now = at("2026-12-03", 20);
    const t0 = at("2026-12-03", 9);
    const first = req(t0, { route_id: 1 });
    const l = await savedLedger(store, [first, req(t0 + 1000, { route_id: 2 })], now);
    const segment = `${store}/${utcDayOf(t0)}.seg`;
    const saved = await fs.readFile(segment);
    l.merge([req(t0 + 2000, { route_id: 3 })]);
    await l.save();
    l.merge([{ ...first, status: 500, err: "down" }]);
    await l.save();
    l.merge([{ ...first, out: 99 }]);
    await l.save();
    assert.equal((await deltaFiles(store)).length, 3);
    assert.deepEqual(await fs.readFile(segment), saved, "the segment is not written again");
    const again = new Ledger({ dir: store, source: "local", now: () => now, page: async () => ({ rows: [] }) });
    await again.restore();
    assert.deepEqual(stored(again), stored(l));
    assert.deepEqual([stored(again)[0].out, stored(again)[0].status, again.unsaved()], [99, 200, false]);
    // A delta written after a restore follows the ones read.
    again.ready = true;
    again.merge([req(t0 + 3000, { route_id: 4 })]);
    await again.save();
    const third = new Ledger({ dir: store, source: "local", now: () => now, page: async () => ({ rows: [] }) });
    await third.restore();
    assert.deepEqual([(await deltaFiles(store)).length, stored(third)], [4, stored(again)]);
  });
});

test("copy: a delta holds every row of a session-file call it has one of, so a restore matches them as the merge did", async () => {
  await withDir(async (dir) => {
    const store = `${dir}/requests`;
    const now = at("2026-12-03", 20);
    const call = (t, session, out) => req(0, { t, route_id: undefined, agent: "codex", session, out });
    const at9 = "2026-12-03T09:00:00.123+08:00";
    const at10 = "2026-12-03T10:00:00.123+08:00";
    const l = await savedLedger(store, [call(at9, "s1", 5), call(at10, "s2", 5)], now);
    // A second call at the first one's time, and the other call's tokens mended.
    l.merge([call(at9, "s1", 5), call(at9, "s1", 7)]);
    l.merge([call(at10, "s2", 9)]);
    await l.save();
    assert.equal((await deltaFiles(store)).length, 1);
    const again = new Ledger({ dir: store, source: "local", now: () => now, page: async () => ({ rows: [] }) });
    await again.restore();
    assert.deepEqual(stored(again), stored(l));
    assert.deepEqual(
      stored(l)
        .map((r) => r.out)
        .sort((a, b) => a - b),
      [5, 7, 9],
    );
  });
});

test("copy: rows gone write their day whole, and a delta left from the segment before is not read", async () => {
  await withDir(async (dir) => {
    const store = `${dir}/requests`;
    const now = at("2026-12-03", 20);
    const t0 = at("2026-12-03", 9);
    const l = await savedLedger(store, [req(t0, { route_id: 1 })], now);
    l.merge([req(t0 + 1000, { route_id: 2 })]);
    await l.save();
    const [delta] = await deltaFiles(store);
    const body = await fs.readFile(`${store}/${delta}`);
    l.drop(t0 + 1000, t0 + 1001);
    await l.save();
    assert.deepEqual(await deltaFiles(store), [], "the day is written whole and its delta removed");
    // As a crash between writing the segment and removing the delta would leave it.
    await fs.writeFile(`${store}/${delta}`, body);
    const again = new Ledger({ dir: store, source: "local", now: () => now, page: async () => ({ rows: [] }) });
    await again.restore();
    assert.deepEqual(stored(again), stored(l));
    assert.equal(stored(again).length, 1);
    assert.deepEqual(await deltaFiles(store), [], "the stale delta is removed");
  });
});

test("copy: a segment saved without a stamp is written whole at its next change, and deltas left after it are removed and its day fetched again", async () => {
  await withDir(async (dir) => {
    const store = `${dir}/requests`;
    const now = at("2026-12-03", 20);
    const rowAt = (mm, id) => req(at("2026-12-03", 9, mm), { route_id: id });
    const l = await savedLedger(store, [rowAt(0, 1), rowAt(1, 2)], now);
    // As a build from before segments had stamps wrote the day.
    const segment = `${store}/${utcDayOf(at("2026-12-03", 9))}.seg`;
    await fs.writeFile(segment, zlib.brotliCompressSync(encodeSegment(l.rows, [0, 1])));
    const unstamped = new Ledger({ dir: store, source: "local", now: () => now, page: async () => ({ rows: [] }) });
    await unstamped.restore();
    unstamped.ready = true;
    unstamped.merge([rowAt(2, 3)]);
    await unstamped.save();
    assert.deepEqual(await deltaFiles(store), [], "the day is written whole, not as a delta");
    const restored = new Ledger({ dir: store, source: "local", now: () => now, page: async () => ({ rows: [] }) });
    await restored.restore();
    assert.equal(restored.records().length, 3);

    // A delta an earlier build named after the segment's missing stamp.
    await fs.writeFile(segment, zlib.brotliCompressSync(encodeSegment(restored.rows, [0, 1])));
    const orphan = `${utcDayOf(at("2026-12-03", 9))}..1.delta`;
    await fs.writeFile(`${store}/${orphan}`, zlib.brotliCompressSync(encodeSegment(restored.rows, [2])));
    const page = async (period) => ({
      rows: period.startsWith("2026-12-03") ? [rowAt(0, 1), rowAt(1, 2), rowAt(2, 3)] : [],
    });
    const again = new Ledger({ dir: store, source: "local", now: () => now, page });
    await again.restore();
    assert.deepEqual(await deltaFiles(store), [], "the delta is removed");
    assert.ok(again.pending.has("2026-12-03"), "the day its rows came from is fetched again");
    await again.initial();
    const third = new Ledger({ dir: store, source: "local", now: () => now, page });
    await third.restore();
    assert.equal(third.records().length, 3);
  });
});

test("copy: a delta that cannot be read leaves its day pending: it is fetched again and written whole", async () => {
  await withDir(async (dir) => {
    const store = `${dir}/requests`;
    const now = at("2026-12-03", 20);
    const rowAt = (mm, id) => req(at("2026-12-03", 9, mm), { route_id: id });
    const l = await savedLedger(store, [rowAt(0, 1)], now);
    l.merge([rowAt(1, 2)]);
    await l.save();
    l.merge([rowAt(2, 3)]);
    await l.save();
    const [damaged] = await deltaFiles(store);
    await fs.writeFile(`${store}/${damaged}`, "not a delta");
    const page = async (period) => ({
      rows: period.startsWith("2026-12-03") ? [rowAt(0, 1), rowAt(1, 2), rowAt(2, 3)] : [],
    });
    const restored = new Ledger({ dir: store, source: "local", now: () => now, page });
    await restored.restore();
    assert.equal(restored.records().length, 1, "the segment's rows, and no delta after the damaged one");
    assert.ok(restored.pending.has("2026-12-03"));
    // Not fetched yet, so the next start finds the damaged delta again.
    assert.ok((await deltaFiles(store)).includes(damaged));
    const again = new Ledger({ dir: store, source: "local", now: () => now, page });
    await again.initial();
    assert.deepEqual([stored(again), [...again.pending]], [stored(l), []]);
    assert.deepEqual(await deltaFiles(store), [], "the day is written whole");
    const third = new Ledger({ dir: store, source: "local", now: () => now, page });
    await third.restore();
    assert.deepEqual(stored(third), stored(l));
  });
});

test("copy: a day is written whole at its 25th change since its segment, and once a day has passed since it ended", async () => {
  await withDir(async (dir) => {
    const store = `${dir}/requests`;
    let now = at("2026-12-03", 20);
    const t0 = at("2026-12-03", 9);
    const day = utcDayOf(t0);
    const l = new Ledger({ dir: store, source: "local", now: () => now, page: async () => ({ rows: [] }) });
    l.merge([req(t0)]);
    l.ready = true;
    await l.save();
    for (let k = 1; k <= 24; k++) {
      l.merge([req(t0 + k * 1000)]);
      await l.save();
    }
    assert.equal((await deltaFiles(store, day)).length, 24);
    l.merge([req(t0 + 25000)]);
    await l.save();
    assert.equal((await deltaFiles(store, day)).length, 0);
    l.merge([req(t0 + 26000)]);
    await l.save();
    const ended = (Math.floor(t0 / 86400000) + 1) * 86400000;
    now = ended + 86400000 - 1000;
    l.merge([req(now - 1000)]);
    await l.save();
    assert.equal((await deltaFiles(store, day)).length, 1);
    now += 1000;
    l.merge([req(now - 1000)]);
    await l.save();
    assert.equal((await deltaFiles(store, day)).length, 0);
    const again = new Ledger({ dir: store, source: "local", now: () => now, page: async () => ({ rows: [] }) });
    await again.restore();
    assert.deepEqual(stored(again), stored(l));
  });
});

test("days are magpie's: a refetched day replaces only the span magpie's page covers, and rows and views take its dates once its clock is read", async () => {
  const tz = process.env.TZ;
  process.env.TZ = "Asia/Shanghai";
  try {
    // magpie cuts its days in UTC; this process is eight hours ahead.
    const now = Date.parse("2026-12-03T20:00:00Z");
    const a = req(Date.parse("2026-12-02T20:00:00Z"));
    const b = req(Date.parse("2026-12-03T10:00:00Z"));
    const magpie = { "2026-12-02": [a], "2026-12-03": [b] };
    const l = new Ledger({
      now: () => now,
      keepDays: 5,
      page: async (period) => {
        if (period === "last:1h") return { rows: [], series: lastHourSeries(now, 0) };
        const d = period.slice(0, 10);
        return { rows: magpie[d] || [], series: daySeries(d, 0) };
      },
    });
    l.merge([a, b]);
    l.ready = true;
    // Both rows are on 12-03 here; magpie's 12-03 holds b alone and its 12-02 still has a.
    await l.refetchDay("2026-12-03");
    assert.equal(l.records().length, 2, "a row of magpie's day before is kept");
    await l.poll();
    assert.deepEqual(l.clock, { offset: 0, shift: 0 });
    assert.deepEqual(
      l.records().map((r) => [r.day, r.hour]),
      [
        ["2026-12-02", 20],
        ["2026-12-03", 10],
      ],
    );
    assert.equal(windowOf({ range: "today" }, l.clock, now).start, Date.parse("2026-12-03T00:00:00Z"));
    assert.deepEqual(
      group(select(l.rows, windowOf({ range: "today" }, l.clock, now)), "day").map((g) => [g.id, g.stat.calls]),
      [["2026-12-03", 1]],
    );
    // The sweep refetches magpie's today and yesterday: a row gone from magpie's today goes.
    magpie["2026-12-03"] = [];
    await l.sweep();
    assert.deepEqual(
      l.records().map((r) => r.day),
      ["2026-12-02"],
    );
  } finally {
    if (tz === undefined) delete process.env.TZ;
    else process.env.TZ = tz;
  }
});

test("with magpie's day starting at 04:00, a request at 01:30 belongs to the day before and hours stay wall-clock hours", async () => {
  const now = at("2026-12-04", 5);
  const l = new Ledger({
    now: () => now,
    page: async (period) => (period === "last:1h" ? { rows: [], series: lastHourSeries(now, null, 4) } : { rows: [] }),
  });
  l.merge([req(at("2026-12-04", 1, 30)), req(at("2026-12-04", 4, 30))]);
  l.ready = true;
  await l.poll();
  assert.deepEqual(l.clock, { offset: null, shift: 4 });
  assert.deepEqual(
    l.records().map((r) => [r.day, r.hour]),
    [
      ["2026-12-03", 1],
      ["2026-12-04", 4],
    ],
  );
  assert.equal(windowOf({ range: "today" }, l.clock, now).start, at("2026-12-04", 4));
  const win = { start: at("2026-12-03", 4), end: now };
  assert.deepEqual(
    series(select(l.rows, win), win)
      .buckets.filter((b) => b.calls)
      .map((b) => b.time),
    ["2026-12-04T01:00", "2026-12-04T04:00"],
  );
});

test("changedFrom names the earliest hour changed since a version, or every row after new key names or expiry", () => {
  const now = Date.now();
  const hourOf = (t) => Math.floor(t / HOUR) * HOUR;
  const l = ledgerOf([req(now - 50 * HOUR), req(now - 30 * HOUR), req(now - 3 * HOUR)]);
  const v = l.version;
  assert.equal(l.changedFrom(v), Number.POSITIVE_INFINITY);
  l.merge([req(now - 2 * HOUR)]);
  assert.equal(l.changedFrom(v), hourOf(now - 2 * HOUR));
  const v2 = l.version;
  l.drop(now - 51 * HOUR, now - 49 * HOUR);
  assert.equal(l.changedFrom(v2), hourOf(now - 50 * HOUR));
  assert.equal(l.changedFrom(v), hourOf(now - 50 * HOUR));
  const v3 = l.version;
  l.applyKeyNames([{ kind: "key", id: "fp1", label: "Main", provider: "claude" }]);
  assert.equal(l.changedFrom(v3), Number.NEGATIVE_INFINITY);
  const v4 = l.version;
  l.keepDays = 1;
  l.dropExpired(now);
  assert.equal(l.changedFrom(v4), Number.NEGATIVE_INFINITY);
});

test("each ledger's views cut days by its own magpie's clock, whichever ledger read its clock last", async () => {
  const utc = ledgerOf([]);
  const east = ledgerOf([]);
  utc.adoptClock({ offset: 0, shift: 0 });
  east.adoptClock({ offset: 480, shift: 0 });
  const startOf = async (l) =>
    (await build(stubMagpie(), l, "analysis", new URLSearchParams("period=today"))).window.start;
  const now = Date.now();
  const midnightAt = (offset) =>
    Date.parse(`${new Date(now + offset * 60000).toISOString().slice(0, 10)}T00:00:00Z`) - offset * 60000;
  assert.deepEqual([await startOf(utc), await startOf(east)], [midnightAt(0), midnightAt(480)]);
});

test("time ranges and stamps follow magpie's clock: tonight, custom times and yesterday by its wall clock and day start", () => {
  const tz = process.env.TZ;
  process.env.TZ = "Asia/Shanghai";
  // magpie cuts days in UTC from 04:00; this process is eight hours ahead. At 03:00 magpie is still on 12-03.
  const clock = { offset: 0, shift: 4 };
  try {
    const now = Date.parse("2026-12-04T03:00:00Z");
    const range = (q) => {
      const { ui } = parseFilter(new URLSearchParams(q), clock, now);
      return { range: ui.range, ...windowOf(ui, clock, now), split: ui.split };
    };
    assert.deepEqual(range("period=tonight"), {
      range: "tonight",
      start: Date.parse("2026-12-03T18:00:00Z"),
      end: now,
      split: Date.parse("2026-12-04T00:00:00Z"),
    });
    // 22:00 to 02:00 is one stretch of magpie's 12-03, which runs to 04:00 on 12-04.
    assert.deepEqual(range("period=custom&from=2026-12-03&to=2026-12-03&fromAt=22:00&toAt=02:00"), {
      range: "custom",
      start: Date.parse("2026-12-03T22:00:00Z"),
      end: Date.parse("2026-12-04T02:00:00Z"),
      split: undefined,
    });
    assert.equal(
      range("period=custom&from=2026-12-02&to=2026-12-03&fromAt=10:00").start,
      Date.parse("2026-12-02T10:00:00Z"),
    );
    assert.deepEqual(range("period=yesterday"), {
      range: "yesterday",
      start: Date.parse("2026-12-02T04:00:00Z"),
      end: Date.parse("2026-12-03T04:00:00Z"),
      split: undefined,
    });
    // Stamps carry magpie's offset, so the page can show them in the reader's zone.
    assert.equal(localStamp(Date.parse("2026-12-03T22:30:00Z"), clock), "2026-12-03T22:30:00+00:00");
    const l = new Ledger({ page: async () => ({ rows: [] }), now: () => now });
    l.adoptClock({ offset: 0, shift: 4 });
    assert.deepEqual(l.status().clock, { offset: 0, shift: 4 });
    l.adoptClock(LOCAL_CLOCK);
    assert.deepEqual(l.status().clock, { zone: "Asia/Shanghai", shift: 0 });
    assert.equal(localStamp(Date.parse("2026-12-03T22:30:00Z"), LOCAL_CLOCK), "2026-12-04T06:30:00+08:00");
  } finally {
    if (tz === undefined) delete process.env.TZ;
    else process.env.TZ = tz;
  }
});

test("a daylight-saving change of magpie's zone dates only the rows after it at the new offset, also after a restart", async () => {
  const tz = process.env.TZ;
  process.env.TZ = "Asia/Shanghai";
  // magpie's zone (not this computer's) moves from +01:00 to +02:00 at 01:00 UTC on 2027-03-28.
  const change = Date.parse("2027-03-28T01:00:00Z");
  const offsetOf = (t) => (t < change ? 60 : 120);
  const point = (t) => ({
    time: zoned(t, offsetOf(t)),
    label: String(new Date(t + offsetOf(t) * 60000).getUTCHours()).padStart(2, "0"),
  });
  const dayStarts = {
    "2027-03-27": Date.parse("2027-03-26T23:00:00Z"),
    "2027-03-28": Date.parse("2027-03-27T23:00:00Z"),
  };
  const dayEnds = { "2027-03-27": dayStarts["2027-03-28"], "2027-03-28": Date.parse("2027-03-28T22:00:00Z") };
  const daySeriesOf = (day) => {
    const out = [];
    for (let t = dayStarts[day]; t < dayEnds[day]; t += HOUR) out.push(point(t));
    return out;
  };
  const a = req(Date.parse("2027-03-27T22:30:00Z")); // 23:30 at +01:00, magpie's 03-27
  const c = req(Date.parse("2027-03-28T00:30:00Z")); // 01:30 at +01:00
  const d = req(Date.parse("2027-03-28T01:30:00Z")); // 03:30 at +02:00
  const b = req(Date.parse("2027-03-28T10:00:00Z")); // 12:00 at +02:00
  const rows = [a, c, d, b];
  let now = Date.parse("2027-03-27T22:40:00Z");
  const page = async (period) => {
    if (period.startsWith("last:")) {
      const span = period === "last:1h" ? HOUR : Number(period.slice(5, -1)) * 1000;
      const series = [];
      for (let t = now - span; t <= now; t += HOUR) series.push(point(t));
      return { rows: rows.filter((r) => Date.parse(r.t) > now - span && Date.parse(r.t) <= now), series };
    }
    const day = period.slice(0, 10);
    return {
      rows: rows.filter((r) => Date.parse(r.t) >= dayStarts[day] && Date.parse(r.t) < Math.min(dayEnds[day], now)),
      series: daySeriesOf(day).filter((p) => Date.parse(p.time) <= now),
    };
  };
  const dated = (l) => l.records().map((r) => [r.day, r.hour]);
  try {
    await withDir(async (dir) => {
      const l = new Ledger({ page, now: () => now, dir: `${dir}/requests`, source: "local", keepDays: 5 });
      l.ready = true;
      l.oldest = "2027-03-24";
      await l.poll();
      assert.deepEqual(dated(l), [["2027-03-27", 23]]);
      // The poll after the change reads back to the last one: the row before the change keeps its
      // date and hour, and the newest row gets the new offset.
      now = Date.parse("2027-03-28T10:30:00Z");
      await l.poll();
      const polled = dated(l);
      assert.equal(polled.length, 4);
      assert.deepEqual(
        [polled[0], polled[3]],
        [
          ["2027-03-27", 23],
          ["2027-03-28", 12],
        ],
      );
      // Rereading the day of the change places it where magpie's page shows it.
      await l.sweep();
      const expected = [
        ["2027-03-27", 23],
        ["2027-03-28", 1],
        ["2027-03-28", 3],
        ["2027-03-28", 12],
      ];
      assert.deepEqual(dated(l), expected);
      assert.deepEqual(windowOf({ range: "yesterday" }, l.clock, now), {
        start: dayStarts["2027-03-27"],
        end: dayStarts["2027-03-28"],
      });
      const today = select(l.rows, windowOf({ range: "today" }, l.clock, now));
      assert.deepEqual(
        series(today, windowOf({ range: "today" }, l.clock, now))
          .buckets.filter((x) => x.calls)
          .map((x) => x.time),
        ["2027-03-28T01:00", "2027-03-28T03:00", "2027-03-28T12:00"],
      );
      assert.equal(localStamp(Date.parse(a.t), l.clock), "2027-03-27T23:30:00+01:00");
      const again = new Ledger({ page, now: () => now, dir: `${dir}/requests`, source: "local", keepDays: 5 });
      await again.restore();
      assert.deepEqual(dated(again), expected);
    });
  } finally {
    if (tz === undefined) delete process.env.TZ;
    else process.env.TZ = tz;
  }
});

test("the sweep rereads yesterday until three hours into today and once after, while it is pending, and once after a sleep", async () => {
  let now = 0;
  const asked = [];
  const l = new Ledger({
    now: () => now,
    keepDays: 5,
    page: async (period) => {
      if (!isRangeCheck(period)) asked.push(period.slice(0, 10));
      return { rows: [] };
    },
  });
  l.ready = true;
  l.oldest = "2026-11-30";
  const sweep = async (day, hh, mm) => {
    now = at(day, hh, mm);
    asked.length = 0;
    await l.sweep();
    return [...asked];
  };
  assert.deepEqual(await sweep("2026-12-04", 0, 30), ["2026-12-04", "2026-12-03"]);
  assert.deepEqual(await sweep("2026-12-04", 2, 50), ["2026-12-04", "2026-12-03"]);
  assert.deepEqual(await sweep("2026-12-04", 3, 0), ["2026-12-04", "2026-12-03"]);
  assert.deepEqual(await sweep("2026-12-04", 3, 10), ["2026-12-04"]);
  l.pending.add("2026-12-03");
  assert.deepEqual(await sweep("2026-12-04", 9, 0), ["2026-12-04", "2026-12-03"]);
  assert.deepEqual(await sweep("2026-12-04", 9, 10), ["2026-12-04"]);
  // The last read of 12-04 was before its day ended.
  assert.deepEqual(await sweep("2026-12-05", 8, 0), ["2026-12-05", "2026-12-04"]);
  assert.deepEqual(await sweep("2026-12-05", 8, 10), ["2026-12-05"]);
});

test("two ledgers keep their own key names, strings and cached option lists", async () => {
  const t0 = recentToday();
  const make = (label, model) => {
    const l = new Ledger({
      page: async () => ({ rows: [] }),
      accounts: async () => ({ data: [{ kind: "key", provider: "deepseek", id: "fp1", label }] }),
    });
    l.merge([req(t0, { provider: "deepseek", providerAccount: "", providerKeyId: "fp1", model })]);
    l.ready = true;
    l.oldest = localDate(-91);
    return l;
  };
  const a = make("A main", "model-a");
  const b = make("B main", "model-b");
  await a.loadKeyNames();
  assert.equal(filterOptions(b).upstreamKey[0].name, "fp1");
  await b.loadKeyNames();
  assert.deepEqual([filterOptions(a).upstreamKey[0].name, filterOptions(b).upstreamKey[0].name], ["A main", "B main"]);
  assert.deepEqual(
    [group(allRows(a.rows), "upstreamKey")[0].name, group(allRows(b.rows), "upstreamKey")[0].name],
    ["A main", "B main"],
  );
  assert.deepEqual([a.rows.model.has("model-b"), b.rows.model.has("model-a")], [false, false]);
});

test("the string table lets go of the strings of rows past retention", () => {
  const now = at("2026-12-03", 20);
  const l = new Ledger({ page: async () => ({ rows: [] }), now: () => now, keepDays: 2 });
  l.merge(Array.from({ length: 1500 }, (_, i) => req(at("2026-11-20", 9) + i, { session: `old-${i}` })));
  l.merge([req(at("2026-12-03", 9), { session: "new" })]);
  l.dropExpired(now);
  assert.deepEqual([l.rows.session.has("old-1"), l.rows.session.has("new")], [false, true]);
});

test("changedSince tells the hours whose rows were added, updated, dropped or expired, and changes to every row", () => {
  const now = at("2026-12-03", 20);
  const l = new Ledger({ page: async () => ({ rows: [] }), now: () => now, keepDays: 3 });
  const kept = req(at("2026-12-02", 9));
  l.merge([req(at("2026-11-29", 9)), kept, req(at("2026-12-03", 9))]);
  const morning = { start: at("2026-12-03", 0), end: at("2026-12-03", 12) };
  const noon = { start: at("2026-12-03", 12), end: at("2026-12-03", 13) };
  const yesterday = { start: at("2026-12-02", 0), end: at("2026-12-03", 0) };
  const everything = { start: Number.NEGATIVE_INFINITY, end: Number.POSITIVE_INFINITY };

  let v = l.version;
  l.merge([req(at("2026-12-03", 10, 30))]);
  assert.deepEqual(
    [morning, noon, yesterday].map((s) => l.changedSince(v, [s])),
    [true, false, false],
  );
  assert.equal(l.changedSince(v, [yesterday, morning]), true);

  v = l.version;
  l.merge([kept]);
  assert.equal(l.changedSince(v, [everything]), false, "a row merged again unchanged");
  l.merge([{ ...kept, cost: 3 }]);
  assert.deepEqual([l.changedSince(v, [yesterday]), l.changedSince(v, [morning])], [true, false]);

  v = l.version;
  l.drop(yesterday.start, yesterday.end);
  assert.deepEqual([l.changedSince(v, [yesterday]), l.changedSince(v, [morning])], [true, false]);

  v = l.version;
  l.dropExpired(now);
  assert.deepEqual(
    [l.changedSince(v, [{ start: at("2026-11-29", 0), end: at("2026-11-29", 12) }]), l.changedSince(v, [morning])],
    [true, false],
  );
  assert.ok(
    [...l.changedHours.keys()].every((h) => (h + 1) * HOUR > at("2026-12-01", 0)),
    "hours before the retention limit are let go",
  );

  v = l.version;
  l.applyKeyNames([{ kind: "key", id: "fp1", label: "Main", provider: "claude" }]);
  assert.equal(l.changedSince(v, [morning]), true, "new key names change every row");
});

test("freshen polls once the last poll is older than maxAge, joins the poll under way, and waits for it no longer than asked", async () => {
  const calls = [];
  let release = () => {};
  const l = new Ledger({
    page: async (period) => {
      calls.push(period);
      if (calls.length === 1) await new Promise((r) => (release = r));
      return { rows: [] };
    },
  });
  l.ready = true;
  l.oldest = localDate(-91);
  const t0 = Date.now();
  const timer = l.poll();
  await Promise.all([l.freshen(3000, 200), l.freshen(3000, 200)]);
  const waited = Date.now() - t0;
  assert.ok(waited >= 150 && waited < 1000, `waited ${waited} ms`);
  const t1 = Date.now();
  await l.freshen(3000, 200);
  assert.ok(Date.now() - t1 < 100, "a poll that hangs holds up views once");
  release();
  await timer;
  assert.deepEqual(calls, ["last:1h"], "one poll for the timer and both views");
  await l.freshen(3000, 200);
  assert.equal(calls.length, 1, "polled a moment ago");
  await new Promise((r) => setTimeout(r, 30));
  await l.freshen(20, 200);
  assert.equal(calls.length, 2);
  assert.match(calls[1], /^last:\d+s$/);
});

test("freshen does not hold up a view while the startup load runs, nor poll after it: that load reads up to now", async () => {
  const calls = [];
  let release = () => {};
  const held = new Promise((r) => (release = r));
  const l = new Ledger({
    page: async (period) => {
      calls.push(period);
      await held;
      return { rows: [] };
    },
  });
  // As after restoring a saved copy: views are served while the days since are read.
  l.ready = true;
  const load = l.sync.initial();
  const t0 = Date.now();
  await l.freshen(3000, 200);
  assert.ok(Date.now() - t0 < 100, `waited ${Date.now() - t0} ms`);
  release();
  await load;
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(
    calls.filter((p) => p.startsWith("last:")),
    [],
  );
});

test("copy: a copy of an unknown format is not loaded, and the whole retention period is fetched again", async () => {
  await withDir(async (dir) => {
    const store = `${dir}/requests`;
    const now = at("2026-12-03", 20);
    const old = {
      format: 1,
      source: "local",
      savedAt: now - 3600000,
      oldest: "2026-12-01",
      strings: [],
      cols: { t: [0] },
    };
    await fs.writeFile(`${store}.json.gz`, (await import("node:zlib")).gzipSync(JSON.stringify(old)));
    const asked = [];
    const l = new Ledger({
      dir: store,
      source: "local",
      now: () => now,
      keepDays: 3,
      page: async (period) => {
        if (!isRangeCheck(period)) asked.push(period);
        return period === "all" ? { series: [{ time: "2026-12-01" }] } : { rows: [] };
      },
    });
    await l.initial();
    assert.deepEqual(asked, ["all", "2026-12-03..2026-12-03", "2026-12-02..2026-12-02", "2026-12-01..2026-12-01"]);
    assert.equal(l.status().rows, 0);
  });
});

test("retention: a first start fetches every day magpie has, up to 366 days back, and the status says whether older days were left out", async () => {
  const now = at("2026-12-03", 20);
  const start = async (first) => {
    const asked = [];
    const l = new Ledger({
      now: () => now,
      page: async (period) => {
        if (period === "all") return { series: [{ time: first }] };
        if (!isRangeCheck(period)) asked.push(period.slice(0, 10));
        return { rows: [] };
      },
    });
    await l.initial();
    const { oldest, cut } = l.status();
    return [asked.length, asked.at(-1), oldest, cut];
  };
  assert.deepEqual(await start("2026-06-15"), [172, "2026-06-15", "2026-06-15", false]);
  assert.deepEqual(await start("2024-01-01"), [366, "2025-12-03", "2025-12-03", true]);
});

test("copy: a restored copy that begins after the limit also fetches the days magpie has before it, once; without magpie's first day it still loads", async () => {
  await withDir(async (dir) => {
    const store = `${dir}/requests`;
    const now = at("2026-12-03", 20);
    const older = req(at("2026-11-26", 9));
    const recent = req(at("2026-12-02", 9));
    const kept = new Ledger({
      dir: store,
      source: "local",
      now: () => now,
      keepDays: 3,
      page: async () => ({ rows: [] }),
    });
    kept.merge([recent]);
    kept.ready = true;
    kept.oldest = "2026-12-01";
    await kept.save();
    const open = (asked, all = async () => ({ series: [{ time: "2026-11-26" }] })) =>
      new Ledger({
        dir: store,
        source: "local",
        now: () => now,
        keepDays: 10,
        page: async (period) => {
          if (isRangeCheck(period)) return {};
          asked.push(period.slice(0, 10));
          if (period === "all") return all();
          const day = { "2026-12-02": [recent], "2026-11-26": [older] };
          return { rows: day[period.slice(0, 10)] || [] };
        },
      });
    const blind = [];
    const unread = open(blind, async () => {
      throw new Error("magpie is not up");
    });
    await unread.initial();
    assert.deepEqual(
      [blind, unread.ready, unread.records().length, unread.oldest],
      [["all", "2026-12-03", "2026-12-02"], true, 1, "2026-12-01"],
    );
    const asked = [];
    const l = open(asked);
    await l.initial();
    assert.deepEqual(asked, [
      "all",
      "2026-12-03",
      "2026-12-02",
      "2026-11-30",
      "2026-11-29",
      "2026-11-28",
      "2026-11-27",
      "2026-11-26",
    ]);
    assert.deepEqual([stored(l), l.oldest], [[compact(older), compact(recent)], "2026-11-26"]);
    const again = [];
    await open(again).initial();
    assert.deepEqual(again, ["all", "2026-12-03", "2026-12-02"]);
  });
});

test("merging pages newest first, and a refetched earlier day, keeps the rows in time order without a re-sort", () => {
  const l = new Ledger({ page: async () => ({ rows: [] }) });
  const t = at("2026-12-03", 9);
  l.merge([req(t + 3000), req(t + 2000), req(t + 1000)]);
  l.merge([req(t + 5000), req(t + 4000)]);
  l.merge([req(t + 2500), req(t - 1000)]);
  assert.deepEqual(
    Array.from(l.rows.t.subarray(0, l.rows.n), (x) => x - t),
    [-1000, 1000, 2000, 2500, 3000, 4000, 5000],
  );
});

test("a sweep writes only the days that changed, then the index; nothing when nothing changed", async () => {
  await withDir(async (dir) => {
    const store = `${dir}/requests`;
    const now = at("2026-12-03", 20);
    const day = { "2026-12-03": [req(at("2026-12-03", 9))], "2026-11-28": [req(at("2026-11-28", 9))] };
    const page = async (period) =>
      period === "all" ? { series: [{ time: "2026-11-28" }] } : { rows: day[period.slice(0, 10)] || [] };
    const l = new Ledger({ dir: store, source: "local", now: () => now, keepDays: 10, page });
    await l.initial();
    const segment = (t) => `${new Date(t).toISOString().slice(0, 10)}.seg`;
    const today = segment(at("2026-12-03", 9));
    assert.deepEqual((await fs.readdir(store)).sort(), [segment(at("2026-11-28", 9)), today, "index.json"].sort());
    const clear = async () => {
      for (const name of await fs.readdir(store)) await fs.rm(`${store}/${name}`);
    };
    await clear();
    await l.sweep();
    assert.deepEqual(await fs.readdir(store), []);
    day["2026-12-03"].push(req(at("2026-12-03", 10)));
    await l.sweep();
    // Today's segment was saved, so the row it gained goes to a delta.
    const written = (await fs.readdir(store)).map((n) => n.replace(/\.[0-9a-z]+\.1\.delta$/, ".delta"));
    assert.deepEqual(written.sort(), [today.replace(".seg", ".delta"), "index.json"].sort());
    // A restored copy is already on disk.
    const again = new Ledger({ dir: store, source: "local", now: () => now, keepDays: 10, page });
    await again.initial();
    assert.equal(again.records().length, 2);
    await clear();
    await again.sweep();
    assert.deepEqual(await fs.readdir(store), []);
  });
});

test("rows by column: a column widens for a value that does not fit, and every value reads back exactly, also after a save and restore", async () => {
  await withDir(async (dir) => {
    const store = `${dir}/requests`;
    const now = at("2026-12-03", 20);
    const t0 = at("2026-12-03", 9);
    const small = req(t0, { in: 7, cost: 0.25 });
    // Past 16 and 32 bits, and fractions; then more sessions than 16-bit string ids hold.
    const wide = req(t0 + 1, { in: 70000, out: 2 ** 33, cost: 1 / 3, up_bytes: 2 ** 40, ms: 1.5 });
    const many = Array.from({ length: 70000 }, (_, i) => req(t0 + 2 + i, { session: `s-${i}` }));
    const first = await savedLedger(store, [small, wide, ...many], now);
    const again = new Ledger({ dir: store, source: "local", now: () => now, page: async () => ({ rows: [] }) });
    await again.restore();
    for (const l of [first, again]) {
      const rows = l.records();
      const [a, b] = rows;
      assert.deepEqual(
        [a.in, a.cost, b.in, b.out, b.cost, b.upBytes, b.ms],
        [7, 0.25, 70000, 2 ** 33, 1 / 3, 2 ** 40, 1.5],
      );
      assert.deepEqual([rows.length, rows[1].session, rows.at(-1).session], [70002, "", "s-69999"]);
    }
  });
});

test("totals: a try handed on is a try whose tokens and cost count, but neither a request nor a failed request", () => {
  const t0 = recentToday();
  const rows = allRows(
    ledgerOf([
      ...retriedPair(t0, { cost: 1 }),
      req(t0 + 100, { route_id: 9, status: 503, err: "down", handed_on: true, cost: 0.5, in: 40, out: 0 }),
      req(t0 + 110, { route_id: 9, tries: 2, status: 502, err: "bad", cost: 0 }),
      req(t0 + 200),
    ]).rows,
  );
  const s = total(rows);
  assert.deepEqual(
    [s.calls, s.tries, s.handedOn, s.errors, s.retried, s.retriedOk, s.failureRate],
    [3, 5, 2, 1, 2, 1, 1 / 3],
  );
  // The handed-on tries' cost (1 + 0.5) and input (40) count in the sums.
  assert.deepEqual([s.cost, s.input], [1 + 1 + 0.5 + 0 + 1, 0 + 10 + 40 + 10 + 10]);
});

test("costs are summed exactly, so a total does not depend on the order or grouping of its rows", async (ctx) => {
  atNoon(ctx);
  const t0 = recentToday(3 * 3600000);
  const l = ledgerOf([req(t0, { cost: 0.1 }), req(t0 + 1000, { cost: 0.2 }), req(t0 + 2000, { cost: 0.3 })]);
  const rows = select(l.rows, { start: 0, end: Date.now() + 1 });
  assert.equal(total(rows).cost, 0.6);
  assert.equal(pivot(rows, "model", "callerKey").total.cost, 0.6);
  assert.equal((await view(l, "usage", "period=today")).kpi.cost, 0.6);
});

test("cost per request leaves out requests with tokens but no price; the unpriced count covers every try", () => {
  const t0 = recentToday();
  const rows = allRows(
    ledgerOf([
      req(t0, { cost: 3 }),
      req(t0 + 1, { cost: 0, priced: false }),
      req(t0 + 2, { cost: 0, priced: false, handed_on: true, status: 429, err: "limit" }),
      req(t0 + 3, { cost: 1 }),
    ]).rows,
  );
  const s = total(rows);
  assert.deepEqual([s.calls, s.unpriced, s.avgCost], [3, 2, 4 / 2]);
});

test("series splits and filter options count requests, not tries", () => {
  const t0 = new Date().setHours(0, 30, 0, 0);
  const l = ledgerOf(retriedPair(t0, { callerKeyId: "k9" }));
  const s = series(allRows(l.rows), { start: new Date().setHours(0, 0, 0, 0), end: t0 + 3600000 }, ["callerKey"]);
  assert.deepEqual([s.buckets[0].calls, s.buckets[0].callerKey.k9.calls], [1, 1]);
  assert.equal(dayOptions(l)[0].calls, 1);
});

test("failures and retries: failed requests and failed tries come from the ledger under any filter, each under its cause; a try handed on is no failed request", async () => {
  const t0 = recentToday();
  const l = ledgerOf([
    ...retriedPair(t0, { effort: "high" }),
    req(t0 + 100, { route_id: 9, status: 503, err: "down", handed_on: true, effort: "high" }),
    req(t0 + 110, { route_id: 9, tries: 3, status: 502, err: "bad", effort: "high" }),
    req(t0 + 200, { effort: "high" }),
  ]);
  const d = await view(l, "anomalies", "period=7d&effort=high");
  const h = d.health;
  assert.deepEqual([h.requests, h.failed, h.blocked, h.canceled, h.retriedOk, h.failureRate], [3, 1, 0, 0, 1, 1 / 3]);
  assert.deepEqual(
    d.causes.map((g) => [g.cause, g.failed, g.rescued]),
    [
      ["providerError", 1, 1],
      ["limitHit", 0, 1],
    ],
  );
  assert.equal(d.shownTotal, 3);
});

test("records list a try handed on as a retry, and the request's row carries its tries", async () => {
  const t0 = recentToday();
  const d = await view(ledgerOf(retriedPair(t0)), "requests", "period=7d&mode=records&sort=recent");
  assert.deepEqual(
    d.records.map((r) => [r.kind, r.tries]),
    [
      ["ok", 2],
      ["retried", 0],
    ],
  );
  const sessions = await view(ledgerOf(retriedPair(t0, { session: "s1" })), "requests", "period=7d&mode=sessions");
  assert.equal(sessions.sessions[0].calls, 1);
});

test("accounts: a row served by an upstream API key stands in for its account, named by the key and identified by its fingerprint", () => {
  const t0 = recentToday();
  const keyed = { providerAccount: "", provider: "openai", providerName: "OpenAI", access: "api" };
  const rows = allRows(
    ledgerOf([
      req(t0, { ...keyed, providerKeyId: "a1b2c3d4e5", providerKeyName: "main", cost: 4 }),
      req(t0 + 1, { ...keyed, providerKeyId: "ffff000011", cost: 3 }),
      req(t0 + 2, { ...keyed, cost: 2 }),
      req(t0 + 3, { cost: 1 }),
    ]).rows,
  );
  assert.deepEqual(
    group(rows, "account").map((g) => [g.id, g.name, g.extra]),
    [
      ["openai/a1b2c3d4e5", "main", "OpenAI"],
      ["openai/ffff000011", "ffff000011", "OpenAI"],
      ["", t("(no account)"), "OpenAI"],
      ["claude/x@a", "x@a", "Claude"],
    ],
  );
  assert.deepEqual(
    group(rows, "upstreamKey").map((g) => [g.id, g.name]),
    [
      ["openai/a1b2c3d4e5", "main"],
      ["", t("(no upstream key)")],
      ["openai/ffff000011", "ffff000011"],
    ],
  );
  const { ui } = parseFilter(new URLSearchParams("period=7d&account=openai/a1b2c3d4e5"), LOCAL_CLOCK);
  assert.equal(select(rows.tb, { start: 0, end: Date.now() + 1 }, ui).idx.length, 1);
});

test("dimensions: requested model, purpose, subagent, served tier, error type, source and week group by magpie's fields", () => {
  const rows = allRows(
    ledgerOf([
      req(at("2026-12-02", 10), {
        req: "fast-group",
        kind: "review",
        subagent: "agent-123456789",
        tier_served: "priority",
      }),
      req(at("2026-12-06", 10), { status: 429, err: "limit", err_type: "rate_limit_error", source: "log" }),
      req(at("2026-12-07", 10), { source: "reported" }),
    ]).rows,
  );
  const ids = (dim) => Array.from(rows.idx, (i) => DIMENSIONS[dim].id(rows.tb, i));
  const names = (dim) => Array.from(rows.idx, (i) => DIMENSIONS[dim].name(rows.tb, i));
  assert.deepEqual(ids("requested"), ["fast-group", "", ""]);
  assert.deepEqual(names("purpose"), ["review", t("(unmarked)"), t("(unmarked)")]);
  assert.deepEqual(names("subagent"), ["agent-12", t("(main agent)"), t("(main agent)")]);
  assert.deepEqual(names("tier"), ["priority", t("(not reported)"), t("(not reported)")]);
  assert.deepEqual(ids("errorType"), ["", "rate_limit_error", ""]);
  assert.deepEqual(names("source"), [t("Gateway"), t("Agent session file"), t("Reported by client")]);
  // Weeks start on Monday: Wednesday 12-02 and Sunday 12-06 share a week, Monday 12-07 starts the next.
  assert.deepEqual(ids("week"), ["2026-11-30", "2026-11-30", "2026-12-07"]);
  assert.equal(DIMENSIONS.week.time, true);
});

test("filters: the new dimensions filter from the page query, and each has an option list", () => {
  const t0 = recentToday();
  const l = ledgerOf([req(t0, { kind: "compact", subagent: "s1", err_type: "x" }), req(t0 + 1)]);
  const { ui } = parseFilter(new URLSearchParams("period=7d&purpose=compact"), LOCAL_CLOCK);
  assert.equal(ui.purpose, "compact");
  assert.equal(select(l.rows, { start: 0, end: Date.now() + 1 }, ui).idx.length, 1);
  const opts = filterOptions(l);
  for (const k of ["requested", "purpose", "tier", "upstreamKey", "errorType", "source"]) assert.ok(opts[k], k);
  assert.deepEqual(
    opts.subagent.map((o) => o.id),
    ["s1"],
  );
  assert.deepEqual(
    opts.purpose.map((o) => o.id),
    ["compact"],
  );
});

test("magpie's own calls (tests, MCP tool calls, search API asks) are listed but counted nowhere", async () => {
  const t0 = recentToday();
  const l = ledgerOf([
    req(t0, { source: "probe", kind: "provider_test", cost: 5, in: 100 }),
    req(t0 + 1, { source: "search", kind: "web_search", status: 401, err: "bad key", in: 0, out: 0, cost: 0 }),
    req(t0 + 2, { source: "mcp", kind: "mcp" }),
    req(t0 + 3, { cost: 1 }),
  ]);
  const s = total(allRows(l.rows));
  assert.deepEqual([s.calls, s.tries, s.errors, s.rejected, s.cost], [1, 1, 0, 0, 1]);
  assert.deepEqual(dayOptions(l).map((d) => [d.calls, d.cost])[0], [1, 1]);
  const failures = await view(l, "anomalies", "period=7d");
  assert.deepEqual([failures.causes, failures.shownTotal, failures.now.open], [[], 0, []]);
  const records = await view(l, "requests", "period=7d&mode=records");
  assert.deepEqual([records.records.length, records.kpi.calls], [4, 1]);
});

test("a record's error is sent once, keys masked, up to 1200 characters", async () => {
  const err = `upstream said: sk-ant-${"a".repeat(40)} ${"x".repeat(2000)}`;
  const l = ledgerOf([req(recentToday(), { status: 500, err })]);
  const [r] = (await view(l, "requests", "period=7d&mode=records")).records;
  assert.equal(r.fullMessage, undefined);
  assert.equal(r.message.length, 1200);
  assert.ok(r.message.startsWith("upstream said: ") && !r.message.includes("a".repeat(40)), "keys are masked");
});

test("a session by hour pivot keeps its data under 200 KB: rows past it merge into Other, and the page is told how many", async () => {
  const t0 = Date.now() - 20 * HOUR;
  const rows = [];
  for (let s = 0; s < 600; s++)
    for (let h = 0; h < 3; h++) rows.push(req(t0 + ((s + h * 7) % 18) * HOUR, { session: `s${s}`, cost: 1 + (s % 5) }));
  const l = ledgerOf(rows);
  const d = await view(l, "analysis", "period=24h&rows=session&cols=hour&metric=cost&all=1");
  assert.ok(JSON.stringify(d).length <= 200 * 1024, `${JSON.stringify(d).length} bytes`);
  const other = d.rows.at(-1);
  assert.equal(other.id, OTHER);
  assert.equal(d.rowsCut, 600 - (d.rows.length - 1));
  assert.ok(d.rowsCut > 0);
  assert.equal(
    d.rows.reduce((n, r) => n + r.stat.calls, 0),
    1800,
  );
  // Below the limit nothing is cut.
  assert.equal((await view(l, "analysis", "period=24h&rows=session&cols=hour&metric=cost")).rowsCut, 0);
});

/** Rows of three models: "a" costs most; "b" and "c" merge into "Other" when one row is shown. */
function metricRows() {
  const t0 = recentToday();
  const zero = { in: 0, out: 0, cache_read: 0, cache_write: 0 };
  return [
    req(t0, { model: "a", cost: 10, in: 1000, out: 100, cache_read: 8000, cache_write: 900, queued_ms: 200 }),
    req(t0 + 1, { model: "a", cost: 10, status: 500, err: "x", ...zero }),
    req(t0 + 2, { model: "b", cost: 1, ...zero, in: 100, out: 10, status: 500, err: "boom", queued_ms: 1000 }),
    // An unpriced request read from an agent session file: no queue, and no price for its tokens.
    req(t0 + 3, { model: "c", cost: 0, priced: false, ...zero, in: 300, out: 30, source: "log" }),
    req(t0 + 4, { model: "c", cost: 2, in: 500, out: 50, cache_read: 400, cache_write: 100, reasoning: 20 }),
    req(t0 + 5, { model: "c", cost: 0.5, ...zero, in: 200, status: 429, err: "limit", handed_on: true }),
  ];
}

test("pivot metrics: token types, failure rate, cost per 1M tokens, average context and queue wait come from sums, also in merged rows", () => {
  const p = pivot(allRows(ledgerOf(metricRows()).rows), "model", "", { maxRows: 1 });
  assert.deepEqual(
    p.rows.map((r) => r.id),
    ["a", OTHER],
  );
  const other = p.rows[1].stat;
  assert.deepEqual(
    [other.input, other.output, other.cacheRead, other.cacheWrite, other.reasoning],
    [100 + 300 + 500 + 200, 10 + 30 + 50, 400, 100, 20],
  );
  assert.equal(other.failureRate, 1 / 3);
  // The unpriced request's tokens are not in the base; the handed-on try's are.
  assert.equal(other.costPerMTok, ((1 + 2 + 0.5) / (110 + 1050 + 200)) * 1e6);
  // Per request, not the mean of the two models' means (100 and 650).
  assert.equal(other.avgContext, (100 + 300 + 1000) / 3);
  // Gateway requests only: the session-file row never waited in magpie's queue.
  assert.equal(other.avgQueue, (1000 + 0) / 2);
  const a = p.rows[0].stat;
  assert.deepEqual([a.failureRate, a.avgContext, a.avgQueue], [0.5, 9900, 100]);
  assert.equal(p.total.avgContext, (9900 + 100 + 300 + 1000) / 4);
});

test("analysis takes the new metrics, ranks ratio metrics by cost and token metrics by themselves", async () => {
  const l = ledgerOf(metricRows());
  for (const metric of ["failureRate", "costPerMTok", "avgContext", "avgQueue"]) {
    const d = await view(l, "analysis", `period=7d&rows=model&cols=&metric=${metric}`);
    assert.equal(d.metric, metric);
    assert.deepEqual(
      d.rows.map((r) => r.id),
      ["a", "c", "b"],
      metric,
    );
  }
  const d = await view(l, "analysis", "period=7d&rows=model&cols=&metric=reasoning");
  assert.deepEqual(
    d.rows.map((r) => [r.id, r.stat.reasoning]),
    [
      ["c", 20],
      ["a", 0],
      ["b", 0],
    ],
  );
});

/** A pseudo-random number in [0, 1) from a fixed seed, so a failure repeats. */
function seeded(seed) {
  return () => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed / 2 ** 31;
  };
}

/** The exact percentile `p` of `values` by nearest rank. */
const exactPercentile = (values, p) => values.toSorted((a, b) => a - b)[Math.max(1, Math.ceil(p * values.length)) - 1];

test("latency percentiles: p50 and p95 of duration and TTFT are within 4.5% of the exact ones, also merged into Other", async (ctx) => {
  atNoon(ctx);
  const rand = seeded(7);
  // From 1 ms to an hour, spread evenly by ratio.
  const logUniform = (hi) => Math.max(1, Math.round(hi ** rand()));
  const t0 = recentToday();
  const rows = [];
  for (let i = 0; i < 3000; i++) {
    const ms = logUniform(3600000);
    rows.push(req(t0 + i, { model: `m${i % 7}`, cost: 7 - (i % 7), ms, ttft_ms: Math.min(ms, logUniform(60000)) }));
  }
  for (let i = 0; i < 40; i++)
    rows.push(req(t0 + 4000 + i, { model: "rare", cost: 0.1, ms: logUniform(9000), ttft_ms: 0 }));
  // Timings count answered requests only.
  rows.push(
    req(t0 + 5000, { model: "m4", status: 500, err: "x", ms: 9e6, ttft_ms: 9e6 }),
    req(t0 + 5001, { model: "m5", status: 499, err: "the agent canceled the request", ms: 9e6, ttft_ms: 9e6 }),
  );
  const check = (stat, of, label) => {
    const answered = of.filter((r) => r.status === 200);
    for (const [field, key] of [
      ["Ms", "ms"],
      ["Ttft", "ttft_ms"],
    ]) {
      const values = answered.map((r) => r[key]).filter((v) => v > 0);
      for (const [p, name] of [
        [0.5, `p50${field}`],
        [0.95, `p95${field}`],
      ]) {
        const want = exactPercentile(values, p);
        assert.ok(Math.abs(stat[name] - want) <= 0.045 * want, `${label} ${name}: ${stat[name]} vs ${want}`);
      }
    }
  };
  const l = ledgerOf(rows);
  check(total(allRows(l.rows), true), rows, "total");
  const shown = ["m0", "m1", "m2"];
  const rest = rows.filter((r) => !shown.includes(r.model));
  const byModel = pivot(allRows(l.rows), "model", "", { maxRows: 3, latency: true });
  assert.deepEqual(
    byModel.rows.map((r) => r.id),
    [...shown, OTHER],
  );
  check(byModel.rows[3].stat, rest, "Other row");
  check(
    byModel.rows[0].stat,
    rows.filter((r) => r.model === "m0"),
    "m0",
  );
  const byProvider = pivot(allRows(l.rows), "provider", "model", { maxCols: 3, latency: true });
  assert.equal(byProvider.columns.at(-1).id, OTHER);
  check(byProvider.columns.at(-1).stat, rest, "Other column");
  check(byProvider.rows[0].cells[OTHER], rest, "Other cell");

  check((await view(l, "usage", "period=today")).kpi, rows, "Usage key figures");
  check((await view(l, "requests", "period=today")).kpi, rows, "requests key figures");
  for (const metric of ["p50Ms", "p95Ms", "p50Ttft", "p95Ttft"]) {
    const d = await view(l, "analysis", `period=7d&rows=provider&cols=model&metric=${metric}`);
    assert.equal(d.metric, metric);
    assert.deepEqual(
      d.columns.map((c) => c.id),
      ["m0", "m1", "m2", "m3", "m4", "m5", "m6", "rare"],
      `${metric} ranks by cost`,
    );
    check(d.total, rows, `analysis total by ${metric}`);
    check(
      d.columns[3].stat,
      rows.filter((r) => r.model === "m3"),
      `analysis column by ${metric}`,
    );
    assert.equal(d.rows[0].cells.m3[metric], d.columns[3].stat[metric]);
  }
  // A pivot by another metric does not collect them for its rows, columns and cells; a table without columns does,
  // for its TTFT p95 column.
  const byCost = await view(l, "analysis", "period=7d&rows=model&cols=provider&metric=cost");
  assert.equal(byCost.rows[0].stat.p95Ms, undefined);
});

test("a latency histogram reads the same whether it lists its values or counts them, and when merged", () => {
  const rand = seeded(11);
  const values = Array.from({ length: 700 }, () => 2 ** (rand() * 30));
  const whole = new Hist();
  for (const v of values) whole.add(latencyBucket(v));
  const ps = [0.01, 0.5, 0.95, 0.99, 1];
  for (const sizes of [[1], [5, 695], [695, 5], [60, 60, 60, 520], [128, 1, 571], [350, 350]]) {
    const parts = [];
    let from = 0;
    for (const n of sizes) {
      const h = new Hist();
      for (const v of values.slice(from, from + n)) h.add(latencyBucket(v));
      parts.push(h);
      from += n;
    }
    const merged = new Hist();
    for (const h of parts) merged.merge(h);
    const expected = from === values.length ? whole : parts[0];
    assert.deepEqual(
      ps.map((p) => merged.at(p)),
      ps.map((p) => expected.at(p)),
      sizes.join("+"),
    );
    assert.equal(merged.n, from);
  }
  assert.equal(new Hist().at(0.5), null);
});

test("records pages match a full sort for every order, ties and equal times included", async () => {
  let x = 7;
  const rand = (n) => {
    x = (x * 1103515245 + 12345) % 2147483648;
    return x % n;
  };
  const t0 = Date.now() - 5 * 86400000;
  const raw = [];
  for (let i = 0; i < 1500; i++) {
    // Few distinct values and shared timestamps, so ties are common.
    raw.push(
      req(t0 + rand(400) * 60000, {
        cost: rand(4) / 2,
        ms: rand(5) * 1000,
        ttft: rand(3) * 100,
        cache_write: rand(3) * 10,
        in: rand(6),
      }),
    );
  }
  const l = ledgerOf(raw);
  const rows = l.records();
  const keys = {
    cost: (r) => r.cost,
    ms: (r) => r.ms,
    ttft: (r) => r.ttft,
    cw: (r) => r.cw,
    in: (r) => r.in + r.cr + r.cw,
  };
  // Smallest first, a request without a time taken has none to rank by and comes last.
  const up = (k, key) => (r) => (key(r) || !["ms", "ttft"].includes(k) ? key(r) : Number.POSITIVE_INFINITY);
  const names = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });
  const full = {
    recent: [...rows].reverse(),
    "recent:asc": rows,
    model: [...rows].sort((a, b) => names.compare(a.model, b.model) || b.t - a.t),
    "model:desc": [...rows].sort((a, b) => names.compare(b.model, a.model) || b.t - a.t),
    ...Object.fromEntries(
      Object.entries(keys).flatMap(([k, key]) => [
        [k, [...rows].sort((a, b) => key(b) - key(a) || b.t - a.t)],
        [`${k}:asc`, [...rows].sort((a, b) => up(k, key)(a) - up(k, key)(b) || b.t - a.t)],
      ]),
    ),
  };
  for (const [sort, list] of Object.entries(full)) {
    for (const page of [1, 2, 7, 30]) {
      const d = await view(l, "requests", `period=7d&mode=records&sort=${sort}&page=${page}`);
      assert.equal(d.shownTotal, 1500);
      assert.deepEqual(
        d.records.map((r) => r.routeId),
        list.slice((page - 1) * 50, page * 50).map((r) => r.routeId),
        `${sort} page ${page}`,
      );
    }
  }
});

test("usage: key breakdowns carry only what the key table shows, rounded, and the expanded key keeps its accounts", async () => {
  const t0 = recentToday();
  const l = ledgerOf([
    req(t0, { callerKeyId: "k1", cost: 1 / 3, model: "m1" }),
    req(t0 + 1, { callerKeyId: "k1", cost: 2 / 3, model: "m2", providerAccount: "y@a" }),
    req(t0 + 2, { callerKeyId: "k2", cost: 1 }),
  ]);
  const d = await view(l, "usage", "period=7d&open=k1");
  const b = d.keyBreakdowns.k1;
  assert.deepEqual(Object.keys(b).sort(), ["agents", "bucket", "first", "id", "last", "models", "providers"]);
  assert.deepEqual(Object.keys(b.models[0]).sort(), [
    "calls",
    "cost",
    "errors",
    "hitRate",
    "id",
    "name",
    "share",
    "tokens",
  ]);
  assert.deepEqual(Object.keys(b.providers[0]).sort(), ["calls", "cost", "id", "name"]);
  assert.deepEqual(Object.keys(b.agents[0]).sort(), ["calls", "cost", "id", "name", "share"]);
  assert.deepEqual(
    b.models.map((m) => [m.id, m.cost, m.share]),
    [
      ["m2", 0.666667, 0.666667],
      ["m1", 0.333333, 0.333333],
    ],
  );
  assert.deepEqual(
    d.open.accounts.map((a) => [a.name, a.cost, a.calls]),
    [
      ["y@a", 2 / 3, 1],
      ["x@a", 1 / 3, 1],
    ],
  );
  assert.equal(d.open.models[0].cost, 2 / 3);
});

test("usage: trend splits keep the keys the chart can draw, the top 8 by cost, requests or tokens, in full", async () => {
  const t0 = recentToday();
  const small = { in: 100, out: 5, cache_read: 0, cache_write: 0 };
  const raw = [];
  for (let i = 0; i < 10; i++) raw.push(req(t0 + i, { callerKeyId: `k${i}`, cost: 10 - i, ...small }));
  // k10 leads by requests and k11 by tokens; neither costs anything.
  for (let i = 0; i < 20; i++) raw.push(req(t0 + 100 + i, { callerKeyId: "k10", cost: 0, ...small }));
  raw.push(req(t0 + 200, { callerKeyId: "k11", cost: 0, ...small, in: 1000000 }));
  const d = await view(ledgerOf(raw), "usage", "period=7d");
  const ids = new Set(d.buckets.flatMap((b) => Object.keys(b.callerKey)));
  assert.deepEqual([...ids].sort(), ["k0", "k1", "k10", "k11", "k2", "k3", "k4", "k5", "k6", "k7"]);
  const sum = (id, m) => d.buckets.reduce((s, b) => s + (b.callerKey[id]?.[m] || 0), 0);
  for (const k of d.keys.filter((x) => ids.has(x.id))) {
    assert.deepEqual([sum(k.id, "cost"), sum(k.id, "calls"), sum(k.id, "tokens")], [k.cost, k.calls, k.tokens], k.id);
  }
});

test("upstream keys are named from magpie's key list wherever they show, while ids, filters and the saved copy stay the same", async () => {
  const t0 = recentToday();
  const keyed = { providerAccount: "", provider: "deepseek", providerName: "DeepSeek", access: "api" };
  let list = {
    data: [
      { kind: "account", provider: "claude", id: "acct000000000001", user: "x@a", label: "Work" },
      { kind: "key", provider: "deepseek", id: "fp1", label: "DS main" },
    ],
  };
  const l = new Ledger({ page: async () => ({ rows: [] }), accounts: async () => list });
  l.merge([
    req(t0, { ...keyed, providerKeyId: "fp1", cost: 2 }),
    req(t0 + 1, { ...keyed, providerKeyId: "fp2", cost: 1 }),
    req(t0 + 2, { cost: 0.5 }),
  ]);
  l.ready = true;
  l.oldest = localDate(-91);
  const names = (dim) => group(allRows(l.rows), dim).map((g) => [g.id, g.name]);
  try {
    assert.equal(filterOptions(l).upstreamKey[0].name, "fp1");
    const state = [[...l.dirty], l.metaState()];
    const version = l.version;
    await l.loadKeyNames();
    assert.ok(l.version > version, "cached views and option lists are rebuilt");
    assert.deepEqual([[...l.dirty], l.metaState()], state, "names alone do not rewrite the saved copy");
    assert.deepEqual(names("upstreamKey"), [
      ["deepseek/fp1", "DS main"],
      ["deepseek/fp2", "fp2"],
      ["", t("(no upstream key)")],
    ]);
    assert.deepEqual(names("account")[0], ["deepseek/fp1", "DS main"]);
    assert.deepEqual(
      [filterOptions(l).upstreamKey[0].id, filterOptions(l).upstreamKey[0].name],
      ["deepseek/fp1", "DS main"],
    );
    const pivot = await view(l, "analysis", "period=7d&rows=upstreamKey&cols=");
    assert.equal(pivot.rows[0].name, "DS main");
    const records = await view(l, "requests", "period=7d&mode=records&q=ds%20main");
    assert.deepEqual(
      records.records.map((r) => r.account),
      ["DS main"],
    );
    const { ui } = parseFilter(new URLSearchParams("period=7d&upstreamKey=deepseek/fp1"), LOCAL_CLOCK);
    assert.equal(select(l.rows, { start: 0, end: Date.now() + 1 }, ui).idx.length, 1);
    // A failed read keeps the names; a rename shows under the same id.
    list = null;
    await l.loadKeyNames();
    assert.deepEqual(names("upstreamKey")[0], ["deepseek/fp1", "DS main"]);
    list = { data: [{ kind: "key", provider: "deepseek", id: "fp1", label: "DS primary" }] };
    await l.loadKeyNames();
    assert.deepEqual(names("upstreamKey")[0], ["deepseek/fp1", "DS primary"]);
  } finally {
    list = { data: [] };
    await l.loadKeyNames();
  }
  assert.deepEqual(names("upstreamKey")[0], ["deepseek/fp1", "fp1"]);
});

test("retried counts every request that took more than one try; retriedOk is magpie's retried, the answered ones alone", async () => {
  const t0 = recentToday();
  const l = ledgerOf([
    // Rescued on its second try.
    ...retriedPair(t0),
    // Failed after two tries: magpie counts it as an error only.
    req(t0 + 100, { route_id: 9, status: 503, err: "down", handed_on: true }),
    req(t0 + 110, { route_id: 9, tries: 2, status: 502, err: "bad" }),
    // Canceled by its agent after a failed try: magpie counts it as canceled only.
    req(t0 + 200, { route_id: 10, status: 503, err: "down", handed_on: true }),
    req(t0 + 210, { route_id: 10, tries: 2, status: 499, err_type: "agent_canceled" }),
  ]);
  const ov = await view(l, "usage", "period=7d");
  assert.deepEqual([ov.kpi.retried, ov.kpi.retriedOk], [3, 1]);
  const an = await view(l, "anomalies", "period=7d");
  assert.equal(an.health.retriedOk, 1);
});

test("an account's extra credits and a lane at their limits do not stop it while its own window has room", async () => {
  const l = ledgerOf([req(recentToday())]);
  const calm = {
    ...stubMagpie(),
    quotas: async () => ({
      data: [
        {
          provider: "claude",
          user: "x@a",
          windows: [
            { name: "5h", used: 20 },
            { name: "Extra", used: 95, aside: true },
            { name: "Opus", used: 92, lane: "opus" },
          ],
        },
      ],
    }),
  };
  const acc = (await build(calm, l, "accounts", new URLSearchParams("period=7d"))).data;
  assert.equal(acc.accounts.find((a) => a.account === "x@a").quota.status, "ok");
});

test("a day that fails while catching up stays pending: later days still load, a sweep fetches it again, and a restart does too", async () => {
  await withDir(async (dir) => {
    const store = `${dir}/requests`;
    const rowOn = (d) => req(at(d, 9), { route_id: Number(d.replaceAll("-", "")) });
    await savedLedger(store, [rowOn("2026-11-28")], at("2026-11-28", 20));
    const failing = new Set(["2026-12-01"]);
    const page = async (period) => {
      const d = period.slice(0, 10);
      if (failing.has(d)) throw new Error("magpie is busy");
      return { rows: [rowOn(d)] };
    };
    const now = () => at("2026-12-03", 20);
    const l = new Ledger({ dir: store, source: "local", now, page });
    await l.initial();
    const days = (x) => x.records().map((r) => r.day);
    assert.equal(l.ready, true);
    assert.deepEqual(days(l), ["2026-11-27", "2026-11-28", "2026-11-29", "2026-11-30", "2026-12-02", "2026-12-03"]);
    assert.deepEqual([...l.pending], ["2026-12-01"]);
    // A restart before the day loads fetches it, though the copy was saved after the failure.
    failing.clear();
    const restarted = new Ledger({ dir: store, source: "local", now, page });
    await restarted.initial();
    assert.ok(days(restarted).includes("2026-12-01"));
    assert.deepEqual([...restarted.pending], []);
    await l.sweep();
    assert.ok(days(l).includes("2026-12-01"));
    assert.deepEqual([...l.pending], []);
  });
});
