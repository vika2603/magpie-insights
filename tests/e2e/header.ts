import assert from "node:assert/strict";
import { test } from "node:test";
import { ZH } from "../../src/shared/i18n-zh.ts";
import { BC, DARK_TK, DESK_TAB_STEPS, LIGHT_TK } from "./fixtures.ts";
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
  setViewport,
  waitFor,
} from "./harness.ts";
import {
  dropPrefixed,
  fingers,
  frameWhere,
  hubShown,
  hubUrl,
  prefixedRows,
  say,
  tabOn,
  tap,
  tapOn,
  touch,
  withAccounts,
  within,
} from "./helpers.ts";

export function registerHeaderTests(): void {
  test("the view tabs are one Tab stop moved through with the arrow keys, control the view's tab panel, and icons are drawn, not text arrows", async () => {
    await setViewport(1280, 800, false);
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ptabs button.on"))`));
    const stops = await evalIn<string[]>(
      `[...document.querySelectorAll('.ptabs [role="tab"]')].filter((b) => b.tabIndex === 0).map((b) => b.textContent)`,
    );
    assert.deepEqual(stops, ["Usage"]);
    const key = (k: string) =>
      evalIn<string>(`(() => {
        document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(k)}, bubbles: true }));
        return document.activeElement.textContent;
      })()`);
    await evalIn(`document.querySelector(".ptabs button.on").focus()`);
    assert.equal(await key("ArrowRight"), "Analysis");
    assert.equal(await key("ArrowLeft"), "Usage");
    assert.equal(await key("ArrowLeft"), "Overview");
    assert.equal(await key("ArrowLeft"), "AI assistant");
    assert.equal(await key("Home"), "Overview");
    assert.equal(await key("End"), "AI assistant");
    assert.equal(await evalIn<string>(`document.querySelector(".ptabs button.on").textContent`), "Usage");
    const icons = await evalIn<{ gear: string; sort: boolean; arrows: string[] }>(`({
      gear: [...document.querySelectorAll("[data-open-settings] svg, [data-open-settings] svg g")].map((e) => (e.getAttribute("viewBox") || "") + (e.getAttribute("stroke-width") || "")).join(" "),
      sort: Boolean(document.querySelector("th[aria-sort] .th-sort svg")),
      arrows: [...document.querySelectorAll(".view-stage button, .view-stage th")].map((e) => e.textContent).filter((x) => /[→↓↑↗]/.test(x)),
    })`);
    assert.deepEqual(icons, { gear: "0 0 16 16 1.5", sort: true, arrows: [] });

    // Every tab names the one panel; the panel is labelled by the tab of the view it shows.
    const VIEW_ORDER = ["overview", "usage", "analysis", "requests", "accounts", "anomalies", "checks", "ai"];
    for (const view of ["analysis", "requests", "accounts", "anomalies", "checks", "ai", "overview"]) {
      await evalIn(`document.querySelectorAll(".ptabs button")[${VIEW_ORDER.indexOf(view)}].click()`);
      await waitFor(() =>
        evalIn<boolean>(
          `new URLSearchParams(location.search).get("view") === ${JSON.stringify(view)} && !document.querySelector("[aria-busy]")`,
        ),
      );
      const wiring = await evalIn<{ controls: string[]; role: string; label: string; selected: string }>(`(() => {
        const tabs = [...document.querySelectorAll('.ptabs [role="tab"]')];
        const panel = document.getElementById(tabs[0].getAttribute("aria-controls"));
        return {
          controls: [...new Set(tabs.map((b) => b.getAttribute("aria-controls")))],
          role: panel?.getAttribute("role") || "",
          label: panel?.getAttribute("aria-labelledby") || "",
          selected: document.querySelector('.ptabs [aria-selected="true"]').id,
        };
      })()`);
      assert.equal(wiring.controls.length, 1, `${view}: the tabs name different panels`);
      assert.equal(wiring.role, "tabpanel", `${view}: the tabs do not control a tab panel`);
      assert.ok(wiring.selected, `${view}: the selected tab has no id`);
      assert.equal(wiring.label, wiring.selected, `${view}: the panel is not labelled by the selected tab`);
    }
  });

  test("above a phone's width the view switch tightens in magpie's header steps, the report card's button giving up its name first, each only as far as the header needs, the last two with the short names, so every tab shows without scrolling down to 721px, in English and Chinese; the analysis view's icon is magpie's bar chart and Usage's a rising line", async () => {
    clearErrors();
    // Whether every tab shows its label, whether the switch fits without scrolling and shows no scroll bar, the room
    // left over in the header, the step the switch is drawn at, how a tab not open is drawn, the width the switch
    // would gain a step looser with that step's names, whether any tab shows a name shorter than its label, whether the
    // report card's button shows its name, and the width that name takes.
    const tabs = `new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => {
      const nav = document.querySelector(".ptabs");
      const buttons = [...nav.querySelectorAll(":scope > button")];
      const labels = buttons.map((b) => b.querySelector(":scope > span"));
      const labelled = buttons.find((b) => !b.classList.contains("on"));
      const steps = ${JSON.stringify(DESK_TAB_STEPS)};
      const step = steps.findLastIndex((s) => s.split(" ").every((c) => !c || nav.classList.contains(c)));
      let looser = 0;
      if (step > 0) {
        const was = nav.className;
        const texts = labels.map((x) => x.firstChild.nodeValue);
        const now = nav.scrollWidth;
        nav.className = "ptabs " + steps[step - 1];
        if (!steps[step - 1].includes("short")) labels.forEach((x, i) => { x.firstChild.nodeValue = buttons[i].getAttribute("aria-label"); });
        looser = nav.scrollWidth - now;
        nav.className = was;
        labels.forEach((x, i) => { x.firstChild.nodeValue = texts[i]; });
      }
      const ls = getComputedStyle(labelled);
      const head = document.querySelector(".page-head");
      const actions = document.querySelector(".head-actions");
      const named = document.querySelector(".head-card span").getClientRects().length > 0;
      const headWas = head.className;
      head.className = "page-head snug";
      const bare = actions.getBoundingClientRect().width;
      head.className = "page-head";
      const nameWidth = actions.getBoundingClientRect().width - bare;
      head.className = headWas;
      done({
        named,
        nameWidth,
        labels: labels.every((x) => x.getClientRects().length > 0),
        shortNames: buttons.some((b, i) => labels[i].textContent !== b.getAttribute("aria-label")),
        fits: nav.scrollWidth <= nav.clientWidth + 1,
        bar: nav.offsetHeight - nav.clientHeight,
        left: document.querySelector(".page-head > .grow").getBoundingClientRect().width,
        titled: buttons.every((b) => b.title === b.getAttribute("aria-label")),
        step,
        looks: [labelled.getBoundingClientRect().height, ls.paddingLeft, ls.fontSize].join(),
        looser,
      });
    })))`;
    type Tabs = {
      named: boolean;
      nameWidth: number;
      labels: boolean;
      shortNames: boolean;
      fits: boolean;
      bar: number;
      left: number;
      titled: boolean;
      step: number;
      looks: string;
      looser: number;
    };
    const stepLooks = [
      "24,12px,12.5px",
      "24,8px,12.5px",
      "24,6px,12px",
      "24,3px,11.5px",
      "24,8px,12.5px",
      "24,3px,11.5px",
      "24,3px,11.5px",
    ];
    for (const [lang, view] of [
      ["en", "usage"],
      ["zh", "usage"],
      ["en", "anomalies"],
    ]) {
      await setViewport(1400, 800, false);
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=${view}&period=7d&lang=${lang}&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
      );
      await waitFor(() =>
        evalIn<boolean>(`Boolean(document.querySelector(".ptabs > .on") && document.querySelector(".head-card"))`),
      );
      let stepBefore = 0;
      let namedBefore = true;
      const stepsSeen = new Set<number>();
      for (const width of [...Array.from({ length: 34 }, (_, i) => 1400 - 20 * i), 721]) {
        await setViewport(width, 800, false);
        const got = await evalIn<Tabs>(tabs);
        const at = `${lang} ${view} ${width}: ${JSON.stringify(got)}`;
        assert.ok(got.labels, at);
        assert.ok(got.fits, at);
        assert.equal(got.bar, 0, at);
        assert.ok(got.titled, at);
        assert.ok(got.step >= stepBefore, at);
        if (got.step > 0) assert.ok(got.left < got.looser, at);
        if (got.named) assert.ok(got.step === 0 && namedBefore, at);
        else if (got.step === 0) assert.ok(got.left < got.nameWidth, at);
        namedBefore = got.named;
        assert.equal(got.looks, stepLooks[got.step], at);
        assert.equal(got.shortNames, got.step >= 4, at);
        stepsSeen.add(got.step);
        stepBefore = got.step;
      }
      // English tightens through each step in turn down to a short one; Chinese needs none before 800px.
      const most = Math.max(...stepsSeen);
      assert.ok(lang === "zh" ? most <= 4 : most >= 4, `${lang} ${view}: ${[...stepsSeen]}`);
      for (let i = 0; i <= most; i++) assert.ok(stepsSeen.has(i), `${lang} ${view}: ${[...stepsSeen]}`);
    }
    assert.deepEqual(
      await evalIn<(string | null)[]>(
        `["#tab-analysis", "#tab-usage"].map((id) => document.querySelector(id + " svg path")?.getAttribute("d") ?? null)`,
      ),
      ["M4 15.5v-7M8 15.5v-11M12 15.5v-5M16 15.5V6.5", "M3.5 16.5h13M4.5 13l3.5-4 3 2.5 4.5-6"],
    );
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("mobile 390×844: no horizontal overflow in the 6 views, and the bottom-sheet AI opens", async () => {
    await setViewport(390, 844, true);
    clearErrors();
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=usage&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}&bc=${encodeURIComponent(BC)}`,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ptabs button.on"))`));

    for (const label of [
      "Usage",
      "Analysis",
      "Requests & sessions",
      "Accounts & limits",
      "Failures & retries",
      "AI assistant",
    ]) {
      // A phone's tabs may show short names; each keeps its full name as its label.
      await evalIn(`(() => {
        const btn = [...document.querySelectorAll(".ptabs button")].find((b) => b.getAttribute("aria-label") === ${JSON.stringify(label)});
        btn?.click();
      })()`);
      await waitFor(() =>
        evalIn<boolean>(
          `document.querySelector(".ptabs button.on")?.getAttribute("aria-label") === ${JSON.stringify(label)}`,
        ),
      );
      const overflow = await evalIn<number>(`document.documentElement.scrollWidth - window.innerWidth`);
      assert.ok(overflow <= 1, `mobile horizontal overflow on "${label}": ${overflow}px`);
    }

    await evalIn(`(() => {
      const btn = [...document.querySelectorAll(".ptabs button")].find((b) => b.textContent.includes("Usage"));
      btn?.click();
    })()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".coai-fab"))`));
    await evalIn(`document.querySelector(".coai-fab")?.click()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".coai-win.narrow"))`));
    // the window spans the screen inside its margins and stays on it
    const win = await evalIn<{ left: number; right: number; top: number; bottom: number }>(
      `(() => { const r = document.querySelector(".coai-win").getBoundingClientRect(); const root = document.documentElement; return { left: r.left, right: root.clientWidth - r.right, top: r.top, bottom: root.clientHeight - r.bottom }; })()`,
    );
    assert.deepEqual([win.left, win.right], [10, 10]);
    assert.ok(win.top >= 0 && win.bottom >= 0, JSON.stringify(win));
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("on a phone every pop-up opens whole on the screen, a section's switch shows each option whole beside a one-line title, and an account panel's buttons are big enough for a finger", async () => {
    assert.ok(cdp);
    clearErrors();
    await setViewport(390, 844, true);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, pageSession);
    // What of an open pop-up lies off the screen, in px on each side
    const offScreen = `[...document.querySelectorAll(".pop")].map((p) => {
      const r = p.getBoundingClientRect();
      const W = document.documentElement.clientWidth;
      return p.className.split(" ").pop() + " " + Math.round(Math.max(0, -r.left)) + "/" + Math.round(Math.max(0, r.right - W));
    })`;
    const open = async (label: string, sel: string) => {
      await evalIn(
        `[...document.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === ${JSON.stringify(label)} || (b.getAttribute("aria-haspopup") && b.textContent.trim() === ${JSON.stringify(label)})).click()`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(${JSON.stringify(sel)}))`));
      const off = await evalIn<string[]>(offScreen);
      await evalIn(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
      await evalIn(
        `document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`,
      );
      return off;
    };
    try {
      await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=light`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".kpi-card"))`));
      for (const [label, sel] of [
        ["Custom", ".range-menu"],
        ["Model", ".pop"],
      ]) {
        const off = await open(label, sel);
        assert.ok(off.length > 0, label);
        assert.deepEqual(
          off.filter((x) => !x.endsWith(" 0/0")),
          [],
          `${label} opens off the screen`,
        );
      }

      await goto(
        `http://127.0.0.1:${pluginPort}/?view=accounts&period=7d&lang=en&theme=light&row=${encodeURIComponent("a:anthropic/acct-alpha@example.com")}`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".acct-panel .acct-figure"))`));
      const head = await evalIn<{ hidden: string[]; titles: number[]; buttons: number[] }>(`(() => {
        const lines = (e) => { const r = document.createRange(); r.selectNodeContents(e); return new Set([...r.getClientRects()].map((x) => Math.round(x.top))).size; };
        return {
          hidden: [...document.querySelectorAll(".section > .segs")].filter((s) => s.scrollWidth > s.clientWidth + 1).map((s) => s.textContent),
          titles: [...document.querySelectorAll(".section > .label")].map(lines),
          buttons: [...new Set([...document.querySelectorAll(".acct-panel .acct-figure")].map((b) => Math.round(b.getBoundingClientRect().height)))],
        };
      })()`);
      assert.deepEqual(head.hidden, [], "a section's switch hides an option");
      assert.ok(head.titles.length > 0 && head.titles.every((n) => n === 1), `title lines ${head.titles}`);
      assert.ok(head.buttons.length > 0 && head.buttons.every((h) => h >= 44), `panel buttons ${head.buttons}px tall`);
      assert.deepEqual(pageErrors, []);
    } finally {
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false }, pageSession);
    }
  });

  /** A finger drawn along the view tabs' strip from its right end to its left. */
  const swipeTabs = async (): Promise<void> => {
    const r = await evalIn<{ left: number; right: number; y: number }>(
      `(() => { const r = document.querySelector(".ptabs").getBoundingClientRect(); return { left: r.left, right: r.right, y: r.top + r.height / 2 }; })()`,
    );
    const steps = 8;
    const from = r.right - 10;
    const to = r.left + 10;
    await touch("touchStart", [{ x: from, y: r.y }]);
    for (let i = 1; i <= steps; i++) {
      await touch("touchMove", [{ x: from + ((to - from) * i) / steps, y: r.y }]);
    }
    await touch("touchEnd", []);
  };
  /** Resolves once the view tabs' strip has stopped scrolling. */
  const tabsSettled = async (): Promise<void> => {
    let last = Number.NaN;
    await waitFor(async () => {
      await new Promise((r) => setTimeout(r, 150));
      const now = await within(
        evalIn<number>(`document.querySelector(".ptabs").scrollLeft`),
        2000,
        "the strip's scroll position",
      );
      const still = now === last;
      last = now;
      return still;
    });
  };
  /** Where the view tabs' strip stands: its box, how far it scrolls, its fades, and its open tab and thumb. */
  type Strip = {
    left: number;
    right: number;
    scroll: number;
    max: number;
    fades: string[];
    on: { left: number; right: number; mid: number };
    thumb: { left: number; width: number };
    last: { left: number; right: number };
  };
  const stripNow = `(() => {
    const box = document.querySelector(".ptabs-box");
    const nav = box.querySelector(".ptabs");
    const r = nav.getBoundingClientRect();
    const rect = (el) => { const b = el.getBoundingClientRect(); return { left: b.left, right: b.right, mid: b.left + b.width / 2, width: b.width }; };
    return {
      left: r.left,
      right: r.right,
      scroll: nav.scrollLeft,
      max: nav.scrollWidth - nav.clientWidth,
      fades: [["::before", "left"], ["::after", "right"]]
        .filter(([pseudo]) => getComputedStyle(box, pseudo).content !== "none")
        .map(([, side]) => side),
      on: rect(nav.querySelector(":scope > .on")),
      thumb: rect(nav.querySelector(":scope > .thumb")),
      last: rect([...nav.querySelectorAll(":scope > button")].at(-1)),
    };
  })()`;
  const PHONE_FULL_NAMES = [
    "Overview",
    "Usage",
    "Analysis",
    "Requests & sessions",
    "Accounts & limits",
    "Failures & retries",
    "Model checks",
    "AI assistant",
  ];
  const PHONE_SHORT_KEYS = [
    "Overview@@short view name",
    "Usage@@short view name",
    "Analysis@@short view name",
    "Requests@@short view name",
    "Accounts@@short view name",
    "Failures@@short view name",
    "Checks@@short view name",
    "AI@@short view name",
  ];

  test("on a phone, at 360, 390 and 430px in English and Chinese, every view tab shows its name, the short one when the full names do not fit and its icon only when there is room, in a box at least 44px wide and 40px tall, with the full name as its label and title; Chinese fits without scrolling from 430px; the header's only button is the 40px menu button, which carries the settings dot", async () => {
    assert.ok(cdp);
    clearErrors();
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, pageSession);
    try {
      for (const lang of ["en", "zh"] as const) {
        const tr = (k: string) => (lang === "zh" ? ZH[k] : k.split("@@")[0]);
        const full = PHONE_FULL_NAMES.map(tr);
        const short = PHONE_SHORT_KEYS.map(tr);
        for (const width of [360, 390, 430]) {
          await setViewport(width, 844, true);
          await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=${lang}&theme=light`);
          await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".kpi-card"))`));
          const at = `${lang} ${width}`;
          const tabs = await evalIn<{
            shown: string[];
            named: string[];
            boxes: number[][];
            icons: boolean[];
            short: boolean;
            fullOverflows: boolean;
            iconsOverflow: boolean;
            buttons: Record<string, number[]>;
            dotInside: boolean;
            scrolls: boolean;
          }>(`(() => {
            const nav = document.querySelector(".ptabs");
            const tabs = [...nav.querySelectorAll(":scope > button")];
            const labels = tabs.map((b) => b.querySelector(":scope > span"));
            const shown = labels.map((s) => (s.getClientRects().length ? s.innerText.trim() : ""));
            const short = ${JSON.stringify(short)};
            const usesShort = shown.some((x, i) => x !== ${JSON.stringify(full)}[i]);
            // Whether the strip would scroll with the tabs drawn at \`step\` and named from \`names\`
            const overflowsAs = (step, names) => {
              const was = nav.className;
              const texts = labels.map((s) => s.firstChild.nodeValue);
              nav.className = "ptabs " + step;
              labels.forEach((s, i) => { s.firstChild.nodeValue = names[i]; });
              // Measured as the page measures it (tabsFit in Controls.tsx): the tabs' unrounded widths and the strip's
              // padding and gaps against its width, with half a pixel of slack. The strip's rounded scrollWidth would
              // call a strip over by a pixel one that fits, where the page rightly takes the next step.
              const ns = getComputedStyle(nav);
              const frame = parseFloat(ns.paddingLeft) + parseFloat(ns.paddingRight) + (parseFloat(ns.columnGap) || 0) * (tabs.length - 1);
              const need = frame + tabs.reduce((sum, b) => sum + b.getBoundingClientRect().width, 0);
              const over = need > nav.getBoundingClientRect().width + 0.5;
              nav.className = was;
              labels.forEach((s, i) => { s.firstChild.nodeValue = texts[i]; });
              return over;
            };
            const box = (sel) => { const el = document.querySelector(sel); const r = el.getBoundingClientRect(); return el.getClientRects().length ? [r.width, r.height] : []; };
            const more = document.querySelector(".head-more").getBoundingClientRect();
            const dot = document.querySelector(".head-more .cfg-dot").getBoundingClientRect();
            return {
              shown,
              named: tabs.map((b) => b.getAttribute("aria-label") + "|" + b.title),
              boxes: tabs.map((b) => { const r = b.getBoundingClientRect(); return [r.width, r.height]; }),
              icons: tabs.map((b) => b.querySelector("svg").getClientRects().length > 0),
              short: usesShort,
              fullOverflows: overflowsAs("plain", ${JSON.stringify(full)}),
              iconsOverflow: overflowsAs(usesShort ? "short" : "", usesShort ? short : ${JSON.stringify(full)}),
              buttons: {
                more: box(".head-more"),
                settings: box("[data-open-settings]"),
                back: box('.head-steps [aria-label="${tr("Back")}"]'),
                refresh: box('.head-actions [aria-label="${tr("Refresh")}"]'),
                copy: box(".head-actions [data-export]"),
              },
              dotInside: dot.width > 0 && dot.left >= more.left && dot.right <= more.right && dot.top >= more.top && dot.bottom <= more.bottom,
              scrolls: nav.scrollWidth > nav.clientWidth + 1,
            };
          })()`);
          assert.ok(
            tabs.shown.every((x, i) => x === full[i] || x === short[i]),
            `${at}: every tab shows its name: ${tabs.shown}`,
          );
          assert.deepEqual(
            tabs.named,
            full.map((x) => `${x}|${x}`),
            `${at}: label and title`,
          );
          for (const [i, [w, h]] of tabs.boxes.entries()) {
            assert.ok(w >= 44 && h >= 40, `${at}: ${full[i]} is ${w}x${h}px`);
          }
          if (tabs.short) assert.ok(tabs.fullOverflows, `${at}: short names although the full names fit`);
          if (!tabs.icons.some(Boolean)) assert.ok(tabs.iconsOverflow, `${at}: no icons although they fit`);
          assert.ok(
            tabs.icons.every((x) => x === tabs.icons[0]),
            `${at}: icons ${tabs.icons}`,
          );
          assert.deepEqual(
            tabs.buttons,
            { more: [40, 40], settings: [], back: [], refresh: [], copy: [] },
            `${at}: the header's buttons`,
          );
          assert.ok(tabs.dotInside, `${at}: the menu button carries the settings dot`);
          if (lang === "zh" && width >= 430) assert.equal(tabs.scrolls, false, `${at}: the tabs scroll`);
        }
      }
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false }, pageSession);
    }
  });

  test("on a phone the view tabs that do not fit are reached by swiping the strip, which fades the side with more tabs and keeps the thumb under the open tab; the open tab comes to the strip's middle on load and when the view changes, and a tap or a long press selects no text", async () => {
    assert.ok(cdp);
    clearErrors();
    await setViewport(360, 844, true);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, pageSession);
    try {
      // Chinese names fit a phone's strip; English ones are wider than what the header leaves the strip at 360px.
      for (const lang of ["en"]) {
        const at = (what: string, s: Strip) => `${lang} ${what}: ${JSON.stringify(s)}`;
        await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=${lang}&theme=light`);
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".kpi-card"))`));
        let s = await evalIn<Strip>(stripNow);
        assert.ok(s.max > 0 && s.scroll === 0 && s.last.right > s.right, at("loaded", s));
        assert.deepEqual(s.fades, ["right"], at("loaded", s));
        assert.equal(
          await evalIn<number>(
            `(() => { const n = document.querySelector(".ptabs"); return n.offsetHeight - n.clientHeight; })()`,
          ),
          0,
          "the strip shows a scroll bar",
        );

        for (let i = 0; i < 4 && s.scroll < s.max - 1; i++) {
          await swipeTabs();
          await tabsSettled();
          s = await evalIn<Strip>(stripNow);
        }
        assert.ok(s.scroll >= s.max - 1, at("swiped to the end", s));
        assert.ok(s.last.left >= s.left - 0.5 && s.last.right <= s.right + 0.5, at("swiped to the end", s));
        assert.deepEqual(s.fades, ["left"], at("swiped to the end", s));
        assert.ok(s.on.left < s.left, at("the open tab moved with the strip", s));
        assert.ok(
          Math.abs(s.thumb.left - s.on.left) < 1 && Math.abs(s.thumb.width - (s.on.right - s.on.left)) < 1,
          at("thumb", s),
        );

        await evalIn(`document.querySelector(".ptabs").scrollTo({ left: 0 })`);
        await tabsSettled();
        // The last view, opened by its shortcut while its tab is out of view
        await evalIn(
          `document.dispatchEvent(new KeyboardEvent("keydown", { key: String(document.querySelectorAll(".ptabs button").length), bubbles: true }))`,
        );
        await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("ai-input"))`));
        await tabsSettled();
        s = await evalIn<Strip>(stripNow);
        assert.ok(s.on.left >= s.left - 0.5 && s.on.right <= s.right + 0.5, at("the AI view opened", s));
        assert.ok(Math.abs(s.thumb.left - s.on.left) < 1, at("the AI view opened", s));

        // A view in the middle, loaded: its tab is centred unless the strip cannot scroll that far
        await goto(`http://127.0.0.1:${pluginPort}/?view=requests&period=7d&lang=${lang}&theme=light`);
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ptabs > .on"))`));
        await tabsSettled();
        s = await evalIn<Strip>(stripNow);
        const want = Math.min(s.max, Math.max(0, s.scroll + s.on.mid - (s.left + s.right) / 2));
        assert.ok(Math.abs(s.scroll - want) <= 1, at("requests loaded", s));
        if (want > 0 && want < s.max) assert.deepEqual(s.fades, ["left", "right"], at("requests loaded", s));

        await evalIn(`getSelection().removeAllRanges()`);
        await tapOn("#tab-analysis", 900);
        await tapOn("#tab-usage");
        await waitFor(() => evalIn<boolean>(`new URLSearchParams(location.search).get("view") === "usage"`));
        assert.equal(await evalIn<string>(`getSelection().toString()`), "", `${lang}: a tap selected text`);
      }
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false }, pageSession);
    }
  });

  test("on a phone Back, Forward, Refresh, Copy CSV, the report card and Settings, with its dot, are in the header's menu, which opens on a tap with its first item that can act focused, does its actions, gives way to another pop-up, and closes on Escape or a tap outside, giving the focus back to its button", async () => {
    assert.ok(cdp);
    clearErrors();
    await setViewport(390, 844, true);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, pageSession);
    const menu = `(() => {
      const m = document.querySelector(".page-menu");
      return m && {
        role: m.getAttribute("role"),
        items: [...m.querySelectorAll('[role="menuitem"]')].map((b) => b.textContent + (b.disabled ? " (off)" : "")),
        rows: [...new Set([...m.querySelectorAll("button")].map((b) => b.getBoundingClientRect().height >= 40))],
        focused: m.contains(document.activeElement) ? document.activeElement.textContent : "",
        onScreen: m.getBoundingClientRect().left >= 0 && m.getBoundingClientRect().right <= document.documentElement.clientWidth,
      };
    })()`;
    const focusOnButton = `document.activeElement === document.querySelector(".head-more") && document.querySelector(".head-more").getAttribute("aria-expanded") === "false"`;
    const openMenu = async () => {
      await tapOn(".head-more");
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".page-menu"))`));
    };
    const pick = async (name: string) => {
      const at = await evalIn<{ x: number; y: number }>(`(() => {
        const b = [...document.querySelectorAll(".page-menu button")].find((x) => x.textContent === ${JSON.stringify(name)});
        const r = b.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`);
      await tap(at.x, at.y);
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".page-menu")`));
    };
    try {
      await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=light`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".kpi-card"))`));
      await openMenu();
      assert.deepEqual(await evalIn(menu), {
        role: "menu",
        items: ["Back (off)", "Forward (off)", "Refresh", "Copy CSV", "Your report card", "Settings"],
        rows: [true],
        focused: "Refresh",
        onScreen: true,
      });
      assert.equal(await evalIn<string>(`document.querySelector(".head-more").getAttribute("aria-expanded")`), "true");

      for (const [type, extra] of [
        ["rawKeyDown", { windowsVirtualKeyCode: 27 }],
        ["keyUp", {}],
      ] as const) {
        await cdp.send("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", ...extra }, pageSession);
      }
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".page-menu")`));
      await waitFor(() => evalIn<boolean>(focusOnButton)).catch(() => assert.fail("Escape: the focus is not back"));

      await openMenu();
      // A tap on the page's margin, where nothing takes the focus
      await tap(4, 600);
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".page-menu")`));
      await waitFor(() => evalIn<boolean>(focusOnButton)).catch(() =>
        assert.fail("a tap outside: the focus is not back"),
      );

      await openMenu();
      await evalIn(
        `[...document.querySelectorAll("button[aria-haspopup]")].find((b) => b.textContent.trim() === "Model").click()`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".pop ul.opts li"))`));
      assert.equal(await evalIn<boolean>(`Boolean(document.querySelector(".page-menu"))`), false, "two pop-ups");
      await evalIn(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".pop")`));

      // Copy CSV is picked once Refresh's answer is shown (a later test opens the menu before it lands). The page shows
      // it in the microtasks after reading its body; the timer counts it after them.
      await evalIn(`(() => {
        window.__synced = 0;
        const fetch = window.fetch;
        window.fetch = (url, init) => {
          if (new URL(String(url), location.href).searchParams.get("sync") !== "1") return fetch(url, init);
          return fetch(url, init).then((res) => {
            const json = res.json.bind(res);
            res.json = () => json().then((body) => {
              setTimeout(() => window.__synced++);
              return body;
            });
            return res;
          });
        };
        window.__copied = null;
        document.execCommand = (cmd) => {
          if (cmd === "copy") window.__copied = [...document.querySelectorAll("textarea")].at(-1).value;
          return true;
        };
      })()`);
      await openMenu();
      await pick("Refresh");
      await waitFor(() => evalIn<boolean>(`window.__synced > 0`)).catch(() => assert.fail("Refresh showed nothing"));
      await openMenu();
      await pick("Copy CSV");
      await waitFor(() =>
        evalIn<boolean>(`typeof window.__copied === "string" && window.__copied.includes(",")`),
      ).catch(() => assert.fail("Copy CSV copied nothing"));

      await tapOn("#tab-analysis");
      await waitFor(() => evalIn<boolean>(`new URLSearchParams(location.search).get("view") === "analysis"`));
      await waitFor(() => evalIn<boolean>(`!document.querySelector("[aria-busy]")`));
      await openMenu();
      assert.deepEqual((await evalIn<{ items: string[] }>(menu)).items, [
        "Back",
        "Forward (off)",
        "Refresh",
        "Copy CSV",
        "Your report card",
        "Settings",
      ]);
      await pick("Back");
      await waitFor(() => evalIn<boolean>(`new URLSearchParams(location.search).get("view") === "usage"`));
      await openMenu();
      await pick("Forward");
      await waitFor(() => evalIn<boolean>(`new URLSearchParams(location.search).get("view") === "analysis"`));

      // The AI view has nothing to refresh or copy; its menu keeps Back, Forward, the report card and Settings
      await swipeTabs();
      await tabsSettled();
      await tapOn("#tab-ai");
      await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("ai-input"))`));
      await openMenu();
      assert.deepEqual((await evalIn<{ items: string[] }>(menu)).items, [
        "Back",
        "Forward (off)",
        "Your report card",
        "Settings",
      ]);
      await evalIn(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".page-menu")`));

      // Opened afresh, the AI view has no step either way; the report card is the menu's first item that acts. Without an admin
      // key, the menu's button and its Settings item carry the settings dot. The dialog it opens gives the focus back
      // to the menu's button.
      await goto(`http://127.0.0.1:${pluginPort}/?view=ai&lang=en&theme=light`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("ai-input"))`));
      const dots = `[".head-more .cfg-dot", ".page-menu .cfg-dot"].map((sel) => document.querySelector(sel)?.getClientRects().length > 0)`;
      const noAdmin = await evalIn<boolean>(`Boolean(document.querySelector(".head-more .cfg-dot"))`);
      assert.equal(noAdmin, !magpieStub?.hasAdmin);
      assert.deepEqual(
        await evalIn(
          `(() => { const b = document.querySelector(".head-more"); const r = b.getBoundingClientRect(); return [b.disabled, b.title, r.width, r.height]; })()`,
        ),
        [false, "More actions", 40, 40],
      );
      await openMenu();
      const ai = await evalIn<{ items: string[]; focused: string }>(menu);
      assert.deepEqual(
        [ai.items, ai.focused],
        [["Back (off)", "Forward (off)", "Your report card", "Settings"], "Your report card"],
      );
      assert.deepEqual(await evalIn(dots), [noAdmin, noAdmin]);
      await pick("Settings");
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".cfg-modal"))`));
      await evalIn(`document.querySelector(".cfg-close").click()`);
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".cfg-modal")`));
      await waitFor(() => evalIn<boolean>(`document.activeElement === document.querySelector(".head-more")`)).catch(
        () => assert.fail("the focus is not back on the menu's button"),
      );
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false }, pageSession);
    }
  });

  test("at 1280px the header is drawn as before, in English and Chinese: every tab with its icon and full name at magpie's header sizes, Back, Forward and the actions as 26px icons, the report card's with its name where the full names leave it room, and no menu button; at 740px in English the tabs take their short names, the full ones as labels, and a switch that does not fit even then scrolls with its labels and a fade, never dropping to icons", async () => {
    clearErrors();
    const header = `(() => {
      const nav = document.querySelector(".ptabs");
      const tabs = [...nav.querySelectorAll(":scope > button")];
      const shown = (el) => el.getClientRects().length > 0;
      return {
        step: nav.className,
        box: document.querySelector(".ptabs-box").className,
        scrolls: nav.scrollWidth > nav.clientWidth,
        bar: nav.offsetHeight - nav.clientHeight,
        head: document.querySelector(".page-head").clientHeight,
        tabs: tabs.map((b) => {
          const s = getComputedStyle(b);
          const label = b.querySelector(":scope > span");
          const parts = s.paddingLeft + " " + s.columnGap + " " + s.fontSize + " " + b.getBoundingClientRect().height;
          return (shown(b.querySelector("svg")) ? "icon " : "") + (shown(label) ? label.textContent : "") + " | " + parts;
        }),
        buttons: [...document.querySelectorAll(".page-head button:not([role=tab])")].filter(shown).map((b) => {
          const r = b.getBoundingClientRect();
          return b.getAttribute("aria-label") + " " + r.width + "x" + r.height;
        }),
      };
    })()`;
    type Header = {
      step: string;
      box: string;
      scrolls: boolean;
      bar: number;
      head: number;
      tabs: string[];
      buttons: string[];
    };
    for (const lang of ["en", "zh"] as const) {
      const tr = (k: string) => (lang === "zh" ? ZH[k] : k);
      await setViewport(1280, 800, false);
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=${lang}&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".kpi-card"))`));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".head-card"))`));
      const { buttons, ...drawn } = await evalIn<Header>(header);
      assert.deepEqual(drawn, {
        step: "ptabs",
        box: "ptabs-box",
        scrolls: false,
        bar: 0,
        head: 44,
        tabs: PHONE_FULL_NAMES.map((x) => `icon ${tr(x)} | 12px 5px 12.5px 24`),
      });
      const [cardButton] = buttons.splice(2, 1);
      assert.ok(cardButton.startsWith(`${tr("Your report card")} `) && cardButton.endsWith("x26"), cardButton);
      const card = await evalIn<{ name: string; room: boolean }>(`(() => {
        const [head, nav] = [document.querySelector(".page-head"), document.querySelector(".ptabs")];
        const name = document.querySelector(".head-card").innerText;
        const snug = head.classList.contains("snug");
        head.classList.remove("snug");
        const room = nav.scrollWidth <= nav.clientWidth;
        head.classList.toggle("snug", snug);
        return { name, room };
      })()`);
      assert.equal(card.name, card.room ? tr("Report card") : "");
      assert.deepEqual(
        buttons,
        ["Back", "Forward", "Refresh", "Copy CSV", "Settings"].map((x) => `${tr(x)} 26x26`),
      );
    }

    await setViewport(740, 800, false);
    await goto(`http://127.0.0.1:${pluginPort}/?view=ai&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("ai-input"))`));
    await tabsSettled();
    const short = PHONE_SHORT_KEYS.map((k) => k.split("@@")[0]);
    const named = `[...document.querySelectorAll(".ptabs > button")].map((b) => b.getAttribute("aria-label"))`;
    const narrow = await evalIn<Header>(header);
    assert.ok(/^ptabs (cramped short|packed short( plain)?)$/.test(narrow.step), JSON.stringify(narrow));
    assert.equal(narrow.scrolls, false, JSON.stringify(narrow));
    const pad = narrow.step.includes("cramped") ? "8px 5px 12.5px" : "3px 5px 11.5px";
    const icon = narrow.step.endsWith("plain") ? "" : "icon ";
    assert.deepEqual(
      narrow.tabs,
      short.map((x) => `${icon}${x} | ${pad} 24`),
    );
    assert.deepEqual(await evalIn(named), PHONE_FULL_NAMES);

    // Tabs wider than even the short names at the tightest step leave the switch scrolling
    await evalIn(
      `document.head.insertAdjacentHTML("beforeend", "<style id=wide-tabs>.ptabs button > span { letter-spacing: 6px }</style>")`,
    );
    await waitFor(() => evalIn<boolean>(`document.querySelector(".ptabs").className === "ptabs packed short plain"`));
    await tabsSettled();
    const wide = await evalIn<Header>(header);
    const s = await evalIn<Strip>(stripNow);
    assert.ok(wide.scrolls, JSON.stringify(wide));
    assert.equal(wide.bar, 0, "the strip shows a scroll bar");
    assert.deepEqual(
      wide.tabs,
      short.map((x) => `${x} | 3px 5px 11.5px 24`),
    );
    assert.ok(s.on.left >= s.left - 0.5 && s.on.right <= s.right + 0.5, JSON.stringify(s));
    assert.ok(s.fades.length > 0, JSON.stringify(s));
    await evalIn(`document.getElementById("wide-tabs").remove()`);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("when magpie's font changes, the view switch is measured again on a phone and above, taking the loosest step that fits, and the thumb keeps to the open tab's new size", async () => {
    clearErrors();
    const full = PHONE_FULL_NAMES;
    const short = PHONE_SHORT_KEYS.map((k) => k.split("@@")[0]);
    // The step the switch is drawn at and the first of its steps at which it fits, each measured with the step's
    // classes and names; the open tab's box and the thumb's.
    const fit = (phone: boolean) => `(() => {
      const nav = document.querySelector(".ptabs");
      const labels = [...nav.querySelectorAll(":scope > button > span")];
      const steps = ${JSON.stringify(["", "plain", "short", "short plain"])};
      const desk = ${JSON.stringify(DESK_TAB_STEPS)};
      const list = ${phone} ? steps : desk;
      const was = nav.className;
      const texts = labels.map((s) => s.firstChild.nodeValue);
      const fits = list.map((step) => {
        nav.className = step ? "ptabs " + step : "ptabs";
        const names = step.split(" ").includes("short") ? ${JSON.stringify(short)} : ${JSON.stringify(full)};
        labels.forEach((s, i) => { s.firstChild.nodeValue = names[i]; });
        return nav.scrollWidth <= nav.clientWidth + 1;
      });
      nav.className = was;
      labels.forEach((s, i) => { s.firstChild.nodeValue = texts[i]; });
      const loosest = fits.indexOf(true);
      const box = (el) => { const r = el.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.width)]; };
      return {
        step: list.indexOf(was.replace(/^ptabs ?/, "")),
        want: loosest < 0 ? list.length - 1 : loosest,
        on: box(nav.querySelector(":scope > .on")),
        thumb: box(nav.querySelector(":scope > .thumb")),
        font: getComputedStyle(nav.querySelector(":scope > button")).fontFamily,
      };
    })()`;
    type Fit = { step: number; want: number; on: number[]; thumb: number[]; font: string };
    for (const [width, phone, view] of [
      [430, true, "analysis"],
      [660, true, "usage"],
      [1000, false, "usage"],
    ] as const) {
      await setViewport(width, 844, phone);
      await goto(`http://127.0.0.1:${pluginPort}/?view=${view}&period=7d&lang=en&theme=light`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ptabs > .on"))`));
      const before = await evalIn<Fit>(fit(phone));
      await evalIn(
        `window.postMessage({ magpie: 1, event: "theme", data: { dark: false, tokens: { font: "Courier New, monospace" } } }, "*")`,
      );
      await waitFor(() => evalIn<boolean>(`${fit(phone)}.font.includes("Courier")`));
      let after: Fit | null = null;
      await waitFor(async () => {
        after = await evalIn<Fit>(fit(phone));
        return after.step === after.want && after.on.join() === after.thumb.join();
      }, 2000).catch(() => assert.fail(`${width}px: before ${JSON.stringify(before)}, after ${JSON.stringify(after)}`));
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("on a phone in navigation mode, the table copied by a page load opens under the header's menu button, not over the header", async () => {
    // Not a mobile viewport: it would lay the host's page, which names no viewport, out 980px wide, frame and all.
    await setViewport(390, 844, false);
    clearErrors();
    harness.blockCrossOriginFetch = true;
    try {
      await goto(`http://127.0.0.1:${proxyPort}/host?view=usage`);
      const usage = await waitFor(() => frameWhere(tabOn("Usage")), 8000);
      const records = "?view=requests&mode=records&period=7d&lang=en&theme=light";
      await evalIn(`window.__BEFORE_EXPORT = 1; location.search = ${JSON.stringify(records)}`, usage);
      const log = await waitFor(
        () =>
          frameWhere(
            `window.__BEFORE_EXPORT === undefined && location.search.includes("mode=records") && document.querySelector(".head-more")`,
          ),
        8000,
      );
      await evalIn(`window.__BEFORE_EXPORT = 1; document.querySelector(".head-more").click()`, log);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".page-menu"))`, log));
      await evalIn(
        `[...document.querySelectorAll(".page-menu button")].find((b) => b.textContent === "Copy CSV").click()`,
        log,
      );
      const copied = await waitFor(
        () => frameWhere(`window.__BEFORE_EXPORT === undefined && document.querySelector(".pop textarea.export")`),
        8000,
      );
      const where = await evalIn<{ pop: number[]; header: number; more: number[]; width: number }>(
        `(() => {
          const p = document.querySelector(".pop").getBoundingClientRect();
          const m = document.querySelector(".head-more").getBoundingClientRect();
          return {
            pop: [p.left, p.right, p.top],
            header: document.querySelector("header.bar").getBoundingClientRect().bottom,
            more: [m.left, m.right, m.bottom],
            width: document.documentElement.clientWidth,
          };
        })()`,
        copied,
      );
      const at = JSON.stringify(where);
      assert.ok(where.pop[2] >= where.more[2] && where.pop[2] >= where.header - 1, `the copy covers the header: ${at}`);
      assert.ok(where.pop[0] >= 0 && where.pop[1] <= where.width, `the copy runs off the screen: ${at}`);
      assert.deepEqual(pageErrors, []);
    } finally {
      harness.blockCrossOriginFetch = false;
    }
  });

  test("eight view tabs: full names at 1316 and 1140px in both languages and at 820px in Chinese, short names at 820 and 721px in English with the full name as each label, none scrolling", async () => {
    clearErrors();
    const full = (lang: string) => PHONE_FULL_NAMES.map((x) => say(lang, x));
    const short = (lang: string) => PHONE_SHORT_KEYS.map((k) => (lang === "zh" ? ZH[k] : k.split("@@")[0]));
    for (const [width, lang, shortNames] of [
      [1316, "en", false],
      [1316, "zh", false],
      [1140, "en", false],
      [1140, "zh", false],
      [820, "zh", false],
      [820, "en", true],
      [721, "en", true],
    ] as const) {
      await setViewport(width, 800, false);
      await goto(hubUrl(`lang=${lang}&theme=light`));
      await waitFor(() => evalIn<boolean>(hubShown));
      await tabsSettled();
      const tabs = await evalIn<{ shown: string[]; labels: string[]; scrolls: boolean }>(`(() => {
        const nav = document.querySelector(".ptabs");
        const buttons = [...nav.querySelectorAll(":scope > button")];
        return {
          shown: buttons.map((b) => b.querySelector(":scope > span").innerText.trim()),
          labels: buttons.map((b) => b.getAttribute("aria-label") || b.textContent),
          scrolls: nav.scrollWidth > nav.clientWidth + 1,
        };
      })()`);
      const at = `${width} ${lang}`;
      assert.deepEqual(tabs.shown, shortNames ? short(lang) : full(lang), at);
      assert.deepEqual(tabs.labels, full(lang), at);
      assert.equal(tabs.scrolls, false, at);
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("on a phone the header's menu opened while a refresh loads stays open as its answer lands, and its item then does its action; a filter's picker, which shows the old data, closes", async () => {
    assert.ok(cdp);
    clearErrors();
    await setViewport(390, 844, true);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, pageSession);
    try {
      await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=light`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".kpi-card"))`));
      // A refresh's answer is held until the test lets it go, and counted once the page has shown it.
      await evalIn(`(() => {
        window.__shown = 0;
        window.__held = [];
        window.__log = [];
        const fetch = window.fetch;
        window.fetch = (url, init) => {
          if (new URL(String(url), location.href).searchParams.get("sync") !== "1") return fetch(url, init);
          window.__log.push("held");
          return new Promise((go) => window.__held.push(go)).then(() => fetch(url, init)).then((res) => {
            window.__log.push("answered " + res.status);
            if (!res.ok) res.clone().text().then((x) => window.__log.push(x.slice(0, 300)));
            const json = res.json.bind(res);
            res.json = () => json().then((body) => {
              window.__log.push("read");
              setTimeout(() => window.__shown++);
              return body;
            });
            return res;
          }, (e) => {
            window.__log.push("failed " + e.name + " " + Boolean(init?.signal?.aborted));
            throw e;
          });
        };
        window.__copied = null;
        document.execCommand = (cmd) => {
          if (cmd === "copy") window.__copied = [...document.querySelectorAll("textarea")].at(-1).value;
          return true;
        };
      })()`);
      const openMenu = async () => {
        await tapOn(".head-more");
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".page-menu"))`));
      };
      const pick = async (name: string) => {
        const at = await evalIn<{ x: number; y: number }>(`(() => {
          const b = [...document.querySelectorAll(".page-menu button")].find((x) => x.textContent === ${JSON.stringify(name)});
          const r = b.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        })()`);
        await tap(at.x, at.y);
      };
      for (let round = 1; round <= 2; round++) {
        await openMenu();
        await pick("Refresh");
        await waitFor(() => evalIn<boolean>(`window.__held.length === 1 && !document.querySelector(".page-menu")`));
        await openMenu();
        await evalIn(`window.__held.shift()()`);
        await waitFor(() => evalIn<boolean>(`window.__shown === ${round}`)).catch(async () =>
          assert.fail(
            `the answer was not shown: ${await evalIn<string>("JSON.stringify([window.__log, window.__shown])")}`,
          ),
        );
        await new Promise((r) => setTimeout(r, 150));
        assert.deepEqual(
          await evalIn(
            `[Boolean(document.querySelector(".page-menu")), document.querySelector(".head-more").getAttribute("aria-expanded"), document.querySelector(".page-menu")?.contains(document.activeElement)]`,
          ),
          [true, "true", true],
          `round ${round}: the menu over the answer`,
        );
        if (round === 1) {
          await pick("Copy CSV");
          await waitFor(() =>
            evalIn<boolean>(`typeof window.__copied === "string" && window.__copied.includes(",")`),
          ).catch(() => assert.fail("Copy CSV copied nothing"));
        } else {
          await tap(4, 600);
          await waitFor(() => evalIn<boolean>(`!document.querySelector(".page-menu")`));
        }
      }

      // A filter's picker lists the data it was opened over, and closes when a refresh's answer replaces it
      await openMenu();
      await pick("Refresh");
      await waitFor(() => evalIn<boolean>(`window.__held.length === 1`));
      await evalIn(
        `[...document.querySelectorAll("button[aria-haspopup]")].find((b) => b.textContent.trim() === "Model").click()`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".pop ul.opts li"))`));
      await evalIn(`window.__held.shift()()`);
      await waitFor(() => evalIn<boolean>(`window.__shown === 3`));
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".pop")`)).catch(() =>
        assert.fail("the picker stayed open"),
      );
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false }, pageSession);
    }
  });

  test("on touch every control on every view is a target of at least 24px each way, and the page is laid out and drawn as with a mouse", async () => {
    assert.ok(ledger && cdp);
    clearErrors();
    const now = Date.now();
    ledger.merge(prefixedRows(now));
    // Each shown control under 24px either way, and where the page's parts are, to compare with a mouse
    const small = `[...document.querySelectorAll("a[href], button, [role=button], [tabindex='0'], input, select, summary")]
      .filter((e) => e.getClientRects().length && !e.closest("[inert], [aria-hidden=true]") && getComputedStyle(e).visibility !== "hidden")
      .map((e) => ({ e, r: e.getBoundingClientRect() }))
      .filter(({ r }) => r.width > 0 && (r.height < 23.5 || r.width < 23.5))
      .map(({ e, r }) => e.tagName + "." + String(e.className).split(" ")[0] + " '" + (e.textContent || e.getAttribute("aria-label") || "").trim().slice(0, 20) + "' " + Math.round(r.width) + "x" + Math.round(r.height))`;
    const layout = `[...document.querySelectorAll(".view-stage .kpi-card, .view-stage .subscription-card, .view-stage .section, .view-stage tr")]
      .filter((e) => e.getClientRects().length).slice(0, 60).map((e) => { const r = e.getBoundingClientRect(); return Math.round(r.top) + ":" + Math.round(r.height); }).join(" ")`;
    const views = [
      "view=usage",
      "view=analysis",
      "view=requests&mode=sessions",
      "view=requests&mode=records",
      "view=requests&mode=live",
      "view=accounts",
    ];
    try {
      await withAccounts(async () => {
        await setViewport(390, 844, true);
        for (const lang of ["en", "zh"]) {
          for (const q of [...views, "view=ai"]) {
            const url = `http://127.0.0.1:${pluginPort}/?${q}&period=7d&lang=${lang}&theme=light&tk=${encodeURIComponent(LIGHT_TK)}`;
            const ready = () =>
              waitFor(() =>
                evalIn<boolean>(
                  `Boolean(document.querySelector(".view-stage")) && !document.querySelector("[aria-busy=true]") && Boolean(document.querySelector(".view-stage table, .view-stage .acct-row, #ai-input"))`,
                ),
              );
            await goto(url);
            await ready();
            const mouse = await evalIn<string>(layout);
            await fingers(true);
            try {
              await goto(url);
              await ready();
              assert.deepEqual(await evalIn<string[]>(small), [], `${lang} ${q}`);
              assert.equal(await evalIn<string>(layout), mouse, `${lang} ${q}: laid out as with a mouse`);
            } finally {
              await fingers(false);
            }
          }
        }
        // With a mouse the controls keep their size: Usage's links and sort headers
        await setViewport(1316, 900, false);
        await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=light`);
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#key-tbody tr"))`));
        // the requests tile's Rejected link is in its popover
        await evalIn(`document.querySelectorAll(".kpi-open")[1].click()`);
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".kpi-pop .inline-link"))`));
        const sizes = await evalIn<number[]>(
          `[".kpi-pop .inline-link", ".kpi-head .kpi-link", ".view-stage thead .th-sort"].map((s) => Math.round(document.querySelector(s).getBoundingClientRect().height))`,
        );
        assert.ok(
          sizes.every((h) => h < 20),
          `with a mouse: ${sizes}`,
        );
      });
      assert.deepEqual(pageErrors, []);
    } finally {
      dropPrefixed(now);
    }
  });
}
