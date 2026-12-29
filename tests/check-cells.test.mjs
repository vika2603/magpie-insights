// The results of the model checks as cells: which of them belong in one matrix.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const out = await esbuild.build({
  entryPoints: [fileURLToPath(new URL("../src/ui/checkCells.ts", import.meta.url))],
  bundle: true,
  format: "esm",
  write: false,
});
const { blocksOf } = await import(
  `data:text/javascript;base64,${Buffer.from(out.outputFiles[0].contents).toString("base64")}`
);

test("accounts are compared in one matrix only where they share a model, straight or through another account", () => {
  const accounts = new Map();
  const models = new Map();
  const one = (of, id) => of.get(id) ?? of.set(id, { id }).get(id);
  const cells = ["gpt-a openai1", "opus claude1", "gpt-b openai2", "gpt-a relay", "gpt-b relay", "opus claude2"].map(
    (key) => {
      const [model, account] = key.split(" ");
      return { key, model: one(models, model), account: one(accounts, account), effort: "", fast: false };
    },
  );
  assert.deepEqual(
    blocksOf(cells).map((b) => b.map((x) => x.key).sort()),
    [
      ["gpt-a openai1", "gpt-a relay", "gpt-b openai2", "gpt-b relay"],
      ["opus claude1", "opus claude2"],
    ],
  );
});
