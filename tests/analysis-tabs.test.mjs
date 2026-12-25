// The reader's own tabs over Analysis: how the service keeps them, and which tab a table on screen is.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { AnalysisTabStore } from "../src/server/analysisTabs.ts";
import { MAX_TABS } from "../src/shared/analysisTabs.ts";

const tmp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-tabs-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "settings", "analysis-tabs.json");
};

test("a tab keeps its table and filters, not the time range or the page's looks, and is there after a restart", (t) => {
  const file = tmp(t);
  const store = new AnalysisTabStore(file);
  assert.deepEqual(store.all(), { version: 0, list: [] });
  const q =
    "view=analysis&period=7d&lang=zh&token=x&rows=model&cols=day&metric=calls&sort=-total&agent=claude&vsFrom=1";
  const { version, list } = store.save({ id: "", name: "  My \n table ", q });
  assert.ok(version > 0);
  assert.equal(list[0].name, "My table");
  assert.deepEqual(list[0].params, { rows: "model", cols: "day", metric: "calls", sort: "-total", agent: "claude" });
  assert.deepEqual(new AnalysisTabStore(file).all(), store.all());
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test("a tab is renamed without its table, changed with one, deleted and put back; names are one of each", (t) => {
  const store = new AnalysisTabStore(tmp(t));
  const [a] = store.save({ id: "", name: "A", q: "rows=model" }).list;
  const [, b] = store.save({ id: "", name: "B", q: "rows=agent" }).list;
  assert.deepEqual(store.save({ id: a.id, name: "A2", q: "" }).list[0], { ...a, name: "A2" });
  assert.deepEqual(store.save({ id: a.id, name: "A2", q: "rows=folder&cols=none&metric=calls" }).list[0].params, {
    rows: "folder",
    cols: "none",
    metric: "calls",
  });
  assert.throws(() => store.save({ id: b.id, name: "A2", q: "" }), { status: 409 });
  assert.throws(() => store.save({ id: "", name: " ", q: "rows=model" }), { status: 400 });
  assert.throws(() => store.save({ id: "", name: "x".repeat(41), q: "rows=model" }), { status: 400 });
  const before = store.all().version;
  assert.deepEqual(store.remove(b.id).list.length, 1);
  assert.ok(store.all().version > before);
  assert.throws(() => store.save({ id: b.id, name: "B2", q: "" }), { status: 404 });
  assert.equal(store.save({ id: b.id, name: "B", q: "rows=agent" }).list[1].id, b.id);
  for (let i = 2; i < MAX_TABS; i++) store.save({ id: "", name: `T${i}`, q: "rows=model" });
  assert.throws(() => store.save({ id: "", name: "one more", q: "rows=model" }), { status: 409 });
});

test("a file that does not parse, or holds something else, leaves the readable tabs", (t) => {
  const file = tmp(t);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "{");
  assert.deepEqual(new AnalysisTabStore(file).all().list, []);
  const good = { id: "1", name: "Good", params: { rows: "model", view: "ai" } };
  fs.writeFileSync(file, JSON.stringify({ version: 5, list: [null, { id: 2 }, good] }));
  // What the tab leaves out is what the page shows without it, so a tab always names a whole table.
  assert.deepEqual(new AnalysisTabStore(file).all(), {
    version: 5,
    list: [{ ...good, params: { rows: "model", cols: "model", metric: "cost" } }],
  });
});

test("a tab that cannot be written is an error and does not show", (t) => {
  const file = tmp(t);
  fs.writeFileSync(path.dirname(file), "a file where the folder goes");
  const store = new AnalysisTabStore(file);
  assert.throws(() => store.save({ id: "", name: "A", q: "rows=model" }));
  assert.deepEqual(store.all().list, []);
});

const out = await esbuild.build({
  stdin: {
    contents: `export * from "./src/ui/analysisTabs.ts";`,
    resolveDir: fileURLToPath(new URL("..", import.meta.url)),
    loader: "ts",
  },
  bundle: true,
  format: "esm",
  platform: "neutral",
  write: false,
  logLevel: "silent",
});
const { opening, tabOf } = await import(
  `data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString("base64")}`
);
const own = (id, params) => ({ id, name: id, params });

test("a table is the tab that differs from it in the least; sorting it or filtering it further stays on the tab, changed", () => {
  const byDay = { rows: "model", cols: "day", metric: "cost" };
  const claude = own("claude", { ...byDay, agent: "claude", sort: "-total" });
  const is = (now) => {
    const { tab, changed } = tabOf(now, [claude]);
    return [tab?.id ?? null, changed];
  };
  assert.deepEqual(is(byDay), ["Each model by day", false]);
  assert.deepEqual(is({ ...byDay, agent: "claude", sort: "-total" }), ["claude", false]);
  assert.deepEqual(is({ ...byDay, agent: "claude", sort: "-total", provider: "x" }), ["claude", true]);
  assert.deepEqual(is({ ...byDay, sort: "name" }), ["Each model by day", true]);
  assert.deepEqual(is({ ...byDay, metric: "calls", agent: "claude" }), [null, true]);
});

test("opening a tab: its filters replace the reader's, one without leaves them, and those a tab brought go with it", () => {
  const plain = own("plain", { rows: "agent", cols: "none", metric: "calls" });
  const claude = own("claude", { rows: "model", cols: "day", metric: "cost", agent: "claude" });
  const filters = (x) => Object.fromEntries(Object.entries(x).filter(([k]) => k === "agent" || k === "model"));
  assert.deepEqual(filters(opening(claude, { model: "m" }, null)), { agent: "claude", model: null });
  assert.deepEqual(filters(opening(plain, { model: "m", agent: "codex" }, null)), {});
  assert.deepEqual(filters(opening(plain, { model: "m", agent: "claude" }, claude)), { agent: null });
  assert.deepEqual(filters(opening(plain, { agent: "codex" }, claude)), {}, "the reader has picked another since");
});
