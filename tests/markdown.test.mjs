// A reply streams into MarkdownView, which parses the whole message again for each chunk, so a bold run still
// missing its closing ** is the usual state of a line while it streams.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import * as esbuild from "esbuild";

/** Script of a worker that renders its workerData with MarkdownView, once to warm up, then timed. */
async function rendererScript() {
  const out = await esbuild.build({
    stdin: {
      contents: `
        import { createElement } from "react";
        import { renderToStaticMarkup } from "react-dom/server";
        import { parentPort, workerData } from "node:worker_threads";
        import { MarkdownView } from "./src/ui/components/MarkdownView.tsx";
        const render = (text) => renderToStaticMarkup(createElement(MarkdownView, { text }));
        render("warm **up** \`a\`");
        const t0 = performance.now();
        const html = render(workerData);
        parentPort.postMessage({ html, ms: performance.now() - t0 });`,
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
  return out.outputFiles[0].text;
}

/**
 * `text` as MarkdownView renders it, and how long the render took. A worker renders it, so a parse that backtracks
 * for minutes is stopped after `limitMs` and fails the test instead of holding up the run.
 */
function render(script, text, limitMs = 3000) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(script, { eval: true, workerData: text });
    const timer = setTimeout(() => {
      void worker.terminate();
      reject(new Error(`rendering ${JSON.stringify(text.slice(0, 40))}… took more than ${limitMs} ms`));
    }, limitMs);
    worker.once("message", (m) => {
      clearTimeout(timer);
      void worker.terminate();
      resolve(m);
    });
    worker.once("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

test("a bold run streaming in without its closing ** yet parses in linear time, and code in bold still renders as code", async () => {
  const script = await rendererScript();
  const open = await render(script, `**x${" `a`".repeat(40)} end`);
  assert.ok(open.ms < 50, `${open.ms.toFixed(1)} ms`);
  assert.equal(open.html, `<p>**x${" <code>a</code>".repeat(40)} end</p>`);

  const closed = await render(script, `**x${" `a`".repeat(40)} end**`);
  assert.ok(closed.ms < 50, `${closed.ms.toFixed(1)} ms`);
  assert.equal(closed.html, `<p><strong>x${" <code>a</code>".repeat(40)} end</strong></p>`);

  const { html } = await render(script, "Run **the `npm run check` script** first, then **`<b>x</b>` and `y`**.");
  assert.equal(
    html,
    "<p>Run <strong>the <code>npm run check</code> script</strong> first, then " +
      "<strong><code>&lt;b&gt;x&lt;/b&gt;</code> and <code>y</code></strong>.</p>",
  );
});

test("a table's columns of figures keep each figure on one line, and a column with any words in it wraps", async () => {
  const script = await rendererScript();
  const { html } = await render(
    script,
    [
      "| Cause | Count | Share | Cost | Version |",
      "| --- | ---: | ---: | ---: | --- |",
      "| Quota used up | 1,204 | 41.2% | $12.40 | 1.5.9 |",
      "| Upstream overload | — | -3.5% | 1.2K | needs 1.5.19 |",
    ].join("\n"),
  );
  const cols = (tag) => [...html.matchAll(new RegExp(`<${tag}( class="n")?>`, "g"))].map((m) => Boolean(m[1]));
  assert.deepEqual(cols("th"), [false, true, true, true, false]);
  assert.deepEqual(cols("td"), [false, true, true, true, false, false, true, true, true, false]);
});
