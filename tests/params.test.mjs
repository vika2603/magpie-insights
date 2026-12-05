// The view an address opens. Usage was once the Overview page, so addresses made on that page open Usage,
// read alike by the service, both view caches, Back and Forward and the page's remembered tabs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { DEFAULT_VIEW, VIEW_IDS } from "../src/shared/constants.ts";
import { resolveView, viewDataKey } from "../src/shared/params.ts";

const q = (search) => new URLSearchParams(search);

async function pageModule() {
  const out = await esbuild.build({
    stdin: {
      contents: `export { nextHref } from "./src/ui/urlState.ts";`,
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

test("an address without a view, or with an overview of only a range, opens the default view, the hub", () => {
  assert.equal(DEFAULT_VIEW, "overview");
  for (const search of [
    "",
    "view=overview",
    "period=7d",
    "view=overview&period=7d&lang=en&theme=dark",
    "view=overview&nm=1&fi=x",
  ]) {
    assert.equal(resolveView(q(search)), DEFAULT_VIEW, search);
  }
  assert.equal(resolveView(q("view=nothing")), DEFAULT_VIEW);
  assert.equal(resolveView(q("view=usage")), "usage");
});

test("an overview address that carries a parameter of Usage opens Usage", () => {
  for (const search of [
    "view=overview&open=k1",
    "view=overview&trend=agent",
    "view=overview&td=model",
    "view=overview&tm=tokens",
    "view=overview&ks=calls:a",
    "view=overview&callerKey=k1",
    "view=overview&model=m1",
    "view=overview&period=7d&folder=work",
    "callerKey=k1",
  ]) {
    assert.equal(resolveView(q(search)), "usage", search);
  }
  // An empty parameter carries nothing.
  assert.equal(resolveView(q("view=overview&model=")), DEFAULT_VIEW);
});

test("every other view keeps its view, whatever it carries", () => {
  for (const view of VIEW_IDS.filter((v) => v !== "overview")) {
    assert.equal(resolveView(q(`view=${view}&callerKey=k1&td=model&open=k1`)), view);
  }
});

test("both view caches key an old overview address as the Usage address it opens", () => {
  assert.equal(
    viewDataKey(q("view=overview&period=7d&callerKey=k1")),
    viewDataKey(q("view=usage&period=7d&callerKey=k1")),
  );
  assert.equal(viewDataKey(q("period=7d&open=k1")), viewDataKey(q("view=usage&period=7d&open=k1")));
});

test("a tab memory of the former Overview page with Usage's parameters restores on the Usage tab", async () => {
  globalThis.window = { scrollY: 0 };
  try {
    const { nextHref } = await pageModule();
    const ctx = { view: "analysis", dock: { open: false, thread: "" }, model: "" };
    const at = (m) => q(`view=analysis&period=7d&m=${encodeURIComponent(JSON.stringify(m))}`);

    const restored = q(nextHref(at({ overview: "td=model&period=30d" }), ctx, { view: "usage", tab: 1 }).slice(1));
    assert.equal(restored.get("view"), "usage");
    assert.equal(restored.get("td"), "model");
    assert.equal(restored.get("period"), "30d");
    assert.deepEqual(JSON.parse(restored.get("m")), { analysis: "period=7d" });

    // Usage's own memory wins over the old page's.
    const own = q(nextHref(at({ overview: "td=model", usage: "td=agent" }), ctx, { view: "usage", tab: 1 }).slice(1));
    assert.equal(own.get("td"), "agent");
    // A memory without Usage's parameters goes where an overview address carrying it opens.
    const opensUsage = resolveView(q("view=overview&period=30d")) === "usage";
    const plain = q(nextHref(at({ overview: "period=30d" }), ctx, { view: "usage", tab: 1 }).slice(1));
    assert.equal(plain.get("period"), opensUsage ? "30d" : "7d");
    assert.equal(JSON.parse(plain.get("m")).overview, opensUsage ? undefined : "period=30d");
  } finally {
    delete globalThis.window;
  }
});
