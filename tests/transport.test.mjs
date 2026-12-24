// The service's two transports (fetch and navigation) over its one table of operations.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { AiStore } from "../src/server/ai/index.ts";
import { build } from "../src/server/build.ts";
import { withLang } from "../src/server/lang.ts";
import { Ledger } from "../src/server/ledger.ts";
import { Magpie } from "../src/server/magpie.ts";
import { MAGPIE_SOURCES } from "../src/server/ops.ts";
import { createServer, sameToken } from "../src/server/server.ts";
import { ZH } from "../src/shared/i18n-zh.ts";
import { viewDataKey } from "../src/shared/params.ts";
import { buildViewportContext } from "../src/shared/viewport.ts";
import { requireBuild } from "./fixtures.mjs";

requireBuild();

let seq = 0;
const row = (o = {}) => ({
  t: new Date(Date.now() - 60_000).toISOString(),
  route_id: `t${++seq}`,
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

function readyLedger(rows) {
  const l = new Ledger({ page: async () => ({ rows: [] }) });
  l.merge(rows);
  l.ready = true;
  return l;
}

const stubMagpie = (more = {}) => ({
  hasAdmin: false,
  requests: async () => ({ calls: 0, total: 0, rows: [] }),
  quotas: async () => ({ data: [] }),
  models: async () => ["m1"],
  clear() {},
  ...more,
});

const stateOf = (html) => JSON.parse(html.match(/<script id="state" type="application\/json">([\s\S]*?)<\/script>/)[1]);

/** createServer accepts only a Host aimed at its own port, so a free port is found first. */
async function listen(opts) {
  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const { port } = probe.address();
  await new Promise((r) => probe.close(r));
  const srv = createServer({ port, source: "test", magpieBin: "", ledger: readyLedger([row()]), ...opts });
  await new Promise((r) => srv.listen(port, "127.0.0.1", r));
  /** `onData(body, finish)` sees the body so far; `finish()` drops the connection and resolves with it. */
  const request = (method, p, { headers = {}, body = null, onData = null } = {}) =>
    new Promise((resolve, reject) => {
      const payload = body === null ? null : JSON.stringify(body);
      const r = http.request({ host: "127.0.0.1", port, path: p, method, headers }, (res) => {
        let out = "";
        const finish = () => {
          resolve({ status: res.statusCode, headers: res.headers, body: out });
          r.destroy();
        };
        res.setEncoding("utf8");
        res.on("data", (c) => {
          out += c;
          onData?.(out, finish);
        });
        res.on("error", () => {});
        res.on("end", finish);
      });
      r.on("error", reject);
      r.end(payload ?? undefined);
    });
  const close = () => {
    srv.closeAllConnections();
    return new Promise((r) => srv.close(r));
  };
  return { port, request, close };
}

test("view data key: page-only, AI and transport parameters do not split a view", () => {
  const base = viewDataKey(new URLSearchParams("view=usage&period=7d&callerKey=k1"));
  for (const extra of [
    "tm=calls",
    "ks=calls:a",
    "y=300",
    "coai=1&thread=abc&am=m1",
    "format=json&token=x&lv=3",
    "nf=2",
  ]) {
    assert.equal(viewDataKey(new URLSearchParams(`view=usage&period=7d&callerKey=k1&${extra}`)), base, extra);
  }
  assert.notEqual(viewDataKey(new URLSearchParams("view=usage&period=7d&callerKey=k2")), base);
  assert.notEqual(viewDataKey(new URLSearchParams("view=analysis&period=7d&callerKey=k1")), base);
  // `stop` is the stop-reason filter, not an AI parameter.
  assert.notEqual(viewDataKey(new URLSearchParams("view=usage&period=7d&callerKey=k1&stop=1")), base);
  // The analysis pivot's shape and breakdowns are built by the service.
  const pivot = viewDataKey(new URLSearchParams("view=analysis&period=7d&rows=model&cols=day"));
  for (const extra of ["all=1", "parts=account,agent", "cell=m1", "metric=calls", "purpose=compact"]) {
    assert.notEqual(viewDataKey(new URLSearchParams(`view=analysis&period=7d&rows=model&cols=day&${extra}`)), pivot);
  }
});

test("the service builds a view once for URLs that differ only in page-only parameters", async () => {
  let calls = 0;
  const s = await listen({
    magpie: stubMagpie({
      quotas: async () => {
        calls += 1;
        return { data: [] };
      },
    }),
  });
  try {
    const token = stateOf((await s.request("GET", "/?view=accounts")).body).token;
    const first = await s.request("GET", `/?view=anomalies&format=json&token=${token}`);
    assert.equal(first.status, 200);
    const built = calls;
    assert.ok(built > 0, "Failures asks magpie for quotas");
    const sorted = await s.request("GET", `/?view=anomalies&format=json&token=${token}&fo=blocked&fr=1&coai=1`);
    assert.equal(sorted.status, 200);
    assert.equal(calls, built, "a page-only parameter rebuilt the view");
  } finally {
    await s.close();
  }
});

test("analysis options reach the pivot through both transports and keep their own cache entries", async () => {
  const s = await listen({
    magpie: stubMagpie(),
    ledger: readyLedger([row({ model: "m1" }), row({ model: "m2", agent: "codex", agentName: "Codex" })]),
  });
  try {
    const page = await s.request("GET", "/?view=analysis&rows=model&cols=none&all=1");
    const { token, data: navData } = stateOf(page.body);
    assert.equal(navData.all, true, "navigation page");
    const base = `/?format=json&token=${token}&view=analysis&rows=model&cols=none`;
    const top = JSON.parse((await s.request("GET", base)).body).data;
    assert.equal(top.all, false);
    assert.equal(JSON.parse((await s.request("GET", `${base}&all=1`)).body).data.all, true);
    const cell = `${base}&cell=m1`;
    const byAgent = JSON.parse((await s.request("GET", `${cell}&parts=agent`)).body).data.cell;
    assert.deepEqual(byAgent.partDims, ["agent"]);
    const byAccount = JSON.parse((await s.request("GET", `${cell}&parts=account`)).body).data.cell;
    assert.deepEqual(byAccount.partDims, ["account"]);
  } finally {
    await s.close();
  }
});

test("a token of other bytes is refused like a stale one, not with a server error", async () => {
  const accented = "é".repeat(32);
  assert.equal(sameToken(accented, "a".repeat(32)), false);
  const s = await listen({ magpie: stubMagpie() });
  try {
    const bad = encodeURIComponent(accented);
    const json = await s.request("GET", `/?format=json&token=${bad}`, { headers: { Origin: "null" } });
    assert.equal(json.status, 403);
    assert.equal(JSON.parse(json.body).code, "token_expired");
    const nav = await s.request("GET", `/?view=ai&lang=en&run=1&ask=hi&token=${bad}`);
    assert.equal(nav.status, 403);
    assert.match(nav.body, /Return and refresh Insights/);
  } finally {
    await s.close();
  }
});

test("a client that leaves while its question is being set up leaves no follower behind", async () => {
  const gate = () => {
    let open;
    const opened = new Promise((r) => {
      open = r;
    });
    return { open, opened };
  };
  const quotas = gate();
  const reply = gate();
  const aiStore = new AiStore(20, null);
  const magpie = stubMagpie({
    // The Failures snapshot for the question waits on this.
    quotas: async () => {
      await quotas.opened;
      return { data: [] };
    },
    chatStream: async ({ model }) => {
      await reply.opened;
      return { text: "ok", toolCalls: [], finishReason: "stop", model, usage: {} };
    },
  });
  const s = await listen({ magpie, aiStore });
  const running = () => [...aiStore.threads.values()].find((th) => th.running);
  const until = async (fn) => {
    for (let i = 0; i < 200 && !fn(); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(fn());
  };
  try {
    const token = stateOf((await s.request("GET", "/?view=ai&lang=en")).body).token;
    const req = http.request({
      host: "127.0.0.1",
      port: s.port,
      path: `/?format=ai-chat&token=${token}`,
      method: "POST",
      headers: { Origin: "null", "Content-Type": "text/plain" },
    });
    req.on("error", () => {});
    req.end(JSON.stringify({ ask: "hello", am: "m1", coView: "anomalies" }));
    await new Promise((r) => setTimeout(r, 100));
    req.destroy();
    await new Promise((r) => setTimeout(r, 100));
    quotas.open();
    await until(running);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(running().listeners.size, 0, "the turn still pushes to the departed client");
    reply.open();
    await until(() => !running());
  } finally {
    quotas.open();
    reply.open();
    await s.close();
  }
});

test("every fetch answer carries CORS headers for the sandboxed page, including refusals", async () => {
  const s = await listen({ magpie: stubMagpie() });
  try {
    const token = stateOf((await s.request("GET", "/")).body).token;
    const headers = { Origin: "null" };
    const cases = [
      ["POST", `/?format=json&token=${token}`, 405],
      ["GET", `/?format=unknown&token=${token}`, 404],
      ["GET", "/other", 404],
      ["GET", "/?format=json&token=stale", 403],
    ];
    for (const [method, p, status] of cases) {
      const res = await s.request(method, p, { headers });
      assert.equal(res.status, status, `${method} ${p}`);
      assert.equal(res.headers["access-control-allow-origin"], "null", `${method} ${p}`);
    }
  } finally {
    await s.close();
  }
});

test("a page follows a running AI turn again over SSE after its connection dropped; an unknown thread is not created", async () => {
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  const magpie = stubMagpie({
    chatStream: async ({ model, onDelta }) => {
      onDelta("first ");
      await gate;
      onDelta("second");
      return { text: "first second", toolCalls: [], finishReason: "stop", model, usage: {} };
    },
  });
  const s = await listen({ magpie });
  try {
    const token = stateOf((await s.request("GET", "/?view=ai")).body).token;
    // The first connection goes away once the turn has started.
    const dropped = await s.request("POST", `/?format=ai-chat&token=${token}`, {
      headers: { "Content-Type": "application/json", Origin: "null" },
      body: { ask: "hello", am: "m1" },
      onData: (text, finish) => {
        if (text.includes("event: thread")) finish();
      },
    });
    const tid = JSON.parse(dropped.body.match(/event: thread\ndata: ([^\n]+)/)[1]).thread.id;
    assert.ok(tid);

    const follow = s.request("GET", `/?format=ai-chat&token=${token}&thread=${tid}`, { headers: { Origin: "null" } });
    setTimeout(release, 50);
    const res = await follow;
    assert.equal(res.status, 200);
    assert.equal(res.headers["content-type"], "text/event-stream; charset=utf-8");
    const greeted = JSON.parse(res.body.match(/event: thread\ndata: ([^\n]+)/)[1]).thread;
    assert.equal(greeted.streamingText, "first ", "the re-attached page gets the reply so far");
    assert.match(res.body, /event: delta\ndata: \{"text":"second"\}/);
    const done = JSON.parse(res.body.match(/event: done\ndata: ([^\n]+)/)[1]);
    assert.equal(done.thread.id, tid);
    assert.equal(done.thread.running, false);

    const unknown = await s.request("GET", `/?format=ai-chat&token=${token}&thread=nope`, {
      headers: { Origin: "null" },
    });
    assert.equal(unknown.status, 404);
    assert.equal(JSON.parse(unknown.body).code, "no_thread");
  } finally {
    await s.close();
  }
});

test("Continue reaches the thread through both transports, by the model and effort the page names, and answers why it cannot", async () => {
  const asked = [];
  const magpie = stubMagpie({
    modelEntries: async () => [{ id: "m1", levels: ["high"] }],
    chatStream: async ({ model, effort, onDelta }) => {
      asked.push([model, effort]);
      onDelta("Done.");
      return { text: "Done.", toolCalls: [], model, usage: {} };
    },
  });
  const aiStore = new AiStore();
  const s = await listen({ magpie, aiStore });
  try {
    const { token } = stateOf((await s.request("GET", "/?view=ai")).body);
    /** A thread whose last question got no answer. */
    const failed = () => {
      const th = aiStore.create({ model: "m0" });
      th.messages.push({ role: "user", content: "hi" });
      th.items.push({ role: "user", text: "hi", at: "" });
      return th;
    };
    const ended = async (th) => {
      for (let i = 0; i < 200 && th.running; i++) await new Promise((r) => setTimeout(r, 5));
      assert.equal(th.running, false);
    };

    const first = failed();
    const ask = (params) => s.request("GET", `/?format=ai-continue&lang=en&token=${token}&${params}`);
    const res = await ask(`thread=${first.id}&am=m1&ae=high`);
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.body).thread.running, true);
    await ended(first);
    assert.equal(first.items.at(-1).text, "Done.");
    const again = await ask(`thread=${first.id}`);
    assert.equal(again.status, 409);
    assert.match(JSON.parse(again.body).error, /nothing to continue/);

    const second = failed();
    const nav = await s.request("GET", `/?view=ai&continue=1&thread=${second.id}&am=m1&ae=default&token=${token}`);
    assert.equal(nav.status, 303);
    assert.ok(!/continue|token|ae=/.test(nav.headers.location), nav.headers.location);
    assert.match(nav.headers.location, new RegExp(`thread=${second.id}`));
    await ended(second);
    assert.equal(second.items.at(-1).text, "Done.");
    assert.deepEqual(asked, [
      ["m1", "high"],
      ["m1", ""],
    ]);
  } finally {
    await s.close();
  }
});

test("navigation: `stop=1` on a data view without the dock is the stop-reason filter; refresh with a stale token only redirects", async () => {
  let polled = 0;
  const ledger = readyLedger([row()]);
  ledger.poll = async () => {
    polled += 1;
  };
  const s = await listen({ magpie: stubMagpie(), ledger });
  try {
    const filtered = await s.request("GET", "/?view=usage&stop=1");
    assert.equal(filtered.status, 200);
    assert.equal(stateOf(filtered.body).filter.stop, "1");

    const stale = await s.request("GET", "/?view=usage&sync=1&token=stale");
    assert.equal(stale.status, 303);
    assert.equal(stale.headers.location, "?view=usage");
    assert.equal(polled, 0);
  } finally {
    await s.close();
  }
});

test("the AI snapshot lists every active filter, including the gateway key", () => {
  const ctx = withLang("en", () =>
    buildViewportContext({
      view: "usage",
      filter: { range: "today", callerKey: "k1", effort: "high", status: "429" },
      lists: { callerKey: [{ id: "k1", name: "team-a" }] },
    }),
  );
  assert.match(ctx.summary, /Active filters: Gateway key=team-a, Reasoning effort=high, Status code=429/);
});

test("the AI snapshot of a built Usage view has its trend peaks, model and provider ranking and keys' main models", async () => {
  const rows = [
    row({ route_id: 101, model: "m1", cost: 1 }),
    row({ route_id: 102, model: "m2", cost: 3, provider: "codex", providerName: "Codex" }),
    row({ route_id: 103, model: "m2", cost: 2, provider: "codex", providerName: "Codex" }),
  ];
  const { summary } = await withLang("en", async () => {
    const state = await build(stubMagpie(), readyLedger(rows), "usage", new URLSearchParams("period=24h"));
    return buildViewportContext({ view: "usage", ...state });
  });
  assert.match(summary, /\[Trend peaks \(hourly; buckets with traffic: 1\)\]\n- [^\n]+: \$6\.00 · requests 3/);
  assert.match(summary, /\[Top 8 models by cost\]\nm2 \$5\.00 · m1 \$1\.00/);
  assert.match(summary, /\[Cost by provider\] Codex \$5\.00 · Claude \$1\.00/);
  assert.match(summary, /, main model m2\(83%\)/);
});

test("the AI snapshot gives the active key count alone when the number of keys is unknown", async () => {
  const unknown = await withLang("en", async () => {
    const state = await build(
      stubMagpie(),
      readyLedger([row({ route_id: 111 })]),
      "usage",
      new URLSearchParams("period=24h"),
    );
    return buildViewportContext({ view: "usage", ...state }).summary;
  });
  assert.equal(unknown.match(/active keys [^)]*\)/)?.[0], "active keys 1)");
  const known = await withLang("en", async () => {
    const state = await build(
      stubMagpie(),
      readyLedger([row({ route_id: 112 })]),
      "usage",
      new URLSearchParams("period=24h"),
    );
    return buildViewportContext({ view: "usage", ...state, data: { ...state.data, totalKeys: 3 } }).summary;
  });
  assert.equal(known.match(/active keys [^)]*\)/)?.[0], "active keys 1/3)");
});

