// What the Analysis card's line says of a change: how far the metric moved, and which causes it names.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const out = await esbuild.build({
  stdin: {
    contents: `export * from "./src/ui/causesText.ts"; export { setLangSource } from "./src/shared/i18n.ts";`,
    resolveDir: fileURLToPath(new URL("..", import.meta.url)),
    loader: "ts",
  },
  bundle: true,
  format: "esm",
  platform: "neutral",
  write: false,
  logLevel: "silent",
});
const { moveText, namedCauses, partTone, setLangSource } = await import(
  `data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString("base64")}`
);

/** An analysis of `metric` that went from `before` to `now`, with causes of these parts. */
const change = (metric, before, now, parts = []) => ({
  d: { metric, total: { [metric]: now }, compare: { label: "Previous 7d", total: before } },
  causes: {
    before,
    now,
    change: now - before,
    list: parts.map((x) => ({ change: x })),
    rest: now - before - parts.reduce((a, x) => a + x, 0),
  },
});
const text = (lang, ...of) => {
  setLangSource(() => lang);
  const { d, causes } = change(...of);
  return moveText(d, causes);
};

test("the line says how far the metric moved, in its own unit, and by how much of the baseline where it adds up", () => {
  assert.equal(text("en", "cost", 1000, 1678.12), "Estimated cost rose $678.12 (+68%) vs Previous 7d");
  assert.equal(text("en", "calls", 200, 50), "Requests fell 150 (−75%) vs Previous 7d");
  assert.equal(text("en", "hitRate", 0.8, 0.775), "Cache hit rate fell 2.5 pp vs Previous 7d");
  assert.equal(text("en", "avgTtft", 1700, 2100), "TTFT rose 0.4s vs Previous 7d");
  assert.equal(text("en", "cost", 0, 12), "Estimated cost rose $12.00 vs Previous 7d");
  assert.equal(text("en", "errors", 0, 0), "Failed requests did not change vs Previous 7d");
  assert.equal(text("en", "hitRate", 0.8, 0.80001), "Cache hit rate did not change vs Previous 7d");
  assert.equal(text("zh", "cost", 1000, 1678.12), "估算费用比Previous 7d上升 $678.12（+68%）");
});

test("the line names the largest cause, and the largest that moved the other way where the two offset", () => {
  const named = (...of) => {
    const { top, within, counter, elsewhere } = namedCauses("cost", change("cost", ...of).causes);
    return [top.change, within, counter?.change, elsewhere];
  };
  assert.equal(namedCauses("cost", change("cost", 10, 20).causes), null);
  assert.deepEqual(named(0, 100, [90, 5]), [90, true, undefined, 10]);
  assert.deepEqual(
    named(0, 100, [100.001]),
    [100.001, true, undefined, 100 - 100.001],
    "a part that reads as the change is all of it",
  );
  assert.deepEqual(named(0, 100, [90, 20, -10]), [90, true, undefined, 10], "a small fall is left to the list");
  assert.deepEqual(named(0, 100, [90, 60, -50]), [90, false, -50, 10]);
  assert.deepEqual(named(0, 100, [300, -200]), [300, false, -200, -200]);
  assert.deepEqual(named(0, 100, [300, 10]), [300, false, undefined, -200], "small falls elsewhere offset it");
  assert.deepEqual(named(200, 100, [80, -70]), [80, false, -70, -180], "the largest moved against the whole");
  assert.deepEqual(named(100, 100, [50, -50]), [50, false, -50, -50]);
});

test("a rise is amber and a fall green, the other way for a metric whose low values are the bad ones", () => {
  const tone = (metric, part) => partTone({ metric }, part);
  assert.deepEqual([tone("cost", 1), tone("cost", -1)], ["up", "down"]);
  assert.deepEqual([tone("hitRate", 0.1), tone("hitRate", -0.1)], ["down", "up"]);
});
