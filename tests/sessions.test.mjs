// A session's conversation for the session panel (format=session): read through magpie's CLI, from magpie's
// recordings of the gateway's conversations, or shown as the ledger's request timeline, in that order; every text
// cut and masked, every answer within its size.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { AiStore } from "../src/server/ai/index.ts";
import { ConfigStore } from "../src/server/config.ts";
import { createOps } from "../src/server/ops.ts";
import { RecordingIndex } from "../src/server/recordings.ts";
import { createServer } from "../src/server/server.ts";
import { createMagpieSessions } from "../src/server/sessions/magpie.ts";
import { capPage, FULL_CHARS, MAX_ANSWER_BYTES, PART_CHARS } from "../src/server/sessions/parts.ts";
import { createSessionReader } from "../src/server/sessions.ts";
import { HOUR, ledgerOf, req, stubMagpie } from "./fixtures.mjs";
import { claudeSession, conversation, recordLine, writeFakeMagpie, writeMagpieSettings } from "./session-fixture.ts";

const KEY = "sk-live0123456789abcdef";

function tempDir(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `insights-${name}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Ledger rows of one session, a minute apart, ending an hour ago. */
function sessionRows(session, n, o = {}) {
  const start = Date.now() - HOUR - n * 60000;
  return Array.from({ length: n }, (_, k) =>
    req(start + k * 60000, { agent: "claude", session, model: "m1", req: "claude/m1", cost: 0.25, ...o }),
  );
}

function reader({ ledger, bin = "", recordings = "", settingsFile = "", remote = false, showText = () => true }) {
  const magpie = { remote };
  const read = createSessionReader({
    magpie,
    ledger: () => ledger,
    showText,
    sessions: createMagpieSessions({ bin, magpie }),
    sources: { recordings, settingsFile },
  });
  return async (query) => {
    const r = await read(new URLSearchParams(query));
    return { status: r.status, ...r.body };
  };
}

const ats = (page) => [...new Set(page.parts.map((p) => p.at))];

test("sessions: the CLI's transcript is read page by page, forward, backward and from a found place", async (t) => {
  const dir = tempDir(t, "cli");
  const parts = conversation(60, { answerChars: 1200 });
  parts[7] = { role: "tool", kind: "tool_result", text: `${"x".repeat(9000)} ${KEY} tail` };
  parts[1] = { role: "assistant", kind: "thinking", text: "Thinking about the walrus and the lynx." };
  parts[2] = { role: "assistant", kind: "text", text: "The walrus is in the answer." };
  parts[12] = { role: "user", kind: "text", text: `Please deploy the zebra build with ${KEY}` };
  parts[20] = { role: "user", kind: "text", text: "An ocelot here" };
  parts[40] = { role: "user", kind: "text", text: "and an OCELOT there" };
  parts[30] = { role: "assistant", kind: "text", text: `${"A long answer. ".repeat(600)}The heron sleeps.` };
  parts[50] = { role: "user", kind: "text", text: "Use token=Zq81LmX0pQ7rVb2 for the build" };
  const sessions = { "claude:s1": { title: `Fix ${KEY}`, cwd: "/work/app", parts } };
  const { bin, calls } = writeFakeMagpie(dir, sessions);
  const read = reader({ ledger: ledgerOf(sessionRows("s1", 5)), bin });

  const first = await read("id=s1");
  assert.equal(first.status, 200);
  assert.equal(first.source, "cli");
  assert.equal(first.canFind, true);
  assert.equal(first.start, 0);
  assert.equal(first.parts[0].at, 0);
  assert.equal(first.next, first.parts.length, "the next page starts after the last part");
  assert.ok(first.next < parts.length, "a page holds part of the conversation");
  assert.deepEqual(first.head.models, ["m1"]);
  assert.equal(first.head.calls, 5);
  assert.deepEqual([first.head.folder, first.head.cwd], ["work/app", "/work/app"]);
  assert.equal(first.head.title, "Fix sk-***");
  assert.deepEqual(calls()[0], ["sessions", "show", "claude:s1", "--json"]);

  // A part the CLI cut loads whole, and every text is masked.
  const long = first.parts.find((p) => p.at === 7);
  assert.equal(long.text.length, PART_CHARS);
  assert.ok(long.cut > 0 && long.ref === "7");
  const whole = await read("id=s1&src=cli&part=7");
  assert.equal(whole.parts.length, 1);
  assert.ok(whole.parts[0].text.endsWith("sk-*** tail"));
  assert.ok(!JSON.stringify(first).includes(KEY));
  assert.ok(!JSON.stringify(whole).includes(KEY));

  const more = await read(`id=s1&src=cli&from=${first.next}`);
  assert.equal(more.start, first.next);
  assert.deepEqual(
    ats(more),
    Array.from({ length: more.parts.length }, (_, k) => first.next + k),
  );

  const back = await read("id=s1&src=cli&before=60");
  assert.equal(back.next, 60);
  assert.equal(back.parts[back.parts.length - 1].at, 59, "a page before a place ends right before it");
  assert.equal(back.start, back.parts[0].at);

  // A found page starts a few parts before the first message with every word.
  const found = await read("id=s1&src=cli&find=zebra");
  assert.deepEqual([found.found, found.start, found.hit], [true, 9, 12]);
  assert.ok(!JSON.stringify(found).includes(KEY));
  const near = await read("id=s1&src=cli&find=WALRUS");
  assert.deepEqual([near.found, near.start, near.hit], [true, 0, 2], "found on the first page, past its first part");
  assert.equal((await read("id=s1&src=cli&find=build%20zebra")).hit, 12, "the words in any order");
  assert.equal((await read("id=s1&src=cli&find=%22build%20zebra%22")).found, false, "words in quotes side by side");
  assert.equal((await read("id=s1&src=cli&find=%22zebra%20build%22")).hit, 12);
  assert.equal((await read("id=s1&src=cli&find=ocelot")).hit, 20);
  // Words no message has are found in a tool call, its result or thinking, and a message before those.
  assert.equal((await read("id=s1&src=cli&find=lynx")).hit, 1);
  assert.equal((await read("id=s1&src=cli&find=step-50/a")).hit, 254);
  // A long part comes cut around the words, and a key cut there is not shown.
  const cut = await read("id=s1&src=cli&find=heron%20sleeps");
  assert.deepEqual([cut.found, cut.start, cut.hit], [true, 27, 30]);
  const marked = cut.parts.find((p) => p.at === 30);
  assert.ok(marked.cut > 0 && marked.ref === "30" && marked.text.includes("The heron sleeps."));
  // Words that masking changed: the page's first part.
  const masked = await read("id=s1&src=cli&find=Zq81LmX0pQ7rVb2");
  assert.deepEqual([masked.found, masked.start, masked.hit], [true, 47, 47]);
  const missing = await read("id=s1&src=cli&find=nowhere-to-be-found");
  assert.deepEqual([missing.found, missing.start, missing.hit], [false, 0, undefined]);

  // An older magpie finds a phrase in messages alone, gives the first page for one it does not find, and cuts a long
  // message at its start.
  const older = reader({
    ledger: ledgerOf(sessionRows("s1", 5)),
    bin: writeFakeMagpie(dir, sessions, [], { older: true }).bin,
  });
  assert.equal((await older("id=s1&src=cli&find=step-50/a")).found, false);
  const later = await older("id=s1&src=cli&find=ocelot");
  assert.deepEqual([later.found, later.start, later.hit], [true, 38, 40], "the first place on the page that was found");
  const past = await older("id=s1&src=cli&find=heron%20sleeps");
  assert.deepEqual([past.found, past.start, past.hit], [true, 28, 30]);
  assert.ok(!past.parts.find((p) => p.at === 30).text.includes("heron"));

  assert.equal((await read("id=s1&find=-rf")).status, 400, "find words are never read as an option");
});

test("sessions: with `end` a conversation opens at its last part, however well the count of its parts is known", async (t) => {
  const start = Date.now() - 3 * HOUR;
  const question = (k) => ({
    time: start + k * 60_000,
    text: `Ask ${k}`,
    tools: [["Bash", `ls ${k}`]],
    answer: `Told ${k}`,
  });
  const { parts, file } = claudeSession(Array.from({ length: 300 }, (_, k) => question(k)));
  const dir = tempDir(t, "last");
  const opened = async (n, ref, path) => {
    const { bin, calls } = writeFakeMagpie(
      fs.mkdtempSync(`${dir}/m`),
      { [ref]: { path, parts: parts.slice(0, n) } },
      [],
    );
    const read = reader({ ledger: ledgerOf([]), bin });
    const page = await read(`id=${ref.split(":")[1]}&end=1`);
    return { page, runs: calls().filter((x) => x[1] === "show").length, read };
  };
  const kept = path.join(dir, "s.jsonl");
  fs.writeFileSync(kept, file);
  // As many parts as the agent's file has, fewer, and of an agent whose files are not known.
  for (const [n, ref, most] of [
    [parts.length, "claude:s1", 2],
    [parts.length - 400, "claude:s2", 12],
    [parts.length, "pi:s3", 12],
    [3, "pi:s4", 1],
  ]) {
    const { page, runs, read } = await opened(n, ref, kept);
    assert.deepEqual([page.next, page.parts.at(-1).at, page.start], [null, n - 1, page.parts[0].at], ref);
    assert.deepEqual(
      ats(page),
      Array.from({ length: n - page.start }, (_, k) => page.start + k),
      `${ref}: no part is left out`,
    );
    assert.ok(n < 60 || ats(page).length >= 60, `${ref}: more than the last few`);
    assert.ok(runs <= most, `${ref}: ${runs} runs of magpie`);
    if (!page.start) continue;
    const back = await read(`id=${ref.split(":")[1]}&src=cli&before=${page.start}`);
    assert.equal(back.parts.at(-1).at, page.start - 1);
  }
  // A place named goes before the end.
  const { read } = await opened(parts.length, "claude:s1", kept);
  assert.equal((await read("id=s1&end=1&question=2")).question, 2);
  assert.equal((await read("id=s1&end=1&from=0")).start, 0);
  assert.equal((await read(`id=s1&end=1&time=${new Date(start + 5 * 60_000 + 10).toISOString()}`)).question, 5);
});

test("sessions: recordings are read from the session's day folders, filtered by session, joined to its requests and masked", async (t) => {
  const dir = tempDir(t, "rec");
  const recordings = path.join(dir, "gateway-conversations");
  const settingsFile = path.join(dir, "settings.json");
  writeMagpieSettings(settingsFile, true);
  const rows = sessionRows("r1", 4, { cost: 0.5 });
  const ledger = ledgerOf(rows);
  const day = new Date(rows[0].t).toISOString().slice(0, 10);
  const system = { role: "system", kind: "context", name: "Tools", text: "tool definitions" };
  const lines = rows.map((r, k) =>
    recordLine({
      session: "r1",
      time: Date.parse(r.t) - 2,
      input: [system, { role: "user", kind: "text", text: `Question ${k} ${KEY}` }],
      output: [{ role: "assistant", kind: "text", text: `Answer ${k}` }],
    }),
  );
  const other = (k) => recordLine({ session: "other", time: Date.parse(rows[0].t) + k, output: [] });
  fs.mkdirSync(path.join(recordings, day, "a"), { recursive: true });
  fs.mkdirSync(path.join(recordings, day, "b"), { recursive: true });
  fs.writeFileSync(
    path.join(recordings, day, "a", "turns.jsonl"),
    [lines[0], other(1), "{ not json\n", lines[1], other(2)].join(""),
  );
  fs.writeFileSync(path.join(recordings, day, "b", "turns.jsonl"), [lines[2], lines[3]].join(""));
  // A day the session has no request on is not read.
  fs.mkdirSync(path.join(recordings, "2001-01-01", "c"), { recursive: true });
  fs.writeFileSync(path.join(recordings, "2001-01-01", "c", "turns.jsonl"), lines[0]);

  const read = reader({ ledger, recordings, settingsFile });
  const page = await read("id=r1");
  assert.equal(page.source, "recording");
  assert.equal(page.total, 4);
  assert.deepEqual(ats(page), [0, 1, 2, 3]);
  assert.deepEqual(
    page.parts.filter((p) => p.kind === "text").map((p) => p.text),
    [
      "Question 0 sk-***",
      "Answer 0",
      "Question 1 sk-***",
      "Answer 1",
      "Question 2 sk-***",
      "Answer 2",
      "Question 3 sk-***",
      "Answer 3",
    ],
  );
  assert.equal(
    page.parts.filter((p) => p.kind === "context").length,
    1,
    "a context sent again unchanged is shown once",
  );
  assert.deepEqual(
    page.turns.map((x) => [x.at, x.cost]),
    [
      [0, 0.5],
      [1, 0.5],
      [2, 0.5],
      [3, 0.5],
    ],
  );
  assert.deepEqual(
    page.parts.map((p) => p.turn),
    page.parts.map((p) => p.at),
    "each recorded request is joined to its ledger row",
  );
  assert.equal(page.parts.find((p) => p.role === "assistant").model, "claude/m1");
  assert.ok(!JSON.stringify(page).includes(KEY));

  const before = await read("id=r1&src=recording&before=3");
  assert.deepEqual(ats(before), [0, 1, 2]);
  assert.equal(before.next, 3);
  assert.equal((await read("id=r1&src=recording&from=3")).parts.filter((p) => p.kind === "context").length, 0);
});

test("sessions: the recordings index reads each file a chunk at a time, once, and reads on as a file grows", async (t) => {
  const dir = tempDir(t, "index");
  const day = "2026-12-01";
  const time = Date.parse(`${day}T10:00:00Z`);
  const file = path.join(dir, day, "f", "turns.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Over 3 MiB of another session's lines, with the session's own among them.
  const filler = recordLine({
    session: "other",
    time,
    output: [{ role: "assistant", kind: "text", text: "y".repeat(20000) }],
  });
  const mine = (k) =>
    recordLine({ session: "s", time: time + k, output: [{ role: "assistant", kind: "text", text: `a${k}` }] });
  const body = [];
  for (let k = 0; k < 170; k++) body.push(k % 50 === 0 ? mine(k) : filler);
  fs.writeFileSync(file, body.join(""));
  const size = fs.statSync(file).size;
  assert.ok(size > 3 * 2 ** 20);

  const reads = [];
  const open = fs.promises.open;
  fs.promises.open = async (...args) => {
    const fh = await open(...args);
    const read = fh.read.bind(fh);
    fh.read = (buf, off, len, pos) => {
      reads.push(len);
      return read(buf, off, len, pos);
    };
    return fh;
  };
  const readFile = fs.promises.readFile;
  fs.promises.readFile = () => assert.fail("no file is read whole");
  t.after(() => {
    fs.promises.open = open;
    fs.promises.readFile = readFile;
  });

  const index = new RecordingIndex(dir);
  const found = await index.linesOf("s", [time]);
  assert.deepEqual(
    found.map((x) => x.time - time),
    [0, 50, 100, 150],
  );
  assert.equal(index.bytesRead, size, "each byte is read once");
  assert.ok(Math.max(...reads) <= 2 ** 20, `reads of at most 1 MiB, not ${Math.max(...reads)}`);
  assert.equal(index.size, 170);

  await index.linesOf("s", [time]);
  assert.equal(index.bytesRead, size, "an unchanged file is not read again");

  // A line being written is left until it ends; the file read on from the last whole line.
  const extra = mine(999);
  fs.appendFileSync(file, extra.slice(0, 30));
  assert.equal((await index.linesOf("s", [time])).length, 4);
  fs.appendFileSync(file, extra.slice(30));
  assert.equal((await index.linesOf("s", [time])).length, 5);
  assert.ok(index.bytesRead < size + 3 * extra.length, "a grown file is read on, not again");

  // A file written anew is read again.
  fs.writeFileSync(file, mine(1) + filler);
  assert.deepEqual(
    (await index.linesOf("s", [time])).map((x) => x.time - time),
    [1],
  );
  assert.equal(index.size, 2);

  // The index holds a bounded number of lines: the files used longest ago are dropped first.
  const small = new RecordingIndex(dir, 3);
  const second = path.join(dir, day, "g", "turns.jsonl");
  fs.mkdirSync(path.dirname(second), { recursive: true });
  fs.writeFileSync(second, mine(2) + mine(3) + mine(4));
  await small.linesOf("s", [time]);
  assert.ok(small.size <= 3, `${small.size} lines held`);
});

test("sessions: a line whose session is not at its start is read whole, and a broken line is skipped", async (t) => {
  const dir = tempDir(t, "order");
  const day = "2026-12-02";
  const time = Date.parse(`${day}T09:00:00Z`);
  const file = path.join(dir, day, "f", "turns.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const late = `${JSON.stringify({ input: [{ role: "user", kind: "text", text: "z".repeat(6000) }], session: "s", time: new Date(time).toISOString() })}\n`;
  fs.writeFileSync(file, `${late}{"session":"s","time":"${new Date(time + 5).toISOString()}","inp\n[1,2]\n`);
  const lines = await new RecordingIndex(dir).linesOf("s", [time]);
  assert.equal(lines.length, 2, "the cut line still names its session at its start");

  const settingsFile = path.join(dir, "settings.json");
  writeMagpieSettings(settingsFile, true);
  const ledger = ledgerOf([req(time, { agent: "claude", session: "s" })]);
  const page = await reader({ ledger, recordings: dir, settingsFile })("id=s");
  assert.equal(page.source, "recording");
  assert.equal(page.total, 2);
  assert.deepEqual(ats(page), [0], "the broken line has no parts");
});

