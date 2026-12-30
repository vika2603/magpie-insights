#!/usr/bin/env node
// Build script:
// - Page: an in-memory esbuild build (write: false) compiles src/ui/main.tsx into
//   dist/ui.js + dist/ui.css with no external dependencies; there is no temp-directory race,
//   and a missing output fails the build. The Chinese dictionary stays out of ui.js: the
//   service inlines it into Chinese pages only (src/server/page.ts).
// - Service and plugin entry: bundles src/server/main.ts and src/plugin/index.ts as Node ESM
//   dist/server.mjs and dist/index.mjs, and what draws diagrams (src/ui/diagrams.ts) as
//   dist/diagrams.js. server.mjs reads the page outputs and the assistant's guides (dist/guides)
//   from its own directory, so all of them must be in dist/.
// - The page's build id, a hash of its bundle, is written into the bundle in place of a placeholder
//   (src/ui/uiBuild.ts); the service reads it back to name the bundle's file and to tell the page
//   which build it serves (src/server/page.ts).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { CARD_MUSIC, DIAGRAMS } from "../src/shared/constants.ts";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const SRC_UI = path.join(ROOT, "src", "ui");
const SRC_ENTRY = path.join(SRC_UI, "main.tsx");
const NODE_ENTRIES = [
  [path.join(ROOT, "src", "server", "main.ts"), "server.mjs"],
  [path.join(ROOT, "src", "plugin", "index.ts"), "index.mjs"],
];
const DIST_DIR = path.join(ROOT, "dist");
const watch = process.argv.includes("--watch");
/** What precedes the build id in the bundle; src/ui/uiBuild.ts and src/server/page.ts read it after this. */
const BUILD_MARK = "insights-build:";
const BUILD_PLACEHOLDER = `${BUILD_MARK}${"0".repeat(16)}`;

function writeOutputs(result) {
  const files = result.outputFiles || [];
  const jsFile = files.find((f) => f.path.endsWith(".js"));
  const cssFile = files.find((f) => f.path.endsWith(".css"));
  if (!jsFile) throw new Error("[build] esbuild produced no JS file");

  fs.mkdirSync(DIST_DIR, { recursive: true });
  fs.copyFileSync(path.join(SRC_UI, "index.html"), path.join(DIST_DIR, "index.html"));
  fs.copyFileSync(path.join(SRC_UI, "styles", "magpie.css"), path.join(DIST_DIR, "magpie.css"));
  fs.copyFileSync(path.join(ROOT, "assets", CARD_MUSIC), path.join(DIST_DIR, CARD_MUSIC));
  fs.cpSync(path.join(ROOT, "src", "server", "tools", "guides"), path.join(DIST_DIR, "guides"), { recursive: true });

  const css = cssFile ? cssFile.text : "";
  fs.writeFileSync(path.join(DIST_DIR, "ui.css"), css);

  // Keep a </script> in the content from closing the script tag early when inlined into <script>
  const safeJs = jsFile.text.replace(/<\/script/gi, "<\\/script");
  if (!safeJs.includes(BUILD_PLACEHOLDER)) throw new Error("[build] the page bundle has no build placeholder");
  const id = crypto.createHash("sha256").update(safeJs).digest("hex").slice(0, 16);
  fs.writeFileSync(path.join(DIST_DIR, "ui.js"), safeJs.replaceAll(BUILD_PLACEHOLDER, `${BUILD_MARK}${id}`));

  const jsKb = (Buffer.byteLength(safeJs) / 1024).toFixed(1);
  const cssKb = (Buffer.byteLength(css) / 1024).toFixed(1);
  console.log(`[build] dist/ui.js ${jsKb} KB · dist/ui.css ${cssKb} KB`);
}

const emitPlugin = {
  name: "emit-dist",
  setup(build) {
    build.onEnd((result) => {
      if (result.errors.length === 0) writeOutputs(result);
    });
  },
};

/** Replaces the dictionary module in the page bundle with one that reads the page's inlined copy. */
const pageDictionary = {
  name: "page-dictionary",
  setup(build) {
    build.onResolve({ filter: /\/i18n-zh(\.ts)?$/ }, () => ({ path: "i18n-zh", namespace: "page-dictionary" }));
    build.onLoad({ filter: /.*/, namespace: "page-dictionary" }, () => ({
      loader: "js",
      contents: `let zh = {};
try { zh = JSON.parse(document.getElementById("i18n")?.textContent || "{}"); } catch {}
export const ZH = zh;`,
    }));
  },
};

const options = {
  entryPoints: [SRC_ENTRY],
  bundle: true,
  write: false,
  format: "iife",
  target: "es2022",
  outfile: path.join(DIST_DIR, "ui.js"),
  minify: !watch,
  sourcemap: false,
  jsx: "automatic",
  loader: { ".svg": "dataurl" },
  define: {
    "process.env.NODE_ENV": watch ? '"development"' : '"production"',
    __UI_BUILD__: JSON.stringify(BUILD_PLACEHOLDER),
  },
  plugins: [pageDictionary, emitPlugin],
};

const diagramOptions = {
  entryPoints: [path.join(SRC_UI, "diagrams.ts")],
  outfile: path.join(DIST_DIR, DIAGRAMS),
  bundle: true,
  format: "iife",
  target: "es2022",
  minify: true,
  // ASCII alone, as it is put in the page as text.
  charset: "ascii",
  legalComments: "none",
};

const nodeOptions = NODE_ENTRIES.map(([entry, out]) => ({
  entryPoints: [entry],
  outfile: path.join(DIST_DIR, out),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  splitting: false,
  write: true,
  minify: false,
  sourcemap: false,
  logLevel: "info",
}));

if (watch) {
  const contexts = await Promise.all([options, diagramOptions, ...nodeOptions].map((o) => esbuild.context(o)));
  await Promise.all(contexts.map((ctx) => ctx.watch()));
  console.log("[build] watching src/ ...");
} else {
  await Promise.all([options, diagramOptions, ...nodeOptions].map((o) => esbuild.build(o)));
}
