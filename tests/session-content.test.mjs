// read_session_content: the AI's reader of magpie's recordings of a session's conversation and of the evidence for an
// account's suspension. Every answer says why it cannot read, stays within its size, and pages on where it stops.
// The conversations are made up.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { withLang } from "../src/server/lang.ts";
import { createMagpieSessions } from "../src/server/sessions/magpie.ts";
import { MASK_MARGIN, PART_CHARS } from "../src/server/sessions/parts.ts";
import { createSessionReader } from "../src/server/sessions.ts";
import { describeToolCall, executeReadTool, summarizeToolResult, TOOL_LABELS } from "../src/server/tools/index.ts";
import {
  ANSWER_BYTES,
  ANSWER_CHARS,
  MAX_HITS,
  PAGE_PART_CHARS,
  PASSAGE_CHARS,
  READ_ON_BYTES,
  READ_ON_READS,
  USER_TEXT_CHARS,
} from "../src/server/tools/sessionContent.ts";
import { modelStamp } from "../src/server/util.ts";
import { fakeCli } from "./fake-cli.mjs";
import { HOUR, ledgerOf, req, stubMagpie } from "./fixtures.mjs";
import { recordLine, writeMagpieSettings } from "./session-fixture.ts";

const KEY = `sk-${"fake0fixture1key2".repeat(3)}`;
/** turn.ts cuts a tool result's JSON at this many characters. */
const TOOL_RESULT_CUT = 24000;

