// What a recorded conversation lacks and another copy of it has (src/server/sessions/held.ts, heldReader.ts): what tools
// answered, what was asked, and pictures.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { messagesOf } from "../src/server/requestOutline.ts";
import { filledFrom, Held, Telling } from "../src/server/sessions/held.ts";
import { HeldReader } from "../src/server/sessions/heldReader.ts";
import { saidKey, textInput } from "../src/shared/session.ts";

const PNG = Buffer.from("\x89PNG\r\n\x1a\nnet", "latin1").toString("base64");
const KEY = `sk-${"h3ld".repeat(6)}`;
const image = (data = PNG) => ({ type: "image", source: { type: "base64", media_type: "image/png", data } });
const text = (words) => ({ type: "text", text: words });
const use = (id, input) => ({ type: "tool_use", id, name: "Bash", input });
const result = (id, content) => ({ type: "tool_result", tool_use_id: id, content });
const says = (...content) => ({ role: "assistant", content });
const asks = (...content) => ({ role: "user", content });

function heldOf(messages, o) {
  const held = new Held();
  const telling = new Telling((note) => held.put(note), { known: held.has, ...o });
  let n = 0;
  for (const m of messagesOf({ messages })) telling.take(m, () => `a7.${n++}`);
  return held;
}

const part = (at, role, kind, words, more = {}) => ({ at, role, kind, text: words, ...more });
const call = (at, input) => part(at, "assistant", "tool_use", JSON.stringify(input));

test("a recorded call gets what its tool answered, told by its input and by what was said before it", () => {
  const held = heldOf([
    asks(text("Mend the net")),
    says(text("First look"), use("t1", { command: "ls" }), use("t2", { command: "cat net" })),
    asks(result("t1", "a boat"), result("t2", [text(`torn, ${KEY}`), image()])),
    says(text("Look again"), use("t3", { command: "ls" })),
    asks(result("t3", "a net")),
  ]);
  const { parts, lacks } = filledFrom(
    [
      part(0, "assistant", "text", "First look"),
      call(0, { command: "ls" }),
      call(0, { command: "cat net" }),
      part(1, "assistant", "text", "Look  again"),
      call(1, { command: "ls" }),
    ],
    held,
  );
  assert.deepEqual(
    parts.map((p) => p.result?.text),
    [undefined, "a boat", "torn, sk-***\n[image]", undefined, "a net"],
  );
  assert.deepEqual(parts[2].result.pictures, ["a7.0"]);
  assert.equal(lacks, null);
  const alone = filledFrom([call(4, { command: "ls" })], held);
  assert.deepEqual([alone.parts[0].result, alone.lacks], [undefined, 4], "said twice, with another answer each time");
});

test("an answer the recording has stays, and one too long says how much is left out", () => {
  const held = heldOf([says(use("t1", { command: "ls" })), asks(result("t1", "x".repeat(9000)))]);
  const had = [call(0, { command: "ls" }), part(1, "tool", "tool_result", "a boat")];
  assert.deepEqual(filledFrom(had, held).parts, had);
  const { result: got } = filledFrom([call(0, { command: "ls" })], held).parts[0];
  assert.deepEqual([got.text.length, got.cut], [1200, 7800]);
  assert.equal(held.whole(got.ref).text.length, 9000);
  assert.equal(held.whole("held-0"), null);
});

test("what was asked is told by what the model said next, and pictures go with the words they came with", () => {
  const held = heldOf([
    asks(text("[Image #1] Mend this"), image(), image()),
    says(use("t1", { command: "ls" })),
    asks(
      result("t1", "a boat"),
      text(
        "The user sent a new message while you were working:\n[Image #2] And paint it\n\nThis is how Claude Code surfaces messages",
      ),
      image(),
    ),
    says(text("Painting")),
    asks(text("<task-notification>done</task-notification>")),
    says(text("It is done")),
  ]);
  assert.equal(held.asked.get("", saidKey('{"command":"ls"}')), "[Image #1] Mend this");
  assert.equal(held.asked.get("", "Painting"), "[Image #2] And paint it");
  assert.equal(held.asked.get("", "Itisdone"), "", "nobody asked");
  assert.equal(held.asked.get("", "Sailing"), undefined);
  const { parts } = filledFrom(
    [part(0, "user", "text", "[Image #1] Mend this"), part(1, "user", "text", "[Image #2] And paint it")],
    held,
  );
  assert.deepEqual(
    parts.map((p) => p.pictures),
    [["a7.0", "a7.1"], ["a7.2"]],
  );
});

