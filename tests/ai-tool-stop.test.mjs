// What a stopped turn's tools still had under way: the web search magpie runs ends with the turn. And the lines of
// magpie's log a filter finds.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { executeReadTool } from "../src/server/tools/index.ts";
import { fetchPage } from "../src/server/web/fetch.ts";
import { fakeCli } from "./fake-cli.mjs";
import { ledgerOf, stubMagpie } from "./fixtures.mjs";

async function until(done, what) {
  for (let i = 0; i < 200; i++) {
    if (done()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail(what);
}

test("a web search under way ends when the turn is stopped, and so does the reading of a page", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insights-tool-stop-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "magpie");
  const pidFile = path.join(dir, "pid");
  fs.writeFileSync(bin, `#!/bin/sh\necho $$ > '${pidFile}'\nexec sleep 60\n`, { mode: 0o755 });
  const stop = new AbortController();
  const ctx = { magpie: stubMagpie(), ledger: ledgerOf([]), bin, webTools: true, signal: stop.signal };
  const search = executeReadTool("web_search", { query: "codex usage limits reset" }, ctx);
  await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").trim(), "the search runs");
  const pid = Number(fs.readFileSync(pidFile, "utf8"));
  stop.abort();
  await search;
  const gone = () => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  };
  await until(gone, "the command ended");

  const began = Date.now();
  await assert.rejects(
    fetchPage("https://example.com/", { resolve: () => new Promise(() => {}), signal: stop.signal }),
  );
  assert.ok(Date.now() - began < 2000);
});

test("read_magpie_log looks for a filter's words beyond the lines asked for, and says whose time the lines have", async (t) => {
  const lines = Array.from({ length: 300 }, (_, i) => `2026/12/24 10:00:00 line ${i}${i % 100 ? "" : " failed: 429"}`);
  const { bin } = fakeCli(t, { "log -n 2000": lines.join("\n"), "log -n 10": lines.slice(-10).join("\n") });
  const run = (args) => executeReadTool("read_magpie_log", args, { magpie: stubMagpie(), ledger: ledgerOf([]), bin });
  const found = await run({ lines: 10, filter: "FAILED: 429" });
  assert.deepEqual([found.lineCount, found.lines.split("\n").length], [3, 3]);
  assert.match(found.times, /this computer's local time/);
  assert.equal((await run({ lines: 10 })).lineCount, 10);
});
