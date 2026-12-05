// The assistant's read of magpie's release notes: from the feed magpie's What's new reads, by the running version, the
// last update or what updating would bring, in the page's language, without each release's Install section.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { withLang } from "../src/server/lang.ts";
import { executeReadTool } from "../src/server/tools/index.ts";
import { withoutInstall } from "../src/server/tools/readSystem.ts";
import { ledgerOf, stubMagpie } from "./fixtures.mjs";

const NOTES = {
  "0.1.12":
    "## Fixes\n- Fixed the group card.\n\n### Install\n\nDownload it.\n\nThanks someone.\n<!-- lang:zh -->\n## 错误修复\n- 修复了群组卡片。\n\n### 安装\n\n下载。",
  "0.1.11": "## Features\n- Smart create picks a drafting model.\n\n### Install\n\nDownload it.",
  "0.1.10": "## Improvements\n- Proxies wait briefly.",
  "0.1.9": "## Fixes\n- Older fix.",
};
const VERSIONS = Object.keys(NOTES);

/** A notes feed that answers as magpie's site does (after, upto, limit), and keeps each query it was asked. */
async function feed(t) {
  const asked = [];
  const server = http.createServer((req, res) => {
    const q = new URL(req.url, "http://x").searchParams;
    asked.push(Object.fromEntries(q));
    const num = (v) =>
      v
        .split(".")
        .map(Number)
        .reduce((a, x) => a * 100000 + x, 0);
    let list = VERSIONS.filter(
      (v) => (!q.get("after") || num(v) > num(q.get("after"))) && (!q.get("upto") || num(v) <= num(q.get("upto"))),
    );
    if (q.get("limit")) list = list.slice(0, Number(q.get("limit")));
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        releases: list.map((v) => ({ version: v, notes: NOTES[v], url: `https://example.invalid/v${v}` })),
      }),
    );
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const before = process.env.MAGPIE_NOTES_FEED;
  process.env.MAGPIE_NOTES_FEED = `http://127.0.0.1:${server.address().port}/api/notes`;
  t.after(() => {
    server.close();
    if (before === undefined) delete process.env.MAGPIE_NOTES_FEED;
    else process.env.MAGPIE_NOTES_FEED = before;
  });
  return asked;
}

/** A magpie CLI whose status names `version` and a state folder holding `lastUpdate` when given. */
function fakeMagpie(t, version, lastUpdate) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-notes-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (lastUpdate) fs.writeFileSync(path.join(dir, "whatsnew-last-update.json"), JSON.stringify(lastUpdate));
  const status = path.join(dir, "status.json");
  fs.writeFileSync(status, JSON.stringify({ version, file: path.join(dir, "gateway.json") }));
  const bin = path.join(dir, "magpie");
  fs.writeFileSync(bin, `#!/bin/sh\ncase "$*" in\n  "status --json") cat '${status}' ;;\n  *) exit 2 ;;\nesac\n`, {
    mode: 0o755,
  });
  return { magpie: stubMagpie(), ledger: ledgerOf([]), bin };
}

test("an Install section is left out of a release's notes, and the sections after it are kept", () => {
  assert.equal(
    withoutInstall("## Fixes\n- a\n\n### Install\n\nDownload.\n\n## Later\n- b"),
    "## Fixes\n- a\n\n## Later\n- b",
  );
  assert.equal(withoutInstall("## 功能\n- a\n\n### 安装\n\n下载。"), "## 功能\n- a");
});

test("the running version's notes come from the feed in the page's language, newest first, without the Install section", async (t) => {
  const asked = await feed(t);
  const ctx = fakeMagpie(t, "0.1.11");
  const en = await withLang("en", () => executeReadTool("read_magpie_release_notes", { count: 2 }, ctx));
  assert.equal(en.running, "0.1.11");
  assert.equal(en.which, "current");
  assert.deepEqual(
    en.releases.map((r) => r.version),
    ["0.1.11", "0.1.10"],
  );
  assert.equal(en.releases[0].notes, "## Features\n- Smart create picks a drafting model.");
  assert.deepEqual(asked.at(-1), { upto: "0.1.11", limit: "2", lang: "en" });

  const zh = await withLang("zh", () =>
    executeReadTool("read_magpie_release_notes", { version: "0.1.12", count: 1 }, ctx),
  );
  assert.deepEqual(zh.releases, [
    { version: "0.1.12", notes: "## 错误修复\n- 修复了群组卡片。", url: "https://example.invalid/v0.1.12" },
  ]);
  assert.equal(asked.at(-1).lang, "zh");
});

test("newer gives what updating would bring, and lastUpdate every release the last update installed", async (t) => {
  const asked = await feed(t);
  const ctx = fakeMagpie(t, "0.1.10", { version: "0.1.10", after: "0.1.8" });
  const newer = await withLang("en", () =>
    executeReadTool("read_magpie_release_notes", { which: "newer", count: 1 }, ctx),
  );
  assert.deepEqual(
    newer.releases.map((r) => r.version),
    ["0.1.12"],
  );
  assert.equal(newer.total, 2);
  assert.match(newer.notes.join(" "), /1 older releases left out/);
  assert.deepEqual(asked.at(-1), { after: "0.1.10", lang: "en" });

  const last = await withLang("en", () => executeReadTool("read_magpie_release_notes", { which: "lastUpdate" }, ctx));
  assert.deepEqual(last.lastUpdate, { version: "0.1.10", from: "0.1.8" });
  assert.deepEqual(
    last.releases.map((r) => r.version),
    ["0.1.10", "0.1.9"],
  );
});

test("a remote magpie, or one whose version can't be read, gets the newest releases and is told why", async (t) => {
  await feed(t);
  const ctx = { magpie: stubMagpie({ remote: true }), ledger: ledgerOf([]), bin: "" };
  const res = await withLang("en", () => executeReadTool("read_magpie_release_notes", { count: 3 }, ctx));
  assert.equal(res.running, null);
  assert.equal(res.which, "latest");
  assert.deepEqual(
    res.releases.map((r) => r.version),
    ["0.1.12", "0.1.11", "0.1.10"],
  );
  assert.match(res.notes[0], /can't be read here/);
});

test("a version that is not one, or a feed that fails, is an error naming the release page", async (t) => {
  await feed(t);
  const ctx = fakeMagpie(t, "0.1.11");
  const bad = await executeReadTool("read_magpie_release_notes", { version: "latest; rm" }, ctx);
  assert.match(bad.error, /Not a version/);
  process.env.MAGPIE_NOTES_FEED = "http://127.0.0.1:9/api/notes";
  const down = await executeReadTool("read_magpie_release_notes", {}, ctx);
  assert.match(down.error, /did not give the release notes/);
  assert.equal(down.releasePage, "https://github.com/yetone/magpie-releases/releases/tag/v0.1.11");
});
