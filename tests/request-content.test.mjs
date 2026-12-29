// What a request carried, read from magpie's request archive (src/server/archive.ts): found by its routing number among
// the calls begun about then, cut and masked for the page, or why there is nothing.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { requestContent } from "../src/server/archive.ts";
import { answerOf, wordsOf } from "../src/server/requestAnswer.ts";
import { outlineOf } from "../src/server/requestOutline.ts";

const T0 = Date.parse("2026-12-03T23:59:58Z");
const SECRET = `sk-ant-api03-${"a1B2".repeat(12)}`;

/** An archive in a folder of its own, with `put` to keep a call as magpie does. */
function archive(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insights-archive-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const settings = path.join(dir, "settings.json");
  let n = 0;
  const put = (begun, route, request, response) => {
    const at = new Date(begun).toISOString();
    const id = `${at.slice(11, 19).replaceAll(":", "")}-${String(n++).padStart(16, "0")}`;
    fs.mkdirSync(path.join(dir, at.slice(0, 10)), { recursive: true });
    const call = { id: n, ...(route ? { route } : {}), time: at };
    fs.writeFileSync(
      path.join(dir, at.slice(0, 10), `${id}.json`),
      JSON.stringify({ id: `${at.slice(0, 10)}/${id}`, call, request, response }, null, 2),
    );
  };
  const set = (values) => fs.writeFileSync(settings, JSON.stringify(values));
  return {
    put,
    set,
    read: (route, time, message) => requestContent({ archive: dir, settingsFile: settings }, { route, time }, message),
  };
}

const asked = (body) => ({
  method: "POST",
  path: "/v1/messages",
  headers: { "User-Agent": ["boat/1"], Accept: ["a", "b"] },
  body,
  size: body.length,
});
const answered = (body, status = 200) => ({ status, headers: {}, body, size: body.length });

test("a request's content is the archived call of its routing number, whatever others began then, across midnight in UTC", async (t) => {
  const { put, set, read } = archive(t);
  set({ requestArchiveLocal: true });
  put(T0, 7, asked('{"model":"m","messages":[{"role":"user","content":"hello"}]}'), answered('{"ok":true}'));
  put(T0, 8, asked("{}"), answered("{}", 500));
  put(T0 + 1000, 0, asked("{}"), answered("{}"));

  const got = await read(7, T0);
  assert.deepEqual([got.request.head, got.response.head], ["POST /v1/messages", "200"]);
  assert.deepEqual(JSON.parse(got.request.body).messages, [{ role: "user", content: "hello" }]);
  assert.match(got.request.body, /\n {2}"model": "m"/, "laid out to be read");
  assert.deepEqual(got.request.headers, [
    ["User-Agent", "boat/1"],
    ["Accept", "a, b"],
  ]);
  assert.equal((await read(8, T0 + 90_000)).response.head, "500", "a try after a wait in the queue");
  assert.deepEqual(await read(9, T0), { why: "missing" });
  assert.deepEqual(await read(7, T0 + 3_600_000), { why: "missing" }, "another request's time");
});

test("without a copy, magpie's settings say why", async (t) => {
  const { set, read } = archive(t);
  assert.deepEqual(await read(7, T0), { why: "off" }, "no settings");
  set({});
  assert.deepEqual(await read(7, T0), { why: "off" });
  set({ requestArchive: true });
  assert.deepEqual(await read(7, T0), { why: "bucket" });
});

test("a body is masked, cut to what the page shows, and a streamed answer also gives its words", async (t) => {
  const { put, read } = archive(t);
  const stream = [
    "event: content_block_delta",
    'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hel"}}',
    'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"lo"}}',
    "data: [DONE]",
  ].join("\n");
  put(T0, 7, asked(JSON.stringify({ note: `key ${SECRET}`, long: "x".repeat(400_000) })), answered(stream));
  const { request, response } = await read(7, T0 + 100);
  assert.ok(!request.body.includes(SECRET));
  assert.deepEqual([request.cut, request.body.length, request.bytes > 400_000], [true, 300_000, true]);
  assert.deepEqual([response.words, response.cut, response.body], ["Hello", false, stream]);
});

