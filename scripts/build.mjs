#!/usr/bin/env node
// 构建脚本：
// - 页面：用 esbuild 内存构建（write: false）把 src/ui/main.tsx 编译为零外部依赖的
//   dist/ui.js + dist/ui.css，无临时目录竞争，产物缺失直接失败；
// - 服务与插件入口：把 src/server/main.ts 和 src/plugin/index.ts 分别打包为 Node ESM 的
//   dist/server.mjs 与 dist/index.mjs。server.mjs 从自身所在目录读取页面产物，二者须同在 dist/。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const SRC_UI = path.join(ROOT, "src", "ui");
const SRC_ENTRY = path.join(SRC_UI, "main.tsx");
const NODE_ENTRIES = [
  [path.join(ROOT, "src", "server", "main.ts"), "server.mjs"],
  [path.join(ROOT, "src", "plugin", "index.ts"), "index.mjs"],
];
const DIST_DIR = path.join(ROOT, "dist");
const watch = process.argv.includes("--watch");

function writeOutputs(result) {
  const files = result.outputFiles || [];
  const jsFile = files.find((f) => f.path.endsWith(".js"));
  const cssFile = files.find((f) => f.path.endsWith(".css"));
  if (!jsFile) throw new Error("[build] esbuild 未产出 JS 文件");

  fs.mkdirSync(DIST_DIR, { recursive: true });
  fs.copyFileSync(path.join(SRC_UI, "index.html"), path.join(DIST_DIR, "index.html"));
  fs.copyFileSync(path.join(SRC_UI, "styles", "magpie.css"), path.join(DIST_DIR, "magpie.css"));

  const css = cssFile ? cssFile.text : "";
  fs.writeFileSync(path.join(DIST_DIR, "ui.css"), css);

  // 防止内联进 <script> 时内容里出现 </script> 提前闭合脚本标签
  const safeJs = jsFile.text.replace(/<\/script/gi, "<\\/script");
  fs.writeFileSync(path.join(DIST_DIR, "ui.js"), safeJs);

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
  define: {
    "process.env.NODE_ENV": watch ? '"development"' : '"production"',
  },
  plugins: [emitPlugin],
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
  const contexts = await Promise.all([options, ...nodeOptions].map((o) => esbuild.context(o)));
  await Promise.all(contexts.map((ctx) => ctx.watch()));
  console.log("[build] watching src/ ...");
} else {
  await Promise.all([options, ...nodeOptions].map((o) => esbuild.build(o)));
}
