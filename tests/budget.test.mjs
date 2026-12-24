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

// Time budgets are multiples of the time of a fixed reference workload that the harness runs in the
// same Bun process, so that they follow the speed of the machine and how busy it is: the load is
// measured against the reference's median before it, and each view by the median, over the
// harness's rounds, of a build's time over that of the reference run just before it. On a Mac busy
// with other work, a view's median stayed within a third of a quiet run's.
//
// Each multiple is about 1.7 times what an Apple M5 Max (arm64) measured under magpie's Bun 1.4.5,
// and at least one reference, as scheduling alone takes a few ms. A view whose build and
// serialization took twice as long measured 1.7 to 2 times its ratio there, as the request and the
// answer's compression are not part of the build, so a much higher multiple would let it through.
// GitHub's ubuntu-26.04 runner (x64) had ratios of at most about 1.3 times the Mac's, as estimated
// from five runs that timed the reference only once before the load, so each multiple is at least
// about 1.3 times its ratio there. A view over its budget has become slower than the machine it ran
// on accounts for: look for a slowdown in the code it runs, not for a slower or busier machine.
/** The reference's median time on the Mac where the multiples below were set, in ms. */
const REF_CALIBRATION_MS = 20;
/** References for the service to load the saved copy and answer its first view. */
const LOAD_BUDGET = 105;
/**
 * Each view measured: the query that builds it, the references a build may take (the median over
 * the rounds), the KiB of its answer to a page that has the option lists, and for some, the references
 * the same answer may take when asked again at the end of the round. The hub has no filters and sends
 * no lists, so its KiB are those of its answer to a page that has none, as when the page opens on it.
 *
 * An answer asked again comes from the service's view cache, as nothing it reads changed: the stub's
 * trace changes at every read, as a busy gateway's does, but the views that read it in between must
 * leave the other views' cache entries and the ledger's version alone. On the Mac below, an answer
 * from the cache took 0.05 to 0.08 references (Accounts' 297 KiB took 0.22), a build of these views
 * 0.34 to 1.3, and one built anew because the ledger's version moved in between, which also works out
 * the memos over every row again, 0.7 to 2.4.
 */
const VIEW_BUDGETS = {
  "usage, all days": ["view=usage&period=all", 3.7, 400],
  "usage, 30 days": ["view=usage&period=30d", 1, 90, 0.25],
  "usage, a range cut within days": [
    `view=usage&period=custom&from=${dateBefore(200)}&to=${dateBefore(100)}&fromAt=13:07&toAt=09:41`,
    1.4,
    170,
  ],
  "analysis, all days by model and day": ["view=analysis&period=all&rows=model&cols=day", 2.2, 195],
  "analysis, all days by session and week": ["view=analysis&period=all&rows=session&cols=week", 1.7, 150],
  "analysis, 30 days by agent": ["view=analysis&period=30d&rows=agent", 1, 65],
  // A cell of the last day's first model (tests/synthetic.mjs rotates models, so it may hold no requests): opening
  // it adds a pass over the range's rows, its hours and its breakdown.
  "analysis, 30 days by model and day with a cell open": [
    `view=analysis&period=30d&rows=model&cols=day&cell=model-99%1F${dateBefore(1)}`,
    1,
    195,
  ],
  "sessions, all days": ["view=requests&period=all&mode=sessions", 1.7, 50],
  "sessions, 7 days": ["view=requests&period=7d&mode=sessions", 1, 50],
  "records by cost, all days": ["view=requests&period=all&mode=records&sort=cost", 1.8, 60],
  "records, all days, page 40": ["view=requests&period=all&mode=records&page=40", 1.4, 60],
  "records, 30 days": ["view=requests&period=30d&mode=records", 1, 65],
  // With every account paced against its quota history (stubMagpie). The account states that Accounts and the hub
  // read are worked out once per data version, minute, language and answer of magpie's (views/accountState.ts); on a
  // busy gateway each poll brings rows, so a view built after one works them out anew. Here no rows come, so the
  // views that read them alternate between the default language and English, round after round, and each build
  // works them out (budget-harness.mjs keeps the option lists of each language out of the timings).
  "accounts, all days": ["view=accounts&period=all", 2, 410, 0.6],
  "anomalies, all days": ["view=anomalies&period=all", 1.6, 75],
  "anomalies, all days, records open": ["view=anomalies&period=all&records=1", 1.6, 95],
  // The hub, without an admin key, so with no gateway keys.
  "hub, 30 days": ["view=overview&period=30d&lang=en", 1, 40, 0.2],
  "hub, all days": ["view=overview&period=all", 1.8, 40, 0.2],
  // The saved copy ends yesterday, so the last 24 hours have rows today has not; its previous period is of days kept as
  // rows, so it reads back no rolled-up day that the views after it in a round would have to roll up again.
  "hub, 24 hours": ["view=overview&period=24h&lang=en", 1, 40],
};
/**
 * A session's first page read from magpie's recordings (budget-harness.mjs readSession), the day's 81 MiB of files
 * indexed by the read: the references it may take, and the KiB of its answer. The read is mostly of the files, which
 * a faster processor speeds up less than the reference: it took 0.9 to 1.5 references on the Mac above, and once in
 * 22 runs 3.5.
 */