test("the words of a streamed answer are read in each provider's shape, its thinking and tool calls left out", () => {
  const of = (...events) => wordsOf(answerOf(events.map((e) => `data: ${JSON.stringify(e)}`).join("\n\n")));
  assert.equal(
    of({ choices: [{ delta: { content: "a" } }] }, { choices: [{ delta: { tool_calls: [] } }] }, { choices: [] }),
    "a",
  );
  assert.equal(
    of({ type: "response.reasoning_text.delta", delta: "no" }, { type: "response.output_text.delta", delta: "b" }),
    "b",
  );
  assert.equal(of({ type: "content_block_delta", delta: { type: "input_json_delta", partial_json: "{}" } }), "");
  assert.equal(of({ candidates: [{ content: { parts: [{ text: "no", thought: true }, { text: "c" }] } }] }), "c");
});

const brief = (parts) =>
  parts.map((p) => `${p.role} ${p.kind}${p.name ? ` ${p.name}` : ""}: ${p.text.replace(/\s+/g, " ")}`);

test("a request's body is told apart into its parameters, system prompt, tools and messages in each provider's shape", () => {
  const args = { city: "Porto" };
  const shapes = {
    anthropic: {
      system: [{ type: "text", text: "Be brief." }],
      tools: [{ name: "weather", input_schema: {} }],
      messages: [
        { role: "user", content: "Rain?" },
        { role: "assistant", content: [{ type: "tool_use", id: "c", name: "weather", input: args }] },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "c", content: [{ type: "text", text: "Dry." }] }],
        },
      ],
    },
    responses: {
      instructions: "Be brief.",
      tools: [{ type: "function", name: "weather" }],
      input: [
        { role: "user", content: [{ type: "input_text", text: "Rain?" }] },
        { type: "function_call", call_id: "c", name: "weather", arguments: JSON.stringify(args) },
        { type: "function_call_output", call_id: "c", output: "Dry." },
      ],
    },
    chat: {
      tools: [{ type: "function", function: { name: "weather" } }],
      messages: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "Rain?" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "c", function: { name: "weather", arguments: JSON.stringify(args) } }],
        },
        { role: "tool", tool_call_id: "c", content: "Dry." },
      ],
    },
    gemini: {
      systemInstruction: { parts: [{ text: "Be brief." }] },
      tools: [{ functionDeclarations: [{ name: "weather" }] }],
      contents: [
        { role: "user", parts: [{ text: "Rain?" }] },
        { role: "model", parts: [{ functionCall: { name: "weather", args } }] },
        { role: "user", parts: [{ functionResponse: { name: "weather", response: "Dry." } }] },
      ],
    },
  };
  for (const [name, body] of Object.entries(shapes)) {
    const o = outlineOf({ model: "m", max_tokens: 5, ...body });
    assert.deepEqual(
      o.params,
      [
        ["model", "m"],
        ["max_tokens", "5"],
      ],
      name,
    );
    assert.deepEqual(
      o.tools.map((x) => x.name),
      ["weather"],
      name,
    );
    const said = [...brief(o.system), ...o.messages.flatMap((m) => brief(m.parts))].join("\n");
    assert.match(
      said,
      /^system text: Be brief\.\nuser text: Rain\?\nassistant tool_use weather: \{ "city": "Porto" \}\ntool tool_result weather: "?Dry\."?$/,
      name,
    );
  }
  assert.equal(outlineOf({ prompt: "a shape not known" }), null);
  assert.equal(outlineOf("not an object"), null);
});

test("of a long request the last messages are whole and the first show their starts, and any of them is read whole when asked for", async (t) => {
  const { put, read } = archive(t);
  const messages = Array.from({ length: 20 }, (_, k) => ({ role: "user", content: `${k} ${"word ".repeat(10_000)}` }));
  put(T0, 7, asked(JSON.stringify({ messages })), answered("{}"));
  const { outline } = (await read(7, T0)).request;
  assert.deepEqual(
    outline.messages.map((m) => m.at),
    messages.map((_, k) => k),
  );
  assert.equal(outline.messages[19].parts[0].cut, undefined);
  assert.deepEqual([outline.messages[0].parts[0].text.length, outline.messages[0].chars], [300, 50_002]);
  assert.ok(JSON.stringify(outline).length < 600_000);
  const one = (await read(7, T0, 0)).request.outline.messages;
  assert.deepEqual([one.length, one[0].at, one[0].parts[0].cut], [1, 0, undefined]);
  assert.deepEqual((await read(7, T0, 99)).request.outline.messages, []);
});
