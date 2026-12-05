// The assistant's read of magpie's release notes: from the feed magpie's What's new reads, by the running version, the
// last update or what updating would bring, in the page's language, without each release's Install section.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { withLang } from "../src/server/lang.ts";
import { executeReadTool, summarizeToolResult } from "../src/server/tools/index.ts";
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

/** A commit message as magpie's are written: a subject, then paragraphs. */
const message = (n) =>
  `gateway: change ${n} (#${n})\n\nThe first line of why.\nThe second line of why.\nThe third line.\nA fourth line left out.\n\nA second paragraph left out.`;

/**
 * GitHub's API for magpie's source, answering compare with `commits` commits (or `status` and `headers`), and keeping
 * each path it was asked.
 */
async function source(t, { commits = 2, total = commits, status = 200, headers = {} } = {}) {
  const asked = [];
  const server = http.createServer((req, res) => {
    asked.push(req.url);
    res.writeHead(status, { "content-type": "application/json", ...headers });
    if (status !== 200) return res.end(JSON.stringify({ message: "API rate limit exceeded" }));
    res.end(
      JSON.stringify({
        status: "ahead",
        total_commits: total,
        commits: Array.from({ length: commits }, (_, i) => ({
          sha: `${String(i).padStart(4, "0")}abcdef0123456789`,
          commit: { message: message(i + 1) },
        })),
        files: [{ filename: "internal/gateway/gateway.go", patch: "@@ -1 +1 @@" }],
      }),
    );
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const before = process.env.MAGPIE_SOURCE_API;
  process.env.MAGPIE_SOURCE_API = `http://127.0.0.1:${server.address().port}/repos/yetone/magpie`;
  t.after(() => {
    server.close();
    if (before === undefined) delete process.env.MAGPIE_SOURCE_API;
    else process.env.MAGPIE_SOURCE_API = before;
  });
  return asked;
}

test("with commits, a release's commits come from GitHub's compare between the release before it and it", async (t) => {
  const feedAsked = await feed(t);
  const asked = await source(t);
  const ctx = fakeMagpie(t, "0.1.12");
  const res = await withLang("en", () =>
    executeReadTool("read_magpie_release_notes", { version: "0.1.11", count: 1, commits: true }, ctx),
  );
  assert.deepEqual(
    res.releases.map((r) => r.version),
    ["0.1.11"],
  );
  assert.deepEqual(feedAsked.at(-1), { upto: "0.1.11", limit: "2", lang: "en" });
  assert.deepEqual(asked, ["/repos/yetone/magpie/compare/v0.1.10...v0.1.11?per_page=100"]);
  assert.equal(res.commits.range, "v0.1.10...v0.1.11");
  assert.equal(res.commits.url, "https://github.com/yetone/magpie/compare/v0.1.10...v0.1.11");
  assert.equal(res.commits.total, 2);
  assert.deepEqual(res.commits.list[0], {
    sha: "0000abcdef",
    subject: "gateway: change 1 (#1)",
    body: "The first line of why. The second line of why. The third line.",
  });
  assert.match(res.commits.asked, /60 requests an hour without a token/);
  assert.match(res.commits.note, /https:\/\/github\.com\/yetone\/magpie\/commit\/<sha>/);
  assert.equal(
    await withLang("en", () => summarizeToolResult("read_magpie_release_notes", res)),
    "magpie 0.1.11's release notes · 2 commits",
  );
});

test("commits over what updating would bring start after the running version, or after since for a range", async (t) => {
  await feed(t);
  const asked = await source(t);
  const ctx = fakeMagpie(t, "0.1.10");
  const all = await executeReadTool("read_magpie_release_notes", { which: "newer", commits: true }, ctx);
  assert.equal(all.commits.range, "v0.1.10...v0.1.12");
  const one = await executeReadTool("read_magpie_release_notes", { which: "newer", count: 1, commits: true }, ctx);
  assert.equal(one.commits.range, "v0.1.11...v0.1.12");
  const range = await executeReadTool(
    "read_magpie_release_notes",
    { version: "0.1.12", count: 1, since: "0.1.9", commits: true },
    ctx,
  );
  assert.equal(range.commits.range, "v0.1.9...v0.1.12");
  assert.equal(asked.length, 3);
  const bad = await executeReadTool("read_magpie_release_notes", { since: "main", commits: true }, ctx);
  assert.match(bad.error, /Not a version: main/);
});

test("the commits are capped at 40 and say when they were cut", async (t) => {
  await feed(t);
  await source(t, { commits: 60, total: 75 });
  const ctx = fakeMagpie(t, "0.1.12");
  const many = await executeReadTool("read_magpie_release_notes", { count: 1, commits: true }, ctx);
  assert.equal(many.commits.list.length, 40);
  assert.equal(many.commits.total, 75);
  assert.match(many.commits.note, /The oldest 40 of 75 commits are listed: ask a narrower range/);
});

test("a 403 from GitHub says its 60 requests an hour are used up, and the release notes still come", async (t) => {
  await feed(t);
  await source(t, { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1796461530" } });
  const ctx = fakeMagpie(t, "0.1.12");
  const res = await executeReadTool("read_magpie_release_notes", { count: 1, commits: true }, ctx);
  assert.deepEqual(
    res.releases.map((r) => r.version),
    ["0.1.12"],
  );
  assert.match(res.commits.error, /answered 403: without a token GitHub answers 60 requests an hour/);
  assert.match(res.commits.error, /are used up; it resets at 2026-/);
  assert.equal(res.commits.url, "https://github.com/yetone/magpie/compare/v0.1.11...v0.1.12");
});

test("without commits the tool asks GitHub nothing and answers as before", async (t) => {
  await feed(t);
  const asked = await source(t);
  const ctx = fakeMagpie(t, "0.1.11");
  const res = await executeReadTool("read_magpie_release_notes", { count: 2 }, ctx);
  assert.equal(res.commits, undefined);
  assert.deepEqual(asked, []);
});