function setup(t, name, on = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `insights-content-${name}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const recordings = path.join(dir, "rec");
  const settingsFile = path.join(dir, "settings.json");
  writeMagpieSettings(settingsFile, on);
  return { recordings, settingsFile };
}

/** One ledger row per request of `session`, a minute apart, ending an hour ago; `o(k)` adds to row k. */
function rows(session, n, o = () => ({})) {
  const start = Date.now() - HOUR - n * 60000;
  return Array.from({ length: n }, (_, k) =>
    req(start + k * 60000, { agent: "claude", session, model: "m1", req: "claude/m1", cost: 0.1, ...o(k) }),
  );
}

/** Writes request k of each row as magpie records it, 2 ms before its row, with `stop` when one is given. */
function record(recordings, rowsOf, parts) {
  rowsOf.forEach((r, k) => {
    const time = Date.parse(r.t) - 2;
    const { input = [], output = [], stop } = parts(k);
    let line = recordLine({ session: r.session, time, input, output });
    if (stop) line = `${JSON.stringify({ ...JSON.parse(line), stop })}\n`;
    const file = path.join(recordings, new Date(time).toISOString().slice(0, 10), "x", "turns.jsonl");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, line);
  });
}

function caller(ledger, { recordings, settingsFile, showText = () => true, remote = false, reader = true }) {
  const sessions = reader
    ? createSessionReader({
        magpie: { remote },
        ledger: () => ledger,
        showText,
        sessions: createMagpieSessions({ bin: "", magpie: { remote } }),
        sources: { recordings, settingsFile },
      })
    : undefined;
  const ctx = { magpie: stubMagpie(), ledger, bin: "", ...(sessions ? { sessions } : {}) };
  return (args) => executeReadTool("read_session_content", args, ctx);
}

test("inspect_agent_sessions shows a conversation only while the setting is on, and lists the sessions' spend either way", (t) =>
  withLang("en", async () => {
    const { recordings, settingsFile } = setup(t, "agent-sessions");
    const cli = fakeCli(t, {
      "sessions show claude:abc --max-chars 1500 --json": '{"parts":[{"role":"user","text":"A private question"}]}',
      "sessions --days today --json": '{"days_used":1,"folders":[{"name":"/work","cost":2}]}',
    });
    const ledger = ledgerOf([]);
    let show = true;
    const options = { magpie: { remote: false }, ledger: () => ledger, showText: () => show };
    const sessions = createSessionReader({
      ...options,
      sessions: createMagpieSessions({ bin: cli.bin, magpie: options.magpie }),
      sources: { recordings, settingsFile },
    });
    const call = (args, more = { sessions }) =>
      executeReadTool("inspect_agent_sessions", args, { magpie: stubMagpie(), ledger, bin: cli.bin, ...more });
    const one = { mode: "show", sessionRef: "claude:abc" };

    assert.match(JSON.stringify(await call(one)), /A private question/);
    show = false;
    assert.match((await call(one)).error, /Conversation content is turned off in the plugin settings/);
    assert.match((await call(one, {})).error, /turned off/, "nor without a reader to ask");
    assert.equal((await call({ mode: "list" })).data.folders[0].cost, 2);
    assert.equal(cli.ran().filter((x) => x.startsWith("sessions show")).length, 1, "magpie was not even asked");
  }));

const user = (text) => ({ role: "user", kind: "text", text });
const answer = (text) => ({ role: "assistant", kind: "text", text });

/** Asserts that an answer fits the model's context as the tool promises. */
function assertFits(res, what) {
  const json = JSON.stringify(res);
  assert.ok(json.length <= ANSWER_CHARS, `${what}: ${json.length} characters`);
  assert.ok(json.length < TOOL_RESULT_CUT, `${what}: cut by the turn`);
  assert.ok(Buffer.byteLength(json) <= ANSWER_BYTES, `${what}: ${Buffer.byteLength(json)} bytes`);
}

test("read_session_content: says why it reads no text when content is off, magpie does not record, or nothing is recorded", (t) =>
  withLang("en", async () => {
    const { recordings, settingsFile } = setup(t, "refuse");
    const s1 = rows("s1", 2);
    const ledger = ledgerOf([...s1, ...rows("bare", 2)]);
    record(recordings, s1, (k) => ({ input: [user(`Question ${k}`)], output: [answer(`Answer ${k}`)] }));
    let show = true;
    const call = caller(ledger, { recordings, settingsFile, showText: () => show });

    assert.equal((await call({ mode: "user_text", session: "s1" })).entries.length, 2);
    show = false;
    for (const args of [
      { mode: "user_text", session: "s1" },
      { mode: "find", session: "s1", find: "Question" },
      { mode: "page", session: "s1" },
      { mode: "page", session: "s1", part: "0.0" },
    ]) {
      const res = await call(args);
      assert.match(res.error, /Conversation content is turned off in the plugin settings/, args.mode);
      assert.ok(!JSON.stringify(res).includes("Question"));
    }
    // Signals read no text: they still answer from the ledger, and say why the recording was not read.
    const signals = await call({ mode: "signals", session: "s1" });
    assert.equal(signals.session.requests, 2);
    assert.match(signals.recording.unavailable, /turned off/);
    show = true;

    writeMagpieSettings(settingsFile, false);
    assert.match((await call({ mode: "user_text", session: "s1" })).error, /does not record gateway conversations/);
    writeMagpieSettings(settingsFile, true);
    assert.match((await call({ mode: "user_text", session: "bare" })).error, /magpie has no recording of this session/);
    assert.match((await call({ mode: "find", session: "never", find: "x" })).error, /not in the local copy/);
    assert.match((await call({ mode: "signals", session: "never" })).error, /not in the local copy/);
    const remote = caller(ledger, { recordings, settingsFile, remote: true });
    assert.match((await remote({ mode: "page", session: "s1" })).error, /another computer/);
    const none = caller(ledger, { recordings, settingsFile, reader: false });
    assert.match((await none({ mode: "page", session: "s1" })).error, /cannot be read here/);

    assert.match((await call({ mode: "find", session: "s1" })).error, /words to find/);
    assert.match((await call({ mode: "page", session: "s1", from: -1 })).error, /Invalid page position/);
    assert.match((await call({ mode: "summarize", session: "s1" })).error, /Unknown mode: summarize/);
    assert.match((await call({ mode: "user_text" })).error, /Missing or invalid session ID/);
  }));

test("read_session_content: user_text gives only what the user wrote, in order, with each request's time, model, account, stop reason and failure", (t) =>
  withLang("en", async () => {
    const { recordings, settingsFile } = setup(t, "user");
    const refused = { status: 400, err: "The provider refused this request" };
    const r = rows("u1", 5, (k) => [{ stop: "tool_use" }, {}, {}, refused, { stop: "end_turn" }][k]);
    const system = { role: "system", kind: "context", name: "System", text: "You are a coding agent." };
    record(
      recordings,
      r,
      (k) =>
        [
          {
            input: [system, user(`Please refactor the parser with ${KEY}`)],
            output: [answer("Done refactoring"), { role: "assistant", kind: "tool_use", name: "Bash", text: "{}" }],
          },
          { input: [{ role: "tool", kind: "tool_result", text: "file list" }], output: [], stop: "refusal" },
          { input: [system, user("Now write the docs")], output: [answer("Docs written")] },
          { input: [user("A third question")], output: [] },
          { input: [{ role: "tool", kind: "tool_result", text: "tests pass" }], output: [answer("All green")] },
        ][k],
    );
    const ledger = ledgerOf(r);
    const call = caller(ledger, { recordings, settingsFile });

    const res = await call({ mode: "user_text", session: "u1" });
    assert.deepEqual(
      res.entries.map((e) => e.request),
      [0, 1, 2, 3],
      "a request with no user text, refusal or failure is left out",
    );
    assert.deepEqual(
      res.entries.map((e) => (e.user || []).map((u) => u.text)),
      [["Please refactor the parser with sk-***"], [], ["Now write the docs"], ["A third question"]],
    );
    const [first, stopped, , failed] = res.entries;
    assert.equal(first.t, modelStamp(Date.parse(r[0].t), ledger.clock));
    assert.deepEqual(
      [first.model, first.account, first.status, first.stop, first.user[0].ref],
      ["m1", "x@a", 200, "tool_use", "0.1"],
    );
    assert.deepEqual([stopped.stop, stopped.refusalStop], ["refusal", true], "the recording's stop reason");
    assert.equal(failed.failure, "Request refused for its content");
    assert.match(failed.message, /refused this request/);
    assert.deepEqual(res.stopReasonsRead, { tool_use: 1, refusal: 1, end_turn: 1 });
    assert.equal(res.next, null);
    assert.match(res.note, /1 requests with no user text/);
    const json = JSON.stringify(res);
    for (const other of ["Done refactoring", "Docs written", "file list", "coding agent", KEY])
      assert.ok(!json.includes(other), `${other} is not the user's text`);

    assert.equal(TOOL_LABELS.read_session_content, "Read recorded conversation content");
    assert.equal(summarizeToolResult("read_session_content", res), "Session u1 · user text of 4 requests");
    assert.equal(
      describeToolCall("read_session_content", { mode: "user_text", session: "u1" }, ""),
      "Read what the user wrote in session u1",
    );
  }));

