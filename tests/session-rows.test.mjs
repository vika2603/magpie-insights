// The rows a session's conversation is drawn as (src/ui/components/sessionRows.ts), and the words a find looks for.
import assert from "node:assert/strict";
import { test } from "node:test";
import { termsOf } from "../src/shared/session.ts";
import {
  buildRows,
  foldRuns,
  showsPlace,
  splitMessage,
  toolSummary,
  toolsOf,
} from "../src/ui/components/sessionRows.ts";

const part = (at, role, kind, more = {}) => ({ at, role, kind, text: `${kind} ${at}`, ...more });
const call = (at, name) => part(at, "assistant", "tool_use", { name });
const result = (at) => part(at, "tool", "tool_result");
const user = (at) => part(at, "user", "text");
const answer = (at, more) => part(at, "assistant", "text", more);

test("session rows: a call carries its result, in the order the calls were made, and one not read yet has none", () => {
  const rows = buildRows({ parts: [user(0), call(1, "Read"), call(2, "Bash"), result(3), result(4), call(5, "Edit")] });
  assert.deepEqual(
    rows.map((r) => [r.part.at, r.result?.at]),
    [
      [0, undefined],
      [1, 3],
      [2, 4],
      [5, undefined],
    ],
  );
  assert.deepEqual(
    [3, 4, 5, 6].map((at) => rows.findIndex((r) => showsPlace(r, { at }))),
    [1, 2, 3, -1],
  );
});

test("session rows: a row whose parts did not change is the same object as before, and keeps its key as pages come above", () => {
  const later = [user(4), call(5, "Bash"), result(6)];
  const was = new Map(buildRows({ parts: later }).map((r) => [r.key, r]));
  const rows = buildRows({ parts: [user(0), answer(1), ...later] }, was);
  assert.equal(rows[2], was.get(rows[2].key));
  assert.equal(rows[3], was.get(rows[3].key));
});

test("session rows: a message sent during the reply parts the steps, and leaves the calls their results and every row its key", () => {
  const steps = [user(0), call(1, "Bash"), call(2, "Read"), result(3), result(4), call(5, "Edit"), result(6)];
  const sent = { at: 4, role: "user", kind: "text", text: "Mind the wind", question: 1, midTurn: true };
  const rows = buildRows({ parts: [...steps.slice(0, 4), sent, ...steps.slice(4)] });
  const without = buildRows({ parts: steps });
  assert.deepEqual(
    rows.filter((r) => r.part !== sent).map((r) => [r.key, r.result?.at]),
    without.map((r) => [r.key, r.result?.at]),
  );
  assert.deepEqual(
    foldRuns(rows).map((x) => ("run" in x ? x.rows.map((r) => r.part.at) : x.row.part.text)),
    ["text 0", [1, 2], "Mind the wind", "tool_use 5"],
  );
  assert.equal(
    rows.find((r) => showsPlace(r, { at: 4 })).part.at,
    2,
    "the part at its place, not the message before it",
  );
  assert.equal(rows.find((r) => showsPlace(r, { at: 4, question: 1 })).part, sent);
});

test("session rows: answers name their model at the first and where it changes, in a session of several only", () => {
  const parts = [answer(0, { model: "a" }), answer(1, { model: "a" }), answer(2, { model: "b" })];
  const labels = (all, goesBack) => buildRows({ parts, labels: all, goesBack }).map((r) => r.label);
  assert.deepEqual(labels(true), ["a", undefined, "b"]);
  assert.deepEqual(labels(false), [undefined, undefined, undefined]);
  assert.deepEqual(labels(true, true), [undefined, undefined, "b"], "the first may go on with the model before it");
});

test("session rows: the steps between two messages fold into one item, a step alone stays a row", () => {
  const thinking = part(1, "assistant", "thinking");
  const parts = [user(0), thinking, call(2, "mcp__docs__search"), result(3), call(4, "Bash"), result(5), answer(6)];
  const items = foldRuns(buildRows({ parts: [...parts, call(7, "Bash"), result(8), user(9)] }));
  assert.deepEqual(
    items.map((x) => ("run" in x ? x.rows.map((r) => r.part.at) : x.row.part.at)),
    [0, [1, 2, 4], 6, 7, 9],
  );
  const { rows: steps } = items[1];
  assert.deepEqual(toolsOf(steps), [
    { name: "search", n: 1 },
    { name: "Bash", n: 1 },
  ]);
  assert.deepEqual(toolsOf([...steps, steps[2]])[0], { name: "Bash", n: 2 }, "the tool that ran most is first");
});

test("session rows: what an agent puts before a message and the subagents begun together fold into a line each", () => {
  const says = (at, text) => ({ at, role: "user", kind: "text", text });
  const sub = (id) => ({ at: 1, role: "assistant", kind: "subagent", text: "", sub: { id } });
  const parts = [
    { at: 0, role: "system", kind: "context", name: "System prompt", text: "rules" },
    says(0, "<system-reminder>\nthe user's own rules\n</system-reminder>"),
    says(0, "# AGENTS.md instructions for /work\n\n<INSTRUCTIONS>more\n</INSTRUCTIONS>"),
    says(0, "<system-reminder>today</system-reminder>\nMend the net"),
    sub("a"),
    sub("b"),
    { at: 1, role: "user", kind: "context", name: "compaction", text: "what was said before" },
    answer(2),
    sub("c"),
  ];
  assert.deepEqual(
    foldRuns(buildRows({ parts })).map((x) => ("run" in x ? [x.run, x.rows.length] : x.row.part.kind)),
    [["contexts", 3], "text", ["subagents", 2], "context", "text", "subagent"],
  );
  const among = [
    call(0, "Bash"),
    result(1),
    parts[1],
    call(2, "Read"),
    says(3, "Describe your most recent action in 3-5 words."),
    answer(4),
  ];
  assert.deepEqual(
    foldRuns(buildRows({ parts: among })).map((x) => ("run" in x ? [x.run, x.rows.length] : x.row.part.kind)),
    [["steps", 4], "text"],
    "one that comes among steps goes with them",
  );
  assert.deepEqual(splitMessage(parts[3].text), {
    own: "Mend the net",
    put: "<system-reminder>today</system-reminder>",
  });
  const image = { at: 0, role: "user", kind: "image", text: "" };
  const shown = [says(0, "See this"), says(0, '<image name=[Image #1] path="/tmp/a.png">'), image, says(0, "</image>")];
  assert.deepEqual(
    buildRows({ parts: shown }).map((r) => r.part.kind),
    ["text", "image"],
  );
  assert.deepEqual(splitMessage("Is <b>this</b> bold?"), { own: "Is <b>this</b> bold?", put: "" });
});

test("session rows: a call's line is the telling part of its input, also of one cut short", () => {
  assert.equal(toolSummary('{"description":"Run it","command":"pnpm  test\\n --all"}'), "pnpm test --all");
  assert.equal(toolSummary('{"file_path":"/a/b.ts","old_string":"x'), "/a/b.ts");
  assert.equal(toolSummary("plain words"), "plain words");
  assert.equal(toolSummary(`{"command":"${"x".repeat(300)}"}`).length, 140);
});

test("a find looks for each word, and for words in quotes side by side, in any case", () => {
  assert.deepEqual(termsOf('  Mend "The  NETS" mend'), ["mend", "the nets"]);
  assert.deepEqual(termsOf('an "open quote'), ["an", "open", "quote"]);
  assert.deepEqual(termsOf(' "" '), []);
});
