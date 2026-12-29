// How the service delivers the page: its bundle inline, or from the service for a page the desktop
// window loads straight from 127.0.0.1, and in the encoding the request takes.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { test } from "node:test";
import zlib from "node:zlib";
import { createServer, pickEncoding } from "../src/server/server.ts";
import { HOUR, ledgerOf, req, requireBuild, stubMagpie } from "./fixtures.mjs";

requireBuild();

const BUNDLE = fs.readFileSync(new URL("../dist/ui.js", import.meta.url), "utf8");

const stateOf = (html) => JSON.parse(html.match(/<script id="state" type="application\/json">([\s\S]*?)<\/script>/)[1]);

async function withService(fn, magpie = stubMagpie()) {
  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const { port } = probe.address();
  await new Promise((r) => probe.close(r));
  const server = createServer({
    magpie,
    ledger: ledgerOf([req(Date.now() - HOUR)]),
    port,
    source: "test",
    magpieBin: "",
  });
  await new Promise((r) => server.listen(port, "127.0.0.1", r));
  const get = (path, encoding = "identity", headers = {}) =>
    new Promise((resolve, reject) => {
      http
        .get({ host: "127.0.0.1", port, path, headers: { "Accept-Encoding": encoding, ...headers } }, (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        })
        .on("error", reject);
    });
  try {
    await fn(get, port);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
}

test("the page that follows the boot page goes on with its drawing, before its own styles and script; any other opens without", async () => {
  await withService(async (get) => {
    const boot = fs.readFileSync(new URL("../page/index.html", import.meta.url), "utf8");
    const tube = boot.match(/<path class="line tube"[^>]*>/)[0];
    const followed = (await get("/?view=usage&lang=zh&enter=1")).body.toString();
    const app = followed.match(/<div id="app">([\s\S]*?)<\/div>/)[1];
    assert.ok(app.includes(tube) && app.includes(">正在打开洞察…</p>"), app.slice(0, 400));
    assert.ok(followed.indexOf(tube) < 20_000, "it comes with the first of the page");
    assert.match((await get("/?view=usage&lang=en")).body.toString(), /<div id="app"><\/div>/);
  });
});

test("a page loaded with ext=1 asks for its bundle by content, which the service serves for a year; other pages carry it inline", async () => {
  await withService(async (get, port) => {
    const page = await get("/?view=usage&lang=en&ext=1");
    const html = page.body.toString();
    const name = html.match(/<script src="(ui\.[0-9a-f]{16}\.js)"/)?.[1];
    assert.ok(name, "no script element with a content name");
    assert.ok(!html.includes(BUNDLE.slice(0, 2000)), "the bundle is inline as well");
    assert.match(html, /onerror="[^"]*q\.delete\('ext'\);location\.replace/);
    const scriptSrc = page.headers["content-security-policy"].match(/script-src ([^;]+)/)[1].split(" ");
    for (const s of ["'self'", `http://127.0.0.1:${port}`, `http://localhost:${port}`])
      assert.ok(scriptSrc.includes(s), s);

    const script = await get(`/${name}`);
    assert.equal(script.status, 200);
    assert.equal(script.headers["content-type"], "text/javascript; charset=utf-8");
    assert.equal(script.headers["cache-control"], "public, max-age=31536000, immutable");
    assert.ok(script.body.toString().startsWith(BUNDLE));
    const again = await get(`/${name}`, "identity", { "If-None-Match": script.headers.etag });
    assert.equal(again.status, 304, "a reload revalidates the script");
    assert.equal(again.body.length, 0);
    // A page of an earlier build asks for a name that is gone; its element then loads the page inline.
    assert.equal((await get("/ui.0123456789abcdef.js")).status, 404);

    const inline = (await get("/?view=usage&lang=en")).body.toString();
    assert.ok(inline.includes(BUNDLE.slice(0, 2000)));
    assert.ok(!inline.includes('<script src="ui.'));
  });
});

test("the report card's music is served as it was built, for a year, to the page in magpie's frame", async () => {
  await withService(async (get) => {
    const piece = await get("/first-light-particles.mp3", "br, gzip", { Origin: "null" });
    assert.equal(piece.status, 200);
    assert.equal(piece.headers["content-type"], "audio/mpeg");
    assert.equal(piece.headers["cache-control"], "public, max-age=31536000, immutable");
    assert.equal(piece.headers["access-control-allow-origin"], "null");
    assert.equal(piece.headers["access-control-allow-credentials"], "true");
    assert.equal(piece.headers["content-encoding"], undefined);
    assert.deepEqual(piece.body, fs.readFileSync(new URL("../assets/first-light-particles.mp3", import.meta.url)));
    assert.equal((await get("/icon.svg")).status, 404, "nothing else of the package is served");
  });
});

