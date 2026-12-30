import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { dayStart } from "../../src/server/util.ts";
import { dayOptions } from "../../src/server/views/filter.ts";
import { fmtCount, fmtMoney } from "../../src/shared/format.ts";
import { ZH } from "../../src/shared/i18n-zh.ts";
import { DARK_TK, LIGHT_TK, makeMockRows } from "./fixtures.ts";
import {
  cdp,
  clearErrors,
  consoleErrors,
  evalIn,
  goto,
  harness,
  ledger,
  pageErrors,
  pageSession,
  pluginPort,
  routeIn,
  setMotion,
  setViewport,
  userAgent,
  waitFor,
} from "./harness.ts";
import { manyKeys } from "./helpers.ts";

export function registerShellTests(): void {
  test("page language differs from the browser language: server text in the data packet and settings modal follows the page language", async () => {
    assert.ok(cdp);
    // magpie's desktop webview sends the system's Accept-Language, which may differ from magpie's language.
    await cdp.send("Emulation.setUserAgentOverride", { userAgent, acceptLanguage: "zh-CN" }, pageSession);
    try {
      clearErrors();
      await goto(`http://127.0.0.1:${pluginPort}/?view=ai&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ptabs button.on"))`));

      // The packet is copied from a selected textarea; keep the text that was selected.
      await evalIn(`(() => {
        const select = HTMLTextAreaElement.prototype.select;
        HTMLTextAreaElement.prototype.select = function () {
          window.__copied = this.value;
          return select.call(this);
        };
      })()`);
      await evalIn(
        `[...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Copy for another AI").click()`,
      );
      const copied = await waitFor(() => evalIn<string>(`window.__copied || ""`));
      assert.match(copied, /^Here is the aggregated stats summary \(JSON\) from the magpie gateway\./);

      await evalIn(`document.querySelector("[data-open-settings]")?.click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".cfg-modal"))`));
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".cfg-modal")?.textContent?.includes("Loading")`));
      await evalIn(
        `[...document.querySelectorAll(".cfg-modal button")].find((b) => b.textContent.includes("Test connection"))?.click()`,
      );
      // The test result line names its target, a text the server writes.
      await waitFor(() =>
        evalIn<boolean>(
          `/Gateway connected|Cannot connect to gateway|Test failed/.test(document.querySelector(".cfg-modal")?.textContent || "")`,
        ),
      );
      const modal = await evalIn<string>(`document.querySelector(".cfg-modal")?.textContent || ""`);
      assert.ok(modal.includes("Local (127.0.0.1"), `settings test target is not in the page's language: ${modal}`);
      await evalIn(`document.querySelector(".cfg-close")?.click()`);
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".cfg-modal")`));
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      await cdp.send("Emulation.setUserAgentOverride", { userAgent, acceptLanguage: "en-US" }, pageSession);
    }
  });

  test("English interface: the 8 views on desktop and mobile show no Chinese interface text, horizontal overflow or errors", async () => {
    for (const [width, height, mobile] of [
      [1280, 800, false],
      [390, 844, true],
    ] as const) {
      await setViewport(width, height, mobile);
      for (const view of ["overview", "usage", "analysis", "requests", "accounts", "anomalies", "checks", "ai"]) {
        clearErrors();
        await goto(`http://127.0.0.1:${pluginPort}/?view=${view}&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`);
        await waitFor(() =>
          evalIn<boolean>(`(() => {
            const stage = document.querySelector(".view-stage");
            return Boolean(document.querySelector(".ptabs button.on")) && Boolean(stage) && stage.offsetHeight > 120;
          })()`),
        );
        const page = await evalIn<{ lang: string; chinese: string[]; overflow: number }>(`(() => {
          return {
            lang: document.documentElement.lang,
            chinese: [...new Set(document.body.innerText.match(/\\S*[\\u4e00-\\u9fff]\\S*/g) || [])].slice(0, 10),
            overflow: document.documentElement.scrollWidth - window.innerWidth,
          };
        })()`);
        const where = `${view} at ${width}px`;
        assert.equal(page.lang, "en-US", where);
        assert.deepEqual(page.chinese, [], `Chinese interface text on ${where}`);
        assert.ok(page.overflow <= 1, `horizontal overflow on ${where}: ${page.overflow}px`);
        assert.deepEqual(pageErrors, [], where);
        assert.deepEqual(consoleErrors, [], where);
      }
    }
  });

  test("a request that gets no answer shows a message and changes nothing: no reload, and the next click fetches", async () => {
    assert.ok(cdp);
    const client = cdp;
    await setViewport(1280, 800, false);
    clearErrors();
    await goto(`http://127.0.0.1:${pluginPort}/?view=usage&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ptabs button.on"))`));

    // To the page, a service that is restarting looks like a refused request.
    let refusing = true;
    const navigations: string[] = [];
    client.on("Page.frameNavigated", (params, sid) => {
      const frame = params.frame as { url: string; parentId?: string };
      if (sid === pageSession && !frame.parentId) navigations.push(frame.url);
    });
    harness.onFetchPaused = (requestId, sid) => {
      void client
        .send(
          refusing ? "Fetch.failRequest" : "Fetch.continueRequest",
          refusing ? { requestId, errorReason: "ConnectionRefused" } : { requestId },
          sid,
        )
        .catch(() => {});
    };
    await client.send(
      "Fetch.enable",
      { patterns: [{ urlPattern: "*format=json*", requestStage: "Request" }] },
      pageSession,
    );
    try {
      await evalIn(`window.__E2E_ALIVE = 1; document.querySelectorAll(".ptabs button")[2].click()`);
      await waitFor(() =>
        evalIn<boolean>(
          `/Could not reach the Insights service/.test(document.getElementById("toast")?.textContent || "")`,
        ),
      );
      assert.equal(
        await evalIn<boolean>(`document.querySelector("#tab-usage").classList.contains("on")`),
        true,
        "the failed switch left the current view",
      );
    } finally {
      refusing = false;
      await client.send("Fetch.disable", {}, pageSession);
    }
    await evalIn(`document.querySelectorAll(".ptabs button")[2].click()`);
    await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".ptabs button")[2].classList.contains("on")`));
    assert.equal(await evalIn<number>(`window.__E2E_ALIVE`), 1, "the page reloaded");
    assert.deepEqual(navigations, []);
    assert.doesNotMatch(await evalIn<string>(`location.search`), /nf=/);
    assert.deepEqual(pageErrors, []);
  });

  test("a slow load shows a skeleton for a view not loaded yet in the tab panel and at the height of the view it replaces, and dims and disables the shown view while it reloads", async () => {
    assert.ok(cdp);
    const client = cdp;
    await setViewport(1280, 800, false);
    clearErrors();
    await goto(`http://127.0.0.1:${pluginPort}/?view=usage&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ptabs button.on"))`));
    harness.onFetchPaused = (requestId, sid) => {
      setTimeout(() => void client.send("Fetch.continueRequest", { requestId }, sid).catch(() => {}), 1200);
    };
    await client.send(
      "Fetch.enable",
      { patterns: [{ urlPattern: "*format=json*", requestStage: "Request" }] },
      pageSession,
    );
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const footTop = `Math.round(document.querySelector(".foot").getBoundingClientRect().top + scrollY)`;
    try {
      const footBefore = await evalIn<number>(footTop);
      await evalIn(
        `[...document.querySelectorAll(".ptabs button")].find((b) => b.textContent.includes("Accounts")).click()`,
      );
      await sleep(400);
      const switching = await evalIn<{
        tab: string;
        skeleton: string;
        stages: number;
        bar: string;
        barTop: number;
        foot: number;
        panel: string;
      }>(`({
        tab: document.querySelector(".ptabs button.on")?.textContent || "",
        skeleton: document.querySelector('.view-stage[aria-busy="true"] [data-skeleton]')?.dataset.skeleton || "",
        stages: document.querySelectorAll(".view-stage").length,
        bar: document.querySelector('.view-stage[aria-busy="true"] .view-bar')?.textContent || "",
        barTop: Math.round(document.querySelector(".view-bar")?.getBoundingClientRect().top || 0),
        foot: ${footTop},
        panel: (() => {
          const panel = document.getElementById(document.querySelector(".ptabs button.on").getAttribute("aria-controls"));
          return panel ? panel.getAttribute("role") + " " + document.getElementById(panel.getAttribute("aria-labelledby"))?.textContent + " " + Boolean(panel.querySelector("[data-skeleton]")) : "none";
        })(),
      })`);
      assert.match(switching.tab, /Accounts/);
      assert.equal(
        switching.panel,
        "tabpanel Accounts & limits true",
        "the skeleton is not the tab panel of the view it loads",
      );
      assert.equal(switching.foot, footBefore, "the content below moved when the skeleton replaced the view");
      assert.equal(switching.skeleton, "accounts", "no accounts-shaped skeleton while the view loads");
      assert.equal(switching.stages, 1, "the old view stayed visible next to the skeleton");
      assert.match(switching.bar, /Upstream account.*7d/, "the accounts filter bar is not kept while loading");
      await waitFor(() =>
        evalIn<boolean>(`!document.querySelector("[aria-busy]") && !document.querySelector(".skeleton")`),
      );
      const barTop = await evalIn<number>(
        `Math.round(document.querySelector(".view-bar").getBoundingClientRect().top)`,
      );
      assert.equal(barTop, switching.barTop, "the filter bar moved when the view arrived");

      await evalIn(
        `[...document.querySelectorAll(".view-stage button")].find((b) => b.textContent.trim() === "7d").click()`,
      );
      await sleep(400);
      const reloading = await evalIn<{ busy: boolean; opacity: string; pointer: string }>(`(() => {
        const stage = document.querySelector(".view-stage");
        return {
          busy: stage?.getAttribute("aria-busy") === "true" && stage.classList.contains("loading"),
          opacity: stage ? getComputedStyle(stage).opacity : "",
          pointer: stage ? getComputedStyle(stage).pointerEvents : "",
        };
      })()`);
      assert.deepEqual(reloading, { busy: true, opacity: "0.55", pointer: "none" });
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".view-stage.loading")`));
    } finally {
      harness.onFetchPaused = (requestId, sid) => {
        void client.send("Fetch.continueRequest", { requestId }, sid).catch(() => {});
      };
      await client.send("Fetch.disable", {}, pageSession);
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("Chinese page: interface text comes from the dictionary the service inlines", async () => {
    clearErrors();
    await goto(`http://127.0.0.1:${pluginPort}/?view=usage&lang=zh&theme=dark`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ptabs button.on"))`));
    const page = await evalIn<{ lang: string; tab: string; title: string }>(`({
      lang: document.documentElement.lang,
      tab: document.querySelector(".ptabs button.on")?.textContent || "",
      title: document.title,
    })`);
    assert.equal(page.lang, "zh-CN");
    assert.equal(page.tab, ZH.Usage);
    assert.equal(page.title, ZH.Insights);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("Back to a step left at the page's end on a phone lands there, though the view takes its full height after it draws", async () => {
    assert.ok(ledger);
    clearErrors();
    await setViewport(390, 600, true);
    const now = Date.now();
    ledger.merge(manyKeys(46000, now));
    const shown: Record<string, string> = {
      analysis: `Boolean(document.querySelector(".view-stage .aa-table tbody tr"))`,
      usage: `Boolean(document.querySelector(".view-stage .kpi-card"))`,
    };
    const tab = async (label: string, view: string) => {
      await evalIn(
        `[...document.querySelectorAll(".ptabs button")].find((b) => b.textContent.includes(${JSON.stringify(label)})).click()`,
      );
      await waitFor(() => evalIn<boolean>(`location.search.includes("view=${view}") && ${shown[view]}`));
    };
    try {
      for (const [view, other, otherLabel] of [
        ["analysis", "usage", "Usage"],
        ["usage", "analysis", "Analysis"],
      ]) {
        await goto(
          `http://127.0.0.1:${pluginPort}/?view=${view}&period=7d&lang=en&theme=light&tk=${encodeURIComponent(LIGHT_TK)}`,
        );
        await waitFor(() => evalIn<boolean>(shown[view]));
        await new Promise((r) => setTimeout(r, 300));
        const left = await evalIn<number>(
          `(() => { scrollTo(0, document.documentElement.scrollHeight); return Math.round(scrollY); })()`,
        );
        assert.ok(left > 200, `${view}: scrollY ${left}`);
        await tab(otherLabel, other);
        // A phone's Back is in the header's menu.
        await evalIn(`document.querySelector(".head-more").click()`);
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".page-menu"))`));
        await evalIn(
          `[...document.querySelectorAll(".page-menu button")].find((b) => b.textContent === "Back").click()`,
        );
        await waitFor(() => evalIn<boolean>(`location.search.includes("view=${view}") && ${shown[view]}`));
        await new Promise((r) => setTimeout(r, 1200));
        const back = await evalIn<number>("Math.round(scrollY)");
        assert.ok(Math.abs(back - left) <= 1, `${view}: scrollY ${back} of ${left}`);
      }
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(now - 24 * 3600_000, now, routeIn(46000, 46016));
      await setViewport(1280, 800, false);
    }
  });

  test("every view keeps the page's width, the tabs' place and one length for the header's and the bar's lines, scrolling or not", async () => {
    clearErrors();
    await setViewport(1600, 700, false);
    const measure = async (view: string) => {
      await goto(`http://127.0.0.1:${pluginPort}/?view=${view}&period=24h&lang=en&theme=light`);
      await waitFor(() =>
        evalIn<boolean>(`Boolean(document.querySelector("[role=tab]")) && !document.querySelector(".skeleton")`),
      );
      return evalIn<{ client: number; tab: number; head: string; bar: string; scrolls: boolean }>(`(() => {
        const line = (sels) => {
          for (const s of sels) {
            const e = document.querySelector(s);
            if (e && parseFloat(getComputedStyle(e).borderBottomWidth) > 0) {
              const b = e.getBoundingClientRect();
              return Math.round(b.left) + "-" + Math.round(b.right);
            }
          }
          return "none";
        };
        return {
          client: document.documentElement.clientWidth,
          tab: Math.round(document.querySelector("[role=tab]").getBoundingClientRect().left),
          head: line(["header.bar", "header.bar .page-head"]),
          bar: line([".view-bar", ".ai-subbar", ".ai-subbar-inner"]),
          scrolls: document.documentElement.scrollHeight > innerHeight,
        };
      })()`);
    };
    const usage = await measure("usage");
    const ai = await measure("ai");
    assert.equal(usage.scrolls, true, "Usage outgrows a 700px window");
    assert.equal(ai.scrolls, false);
    assert.equal(usage.head, usage.bar, "the header's line and the view bar's line");
    assert.deepEqual(
      { client: ai.client, tab: ai.tab, head: ai.head, bar: ai.bar },
      { client: usage.client, tab: usage.tab, head: usage.head, bar: usage.bar },
      "the AI view, which does not scroll, against Usage, which does",
    );
    assert.deepEqual(pageErrors, []);
  });

  test("Back and Forward step through views, filters and drill-downs without a page load, with the browser's keys, and a refresh is not a step", async () => {
    clearErrors();
    await setViewport(1280, 900, false);
    await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=24h&lang=en&theme=light`);
    // Model and provider rows filter; a key row opens in place.
    const filterRow = ".view-stage tbody:not(#key-tbody) tr[tabindex]";
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(${JSON.stringify(filterRow)}))`));
    await evalIn(`window.__SAME_DOC = 1`);
    const steps = () =>
      evalIn<{ back: boolean; forward: boolean; search: string }>(
        `(() => {
          const [b, f] = document.querySelectorAll(".head-steps button");
          return { back: !b.disabled, forward: !f.disabled, search: location.search };
        })()`,
      );
    const press = (i: 0 | 1) => evalIn(`document.querySelectorAll(".head-steps button")[${i}].click()`);
    assert.deepEqual(
      { ...(await steps()), search: "" },
      { back: false, forward: false, search: "" },
      "a fresh page has no steps",
    );

    // Two steps: a filter from a row, then another view.
    await evalIn(`document.querySelector(${JSON.stringify(filterRow)}).click()`);
    await waitFor(async () => (await steps()).back);
    const filtered = (await steps()).search;
    await evalIn(
      `[...document.querySelectorAll(".ptabs button")].find((b) => b.textContent.includes("Requests")).click()`,
    );
    await waitFor(async () => /view=requests/.test((await steps()).search));

    // A refresh shows the same step again.
    await evalIn(`document.querySelector(".head-global [aria-label=Refresh]")?.click()`);
    await new Promise((r) => setTimeout(r, 400));

    await press(0);
    await waitFor(async () => (await steps()).search === filtered);
    assert.deepEqual(await steps(), { back: true, forward: true, search: filtered });
    await press(0);
    await waitFor(async () => !/model=/.test((await steps()).search));
    assert.deepEqual(await steps(), {
      back: false,
      forward: true,
      search: "?view=usage&period=24h&lang=en&theme=light",
    });

    // The browser's keys: ⌘] on a Mac, Alt+→ elsewhere.
    const mac = await evalIn<boolean>(`/Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)`);
    await evalIn(
      `document.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(mac ? "]" : "ArrowRight")}, metaKey: ${mac}, altKey: ${!mac}, bubbles: true }))`,
    );
    await waitFor(async () => (await steps()).search === filtered);

    // A new step drops the ones ahead of it.
    await evalIn(
      `[...document.querySelectorAll(".ptabs button")].find((b) => b.textContent.includes("Failures")).click()`,
    );
    await waitFor(async () => /view=anomalies/.test((await steps()).search));
    assert.equal((await steps()).forward, false);
    assert.equal(await evalIn<number>(`window.__SAME_DOC`), 1, "steps never load the page again");
    assert.deepEqual(pageErrors, []);
  });

  test("a page left open while the service comes to serve a new build says so on its next version poll without reloading by itself; a tab clicked while the AI composer holds a draft still fetches, and the next tab loads the new build as a page at the address it asked for", async () => {
    assert.ok(cdp);
    clearErrors();
    await setViewport(1280, 800, false);
    // The service names the build by the id its bundle carries: a new one there is a new build, as after an update.
    const bundle = new URL("../../dist/ui.js", import.meta.url);
    const built = fs.readFileSync(bundle, "utf8");
    const { atime, mtime } = fs.statSync(bundle);
    const id = built.match(/insights-build:([0-9a-f]{16})/)?.[1];
    assert.ok(id, "the bundle carries no build id");
    const newId = `${id[0] === "0" ? "1" : "0"}${id.slice(1)}`;
    // The page asks every 15 s whether its records changed; here every 300 ms.
    const { identifier } = (await cdp.send(
      "Page.addScriptToEvaluateOnNewDocument",
      {
        source: `(() => {
          const later = window.setTimeout;
          window.setTimeout = (fn, ms, ...args) => later(fn, ms === 15000 ? 300 : ms, ...args);
        })()`,
      },
      pageSession,
    )) as { identifier: string };
    const draft = (text: string) =>
      evalIn(`(() => {
        const box = document.getElementById("coai-input");
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, ${JSON.stringify(text)});
        box.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
    const shownBuild = `JSON.parse(document.getElementById("state").textContent).build`;
    try {
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=light&tk=${encodeURIComponent(LIGHT_TK)}`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .kpi-card"))`));
      assert.equal(await evalIn<string>(shownBuild), id);
      await evalIn("window.__alive = 1");
      await new Promise((r) => setTimeout(r, 700));
      assert.equal(
        await evalIn<boolean>(`Boolean(document.querySelector(".build-bar"))`),
        false,
        "a bar for this build",
      );

      fs.writeFileSync(bundle, built.replace(`insights-build:${id}`, `insights-build:${newId}`));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".build-bar"))`), 8000).catch(() =>
        assert.fail("no bar after the version poll"),
      );
      assert.deepEqual(
        await evalIn(`(() => {
          const bar = document.querySelector(".build-bar");
          return { role: bar.getAttribute("role"), text: bar.querySelector("span").textContent, button: bar.querySelector("button").textContent, alive: window.__alive };
        })()`),
        { role: "status", text: "A new version of Insights is loaded", button: "Reload", alive: 1 },
      );

      // A draft in the AI composer keeps the page: the tab fetches its view as before.
      await evalIn(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }))`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("coai-input"))`));
      await draft("keep this question");
      await evalIn(`document.querySelector("#tab-requests").click()`);
      await waitFor(() =>
        evalIn<boolean>(
          `new URLSearchParams(location.search).get("view") === "requests" && !document.querySelector("[aria-busy]")`,
        ),
      );
      assert.deepEqual(
        await evalIn(`[window.__alive, document.getElementById("coai-input").value]`),
        [1, "keep this question"],
        "the page was loaded again over a draft",
      );

      // Without one, the next tab loads the new build as a page at the address the step asked for.
      await draft("");
      await evalIn(`document.querySelector("#tab-analysis").click()`);
      await waitFor(
        () =>
          evalIn<boolean>(
            `window.__alive === undefined && document.readyState === "complete" && Boolean(document.querySelector(".view-stage .aa-table"))`,
          ),
        8000,
      ).catch(() => assert.fail("the tab did not load the page"));
      const q = new URLSearchParams(await evalIn<string>("location.search"));
      assert.deepEqual(
        ["view", "period", "lang", "theme", "coai"].map((k) => q.get(k)),
        ["analysis", "7d", "en", "light", "1"],
        String(q),
      );
      assert.equal(await evalIn<string>(shownBuild), newId);
      await new Promise((r) => setTimeout(r, 700));
      assert.equal(
        await evalIn<boolean>(`Boolean(document.querySelector(".build-bar"))`),
        false,
        "the new build's bar",
      );
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      fs.writeFileSync(bundle, built);
      fs.utimesSync(bundle, atime, mtime);
      await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier }, pageSession);
    }
  });

  test("a shown view loads again in place when the records it reads change or the startup read moves on, asking every 15 s, and a view switch sends back the filter lists' version so they are left out", async () => {
    assert.ok(ledger);
    const l = ledger;
    await setViewport(1280, 800, false);
    clearErrors();
    const progress = l.progress;
    const t = Date.now() - 60_000;
    const calls = `([...document.querySelectorAll(".kpi-value")][1]?.textContent || "")`;
    const notice = `[...document.querySelectorAll(".notice")].map((x) => x.textContent).join("|")`;
    try {
      l.progress = { done: 3, total: 10 };
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(${calls})`));
      assert.match(await evalIn<string>(notice), /Reading request records from magpie: 3 of 10 days/);
      const before = await evalIn<string>(calls);
      await evalIn(`(() => {
        window.__asks = [];
        window.__alive = 1;
        window.__dimmed = 0;
        const fetch = window.fetch;
        window.fetch = (url, init) =>
          fetch(url, init).then((res) => {
            const q = new URL(String(url), location.href).searchParams;
            // Usage's cache card asks for its own figures.
            if (q.get("format") === "cache-loss") return res;
            res.clone().json().then(
              (body) => window.__asks.push({ format: q.get("format"), ls: q.get("ls"), lists: "lists" in body, changed: body.changed }),
              () => {},
            );
            return res;
          });
        new MutationObserver(() => {
          if (document.querySelector("[aria-busy=true], .skeleton")) window.__dimmed++;
        }).observe(document.body, { subtree: true, childList: true, attributes: true });
      })()`);
      l.progress = { done: 10, total: 10 };
      l.merge([{ ...makeMockRows()[0], t: new Date(t).toISOString(), route_id: 9700 }]);
      await waitFor(
        () => evalIn<boolean>(`${calls} !== ${JSON.stringify(before)} && !/Reading request/.test(${notice})`),
        20_000,
      );
      await waitFor(() => evalIn<boolean>(`window.__asks.length === 2`));
      const asks = await evalIn<{ format: string; changed?: boolean }[]>(`window.__asks`);
      assert.deepEqual(
        asks.map((a) => [a.format, a.changed ?? null]),
        [
          ["version", true],
          ["json", null],
        ],
      );
      assert.equal(await evalIn<number>(`window.__alive`), 1, "the page was loaded again");
      assert.equal(await evalIn<number>(`window.__dimmed`), 0, "the view dimmed or showed a skeleton");

      // The answer leaves the lists out only when the page sent back their current version.
      await evalIn(`window.__asks = []; document.getElementById("tab-analysis").click()`);
      await waitFor(() => evalIn<boolean>(`window.__asks.some((a) => a.format === "json")`));
      const switched = await evalIn<{ ls: string | null; lists: boolean }>(
        `window.__asks.find((a) => a.format === "json")`,
      );
      assert.ok(switched.ls, "no lists version sent");
      assert.equal(switched.lists, false);
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      l.progress = progress;
      const tb = l.rows;
      l.drop(t, t + 1, (i) => tb.routeId[i] === 9700);
    }
  });

  test("a range that takes a while to load shows magpie's sweeping bar on the header's lower edge as the view dims, and the bar moves nothing; with Reduce Motion the bar pulses instead", async () => {
    assert.ok(cdp);
    const client = cdp;
    await setViewport(1280, 900, false);
    clearErrors();
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .subscription-card"))`));
    harness.onFetchPaused = (requestId, sid) => {
      setTimeout(() => void client.send("Fetch.continueRequest", { requestId }, sid).catch(() => {}), 1500);
    };
    await client.send(
      "Fetch.enable",
      { patterns: [{ urlPattern: "*format=json*", requestStage: "Request" }] },
      pageSession,
    );
    const bar = `(() => {
      const s = getComputedStyle(document.querySelector(".page-head"), "::after");
      return {
        dim: Boolean(document.querySelector(".view-stage.loading")),
        bar: s.content !== "none" && s.animationName.includes("busy-sweep"),
        at: [s.position, s.bottom, s.height].join(" "),
      };
    })()`;
    try {
      await evalIn(
        `window.__shifts = []; new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__shifts.push(e.value); }).observe({ type: "layout-shift" })`,
      );
      const before = await evalIn<{ dim: boolean; bar: boolean }>(`(() => {
        [...document.querySelectorAll(".view-bar .segs .opt")].find((b) => b.textContent === "30d").click();
        return ${bar};
      })()`);
      assert.deepEqual([before.dim, before.bar], [false, false], "a cue before the load has had time to finish");
      await sleep(300);
      assert.deepEqual(await evalIn(bar), { dim: true, bar: true, at: "absolute -1px 2px" });
      const shifted = await evalIn<number>(`window.__shifts.reduce((a, v) => a + v, 0)`);
      assert.equal(shifted, 0, "the page moved as the bar showed");
      await waitFor(
        () =>
          evalIn<boolean>(
            `new URLSearchParams(location.search).get("period") === "30d" && !document.querySelector(".view-stage.loading")`,
          ),
        8000,
      );
      assert.equal((await evalIn<{ bar: boolean }>(bar)).bar, false, "the bar stays after the view arrived");

      await setMotion("reduce");
      await evalIn(
        `[...document.querySelectorAll(".view-bar .segs .opt")].find((b) => b.textContent === "24h").click()`,
      );
      await sleep(300);
      assert.deepEqual(
        await evalIn(`(() => {
          const s = getComputedStyle(document.querySelector(".page-head"), "::after");
          return {
            dim: Boolean(document.querySelector(".view-stage.loading")),
            pulse: s.content !== "none" && s.animationName === "busy-pulse",
            at: [s.position, s.bottom, s.height].join(" "),
          };
        })()`),
        { dim: true, pulse: true, at: "absolute -1px 2px" },
        "with Reduce Motion the bar shows, pulsing in place of the sweep",
      );
      await waitFor(
        () =>
          evalIn<boolean>(
            `new URLSearchParams(location.search).get("period") === "24h" && !document.querySelector(".view-stage.loading")`,
          ),
        8000,
      );
    } finally {
      await setMotion("no-preference");
      harness.onFetchPaused = (requestId, sid) => {
        void client.send("Fetch.continueRequest", { requestId }, sid).catch(() => {});
      };
      await client.send("Fetch.disable", {}, pageSession);
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("a view switch sends back the versions of the days and the AI meta the page has, the answer leaves them out, and the date picker still lists the days", async () => {
    await setViewport(1280, 800, false);
    clearErrors();
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-bar .range-opt"))`));
    await evalIn(`(() => {
      window.__asks = [];
      const fetch = window.fetch;
      window.fetch = (url, init) =>
        fetch(url, init).then((res) => {
          const q = new URL(String(url), location.href).searchParams;
          res.clone().json().then(
            (body) => window.__asks.push({ format: q.get("format"), view: q.get("view"), dv: q.get("dv"), av: q.get("av"), days: "days" in body, aiMeta: "aiMeta" in body }),
            () => {},
          );
          return res;
        });
    })()`);
    interface Ask {
      format: string;
      view: string;
      dv: string | null;
      av: string | null;
      days: boolean;
      aiMeta: boolean;
    }
    // The tab is selected as soon as its view starts loading; the next click would cancel that request, so each view
    // is shown before the next one is asked for.
    for (const view of ["analysis", "requests", "usage"]) {
      await evalIn(`document.getElementById("tab-${view}").click()`);
      await waitFor(
        () =>
          evalIn<boolean>(
            `Boolean(document.querySelector('[role="tabpanel"][aria-labelledby="tab-${view}"]:not([aria-busy])'))`,
          ),
        10000,
      );
    }
    await waitFor(() => evalIn<boolean>(`window.__asks.filter((a) => a.format === "json").length >= 2`));
    const asks = (await evalIn<Ask[]>(`window.__asks`)).filter((a) => a.format === "json");
    for (const a of asks) {
      assert.ok(a.dv && a.av, `versions not sent: ${JSON.stringify(a)}`);
      assert.deepEqual([a.days, a.aiMeta], [false, false], a.view);
    }

    await evalIn(`document.querySelector(".view-bar .range-opt").click()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".range-menu"))`));
    const priced = await evalIn<number>(`document.querySelectorAll(".range-menu .rm-day[title]").length`);
    assert.ok(priced > 0, "the date picker shows no day's cost");
    await evalIn(
      `document.querySelector(".range-menu").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`,
    );
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".range-menu")`));
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("requests arriving today reach the date picker's today while the days' version stays the same: a poll's answer leaves the days out and carries today's entry", async () => {
    assert.ok(ledger);
    const l = ledger;
    await setViewport(1280, 800, false);
    clearErrors();
    const now = Date.now();
    const today = l.date(0, now);
    // Within today even just after midnight.
    const t = Math.max(now - 60_000, dayStart(today, l.clock));
    const row = (route_id: number) => ({ ...makeMockRows()[0], t: new Date(t).toISOString(), route_id });
    const todayOf = () => dayOptions(l).find((d) => d.date === today);
    const shown = (d: { cost: number; calls: number } | undefined) =>
      d ? `${fmtMoney(d.cost)} · ×${fmtCount(d.calls)}` : "";
    const cell = `(document.querySelector(".range-menu .rm-day.today")?.title || "")`;
    const openPicker = async () => {
      await evalIn(`document.querySelector(".view-bar .range-opt").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".range-menu .rm-day.today"))`));
    };
    try {
      // Today has an entry before the page loads, so the request added later changes only its figures.
      l.merge([row(9810)]);
      const before = todayOf();
      assert.ok(before);
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-bar .range-opt"))`));
      await openPicker();
      assert.equal(await evalIn<string>(cell), shown(before));
      await evalIn(
        `(document.activeElement || document).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`,
      );
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".range-menu")`));
      await evalIn(`(() => {
        window.__answers = [];
        const fetch = window.fetch;
        window.fetch = (url, init) =>
          fetch(url, init).then((res) => {
            const q = new URL(String(url), location.href).searchParams;
            if (q.get("format") === "json")
              res.clone().json().then(
                (body) => window.__answers.push({ dv: Boolean(q.get("dv")), days: "days" in body, today: body.today ?? null }),
                () => {},
              );
            return res;
          });
      })()`);

      l.merge([row(9811)]);
      const after = todayOf();
      assert.equal(after?.calls, before.calls + 1);
      await waitFor(() => evalIn<boolean>(`window.__answers.length > 0`), 20_000);
      assert.deepEqual(await evalIn(`window.__answers[0]`), { dv: true, days: false, today: after });
      await openPicker();
      await waitFor(() => evalIn<boolean>(`${cell} === ${JSON.stringify(shown(after))}`), 3000).catch(() =>
        assert.fail(`today's cell shows ${shown(after)}`),
      );
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      const tb = l.rows;
      l.drop(t, t + 1, (i) => tb.routeId[i] === 9810 || tb.routeId[i] === 9811);
    }
  });
}