test("read_session_content: find gives short passages around each place the words are, a repeated context once, and pages on", (t) =>
  withLang("en", async () => {
    const { recordings, settingsFile } = setup(t, "find");
    const n = 40;
    const r = rows("f1", n);
    const system = { role: "system", kind: "context", name: "System", text: "Prefer the falcon style guide." };
    record(recordings, r, (k) => ({
      input: [
        system,
        user(k === 5 ? `${"a".repeat(1000)} the Falcon build ${"b".repeat(1000)}` : `Step ${k}: deploy the FALCON`),
      ],
      output: k % 10 === 0 ? [{ role: "tool", kind: "tool_result", text: "falcon falcon falcon falcon falcon" }] : [],
    }));
    const call = caller(ledgerOf(r), { recordings, settingsFile });

    const pages = [];
    for (let from = 0; ; ) {
      const res = await call({ mode: "find", session: "f1", find: "falcon", from });
      assertFits(res, `find from ${from}`);
      assert.ok(res.hits <= MAX_HITS);
      pages.push(res);
      if (res.next === null) break;
      assert.match(res.note, new RegExp(`from=${res.next}`));
      from = res.next;
    }
    assert.ok(pages.length > 1, "more hits than one answer holds");
    const entries = pages.flatMap((p) => p.entries);
    assert.deepEqual(
      entries.map((e) => e.request),
      Array.from({ length: n }, (_, k) => k),
      "each request once, in order",
    );
    const hits = entries.flatMap((e) => e.hits);
    assert.equal(hits.filter((h) => h.kind === "context").length, 1, "a context sent again unchanged is searched once");
    // Three places of a part are shown, the rest counted.
    const tool = entries[10];
    assert.deepEqual([tool.hits.filter((h) => h.kind === "tool_result").length, tool.moreHits], [3, 2]);
    const long = entries[5].hits.find((h) => h.kind === "text");
    assert.equal(long.passage, `…${"a".repeat(PASSAGE_CHARS - 5)} the Falcon build ${"b".repeat(PASSAGE_CHARS - 7)}…`);
    assert.deepEqual([long.ref, long.role], ["5.1", "user"]);

    const none = await call({ mode: "find", session: "f1", find: "osprey" });
    assert.deepEqual([none.hits, none.entries.length, none.next], [0, 0, null]);
    assert.equal(summarizeToolResult("read_session_content", pages[0]), `Session f1 · ${pages[0].hits} hits`);
  }));

