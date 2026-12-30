import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { RawRequestRow } from "../../src/server/magpie.ts";
import { DARK_TK, makeMockRows } from "./fixtures.ts";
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
  setViewport,
  tmpDir,
  waitFor,
} from "./harness.ts";
import { darkTheme, dropPrefixed, fingers, prefixedRows, say, shot, tapOn, themes } from "./helpers.ts";

/**
 * A model's requests at $4 / $20 a million, cache reads at $0.20 and writes at $5: a dozen that read all their cache
 * held, and two sessions sent their 400,000 tokens again, one after a ten-minute pause, one on another account.
 */
function cacheRows(routeId: number, now: number): RawRequestRow[] {
  const row = (i: number, min: number, session: string, read: number, written: number, account = "one@example.com") => {
    const out = 200 + (i % 7) * 60;
    return {
      route_id: routeId + i,
      t: new Date(now - min * 60_000).toISOString(),
      provider: "claude",
      providerName: "Claude",
      providerAccount: account,
      agent: "claude-code",
      agentName: "Claude Code",
      callerKeyId: "k1",
      callerKeyName: "alpha-key",
      model: "e2e-cached-model",
      session,
      in: 4,
      out,
      cache_read: read,
      cache_write: written,
      cost: (4 + 1.25 * written) * 4e-6 + out * 20e-6 + read * 0.2e-6,
      priced: true,
      status: 200,
      ms: 2000,
    };
  };
  return [
    ...Array.from({ length: 12 }, (_, i) => row(i, 300 - i, "e2e-steady", 20_000 + i * 700, 500 + (i % 3) * 90)),
    row(12, 200, "e2e-paused", 380_000, 20_000),
    row(13, 190, "e2e-paused", 0, 401_000),
    row(14, 100, "e2e-moved", 380_000, 20_000),
    row(15, 98, "e2e-moved", 0, 401_000, "two@example.com"),
    row(16, 97, "e2e-steady", 30_000, 500),
  ];
}