test("sessions: sources are tried in order, and the timeline says why it has no text", async (t) => {
  const dir = tempDir(t, "order");
  const { bin } = writeFakeMagpie(path.join(dir, "cli"), { "claude:in-cli": { parts: conversation(2) } });
  const recordings = path.join(dir, "rec");
  const settingsFile = path.join(dir, "settings.json");
  const rows = [
    ...sessionRows("in-cli", 2),
    ...sessionRows("in-rec", 2),
    ...sessionRows("nowhere", 3),
    ...sessionRows("sub", 2, { subagent: "agent-a1" }),
    ...sessionRows("pi-session", 2, { agent: "pi" }),
  ];
  const ledger = ledgerOf(rows);
  const recTime = Date.parse(rows.find((r) => r.session === "in-rec").t);
  const recFile = path.join(recordings, new Date(recTime).toISOString().slice(0, 10), "x", "turns.jsonl");
  fs.mkdirSync(path.dirname(recFile), { recursive: true });
  fs.writeFileSync(
    recFile,
    recordLine({ session: "in-rec", time: recTime, output: [{ role: "assistant", kind: "text", text: "hi" }] }),
  );
  const read = reader({ ledger, bin, recordings, settingsFile });

  writeMagpieSettings(settingsFile, false);
  assert.equal((await read("id=in-cli")).source, "cli");
  const off = await read("id=in-rec");
  assert.deepEqual([off.source, off.why], ["timeline", "unkept"], "recordings are read only while magpie records");
  writeMagpieSettings(settingsFile, true);
  assert.equal((await read("id=in-rec")).source, "recording");

  const none = await read("id=nowhere");
  assert.deepEqual([none.source, none.why, none.total, none.canFind], ["timeline", "none", 3, false]);
  assert.equal((await read("id=sub")).why, "subagent");
  assert.equal((await read("id=pi-session")).why, "denied");

  const remote = reader({ ledger, bin, recordings, settingsFile, remote: true });
  const far = await remote("id=in-cli");
  assert.deepEqual([far.source, far.why], ["timeline", "remote"]);

  const unknown = await read("id=never-seen");
  assert.equal(unknown.status, 404);
  assert.equal(unknown.code, "no_session");
  for (const bad of ["-1", "1e21", "1.5", "0x10", " 3", "9007199254740993"])
    assert.equal((await read(`id=in-cli&from=${encodeURIComponent(bad)}`)).status, 400, `from=${bad}`);
  assert.equal((await read("id=in-cli&before=1e3")).status, 400);
  assert.equal((await read("id=in-cli&from=1")).status, 200);
});

