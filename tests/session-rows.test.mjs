// The rows a session's conversation is drawn as (src/ui/components/sessionRows.ts), and the words a find looks for.

import assert from "node:assert/strict";
import { test } from "node:test";
import { t } from "../src/shared/i18n.ts";
import { termsOf } from "../src/shared/session.ts";
import {
  answerText,
  askedWords,
  buildRows,
  foldRuns,
  jsonOf,
  laidInput,
  laidResult,
  lastSaid,
  marksIn,
  showsPlace,
  splitMessage,
  startsJson,
  toolSummary,
  toolsOf,
  withoutMarks,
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

test("session rows: the last the model said to each message is told, whatever steps came after it", () => {
  const parts = [
    user(0),
    answer(1),
    call(2, "Bash"),
    answer(3),
    call(4, "Edit"),
    user(5),
    call(6, "Read"),
    user(7),
    answer(8),
  ];
  const items = foldRuns(buildRows({ parts }));
  const at = (goesOn) => {
    const ends = lastSaid(items, goesOn);
    return items.filter((x) => ends.has(x.key)).map((x) => x.row.part.at);
  };
  assert.deepEqual(at(false), [3, 8]);
  assert.deepEqual(at(true), [3], "more may follow the last");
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
    files: [],
  });
  const image = { at: 0, role: "user", kind: "image", text: "" };
  const shown = [says(0, "See this"), says(0, '<image name=[Image #1] path="/tmp/a.png">'), image, says(0, "</image>")];
  assert.deepEqual(
    buildRows({ parts: shown }).map((r) => [r.part.kind, r.images]),
    [["text", 1]],
    "a picture goes with the words it came with",
  );
  assert.deepEqual(
    buildRows({ parts: [image, image, says(1, "See these")] }).map((r) => [r.part.kind, r.images]),
    [["text", 2]],
  );
  assert.deepEqual(
    buildRows({ parts: [image, answer(1)] }).map((r) => r.part.kind),
    ["image", "text"],
  );
  const context = (at) => ({ at, role: "user", kind: "context", text: "The tide is in" });
  const named = (at, name) => ({ ...image, at, pictures: [name] });
  const placed = [
    named(0, "a"),
    context(1),
    says(2, "Like this"),
    call(3, "Paint"),
    result(4),
    context(5),
    named(6, "b"),
  ];
  assert.deepEqual(
    buildRows({ parts: placed }).map((r) => [r.part.kind, r.pictures]),
    [
      ["context", undefined],
      ["text", ["a"]],
      ["tool_use", ["b"]],
      ["context", undefined],
    ],
    "a picture goes with the user's words beside it, else with what the tool before it answered",
  );
  assert.deepEqual(splitMessage("Is <b>this</b> bold?"), { own: "Is <b>this</b> bold?", put: "", files: [] });
});

test("session rows: a call's line is the telling part of its input, also of one cut short", () => {
  assert.equal(toolSummary('{"description":"Run it","command":"pnpm  test\\n --all"}'), "pnpm test --all");
  assert.equal(toolSummary('{"file_path":"/a/b.ts","old_string":"x'), "/a/b.ts");
  assert.equal(toolSummary("plain words"), "plain words");
  assert.equal(toolSummary(`{"command":"${"x".repeat(300)}"}`).length, 140);
});

test("session rows: a tool's input shows its values with their own lines, also one cut short", () => {
  const script = "cat > a.md <<'E'\n# Nets\nE\nls";
  assert.equal(laidInput(JSON.stringify({ command: script })), script);
  assert.equal(
    laidInput(JSON.stringify({ command: script, description: "Write it", timeout: 5000, env: { A: 1 } })),
    `command:\n${script}\n\ndescription: Write it\ntimeout: 5000\nenv: {\n  "A": 1\n}`,
  );
  const cut = JSON.stringify({ file_path: "/a/b.ts", new_string: `one\ntwo "three" ${"x".repeat(20)}` }).slice(0, 52);
  assert.equal(laidInput(cut), 'file_path: /a/b.ts\nnew_string:\none\ntwo "thre');
  assert.equal(laidInput('{"command":"ls a\\'), "ls a");
  assert.equal(laidInput('{"command":"ls a\\\\'), "ls a\\");
  for (const as of ["*** Begin Patch\n+a", "[1, 2]", "{}", ""]) assert.equal(laidInput(as), as);
});

