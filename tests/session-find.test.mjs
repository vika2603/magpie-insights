// Words are found in a session, and the list's search finds the session by them, whichever way its conversation is
// read: from its agent's file through magpie, from magpie's recording, or from the request archive.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createMagpieSessions } from "../src/server/sessions/magpie.ts";
import { UnnamedTalks } from "../src/server/sessions/unnamed.ts";
import { createSessionReader } from "../src/server/sessions.ts";
import { requestsView, viewContext } from "../src/server/views/index.ts";
import { HOUR, ledgerOf, req, stubMagpie } from "./fixtures.mjs";
import { recordLine, writeFakeMagpie } from "./session-fixture.ts";

const KEY = `sk-ant-api03-${"a1B2".repeat(12)}`;
const SUB = "agent-a1b2c3";
const said = (role, text) => ({ role, kind: "text", text });
const rules = { role: "system", kind: "context", name: "Rules", text: "Never paint the lighthouse." };

/** The exchanges of a session: what the user said, a step, and what the model said. */
const TALK = [
  ["Paint the lighthouse", "ls lighthouse", "The LightHouse is white now."],
  ["And the pier?", "cat pier", `The pier is "blue & green", its key is ${KEY}`],
  ["Which was first?", "git log", "The lighthouse\nwas first, says the Маяк log."],
];

const exchange = ([ask, step, answer]) => [
  said("user", ask),
  { role: "assistant", kind: "tool_use", name: "Bash", text: JSON.stringify({ command: step }) },
  said("assistant", answer),
];

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insights-find-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sources = {
    recordings: path.join(dir, "gateway-conversations"),
    archive: path.join(dir, "archive"),
    settingsFile: path.join(dir, "settings.json"),
  };
  fs.writeFileSync(sources.settingsFile, JSON.stringify({ gatewayConversations: true, requestArchiveLocal: true }));
  const now = Math.floor(Date.now() / 1000) * 1000;
  const rows = [];
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, text);
  };
  const record = (session, time, input, output, o = {}) => {
    rows.push(req(time + 2, { agent: "claude", session, model: "m1", req: "claude/m1", ...o }));
    const day = new Date(time).toISOString().slice(0, 10);
    write(path.join(sources.recordings, day, session, "turns.jsonl"), recordLine({ session, time, input, output }));
  };
  // Every request sends the rules again and what was said before it.
  TALK.forEach(([ask, step, answer], k) => {
    const before = TALK.slice(0, k).flatMap(exchange);
    record(
      "kept",
      now - HOUR + k * 60_000,
      [rules, ...before, said("user", ask)],
      exchange([ask, step, answer]).slice(1),
    );
  });
  const task = [rules, said("user", "Look for a heron")];
  record("kept", now - HOUR / 2, task, [said("assistant", "One heron, by the pier.")], { subagent: SUB });

  const iso = new Date(now - 60_000).toISOString();
  const messages = TALK.flatMap(([ask, , answer]) => [
    { role: "user", content: ask },
    { role: "assistant", content: answer },
  ]);
  const body = JSON.stringify({ model: "m", system: rules.text, messages });
  rows.push(req(now - 60_000, { route_id: 700, agent: "dsh", agentName: "Harness", session: "" }));
  write(
    path.join(
      sources.archive,
      iso.slice(0, 10),
      `${iso.slice(11, 19).replaceAll(":", "")}-${"700".padStart(16, "0")}.json`,
    ),
    JSON.stringify({
      id: "x",
      call: { id: 1, route: 700 },
      request: { method: "POST", path: "/v1/messages", headers: {}, body, size: body.length },
      response: { status: 200, headers: {}, body: "" },
    }),
  );

  const parts = TALK.flatMap(exchange);
  rows.push(req(now - HOUR, { agent: "claude", session: "filed", model: "m1", req: "claude/m1" }));
  const { bin } = writeFakeMagpie(path.join(dir, "bin"), { "claude:filed": { title: "Filed", parts } });

  const ledger = ledgerOf(rows);
  const magpie = { remote: false };
  const showText = () => true;
  const sessions = createMagpieSessions({ bin, magpie });
  const talks = new UnnamedTalks({ source: sources, readable: () => true });
  const read = createSessionReader({ magpie, ledger: () => ledger, showText, sessions, talks, sources });
  const list = (q) =>
    requestsView(viewContext(stubMagpie(), ledger, new URLSearchParams("view=requests&period=7d")), {
      mode: "sessions",
      q,
      sessions: { sessions, showText, talks, said: read.said },
    });
  return { read, talks, ledger, list };
}