test("the page document, a view's answer and the version answer name the build the service serves: the id the bundle carries and its file is named by", async () => {
  const id = BUNDLE.match(/insights-build:([0-9a-f]{16})/)?.[1];
  assert.ok(id, "the bundle carries no build id");
  await withService(async (get) => {
    const page = await get("/?view=usage&lang=en&ext=1");
    assert.equal(page.body.toString().match(/<script src="ui\.([0-9a-f]{16})\.js"/)?.[1], id);
    const state = stateOf(page.body.toString());
    assert.equal(state.build, id);
    const json = JSON.parse((await get(`/?view=usage&format=json&token=${state.token}`)).body.toString());
    assert.equal(json.build, id);
    const version = JSON.parse(
      (await get(`/?view=usage&format=version&lv=0&mv=0&token=${state.token}`)).body.toString(),
    );
    assert.equal(version.build, id);
  });
});

test("pages and the bundle are compressed with brotli where the request takes it, else gzip", async () => {
  assert.equal(pickEncoding("gzip, deflate, br, zstd"), "br");
  assert.equal(pickEncoding("gzip, br;q=0"), "gzip");
  assert.equal(pickEncoding("GZIP;q=0.5"), "gzip");
  assert.equal(pickEncoding("identity"), "");
  assert.equal(pickEncoding(""), "");
  await withService(async (get) => {
    const whole = (html) => html.startsWith("<!doctype html>") && html.includes(BUNDLE.slice(-2000));
    const br = await get("/?view=ai&lang=en", "gzip, deflate, br");
    assert.equal(br.headers["content-encoding"], "br");
    assert.equal(br.headers.vary, "Accept-Encoding");
    assert.ok(whole(zlib.brotliDecompressSync(br.body).toString()));
    const gz = await get("/?view=ai&lang=en", "gzip");
    assert.equal(gz.headers["content-encoding"], "gzip");
    assert.ok(whole(zlib.gunzipSync(gz.body).toString()));

    const name = (await get("/?view=ai&lang=en&ext=1")).body.toString().match(/src="(ui\.[0-9a-f]+\.js)"/)[1];
    const script = await get(`/${name}`, "br");
    assert.equal(script.headers["content-encoding"], "br");
    assert.ok(zlib.brotliDecompressSync(script.body).toString().startsWith(BUNDLE));
  });
});

test("a page, a running AI turn's events and a page that streams the turn carry no-store, no-referrer and the page's policy", async () => {
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  const magpie = stubMagpie({
    models: async () => ["m1"],
    chatStream: async ({ model, onDelta }) => {
      await gate;
      onDelta("done");
      return { text: "done", toolCalls: [], finishReason: "stop", model, usage: {} };
    },
  });
  await withService(async (get) => {
    const page = await get("/?view=ai");
    const { token } = stateOf(page.body.toString());
    const started = await get(`/?view=ai&run=1&am=m1&ask=hello&token=${token}`);
    assert.equal(started.status, 303);
    const thread = new URLSearchParams(started.headers.location.slice(1)).get("thread");
    assert.ok(thread);
    const streaming = get(`/${started.headers.location}`);
    const following = get(`/?format=ai-chat&token=${token}&thread=${thread}`);
    setTimeout(release, 100);
    const [streamed, events] = await Promise.all([streaming, following]);
    assert.match(streamed.body.toString(), /window\.__aiEv/);
    assert.equal(events.headers["content-type"], "text/event-stream; charset=utf-8");
    for (const [res, cache] of [
      [page, "no-store"],
      [streamed, "no-store, no-transform"],
      [events, "no-store"],
    ]) {
      assert.equal(res.headers["cache-control"], cache);
      assert.equal(res.headers["referrer-policy"], "no-referrer");
      assert.equal(res.headers["content-security-policy"], page.headers["content-security-policy"]);
    }
    assert.match(page.headers["content-security-policy"], /default-src 'none'/);
  }, magpie);
});