test("sessions: the timeline lists every request with what the ledger has, page by page, and masks its errors", async () => {
  const rows = sessionRows("tl", 130, {
    req: "group/m1",
    model: "m1-served",
    up_bytes: 4000,
    up_parts: { system: 900, tools: 1200 },
  });
  rows[3] = { ...rows[3], status: 500, err: `upstream rejected ${KEY}`, stop: "error" };
  const read = reader({ ledger: ledgerOf(rows) });
  const page = await read("id=tl");
  assert.deepEqual([page.source, page.why, page.start, page.next, page.total], ["timeline", "unread", 0, 100, 130]);
  const x = page.turns[3];
  assert.equal(x.kind, "error");
  assert.equal(x.error, "upstream rejected sk-***");
  assert.deepEqual([x.requested, x.model, x.upBytes, x.upSys, x.upTools], ["group/m1", "m1-served", 4000, 900, 1200]);
  assert.ok(x.ttft > 0 && x.ms > 0 && x.account);
  const rest = await read("id=tl&src=timeline&from=100");
  assert.deepEqual([rest.start, rest.next, rest.turns.length, rest.turns[0].at], [100, null, 30, 100]);
  const earlier = await read("id=tl&src=timeline&before=100");
  assert.deepEqual([earlier.start, earlier.next, earlier.turns.length], [0, 100, 100]);
  const newest = await read("id=tl&end=1");
  assert.deepEqual([newest.start, newest.next, newest.hit, newest.turns.at(-1).at], [30, null, undefined, 129]);
  const at = await read(`id=tl&end=1&time=${encodeURIComponent(rows[70].t)}`);
  assert.deepEqual([at.start, at.hit], [70, 70]);
});

