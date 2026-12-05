// The Analysis view's cells and notes: how its split table shades cells, and what its ⋯ and ⓘ notes say.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

async function pageModule() {
  const out = await esbuild.build({
    stdin: {
      contents: `export * from "./src/ui/analysisCells.ts"; export { setLangSource } from "./src/shared/i18n.ts";`,
      resolveDir: fileURLToPath(new URL("..", import.meta.url)),
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    platform: "neutral",
    write: false,
    logLevel: "silent",
  });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString("base64")}`);
}

const { cardNotes, cellKey, heatSteps, readingNotes, setLangSource } = await pageModule();
setLangSource(() => "en");

const cols = [{ id: "a" }, { id: "b" }];
const row = (id, a, b) => ({ id, stat: {}, cells: { a, b } });

test("cells shade in five steps by rank, leaving out those of under 10 requests and under 1% of the largest", () => {
  const d = { metric: "cost", columns: cols };
  const rows = [
    row("r1", { calls: 20, cost: 10 }, { calls: 20, cost: 5 }),
    row("r2", { calls: 5, cost: 100 }, { calls: 20, cost: 0.05 }),
  ];
  const heat = heatSteps(d, rows, "value", false);
  assert.deepEqual(Object.fromEntries(heat), { [cellKey("r1", "a")]: 5, [cellKey("r1", "b")]: 3 });
});

test("where low is notable the lowest cell is the darkest, a zero included", () => {
  const d = { metric: "hitRate", columns: cols };
  const rows = [
    row("r1", { calls: 20, hitRate: 0.9 }, { calls: 20, hitRate: 0.5 }),
    row("r2", { calls: 5, hitRate: 0.1 }, { calls: 20, hitRate: 0 }),
  ];
  const heat = heatSteps(d, rows, "value", true);
  assert.deepEqual(Object.fromEntries(heat), {
    [cellKey("r2", "b")]: 5,
    [cellKey("r1", "b")]: 4,
    [cellKey("r1", "a")]: 2,
  });
});

test("the card's notes add the rows merged into Other and the cost without a project folder only when there are some", () => {
  const base = { rowDim: "model", colDim: "", rows: [], columns: [], rowsCut: 0 };
  const [retry] = cardNotes(base, 10);
  assert.match(retry, /^A retried request counts once/);
  assert.deepEqual(cardNotes(base, 10), [retry]);
  const cut = cardNotes({ ...base, rowsCut: 3 }, 10);
  assert.equal(cut[1], "3 more rows are merged into Other to keep this page small; Copy CSV has every row.");
  const folder = cardNotes({ ...base, rowDim: "folder", rows: [{ id: "", stat: { cost: 2.5 } }] }, 10);
  assert.match(folder[1], /^25\.0% of the cost has no known project folder/);
  assert.equal(cardNotes({ ...base, rowDim: "folder", rows: [{ id: "", stat: { cost: 2.5 } }] }, 0).length, 1);
});

test("the reading notes explain shades only for a split table, and folding only for rows that fold", () => {
  const split = readingNotes({ metric: "cost", rowDim: "model", colDim: "provider", all: false });
  assert.equal(split.length, 3);
  assert.match(split[0], /^Shades rank the cells in five steps/);
  assert.match(split[1], /^Amber marks/);
  assert.equal(
    split[2],
    "Rows under 1% of the total Estimated cost fold away, and at most 15 show until you open the rest.",
  );
  // A ratio ranks its rows by cost, so its fold names cost.
  assert.match(readingNotes({ metric: "hitRate", rowDim: "model", colDim: "", all: false })[1], /total Estimated cost/);
  assert.equal(readingNotes({ metric: "cost", rowDim: "day", colDim: "", all: false }).length, 1);
  assert.equal(readingNotes({ metric: "cost", rowDim: "model", colDim: "", all: true }).length, 1);
});
