// Bringing a page back to a scroll position (src/ui/scrollRestore.ts), against a page that grows frame by frame and
// whose browser moves it by itself while content above the position grows (scroll anchoring).
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const out = await esbuild.build({
  entryPoints: [fileURLToPath(new URL("../src/ui/scrollRestore.ts", import.meta.url))],
  bundle: true,
  format: "esm",
  platform: "node",
  write: false,
  logLevel: "silent",
});
const { restoreScroll, holdRestore } = await import(
  `data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString("base64")}`
);

/** A page `height` tall in a 600px window; each frame runs `grow` and the callbacks then due. */
function fakePage(height) {
  const page = { height, y: 0, frames: [], listeners: new Map(), ms: 0, scrolls: 0 };
  const max = () => Math.max(0, page.height - 600);
  globalThis.window = {
    get scrollY() {
      return page.y;
    },
    scrollTo(_x, y) {
      page.scrolls++;
      page.y = Math.min(Math.max(0, y), max());
    },
    addEventListener: (type, fn) => page.listeners.set(type, fn),
    removeEventListener: (type) => page.listeners.delete(type),
  };
  globalThis.document = {
    documentElement: {
      get scrollHeight() {
        return page.height;
      },
    },
  };
  globalThis.requestAnimationFrame = (fn) => page.frames.push(fn);
  globalThis.cancelAnimationFrame = () => {
    page.frames.length = 0;
  };
  Object.defineProperty(globalThis, "performance", { value: { now: () => page.ms }, configurable: true });
  /** One frame later: content grows by `grownAbove` above the position, which the browser keeps in view. */
  page.frame = (grownAbove = 0, grownBelow = 0) => {
    page.ms += 16;
    page.height += grownAbove + grownBelow;
    page.y = Math.min(page.y + grownAbove, max());
    for (const fn of page.frames.splice(0)) fn();
  };
  page.running = () => page.frames.length > 0;
  return page;
}

test("a restore keeps at it while the page grows to its full height, though the browser moves the page meanwhile, and then stops", () => {
  const page = fakePage(1800);
  restoreScroll(1462);
  assert.equal(page.y, 1200);
  // A chart above draws, which the browser shifts the page with, then a table below.
  page.frame(130);
  page.frame(0, 132);
  page.frame();
  assert.equal(page.y, 1462);
  page.frame();
  assert.equal(page.running(), false);
  assert.equal(page.y, 1462);
});

test("while a view holds it a restore keeps the position as its content arrives above, and ends once released", () => {
  const page = fakePage(3000);
  const release = holdRestore();
  restoreScroll(900);
  for (let i = 0; i < 100; i++) page.frame(i % 10 === 0 ? 40 : 0);
  assert.equal(page.y, 900);
  assert.equal(page.running(), true);
  release();
  release();
  page.frame();
  page.frame();
  assert.equal(page.running(), false);
  assert.equal(page.y, 900);
});

test("the reader's own scroll, key or press ends a restore, which then leaves the page where the reader put it", () => {
  for (const input of ["wheel", "touchstart", "keydown", "pointerdown"]) {
    const page = fakePage(1000);
    const release = holdRestore();
    restoreScroll(900);
    page.frame();
    page.listeners.get(input)();
    page.y = 120;
    page.frame(40);
    assert.equal(page.running(), false, input);
    assert.equal(page.y, 160, input);
    release();
  }
});

test("a page that pauses for a few frames while it grows is still taken to the place once it reaches it", () => {
  const page = fakePage(1000);
  restoreScroll(900);
  for (let i = 0; i < 5; i++) page.frame();
  page.frame(0, 500);
  page.frame();
  assert.equal(page.y, 900);
  page.frame();
  assert.equal(page.running(), false);
});

test("a page too short for the place, keeping its height, is left at its end within a fraction of a second, and its own scroll then stays", () => {
  const page = fakePage(1330);
  restoreScroll(3000);
  assert.equal(page.y, 730);
  let frames = 0;
  while (page.running() && frames < 600) {
    page.frame();
    frames++;
  }
  assert.equal(page.running(), false);
  assert.ok(page.ms <= 300, `${page.ms} ms at the page's end`);
  // A scroll of the page's own, as scrollIntoView or a focused part makes it
  page.y = 50;
  page.frame();
  page.frame();
  assert.equal(page.y, 50);
});

test("while a view holds it, a restore keeps a page too short for the place at its end until it is released", () => {
  const page = fakePage(1330);
  const release = holdRestore();
  restoreScroll(3000);
  for (let i = 0; i < 60; i++) page.frame();
  assert.equal(page.running(), true);
  release();
  for (let i = 0; i < 30; i++) page.frame();
  assert.equal(page.running(), false);
});

test("a restore whose page keeps changing without reaching the place gives up after a few seconds", () => {
  const page = fakePage(1000);
  restoreScroll(5000);
  let frames = 0;
  while (page.running() && frames < 10_000) {
    page.frame(0, frames % 2 ? -1 : 1);
    frames++;
  }
  assert.equal(page.running(), false);
  assert.ok(page.ms >= 5000 && page.ms <= 10_000, `${page.ms} ms`);
});
