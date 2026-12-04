// Time and memory budgets of the built service under the Bun that magpie's plugin host runs it with,
// over a saved copy of 1.1 million synthetic records across 365 days (tests/synthetic.mjs). The Bun
// is found as in runtime.test.mjs; skipped where there is none. Each run prints what it measured and
// its budgets. With BUDGET_REPORT_ONLY=1, a machine the budgets were not set for has its times and
// resident memory reported, not asserted; answer sizes and the heap are asserted as usual.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { writeSyntheticStore } from "./synthetic.mjs";

const DAY = 86400000;
const ROWS = 1_100_000;
const DAYS = 365;
// Saved up to the end of yesterday, so that no record lies after the service's now.
const NOW = Math.floor(Date.now() / DAY) * DAY - 1;
/** magpie's date `n` days before the saved copy's last day, by its clock (UTC). */
const dateBefore = (n) => new Date(NOW - n * DAY).toISOString().slice(0, 10);

// Time budgets are multiples of the median time of a fixed reference workload, which the harness
// runs in the same Bun process before the load, so that they follow the speed of the machine: a
// slower one takes longer for the reference and for the service alike. The multiples were set on an
// Apple M5 Max under magpie's Bun 1.4.5, where the reference took REF_CALIBRATION_MS, at about 1.5
// times what it measured, and at least one reference for a view, as scheduling alone can take a few ms.
/** The reference's median time on the Mac where the multiples below were set, in ms. */
const REF_CALIBRATION_MS = 20;
/** References for the service to load the saved copy and answer its first view. */
const LOAD_BUDGET = 105;
/**
 * Each view measured: the query that builds it, the references the median of three builds may
 * take, and the KiB of its answer to a page that has the option lists.
 */
const VIEW_BUDGETS = {
  "overview, all days": ["view=overview&period=all", 6, 400],
  "overview, 30 days": ["view=overview&period=30d", 1.25, 90],
  "overview, a range cut within days": [
    `view=overview&period=custom&from=${dateBefore(200)}&to=${dateBefore(100)}&fromAt=13:07&toAt=09:41`,
    2,
    170,
  ],
  "analysis, all days by model and day": ["view=analysis&period=all&rows=model&cols=day", 3.5, 195],
  "analysis, all days by session and week": ["view=analysis&period=all&rows=session&cols=week", 2.5, 150],
  "analysis, 30 days by agent": ["view=analysis&period=30d&rows=agent", 1, 65],
  "sessions, all days": ["view=requests&period=all&mode=sessions", 1.75, 50],
  "sessions, 7 days": ["view=requests&period=7d&mode=sessions", 1, 50],
  "records by cost, all days": ["view=requests&period=all&mode=records&sort=cost", 1.75, 60],
  "records, all days, page 40": ["view=requests&period=all&mode=records&page=40", 1.5, 60],
  "records, 30 days": ["view=requests&period=30d&mode=records", 1, 65],
  // with every account paced against its quota history (stubMagpie)
  "accounts, all days": ["view=accounts&period=all", 2.5, 410],
  "anomalies, all days": ["view=anomalies&period=all", 2, 380],
  "anomalies, all days, records open": ["view=anomalies&period=all&records=1", 2, 390],
};
/** KiB of the option lists, sent with the first answer and again only when they change. */
const LISTS_BUDGET_KB = 70;
/**
 * Resident memory in MiB, by platform, as macOS and Linux count it differently for the same heap:
 * with the copy loaded, after a full collection (ready), and its peak over the load, the views above
 * and 50 more builds. macOS's were set on the Mac above; Linux's are about 1.4 times what GitHub's
 * ubuntu-26.04 runner measured under Bun 1.4.5, 138.7 and 230.4 MiB. Other platforms have none.
 */
const RSS_BUDGETS_MB = {
  darwin: { ready: 110, peak: 235 },
  linux: { ready: 195, peak: 325 },
};
/** The JS heap after a full collection, with the copy loaded and every view built, in MiB. */
const HEAP_BUDGET_MB = 75;
const REPORT_ONLY = process.env.BUDGET_REPORT_ONLY === "1";