test("session rows: a tool's answer in JSON shows its texts with their own lines, and what is no such JSON as it is", () => {
  const ran = { exit_code: 0, output: 'one\n"two"' };
  const head = "Script completed\nWall time 0.2 seconds\nOutput:";
  assert.equal(laidResult(JSON.stringify(ran)), 'exit_code: 0\noutput:\none\n"two"');
  assert.equal(laidResult(`${head}\n\n${JSON.stringify(ran)}`), `${head}\nexit_code: 0\noutput:\none\n"two"`);
  const two = `${JSON.stringify(ran)}\n${JSON.stringify({ exit_code: 1 })}\ndone`;
  assert.equal(laidResult(`${head}\n${two}`), `${head}\nexit_code: 0\noutput:\none\n"two"\n{"exit_code":1}\ndone`);
  const cut = JSON.stringify({ output: "one\ntwo\nthree" }).slice(0, -4);
  assert.equal(laidResult(`${head}\n${cut}`), `${head}\noutput:\none\ntwo\nthr`);
  assert.equal(laidResult(JSON.stringify([{ type: "text", text: "a\nb" }])), "type: text\ntext:\na\nb");
  assert.equal(laidResult('{"a":[1,2]}'), JSON.stringify({ a: [1, 2] }, null, 2));
  const long = '{"id":12345678901234567890,"text":"a\\nb"}';
  for (const as of [long, '{"a":1}\n{"a":2}', "{ return x;\n}", "[1] a\n[2] b", "a\\nb", ""])
    assert.equal(laidResult(as), as);
});

test("session rows: the line of a script is what it runs, without the names of what it keeps", () => {
  const lineOf = (code) => toolSummary(JSON.stringify({ input: code }));
  assert.equal(lineOf('text(await tools.exec_command({cmd:"git  status\\nls",yield_time_ms:1000}))'), "git status ls");
  assert.equal(
    lineOf('const a = "x"; await tools.exec_command({"cmd": `ls`}); tools.exec_command({cmd:\'pwd\'})'),
    "ls · pwd",
  );
  assert.equal(
    lineOf('await eval(load("sh"))(7,0);\nawait eval(load("run"))("pnpm test \\"a\\"", 20)'),
    'pnpm test "a"',
  );
  assert.equal(lineOf('store("dir", "/tmp/a"); await eval(load("sh"))(String.raw`ls`)'), "/tmp/a · ls");
  const waits = 'text(await tools.write_stdin({session_id:3,chars:""}))';
  assert.equal(lineOf(waits), waits);
  assert.equal(lineOf('const cmd = "no script of tools"'), 'const cmd = "no script of tools"');
});

test("a find looks for each word, and for words in quotes side by side, in any case", () => {
  assert.deepEqual(termsOf('  Mend "The  NETS" mend'), ["mend", "the nets"]);
  assert.deepEqual(termsOf('an "open quote'), ["an", "open", "quote"]);
  assert.deepEqual(termsOf(' "" '), []);
});

