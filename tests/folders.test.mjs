// Project folders of sessions: magpie's trace names them only for its recent requests, so the ledger
// keeps them with its saved copy, and views filter and pivot by them.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { AiStore } from "../src/server/ai/index.ts";
import { build } from "../src/server/build.ts";
import { withLang } from "../src/server/lang.ts";
import { Ledger } from "../src/server/ledger.ts";
import { createOps } from "../src/server/ops.ts";
import { executeReadTool } from "../src/server/tools/index.ts";
import { filterOptions } from "../src/server/views/filter.ts";
import { DAY, HOUR, ledgerOf, req, stubMagpie } from "./fixtures.mjs";

const traceOf = (routes) => stubMagpie({ trace: async () => ({ routes }) });
const dataOf = async (magpie, l, view, q) => (await build(magpie, l, view, new URLSearchParams(q))).data;
const foldersOf = (data) => Object.fromEntries(data.sessions.map((s) => [s.id, s.folder]));

test("folders: a session's folder named by magpie's trace is kept with the saved copy, and views filter and pivot by it", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "folders-test-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const now = Date.now();
  const rows = [];
  // Enough rows on a day older than a week that a restore rolls it up into entries.
  for (let k = 0; k < 300; k++)
    rows.push(req(now - 20 * DAY + k * 60000, { session: `s${k % 3}`, cost: 1 + (k % 7) / 10, ms: 1000 + k }));
  rows.push(req(now - 2 * HOUR, { session: "s0" }), req(now - HOUR, { session: "s3" }));
  const l = new Ledger({ dir, source: "local", page: async () => ({ rows: [] }) });
  l.merge(rows);
  l.ready = true;
  l.oldest = l.date(-30);
  const live = traceOf([
    { session: "s0", folder: "work/app" },
    { session: "s1", folder: "work/lib" },
    { session: "s3" },
  ]);
  const sessions = { s0: "work/app", s1: "work/lib", s2: "", s3: "" };
  assert.deepEqual(foldersOf(await dataOf(live, l, "requests", "period=all&mode=sessions&brief=1")), sessions);
  await l.save();

  const back = new Ledger({ dir, source: "local", page: async () => ({ rows: [] }) });
  await back.restore();
  back.ready = true;
  assert.ok(back.frozen.size > 0 && back.rows.n < rows.length, "the old day is rolled up");
  const gone = traceOf([]);
  assert.deepEqual(foldersOf(await dataOf(gone, back, "requests", "period=all&mode=sessions&brief=1")), sessions);
  const pivot = await withLang("en", () => dataOf(gone, back, "analysis", "period=all&rows=folder"));
  assert.deepEqual(Object.fromEntries(pivot.rows.map((r) => [r.id, [r.name, r.stat.calls]])), {
    "work/app": ["work/app", 101],
    "work/lib": ["work/lib", 100],
    "": ["(no folder)", 101],
  });
  assert.equal(pivot.dims.folder, "Project folder");
  const zh = await withLang("zh", () => dataOf(gone, back, "analysis", "period=all&rows=folder"));
  assert.equal(zh.rows.find((r) => r.id === "").name, "（无项目目录）");
  assert.equal((await dataOf(gone, back, "usage", "period=all&folder=work%2Fapp")).kpi.calls, 101);
  assert.equal((await dataOf(gone, back, "usage", "period=all&folder=!work%2Fapp")).kpi.calls, 201);
  assert.deepEqual(
    filterOptions(back)
      .folder.map((o) => o.id)
      .sort(),
    ["work/app", "work/lib"],
  );
});

test("folders: a folder the trace names later reaches views built before it", async () => {
  const now = Date.now();
  const l = ledgerOf([req(now - 2 * HOUR, { session: "s1" }), req(now - HOUR, { session: "s2" })]);
  let routes = [];
  const ops = createOps({
    magpie: stubMagpie({ trace: async () => ({ routes }) }),
    ledger: l,
    source: "",
    aiModel: "",
    magpieBin: "",
    aiStore: new AiStore(20),
    configStore: null,
    onUrlChanged: null,
  });
  const view = async (query) => (await ops.table.view({ q: new URLSearchParams(query) })).body;
  const pivot = async () => (await view("view=analysis&period=7d&rows=folder")).data.rows.map((r) => r.id).sort();
  assert.deepEqual(await pivot(), [""]);

  routes = [{ session: "s1", folder: "a/b" }];
  await view("view=requests&period=7d&mode=sessions");
  assert.deepEqual(await pivot(), ["", "a/b"]);
  const version = l.version;
  await view("view=requests&period=7d&mode=sessions");
  assert.equal(l.version, version, "a folder already known changes nothing");
});

test("folders: a session whose routes name several folders takes the last, and the same trace read again changes nothing", () => {
  const l = ledgerOf([req(Date.now() - HOUR, { session: "s1" })]);
  const routes = [
    { session: "s1", folder: "work/app" },
    { session: "s1", folder: "work/lib" },
    { session: "s1", folder: "work/app" },
    { session: "s1", folder: "tools/cli" },
  ];
  l.noteFolders(routes);
  assert.equal(l.folders.get("s1"), "tools/cli");
  const version = l.version;
  l.noteFolders(routes);
  l.noteFolders(routes);
  assert.equal(l.version, version, "a trace read again moves no version, which every cached view and memo is keyed on");
  l.noteFolders([...routes, { session: "s1", folder: "work/app" }]);
  assert.equal(l.folders.get("s1"), "work/app");
  assert.equal(l.version, version + 1);
});

test("folders: a session's folder in the live trace the assistant reads is noted in the ledger", async () => {
  const l = ledgerOf([req(Date.now() - HOUR, { session: "s1" })]);
  const magpie = traceOf([{ session: "s1", folder: "work/app", done: true }]);
  const res = await executeReadTool("get_live_trace", {}, { magpie, ledger: l, bin: "" });
  assert.equal(res.error, undefined);
  assert.equal(l.folders.get("s1"), "work/app");
});
