import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { build } from "../src/server/build.ts";
import { createServer } from "../src/server/server.ts";
import { HOUR, ledgerOf, req, requireBuild, stubMagpie } from "./fixtures.mjs";

requireBuild();

/**
 * 40 issue groups, one per status: group i has 40 - i failures and the later groups are the newer, so the
 * first 15 by count (0–14) and by last seen (25–39) leave groups 15–24 out.
 */
function manyGroups() {
  const now = Date.now() - HOUR;
  const rows = [];
  for (let i = 0; i < 40; i++) {
    const last = now - (40 - i) * 60_000;
    for (let k = 0; k < 40 - i; k++) {
      rows.push(req(last - k * 1000, { status: 500 + i, callerKeyId: k % 2 ? "k2" : "k1", callerKeyName: "K" }));
    }
  }
  return ledgerOf(rows);
}

const idOf = (d, status) => d.groups.find((g) => g.status === status).id;
const statusesOf = (d, ids) => ids.map((id) => d.groups.find((g) => g.id === id).status).sort((a, b) => a - b);
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => 500 + from + i);

test("failures view: group parts come only for the groups listed first by count or by last seen, and in full for the expanded one", async () => {
  const l = manyGroups();
  const d = (await build(stubMagpie(), l, "anomalies", new URLSearchParams("period=7d"))).data;
  assert.equal(d.groups.length, 40);
  assert.deepEqual(statusesOf(d, Object.keys(d.groupParts)), [...range(0, 14), ...range(25, 39)]);
  assert.equal(d.group, null);

  for (const status of [520, 503]) {
    const id = idOf(d, status);
    const one = (
      await build(stubMagpie(), l, "anomalies", new URLSearchParams(`period=7d&group=${encodeURIComponent(id)}`))
    ).data;
    assert.equal(one.group.id, id);
    assert.equal(one.group.count, 40 - (status - 500));
    assert.equal(one.group.samples.length, 3);
    assert.deepEqual(
      one.group.parts.callerKey.map((x) => x.id),
      ["k1", "k2"],
    );
    assert.ok(!(id in one.groupParts), `${status}: the expanded group is sent once, as \`group\``);
  }
});

async function listen(opts) {
  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const { port } = probe.address();
  await new Promise((r) => probe.close(r));
  const srv = createServer({ port, source: "test", ...opts });
  await new Promise((r) => srv.listen(port, "127.0.0.1", r));
  const get = (p) =>
    new Promise((resolve, reject) => {
      http
        .get({ host: "127.0.0.1", port, path: p, headers: { Origin: "null" } }, (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (c) => {
            body += c;
          });
          res.on("end", () => resolve({ status: res.statusCode, body }));
        })
        .on("error", reject);
    });
  const close = () => {
    srv.closeAllConnections();
    return new Promise((r) => srv.close(r));
  };
  return { get, close };
}

const stateOf = (html) => JSON.parse(html.match(/<script id="state" type="application\/json">([\s\S]*?)<\/script>/)[1]);

test("anomaly-group request: the parts of a group not sent with the view, under the page's range and filters", async () => {
  const l = manyGroups();
  const magpie = stubMagpie({ models: async () => [] });
  const { get, close } = await listen({ magpie, ledger: l });
  try {
    const { token, data } = stateOf((await get("/?view=anomalies&period=7d")).body);
    const id = idOf(data, 520);
    assert.ok(!(id in data.groupParts));
    const full = (await build(magpie, l, "anomalies", new URLSearchParams(`period=7d&group=${encodeURIComponent(id)}`)))
      .data.group;
    const base = `/?format=anomaly-group&token=${token}&period=7d`;

    const res = await get(`${base}&group=${encodeURIComponent(id)}`);
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(res.body), { parts: full.parts, samples: full.samples });

    const narrowed = JSON.parse((await get(`${base}&callerKey=k2&group=${encodeURIComponent(id)}`)).body);
    assert.deepEqual(
      narrowed.parts.callerKey.map((x) => [x.id, x.count]),
      [["k2", 10]],
    );

    for (const q of [`group=${encodeURIComponent(id)}&kind=rejected`, "group=%5B%5D"]) {
      const gone = await get(`${base}&${q}`);
      assert.equal(gone.status, 404, q);
      assert.equal(JSON.parse(gone.body).code, "no_group", q);
    }
    assert.equal((await get(`/?format=anomaly-group&token=stale&period=7d&group=x`)).status, 403);
  } finally {
    await close();
  }
});