test("the AI snapshot heads the expanded key with its name", async () => {
  const state = await withLang("en", () =>
    build(
      stubMagpie(),
      readyLedger([row({ route_id: 121, callerKeyId: "k1", callerKeyName: "team-alpha" })]),
      "usage",
      new URLSearchParams("period=24h&open=k1"),
    ),
  );
  const { summary } = withLang("en", () => buildViewportContext({ view: "usage", ...state }));
  assert.match(summary, /\[Expanded key details: team-alpha\]/);
  // A key that is no longer in the ranking is headed by its id.
  const gone = withLang("en", () =>
    buildViewportContext({
      view: "usage",
      ...state,
      data: { ...state.data, keys: [], open: { ...state.data.open, id: "k9" } },
    }),
  ).summary;
  assert.match(gone, /\[Expanded key details: k9\]/);
});

test("only a Chinese page carries the Chinese dictionary; the page bundle never does", async () => {
  const han = /\p{Script=Han}/u;
  const dictOf = (html) => JSON.parse(html.match(/<script id="i18n" type="application\/json">([\s\S]*?)<\/script>/)[1]);
  assert.equal(han.test(fs.readFileSync(new URL("../dist/ui.js", import.meta.url), "utf8")), false);
  const s = await listen({ magpie: stubMagpie() });
  try {
    const en = await s.request("GET", "/?view=usage&lang=en");
    assert.deepEqual(dictOf(en.body), {});
    assert.equal(han.test(en.body), false);
    const zh = await s.request("GET", "/?view=usage&lang=zh");
    assert.deepEqual(dictOf(zh.body), ZH);
  } finally {
    await s.close();
  }
});

