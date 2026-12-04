// The AI snapshot of built views reads the fields the views return.
import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "../src/server/build.ts";
import { withLang } from "../src/server/lang.ts";
import { buildViewportContext } from "../src/shared/viewport.ts";
import { DAY, HOUR, ledgerOf, req, stubMagpie } from "./fixtures.mjs";

const iso = (ms) => new Date(ms).toISOString();

const snapshotOf = (magpie, rows, view, query) =>
  withLang("en", async () => {
    const state = await build(magpie, ledgerOf(rows), view, new URLSearchParams(query));
    return buildViewportContext({ view, ...state }).summary;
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

test("the AI snapshot gives TTFT and duration p95 beside their averages", async () => {
  const rows = [req(Date.now() - HOUR, { cost: 3, ttft_ms: 800 })];
  const overview = await snapshotOf(stubMagpie(), rows, "overview", "period=hours&hours=6");
  assert.match(overview, /TTFT: [^()]+ \(p95 [^()]+\) \(avg duration [^()]+ \(p95 [^()]+\),/);
  const analysis = await snapshotOf(stubMagpie(), rows, "analysis", "period=hours&hours=6&rows=callerKey&cols=none");
  assert.match(analysis, /TTFT [^()]+ \(p95 [^()]+\) · failed/);
});

test("the AI snapshot of an analysis names what its changes compare with", async () => {
  const now = Date.now();
  const rows = [req(now - HOUR, { cost: 3 }), req(now - 7 * DAY - HOUR, { cost: 1 })];
  const query = "period=hours&hours=6&rows=callerKey&cols=none&vs=week";
  const analysis = await snapshotOf(stubMagpie(), rows, "analysis", query);
  assert.match(analysis, /Baseline for changes: Same period last week \(overall Estimated cost then: \$1/);
});

test("the AI snapshot names filters, dimensions and metrics as the page does, and a session by 8 characters of its id", async () => {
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
  assert.match(folded[0], /\[rejected\/429\].*rate limited/);
  assert.match(folded[1], /\[error\/500\].*upstream boom/);
  const open = events(
    await snapshotOf(stubMagpie(), rows, "anomalies", "period=7d&records=1"),
    "[Recent failure events on this page (first 8)]",
  );
  assert.deepEqual(open, folded);
});
