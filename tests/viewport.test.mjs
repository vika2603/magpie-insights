// The AI snapshot of built views reads the fields the views return.
import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "../src/server/build.ts";
import { withLang } from "../src/server/lang.ts";
import { buildViewportContext } from "../src/shared/viewport.ts";
import { atNoon, DAY, HOUR, ledgerOf, req, stubMagpie } from "./fixtures.mjs";

const iso = (ms) => new Date(ms).toISOString();

const snapshotOf = (magpie, rows, view, query, page = {}) =>
  withLang("en", async () => {
    const state = await build(magpie, ledgerOf(rows), view, new URLSearchParams(query));
    return buildViewportContext({ view, ...state, ...page }).summary;
  });

test("the AI snapshot of a built accounts view lists key limits with their forecasts, idle keys and each account's cost change", async () => {
  const now = Date.now();
  const rows = [req(now - HOUR, { cost: 3 }), req(now - 8 * DAY, { cost: 2 })];
  const magpie = stubMagpie({
    hasAdmin: true,
    gatewayKeys: async () => ({
      keys: [
        {
          id: "k1",
          name: "team-alpha",
          usedAll: [
            {
              period: "day",
              start: iso(now - 8 * HOUR),
              cost: 4,
              costLimit: 5,
              tokens: 800000,
              tokenLimit: 1000000,
              reset: iso(now + 10 * HOUR),
            },
          ],
        },
        { id: "k2", name: "team-idle", off: true },
      ],
    }),
    accountGroups: async () => ({ groups: [] }),
  });
  const summary = await snapshotOf(magpie, rows, "accounts", "period=7d");
  assert.match(summary, /\[Gateway key limits and usage \(2 total\)\]/);
  // $4 of $5 and 800k of 1M tokens in 8 hours: both run out in 2 hours, before the reset in 10.
  assert.match(
    summary,
    /- team-alpha: this period \$3\.00, requests 1 · day: \$4\.00\/\$5\.00 \(80%\), runs out in 2\.0h at this cycle's pace; day \(tokens\): 800\.0K\/1\.0M \(80%\), runs out in 2\.0h at this cycle's pace/,
  );
  assert.match(summary, /- team-idle\[Disabled\]: this period \$0, requests 0 · No limit/);
  assert.match(summary, /\[Keys with no requests in this period \(1\)\] team-idle\[Disabled\]/);
  assert.match(summary, /x@a \[Claude\]: cost \$3\.00, previous period \$2\.00 · requests 1/);
  assert.match(summary, /key attribution: K1\(100%\)/);
});

test("the AI snapshot of built request views has each record's tokens and error, session tokens, and live routes", async () => {
  const now = Date.now();
  const rows = [
    req(now - HOUR, {
      session: "sess-1",
      status: 500,
      err: "upstream boom",
      in: 1200,
      out: 300,
      cache_read: 4000,
      cache_write: 500,
    }),
  ];
  const records = await snapshotOf(stubMagpie(), rows, "requests", "period=24h&mode=records");
  assert.match(
    records,
    /in 1\.2K\/out 300\/read 4\.0K\/write 500 · TTFT 500 ms\/total 2\.0s · status 500 \(upstream boom\)/,
  );
  const sessions = await snapshotOf(stubMagpie(), rows, "requests", "period=24h&mode=sessions");
  assert.match(sessions, /turns 1 · peak context 5\.7K · tokens 6\.0K · hit/);

  const magpie = stubMagpie({
    trace: async () => ({
      now: iso(now),
      lifted: { "claude@x@a": iso(now + 20 * 60000) },
      routes: [
        {
          id: 7,
          time: iso(now - 5000),
          done: false,
          callerKey: "k1",
          callerKeyName: "K1",
          model: "m1",
          provider: "claude",
          order: [{ who: "x@a", used: 40 }],
          prompt: { tokens: 120000, window: 1000000, turns: 4, parts: [{ kind: "files", tokens: 60000, items: [] }] },
        },
      ],
    }),
  });
  const live = await snapshotOf(magpie, rows, "requests", "period=24h&mode=live");
  assert.match(live, /· K1 · m1 · claude\/x@a · /);
  assert.match(live, /K1 · m1 → x@a · status=- · prompt=120\.0K/);
  assert.match(live, /Accounts cooling down: [^\n]*\(until \d\d-\d\d \d\d:\d\d · in (19|20)m\)/);
  assert.doesNotMatch(live, /NaN|undefined/);
});