/**
 * A thread with pending actions on a fake magpie CLI that notes each run in `ran()`, for a server
 * from `listen`.
 */
function pendingActions(t, ids) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insights-writes-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, "runs");
  const bin = path.join(dir, "fake-magpie");
  fs.writeFileSync(bin, `#!/bin/sh\necho "$*" >> '${log}'\n`, { mode: 0o755 });
  const aiStore = new AiStore();
  const thread = aiStore.create();
  for (const id of ids) {
    thread.actions.set(id, {
      actionId: id,
      title: `Disable ${id}`,
      commandPreview: `magpie gateway-key off ${id}`,
      steps: [{ cli: ["gateway-key", "off", id] }],
      status: "pending",
    });
    thread.items.push({ role: "action", actionId: id, status: "pending" });
  }
  const ran = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : []);
  return { aiStore, magpieBin: bin, thread, ran };
}

test("over fetch, an action that changes the configuration runs only as a POST with the page token in its body, a request with no header of its own that needs no preflight", async (t) => {
  const { aiStore, magpieBin, thread, ran } = pendingActions(t, ["k1", "k2"]);
  const s = await listen({ magpie: stubMagpie(), aiStore, magpieBin });
  try {
    const token = stateOf((await s.request("GET", "/")).body).token;
    const sandboxed = { Origin: "null", "Content-Type": "text/plain;charset=UTF-8" };

    const params = `thread=${thread.id}&actionId=k1&approve=1`;
    const asGet = await s.request("GET", `/?format=ai-action&token=${token}&${params}`, { headers: sandboxed });
    assert.equal(asGet.status, 405);
    assert.equal(asGet.headers.allow, "POST");
    assert.equal(asGet.headers["access-control-allow-origin"], "null");
    const batchAsGet = await s.request("GET", `/?format=ai-batch-action&token=${token}&thread=${thread.id}&approve=1`);
    assert.equal(batchAsGet.status, 405);
    const body = { thread: thread.id, actionId: "k1", approve: "1" };
    const tokenInUrl = await s.request("POST", `/?format=ai-action&token=${token}`, { headers: sandboxed, body });
    assert.equal(tokenInUrl.status, 403);
    assert.equal(JSON.parse(tokenInUrl.body).code, "token_expired");
    const otherToken = await s.request("POST", "/?format=ai-action", {
      headers: sandboxed,
      body: { ...body, pageToken: "0".repeat(token.length) },
    });
    assert.equal(otherToken.status, 403);
    assert.deepEqual(ran(), [], "nothing ran");

    const posted = await s.request("POST", "/?format=ai-action", {
      headers: sandboxed,
      body: { ...body, pageToken: token },
    });
    assert.equal(posted.status, 200);
    assert.equal(posted.headers["access-control-allow-origin"], "null");
    assert.equal(JSON.parse(posted.body).item.status, "done");
    assert.deepEqual(ran(), ["gateway-key off k1"]);
    const batch = await s.request("POST", "/?format=ai-batch-action", {
      headers: sandboxed,
      body: { thread: thread.id, approve: "1", pageToken: token },
    });
    assert.equal(JSON.parse(batch.body).ok, 1);
    assert.deepEqual(ran(), ["gateway-key off k1", "gateway-key off k2"]);

    // Reading the settings stays a GET; changing them takes the token in the body.
    assert.equal((await s.request("GET", `/?format=settings&token=${token}`)).status, 200);
    const save = { action: "save", aiModel: "m1" };
    assert.equal((await s.request("POST", `/?format=settings&token=${token}`, { body: save })).status, 403);
  } finally {
    await s.close();
  }
});

