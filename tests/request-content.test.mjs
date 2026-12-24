// What a request carried, read from magpie's request archive (src/server/archive.ts): found by its routing number among
// the calls begun about then, cut and masked for the page, or why there is nothing.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { requestContent, streamedText } from "../src/server/archive.ts";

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
  return { put, set, read: (route, time, ms) => requestContent(dir, settings, { route, time, ms }) };
}

const asked = (body) => ({ method: "POST", path: "/v1/messages", headers: {}, body, size: body.length });
const answered = (body, status = 200) => ({ status, headers: {}, body, size: body.length });

test("a request's content is the archived call of its routing number, whatever others began then, across midnight in UTC", async (t) => {
  const { put, set, read } = archive(t);
  set({ requestArchiveLocal: true });
  put(T0, 7, asked('{"model":"m","messages":[{"role":"user","content":"hello"}]}'), answered('{"ok":true}'));
  put(T0, 8, asked("{}"), answered("{}", 500));
  put(T0 + 1000, 0, asked("{}"), answered("{}"));

  const got = await read(7, T0 + 4000, 4000);
  assert.deepEqual([got.request.head, got.response.head], ["POST /v1/messages", "200"]);
  assert.deepEqual(JSON.parse(got.request.body).messages, [{ role: "user", content: "hello" }]);
  assert.match(got.request.body, /\n {2}"model": "m"/, "laid out to be read");
  assert.equal((await read(8, T0 + 90_000, 1000)).response.head, "500", "a try after a wait in the queue");
  assert.deepEqual(await read(9, T0 + 4000, 4000), { why: "missing" });
  assert.deepEqual(await read(7, T0 + 3_600_000, 4000), { why: "missing" }, "another request's time");
});

test("without a copy, magpie's settings say why", async (t) => {
  const { set, read } = archive(t);
  assert.deepEqual(await read(7, T0, 0), { why: "off" }, "no settings");
  set({});
  assert.deepEqual(await read(7, T0, 0), { why: "off" });
  set({ requestArchive: true });
  assert.deepEqual(await read(7, T0, 0), { why: "bucket" });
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
  const { request, response } = await read(7, T0 + 100, 100);
  assert.ok(!request.body.includes(SECRET));
  assert.deepEqual([request.cut, request.body.length, request.bytes > 400_000], [true, 300_000, true]);
  assert.deepEqual([response.words, response.cut, response.body], ["Hello", false, stream]);
});

test("the words of a streamed answer are read in each provider's shape, its thinking and tool calls left out", () => {
  const of = (...events) => streamedText(events.map((e) => `data: ${JSON.stringify(e)}`).join("\n\n"));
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
