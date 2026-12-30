import assert from "node:assert/strict";
import { test } from "node:test";
import { LOCAL_CLOCK } from "../../src/server/util.ts";
import { BC, COLOR_FNS, DARK_TK } from "./fixtures.ts";
import {
  cdp,
  clearErrors,
  consoleErrors,
  evalIn,
  goto,
  ledger,
  pageErrors,
  pageSession,
  pluginPort,
  setViewport,
  waitFor,
} from "./harness.ts";

/** The suite's first tests. Some start on the page the test before them leaves, so they keep this order. */
export function registerOpeningTests(): void {
  test("desktop dark: all 6 views switch without reload, errors or horizontal overflow, with the theme background", async () => {
    await setViewport(1280, 800, false);
    clearErrors();
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=usage&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}&bc=${encodeURIComponent(BC)}`,
    );

    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ptabs button.on"))`));
    await evalIn(`window.__E2E_ALIVE = 1`);

    const init = await evalIn<{ htmlBg: string; bodyBg: string; overflow: number }>(`({
      htmlBg: getComputedStyle(document.documentElement).backgroundColor,
      bodyBg: getComputedStyle(document.body).backgroundColor,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    })`);
    assert.equal(init.htmlBg, "rgb(22, 22, 25)");
    assert.equal(init.bodyBg, "rgb(22, 22, 25)");
    assert.ok(init.overflow <= 1, `horizontal overflow on usage: ${init.overflow}px`);

    for (const label of [
      "Analysis",
      "Requests & sessions",
      "Accounts & limits",
      "Failures & retries",
      "AI assistant",
      "Usage",
    ]) {
      await evalIn(`(() => {
        const btn = [...document.querySelectorAll(".ptabs button")].find((b) => b.textContent.includes(${JSON.stringify(label)}));
        if (!btn) throw new Error("tab not found: " + ${JSON.stringify(label)});
        btn.click();
      })()`);
      await waitFor(() =>
        evalIn<boolean>(`(() => {
          const on = document.querySelector(".ptabs button.on")?.textContent || "";
          const stage = document.querySelector(".view-stage");
          return on.includes(${JSON.stringify(label)}) && Boolean(stage) && stage.offsetHeight > 120;
        })()`),
      );
      const check = await evalIn<{ alive: boolean; overflow: number }>(`({
        alive: window.__E2E_ALIVE === 1,
        overflow: document.documentElement.scrollWidth - window.innerWidth,
      })`);
      assert.equal(check.alive, true, `tab "${label}" triggered unexpected full page reload`);
      assert.ok(check.overflow <= 1, `horizontal overflow on "${label}": ${check.overflow}px`);
    }

    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("filter popover opens within the viewport and closes on Escape without errors", async () => {
    clearErrors();
    await evalIn(`(() => {
      const btn = [...document.querySelectorAll(".ptabs button")].find((b) => b.textContent.includes("Analysis"));
      btn?.click();
    })()`);
    await waitFor(() =>
      evalIn<boolean>(`Boolean(document.querySelector(".ptabs button.on")?.textContent?.includes("Analysis"))`),
    );
    await evalIn(`(() => {
      const btn = [...document.querySelectorAll("button")].find((b) => b.textContent.includes("Gateway key"));
      if (!btn) throw new Error("filter button not found");
      btn.click();
    })()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".pop"))`));
    const rect = await evalIn<{
      left: number;
      right: number;
      top: number;
      bottom: number;
      w: number;
      h: number;
    }>(`(() => {
      const r = document.querySelector(".pop").getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, w: window.innerWidth, h: window.innerHeight };
    })()`);
    assert.ok(rect.left >= 0 && rect.right <= rect.w + 1);
    assert.ok(rect.top >= 0 && rect.bottom <= rect.h + 1);
    await evalIn(
      `(document.activeElement || document).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`,
    );
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".pop")`));
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("the calendar's today and a quick range are magpie's days, not the browser's", async () => {
    assert.ok(cdp && ledger);
    await setViewport(1280, 800, false);
    clearErrors();
    // magpie at UTC+14 and the browser at UTC-11 are 25 hours apart, so their dates always differ.
    ledger.adoptClock({ offset: 14 * 60, shift: 0 });
    await cdp.send("Emulation.setTimezoneOverride", { timezoneId: "Pacific/Pago_Pago" }, pageSession);
    try {
      const at = (days: number) => new Date(Date.now() + 14 * 3600000 + days * 86400000).toISOString().slice(0, 10);
      const today = at(0);
      const yesterday = at(-1);
      await goto(`http://127.0.0.1:${pluginPort}/?view=usage&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-bar .range-opt"))`));
      await evalIn(`document.querySelector(".view-bar .range-opt").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".rm-day.today"))`));
      const shown = await evalIn<{ today: string; month: string }>(`({
        today: document.querySelector(".rm-day.today").textContent,
        month: document.querySelector(".rm-month").textContent,
      })`);
      const monthOf = (day: string) =>
        new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", { year: "numeric", month: "long", timeZone: "UTC" });
      assert.deepEqual(shown, { today: String(Number(today.slice(8))), month: monthOf(today) });

      await evalIn(`[...document.querySelectorAll(".rm-span")].find((b) => b.textContent === "Yesterday").click()`);
      await waitFor(() => evalIn<boolean>(`new URLSearchParams(location.search).get("period") === "custom"`));
      const range = await evalIn<{ from: string | null; to: string | null; label: string }>(`(() => {
        const q = new URLSearchParams(location.search);
        return { from: q.get("from"), to: q.get("to"), label: document.querySelector(".view-bar .range-opt").textContent };
      })()`);
      const name = new Date(`${yesterday}T12:00:00Z`).toLocaleDateString("en-US", {
        weekday: "short",
        month: "short",
        day: "numeric",
        timeZone: "UTC",
      });
      assert.deepEqual({ from: range.from, to: range.to }, { from: yesterday, to: yesterday });
      assert.ok(range.label.includes(name), `range label "${range.label}" should name ${name}`);
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      await cdp.send("Emulation.setTimezoneOverride", { timezoneId: "" }, pageSession);
      ledger.adoptClock(LOCAL_CLOCK);
    }
  });

  test("filter picker: values picked by keyboard and left out reach the URL, the pill and the picker again", async () => {
    clearErrors();
    const pageUrl = (view: string) =>
      `http://127.0.0.1:${pluginPort}/?view=${view}&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}&bc=${encodeURIComponent(BC)}`;
    await goto(pageUrl("usage"));
    const openModelPicker = () =>
      evalIn(`(() => {
        const btn = [...document.querySelectorAll(".view-bar .filter-btn")].find((b) => b.textContent.includes("Model"));
        if (!btn) throw new Error("model filter button not found");
        btn.click();
      })()`);
    const key = (k: string, ctrl = false) =>
      evalIn(
        `document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(k)}, ctrlKey: ${ctrl}, bubbles: true }))`,
      );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-bar .filter-btn"))`));
    await openModelPicker();
    await waitFor(() => evalIn<boolean>(`document.activeElement?.closest(".filter-pop") !== null`));
    const listed = `[...document.querySelectorAll(".filter-pop li[role=option] .name")].map((x) => x.textContent)`;
    await waitFor(async () => (await evalIn<string[]>(listed)).length > 1);
    const [all, ...names] = await evalIn<string[]>(listed);
    assert.equal(all, "All Model");
    assert.ok(names.length >= 2, `model options: ${names.length}`);
    await key("Enter");
    await key("ArrowDown");
    await key("Enter");
    await waitFor(() =>
      evalIn<boolean>(`document.querySelectorAll(".filter-pop li[aria-selected=true]").length === 2`),
    );
    await evalIn(`document.querySelector(".filter-pop .pick-foot").click()`);
    await waitFor(() => evalIn<boolean>(`new URLSearchParams(location.search).get("model")?.startsWith("!") === true`));
    assert.equal(await evalIn<boolean>(`Boolean(document.querySelector(".filter-pop.is-exclude"))`), true);
    await key("Escape");
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".filter-pop")`));
    const model = await evalIn<string>(`new URLSearchParams(location.search).get("model")`);
    assert.equal(model, `!${[names[0], names[1]].sort().join(",")}`);
    const pill = await evalIn<string>(
      `document.querySelector(".view-bar .filter-btn.on.is-exclude")?.textContent || ""`,
    );
    assert.match(pill, /^Modelnot /);

    await openModelPicker();
    await waitFor(() =>
      evalIn<boolean>(`document.querySelectorAll(".filter-pop.is-exclude li[aria-selected=true]").length === 2`),
    );
    const kept = await evalIn<string[]>(
      `[...document.querySelectorAll(".filter-pop li[aria-selected=true] .name")].map((x) => x.textContent)`,
    );
    assert.deepEqual(kept.sort(), [names[0], names[1]].sort());
    await key("Escape");
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".filter-pop")`));
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
    // The next tests start on the analysis view and watch the page for reloads from here on.
    await goto(pageUrl("analysis"));
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ptabs button.on"))`));
    await evalIn(`window.__E2E_ALIVE = 1`);
  });

  test("floating co-view AI window: borderless nested styles apply, and a streamed send runs without reload or errors", async () => {
    clearErrors();
    await evalIn(`document.querySelector(".coai-fab")?.click()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".coai-win"))`));

    const flat = await evalIn<{
      boxBorder: string | null;
      modelBorder: string | null;
      suggestBorder: string | null;
      winAlpha: number;
    }>(`(() => {
      ${COLOR_FNS}
      const box = document.querySelector(".coai-dock .ai-box");
      const modelBtn = document.querySelector(".coai-dock .ai-box-bar .text.action");
      const suggest = document.querySelector(".coai-suggest");
      return {
        boxBorder: box ? getComputedStyle(box).borderTopWidth : null,
        modelBorder: modelBtn ? getComputedStyle(modelBtn).borderTopWidth : null,
        suggestBorder: suggest ? getComputedStyle(suggest).borderTopWidth : null,
        winAlpha: parse(getComputedStyle(document.querySelector(".coai-win")).backgroundColor)[3],
      };
    })()`);
    assert.equal(flat.boxBorder, "0px");
    assert.equal(flat.modelBorder, "0px");
    assert.equal(flat.suggestBorder, "0px");
    assert.equal(flat.winAlpha, 1, "the page shows through the AI window");

    await evalIn(`document.querySelector(".coai-suggest")?.click()`);
    await waitFor(
      () => evalIn<boolean>(`Boolean(document.querySelector(".coai-body")?.textContent?.includes("test passed"))`),
      8000,
    );
    assert.equal(await evalIn<boolean>(`window.__E2E_ALIVE === 1`), true);

    // Open AI history popover and delete the thread, verifying clean deletion and empty state
    await evalIn(`(() => {
      const btn = [...document.querySelectorAll(".coai-head button")].find((b) => b.textContent.includes("History"));
      if (!btn) throw new Error("AI history button not found");
      btn.click();
    })()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".pop .pop-del"))`));
    await evalIn(`document.querySelector(".pop .pop-del")?.click()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".coai-empty"))`));
    assert.equal(await evalIn<boolean>(`window.__E2E_ALIVE === 1`), true);

    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);

    await evalIn(
      `document.querySelector(".coai-head button[title*='Collapse'], .coai-head button[aria-label*='Collapse']")?.click()`,
    );
  });

  test("settings modal: open, load config, test the connection and close without errors; it holds the keyboard's focus while open and gives it back", async () => {
    assert.ok(cdp);
    const client = cdp;
    clearErrors();
    await evalIn(`(() => { const b = document.querySelector("[data-open-settings]"); b.focus(); b.click(); })()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".cfg-modal"))`));
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".cfg-modal")?.textContent?.includes("Loading")`));
    assert.ok(
      await evalIn<boolean>(`document.activeElement?.closest(".cfg-backdrop") != null`),
      "the dialog takes the focus",
    );
    // Tab, then Shift+Tab, go round the dialog's own controls and never reach the page behind it.
    const outside: string[] = [];
    for (const shift of [false, true]) {
      for (let i = 0; i < 30; i++) {
        for (const type of ["rawKeyDown", "keyUp"]) {
          await client.send(
            "Input.dispatchKeyEvent",
            { type, key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, modifiers: shift ? 8 : 0 },
            pageSession,
          );
        }
        const at = await evalIn<string>(
          `(() => { const a = document.activeElement; return a?.closest(".cfg-backdrop") ? "" : a?.tagName + "." + a?.className; })()`,
        );
        if (at) outside.push(at);
      }
    }
    assert.deepEqual(outside, [], "Tab left the dialog");

    const flatCfg = await evalIn<{ top: string | null; bottom: string | null }>(`(() => {
      const st = document.querySelector(".cfg-status");
      return {
        top: st ? getComputedStyle(st).borderTopWidth : null,
        bottom: st ? getComputedStyle(st).borderBottomWidth : null,
      };
    })()`);
    assert.equal(flatCfg.top, "0px");
    assert.equal(flatCfg.bottom, "1px");

    // A request with a header of its own takes a preflight, which an authenticating proxy such as Cloudflare
    // Access refuses for want of its cookie: the settings test goes as a plain text POST, its token in the body.
    await evalIn(`(() => {
      window.__posts = [];
      const real = window.fetch;
      window.fetch = (url, init = {}) => {
        if (init.method === "POST") window.__posts.push({ url: String(url), headers: Object.keys(init.headers || {}), type: (init.headers || {})["Content-Type"], body: String(init.body || "") });
        return real(url, init);
      };
      const btn = [...document.querySelectorAll(".cfg-modal button")].find((b) => b.textContent.includes("Test connection"));
      btn?.click();
    })()`);
    await waitFor(() =>
      evalIn<boolean>(
        `Boolean(document.querySelector(".cfg-modal")?.textContent?.includes("Available") || document.querySelector(".cfg-modal")?.textContent?.includes("passed") || document.querySelector(".cfg-modal .cfg-banner"))`,
      ),
    );
    const posts = await evalIn<{ url: string; headers: string[]; type: string; body: string }[]>(`window.__posts`);
    assert.ok(
      posts.some((p) => p.url.includes("format=settings")),
      JSON.stringify(posts),
    );
    for (const p of posts) {
      assert.deepEqual([p.headers, p.type], [["Content-Type"], "text/plain;charset=UTF-8"], p.url);
      assert.ok(!/[?&]token=/.test(p.url), "no token in the address");
      assert.equal(typeof JSON.parse(p.body).pageToken, "string");
    }
    await evalIn(`document.querySelector(".cfg-close")?.click()`);
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".cfg-modal")`));
    assert.ok(
      await evalIn<boolean>(`document.activeElement?.matches("[data-open-settings]") === true`),
      "the focus goes back to the Settings button",
    );
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("followed from the boot page, the page comes in part by part once and drops the asking from its address; a reload does not, nor does it for a reader who wants less motion", async () => {
    assert.ok(cdp);
    clearErrors();
    await setViewport(1280, 800, false);
    const { identifier } = await cdp.send(
      "Page.addScriptToEvaluateOnNewDocument",
      {
        source: `window.__entered = 0; addEventListener("animationstart", (e) => { if (e.animationName === "enter") window.__entered++; });`,
      },
      pageSession,
    );
    const motion = (value: string) =>
      cdp?.send(
        "Emulation.setEmulatedMedia",
        { features: value ? [{ name: "prefers-reduced-motion", value }] : [] },
        pageSession,
      );
    const url = `http://127.0.0.1:${pluginPort}/?view=overview&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`;
    const shown = () => waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".hub .hub-cell"))`));
    const entered = () => evalIn<number>("window.__entered");
    const done = () => waitFor(() => evalIn<boolean>(`!document.documentElement.classList.contains("entering")`));
    try {
      await motion("no-preference");
      await goto(`${url}&enter=1`);
      await shown();
      await waitFor(async () => (await entered()) >= 5);
      assert.equal(
        await evalIn<boolean>(`Boolean(document.querySelector("#app .tube"))`),
        false,
        "the opening is left",
      );
      assert.equal(await evalIn<string | null>(`new URLSearchParams(location.search).get("enter")`), null);
      await done();

      await goto(await evalIn<string>("location.href"));
      await shown();
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(await entered(), 0, "played again");

      await motion("reduce");
      await goto(`${url}&enter=1`);
      await shown();
      await done();
      assert.equal(await entered(), 0, "played with less motion wanted");
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      await motion("");
      await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier }, pageSession);
    }
  });
}