const SESSION_BUDGET = { name: "session from recordings, first read", multiple: 4, kb: 95 };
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

/**
 * magpie's trace as a busy gateway's reads: another answer at every read, as requests start and end, with 60 routes
 * of which about half still run, and one account cooling down for the next hour. Most routes are of one session,
 * whose requests say different working folders now and then, as an agent's do: magpie's trace names each request's
 * own folder, so the session's routes name several, the newest its usual one. The other sessions name one each.
 */
function busyTrace(cooling) {
  const ROUTES = 60;
  const until = new Date(Date.now() + 3600000).toISOString();
  /** The session and folder of the route at position k, oldest first: they stay as the routes move on. */
  const place = (k) => {
    if (k % 10 === 9) {
      const s = 1 + ((k / 10) | 0);
      return { session: `trace-session-${s}`, folder: `work/project-${s}` };
    }
    const odd = { 7: "work/lib", 8: "tools/cli", 10: "docs/site" };
    return { session: "trace-session-0", folder: odd[k] || "work/app" };
  };
  let seq = 0;
  return () => {
    seq++;
    const running = 28 + (seq % 5);
    const now = Date.now();
    const routes = Array.from({ length: ROUTES }, (_, k) => {
      const done = k < ROUTES - running;
      return {
        id: seq + k,
        time: new Date(now - (ROUTES - k) * 2000).toISOString(),
        done,
        ...(done ? { status: 200, ms: 1800 } : {}),
        agent: "agent-0",
        model: "model-1",
        provider: cooling.provider,
        ...place(k),
      };
    });
    return { object: "trace", now: new Date(now).toISOString(), seq, lifted: { [cooling.key]: until }, routes };
  };
}

