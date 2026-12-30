import assert from "node:assert/strict";
import { test } from "node:test";
import { DARK_TK } from "./fixtures.ts";
import {
  cdp,
  clearErrors,
  consoleErrors,
  evalIn,
  goto,
  harness,
  pageErrors,
  pageSession,
  pluginPort,
  setViewport,
  waitFor,
} from "./harness.ts";

export function registerFiltersTests(): void {
  test("the range picker's Tonight says when its window starts, in English and Chinese", async () => {
    await setViewport(1280, 800, false);
    const titles: string[] = [];
    for (const lang of ["en", "zh"]) {
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=usage&lang=${lang}&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-bar .segs .opt"))`));
      titles.push(await evalIn<string>(`document.querySelector(".view-bar .segs .opt").title`));
    }
    // The suite runs at midday, so the latest 18:00 was yesterday's.
    assert.deepEqual(titles, ["From 18:00 yesterday until now", "从昨天 18:00 到现在"]);
  });

  test("filter bar: a pick in a filter's menu takes effect at once and leaves it open, closing it gives focus back to its button, and the clear control is a button of its own", async () => {
    await setViewport(1280, 800, false);
    clearErrors();
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
    );
    const btn = `document.querySelector('.view-bar [data-filter="model"]')`;
    const key = (k: string, ctrl = false) =>
      evalIn(
        `document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(k)}, ctrlKey: ${ctrl}, bubbles: true }))`,
      );
    await waitFor(() => evalIn<boolean>(`Boolean(${btn})`));
    await evalIn(`${btn}.click()`);
    await waitFor(() => evalIn<boolean>(`document.activeElement?.closest(".filter-pop") !== null`));
    await key("Escape");
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".filter-pop") && document.activeElement === ${btn}`));

    await evalIn(`${btn}.click()`);
    await waitFor(() => evalIn<boolean>(`document.activeElement?.closest(".filter-pop") !== null`));
    await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".filter-pop li[role=option]").length > 1`));
    await key("Enter");
    await waitFor(() =>
      evalIn<boolean>(`new URLSearchParams(location.search).has("model") && Boolean(${btn}.classList.contains("on"))`),
    );
    assert.equal(await evalIn<number>(`document.querySelectorAll(".filter-pop li[aria-selected=true]").length`), 1);
    await key("Escape");
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".filter-pop") && document.activeElement === ${btn}`));
    const clear = await evalIn<{ tag: string; nested: boolean; tab: number; label: string }>(`(() => {
      const x = document.querySelector(".view-bar .filter-clear-x");
      return { tag: x.tagName, nested: Boolean(x.parentElement.closest("button")), tab: x.tabIndex, label: x.getAttribute("aria-label") };
    })()`);
    assert.deepEqual(clear, { tag: "BUTTON", nested: false, tab: 0, label: "Clear Model filter" });
    await evalIn(`document.querySelector(".view-bar .filter-clear-x").click()`);
    await waitFor(() => evalIn<boolean>(`!new URLSearchParams(location.search).has("model")`));
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("a range or filter being loaded shows as chosen at once and goes back if the load fails, and the stored-range notice is in place before the data, so nothing moves when it lands", async () => {
    assert.ok(cdp);
    const client = cdp;
    await setViewport(1280, 900, false);
    clearErrors();
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const pageUrl = (q: string) =>
      `http://127.0.0.1:${pluginPort}/?view=requests&mode=records&${q}&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`;
    await goto(pageUrl("period=all"));
    const oldest = await waitFor(() =>
      evalIn<string>(
        `document.querySelector(".view-stage .notice")?.textContent.match(/\\d{4}-\\d{2}-\\d{2}/)?.[0] || ""`,
      ),
    );
    // A range from the first stored day has no notice; one starting two days earlier has, and the same rows.
    const since = await evalIn<number>(`Math.floor((Date.now() - new Date("${oldest}T00:00:00").getTime()) / 3600000)`);
    assert.ok(since >= 2, `first stored day ${oldest}`);
    const longer = since + 47;
    await goto(pageUrl(`period=hours&hours=${since - 1}`));
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-tabs"))`));
    assert.equal(await evalIn<boolean>(`Boolean(document.querySelector(".view-stage .notice"))`), false);

    let fail = false;
    harness.onFetchPaused = (requestId, sid) => {
      setTimeout(() => {
        if (fail) void client.send("Fetch.failRequest", { requestId, errorReason: "Failed" }, sid).catch(() => {});
        else void client.send("Fetch.continueRequest", { requestId }, sid).catch(() => {});
      }, 1500);
    };
    await client.send(
      "Fetch.enable",
      { patterns: [{ urlPattern: "*format=json*", requestStage: "Request" }] },
      pageSession,
    );
    const shown = () =>
      evalIn<string>(
        `[...document.querySelectorAll(".view-bar .segs .opt:not(.range-opt)[aria-pressed=true]")].map((b) => b.textContent).join() + "|" + (document.querySelector(".view-bar .range-opt.on")?.textContent || "")`,
      );
    try {
      await evalIn(
        `window.__shifts = []; new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__shifts.push({ t: e.startTime, v: e.value }); }).observe({ type: "layout-shift" })`,
      );
      await evalIn(`document.querySelector(".view-bar .range-opt").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".range-menu .rm-hours input"))`));
      await evalIn(
        `(() => { const box = document.querySelector(".range-menu .rm-hours input"); box.focus(); box.select(); })()`,
      );
      await client.send("Input.insertText", { text: String(longer) }, pageSession);
      const t0 = await evalIn<number>(`performance.now()`);
      for (const type of ["keyDown", "keyUp"]) {
        await client.send(
          "Input.dispatchKeyEvent",
          { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: type === "keyDown" ? "\r" : undefined },
          pageSession,
        );
      }
      await sleep(400);
      assert.equal(
        await evalIn<boolean>(`Boolean(document.querySelector(".view-stage .notice"))`),
        true,
        "no notice while the range loads",
      );
      assert.match(await shown(), new RegExp(`^\\|.*${longer}`));
      await waitFor(
        () =>
          evalIn<boolean>(
            `new URLSearchParams(location.search).get("hours") === "${longer}" && !document.querySelector(".view-stage.loading")`,
          ),
        8000,
      );
      await sleep(300);
      const late = await evalIn<number>(
        `window.__shifts.filter((s) => s.t > ${t0} + 500).reduce((a, s) => a + s.v, 0)`,
      );
      assert.equal(late, 0, "the page moved when the data arrived");

      fail = true;
      await evalIn(
        `[...document.querySelectorAll(".view-bar .segs .opt")].find((b) => b.textContent === "30d").click()`,
      );
      await sleep(300);
      assert.equal(await shown(), "30d|", "the period asked for is not shown while it loads");
      await waitFor(async () => new RegExp(`^\\|.*${longer}`).test(await shown()), 6000);

      fail = false;
      const model = `document.querySelector('.view-bar [data-filter="model"]')`;
      await evalIn(`${model}.click()`);
      await waitFor(() => evalIn<boolean>(`document.activeElement?.closest(".filter-pop") != null`));
      await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".filter-pop li[role=option]").length > 1`));
      await evalIn(
        `document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))`,
      );
      await sleep(300);
      // The URL takes the filter when its view arrives; until then the button already shows it.
      assert.deepEqual(
        await evalIn<[boolean, boolean]>(
          `[${model}.classList.contains("on"), new URLSearchParams(location.search).has("model")]`,
        ),
        [true, false],
        "the filter shows only once its view arrives",
      );
      await waitFor(
        () =>
          evalIn<boolean>(
            `new URLSearchParams(location.search).has("model") && !document.querySelector(".view-stage.loading")`,
          ),
        8000,
      );
    } finally {
      harness.onFetchPaused = (requestId, sid) => {
        void client.send("Fetch.continueRequest", { requestId }, sid).catch(() => {});
      };
      await client.send("Fetch.disable", {}, pageSession);
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(
      consoleErrors.filter((e) => !e.includes("ERR_FAILED")),
      [],
    );
  });

  test("an open filter picker keeps Tab and Shift+Tab among its own controls", async () => {
    assert.ok(cdp);
    const client = cdp;
    await setViewport(1280, 800, false);
    clearErrors();
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
    );
    const btn = `document.querySelector('.view-bar [data-filter="model"]')`;
    await waitFor(() => evalIn<boolean>(`Boolean(${btn})`));
    await evalIn(`${btn}.click()`);
    await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".filter-pop li[role=option]").length > 1`));
    await evalIn(`document.querySelectorAll(".filter-pop li[role=option]")[1].click()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".filter-pop .pick-foot"))`));
    const tab = async (shift = false) => {
      for (const type of ["rawKeyDown", "keyUp"]) {
        await client.send(
          "Input.dispatchKeyEvent",
          { type, key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, modifiers: shift ? 8 : 0 },
          pageSession,
        );
      }
      return evalIn<string>(
        `document.activeElement.closest(".filter-pop") ? document.activeElement.className : "outside: " + document.activeElement.tagName`,
      );
    };
    assert.deepEqual([await tab(), await tab(), await tab(true)], ["pick-foot", "pick-foot", "pick-foot"]);
    assert.equal(await evalIn<boolean>(`Boolean(document.querySelector(".filter-pop"))`), true);
    await evalIn(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("what a view shows is picked over its range and filters, and the search ends their row; a search of the sessions, which no range narrows, leaves the range out", async () => {
    clearErrors();
    const look = () =>
      evalIn<{ tabs: string; order: boolean; search: boolean; range: boolean }>(`(() => {
        const box = (x) => document.querySelector(x)?.getBoundingClientRect();
        const [tabs, bar, card] = [box(".view-tabs"), box(".view-bar"), box(".view-stage .subscription-card")];
        return {
          tabs: document.querySelector(".view-tabs [aria-pressed=true]")?.textContent.replace(/[\\s:\\d,].*/, "") ?? "",
          order: tabs.bottom <= bar.top && bar.bottom <= card.top,
          search: Boolean(document.querySelector(".view-bar #req-search")),
          range: Boolean(document.querySelector(".view-bar .range-opt")),
        };
      })()`);
    for (const [width, height, phone] of [
      [1316, 900, false],
      [390, 844, true],
    ] as const) {
      await setViewport(width, height, phone);
      for (const [query, tabs, search, range] of [
        ["view=requests&period=7d", "Sessions", true, true],
        ["view=requests&period=7d&mode=records", "Requests", true, true],
        ["view=requests&period=7d&q=alpha", "Sessions", true, false],
        ["view=analysis&period=7d", "Each", false, true],
      ] as const) {
        await goto(`http://127.0.0.1:${pluginPort}/?${query}&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`);
        await waitFor(() =>
          evalIn<boolean>(
            `Boolean(document.querySelector(".view-tabs [aria-pressed=true]")) && !document.querySelector("[aria-busy=true]")`,
          ),
        );
        assert.deepEqual(await look(), { tabs, order: true, search, range }, `${width} ${query}`);
      }
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });
}