test("read_session_content: a long session pages through user text and the full conversation, each answer within its size", (t) =>
  withLang("en", async () => {
    const { recordings, settingsFile } = setup(t, "long");
    const n = 120;
    const r = rows("long", n);
    const system = { role: "system", kind: "context", name: "System", text: "s".repeat(20000) };
    // Half the texts in wide characters, so that the answers' bytes, not only their characters, are capped.
    const body = (k, len) => `${k}:${(k % 2 ? "汉" : "q").repeat(len)}`;
    record(recordings, r, (k) => ({
      input: [system, user(body(k, 3000)), { role: "tool", kind: "tool_result", text: body(k, 4000) }],
      output: [answer(body(k, 5000)), { role: "assistant", kind: "tool_use", name: "Bash", text: "{}" }],
    }));
    const call = caller(ledgerOf(r), { recordings, settingsFile });

    const users = [];
    let calls = 0;
    for (let from = 0; ; calls++) {
      const res = await call({ mode: "user_text", session: "long", from });
      assertFits(res, `user_text from ${from}`);
      assert.equal(res.from, from);
      for (const e of res.entries) {
        assert.equal(e.user.length, 1);
        assert.equal(e.user[0].text.length, USER_TEXT_CHARS);
        assert.equal(e.user[0].cut, body(e.request, 3000).length - USER_TEXT_CHARS);
        users.push(e.request);
      }
      if (res.next === null) break;
      assert.match(res.note, new RegExp(`from=${res.next} for the requests after them`));
      assert.match(res.note, /cut at 1500 characters/);
      from = res.next;
    }
    assert.deepEqual(
      users,
      Array.from({ length: n }, (_, k) => k),
      "every request's text once, in order",
    );
    assert.ok(calls > 8, "a long session takes many answers");

    // A text cut short reads whole by its ref, and one longer than a part reads cut.
    const whole = await call({ mode: "page", session: "long", part: "7.1" });
    assert.equal(whole.part.text, body(7, 3000));
    assert.equal(whole.part.cut, undefined);
    const context = await call({ mode: "page", session: "long", part: "7.0" });
    assert.equal(context.part.text.length, PART_CHARS);
    assert.equal(context.part.cut, 20000 - PART_CHARS);
    assertFits(context, "one part");
    assert.equal(
      (await call({ mode: "page", session: "long", part: "7.99" })).error,
      "This part could not be read again.",
    );

    const read = [];
    for (let from = 0; ; ) {
      const res = await call({ mode: "page", session: "long", from });
      assertFits(res, `page from ${from}`);
      for (const e of res.entries) {
        read.push(e.request);
        for (const p of e.parts) assert.ok(p.text.length <= PAGE_PART_CHARS);
        assert.equal(e.parts.filter((p) => p.kind === "context").length, e.request === 0 ? 1 : 0);
      }
      if (res.next === null) break;
      from = res.next;
    }
    assert.deepEqual(
      read,
      Array.from({ length: n }, (_, k) => k),
      "every request once, in order",
    );
  }));

