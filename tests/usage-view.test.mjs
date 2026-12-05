import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

// The reader's zone; magpie's stamps below are at +08:00.
process.env.TZ = "UTC";

/** Usage's helpers with the page language set to English: bundled, since page sources import without extensions. */
async function loadUsage() {
  const out = await esbuild.build({
    stdin: {
      contents: `export { activeSpan } from "./src/ui/views/UsageView.tsx"; export { setLangSource } from "./src/shared/i18n.ts";`,
      resolveDir: fileURLToPath(new URL("..", import.meta.url)),
      loader: "ts",
    },
    bundle: true,
    loader: { ".css": "empty" },
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
    write: false,
    logLevel: "silent",
  });
  const m = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString("base64")}`);
  m.setLangSource(() => "en");
  return m;
}

test("a key's active hours show its first and last request in the reader's zone, over hours and over days alike", async () => {
  const { activeSpan } = await loadUsage();
  const first = "2026-12-03T23:30:00+08:00";
  const last = "2026-12-04T07:10:00+08:00";
  assert.equal(activeSpan({ bucket: "hour", first, last }), "12-03 15:30–23:10");
  assert.equal(activeSpan({ bucket: "day", first, last }), "12-03 to 12-03");
  assert.equal(
    activeSpan({ bucket: "hour", first: "2026-12-04T07:00:00+08:00", last: "2026-12-04T09:00:00+08:00" }),
    "12-03 23:00–12-04 01:00",
  );
  assert.equal(activeSpan({ bucket: "day", first, last: null }), "12-03 to 12-03");
  assert.equal(activeSpan({ bucket: "day", first: null, last: null }), "—");
});
