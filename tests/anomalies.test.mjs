import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { build } from "../src/server/build.ts";
import { createServer } from "../src/server/server.ts";
import { HOUR, ledgerOf, req, stubMagpie } from "./fixtures.mjs";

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
