// The magpie client's answers: the gateway's model list, and the errors a call to magpie ends in.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withLang } from "../src/server/lang.ts";
import { ApiError, Magpie } from "../src/server/magpie.ts";

/** A Magpie whose GET answers are taken in turn from `answers`, each `{ status, text }`. */
function answering(answers) {
  const left = [...answers];
  return new Magpie({ get: async () => left.shift() });
}

test("a model list magpie answers with something other than JSON is an error naming /v1/models, and is not kept", async () => {
  const magpie = answering([
    { status: 200, text: "<html>sign in</html>" },
    { status: 200, text: JSON.stringify({ data: [{ id: "m1" }, {}, { id: "m2" }] }) },
  ]);
  await withLang("en", () =>
    assert.rejects(magpie.models(), { message: "/v1/models did not return JSON", status: 502 }),
  );
  assert.deepEqual(await magpie.models(), ["m1", "m2"]);
});

test("a failed model list gives magpie's message, else the start of its answer", async () => {
  const magpie = answering([
    { status: 401, text: JSON.stringify({ error: { message: "invalid key" } }) },
    { status: 502, text: "x".repeat(300) },
  ]);
  await assert.rejects(
    magpie.models(),
    (e) => e instanceof ApiError && e.status === 401 && e.message === "invalid key",
  );
  await assert.rejects(
    magpie.models(),
    (e) => e instanceof ApiError && e.status === 502 && e.message === "x".repeat(200),
  );
});

test("the model list does not move the version of magpie's answers, which views check for changes", async () => {
  const magpie = answering([
    { status: 200, text: JSON.stringify({ data: [{ id: "m1" }] }) },
    { status: 200, text: JSON.stringify({ data: [{ id: "m2" }] }) },
  ]);
  assert.deepEqual(await magpie.models(), ["m1"]);
  magpie.clear();
  assert.deepEqual(await magpie.models(), ["m2"]);
  assert.equal(magpie.version, 0);
  assert.equal(magpie.changedAt.size, 0);
});
