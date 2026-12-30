// How far an open session has got (format=session-mark): the mark its panel asks for every few seconds changes with the
// agent's file and with the session's requests, and is told without running magpie.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createMagpieSessions } from "../src/server/sessions/magpie.ts";
import { createSessionReader } from "../src/server/sessions.ts";
import { sessionsAtWork } from "../src/server/views/requests.ts";
import { HOUR, ledgerOf, req } from "./fixtures.mjs";
import { conversation, recordLine, writeFakeMagpie, writeMagpieSettings } from "./session-fixture.ts";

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

test("what the user asked last comes in as the archive has it, a moment after the request was recorded", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insights-live-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const [recordings, archive, settingsFile] = ["recordings", "archive", "settings.json"].map((x) => path.join(dir, x));
  writeMagpieSettings(settingsFile, true);
  const start = Date.now() - 10 * 60_000;
  const ask = { role: "user", kind: "text", text: "Mend the net" };
  const says = (text) => [{ role: "assistant", kind: "text", text }];
  // The recorder cut the second question off, after an answer that had ended its turn.
  const input = [ask, { role: "tool", kind: "tool_result", text: "to", cut: 2 }];
  const sent = [
    { input: [ask], output: says("Mended") },
    { input, cut: true, output: says("Painted") },
  ];
  const rows = sent.map((_, k) => req(start + k * 60_000, { agent: "claude", session: "s", route_id: k + 1 }));
  for (const [k, x] of sent.entries()) {
    const time = start + k * 60_000;
    const file = path.join(recordings, new Date(time).toISOString().slice(0, 10), "s", "turns.jsonl");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, recordLine({ session: "s", time, ...x }));
  }
  const magpie = { remote: false };
  const ledger = ledgerOf(rows);
  const read = createSessionReader({
    magpie,
    ledger: () => ledger,
    showText: () => true,
    sessions: createMagpieSessions({ bin: "", magpie }),
    sources: { recordings, settingsFile, archive },
  });
  const page = async (q) => (await read(new URLSearchParams(`id=s&src=recording&${q}`))).body;
  const mark = async () => (await read.mark(new URLSearchParams("id=s"))).body.mark;
  const asked = ({ parts }) => parts.filter((p) => p.role === "user").map((p) => p.text);
  const [first, was] = [await page("end=1"), await mark()];
  assert.deepEqual(asked(first), ["Mend the net", ""]);

  const at = new Date(start + 60_000).toISOString();
  fs.mkdirSync(path.join(archive, at.slice(0, 10)), { recursive: true });
  const text = (role, words) => ({ role, content: [{ type: "text", text: words }] });
  const messages = [text("user", "Mend the net"), text("assistant", "Mended"), text("user", "Paint the boat")];
  fs.writeFileSync(
    path.join(archive, at.slice(0, 10), `${at.slice(11, 19).replaceAll(":", "")}-0001.json`),
    JSON.stringify({ call: { id: 1, route: 2 }, request: { body: JSON.stringify({ messages }) }, response: {} }),
  );
  assert.notEqual(await mark(), was, "so that the page reads on");
  const on = await page(`from=${first.answerAt}`);
  assert.ok(on.start <= 1, "from before the question");
  assert.equal(asked(on).at(-1), "Paint the boat");
});

test("sessions at work: what their replies under way have written, and how fast those lately ended came", () => {
  const now = Date.now();
  const iso = (ago) => new Date(now - ago).toISOString();
  const routes = [
    { session: "a", done: false, time: iso(9000), estTok: 600, liveMs: 4000 },
    { session: "a", done: false, time: iso(2000), estTok: 90, liveMs: 3 },
    { session: "b", done: false, time: iso(5000) },
    { session: "c", done: true, time: iso(5000), estTok: 5 },
  ];
  const ended = (ago, session, out, ms) => req(now - ago, { session, out, ms, ttft_ms: 1000 });
  const ledger = ledgerOf([
    ended(HOUR, "b", 9000, 2000),
    ended(60_000, "b", 300, 4000),
    ended(50_000, "sub", 500, 2000),
  ]);
  const launches = { topOf: (id) => (id === "sub" ? "b" : "") };
  assert.deepEqual(Object.fromEntries(sessionsAtWork({ routes }, launches, ledger, now)), {
    a: { ms: 9000, tokens: 690, perSecond: 150 },
    b: { ms: 5000, average: 200 },
  });
});
