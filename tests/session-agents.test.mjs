// What each agent of a session cost: the main one and its subagents, by what Claude Code notes they were started to do.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createMagpieSessions } from "../src/server/sessions/magpie.ts";
import { AGENTS_LISTED } from "../src/server/sessions/turns.ts";
import { createSessionReader } from "../src/server/sessions.ts";
import { HOUR, ledgerOf, req } from "./fixtures.mjs";
import { writeFakeMagpie } from "./session-fixture.ts";

const KEY = `sk-${"q7rt".repeat(6)}`;

function setup(t, { rows, agent = "claude", remote = false }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insights-agents-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const parts = [{ role: "user", kind: "text", text: "Mend the net" }];
  const { bin, calls } = writeFakeMagpie(dir, { [`${agent}:s1`]: { path: path.join(dir, "s1.jsonl"), parts } });
  const magpie = { remote };
  const ledger = ledgerOf(rows);
  let shown = true;
  const read = createSessionReader({
    magpie,
    ledger: () => ledger,
    showText: () => shown,
    sessions: createMagpieSessions({ bin, magpie }),
    sources: { recordings: "", settingsFile: "" },
  });
  const of = (answer) => async (q) => {
    const r = await answer(new URLSearchParams(q));
    return { status: r.status, ...r.body };
  };
  const note = (file, text) => {
    const at = path.join(dir, "s1", "subagents", file);
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.writeFileSync(at, text);
  };
  return { calls, note, read: of(read), agents: of(read.agents), hide: () => (shown = false) };
}

const start = Date.now() - 5 * HOUR;
const at = (minute, cost, more = {}) =>
  req(start + minute * 60_000, {
    agent: "claude",
    session: "s1",
    model: "m-big",
    in: 100,
    out: 20,
    cache_read: 3,
    cache_write: 4,
    cost,
    ...more,
  });

test("session agents: the main agent, then its subagents by cost, come to the whole session, tries handed on and requests without a price included", async (t) => {
  const { read, agents } = setup(t, {
    rows: [
      at(0, 1),
      at(1, 2, { subagent: "same-prefix-a", handed_on: true }),
      at(2, 4, { subagent: "same-prefix-a", model: "m-small" }),
      at(3, 8, { subagent: "same-prefix-b" }),
      at(4, 0, { subagent: "same-prefix-b", priced: false }),
      at(5, 0, { subagent: "same-prefix-b", rejected: true }),
      at(6, 16),
      at(7, 32, { session: "s2", subagent: "same-prefix-a" }),
    ],
  });
  const got = await agents("id=s1");
  assert.deepEqual(
    got.agents.map((x) => [x.id, x.cost, x.requests, x.tokens, x.unpriced, x.models]),
    [
      ["", 17, 2, 254, 0, ["m-big"]],
      ["same-prefix-b", 8, 2, 381, 1, ["m-big"]],
      ["same-prefix-a", 6, 1, 254, 0, ["m-small", "m-big"]],
    ],
  );
  assert.equal(got.rest, undefined);
  const { head } = await read("id=s1");
  assert.deepEqual(head.subagents, { n: 2, cost: 14 });
  assert.equal(
    got.agents.reduce((n, x) => n + x.cost, 0),
    head.cost,
  );
  assert.equal(
    got.agents.reduce((n, x) => n + x.requests, 0),
    head.calls,
  );
});

test("session agents: a session of one agent has nothing to tell apart", async (t) => {
  const alone = setup(t, { rows: [at(0, 1), at(1, 2)] });
  assert.equal((await alone.read("id=s1")).head.subagents, undefined);
  const worker = setup(t, { rows: [at(0, 1, { subagent: "a1" }), at(1, 2, { subagent: "a1" })] });
  assert.equal((await worker.read("id=s1")).head.subagents, undefined);
});

test("session agents: each goes by the task Claude Code notes of it, a workflow's too, with keys masked, and by its id without one or with content turned off", async (t) => {
  const { agents, note, hide, calls } = setup(t, {
    rows: [at(0, 1), ...["a1", "a2", "a3", "a4"].map((subagent, k) => at(k + 1, 8 - k, { subagent }))],
  });
  note("agent-a1.meta.json", JSON.stringify({ agentType: "Explore", description: `Find ${KEY}` }));
  note(
    "workflows/run-1/agent-a2.meta.json",
    JSON.stringify({ agentType: "reviewer", description: "Review the knots" }),
  );
  note("agent-a3.meta.json", '{"agentType":');
  note("agent-a4.meta.json", JSON.stringify({ agentType: 7, description: ["no words"] }));
  note("agent-zz.meta.json", JSON.stringify({ agentType: "Explore", description: "Of no request" }));
  const named = async () => (await agents("id=s1")).agents.map((x) => [x.id, x.task || "", x.type || ""]);
  assert.deepEqual(await named(), [
    ["", "", ""],
    ["a1", "Find sk-***", "Explore"],
    ["a2", "Review the knots", "reviewer"],
    ["a3", "", ""],
    ["a4", "", ""],
  ]);

  hide();
  const before = calls().length;
  assert.deepEqual(
    (await named()).map((x) => x.slice(1).join("")),
    ["", "", "", "", ""],
  );
  assert.equal(calls().length, before);
});

test("session agents: only Claude Code's notes are read, and none of a magpie on another machine", async (t) => {
  for (const other of [{ agent: "codex" }, { remote: true }]) {
    const { agents, note } = setup(t, { rows: [at(0, 1), at(1, 2, { subagent: "a1" })], ...other });
    note("agent-a1.meta.json", JSON.stringify({ agentType: "Explore", description: "Not read" }));
    const got = await agents("id=s1");
    assert.deepEqual(
      got.agents.map((x) => [x.id, x.task, x.cost]),
      [
        ["", undefined, 1],
        ["a1", undefined, 2],
      ],
    );
  }
});

test("session agents: past the most listed the cheapest come together, and an id that is none is refused", async (t) => {
  const n = AGENTS_LISTED + 3;
  const rows = Array.from({ length: n }, (_, k) => at(k / 100, k + 1, { subagent: `a${k}` }));
  const { agents, read } = setup(t, { rows });
  const got = await agents("id=s1");
  assert.equal(got.agents.length, AGENTS_LISTED);
  assert.deepEqual(got.rest, { n: 3, cost: 1 + 2 + 3 });
  assert.equal((await read("id=s1")).head.subagents.n, n);
  assert.equal((await agents("id=")).status, 400);
});
