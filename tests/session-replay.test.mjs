// Agents that send the whole conversation with every request: each part of it is read once, whether magpie kept the
// request whole or only its start and its question.
import assert from "node:assert/strict";
import { test } from "node:test";
import { recordOf } from "../src/server/recorded.ts";
import { isReplayed, replayedTo } from "../src/server/sessions/replay.ts";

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

test("the same words asked again, by an agent that sends only what is new, stay", () => {
  assert.deepEqual(
    fresh([
      { in: [user("Go on")], out: [say("Done")] },
      { in: [user("Go on")], out: [say("Done")] },
    ]),
    [["Go on"], ["Go on"]],
  );
});
