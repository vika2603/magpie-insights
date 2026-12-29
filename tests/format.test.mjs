// The AI snapshot describes the page, so it writes each value as the page shows it: the snapshot as
// the service builds it from a view's state, beside the page bundle's formatters on that state as the
// page receives it (JSON, where NaN becomes null).
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { withLang } from "../src/server/lang.ts";
import { changeOf, fmtChangeOf } from "../src/shared/analysisTable.ts";
import { buildViewportContext } from "../src/shared/viewport.ts";

/** The page's formatters and language switch, bundled as the page has them. */
async function pageFormatters() {
  const out = await esbuild.build({
    stdin: {
      contents: `export * from "./src/ui/format.ts"; export { setLangSource } from "./src/shared/i18n.ts";`,
      resolveDir: fileURLToPath(new URL("..", import.meta.url)),
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    platform: "neutral",
    write: false,
    logLevel: "silent",
  });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString("base64")}`);
}

const HOUR = 3600000;
const usage = {
  view: "usage",
  filter: { range: "custom", from: "2026-11-02", to: "2026-11-09", fromAt: "08:00", toAt: null },
  data: {
    kpi: {
      cost: null,
      avgCost: 0.004,
      calls: 1234567,
      errors: null,
      canceled: 0,
      retried: 3,
      rejected: Number.NaN,
      tokens: 1e9,
      input: 2.5e9,
      output: 999,
      cacheRead: null,
      cacheWrite: Number.NaN,
      hitRate: 0.8123,
      avgTtft: 999,
      avgMs: 12345,
      tps: 41.6,
    },
    activeKeys: 3,
    totalKeys: null,
    days: null,
    split: null,
    bigWrite: null,
    compare: null,
    buckets: [],
    keys: [],
    models: [],
    providers: [],
    agents: [],
    accounts: [],
  },
};
const accounts = (now) => ({
  view: "accounts",
  filter: { range: "7d" },
  data: {
    accounts: [
      {
        account: "x@a",
        providerName: "Claude",
        cost: Number.NaN,
        calls: 12,
        hitRate: null,
        errors: 0,
        quota: { name: "5h", used: 70, resetsAt: new Date(now + 3 * HOUR).toISOString() },
        cooldownUntil: new Date(now + 20 * 60000).toISOString(),
        recentErrors: 0,
        byKey: [],
      },
    ],
    keys: [],
    pools: [],
    health: [],
    keysError: "",
    hasAdmin: false,
    idle: [],
  },
});
const asReceived = (state) => JSON.parse(JSON.stringify(state));

test("the AI snapshot writes missing, large and timed values as the page shows them", async () => {
  const p = await pageFormatters();
  p.setLangSource(() => "en");
  const summary = withLang("en", () => buildViewportContext(usage).summary);
  const k = asReceived(usage).data.kpi;
  assert.ok(summary.includes(`Time range: ${p.fmtRangeName(asReceived(usage).filter)}\n`), summary);
  assert.ok(
    summary.includes(`Estimated cost: ${p.fmtMoney(k.cost)} (avg per request ${p.fmtMoney(k.avgCost)})`),
    summary,
  );
  assert.ok(
    summary.includes(
      `Valid requests: ${p.fmtCount(k.calls)} (failed ${p.fmtCount(k.errors)}, interrupted ${p.fmtCount(k.canceled)}, retried ${p.fmtCount(k.retried)}, rejected locally ${p.fmtCount(k.rejected)}, active keys 3)`,
    ),
    summary,
  );
  assert.ok(
    summary.includes(
      `Total tokens: ${p.fmtCompact(k.tokens)} (in ${p.fmtCompact(k.input)} / out ${p.fmtCompact(k.output)} / cache read ${p.fmtCompact(k.cacheRead)} / cache write ${p.fmtCompact(k.cacheWrite)})`,
    ),
    summary,
  );
  assert.ok(
    summary.includes(
      `Cache hit rate: ${p.fmtPct(k.hitRate)} · TTFT: ${p.fmtMs(k.avgTtft)} (avg duration ${p.fmtMs(k.avgMs)}, output ${p.fmtMetric("tps", k.tps)})`,
    ),
    summary,
  );

  const now = Date.now();
  const acc = withLang("en", () => buildViewportContext(accounts(now)).summary);
  const a = asReceived(accounts(now)).data.accounts[0];
  assert.ok(
    acc.includes(
      `- x@a [Claude]: cost ${p.fmtMoney(a.cost)} · requests ${p.fmtCount(a.calls)} · hit ${p.fmtPct(a.hitRate)} · failed 0 · 5h 70% used (resets ${p.fmtClock(a.quota.resetsAt)} · ${p.fmtUntil(a.quota.resetsAt)}) · cooling down until ${p.fmtClock(a.cooldownUntil)} · ${p.fmtUntil(a.cooldownUntil)}`,
    ),
    acc,
  );
});

test("the Chinese AI snapshot writes durations, rates, ranges and times as the Chinese page does", async () => {
  const p = await pageFormatters();
  p.setLangSource(() => "zh");
  const summary = withLang("zh", () => buildViewportContext(usage).summary);
  const page = asReceived(usage);
  for (const shown of [
    p.fmtRangeName(page.filter),
    p.fmtMs(page.data.kpi.avgTtft),
    p.fmtMs(page.data.kpi.avgMs),
    p.fmtMetric("tps", page.data.kpi.tps),
  ]) {
    assert.ok(summary.includes(shown), `${shown} missing from\n${summary}`);
  }
  const now = Date.now();
  const acc = withLang("zh", () => buildViewportContext(accounts(now)).summary);
  const a = asReceived(accounts(now)).data.accounts[0];
  assert.ok(acc.includes(`（${p.fmtClock(a.quota.resetsAt)} 重置 · ${p.fmtUntil(a.quota.resetsAt)}）`), acc);
  assert.ok(acc.includes(`冷却至 ${p.fmtClock(a.cooldownUntil)} · ${p.fmtUntil(a.cooldownUntil)}`), acc);
});

test("a rise to ten times or more reads as the multiple, and a fall as before, wherever the page compares periods", async () => {
  const p = await pageFormatters();
  p.setLangSource(() => "en");
  assert.deepEqual(
    [0.268, -0.81, 8.994, 9, 9.994, 165.64, 1233, -10].map((r) => p.fmtChange(r, r === 0.268 ? 1 : 0)),
    ["+26.8%", "−81%", "+899%", "×10", "×11", "×167", "×1,234", "−>999%"],
  );
  p.setLangSource(() => "zh");
  assert.equal(p.fmtChange(11), "12 倍");
  p.setLangSource(() => "en");
});

test("a request nobody timed the first token of has a dash for it, not 0 ms", async () => {
  const p = await pageFormatters();
  p.setLangSource(() => "en");
  assert.deepEqual([0, 510, 6000].map(p.fmtTtft), ["—", "510 ms", "6.0s"]);
});

test("a duration's change reads in the unit and precision of the value it changed to", () => {
  const ch = (now, prev) => fmtChangeOf("avgTtft", changeOf("avgTtft", now, prev));
  assert.deepEqual(
    withLang("en", () => [ch(2100, 1675), ch(900, 475), ch(12400, 11975), ch(1500, 3000), ch(400, 2900)]),
    ["+0.4s", "+425 ms", "0s", "−1.5s", "−2500 ms"],
  );
  assert.equal(
    withLang("zh", () => ch(2100, 1675)),
    "+0.4 秒",
  );
  assert.equal(fmtChangeOf("avgCost", changeOf("avgCost", 0.25, 0.2)), "+$0.05", "other ratios as before");
});

test("a cost too small to show in four decimals reads as a bound instead of $0.0000", async () => {
  const p = await pageFormatters();
  assert.deepEqual(
    [0.00003, 0.0000499, 0.00005, 0.0004, 0.012, 0, -0.00002].map((v) => p.fmtMoney(v)),
    ["<$0.0001", "<$0.0001", "$0.0001", "$0.0004", "$0.01", "$0", "-<$0.0001"],
  );
});

test("what a subtraction of costs leaves over reads $0, of either sign", async () => {
  const p = await pageFormatters();
  // As a key's cost less its evening cost: 0.3 - (0.1 + 0.2) is about -5.6e-17
  const leftover = 0.3 - (0.1 + 0.2);
  assert.ok(leftover !== 0);
  assert.deepEqual(
    [leftover, -leftover, 1e-17, -1e-17, 9.9e-10, -9.9e-10].map((v) => p.fmtMoney(v)),
    ["$0", "$0", "$0", "$0", "$0", "$0"],
  );
  assert.deepEqual(
    [2e-9, -2e-9].map((v) => p.fmtMoney(v)),
    ["<$0.0001", "-<$0.0001"],
  );
});

test("a chart axis tops at a round value with even ticks, whole ones for counts and none in exponents for tiny costs", async () => {
  const p = await pageFormatters();
  p.setLangSource(() => "en");
  const ticks = (max, unit) => {
    const { top, step } = p.axisScale(max, unit);
    return [0, top / 2, top].map((v) => p.fmtAxisVal(v, unit, step));
  };
  assert.deepEqual(
    [1, 2, 3, 4, 5].map((max) => ticks(max, "count")),
    [
      ["0", "1", "2"],
      ["0", "1", "2"],
      ["0", "2", "4"],
      ["0", "2", "4"],
      ["0", "3", "6"],
    ],
  );
  assert.deepEqual(ticks(0.4, ""), ["0", "1", "2"]);
  assert.deepEqual(ticks(8, "count"), ["0", "4", "8"]);
  assert.deepEqual(ticks(12, ""), ["0", "6", "12"]);
  assert.deepEqual(ticks(1.2e6, "tokens"), ["0", "600K", "1.2M"]);
  assert.deepEqual(ticks(1121.8, "usd"), ["$0", "$600", "$1.2K"]);
  assert.deepEqual(ticks(950, "usd"), ["$0", "$500", "$1K"]);
  assert.deepEqual(ticks(0.055, "usd"), ["$0", "$0.03", "$0.06"]);
  assert.deepEqual(ticks(1.5e-7, "usd"), ["$0", "$0.0001", "$0.0002"]);
  assert.deepEqual(ticks(0.3, "pct"), ["0%", "0.2%", "0.4%"]);
});

test("an output speed groups its thousands as the page's other counts do, in English and Chinese", async () => {
  const p = await pageFormatters();
  p.setLangSource(() => "en");
  assert.deepEqual(
    [5278.4, 149, 1234567].map((v) => p.fmtMetric("tps", v)),
    ["5,278 token/s", "149 token/s", "1,234,567 token/s"],
  );
  p.setLangSource(() => "zh");
  assert.equal(p.fmtMetric("tps", 5278.4), "5,278 token/秒");
});