test("read_session_content: one request with more user text than an answer holds gives its first texts, and nextPart the rest", (t) =>
  withLang("en", async () => {
    const { recordings, settingsFile } = setup(t, "wide");
    const r = rows("wide", 2);
    record(recordings, r, (k) => ({
      input: k === 0 ? Array.from({ length: 30 }, (_, j) => user(`${j} ${"汉".repeat(1400)}`)) : [user("after")],
      output: [],
    }));
    const call = caller(ledgerOf(r), { recordings, settingsFile });
    const res = await call({ mode: "user_text", session: "wide" });
    assertFits(res, "a wide request");
    const kept = res.entries[0].user.length;
    assert.ok(kept > 5 && kept < 30, `${kept} texts kept`);
    assert.deepEqual([res.next, res.nextPart], [1, `0.${kept}-`]);
    assert.match(res.note, new RegExp(`call user_text with part=0\\.${kept}- to read its user text from there`));
    // Following nextPart reads each text of the request once, in order.
    const texts = res.entries[0].user.map((u) => u.text.split(" ")[0]);
    for (let part = res.nextPart; part; ) {
      const more = await call({ mode: "user_text", session: "wide", part });
      assertFits(more, `user_text part ${part}`);
      assert.equal(more.entries[0].request, 0);
      texts.push(...more.entries[0].user.map((u) => u.text.split(" ")[0]));
      part = more.nextPart;
    }
    assert.deepEqual(
      texts,
      Array.from({ length: 30 }, (_, j) => String(j)),
    );
    assert.deepEqual((await call({ mode: "user_text", session: "wide", from: 1 })).entries[0].user[0].text, "after");
  }));

test("read_session_content: signals count content refusals, suspensions and refusal stops of the ledger and the recording without reading text", (t) =>
  withLang("en", async () => {
    const { recordings, settingsFile } = setup(t, "signals");
    const r = rows(
      "sig",
      6,
      (k) =>
        [
          {},
          { status: 400, err: "The provider refused this request" },
          { status: 403, err: "Your account has been suspended" },
          { stop: "content_filter" },
          {},
          // Too long for the model's context: a failure, not a content signal.
          { callerKeyId: "k2", callerKeyName: "K2", status: 400, err: "Prompt is too long" },
        ][k],
    );
    record(
      recordings,
      r,
      (k) =>
        [
          { input: [user('The text "stop":"refusal" is only quoted here')] },
          { input: [user("q1")] },
          { input: [user("q2")] },
          { input: [user("q3")], stop: "content_filter" },
          // A line longer than its ends, whose stop reason magpie writes after its parts.
          { input: [user("x".repeat(10000))], stop: "refusal" },
          { input: [user("q5")] },
        ][k],
    );
    const ledger = ledgerOf(r);
    const call = caller(ledger, { recordings, settingsFile });

    const res = await call({ mode: "signals", session: "sig" });
    assert.equal(res.session.requests, 6);
    assert.deepEqual(res.session.keys, [
      { name: "K1", requests: 5 },
      { name: "K2", requests: 1 },
    ]);
    assert.equal(res.contentRefusalCount, 1);
    assert.deepEqual(
      [res.contentRefusals[0].status, res.contentRefusals[0].recordedRequest],
      [400, 1],
      "a refusal names the recorded request to read",
    );
    assert.equal(res.accountSuspendedCount, 1);
    assert.match(res.accountSuspended[0].message, /suspended/);
    assert.deepEqual(res.failuresByCause.map((c) => c.cause).sort(), [
      "Account suspended",
      "Request refused for its content",
      "Request too large or malformed",
    ]);
    assert.match(res.note, /"Request too large or malformed".* are not content signals/);
    assert.deepEqual(res.stopReasons, { content_filter: 1 });
    assert.deepEqual(
      res.recordedRefusalStops.map((x) => [x.request, x.stop]),
      [
        [3, "content_filter"],
        [4, "refusal"],
      ],
    );
    assert.equal(res.refusalStopCount, 2, "a stop both the ledger and the recording note counts once");
    assert.deepEqual([res.recording.requests, res.recording.stopReasonsNoted], [6, 2]);
    assert.ok(!JSON.stringify(res).includes("q1"), "no text is read");
    assert.equal(summarizeToolResult("read_session_content", res), "Session sig · 1 content refusal · 2 refusal stops");
  }));