test("the AI snapshot gives TTFT and duration p95 beside their averages, in an analysis when it ranks by latency", async () => {
  const rows = [req(Date.now() - HOUR, { cost: 3, ttft_ms: 800 })];
  const usage = await snapshotOf(stubMagpie(), rows, "usage", "period=hours&hours=6");
  assert.match(usage, /TTFT: [^()]+ \(p95 [^()]+\) \(avg duration [^()]+ \(p95 [^()]+\),/);
  const analysis = await snapshotOf(
    stubMagpie(),
    rows,
    "analysis",
    "period=hours&hours=6&rows=callerKey&cols=none&metric=avgTtft",
  );
  assert.match(analysis, /- K1: TTFT 800 ms, change — · TTFT p95 \d+ ms · Avg duration /);
});

const pad = (n) => String(n).padStart(2, "0");
/** An hour row's name: its wall-clock hour as "MM-DD HH:00". */
const hourName = (ms) => {
  const d = new Date(ms);
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:00`;
};

test("the AI snapshot of an analysis by time lists up to 31 rows whole in time order, else the top 16 in time order", async () => {
  const now = Date.now();
  const day = new Date(now - 2 * DAY).setHours(0, 0, 0, 0);
  const hours = Array.from({ length: 24 }, (_, h) => req(day + h * HOUR + 60000, { cost: h + 1 }));
  const byHour = await snapshotOf(
    stubMagpie(),
    hours,
    "analysis",
    "period=7d&rows=hourOfDay&cols=weekday&metric=calls",
  );
  assert.match(byHour, /rows: 24, all listed in time order/);
  const listed = (text, name) => [...text.matchAll(new RegExp(`^- (${name}) \\[`, "gm"))].map((x) => x[1]);
  assert.deepEqual(
    listed(byHour, "\\d\\d:00"),
    Array.from({ length: 24 }, (_, h) => `${pad(h)}:00`),
  );

  // 50 hours, dearer each hour: the page lists the top 40 and Other, the snapshot the dearest 16 in time order.
  const start = now - 60 * HOUR;
  const many = Array.from({ length: 50 }, (_, i) => req(start + i * HOUR, { cost: i + 1 }));
  const byDate = await snapshotOf(stubMagpie(), many, "analysis", "period=7d&rows=hour&cols=model");
  assert.match(byDate, /rows: 41, top 16 by Estimated cost listed in time order/);
  assert.deepEqual(
    listed(byDate, "\\d\\d-\\d\\d \\d\\d:00"),
    Array.from({ length: 16 }, (_, i) => hourName(start + (34 + i) * HOUR)),
  );
});

test("the AI snapshot of an analysis gives the columns its table shows, each row's change, and cells as shares when shown so", async () => {
  const now = Date.now();
  const rows = [
    req(now - HOUR, { cost: 3, in: 100, cache_read: 900, cache_write: 50, model: "m1" }),
    req(now - HOUR + 1, { cost: 1, model: "m2" }),
    req(now - 8 * DAY, { cost: 2, in: 500, cache_read: 500, cache_write: 50 }),
  ];
  const hit = await snapshotOf(stubMagpie(), rows, "analysis", "period=7d&rows=callerKey&cols=none&metric=hitRate");
  assert.match(
    hit,
    /- K1: Cache hit rate [\d.]+%, change \+[\d.]+ pp · Cache read tokens 980 · Cache write tokens 60 · Cache read\/write ratio 16\.3 · Estimated cost \$4\.00/,
  );
  const tps = await snapshotOf(stubMagpie(), rows, "analysis", "period=7d&rows=callerKey&cols=none&metric=tps");
  assert.match(tps, /- K1: Output speed [^·]+, change [^·]+ · TTFT /);
  const query = "period=7d&rows=callerKey&cols=model";
  const shares = await snapshotOf(stubMagpie(), rows, "analysis", query, { share: "row" });
  assert.match(shares, /Cells show their share of the row's Estimated cost/);
  assert.match(shares, /- K1 \[total \$4\.00, change \+100%\]: m1=75\.0%, m2=25\.0%/);
  assert.match(await snapshotOf(stubMagpie(), rows, "analysis", query), /m1=\$3\.00 \(requests: 1\), m2=\$1\.00/);
});

test("the AI snapshot of an analysis whose time axis does not line up with the baseline says why once, and gives its rows no change", async () => {
  const now = Date.now();
  const rows = [req(now - 2 * DAY - HOUR, { cost: 3 }), req(now - 8 * DAY, { cost: 2 })];
  const date = (ms) => new Date(ms).toLocaleDateString("sv");
  // Three days against a range of seven.
  const custom = `vs=custom&vsFrom=${date(now - 10 * DAY)}&vsTo=${date(now - 8 * DAY)}`;
  const why = /does not line up with this range by Date, so there is no change by Date/g;
  const byDay = await snapshotOf(stubMagpie(), rows, "analysis", `period=7d&rows=day&cols=none&${custom}`);
  assert.equal(byDay.match(why)?.length, 1, byDay);
  assert.doesNotMatch(byDay, /, change /);
  // Rows of another dimension keep their change when only the date columns do not line up.
  const byModel = await snapshotOf(stubMagpie(), rows, "analysis", `period=7d&rows=model&cols=day&${custom}`);
  assert.equal(byModel.match(why)?.length, 1, byModel);
  assert.match(byModel, /- m1 \[total \$3\.00, change \+50%\]/);
});

test("the AI snapshot of an analysis names what its changes compare with", async () => {
  const now = Date.now();
  const rows = [req(now - HOUR, { cost: 3 }), req(now - 7 * DAY - HOUR, { cost: 1 })];
  const query = "period=hours&hours=6&rows=callerKey&cols=none&vs=week";
  const analysis = await snapshotOf(stubMagpie(), rows, "analysis", query);
  assert.match(analysis, /Baseline for changes: Same period last week \(overall Estimated cost then: \$1/);
});

test("the AI snapshot names filters, dimensions and metrics as the page does, a session by 8 characters of its id or by its name with the whole id", async () => {
  const session = "sess-1234567890abcdef";
  const ledger = ledgerOf([req(Date.now() - HOUR, { session })]);
  const query = new URLSearchParams("period=24h&rows=account&cols=none&metric=calls");
  const summary = await withLang("en", async () => {
    const first = await build(stubMagpie(), ledger, "analysis", query);
    query.set("account", first.lists.account[0].id);
    query.set("session", session);
    const state = await build(stubMagpie(), ledger, "analysis", query);
    return buildViewportContext({ view: "analysis", ...state }).summary;
  });
  assert.match(summary, /^Active filters: Upstream account=x@a, Session=sess-123$/m);
  const named = await withLang("en", async () => {
    ledger.noteTitles({ sessions: new Map([[session, "Mend the net"]]), subagents: new Map() });
    const state = await build(stubMagpie(), ledger, "analysis", new URLSearchParams(`period=24h&session=${session}`));
    return buildViewportContext({ view: "analysis", ...state }).summary;
  });
  assert.match(named, /^Active filters: Session=Mend the net \(sess-1234567890abcdef\)$/m, "with the id tools take");
  assert.match(
    summary,
    /Row dimension: Upstream account \(account\) · column dimension: None · metric: Requests \(calls\)/,
  );
});

test("the AI snapshot of the failures view lists its newest failures, as not on screen while the page has its records folded and as on the page once they are open", async () => {
  const now = Date.now();
  const rows = [
    req(now - HOUR, { status: 500, err: "upstream boom" }),
    req(now - HOUR + 1000, { status: 429, err: "rate limited", rejected: true }),
  ];
  const events = (summary, head) => {
    assert.ok(summary.includes(head), summary);
    const after = summary
      .slice(summary.indexOf(head) + head.length)
      .split("\n")
      .slice(1);
    const end = after.findIndex((line) => !line.startsWith("- "));
    return end < 0 ? after : after.slice(0, end);
  };
  const folded = events(
    await snapshotOf(stubMagpie(), rows, "anomalies", "period=7d"),
    "[Newest failure events (first 8), not on screen while the page's records are folded]",
  );
  assert.equal(folded.length, 2);
  assert.match(folded[0], /\[Stopped by your limits\/429\].*rate limited/);
  assert.match(folded[1], /\[Provider error or overload\/500\].*upstream boom/);
  const open = events(
    await snapshotOf(stubMagpie(), rows, "anomalies", "period=7d&records=1"),
    "[Recent failure events on this page (first 8)]",
  );
  assert.deepEqual(open, folded);
});

test("the AI snapshot of the failures view says what needs the user now, the range's figures and each cause with its advice", async (ctx) => {
  atNoon(ctx);
  const now = Date.now();
  const onHold =
    "Your account is on hold and can't use Claude Code. View details or appeal: https://claude.ai/restricted";
  const rows = [
    req(now - 10 * 60_000, { providerAccount: "y@a", tries: 2, route_id: 77 }),
    req(now - 10 * 60_000 + 5, { providerAccount: "x@a", status: 403, err: onHold, handed_on: true, route_id: 77 }),
    req(now - HOUR, { status: 499, err: "the agent canceled the request", canceled: true }),
  ];
  const summary = await snapshotOf(stubMagpie(), rows, "anomalies", "period=7d");
  assert.match(summary, /^\[Now\] 1 thing needs you$/m);
  assert.match(
    summary,
    /^- Claude · x@a · Account suspended · Since .+ · 1 try finished on another account · Still happening · Switch this account off/m,
  );
  assert.match(
    summary,
    /^\[Overall · 7d\]\n- 2 requests · No failures · 1 open issue · Succeeded on retry 1 · Cancelled by the caller 1$/m,
  );
  assert.match(summary, /^- Account suspended \[Fix\] · 1 done on another account · /m);
  assert.match(summary, /^- Cancelled by the caller \[No action\] · 1 cancelled · /m);

  const quiet = await snapshotOf(stubMagpie(), rows.slice(2), "anomalies", "period=7d");
  assert.match(quiet, /^\[Now\] Nothing needs you right now$/m);
});

test("the AI snapshot of the failures view counts a request handed on twice as 1 succeeded on retry and 2 tries", async () => {
  const now = Date.now();
  const rows = [
    req(now - 10 * 60_000, { providerAccount: "y@a", tries: 3, route_id: 78 }),
    ...["z@a", "w@a"].map((account, k) =>
      req(now - 10 * 60_000 + 5 + k, {
        providerAccount: account,
        status: 429,
        err: "rate limit exceeded",
        handed_on: true,
        route_id: 78,
      }),
    ),
  ];
  for (const [lang, retried, tries] of [
    ["en", "Succeeded on retry", "Usage limit reached [Watch] · 2 done on another account"],
    ["zh", "重试后成功", "额度用到上限 [留意] · 换号后完成 2"],
  ]) {
    const summary = await withLang(lang, async () => {
      const state = await build(stubMagpie(), ledgerOf(rows), "anomalies", new URLSearchParams("period=7d"));
      return buildViewportContext({ view: "anomalies", ...state }).summary;
    });
    assert.ok(summary.includes(`${retried} 1`), summary);
    assert.ok(summary.includes(tries), summary);
    assert.equal(summary.split(retried).length - 1, 1, summary);
  }
});
