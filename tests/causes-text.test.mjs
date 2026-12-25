// What the Analysis card's line says of a change: how far the metric moved, and which causes it names.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const out = await esbuild.build({
  stdin: {
    contents: `
      import { createElement } from "react";
      import { renderToStaticMarkup } from "react-dom/server";
      import { CauseLine } from "./src/ui/views/CauseLine.tsx";
      export * from "./src/ui/causesText.ts";
      export { setLangSource } from "./src/shared/i18n.ts";
      export const lineHtml = (d, causes) => renderToStaticMarkup(createElement(CauseLine, { d, causes, open: false }));`,
    resolveDir: fileURLToPath(new URL("..", import.meta.url)),
    loader: "tsx",
  },
  bundle: true,
  format: "cjs",
  platform: "node",
  jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"' },
  write: false,
  logLevel: "silent",
});
const bundle = { exports: {} };
new Function("module", "require", out.outputFiles[0].text)(bundle, createRequire(import.meta.url));
const { lineHtml, moveText, namedCauses, partTone, setLangSource } = bundle.exports;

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

/** The line over an analysis of `metric`, as text, with causes of these parts and own figures. */
const lineOf = (lang, metric, before, now, causes) => {
  setLangSource(() => lang);
  const { d, causes: found } = change(metric, before, now);
  const list = causes.map((x, i) => ({
    parts: [{ dim: "model", id: `m${i}`, name: `m${i}`, extra: "" }],
    callsBefore: 20,
    callsNow: 20,
    ...x,
  }));
  return lineHtml({ ...d, dims: { model: "Model" } }, { ...found, list }).replace(/<[^>]*>/g, "");
};

test("a change that rounds to nothing is no change: and one without causes says that no slice stands out", () => {
  const same = "Cache hit rate did not change vs Previous 7d";
  assert.equal(lineOf("en", "hitRate", 0.8, 0.80001, []).trim(), same);
  assert.equal(
    lineOf("en", "failureRate", 0.0003, 0.0004, [{ change: 0.0001, before: 0, now: 0.001 }]).trim(),
    "Failure rate did not change vs Previous 7d",
  );
  // As within a slice whose requests are all alike.
  assert.equal(
    lineOf("en", "cost", 10, 20, []).trim(),
    "Estimated cost rose $10.00 (+100%) vs Previous 7d, with no slice that stands out",
  );
});

test("a cause of an average says what its own figure did where that is not what its part of the change says", () => {
  const cause = (before, now) => lineOf("en", "hitRate", 0.96, 0.95, [{ change: -0.01, before, now }]);
  const said = "Cache hit rate fell 1.0 pp vs Previous 7d: 1.0 pp of it in Model m0";
  assert.equal(cause(0.94, 0.9), `${said} See why`);
  assert.equal(cause(0.94, 0.975), `${said} (itself 94.0% → 97.5%: its share of the whole changed) See why`);
  assert.equal(cause(null, 0.4), `${said} (none before, now 40.0%) See why`);
  assert.equal(cause(0.99, null), `${said} (99.0% before, none now) See why`);
  assert.equal(
    lineOf("zh", "hitRate", 0.96, 0.95, [{ change: -0.01, before: 0.94, now: 0.975 }]),
    "缓存命中率比Previous 7d下降 1.0 百分点，其中 1.0 百分点 来自Model m0（自身 94.0% → 97.5%，变化来自它在总体中的占比） 看原因",
  );
  assert.equal(
    lineOf("en", "cost", 10, 20, [{ change: 10, before: 0, now: 10 }]),
    "Estimated cost rose $10.00 (+100%) vs Previous 7d: $10.00 of it in Model m0 See why",
  );
});

test("two that moved against each other are said in words: what rose and what fell, or raised and lowered an average", () => {
  const own = { before: 10, now: 10 };
  const line = (lang, metric, before, now, parts) =>
    lineOf(
      lang,
      metric,
      before,
      now,
      parts.map((x) => ({ change: x, ...own })),
    );
  assert.equal(
    line("en", "cost", 600, 527.15, [-428.04, 360.14]),
    "Estimated cost fell $72.85 (−12%) vs Previous 7d: Model m0 fell $428.04, Model m1 rose $360.14 See why",
  );
  assert.equal(
    line("zh", "cost", 600, 527.15, [-428.04, 360.14]),
    "估算费用比Previous 7d下降 $72.85（−12%）：Model m0 减少 $428.04，Model m1 增加 $360.14 看原因",
  );
  assert.match(line("en", "cost", 100, 200, [300, 10]), /: Model m0 rose \$300\.00, the rest fell \$200\.00 /);
  assert.match(line("zh", "cost", 100, 200, [300, 10]), /：Model m0 增加 \$300\.00，其余减少 \$200\.00 /);
  assert.match(
    line("en", "failureRate", 0.1, 0.12, [0.05, -0.04]),
    /: Model m0.* raised it by 5\.0 pp, Model m1.* lowered it by 4\.0 pp /,
  );
});