export function registerUsageTests(): void {
  test("Usage says what was paid again for cached context, by cause with what to do, and leads to the sessions that lost the most; a range that lost nothing says so", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    ledger.merge(cacheRows(88_000, now));
    // Ranges no other test asks for: the service keeps what it worked out for one a few minutes.
    const url = (hours: number, more = "") =>
      `http://127.0.0.1:${pluginPort}/?view=usage&period=hours&hours=${hours}&model=e2e-cached-model${more}`;
    try {
      for (const [width, hours, more] of [
        [1316, 31, "&lang=en&theme=light"],
        [390, 32, `&lang=zh&theme=dark&tk=${encodeURIComponent(DARK_TK)}`],
      ] as const) {
        await setViewport(width, 900, width < 600);
        await goto(url(hours, more));
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".loss-cause"))`));
        // Folded, a cause is a line; opened, it says what to do.
        assert.equal(await evalIn<number>(`document.querySelectorAll(".loss-advice").length`), 0);
        const advice: string[] = [];
        for (const i of [0, 1]) {
          await evalIn(`document.querySelectorAll(".loss-cause")[${i}].click()`);
          await waitFor(() =>
            evalIn<boolean>(
              `document.querySelectorAll(".loss-causes > li")[${i}].querySelector(".loss-advice") !== null`,
            ),
          );
          advice.push(await evalIn<string>(`document.querySelector(".loss-advice").innerText`));
        }
        const card = await evalIn<{ sum: string; causes: string[][]; wide: boolean }>(`(() => {
          const card = document.querySelector(".loss-card");
          return {
            sum: card.querySelector(".loss-sum b").innerText,
            causes: [...card.querySelectorAll(".loss-causes > li")].map((x) =>
              [".loss-name", ".loss-cost"].map((c) => x.querySelector(c).innerText)),
            wide: card.scrollWidth > card.clientWidth,
          };
        })()`);
        // 400,000 tokens written at $5 a million where reading them costs $0.20, twice.
        assert.equal(card.sum, "$3.84");
        assert.deepEqual(
          card.causes.map((c) => c[1]),
          ["$1.92", "$1.92"],
        );
        assert.equal(card.wide, false);
        const names = card.causes.map((c) => c[0]).sort();
        if (width === 1316) {
          assert.deepEqual(names, [
            "Moved to another account while the last one still served",
            "Paused for over 5 minutes, and the cache lapsed",
          ]);
          assert.match(
            advice.join("\n"),
            /saved ≈ \$1\.92 and cost ≈ \$[\d.]+ more to write: set ENABLE_PROMPT_CACHING_1H=1/,
          );
          assert.match(advice.join("\n"), /Each account has a cache of its own/);
        } else assert.deepEqual(names, ["停顿超过 5 分钟，缓存过期", "换到了别的账号，而原账号仍可用"].sort());
        await shot(`cache-loss-${width}`);
      }
      await evalIn(`(() => {
        const cause = [...document.querySelectorAll(".loss-cause")].find((x) => x.innerText.includes("5 分钟"));
        if (cause.getAttribute("aria-expanded") === "false") cause.click();
      })()`);
      await waitFor(() =>
        evalIn<boolean>(
          `Boolean(document.querySelector(".loss-cause[aria-expanded=true] ~ .loss-sessions .loss-session")) && document.querySelector(".loss-cause[aria-expanded=true]").innerText.includes("5 分钟")`,
        ),
      );
      await evalIn(`document.querySelector(".loss-session").click()`);
      await waitFor(() => evalIn<boolean>(`location.search.includes("view=requests")`));
      assert.match(
        await evalIn<string>("location.search"),
        /mode=sessions&?.*sid=e2e-paused|sid=e2e-paused.*mode=sessions/,
      );

      await setViewport(1316, 900, false);
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=usage&period=hours&hours=33&session=e2e-steady&lang=en&theme=light`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".loss-none"))`));
      assert.match(await evalIn<string>(`document.querySelector(".loss-none").innerText`), /^Nothing/);
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      ledger.drop(now - 24 * 3600_000, now + 1, routeIn(88_000, 88_100));
    }
  });

  test("the cost tile's popover projects the month's spend to its end on one line, and says what the projection rests on", async () => {
    clearErrors();
    for (const [width, lang, words] of [
      [820, "en", /^Month-end ≈ \$[\d,.]+$/],
      [1280, "zh", /^预计月底 ≈ \$[\d,.]+$/],
    ] as const) {
      await setViewport(width, 900, false);
      await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=${lang}&theme=light`);
      await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".kpi-card").length === 5`));
      await evalIn(`document.querySelector(".kpi-card .kpi-open").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".kpi-pop .kpi-pop-note"))`));
      const pop = await evalIn<{ text: string; note: string; lines: number }>(`(() => {
        const pop = document.querySelector(".kpi-pop");
        const line = [...pop.querySelectorAll("li .kv")].find((x) => /≈/.test(x.textContent));
        // the line's label and figure are flex items, each one box however many lines it takes; their text's own
        // boxes give the lines
        const tops = new Set();
        const walk = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
        for (let n = walk.nextNode(); n; n = walk.nextNode()) {
          if (!n.textContent.trim()) continue;
          const text = document.createRange();
          text.selectNodeContents(n);
          for (const r of text.getClientRects()) tops.add(Math.round(r.top));
        }
        return { text: line.textContent, note: pop.querySelector(".kpi-pop-note").textContent, lines: tops.size };
      })()`);
      assert.match(pop.text, words, `${width}`);
      assert.match(pop.note, lang === "en" ? /so far this month.* days left at .* a day/ : /本月至今.*剩余.*日均/);
      assert.equal(pop.lines, 1, `${width}: ${JSON.stringify(pop)}`);
    }
    assert.deepEqual(pageErrors, []);
  });

  test("Usage's cache hit tile opens each model's cache figures in Analysis, the lowest hit rate first", async () => {
    clearErrors();
    await setViewport(1280, 800, false);
    await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=light`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".kpi-link"))`));
    await evalIn(`document.querySelector(".kpi-link").click()`);
    await waitFor(() =>
      evalIn<boolean>(`/view=analysis/.test(location.search) && Boolean(document.querySelector(".aa-table tbody tr"))`),
    );
    const q = new URLSearchParams(await evalIn<string>(`location.search`));
    assert.deepEqual(
      ["rows", "cols", "metric", "sort", "period"].map((k) => q.get(k)),
      ["model", "none", "hitRate", "total", "7d"],
    );
    assert.deepEqual(
      await evalIn<string[]>(
        `[...document.querySelectorAll(".aa-table > .scroll thead th")].map((th) => th.textContent)`,
      ),
      ["Model", "Cache hit", "Change", "Trend", "Cache read", "Cache write", "Read/write", "Cost"],
    );
    assert.equal(
      await evalIn<string>(`document.querySelector(".aa-table > .scroll th[aria-sort=ascending]")?.textContent || ""`),
      "Cache hit",
    );
    assert.deepEqual(pageErrors, []);
  });

  test("hovering the trend ranking highlights its bars without re-rendering the rest of Usage", async () => {
    assert.ok(cdp);
    await setViewport(1280, 800, false);
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#trend-ranking .quota[data-series]"))`));
    // The view's request counts go through fmtCount, the one caller of toLocaleString with a locale alone; the
    // chart does not call it.
    await evalIn(`(() => {
      window.__counts = 0;
      const own = Number.prototype.toLocaleString;
      Number.prototype.toLocaleString = function (...args) {
        if (args.length === 1) window.__counts++;
        return own.apply(this, args);
      };
    })()`);
    const at = await evalIn<{ x: number; y: number }>(`(() => {
      const r = document.querySelector("#trend-ranking .quota[data-series]").getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x, y: at.y }, pageSession);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#trend.dimming rect.seg-bar.lit"))`));
    assert.equal(await evalIn<number>(`window.__counts`), 0, "Usage re-rendered on hover");
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5 }, pageSession);
    await waitFor(() => evalIn<boolean>(`!document.querySelector("#trend.dimming")`));
  });

  test("the trend splits by a dimension under More through the URL, and a quick dimension takes the split back without a reload", async () => {
    await setViewport(1280, 800, false);
    clearErrors();
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#trend-ranking .quota[data-series]"))`));
    await evalIn(`window.__ALIVE = 1`);
    const series = `[...document.querySelectorAll("#trend-ranking .quota[data-series]")].map((x) => x.dataset.series)`;
    const more = `document.querySelector(".trend-card .segs button[aria-haspopup]")`;
    await evalIn(`${more}.click()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".pop [role=option]"))`));
    await evalIn(
      `[...document.querySelectorAll(".pop [role=option]")].find((x) => x.textContent.includes("Reasoning effort")).click()`,
    );
    await waitFor(() =>
      evalIn<boolean>(`location.search.includes("trend=effort") && ${series}.join() === "high,medium"`),
    );
    assert.deepEqual(
      await evalIn(
        `({ label: ${more}.textContent, on: ${more}.classList.contains("on"), pressed: ${more}.parentElement.querySelectorAll(".on").length })`,
      ),
      { label: "Reasoning effort", on: true, pressed: 1 },
    );

    await evalIn(
      `[...document.querySelectorAll(".trend-card .segs button")].find((b) => b.textContent === "Model").click()`,
    );
    await waitFor(() =>
      evalIn<boolean>(
        `!location.search.includes("trend=") && location.search.includes("td=model") && ${series}.includes("claude-opus-5-5")`,
      ),
    );
    assert.equal(await evalIn(`${more}.textContent`), "More");
    assert.equal(await evalIn(`window.__ALIVE`), 1);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("the trend stands over what is usual, and split by subagent names each with the session it was started in, which it opens", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now() - 5 * 60_000;
    const row = (id: number, days: number, cost: number, subagent = "") => ({
      ...makeMockRows()[0],
      t: new Date(now - days * 86400_000 + (id % 10)).toISOString(),
      route_id: id,
      session: "sess-asked-01",
      subagent,
      cost,
    });
    const rows = [
      ...Array.from({ length: 14 }, (_, k) => row(9200 + k, k + 1, 0.5)),
      row(9220, 0, 4, "sub-net-1"),
      row(9221, 0, 2, "sub-net-2-without-a-note"),
    ];
    const notes = path.join(tmpDir, "sess-asked-01", "subagents");
    fs.mkdirSync(notes, { recursive: true });
    const task = "Find the leak in the net and every knot around it";
    fs.writeFileSync(path.join(notes, "agent-sub-net-1.meta.json"), JSON.stringify({ description: task }));
    const { oldest } = ledger;
    ledger.oldest = new Date(now - 60 * 86400_000).toISOString().slice(0, 10);
    ledger.merge(rows);
    const item = (id: string) => `document.querySelector('#trend-ranking [data-series="${id}"]')`;
    try {
      for (const [width, lang, look] of [
        [1280, "en", themes[1][1]],
        [390, "zh", themes[0][1]],
      ] as const) {
        await setViewport(width, 900, width < 500);
        await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=24h&trend=subagent&lang=${lang}&${look}`);
        await waitFor(() => evalIn<boolean>(`${item("sub-net-1")}?.textContent.includes(${JSON.stringify(task)})`));
        const got = await evalIn<{ places: string[]; second: string; over: number; bands: number; wide: number }>(`({
          places: [...document.querySelectorAll("#trend-ranking button.quota-place")].map((x) => x.textContent),
          second: ${item("sub-net-2-without-a-note")}.querySelector(".quota-name").textContent,
          over: document.querySelectorAll("#trend .over-usual").length,
          bands: document.querySelectorAll("#trend .usual-band").length,
          wide: document.documentElement.scrollWidth - innerWidth,
        })`);
        assert.deepEqual(got.places, ["Mend the harbour nets", "Mend the harbour nets"]);
        assert.equal(got.second, "sub-net-");
        assert.ok(got.over >= 1 && got.bands >= 20, JSON.stringify(got));
        assert.ok(got.wide <= 0, `${width}: the page is ${got.wide}px too wide`);
        const note = await evalIn<string>(`document.querySelector(".usual-note").textContent`);
        const words =
          lang === "en"
            ? /above the usual .* 2 subagents came to \$6\.00 \(\d+%\), all in the session “Mend the harbour nets”\./
            : /高于平时同一时段.*2 个子 Agent 共 \$6\.00（\d+%），都来自会话「Mend the harbour nets」。/;
        assert.match(note, words);
        await shot(`trend-subagents-${width}`);
      }

      await setViewport(1280, 900, false);
      await evalIn(`${item("sub-net-1")}.querySelector("button.quota-place").click()`);
      await waitFor(() =>
        evalIn<boolean>(
          `new URLSearchParams(location.search).get("sid") === "sess-asked-01" && Boolean(document.querySelector(".sp-convo"))`,
        ),
      );
      await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=24h&trend=subagent&${darkTheme}`);
      await waitFor(() => evalIn<boolean>(`Boolean(${item("sub-net-1")})`));
      await evalIn(`${item("sub-net-1")}.click()`);
      await waitFor(() =>
        evalIn<boolean>(
          `new URLSearchParams(location.search).get("subagent") === "sub-net-1" && document.querySelector(".view-bar .chip")?.textContent.includes(${JSON.stringify(task)})`,
        ),
      );
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      ledger.oldest = oldest;
      ledger.drop(now - 15 * 86400_000, now + 1000, routeIn(9200, 9222));
      fs.rmSync(path.join(tmpDir, "sess-asked-01"), { recursive: true, force: true });
    }
  });

  test("a trend ranking value with a comma filters to that value alone", async () => {
    assert.ok(ledger);
    await setViewport(1280, 800, false);
    clearErrors();
    const t = Date.now() - 5 * 60_000;
    ledger.merge([{ ...makeMockRows()[0], t: new Date(t).toISOString(), route_id: 9100, stop: "tool_use,pause" }]);
    const series = `[...document.querySelectorAll("#trend-ranking .quota[data-series]")].map((x) => x.dataset.series)`;
    try {
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&trend=stop&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
      );
      await waitFor(() => evalIn<boolean>(`${series}.includes("tool_use,pause")`));
      await evalIn(`document.querySelector('#trend-ranking [data-series="tool_use,pause"]').click()`);
      await waitFor(() =>
        evalIn<boolean>(
          `new URLSearchParams(location.search).get("stop") === "tool_use\\\\,pause" && ${series}.join("|") === "tool_use,pause"`,
        ),
      );
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      const tb = ledger.rows;
      ledger.drop(t, t + 1, (i) => tb.routeId[i] === 9100);
    }
  });

  test("Usage KPI tiles follow magpie's Usage tiles, and a range without requests shows one message instead, on Overview too, with no notice of magpie's first record unless the range reaches into it", async () => {
    await setViewport(1280, 800, false);
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".kpi-card"))`));
    const tile = await evalIn<{ size: string; first: string }>(`(() => {
      const card = document.querySelector(".kpi-card");
      return { size: getComputedStyle(card.querySelector(".kpi-value")).fontSize, first: card.firstElementChild.className };
    })()`);
    assert.deepEqual(tile, { size: "20px", first: "kpi-value" });

    const day = new Date(Date.now() - 30 * 86400_000).toLocaleDateString("sv");
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=usage&period=custom&from=${day}&to=${day}&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".kpis"))`));
    const empty = await evalIn<{ tiles: number; text: string; cards: number }>(`({
      tiles: document.querySelectorAll(".kpi-card").length,
      text: document.querySelector(".kpis.empty")?.innerText || "",
      cards: document.querySelectorAll(".view-stage > .subscription-card, .view-stage .cols").length,
    })`);
    assert.deepEqual(empty, {
      tiles: 0,
      text: "No requests in this time range\nPick a longer range or clear the filters.",
      cards: 0,
    });
    // The stub's magpie has nothing before today: a range wholly before that has no part the notice could speak of.
    const noticeText = `document.querySelector(".notice")?.textContent || ""`;
    assert.equal(await evalIn<string>(noticeText), "");

    await goto(
      `http://127.0.0.1:${pluginPort}/?view=overview&period=custom&from=${day}&to=${day}&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".hub-usage .ai-vis-kpis"))`));
    const hub = await evalIn<{ empty: string; trend: boolean; notice: string }>(`({
      empty: document.querySelector(".hub-usage-empty")?.textContent || "",
      trend: Boolean(document.querySelector(".hub-usage .ai-vis-trend")),
      notice: ${noticeText},
    })`);
    assert.deepEqual(hub, { empty: "No requests in this time range", trend: false, notice: "" });

    // A range reaching from before magpie's first record into it is cut by magpie, not by retention.
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=usage&period=custom&from=${day}&to=${new Date().toLocaleDateString("sv")}&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".kpi-card"))`));
    assert.match(
      await evalIn<string>(noticeText),
      /^magpie has no request records before \d{4}-\d{2}-\d{2}, so this range only includes data from then on\.$/,
    );
  });

  test("Usage KPI tiles keep one row height whatever period is picked, each ending in a one-line comparison or its empty line, so a period picked by keyboard that loads slowly moves nothing when it lands", async () => {
    assert.ok(cdp);
    const client = cdp;
    clearErrors();
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const pageUrl = (period: string) =>
      `http://127.0.0.1:${pluginPort}/?view=usage&period=${period}&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`;
    const ready = () =>
      waitFor(() =>
        evalIn<boolean>(
          `document.querySelectorAll(".kpi-card").length === 5 && !document.querySelector("[aria-busy=true], .view-stage.loading")`,
        ),
      );
    for (const width of [820, 1280]) {
      await setViewport(width, 900, false);
      const rows: string[] = [];
      for (const period of ["7d", "today", "24h", "all"]) {
        await goto(pageUrl(period));
        await ready();
        const got = await evalIn<{ row: number; feet: string[] }>(`({
          row: Math.round(document.querySelector(".kpis").getBoundingClientRect().height),
          feet: [...document.querySelectorAll(".kpi-card")].map((card) => {
            const foot = card.lastElementChild;
            if (!foot.classList.contains("kpi-foot")) return "no foot: " + foot.className;
            const vs = foot.querySelector(".kpi-vs");
            if (!vs) return foot.childElementCount ? "foot without text" : foot.getAttribute("aria-hidden");
            const full = vs.querySelector(".kpi-vs-full");
            // a flex item is one box however many lines its text takes; the text's own boxes give the lines
            const text = document.createRange();
            text.selectNodeContents(vs);
            const lines = new Set([...text.getClientRects()].map((r) => Math.round(r.top))).size;
            return full?.textContent === vs.title && lines === 1 ? "one line" : "wraps: " + vs.textContent;
          }),
        })`);
        const want = period === "all" ? "true" : "one line";
        assert.ok(
          got.feet.every((f) => f === want || f === "true"),
          `${width} ${period}: ${got.feet}`,
        );
        rows.push(`${period}:${got.row}`);
      }
      const first = rows[0].split(":")[1];
      assert.deepEqual(
        rows,
        rows.map((r) => `${r.split(":")[0]}:${first}`),
        `${width}px: the KPI row's height changes with the period`,
      );
    }

    await setViewport(1280, 900, false);
    await goto(pageUrl("7d"));
    await ready();
    harness.onFetchPaused = (requestId, sid) => {
      setTimeout(() => void client.send("Fetch.continueRequest", { requestId }, sid).catch(() => {}), 800);
    };
    await client.send(
      "Fetch.enable",
      { patterns: [{ urlPattern: "*format=json*", requestStage: "Request" }] },
      pageSession,
    );
    try {
      await evalIn(
        `window.__shifts = []; new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__shifts.push({ t: e.startTime, v: e.value, input: e.hadRecentInput, moved: e.sources.map((s) => s.node?.className || "").join() }); }).observe({ type: "layout-shift" })`,
      );
      await evalIn(
        `[...document.querySelectorAll(".view-bar .segs .opt")].find((b) => b.textContent === "Today").focus()`,
      );
      const t0 = await evalIn<number>(`performance.now()`);
      for (const type of ["keyDown", "keyUp"]) {
        await client.send(
          "Input.dispatchKeyEvent",
          { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: type === "keyDown" ? "\r" : undefined },
          pageSession,
        );
      }
      await waitFor(() => evalIn<boolean>(`new URLSearchParams(location.search).get("period") === "today"`), 8000);
      await ready();
      await sleep(300);
      // Shifts later than 500ms after the key count against the page; the tiles' row and the trend card under it
      // must not be among them. Rows of tables further down change with the data and are not checked here.
      const late = await evalIn<{ t: number; v: number; moved: string }[]>(
        `window.__shifts.filter((s) => s.t > ${t0} + 500 && !s.input && /\\b(kpis|trend-card)\\b/.test(s.moved))`,
      );
      assert.deepEqual(late, []);
    } finally {
      harness.onFetchPaused = (requestId, sid) => {
        void client.send("Fetch.continueRequest", { requestId }, sid).catch(() => {});
      };
      await client.send("Fetch.disable", {}, pageSession);
    }
    assert.deepEqual(pageErrors, []);
  });

  test("TTFT p95 shows beside its average: the Usage tile's sub-line, whole on one line, with the duration's p95 in the tile's popover, in the request and selected cell figures, and as a column of the analysis table", async () => {
    clearErrors();
    const url = (q: string) =>
      `http://127.0.0.1:${pluginPort}/?${q}&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`;
    // The text of each of `sel`'s figures, and the lines its text takes
    const figures = (sel: string) => `[...document.querySelectorAll(${JSON.stringify(sel)})].map((f) => {
      const tops = new Set();
      const walk = document.createTreeWalker(f, NodeFilter.SHOW_TEXT);
      for (let n = walk.nextNode(); n; n = walk.nextNode()) {
        if (!n.textContent.trim()) continue;
        const text = document.createRange();
        text.selectNodeContents(n);
        for (const r of text.getClientRects()) tops.add(Math.round(r.top));
      }
      return f.textContent + " " + tops.size;
    })`;
    for (const width of [820, 1000, 1280]) {
      await setViewport(width, 800, false);
      await goto(url("view=usage&period=7d"));
      await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".kpi-card").length === 5`));
      const sub = await evalIn<string[]>(figures(".kpi-card:nth-child(5) .kpi-sub .kv"));
      assert.equal(sub.length, 1, `${width}: ${sub}`);
      assert.match(sub[0], /^TTFT p95 \S.* 1$/, `${width}: the p95 figure is split`);
      await evalIn(`document.querySelectorAll(".kpi-open")[4].click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".kpi-pop li"))`));
      const pop = await evalIn<string[]>(figures(".kpi-pop li .kv"));
      for (const name of ["TTFT p95", "Duration p95"]) {
        assert.ok(
          pop.some((x) => x.startsWith(`${name} `) && x.endsWith(" 1")),
          `${width}: ${name} whole on one line in ${pop}`,
        );
      }
    }
    await setViewport(1280, 800, false);
    await goto(url("view=requests&period=7d&mode=records"));
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".acct-stats"))`));
    assert.match(
      await evalIn<string>(`document.querySelector(".acct-stats").innerText.replace(/\\s+/g, " ")`),
      /TTFT · p95 \d/,
    );
    await goto(url("view=analysis&period=7d&rows=model&cols=none&metric=avgTtft"));
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-table tbody tr"))`));
    const heads = await evalIn<string[]>(
      `[...document.querySelectorAll(".aa-table > .scroll thead th")].map((th) => th.textContent.trim() + "|" + th.title)`,
    );
    const at = heads.indexOf("TTFT p95|TTFT p95");
    assert.deepEqual(
      heads.slice(1, at + 1).map((h) => h.split("|")[0]),
      ["TTFT", "Change", "Trend", "TTFT p95"],
      "the p95 beside the average, after its change and trend",
    );
    // A selected cell's figures, as the request figures
    await goto(url("view=analysis&period=7d&rows=callerKey&cols=model"));
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("td.heat.aa-cell"))`));
    await evalIn(`document.querySelector("td.heat.aa-cell").click()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-detail .aa-more"))`));
    await evalIn(`document.querySelector(".aa-detail .aa-more").click()`);
    const cellStats = await waitFor(() =>
      evalIn<string>(`document.querySelector(".aa-detail .aa-figs-more")?.innerText.replace(/\\s+/g, " ") || ""`),
    );
    assert.match(cellStats, /p95 \d.* TTFT/);
    assert.deepEqual(pageErrors, []);
  });

  test("on a phone the stacked bar charts of Usage and Failures keep their x labels inside the chart at every width", async () => {
    await setViewport(390, 844, true);
    clearErrors();
    for (const [view, chart] of [
      ["usage", "#trend"],
      ["anomalies", "#fail-trend"],
    ]) {
      // 21 hourly columns: at a phone's width the last one is labelled
      await goto(`http://127.0.0.1:${pluginPort}/?view=${view}&period=hours&hours=20&${darkTheme}`);
      await waitFor(() =>
        evalIn<boolean>(`Boolean(document.querySelector("${chart} > svg text[text-anchor=middle]"))`),
      );
      for (const width of [0, ...Array.from({ length: 26 }, (_, i) => 320 + i * 4)]) {
        if (width) {
          await evalIn(`document.querySelector("${chart}").style.width = "${width}px"`);
          await new Promise((r) => setTimeout(r, 60));
        }
        const out = await evalIn<string[]>(`(() => {
          const svg = document.querySelector("${chart} > svg");
          const s = svg.getBoundingClientRect();
          return [...svg.querySelectorAll("text[text-anchor=middle]")]
            .map((t) => ({ text: t.textContent, r: t.getBoundingClientRect() }))
            .filter(({ r }) => r.left < s.left - 0.5 || r.right > s.right + 0.5)
            .map(({ text, r }) => text + " at " + r.left.toFixed(1) + "-" + r.right.toFixed(1) + " in " + s.left.toFixed(1) + "-" + s.right.toFixed(1));
        })()`);
        assert.deepEqual(out, [], `${view}, a chart ${width || "as laid out"}${width ? "px wide" : ""}`);
      }
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  /** Each shown ranking table: its header's shown names, its rows' counts of shown cells, those not whole in its box. */
  const rankTables = `[...document.querySelectorAll(".view-stage .tbl.phone-list")].filter((t) => t.offsetWidth).map((tbl) => {
    const box = tbl.querySelector(":scope > .scroll");
    const b = box.getBoundingClientRect();
    const shown = (c) => c.getClientRects().length > 0;
    const rows = [...box.querySelectorAll(":scope > table > tbody > tr:not(.sub, .empty-row)")];
    return {
      head: [...box.querySelectorAll(":scope > table > thead > tr > th")].filter(shown).map((th) => th.textContent.trim()),
      cells: [...new Set(rows.map((r) => [...r.cells].filter(shown).length))],
      out: rows.flatMap((r) => [...r.cells].filter(shown).filter((c) => {
        const x = c.getBoundingClientRect();
        return x.left < b.left - 1 || x.right > b.right + 1;
      }).map((c) => c.textContent.trim().slice(0, 24))),
      scrolls: box.scrollWidth > box.clientWidth + 1,
      // each shown column's widest cell, which tells a failure what widened the table
      widest: [...box.querySelectorAll(":scope > table > thead > tr > th")].filter(shown).map((th) => {
        const cells = rows.map((r) => r.cells[th.cellIndex]).filter(Boolean);
        const w = cells.reduce((a, c) => (c.offsetWidth > a.offsetWidth ? c : a), th);
        return w.offsetWidth + " " + w.textContent.trim().slice(0, 40);
      }),
    };
  })`;
  /** The names of the figures an open row lists on a phone, and those that reach past the table's box. */
  const phoneFigs = `(() => {
    const figs = document.querySelector(".view-stage tr.sub .phone-figs");
    if (!figs || !figs.getClientRects().length) return null;
    const edge = figs.closest(".scroll").getBoundingClientRect().right;
    return {
      names: [...figs.querySelectorAll("dt")].map((x) => x.textContent),
      past: [...figs.querySelectorAll("dd")].filter((x) => x.getBoundingClientRect().right > edge + 1).map((x) => x.textContent),
    };
  })()`;

  test("on a phone a ranking table's every row shows its name and the figure the table ranks by, whole on the screen, and an open row lists the other figures; above a phone every column shows; light and dark, in English and Chinese", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    // and a key with a long name, whose slow, costly requests head the log by every figure: the name meets its cap
    const long = prefixedRows(now)
      .slice(0, 3)
      .map((x, i) => ({
        ...x,
        route_id: 70040 + i,
        callerKeyId: "k-nightly",
        callerKeyName: "Nightly evaluation runner key",
        in: 300_000,
        cache_write: 90_000,
        ms: 9800,
        ttft_ms: 2400,
        cost: 9,
      }));
    ledger.merge([...prefixedRows(now), ...long]);
    const ready = (sel: string) =>
      waitFor(() =>
        evalIn<boolean>(
          `Boolean(document.querySelector(${JSON.stringify(sel)})) && !document.querySelector("[aria-busy=true]")`,
        ),
      );
    const openFirst = async (rowSel: string) => {
      await evalIn(`document.querySelector(${JSON.stringify(rowSel)}).click()`);
      return waitFor(() => evalIn<{ names: string[]; past: string[] } | null>(phoneFigs));
    };
    try {
      await setViewport(390, 844, true);
      for (const [theme, tk] of themes) {
        for (const lang of ["en", "zh"]) {
          const at = `${theme} ${lang}`;
          const say1 = (x: string) => say(lang, x);
          const url = (q: string) => `http://127.0.0.1:${pluginPort}/?${q}&period=7d&lang=${lang}&${tk}`;
          const expectTables = async (q: string, heads: string[][]) => {
            const tables =
              await evalIn<{ head: string[]; cells: number[]; out: string[]; scrolls: boolean; widest: string[] }[]>(
                rankTables,
              );
            assert.deepEqual(
              tables.map((x) => x.head),
              heads.map((h) => h.map(say1)),
              `${at} ${q}`,
            );
            for (const x of tables) {
              assert.deepEqual(
                [x.cells, x.out, x.scrolls],
                [[x.head.length], [], false],
                `${at} ${q} ${x.head}; widest cells ${x.widest.join(" | ")}`,
              );
            }
          };

          await goto(url("view=usage"));
          await ready("#key-tbody tr[aria-expanded]");
          await expectTables("usage", [["Gateway key", "Cost"]]);
          const keyFigs = await openFirst("#key-tbody tr[aria-expanded]");
          assert.deepEqual(
            keyFigs,
            {
              names: ["Share", "Per day", "Requests", "Cost/req", "Tokens", "Cache hit", "Failed", "Model"].map(say1),
              past: [],
            },
            at,
          );
          await ready("#key-tbody tr.sub .tbl");
          await expectTables("an open key", [["Gateway key", "Cost"]]);

          for (const [sort, col] of [
            ["cost", "Cost"],
            ["calls", "Requests"],
            ["maxContext", "Context"],
            ["recent", "Cost"],
          ]) {
            await goto(url(`view=requests&mode=sessions&sort=${sort}`));
            await ready(".view-stage tr.req-row");
            const [list] = await evalIn<{ head: string[]; cells: number[]; out: string[]; scrolls: boolean }[]>(
              rankTables.replace(".phone-list", ".sess-table").replace("tr:not(.sub, .empty-row)", "tr.req-row"),
            );
            assert.deepEqual(
              [list.head, list.cells, list.out, list.scrolls],
              [["Session", col].map(say1), [2], [], false],
              `${at} sessions by ${sort}`,
            );
          }

          for (const [sort, col] of [
            ["recent", "Cost"],
            ["cost", "Cost"],
            ["ms", "Duration"],
            ["ttft", "TTFT"],
            ["cw", "write"],
            ["in", "Input"],
          ]) {
            await goto(url(`view=requests&mode=records&sort=${sort}`));
            await ready(".view-stage tr.req-row");
            await expectTables(`requests by ${sort}`, [["Time", "Status", "Gateway key", col]]);
          }
          const reqFigs = await openFirst(".view-stage tr.req-row");
          assert.deepEqual(
            reqFigs,
            {
              names: ["Model", "Provider & account", "Tokens", "Cost", "TTFT / duration", "Ended"].map(say1),
              past: [],
            },
            at,
          );
          await shot(`phone-rank-requests-390-${theme}-${lang}`);

          // The analysis keeps each row's name and total at the left of its box, which scrolls the other columns
          await goto(url("view=analysis"));
          await ready(".view-stage .aa-table tbody tr");
          const pivot = await evalIn<string[]>(`(() => {
            const box = document.querySelector(".view-stage .aa-table > .scroll");
            const b = box.getBoundingClientRect();
            return [...box.querySelectorAll("tbody tr:not(.sub, .aa-fold, .empty-row)")].flatMap((r) =>
              [r.cells[0], r.cells[1]].filter((c) => c.getBoundingClientRect().right > b.right + 1).map((c) => c.textContent));
          })()`);
          assert.deepEqual(pivot, [], `${at} analysis`);
        }
      }
      await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=light`);
      await ready("#key-tbody tr[aria-expanded]");
      await shot("phone-rank-usage-390-light-en");

      // Above a phone's width the tables keep every column and the open row no list
      await setViewport(1316, 900, false);
      await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=light`);
      await ready("#key-tbody tr[aria-expanded]");
      assert.deepEqual(
        (await evalIn<{ head: string[] }[]>(rankTables)).map((x) => x.head.length),
        [10],
      );
      await evalIn(`document.querySelector("#key-tbody tr[aria-expanded]").click()`);
      await ready("#key-tbody tr.sub .phone-figs");
      assert.equal(
        await evalIn(`getComputedStyle(document.querySelector("#key-tbody tr.sub .phone-figs")).display`),
        "none",
      );
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      dropPrefixed(now);
    }
  });

  test("on a phone Usage's key ranking picks the column it ranks by in a group of its own, and that column's header reverses the order, in English and Chinese", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    ledger.merge(prefixedRows(now));
    interface Ranking {
      group: { label: string; names: string[]; on: string | null } | null;
      head: string[];
      order: string | null;
      values: number[];
    }
    const ranking = `(() => {
      const box = document.querySelector("#key-tbody").closest(".scroll");
      const shown = (c) => c.getClientRects().length > 0;
      const heads = [...box.querySelectorAll(":scope > table > thead > tr > th")].filter(shown);
      const kept = heads.at(-1);
      const segs = document.querySelector(".view-stage .segs.phone-sort");
      return {
        group: segs && shown(segs) ? {
          label: segs.getAttribute("aria-label"),
          names: [...segs.querySelectorAll("button")].map((b) => b.textContent),
          on: segs.querySelector("button[aria-pressed=true]")?.textContent ?? null,
        } : null,
        head: heads.map((th) => th.textContent.trim()),
        order: kept.getAttribute("aria-sort"),
        values: [...box.querySelectorAll(":scope > table > tbody > tr:not(.sub, .empty-row)")].map((r) =>
          Number(r.cells[kept.cellIndex].textContent.replace(/[^0-9.]/g, ""))),
      };
    })()`;
    const sorted = (xs: number[], desc: boolean) =>
      xs.every((x, i) => i === 0 || (desc ? xs[i - 1] >= x : xs[i - 1] <= x));
    try {
      for (const lang of ["en", "zh"]) {
        const say1 = (x: string) => say(lang, x);
        await setViewport(390, 844, true);
        await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=${lang}&theme=light`);
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#key-tbody tr[aria-expanded]"))`));
        const first = await evalIn<Ranking>(ranking);
        assert.deepEqual(
          [first.group, first.head, first.order],
          [
            {
              label: say1("Sort by"),
              names: ["Cost", "Share", "Requests", "Cost/req", "Tokens", "Cache hit", "Failed"].map(say1),
              on: say1("Cost"),
            },
            [say1("Gateway key"), say1("Cost")],
            "descending",
          ],
          lang,
        );
        await evalIn(
          `[...document.querySelectorAll(".view-stage .segs.phone-sort button")].find((b) => b.textContent === ${JSON.stringify(say1("Requests"))}).click()`,
        );
        await waitFor(() => evalIn<boolean>(`${ranking}.head[1] === ${JSON.stringify(say1("Requests"))}`));
        const byCalls = await evalIn<Ranking>(ranking);
        assert.deepEqual([byCalls.group?.on, byCalls.order], [say1("Requests"), "descending"], lang);
        assert.ok(byCalls.values.length > 1 && sorted(byCalls.values, true), `${lang}: ${byCalls.values}`);
        // The kept column's header, a button on a phone too, reverses the order
        await evalIn(
          `document.querySelector("#key-tbody").closest(".scroll").querySelector("thead th[aria-sort] button").click()`,
        );
        await waitFor(() => evalIn<boolean>(`${ranking}.order === "ascending"`));
        const back = await evalIn<Ranking>(ranking);
        assert.deepEqual([back.group?.on, back.head[1]], [say1("Requests"), say1("Requests")], lang);
        assert.ok(sorted(back.values, false), `${lang}: ${back.values}`);
        await evalIn(`document.querySelector("#key-tbody").closest(".subscription-card").scrollIntoView()`);
        await shot(`phone-key-sort-390-light-${lang}`);

        // Above a phone's width every header sorts the table, and the group is not drawn
        await setViewport(1316, 900, false);
        await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=${lang}&theme=light`);
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#key-tbody tr[aria-expanded]"))`));
        assert.equal((await evalIn<Ranking>(ranking)).group, null, lang);
      }
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      dropPrefixed(now);
    }
  });

  test("on a phone an open request offers the control its hidden cells hold, the log of its session, and a session's breakdown by the AI is in its head", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    ledger.merge(prefixedRows(now));
    // The names of the controls in the cells a phone hides, each once
    const hidden = `[...new Set([...document.querySelectorAll(".view-stage .tbl.phone-list > .scroll > table > tbody > tr:not(.sub, .empty-row)")].flatMap((r) =>
      [...r.cells].filter((c) => !c.getClientRects().length).flatMap((c) =>
        [...c.querySelectorAll("button, a[href], input, select, textarea, [role=button], [tabindex]")].map((x) =>
          x.getAttribute("aria-label") || x.textContent.trim()))))]`;
    const acts = `[...document.querySelectorAll(".view-stage tr.sub .phone-acts button")].filter((b) => b.getClientRects().length).map((b) => b.textContent.trim())`;
    const url = (q: string) => `http://127.0.0.1:${pluginPort}/?${q}&period=7d&lang=en&theme=light`;
    try {
      await setViewport(390, 844, true);
      await goto(url("view=usage"));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#key-tbody tr[aria-expanded]"))`));
      assert.deepEqual(await evalIn(hidden), [], "the key ranking");

      await goto(url("view=requests&mode=sessions&callerKey=k-admin"));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage tr.req-row"))`));
      assert.deepEqual(await evalIn(hidden), [], "sessions");
      const session = await evalIn<string>(`document.querySelector(".view-stage tr.req-row").dataset.sessRow`);
      await evalIn(`document.querySelector(".view-stage tr.req-row").click()`);
      await waitFor(() =>
        evalIn<boolean>(`Boolean(document.querySelector(".sp-top [aria-label='Break down with AI']"))`),
      );
      await evalIn(`document.querySelector(".sp-top [aria-label='Break down with AI']").click()`);
      await waitFor(
        () =>
          evalIn<boolean>(
            `(document.querySelector(".coai-body")?.textContent || "").includes(${JSON.stringify(`Help me break down session ${session}`)})`,
          ),
        8000,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#coai-fab:not(.is-running)"))`), 8000);
      await evalIn(`document.querySelector(".coai-head button[aria-label='Collapse']").click()`);
      await waitFor(() => evalIn<boolean>(`!document.querySelector("#coai-win")`));

      await goto(url("view=requests&mode=records&callerKey=k-admin"));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage tr.req-row"))`));
      const links = await evalIn<string[]>(hidden);
      assert.ok(links.length > 0 && links.every((x) => x.startsWith("74128d1c-")), `the log: ${links}`);
      await evalIn(`document.querySelector(".view-stage tr.req-row").click()`);
      await waitFor(() => evalIn<boolean>(`${acts}.length > 0`));
      assert.deepEqual(await evalIn(acts), ["View all requests in this session"], "an open request");
      await evalIn(`document.querySelector(".view-stage tr.sub").scrollIntoView({ block: "center" })`);
      await shot("phone-acts-records-390-light-en");
      const own = await evalIn<string>(`document.querySelector(".view-stage tr.req-row .sess-id").title`);
      await evalIn(`document.querySelector(".view-stage tr.sub .phone-acts button").click()`);
      await waitFor(() =>
        evalIn<boolean>(`new URLSearchParams(location.search).get("session") === ${JSON.stringify(own)}`),
      );
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      dropPrefixed(now);
    }
  });

  test("on a phone Usage's tables of models and a key's accounts scroll sideways with every column, the name held at the left and the cost whole beside it, in English and Chinese", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    ledger.merge(prefixedRows(now));
    interface Sideways {
      head: string[];
      first: string;
      costCut: string[];
      loose: string[];
    }
    // Each shown table but the key ranking: its shown headers, its first row's name cell, the rows whose cost runs
    // past the box at its start, and the rows whose name leaves the box's left edge once it is scrolled to its end.
    const sideways = `(async () => {
      const out = [];
      for (const tbl of document.querySelectorAll(".view-stage .tbl:not(.phone-list)")) {
        const box = tbl.querySelector(":scope > .scroll");
        if (!tbl.offsetWidth || !box) continue;
        const b = box.getBoundingClientRect();
        const rows = [...box.querySelectorAll(":scope > table > tbody > tr:not(.sub, .empty-row)")];
        const head = [...box.querySelectorAll(":scope > table > thead > tr > th")].filter((c) => c.getClientRects().length).map((th) => th.textContent.trim());
        const costCut = rows.filter((r) => r.cells[1].getBoundingClientRect().right > b.right + 1).map((r) => r.cells[0].textContent.trim());
        box.scrollLeft = box.scrollWidth;
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const loose = rows.filter((r) => Math.abs(r.cells[0].getBoundingClientRect().left - b.left) > 6).map((r) => r.cells[0].textContent.trim());
        box.scrollLeft = 0;
        out.push({ head, first: rows[0]?.cells[0].innerText ?? "", costCut, loose });
      }
      return out;
    })()`;
    const check = (tables: Sideways[], names: string[], at: string) => {
      const picked = tables.filter((x) => names.includes(x.head[0]));
      assert.deepEqual(
        picked.map((x) => x.head[0]),
        names,
        `${at}: ${JSON.stringify(tables.map((x) => x.head))}`,
      );
      for (const x of picked) {
        assert.ok(x.head.length > 2, `${at} ${x.head}: every column`);
        assert.deepEqual([x.costCut, x.loose], [[], []], `${at} ${x.head}`);
      }
      return picked;
    };
    try {
      await setViewport(390, 844, true);
      for (const lang of ["en", "zh"]) {
        const say1 = (x: string) => say(lang, x);
        const url = (q: string) => `http://127.0.0.1:${pluginPort}/?${q}&period=7d&lang=${lang}&theme=light`;
        await goto(url("view=usage"));
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#key-tbody tr[aria-expanded]"))`));
        for (const x of check(await evalIn<Sideways[]>(sideways), [say1("Model")], lang)) {
          assert.equal(x.head[1], say1("Cost"), `${lang} ${x.head}`);
        }
        await evalIn(
          `[...document.querySelectorAll(".view-stage .tbl:not(.phone-list) thead th:first-child")].find((th) => th.textContent.trim() === ${JSON.stringify(say1("Model"))}).closest(".subscription-card").scrollIntoView()`,
        );
        await shot(`usage-tables-390-light-${lang}`);
        await evalIn(`document.querySelector("#key-tbody tr[aria-expanded]").click()`);
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#key-tbody tr.sub .tbl tbody tr"))`));
        const open = check(await evalIn<Sideways[]>(sideways), [say1("Model"), say1("Model")], lang);
        assert.ok(
          open.every((x) => x.head[1] === say1("Cost")),
          `${lang}: an open key`,
        );

        await goto(url("view=usage&callerKey=k-admin"));
        await waitFor(() =>
          evalIn<boolean>(
            `[...document.querySelectorAll(".view-stage .tbl thead th:first-child")].some((th) => th.textContent.trim() === ${JSON.stringify(say1("Account"))})`,
          ),
        );
        const [accounts] = check(await evalIn<Sideways[]>(sideways), [say1("Account")], lang);
        assert.equal(accounts.head[1], say1("Cost"), `${lang} ${accounts.head}`);
        // a narrow card shows the account's provider under its name
        assert.ok(accounts.first.includes("Nomi"), `${lang}: ${accounts.first}`);
      }
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      dropPrefixed(now);
    }
  });

  test("at 1316px Usage's model ids show whole while their tables fit their cards, light and dark, in English and Chinese", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    ledger.merge(prefixedRows(now));
    try {
      await setViewport(1316, 900, false);
      for (const [theme, tk] of themes) {
        for (const lang of ["en", "zh"]) {
          await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=${lang}&${tk}`);
          await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#key-tbody .model-name"))`));
          const names = await evalIn<
            { text: string; cut: boolean }[]
          >(`[...document.querySelectorAll(".view-stage .model-name")]
            .filter((e) => e.textContent.includes("claude/"))
            .map((e) => { const t = e.matches(".brand-inline") ? e.querySelector(".mono") : e; return { text: t.textContent, cut: t.scrollWidth > t.clientWidth }; })`);
          assert.ok(names.length >= 4, JSON.stringify(names));
          assert.deepEqual(
            names.filter((x) => x.cut),
            [],
            `${theme} ${lang}`,
          );
          const over = await evalIn<string[]>(`[...document.querySelectorAll(".view-stage .scroll")]
            .filter((s) => s.offsetWidth && s.scrollWidth > s.clientWidth + 1).map((s) => s.scrollWidth + " > " + s.clientWidth)`);
          assert.deepEqual(over, [], `${theme} ${lang}`);
          if (theme === "light") {
            await evalIn(
              `document.querySelector(".view-stage .tbl:not(.phone-list) .model-name").closest(".subscription-card").scrollIntoView({ block: "end" })`,
            );
            await shot(`model-names-1316-light-${lang}`);
          }
        }
      }
      assert.deepEqual(pageErrors, []);
    } finally {
      dropPrefixed(now);
    }
  });

  test("a Usage tile's chevron opens all its figures on a click, Enter or a tap, Escape closes them and gives the chevron its focus back, and the popover fits a 390px phone", async () => {
    assert.ok(cdp);
    const client = cdp;
    clearErrors();
    const press = async (name: "Enter" | "Escape") => {
      for (const type of ["keyDown", "keyUp"]) {
        const code = { Enter: 13, Escape: 27 }[name];
        // a key's text, which Enter has, is what presses a focused button
        const text = type === "keyDown" && name === "Enter" ? "\r" : undefined;
        await client.send(
          "Input.dispatchKeyEvent",
          { type, key: name, code: name, windowsVirtualKeyCode: code, text },
          pageSession,
        );
      }
    };
    const clickOn = async (sel: string) => {
      const at = await evalIn<{ x: number; y: number }>(
        `(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
      );
      for (const type of ["mousePressed", "mouseReleased"]) {
        await client.send("Input.dispatchMouseEvent", { type, ...at, button: "left", clickCount: 1 }, pageSession);
      }
    };
    const opener = ".kpi-card:nth-child(2) .kpi-open";
    const state = `(() => {
      const pop = document.querySelector(".kpi-pop");
      const opener = document.querySelector(${JSON.stringify(opener)});
      return {
        open: Boolean(pop),
        expanded: opener.getAttribute("aria-expanded"),
        focus: pop?.contains(document.activeElement) ? "popover" : document.activeElement === opener ? "chevron" : "elsewhere",
      };
    })()`;
    const isOpen = (open: boolean) =>
      waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".kpi-pop")) === ${open}`));
    const page = `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=light`;

    await setViewport(1316, 900, false);
    await goto(page);
    await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".kpi-card").length === 5`));
    await clickOn(opener);
    await isOpen(true);
    assert.deepEqual(await evalIn(state), { open: true, expanded: "true", focus: "popover" });
    const text = await evalIn<string>(`document.querySelector(".kpi-pop").innerText`);
    for (const words of [/Active keys/, /Interrupted/, /Retry/, /Rejected\s+\d/]) assert.match(text, words);
    // Every line's value ends at the popover's right edge, the link to the failures view too.
    const rights = await evalIn<number[]>(
      `[...document.querySelectorAll(".kpi-pop-lines li")].map((li) => Math.round(li.lastElementChild.lastElementChild.getBoundingClientRect().right))`,
    );
    assert.ok(Math.max(...rights) - Math.min(...rights) <= 1, `values end at ${rights.join(", ")}`);
    await press("Escape");
    await isOpen(false);
    assert.deepEqual(await evalIn(state), { open: false, expanded: "false", focus: "chevron" });
    await press("Enter");
    await isOpen(true);
    assert.deepEqual(await evalIn(state), { open: true, expanded: "true", focus: "popover" });
    await press("Escape");
    await isOpen(false);
    assert.equal((await evalIn<{ focus: string }>(state)).focus, "chevron");
    // a click beside it closes it too
    await clickOn(opener);
    await isOpen(true);
    await clickOn(".kpi-card:nth-child(1) .kpi-label");
    await isOpen(false);

    // On a phone each tile's popover opens on a tap, lies wholly on the screen and shows each line whole
    await setViewport(390, 844, true);
    await fingers(true);
    try {
      await goto(page);
      await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".kpi-card").length === 5`));
      for (let i = 1; i <= 5; i++) {
        const chevron = `.kpi-card:nth-child(${i}) .kpi-open`;
        await evalIn(`document.querySelector(${JSON.stringify(chevron)}).scrollIntoView({ block: "center" })`);
        // the scroll's event lands before the tap, as a scroll closes an open popover
        await new Promise((r) => setTimeout(r, 200));
        await tapOn(chevron);
        await isOpen(true);
        const fit = await evalIn<Record<string, boolean>>(`(() => {
          const pop = document.querySelector(".kpi-pop");
          const r = pop.getBoundingClientRect();
          return {
            onScreen: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight,
            cut: pop.scrollHeight > pop.clientHeight + 1 || [...pop.querySelectorAll("li")].some((li) => li.scrollWidth > li.clientWidth + 1),
          };
        })()`);
        assert.deepEqual(fit, { onScreen: true, cut: false }, `tile ${i}`);
        await tapOn(chevron);
        await isOpen(false);
      }
    } finally {
      await fingers(false);
    }
    await setViewport(1280, 800, false);
    assert.deepEqual(pageErrors, []);
  });
}
