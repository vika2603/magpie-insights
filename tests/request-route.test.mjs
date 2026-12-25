import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { buildAccountLookup } from "../src/server/lookup.ts";
import { ApiError, Magpie } from "../src/server/magpie.ts";
import { requestRoute } from "../src/server/requestRoute.ts";

const lookup = buildAccountLookup([
  { provider: "claude", id: "h1", user: "one@example.com", kind: "account", pin: "claude/h1" },
  { provider: "claude", id: "h2", user: "two@example.com", kind: "account", pin: "claude/h2" },
]);
const seat = (id, who, more = {}) => ({
  model: "claude/opus",
  name: "Claude Code",
  who,
  kind: "account",
  account: `claude/${id}`,
  ...more,
});

test("a request's routing: whether it stayed, each try with its error, and every account weighed, named as the records name them", async () => {
  const asked = [];
  const got = await requestRoute(
    {
      routeRecord: async (...args) => {
        asked.push(args);
        return {
          route: {
            affinity: { kept: true, why: "cache" },
            tries: [
              seat("h1", "one@example.com", {
                done: true,
                status: 502,
                fail: "status",
                error: "Bad gateway",
                ms: 2900,
              }),
              seat("h2", "two@example.com", { done: true, status: 200, ms: 2462 }),
            ],
            order: [seat("h1", "one@example.com", { used: 71.4 }), seat("h2", "two@example.com")],
            left: [
              {
                model: "relay/opus",
                name: "Relay",
                why: "budget",
                rest: { until: "2026-12-04T12:30:00Z", why: "quota" },
              },
            ],
          },
        };
      },
    },
    lookup,
    { id: 7, at: 1_796_385_600_123 },
  );
  assert.deepEqual(asked, [[7, 1_796_385_600_123]]);
  assert.deepEqual(got.kept, { kept: true, why: "cache" });
  assert.deepEqual(
    got.tries.map((x) => [x.accountId, x.provider, x.model, x.ok, x.status, x.error, x.ms]),
    [
      ["claude/one@example.com", "Claude Code", "opus", false, 502, "Bad gateway", 2900],
      ["claude/two@example.com", "Claude Code", "opus", true, 200, "", 2462],
    ],
  );
  assert.deepEqual(
    got.order.map((x) => [x.accountId, x.used]),
    [
      ["claude/one@example.com", 71],
      ["claude/two@example.com", null],
    ],
  );
  assert.deepEqual(got.left, [
    {
      account: "Relay",
      accountId: "",
      provider: "Relay",
      model: "opus",
      used: null,
      restUntil: "2026-12-04T12:30:00Z",
      left: "budget",
    },
  ]);
});

test("a request whose routing magpie no longer has is gone; any other error is passed on", async () => {
  const failing = (status) => ({
    routeRecord: async () => {
      throw new ApiError(status, "no route 7 here");
    },
  });
  assert.deepEqual(await requestRoute(failing(404), null, { id: 7, at: 0 }), {
    gone: true,
    tries: [],
    order: [],
    left: [],
  });
  await assert.rejects(requestRoute(failing(403), null, { id: 7, at: 0 }), /no route 7 here/);
});

test("whether magpie tells a request's routing: not one whose endpoint takes only a session, or that has none; asked once", async (t) => {
  let answer = [400, ""];
  let asked = 0;
  const srv = http.createServer((req, res) => {
    asked++;
    assert.equal(req.url, "/v1/magpie/route?id=0");
    res.writeHead(answer[0], { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: answer[1] } }));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => srv.close());
  const tells = async (status, message) => {
    answer = [status, message];
    const magpie = new Magpie({ localAddr: `127.0.0.1:${srv.address().port}`, key: "" });
    const [first, again] = [await magpie.tellsRoutes(), await magpie.tellsRoutes()];
    assert.equal(first, again);
    return first;
  };
  // magpie 0.1.7493 and 0.1.5959.
  assert.equal(await tells(400, "name the route: ?id=<its id>, as a request's route_id says it"), true);
  assert.equal(await tells(400, "name the session: ?session=<id> or the X-Magpie-Session header"), false);
  assert.equal(await tells(404, "not found"), false);
  assert.equal(asked, 3);
});
