// The message being written to the assistant, which the AI page and the dock share.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createDraft } from "../src/ui/aiDraft.ts";

test("a prompt put in the draft comes after what is written, once however often it is put", () => {
  const draft = createDraft();
  let told = 0;
  const stop = draft.subscribe(() => told++);
  assert.equal(draft.held(), false);
  draft.add("Check magpie");
  assert.equal(draft.get().text, "Check magpie");
  draft.set({ text: "Why is team-a slow?\n" });
  draft.add("Check magpie");
  draft.add("Check magpie");
  assert.equal(draft.get().text, "Why is team-a slow?\n\nCheck magpie");
  assert.equal(told, 3);
  stop();
  draft.set({ text: " \n" });
  assert.equal(told, 3);
  assert.equal(draft.held(), false, "blank text is nothing to lose");
  draft.set({ images: [{ id: "a" }] });
  assert.equal(draft.held(), true);
});