/** A magpie with no new records, accounts of the synthetic records with quota windows, a busy trace, and one model. */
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
  // Readings of each window over the last HISTORY_DAYS, about as many in all as a busy magpie keeps (16,213 for 15
  // accounts over 41 days): the 5-hour window every hour, the weekly one every 2.5 hours. Each cycle ends as the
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
      { name: "5 hours", points: cycles(5 * HOUR, Date.parse(q.windows[0].resetsAt), HOUR, 40 + i * 5) },
      { name: "week", points: cycles(7 * DAY, Date.parse(q.windows[1].resetsAt), 2.5 * HOUR, 30 + i * 6) },
    ],
  }));
  const trace = busyTrace({ provider: accounts[0].provider, key: `${accounts[0].provider}@${accounts[0].user}` });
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
    if (url.pathname === "/v1/magpie/trace") return json(trace());
    if (url.pathname.startsWith("/v1/magpie/")) return json({ data: [] });
    if (url.pathname === "/v1/models") return json({ data: [{ id: "model-1" }] });
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end('{"error":{"message":"not found"}}');
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const points = history.reduce((n, x) => n + x.lines.reduce((m, l) => m + l.points.length, 0), 0);
  return { addr: `127.0.0.1:${srv.address().port}`, points, close: () => new Promise((r) => srv.close(r)) };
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
  const views = Object.entries(VIEW_BUDGETS).map(([name, [query, , , again]]) => [
    name,
    query,
    { again: again !== undefined, bare: new URLSearchParams(query).get("view") === "overview" },
  ]);
  const child = spawn(BUN, [HARNESS, SERVER, JSON.stringify(views)], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      MAGPIE_ADDR: magpie.addr,
      // Not the magpie installed here, whose sessions are its user's own.
      MAGPIE_EXE: "/usr/bin/false",
      MAGPIE_INSIGHTS_PORT: String(await freePort()),
      MAGPIE_INSIGHTS_CACHE: tmp,
      MAGPIE_INSIGHTS_CONFIG: path.join(tmp, "config.json"),
      MAGPIE_INSIGHTS_URL: "",
      MAGPIE_INSIGHTS_KEY: "",
      // magpie's settings and recordings of the gateway's conversations are under ~/.config/magpie.
      HOME: path.join(tmp, "home"),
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
    `reference ${got.refMs.toFixed(1)} ms before the load, ${got.roundRefMs.toFixed(1)} ms over the rounds, ` +
      `${(got.roundRefMs / REF_CALIBRATION_MS).toFixed(2)} times the calibration's; ` +
      `rows ${got.rows}; quota history ${magpie.points} points; load ${Math.round(got.loadMs)} ms of ${Math.round(loadBudget)}; ` +
      `ready ${mib(got.readyMB, rss?.ready)}; lists ${Math.round(got.listsKB)} KiB; ` +
      `peak ${mib(got.peakMB, rss?.peak)}; heap ${mib(got.heapMB, HEAP_BUDGET_MB)}; ` +
      Object.entries(got.views)
        .map(([name, { ms, refs }]) => {
          const [, multiple, , againMultiple] = VIEW_BUDGETS[name];
          const again = got.again[name];
          const asked = again
            ? `, again ${again.refs.toFixed(2)} of ${againMultiple} references, ${again.ms.toFixed(1)} ms`
            : "";
          return `${name} ${refs.toFixed(2)} of ${multiple} references, ${Math.round(ms)} ms, ${Math.round(got.kb[name])} KiB${asked}`;
        })
        .join("; ") +
      `; ${SESSION_BUDGET.name} ${Math.round(got.session.coldMs)} ms of ${Math.round(SESSION_BUDGET.multiple * got.refMs)} ` +
      `${Math.round(got.session.kb)} KiB (${got.session.requests} requests, ${Math.round(got.session.recordedMB)} MiB ` +
      `recorded), again ${Math.round(got.session.warmMs)} ms` +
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
  for (const [name, [, multiple, kb, againMultiple]] of Object.entries(VIEW_BUDGETS)) {
    const { ms, refs } = got.views[name];
    within(refs <= multiple, `${name} took ${refs.toFixed(2)} references (${Math.round(ms)} ms), budget ${multiple}`);
    if (againMultiple !== undefined) {
      const again = got.again[name];
      within(
        again.refs <= againMultiple,
        `${name} asked again took ${again.refs.toFixed(2)} references (${again.ms.toFixed(1)} ms), budget ${againMultiple}`,
      );
    }
    assert.ok(got.kb[name] <= kb, `${name} sent ${Math.round(got.kb[name])} KiB, budget ${kb}`);
  }
  const sessionBudget = SESSION_BUDGET.multiple * got.refMs;
  within(
    got.session.coldMs <= sessionBudget,
    `${SESSION_BUDGET.name} took ${Math.round(got.session.coldMs)} ms, budget ${Math.round(sessionBudget)}`,
  );
  assert.ok(got.session.kb <= SESSION_BUDGET.kb, `${SESSION_BUDGET.name} sent ${Math.round(got.session.kb)} KiB`);
  assert.ok(got.listsKB <= LISTS_BUDGET_KB, `lists of ${Math.round(got.listsKB)} KiB, budget ${LISTS_BUDGET_KB}`);
  if (rss) {
    within(got.readyMB <= rss.ready, `${got.readyMB.toFixed(1)} MiB at ready, budget ${rss.ready}`);
    within(got.peakMB <= rss.peak, `peak ${got.peakMB.toFixed(1)} MiB, budget ${rss.peak}`);
  }
  assert.ok(got.heapMB <= HEAP_BUDGET_MB, `heap ${got.heapMB.toFixed(1)} MiB, budget ${HEAP_BUDGET_MB}`);
  if (over.length) t.diagnostic(`over budget, reported only: ${over.join("; ")}`);
});
