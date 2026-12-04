// The page's label tables and layout lists (src/ui/constants.ts) against the ids the service uses
// (src/shared/constants.ts), where their types alone do not hold them together.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { FILTERS, METRIC_GROUPS, METRICS, RECORD_SORTS, SESSION_SORTS } from "../src/shared/constants.ts";

/** The page's constants, bundled as the page has them. */
async function pageConstants() {
  const out = await esbuild.build({
    stdin: {
      contents: `export * from "./src/ui/constants.ts";`,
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

test("the metric picker's groups offer each metric of the service once, and the page sorts in the service's order", async () => {
  const page = await pageConstants();
  const offered = METRIC_GROUPS.flatMap((g) => g.metrics);
  assert.equal(new Set(offered).size, offered.length, "a metric is offered twice");
  assert.deepEqual([...offered].sort(), [...METRICS].sort());
  for (const g of METRIC_GROUPS) {
    for (const m of g.columns) assert.ok(METRICS.includes(m), `${g.name}: ${m} is not a metric`);
  }
  assert.deepEqual(
    page.RECORD_SORT_ITEMS.map(([id]) => id),
    [...RECORD_SORTS],
  );
  assert.deepEqual(
    page.SESSION_SORT_ITEMS.map(([id]) => id),
    [...SESSION_SORTS],
  );
});

test("each view's filter buttons are filters, each listed once", async () => {
  const page = await pageConstants();
  for (const [view, { pick, more }] of Object.entries(page.VIEW_FILTERS)) {
    for (const key of [...pick, ...more]) assert.ok(FILTERS.includes(key), `${view}: ${key} is not a filter`);
    assert.equal(new Set([...pick, ...more]).size, pick.length + more.length, `${view} lists a filter twice`);
  }
});