test("failures view: each kind's trend counts the rows its tab counts, retries included, in the bucket of each row", async () => {
  const now = Date.now() - HOUR;
  // 31 hours and 3 hours ago lie on two different days, whatever the time of day.
  const older = now - 30 * HOUR;
  const newer = now - 2 * HOUR;
  const l = ledgerOf([
    req(older, { status: 500, err: "boom" }),
    req(older + 1000, { status: 529, err: "overloaded" }),
    req(older + 2000, { status: 502, err: "bad gateway", tries: 3 }),
    // a try handed on to the next is neither a failure nor a retried request of its own
    req(older + 3000, { status: 500, err: "boom", handed_on: true }),
    req(newer, { status: 429, err: "too many", rejected: true }),
    req(newer + 1000, { status: 499, err: "the agent canceled the request", canceled: true }),
    req(newer + 2000, { tries: 2 }),
    req(newer + 3000),
  ]);
  const d = (await build(stubMagpie(), l, "anomalies", new URLSearchParams("period=7d"))).data;
  assert.equal(d.bucket, "day");
  const kinds = ["error", "rejected", "canceled", "retried"];
  assert.deepEqual(
    kinds.map((k) => d.counts[k]),
    [3, 1, 1, 2],
  );
  for (const k of kinds) {
    assert.equal(
      d.trend.reduce((a, p) => a + p[k], 0),
      d.counts[k],
      k,
    );
  }
  assert.deepEqual(
    d.trend.filter((p) => kinds.some((k) => p[k])).map((p) => kinds.map((k) => p[k])),
    [
      [3, 0, 0, 1],
      [0, 1, 1, 1],
    ],
  );
});

test("failures view: folded records send only the newest 8, unfolded ones a page, newest first, each with its session or none", async () => {
  const now = Date.now() - HOUR;
  const l = ledgerOf([
    req(now - 20_000, { status: 500, err: "boom", session: "sess-a" }),
    ...Array.from({ length: 9 }, (_, i) => req(now - 9000 + i * 1000, { status: 500, err: "boom" })),
  ]);
  const view = async (q) => (await build(stubMagpie(), l, "anomalies", new URLSearchParams(q))).data;

  const folded = await view("period=7d");
  assert.equal(folded.records, false);
  assert.equal(folded.events.length, 8);
  assert.equal(folded.shownTotal, 10);
  assert.ok(folded.events.every((e) => e.session === ""));

  const open = await view("period=7d&records=1");
  assert.equal(open.records, true);
  assert.equal(open.events.length, 10);
  assert.deepEqual(
    open.events.slice(-2).map((e) => e.session),
    ["", "sess-a"],
  );
  assert.deepEqual(open.events.slice(0, 8), folded.events);
  assert.equal(open.groups[0].count, 10);
});

test("failures view: a retry group of requests answered in the end is never in progress; one that still failed is", async () => {
  const now = Date.now();
  const l = ledgerOf([
    req(now - 5 * 60_000, { tries: 2 }),
    req(now - 4 * 60_000, { tries: 3, status: 529, err: "overloaded" }),
  ]);
  const d = (await build(stubMagpie(), l, "anomalies", new URLSearchParams("period=7d&kind=retried"))).data;
  assert.deepEqual(d.groups.map((g) => [g.status, g.active]).sort(), [
    [200, false],
    [529, true],
  ]);
});

test("failures view: a try handed on after its account was refused needs action under that account, though another answered", async () => {
  const now = Date.now() - HOUR;
  // As magpie logs a request whose first account is on hold: the try on the held account is handed on
  // and ends after the row of the request, which another account answered on its second try.
  const route = 1796383120539;
  const held = {
    providerAccount: "held@a",
    status: 403,
    err_type: "account_on_hold",
    err: "Your account is on hold and can't use Claude Code. View details or appeal: https://example.invalid/appeal",
    handed_on: true,
    in: 0,
    out: 0,
    cache_read: 0,
    cache_write: 0,
    cost: 0,
  };
  const l = ledgerOf([
    req(now - 60_000, { route_id: route, providerAccount: "other@a", tries: 2, session: "s1" }),
    req(now - 60_000 + 29, { ...held, route_id: route, session: "s1" }),
    req(now - 50_000, { providerAccount: "other@a", tries: 2 }),
    req(now - 50_000 + 10, {
      ...held,
      providerAccount: "signed-out@a",
      status: 401,
      err_type: "authentication_error",
      err: "invalid credentials",
    }),
    // Tries handed on after a rate limit or an outage say nothing lasting about their account.
    req(now - 40_000, { providerAccount: "other@a", tries: 3 }),
    req(now - 40_000 + 10, { ...held, status: 429, err_type: "rate_limit_error", err: "rate limited" }),
    req(now - 40_000 + 20, { ...held, status: 502, err_type: "", err: "bad gateway" }),
  ]);
  const view = async (q) => (await build(stubMagpie(), l, "anomalies", new URLSearchParams(q))).data;

  const d = await view("period=7d");
  assert.equal(d.counts.problems, 2);
  assert.equal(d.counts.error, 2);
  assert.equal(d.counts.handedOn, 4);
  assert.deepEqual(d.groups.map((g) => [g.kind, g.status]).sort(), [
    ["error", 401],
    ["error", 403],
  ]);
  const ban = d.groups.find((g) => g.status === 403);
  assert.match(ban.message, /^Your account is on hold and can't use Claude Code\./);
  assert.deepEqual(
    ban.accounts.top.map((a) => a.name),
    ["held@a"],
  );
  const event = d.events.find((e) => e.status === 403);
  assert.equal(event.account, "held@a");
  assert.equal(event.kind, "error");
  assert.equal(event.session, "s1");

  const upstream = await view("period=7d&kind=error");
  assert.deepEqual(upstream.groups.map((g) => g.status).sort(), [401, 403]);

  const retries = await view("period=7d&kind=retried");
  assert.equal(retries.counts.retriedOk, 3, "each request still counts as answered after its retry");
  assert.ok(retries.events.every((e) => e.status === 200 && e.account === "other@a"));
});