test("read_session_content: suspension lists suspended accounts, and the sessions on one in a window before its latest suspension", () =>
  withLang("en", async () => {
    const T = Date.now() - 2 * HOUR;
    const at = (h, o = {}) => req(T + h * HOUR, { agent: "claude", model: "m1", req: "claude/m1", ...o });
    const blocked = { status: 403, err: "Your account has been suspended" };
    const ledger = ledgerOf([
      at(-80, { session: "early" }),
      at(-79, { session: "early" }),
      // An earlier suspension, over once the account answered again.
      at(-30, { session: "s-old", ...blocked }),
      at(-10, { session: "s-a" }),
      at(-9.5, { session: "s-a" }),
      at(-9, { session: "s-a", status: 400, err: "Prompt is too long" }),
      at(-5, { session: "s-b", callerKeyId: "k2", callerKeyName: "K2", stop: "refusal" }),
      at(-4.5, {
        session: "s-b",
        callerKeyId: "k2",
        callerKeyName: "K2",
        status: 400,
        err: "The provider refused this request",
      }),
      at(-3, { session: "s-other", providerAccount: "y@b" }),
      at(-1, {}),
      at(0, { session: "s-c", ...blocked }),
      at(1 / 12, { session: "s-c", ...blocked, handed_on: true }),
      at(1 / 6, { session: "s-after", ...blocked }),
    ]);
    const call = caller(ledger, { recordings: "", settingsFile: "" });
    const stamp = (h) => modelStamp(T + h * HOUR, ledger.clock);

    const list = await call({ mode: "suspension" });
    assert.equal(list.suspendedAccountCount, 1);
    assert.deepEqual(list.suspendedAccounts[0], {
      account: "x@a",
      provider: "Claude",
      suspendedAt: stamp(0),
      lastSuspendedFailure: stamp(1 / 6),
      failedRequests: 2,
      triesHandedOn: 1,
      stillSuspended: true,
      earlierSuspensions: 1,
    });
    assert.equal(summarizeToolResult("read_session_content", list), "1 suspended account");

    const res = await call({ mode: "suspension", account: "claude/x@a" });
    assert.deepEqual([res.account, res.suspendedAt, res.earlierSuspensions], ["x@a", stamp(0), [stamp(-30)]]);
    assert.deepEqual(res.window, { start: stamp(-72), end: stamp(0), hours: 72 });
    assert.deepEqual(
      res.sessions.map((s) => s.session),
      ["s-b", "s-a", "s-old", "s-c"],
      "sessions with content signals first, then by requests; none outside the window or on another account",
    );
    assert.deepEqual(res.sessions[0], {
      session: "s-b",
      key: "K2",
      agent: "Claude Code",
      requests: 2,
      first: stamp(-5),
      last: stamp(-4.5),
      models: ["m1"],
      contentRefusals: 1,
      refusalStops: 1,
      failedRequests: 1,
    });
    assert.deepEqual([res.sessions[1].requests, res.sessions[1].key], [3, "K1"]);
    assert.deepEqual(
      [res.sessions[1].contentRefusals, res.sessions[1].failedRequests],
      [undefined, 1],
      "a prompt too long is a failure, not a content refusal",
    );
    assert.deepEqual([res.requests, res.requestsWithoutSession, res.keyCount, res.sessionCount], [8, 1, 2, 4]);
    assert.deepEqual(res.keys, [
      { name: "K1", requests: 6 },
      { name: "K2", requests: 2 },
    ]);
    assert.equal(summarizeToolResult("read_session_content", res), "x@a · 4 sessions before its suspension");

    const wider = await call({ mode: "suspension", account: "x@a", hours: 100 });
    assert.ok(wider.sessions.some((s) => s.session === "early"));
    assert.match(
      (await call({ mode: "suspension", account: "y@b" })).error,
      /No "Account suspended" failure of account y@b/,
    );
    assert.match(
      (await call({ mode: "suspension", account: "claude/nobody" })).error,
      /No account is named "claude\/nobody"/,
    );
  }));

