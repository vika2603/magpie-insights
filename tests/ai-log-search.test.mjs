// search_magpie_log: every log magpie lists, searched over its whole kept history by text and time, newest matches
// first within one tool result, with keys masked and the way to the earlier matches named.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { withLang } from "../src/server/lang.ts";
import { describeToolCall, executeReadTool, TOOL_LABELS } from "../src/server/tools/index.ts";
import { parseLogList } from "../src/server/tools/readLive.ts";
import { fakeCli } from "./fake-cli.mjs";
import { HOUR, ledgerOf, stubMagpie } from "./fixtures.mjs";

const SECRET = "sk-live-Zq8mW3nV7tR2pL9xK4cJ6hF1";
const MIN = 60000;
const p2 = (n) => String(n).padStart(2, "0");
/** Go's log stamp of `t` in this process's local time. */
const stamp = (t) => {
  const d = new Date(t);
  return `${d.getFullYear()}/${p2(d.getMonth() + 1)}/${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
};
/** "YYYY-MM-DD HH:MM" of `t` in local time, as the model may give a time. */
const wall = (t) => stamp(t).slice(0, 16).replaceAll("/", "-");

/** app.old.log, app.log and serve.log in a folder of their own, and a magpie CLI that lists them. */
function logs(t, now) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insights-logs-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const old = path.join(dir, "app.old.log");
  const app = path.join(dir, "app.log");
  const serve = path.join(dir, "serve.log");
  const start = now - 3 * 24 * HOUR;
  const oldLines = [`${stamp(start)} gateway: claude's call to opus on nomi-1 failed: 429 after 1.2s: rate limited`];
  for (let i = 1; i < 3000; i++)
    oldLines.push(`${stamp(start + i * MIN)} nomi-1: fetched its list on schedule, 54 models`);
  fs.writeFileSync(old, `${oldLines.join("\n")}\n`);
  const appLines = [];
  const recent = now - 2 * HOUR;
  for (let i = 0; i < 100; i++)
    appLines.push(`${stamp(recent + i * MIN)} nomi-1: fetched its list on schedule, 54 models`);
  appLines.push(`${stamp(now - 10 * MIN)} gateway: upstream said invalid key ${SECRET}`);
  appLines.push(`${stamp(now - 5 * MIN)} panic: runtime error: index out of range`);
  appLines.push("goroutine 17 [running]:");
  appLines.push(
    `${stamp(now - MIN)} gateway: claude's call to opus on nomi-1 failed: 499 after 3s: the agent canceled the request`,
  );
  fs.writeFileSync(app, `${appLines.join("\n")}\n`);
  fs.writeFileSync(serve, `${stamp(now - 30 * MIN)} gateway: listening on 127.0.0.1:3425\n`);
  const listing = `${app}\n  the app's log (Settings › About › Log); magpie log -f follows it\n${old}\n  the app's log before it, kept once it reached 5 MiB\n${serve}\n  magpie serve as a service (magpie daemon)\n`;
  return fakeCli(t, { log: listing });
}

const search = (bin, args) =>
  withLang("en", () => executeReadTool("search_magpie_log", args, { magpie: stubMagpie(), ledger: ledgerOf([]), bin }));

test("magpie log's list: each path and what it is, the app's log left out before it exists", () => {
  assert.deepEqual(
    parseLogList(
      "/u/Library/Logs/magpie/app.log\n  the app's log: nothing yet; the app writes it once it is opened\n/u/Library/Caches/magpie/serve.log\n  magpie serve left running by magpie tui as it quit\n",
    ),
    [
      {
        path: "/u/Library/Caches/magpie/serve.log",
        what: "magpie serve left running by magpie tui as it quit",
        source: "service",
      },
    ],
  );
});

test("a line days back in the log before the current one is found, beyond the latest lines", async (t) => {
  const now = Date.now();
  const cli = logs(t, now);
  const res = await search(cli.bin, { filter: "failed: 429" });
  assert.equal(res.matched, 1);
  assert.equal(res.lines.length, 1);
  assert.match(res.lines[0], /^\[app\] \d{4}\/\d{2}\/\d{2} .* failed: 429 after 1\.2s/);
  assert.deepEqual(
    res.logs.map((l) => l.source),
    ["app", "app", "service"],
  );
  assert.ok(cli.ran().includes("log"));
});

