// While a view loads, the page shows the range and filters its URL asks for and decides the stored-range
// notice by the first day of that range; it must read the URL as the service does.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { windowOf } from "../src/server/stats.ts";
import { LOCAL_CLOCK, localDate } from "../src/server/util.ts";
import { parseFilter } from "../src/server/views/index.ts";
import { FILTERS } from "../src/shared/constants.ts";

async function pageModule() {
  const out = await esbuild.build({
    stdin: {
      contents: `export { filterParams, requestedFilter } from "./src/ui/urlState.ts"; export { firstDay } from "./src/ui/format.ts";`,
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

test("the range and filters a page asks for read as the service reads them, down to the range's first day", async () => {
  const { filterParams, requestedFilter, firstDay } = await pageModule();
  for (const at of ["2026-12-04T10:30:00", "2026-12-04T19:30:00"]) {
    const now = new Date(at).getTime();
    for (const query of [
      "",
      "period=today",
      "period=yesterday",
      "period=24h",
      "period=7d",
      "period=30d",
      "period=all",
      "period=tonight",
      "period=hours&hours=5",
      "period=hours&hours=100",
      "period=custom&from=2026-11-02&to=2026-11-09&fromAt=08:00",
      "period=day&day=2026-11-20",
      "period=bogus",
      "period=7d&model=m1,m2&callerKey=!k1&provider=",
    ]) {
      const q = new URLSearchParams(query);
      const page = requestedFilter(q);
      const { ui } = parseFilter(q, LOCAL_CLOCK, now);
      const { start } = windowOf(ui, LOCAL_CLOCK, now);
      assert.equal(firstDay(page, now), start ? localDate(0, start, LOCAL_CLOCK) : "", `${at} ${query}`);
      assert.equal(page.range, ui.range, query);
      for (const k of FILTERS) assert.equal(page[k], ui[k], `${query}: ${k}`);
      // A card that reads more for the view shown asks for the same range and filters.
      assert.deepEqual(parseFilter(filterParams(ui), LOCAL_CLOCK, now).ui, ui, query);
    }
  }
});