test("over page loads, an approved action runs once: the redirect drops it, and loading the page or its address again runs nothing", async (t) => {
  const { aiStore, magpieBin, thread, ran } = pendingActions(t, ["k1", "k2", "k3"]);
  const s = await listen({ magpie: stubMagpie(), aiStore, magpieBin });
  try {
    const token = stateOf((await s.request("GET", "/?view=ai")).body).token;
    const approve = `/?view=ai&thread=${thread.id}&doAction=k1&approve=1&token=${token}`;
    const saved = await s.request("GET", approve);
    assert.equal(saved.status, 303);
    const next = new URLSearchParams(saved.headers.location.slice(1));
    assert.deepEqual([...next.keys()].sort(), ["thread", "view"]);
    assert.deepEqual(ran(), ["gateway-key off k1"]);

    // Reloading the page the redirect loaded, and loading the action's address again, as a reload
    // before the redirect arrived or a link to it would.
    assert.equal((await s.request("GET", `/${saved.headers.location}`)).status, 200);
    assert.equal((await s.request("GET", approve)).status, 303);
    const batch = `/?view=usage&coai=1&thread=${thread.id}&batchAction=approve&token=${token}`;
    const batched = await s.request("GET", batch);
    assert.equal(batched.status, 303);
    assert.ok(!/batchAction|token/.test(batched.headers.location));
    assert.equal((await s.request("GET", `/${batched.headers.location}`)).status, 200);
    assert.equal((await s.request("GET", batch)).status, 303);
    assert.deepEqual(ran(), ["gateway-key off k1", "gateway-key off k2", "gateway-key off k3"]);
  } finally {
    await s.close();
  }
});