test("since and until bound the lines, in local time or with an offset, and keys are masked", async (t) => {
  const now = Date.now();
  const cli = logs(t, now);
  const gateway = await search(cli.bin, { filter: "gateway:", since: "90m" });
  assert.equal(gateway.matched, 3, "the 429 three days ago is outside the range");
  assert.ok(!JSON.stringify(gateway).includes("Zq8mW3nV7tR2pL9xK4cJ6hF1"), "the key is masked");
  assert.match(gateway.lines.join("\n"), /invalid key/);
  assert.deepEqual(
    gateway.lines.map((l) => l.includes("[service]")),
    [true, false, false],
    "oldest first, the service's line tagged",
  );

  const until = await search(cli.bin, {
    filter: "gateway:",
    since: wall(now - 3 * 24 * HOUR - MIN),
    until: wall(now - 20 * MIN),
  });
  assert.deepEqual(until.matched, 2);
  // Two minutes ago in UTC: read as local time it would be hours away.
  const iso = new Date(now - 2 * MIN).toISOString();
  const zoned = await search(cli.bin, {
    filter: "failed: 499",
    since: `${iso.slice(0, 10)} ${iso.slice(11, 19)} +00:00`,
  });
  assert.equal(zoned.matched, 1, "a time with its offset is read as that instant");
  await assert.rejects(search(cli.bin, { since: "last tuesday" }), /Unreadable time: last tuesday/);
  assert.match((await search(cli.bin, { source: "daemon" })).error, /Unknown source: daemon/);
});

test("a stack trace line has its panic's time, source narrows to one log, and several words match any", async (t) => {
  const now = Date.now();
  const cli = logs(t, now);
  const trace = await search(cli.bin, { filter: "goroutine", since: "6m" });
  assert.equal(trace.matched, 1);
  const service = await search(cli.bin, { source: "service" });
  assert.deepEqual(service.lines.length, 1);
  assert.match(service.lines[0], /^\d{4}.* listening/, "no tag when one source is read");
  const either = await search(cli.bin, { filter: "failed: 429|failed: 499", source: "app" });
  assert.equal(either.matched, 2);
});

test("many matches keep the newest that fit in one tool result, and nextUntil leads to the earlier ones", async (t) => {
  const now = Date.now();
  const cli = logs(t, now);
  const first = await search(cli.bin, { filter: "fetched its list", limit: 1000 });
  assert.equal(first.matched, 3099);
  assert.ok(first.lines.length <= 300);
  assert.ok(JSON.stringify(first).length <= 12000, `${JSON.stringify(first).length} characters`);
  assert.match(first.notes.join(" "), /earlier matching lines are left out; ask again with until=nextUntil/);
  const next = await search(cli.bin, { filter: "fetched its list", until: first.nextUntil, limit: 50 });
  const timeOf = (line) => line.replace(/^\[\w+\] /, "").slice(0, 19);
  assert.ok(timeOf(next.lines[next.lines.length - 1]) <= timeOf(first.lines[0]), "the next page is older");
  assert.ok(next.lines.length === 50);
});

test("only a local magpie's logs are searched", async () => {
  const res = await search("", { filter: "x" });
  assert.match(res.error, /only supported for a local magpie/);
});

test("the thread names what each new read tool call looked at", () =>
  withLang("en", () => {
    const cases = [
      [
        "find_requests",
        { period: "7d", account: "claude/x@a" },
        "Find requests · Last 7 days · Upstream account claude/x@a",
      ],
      ["find_requests", { routeId: 1796354641889 }, "Read every try of request 1796354641889"],
      ["explain_routing", { group: "claude-opus-5-5" }, "Explain the routing of group/claude-opus-5-5"],
      ["explain_routing", { session: "s1" }, "Explain routing"],
      ["search_magpie_log", { filter: "429" }, "Search magpie's log for 429"],
      ["search_magpie_log", {}, "Search magpie's log"],
    ];
    assert.deepEqual(
      cases.map(([name, args]) => [name, args, describeToolCall(name, args, TOOL_LABELS[name])]),
      cases.map(([name, args, text]) => [name, args, text]),
    );
  }));
