// How far an open session has got (format=session-mark): the mark its panel asks for every few seconds changes with the
// agent's file and with the session's requests, and is told without running magpie.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createMagpieSessions } from "../src/server/sessions/magpie.ts";
import { createSessionReader } from "../src/server/sessions.ts";
import { HOUR, ledgerOf, req } from "./fixtures.mjs";
import { conversation, writeFakeMagpie } from "./session-fixture.ts";

function setUp(t, { showText = () => true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insights-live-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "transcript.jsonl");
  fs.writeFileSync(file, "one\n");
  const { bin, calls } = writeFakeMagpie(dir, { "claude:s1": { title: "Live", path: file, parts: conversation(2) } });
  const start = Date.now() - HOUR;
  const rows = (n) => Array.from({ length: n }, (_, k) => req(start + k * 60000, { agent: "claude", session: "s1" }));
  const state = { ledger: ledgerOf(rows(2)) };
  const magpie = { remote: false };
  const read = createSessionReader({
    magpie,
    ledger: () => state.ledger,
    showText,
    sessions: createMagpieSessions({ bin, magpie }),
    sources: { recordings: "", settingsFile: "" },
  });
  const mark = async (id = "s1") => {
    const { status, body } = await read.mark(new URLSearchParams({ id }));
    return status === 200 ? body.mark : status;
  };
  return { read, mark, calls, file, state, rows };
}

test("the mark changes as the agent writes its file and as requests arrive, and asking for it runs nothing", async (t) => {
  const { read, mark, calls, file, state, rows } = setUp(t);
  await read.local.list();
  const ran = calls().length;
  const first = await mark();
  assert.equal(await mark(), first);
  fs.appendFileSync(file, "two\n");
  const written = await mark();
  assert.notEqual(written, first);
  state.ledger = ledgerOf(rows(3));
  assert.notEqual(await mark(), written);
  assert.equal(calls().length, ran);
});

test("with conversations hidden the mark tells of the requests alone", async (t) => {
  const { read, mark, file, state, rows } = setUp(t, { showText: () => false });
  await read.local.list();
  const first = await mark();
  fs.appendFileSync(file, "two\n");
  assert.equal(await mark(), first);
  state.ledger = ledgerOf(rows(3));
  assert.notEqual(await mark(), first);
});

test("a session nobody knows has a mark that stays, and no session is a bad request", async (t) => {
  const { mark } = setUp(t);
  assert.equal(await mark("unknown"), await mark("unknown"));
  assert.equal(await mark(""), 400);
});