test("a conversation summed up starts with all that was asked in it, which is no question; the same each round is one", () => {
  const summed = heldOf([asks(text("Mend the net")), asks(text("Paint the boat")), says(text("On with it"))]);
  assert.equal(summed.asked.get("", "Onwithit"), undefined);
  const round = [asks(text("Look for leaks")), says(use("t", { command: "leaks" })), asks(result("t", "none"))];
  const looped = heldOf([...round, says(text("None at noon")), ...round, says(text("None at one"))]);
  assert.equal(looped.asked.get("elsewhere", saidKey('{"command":"leaks"}')), "Look for leaks");
});

test("messages sent one after another are one question, which has the pictures of all of them", () => {
  const held = heldOf([
    asks(text("Mend the net")),
    says(use("t1", { command: "ls" })),
    asks(result("t1", "a boat"), text("[Image #1] It is slow"), image(), text("And it leaks")),
    says(text("Looking")),
  ]);
  const both = held.asked.get(saidKey('{"command":"ls"}'), "Looking");
  assert.equal(both, "[Image #1] It is slow\n\nAnd it leaks");
  const { parts, lacks } = filledFrom(
    [call(0, { command: "ls" }), part(1, "user", "text", both), part(1, "assistant", "text", "Looking")],
    held,
  );
  assert.deepEqual([parts[1].pictures, lacks], [["a7.0"], null]);
});

test("an answer the agent cleared to make room keeps what an earlier copy had of it, and one of several is not guessed", () => {
  const held = new Held();
  const round = (answer) => [
    says(text("Look")),
    says(use("t1", { command: "ls" })),
    asks(result("t1", answer)),
    says(text("Done")),
  ];
  for (const answer of ["a boat", "[Old tool result content cleared]"]) {
    const telling = new Telling((note) => held.put(note));
    for (const m of messagesOf({ messages: round(answer) })) telling.take(m, () => "");
  }
  const page = [part(0, "assistant", "text", "Look"), call(1, { command: "ls" })];
  assert.equal(filledFrom(page, held).parts[1].result.text, "a boat");
  const polled = heldOf([
    ...["a", "b"].flatMap((id) => [says(use(id, { command: "ps" })), asks(result(id, `${id} runs`))]),
    says(use("c", { command: "ps" })),
    asks(result("c", "nothing runs")),
  ]);
  const again = [call(0, { command: "ps" }), call(1, { command: "ps" })];
  assert.equal(filledFrom(again, polled).parts[1].result, undefined, "asked the same twice after the same");
});