test("read_session_content: find on a line too long to read whole searches each part's start and says so", (t) =>
  withLang("en", async () => {
    const { recordings, settingsFile } = setup(t, "huge");
    const r = rows("huge", 2);
    const tail = `${"z".repeat(PART_CHARS + 1000)} the osprey again`;
    record(recordings, r, (k) => ({
      input: [user(k === 0 ? `an osprey ${"y".repeat(4.3e6)}${tail}` : "osprey on a short line")],
    }));
    const call = caller(ledgerOf(r), { recordings, settingsFile });
    const res = await call({ mode: "find", session: "huge", find: "osprey" });
    assertFits(res, "find on a long line");
    assert.deepEqual(
      res.entries.map((e) => [e.request, e.hits.length]),
      [
        [0, 1],
        [1, 1],
      ],
    );
    assert.match(res.note, /Requests 0 are too long to read whole: only the first 8000 characters/);
  }));

/**
 * One request on a line too long to parse whole (recorded.ts PARSE_BYTES): a question, `n` tool results of `chars`
 * characters each, and the newest question at its end, where agents put it. Its tool results hold more text than the
 * session panel's read of such a line keeps (sessions/recording.ts KEEP_BYTES), so its last parts are left for a later read.
 */
function longLine(t, name, n, chars) {
  const { recordings, settingsFile } = setup(t, name);
  const r = rows(name, 2);
  const tool = (j) => ({ role: "tool", kind: "tool_result", text: `${j} ${"x".repeat(chars)}` });
  record(recordings, r, (k) => ({
    input:
      k === 0
        ? [user("the first question"), ...Array.from({ length: n }, (_, j) => tool(j)), user("the newest question")]
        : [user("the next request")],
  }));
  const lineBytes = fs
    .readdirSync(recordings, { recursive: true })
    .filter((f) => f.endsWith("turns.jsonl"))
    .map((f) => fs.readFileSync(path.join(recordings, f), "utf8").split("\n")[0].length);
  assert.ok(Math.max(...lineBytes) > 4 << 20, "the line is read a chunk at a time");
  return caller(ledgerOf(r), { recordings, settingsFile });
}

