// A page left open while the plugin is updated keeps its bundle while the service serves another build: what the page
// does with a step or an answer then (src/ui/uiBuild.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

async function pageModule() {
  const out = await esbuild.build({
    stdin: {
      contents: `export * from "./src/ui/uiBuild.ts";`,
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

const OWN = "38dafc1d41662283";
const NEW = "0123456789abcdef";

test("the service serves a new build only when both builds are known and differ", async () => {
  const { servesNewBuild, UI_BUILD } = await pageModule();
  assert.equal(servesNewBuild(OWN, NEW), true);
  assert.equal(servesNewBuild(OWN, OWN), false);
  // A service from before builds were named, and a bundle built without scripts/build.mjs
  assert.equal(servesNewBuild(OWN, undefined), false);
  assert.equal(servesNewBuild(OWN, ""), false);
  assert.equal(servesNewBuild("", NEW), false);
  assert.equal(UI_BUILD, "", "a bundle without the build's mark has no build");
});

test("a step the reader takes loads the new build as a page, unless the AI streams or holds a draft; the page's own update keeps what it shows", async () => {
  const { newBuildAction } = await pageModule();
  const at = (o) => newBuildAction({ own: OWN, served: NEW, mode: "fetch", byReader: true, aiBusy: false, ...o });
  assert.equal(at({}), "load");
  assert.equal(at({ aiBusy: true }), "apply");
  assert.equal(at({ byReader: false }), "keep");
  assert.equal(at({ byReader: false, aiBusy: true }), "keep");
  // The same build, an unknown one, and navigation mode, where every step loads a page, change nothing.
  for (const o of [{ served: OWN }, { served: undefined }, { own: "" }, { mode: "navigate" }]) {
    for (const byReader of [true, false]) assert.equal(at({ ...o, byReader }), "apply", JSON.stringify(o));
  }
});
