import assert from "node:assert/strict";
import { test } from "node:test";
import { DARK_TK } from "./fixtures.ts";
import {
  cdp,
  clearErrors,
  consoleErrors,
  evalIn,
  goto,
  ledger,
  magpieStub,
  pageErrors,
  pageSession,
  pluginPort,
  setViewport,
  waitFor,
} from "./harness.ts";
import { ball, dropPrefixed, prefixedRows, saveThreads, shot, withAdmin } from "./helpers.ts";

export function registerAiDockTests(): void {
  test("a wheel over the AI window scrolls the window only: never the page under it, at the conversation's ends or over its title bar", async () => {
    assert.ok(cdp);
    clearErrors();
    await setViewport(1280, 700, false);
    await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=24h&lang=en&theme=light`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".coai-fab"))`));
    await evalIn(`document.querySelector(".coai-fab").click()`);
    // Until it has grown out of the ball, the window takes the pointer only inside the circle drawn so far.
    await waitFor(() =>
      evalIn<boolean>(
        `document.getElementById("coai-win")?.getAnimations().length === 0 && Boolean(document.querySelector(".coai-body"))`,
      ),
    );
    // a conversation longer than the window
    await evalIn(`(() => {
      const d = document.createElement("div");
      d.style.cssText = "height: 2000px; flex: none";
      document.querySelector(".coai-body").appendChild(d);
    })()`);
    const wheel = async (sel: string, dy: number, bodyTop: string) => {
      await evalIn(
        `(() => { const b = document.querySelector(".coai-body"); b.scrollTop = ${bodyTop}; window.scrollTo(0, 200); })()`,
      );
      const at = await evalIn<{ x: number; y: number }>(
        `(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + Math.min(r.height / 2, 16) }; })()`,
      );
      for (let i = 0; i < 4; i++) {
        await cdp?.send(
          "Input.dispatchMouseEvent",
          { type: "mouseWheel", x: at.x, y: at.y, deltaX: 0, deltaY: dy },
          pageSession,
        );
      }
      await new Promise((r) => setTimeout(r, 300));
      return evalIn<number>(`Math.round(scrollY)`);
    };
    assert.ok(
      (await evalIn<number>(`document.documentElement.scrollHeight - innerHeight`)) > 300,
      "the page can scroll",
    );
    assert.equal(await wheel(".coai-body", 200, "b.scrollHeight"), 200, "the conversation at its end");
    assert.equal(await wheel(".coai-body", -200, "0"), 200, "the conversation at its start");
    assert.equal(await wheel(".coai-head", 200, "0"), 200, "the title bar");
    assert.equal(await wheel(".coai-dock", 200, "0"), 200, "the input row");
    // The conversation itself still scrolls, and the page does outside the window.
    await wheel(".coai-body", 200, "0");
    assert.ok((await evalIn<number>(`document.querySelector(".coai-body").scrollTop`)) > 0);
    assert.ok((await wheel("header.bar .page-head .ptabs", 200, "0")) > 200, "the page outside the window");
    await evalIn(`document.querySelector(".coai-fab").click()`);
    assert.deepEqual(pageErrors, []);
  });

  test("the AI ball sits on the page's right edge; a click, Cmd+K and a coai=1 address all grow the window out of it, and a drag along the edge moves both and is kept", async () => {
    assert.ok(cdp);
    const session = pageSession;
    clearErrors();
    await setViewport(1280, 800, false);
    const url = `http://127.0.0.1:${pluginPort}/?view=usage&period=24h&lang=en&theme=light`;
    await goto(url);
    interface Box {
      top: number;
      right: number;
      bottom: number;
      left: number;
    }
    const box = (sel: string) =>
      evalIn<Box | null>(`(() => {
        const e = document.querySelector(${JSON.stringify(sel)});
        if (!e) return null;
        const r = e.getBoundingClientRect();
        return { top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom), left: Math.round(r.left) };
      })()`);
    const mouse = (type: string, x: number, y: number) =>
      cdp?.send(
        "Input.dispatchMouseEvent",
        { type, x, y, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1 },
        session,
      );
    const click = async (b: Box) => {
      const x = (b.left + b.right) / 2;
      const y = (b.top + b.bottom) / 2;
      await mouse("mousePressed", x, y);
      await mouse("mouseReleased", x, y);
    };
    const drag = async (b: Box, toY: number) => {
      const x = (b.left + b.right) / 2;
      const y = (b.top + b.bottom) / 2;
      await mouse("mousePressed", x, y);
      for (let i = 1; i <= 6; i++) await mouse("mouseMoved", x, y + ((toY - y) * i) / 6);
      await mouse("mouseReleased", x, toY);
      // the ball eases back from the size it has while dragged
      await waitFor(() => evalIn<boolean>(`document.getElementById("coai-fab").getAnimations().length === 0`));
    };
    // the window has finished growing, or is gone once it has shrunk back
    const grown = () =>
      waitFor(() =>
        evalIn<boolean>(`(() => {
          const w = document.getElementById("coai-win");
          return Boolean(w) && !w.classList.contains("closing") && w.getAnimations().length === 0;
        })()`),
      );
    const gone = () =>
      waitFor(() =>
        evalIn<boolean>(
          `!document.getElementById("coai-win") && !document.getElementById("coai-fab").classList.contains("under")`,
        ),
      );

    await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("coai-fab"))`));
    assert.equal(await evalIn<boolean>(`Boolean(document.querySelector("header.bar #coai-fab"))`), false);
    // fixed boxes are placed inside the scroll bars
    const vw = await evalIn<number>(`document.documentElement.clientWidth`);
    const vh = await evalIn<number>(`document.documentElement.clientHeight`);
    const headerBottom = await evalIn<number>(
      `Math.round(document.querySelector("header.bar").getBoundingClientRect().bottom)`,
    );
    const low = await box("#coai-fab");
    assert.ok(low);
    assert.deepEqual([low.right, low.bottom, low.right - low.left], [vw - 16, vh - 16, 44], "at the bottom right");

    // Low on the page, the window grows up: its bottom right corner is the ball's, whichever way it opens.
    await click(low);
    await grown();
    const fromClick = await box("#coai-win");
    assert.ok(fromClick);
    assert.deepEqual([fromClick.right, fromClick.bottom], [low.right, low.bottom], "a click");
    assert.ok(fromClick.top >= headerBottom, `the window stays under the header: ${fromClick.top} < ${headerBottom}`);
    await evalIn(`document.querySelector(".coai-head button[aria-label='Collapse']").click()`);
    await gone();
    assert.equal(await evalIn<string>(`document.activeElement?.id`), "coai-fab", "focus goes back to the ball");

    const cmdK = () =>
      evalIn(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }))`);
    await cmdK();
    await grown();
    assert.deepEqual(await box("#coai-win"), fromClick, "Cmd+K");
    await cmdK();
    await gone();

    // Dragged up the edge, the ball opens nothing on release, keeps its edge, and the window then grows down from it.
    await drag(low, 260);
    const high = await box("#coai-fab");
    assert.ok(high);
    assert.equal(high.right, low.right);
    assert.ok(Math.abs(high.top + 22 - 260) <= 1, `the ball follows the pointer: ${high.top}`);
    assert.equal(await evalIn<boolean>(`Boolean(document.getElementById("coai-win"))`), false, "a drag opens nothing");
    await click(high);
    await grown();
    const down = await box("#coai-win");
    assert.ok(down);
    assert.deepEqual([down.right, down.top], [high.right, high.top], "grows down from a high ball");

    // The place is kept, and an address that opens the window places it the same way.
    await goto(`${url}&coai=1`);
    await grown();
    assert.deepEqual(await box("#coai-win"), down, "coai=1 after a reload");
    await evalIn(`document.querySelector(".coai-head button[aria-label='Collapse']").click()`);
    await gone();
    const kept = await box("#coai-fab");
    assert.ok(kept);
    await drag(kept, vh);
    assert.deepEqual(await box("#coai-fab"), low, "held at the bottom of its travel");
    assert.deepEqual(pageErrors, []);
  });

  test("Enter or Escape that the input method takes picks its candidate only: no search, no message sent, no window closed", async () => {
    assert.ok(cdp);
    clearErrors();
    await setViewport(1280, 900, false);
    // WebKit ends the composition before the key's keydown: isComposing is false, keyCode is 229
    const key = async (name: "Enter" | "Escape", ime: boolean) => {
      const code = ime ? 229 : { Enter: 13, Escape: 27 }[name];
      for (const type of ["keyDown", "keyUp"]) {
        await cdp?.send(
          "Input.dispatchKeyEvent",
          { type, key: name, code: name, windowsVirtualKeyCode: code },
          pageSession,
        );
      }
      await new Promise((r) => setTimeout(r, 300));
    };
    const typeInto = async (sel: string, text: string) => {
      await evalIn(`document.querySelector(${JSON.stringify(sel)}).focus()`);
      await cdp?.send("Input.insertText", { text }, pageSession);
    };
    const query = () => evalIn<string | null>(`new URLSearchParams(location.search).get("q")`);

    await goto(`http://127.0.0.1:${pluginPort}/?view=requests&period=24h&mode=records&lang=en&theme=light`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#req-search"))`));
    await typeInto("#req-search", "claude");
    await key("Enter", true);
    assert.equal(await query(), null, "the candidate's Enter searches nothing");
    await key("Enter", false);
    await waitFor(async () => (await query()) === "claude");
    // last: Chrome's own Escape empties a search field, which an input method's Escape never reaches
    await key("Escape", true);
    assert.equal(
      await evalIn<string>(`document.activeElement?.id`),
      "req-search",
      "the candidate's Escape keeps the field",
    );

    await evalIn(`document.querySelector(".coai-fab").click()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".coai-dock .ai-textarea"))`));
    await typeInto(".coai-dock .ai-textarea", "hello");
    await key("Enter", true);
    assert.deepEqual(
      await evalIn<{ draft: string; sent: number }>(
        `({ draft: document.querySelector(".coai-dock .ai-textarea").value, sent: document.querySelectorAll(".coai-body .ai-msg-user").length })`,
      ),
      { draft: "hello", sent: 0 },
      "the candidate's Enter sends nothing",
    );
    await key("Escape", true);
    assert.ok(
      await evalIn<boolean>(`Boolean(document.querySelector("#coai-win"))`),
      "the candidate's Escape keeps the window",
    );
    await evalIn(`document.querySelector(".coai-fab").click()`);
    // a key the browser takes for itself (a native key code is one) can open a tab over the page, which then
    // draws no frames and stalls the tests after this one
    assert.equal(await evalIn<string>(`document.visibilityState`), "visible");
    assert.deepEqual(pageErrors, []);
  });

  test("a reply streamed into the dock on a data view does not render the page again per chunk", async () => {
    await setViewport(1280, 800, false);
    clearErrors();
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&coai=1&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
    );
    await waitFor(() =>
      evalIn<boolean>(`Boolean(document.getElementById("coai-input") && document.querySelector(".kpi-card"))`),
    );
    // Each render of the page counts the stored requests in its footer with fmtCount, the one caller of
    // toLocaleString with a locale alone; the dock does not call it.
    await evalIn(`(() => {
      window.__counts = 0;
      const own = Number.prototype.toLocaleString;
      Number.prototype.toLocaleString = function (...args) {
        if (args.length === 1) window.__counts++;
        return own.apply(this, args);
      };
      const box = document.getElementById("coai-input");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, "answer in a burst");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await evalIn(
      `document.getElementById("coai-input").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))`,
    );
    const body = `document.querySelector(".coai-body")?.textContent || ""`;
    await waitFor(() => evalIn<boolean>(`(${body}).includes("Burst 1.")`), 8000);
    await evalIn(`window.__counts = 0`);
    await waitFor(() => evalIn<boolean>(`(${body}).includes("Burst 40.")`), 8000);
    const during = await evalIn<number>(`window.__counts`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#coai-fab:not(.is-running)"))`), 8000);
    assert.equal(during, 0, "the page rendered again while the reply streamed");
    assert.match(await evalIn<string>(body), /Burst 1\. .*Burst 40\./);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("the dock on a data view: deleting the last thread leaves no thread in its history, though the page was loaded while the threads existed", async () => {
    await setViewport(1280, 800, false);
    clearErrors();
    const url = `http://127.0.0.1:${pluginPort}/?view=analysis&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`;
    await goto(url);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".coai-fab"))`));
    await evalIn(`document.querySelector(".coai-fab").click()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".coai-suggest"))`));
    await evalIn(`document.querySelector(".coai-suggest").click()`);
    await waitFor(
      () => evalIn<boolean>(`Boolean(document.querySelector(".coai-body")?.textContent?.includes("test passed"))`),
      8000,
    );

    // Loaded again, the page's AI meta lists the threads.
    await goto(url);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".coai-fab"))`));
    await evalIn(`document.querySelector(".coai-fab").click()`);
    const historyBtn = `[...document.querySelectorAll(".coai-head button")].find((b) => b.textContent.includes("History"))`;
    const historyCount = `Number(${historyBtn}?.textContent.match(/[0-9]+/)?.[0] || 0)`;
    let n = await waitFor(() => evalIn<number>(historyCount));
    while (n > 0) {
      await evalIn(`${historyBtn}.click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".pop .pop-del"))`));
      await evalIn(`document.querySelector(".pop .pop-del").click()`);
      const left = n - 1;
      await waitFor(() => evalIn<boolean>(`${historyCount} === ${left}`));
      n = left;
    }
    assert.equal(await evalIn<boolean>(`Boolean(${historyBtn})`), false);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  /** The reader's mouse wheel over the page, and the time the scroll it makes takes. */
  const wheel = async (deltaY: number) => {
    await cdp?.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: 200, y: 240, deltaX: 0, deltaY }, pageSession);
    await new Promise((r) => setTimeout(r, 250));
  };

  test("the AI ball steps off the page's edge while the reader scrolls down, so it covers nothing they read, and comes back on a scroll up and at the page's ends; the page's own scroll leaves it as it is", async () => {
    assert.ok(ledger && cdp);
    clearErrors();
    const now = Date.now();
    ledger.merge(prefixedRows(now));
    const atEnd = `scrollY + document.documentElement.clientHeight >= document.documentElement.scrollHeight - 2`;
    try {
      // A short window, so Usage scrolls far enough at either width
      for (const [width, mobile] of [
        [1316, false],
        [390, true],
      ] as const) {
        await setViewport(width, 480, mobile);
        await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=light`);
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#key-tbody tr"))`));
        assert.deepEqual(await evalIn(ball), { away: false, hit: true }, `${width} at the top`);
        await wheel(300);
        assert.ok((await evalIn<number>("scrollY")) > 0, "the wheel scrolled the page");
        assert.deepEqual(await evalIn(ball), { away: true, hit: false }, `${width} scrolling down`);
        await wheel(-120);
        assert.deepEqual(await evalIn(ball), { away: false, hit: true }, `${width} scrolling up`);
        // past the time a scroll after the reader's wheel counts as theirs
        await new Promise((r) => setTimeout(r, 1000));
        await evalIn("window.scrollBy(0, 150)");
        await new Promise((r) => setTimeout(r, 250));
        assert.deepEqual(await evalIn(ball), { away: false, hit: true }, `${width} the page's own scroll`);
        await wheel(120);
        assert.equal(await evalIn<boolean>(atEnd), false, `${width}: the page has more below`);
        assert.equal((await evalIn<{ away: boolean }>(ball)).away, true, `${width} scrolling down again`);
        await wheel(20000);
        assert.deepEqual(await evalIn(ball), { away: false, hit: true }, `${width} at the page's end`);
      }
      assert.deepEqual(pageErrors, []);
    } finally {
      dropPrefixed(now);
    }
  });

  test("at the page's end nothing is under the AI ball, the last row's last cell included, where it rests by default and where the reader dragged it", async () => {
    assert.ok(ledger && cdp);
    const client = cdp;
    clearErrors();
    const now = Date.now();
    ledger.merge(prefixedRows(now));
    // What lies under the ball, and whether the last table's last row's last cell meets it
    const under = `(() => {
      const b = document.getElementById("coai-fab");
      const r = b.getBoundingClientRect();
      const out = new Set();
      for (const fx of [0.1, 0.5, 0.9]) for (const fy of [0.1, 0.5, 0.9]) {
        for (const el of document.elementsFromPoint(r.left + r.width * fx, r.top + r.height * fy)) {
          if (b.contains(el) || el === document.body || el === document.documentElement || el.id === "app") continue;
          out.add(el.tagName + "." + String(el.className).split(" ")[0]);
        }
      }
      const cell = [...document.querySelectorAll(".view-stage tbody tr:last-child td:last-child")].at(-1).getBoundingClientRect();
      const meets = cell.right > r.left && cell.left < r.right && cell.bottom > r.top && cell.top < r.bottom;
      return { under: [...out], cellMeetsBall: meets };
    })()`;
    const dragBall = async (dy: number) => {
      const at = await evalIn<{ x: number; y: number }>(
        `(() => { const r = document.getElementById("coai-fab").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
      );
      await client.send(
        "Input.dispatchMouseEvent",
        { type: "mousePressed", ...at, button: "left", clickCount: 1 },
        pageSession,
      );
      for (let i = 1; i <= 5; i++) {
        const y = at.y + (dy * i) / 5;
        await client.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x, y, button: "left" }, pageSession);
      }
      await client.send(
        "Input.dispatchMouseEvent",
        { type: "mouseReleased", x: at.x, y: at.y + dy, button: "left", clickCount: 1 },
        pageSession,
      );
      await new Promise((r) => setTimeout(r, 250));
    };
    try {
      for (const [width, height, mobile] of [
        [1316, 480, false],
        [1316, 900, false],
        [390, 844, true],
      ] as const) {
        await setViewport(width, height, mobile);
        await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=light`);
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#key-tbody tr"))`));
        await wheel(20000);
        assert.deepEqual(await evalIn(under), { under: [], cellMeetsBall: false }, `${width}x${height}`);
        await dragBall(-120);
        await wheel(20000);
        assert.deepEqual(await evalIn(under), { under: [], cellMeetsBall: false }, `${width}x${height} dragged up`);
        await evalIn(`localStorage.removeItem("magpie_coai_geom_v3")`);
      }
      assert.deepEqual(pageErrors, []);
    } finally {
      await evalIn(`localStorage.removeItem("magpie_coai_geom_v3")`);
      dropPrefixed(now);
    }
  });

  test("the AI ball stays on the page's edge while a turn runs or its result is unread, and comes back whenever its window opens or closes", async () => {
    assert.ok(ledger && magpieStub);
    clearErrors();
    const now = Date.now();
    ledger.merge(prefixedRows(now));
    const stub = magpieStub;
    let letGo = () => {};
    stub.chatHold = new Promise<void>((r) => {
      letGo = r;
    });
    const cmdK = () =>
      evalIn(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }))`);
    const opened = async () => {
      await cmdK();
      await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("coai-input"))`));
    };
    const closed = async () => {
      await cmdK();
      await waitFor(() =>
        evalIn<boolean>(
          `!document.querySelector("#coai-win") && document.getElementById("coai-fab")?.getAnimations().length === 0`,
        ),
      );
    };
    // At the bottom the ball always comes back. Give each wheel turn room to scroll without reaching it.
    const scrollDown = async () => {
      await evalIn("scrollTo(0, 0)");
      await waitFor(() => evalIn<boolean>("scrollY === 0"));
      await wheel(100);
      await waitFor(() =>
        evalIn<boolean>("scrollY > 0 && scrollY + innerHeight < document.documentElement.scrollHeight - 2"),
      );
    };
    try {
      await setViewport(1316, 480, false);
      await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=light`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#key-tbody tr"))`));
      await opened();
      await evalIn(`(() => {
        const box = document.getElementById("coai-input");
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, "answer when let go");
        box.dispatchEvent(new Event("input", { bubbles: true }));
        box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      })()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#coai-fab.is-running"))`));
      await closed();
      await scrollDown();
      assert.deepEqual(await evalIn(ball), { away: false, hit: true }, "a running turn");
      letGo();
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#coai-fab .coai-fab-unread"))`), 8000);
      await scrollDown();
      assert.deepEqual(await evalIn(ball), { away: false, hit: true }, "a result not read");
      // Once read, the ball steps aside again, and the window's opening or closing brings it back
      await opened();
      await closed();
      await scrollDown();
      assert.equal(
        (await evalIn<{ away: boolean }>(ball)).away,
        true,
        `scrolling down: ${await evalIn<string>(`JSON.stringify([scrollY, innerHeight, document.documentElement.scrollHeight, document.getElementById("coai-fab").className])`)}`,
      );
      await opened();
      assert.equal((await evalIn<{ away: boolean }>(ball)).away, false, "the window open");
      await closed();
      assert.deepEqual(await evalIn(ball), { away: false, hit: true }, "the window closed");
      assert.deepEqual(pageErrors, []);
    } finally {
      letGo();
      stub.chatHold = null;
      dropPrefixed(now);
    }
  });

  test("a message being written stays through the full page, other views and a ready-made prompt, which comes after it", async () => {
    clearErrors();
    await setViewport(1280, 800, false);
    await goto(`http://127.0.0.1:${pluginPort}/?view=overview&lang=en&theme=light&coai=1`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("coai-input"))`));
    const write = (id: string, text: string) =>
      evalIn(`(() => {
        const box = document.getElementById("${id}");
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, ${JSON.stringify(text)});
        box.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
    const holds = (id: string, text: string) =>
      waitFor(() => evalIn<boolean>(`document.getElementById("${id}")?.value === ${JSON.stringify(text)}`));
    const tab = (view: string) => evalIn(`document.getElementById("tab-${view}").click()`);

    await write("coai-input", "Which key spent most");
    await evalIn(`document.querySelector('.coai-head [title="Continue in full-screen AI assistant"]').click()`);
    await holds("ai-input", "Which key spent most");
    await write("ai-input", "Which key spent most today?");
    await tab("usage");
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#key-tbody tr"))`));
    await tab("ai");
    await holds("ai-input", "Which key spent most today?");

    await tab("overview");
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".hub-ask"))`));
    await evalIn(`document.querySelector(".hub-ask").click()`);
    const both = await waitFor(() => evalIn<string>(`document.getElementById("coai-input")?.value || ""`));
    assert.match(both, /^Which key spent most today\?\n\n\S/);
    await evalIn(`document.querySelector(".hub-ask").click()`);
    await new Promise((r) => setTimeout(r, 150));
    assert.deepEqual(
      await evalIn(`(() => {
        const box = document.getElementById("coai-input");
        return [box.value, document.activeElement === box, box.selectionStart === box.value.length];
      })()`),
      [both, true, true],
      "put once, with the caret after it",
    );
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("scrolled up in a conversation, on the AI page and in the dock, it stays there while the reply comes, and a button over the composer says so and leads back to the end", async () => {
    assert.ok(magpieStub);
    const stub = magpieStub;
    const at = Date.now();
    const said = Array.from({ length: 12 }, (_, i) => [
      { role: "user", text: `Question ${i}` },
      { role: "assistant", text: `Answer ${i}.\n\nIt has a second paragraph.`, model: "claude-sonnet-5-5", ms: 900 },
    ]).flat();
    const messages = said.map(({ role, text }) => ({ role, content: text }));
    const saved = { createdAt: at, updatedAt: at, running: false, error: "" };
    const talk = { id: "10a6ca1c", title: "Long talk", model: "claude-sonnet-5-5", items: said, messages, ...saved };
    await saveThreads([talk]);
    const places = [
      { name: "page", query: "view=ai", input: "ai-input", box: "#ai-scroll" },
      { name: "dock", query: "view=usage&period=7d&coai=1", input: "coai-input", box: ".coai-body" },
    ];
    clearErrors();
    await setViewport(1280, 640, false);
    for (const { name, query, input, box } of places) {
      let letGo = () => {};
      stub.chatHold = new Promise<void>((r) => {
        letGo = r;
      });
      try {
        await goto(`http://127.0.0.1:${pluginPort}/?${query}&thread=10a6ca1c&lang=en&theme=light`);
        await waitFor(() => evalIn<boolean>(`document.querySelectorAll("${box} .ai-msg-bot").length >= 12`));
        const left = () =>
          evalIn<number>(
            `(() => { const b = document.querySelector("${box}"); return b.scrollHeight - b.scrollTop - b.clientHeight; })()`,
          );
        const button = () => evalIn<string | null>(`document.querySelector(".ai-latest")?.textContent ?? null`);
        await waitFor(async () => (await left()) <= 1);
        assert.equal(await button(), null, `${name}: at the end`);
        await evalIn(`(() => {
          const el = document.getElementById("${input}");
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(el, "answer when let go");
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        })()`);
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("${box} .ai-status-bar"))`));
        await waitFor(async () => (await left()) <= 1);
        await evalIn(`document.querySelector("${box}").scrollTop = 40`);
        await waitFor(async () => (await button()) === "");
        letGo();
        await waitFor(async () => (await button()) === "New messages", 8000);
        assert.equal(await evalIn<number>(`document.querySelector("${box}").scrollTop`), 40, `${name}: it stays`);
        await shot(`latest-${name}-1280-light-en`);
        await evalIn(`document.querySelector(".ai-latest").click()`);
        await waitFor(async () => (await button()) === null && (await left()) <= 1);
      } finally {
        letGo();
        stub.chatHold = null;
      }
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("while a change waits for the reader's decision the closed dock's ball counts it instead of turning, and the list of conversations does too", async () => {
    clearErrors();
    const restore = withAdmin([]);
    try {
      await setViewport(1280, 800, false);
      await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&coai=1&lang=en&theme=light`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("coai-input"))`));
      await evalIn(`(() => {
        const el = document.getElementById("coai-input");
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(el, "cap team-alpha at 2 concurrent requests");
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      })()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".coai-body .ai-action.pending"))`), 8000);
      await evalIn(`document.querySelector('.coai-head [aria-label="Collapse"]').click()`);
      await waitFor(() => evalIn<boolean>(`!document.getElementById("coai-win")`));
      assert.deepEqual(
        await evalIn(`(() => {
          const b = document.getElementById("coai-fab");
          return [b.textContent, b.getAttribute("aria-label"), b.title.split("\\n")[0], b.classList.contains("is-running"), Boolean(b.querySelector(".coai-fab-ring"))];
        })()`),
        ["1", "1 change waits for you", "1 change waits for you · Click to view", false, false],
      );
      await shot("ball-waits-1280-light-en");
      await evalIn(`document.getElementById("coai-fab").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".coai-body .ai-action.pending"))`));
      await evalIn(`document.querySelector(".coai-body .ai-action.pending .text.action").click()`);
      await waitFor(
        () =>
          evalIn<boolean>(`document.querySelector(".coai-body").textContent.includes("Left team-alpha as it was.")`),
        8000,
      );
      assert.equal(await evalIn(`document.querySelector("#coai-fab .coai-fab-waits")`), null);
      assert.deepEqual(pageErrors, []);
    } finally {
      restore();
    }
  });

  test("by touch, on the AI page and in the dock, Enter makes a new line and the button sends, each button takes a finger's 44px, and a screen reader hears the reply begin and end", async () => {
    assert.ok(cdp && magpieStub);
    const stub = magpieStub;
    clearErrors();
    const places = [
      { name: "page", query: "view=ai", input: "ai-input", send: "[data-ai-send]" },
      { name: "dock", query: "view=usage&period=7d&coai=1", input: "coai-input", send: ".coai-dock .btn-primary" },
    ];
    await setViewport(390, 844, true);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, pageSession);
    try {
      for (const { name, query, input, send } of places) {
        let letGo = () => {};
        stub.chatHold = new Promise<void>((r) => {
          letGo = r;
        });
        try {
          await goto(`http://127.0.0.1:${pluginPort}/?${query}&thread=&lang=en&theme=light`);
          await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("${input}"))`));
          await evalIn(`(() => {
            window.__heard = [];
            const said = [...document.querySelectorAll(".sr-only[role=status]")].at(-1);
            new MutationObserver(() => window.__heard.push(said.textContent)).observe(said, { childList: true, characterData: true, subtree: true });
            document.getElementById("${input}").focus();
          })()`);
          await cdp.send("Input.insertText", { text: "answer when" }, pageSession);
          const enter = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" };
          await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", ...enter }, pageSession);
          await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...enter }, pageSession);
          await cdp.send("Input.insertText", { text: "answer when let go" }, pageSession);
          assert.deepEqual(
            await evalIn(
              `(() => { const b = document.getElementById("${input}"); return [b.value, b.enterKeyHint, b.getAttribute("aria-label")]; })()`,
            ),
            ["answer when\nanswer when let go", "enter", "Message to the assistant"],
            name,
          );
          await evalIn(`document.querySelector("${send}").click()`);
          const heard = () => evalIn<string[]>(`window.__heard`);
          await waitFor(async () => (await heard()).length === 1);
          letGo();
          await waitFor(async () => (await heard()).length === 2, 8000);
          assert.deepEqual(await heard(), ["Replying…", "The reply has ended"], name);
          await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-stream .ai-msg-meta button"))`));
          // Where a finger lands 21px from a button's middle, the button takes it, or another one as near.
          const missed = await evalIn<string[]>(`(() => {
            const out = [];
            const all = document.querySelectorAll(
              ".ai-box-bar button, .ai-subbar button, .ai-stream .ai-msg-meta button, .coai-head button, .coai-vision-row button",
            );
            for (const b of all) {
              const r = b.getBoundingClientRect();
              if (r.width >= 44 && r.height >= 44) continue;
              if (!r.width || !document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest("button")) continue;
              for (const [dx, dy] of [[-21, 0], [21, 0], [0, -21], [0, 21]]) {
                const x = r.x + r.width / 2 + dx;
                const y = r.y + r.height / 2 + dy;
                if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) continue;
                if (!document.elementFromPoint(x, y)?.closest("button"))
                  out.push([b.textContent.trim() || b.getAttribute("aria-label") || b.title, dx, dy, Math.round(r.width) + "x" + Math.round(r.height)].join(" "));
              }
            }
            return out;
          })()`);
          assert.deepEqual(missed, [], name);
          await shot(`touch-${name}-390-light-en`);
        } finally {
          letGo();
          stub.chatHold = null;
        }
      }
    } finally {
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false }, pageSession);
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("while the model thinks the page and the dock say so and for how long, and its thoughts unfold under that, their latest in view, until the reply comes", async () => {
    assert.ok(magpieStub);
    const stub = magpieStub;
    clearErrors();
    await setViewport(1280, 800, false);
    for (const [name, query, input, box] of [
      ["page", "view=ai", "ai-input", "#ai-scroll"],
      ["dock", "view=usage&period=7d&coai=1", "coai-input", ".coai-body"],
    ]) {
      let letGo = () => {};
      stub.chatHold = new Promise<void>((r) => {
        letGo = r;
      });
      try {
        await goto(`http://127.0.0.1:${pluginPort}/?${query}&thread=&lang=en&theme=light`);
        await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("${input}"))`));
        await evalIn(`(() => {
          const el = document.getElementById("${input}");
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(el, "think it over");
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        })()`);
        const status = () => evalIn<string>(`document.querySelector("${box} .ai-status-bar")?.textContent ?? ""`);
        await waitFor(async () => /^Thinking…\ds?Show its thoughts$/.test(await status()), 9000);
        assert.equal(await evalIn(`document.querySelector(".ai-thinking")`), null, name);
        await evalIn(`document.querySelector("${box} .ai-status-bar button").click()`);
        const thoughts = await evalIn<{ last: boolean; height: number; scrolls: boolean }>(`(() => {
          const b = document.querySelector("${box} .ai-thinking");
          const end = document.createRange();
          end.selectNodeContents(b.firstElementChild);
          const last = [...end.getClientRects()].at(-1);
          const r = b.getBoundingClientRect();
          return { last: last.bottom <= r.bottom + 1 && b.textContent.includes("Thought 40"), height: r.height, scrolls: b.scrollHeight > b.clientHeight };
        })()`);
        assert.deepEqual([thoughts.last, thoughts.scrolls, thoughts.height <= 180], [true, true, true], name);
        await shot(`thinking-${name}-1280-light-en`);
        letGo();
        await waitFor(() => evalIn<boolean>(`document.querySelector("${box}").textContent.includes("Thought over.")`));
        await waitFor(() => evalIn<boolean>(`!document.querySelector("${box} .ai-status-bar")`));
        assert.doesNotMatch(await evalIn<string>(`document.querySelector("${box}").textContent`), /which key spent/);
      } finally {
        letGo();
        stub.chatHold = null;
      }
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });
}
