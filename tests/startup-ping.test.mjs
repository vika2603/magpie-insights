// How the page finds out whether its fetches reach the service, as it opens under magpie web.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const out = await esbuild.build({
  entryPoints: [fileURLToPath(new URL("../src/ui/transport.ts", import.meta.url))],
  bundle: true,
  format: "esm",
  platform: "neutral",
  write: false,
  logLevel: "silent",
});
const code = `data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString("base64")}`;
let pages = 0;

/** The mode found when the pings end as `ends` tell, each after so many ms and with an answer or none, and their count. */
async function found(t, ends) {
  let now = 0;
  let sent = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.method(globalThis, "fetch", async () => {
    const [ms, answered] = ends[sent++];
    now += ms;
    if (!answered) throw new TypeError("Failed to fetch");
    return new Response("", { status: 403 });
  });
  globalThis.window = { location: { protocol: "https:", pathname: "/_magpie/plugin/x/_magpie/service/" } };
  t.after(() => delete globalThis.window);
  // The mode is found once a page.
  const { initTransport, mode } = await import(`${code}#${++pages}`);
  initTransport("token", "en", () => "");
  return [await mode(), sent];
}

test("the startup ping is sent again when its connection was lost, not when it was refused", async (t) => {
  assert.deepEqual(await found(t, [[40, true]]), ["fetch", 1], "any answer will do");
  assert.deepEqual(await found(t, [[40, false]]), ["navigate", 1]);
  assert.deepEqual(
    await found(t, [
      [4000, false],
      [600, true],
    ]),
    ["fetch", 2],
  );
  assert.deepEqual(
    await found(t, [
      [4000, false],
      [40, false],
    ]),
    ["navigate", 2],
    "refused once connected",
  );
});

test("a page whose connection is lost keeps fetching, as a page load that fails would take it away", async (t) => {
  assert.deepEqual(await found(t, Array(2).fill([4000, false])), ["fetch", 2]);
});