const SERVER = fileURLToPath(new URL("../dist/server.mjs", import.meta.url));
const HARNESS = fileURLToPath(new URL("./budget-harness.mjs", import.meta.url));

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

const BUN = process.env.BUN || magpieBun() || bunOnPath();

async function freePort() {
  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const { port } = probe.address();
  await new Promise((r) => probe.close(r));
  return port;
}

/** A magpie with no new records, accounts of the synthetic records with quota windows, and one model. */
async function stubMagpie() {
  const accounts = Array.from({ length: 12 }, (_, i) => ({
    provider: `provider-${i}`,
    kind: "account",
    id: `a${i}`,
    user: `account-${i % 6}@example.com`,
    label: `account-${i % 6}@example.com`,
    pin: `p${i}`,
    on: true,
  }));
  const quotas = accounts.map((a, i) => ({
    provider: a.provider,
    kind: "subscription",
    user: a.user,
    windows: [
      { name: "5 hours", used: (i * 7) % 100, resetsAt: new Date(Date.now() + 3600000).toISOString() },
      { name: "week", used: (i * 13) % 100, resetsAt: new Date(Date.now() + 3 * 86400000).toISOString() },
    ],
  }));
  // Readings of each window over the last HISTORY_DAYS, about as many per account as a busy magpie keeps:
  // the 5-hour window at each cycle's start and middle, the weekly one every 6 hours. Each cycle ends as the
  // quota's window resets now, so its last is the live one and the views pace it and its past cycles.
  const HOUR = 3600000;
  const HISTORY_DAYS = 40;
  const cycles = (len, resetsAt, every, peak) => {
    const points = [];
    for (let end = resetsAt; end - len > NOW - HISTORY_DAYS * DAY; end -= len) {
      const start = end - len;
      for (let at = start; at < end && at <= Date.now(); at += every) {
        const used = (peak * (at - start)) / len;
        points.push({
          at: new Date(at).toISOString(),
          left: Math.round((100 - used) * 10) / 10,
          start: new Date(start).toISOString(),
          resetsAt: new Date(end).toISOString(),
        });
      }
    }
    return points.reverse();
  };
  const history = quotas.map((q, i) => ({
    provider: q.provider,
    user: q.user,
    lines: [
      { name: "5 hours", points: cycles(5 * HOUR, Date.parse(q.windows[0].resetsAt), 2.5 * HOUR, 40 + i * 5) },
      { name: "week", points: cycles(7 * DAY, Date.parse(q.windows[1].resetsAt), 6 * HOUR, 30 + i * 6) },
    ],
  }));
  const srv = http.createServer((req, res) => {
    const url = new URL(req.url, "http://stub");
    const json = (body) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === "/v1/magpie/usage/requests") return json({ rows: [] });
    if (url.pathname === "/v1/magpie/quotas") return json({ data: quotas });
    if (url.pathname === "/v1/magpie/quotas/history") return json({ data: history });
    if (url.pathname === "/v1/magpie/accounts") return json({ data: accounts });
    if (url.pathname === "/v1/magpie/trace") return json({});
    if (url.pathname.startsWith("/v1/magpie/")) return json({ data: [] });
    if (url.pathname === "/v1/models") return json({ data: [{ id: "model-1" }] });
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end('{"error":{"message":"not found"}}');
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return { addr: `127.0.0.1:${srv.address().port}`, close: () => new Promise((r) => srv.close(r)) };
}

function skipReason() {
  if (!BUN) return "no Bun: set BUN, or let magpie download its Bun to ~/.cache/magpie/bun";
  if (!fs.existsSync(SERVER)) return "run pnpm run build first";
  return false;
}

test(`the built service loads ${ROWS} records over ${DAYS} days and builds each view within its budget, in bounded memory`, {
  skip: skipReason(),
  timeout: 120000,
}, async (t) => {
  assert.ok(fs.existsSync(BUN), `no Bun at ${BUN}`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "insights-budget-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  // Where the service keeps the copy of the local magpie (cachePath in src/server/main.ts).
  const id = crypto.createHash("sha256").update("local").digest("hex").slice(0, 12);
  const dir = path.join(tmp, "magpie-insights", `requests-${id}`);
  await writeSyntheticStore(dir, { rows: ROWS, days: DAYS, now: NOW, clock: { offset: 0, shift: 0 } });

  const magpie = await stubMagpie();
  t.after(magpie.close);
  const views = Object.entries(VIEW_BUDGETS).map(([name, [query]]) => [name, query]);
  const child = spawn(BUN, [HARNESS, SERVER, JSON.stringify(views)], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      MAGPIE_ADDR: magpie.addr,
      MAGPIE_INSIGHTS_PORT: String(await freePort()),
      MAGPIE_INSIGHTS_CACHE: tmp,
      MAGPIE_INSIGHTS_CONFIG: path.join(tmp, "config.json"),
      MAGPIE_INSIGHTS_URL: "",
      MAGPIE_INSIGHTS_KEY: "",
    },
  });
  t.after(() => child.kill("SIGKILL"));
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c) => {
    stdout += c;
  });
  child.stderr.on("data", (c) => {
    stderr += c;
  });
  const code = await new Promise((r) => child.on("exit", r));
  assert.equal(code, 0, stderr);
  const got = JSON.parse(stdout.trim().split("\n").pop());
  const loadBudget = LOAD_BUDGET * got.refMs;
  const rss = RSS_BUDGETS_MB[process.platform];
  const mib = (mb, budget) => `${mb.toFixed(1)} MiB${budget === undefined ? "" : ` of ${budget}`}`;
  t.diagnostic(
    `reference ${got.refMs.toFixed(1)} ms, ${(got.refMs / REF_CALIBRATION_MS).toFixed(2)} times the calibration's; ` +
      `rows ${got.rows}; load ${Math.round(got.loadMs)} ms of ${Math.round(loadBudget)}; ` +
      `ready ${mib(got.readyMB, rss?.ready)}; lists ${Math.round(got.listsKB)} KiB; ` +
      `peak ${mib(got.peakMB, rss?.peak)}; heap ${mib(got.heapMB, HEAP_BUDGET_MB)}; ` +
      Object.entries(got.views)
        .map(([name, ms]) => {
          const budget = VIEW_BUDGETS[name][1] * got.refMs;
          return `${name} ${Math.round(ms)} ms of ${Math.round(budget)} ${Math.round(got.kb[name])} KiB`;
        })
        .join("; ") +
      (rss ? "" : `; no resident memory budgets on ${process.platform}`),
  );
  assert.equal(got.rows, ROWS);
  assert.equal(got.records, ROWS, "the records of all days are every record");
  assert.equal(got.paced, 12, "every account is paced against its quota history, past cycles and all");
  const over = [];
  /** A budget that depends on the machine: asserted, or only reported with BUDGET_REPORT_ONLY=1. */
  const within = (ok, message) => {
    if (!REPORT_ONLY) assert.ok(ok, message);
    else if (!ok) over.push(message);
  };
  within(got.loadMs <= loadBudget, `load took ${Math.round(got.loadMs)} ms, budget ${Math.round(loadBudget)}`);
  for (const [name, [, multiple, kb]] of Object.entries(VIEW_BUDGETS)) {
    const ms = got.views[name];
    const budget = multiple * got.refMs;
    within(ms <= budget, `${name} took ${Math.round(ms)} ms, budget ${Math.round(budget)}`);
    assert.ok(got.kb[name] <= kb, `${name} sent ${Math.round(got.kb[name])} KiB, budget ${kb}`);
  }
  assert.ok(got.listsKB <= LISTS_BUDGET_KB, `lists of ${Math.round(got.listsKB)} KiB, budget ${LISTS_BUDGET_KB}`);
  if (rss) {
    within(got.readyMB <= rss.ready, `${got.readyMB.toFixed(1)} MiB at ready, budget ${rss.ready}`);
    within(got.peakMB <= rss.peak, `peak ${got.peakMB.toFixed(1)} MiB, budget ${rss.peak}`);
  }
  assert.ok(got.heapMB <= HEAP_BUDGET_MB, `heap ${got.heapMB.toFixed(1)} MiB, budget ${HEAP_BUDGET_MB}`);
  if (over.length) t.diagnostic(`over budget, reported only: ${over.join("; ")}`);
});
