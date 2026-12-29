// Agents that send the whole conversation with every request: each part of it is read once, whether magpie kept the
// request whole or only its start and its question.
import assert from "node:assert/strict";
import { test } from "node:test";
import { recordOf } from "../src/server/recorded.ts";
import { isAside, isReplayed, replayedTo } from "../src/server/sessions/replay.ts";

const user = (text) => ({ role: "user", kind: "text", text });
const say = (text) => ({ role: "assistant", kind: "text", text });
const think = (text) => ({ role: "assistant", kind: "thinking", text });
const call = (text) => ({ role: "assistant", kind: "tool_use", name: "exec", text });
const result = (text, more = {}) => ({ role: "tool", kind: "tool_result", text, ...more });
const system = { role: "system", kind: "context", name: "System prompt", text: "rules" };

/** The texts of each request's input that no request before it had. */
function fresh(requests) {
  const read = requests.map((r) => recordOf({ input: r.in, output: r.out ?? [], cut: r.cut, history: r.history }));
  return read.map((rec, k) => {
    const to = replayedTo(rec, read.slice(0, k).reverse());
    return rec.parts.filter((p) => !p.output && p.role !== "system" && !isReplayed(p, to)).map((p) => p.text);
  });
}

test("a request that goes on from the one before has only what came since as new", () => {
  const first = [system, user("rules"), user("Mend the net")];
  const second = [...first, call("ls"), result("a b")];
  assert.deepEqual(
    fresh([
      { in: first, out: [think("hm"), call("ls")] },
      { in: second, out: [say("Done")] },
      { in: [...second, say("Done"), user("And the sail")], out: [say("Sure")] },
    ]),
    [["rules", "Mend the net"], ["a b"], ["And the sail"]],
  );
});

test("another request of the session between two does not have the conversation read again", () => {
  const first = [user("Mend the net")];
  assert.deepEqual(
    fresh([
      { in: first, out: [call("ls")] },
      { in: [user("Give it a title")], out: [say("Nets")] },
      { in: [...first, call("ls"), result("a b")] },
    ]),
    [["Mend the net"], ["Give it a title"], ["a b"]],
  );
});

test("one kept only by its start and its question has the question as new, and without one nothing", () => {
  const start = [user("rules"), user("Mend the net"), call("ls")];
  const cut = (text, gone) => result(text, { cut: gone });
  assert.deepEqual(
    fresh([
      { in: [...start, result("abcdefgh")], out: [call("cat")] },
      { in: [...start, cut("abcdef", 2)], out: [call("pwd")], cut: true },
      { in: [...start, cut("abc", 5), user("And the sail")], out: [call("cd")], cut: true, history: 4 },
      { in: [...start, cut("abcdef", 2)], out: [say("Done")], cut: true },
    ]),
    [["rules", "Mend the net", "ls", "abcdefgh"], [], ["And the sail"], []],
  );
});

test("a word said twice stays in a conversation too long to be kept, its question whole beside the history's start", () => {
  const start = [user("Mend the net"), call("ls")];
  const cut = (n) => result("abcdef".slice(0, n), { cut: 6 - n });
  assert.deepEqual(
    fresh([
      { in: [...start, result("abcdef")], out: [say("One mended")] },
      { in: [...start, cut(4), user("Go on")], out: [say("Two mended")], cut: true, history: 3 },
      { in: [...start, cut(4), user("Go on")], out: [say("All mended")], cut: true, history: 3 },
    ]),
    [["Mend the net", "ls", "abcdef"], ["Go on"], ["Go on"]],
  );
  // Rules and tools that take all the room leave the question alone, with no history told of.
  assert.deepEqual(
    fresh([
      { in: [system, user("Yes")], out: [say("Done")], cut: true },
      { in: [system, user("Yes")], out: [say("Done")], cut: true },
    ]),
    [["Yes"], ["Yes"]],
  );
});

test("history that is not as it was before is given, whatever of its start is known", () => {
  assert.deepEqual(
    fresh([
      { in: [user("Mend the net")], out: [call('{"cmd":"ls"}')] },
      {
        in: [user("Mend the net"), call('{"cmd": "ls"}'), result("abc", { cut: 9 }), user("Now the sail")],
        out: [say("Done")],
        cut: true,
        history: 3,
      },
    ]),
    [["Mend the net"], ['{"cmd": "ls"}', "abc", "Now the sail"]],
  );
});

test("a reminder that goes along with the newest question does not have the last ones read again", () => {
  const note = user("<system-reminder>mind the wind</system-reminder>");
  const ask = (n) => user(`Question ${n}`);
  const requests = [1, 2, 3].map((n) => ({
    in: [...[1, 2].filter((k) => k < n).flatMap((k) => [ask(k), say(`Answer ${k}`)]), note, ask(n)],
    out: [say(`Answer ${n}`)],
  }));
  assert.deepEqual(
    fresh(requests).map((texts) => texts.filter((x) => !x.startsWith("<"))),
    [["Question 1"], ["Question 2"], ["Question 3"]],
  );
});

test("a request the agent made for itself is told by magpie's kind, or by the transcript it has judged", () => {
  const of = (more, text = "Mend the net") => isAside(recordOf({ input: [user(text)], output: [say("no")], ...more }));
  assert.deepEqual(
    ["auto_mode_check_inferred", "guardian", "thread_title", "", "compact", "subagent", "collab_spawn"].map((kind) =>
      of({ kind }),
    ),
    [true, true, true, false, false, false, false],
  );
  assert.equal(of({}, "<transcript>\n"), true);
  const title = "<session>\nMend the net\n</session>\n\nWrite the title in the language of the session.";
  assert.equal(of({}, title), true);
  assert.equal(of({}, `<tools-used-before-summary>none</tools-used-before-summary>\n${title}`), true);
  assert.equal(of({}, "What does <session>1</session> mean in this file?"), false);
});

test("the same words asked again, by an agent that sends only what is new, stay", () => {
  assert.deepEqual(
    fresh([
      { in: [user("Go on")], out: [say("Done")] },
      { in: [user("Go on")], out: [say("Done")] },
    ]),
    [["Go on"], ["Go on"]],
  );
});