test("Codex's calls are recorded as JSON around the text they were given", () => {
  assert.equal(textInput('{"input":"say(\\"hi\\")\\n"}'), 'say("hi")\n');
  assert.equal(textInput('{"input":"say(\\"hi\\'), 'say("hi', "cut within an escape");
  assert.equal(textInput('{"input":"say(1); go'), "say(1); go", "cut short");
  assert.equal(textInput('{"input":"a","mode":"b"}'), '{"input":"a","mode":"b"}');
  const held = new Held();
  const telling = new Telling((note) => held.put(note));
  const input = [
    { type: "custom_tool_call", name: "exec", call_id: "c1", input: 'say("hi")\n' },
    { type: "custom_tool_call_output", call_id: "c1", output: [{ type: "input_text", text: "hi" }] },
  ];
  for (const m of messagesOf({ input })) telling.take(m, () => "");
  assert.equal(filledFrom([call(0, { input: 'say("hi")\n' })], held).parts[0].result.text, "hi");
});

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insights-held-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("the newest archived request of a session is read, not a small one beside it, and gives its pictures", async (t) => {
  const dir = tempDir(t);
  const now = Date.now();
  const put = (route, ago, messages) => {
    const iso = new Date(now - ago).toISOString();
    fs.mkdirSync(path.join(dir, iso.slice(0, 10)), { recursive: true });
    fs.writeFileSync(
      path.join(dir, iso.slice(0, 10), `${iso.slice(11, 19).replaceAll(":", "")}-${route}.json`),
      JSON.stringify({ call: { route }, request: { body: JSON.stringify({ messages }) }, response: {} }),
    );
    return { routeId: route, time: now - ago, subagent: "" };
  };
  const long = "x".repeat(4000);
  const talk = [asks(text("Mend this [Image #1]"), image()), says(text(long), use("t1", { command: "ls" }))];
  const turns = [
    put(1, 9000, talk),
    put(2, 6000, [...talk, asks(result("t1", "a boat"))]),
    put(3, 3000, [asks(text("A title?"))]),
  ];
  const reader = new HeldReader({ archive: dir, settingsFile: "" });
  const { parts } = await reader.fill(
    "s",
    [part(0, "user", "text", "Mend this [Image #1]"), call(1, { command: "ls" })],
    turns,
  );
  const [asked, ls] = parts;
  assert.deepEqual([asked.pictures.length, ls.result.text], [1, "a boat"]);
  const [name] = asked.pictures;
  assert.equal(await reader.read("s", name, turns, undefined), `data:image/png;base64,${PNG}`);
  assert.equal(await reader.read("s", `${name.slice(0, -1)}_`, turns, undefined), null);
  assert.equal(await reader.read("s", name, turns.slice(0, 1), undefined), null, "of another session's request");
  assert.equal((await reader.archived("s", turns)).opened, "Mend this [Image #1]");
  const other = [call(1, { command: "pwd" })];
  const none = await new HeldReader({ archive: "", settingsFile: "" }).fill("s", other, turns);
  assert.deepEqual(none, { parts: other, lacks: null });
});

test("a transcript's pictures are read from the agent's file, each by where its line begins", async (t) => {
  const file = path.join(tempDir(t), "s.jsonl");
  const line = (type, content, more = {}) => JSON.stringify({ type, message: { content }, ...more });
  const prompt = [text("[Image #2] And this"), image(Buffer.from("no picture").toString("base64"))];
  fs.writeFileSync(
    file,
    [
      line("user", [text("[Image #1] Mend 这个"), image()]),
      line("assistant", [use("t1", { command: "shoot" })]),
      line("user", [result("t1", [image(), image()])]),
      JSON.stringify({ type: "attachment", attachment: { type: "queued_command", prompt } }),
    ].join("\n"),
  );
  const s = { id: "s", agent: "claude", file };
  const reader = new HeldReader({ archive: "", settingsFile: "" });
  const parts = await reader.picture(
    [
      part(0, "user", "text", "[Image #1] Mend 这个"),
      part(1, "user", "image", ""),
      call(2, { command: "shoot" }),
      part(3, "tool", "tool_result", "[image]\n[image]"),
      part(4, "user", "text", "[Image #2] And this"),
    ],
    s,
  );
  const names = [parts[0], parts[3], parts[4]].map((p) => p.pictures);
  assert.deepEqual(
    names.map((x) => x.length),
    [1, 2, 1],
  );
  for (const name of names.slice(0, 2).flat())
    assert.equal(await reader.read("s", name, [], s), `data:image/png;base64,${PNG}`);
  assert.equal(await reader.read("s", names[2][0], [], s), null, "what is no picture is not given");
  assert.equal(await reader.read("s", "f999999.0", [], s), null);
  const plain = [part(0, "user", "text", "Mend it")];
  assert.equal(await reader.picture(plain, { ...s, file: "/nowhere" }), plain, "the file is read for pictures alone");
});