/**
 * A Magpie whose answers are `answers[path]` (an empty list by default) and that notes each path it
 * asks for in `asked`.
 */
function answeringMagpie(answers, options = {}) {
  const asked = [];
  const get = async (url) => {
    const p = url.split("/v1/magpie/")[1] ?? url;
    asked.push(p);
    return { status: 200, text: JSON.stringify(answers[p] ?? { data: [] }) };
  };
  return { magpie: new Magpie({ get, ...options }), asked };
}

test("the version operation tells a page whether its view's data changed: rows in the spans the view reads, or magpie's answers it reads once their TTL is over", async (t) => {
  // Noon, so the call stamped 30 s before now is of today.
  t.mock.timers.enable({ apis: ["Date"], now: new Date().setHours(12, 0, 0, 0) });
  const answers = { trace: { routes: [] } };
  const { magpie } = answeringMagpie(answers);
  const ledger = readyLedger([row()]);
  const s = await listen({ magpie, ledger });
  try {
    const token = stateOf((await s.request("GET", "/")).body).token;
    const json = async (p) => JSON.parse((await s.request("GET", `/?${p}&token=${token}`)).body);
    const view = (params) => json(`format=json&${params}`);
    const changed = async (params, st) =>
      (await json(`format=version&${params}&lv=${st.ledgerVersion}&mv=${st.magpieVersion}`)).changed;

    const today = "view=requests&period=today";
    const day = ledger.date(-10);
    const pastDay = `view=analysis&period=custom&from=${day}&to=${day}`;
    let shown = await view(today);
    const past = await view(pastDay);
    assert.equal(await changed(today, shown), false);
    assert.equal(await changed(pastDay, past), false);
    assert.equal((await json("format=version&view=requests")).changed, true, "a page without versions loads again");

    ledger.merge([row({ t: new Date(Date.now() - 30_000).toISOString() })]);
    assert.equal(await changed(today, shown), true);
    assert.equal(await changed(pastDay, past), false, "the new call is not of that day");
    ledger.merge([row({ t: new Date(`${day}T12:00:00`).toISOString() })]);
    assert.equal(await changed(pastDay, past), true);
    // Today against days picked to compare with: a call of those days changes it too.
    const before = ledger.date(-20);
    const versus = `view=analysis&period=today&vs=custom&vsFrom=${before}&vsTo=${before}`;
    const compared = await view(versus);
    assert.equal(await changed(versus, compared), false);
    ledger.merge([row({ t: new Date(`${before}T12:00:00`).toISOString() })]);
    assert.equal(await changed(versus, compared), true);

    // magpie's trace, which the requests view reads and the analysis does not, gets a running call.
    shown = await view(today);
    const analysis = await view("view=analysis&period=today");
    answers.trace = { routes: [{ done: false }] };
    assert.equal(await changed(today, shown), false, "the answer within its TTL stands");
    t.mock.timers.tick(6000);
    await changed(today, shown);
    assert.equal(await changed(today, shown), true, "the ask after the TTL read the trace again");
    assert.equal(await changed("view=analysis&period=today", analysis), false);
    const again = await view(today);
    assert.equal(again.data.liveCount, 1, "the view is built again, not taken from the cache");
    assert.equal(await changed(today, again), false);
  } finally {
    await s.close();
  }
});

test("the magpie answers each view's build asks for are the ones the version operation checks", async () => {
  const ledger = readyLedger([row()]);
  for (const [view, params] of [
    ["usage", ""],
    ["analysis", ""],
    ["requests", "mode=sessions"],
    ["requests", "mode=live"],
    ["accounts", ""],
    ["anomalies", ""],
  ]) {
    const { magpie, asked } = answeringMagpie(
      { trace: { routes: [] }, "admin/gateway-keys": { keys: [] } },
      { key: "k" },
    );
    await build(magpie, ledger, view, new URLSearchParams(params));
    const unknown = [...new Set(asked)].filter((p) => !MAGPIE_SOURCES[view].includes(p));
    assert.deepEqual(unknown, [], `${view} ${params}`);
  }
});
