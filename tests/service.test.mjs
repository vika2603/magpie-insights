// The service as the page and the plugin host see it: what counts as a request that keeps the
// ledger polling, and the status a view that failed to build is sent with.
import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { AiStore } from "../src/server/ai/index.ts";
import { ApiError, TextError } from "../src/server/magpie.ts";
import { createServer } from "../src/server/server.ts";
import { ledgerOf, requireBuild, stubMagpie } from "./fixtures.mjs";

requireBuild();

const TOKEN = "service-test-token";

/** createServer accepts only a Host aimed at its own port, so a free port is found first. */
async function listen(t, opts) {
  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const { port } = probe.address();
  await new Promise((r) => probe.close(r));
  const srv = createServer({ port, source: "test", magpieBin: "", apiToken: TOKEN, ...opts });
  await new Promise((r) => srv.listen(port, "127.0.0.1", r));
  t.after(() => new Promise((r) => srv.close(r)));
  return (p, headers = {}) =>
    new Promise((resolve, reject) => {
      http
        .get({ host: "127.0.0.1", port, path: p, headers }, (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (c) => {
            body += c;
          });
          res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
        })
        .on("error", reject);
    });
}

test("views, AI and API requests with the page's token, and page loads, keep the ledger polling; refused ones and other paths do not", async (t) => {
  const ledger = ledgerOf([]);
  let seen = 0;
  ledger.sync.active = () => {
    seen++;
  };
  const get = await listen(t, { magpie: stubMagpie({ models: async () => [] }), ledger });
  assert.equal((await get(`/?format=json&view=usage&token=${TOKEN}`)).status, 200);
  assert.equal((await get(`/?format=ai-delete&thread=none&token=${TOKEN}`)).status, 200);
  assert.equal((await get(`/?format=ping&token=${TOKEN}`)).status, 200);
  assert.equal(seen, 3);
  assert.equal((await get("/?format=json&view=usage&token=stale")).status, 403);
  assert.equal((await get("/favicon.ico")).status, 404);
  assert.equal(seen, 3);
  assert.equal((await get("/?view=usage")).status, 200);
  assert.equal(seen, 4);
});

test("a deleted AI chat comes back once by ai-restore with the page's token; a stale token is refused", async (t) => {
  const aiStore = new AiStore();
  const th = aiStore.create({ model: "m" });
  th.items.push({ role: "user", text: "question" });
  const get = await listen(t, { magpie: stubMagpie({ models: async () => [] }), ledger: ledgerOf([]), aiStore });
  assert.equal((await get(`/?format=ai-delete&thread=${th.id}&token=${TOKEN}`)).status, 200);
  assert.equal((await get(`/?format=ai-restore&thread=${th.id}&token=stale`)).status, 403);
  const back = await get(`/?format=ai-restore&thread=${th.id}&token=${TOKEN}`);
  assert.equal(back.status, 200);
  assert.deepEqual(
    JSON.parse(back.body).threads.map((x) => x.id),
    [th.id],
  );
  const again = await get(`/?format=ai-restore&thread=${th.id}&token=${TOKEN}`);
  assert.equal(again.status, 410);
  assert.ok(JSON.parse(again.body).error);
});

const stateIn = (html) => JSON.parse(html.match(/<script id="state" type="application\/json">([\s\S]*?)<\/script>/)[1]);

test("a view that fails to build is sent with a 5xx status and its error state, as JSON and as a page", async (t) => {
  const ledger = ledgerOf([]);
  const get = await listen(t, { magpie: stubMagpie({ models: async () => [] }), ledger });
  const refused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:3425"), { code: "ECONNREFUSED" });
  const cases = [
    [refused, 503, 0],
    [new ApiError(503, "the usage store is busy"), 503, 503],
    [new ApiError(401, "invalid admin key"), 502, 401],
    [new TextError("{path} did not return JSON", { path: "/v1/models" }, 502), 502, 502],
    [new TypeError("Cannot read properties of undefined (reading 'rows')"), 500, 0],
  ];
  for (const [error, status, magpieStatus] of cases) {
    ledger.freshen = async () => {
      throw error;
    };
    const fetched = await get(`/?format=json&view=analysis&token=${TOKEN}`);
    assert.equal(fetched.status, status, error.message);
    assert.match(fetched.headers["content-type"], /^application\/json/);
    const body = JSON.parse(fetched.body);
    assert.deepEqual([body.view, body.error, body.status], ["analysis", error.message, magpieStatus]);

    const page = await get("/?view=analysis");
    assert.equal(page.status, status, error.message);
    assert.match(page.headers["content-type"], /^text\/html/);
    const shown = stateIn(page.body);
    assert.deepEqual([shown.view, shown.error, shown.status], ["analysis", error.message, magpieStatus]);
  }
  ledger.freshen = async () => {};
  assert.equal((await get(`/?format=json&view=analysis&token=${TOKEN}`)).status, 200);
  assert.equal((await get("/?view=analysis")).status, 200);
});