test("session rows: a message shows the user's words, without what an agent hands them on in", () => {
  const files = "\n# Files mentioned by the user:\n\n## net.png: /tmp/net.png\n\n## My request for Codex:\nMend it";
  assert.deepEqual(splitMessage(files), {
    own: "Mend it",
    put: "",
    files: [{ name: "net.png", path: "/tmp/net.png" }],
  });
  const reply = JSON.stringify([{ question: "Which net?", answer: "The torn one" }]);
  assert.equal(
    splitMessage(`<send_user_message_question_reply>\n${reply}\n</send_user_message_question_reply>`).own,
    "Which net?\n→ The torn one",
  );
  const meanwhile = "The user sent a new message while you were working:\nPaint it\n\nThis is how Claude Code surfaces";
  assert.equal(splitMessage(meanwhile).own, "Paint it");
  assert.equal(withoutMarks("[Image #3] Mend [Image #4]", 2), "Mend");
  assert.equal(withoutMarks("[Image #3] Mend [Image #4]", 1), "[Image #3] Mend [Image #4]", "one could not be shown");
});

test("session rows: a call with its result takes no other call's", () => {
  const rows = buildRows({
    parts: [{ ...call(0, "Read"), result: result(0) }, call(0, "Bash"), { ...result(1), text: "a boat" }],
  });
  assert.deepEqual(
    rows.map((r) => [r.part.name, r.result.text === "a boat"]),
    [
      ["Read", false],
      ["Bash", true],
    ],
  );
  assert.equal(toolSummary('{"input":"say(\\"hi\\")\\n"}'), 'say("hi")');
});

test("session rows: what Codex says to its own app is left out, and an answer that is nothing else is no row", () => {
  const line = '::browser-complete{title="Done"}';
  assert.deepEqual(
    buildRows({ parts: [answer(0), answer(1, { text: line }), answer(2, { text: `${line}\nMended` })] }).map(
      (r) => r.part.at,
    ),
    [0, 2],
  );
  assert.equal(answerText(`${line}\nMended`).trim(), "Mended");
  assert.equal(answerText("std::vector{1}"), "std::vector{1}");
});

test("session rows: a message told of without its pictures leaves out their marks, and says so where it is nothing else", () => {
  assert.equal(askedWords("[Image #2] why is\n  it cut? [Image #3]"), "why is it cut?");
  assert.equal(askedWords("[Image #27]"), t("Image"));
  assert.equal(askedWords(""), "");
});

test("session rows: a second block of thinking before a call is what the model told the user, and no other is", () => {
  const think = (at, words) => part(at, "assistant", "thinking", { text: words });
  const parts = [think(0, "Hm"), think(0, "I look at the net"), call(0, "Bash"), think(1, "Alone"), call(1, "Bash")];
  const kinds = (of) => buildRows({ parts: of }).map((r) => r.part.kind);
  assert.deepEqual(kinds(parts), ["thinking", "text", "tool_use", "thinking", "tool_use"]);
  assert.deepEqual(kinds([think(0, "Hm"), think(0, "Still"), answer(0)]), ["thinking", "thinking", "text"]);
  const was = new Map(buildRows({ parts }).map((r) => [r.key, r]));
  assert.ok(
    buildRows({ parts }, was).every((r) => r === was.get(r.key)),
    "drawn once",
  );
});

test("an answer that is JSON and nothing else is read as such, whole or in a fence, but not where a number would change", () => {
  assert.deepEqual(jsonOf(' {"findings":[{"line":3}]}\n'), { findings: [{ line: 3 }] });
  assert.deepEqual(jsonOf('```json\n["a"]\n```'), ["a"]);
  for (const text of ["{}", "[]", "[1] See the net", '{"cut":"sho', '{"id":12345678901234567890}', "plain", "3"])
    assert.equal(jsonOf(text), null, text);
  assert.deepEqual(['{"cut":"sho', '[{"a":1', "[1] See", "{x}"].map(startsJson), [true, true, false, false]);
});

test("the marks of a message's pictures are counted, for one whose pictures are gone", () => {
  assert.equal(marksIn("[Image #1] [Image #12] Mend this"), 2);
  assert.equal(withoutMarks("[Image #1] Mend this", marksIn("[Image #1] Mend this")), "Mend this");
});
