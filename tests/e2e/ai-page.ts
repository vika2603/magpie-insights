import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { ZH } from "../../src/shared/i18n-zh.ts";
import { DARK_TK, fileExpr, LIGHT_TK, LOW_CONTRAST_TEXT, pngSize, solidPng } from "./fixtures.ts";
import {
  cdp,
  clearErrors,
  consoleErrors,
  evalIn,
  goto,
  harness,
  type MagpieStub,
  magpieStub,
  pageErrors,
  pageSession,
  pluginPort,
  proxyPort,
  setViewport,
  startPlugin,
  tmpDir,
  waitFor,
} from "./harness.ts";
import { attached, composer, frameWhere, saveThreads, shot } from "./helpers.ts";

export function registerAiPageTests(): void {
  test("a streamed AI reply parses only itself: the finished messages before it are not parsed again per chunk", async () => {
    await setViewport(1280, 800, false);
    clearErrors();
    await goto(`http://127.0.0.1:${pluginPort}/?view=ai&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("ai-input"))`));
    const ask = (text: string) =>
      evalIn(`(() => {
        const box = document.getElementById("ai-input");
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, ${JSON.stringify(text)});
        box.dispatchEvent(new Event("input", { bubbles: true }));
        box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      })()`);
    const newChat = await evalIn<boolean>(`(() => {
      const btn = [...document.querySelectorAll(".ai-subbar button")].find((b) => b.textContent.includes("New chat"));
      btn?.click();
      return Boolean(btn);
    })()`);
    if (newChat) await waitFor(() => evalIn<boolean>(`!document.querySelector(".ai-stream .ai-msg-bot")`));
    await ask("hello");
    await waitFor(() =>
      evalIn<boolean>(`Boolean(document.querySelector(".ai-stream")?.textContent?.includes("test passed"))`),
    );
    await waitFor(() => evalIn<boolean>(`!document.querySelector("[data-ai-stop]")`));
    // Counts the Markdown parses of the finished reply: each one splits its text into lines.
    await evalIn(`(() => {
      window.__parses = 0;
      const split = String.prototype.split;
      String.prototype.split = function (sep, ...rest) {
        if (sep === "\\n" && String(this).includes("simulated E2E streamed reply")) window.__parses++;
        return split.call(this, sep, ...rest);
      };
    })()`);
    await ask("answer in parts");
    await waitFor(() =>
      evalIn<boolean>(`Boolean(document.getElementById("ai-live-stream")?.textContent?.includes("Part two"))`),
    );
    await waitFor(
      () =>
        evalIn<boolean>(
          `Boolean(document.querySelector(".ai-stream")?.textContent?.includes("Part five.") && !document.querySelector("[data-ai-stop]"))`,
        ),
      8000,
    );
    assert.equal(await evalIn<number>(`window.__parses`), 0);
    assert.deepEqual(pageErrors, []);
  });

  /** The AI page sidebar cases' conversations: ten, a minute apart, the newest first; the fourth has a card waiting. */
  const SIDE_IDS = Array.from({ length: 10 }, (_, k) => `5b5b5b0${k}`);
  const sideTitle = (k: number) => `Sidebar thread ${k}`;
  const SIDE_LOOKS = [
    ["en", "dark", DARK_TK],
    ["zh", "dark", DARK_TK],
    ["en", "light", LIGHT_TK],
    ["zh", "light", LIGHT_TK],
  ] as const;
  /** `text` as the page in `lang` shows it, with its placeholders filled in. */
  const said = (lang: string, text: string, vars: Record<string, string | number> = {}) =>
    (lang === "zh" ? ZH[text] : text).replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k]));

  /** Saves the sidebar cases' conversations in place of the file's threads and starts the service again, which loads them. */
  const seedSidebar = async (): Promise<void> => {
    // A save the running service has pending (300 ms after a change) lands first, so it does not replace this one.
    await new Promise((r) => setTimeout(r, 500));
    const now = Date.now();
    const threads = SIDE_IDS.map((id, k) => {
      const card = {
        role: "action",
        actionId: `sb-card-${k}`,
        title: "Set a daily limit",
        commandPreview: "limit",
        status: "pending",
      };
      const cards = k === 3 ? [card] : [];
      return {
        id,
        title: sideTitle(k),
        model: "claude-sonnet-5-5",
        createdAt: now - k * 60_000 - 1000,
        updatedAt: now - k * 60_000,
        running: false,
        error: "",
        messages: [],
        items: [
          { role: "user", text: `Question ${k}` },
          { role: "assistant", text: `Reply ${k}`, model: "claude-sonnet-5-5" },
          ...cards,
        ],
        actions: cards,
      };
    });
    fs.writeFileSync(path.join(tmpDir, "ai-threads.json"), JSON.stringify({ version: 1, threads }));
    await startPlugin("a".repeat(32));
  };

  /** The titles the AI page's conversation list shows, top to bottom. */
  const sideTitles = () =>
    evalIn<string[]>(`[...document.querySelectorAll(".ai-side-row .ai-side-title")].map((x) => x.textContent)`);
  /** The conversation list's row titled `title`, as a page expression. */
  const sideRow = (title: string) =>
    `[...document.querySelectorAll(".ai-side-row")].find((r) => r.querySelector(".ai-side-title").textContent === ${JSON.stringify(title)})`;
  const threadInUrl = () => evalIn<string>(`new URLSearchParams(location.search).get("thread") || ""`);
  interface SideLayout {
    row: number[];
    toggle: number[];
    title: number[];
    head: number[];
    newChat: number[];
    newIcon: boolean;
    side: number[] | null;
    first: number | null;
    label: string | null;
    tip: string | null;
    expanded: string | null;
    tipAbove: string;
    named: number;
    untitled: string[];
  }
  /**
   * Where the AI page's sub-bar row, its toggle, its New chat and title, and the conversation list sit (left, top,
   * right, bottom); what the toggle says; the title of the toggle's nearest ancestor that has one; how many elements
   * carry the page's name `name` as their title; and the icon buttons without a title of their own.
   */
  const sideLayout = (name: string) =>
    evalIn<SideLayout>(`(() => {
      const box = (el) => { const r = el.getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom]; };
      const toggle = document.querySelector(".ai-side-toggle");
      const side = document.querySelector("nav.ai-side");
      const newChat = document.querySelector(".ai-subbar-side .ai-side-new");
      return {
        row: box(document.querySelector(".ai-subbar-inner")),
        toggle: box(toggle),
        title: box(document.querySelector(".ai-subbar-title")),
        head: box(document.querySelector(".ai-subbar-side")),
        newChat: box(newChat),
        newIcon: newChat.classList.contains("is-icon"),
        side: side ? box(side) : null,
        first: side ? side.firstElementChild.getBoundingClientRect().top : null,
        label: toggle.getAttribute("aria-label"),
        tip: toggle.getAttribute("title"),
        expanded: toggle.getAttribute("aria-expanded"),
        tipAbove: toggle.parentElement.closest("[title]")?.getAttribute("title") || "",
        named: [...document.querySelectorAll("[title]")].filter((el) => el.getAttribute("title") === ${JSON.stringify(name)}).length,
        untitled: [...document.querySelectorAll(".ai-side-toggle, .ai-side-new.is-icon, .ai-side-del, .ai-side-close")]
          .filter((b) => !b.getAttribute("title")).map((b) => b.className),
      };
    })()`);
  /** Whether two boxes are within a pixel of each other on every side. */
  const sameBox = (a: number[], b: number[]) => a.every((v, i) => Math.abs(v - b[i]) <= 1);
  const sideKey = async (key: string, keyCode: number, text?: string): Promise<void> => {
    for (const type of ["keyDown", "keyUp"]) {
      await cdp?.send(
        "Input.dispatchKeyEvent",
        { type, key, code: key, windowsVirtualKeyCode: keyCode, ...(type === "keyDown" && text ? { text } : {}) },
        pageSession,
      );
    }
  };
  const tapAt = async (x: number, y: number): Promise<void> => {
    for (const type of ["mousePressed", "mouseReleased"]) {
      await cdp?.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 }, pageSession);
    }
  };
  const waitForMotionEnd = (selector: string) =>
    waitFor(() => evalIn<boolean>(`document.querySelector(${JSON.stringify(selector)})?.getAnimations().length === 0`));
  /** The middle of the first element `sel` matches. */
  const middleOf = (sel: string) =>
    evalIn<{ x: number; y: number }>(`(() => {
      const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);

  test("at 1316px the AI page lists its conversations beside the chat, newest first with their time and a mark for one running or waiting, in Chinese and English, light and dark: a click or the keyboard switches, New chat starts one, search filters past eight, a delete takes a row away at once and Undo brings it back, a delete left to run out or left by a reload is gone after a reload, and the list folds away and stays folded after a reload and a tab switch", async () => {
    await setViewport(1316, 900, false);
    for (const [lang, theme, tk] of SIDE_LOOKS) {
      const look = `${lang} ${theme}`;
      await seedSidebar();
      clearErrors();
      const base = `http://127.0.0.1:${pluginPort}/?view=ai&lang=${lang}&theme=${theme}&tk=${encodeURIComponent(tk)}`;
      await goto(base);
      await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".ai-side-row").length === 10`));

      // Newest first, each with its time, the one waiting marked; the sub-bar has neither History nor New chat.
      assert.deepEqual(
        await sideTitles(),
        SIDE_IDS.map((_, k) => sideTitle(k)),
        look,
      );
      const shown = await evalIn<Record<string, unknown>>(`(() => {
        const row = (i) => document.querySelectorAll(".ai-side-row")[i];
        const sub = document.querySelector(".ai-subbar");
        return {
          label: document.querySelector("nav.ai-side").getAttribute("aria-label"),
          times: [0, 1, 2].map((i) => row(i).querySelector(".ai-side-ago").textContent),
          waiting: row(3).querySelector(".ai-side-mark.is-waiting")?.getAttribute("aria-label") || "",
          marks: document.querySelectorAll(".ai-side-mark").length,
          del: row(0).querySelector(".ai-side-del").getAttribute("aria-label"),
          search: document.querySelector(".ai-side-search input")?.getAttribute("aria-label") || "",
          subButtons: [...sub.querySelectorAll("button")].map((b) => b.textContent),
        };
      })()`);
      assert.deepEqual(
        shown,
        {
          label: said(lang, "Conversations"),
          times: [said(lang, "Just now"), said(lang, "{n}m ago", { n: 1 }), said(lang, "{n}m ago", { n: 2 })],
          waiting:
            lang === "zh"
              ? said(lang, "{n} {n:change waits|changes wait} for you", { n: 1 })
              : "1 change waits for you",
          marks: 1,
          del: said(lang, "Delete {title}", { title: sideTitle(0) }),
          search: said(lang, "Search chat history"),
          subButtons: ["", said(lang, "New chat"), said(lang, "Copy for another AI")],
        },
        look,
      );

      // One row: the toggle at the sub-bar's left edge beside New chat, in a head as wide as the column, which
      // starts right below the row. The toggle has its own title, and nothing on the page carries the page's name.
      const pageName = said(lang, "Insights");
      const open = await sideLayout(pageName);
      const mid = (b: number[]) => (b[1] + b[3]) / 2;
      assert.ok(open.side, look);
      assert.deepEqual(
        {
          atRowStart: Math.abs(open.toggle[0] - open.row[0]) <= 6,
          inRow: open.toggle[1] >= open.row[1] && open.toggle[3] <= open.row[3],
          withTitle: Math.abs(mid(open.toggle) - mid(open.title)) <= 1,
          newChatBeside: open.newChat[0] > open.toggle[2] && !open.newIcon,
          headAsWide: Math.abs(open.head[0] - open.side[0]) <= 1 && Math.abs(open.head[2] - open.side[2]) <= 1,
          listBelowRow: Math.abs(open.side[1] - open.row[3]) <= 1 && (open.first ?? 0) - open.side[1] <= 12,
          label: open.label,
          tip: open.tip,
          expanded: open.expanded,
          tipAbove: open.tipAbove,
          named: open.named,
          untitled: open.untitled,
        },
        {
          atRowStart: true,
          inRow: true,
          withTitle: true,
          newChatBeside: true,
          headAsWide: true,
          listBelowRow: true,
          label: said(lang, "Hide the conversation list"),
          tip: said(lang, "Hide the conversation list"),
          expanded: "true",
          tipAbove: "",
          named: 0,
          untitled: [],
        },
        look,
      );

      // Search narrows the list by title; Escape in the box clears it.
      await evalIn(`document.querySelector(".ai-side-search input").focus()`);
      await cdp?.send("Input.insertText", { text: "thread 7" }, pageSession);
      await waitFor(async () => (await sideTitles()).join() === sideTitle(7));
      await sideKey("Escape", 27);
      await waitFor(async () => (await sideTitles()).length === 10);

      // A click switches: the row is marked as the current one and the chat shows its thread.
      await evalIn(`${sideRow(sideTitle(2))}.querySelector(".ai-side-pick").click()`);
      await waitFor(async () => (await threadInUrl()) === SIDE_IDS[2]);
      await waitFor(() =>
        evalIn<boolean>(`Boolean(document.querySelector(".ai-stream")?.textContent.includes("Reply 2"))`),
      );
      assert.deepEqual(
        await evalIn(`(() => ({
          on: [...document.querySelectorAll(".ai-side-row.on .ai-side-title")].map((x) => x.textContent),
          current: [...document.querySelectorAll(".ai-side-pick[aria-current=true] .ai-side-title")].map((x) => x.textContent),
          title: document.querySelector(".ai-subbar-title").textContent,
        }))()`),
        { on: [sideTitle(2)], current: [sideTitle(2)], title: sideTitle(2) },
        look,
      );

      // The pointer over a row shows its delete button in place of its time.
      const over = await middleOf(".ai-side-row:nth-child(2) .ai-side-pick");
      await cdp?.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: over.x, y: over.y }, pageSession);
      await waitForMotionEnd(".ai-side-row:nth-child(2):hover .ai-side-del");
      assert.deepEqual(
        await evalIn(`(() => {
          const row = document.querySelector(".ai-side-row:nth-child(2)");
          return [getComputedStyle(row.querySelector(".ai-side-del")).opacity, getComputedStyle(row.querySelector(".ai-side-ago")).visibility];
        })()`),
        ["1", "hidden"],
        look,
      );
      await cdp?.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 900, y: 500 }, pageSession);
      await evalIn(`document.activeElement?.blur()`);
      await waitForMotionEnd(".ai-side-row:nth-child(2):not(:hover) .ai-side-del");
      await shot(`ai-sidebar-row-1316-open-${theme}-${lang}`);
      const low = await evalIn<string[]>(LOW_CONTRAST_TEXT);
      assert.deepEqual(
        low.filter((x) => x.startsWith("ai-side")),
        [],
        look,
      );

      // The arrow keys move between rows, Tab reaches a row's delete button, and Enter deletes at once, leaving the
      // focus on the row that takes its place and a toast with Undo, which brings the row back.
      await evalIn(`${sideRow(sideTitle(2))}.querySelector(".ai-side-pick").focus()`);
      await sideKey("ArrowDown", 40);
      assert.equal(
        await evalIn<string>(
          `document.activeElement.closest(".ai-side-row")?.querySelector(".ai-side-title").textContent`,
        ),
        sideTitle(3),
        look,
      );
      await sideKey("Tab", 9);
      await waitForMotionEnd(".ai-side-del:focus");
      assert.deepEqual(
        await evalIn(`(() => {
          const a = document.activeElement;
          return { cls: a.className, label: a.getAttribute("aria-label"), opacity: getComputedStyle(a).opacity };
        })()`),
        { cls: "ai-side-del", label: said(lang, "Delete {title}", { title: sideTitle(3) }), opacity: "1" },
        look,
      );
      await sideKey("Enter", 13, "\r");
      await waitFor(async () => !(await sideTitles()).includes(sideTitle(3)));
      assert.deepEqual(
        await evalIn(`(() => ({
          toast: document.querySelector("#toast")?.firstChild?.textContent,
          undo: document.querySelector("#toast .toast-action")?.textContent,
          focus: document.activeElement.closest(".ai-side-row")?.querySelector(".ai-side-title").textContent,
        }))()`),
        { toast: said(lang, "Chat deleted"), undo: said(lang, "Undo"), focus: sideTitle(4) },
        look,
      );
      assert.equal(await threadInUrl(), SIDE_IDS[2], "a delete of another conversation leaves the shown one");
      assert.deepEqual(
        (await evalIn<string[]>(LOW_CONTRAST_TEXT)).filter((x) => x.includes("toast")),
        [],
        look,
      );
      await evalIn(`document.querySelector("#toast .toast-action").click()`);
      await waitFor(async () => (await sideTitles()).includes(sideTitle(3)));
      assert.equal(await evalIn<string>(`document.querySelector("#toast")?.textContent`), said(lang, "Chat restored"));

      // Deleting the conversation shown moves to a new chat; Undo brings it back and shows it again.
      await evalIn(`${sideRow(sideTitle(2))}.querySelector(".ai-side-del").click()`);
      await waitFor(async () => !(await sideTitles()).includes(sideTitle(2)) && !(await threadInUrl()));
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".ai-stream")`));
      assert.equal(
        await evalIn<string>(`document.querySelector(".ai-subbar-title").textContent`),
        said(lang, "New chat"),
      );
      await evalIn(`document.querySelector("#toast .toast-action").click()`);
      await waitFor(async () => (await sideTitles()).includes(sideTitle(2)) && (await threadInUrl()) === SIDE_IDS[2]);
      await waitFor(() =>
        evalIn<boolean>(`Boolean(document.querySelector(".ai-stream")?.textContent.includes("Reply 2"))`),
      );

      // The service deletes a conversation before it answers the delete, so a reload while its Undo is offered, once
      // that answer is on its way, no longer lists it: the page sends nothing on its way out.
      let answered = 0;
      harness.onFetchPaused = (requestId, sid) => {
        answered++;
        void cdp?.send("Fetch.continueRequest", { requestId }, sid).catch(() => {});
      };
      await cdp?.send(
        "Fetch.enable",
        { patterns: [{ urlPattern: "*format=ai-delete*", requestStage: "Response" }] },
        pageSession,
      );
      try {
        await evalIn(`${sideRow(sideTitle(5))}.querySelector(".ai-side-del").click()`);
        await waitFor(async () => !(await sideTitles()).includes(sideTitle(5)));
        await waitFor(async () => answered > 0);
      } finally {
        await cdp?.send("Fetch.disable", {}, pageSession);
      }
      await goto(base);
      await waitFor(async () => (await sideTitles()).length > 0);
      assert.ok(!(await sideTitles()).includes(sideTitle(5)), `${look}: a delete left by a reload`);

      if (lang === "en" && theme === "dark") {
        // A delete whose Undo ran out stays done.
        await evalIn(`${sideRow(sideTitle(6))}.querySelector(".ai-side-del").click()`);
        await waitFor(async () => !(await sideTitles()).includes(sideTitle(6)));
        await waitFor(() => evalIn<boolean>(`!document.querySelector("#toast")`), 9000);
        await new Promise((r) => setTimeout(r, 300));
        await goto(base);
        await waitFor(async () => (await sideTitles()).length > 0);
        assert.ok(!(await sideTitles()).includes(sideTitle(6)), "a delete whose Undo ran out");

        // A reply running in a new chat is listed at the top at once, marked as running until it ends.
        const stub = magpieStub as MagpieStub;
        let letGo = () => {};
        stub.chatHold = new Promise<void>((r) => {
          letGo = r;
        });
        try {
          await evalIn(`(() => {
            const box = document.getElementById("ai-input");
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, "answer when let go");
            box.dispatchEvent(new Event("input", { bubbles: true }));
            box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
          })()`);
          await waitFor(
            async () =>
              (await evalIn<string>(
                `document.querySelector(".ai-side-row:first-child.on .ai-side-mark.is-running")?.getAttribute("aria-label") || ""`,
              )) === said(lang, "Replying"),
          );
        } finally {
          letGo();
          stub.chatHold = null;
        }
        await waitFor(() =>
          evalIn<boolean>(
            `!document.querySelector(".ai-side-mark.is-running") && Boolean(document.querySelector(".ai-stream")?.textContent.includes("Let go."))`,
          ),
        );
      }

      // New chat leaves the conversation shown for an empty one, with the focus in the composer.
      await evalIn(`document.querySelector(".ai-side-row .ai-side-pick").click()`);
      await waitFor(async () => Boolean(await threadInUrl()));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-stream"))`));
      await evalIn(`document.querySelector(".ai-side-new").click()`);
      await waitFor(async () => !(await threadInUrl()));
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".ai-stream")`));
      assert.equal(await evalIn<string>(`document.activeElement.id`), "ai-input", look);

      // The toggle folds the list away and keeps its place and the focus, the row its height; an icon New chat sits
      // beside it, then the title. The list stays folded after a reload and a tab switch; the toggle brings it back.
      const toggleAt = await middleOf(".ai-side-toggle");
      await tapAt(toggleAt.x, toggleAt.y);
      await waitFor(() =>
        evalIn<boolean>(
          `!document.querySelector(".ai-side") && document.activeElement?.classList.contains("ai-side-toggle")`,
        ),
      );
      assert.equal(await evalIn<string>(`new URLSearchParams(location.search).get("sb")`), "0");
      const folded = async (when: string) => {
        const now = await sideLayout(pageName);
        assert.deepEqual(
          {
            toggle: sameBox(now.toggle, open.toggle),
            rowHeight: Math.abs(now.row[3] - now.row[1] - (open.row[3] - open.row[1])) <= 0.5,
            rowTop: Math.abs(now.row[1] - open.row[1]) <= 0.5,
            newIcon: now.newIcon && now.newChat[0] > now.toggle[2] && now.newChat[2] < now.title[0],
            side: now.side,
            label: now.label,
            tip: now.tip,
            expanded: now.expanded,
            named: now.named,
            untitled: now.untitled,
          },
          {
            toggle: true,
            rowHeight: true,
            rowTop: true,
            newIcon: true,
            side: null,
            label: said(lang, "Show the conversation list"),
            tip: said(lang, "Show the conversation list"),
            expanded: "false",
            named: 0,
            untitled: [],
          },
          `${look}: ${when}`,
        );
      };
      await folded("folded");
      await goto(await evalIn<string>(`location.href`));
      await waitFor(() =>
        evalIn<boolean>(
          `Boolean(document.querySelector(".ai-side-toggle")) && Boolean(document.getElementById("ai-input"))`,
        ),
      );
      assert.equal(
        await evalIn<boolean>(`Boolean(document.querySelector(".ai-side"))`),
        false,
        `${look}: after a reload`,
      );
      await evalIn(`document.getElementById("tab-usage").click()`);
      await waitFor(() =>
        evalIn<boolean>(
          `new URLSearchParams(location.search).get("view") === "usage" && Boolean(document.querySelector(".view-bar"))`,
        ),
      );
      await evalIn(`document.getElementById("tab-ai").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("ai-input"))`));
      assert.equal(
        await evalIn<boolean>(`Boolean(document.querySelector(".ai-side"))`),
        false,
        `${look}: after a tab switch`,
      );
      // Folded with a conversation shown, its title and actions in the row
      await goto(`${base}&sb=0&thread=${SIDE_IDS[2]}`);
      await waitFor(() =>
        evalIn<boolean>(`Boolean(document.querySelector(".ai-stream")?.textContent.includes("Reply 2"))`),
      );
      await folded("folded with a conversation shown");
      await shot(`ai-sidebar-row-1316-folded-${theme}-${lang}`);
      await evalIn(`document.querySelector(".ai-side-toggle").focus()`);
      await sideKey("Enter", 13, "\r");
      await waitFor(() =>
        evalIn<boolean>(
          `Boolean(document.querySelector(".ai-side")) && document.activeElement?.classList.contains("ai-side-toggle")`,
        ),
      );
      assert.equal(await evalIn<string | null>(`new URLSearchParams(location.search).get("sb")`), null);
      assert.ok(sameBox((await sideLayout(pageName)).toggle, open.toggle), `${look}: the toggle unfolded`);

      assert.deepEqual(pageErrors, [], look);
      assert.deepEqual(consoleErrors, [], look);
    }
  });

  test("a delete or an Undo the service refuses says why in a toast: a refused delete puts the conversation back in its place, a refused Undo leaves it deleted, wide and in a phone's drawer", async () => {
    assert.ok(cdp);
    const client = cdp;
    const why = "The conversations could not be saved";
    const refuse = (requestId: string, sid?: string) =>
      void client
        .send(
          "Fetch.fulfillRequest",
          {
            requestId,
            responseCode: 500,
            responseHeaders: [{ name: "Content-Type", value: "application/json" }],
            body: Buffer.from(JSON.stringify({ error: why })).toString("base64"),
          },
          sid,
        )
        .catch(() => {});
    const toast = () => evalIn<string>(`document.querySelector("#toast")?.textContent || ""`);
    const toastSays = (want: string, width: number) =>
      waitFor(async () => (await toast()) === want).catch(async () => assert.fail(`${width}: toast ${await toast()}`));
    try {
      for (const [width, height, mobile] of [
        [1316, 900, false],
        [390, 844, true],
      ] as const) {
        await setViewport(width, height, mobile);
        await seedSidebar();
        const page = `http://127.0.0.1:${pluginPort}/?view=ai&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`;
        const openList = async () => {
          await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-side-toggle"))`));
          if (!mobile) return;
          const at = await middleOf(".ai-side-toggle");
          await tapAt(at.x, at.y);
        };
        await goto(page);
        await openList();
        await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".ai-side-row").length === 10`));
        const before = await sideTitles();

        // The delete is held back until the row is seen gone, then refused.
        const held: [string, string | undefined][] = [];
        harness.onFetchPaused = (requestId, sid) => {
          held.push([requestId, sid]);
        };
        await client.send(
          "Fetch.enable",
          { patterns: [{ urlPattern: "*format=ai-delete*", requestStage: "Request" }] },
          pageSession,
        );
        await evalIn(`${sideRow(sideTitle(3))}.querySelector(".ai-side-del").click()`);
        await waitFor(async () => !(await sideTitles()).includes(sideTitle(3)));
        await waitFor(async () => held.length > 0);
        refuse(...held[0]);
        await toastSays(`Failed to delete: ${why}`, width);
        assert.deepEqual(await sideTitles(), before, `${width}: the refused conversation is back in its place`);
        await shot(`ai-delete-refused-${width}-dark-en`);

        // A delete the service does, whose Undo it refuses: the conversation stays deleted, after a reload too.
        let restores = 0;
        harness.onFetchPaused = (requestId, sid) => {
          restores++;
          refuse(requestId, sid);
        };
        await client.send(
          "Fetch.enable",
          { patterns: [{ urlPattern: "*format=ai-restore*", requestStage: "Request" }] },
          pageSession,
        );
        await evalIn(`${sideRow(sideTitle(4))}.querySelector(".ai-side-del").click()`);
        await waitFor(async () => !(await sideTitles()).includes(sideTitle(4)));
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#toast .toast-action"))`));
        await evalIn(`document.querySelector("#toast .toast-action").click()`);
        await toastSays(`Failed to restore: ${why}`, width);
        assert.equal(restores, 1, `${width}: one restore asked for`);
        assert.ok(!(await sideTitles()).includes(sideTitle(4)), `${width}: a refused Undo leaves it deleted`);
        await shot(`ai-restore-refused-${width}-dark-en`);
        await client.send("Fetch.disable", {}, pageSession);
        await goto(page);
        await openList();
        await waitFor(async () => (await sideTitles()).length === 9);
        assert.ok(!(await sideTitles()).includes(sideTitle(4)), `${width}: still deleted after a reload`);
      }
    } finally {
      await client.send("Fetch.disable", {}, pageSession);
      await setViewport(1280, 800, false);
    }
  });

  test("on a phone the AI page's conversations open as a drawer over the chat from a 44px button in the sub-bar, in Chinese and English, light and dark: the drawer holds the focus, its targets are 44px, and it closes on a pick, on Escape or on a tap outside", async () => {
    await setViewport(390, 844, true);
    try {
      for (const [lang, theme, tk] of SIDE_LOOKS) {
        const look = `${lang} ${theme}`;
        await seedSidebar();
        clearErrors();
        await goto(`http://127.0.0.1:${pluginPort}/?view=ai&lang=${lang}&theme=${theme}&tk=${encodeURIComponent(tk)}`);
        await waitFor(() =>
          evalIn<boolean>(
            `Boolean(document.querySelector(".ai-side-toggle")) && Boolean(document.getElementById("ai-input"))`,
          ),
        );
        const button = await evalIn<Record<string, unknown>>(`(() => {
          const b = document.querySelector(".ai-side-toggle");
          const r = b.getBoundingClientRect();
          return {
            side: Boolean(document.querySelector(".ai-side")),
            w: r.width >= 44,
            h: r.height >= 44,
            hit: document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest(".ai-side-toggle") === b,
            label: b.getAttribute("aria-label"),
            tip: b.getAttribute("title"),
            expanded: b.getAttribute("aria-expanded"),
          };
        })()`);
        const showList = said(lang, "Show the conversation list");
        assert.deepEqual(
          button,
          { side: false, w: true, h: true, hit: true, label: showList, tip: showList, expanded: "false" },
          look,
        );

        const open = async () => {
          const at = await middleOf(".ai-side-toggle");
          await tapAt(at.x, at.y);
          await waitFor(() =>
            evalIn<boolean>(
              `Boolean(document.querySelector(".ai-side-sheet[role=dialog][aria-modal=true] .ai-side-row"))`,
            ),
          );
        };
        const closedTo = (what: string) =>
          waitFor(
            () =>
              evalIn<boolean>(
                `!document.querySelector(".ai-side") && document.activeElement?.classList.contains("ai-side-toggle")`,
              ),
            6000,
          ).catch(() => assert.fail(`${look}: ${what} did not close the drawer and give the focus back`));

        await open();
        await waitForMotionEnd(".ai-side-sheet");
        const drawer = await evalIn<Record<string, unknown>>(`(() => {
          const sheet = document.querySelector(".ai-side-sheet");
          const r = sheet.getBoundingClientRect();
          const small = [...sheet.querySelectorAll("button, .ai-side-search")]
            .map((el) => [el.className, el.getBoundingClientRect()])
            .filter(([, b]) => b.width < 44 || b.height < 44)
            .map(([c, b]) => c + " " + Math.round(b.width) + "x" + Math.round(b.height));
          return {
            label: sheet.getAttribute("aria-label"),
            head: [...sheet.querySelectorAll(".ai-side-head button")].map((b) => b.getAttribute("title") || b.textContent),
            inside: r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight,
            focus: sheet.contains(document.activeElement),
            small,
            overflow: document.documentElement.scrollWidth > innerWidth,
            del: getComputedStyle(sheet.querySelector(".ai-side-del")).opacity,
          };
        })()`);
        assert.deepEqual(
          drawer,
          {
            label: said(lang, "Conversations"),
            head: [said(lang, "New chat"), said(lang, "Close")],
            inside: true,
            focus: true,
            small: [],
            overflow: false,
            del: "1",
          },
          look,
        );
        await shot(`ai-sidebar-row-390-drawer-${theme}-${lang}`);
        assert.deepEqual(
          (await evalIn<string[]>(LOW_CONTRAST_TEXT)).filter((x) => x.startsWith("ai-side")),
          [],
          look,
        );

        await sideKey("Escape", 27);
        await closedTo("Escape");
        await open();
        await tapAt(380, 420);
        await closedTo("a tap outside");
        await open();
        await evalIn(`document.querySelector(".ai-side-close").click()`);
        await closedTo("Close");
        await open();
        await evalIn(`${sideRow(sideTitle(4))}.querySelector(".ai-side-pick").click()`);
        await waitFor(
          async () =>
            !(await evalIn<boolean>(`Boolean(document.querySelector(".ai-side"))`)) &&
            (await threadInUrl()) === SIDE_IDS[4],
        );
        await waitFor(() =>
          evalIn<boolean>(`Boolean(document.querySelector(".ai-stream")?.textContent.includes("Reply 4"))`),
        );
        assert.equal(
          await evalIn<string>(`document.querySelector(".ai-subbar-title").textContent`),
          sideTitle(4),
          look,
        );

        assert.deepEqual(pageErrors, [], look);
        assert.deepEqual(consoleErrors, [], look);
      }
    } finally {
      await setViewport(1280, 800, false);
    }
  });

  /** Gives a file field of the page `paths`, as the file picker does. */
  const setFiles = async (selector: string, paths: string[], sid = pageSession): Promise<void> => {
    assert.ok(cdp);
    const doc = await cdp.send("DOM.getDocument", { depth: -1, pierce: true }, sid);
    const root = (doc.root as { nodeId: number }).nodeId;
    const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root, selector }, sid);
    assert.ok(nodeId, `no ${selector}`);
    await cdp.send("DOM.setFileInputFiles", { nodeId, files: paths }, sid);
  };
  /** Pastes `files` (fileExpr expressions) into the element `target` selects. */
  const pasteFiles = (target: string, files: string[], sid = pageSession) =>
    evalIn(
      `(() => {
        const dt = new DataTransfer();
        for (const f of [${files.join(",")}]) dt.items.add(f);
        document.querySelector(${JSON.stringify(target)}).dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
      })()`,
      sid,
    );
  /**
   * Drags `files` over the element `target` selects and drops them there; with `hover` it only drags them over, and
   * gives the drop hint's text after the next frame.
   */
  const dragFiles = (target: string, files: string[], hover = false) =>
    evalIn<string>(`(async () => {
      const dt = new DataTransfer();
      for (const f of [${files.join(",")}]) dt.items.add(f);
      const el = document.querySelector(${JSON.stringify(target)});
      el.dispatchEvent(new DragEvent("dragover", { dataTransfer: dt, bubbles: true, cancelable: true }));
      if (!${hover}) {
        el.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
        return "";
      }
      await new Promise((r) => requestAnimationFrame(() => setTimeout(r)));
      return document.querySelector(".ai-drop-hint")?.textContent || "";
    })()`);

  const typeAndSend = (box: string, text: string) =>
    evalIn(`(() => {
      const box = document.querySelector(${JSON.stringify(box)});
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, ${JSON.stringify(text)});
      box.dispatchEvent(new Event("input", { bubbles: true }));
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    })()`);
  const lastUserParts = (): { type: string; text?: string; image_url?: { url: string } }[] => {
    const user = magpieStub?.lastMessages.findLast((m) => m.role === "user");
    assert.ok(Array.isArray(user?.content), "the last user message has parts");
    return user.content;
  };

  test("the AI page takes images by its button, a paste and a drop, shows each as a thumbnail to remove, takes up to 4 PNG, JPEG, WebP or GIF images, shrinks a large one, and sends them as the gateway's image parts; after a reload the message shows them, larger on a click", async () => {
    await setViewport(1316, 900, false);
    clearErrors();
    const url = `http://127.0.0.1:${pluginPort}/?view=ai&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`;
    await goto(url);
    await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("ai-input"))`));
    const newChat = await evalIn<boolean>(`(() => {
      const btn = [...document.querySelectorAll(".ai-subbar button")].find((b) => b.textContent.includes("New chat"));
      btn?.click();
      return Boolean(btn);
    })()`);
    if (newChat) await waitFor(() => evalIn<boolean>(`!document.querySelector(".ai-stream")`));

    const red = solidPng(40, 30, [220, 30, 30]);
    const redPath = path.join(tmpDir, "red.png");
    fs.writeFileSync(redPath, red);
    assert.deepEqual(
      await evalIn(`(() => {
        const b = document.querySelector(".ai-dock [data-ai-attach]");
        return { disabled: b.disabled, aria: b.getAttribute("aria-disabled"), label: b.getAttribute("aria-label") };
      })()`),
      { disabled: false, aria: null, label: "Attach images" },
    );
    await setFiles(".ai-dock input[data-ai-file]", [redPath]);
    await attached(".ai-dock", 1);

    await pasteFiles("#ai-input", [fileExpr("blue.png", "image/png", solidPng(30, 30, [30, 60, 220]))]);
    await attached(".ai-dock", 2);

    // A drag over the conversation shows where to drop; the drop attaches.
    const green = fileExpr("green.png", "image/png", solidPng(30, 30, [30, 200, 60]));
    assert.equal(await dragFiles(".ai-main", [green], true), "Drop images to attach");
    await dragFiles(".ai-main", [green]);
    await attached(".ai-dock", 3);
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".ai-drop-hint")`));

    await evalIn(`document.querySelector('.ai-attach-x[aria-label="Remove blue.png"]').click()`);
    await waitFor(async () => (await composer(".ai-dock")).names.join() === "red.png,green.png");

    // A file of another type is not attached, and the composer says why.
    await dragFiles(".ai-box", [fileExpr("notes.txt", "text/plain", Buffer.from("hello"))]);
    await waitFor(async () => (await composer(".ai-dock")).note.includes("notes.txt was not attached"));
    assert.equal(
      (await composer(".ai-dock")).note,
      "notes.txt was not attached: only PNG, JPEG, WebP and GIF images can be sent",
    );

    // A large image is drawn smaller before it is sent; past 4 images the rest are left out, saying how many.
    await pasteFiles("#ai-input", [fileExpr("wide.png", "image/png", solidPng(3000, 1500, [250, 200, 0]))]);
    await attached(".ai-dock", 3);
    await pasteFiles("#ai-input", [
      fileExpr("four.png", "image/png", solidPng(20, 20, [0, 0, 0])),
      fileExpr("five.png", "image/png", solidPng(20, 20, [255, 255, 255])),
    ]);
    await attached(".ai-dock", 4);
    assert.deepEqual(await composer(".ai-dock"), {
      names: ["red.png", "green.png", "wide.png", "four.png"],
      note: "A message takes up to 4 images; 1 not attached",
      loaded: true,
    });
    await shot("ai-attach-1316-dark");

    await typeAndSend("#ai-input", "what do these show?");
    await waitFor(
      () =>
        evalIn<boolean>(
          `document.querySelector(".ai-stream")?.textContent.includes("I see 4 images.") && !document.querySelector("[data-ai-stop]")`,
        ),
      8000,
    );
    const parts = lastUserParts();
    assert.deepEqual(parts[0], { type: "text", text: "what do these show?" });
    assert.equal(parts.length, 5);
    assert.ok(
      parts.slice(1).every((p) => p.type === "image_url" && p.image_url?.url.startsWith("data:image/png;base64,")),
    );
    const sent = parts.slice(1).map((p) => Buffer.from(String(p.image_url?.url).split(",")[1], "base64"));
    assert.ok(sent[0].equals(red), "a small image is sent as it is");
    assert.deepEqual(pngSize(sent[2]), [2000, 1000], "a large image is drawn 2000 px wide");
    assert.deepEqual(await composer(".ai-dock"), { names: [], note: "", loaded: true });
    assert.equal(await evalIn(`document.querySelectorAll(".ai-msg-user .ai-msg-image img").length`), 4);

    // After a reload the message's images come from the service, one by one, and are not in the page's state.
    const thread = await waitFor(() => evalIn<string>(`new URLSearchParams(location.search).get("thread") || ""`));
    await goto(`${url}&thread=${thread}`);
    await waitFor(() =>
      evalIn<boolean>(
        `(() => { const imgs = [...document.querySelectorAll(".ai-msg-user .ai-msg-image img")]; return imgs.length === 4 && imgs.every((i) => i.complete && i.naturalWidth > 0); })()`,
      ),
    );
    const state = await evalIn<string>(`document.getElementById("state").textContent`);
    assert.ok(!state.includes(red.toString("base64")), "the page state carries no image bytes");
    assert.ok(state.includes('"images":[{"id"'), "the page state names the message's images");

    await evalIn(`document.querySelectorAll(".ai-msg-user .ai-msg-image")[2].click()`);
    await waitFor(() => evalIn<boolean>(`document.querySelector(".ai-viewer img")?.naturalWidth > 0`));
    assert.deepEqual(
      await evalIn(`({
        w: document.querySelector(".ai-viewer img").naturalWidth,
        name: document.querySelector(".ai-viewer-name").textContent,
        focus: document.activeElement?.className,
      })`),
      { w: 2000, name: "wide.png", focus: "ai-viewer-close" },
    );
    await shot("ai-image-viewer-1316-dark");
    await cdp?.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape" }, pageSession);
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".ai-viewer")`));
    assert.match(await evalIn<string>(`location.search`), /view=ai/);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("a file dropped beside the drop zones, on the AI page's header or on a data view outside the dock, leaves the page and the message being written as they were", async () => {
    await setViewport(1316, 900, false);
    clearErrors();
    const file = path.join(tmpDir, "dropped.png");
    fs.writeFileSync(file, solidPng(20, 20, [10, 120, 200]));
    const theme = `lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`;
    const cases = [
      { name: "AI page header", url: `?view=ai&${theme}`, input: "#ai-input", target: "header.bar", scope: ".ai-dock" },
      {
        name: "data view beside the dock",
        url: `?view=usage&${theme}&coai=1`,
        input: "#coai-input",
        target: ".view-stage",
        scope: "#coai-win",
      },
    ];
    for (const c of cases) {
      await goto(`http://127.0.0.1:${pluginPort}/${c.url}`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(${JSON.stringify(c.input)}))`));
      await evalIn(`(() => {
        const box = document.querySelector(${JSON.stringify(c.input)});
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, "a message being written");
        box.dispatchEvent(new Event("input", { bubbles: true }));
        window.__E2E_STAY = 1;
      })()`);
      // The browser opens a dropped file in place of the page unless its dragover and drop are canceled.
      assert.deepEqual(
        await evalIn(`(() => {
          const el = document.querySelector(${JSON.stringify(c.target)});
          const dt = new DataTransfer();
          dt.items.add(${fileExpr("dropped.png", "image/png", solidPng(4, 4, [10, 120, 200]))});
          const over = new DragEvent("dragover", { dataTransfer: dt, bubbles: true, cancelable: true });
          const canceled = { dragover: !el.dispatchEvent(over), effect: dt.dropEffect };
          const drop = new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true });
          return { ...canceled, drop: !el.dispatchEvent(drop) };
        })()`),
        { dragover: true, effect: "none", drop: true },
        c.name,
      );
      const at = await evalIn<{ x: number; y: number }>(`(() => {
        const r = document.querySelector(${JSON.stringify(c.target)}).getBoundingClientRect();
        return { x: r.left + 40, y: r.top + Math.min(r.height / 2, 60) };
      })()`);
      // Then a drop as the mouse makes it.
      const data = { items: [], files: [file], dragOperationsMask: 1 };
      for (const type of ["dragEnter", "dragOver", "drop"]) {
        await cdp?.send("Input.dispatchDragEvent", { type, x: at.x, y: at.y, data }, pageSession);
      }
      await new Promise((r) => setTimeout(r, 800));
      const after = await evalIn<{ stay: unknown; draft: string; path: string }>(`({
        stay: window.__E2E_STAY,
        draft: document.querySelector(${JSON.stringify(c.input)})?.value,
        path: location.pathname,
      })`);
      assert.deepEqual(after, { stay: 1, draft: "a message being written", path: "/" }, c.name);
      assert.deepEqual((await composer(c.scope)).names, [], `${c.name}: nothing is attached`);
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("with a model that does not read images the attach button says so and offers one that does, and an image already attached holds the send; a page that reaches the service by page loads only disables the button with the reason", async () => {
    await setViewport(1316, 900, false);
    clearErrors();
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=ai&lang=en&theme=light&tk=${encodeURIComponent(LIGHT_TK)}&am=claude-opus-5-5`,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("ai-input"))`));
    const button = () =>
      evalIn<{ disabled: boolean; aria: string | null; title: string }>(`(() => {
        const b = document.querySelector(".ai-dock [data-ai-attach]");
        return { disabled: b.disabled, aria: b.getAttribute("aria-disabled"), title: b.title };
      })()`);
    assert.deepEqual(await button(), {
      disabled: false,
      aria: "true",
      title: "claude-opus-5-5 can't read images",
    });
    const red = fileExpr("red.png", "image/png", solidPng(10, 10, [220, 30, 30]));
    await pasteFiles("#ai-input", [red]);
    await waitFor(async () => (await composer(".ai-dock")).note !== "");
    assert.deepEqual(await composer(".ai-dock"), {
      names: [],
      note: "claude-opus-5-5 can't read images",
      loaded: true,
    });
    assert.equal(
      await evalIn(`document.querySelector(".ai-attach-switch")?.textContent`),
      "Switch to claude-sonnet-5-5",
    );
    await shot("ai-attach-no-vision-1316-light");

    await evalIn(`document.querySelector(".ai-attach-switch").click()`);
    await waitFor(() =>
      evalIn<boolean>(`document.getElementById("ai-model-btn").textContent.includes("claude-sonnet-5-5")`),
    );
    assert.deepEqual(await button(), {
      disabled: false,
      aria: null,
      title: "Attach images, or paste or drop them here",
    });
    await pasteFiles("#ai-input", [red]);
    await attached(".ai-dock", 1);

    // Back on the model that cannot read it, the image stays, the composer says why, and Send waits.
    await evalIn(`document.getElementById("ai-model-btn").click()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".pop [role=option]"))`));
    await evalIn(
      `[...document.querySelectorAll(".pop [role=option]")].find((x) => x.textContent.includes("claude-opus-5-5")).click()`,
    );
    await waitFor(() =>
      evalIn<boolean>(`document.getElementById("ai-model-btn").textContent.includes("claude-opus-5-5")`),
    );
    assert.deepEqual(await composer(".ai-dock"), {
      names: ["red.png"],
      note: "claude-opus-5-5 can't read images",
      loaded: true,
    });
    assert.equal(
      await evalIn(`document.querySelector(".ai-attach-switch")?.textContent`),
      "Switch to claude-sonnet-5-5",
    );
    assert.equal(await evalIn(`document.querySelector("[data-ai-send]").disabled`), true);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);

    // Where fetch does not reach the service, nothing can be uploaded: the button is off and says why.
    harness.blockCrossOriginFetch = true;
    try {
      await goto(`http://127.0.0.1:${proxyPort}/host`);
      const sid = await waitFor(() => frameWhere(`Boolean(document.querySelector(".coai-fab"))`), 8000);
      await evalIn(`document.querySelector(".coai-fab").click()`, sid);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#coai-win [data-ai-attach]"))`, sid));
      const reason = "Images can't be attached here: this page reaches the Insights service by page loads only";
      assert.deepEqual(
        await evalIn(
          `(() => {
          const b = document.querySelector("#coai-win [data-ai-attach]");
          return { disabled: b.disabled, title: b.title };
        })()`,
          sid,
        ),
        { disabled: true, title: reason },
      );
      await pasteFiles("#coai-input", [red], sid);
      await waitFor(async () => (await composer("#coai-win", sid)).note !== "");
      assert.deepEqual(await composer("#coai-win", sid), { names: [], note: reason, loaded: true });
    } finally {
      harness.blockCrossOriginFetch = false;
    }
  });

  test("the AI model picker shows each model's window and whether it reasons, in English and Chinese, wide and on a phone", async () => {
    const cases = [
      { w: 1316, h: 900, mobile: false, lang: "en", reasoning: "reasoning" },
      { w: 390, h: 844, mobile: true, lang: "zh", reasoning: "\u63a8\u7406" },
      { w: 390, h: 844, mobile: true, lang: "en", reasoning: "reasoning" },
      { w: 1316, h: 900, mobile: false, lang: "zh", reasoning: "\u63a8\u7406" },
    ];
    for (const c of cases) {
      const at = `${c.w} ${c.lang}`;
      await setViewport(c.w, c.h, c.mobile);
      clearErrors();
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=ai&lang=${c.lang}&theme=light&tk=${encodeURIComponent(LIGHT_TK)}`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("ai-model-btn"))`));
      await evalIn(`document.getElementById("ai-model-btn").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".pop [role=option]"))`));
      const rows = await evalIn<{ name: string; sub: string; inside: boolean }[]>(`(() => {
        const pop = document.querySelector(".pop").getBoundingClientRect();
        return [...document.querySelectorAll(".pop [role=option]")].map((li) => {
          const sub = li.querySelector(".n");
          const r = sub?.getBoundingClientRect();
          return {
            name: li.querySelector(".name").textContent,
            sub: sub?.textContent || "",
            inside: !r || (r.left >= pop.left - 0.5 && r.right <= pop.right + 0.5),
          };
        });
      })()`);
      assert.deepEqual(
        rows,
        [
          { name: "claude-sonnet-5-5", sub: `1M \u00b7 ${c.reasoning}`, inside: true },
          { name: "claude-opus-5-5", sub: "200K", inside: true },
        ],
        at,
      );
      await shot(`ai-model-facts-${c.w}-${c.lang}`);
      assert.deepEqual(pageErrors, [], at);
      assert.deepEqual(consoleErrors, [], at);
    }
  });

  /** Opens a new AI chat in `lang` and asks two questions, each answered before the next. */
  const twoExchanges = async (lang: string, theme = "light"): Promise<void> => {
    const tk = theme === "light" ? LIGHT_TK : DARK_TK;
    await goto(`http://127.0.0.1:${pluginPort}/?view=ai&lang=${lang}&theme=${theme}&tk=${encodeURIComponent(tk)}`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("ai-input"))`));
    for (const [n, q] of ["What did key k-1 spend today?", "And yesterday?"].entries()) {
      await typeAndSend("#ai-input", q);
      await waitFor(
        () =>
          evalIn<boolean>(
            `document.querySelectorAll(".ai-stream .ai-msg-bot").length === ${n + 1} && !document.querySelector("[data-ai-stop]")`,
          ),
        8000,
      );
    }
  };

  /** The compaction lines the thread shows: their head, whether open, and their summary's text. */
  const compactedLines = () =>
    evalIn<
      { head: string; open: boolean; body: string }[]
    >(`[...document.querySelectorAll(".ai-stream .ai-compacted")].map((d) => ({
      head: d.querySelector("summary b").textContent,
      open: d.open,
      body: d.querySelector(".ai-compacted-body").textContent,
    }))`);

  test("Compact now in the AI page's menu on a phone replaces the earlier conversation with the model's summary, shown as a line that unfolds to it, in English and Chinese", async () => {
    await setViewport(390, 844, true);
    for (const [lang, head, item] of [
      ["en", "Earlier conversation compacted", "Compact now"],
      ["zh", "\u8f83\u65e9\u7684\u5bf9\u8bdd\u5df2\u538b\u7f29", "\u7acb\u5373\u538b\u7f29"],
    ]) {
      clearErrors();
      assert.ok(magpieStub);
      const before = magpieStub.summaries;
      await twoExchanges(lang);
      await evalIn(`document.querySelector(".head-more").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".page-menu"))`));
      const items = await evalIn<{ text: string; disabled: boolean }[]>(
        `[...document.querySelectorAll(".page-menu [role=menuitem]")].map((b) => ({ text: b.textContent, disabled: b.disabled }))`,
      );
      assert.deepEqual(
        items.find((x) => x.text === item),
        { text: item, disabled: false },
        `${lang}: the menu offers it`,
      );
      await evalIn(
        `[...document.querySelectorAll(".page-menu [role=menuitem]")].find((b) => b.textContent === ${JSON.stringify(item)}).click()`,
      );
      await waitFor(async () => (await compactedLines()).length === 1, 8000);
      assert.equal(magpieStub.summaries, before + 1, `${lang}: the model was asked once for a summary`);
      const [line] = await compactedLines();
      assert.deepEqual([line.head, line.open], [head, false], `${lang}: a folded line`);
      await evalIn(`document.querySelector(".ai-stream .ai-compacted summary").click()`);
      const open = (await compactedLines())[0];
      assert.equal(open.open, true);
      assert.match(open.body, /key k-1 spent \$12\.30/, `${lang}: it unfolds to the summary`);
      const fits = await evalIn<boolean>(`(() => {
        const r = document.querySelector(".ai-stream .ai-compacted").getBoundingClientRect();
        return r.right <= document.documentElement.clientWidth + 0.5 && document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1;
      })()`);
      assert.equal(fits, true, `${lang}: the line fits the phone`);
      await shot(`ai-compacted-390-${lang}`);
      // The next question goes on from the summary, the earlier exchange no longer sent as it was.
      await typeAndSend("#ai-input", "What is left?");
      await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".ai-stream .ai-msg-bot").length === 3`), 8000);
      const sent = magpieStub.lastMessages.map((m) => String(m.content));
      assert.ok(sent.some((c) => c.startsWith("[System notice] The conversation before this point was compacted")));
      assert.ok(!sent.includes("What did key k-1 spend today?"), `${lang}: the first exchange is summarised`);
      assert.deepEqual(pageErrors, [], lang);
      assert.deepEqual(consoleErrors, [], lang);
    }
  });

  test("the AI page offers the model's reasoning levels beside its picker and sends the one picked, keeps it with the chat, and hides it for a model without levels, in English and Chinese, wide and on a phone", async () => {
    const cases = [
      { w: 1316, h: 900, mobile: false, lang: "en", def: "Default effort", modelDefault: "Model's default" },
      {
        w: 390,
        h: 844,
        mobile: true,
        lang: "zh",
        def: "\u9ed8\u8ba4\u5f3a\u5ea6",
        modelDefault: "\u6a21\u578b\u9ed8\u8ba4",
      },
      { w: 390, h: 844, mobile: true, lang: "en", def: "Default effort", modelDefault: "Model's default" },
      {
        w: 1316,
        h: 900,
        mobile: false,
        lang: "zh",
        def: "\u9ed8\u8ba4\u5f3a\u5ea6",
        modelDefault: "\u6a21\u578b\u9ed8\u8ba4",
      },
    ];
    const effortText = () => evalIn<string | null>(`document.getElementById("ai-effort-btn")?.textContent ?? null`);
    for (const c of cases) {
      const at = `${c.w} ${c.lang}`;
      await setViewport(c.w, c.h, c.mobile);
      clearErrors();
      assert.ok(magpieStub);
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=ai&lang=${c.lang}&theme=dark&tk=${encodeURIComponent(DARK_TK)}&am=claude-sonnet-5-5`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("ai-effort-btn"))`));
      assert.equal(await effortText(), c.def, `${at}: the model's default at first`);
      await evalIn(`document.getElementById("ai-effort-btn").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".pop [role=option]"))`));
      assert.deepEqual(
        await evalIn<string[]>(`[...document.querySelectorAll(".pop [role=option] .name")].map((x) => x.textContent)`),
        [c.modelDefault, "low", "medium", "high"],
        at,
      );
      const inView = await evalIn<boolean>(`(() => {
        const r = document.querySelector(".pop").getBoundingClientRect();
        return r.left >= 0 && r.top >= 0 && r.right <= innerWidth + 0.5 && r.bottom <= innerHeight + 0.5;
      })()`);
      assert.equal(inView, true, `${at}: the picker is in view`);
      await evalIn(
        `[...document.querySelectorAll(".pop [role=option]")].find((x) => x.querySelector(".name").textContent === "high").click()`,
      );
      await waitFor(async () => (await effortText()) === "high");
      const overflow = await evalIn<boolean>(
        `document.documentElement.scrollWidth > document.documentElement.clientWidth + 1`,
      );
      assert.equal(overflow, false, `${at}: nothing spills out`);
      await shot(`ai-effort-${c.w}-${c.lang}`);
      await typeAndSend("#ai-input", "Think hard about key k-1.");
      await waitFor(
        () =>
          evalIn<boolean>(
            `Boolean(document.querySelector(".ai-stream .ai-msg-bot")) && !document.querySelector("[data-ai-stop]")`,
          ),
        8000,
      );
      assert.equal(magpieStub.lastEffort, "high", `${at}: sent with the message`);
      // The chat keeps it: opened again, it shows the effort its messages asked for.
      const thread = await evalIn<string>(`new URLSearchParams(location.search).get("thread")`);
      assert.ok(thread);
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=ai&lang=${c.lang}&theme=dark&tk=${encodeURIComponent(DARK_TK)}&am=claude-sonnet-5-5&thread=${thread}`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("ai-effort-btn"))`));
      assert.equal(await effortText(), "high", `${at}: kept with the chat`);
      // A model that lists no levels has no effort to pick.
      await evalIn(`document.getElementById("ai-model-btn").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".pop [role=option]"))`));
      await evalIn(
        `[...document.querySelectorAll(".pop [role=option]")].find((x) => x.textContent.includes("claude-opus-5-5")).click()`,
      );
      await waitFor(async () => (await effortText()) === null);
      assert.deepEqual(pageErrors, [], at);
      assert.deepEqual(consoleErrors, [], at);
    }
  });

  test("the composer's context meter shows the chat's tokens against its budget, says where it compacts, and its menu compacts it now, in English and Chinese, wide and on a phone, light and dark", async () => {
    const cases = [
      { w: 1316, h: 900, mobile: false, lang: "en", theme: "light", near: "Near 102K", item: "Compact now" },
      { w: 390, h: 844, mobile: true, lang: "zh", theme: "dark", near: "102K", item: "\u7acb\u5373\u538b\u7f29" },
      { w: 390, h: 844, mobile: true, lang: "en", theme: "light", near: "Near 102K", item: "Compact now" },
      { w: 1316, h: 900, mobile: false, lang: "zh", theme: "dark", near: "102K", item: "\u7acb\u5373\u538b\u7f29" },
    ];
    for (const c of cases) {
      const at = `${c.w} ${c.lang} ${c.theme}`;
      await setViewport(c.w, c.h, c.mobile);
      clearErrors();
      assert.ok(magpieStub);
      const tk = c.theme === "light" ? LIGHT_TK : DARK_TK;
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=ai&lang=${c.lang}&theme=${c.theme}&tk=${encodeURIComponent(tk)}`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("ai-input"))`));
      assert.equal(
        await evalIn(`Boolean(document.getElementById("ai-context"))`),
        false,
        `${at}: none before the chat`,
      );
      await twoExchanges(c.lang, c.theme);
      await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("ai-context"))`));
      const meter = await evalIn<{
        text: string;
        title: string;
        near: boolean;
        inside: boolean;
        overflow: boolean;
        sendAtRight: boolean;
      }>(`(() => {
        const b = document.getElementById("ai-context");
        const r = b.getBoundingClientRect();
        const box = document.querySelector(".ai-dock .ai-box").getBoundingClientRect();
        const bar = document.querySelector(".ai-dock .ai-box-bar").getBoundingClientRect();
        const send = document.querySelector("[data-ai-send]").getBoundingClientRect();
        return {
          text: b.querySelector(".ai-ctx-n").textContent,
          title: b.title,
          near: b.classList.contains("near"),
          inside: r.left >= box.left - 0.5 && r.right <= box.right + 0.5,
          overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
          sendAtRight: Math.abs(send.right - bar.right) <= 1 && Math.abs(send.top - r.top) <= 6,
        };
      })()`);
      // The stub counts far fewer prompt tokens than the rough ones sent, so the ratio is its least, 0.8, and the 160K
      // cap of rough tokens is 128K as counted.
      assert.match(meter.text, /^\d+(\.\d+)?K? \/ 128K$/, `${at}: counted tokens against the 1M model's capped budget`);
      assert.ok(meter.title.includes(c.near), `${at}: the tooltip says where it compacts: ${meter.title}`);
      assert.deepEqual(
        [meter.near, meter.inside, meter.overflow, meter.sendAtRight],
        [false, true, false, true],
        `${at}: quiet, inside the composer, beside Send at its right however the bar wraps`,
      );
      await shot(`ai-context-meter-${c.w}-${c.lang}-${c.theme}`);

      await evalIn(`document.getElementById("ai-context").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-ctx-menu"))`));
      const menu = await evalIn<{ note: string; item: string; disabled: boolean; inView: boolean }>(`(() => {
        const m = document.querySelector(".ai-ctx-menu");
        const r = m.getBoundingClientRect();
        const b = m.querySelector("[role=menuitem]");
        return {
          note: m.querySelector(".ai-ctx-note").textContent,
          item: b.textContent,
          disabled: b.disabled,
          inView: r.left >= 0 && r.top >= 0 && r.right <= innerWidth + 0.5 && r.bottom <= innerHeight + 0.5,
        };
      })()`);
      assert.equal(menu.note, meter.title, `${at}: the menu says what the tooltip says, for a phone`);
      assert.deepEqual([menu.item, menu.disabled, menu.inView], [c.item, false, true], at);
      await shot(`ai-context-menu-${c.w}-${c.lang}-${c.theme}`);
      const before = magpieStub.summaries;
      await evalIn(`document.querySelector(".ai-ctx-menu [role=menuitem]").click()`);
      await waitFor(async () => (await compactedLines()).length === 1, 8000);
      assert.equal(magpieStub.summaries, before + 1, `${at}: compacted from the meter's menu`);
      assert.deepEqual(pageErrors, [], at);
      assert.deepEqual(consoleErrors, [], at);
    }
  });

  test("the dock takes and sends images too, and a composer holding images and a note fits a 390px phone and a 1316px window, light and dark, its text at 4.5:1", async () => {
    const cases = [
      { w: 390, h: 844, mobile: true, theme: `theme=light&tk=${encodeURIComponent(LIGHT_TK)}`, name: "390-light" },
      { w: 1316, h: 900, mobile: false, theme: `theme=dark&tk=${encodeURIComponent(DARK_TK)}`, name: "1316-dark" },
      { w: 390, h: 844, mobile: true, theme: `theme=dark&tk=${encodeURIComponent(DARK_TK)}`, name: "390-dark" },
      { w: 1316, h: 900, mobile: false, theme: `theme=light&tk=${encodeURIComponent(LIGHT_TK)}`, name: "1316-light" },
    ];
    for (const c of cases) {
      await setViewport(c.w, c.h, c.mobile);
      clearErrors();
      await goto(`http://127.0.0.1:${pluginPort}/?view=usage&lang=en&${c.theme}&coai=1`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#coai-win #coai-input"))`));
      await pasteFiles("#coai-input", [
        fileExpr(
          "a-screenshot-with-a-rather-long-name-from-the-clipboard.png",
          "image/png",
          solidPng(400, 300, [90, 90, 200]),
        ),
        fileExpr("photo.png", "image/png", solidPng(300, 400, [200, 90, 90])),
        fileExpr("notes.txt", "text/plain", Buffer.from("x")),
      ]);
      await attached("#coai-win", 2);
      await waitFor(async () => (await composer("#coai-win")).note !== "");
      const fit = await evalIn<{ page: boolean; outside: string[] }>(`(() => {
        const win = document.getElementById("coai-win").getBoundingClientRect();
        const outside = [...document.querySelectorAll("#coai-win .ai-attach-note, #coai-win .ai-attach-note *, #coai-win .ai-attach-list, #coai-win .ai-attach-item")]
          .filter((el) => { const r = el.getBoundingClientRect(); return r.left < win.left - 0.5 || r.right > win.right + 0.5; })
          .map((el) => el.className);
        return { page: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1, outside };
      })()`);
      assert.deepEqual(fit, { page: false, outside: [] }, c.name);
      const inNote = LOW_CONTRAST_TEXT.replace(
        'document.querySelectorAll("body *")',
        'document.querySelectorAll("#coai-win .ai-attach-note *")',
      );
      assert.notEqual(inNote, LOW_CONTRAST_TEXT);
      assert.deepEqual(await evalIn<string[]>(inNote), [], c.name);
      await shot(`dock-attach-${c.name}`);
      await typeAndSend("#coai-input", "and these?");
      await waitFor(
        () => evalIn<boolean>(`document.querySelector(".coai-body")?.textContent.includes("I see 2 images.")`),
        8000,
      );
      assert.equal(lastUserParts().filter((p) => p.type === "image_url").length, 2, c.name);
      assert.equal(await evalIn(`document.querySelectorAll(".coai-body .ai-msg-user .ai-msg-image img").length`), 2);
      assert.deepEqual(pageErrors, [], c.name);
      assert.deepEqual(consoleErrors, [], c.name);
    }
  });

  test("a turn of many lookups shows its answer right under the question, with the lookups in one line that unfolds to each, on a wide page and a phone", async () => {
    clearErrors();
    const now = Date.now();
    const labels = ["Query usage statistics", "Read magpie configuration", "Inspect sessions and request records"];
    const lookups = Array.from({ length: 18 }, (_, i) => [
      ...(i % 6 ? [] : [{ role: "assistant", text: `Next, part ${i / 6 + 1}.`, model: "claude-sonnet-5-5", ms: 1200 }]),
      {
        role: "tool",
        name: "query_usage",
        label: labels[i % 3],
        plain: `Query usage · day ${i + 1}`,
        args: { period: "7d" },
        ms: 1045,
        summary: "12 requests",
        detail: "{}",
      },
    ]).flat();
    const answer = { role: "assistant", text: "**team-alpha** spent the most.", model: "claude-sonnet-5-5", ms: 4000 };
    const talk = {
      id: "10a6ca1d",
      title: "Who spent most",
      model: "claude-sonnet-5-5",
      items: [{ role: "user", text: "Which key spent the most this week?" }, ...lookups, answer],
      messages: [{ role: "user", content: "Which key spent the most this week?" }],
      createdAt: now,
      updatedAt: now,
      running: false,
      error: "",
    };
    await saveThreads([talk]);
    for (const [width, height, lang] of [
      [1316, 900, "en"],
      [390, 844, "zh"],
    ] as const) {
      await setViewport(width, height, width < 500);
      await goto(`http://127.0.0.1:${pluginPort}/?view=ai&thread=10a6ca1d&lang=${lang}&theme=light`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-steps"))`));
      const seen = await evalIn<Record<string, unknown>>(`(() => {
        const stream = document.querySelector(".ai-stream");
        const steps = stream.querySelector(".ai-steps");
        const box = (e) => e.getBoundingClientRect();
        return {
          parts: [...stream.children].map((x) => x.className.split(" ").at(-1)),
          count: steps.querySelector("summary b").textContent,
          what: steps.querySelector(".ai-steps-what").textContent,
          whatShows: box(steps.querySelector(".ai-steps-what")).width > 120,
          oneLine: box(steps.querySelector("summary")).height < 30,
          wide: document.getElementById("ai-scroll").scrollWidth - document.getElementById("ai-scroll").clientWidth,
          apart: box(stream.querySelector(":scope > .ai-msg-bot")).top - box(stream.querySelector(".ai-msg-user")).bottom < 90,
          metas: stream.querySelectorAll(":scope > .ai-msg-bot .ai-msg-meta").length,
        };
      })()`);
      assert.deepEqual(seen, {
        parts: ["ai-msg-user", "ai-steps", "ai-msg-bot"],
        count: lang === "zh" ? "查了 18 项" : "18 lookups",
        what: labels.join(" · "),
        whatShows: true,
        oneLine: true,
        wide: 0,
        apart: true,
        metas: 1,
      });
      await shot(`steps-${width}-light-${lang}`);
      await evalIn(`document.querySelector(".ai-steps > summary").click()`);
      assert.deepEqual(
        await evalIn(`(() => {
          const rows = [...document.querySelectorAll(".ai-steps-body > .ai-tool")];
          return [rows.length, rows[0].querySelector("b").textContent, rows[0].querySelector(".faint").textContent, document.querySelectorAll(".ai-steps-body > .ai-msg-bot").length];
        })()`),
        [18, "Query usage · day 1", lang === "zh" ? "1.0 秒" : "1.0s", 3],
      );
      await shot(`steps-open-${width}-light-${lang}`);
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("a reply's lists, quote, code and links read as written, wide and on a phone; its code can be copied, and in magpie's frame, which opens no links, so can an address", async () => {
    clearErrors();
    const now = Date.now();
    const text = [
      "Two ways to cut the cost, *cheapest first*:",
      "",
      "1. Move `team-alpha` to a smaller model:",
      "   - its long sessions, see [the routing docs](https://docs.example/routing)",
      "   - ~~its batch jobs~~ (already moved)",
      "2. Lower the limit:",
      "",
      "   ```sh",
      "   magpie keys limit team-alpha --daily 20 --note 'a line far longer than any phone is wide, so it scrolls in its box'",
      "   ```",
      "",
      "- [x] read the week",
      "- [ ] change a route",
      "",
      "> A limit takes effect with the next request.",
      "",
      "| Command | For |",
      "| --- | :-: |",
      "| `magpie log \\| tail` | the log |",
    ].join("\n");
    const talk = {
      id: "10a6ca1e",
      title: "Cut the cost",
      model: "claude-sonnet-5-5",
      items: [
        { role: "user", text: "How do I cut the cost?" },
        { role: "assistant", text, model: "claude-sonnet-5-5", ms: 4000 },
      ],
      messages: [{ role: "user", content: "How do I cut the cost?" }],
      createdAt: now,
      updatedAt: now,
      running: false,
      error: "",
    };
    await saveThreads([talk]);
    const code = `magpie keys limit team-alpha --daily 20 --note 'a line far longer than any phone is wide, so it scrolls in its box'`;
    const copied = (sid?: string) => evalIn<string>(`window.__copied ?? ""`, sid);
    const watchCopy = (sid?: string) =>
      evalIn(
        `(() => { document.execCommand = (cmd) => { window.__copied = document.body.lastElementChild.value; return cmd === "copy"; }; })()`,
        sid,
      );
    const said = (sid?: string) => evalIn<string>(`document.querySelector(".toast")?.textContent ?? ""`, sid);
    for (const [width, lang, theme] of [
      [1316, "en", "light"],
      [390, "zh", "dark"],
    ] as const) {
      const at = `${width} ${lang} ${theme}`;
      const tk = encodeURIComponent(theme === "dark" ? DARK_TK : LIGHT_TK);
      await setViewport(width, 844, width < 500);
      await goto(`http://127.0.0.1:${pluginPort}/?view=ai&thread=10a6ca1e&lang=${lang}&theme=${theme}&tk=${tk}`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-output table"))`));
      const seen = await evalIn(`(() => {
        const out = document.querySelector(".ai-stream .ai-output");
        const box = document.getElementById("ai-scroll");
        const link = out.querySelector("a");
        return {
          blocks: [...out.children].map((x) => x.tagName),
          nested: [...out.querySelectorAll("ol > li")].map((li) => [...li.children].map((x) => x.tagName)),
          struck: out.querySelector("del").textContent,
          ticked: [...out.querySelectorAll(".md-task > input")].map((x) => x.checked),
          link: [link.textContent, link.href, link.target, link.rel],
          cell: out.querySelector("td").textContent,
          wide: box.scrollWidth - box.clientWidth,
          codeScrolls: out.querySelector("pre").scrollWidth > out.querySelector("pre").clientWidth,
        };
      })()`);
      assert.deepEqual(
        seen,
        {
          blocks: ["P", "OL", "UL", "BLOCKQUOTE", "DIV"],
          nested: [["CODE", "UL"], ["DIV"]],
          struck: "its batch jobs",
          ticked: [true, false],
          link: ["the routing docs", "https://docs.example/routing", "_blank", "noopener noreferrer"],
          cell: "magpie log | tail",
          wide: 0,
          codeScrolls: width < 500,
        },
        at,
      );
      await shot(`markdown-${width}-${theme}-${lang}`);
      await watchCopy();
      await evalIn(`document.querySelector(".md-code-bar button").click()`);
      assert.equal(await copied(), code, at);
      await waitFor(
        async () => (await said()) === (lang === "zh" ? "\u5df2\u590d\u5236\u4ee3\u7801" : "Copied the code"),
      );
    }

    await setViewport(1280, 800, false);
    await goto(`http://127.0.0.1:${proxyPort}/host?view=ai&thread=10a6ca1e`);
    const sid = await waitFor(() => frameWhere(`Boolean(document.querySelector(".ai-output .md-link"))`), 8000);
    await watchCopy(sid);
    assert.equal(await evalIn(`document.querySelectorAll(".ai-output a").length`, sid), 0);
    await evalIn(`document.querySelector(".ai-output .md-link").click()`, sid);
    assert.equal(await copied(sid), "https://docs.example/routing");
    await waitFor(async () => (await said(sid)) === "Copied the address: open it in a browser");
    await shot("markdown-framed");
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("the context menu tells what the chat's requests cost and opens them as a session, and says nothing where magpie has none of them", async () => {
    clearErrors();
    const now = Date.now();
    const talk = {
      id: "10a6ca1f",
      title: "Who spent most",
      model: "claude-sonnet-5-5",
      items: [
        { role: "user", text: "Which key spent the most?" },
        { role: "assistant", text: "team-alpha.", model: "claude-sonnet-5-5", ms: 4000 },
      ],
      messages: [{ role: "user", content: "Which key spent the most?" }],
      createdAt: now,
      updatedAt: now,
      running: false,
      error: "",
    };
    await saveThreads([talk]);
    await setViewport(1280, 800, false);
    await goto(`http://127.0.0.1:${pluginPort}/?view=ai&thread=10a6ca1f&lang=en&theme=light`);
    const items = () =>
      evalIn<string[]>(`[...document.querySelectorAll(".ai-ctx-menu [role=menuitem]")].map((x) => x.textContent)`);
    const menu = async () => {
      await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("ai-context"))`));
      await evalIn(`document.getElementById("ai-context").click()`);
      await waitFor(async () => (await items()).length > 0);
      await new Promise((r) => setTimeout(r, 300));
    };
    await menu();
    assert.deepEqual(await items(), ["Compact now"]);
    await evalIn(`document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }))`);
    await waitFor(async () => (await items()).length === 0);

    await evalIn(`(() => {
      const ask = window.fetch.bind(window);
      window.fetch = (url, init) => {
        const q = new URL(url, location.href).searchParams;
        if (q.get("format") !== "ai-spend" || q.get("thread") !== "10a6ca1f") return ask(url, init);
        return Promise.resolve(new Response(JSON.stringify({ calls: 1204, cost: 1234.56 }), { headers: { "Content-Type": "application/json" } }));
      };
    })()`);
    await menu();
    assert.deepEqual(await items(), ["Compact now", "This chat1,204 requests · $1,234.56"]);
    await shot("ai-context-spend-1280-light-en");
    await evalIn(`document.querySelector(".ai-ctx-menu [role=menuitem]:last-child").click()`);
    await waitFor(() =>
      evalIn<boolean>(`(() => {
        const q = new URLSearchParams(location.search);
        return q.get("view") === "requests" && q.get("mode") === "sessions" && q.get("sid") === "insights-10a6ca1f";
      })()`),
    );
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });
}
