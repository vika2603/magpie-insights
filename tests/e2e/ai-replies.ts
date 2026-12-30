import assert from "node:assert/strict";
import { test } from "node:test";
import { withLang } from "../../src/server/lang.ts";
import type { Ledger } from "../../src/server/ledger.ts";
import type { Magpie, RawRequestRow } from "../../src/server/magpie.ts";
import { panelFigures, parsePageQuery } from "../../src/server/tools/index.ts";
import { fmtMetric, fmtMoney } from "../../src/shared/format.ts";
import { ZH } from "../../src/shared/i18n-zh.ts";
import {
  DARK_TK,
  E2E_DASHBOARD,
  E2E_LEDGER_DASHBOARD,
  E2E_SPANS_DASHBOARD,
  LIGHT_TK,
  makeMockRows,
} from "./fixtures.ts";
import {
  cdp,
  clearErrors,
  consoleErrors,
  dashSettled,
  evalIn,
  goto,
  ledger,
  magpieStub,
  pageErrors,
  pageSession,
  pluginPort,
  routeIn,
  setViewport,
  waitFor,
} from "./harness.ts";
import { darkTheme, saveThreads, shot } from "./helpers.ts";

export function registerAiRepliesTests(): void {
  test("an AI dashboard lays its panels on 12, 6 or 1 columns by its own width, in the AI page and the dock: each panel a card inside the reply, the key figures across their row, nothing wider than its place", async () => {
    const theme = `lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`;
    await setViewport(1280, 900, false);
    clearErrors();
    await goto(`http://127.0.0.1:${pluginPort}/?view=ai&${theme}`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("ai-input"))`));
    const newChat = await evalIn<boolean>(`(() => {
      const btn = [...document.querySelectorAll(".ai-subbar button")].find((b) => b.textContent.includes("New chat"));
      btn?.click();
      return Boolean(btn);
    })()`);
    if (newChat) await waitFor(() => evalIn<boolean>(`!document.querySelector(".ai-stream .ai-msg-bot")`));
    await evalIn(`(() => {
      const box = document.getElementById("ai-input");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, "draw a dashboard of today");
      box.dispatchEvent(new Event("input", { bubbles: true }));
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    })()`);
    await waitFor(
      () =>
        evalIn<boolean>(
          `Boolean(document.querySelector(".ai-stream .ai-dash") && document.querySelector(".ai-stream").textContent.includes("The dashboard shows the day.") && !document.querySelector("[data-ai-stop]"))`,
        ),
      8000,
    );
    const thread = await waitFor(() => evalIn<string>(`new URLSearchParams(location.search).get("thread") || ""`));

    interface Layout {
      width: number;
      cols: number;
      gridWidth: number;
      panels: { title: string; left: number; right: number; top: number; width: number; over: string[] }[];
      outside: string[];
      pageOver: number;
      boxOver: number;
    }
    /** The dashboard as laid out in `scope`: its grid's columns, its panels' boxes, and what is wider than its place. */
    const layout = (scope: string) =>
      evalIn<Layout>(`(() => {
        const dash = document.querySelector(${JSON.stringify(`${scope} .ai-dash`)});
        const grid = dash.querySelector(".ai-dash-grid");
        const scroller = dash.closest(".ai-main, .coai-body");
        const reply = dash.parentElement.getBoundingClientRect();
        const view = scroller.getBoundingClientRect();
        const panels = [...grid.children].map((p) => {
          const r = p.getBoundingClientRect();
          return {
            title: p.querySelector(".subscription-head b").textContent,
            left: r.left,
            right: r.right,
            top: r.top,
            width: r.width,
            // what makes the panel wider than its box, if anything does
            over:
              p.scrollWidth > p.clientWidth
                ? [...p.querySelectorAll("*")]
                    .filter((e) => e.getBoundingClientRect().right > r.right + 0.5)
                    .map((e) => e.getAttribute("class") || e.tagName)
                : [],
          };
        });
        const root = document.documentElement;
        return {
          width: dash.clientWidth,
          cols: Number(grid.dataset.cols),
          gridWidth: grid.getBoundingClientRect().width,
          panels,
          outside: panels
            .filter((p) => p.left < Math.max(reply.left, view.left) - 0.5 || p.right > Math.min(reply.right, view.left + scroller.clientWidth) + 0.5)
            .map((p) => p.title),
          pageOver: root.scrollWidth - root.clientWidth,
          boxOver: scroller.scrollWidth - scroller.clientWidth,
        };
      })()`);
    const check = async (where: string, scope: string, cols?: number): Promise<Layout> => {
      await dashSettled(scope);
      // The trend measures its box once the layout settles.
      await new Promise((r) => setTimeout(r, 200));
      const l = await layout(scope);
      let expected = 12;
      if (l.width < 520) expected = 1;
      else if (l.width < 800) expected = 6;
      assert.equal(l.cols, expected, `${where}: columns for a dashboard ${l.width}px wide`);
      if (cols) assert.equal(l.cols, cols, `${where}: a dashboard ${l.width}px wide`);
      assert.equal(l.panels.length, E2E_DASHBOARD.panels.length, where);
      assert.deepEqual(l.outside, [], `${where}: panels outside the reply`);
      assert.deepEqual(
        l.panels.filter((p) => p.over.length).map((p) => `${p.title}: ${p.over.join(", ")}`),
        [],
        `${where}: panels with content wider than themselves`,
      );
      assert.equal(l.pageOver, 0, `${where}: the page scrolls sideways`);
      assert.equal(l.boxOver, 0, `${where}: the conversation scrolls sideways`);
      assert.ok(Math.abs(l.panels[0].width - l.gridWidth) < 1, `${where}: the key figures take their whole row`);
      return l;
    };

    // After a reload the thread comes back from the service with its dashboard.
    await goto(`http://127.0.0.1:${pluginPort}/?view=ai&thread=${thread}&${theme}`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-stream .ai-dash"))`));
    const wide = await check("AI page at 1280px", ".ai-stream", 12);
    const [, bar, trend, donut, progress, failures] = wide.panels;
    assert.ok(
      Math.abs(bar.width - wide.gridWidth) < 1,
      "the ranking widens to its row's end, as the trend after it fits no more",
    );
    assert.equal(donut.top, trend.top);
    assert.equal(failures.top, progress.top);
    assert.ok(failures.width > 2.9 * progress.width, "a ranking takes three of the four columns");

    await setViewport(820, 900, false);
    const middle = await check("AI page at 820px", ".ai-stream", 6);
    assert.equal(middle.panels[3].top, middle.panels[4].top, "the two narrow panels share a row");
    assert.ok(Math.abs(middle.panels[1].width - middle.gridWidth) < 1, "a wide panel takes both columns");

    await setViewport(390, 844, true);
    await check("AI page at 390px", ".ai-stream", 1);

    await setViewport(1280, 900, false);
    await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&coai=1&thread=${thread}&${theme}`);
    await waitFor(() =>
      evalIn<boolean>(
        `Boolean(document.querySelector(".coai-body .ai-dash")) && document.getElementById("coai-win").getAnimations().length === 0`,
      ),
    );
    await check("dock", ".coai-body");
    const cut = await evalIn<{ title: string; text: string; cut: boolean; ellipsis: string }>(`(() => {
      const k = document.querySelector(".coai-body .ai-dash-panel .ai-vis-bar-top .k");
      return { title: k.title, text: k.textContent, cut: k.scrollWidth > k.clientWidth, ellipsis: getComputedStyle(k).textOverflow };
    })()`);
    assert.deepEqual(cut, {
      title: E2E_DASHBOARD.panels[1].items[0].label,
      text: E2E_DASHBOARD.panels[1].items[0].label,
      cut: true,
      ellipsis: "ellipsis",
    });
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  /** Sends `text` in a new chat on the AI page at 1280px and waits for the reply to hold `done`; returns its thread. */
  const askAiPage = async (text: string, done: string): Promise<string> => {
    await setViewport(1280, 900, false);
    await goto(`http://127.0.0.1:${pluginPort}/?view=ai&${darkTheme}`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("ai-input"))`));
    const newChat = await evalIn<boolean>(`(() => {
      const btn = [...document.querySelectorAll(".ai-subbar button")].find((b) => b.textContent.includes("New chat"));
      btn?.click();
      return Boolean(btn);
    })()`);
    if (newChat) await waitFor(() => evalIn<boolean>(`!document.querySelector(".ai-stream .ai-msg-bot")`));
    await evalIn(`(() => {
      const box = document.getElementById("ai-input");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, ${JSON.stringify(text)});
      box.dispatchEvent(new Event("input", { bubbles: true }));
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    })()`);
    await waitFor(
      () =>
        evalIn<boolean>(
          `Boolean(document.querySelector(".ai-stream")?.textContent.includes(${JSON.stringify(done)}) && !document.querySelector("[data-ai-stop]"))`,
        ),
      8000,
    );
    return waitFor(() => evalIn<string>(`new URLSearchParams(location.search).get("thread") || ""`));
  };

  let spansThread = "";
  /** The thread whose reply is E2E_SPANS_DASHBOARD, made on first use. */
  const spansDashboard = async (): Promise<string> => {
    spansThread ||= await askAiPage("draw a dashboard of odd spans", "The dashboard shows the day.");
    return spansThread;
  };

  /** Opens the spans dashboard's thread on the AI page at `width`, or in the dock over Usage at 1280px. */
  const openSpans = async (where: "page" | "dock", width = 1280): Promise<string> => {
    const thread = await spansDashboard();
    await setViewport(width, 900, false);
    if (where === "page") {
      await goto(`http://127.0.0.1:${pluginPort}/?view=ai&thread=${thread}&${darkTheme}`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-stream .ai-dash .ai-vis-trend svg"))`));
    } else {
      await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&coai=1&thread=${thread}&${darkTheme}`);
      await waitFor(() =>
        evalIn<boolean>(
          `Boolean(document.querySelector(".coai-body .ai-dash .ai-vis-trend svg")) && document.getElementById("coai-win").getAnimations().length === 0`,
        ),
      );
    }
    const scope = where === "page" ? ".ai-stream" : ".coai-body";
    await dashSettled(scope);
    // The trend measures its box and its labels once the layout settles.
    await new Promise((r) => setTimeout(r, 200));
    return scope;
  };

  interface AxisLabel {
    text: string;
    left: number;
    right: number;
    top: number;
  }
  /** The trend's axis labels in `scope` (y: right-aligned, x: centred), with their box and the trend's box. */
  const trendLabels = (scope: string) =>
    evalIn<{ box: { left: number; right: number }; y: AxisLabel[]; x: AxisLabel[] }>(`(() => {
      const trend = document.querySelector(${JSON.stringify(`${scope} .ai-dash .ai-vis-trend`)});
      const rectOf = (t) => {
        const r = t.getBoundingClientRect();
        return { text: t.textContent, left: r.left, right: r.right, top: r.top };
      };
      const texts = [...trend.querySelectorAll("svg text")];
      const b = trend.getBoundingClientRect();
      return {
        box: { left: b.left, right: b.right },
        y: texts.filter((t) => t.getAttribute("text-anchor") === "end").map(rectOf).sort((a, b) => a.top - b.top),
        x: texts.filter((t) => t.getAttribute("text-anchor") === "middle").map(rectOf).sort((a, b) => a.left - b.left),
      };
    })()`);

  test("a dashboard trend topping $1,121.80 shows its top axis label whole, in its own box, on the AI page and in the dock", async () => {
    clearErrors();
    for (const where of ["page", "dock"] as const) {
      const scope = await openSpans(where);
      const { box, y } = await trendLabels(scope);
      assert.equal(y.length, 3, where);
      for (const label of y) {
        assert.ok(
          label.left >= box.left - 0.5 && label.right <= box.right + 0.5,
          `${where}: ${label.text} at ${label.left}-${label.right} in a box at ${box.left}-${box.right}`,
        );
      }
      assert.equal(y[0].text, "$1.2K", `${where}: the top label is short`);
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("a dashboard trend's date labels never overlap in the dock, at any width, and keep the first and last date", async () => {
    clearErrors();
    const scope = await openSpans("dock");
    const dates = E2E_SPANS_DASHBOARD.panels[0].items.map((x) => x.label);
    for (const width of [0, 240, 280, 320, 360, 400, 440, 500]) {
      if (width) {
        await evalIn(`document.querySelector(${JSON.stringify(`${scope} .ai-dash`)}).style.width = "${width}px"`);
        await new Promise((r) => setTimeout(r, 150));
      }
      const { box, x } = await trendLabels(scope);
      const where = width ? `a dashboard ${width}px wide` : "the dock as it opens";
      assert.equal(x[0]?.text, dates[0], `${where}: the first date`);
      assert.equal(x.at(-1)?.text, dates.at(-1), `${where}: the last date`);
      for (let i = 1; i < x.length; i++) {
        assert.ok(x[i].left >= x[i - 1].right, `${where}: ${x[i - 1].text} and ${x[i].text} overlap`);
      }
      assert.ok(
        x[0].left >= box.left - 0.5 && x.at(-1)!.right <= box.right + 0.5,
        `${where}: a date outside the chart`,
      );
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("a bold run holding code shows the code as code, without its backticks, and model text in it stays text", async () => {
    clearErrors();
    await askAiPage("answer with code in bold", "first, then");
    const bold = await evalIn<{ text: string; code: string[]; tags: string[] }[]>(`(() => {
      const msg = [...document.querySelectorAll(".ai-stream .ai-msg-bot")].pop();
      return [...msg.querySelectorAll("strong")].map((s) => ({
        text: s.textContent,
        code: [...s.querySelectorAll("code")].map((c) => c.textContent),
        tags: [...s.querySelectorAll("*")].map((e) => e.tagName.toLowerCase()),
      }));
    })()`);
    assert.deepEqual(bold, [
      { text: "the npm run check script", code: ["npm run check"], tags: ["code"] },
      { text: "<b>x</b> and y", code: ["<b>x</b>", "y"], tags: ["code", "code"] },
    ]);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("a reply's tables on a phone, light and dark, in Chinese and English: long cells wrap so the table fits, figures keep one line, a table too wide fades where it scrolls, and text keeps its size on iOS", async () => {
    clearErrors();
    const thread = await askAiPage("answer with tables", "Tables end here.");
    for (const lang of ["zh", "en"]) {
      for (const theme of ["light", "dark"]) {
        const where = `${lang} ${theme}`;
        await setViewport(390, 844, true);
        const tk = encodeURIComponent(theme === "dark" ? DARK_TK : LIGHT_TK);
        await goto(`http://127.0.0.1:${pluginPort}/?view=ai&thread=${thread}&lang=${lang}&theme=${theme}&tk=${tk}`);
        await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".ai-stream .ai-output table").length === 2`));
        // A table scrolls in its own box or in the box around it; either is the box its reader sees.
        const read = () =>
          evalIn<{
            adjust: string;
            page: number;
            view: number;
            tables: {
              box: string;
              fits: boolean;
              fade: string;
              cells: { text: string; size: string; cut: boolean }[];
              code: string[];
              figures: { text: string; lines: number }[];
            }[];
          }>(`(() => {
            const root = getComputedStyle(document.documentElement);
            const lines = (el) => {
              const r = document.createRange();
              r.selectNodeContents(el);
              return new Set([...r.getClientRects()].map((x) => Math.round(x.top))).size;
            };
            return {
              adjust: root.webkitTextSizeAdjust ?? root.textSizeAdjust,
              page: document.documentElement.scrollWidth,
              view: innerWidth,
              tables: [...document.querySelectorAll(".ai-stream .ai-output table")].map((t) => {
                const box = t.parentElement;
                return {
                  box: box.className,
                  fits: t.scrollWidth <= t.clientWidth + 1 && box.scrollWidth <= box.clientWidth + 1,
                  fade: getComputedStyle(box).maskImage,
                  cells: [...t.querySelectorAll("td")].map((td) => ({
                    text: td.textContent,
                    size: getComputedStyle(td).fontSize,
                    cut: td.scrollWidth > td.clientWidth + 1,
                  })),
                  code: [...t.querySelectorAll("td code")].map((c) => getComputedStyle(c).fontSize),
                  figures: [...t.querySelectorAll("tbody td:nth-child(2), tbody td:nth-child(3)")].map((td) => ({
                    text: td.textContent,
                    lines: lines(td),
                  })),
                };
              }),
            };
          })()`);
        const m = await read();
        // iOS WebKit enlarges text in a block wider than the screen unless the page turns that off; Chrome never does.
        assert.equal(m.adjust, "100%", `${where}: the page's text size adjustment`);
        assert.ok(m.page <= m.view, `${where}: the page is ${m.page}px wide on a ${m.view}px screen`);
        const [causes, hours] = m.tables;
        assert.ok(causes.fits, `${where}: the causes table scrolls (${causes.box})`);
        assert.ok(!/more-/.test(causes.box), `${where}: the causes table fades though it fits (${causes.box})`);
        for (const table of m.tables) {
          for (const c of table.cells) {
            assert.equal(c.size, "12px", `${where}: ${c.text}`);
            assert.ok(!c.cut, `${where}: ${c.text} is cut`);
          }
          for (const size of table.code) assert.equal(size, "11.5px", `${where}: code in a cell`);
        }
        for (const f of causes.figures) assert.equal(f.lines, 1, `${where}: ${f.text} on ${f.lines} lines`);
        assert.ok(!hours.fits, `${where}: the table of ten columns fits a phone`);
        assert.match(hours.box, /\bmore-right\b/, `${where}: the wide table's right edge`);
        assert.notEqual(hours.fade, "none", `${where}: the wide table does not fade on its right`);
        await evalIn(`(() => {
          const box = document.querySelectorAll(".ai-stream .ai-output table")[1].parentElement;
          box.scrollLeft = box.scrollWidth;
        })()`);
        await waitFor(async () => {
          const box = (await read()).tables[1].box;
          return /\bmore-left\b/.test(box) && !/\bmore-right\b/.test(box);
        });
      }
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("dashboard panels keep their order and fill their rows: spans 3+3 and 3+2+1+2 widen each row's last panel, at 12 and at 6 columns", async () => {
    clearErrors();
    for (const [width, cols] of [
      [1280, 12],
      [820, 6],
    ] as const) {
      await openSpans("page", width);
      const l = await evalIn<{
        cols: number;
        grid: { left: number; right: number };
        panels: { title: string; left: number; right: number; top: number }[];
      }>(`(() => {
        const grid = document.querySelector(".ai-stream .ai-dash-grid");
        const g = grid.getBoundingClientRect();
        return {
          cols: Number(grid.dataset.cols),
          grid: { left: g.left, right: g.right },
          panels: [...grid.children].map((p) => {
            const r = p.getBoundingClientRect();
            return { title: p.querySelector(".subscription-head b").textContent, left: r.left, right: r.right, top: r.top };
          }),
        };
      })()`);
      assert.equal(l.cols, cols, `${width}px`);
      const rows: (typeof l.panels)[] = [];
      for (const p of l.panels) {
        const row = rows.at(-1);
        if (row && Math.abs(row[0].top - p.top) < 1) {
          assert.ok(p.left > row.at(-1)!.right, `${width}px: ${p.title} follows ${row.at(-1)!.title} in its row`);
          row.push(p);
        } else {
          if (row) assert.ok(p.top > row[0].top, `${width}px: ${p.title} comes after the row before it`);
          rows.push([p]);
        }
      }
      for (const row of rows) {
        const names = row.map((p) => p.title).join(" + ");
        assert.ok(Math.abs(row[0].left - l.grid.left) < 1, `${width}px: ${names} starts at the grid's left`);
        assert.ok(Math.abs(row.at(-1)!.right - l.grid.right) < 1, `${width}px: ${names} reaches the grid's right`);
      }
      if (cols === 12) {
        assert.deepEqual(
          rows.map((row) => row.map((p) => p.title)),
          [
            ["Daily spend"],
            ["Spend by gateway key"],
            ["Failures by account"],
            ["Spend by model", "Account quotas"],
            ["Key figures"],
          ],
        );
      }
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("a dashboard trend's axis tops at a round value with its middle tick on a round value, and its bars keep the ticks' scale", async () => {
    clearErrors();
    for (const where of ["page", "dock"] as const) {
      const scope = await openSpans(where);
      const axis = await evalIn<{ labels: string[]; grid: number[]; bars: { y: number; h: number }[] }>(`(() => {
        const svg = document.querySelector(${JSON.stringify(`${scope} .ai-dash .ai-vis-trend > svg`)});
        return {
          labels: [...svg.querySelectorAll("text[text-anchor=end]")].map((t) => t.textContent),
          grid: [...svg.querySelectorAll("line")].map((l) => Number(l.getAttribute("y1"))),
          bars: [...svg.querySelectorAll("rect")].map((r) => ({ y: Number(r.getAttribute("y")), h: Number(r.getAttribute("height")) })),
        };
      })()`);
      assert.deepEqual(axis.labels, ["$0", "$600", "$1.2K"], where);
      const [bottom, middle, top] = axis.grid;
      assert.ok(Math.abs(bottom - middle - (middle - top)) < 0.01, `${where}: ticks evenly apart: ${axis.grid}`);
      const values = E2E_SPANS_DASHBOARD.panels[0].items.map((x) => ("value" in x ? x.value : 0));
      assert.equal(axis.bars.length, values.length, where);
      values.forEach((v, i) => {
        const expected = (v / 1200) * (bottom - top);
        assert.ok(
          Math.abs(axis.bars[i].h - expected) < 0.1,
          `${where}: bar ${i} of ${v} is ${axis.bars[i].h} tall, not ${expected}`,
        );
        assert.ok(Math.abs(axis.bars[i].y + axis.bars[i].h - bottom) < 0.1, `${where}: bar ${i} stands on the axis`);
      });
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("a donut draws each slice as one open arc with the same gap between every two, one too small to see a pixel long, and hovering any slice shows its value without moving the heading or the ring", async () => {
    assert.ok(cdp);
    clearErrors();
    const items = E2E_SPANS_DASHBOARD.panels[3].items.map((x) => ({
      label: x.label,
      value: "value" in x ? x.value : 0,
    }));
    const sum = items.reduce((s, x) => s + x.value, 0);
    const turn = 2 * Math.PI;
    // Angles of the gap between two slices and of the least a slice shows, on a ring of radius 48
    const gap = 1.5 / 48;
    const least = 1 / 48;
    const tiny = items.map((x) => (x.value / sum) * (turn - items.length * gap) < least);
    const big = items.reduce((s, x, i) => (tiny[i] ? s : s + x.value), 0);
    const room = turn - items.length * gap - tiny.filter(Boolean).length * least;
    assert.deepEqual(tiny, [false, false, true, true, true]);
    for (const where of ["page", "dock", "expanded"] as const) {
      const scope = await openSpans(where === "dock" ? "dock" : "page", where === "page" ? 600 : 1280);
      const donut = `${scope} .ai-dash .ai-vis-donut`;
      if (where === "expanded") {
        await evalIn(
          `document.querySelector(${JSON.stringify(donut)}).closest(".ai-dash-panel").querySelector(".ai-dash-expand").click()`,
        );
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-dash-dialog .ai-vis-donut"))`));
      }
      const svgSelector = `${where === "expanded" ? ".ai-dash-dialog .ai-vis-donut" : donut} > svg`;
      const layout = () =>
        evalIn<number[]>(`(() => {
        const svg = document.querySelector(${JSON.stringify(svgSelector)});
        const head = svg.closest(".subscription-card").querySelector(".subscription-head");
        return [head, head.querySelector("b"), svg].flatMap(el => {
          const { x, y, width, height } = el.getBoundingClientRect();
          return [x, y, width, height];
        });
      })()`);
      const ring = await evalIn<{ paths: string[]; dashed: number; legend: number; x: number; y: number }>(`(() => {
        const svg = document.querySelector(${JSON.stringify(svgSelector)});
        svg.scrollIntoView({ block: "center" });
        const r = svg.getBoundingClientRect();
        return {
          paths: [...svg.querySelectorAll("path")].map((p) => p.getAttribute("d")),
          dashed: svg.querySelectorAll("[stroke-dasharray]").length,
          legend: svg.parentElement.querySelectorAll(".ai-vis-leg-row").length,
          x: r.left,
          y: r.top,
        };
      })()`);
      const resting = await layout();
      assert.equal(ring.dashed, 0, `${where}: no dashed ring`);
      assert.equal(ring.legend, items.length, `${where}: a legend row for each slice`);
      assert.equal(ring.paths.length, items.length, `${where}: ${JSON.stringify(ring.paths)}`);
      // Each path: one arc clockwise; its ends as angles clockwise from the top
      const angle = (x: number, y: number) => (Math.atan2(x - 64, 64 - y) + turn) % turn;
      const arcs = ring.paths.map((d) => {
        const m = d.match(/^M (\S+) (\S+) A 48 48 0 ([01]) 1 (\S+) (\S+)$/);
        assert.ok(m, `${where}: ${d} is one clockwise arc`);
        return { from: angle(Number(m[1]), Number(m[2])), to: angle(Number(m[4]), Number(m[5])), large: m[3] === "1" };
      });
      const gaps = arcs.map((a, i) => (arcs[(i + 1) % arcs.length].from - a.to + turn) % turn);
      for (const g of gaps) assert.ok(Math.abs(g - gap) < 0.002, `${where}: gaps ${gaps.map((x) => x.toFixed(4))}`);
      // The slices too small to see take the least; the others share what is left of the ring in proportion
      const sweeps = arcs.map((a) => (a.to - a.from + turn) % turn);
      sweeps.forEach((sweep, i) => {
        const expected = tiny[i] ? least : (items[i].value / big) * room;
        assert.ok(Math.abs(sweep - expected) < 0.002, `${where}: slice ${i} sweeps ${sweep}, not ${expected}`);
        assert.equal(arcs[i].large, sweep > Math.PI, `${where}: slice ${i}'s large-arc flag`);
      });
      // The pointer on the middle of a slice's arc hovers that slice, without moving the heading or the ring
      for (const [i, a] of arcs.entries()) {
        const mid = a.from + sweeps[i] / 2;
        const x = ring.x + 64 + 48 * Math.sin(mid);
        const y = ring.y + 64 - 48 * Math.cos(mid);
        await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, pageSession);
        await waitFor(
          () =>
            evalIn<boolean>(
              `document.querySelector("#tip")?.textContent.startsWith(${JSON.stringify(`${items[i].label} · `)})`,
            ),
          2000,
        ).catch(() => assert.fail(`${where}: the pointer on slice ${i} (${items[i].label}) hovers it`));
        assert.deepEqual(await layout(), resting, `${where}: hovering ${items[i].label} moved the heading or the ring`);
      }
      if (where === "expanded") {
        const point = await evalIn<{ x: number; y: number }>(`(() => {
          const row = document.querySelector(".ai-dash-dialog .ai-vis-leg-row").getBoundingClientRect();
          return { x: row.left + 8, y: row.top + row.height / 2 };
        })()`);
        await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point }, pageSession);
        await waitFor(() =>
          evalIn<boolean>(`document.querySelector("#tip")?.textContent.startsWith(${JSON.stringify(items[0].label)})`),
        );
        assert.deepEqual(await layout(), resting, "hovering the legend moved the heading or the ring");
        await shot("donut-legend-hover-expanded");
        await evalIn(`document.querySelector(".ai-dash-dialog-close").click()`);
      }
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 }, pageSession);
      await waitFor(() => evalIn<boolean>(`!document.getElementById("tip")`));
      if (where !== "expanded")
        assert.deepEqual(await layout(), resting, `${where}: leaving the chart moved the heading or the ring`);
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("a dashboard trend's label with a note in brackets is drawn as its head, cut if long, and an asterisk, and the note under the chart names it, on the AI page and on a phone", async () => {
    clearErrors();
    const thread = await askAiPage("draw a dashboard of a partial day", "The dashboard shows the day.");
    const labels = `[...document.querySelectorAll(".ai-stream .ai-dash .ai-vis-trend")].map((trend) => {
      const svg = trend.querySelector(":scope > svg").getBoundingClientRect();
      const xs = [...trend.querySelectorAll(":scope > svg text[text-anchor=middle]")];
      return {
        last: xs.at(-1).textContent,
        outside: xs.filter((t) => { const r = t.getBoundingClientRect(); return r.left < svg.left - 0.5 || r.right > svg.right + 0.5; }).map((t) => t.textContent),
        foot: trend.querySelector(".ai-vis-foot")?.textContent ?? null,
      };
    })`;
    for (const [width, mobile] of [
      [1280, false],
      [390, true],
    ] as const) {
      await setViewport(width, 900, mobile);
      await goto(`http://127.0.0.1:${pluginPort}/?view=ai&thread=${thread}&${darkTheme}`);
      await waitFor(() =>
        evalIn<boolean>(
          `Boolean(document.querySelector(".ai-stream .ai-dash .ai-vis-trend svg text[text-anchor=middle]"))`,
        ),
      );
      await new Promise((r) => setTimeout(r, 200));
      // a long head is cut, and keeps the asterisk that leads to its note
      assert.deepEqual(
        await evalIn(labels),
        [
          { last: "12-05*", outside: [], foot: "* 12-05 (partial)" },
          { last: "2026-12-05…*", outside: [], foot: "* 2026-12-05 14:00 (partial)" },
        ],
        `${width}`,
      );
      await shot(`dashboard-partial-${width}-dark`);
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("a reply with a query-bound dashboard draws the ledger's figures, and its range and filter chips read them again in one request each; it fits a phone in both languages and themes", async () => {
    clearErrors();
    const thread = await askAiPage("draw a ledger dashboard", "The dashboard shows the day.");
    const src = { magpie: magpieStub as unknown as Magpie, ledger: ledger as Ledger };
    /** What the service reads for a panel of the ledger dashboard over `period`, with or without its key filter. */
    const figures = (title: string, period: string, keyFilter = true) => {
      const panel = E2E_LEDGER_DASHBOARD.panels.find((p) => p.title === title);
      assert.ok(panel?.query);
      const { kind, query } = parsePageQuery(panel);
      const filters = keyFilter && query.filters.callerKey ? { callerKey: "k1" } : {};
      return withLang("en", () => panelFigures(kind, { ...query, period, filters }, src));
    };
    const expected = (period: string, keyFilter = true) => ({
      bars: (figures("Cost by gateway key", period).items ?? []).map((x) => [x.label, fmtMoney(x.value)]),
      stat: (figures("Key figures", period).items ?? []).map((x) =>
        withLang("en", () => fmtMetric(x.metric ?? "", x.value)),
      ),
      table: (figures("Models of team-alpha", period, keyFilter).rows ?? []).map((r) => r.label),
    });
    const dash = `document.querySelector(".ai-stream .ai-dash")`;
    const read = () =>
      evalIn<{ range: string; chips: [string, boolean][]; bars: string[][]; stat: string[]; table: string[] }>(`(() => {
        const d = ${dash};
        const panel = (title) =>
          [...d.querySelectorAll(".ai-dash-panel")].find((p) => p.querySelector(".subscription-head b")?.textContent === title);
        return {
          range: d.querySelector(".ai-dash-range .opt.on")?.textContent ?? "",
          chips: [...d.querySelectorAll(".ai-dash-bar .chip")].map((c) => [c.firstChild.textContent, c.classList.contains("off")]),
          bars: [...panel("Cost by gateway key").querySelectorAll(".ai-vis-bar-top")].map((r) => [r.querySelector(".k").textContent, r.querySelector(".v").textContent]),
          stat: [...panel("Key figures").querySelectorAll(".ai-stat .v")].map((v) => v.textContent),
          table: [...panel("Models of team-alpha").querySelectorAll("tbody tr")].map((r) => r.cells[0].firstChild.textContent),
        };
      })()`);
    /** The `ai-dashboard` requests the page made since the counter was set: each one's periods and filters. */
    const asks = () =>
      evalIn<{ periods: string[]; filters: Record<string, string>[] }[]>(
        `window.__dashAsks.map((u) => JSON.parse(new URL(u, location.href).searchParams.get("panels"))).map((ps) => ({ periods: [...new Set(ps.map((p) => p.query.period))], filters: ps.map((p) => p.query.filters) }))`,
      );
    const settled = (range: string, n: number) =>
      waitFor(() =>
        evalIn<boolean>(
          `!${dash}.hasAttribute("aria-busy") && ${dash}.querySelector(".ai-dash-range .opt.on")?.textContent === ${JSON.stringify(range)} && window.__dashAsks.length === ${n}`,
        ),
      );

    await setViewport(1316, 1000, false);
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=ai&thread=${thread}&lang=en&theme=light&tk=${encodeURIComponent(LIGHT_TK)}`,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(${dash}?.querySelector(".ai-stats .ai-stat"))`));
    await evalIn(`(() => {
      window.__dashAsks = [];
      const f = window.fetch;
      window.fetch = (u, ...rest) => {
        if (String(u).includes("format=ai-dashboard")) window.__dashAsks.push(String(u));
        return f(u, ...rest);
      };
    })()`);
    const today = expected("today");
    assert.ok(today.bars.length > 0 && today.table.length > 0, "today has requests of team-alpha");
    assert.deepEqual(await read(), { range: "Today", chips: [["Gateway key: team-alpha", false]], ...today });

    // Another range reads every query again, in one request.
    await evalIn(
      `[...${dash}.querySelectorAll(".ai-dash-range .opt")].find((b) => b.textContent === "Yesterday").click()`,
    );
    await settled("Yesterday", 1);
    assert.deepEqual(await read(), {
      range: "Yesterday",
      chips: [["Gateway key: team-alpha", false]],
      ...expected("yesterday"),
    });
    const [first] = await asks();
    assert.deepEqual(first.periods, ["yesterday"]);
    assert.equal(first.filters.length, 7, "every query-bound panel, the note left out");
    assert.equal(
      await evalIn(`[...${dash}.querySelectorAll(".ai-dash-panel .plan")].some((n) => n.textContent === "Yesterday")`),
      true,
      "a query-bound panel names the range its figures cover",
    );

    // Back to the range drawn, the figures the reply came with show again without a request.
    await evalIn(`[...${dash}.querySelectorAll(".ai-dash-range .opt")].find((b) => b.textContent === "Today").click()`);
    await settled("Today", 1);
    assert.deepEqual(await read(), { range: "Today", chips: [["Gateway key: team-alpha", false]], ...today });

    // A filter's chip taken out reads the queries without it; put back, the reply's figures show again.
    await evalIn(`${dash}.querySelector(".ai-dash-bar .chip .x").click()`);
    await settled("Today", 2);
    const anyKey = expected("today", false);
    assert.ok(anyKey.table.length > today.table.length, "other keys' models come in");
    assert.deepEqual(await read(), { range: "Today", chips: [["Gateway key: team-alpha", true]], ...anyKey });
    assert.deepEqual(
      (await asks())[1].filters.filter((f) => Object.keys(f).length),
      [],
    );
    await evalIn(`${dash}.querySelector(".ai-dash-bar .chip.off").click()`);
    await settled("Today", 2);
    assert.deepEqual(await read(), { range: "Today", chips: [["Gateway key: team-alpha", false]], ...today });

    // Every kind, in both languages and themes: 12 columns on a wide page, one on a phone, where a wide table scrolls
    // sideways in its panel and nothing is wider than the reply.
    for (const width of [1316, 390]) {
      for (const lang of ["en", "zh"]) {
        for (const theme of ["light", "dark"]) {
          const phone = width === 390;
          await setViewport(width, phone ? 5600 : 2400, phone);
          await goto(
            `http://127.0.0.1:${pluginPort}/?view=ai&thread=${thread}&lang=${lang}&theme=${theme}&tk=${encodeURIComponent(theme === "light" ? LIGHT_TK : DARK_TK)}`,
          );
          await waitFor(() =>
            evalIn<boolean>(
              `document.querySelectorAll(".ai-stream .ai-dash").length === 2 && Boolean(document.querySelector(".ai-stream .ai-heat .ai-heat-cell"))`,
            ),
          );
          await dashSettled(".ai-stream");
          await new Promise((r) => setTimeout(r, 300));
          const where = `${width} ${lang} ${theme}`;
          const layout = await evalIn<{
            cols: number[];
            over: string[];
            pageWide: boolean;
            tableScrolls: boolean;
            range: string;
          }>(`(() => {
            const stream = document.querySelector(".ai-stream").getBoundingClientRect();
            const dashes = [...document.querySelectorAll(".ai-stream .ai-dash")];
            const table = dashes[0].querySelector(".ai-dash-table");
            return {
              cols: dashes.map((d) => Number(d.querySelector(".ai-dash-grid").dataset.cols)),
              over: [...document.querySelectorAll(".ai-stream .ai-dash-panel")]
                .filter((p) => { const r = p.getBoundingClientRect(); return r.left < stream.left - 0.5 || r.right > stream.right + 0.5; })
                .map((p) => p.querySelector(".subscription-head b")?.textContent || p.className),
              pageWide: document.documentElement.scrollWidth > innerWidth,
              tableScrolls: table.scrollWidth > table.clientWidth,
              range: dashes[0].querySelector(".ai-dash-range .opt.on")?.textContent ?? "",
            };
          })()`);
          assert.deepEqual(layout.cols, phone ? [1, 1] : [12, 12], where);
          assert.deepEqual(layout.over, [], where);
          assert.equal(layout.pageWide, false, where);
          if (phone) assert.equal(layout.tableScrolls, true, `${where}: the table scrolls sideways`);
          assert.equal(layout.range, lang === "zh" ? ZH.Today : "Today", where);
          await shot(`dashboard-queries-${width}-${lang}-${theme}`);
        }
      }
    }

    // An empty chat in the dock offers dashboards to draw.
    await setViewport(1316, 900, false);
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=usage&coai=1&lang=en&theme=light&tk=${encodeURIComponent(LIGHT_TK)}`,
    );
    await waitFor(() => evalIn<boolean>(`document.querySelectorAll("[data-dash-prompt]").length === 3`));
    assert.deepEqual(await evalIn(`[...document.querySelectorAll("[data-dash-prompt]")].map((b) => b.textContent)`), [
      "Dashboard of this week",
      "Where did spend go",
      "Failures by account",
    ]);
    await shot("dock-dashboard-prompts-en");
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("a dashboard names an account by its alias with its own name in the tooltip and a gateway key no list knows as an unknown key, and keeps its range when reading it again fails", async () => {
    assert.ok(ledger && magpieStub);
    const stub = magpieStub;
    clearErrors();
    const now = Date.now();
    const RAW = "e2e-dash-ann@example.com";
    const rows: RawRequestRow[] = Array.from({ length: 3 }, (_, i) => ({
      ...makeMockRows()[0],
      t: new Date(now - (10 + i * 10) * 60_000).toISOString(),
      route_id: 73000 + i,
      providerAccount: RAW,
      session: "",
      cost: 40,
    }));
    try {
      stub.accountList = [
        {
          provider: "anthropic",
          kind: "account",
          id: "dann1",
          pin: "anthropic/dann1",
          user: RAW,
          label: "Ann desk",
          on: true,
        },
      ];
      ledger.merge(rows);
      const thread = await askAiPage("draw an account dashboard", "The dashboard shows the day.");
      await setViewport(1316, 1000, false);
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=ai&thread=${thread}&lang=en&theme=light&tk=${encodeURIComponent(LIGHT_TK)}`,
      );
      const dash = `document.querySelector(".ai-stream .ai-dash")`;
      const named = await waitFor(() =>
        evalIn<{ text: string; title: string }[] | null>(`(() => {
          const d = ${dash};
          const found = [...(d?.querySelectorAll(".ai-vis-bar-top .k, .ai-dash-table td.cell-name") ?? [])]
            .filter((el) => el.getAttribute("title")?.includes(${JSON.stringify(RAW)}))
            .map((el) => ({ text: el.textContent.trim(), title: el.getAttribute("title") }));
          return found.length === 2 && found.every((x) => x.text.startsWith("Ann desk")) ? found : null;
        })()`),
      );
      assert.deepEqual(named[0], { text: "Ann desk", title: `Ann desk · ${RAW}` }, "the bar");
      assert.ok(named[1].title.startsWith(`Ann desk · ${RAW} · `), `the table: ${named[1].title}`);
      assert.equal(await evalIn<boolean>(`${dash}.innerText.includes(${JSON.stringify(RAW)})`), false);
      const look = () =>
        evalIn<{ range: string; chips: string[]; failed: string; busy: boolean }>(`(() => {
          const d = ${dash};
          return {
            range: d.querySelector(".ai-dash-range .opt.on")?.textContent ?? "",
            chips: [...d.querySelectorAll(".ai-dash-bar .chip")].map((c) => c.firstChild.textContent),
            failed: d.querySelector(".ai-dash-failed")?.textContent ?? "",
            busy: d.hasAttribute("aria-busy"),
          };
        })()`);
      assert.deepEqual(await look(), { range: "Today", chips: ["Gateway key: Unknown key"], failed: "", busy: false });

      // A range whose figures cannot be read leaves the control on the range the panels show.
      await evalIn(`(() => {
        const f = window.fetch;
        window.fetch = (u, ...rest) =>
          String(u).includes("format=ai-dashboard")
            ? Promise.resolve(new Response(JSON.stringify({ error: "e2e: the ledger is away" }), { status: 500, headers: { "Content-Type": "application/json" } }))
            : f(u, ...rest);
      })()`);
      await evalIn(
        `[...${dash}.querySelectorAll(".ai-dash-range .opt")].find((b) => b.textContent === "Yesterday").click()`,
      );
      const after = await waitFor(async () => {
        const l = await look();
        return l.failed && !l.busy ? l : null;
      });
      assert.equal(after.range, "Today");
      assert.match(after.failed, /the ledger is away/);
      assert.equal(
        await evalIn<boolean>(
          `[...${dash}.querySelectorAll(".ai-dash-panel .plan")].some((n) => n.textContent === "Yesterday")`,
        ),
        false,
        "no panel claims the range it could not read",
      );
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      stub.accountList = null;
      ledger.drop(now - 3 * 3600_000, now + 60_000, routeIn(73000, 73100));
    }
  });

  test("a sectioned dashboard lays a tall trend beside two stacked panels on a wide page and one column on a phone, and a panel opens full width and gives the focus back when it closes", async () => {
    clearErrors();
    const thread = await askAiPage("draw a sectioned dashboard", "The dashboard shows the day.");
    const pageAt = (lang: string, theme: string) =>
      `http://127.0.0.1:${pluginPort}/?view=ai&thread=${thread}&lang=${lang}&theme=${theme}&tk=${encodeURIComponent(theme === "light" ? LIGHT_TK : DARK_TK)}`;
    interface Box {
      title: string;
      left: number;
      right: number;
      top: number;
      bottom: number;
      clipped: boolean;
    }
    interface Shape {
      sections: string[];
      cols: number[];
      panels: Box[];
      stream: { left: number; right: number };
      pageWide: boolean;
      trendHeight: number;
      /** Space between the bottom of the trend's chart and its panel's. */
      trendGap: number;
    }
    /** Each section's heading and grid, and every panel's box in reading order, in `scope`. */
    const shape = (scope: string) =>
      evalIn<Shape>(`(() => {
        const dash = document.querySelector(${JSON.stringify(`${scope} .ai-dash`)});
        const stream = dash.parentElement.getBoundingClientRect();
        return {
          sections: [...dash.querySelectorAll(".ai-dash-section-head b")].map((b) => b.textContent),
          cols: [...dash.querySelectorAll(".ai-dash-grid")].map((g) => Number(g.dataset.cols)),
          panels: [...dash.querySelectorAll(".ai-dash-panel")].map((p) => {
            const r = p.getBoundingClientRect();
            return {
              title: p.querySelector(".subscription-head b")?.textContent || "note",
              left: r.left,
              right: r.right,
              top: r.top,
              bottom: r.bottom,
              clipped: p.scrollWidth > p.clientWidth + 1 || p.scrollHeight > p.clientHeight + 1,
            };
          }),
          stream: { left: stream.left, right: stream.right },
          pageWide: document.documentElement.scrollWidth > innerWidth,
          ...(() => {
            const panel = [...dash.querySelectorAll(".ai-dash-panel")].find(
              (p) => p.querySelector(".subscription-head b")?.textContent === "Daily spend",
            );
            const svg = panel.querySelector(".ai-vis-trend > svg").getBoundingClientRect();
            return { trendHeight: svg.height, trendGap: panel.getBoundingClientRect().bottom - svg.bottom };
          })(),
        };
      })()`);
    const byTitle = (l: Shape, title: string): Box => {
      const box = l.panels.find((p) => p.title === title);
      assert.ok(box, title);
      return box;
    };
    const near = (a: number, b: number, what: string) => assert.ok(Math.abs(a - b) < 1, `${what}: ${a} vs ${b}`);
    const fits = (l: Shape, where: string) => {
      assert.deepEqual(
        l.panels.filter((p) => p.clipped).map((p) => p.title),
        [],
        `${where}: panels that clip their content`,
      );
      assert.deepEqual(
        l.panels.filter((p) => p.left < l.stream.left - 0.5 || p.right > l.stream.right + 0.5).map((p) => p.title),
        [],
        `${where}: panels outside the reply`,
      );
      assert.equal(l.pageWide, false, `${where}: the page scrolls sideways`);
    };
    const settle = async (scope = ".ai-stream") => {
      await dashSettled(scope);
      await new Promise((r) => setTimeout(r, 300));
    };

    // Wide: 12 columns, the trend two rows tall with the key figures of today over the ranking beside it.
    await setViewport(1316, 1400, false);
    await goto(pageAt("en", "light"));
    await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".ai-stream .ai-dash-section").length === 3`));
    await settle();
    const wide = await shape(".ai-stream");
    assert.deepEqual(wide.sections, ["Spend", "Reliability", "Limits"]);
    assert.deepEqual(wide.cols, [12, 12, 12]);
    fits(wide, "1316px");
    const trend = byTitle(wide, "Daily spend");
    const today = byTitle(wide, "Today");
    const keys = byTitle(wide, "Spend by gateway key");
    near(today.top, trend.top, "today's figures start beside the trend");
    near(keys.left, today.left, "the ranking sits under today's figures");
    assert.ok(keys.top >= today.bottom, "the ranking comes after today's figures");
    near(keys.bottom, trend.bottom, "the trend is as tall as the two beside it");
    assert.ok(today.left > trend.right, "today's figures are right of the trend");
    assert.ok(wide.trendHeight > 180, `the tall trend's chart is taller than its own 160px (${wide.trendHeight}px)`);
    assert.ok(wide.trendGap < 20, `the tall trend's chart reaches its panel's bottom (${wide.trendGap}px short)`);
    const note = byTitle(wide, "note");
    assert.ok(note.top >= byTitle(wide, "Account quotas").bottom, "the note starts a row of its own");
    near(note.left, byTitle(wide, "Failures by account").left, "the note starts at the grid's left");
    assert.ok(
      note.bottom - note.top < 80,
      `a row of a note alone is as tall as its text (${note.bottom - note.top}px)`,
    );

    // Expand: the dialog takes the focus, Escape and Close give it back to the button that opened it.
    const expand = `[...document.querySelectorAll(".ai-stream .ai-dash-expand")].find((b) => b.getAttribute("aria-label") === "Show Daily spend full width")`;
    const dialogState = () =>
      evalIn<{ open: boolean; focus: string; width: number; chart: number }>(`(() => {
        const d = document.querySelector(".ai-dash-dialog");
        const a = document.activeElement;
        return {
          open: Boolean(d),
          focus: a?.getAttribute("aria-label") || a?.className || "",
          width: d ? d.getBoundingClientRect().width : 0,
          chart: d?.querySelector(".ai-vis-trend > svg")?.getBoundingClientRect().height ?? 0,
        };
      })()`);
    await evalIn(`(() => { const b = ${expand}; b.focus(); b.click(); })()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-dash-dialog .ai-vis-trend > svg"))`));
    await settle();
    const opened = await dialogState();
    assert.equal(opened.focus, "Close", "the dialog's Close button takes the focus");
    assert.ok(opened.width > trend.right - trend.left + 200, `the dialog is wider than the panel (${opened.width}px)`);
    assert.ok(opened.chart > wide.trendHeight, `the dialog's chart is taller (${opened.chart}px)`);
    await shot("dashboard-sections-dialog-1316-en-light");
    assert.ok(cdp);
    for (const type of ["rawKeyDown", "keyUp"] as const)
      await cdp.send(
        "Input.dispatchKeyEvent",
        { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
        pageSession,
      );
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".ai-dash-dialog")`));
    assert.equal((await dialogState()).focus, "Show Daily spend full width", "Escape gives the focus back");
    await evalIn(`(() => { const b = ${expand}; b.focus(); b.click(); })()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-dash-dialog"))`));
    await evalIn(`document.querySelector(".ai-dash-dialog-close").click()`);
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".ai-dash-dialog")`));
    assert.equal((await dialogState()).focus, "Show Daily spend full width", "Close gives the focus back");

    // Medium: 6 columns, panels up to half wide take half, wider ones the whole row, heights kept.
    await setViewport(820, 1400, false);
    await settle();
    const middle = await shape(".ai-stream");
    assert.deepEqual(middle.cols, [6, 6, 6]);
    fits(middle, "820px");
    near(byTitle(middle, "Failures by account").top, byTitle(middle, "Account quotas").top, "two halves share a row");

    // Phone: one column, the panels in reading order, nothing clipped, and touch targets a finger wide.
    for (const lang of ["en", "zh"]) {
      for (const theme of ["light", "dark"]) {
        const where = `390 ${lang} ${theme}`;
        await setViewport(390, 3200, true);
        await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, pageSession);
        try {
          await goto(pageAt(lang, theme));
          await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".ai-stream .ai-dash-section").length === 3`));
          await settle();
          const phone = await shape(".ai-stream");
          assert.deepEqual(phone.cols, [1, 1, 1], where);
          fits(phone, where);
          for (let i = 1; i < phone.panels.length; i++)
            assert.ok(phone.panels[i].top >= phone.panels[i - 1].bottom, `${where}: ${phone.panels[i].title} follows`);
          const targets = await evalIn<number[][]>(
            `[...document.querySelectorAll(".ai-stream .ai-dash-expand")].map((b) => { const r = b.getBoundingClientRect(); return [r.width, r.height]; })`,
          );
          assert.ok(
            targets.length && targets.every(([w, h]) => w >= 44 && h >= 44),
            `${where}: expand targets ${targets}`,
          );
          await shot(`dashboard-sections-390-${lang}-${theme}`);
          if (lang === "en" && theme === "light") {
            await evalIn(`document.querySelector(".ai-stream .ai-dash-expand").click()`);
            await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-dash-dialog"))`));
            const close = await evalIn<number[]>(`(() => {
              const r = document.querySelector(".ai-dash-dialog-close").getBoundingClientRect();
              const d = document.querySelector(".ai-dash-dialog").getBoundingClientRect();
              return [r.width, r.height, r.top - d.top, d.right - r.right];
            })()`);
            assert.ok(close[0] >= 44 && close[1] >= 44, `the dialog's Close is ${close[0]}×${close[1]}`);
            assert.ok(close[2] >= 4 && close[3] >= 4, `the dialog's Close keeps room for its focus ring: ${close}`);
            await shot("dashboard-sections-dialog-390-en-light");
            await evalIn(`document.querySelector(".ai-dash-dialog-close").click()`);
          }
        } finally {
          await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false }, pageSession);
        }
      }
    }

    // Wide and in the dock, in both languages and themes, for a look.
    for (const lang of ["en", "zh"]) {
      for (const theme of ["light", "dark"]) {
        await setViewport(1316, 1500, false);
        await goto(pageAt(lang, theme));
        await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".ai-stream .ai-dash-section").length === 3`));
        await settle();
        fits(await shape(".ai-stream"), `1316 ${lang} ${theme}`);
        await shot(`dashboard-sections-1316-${lang}-${theme}`);
        await setViewport(1316, 1000, false);
        await goto(
          `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&coai=1&thread=${thread}&lang=${lang}&theme=${theme}&tk=${encodeURIComponent(theme === "light" ? LIGHT_TK : DARK_TK)}`,
        );
        await waitFor(() =>
          evalIn<boolean>(
            `Boolean(document.querySelector(".coai-body .ai-dash-section")) && document.getElementById("coai-win").getAnimations().length === 0`,
          ),
        );
        await settle(".coai-body");
        // The dock as it opens holds a dashboard under the medium width: one column, as on a phone.
        const dock = await shape(".coai-body");
        assert.deepEqual(dock.cols, [1, 1, 1], `dock ${lang} ${theme}`);
        assert.deepEqual(
          dock.panels.filter((p) => p.clipped).map((p) => p.title),
          [],
          `dock ${lang} ${theme}`,
        );
        await shot(`dashboard-sections-dock-${lang}-${theme}`);
        // Widened, the dock holds a medium dashboard: 6 columns, halves side by side, the tall trend still tall.
        await evalIn(`document.getElementById("coai-win").style.width = "760px"`);
        await settle(".coai-body");
        const wideDock = await shape(".coai-body");
        assert.deepEqual(wideDock.cols, [6, 6, 6], `wide dock ${lang} ${theme}`);
        assert.deepEqual(
          wideDock.panels.filter((p) => p.clipped).map((p) => p.title),
          [],
          `wide dock ${lang} ${theme}`,
        );
        near(
          byTitle(wideDock, "Failures by account").top,
          byTitle(wideDock, "Account quotas").top,
          `wide dock ${lang} ${theme}: two halves share a row`,
        );
        assert.ok(
          wideDock.trendHeight > 160 && wideDock.trendGap < 20,
          `wide dock ${lang} ${theme}: the trend fills its two rows (${wideDock.trendHeight}px, ${wideDock.trendGap}px short)`,
        );
        await evalIn(`document.querySelector(".coai-body").scrollTop = 0`);
        await shot(`dashboard-sections-dock-760-${lang}-${theme}`);
      }
    }

    // In the dock, Escape closes the dialog and leaves the dock open.
    await evalIn(`document.querySelector(".coai-body .ai-dash-expand").click()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-dash-dialog"))`));
    for (const type of ["rawKeyDown", "keyUp"] as const)
      await cdp.send(
        "Input.dispatchKeyEvent",
        { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
        pageSession,
      );
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".ai-dash-dialog")`));
    await settle(".coai-body");
    assert.equal(await evalIn(`Boolean(document.querySelector(".coai-body .ai-dash"))`), true, "the dock stays open");
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("a lookup and a dashboard's panel open the view that shows their figures, over the range the reader chose, and Back returns to the chat; from the dock they open beside it", async () => {
    clearErrors();
    const now = Date.now();
    const analysis = { view: "analysis", rows: "callerKey", cols: "none", metric: "cost" };
    const lookup = (plain: string, view?: object) => ({
      role: "tool",
      name: "pivot_usage",
      label: "Pivot usage by dimensions",
      plain,
      args: {},
      ms: 40,
      summary: "2 rows by Gateway key",
      detail: "{}",
      ...(view ? { view } : {}),
    });
    const dashboard = {
      role: "dashboard",
      title: "Spend",
      subtitle: "",
      panels: [
        {
          kind: "bar",
          title: "Cost by gateway key",
          subtitle: "",
          unit: "",
          items: [],
          span: 4,
          w: 12,
          h: 1,
          query: {
            row: "callerKey",
            col: "",
            metric: "cost",
            metrics: ["cost"],
            sort: "",
            limit: 8,
            period: "7d",
            filters: { status: "200" },
          },
        },
      ],
    };
    const text = "team-alpha spent the most.";
    const talk = {
      id: "10a6ca30",
      title: "Who spent most",
      model: "claude-sonnet-5-5",
      items: [
        { role: "user", text: "Who spent the most?" },
        lookup("Read estimated cost by gateway key · Today · Gateway key team-alpha", {
          to: { ...analysis, period: "today" },
        }),
        lookup("Query the ledger with SQL"),
        lookup("Read the models magpie offers"),
        dashboard,
        { role: "assistant", text, model: "claude-sonnet-5-5", ms: 900 },
      ],
      messages: [{ role: "user", content: "Who spent the most?" }],
      createdAt: now,
      updatedAt: now,
      running: false,
      error: "",
    };
    await saveThreads([talk]);
    const at = () => evalIn<Record<string, string>>(`Object.fromEntries(new URLSearchParams(location.search))`);
    const click = (selector: string) => evalIn(`document.querySelector(${JSON.stringify(selector)}).click()`);
    const shows = (view: string) =>
      waitFor(async () =>
        (await at()).view === view ? evalIn<boolean>(`!document.querySelector(".is-loading")`) : false,
      );
    const chat = `Boolean(document.querySelector(".ai-stream .ai-dash .ai-vis-bar-top"))`;
    const open = async (width: number, lang: string, address = "view=ai") => {
      await setViewport(width, 844, width < 500);
      await goto(
        `http://127.0.0.1:${pluginPort}/?${address}&thread=10a6ca30&lang=${lang}&theme=light&model=m-other&scoped=1`,
      );
    };
    await open(1316, "en");
    await waitFor(() => evalIn<boolean>(chat));
    await click(".ai-steps > summary");
    assert.deepEqual(
      await evalIn(
        `[...document.querySelectorAll(".ai-steps-body > *")].map((x) => x.querySelector(":scope > button")?.textContent ?? "")`,
      ),
      ["Open in Analysis", "", ""],
      "a lookup no view shows has no button",
    );
    await shot("open-in-view-1316-en-light");
    await click(".ai-steps-body .ai-tool-row > button");
    await shows("analysis");
    const { period, rows, cols, metric, model } = await at();
    assert.deepEqual([period, rows, cols, metric, model], ["today", "callerKey", "none", "cost", undefined]);
    await evalIn(`document.querySelector('button[aria-label="Back"]').click()`);
    await waitFor(() => evalIn<boolean>(chat));

    // The panel opens over the range the reader reads the dashboard over.
    await evalIn(
      `[...document.querySelectorAll(".ai-dash-range .opt")].find((b) => b.textContent === "Today").click()`,
    );
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".ai-dash[aria-busy]")`));
    const bars = await evalIn<string[]>(
      `[...document.querySelectorAll(".ai-dash .ai-vis-bar-top")].map((x) => x.textContent)`,
    );
    await click(".ai-dash-open");
    await shows("analysis");
    const there = await at();
    assert.deepEqual([there.period, there.rows, there.status], ["today", "callerKey", "200"]);
    const cells = `[...document.querySelectorAll("table tbody tr")].map((r) => r.cells[0].innerText.trim() + r.cells[1].innerText.trim())`;
    assert.deepEqual((await evalIn<string[]>(cells)).slice(0, bars.length), bars, "the table has the panel's figures");

    // From the dock the view opens beside the chat, without what the page was narrowed to.
    await open(1316, "en", "view=analysis&coai=1&rows=model&cols=day&model=m-gone");
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".coai-body .ai-dash-open"))`));
    await click(".coai-body .ai-dash-open");
    await waitFor(async () => (await at()).rows === "callerKey");
    const beside = await at();
    assert.deepEqual([beside.period, beside.cols, beside.model, beside.coai], ["7d", "none", undefined, "1"]);
    assert.equal(await evalIn(`Boolean(document.querySelector(".coai-body .ai-dash"))`), true, "the dock stays open");

    await open(390, "zh");
    await waitFor(() => evalIn<boolean>(chat));
    await click(".ai-steps > summary");
    assert.equal(
      await evalIn(
        `(() => { const s = document.getElementById("ai-scroll"); return s.scrollWidth - s.clientWidth; })()`,
      ),
      0,
    );
    await shot("open-in-view-390-zh-light");
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });
}
