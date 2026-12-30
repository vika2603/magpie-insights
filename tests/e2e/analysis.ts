import assert from "node:assert/strict";
import { test } from "node:test";
import type { RawRequestRow } from "../../src/server/magpie.ts";
import { DARK_TK, LIGHT_TK, makeMockRows } from "./fixtures.ts";
import {
  cdp,
  clearErrors,
  consoleErrors,
  evalIn,
  goto,
  harness,
  ledger,
  magpieStub,
  pageErrors,
  pageSession,
  pluginPort,
  proxyPort,
  routeIn,
  setViewport,
  tabs,
  waitFor,
} from "./harness.ts";
import { analysisRows, frameWhere, shot, tabOn } from "./helpers.ts";

/** Picks `item` in the ⋯ menu of the analysis card. */
const cardMenu = async (item: string): Promise<void> => {
  await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("[data-menu=card]"))`));
  await evalIn(`document.querySelector("[data-menu=card]").click()`);
  await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".menu-pop"))`));
  await evalIn(`[...document.querySelectorAll(".menu-pop button")].find((b) => b.textContent === "${item}").click()`);
};

export function registerAnalysisTests(): void {
  test("the analysis swaps its rows and columns from its menu, and a sort by a column that is gone goes back to the ranking", async () => {
    clearErrors();
    await setViewport(1280, 800, false);
    await goto(`http://127.0.0.1:${pluginPort}/?view=analysis&period=7d&lang=en&theme=light&rows=model&cols=agent`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-table tbody td.aa-cell"))`));
    const title = () =>
      evalIn<string>(
        `["rows", "cols"].map((k) => document.querySelector("[data-pick=" + k + "]")?.textContent || "").join(" × ")`,
      );
    const before = await title();
    // sort by the first column's cells, after the name, total, change and trend
    await evalIn(`(() => {
      const th = document.querySelector(".aa-table > .scroll thead th.aa-trend + th button");
      th?.click();
    })()`);
    await waitFor(async () => /sort=-?col%3A|sort=-?col:/.test(await evalIn<string>(`location.search`)));
    await cardMenu("Swap rows and columns");
    await waitFor(async () => {
      const q = new URLSearchParams(await evalIn<string>(`location.search`));
      return q.get("rows") === "agent" && q.get("cols") === "model";
    });
    const q = new URLSearchParams(await evalIn<string>(`location.search`));
    assert.equal(q.get("sort"), null, "a sort by a column of the old split is dropped");
    await waitFor(async () => (await title()) !== before);
    const [a, b] = before.split(" × ");
    assert.equal(await title(), `${b} × ${a}`);

    // A split by project folder says how much of the cost has none, as magpie names folders only in its live trace.
    await goto(`http://127.0.0.1:${pluginPort}/?view=analysis&period=7d&lang=en&theme=light&rows=folder&cols=none`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .aa-table tbody tr"))`));
    await evalIn(`document.querySelector("[data-menu=card]").click()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".menu-pop"))`));
    assert.ok(
      (await evalIn<string[]>(`[...document.querySelectorAll(".menu-pop .menu-note")].map((n) => n.textContent)`)).some(
        (n) => /^[\d.]+% of the cost has no known project folder: /.test(n),
      ),
    );
    assert.deepEqual(pageErrors, []);
  });

  const analysisUrl = (q: string, theme = "light") =>
    `http://127.0.0.1:${pluginPort}/?view=analysis&period=7d&${q}&lang=en&theme=${theme}${theme === "dark" ? `&tk=${encodeURIComponent(DARK_TK)}` : ""}`;

  test("analysis shows one card, with or without a split and with a cell open, under the presets and the filters", async () => {
    assert.ok(ledger);
    clearErrors();
    await setViewport(1316, 1000, false);
    const now = Date.now();
    ledger.merge(analysisRows(32000, now));
    try {
      const look = () =>
        evalIn<{ cards: number; presets: string[]; lit: string; rows: number; captions: number }>(`(() => ({
          cards: document.querySelectorAll(".view-stage .subscription-card").length,
          presets: [...document.querySelectorAll(".aa-presets button")].map((b) => b.textContent),
          lit: document.querySelector(".aa-presets button.on")?.textContent || "",
          rows: document.querySelectorAll(".aa-table > .scroll tbody tr:not(.aa-fold, .sub)").length,
          captions: document.querySelectorAll(".aa-caption").length,
        }))()`);
      await goto(analysisUrl(""));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-table tbody td.aa-cell"))`));
      assert.deepEqual(await look(), {
        cards: 1,
        presets: ["Each key's models", "Each model by day", "Each agent's models", "Busiest hours", "Cost by account"],
        lit: "Each key's models",
        rows: 2,
        captions: 1,
      });
      await goto(analysisUrl("rows=model&cols=callerKey&cell=e2e-model-03%1Fk1"));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-detail:not([aria-busy=true])"))`));
      const open = await look();
      assert.deepEqual([open.cards, open.lit, open.captions], [1, "", 1]);
      assert.ok(open.rows <= 15, `${open.rows} rows`);
      await goto(analysisUrl("rows=model&cols=none"));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-table tbody tr[tabindex]"))`));
      assert.equal((await look()).cards, 1);
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(now - 24 * 3600_000, now, routeIn(32000, 32288));
    }
  });

  /* ---- The reader's own tabs ---- */
  const tabsNow = (sid?: string) =>
    evalIn<{ names: string[]; lit: string; add: string; q: Record<string, string> }>(
      `({
        names: [...document.querySelectorAll(".aa-presets button")].slice(5).map((b) => b.textContent),
        lit: document.querySelector(".aa-presets button.on")?.textContent || "",
        add: document.querySelector(".aa-tab-add").textContent,
        q: Object.fromEntries(new URLSearchParams(location.search)),
      })`,
      sid,
    );
  const openTab = (name: string, sid?: string) =>
    evalIn(
      `[...document.querySelectorAll(".aa-presets button")].find((b) => b.textContent === ${JSON.stringify(name)}).click()`,
      sid,
    );
  const pressIn = async (box: string, text: string, sid?: string) => {
    const button = `[...document.querySelectorAll(${JSON.stringify(`${box} button`)})].find((b) => b.textContent === ${JSON.stringify(text)})`;
    await waitFor(() => evalIn<boolean>(`Boolean(${button})`, sid));
    await evalIn(`${button}.click()`, sid);
  };
  /** Types `name` over the one offered, and gives that one. */
  const nameTab = async (name: string, sid?: string): Promise<string> => {
    const field = `document.querySelector(".aa-tab-form input")`;
    await waitFor(() => evalIn<boolean>(`Boolean(${field})`, sid));
    const offered = await evalIn<string>(`${field}.value`, sid);
    await evalIn(
      `(() => { const f = ${field}; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(f, ${JSON.stringify(name)}); f.dispatchEvent(new Event("input", { bubbles: true })); })()`,
      sid,
    );
    return offered;
  };
  const addTab = `document.querySelector(".aa-tab-add").click()`;
  const tabIs = (lit: string) => waitFor(async () => (await tabsNow()).lit === lit);

  test("a table the reader set up is kept as a tab: it opens with its filters in the time range picked, is changed, renamed, deleted and put back; the ready-made tabs are left alone", async () => {
    assert.ok(ledger);
    clearErrors();
    await setViewport(1316, 1000, false);
    const now = Date.now();
    ledger.merge(analysisRows(33000, now));
    try {
      await goto(analysisUrl(""));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-table tbody td.aa-cell"))`));
      // A table that is a tab already: the button says how to make another.
      assert.equal((await tabsNow()).add, "");
      await evalIn(addTab);
      await waitFor(() =>
        evalIn<boolean>(`/is the tab “Each key's models”/.test(document.querySelector(".menu-pop")?.textContent)`),
      );
      await evalIn(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);

      await goto(analysisUrl("rows=model&cols=callerKey&metric=calls&callerKey=k1"));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-table tbody td.aa-cell"))`));
      assert.deepEqual([(await tabsNow()).lit, (await tabsNow()).add], ["", "Save as a tab"]);
      await evalIn(addTab);
      assert.equal(await nameTab("Alpha's models"), "Model × Gateway key · Requests");
      assert.deepEqual(
        await evalIn<unknown[]>(
          `[document.activeElement === document.querySelector(".aa-tab-form input"), document.querySelector(".menu-pop").getAttribute("role"), getComputedStyle(document.querySelector(".aa-tab-form input")).borderTopWidth]`,
        ),
        [true, "dialog", "1px"],
      );
      await waitFor(() => evalIn<boolean>(`getComputedStyle(document.querySelector(".menu-pop")).opacity === "1"`));
      await shot("analysis-tab-form");
      await evalIn(
        `document.querySelector(".aa-tab-form input").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))`,
      );
      await tabIs("Alpha's models");
      assert.deepEqual([(await tabsNow()).names, (await tabsNow()).add], [["Alpha's models"], ""]);
      assert.equal(await evalIn<boolean>(`Boolean(document.querySelector(".menu-pop"))`), false);

      // Another tab takes the filter it brought away with it; it comes back over the range picked since.
      await openTab("Busiest hours");
      await tabIs("Busiest hours");
      assert.equal((await tabsNow()).q.callerKey, undefined);
      await evalIn(`[...document.querySelectorAll(".view-bar .opt")].find((b) => b.textContent === "30d").click()`);
      await waitFor(async () => (await tabsNow()).q.period === "30d");
      await openTab("Alpha's models");
      await tabIs("Alpha's models");
      const { rows, cols, metric, callerKey, period } = (await tabsNow()).q;
      assert.deepEqual([rows, cols, metric, callerKey, period], ["model", "callerKey", "calls", "k1", "30d"]);

      // Sorted another way it is the same tab, which can take the change in.
      await evalIn(`document.querySelector(".aa-table thead th button").click()`);
      await waitFor(async () => (await tabsNow()).add === "Save as a tab");
      const sorted = (await tabsNow()).q.sort;
      assert.ok(sorted);
      await openTab("Alpha's models");
      await new Promise((r) => setTimeout(r, 300));
      await shot("analysis-tab-menu");
      await pressIn(".menu-pop", "Update to the table shown");
      await waitFor(async () => (await tabsNow()).add === "");
      await goto(analysisUrl(""));
      await waitFor(async () => (await tabsNow().catch(() => null))?.names.length === 1);
      await openTab("Alpha's models");
      await waitFor(async () => (await tabsNow()).q.sort === sorted);

      // Other rows leave the tab; the button then offers to put them in it.
      await goto(analysisUrl("rows=agent&cols=none&metric=tokens"));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-tab-add"))`));
      await evalIn(addTab);
      await nameTab("Alpha's models");
      await pressIn(".aa-tab-form", "Save as a new tab");
      await waitFor(() =>
        evalIn<boolean>(`/already a tab named/.test(document.querySelector(".aa-tab-form [role=alert]")?.textContent)`),
      );
      await nameTab("Agents");
      await pressIn(".aa-tab-form", "Save as a new tab");
      await tabIs("Agents");

      await openTab("Agents");
      await pressIn(".menu-pop", "Rename…");
      assert.equal(await nameTab("Agents' tokens"), "Agents");
      await pressIn(".aa-tab-form", "Rename");
      await tabIs("Agents' tokens");
      await openTab("Agents' tokens");
      await pressIn(".menu-pop", "Delete this tab");
      await waitFor(async () => (await tabsNow()).names.length === 1);
      assert.equal((await tabsNow()).q.rows, "agent", "the table stays on screen");
      await pressIn("#toast", "Undo");
      await tabIs("Agents' tokens");
      assert.deepEqual((await tabsNow()).names, ["Alpha's models", "Agents' tokens"]);
      assert.deepEqual([...pageErrors, ...consoleErrors.filter((x) => !/409/.test(x))], []);
    } finally {
      for (const { id } of tabs.all().list) tabs.remove(id);
      ledger.drop(now - 24 * 3600_000, now, routeIn(33000, 33288));
    }
  });

  test("where the page reaches the service only by loading again, a tab is kept and deleted by page loads", async () => {
    clearErrors();
    await setViewport(1316, 1000, false);
    harness.blockCrossOriginFetch = true;
    try {
      tabs.save({ id: "other", name: "Taken", q: "rows=folder" });
      await goto(`http://127.0.0.1:${proxyPort}/host?view=analysis&period=7d&rows=agent&cols=none`);
      const drawn = `${tabOn("Analysis")} && Boolean(document.querySelector(".aa-tab-add"))`;
      let sid = await waitFor(() => frameWhere(drawn), 8000);
      await evalIn(addTab, sid);
      // A name that is taken is refused without leaving the page, which would bring no reason back.
      await nameTab("Taken", sid);
      await pressIn(".aa-tab-form", "Save as a new tab", sid);
      await waitFor(() =>
        evalIn<boolean>(
          `/already a tab named/.test(document.querySelector(".aa-tab-form [role=alert]")?.textContent)`,
          sid,
        ),
      );
      await nameTab("By page loads", sid);
      await pressIn(".aa-tab-form", "Save as a new tab", sid);
      const lit = `document.querySelector(".aa-presets button.on")?.textContent === "By page loads"`;
      sid = await waitFor(() => frameWhere(`${drawn} && ${lit}`), 8000);
      const { q } = await tabsNow(sid);
      assert.deepEqual([q.tabName, q.tabQ, q.token], [undefined, undefined, undefined]);
      await openTab("By page loads", sid);
      await pressIn(".menu-pop", "Delete this tab", sid);
      await waitFor(() => frameWhere(`${drawn} && document.querySelectorAll(".aa-presets button").length === 6`), 8000);
      assert.deepEqual(
        tabs.all().list.map((x) => x.name),
        ["Taken"],
      );
      assert.deepEqual(pageErrors, []);
    } finally {
      harness.blockCrossOriginFetch = false;
      for (const { id } of tabs.all().list) tabs.remove(id);
    }
  });

  test("many tabs with long names wrap under each other on a wide page, the thumb on the chosen one, and scroll sideways on a phone beside a button that stays", async () => {
    clearErrors();
    for (let i = 0; i < 14; i++)
      tabs.save({
        id: `long-${i}`,
        name: `${i} 每个项目每天在各个模型上花了多少钱以及占比`,
        q: `rows=agent&cols=none&metric=calls&model=m${i}`,
      });
    const box = () =>
      evalIn<{ over: number; rows: number; thumb: number[]; on: number[]; add: number[]; widest: number }>(`(() => {
        const r = (el) => { const b = el.getBoundingClientRect(); return [b.left, b.top, b.width, b.height].map(Math.round); };
        const q = (s) => document.querySelector(s);
        const opts = [...document.querySelectorAll(".aa-presets button")];
        return {
          over: document.documentElement.scrollWidth - innerWidth,
          rows: new Set(opts.map((b) => b.offsetTop)).size,
          thumb: r(q(".aa-presets > .thumb")),
          on: r(q(".aa-presets > .on")),
          add: r(q(".aa-tab-add")),
          widest: Math.max(...opts.map((b) => b.offsetWidth)),
        };
      })()`);
    try {
      for (const [width, height, phone] of [
        [1316, 900, false],
        [390, 844, true],
      ] as const) {
        await setViewport(width, height, phone);
        for (const theme of ["light", "dark"]) {
          await goto(analysisUrl("rows=agent&cols=none&metric=calls&model=m9", theme));
          await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-presets > .on"))`));
          await new Promise((r) => setTimeout(r, 300));
          const got = await box();
          const at = `${width} ${theme}: ${JSON.stringify(got)}`;
          assert.ok(got.over <= 0, at);
          assert.deepEqual(got.thumb, got.on, at);
          assert.ok(got.widest <= 240, at);
          assert.ok(phone ? got.rows === 1 : got.rows > 1, at);
          assert.ok(got.on[0] >= 0 && got.on[0] + got.on[2] <= width, `the chosen tab is in view, ${at}`);
          assert.ok(got.add[0] + got.add[2] <= width && got.add[2] >= (phone ? 40 : 32), at);
          await shot(`analysis-tabs-${width}-${theme}`);
        }
      }
      assert.deepEqual([...pageErrors, ...consoleErrors], []);
    } finally {
      for (const { id } of tabs.all().list) tabs.remove(id);
    }
  });

  test("levels: a preset opens provider, account and model inside each other beside their figures; a level is added from the menu and removed at its own button, a cell under a row leads to the requests of both, and every row opens and closes from the menu; on a phone too", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    ledger.merge(
      analysisRows(64000, now).map((r, i) => ({
        ...r,
        providerAccount: i % 3 ? "acct-alpha@example.com" : "acct-beta@example.com",
      })),
    );
    const param = (name: string) => evalIn<string | null>(`new URLSearchParams(location.search).get("${name}")`);
    const settled = () => waitFor(() => evalIn<boolean>(`!document.querySelector("[aria-busy=true]")`));
    /** The table's rows as their depth, whether they are open ("" when they do not open) and their name. */
    const tree = () =>
      evalIn<string[]>(`[...document.querySelectorAll(".aa-table > .scroll tbody .aa-level")].map((x) =>
        [x.style.getPropertyValue("--aa-depth"), x.getAttribute("aria-expanded") ?? "", x.querySelector(".aa-link").firstElementChild.textContent].join(" "))`);
    const open = async (at: number) => {
      const before = (await tree()).length;
      await evalIn(`document.querySelectorAll(".aa-table > .scroll tbody .aa-level")[${at}].click()`);
      await waitFor(async () => (await tree()).length !== before);
      await settled();
    };
    try {
      await setViewport(1316, 1000, false);
      await goto(analysisUrl(""));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-table tbody td.aa-cell"))`));
      await evalIn(`[...document.querySelectorAll(".aa-presets button")].at(-1).click()`);
      await waitFor(async () => (await tree()).length > 0);
      assert.deepEqual([await param("levels"), await param("cols")], ["account,model", "none"]);
      const closed = await tree();
      assert.ok(
        closed.every((x) => x.startsWith("0 false ")),
        closed.join(),
      );
      await open(0);
      const opened = await tree();
      assert.match(opened[0], /^0 true /);
      assert.match(opened[1], /^1 false /);
      await open(1);
      const deepest = (await tree())[2];
      assert.match(deepest, /^2 {2}/, "the last level does not open");
      assert.equal(await evalIn<boolean>(`document.documentElement.scrollWidth <= innerWidth`), true);
      await shot("analysis-levels");
      // It is there again after a reload.
      const before = await tree();
      await evalIn("location.reload()");
      await waitFor(async () => String(await tree()) === String(before));
      await evalIn(`document.querySelectorAll(".aa-table > .scroll tbody tr")[2].querySelector(".aa-total").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-detail:not([aria-busy=true])"))`));
      const names = before.slice(0, 3).map((x) => x.replace(/^\d (true|false)? ?/, ""));
      assert.equal(await evalIn<string>(`document.querySelector(".aa-detail-name").textContent`), names.join(" › "));
      await evalIn(`document.querySelector(".aa-requests").click()`);
      await waitFor(async () => (await param("view")) === "requests");
      assert.deepEqual(
        [Boolean(await param("provider")), Boolean(await param("account")), await param("model")],
        [true, true, names[2]],
      );

      // One level more, and that one away again.
      await goto(analysisUrl("rows=agent&cols=model"));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-table tbody td.aa-cell"))`));
      assert.equal((await tree()).length, 0);
      const pick = async (open: () => Promise<unknown>, name: string) => {
        await open();
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".pop li"))`));
        const items = await evalIn<string[]>(`[...document.querySelectorAll(".pop li")].map((x) => x.textContent)`);
        await evalIn(`[...document.querySelectorAll(".pop li")].find((x) => x.textContent === "${name}").click()`);
        return items;
      };
      const offered = await pick(() => cardMenu("Break each row down further…"), "Upstream account");
      for (const taken of ["Agent", "Model", "Date", "Hour", "Remove this level"])
        assert.ok(!offered.includes(taken), taken);
      await waitFor(async () => (await param("levels")) === "account" && (await tree()).length > 0);
      await cardMenu("Open every row");
      await waitFor(async () => (await tree()).some((x) => x.startsWith("1 ")));
      await settled();
      await cardMenu("Close every row");
      await waitFor(async () => !(await tree()).some((x) => x.startsWith("1 ")));
      await settled();
      await pick(() => evalIn(`document.querySelector('[data-pick="level:0"]').click()`), "Remove this level");
      await waitFor(async () => (await param("levels")) === null && (await tree()).length === 0);

      await setViewport(390, 844, true);
      await goto(analysisUrl("rows=provider&levels=account,model&cols=none"));
      await waitFor(async () => (await tree()).length > 0);
      await open(0);
      assert.equal(await evalIn<boolean>(`document.documentElement.scrollWidth <= innerWidth`), true);
      const low = await evalIn<number[]>(
        `[...document.querySelectorAll(".aa-opens")].map((b) => b.getBoundingClientRect().height)`,
      );
      assert.ok(
        low.every((h) => h >= 36),
        low.join(),
      );
      assert.deepEqual([...pageErrors, ...consoleErrors], []);
    } finally {
      ledger.drop(now - 24 * 3600_000, now, routeIn(64000, 64288));
    }
  });

  test("metrics side by side: ticked in the menu they become columns at once, a seventh cannot be, a sort by one taken away goes back to the ranking, and the default columns come back; not offered with a split", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    ledger.merge(analysisRows(66000, now));
    const param = (name: string) => evalIn<string | null>(`new URLSearchParams(location.search).get("${name}")`);
    const heads = () =>
      evalIn<string>(
        `[...document.querySelectorAll(".aa-table > .scroll thead th.n")].map((th) => th.title || th.textContent).join("|")`,
      );
    const item = (name: string) =>
      `[...document.querySelectorAll(".menu-pop .menu-item")].find((b) => b.textContent === "${name}")`;
    const tick = (name: string) => evalIn(`${item(name)}.click()`);
    try {
      for (const [width, height] of [
        [1000, 900],
        [390, 844],
      ] as const) {
        await setViewport(width, height, width < 500);
        await goto(analysisUrl("rows=model&cols=none"));
        await waitFor(async () => (await heads()) !== "");
        const before = await heads();
        await cardMenu("Choose the figures…");
        await waitFor(() => evalIn<boolean>(`Boolean(${item("Failure rate")})`));
        await tick("Failure rate");
        await waitFor(async () => (await heads()).includes("Failure rate"));
        assert.equal(
          await param("also"),
          "calls,avgCost,tokens,costPerMTok,failureRate",
          "added after those that show",
        );
        assert.equal(await evalIn<string>(`${item("Failure rate")}.ariaChecked`), "true", "the menu stays open");
        await tick("TTFT p95");
        await waitFor(async () => (await param("also"))?.endsWith("p95Ttft") ?? false);
        await waitFor(() => evalIn<boolean>(`${item("Cache hit rate")}.disabled`));
        assert.equal(await evalIn<boolean>(`document.documentElement.scrollWidth <= innerWidth`), true);
        await shot(`analysis-metrics-${width}`);
        await tick("Back to the default columns");
        await waitFor(async () => (await param("also")) === null && (await heads()) === before);
      }
      await setViewport(1000, 900, false);
      await goto(analysisUrl("rows=model&cols=none&also=calls,failureRate&sort=-eff:failureRate"));
      await cardMenu("Choose the figures…");
      await waitFor(() => evalIn<boolean>(`Boolean(${item("Failure rate")})`));
      await tick("Failure rate");
      await waitFor(async () => (await param("also")) === "calls" && (await param("sort")) === null);
      await goto(analysisUrl("rows=model&cols=agent"));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-table tbody td.aa-cell"))`));
      await evalIn(`document.querySelector("[data-menu=card]").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(${item("Swap rows and columns")})`));
      assert.equal(await evalIn<boolean>(`Boolean(${item("Choose the figures…")})`), false);
      assert.deepEqual([...pageErrors, ...consoleErrors], []);
    } finally {
      ledger.drop(now - 24 * 3600_000, now, routeIn(66000, 66288));
    }
  });

  /** The analysis page at `q` in `lang` and `theme`. */
  const analysisIn = (q: string, lang: "en" | "zh", theme = "light") =>
    analysisUrl(q, theme).replace("&lang=en&", `&lang=${lang}&`);
  const WIDE: [number, number, boolean] = [1316, 1000, false];
  const PHONE: [number, number, boolean] = [390, 844, true];
  /** The analysis table's body row named `name`, as an expression. */
  const aaRow = (name: string) =>
    `[...document.querySelectorAll(".aa-table > .scroll tbody tr")].find((tr) => tr.querySelector(".aa-name")?.textContent.trim() === ${JSON.stringify(name)})`;

  test("an open row breaks down by the first dimension that splits it, in English and Chinese, wide and on a phone", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    // One provider, agent and effort; a third of each model's requests from a second account.
    ledger.merge(
      analysisRows(60000, now).map((r, i) => ({
        ...r,
        providerAccount: i % 3 ? "acct-alpha@example.com" : "acct-beta@example.com",
      })),
    );
    try {
      const cases: ["en" | "zh", [number, number, boolean], string][] = [
        ["en", WIDE, "Upstream account"],
        ["zh", WIDE, "上游账号"],
        ["en", PHONE, "Upstream account"],
        ["zh", PHONE, "上游账号"],
      ];
      for (const [lang, size, dim] of cases) {
        await setViewport(...size);
        await goto(analysisIn("rows=model&cols=callerKey&cell=e2e-model-01", lang));
        await waitFor(() =>
          evalIn<boolean>(`Boolean(document.querySelector(".aa-detail:not([aria-busy=true]) [data-pick=parts]"))`),
        );
        const picked = await evalIn<{ dim: string; parts: number }>(`({
          dim: document.querySelector(".aa-detail [data-pick=parts]").textContent,
          parts: document.querySelectorAll(".aa-detail .aa-part").length,
        })`);
        assert.deepEqual(picked, { dim, parts: 2 }, `${lang} at ${size[0]}px`);
      }
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(now - 24 * 3600_000, now, routeIn(60000, 60288));
    }
  });

  test("a rise to ten times or more reads as the multiple, and a duration's change in the unit of its cells, in English and Chinese, wide and on a phone", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    // e2e-model-01 cost $48 in 24 requests of 4.2 s; the week before, $1 in one of 3.8 s.
    ledger.merge([
      ...analysisRows(61000, now),
      {
        ...makeMockRows()[0],
        t: new Date(now - 8 * 86400_000).toISOString(),
        route_id: 61300,
        model: "e2e-model-01",
        cost: 1,
        ms: 3800,
      },
    ]);
    try {
      const change = (wide: boolean) =>
        evalIn<{ text: string; over: boolean }>(`({
          text: ${aaRow("e2e-model-01")}?.querySelector(${JSON.stringify(wide ? "td.aa-delta" : ".aa-under")})?.textContent || "",
          over: [...document.querySelectorAll(".aa-table td.aa-delta, .aa-table .aa-under")].some((x) => x.textContent.includes(">999%")),
        })`);
      const cases: ["en" | "zh", [number, number, boolean], string, string][] = [
        ["en", WIDE, "×48", "+0.4s"],
        ["zh", WIDE, "48 倍", "+0.4 秒"],
        ["en", PHONE, "×48", "+0.4s"],
        ["zh", PHONE, "48 倍", "+0.4 秒"],
      ];
      for (const [lang, size, rise, slower] of cases) {
        const wide = !size[2];
        await setViewport(...size);
        await goto(analysisIn("rows=model&cols=callerKey", lang));
        await waitFor(async () => (await change(wide)).text);
        assert.deepEqual(await change(wide), { text: rise, over: false }, `${lang} at ${size[0]}px`);
        await goto(analysisIn("rows=model&cols=none&metric=avgMs", lang));
        await waitFor(async () => (await change(wide)).text);
        assert.equal((await change(wide)).text, slower, `${lang} at ${size[0]}px`);
      }
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(now - 9 * 86400_000, now, routeIn(61000, 61301));
    }
  });

  test("a ratio's total column and row are named Overall, a sum's Total, in English and Chinese, wide and on a phone", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    ledger.merge(analysisRows(62000, now));
    try {
      const names = () =>
        evalIn<string[]>(`[
          document.querySelector(".aa-table > .scroll thead th.aa-total")?.textContent || "",
          document.querySelector(".aa-table > .scroll tfoot td")?.textContent || "",
        ]`);
      const cases: ["en" | "zh", [number, number, boolean], string[], string[]][] = [
        ["en", WIDE, ["Overall", "Overall"], ["Total", "Column total"]],
        ["zh", WIDE, ["整体", "整体"], ["合计", "列合计"]],
        ["en", PHONE, ["Overall", "Overall"], ["Total", "Column total"]],
        ["zh", PHONE, ["整体", "整体"], ["合计", "列合计"]],
      ];
      for (const [lang, size, ratio, sum] of cases) {
        await setViewport(...size);
        await goto(analysisIn("rows=model&cols=callerKey&metric=hitRate", lang));
        await waitFor(async () => (await names()).every(Boolean));
        assert.deepEqual(await names(), ratio, `${lang} at ${size[0]}px`);
        await goto(analysisIn("rows=model&cols=callerKey&metric=cost", lang));
        await waitFor(async () => (await names()).every(Boolean));
        assert.deepEqual(await names(), sum, `${lang} at ${size[0]}px`);
      }
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(now - 24 * 3600_000, now, routeIn(62000, 62288));
    }
  });

  test("the footnote counts the rows shown, folded and merged into Other as the table holds them, and the fold says it holds Other, in English and Chinese, wide and on a phone", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    // The 12 models of analysisRows, the mock rows' models, and 35 under 1% of the cost: more than 40 rows.
    ledger.merge([
      ...analysisRows(62300, now),
      ...Array.from({ length: 35 }, (_, i) => ({
        ...makeMockRows()[0],
        t: new Date(now - (7 + i) * 60_000).toISOString(),
        route_id: 62600 + i,
        model: `e2e-tiny-${String(i + 1).padStart(2, "0")}`,
        cost: 0.001,
      })),
    ]);
    const patterns = {
      en: {
        caption: /^(\d+) rows by Estimated cost: (\d+) shown, (\d+) folded, (\d+) merged into Other$/,
        fold: /^(\d+) more rows and Other \((\d+) merged\) · \$[\d.,]+$/,
        other: /^Other \((\d+)\)$/,
      },
      zh: {
        caption: /^共 (\d+) 行，按估算费用排序：显示 (\d+) 行，折叠 (\d+) 行，(\d+) 行并入“其他”$/,
        fold: /^另外 (\d+) 行及“其他”（并入 (\d+) 行） · \$[\d.,]+$/,
        other: /^其他 (\d+) 项$/,
      },
    };
    try {
      const rowsShown = `document.querySelectorAll(".aa-table > .scroll tbody tr:not(.aa-fold, .sub)").length`;
      for (const [lang, size] of [
        ["en", WIDE],
        ["zh", PHONE],
        ["en", PHONE],
        ["zh", WIDE],
      ] as const) {
        const p = patterns[lang];
        await setViewport(...size);
        await goto(analysisIn("rows=model&cols=none", lang));
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-fold-btn"))`));
        const look = await evalIn<{ caption: string; fold: string; rows: number }>(`({
          caption: document.querySelector(".aa-caption > span").textContent,
          fold: document.querySelector(".aa-fold-btn").textContent,
          rows: ${rowsShown},
        })`);
        const c = p.caption.exec(look.caption);
        const f = p.fold.exec(look.fold);
        assert.ok(c && f, `${lang} at ${size[0]}px: ${JSON.stringify(look)}`);
        const [total, shown, folded, merged] = c.slice(1).map(Number);
        assert.equal(shown + folded + merged, total, look.caption);
        assert.equal(look.rows, shown, "the rows shown");
        assert.deepEqual(f.slice(1).map(Number), [folded, merged], look.fold);
        await evalIn(`document.querySelector(".aa-fold-btn").click()`);
        await waitFor(() => evalIn<boolean>(`${rowsShown} > ${shown}`));
        const open = await evalIn<{ rows: number; other: string }>(`({
          rows: ${rowsShown},
          other: [...document.querySelectorAll(".aa-table > .scroll tbody .aa-name")].at(-1).textContent.trim(),
        })`);
        assert.equal(open.rows, shown + folded + 1, "the folded rows and Other");
        assert.equal(Number(p.other.exec(open.other)?.[1]), merged, open.other);
      }
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(now - 24 * 3600_000, now, routeIn(62300, 62635));
    }
  });

  test("without a time axis each row has its trend after the change, with the bucket and value under the pointer, in both themes and languages, and none on a phone", async () => {
    assert.ok(ledger && cdp);
    clearErrors();
    const now = Date.now();
    const day = 86400_000;
    // Three models of two requests a day over the week, each day dearer: on the last, e2e-trend-3 costs $42.
    ledger.merge(
      Array.from({ length: 42 }, (_, i) => {
        const k = (i % 3) + 1;
        const d = Math.floor(i / 6);
        return {
          ...makeMockRows()[0],
          t: new Date(now - d * day - (10 + (i % 6)) * 60_000).toISOString(),
          route_id: 63000 + i,
          model: `e2e-trend-${k}`,
          cost: k * (7 - d),
        };
      }),
    );
    const today = new Date(now - 10 * 60_000).toLocaleDateString("sv-SE");
    try {
      const look = () =>
        evalIn<{ head: string; after: boolean; lines: number; stroke: string; s1: string; shown: string }>(`(() => {
          const head = [...document.querySelectorAll(".aa-table > .scroll thead th")];
          const at = head.findIndex((th) => th.classList.contains("aa-trend"));
          const probe = document.body.appendChild(document.createElement("i"));
          probe.style.color = "var(--s1)";
          const s1 = getComputedStyle(probe).color;
          probe.remove();
          const line = ${aaRow("e2e-trend-3")}?.querySelector(".aa-spark polyline");
          return {
            head: head[at]?.textContent || "",
            after: at > 0 && head[at - 1].classList.contains("aa-delta"),
            lines: document.querySelectorAll(".aa-table > .scroll tbody .aa-spark").length,
            stroke: line ? getComputedStyle(line).stroke : "",
            s1,
            shown: head[at] ? getComputedStyle(head[at]).display : "",
          };
        })()`);
      const hover = async () => {
        const at = await evalIn<{ x: number; y: number }>(`(() => {
          const r = ${aaRow("e2e-trend-3")}.querySelector(".aa-spark").getBoundingClientRect();
          return { x: r.right - 2, y: r.top + r.height / 2 };
        })()`);
        await cdp?.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x, y: at.y }, pageSession);
        const tip = await waitFor(() => evalIn<string>(`document.getElementById("tip")?.textContent || ""`));
        await cdp?.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 }, pageSession);
        return tip;
      };
      const cases: ["en" | "zh", string, string, string][] = [
        ["en", "light", "Trend", "Estimated cost"],
        ["en", "dark", "Trend", "Estimated cost"],
        ["zh", "light", "走势", "估算费用"],
        ["zh", "dark", "走势", "估算费用"],
      ];
      await setViewport(...WIDE);
      for (const [lang, theme, head, metric] of cases) {
        await goto(analysisIn("rows=model&cols=callerKey", lang, theme));
        await waitFor(async () => (await look()).lines >= 3);
        const x = await look();
        assert.deepEqual([x.head, x.after, x.shown], [head, true, "table-cell"], `${lang} ${theme}`);
        assert.equal(x.stroke, x.s1, `the line in the first series colour, ${lang} ${theme}`);
        const tip = await hover();
        assert.ok(tip.includes(today) && tip.includes(metric) && tip.includes("$42.00"), tip);
        await shot(`analysis-trend-${lang}-${theme}`);
      }
      // A flat table has it after the change too.
      await goto(analysisIn("rows=model&cols=none", "en"));
      await waitFor(async () => (await look()).lines >= 3);
      assert.equal((await look()).after, true);

      await setViewport(...PHONE);
      await goto(analysisIn("rows=model&cols=callerKey", "en"));
      await waitFor(async () => (await look()).lines >= 3);
      assert.equal((await look()).shown, "none", "hidden on a phone");
      await shot("analysis-trend-phone");

      // A time axis is a trend already.
      await setViewport(...WIDE);
      await goto(analysisIn("rows=model&cols=day", "en"));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-table tbody td.aa-cell"))`));
      assert.equal(await evalIn<number>(`document.querySelectorAll(".aa-trend").length`), 0);
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(now - 8 * day, now, routeIn(63000, 63042));
    }
  });

  test("a cell's details open in a row under it: nothing above moves, the row is as tall from the click until its figures arrive, a click adds no Back step, and Back from its requests brings the cell back where it was", async () => {
    assert.ok(ledger);
    clearErrors();
    await setViewport(1280, 600, false);
    const now = Date.now();
    ledger.merge(analysisRows(33000, now));
    try {
      await goto(analysisUrl("rows=model&cols=callerKey"));
      await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".aa-table tbody td.aa-cell").length >= 24`));
      // Answers come 600 ms late, so the details are seen before their figures arrive.
      await evalIn(`(() => {
        const fetch = (window.__fetch = window.fetch);
        window.fetch = (url, init) =>
          /format=json/.test(String(url)) ? new Promise((r) => setTimeout(r, 600)).then(() => fetch(url, init)) : fetch(url, init);
      })()`);
      const cell = `document.querySelectorAll(".aa-table > .scroll tbody tr")[5].querySelector("td.aa-cell")`;
      const look = () =>
        evalIn<{ y: number; top: number; h: number; busy: boolean; back: boolean; cell: string | null }>(`(() => {
          const row = ${cell}.parentElement;
          const detail = document.querySelector(".aa-detail");
          return {
            y: Math.round(scrollY),
            top: Math.round(row.getBoundingClientRect().top),
            h: detail ? Math.round(detail.getBoundingClientRect().height) : 0,
            busy: detail?.getAttribute("aria-busy") === "true",
            back: !document.querySelectorAll(".head-steps button")[0].disabled,
            cell: new URLSearchParams(location.search).get("cell"),
          };
        })()`);
      await evalIn(`window.scrollTo(0, 160)`);
      await new Promise((r) => setTimeout(r, 200));
      const before = await look();
      assert.ok(before.y > 100, `the page did not scroll: ${before.y}`);
      await evalIn(`${cell}.click()`);
      await new Promise((r) => setTimeout(r, 150));
      const pending = await look();
      assert.equal(pending.busy, true, "the details' figures arrived before they were looked at");
      await waitFor(async () => {
        const x = await look();
        return x.cell !== null && !x.busy;
      });
      const loaded = await look();
      for (const x of [pending, loaded]) {
        assert.ok(Math.abs(x.y - before.y) <= 1, `scrolled from ${before.y} to ${x.y}`);
        assert.ok(Math.abs(x.top - before.top) <= 1, `the row moved from ${before.top} to ${x.top}`);
      }
      assert.equal(pending.h, 220);
      assert.equal(loaded.h, pending.h);
      assert.equal(loaded.back, false, "a cell click added a Back step");

      await evalIn(`document.querySelector(".aa-detail .aa-close").click()`);
      await waitFor(async () => (await look()).h === 0);
      const closed = await look();
      assert.ok(Math.abs(closed.y - before.y) <= 1 && Math.abs(closed.top - before.top) <= 1, JSON.stringify(closed));
      await waitFor(async () => (await look()).cell === null);
      assert.equal((await look()).back, false, "closing added a Back step");

      await evalIn(`${cell}.click()`);
      await waitFor(async () => {
        const x = await look();
        return x.cell !== null && !x.busy;
      });
      const open = await look();
      await evalIn(`window.fetch = window.__fetch`);
      await evalIn(`document.querySelector(".aa-detail .aa-requests").click()`);
      await waitFor(() => evalIn<boolean>(`/view=requests/.test(location.search)`));
      await evalIn(`document.querySelectorAll(".head-steps button")[0].click()`);
      await waitFor(() =>
        evalIn<boolean>(
          `/view=analysis/.test(location.search) && Boolean(document.querySelector(".aa-detail:not([aria-busy=true])"))`,
        ),
      );
      await new Promise((r) => setTimeout(r, 300));
      const back = await look();
      assert.equal(back.cell, open.cell);
      assert.ok(Math.abs(back.y - open.y) <= 8, `Back came to ${back.y}, the cell was at ${open.y}`);
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(now - 24 * 3600_000, now, routeIn(33000, 33288));
    }
  });

  test("a refresh while a row's details are open keeps the rows in their order and the page in place", async () => {
    assert.ok(ledger);
    clearErrors();
    await setViewport(1280, 800, false);
    const now = Date.now();
    ledger.merge(analysisRows(34000, now));
    try {
      await goto(analysisUrl("rows=model&cols=none&cell=e2e-model-02"));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-detail:not([aria-busy=true])"))`));
      const order = () =>
        evalIn<string[]>(
          `[...document.querySelectorAll(".aa-table > .scroll tbody tr[tabindex]")].map((tr) => tr.querySelector(".aa-name").textContent)`,
        );
      const total = `document.querySelector(".aa-table > .scroll tfoot td.aa-total").textContent`;
      const before = await order();
      const shown = await evalIn<string>(total);
      await evalIn(
        `window.__shifts = 0; new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__shifts += e.value; }).observe({ type: "layout-shift" })`,
      );
      const y = await evalIn<number>(`scrollY`);
      // The last model now costs the most: a fresh ranking would put it first.
      ledger.merge(
        Array.from({ length: 6 }, (_, i) => ({
          ...makeMockRows()[0],
          t: new Date(now - (2 + i) * 60_000).toISOString(),
          route_id: 34300 + i,
          model: "e2e-model-12",
          cost: 20,
        })),
      );
      await waitFor(() => evalIn<boolean>(`${total} !== ${JSON.stringify(shown)}`), 20_000);
      assert.deepEqual(await order(), before);
      assert.equal(await evalIn<number>(`scrollY`), y);
      assert.equal(await evalIn<number>(`window.__shifts`), 0);
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(now - 24 * 3600_000, now, routeIn(34000, 34306));
    }
  });

  test("analysis keeps a sort by share of row lit after a reload, as its URL keeps the share", async () => {
    clearErrors();
    await setViewport(1280, 800, false);
    await goto(analysisUrl("rows=callerKey&cols=model&share=row&sort=-pct:claude-opus-5-5"));
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-table tbody td.aa-cell"))`));
    assert.equal(
      await evalIn<string>(`document.querySelector(".aa-table > .scroll th[aria-sort]")?.textContent || ""`),
      "claude-opus-5-5",
    );
    assert.match(await evalIn<string>(`document.querySelector(".aa-table tbody td.aa-cell").textContent`), /%$/);
    assert.deepEqual(pageErrors, []);
  });

  test("the hour × weekday preset lists all 24 hours in clock order by requests, on one screen at 1316×1000", async () => {
    assert.ok(ledger);
    clearErrors();
    await setViewport(1316, 1000, false);
    const now = Date.now();
    const start = new Date(now - 86400_000).setHours(0, 30, 0, 0);
    // Later hours carry more cost, so a ranking would list them first.
    ledger.merge(
      Array.from({ length: 24 }, (_, h) => ({
        ...makeMockRows()[0],
        t: new Date(start + h * 3600_000).toISOString(),
        route_id: 35000 + h,
        cost: h + 1,
      })),
    );
    try {
      await goto(analysisUrl(""));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-presets button"))`));
      await evalIn(
        `[...document.querySelectorAll(".aa-presets button")].find((b) => b.textContent === "Busiest hours").click()`,
      );
      await waitFor(() =>
        evalIn<boolean>(
          `/rows=hourOfDay/.test(location.search) && document.querySelectorAll(".aa-table > .scroll tbody tr").length === 24`,
        ),
      );
      const q = new URLSearchParams(await evalIn<string>(`location.search`));
      assert.deepEqual([q.get("cols"), q.get("metric")], ["weekday", "calls"]);
      const rows = await evalIn<{ names: string[]; bottom: number; lit: string }>(`(() => {
        const trs = [...document.querySelectorAll(".aa-table > .scroll tbody tr")];
        return {
          names: trs.map((tr) => tr.querySelector(".aa-name").textContent),
          bottom: Math.round(trs.at(-1).getBoundingClientRect().bottom),
          lit: document.querySelector(".aa-presets button.on")?.textContent || "",
        };
      })()`);
      assert.deepEqual(
        rows.names,
        Array.from({ length: 24 }, (_, h) => `${String(h).padStart(2, "0")}:00`),
      );
      assert.ok(rows.bottom <= 1000, `the last hour ends at ${rows.bottom}`);
      assert.equal(rows.lit, "Busiest hours");
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(start - 1, start + 24 * 3600_000, routeIn(35000, 35024));
    }
  });

  test("the metric picker is in the card's head with or without a split, by group, with values or shares only under a split", async () => {
    clearErrors();
    await setViewport(1280, 800, false);
    const picker = async (q: string) => {
      await goto(analysisUrl(q));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("[data-pick=metric]"))`));
      await evalIn(`document.querySelector("[data-pick=metric]").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".pop .opts"))`));
      return evalIn<{ groups: string[]; foot: string }>(`({
        groups: [...document.querySelectorAll(".pop .opts li.pop-group")].map((li) => li.textContent),
        foot: document.querySelector(".pop .pop-foot")?.innerText.replace(/\\s+/g, " ") || "",
      })`);
    };
    const flat = await picker("rows=model&cols=none");
    assert.deepEqual(flat, { groups: ["Cost & usage", "Cache", "Latency", "Reliability"], foot: "" });
    const split = await picker("rows=model&cols=callerKey");
    assert.equal(split.foot, "Show cells as Values % of row % of column");
    await evalIn(
      `[...document.querySelectorAll(".pop .pop-foot button")].find((b) => b.textContent === "% of row").click()`,
    );
    await waitFor(() => evalIn<boolean>(`new URLSearchParams(location.search).get("share") === "row"`));
    assert.deepEqual(pageErrors, []);
  });

  test("Back from a cell's requests on a slow load comes back to the cell, open, where it was, at the service's address and in magpie's frame", async () => {
    assert.ok(ledger);
    clearErrors();
    await setViewport(1280, 600, false);
    const now = Date.now();
    // 40 models of 20 requests each from two keys, the first dearest: 15 rows show and the rest fold.
    ledger.merge(
      Array.from({ length: 800 }, (_, i) => ({
        ...makeMockRows()[0],
        t: new Date(now - (5 + (i % 400)) * 60_000).toISOString(),
        route_id: 44000 + i,
        model: `e2e-back-${String(Math.floor(i / 20) + 1).padStart(2, "0")}`,
        callerKeyId: i % 2 ? "k1" : "k2",
        callerKeyName: i % 2 ? "team-alpha" : "team-beta",
        cost: 5 - Math.floor(i / 20) * 0.1,
      })),
    );
    const rowAt = `document.querySelectorAll(".aa-table > .scroll tbody tr:not(.aa-fold, .sub)")[29]`;
    /** Opens the fold and the 30th row's first cell, scrolls to 729, opens its requests on answers 1.8 s late and goes
     * Back; where the page comes to rest and what is open there. */
    const backFromRequests = async (sid?: string) => {
      const inPage = <T>(expr: string) => evalIn<T>(expr, sid);
      await waitFor(() => inPage<boolean>(`Boolean(document.querySelector(".aa-fold-btn"))`));
      await inPage(`document.querySelector(".aa-fold-btn").click()`);
      await waitFor(() => inPage<boolean>(`Boolean(${rowAt}?.querySelector("td.aa-cell"))`));
      await inPage(`${rowAt}.querySelector("td.aa-cell").click()`);
      await waitFor(() =>
        inPage<boolean>(`Boolean(document.querySelector(".aa-detail:not([aria-busy=true]) .aa-requests"))`),
      );
      const cell = await inPage<string>(`new URLSearchParams(location.search).get("cell")`);
      await inPage(`(() => {
        // A reader's wheel stops the open cell's pending scroll restoration. A bare scrollTo can be undone next frame.
        window.dispatchEvent(new WheelEvent("wheel", { deltaY: 729 }));
        scrollTo(0, 729);
        const fetch = (window.__fetch = window.fetch);
        window.fetch = (url, init) =>
          /format=json/.test(String(url)) ? new Promise((r) => setTimeout(r, 1800)).then(() => fetch(url, init)) : fetch(url, init);
      })()`);
      assert.equal(await inPage<number>(`Math.round(scrollY)`), 729, "the page leaves the cell at 729");
      await inPage(`document.querySelector(".aa-detail .aa-requests").click()`);
      await waitFor(() => inPage<boolean>(`/view=requests/.test(location.search)`), 8000);
      await inPage(`document.querySelectorAll(".head-steps button")[0].click()`);
      await waitFor(
        () =>
          inPage<boolean>(
            `/view=analysis/.test(location.search) && Boolean(document.querySelector(".aa-detail:not([aria-busy=true])"))`,
          ),
        8000,
      );
      // At rest: the same position over half a second, or where it is after 4 s.
      let y = -1;
      await waitFor(async () => {
        const a = await inPage<number>("Math.round(scrollY)");
        await new Promise((r) => setTimeout(r, 500));
        y = await inPage<number>("Math.round(scrollY)");
        return a === y && Math.abs(y - 729) <= 2;
      }, 4000).catch(() => {});
      const open = await inPage<{ cell: string | null; detail: boolean }>(`({
        cell: new URLSearchParams(location.search).get("cell"),
        detail: ${rowAt}?.nextElementSibling?.classList.contains("aa-detail-row") ?? false,
      })`);
      await inPage(`window.fetch = window.__fetch`);
      return { y, shown: { at729: Math.abs(y - 729) <= 2, cell: open.cell === cell, detail: open.detail } };
    };
    try {
      await goto(analysisUrl("rows=model&cols=callerKey"));
      const own = await backFromRequests();
      await goto(`http://127.0.0.1:${proxyPort}/host?view=analysis&period=7d&rows=model&cols=callerKey`);
      const sid = await waitFor(
        () => frameWhere(`${tabOn("Analysis")} && Boolean(document.querySelector(".aa-fold-btn"))`),
        8000,
      );
      const framed = await backFromRequests(sid);
      assert.deepEqual(
        { own: own.shown, framed: framed.shown },
        {
          own: { at729: true, cell: true, detail: true },
          framed: { at729: true, cell: true, detail: true },
        },
        `landed at ${own.y} and, framed, at ${framed.y}`,
      );
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(now - 24 * 3600_000, now, routeIn(44000, 44800));
    }
  });

  test("a change of metric drops a sort its table has no column for and a change of column dimension a sort by a column, so the lit header names the order, as it does for an address kept from before", async () => {
    assert.ok(ledger);
    clearErrors();
    await setViewport(1316, 1000, false);
    const now = Date.now();
    ledger.merge(analysisRows(37000, now));
    const look = () =>
      evalIn<{
        lit: string;
        dir: string;
        totals: number[];
        caption: string;
        sort: string | null;
        metric: string | null;
      }>(`(() => {
        const th = document.querySelector(".aa-table > .scroll th[aria-sort]");
        const q = new URLSearchParams(location.search);
        return {
          lit: th?.textContent || "",
          dir: th?.getAttribute("aria-sort") || "",
          totals: [...document.querySelectorAll(".aa-table > .scroll tbody td.aa-total")].map((td) =>
            Number(td.textContent.replace(/[^\\d.]/g, "")),
          ),
          caption: document.querySelector(".aa-caption")?.textContent || "",
          sort: q.get("sort"),
          metric: q.get("metric"),
        };
      })()`);
    try {
      await goto(analysisUrl("rows=model&cols=none&metric=hitRate"));
      const cacheRead = `document.querySelector('.aa-table > .scroll th button[aria-label="Cache read tokens"]')`;
      await waitFor(() => evalIn<boolean>(`Boolean(${cacheRead})`));
      await evalIn(`${cacheRead}.click()`);
      await waitFor(async () => (await look()).lit === "Cache read");
      assert.equal((await look()).sort, "-eff:cacheRead");
      await evalIn(`document.querySelector("[data-pick=metric]").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".pop .opts li[role=option]"))`));
      await evalIn(
        `[...document.querySelectorAll(".pop .opts li[role=option]")].find((li) => li.textContent === "Estimated cost").click()`,
      );
      await waitFor(async () => {
        const x = await look();
        return x.metric === "cost" && x.lit === "Cost";
      });
      const cost = await look();
      assert.deepEqual([cost.sort, cost.dir], [null, "descending"]);
      assert.deepEqual(
        cost.totals,
        cost.totals.toSorted((a, b) => b - a),
      );
      assert.match(cost.caption, /^\d+ rows by Estimated cost/);

      // An address kept from before opens in the ranking, its column lit.
      await goto(analysisUrl("rows=model&cols=none&metric=cost&sort=-eff:cacheRead"));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-table > .scroll tbody tr[tabindex]"))`));
      const kept = await look();
      assert.deepEqual([kept.lit, kept.dir], ["Cost", "descending"]);
      assert.doesNotMatch(kept.caption, /order chosen/);

      // A sort by a column goes with the columns, and does not come back when they do.
      const pickCols = async (name: string) => {
        await evalIn(`document.querySelector("[data-pick=cols]").click()`);
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".pop .opts li[role=option]"))`));
        await evalIn(
          `[...document.querySelectorAll(".pop .opts li[role=option]")].find((li) => li.textContent === ${JSON.stringify(name)}).click()`,
        );
      };
      const cols = () => evalIn<string | null>(`new URLSearchParams(location.search).get("cols")`);
      await goto(analysisUrl("rows=model&cols=callerKey&sort=-col:k1"));
      await waitFor(async () => (await look()).lit === "team-alpha");
      await pickCols("Date");
      await waitFor(async () => (await cols()) === "day");
      assert.equal((await look()).sort, null);
      await pickCols("Gateway key");
      await waitFor(async () => (await cols()) === "callerKey" && (await look()).lit !== "");
      const back = await look();
      assert.deepEqual([back.sort, back.lit, back.dir], [null, "Total", "descending"]);
      assert.deepEqual(
        back.totals,
        back.totals.toSorted((a, b) => b - a),
      );
      assert.ok(back.totals.length >= 2 && back.totals.every((n) => n > 0), JSON.stringify(back.totals));
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(now - 24 * 3600_000, now, routeIn(37000, 37288));
    }
  });

  test("weeks of 30 days do not line up with the baseline: their change does not sort, and an address that sorts by it opens in time order", async () => {
    clearErrors();
    await setViewport(1316, 1000, false);
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=analysis&period=30d&rows=week&cols=none&sort=-delta&lang=en&theme=light`,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-table > .scroll th.aa-delta"))`));
    const weeks = await evalIn<{ button: boolean; lit: number; caption: string }>(`({
      button: Boolean(document.querySelector(".aa-table > .scroll th.aa-delta button")),
      lit: document.querySelectorAll(".aa-table > .scroll th[aria-sort]").length,
      caption: document.querySelector(".aa-caption")?.textContent || "",
    })`);
    assert.deepEqual([weeks.button, weeks.lit], [false, 0]);
    assert.match(weeks.caption, /in time order/);
    assert.deepEqual(pageErrors, []);
  });

  test("Escape closes a picker over an open cell and leaves the cell open; the next Escape closes the cell", async () => {
    assert.ok(cdp && ledger);
    clearErrors();
    await setViewport(1316, 1000, false);
    const now = Date.now();
    ledger.merge(analysisRows(38000, now));
    const pressEscape = async () => {
      for (const type of ["keyDown", "keyUp"]) {
        await cdp?.send(
          "Input.dispatchKeyEvent",
          { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
          pageSession,
        );
      }
      await new Promise((r) => setTimeout(r, 400));
    };
    const shown = () =>
      evalIn<{ pop: boolean; detail: boolean; cell: string | null }>(`({
        pop: Boolean(document.querySelector(".pop")),
        detail: Boolean(document.querySelector(".aa-detail")),
        cell: new URLSearchParams(location.search).get("cell"),
      })`);
    try {
      await goto(analysisUrl("rows=model&cols=callerKey&cell=e2e-model-03%1Fk1"));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-detail:not([aria-busy=true])"))`));
      for (const pick of ["metric", "parts"]) {
        await evalIn(`document.querySelector("[data-pick=${pick}]").click()`);
        await waitFor(async () => (await shown()).pop);
        await pressEscape();
        assert.deepEqual(await shown(), { pop: false, detail: true, cell: "e2e-model-03\u001fk1" }, pick);
      }
      await pressEscape();
      await waitFor(async () => !(await shown()).detail);
      assert.equal((await shown()).cell, null);
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(now - 24 * 3600_000, now, routeIn(38000, 38288));
    }
  });

  test("the card's choices show their words whole, each beside its name, and the line under them reads out a cell of the table, at a phone's width and at 600px, in Chinese and English", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    ledger.merge(analysisRows(39000, now));
    const names = () =>
      evalIn<string[]>(`[...document.querySelectorAll(".aa-field")].map((f) => {
        const [name, pick] = [...f.children].map((x) => x.getBoundingClientRect());
        return name.right <= pick.left && Math.abs(name.top + name.height / 2 - pick.top - pick.height / 2) < 4
          ? f.firstElementChild.textContent
          : "apart: " + f.textContent;
      })`);
    const cut = () =>
      evalIn<string[]>(`[...document.querySelectorAll(".aa-field")]
        .filter((b) => {
          const words = document.createRange();
          words.selectNodeContents(b);
          return words.getBoundingClientRect().width > b.getBoundingClientRect().width;
        })
        .map((b) => b.textContent)`);
    try {
      for (const [w, lang] of [
        [390, "zh"],
        [390, "en"],
        [600, "en"],
      ] as const) {
        await setViewport(w, 844, w < 500);
        for (const q of ["rows=model&cols=callerKey", "rows=agent&cols=none"]) {
          await goto(analysisUrl(q).replace("lang=en", `lang=${lang}`));
          await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-reading"))`));
          const split = !q.endsWith("none");
          const said = {
            en: ["Figure", "A row for each", split ? "A column for each" : "Columns", "Compare with"],
            zh: ["看什么", "每行一个", split ? "每列一个" : "每列", "对比"],
          };
          assert.deepEqual(await names(), said[lang], `${w} ${lang} ${q}`);
          const { reading, cell } = await evalIn<{ reading: string; cell: string }>(`({
            reading: document.querySelector(".aa-reading").textContent,
            cell: document.querySelector(".aa-table > .scroll tbody td.aa-cell")?.textContent ?? "",
          })`);
          assert.ok(reading.includes(cell) && Boolean(cell) === split, `${reading} / ${cell}`);
          assert.deepEqual(await cut(), [], `${w} ${lang} ${q}: a button narrower than its words`);
        }
      }
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(now - 24 * 3600_000, now, routeIn(39000, 39288));
    }
  });

  test("a warned figure in a cell's details keeps its label on its own line under it, as tall as the other figures", async () => {
    assert.ok(ledger);
    clearErrors();
    await setViewport(1316, 1000, false);
    const now = Date.now();
    // A model that reads nothing from the cache: its hit rate is under 78%, which its details mark.
    const cold = analysisRows(41000, now)
      .slice(0, 24)
      .map((r, i) => ({ ...r, route_id: 41300 + i, model: "e2e-cold", cache_read: 0 }));
    ledger.merge([...analysisRows(41000, now), ...cold]);
    try {
      await goto(analysisUrl("rows=model&cols=none&cell=e2e-cold"));
      await waitFor(() =>
        evalIn<boolean>(`Boolean(document.querySelector(".aa-detail:not([aria-busy=true]) .aa-fig b.aa-warn"))`),
      );
      const figs = await evalIn<{ h: number; label: number }[]>(
        `[...document.querySelectorAll(".aa-detail .aa-figs:not(.aa-figs-more) .aa-fig")].map((f) => {
          const b = f.querySelector("b").getBoundingClientRect();
          return { h: Math.round(f.getBoundingClientRect().height), label: Math.round(f.getBoundingClientRect().bottom - b.bottom) };
        })`,
      );
      assert.equal(new Set(figs.map((f) => f.h)).size, 1, JSON.stringify(figs));
      assert.ok(
        figs.every((f) => f.label >= 10),
        `every label sits on its own line under its value: ${JSON.stringify(figs)}`,
      );
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(now - 24 * 3600_000, now, routeIn(41000, 41324));
    }
  });

  test("a phone's details keep their height while their figures load, so nothing above moves, then are as tall as what they show", async () => {
    assert.ok(ledger);
    clearErrors();
    await setViewport(390, 844, true);
    const now = Date.now();
    ledger.merge(analysisRows(42000, now));
    try {
      await goto(analysisUrl("rows=model&cols=callerKey"));
      await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".aa-table tbody td.aa-cell").length >= 4`));
      await evalIn(`(() => {
        const fetch = (window.__fetch = window.fetch);
        window.fetch = (url, init) =>
          /format=json/.test(String(url)) ? new Promise((r) => setTimeout(r, 600)).then(() => fetch(url, init)) : fetch(url, init);
      })()`);
      const detail = () =>
        evalIn<{ busy: boolean; h: number; spare: number }>(`(() => {
          const el = document.querySelector(".aa-detail");
          if (!el) return { busy: false, h: 0, spare: 0 };
          const box = el.getBoundingClientRect();
          const last = Math.max(...[...el.querySelectorAll(".aa-figs, .aa-acts, .aa-chart, .aa-part")].map((x) => x.getBoundingClientRect().bottom));
          return { busy: el.getAttribute("aria-busy") === "true", h: Math.round(box.height), spare: Math.round(box.bottom - last) };
        })()`);
      await evalIn(`document.querySelectorAll(".aa-table > .scroll tbody tr")[1].querySelector("td.aa-cell").click()`);
      await new Promise((r) => setTimeout(r, 150));
      const pending = await detail();
      assert.deepEqual([pending.busy, pending.h], [true, 520]);
      await waitFor(async () => {
        const x = await detail();
        return x.h > 0 && !x.busy;
      });
      const loaded = await detail();
      assert.ok(
        loaded.h < 520 && loaded.spare <= 8,
        `the loaded details leave ${loaded.spare}px blank: ${JSON.stringify(loaded)}`,
      );
      await evalIn(`window.fetch = window.__fetch`);
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(now - 24 * 3600_000, now, routeIn(42000, 42288));
    }
  });

  test("an analysis by hour over a week says its rows are the top 40 of all its hours in time order, the rest in Other", async () => {
    assert.ok(ledger);
    clearErrors();
    await setViewport(1316, 1000, false);
    const now = Date.now();
    const start = now - 60 * 3600_000;
    ledger.merge(
      Array.from({ length: 60 }, (_, i) => ({
        ...makeMockRows()[0],
        t: new Date(start + i * 3600_000).toISOString(),
        route_id: 40000 + i,
        cost: 5 + i,
      })),
    );
    try {
      await goto(analysisUrl("rows=hour&cols=none"));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-caption"))`));
      const shown = await evalIn<{ caption: string; names: string[] }>(`({
        caption: document.querySelector(".aa-caption").textContent,
        names: [...document.querySelectorAll(".aa-table > .scroll tbody tr[tabindex] .aa-name")].map((td) => td.textContent),
      })`);
      const m = /^Hour: top 40 of (\d+) by Estimated cost, in time order; the rest in Other/.exec(shown.caption);
      assert.ok(m && Number(m[1]) >= 60, shown.caption);
      assert.equal(shown.names.length, 41);
      assert.match(shown.names.at(-1) ?? "", /^Other/);
      const hours = shown.names.slice(0, -1);
      assert.deepEqual(hours, hours.toSorted());
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(start - 1, now, routeIn(40000, 40060));
    }
  });

  test("analysis of a range without requests: its table shows the centred empty state and no totals", async () => {
    await setViewport(1280, 800, false);
    const day = new Date(Date.now() - 30 * 86400_000).toLocaleDateString("sv");
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=analysis&period=custom&from=${day}&to=${day}&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage table"))`));
    const empty = await evalIn<{ text: string; align: string; foot: boolean }[]>(
      `[...document.querySelectorAll(".view-stage .scroll > table")].map((t) => {
        const cell = t.querySelector("tbody td");
        return { text: cell.matches(".empty-state") ? cell.innerText : "", align: getComputedStyle(cell).textAlign, foot: Boolean(t.tFoot) };
      })`,
    );
    assert.deepEqual(empty, [
      {
        text: "No requests in this time range\nPick a longer range or clear the filters.",
        align: "center",
        foot: false,
      },
    ]);
  });

  test("a pivot whose rows outgrow the page's size limit says how many rows Other holds and that Copy CSV has them all", async () => {
    assert.ok(ledger);
    await setViewport(1280, 800, false);
    clearErrors();
    const now = Date.now();
    const bulk: RawRequestRow[] = Array.from({ length: 1005 }, (_, i) => ({
      ...makeMockRows()[0],
      t: new Date(now - 40 * 60_000 + i * 1000).toISOString(),
      route_id: 20000 + i,
      model: `bulk-model-${String(i).padStart(4, "0")}`,
    }));
    ledger.merge(bulk);
    const noteOf = async (q: string) => {
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=analysis&period=7d&${q}&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-table tbody tr"))`));
      await evalIn(`document.querySelector("[data-menu=card]").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".menu-pop"))`));
      return evalIn<string>(
        `[...document.querySelectorAll(".menu-pop .menu-note")].map((n) => n.textContent).find((n) => /merged into Other/.test(n)) || ""`,
      );
    };
    try {
      for (const q of ["rows=model&cols=none&all=1", "rows=model&cols=provider&all=1"]) {
        const note = await noteOf(q);
        const n = /^([\d,]+) more rows are merged into Other to keep this page small; Copy CSV has every row\.$/.exec(
          note,
        );
        assert.ok(n && Number(n[1].replace(/,/g, "")) > 0, `${q}: ${note}`);
      }
      assert.equal(await noteOf("rows=model&cols=none"), "");
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(now - 41 * 60_000, now, routeIn(20000, 21005));
    }
  });

  test("analysis compares with the baseline the reader picks, the same period last week or days from the calendar, and names it in its head and change column", async () => {
    await setViewport(1280, 800, false);
    clearErrors();
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=analysis&period=7d&rows=callerKey&cols=model&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("[data-pick=vs]"))`));
    interface Shown {
      vs: string | null;
      from: string | null;
      to: string | null;
      button: string;
      column: string;
    }
    const shown = () =>
      evalIn<Shown>(`(() => {
        const q = new URLSearchParams(location.search);
        const column = document.querySelector(".aa-table > .scroll thead th.aa-delta")?.title.replace(/^Estimated cost /, "") || "";
        return { vs: q.get("vs"), from: q.get("vsFrom"), to: q.get("vsTo"), button: document.querySelector("[data-pick=vs]").textContent.trim(), column };
      })()`);
    const pick = async (name: string) => {
      const item = `[...document.querySelectorAll(".pop .opts li")].find((li) => li.textContent.startsWith(${JSON.stringify(name)}))`;
      await evalIn(`document.querySelector("[data-pick=vs]").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(${item})`));
      await evalIn(`${item}.click()`);
    };
    assert.deepEqual(await shown(), {
      vs: null,
      from: null,
      to: null,
      button: "Previous 7d",
      column: "vs Previous 7d",
    });

    await pick("Same period last week");
    await waitFor(async () => (await shown()).column === "vs Same period last week");
    assert.deepEqual(await shown(), {
      vs: "week",
      from: null,
      to: null,
      button: "Same period last week",
      column: "vs Same period last week",
    });

    // Custom days come from the range calendar, without its hours or times.
    await pick("Custom range");
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".range-menu"))`));
    assert.deepEqual(
      await evalIn<number[]>(
        `[document.querySelectorAll(".range-menu .rm-hours").length, document.querySelectorAll(".range-menu .rm-time").length]`,
      ),
      [0, 0],
    );
    await evalIn(
      `[...document.querySelectorAll(".range-menu .rm-quick button")].find((b) => b.textContent === "Last month").click()`,
    );
    await waitFor(async () => (await shown()).vs === "custom");
    const today = new Date();
    const custom = await shown();
    assert.deepEqual(
      [custom.from, custom.to],
      [
        new Date(today.getFullYear(), today.getMonth() - 1, 1, 12).toLocaleDateString("sv"),
        new Date(today.getFullYear(), today.getMonth(), 0, 12).toLocaleDateString("sv"),
      ],
    );
    assert.match(custom.button, / to /);
    assert.equal(custom.column, `vs ${custom.button}`);
    // The picked days stay marked when the calendar opens again.
    await pick("Custom range");
    await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".range-menu .rm-quick button.on").length === 1`));
    await evalIn(`document.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }))`);

    await pick("Previous period");
    await waitFor(async () => (await shown()).vs === null);
    assert.equal((await shown()).column, "vs Previous 7d");
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("analysis: a column of rejected requests alone totals a dash, as its cells say, not a zero, but its rejections when they are the metric", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    ledger.merge(
      Array.from({ length: 3 }, (_, i) => ({
        ...makeMockRows()[0],
        t: new Date(now - (10 + i) * 60_000).toISOString(),
        route_id: 70100 + i,
        model: "blocked-model",
        req: "blocked-model",
        cost: 0,
        status: 403,
        rejected: true,
      })),
    );
    const column = `(() => {
      const table = document.querySelector(".view-stage .aa-table > .scroll > table");
      const at = [...table.tHead.rows[0].cells].findIndex((c) => c.textContent.includes("blocked-model"));
      return {
        cells: [...new Set([...table.tBodies[0].rows].filter((r) => r.cells.length > at).map((r) => r.cells[at].textContent))],
        total: table.tFoot.rows[0].cells[at].textContent,
      };
    })()`;
    try {
      await setViewport(1316, 900, false);
      for (const [metric, total] of [
        ["cost", "—"],
        ["rejected", "3"],
      ]) {
        await goto(
          `http://127.0.0.1:${pluginPort}/?view=analysis&period=7d&rows=callerKey&cols=model&metric=${metric}&lang=en&theme=light`,
        );
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .aa-table tfoot td"))`));
        const col = await evalIn<{ cells: string[]; total: string }>(column);
        assert.ok(
          col.cells.every((x) => x === "—" || x.startsWith("Rejected")),
          JSON.stringify(col),
        );
        assert.equal(col.total, total, metric);
      }
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(now - 3600_000, now, routeIn(70100, 70103));
    }
  });

  test('Analysis keeps a "(none)" row closed until it is picked, then opens that row, and a cell of a "(none)" column, with their figures', async () => {
    assert.ok(ledger);
    clearErrors();
    await setViewport(1316, 900, false);
    const now = Date.now();
    ledger.merge(
      Array.from({ length: 12 }, (_, i) => ({
        ...makeMockRows()[0],
        t: new Date(now - (5 + i) * 60_000).toISOString(),
        route_id: 76000 + i,
        model: i < 4 ? "" : "e2e-none-m",
        callerKeyId: "k-none",
        callerKeyName: "e2e-none-key",
        cost: 1,
      })),
    );
    const page = (q: string) =>
      `http://127.0.0.1:${pluginPort}/?view=analysis&${q}&period=24h&lang=en&theme=light&tk=${encodeURIComponent(LIGHT_TK)}`;
    const loaded = `Boolean(document.querySelector(".aa-detail:not([aria-busy=true])"))`;
    const opened = () => evalIn<number>(`document.querySelectorAll(".aa-detail").length`);
    try {
      // A (none) row is no open row: it shows no details until it is picked.
      await goto(page("rows=model&cols=callerKey"));
      const noneRow = `[...document.querySelectorAll(".aa-table > .scroll tbody tr:not(.aa-fold, .sub)")].find((tr) => tr.querySelector(".aa-name")?.textContent.trim().startsWith("(none)"))`;
      await waitFor(() => evalIn<boolean>(`Boolean(${noneRow})`));
      assert.equal(await opened(), 0, "nothing is open before a pick");
      await evalIn(`${noneRow}.querySelector(".aa-name").click()`);
      await waitFor(() => evalIn<boolean>(loaded));
      assert.equal(await evalIn<string>(`new URLSearchParams(location.search).get("cell")`), "\u001e");
      await evalIn(`document.querySelector(".aa-detail .aa-close").click()`);
      await waitFor(async () => (await opened()) === 0);

      // A cell of a (none) column opens and loads.
      await goto(page("rows=callerKey&cols=model"));
      const noneCell = `[...document.querySelectorAll("td.aa-cell")].find((td) => td.getAttribute("aria-label")?.startsWith("e2e-none-key · (none)"))`;
      await waitFor(() => evalIn<boolean>(`Boolean(${noneCell})`));
      assert.equal(await opened(), 0, "nothing is open before a pick");
      await evalIn(`${noneCell}.click()`);
      await waitFor(() => evalIn<boolean>(loaded));
      assert.equal(await evalIn<boolean>(`${noneCell}.classList.contains("picked-cell")`), true);
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      ledger.drop(now - 3600_000, now + 60_000, routeIn(76000, 76100));
    }
  });

  /** The sentence and the list that say why the figure changed, as the page `sid` shows them. */
  const why = (sid?: string) =>
    evalIn<{ line: string; links: string[]; rows: string[]; open: boolean; filters: Record<string, string | null> }>(
      `(() => {
        const q = new URLSearchParams(location.search);
        const text = (el) => (el?.innerText ?? "").replace(/\\s+/g, " ").trim();
        const line = document.querySelector(".aa-why-line")?.cloneNode(true);
        line?.querySelector(".aa-why-more")?.remove();
        return {
          line: (line?.textContent ?? "").trim(),
          links: [...document.querySelectorAll(".aa-why-link")].map(text),
          rows: [...document.querySelectorAll(".aa-why-list > li")].map(text),
          open: document.querySelector(".aa-why-more")?.ariaExpanded === "true",
          filters: Object.fromEntries(["model", "account", "callerKey"].map((k) => [k, q.get(k)])),
        };
      })()`,
      sid,
    );
  const WHY_RAW = "e2e-why-ann@example.com";
  /**
   * This week against the one before: model a on Ann's account went from $100 to $650, $300 of the rise with key
   * team-beta; model b on the other account rose by $40; model old, $320 there, is no longer used.
   */
  const whyRows = (now: number): RawRequestRow[] => {
    const spent = [
      ["a", WHY_RAW, "k1", 50, 300],
      ["a", WHY_RAW, "k2", 50, 350],
      ["a", "acct-beta@example.com", "k1", 50, 50],
      ["b", WHY_RAW, "k2", 50, 50],
      ["b", "acct-beta@example.com", "k2", 50, 90],
      ["b", "acct-beta@example.com", "k1", 50, 50],
      ["old", "acct-beta@example.com", "k1", 320, 0],
    ] as const;
    let id = 77000;
    return spent.flatMap(([model, account, key, before, after]) =>
      [before, after].flatMap((cost, period) =>
        Array.from({ length: cost ? 10 : 0 }, (_, i) => ({
          ...makeMockRows()[0],
          t: new Date(now - (period ? 0 : 8 * 86400_000) - (5 + i) * 60_000).toISOString(),
          route_id: id++,
          model: `e2e-why-${model}`,
          req: "e2e-why",
          providerAccount: account,
          callerKeyId: key,
          callerKeyName: key === "k1" ? "team-alpha" : "team-beta",
          session: "",
          cost: cost / 10,
        })),
      ),
    );
  };
  const withWhyRows = async (fn: () => Promise<void>): Promise<void> => {
    assert.ok(ledger && magpieStub);
    clearErrors();
    const now = Date.now();
    magpieStub.accountList = [
      {
        provider: "anthropic",
        kind: "account",
        id: "wann1",
        pin: "anthropic/wann1",
        user: WHY_RAW,
        label: "Ann desk",
        on: true,
      },
    ];
    ledger.merge(whyRows(now));
    try {
      await fn();
    } finally {
      magpieStub.accountList = null;
      harness.blockCrossOriginFetch = false;
      ledger.drop(now - 9 * 86400_000, now, routeIn(77000, 77200));
    }
  };

  test("a line over the analysis names what made up the change; a click on a slice filters to it and explains it again, and Back goes one step up, by fetch and by page loads", async () => {
    await withWhyRows(async () => {
      await setViewport(...WIDE);
      // Once a tab holds 50 history entries, the most Chrome keeps, a frame's second step back in a row goes nowhere.
      await cdp?.send("Page.resetNavigationHistory", {}, pageSession);
      for (const navigation of [false, true]) {
        const how = navigation ? "page loads" : "fetch";
        harness.blockCrossOriginFetch = navigation;
        await goto(`http://127.0.0.1:${proxyPort}/host?view=analysis&period=7d&rows=callerKey&cols=model`);
        const filterIs = (value: string) =>
          `${tabOn("Analysis")} && Boolean(document.querySelector(".aa-why-line")) && (new URLSearchParams(location.search).get("model") || "") === ${JSON.stringify(value)}`;
        let sid = await waitFor(() => frameWhere(filterIs("")), 8000);
        await evalIn("window.__SAME_DOC = 1", sid);
        const top = await why(sid);
        assert.match(
          top.line,
          /^Estimated cost rose \$27\d\.\d\d \(\+44%\) vs Previous 7d: Model e2e-why-a .* rose \$550\.00, /,
          how,
        );
        const slice = "Model e2e-why-a · Upstream account Ann desk Anthropic";
        assert.deepEqual(top.links, [slice, "Model e2e-why-old"], how);
        assert.deepEqual([top.open, top.rows], [false, []], `folded by default, ${how}`);

        await evalIn(`document.querySelector(".aa-why-more").click()`, sid);
        await waitFor(async () => (await why(sid)).open);
        const listed = await why(sid);
        assert.equal(listed.rows[0], `${slice} +$550.00 $100.00 → $650.00`);
        assert.equal(listed.rows[1], "Model e2e-why-old −$320.00 $320.00 → $0");
        assert.match(listed.rows.at(-1) ?? "", /^Everything else/);

        // By keyboard, from the sentence.
        await evalIn(
          `(() => { const a = document.querySelector(".aa-why-link"); window.__LINK = a; a.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); })()`,
          sid,
        );
        sid = await waitFor(() => frameWhere(filterIs("e2e-why-a")), 8000);
        const inside = await why(sid);
        assert.deepEqual(inside.links, ["Gateway key team-beta"], how);
        assert.match(inside.line, /^Estimated cost rose \$550\.00 \(\+550%\) vs Previous 7d: \$300\.00 of it in /, how);
        assert.equal(inside.open, true, `the list stays unfolded, ${how}`);
        if (!navigation)
          assert.equal(
            await evalIn<boolean>(`document.querySelector(".aa-why-link") === window.__LINK`, sid),
            true,
            "the same element names the next slice, so the focus stays on it",
          );
        assert.equal(inside.filters.callerKey, null);
        const bar = await evalIn<{ text: string; rows: string; cols: string }>(
          `({
            text: document.querySelector(".view-bar").innerText.replace(/\\s+/g, " "),
            rows: document.querySelector("[data-pick=rows]").textContent,
            cols: document.querySelector("[data-pick=cols]").textContent,
          })`,
          sid,
        );
        assert.ok(bar.text.includes("e2e-why-a") && bar.text.includes("Ann desk"), bar.text);
        assert.ok(!bar.text.includes(WHY_RAW), bar.text);
        assert.deepEqual([bar.rows, bar.cols], ["Gateway key", "Model"], "rows and columns stay");

        // From the list, one level further in.
        await evalIn(`document.querySelector("button.aa-why-row").click()`, sid);
        const deeper = `${filterIs("e2e-why-a")} && new URLSearchParams(location.search).get("callerKey") === "k2"`;
        sid = await waitFor(() => frameWhere(deeper), 8000);
        assert.equal(await evalIn<boolean>("window.__SAME_DOC === 1", sid), !navigation, how);

        // A page of its own goes back through the browser's history, one kept by fetch through its Back button.
        const back = navigation
          ? "history.back()"
          : `document.querySelector('.head-steps [aria-label="Back"]').click()`;
        await evalIn(back, sid);
        sid = await waitFor(
          () => frameWhere(`${filterIs("e2e-why-a")} && !new URLSearchParams(location.search).has("callerKey")`),
          8000,
        );
        assert.deepEqual((await why(sid)).links, inside.links);
        await evalIn(back, sid);
        sid = await waitFor(() => frameWhere(filterIs("")), 8000);
        assert.deepEqual((await why(sid)).links, top.links);
      }
      assert.deepEqual(pageErrors, []);
    });
  });

  test("what made up the change reads in both languages and themes, wide and on a phone, and is absent without a baseline or for a percentile", async () => {
    await withWhyRows(async () => {
      for (const [name, size] of [
        ["wide", WIDE],
        ["390", PHONE],
      ] as const) {
        await setViewport(...size);
        for (const lang of ["en", "zh"] as const) {
          for (const theme of ["light", "dark"]) {
            const where = `${lang} ${theme} ${name}`;
            await goto(analysisIn("rows=callerKey&cols=model", lang, theme));
            await waitFor(async () => (await why()).line);
            if (lang === "zh") {
              const { line } = await why();
              assert.match(
                line,
                /^估算费用比前 7 天上升 \$27\d\.\d\d（\+44%）：模型 e2e-why-a · 上游账号 Ann desk Anthropic 增加 \$550\.00，模型 e2e-why-old 减少 \$320\.00$/,
              );
            }
            await shot(`why-folded-${lang}-${theme}-${name}`);
            await evalIn(`document.querySelector(".aa-why-more").click()`);
            await waitFor(async () => (await why()).open);
            const over = await evalIn<number>(
              `(() => {
                const card = document.querySelector(".aa-card").getBoundingClientRect();
                return Math.max(...[...document.querySelectorAll(".aa-why, .aa-why *")].map((el) => el.getBoundingClientRect().right)) - card.right;
              })()`,
            );
            assert.ok(over <= 0, `${where}: ${over}px past the card`);
            await shot(`why-open-${lang}-${theme}-${name}`);
          }
        }
      }
      for (const q of ["period=7d&metric=p95Ttft", "period=all"]) {
        await goto(`http://127.0.0.1:${pluginPort}/?view=analysis&${q}&rows=callerKey&cols=model&lang=en&theme=light`);
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-table tbody td.aa-cell"))`));
        assert.equal((await why()).line, "", q);
      }
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    });
  });
}