test("sessions: an answer stays within its size, leaving out whole places from its far end, and parts of a single one", () => {
  const big = (at, k = 0) => ({ at, ref: `${at}.${k}`, role: "user", kind: "text", text: "汉".repeat(PART_CHARS) });
  const page = {
    id: "s",
    source: "cli",
    head: {
      agent: "",
      folder: "",
      title: "",
      models: [],
      cost: 0,
      calls: 1,
      errors: 0,
      first: "",
      last: "",
      durationMs: 0,
    },
    parts: Array.from({ length: 40 }, (_, k) => big(k)),
    turns: [],
    start: 0,
    next: 40,
    canFind: true,
  };
  const ahead = capPage(page, true);
  assert.ok(Buffer.byteLength(JSON.stringify(ahead)) <= MAX_ANSWER_BYTES);
  assert.equal(ahead.next, ahead.parts.length);
  assert.equal(ahead.start, 0);
  const behind = capPage(page, false);
  assert.ok(Buffer.byteLength(JSON.stringify(behind)) <= MAX_ANSWER_BYTES);
  assert.equal(behind.next, 40);
  assert.equal(behind.start, behind.parts[0].at);
  assert.equal(behind.parts[behind.parts.length - 1].at, 39);

  // One recorded request of many parts keeps the first ones whole and the rest behind one part that loads them.
  for (const n of [40, 300, 800]) {
    const parts = Array.from({ length: n }, (_, k) => ({ ...big(0, k), turn: 0 }));
    const one = capPage({ ...page, source: "recording", parts, next: 1 }, true);
    assert.ok(Buffer.byteLength(JSON.stringify(one)) <= MAX_ANSWER_BYTES, `${n} parts`);
    const kept = one.parts.length - 1;
    assert.ok(kept >= 6, `${kept} parts kept whole of ${n}`);
    assert.ok(one.parts.slice(0, kept).every((p) => !p.cut));
    assert.deepEqual(one.parts[kept], {
      at: 0,
      role: "user",
      kind: "more",
      text: "",
      hidden: n - kept,
      ref: `0.${kept}-`,
      turn: 0,
    });
    assert.equal(one.next, 1);
  }
});

test("sessions: pages of the CLI in wide characters and a part loaded whole stay within the answer size, no part left out between them", async (t) => {
  const dir = tempDir(t, "size");
  const parts = Array.from({ length: 30 }, (_, k) => ({
    role: "user",
    kind: "text",
    text: `${k}${"汉".repeat(7990)}`,
  }));
  parts.push({ role: "tool", kind: "tool_result", text: "\u0001".repeat(200_000) });
  const { bin } = writeFakeMagpie(dir, { "claude:w": { parts } });
  const read = reader({ ledger: ledgerOf(sessionRows("w", 1)), bin });
  const first = await read("id=w");
  assert.ok(Buffer.byteLength(JSON.stringify(first)) <= MAX_ANSWER_BYTES);
  assert.equal(first.next, first.parts[first.parts.length - 1].at + 1, "the next page starts after the last part sent");
  assert.ok(first.parts.length >= 16, `a page holds what one read of magpie's does, not ${first.parts.length} parts`);
  // One read of magpie's from further back ends before the place.
  const back = await read("id=w&src=cli&before=30");
  assert.ok(Buffer.byteLength(JSON.stringify(back)) <= MAX_ANSWER_BYTES);
  assert.deepEqual([back.next, back.parts.length > first.parts.length], [30, true]);
  assert.deepEqual(
    ats(back),
    Array.from({ length: 30 - back.start }, (_, k) => back.start + k),
  );
  const whole = await read("id=w&src=cli&part=30");
  assert.ok(Buffer.byteLength(JSON.stringify(whole)) <= MAX_ANSWER_BYTES);
  assert.ok(whole.parts[0].text.length <= FULL_CHARS && whole.parts[0].cut > 0);
});

test("sessions: with conversation content turned off in the settings, a session shows only its timeline", async (t) => {
  const dir = tempDir(t, "off");
  const { bin, calls } = writeFakeMagpie(dir, { "claude:s1": { parts: conversation(2) } });
  const configStore = new ConfigStore({ file: path.join(dir, "config.json"), defaults: {} });
  const ops = createOps({
    magpie: stubMagpie({ remote: false }),
    ledger: ledgerOf(sessionRows("s1", 2)),
    source: "",
    aiModel: "",
    magpieBin: "",
    aiStore: new AiStore(20),
    configStore,
    onUrlChanged: null,
    sessions: { bin, recordings: path.join(dir, "none"), settingsFile: path.join(dir, "none.json") },
  });
  const session = (q) => ops.table.session({ q: new URLSearchParams(q) });
  assert.equal(configStore.publicView().showConversation, true, "on by default");
  assert.equal((await session("id=s1")).body.source, "cli");

  configStore.save({ showConversation: false });
  assert.equal(configStore.publicView().showConversation, false);
  assert.equal(new ConfigStore({ file: path.join(dir, "config.json"), defaults: {} }).effective().conversation, "off");
  const before = calls().length;
  const off = (await session("id=s1")).body;
  assert.deepEqual([off.source, off.why, off.parts.length, off.turns.length], ["timeline", "off", 0, 2]);
  assert.equal((await session("id=s1&src=cli&part=0")).status, 400);
  assert.equal(calls().length, before, "the CLI is not asked");

  // magpie's plugin option turns it off too.
  assert.equal(new ConfigStore({ file: "", defaults: { conversation: "off" } }).publicView().showConversation, false);
});

