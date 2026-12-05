// A tool's answer stays within what the model reads well: it is shrunk part by part, says what it left out, and the
// model's history never holds a result cut into broken JSON.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fitResult, jsonWithin, RESULT_CHARS } from "../src/server/tools/fit.ts";
import { executeReadTool, TOOL_REGISTRY } from "../src/server/tools/index.ts";
import { ANSWER_CHARS } from "../src/server/tools/sessionContent.ts";
import { ledgerOf, stubMagpie } from "./fixtures.mjs";

const size = (v) => JSON.stringify(v).length;

test("an answer within the limit comes back as it is", () => {
  const small = { a: [1, 2, 3], text: "x".repeat(500) };
  assert.equal(fitResult(small), small);
});

test("a long list keeps its first items and the answer names how many of how many it shows", () => {
  const accounts = Array.from({ length: 200 }, (_, i) => ({ name: `acct-${i}`, note: "n".repeat(80) }));
  const res = fitResult({ scope: "today", accounts });
  assert.ok(size(res) <= RESULT_CHARS, `fits: ${size(res)}`);
  assert.equal(res.scope, "today");
  assert.equal(res.accounts[0].name, "acct-0");
  const shown = res.accounts.length;
  assert.ok(shown > 50 && shown < 200, `kept as many as fit: ${shown}`);
  assert.deepEqual(res.cut.leftOut, [`accounts: first ${shown} of 200 items`]);
  assert.match(res.cut.note, /do not treat what is missing as absent/);
  assert.equal(accounts.length, 200, "the tool's own answer is not changed");
});

test("a tail field keeps its end: a log keeps its newest lines", () => {
  const lines = Array.from({ length: 400 }, (_, i) => `line ${i} "quoted" ${"x".repeat(30)}`).join("\n");
  const res = fitResult({ lineCount: 400, lines }, { tail: ["lines"] });
  assert.ok(size(res) <= RESULT_CHARS);
  assert.ok(res.lines.endsWith(`line 399 "quoted" ${"x".repeat(30)}`));
  assert.ok(res.lines.startsWith("line "), "cut at a line's start");
  assert.match(res.cut.leftOut[0], /^lines: last [\d,]+ of [\d,]+ characters$/);
});

test("a part inside a list item that was dropped is not named", () => {
  const rows = Array.from({ length: 60 }, (_, i) => ({ id: i, parts: Array.from({ length: 30 }, (_, j) => `p${j}`) }));
  const res = fitResult({ rows }, { max: 4000 });
  assert.ok(size(res) <= 4000);
  for (const line of res.cut.leftOut) {
    const m = line.match(/^rows\[(\d+)\]/);
    if (m) assert.ok(Number(m[1]) < res.rows.length, `${line} names a row still shown`);
  }
});

test("the history's cut keeps valid JSON with a note, whatever the result", () => {
  const big = { rows: Array.from({ length: 3000 }, (_, i) => ({ i, v: "y".repeat(20) })) };
  const text = jsonWithin(big, 5000);
  assert.ok(text.length <= 5000);
  assert.ok(JSON.parse(text).cut.leftOut[0].startsWith("rows: first "));

  // Nothing to shrink by parts: thousands of short fields, of which whole ones are left out.
  const flat = Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`k${i}`, `"v${i}"`]));
  const out = jsonWithin(flat, 5000);
  assert.ok(out.length <= 5000);
  const parsed = JSON.parse(out);
  assert.equal(parsed.cut.leftOut.length, 9);
  assert.match(parsed.cut.leftOut[8], /^\d+ more parts shortened$/);

  // Not an object at all: its start as text.
  const raw = JSON.parse(jsonWithin("x".repeat(30000), 5000));
  assert.equal(raw.truncated, true);
  assert.match(raw.note, /could not be shortened by parts/);

  assert.equal(jsonWithin({ ok: true }), '{"ok":true}');
});

test("many middling texts are cut below the usual floor, and leftOut stays short, so the answer keeps within the cap", () => {
  for (const n of [40, 60, 200]) {
    const value = Object.fromEntries(Array.from({ length: n }, (_, i) => [`field${i}`, `${i} ${"t".repeat(298)}`]));
    const res = fitResult(value);
    assert.ok(size(res) <= RESULT_CHARS, `${n} fields of 300 characters: ${size(res)}`);
    assert.ok(res.cut.leftOut.length <= 9, `leftOut is capped: ${res.cut.leftOut.length}`);
    assert.ok(size(res) > RESULT_CHARS * 0.8, `not cut far below the cap: ${size(res)}`);
  }
});

test("text full of escapes is cut by its JSON length, near the cap rather than far below it", () => {
  const res = fitResult({ text: '"\\\n'.repeat(20000) });
  assert.ok(size(res) <= RESULT_CHARS, `fits: ${size(res)}`);
  assert.ok(size(res) > RESULT_CHARS * 0.8, `near the cap: ${size(res)}`);
});

test("a list whose items cannot shrink loses whole items", () => {
  const item = Object.fromEntries(Array.from({ length: 1500 }, (_, i) => [`f${i}`, i]));
  const res = fitResult({ scope: "x", rows: [item] });
  assert.ok(size(res) <= RESULT_CHARS, `fits: ${size(res)}`);
  assert.equal(res.scope, "x");
  assert.deepEqual(res.rows, []);
  assert.deepEqual(res.cut.leftOut, ["rows: first 0 of 1 items"]);
});

test("a read tool's answer is shrunk before the model reads it: the log keeps its newest lines", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fit-log-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "magpie");
  // 200 lines of JSON log, about 21K characters once escaped in JSON.
  fs.writeFileSync(
    bin,
    `#!/bin/sh\ni=1\nwhile [ $i -le 200 ]; do echo "{\\"level\\":\\"info\\",\\"n\\":$i,\\"msg\\":\\"${"m".repeat(60)}\\"}"; i=$((i+1)); done\n`,
    { mode: 0o755 },
  );
  const res = await executeReadTool(
    "read_magpie_log",
    { lines: 200 },
    { magpie: stubMagpie(), ledger: ledgerOf([]), bin },
  );
  assert.ok(size(res) <= RESULT_CHARS, `fits: ${size(res)}`);
  assert.match(res.lines, /"n":200,/);
  assert.match(res.cut.leftOut[0], /^lines: last /);
});

test("read_session_content keeps the answers it budgets to ANSWER_CHARS by itself", () => {
  const spec = TOOL_REGISTRY.find((s) => s.name === "read_session_content");
  assert.ok(spec.fit.max >= ANSWER_CHARS + 2000, "room for the times written for the model");
  const answer = { entries: Array.from({ length: 18 }, (_, i) => ({ i, text: "x".repeat(1000) })) };
  assert.ok(size(answer) > RESULT_CHARS && size(answer) < ANSWER_CHARS);
  assert.equal(fitResult(answer, spec.fit), answer);
});