test("read_session_content: user_text finds the user text at the end of a line too long to read whole, and names where it stopped reading", (t) =>
  withLang("en", async () => {
    const call = longLine(t, "tail", 64, 70_000);
    const res = await call({ mode: "user_text", session: "tail" });
    assertFits(res, "user_text of a long line");
    assert.deepEqual(
      res.entries.map((e) => [e.request, e.user.map((u) => u.text)]),
      [
        [0, ["the first question", "the newest question"]],
        [1, ["the next request"]],
      ],
    );
    assert.deepEqual([res.next, res.nextPart], [null, undefined]);

    // More parts than the reads of one request keep: the answer stops at that request and nextPart reads on.
    const perPart = USER_TEXT_CHARS + MASK_MARGIN;
    const n = Math.ceil((READ_ON_READS * READ_ON_BYTES) / perPart) + 200;
    const far = longLine(t, "far", n, perPart + 100);
    const first = await far({ mode: "user_text", session: "far" });
    assert.deepEqual(
      first.entries[0].user.map((u) => u.text),
      ["the first question"],
    );
    assert.equal(first.next, 1);
    assert.match(first.nextPart, /^0\.\d+-$/);
    assert.match(
      first.note,
      new RegExp(`Request 0 goes on past this answer: call user_text with part=${first.nextPart}`),
    );
    const rest = await far({ mode: "user_text", session: "far", part: first.nextPart });
    assert.deepEqual(
      rest.entries.map((e) => [e.request, e.user.map((u) => u.text)]),
      [
        [0, ["the newest question"]],
        [1, ["the next request"]],
      ],
    );
    assert.equal(rest.part, first.nextPart);
  }));

test("read_session_content: page names the range of a long request's parts it leaves out, and part=<ref>- reads each of them", (t) =>
  withLang("en", async () => {
    const n = 64;
    const call = longLine(t, "parts", n, 70_000);
    const res = await call({ mode: "page", session: "parts" });
    assertFits(res, "page of a long line");
    const [entry] = res.entries;
    assert.equal(res.entries.length, 1, "the answer ends with the request it stops within");
    assert.equal(res.next, 1);
    const kept = entry.parts.length;
    assert.ok(kept > 1 && kept < 20, `${kept} parts kept`);
    assert.ok(entry.partsNotRead > 0, "the panel's read of the line left parts unread");
    assert.equal(res.nextPart, `0.${kept}-`);
    assert.match(
      res.note,
      new RegExp(
        `Request 0 holds \\d+ more parts than fit, 0\\.${kept}–0\\.\\d+, and ${entry.partsNotRead} parts after them`,
      ),
    );
    assert.match(res.note, new RegExp(`Call page with part=0\\.${kept}- to read request 0 on from there`));

    // Following nextPart reads every part of the request once, in order, to the newest question.
    const seen = entry.parts.map((p) => p.ref);
    let last = entry.parts;
    for (let part = res.nextPart; part; ) {
      const more = await call({ mode: "page", session: "parts", part });
      assertFits(more, `page part ${part}`);
      assert.deepEqual([more.from, more.next, more.entries[0].request], [0, 1, 0]);
      last = more.entries[0].parts;
      seen.push(...last.map((p) => p.ref));
      part = more.nextPart;
    }
    assert.deepEqual(
      seen,
      Array.from({ length: n + 2 }, (_, j) => `0.${j}`),
    );
    assert.equal(last[last.length - 1].text, "the newest question");
    assert.equal(
      (await call({ mode: "page", session: "parts", part: "0.66-" })).error,
      "This part could not be read again.",
    );
    assert.match((await call({ mode: "page", session: "parts", part: "0.x" })).error, /Give part as a ref/);
  }));

test("read_session_content: a request past the end of the recording is named as such", (t) =>
  withLang("en", async () => {
    const { recordings, settingsFile } = setup(t, "end");
    const r = rows("end", 2);
    record(recordings, r, (k) => ({ input: [user(`Question ${k}`)] }));
    const call = caller(ledgerOf(r), { recordings, settingsFile });
    const past = /^Request 5 is past the end: this session has 2 recorded requests, numbered from 0\.$/;
    assert.match((await call({ mode: "find", session: "end", find: "Question", from: 5 })).error, past);
    assert.match((await call({ mode: "user_text", session: "end", from: 5 })).error, past);
    assert.match((await call({ mode: "page", session: "end", from: 5 })).error, past);
    assert.match((await call({ mode: "page", session: "end", part: "5.0" })).error, past);
    assert.equal((await call({ mode: "find", session: "end", find: "Question", from: 1 })).hits, 1);
  }));