test("sessions: the service answers format=session only with the page's token", async (t) => {
  const dir = tempDir(t, "http");
  const { bin } = writeFakeMagpie(dir, { "claude:s1": { parts: conversation(1) } });
  const server = createServer({
    magpie: stubMagpie({ remote: false }),
    ledger: ledgerOf(sessionRows("s1", 1)),
    port: 0,
    source: "",
    magpieBin: "",
    apiToken: "t".repeat(32),
    sessions: { bin, recordings: "", settingsFile: "" },
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  const { port } = server.address();
  // A service on port 0 takes requests addressed to that port only.
  const get = (q) =>
    new Promise((resolve, reject) => {
      const headers = { host: "127.0.0.1:0" };
      http
        .get({ host: "127.0.0.1", port, path: `/?${q}`, headers }, (res) => {
          let body = "";
          res.on("data", (c) => {
            body += c;
          });
          res.on("end", () => resolve({ status: res.statusCode, body }));
        })
        .on("error", reject);
    });
  const ok = await get(`format=session&id=s1&token=${"t".repeat(32)}`);
  assert.equal(ok.status, 200);
  assert.equal(JSON.parse(ok.body).source, "cli");
  assert.equal((await get("format=session&id=s1&token=wrong")).status, 403);
});

/** Writes recorded lines, each into the folder of its UTC day, as magpie does. */
function writeRecordings(recordings, lines) {
  for (const { time, line } of lines) {
    const file = path.join(recordings, new Date(time).toISOString().slice(0, 10), "x", "turns.jsonl");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, line);
  }
}

function recordingSetup(t, name) {
  const dir = tempDir(t, name);
  const recordings = path.join(dir, "rec");
  const settingsFile = path.join(dir, "settings.json");
  writeMagpieSettings(settingsFile, true);
  return { recordings, settingsFile };
}

test("sessions: the recordings index reads a file once, however many read it at the same time", async (t) => {
  const dir = tempDir(t, "race");
  const day = "2026-12-03";
  const time = Date.parse(`${day}T08:00:00Z`);
  const file = path.join(dir, day, "f", "turns.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const line = (k) =>
    recordLine({ session: "s", time: time + k, output: [{ role: "assistant", kind: "text", text: `a${k}` }] });
  fs.writeFileSync(file, Array.from({ length: 120 }, (_, k) => line(k)).join(""));
  const index = new RecordingIndex(dir);
  const together = () => Promise.all(Array.from({ length: 4 }, () => index.linesOf("s", [time])));

  for (const found of await together()) assert.equal(found.length, 120);
  assert.equal(index.size, 120);
  assert.equal(index.bytesRead, fs.statSync(file).size, "read once");

  const known = new Set((await index.linesOf("s", [time])).map((x) => x.start));
  fs.appendFileSync(file, line(120));
  for (const found of await together()) {
    const starts = found.map((x) => x.start);
    assert.equal(new Set(starts).size, 121);
    assert.equal(starts.filter((x) => !known.has(x)).length, 1, "one new line");
  }
  assert.equal(index.size, 121);
});

test("sessions: each recorded request keeps its own ledger row wherever a page breaks", async (t) => {
  const { recordings, settingsFile } = recordingSetup(t, "join");
  // Nine records of 8,000 characters, a minute apart but for records 6 and 7, 100 ms apart, so that the window of
  // record 6 holds the rows of both; each request's ledger row is written 2 ms after its record.
  const base = Date.now() - HOUR - 20 * 60000;
  const times = [0, 1, 2, 3, 4, 5, 6].map((k) => base + k * 60000);
  times.push(times[6] + 100, times[6] + 120000);
  const rows = times.map((x, k) => req(x + 2, { agent: "claude", session: "j", req: "claude/m1", cost: k + 1 }));
  writeRecordings(
    recordings,
    times.map((time, k) => ({
      time,
      line: recordLine({
        session: "j",
        time,
        output: [{ role: "assistant", kind: "text", text: `${k}${"r".repeat(7999)}` }],
      }),
    })),
  );
  const read = reader({ ledger: ledgerOf(rows), recordings, settingsFile });
  const joins = (page) =>
    Object.fromEntries(page.parts.map((p) => [p.at, page.turns.find((x) => x.at === p.turn)?.cost]));

  const first = await read("id=j");
  assert.equal(first.next, 7, "page 1 ends after record 6");
  const second = await read("id=j&src=recording&from=7");
  const back = await read("id=j&src=recording&before=9");
  assert.equal(back.start, 2, "a page read backward breaks elsewhere");
  const want = Object.fromEntries(times.map((_, k) => [k, k + 1]));
  assert.deepEqual({ ...joins(first), ...joins(second) }, want);
  assert.deepEqual({ ...joins(first), ...joins(back) }, want);
});

test("sessions: a recorded session shows its main agent's conversation, each subagent behind one mark where it began", async (t) => {
  const { recordings, settingsFile } = recordingSetup(t, "agents");
  const base = Date.now() - HOUR - 10 * 60000;
  const sub = "agent-a1b2c3";
  // The main agent asks a subagent, goes on while it works, and reads its answer; their requests interleave.
  const plan = [
    [
      "main",
      0,
      [{ role: "user", kind: "text", text: "main question" }],
      [{ role: "assistant", kind: "text", text: "main 0" }],
    ],
    ["main", 10, [], [{ role: "assistant", kind: "tool_use", name: "Task", text: '{"prompt":"look"}' }]],
    [
      "sub",
      11,
      [{ role: "user", kind: "text", text: "sub task" }],
      [{ role: "assistant", kind: "tool_use", name: "Read", text: '{"file_path":"a"}' }],
    ],
    ["main", 12, [], [{ role: "assistant", kind: "text", text: "main 2" }]],
    [
      "sub",
      13,
      [{ role: "tool", kind: "tool_result", text: "sub read result" }],
      [{ role: "assistant", kind: "text", text: "sub answer" }],
    ],
    [
      "main",
      20,
      [{ role: "tool", kind: "tool_result", text: "main task result" }],
      [{ role: "assistant", kind: "text", text: "main 3" }],
    ],
  ];
  const rows = plan.map(([who, s], k) =>
    req(base + s * 1000 + 2, {
      agent: "claude",
      session: "ag",
      req: who === "main" ? "claude/m1" : "claude/m-small",
      model: who === "main" ? "m1" : "m-small",
      cost: k + 1,
      ...(who === "sub" ? { subagent: sub } : {}),
    }),
  );
  writeRecordings(
    recordings,
    plan.map(([who, s, input, output]) => ({
      time: base + s * 1000,
      line: recordLine({
        session: "ag",
        time: base + s * 1000,
        model: who === "main" ? "claude/m1" : "claude/m-small",
        input,
        output,
      }),
    })),
  );
  const read = reader({ ledger: ledgerOf(rows), recordings, settingsFile });

  const main = await read("id=ag");
  assert.equal(main.source, "recording");
  assert.equal(main.agent, undefined);
  assert.equal(main.total, 4, "the main agent's requests");
  const texts = main.parts.map((p) => (p.kind === "subagent" ? `[${p.sub.id}]` : p.text));
  assert.deepEqual(texts, [
    "main question",
    "main 0",
    '{"prompt":"look"}',
    `[${sub}]`,
    "main 2",
    "main task result",
    "main 3",
  ]);
  const mark = main.parts.find((p) => p.kind === "subagent");
  assert.deepEqual([mark.at, mark.sub.requests, mark.sub.cost, mark.sub.models], [1, 2, 3 + 5, ["m-small"]]);
  assert.deepEqual(
    main.turns.map((x) => x.cost),
    [1, 2, 4, 6],
  );

  const own = await read(`id=ag&src=recording&agent=${sub}`);
  assert.equal(own.agent, sub);
  assert.equal(own.total, 2);
  assert.deepEqual(
    own.parts.map((p) => p.text),
    ["sub task", '{"file_path":"a"}', "sub read result", "sub answer"],
  );
  assert.ok(own.parts.every((p) => p.kind !== "subagent"));
  assert.deepEqual(
    own.turns.map((x) => [x.cost, x.subagent]),
    [
      [3, sub],
      [5, sub],
    ],
  );
  const part = await read(`id=ag&src=recording&agent=${sub}&part=1.1`);
  assert.deepEqual(
    part.parts.map((p) => p.text),
    ["sub answer"],
  );
  assert.equal((await read("id=ag&src=recording&agent=nobody")).status, 404);
});

test("sessions: a reminder Claude Code sends again with every request is given once, on a later page too", async (t) => {
  const { recordings, settingsFile } = recordingSetup(t, "reminders");
  const says = (text) => ({ role: "user", kind: "text", text });
  const rules = says("<system-reminder>\nThe user's rules\n</system-reminder>");
  const rows = sessionRows("m1", 4);
  const inputs = [[rules, says("Mend the net")], [rules], [rules], [rules, says("Mend the net")]];
  writeRecordings(
    recordings,
    inputs.map((input, k) => {
      const time = Date.parse(rows[k].t);
      const output = [{ role: "assistant", kind: "text", text: `Knot ${k}` }];
      return { time, line: recordLine({ session: "m1", time, input, output }) };
    }),
  );
  const read = reader({ ledger: ledgerOf(rows), recordings, settingsFile });
  const texts = async (q) =>
    (await read(`id=m1&src=recording${q}`)).parts.filter((p) => p.role === "user").map((p) => p.text);
  assert.deepEqual(await texts(""), [rules.text, "Mend the net", "Mend the net"], "the user's own words stay");
  assert.deepEqual(await texts("&from=2"), ["Mend the net"]);
});

test("sessions: a context the recorder cuts at another length each time is given once, and again when it is another", async (t) => {
  const { recordings, settingsFile } = recordingSetup(t, "contexts");
  const tools = "net, sail, oar. ".repeat(1000);
  const cutAt = (n, text = tools) => ({
    role: "system",
    kind: "context",
    name: "Tools",
    text: text.slice(0, n),
    cut: text.length - n,
  });
  const inputs = [cutAt(12_000), cutAt(12_600), cutAt(11_900), cutAt(12_000, `rope, ${tools}`)];
  const rows = sessionRows("c1", inputs.length);
  writeRecordings(
    recordings,
    inputs.map((context, k) => {
      const time = Date.parse(rows[k].t);
      const output = [{ role: "assistant", kind: "text", text: `Knot ${k}` }];
      return { time, line: recordLine({ session: "c1", time, input: [context], output, cut: true }) };
    }),
  );
  const { parts } = await reader({ ledger: ledgerOf(rows), recordings, settingsFile })("id=c1&src=recording");
  assert.deepEqual(
    parts.filter((p) => p.kind === "context").map((p) => p.at),
    [0, 3],
  );
});

test("sessions: what an agent asks for itself is no part of the conversation, though it is among the requests", async (t) => {
  const { recordings, settingsFile } = recordingSetup(t, "asides");
  const says = (text) => ({ role: "user", kind: "text", text });
  const rows = sessionRows("j1", 3);
  const inputs = [[says("Mend the net")], [says("<transcript>"), says('{"Bash":"ls"}')], [says("And the sail")]];
  writeRecordings(
    recordings,
    inputs.map((input, k) => {
      const time = Date.parse(rows[k].t);
      const output = [{ role: "assistant", kind: "text", text: ["Done", "<block>no</block>", "Sure"][k] }];
      return { time, line: recordLine({ session: "j1", time, input, output }) };
    }),
  );
  const page = await reader({ ledger: ledgerOf(rows), recordings, settingsFile })("id=j1&src=recording");
  assert.deepEqual(
    page.parts.map((p) => p.text),
    ["Mend the net", "Done", "And the sail", "Sure"],
  );
  assert.equal(page.turns.length, 3);
});

test("sessions: the first question stays where only the request for a title has it, and is given once where another has", async (t) => {
  const { recordings, settingsFile } = recordingSetup(t, "titles");
  const says = (text) => ({ role: "user", kind: "text", text });
  const rows = [...sessionRows("only", 2), ...sessionRows("both", 2)];
  const title = says("<session>\nMend the net\n</session>\n\nWrite the title in the language of the session.");
  const requests = [
    ["only", [title], '{"title":"Net repair"}'],
    ["only", [says("<system-reminder>rules cut sh")], "Looking"],
    ["both", [title], '{"title":"Net repair"}'],
    ["both", [says("Mend the net")], "Looking"],
  ];
  writeRecordings(
    recordings,
    requests.map(([session, input, said], k) => {
      const time = Date.parse(rows[k].t);
      const output = [{ role: "assistant", kind: "text", text: said }];
      return { time, line: recordLine({ session, time, input, output }) };
    }),
  );
  const read = reader({ ledger: ledgerOf(rows), recordings, settingsFile });
  const texts = async (id) => (await read(`id=${id}&src=recording`)).parts.map((p) => p.text);
  assert.deepEqual(await texts("only"), ["Mend the net", "<system-reminder>rules cut sh", "Looking"]);
  assert.deepEqual(await texts("both"), ["Mend the net", "Looking"]);
});

test("sessions: a recorded session opens at its newest request or at the one made at a time, and its questions are those its requests were made for", async (t) => {
  const { recordings, settingsFile } = recordingSetup(t, "heard");
  const says = (text) => ({ role: "user", kind: "text", text });
  const told = (text) => ({ role: "assistant", kind: "text", text });
  const call = { role: "assistant", kind: "tool_use", name: "Bash", text: "{}" };
  const result = (text) => ({ role: "tool", kind: "tool_result", text });
  const reminder = says("<system-reminder>\nToday is a day.\n</system-reminder>");
  const files = "# Files mentioned by the user:\n\n## net.png: /tmp/net.png\n\n## My request:\n";
  const first = [says("Mend the net"), reminder, call, result("torn")];
  // Each request with the conversation so far, as an agent sends it: its input, its answer and what it was made for.
  const plan = [
    [[says("<session>\nMend the net\n</session>\n\nWrite the title.")], told('{"title":"Net repair"}')],
    [first.slice(0, 2), call],
    [first, told("Mended")],
    [[...first, told("Mended"), says(`${files}Paint the ${"long ".repeat(100)}boat with ${KEY}`)], call],
    [[...first, told("Mended"), says("Go on"), says("[Request interrupted by user]")], told("Gone on")],
    // The same words once more, asked again and not sent again.
    [[...first, told("Mended"), says("Go on"), told("Gone on"), says("Go on")], told("Done")],
  ];
  const rows = sessionRows("s", 30);
  const lineOf = (k) => {
    const [input, output] = plan[k] ?? [[says(`Ask ${k}`)], told(`Told ${k} ${"at length ".repeat(700)}`)];
    const time = Date.parse(rows[k].t);
    return { time, line: recordLine({ session: "s", time, input, output: [output] }) };
  };
  writeRecordings(
    recordings,
    Array.from({ length: 29 }, (_, k) => lineOf(k)),
  );
  const magpie = { remote: false };
  const ledger = ledgerOf(rows);
  const read = createSessionReader({
    magpie,
    ledger: () => ledger,
    showText: () => true,
    sessions: createMagpieSessions({ bin: "", magpie }),
    sources: { recordings, settingsFile },
  });
  const page = async (query) => (await read(new URLSearchParams(`id=s&src=recording&${query}`))).body;
  const questions = async (query = "&src=recording") =>
    (await read.questions(new URLSearchParams(`id=s${query}`))).body.questions;

  const newest = await page("end=1");
  assert.deepEqual([newest.next, newest.parts.at(-1).at, newest.hit], [null, 28, undefined]);
  assert.ok(newest.start > 6, "only the last requests are read");
  const at = await page(`end=1&time=${encodeURIComponent(rows[4].t)}`);
  assert.deepEqual([at.start, at.hit], [4, 4]);

  const asked = await questions();
  assert.deepEqual(
    asked.slice(0, 6).map((q) => [q.at, q.text.slice(0, 14), q.requests, q.ref]),
    [
      [0, "Mend the net", 2, "1.0"],
      [1, "Paint the long", 1, "3.5"],
      [2, "Go on", 1, "4.5"],
      [3, "Go on", 1, "5.7"],
      [4, "Ask 6", 1, "6.0"],
      [5, "Ask 7", 1, "7.0"],
    ],
  );
  assert.ok(!JSON.stringify(asked).includes(KEY));
  // Each names the part that has its words.
  const parts = (await page("from=0")).parts;
  assert.ok(parts.find((p) => p.ref === "3.5").text.includes("Paint the"));
  assert.deepEqual(await questions(""), [], "none where its agent's file is asked");

  // A session that goes on has the new one too.
  writeRecordings(recordings, [lineOf(29)]);
  assert.deepEqual([asked.length, (await questions()).at(-1).ref], [27, "29.0"]);
});

test("sessions: a turn whose question the recording lacks is told by the answer before it, its words from the archive", async (t) => {
  const { recordings, settingsFile } = recordingSetup(t, "unheard");
  const archive = path.join(path.dirname(recordings), "archive");
  const told = (text) => ({ role: "assistant", kind: "text", text });
  const ask = (text) => ({ role: "user", kind: "text", text });
  const call = { role: "assistant", kind: "tool_use", name: "Bash", text: "{}" };
  const start = [{ role: "system", kind: "context", name: "System prompt", text: "rules" }, ask("Mend the net"), call];
  const short = { input: [...start, { role: "tool", kind: "tool_result", text: "to", cut: 2 }], cut: true };
  const goOn = { input: [...short.input, ask("Go on")], cut: true, history: 3 };
  const plan = [
    { input: start.slice(0, 2), output: [call] },
    { input: [...start, { role: "tool", kind: "tool_result", text: "torn" }], output: [told("Mended")] },
    { ...short, output: [told("Painted")] },
    { ...short, output: [call] },
    { ...short, output: [told("Rowed")] },
    // Tried twice, the first time in vain.
    goOn,
    { ...goOn, output: [told("Gone on")] },
  ];
  const rows = sessionRows("s", plan.length);
  writeRecordings(
    recordings,
    plan.map((x, k) => ({
      time: Date.parse(rows[k].t),
      line: recordLine({ session: "s", time: Date.parse(rows[k].t), ...x }),
    })),
  );
  const [day, clock] = rows[2].t.split("T");
  fs.mkdirSync(path.join(archive, day), { recursive: true });
  const say = (role, ...texts) => ({ role, content: texts.map((text) => ({ type: "text", text })) });
  const messages = [
    say("user", "Mend the net"),
    say("assistant", "Mended"),
    say("user", "<system-reminder>The tide is in.</system-reminder>", `Paint the boat with ${KEY}`),
  ];
  fs.writeFileSync(
    path.join(archive, day, `${clock.slice(0, 8).replaceAll(":", "")}-0001.json`),
    JSON.stringify({
      call: { id: 1, route: rows[2].route_id },
      request: { body: JSON.stringify({ messages }) },
      response: { status: 200, body: "" },
    }),
  );
  const magpie = { remote: false };
  const ledger = ledgerOf(rows);
  const read = createSessionReader({
    magpie,
    ledger: () => ledger,
    showText: () => true,
    sessions: createMagpieSessions({ bin: "", magpie }),
    sources: { recordings, settingsFile, archive },
  });
  const { questions } = (await read.questions(new URLSearchParams("id=s&src=recording"))).body;
  assert.deepEqual(
    questions.map((q) => [q.ref, q.text.slice(0, 14), q.requests]),
    [
      ["0.1", "Mend the net", 2],
      ["2.turn", "Paint the boat", 1],
      ["3.turn", "", 2],
      ["5.4", "Go on", 2],
    ],
  );
  // One without words goes by what was answered, though a tool ran first.
  assert.deepEqual(
    questions.map((q) => q.reply),
    [undefined, undefined, "Rowed", undefined],
  );
  const { parts } = (await read(new URLSearchParams("id=s&src=recording&end=1"))).body;
  assert.deepEqual(
    parts.filter((p) => p.role === "user").map((p) => [p.ref, p.text.slice(0, 14), p.unheard]),
    [
      ["0.1", "Mend the net", undefined],
      ["2.turn", "Paint the boat", undefined],
      ["3.turn", "", true],
      ["5.4", "Go on", undefined],
    ],
  );
  assert.ok(!JSON.stringify([questions, parts]).includes(KEY));
});

test("sessions: a recorded request of many wide parts pages through its parts within the answer size", async (t) => {
  const { recordings, settingsFile } = recordingSetup(t, "wide");
  const time = Date.now() - HOUR;
  const n = 300;
  const output = Array.from({ length: n }, (_, k) => ({
    role: "assistant",
    kind: "text",
    text: `${k} ${"汉".repeat(7990)}`,
  }));
  writeRecordings(recordings, [{ time, line: recordLine({ session: "big", time, output }) }]);
  const read = reader({ ledger: ledgerOf([req(time, { agent: "claude", session: "big" })]), recordings, settingsFile });
  const size = (v) => Buffer.byteLength(JSON.stringify(v));

  const page = await read("id=big");
  assert.ok(size(page) <= MAX_ANSWER_BYTES, `${size(page)} bytes`);
  let more = page.parts.at(-1);
  const seen = page.parts.filter((p) => p.kind !== "more");
  let loads = 0;
  while (more?.kind === "more") {
    assert.equal(more.hidden, n - seen.length);
    const next = await read(`id=big&src=recording&part=${encodeURIComponent(more.ref)}`);
    assert.ok(size(next) <= MAX_ANSWER_BYTES, `${size(next)} bytes`);
    seen.push(...next.parts.filter((p) => p.kind !== "more"));
    more = next.parts.at(-1);
    loads++;
  }
  assert.ok(loads > 1);
  assert.deepEqual(
    seen.map((p) => Number(p.text.split(" ")[0])),
    Array.from({ length: n }, (_, k) => k),
    "every part once, in order",
  );
});

test("sessions: the CLI's answer is masked part by part, so quotes left open in a part take nothing from the next", async (t) => {
  const dir = tempDir(t, "quotes");
  const parts = [
    { role: "user", kind: "text", text: "Why does the deploy fail?" },
    { role: "assistant", kind: "tool_use", name: "Bash", text: '{"command":"grep -n TOKEN .env.example"}' },
    { role: "tool", kind: "tool_result", text: "3:API_TOKEN='\n4:  # set by the deploy script" },
    { role: "assistant", kind: "text", text: `The example leaves its quote open; the key in use is ${KEY}.` },
    { role: "assistant", kind: "text", text: "I'll close the quote in .env.example." },
  ];
  const { bin } = writeFakeMagpie(dir, { "claude:q": { parts } });
  const page = await reader({ ledger: ledgerOf(sessionRows("q", 1)), bin })("id=q");
  assert.deepEqual(
    page.parts.map((p) => [p.at, p.kind, p.text]),
    parts.map((p, k) => [k, p.kind, p.text.replace(KEY, "sk-***")]),
  );
});

/** The cost of the ledger row joined to each recorded request of a page, by the request's position. */
const joinedCosts = (page) =>
  Object.fromEntries(
    [...new Set(page.parts.map((p) => p.at))].map((at) => {
      const turn = page.parts.find((p) => p.at === at && p.turn !== undefined)?.turn;
      return [at, page.turns.find((x) => x.at === turn)?.cost ?? null];
    }),
  );

test("sessions: a recorded request without its ledger row, or a row without its request, moves no other join", async (t) => {
  const base = Date.now() - HOUR - 30 * 60000;
  const times = Array.from({ length: 10 }, (_, k) => base + k * 1500);
  const answer = (k) => [{ role: "assistant", kind: "text", text: `answer ${k + 1}` }];
  // Each row is written 2 ms after its request; its cost names the request it belongs to.
  const rowOf = (k) => req(times[k] + 2, { agent: "claude", session: "gap", req: "claude/m1", cost: k + 1 });

  const noRow = recordingSetup(t, "norow");
  writeRecordings(
    noRow.recordings,
    times.map((time, k) => ({ time, line: recordLine({ session: "gap", time, output: answer(k) }) })),
  );
  const rows = times.map((_, k) => rowOf(k)).filter((_, k) => k !== 2);
  const page = await reader({ ledger: ledgerOf(rows), ...noRow })("id=gap");
  assert.deepEqual(joinedCosts(page), { 0: 1, 1: 2, 2: null, 3: 4, 4: 5, 5: 6, 6: 7, 7: 8, 8: 9, 9: 10 });

  const noRecord = recordingSetup(t, "norecord");
  writeRecordings(
    noRecord.recordings,
    times
      .map((time, k) => ({ time, line: recordLine({ session: "gap", time, output: answer(k) }) }))
      .filter((_, k) => k !== 2),
  );
  const all = await reader({ ledger: ledgerOf(times.map((_, k) => rowOf(k))), ...noRecord })("id=gap");
  assert.deepEqual(joinedCosts(all), { 0: 1, 1: 2, 2: 4, 3: 5, 4: 6, 5: 7, 6: 8, 7: 9, 8: 10 });
});

test("sessions: two agents of one model sending in the same millisecond each get their own rows", async (t) => {
  const sub = "agent-same-ms";
  const base = Date.now() - HOUR - 30 * 60000;
  const context = (who) => ({
    role: "system",
    kind: "context",
    name: "System prompt",
    text: `${who === "main" ? "You are the main agent." : "You are a subagent that reads files."} ${"r".repeat(400)}`,
  });
  /** A pair's requests in the same millisecond and their rows, in either order, so that neither order tells them apart. */
  const pairs = (n, { from = 0, sizes }) => {
    const lines = [];
    const rows = [];
    for (let k = from; k < from + n; k++) {
      const time = base + k * 3000;
      const both = ["main", "sub"].map((who) => {
        const chars = sizes(who, k);
        const output = [{ role: "assistant", kind: "text", text: `${who} ${k} ${"o".repeat(chars)}` }];
        const line = recordLine({ session: "two", time, model: "claude/m1", input: [context(who)], output });
        const row = req(time + 2, {
          agent: "claude",
          session: "two",
          req: "claude/m1",
          out: Math.round((chars + 8) / 1.7),
          ...(who === "sub" ? { subagent: sub } : {}),
        });
        return { line: { time, line }, row };
      });
      if (k % 2) both.reverse();
      lines.push(...both.map((x) => x.line));
      rows.push(...(k % 3 ? both : [...both].reverse()).map((x) => x.row));
    }
    return { lines, rows };
  };
  const wrong = async (lines, rows, name) => {
    const setup = recordingSetup(t, name);
    writeRecordings(setup.recordings, lines);
    const read = reader({ ledger: ledgerOf(rows), ...setup });
    const main = await read("id=two");
    const own = await read(`id=two&src=recording&agent=${sub}`);
    const texts = (page) => page.parts.filter((p) => p.kind === "text").map((p) => p.text.split(" ")[0]);
    return {
      requests: [main.total, own.total],
      wrong: texts(main).filter((x) => x !== "main").length + texts(own).filter((x) => x !== "sub").length,
      uncertain: [...main.turns, ...own.turns].filter((x) => x.uncertain).length,
    };
  };

  // Outputs of different lengths, each as long as its row's output tokens say.
  const bySize = pairs(40, { sizes: (who, k) => (who === "main" ? 300 + 37 * k : 900 + 53 * k) });
  assert.deepEqual(await wrong(bySize.lines, bySize.rows, "size"), { requests: [40, 40], wrong: 0, uncertain: 0 });

  // Outputs of one length: the system context each agent sent alone before tells them apart.
  const mainAlone = pairs(1, { from: -2, sizes: () => 500 });
  const subAlone = pairs(1, { from: -1, sizes: () => 500 });
  const sameSize = pairs(40, { sizes: () => 500 });
  const solo = [
    mainAlone.lines.find((x) => x.line.includes('"main ')),
    subAlone.lines.find((x) => x.line.includes('"sub ')),
  ];
  const soloRows = [mainAlone.rows.find((r) => !r.subagent), subAlone.rows.find((r) => r.subagent)];
  assert.deepEqual(await wrong([...solo, ...sameSize.lines], [...soloRows, ...sameSize.rows], "context"), {
    requests: [41, 41],
    wrong: 0,
    uncertain: 0,
  });

  // Outputs of one length and no context seen before: nothing tells a pair's two requests apart, and the figures of
  // each say that their pairing is uncertain, right or wrong.
  const unknown = await wrong(sameSize.lines, sameSize.rows, "unknown");
  assert.deepEqual({ ...unknown, wrong: unknown.wrong > 0 }, { requests: [40, 40], wrong: true, uncertain: 80 });
});

test("sessions: a recorded request of 19 MB is read a chunk at a time and its parts page through like any other's", async (t) => {
  const { recordings, settingsFile } = recordingSetup(t, "huge");
  const time = Date.now() - HOUR;
  const n = 800;
  const output = Array.from({ length: n }, (_, k) => ({
    role: "assistant",
    kind: "text",
    text: `${k} ${"汉".repeat(7990)}`,
  }));
  const line = recordLine({ session: "huge", time, output });
  assert.ok(Buffer.byteLength(line) > 19e6, `${Buffer.byteLength(line)} bytes`);
  // A request after it keeps its place.
  const after = recordLine({
    session: "huge",
    time: time + 60000,
    output: [{ role: "assistant", kind: "text", text: "after" }],
  });
  writeRecordings(recordings, [
    { time, line },
    { time: time + 60000, line: after },
  ]);
  const ledger = ledgerOf([
    req(time + 2, { agent: "claude", session: "huge" }),
    req(time + 60002, { agent: "claude", session: "huge" }),
  ]);
  const read = reader({ ledger, recordings, settingsFile });
  const size = (v) => Buffer.byteLength(JSON.stringify(v));

  const reads = [];
  const open = fs.promises.open;
  fs.promises.open = async (...args) => {
    const fh = await open(...args);
    const r = fh.read.bind(fh);
    fh.read = (buf, off, len, pos) => {
      reads.push(len);
      return r(buf, off, len, pos);
    };
    return fh;
  };
  t.after(() => {
    fs.promises.open = open;
  });

  const page = await read("id=huge");
  assert.ok(size(page) <= MAX_ANSWER_BYTES, `${size(page)} bytes`);
  assert.equal(page.total, 2);
  const first = page.parts.filter((p) => p.at === 0);
  const more = first.at(-1);
  assert.equal(more.kind, "more");
  assert.equal(more.hidden, n - (first.length - 1));
  const seen = first.filter((p) => p.kind !== "more").map((p) => Number(p.text.split(" ")[0]));
  assert.ok(seen.length >= 6, `${seen.length} parts shown`);
  assert.ok(Math.max(...reads) <= 2 ** 20, `reads of at most 1 MiB, not ${Math.max(...reads)}`);

  // The next parts follow on from the last shown, and the last ones close the request.
  const next = await read(`id=huge&src=recording&part=${encodeURIComponent(more.ref)}`);
  assert.ok(size(next) <= MAX_ANSWER_BYTES);
  const shown = next.parts.filter((p) => p.kind !== "more").map((p) => Number(p.text.split(" ")[0]));
  assert.deepEqual(
    shown,
    Array.from({ length: shown.length }, (_, k) => seen.length + k),
  );
  assert.equal(next.parts.at(-1).hidden, n - seen.length - shown.length);
  const last = await read(`id=huge&src=recording&part=0.${n - 5}-`);
  assert.deepEqual(
    last.parts.map((p) => Number(p.text.split(" ")[0])),
    [795, 796, 797, 798, 799],
  );
  const whole = await read(`id=huge&src=recording&part=0.${n - 1}`);
  assert.deepEqual([whole.parts.length, whole.parts[0].text.length, whole.parts[0].cut], [1, 7994, undefined]);
  const rest = await read("id=huge&src=recording&from=1");
  assert.deepEqual(
    rest.parts.map((p) => [p.at, p.text]),
    [[1, "after"]],
  );
});
