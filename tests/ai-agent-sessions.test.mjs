// inspect_agent_sessions: the sessions of the agents on this computer listed, found by what was said in them, read and
// added up; and what it leaves out while conversation content is off. The conversations are made up.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { withLang } from "../src/server/lang.ts";
import { createMagpieSessions } from "../src/server/sessions/magpie.ts";
import { createSessionReader } from "../src/server/sessions.ts";
import { executeReadTool } from "../src/server/tools/index.ts";
import { forgetSessionText, privacyRefusal } from "../src/server/web/privacy.ts";
import { fakeCli } from "./fake-cli.mjs";
import { DAY, ledgerOf, req, stubMagpie } from "./fixtures.mjs";
import { conversation, writeFakeMagpie } from "./session-fixture.ts";

const said = (text) => [{ role: "user", kind: "text", text }];

function setup(t, { show = () => true, bin: given, ...options } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insights-agent-sessions-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = Date.now();
  const cli = writeFakeMagpie(
    dir,
    {
      "claude:both": {
        title: "Paint the harbour",
        cwd: "/home/ada/work/boats",
        last: now - 60000,
        parts: conversation(12),
      },
      "codex:never": {
        title: "Sort the shells",
        cwd: "/home/ada/beach",
        last: now - 2 * DAY,
        models: [{ model: "m-big", cost: 0.5 }],
        parts: said("Where is the lighthouse of Porthcurno drawn?"),
      },
    },
    [],
    options,
  );
  const bin = given ?? cli.bin;
  const ledger = ledgerOf([
    req(now - 60000, { agent: "claude", session: "both", model: "m1", cost: 3, callerKeyName: "Desk" }),
    req(now - 60 * DAY, { agent: "claude", session: "past", model: "m1", cost: 9 }),
  ]);
  const magpie = stubMagpie();
  const local = createMagpieSessions({ bin, magpie });
  const sources = { recordings: "", settingsFile: "" };
  const sessions = createSessionReader({ magpie, ledger: () => ledger, showText: show, sessions: local, sources });
  return (args) =>
    withLang("en", () => executeReadTool("inspect_agent_sessions", args, { magpie, ledger, bin, sessions }));
}

const ids = (res) => res.sessions.map((s) => s.session);

test("inspect_agent_sessions lists the ledger's sessions and those that never went through the gateway, by days, folder and model", async (t) => {
  const run = setup(t);
  const week = await run({ mode: "list", days: "7" });
  assert.deepEqual([week.total, week.costUsd, ids(week)], [2, 3.5, ["both", "never"]]);
  const { last, ...both } = week.sessions[0];
  assert.deepEqual(both, {
    session: "both",
    title: "Paint the harbour",
    agent: "Claude Code",
    folder: "work/boats",
    model: "m1",
    key: "Desk",
    requests: 1,
    costUsd: 3,
  });
  assert.match(last, /^\d{4}-/);
  assert.equal(week.sessions[1].notThroughGateway, true);
  assert.match(week.notes.join(" "), /estimate from the transcript/);
  assert.deepEqual(ids(await run({ mode: "list" })), ["both"], "today by default");
  assert.deepEqual(ids(await run({ mode: "list", days: "all", sort: "cost" })), ["past", "both", "never"]);
  assert.deepEqual(ids(await run({ mode: "list", days: "7", folder: "BEACH" })), ["never"]);
  const one = await run({ mode: "list", days: "all", model: "m1", limit: 1 });
  assert.deepEqual([one.total, ids(one)], [2, ["both"]]);
  assert.match(one.notes.join(" "), /1 more match/);
  assert.match((await run({ mode: "list", days: "soon" })).error, /Invalid days/);
});

test("inspect_agent_sessions finds sessions by what was said, whose words may then not go to the web", async (t) => {
  t.after(forgetSessionText);
  const run = setup(t);
  const res = await run({ mode: "search", find: "lighthouse porthcurno" });
  assert.deepEqual(ids(res), ["never"]);
  assert.match(res.sessions[0].said, /lighthouse of Porthcurno/);
  const sent = await privacyRefusal("Where is the lighthouse of Porthcurno drawn?", "query", stubMagpie());
  assert.match(sent ?? "", /a passage of a session's conversation/);
  assert.deepEqual(ids(await run({ mode: "search", find: "harbour" })), ["both"], "a title has the words");
  const none = await run({ mode: "search", find: "zeppelin" });
  assert.equal(none.total, 0);
  assert.match(none.notes.join(" "), /transcripts of the agents magpie may read/);
  assert.match((await run({ mode: "search" })).error, /Give the words to find/);
});

test("inspect_agent_sessions reads a conversation a page at a time, or from the message that has the words", async (t) => {
  const run = setup(t);
  const seen = [];
  let from = 0;
  for (let page = 0; from !== null; page++) {
    assert.ok(page < 20, "it comes to an end");
    const res = await run({ mode: "show", sessionRef: "claude:both", from });
    assert.ok(JSON.stringify(res).length < 12000);
    seen.push(...res.parts.map((p) => p.at));
    from = res.next;
  }
  assert.deepEqual(seen, [...Array(60).keys()], "every part once, in order");
  const found = await run({ mode: "show", sessionRef: "both", find: "step 9 change" });
  assert.ok(found.parts.some((p) => /what does step 9 change/.test(p.text)));
  assert.match((await run({ mode: "show", sessionRef: "both", find: "zeppelin" })).notes[0], /No part has "zeppelin"/);
  assert.match((await run({ mode: "show", sessionRef: "claude:gone" })).error, /no session/);
  assert.match((await run({ mode: "show", sessionRef: "--all" })).error, /invalid session ID/);
});

test("inspect_agent_sessions with content off lists sessions without titles, and neither searches nor reads them", async (t) => {
  const run = setup(t, { show: () => false });
  const list = await run({ mode: "list", days: "7" });
  assert.deepEqual([ids(list), list.sessions[0].title], [["both", "never"], undefined]);
  assert.match(list.notes[0], /Titles are left out/);
  assert.match((await run({ mode: "search", find: "lighthouse" })).error, /turned off in the plugin settings/);
  assert.match((await run({ mode: "show", sessionRef: "both" })).error, /turned off in the plugin settings/);
});

test("inspect_agent_sessions adds up the transcripts' tokens and cost by folder", async (t) => {
  const answer = { days_used: 1, folders: [{ name: "/work", cost: 2 }] };
  const { bin } = fakeCli(t, { "sessions --days 7 --json --folder boats": JSON.stringify(answer) });
  const run = setup(t, { bin });
  const res = await run({ mode: "totals", days: "7", folder: "boats" });
  assert.deepEqual(res.totals, answer);
});