test("every place of a session that has the words is found, whichever way the session is read", async (t) => {
  const { read, talks, ledger } = setup(t);
  await talks.look(ledger);
  for (const [id, source] of [
    ["filed", "cli"],
    ["kept", "recording"],
    [talks.idOf(700), "archive"],
  ]) {
    const page = (await read(new URLSearchParams({ id, end: "1" }))).body;
    assert.equal(page.source, source, id);
    const find = async (words) => {
      const { status, body } = await read.find(new URLSearchParams({ id, src: source, find: words }));
      assert.equal(status, 200, JSON.stringify(body));
      const texts = body.hits.map((x) => {
        const p = page.parts.find((y) => (x.ref === undefined ? y.at === x.at : y.ref === x.ref));
        assert.ok(p, `${source}: ${JSON.stringify(x)} is a part of the page`);
        return p.text.replace(/\s+/g, " ").slice(0, 20);
      });
      return [texts.filter((_, k) => !body.hits[k].step), texts.filter((_, k) => body.hits[k].step).length];
    };
    const steps = source === "archive" ? 0 : 1;
    assert.deepEqual(
      await find("lighthouse"),
      [["Paint the lighthouse", "The LightHouse is wh", "The lighthouse was f"], steps],
      `${source}: in any case, once each, and not in the rules`,
    );
    assert.deepEqual(await find('"lighthouse was"'), [["The lighthouse was f"], 0], `${source}: over a line's end`);
    assert.deepEqual(await find('green "blue &"'), [['The pier is "blue & '], 0], source);
    assert.deepEqual(await find(KEY.slice(0, 30)), [[], 0], `${source}: not by a key it does not show`);
    assert.deepEqual(await find("heron"), [[], 0], `${source}: a subagent's words are not the session's own`);
  }
  const own = await read.find(new URLSearchParams({ id: "kept", src: "recording", agent: SUB, find: "heron" }));
  assert.deepEqual(own.body.hits.length, 2, "but are found in its own conversation");
  assert.equal((await read.find(new URLSearchParams({ id: "kept", find: "-x" }))).status, 400);
});

test("a session opens at words the list found, in a recording too", async (t) => {
  const { read } = setup(t);
  const page = (await read(new URLSearchParams({ id: "kept", find: "lighthouse" }))).body;
  assert.deepEqual([page.source, page.found], ["recording", true]);
  assert.match(page.parts.find((p) => p.ref === page.hitRef).text, /was first/, "the newest place");
  const none = (await read(new URLSearchParams({ id: "kept", find: "walrus" }))).body;
  assert.deepEqual([none.source, none.found, none.next], ["recording", false, null]);
});

test("the list's search finds what was said in every session, and by which subagent", async (t) => {
  const { talks, list } = setup(t);
  const found = async (q) => {
    const d = await list(q);
    assert.equal(d.said.searched, true);
    return Object.fromEntries(d.sessions.map((s) => [s.id, s.passage && [s.passage.match, s.passage.agent]]));
  };
  await list("");
  const talk = talks.idOf(700);
  assert.ok(talk);
  assert.deepEqual(await found("LIGHTHOUSE first"), {
    filed: ["lighthouse", undefined],
    kept: ["lighthouse", undefined],
    [talk]: ["lighthouse", undefined],
  });
  assert.deepEqual(
    Object.keys(await found("маяк")).sort(),
    ["filed", "kept", talk].sort(),
    "in any case of any script",
  );
  assert.deepEqual(await found("heron"), { kept: ["heron", SUB] });
  assert.deepEqual(await found("never paint"), {}, "the rules are nobody's words");
  const { kept, [talk]: other } = await found(KEY.slice(0, 30));
  assert.deepEqual([kept, other], [undefined, undefined], "nor is a key found that is not shown");
});
