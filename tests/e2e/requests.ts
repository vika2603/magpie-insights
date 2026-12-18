import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { DARK_TK, LIGHT_TK, LOW_CONTRAST_TEXT, makeMockRows } from "./fixtures.ts";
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
  routeIn,
  sessionCli,
  setViewport,
  tmpDir,
  waitFor,
} from "./harness.ts";
import { backFromSessionRequests, darkTheme } from "./helpers.ts";

export function registerRequestsTests(): void {
  /** The sessions table at `width`, with the session panel of `id` open on its first page. */
  const openSessionPanel = async (width: number, theme = "dark", id = "sess-alpha-01"): Promise<string> => {
    await setViewport(width, 900, width < 600);
    const tk = theme === "dark" ? DARK_TK : LIGHT_TK;
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=requests&period=7d&mode=sessions&lang=en&theme=${theme}&tk=${encodeURIComponent(tk)}`,
    );
    const row = `document.querySelector('[data-sess-row="${id}"]')`;
    await waitFor(() => evalIn<boolean>(`Boolean(${row})`));
    await evalIn(`(${row}.scrollIntoView({ block: "center" }), ${row}.click())`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".sp .sp-item, .sp .sp-turn"))`));
    return row;
  };

  test("a session row opens its conversation in a panel under it: the question, the answer in Markdown, thinking folded, tool calls that open to their input and result, and a next page that moves nothing above it", async () => {
    clearErrors();
    const row = await openSessionPanel(1316);
    const shown = await evalIn<Record<string, unknown>>(`(() => {
      const tr = ${row};
      const sp = document.querySelector(".sp");
      return {
        expanded: tr.getAttribute("aria-expanded"),
        under: tr.nextElementSibling.classList.contains("sub") && tr.nextElementSibling.contains(sp),
        controls: tr.getAttribute("aria-controls") === sp.id,
        source: sp.querySelector(".sp-src")?.textContent,
        title: sp.querySelector(".sp-title")?.textContent,
        question: sp.querySelector(".sp-user .sp-plain")?.textContent,
        bold: sp.querySelector(".sp-answer strong")?.textContent,
        thinking: sp.querySelector(".sp-fold.think .sp-fold-line")?.textContent,
        thinkingOpen: Boolean(sp.querySelector(".sp-fold.think .sp-fold-body")),
        tool: sp.querySelector(".sp-fold.tool .sp-fold-line")?.textContent,
        model: sp.querySelector(".sp-model")?.textContent,
        earlier: [...sp.querySelectorAll("button")].some((b) => b.textContent === "Load earlier"),
        range: sp.querySelector(".sp-range")?.textContent,
      };
    })()`);
    assert.deepEqual(shown, {
      expanded: "true",
      under: true,
      controls: true,
      source: "From the local transcript",
      title: "Fixture session",
      question: "Question 0: what does step 0 change?",
      bold: "Answer 0.",
      thinking: "Thinking22 characters",
      thinkingOpen: false,
      tool: "Bashls step-0",
      model: "m-fixture",
      earlier: false,
      range: "Parts 1–100",
    });
    assert.deepEqual(
      sessionCli?.calls().at(-1)?.slice(0, 3),
      ["sessions", "show", "claude:sess-alpha-01"],
      "the CLI is asked for the ledger's agent and session",
    );

    await evalIn(`document.querySelector(".sp-fold.tool .sp-fold-line").click()`);
    const tool = await evalIn<{ expanded: string; pres: string[] }>(`(() => {
      const f = document.querySelector(".sp-fold.tool");
      return {
        expanded: f.querySelector(".sp-fold-line").getAttribute("aria-expanded"),
        pres: [...f.querySelectorAll(".sp-pre")].map((p) => p.textContent),
      };
    })()`);
    assert.equal(tool.expanded, "true");
    assert.ok(tool.pres[0].includes('"command": "ls step-0"'), tool.pres[0]);
    assert.equal(tool.pres[1], "step-0/a\nstep-0/b");

    const where = `({
      n: document.querySelectorAll(".sp-convo > .sp-item").length,
      row: Math.round(${row}.getBoundingClientRect().top),
      first: Math.round(document.querySelector(".sp-convo > .sp-item").getBoundingClientRect().top),
      range: document.querySelector(".sp-range").textContent,
      more: [...document.querySelectorAll(".sp button")].some((b) => b.textContent === "Load more"),
    })`;
    const before = await evalIn<{ n: number; row: number; first: number; range: string; more: boolean }>(where);
    assert.deepEqual([before.n, before.more], [80, true], "a page of 100 parts: 20 exchanges of 4 rows");
    await evalIn(`[...document.querySelectorAll(".sp button")].find((b) => b.textContent === "Load more").click()`);
    await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".sp-convo > .sp-item").length > ${before.n}`));
    const after = await evalIn<{ n: number; row: number; first: number; range: string; more: boolean }>(where);
    assert.deepEqual(after, { ...before, n: 160, range: "Parts 1–200", more: false });
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("one session panel is open at a time; Esc or Collapse closes it, gives its row the focus and moves nothing above it", async () => {
    assert.ok(ledger);
    clearErrors();
    // Costlier sessions listed above, so that the page has room to keep a row in place as a panel above it closes.
    const now = Date.now();
    ledger.merge(
      Array.from({ length: 12 }, (_, k) => ({
        ...makeMockRows()[0],
        t: new Date(now - (k + 1) * 60_000).toISOString(),
        route_id: 9700 + k,
        session: `sess-pad-${k}`,
        cost: 5 + k,
      })),
    );
    try {
      const alpha = await openSessionPanel(1316, "light");
      const beta = `document.querySelector('[data-sess-row="sess-beta-01"]')`;
      await evalIn(`${beta}.scrollIntoView({ block: "center" })`);
      const betaTop = await evalIn<number>(`Math.round(${beta}.getBoundingClientRect().top)`);
      await evalIn(`${beta}.click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".sp .sp-turn"))`));
      const one = await evalIn<Record<string, unknown>>(`({
      panels: document.querySelectorAll(".sp").length,
      alpha: ${alpha}.getAttribute("aria-expanded"),
      betaTop: Math.round(${beta}.getBoundingClientRect().top),
      source: document.querySelector(".sp .sp-src")?.textContent,
      note: document.querySelector(".sp .sp-note")?.textContent,
      turns: document.querySelectorAll(".sp .sp-turn").length,
    })`);
      assert.deepEqual(one, {
        panels: 1,
        alpha: "false",
        betaTop,
        source: "No text, only the request timeline",
        note: "magpie has no transcript of this session; short sessions often have none.",
        turns: 1,
      });

      const above = `({
      bar: Math.round(document.querySelector(".req-bar").getBoundingClientRect().top),
      head: Math.round(document.querySelector(".view-stage .tbl").getBoundingClientRect().top),
      row: Math.round(${beta}.getBoundingClientRect().top),
      y: Math.round(scrollY),
    })`;
      const was = await evalIn<Record<string, number>>(above);
      await evalIn(`document.querySelector(".sp .sp-head button").focus()`);
      await evalIn(
        `document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))`,
      );
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".sp")`));
      assert.deepEqual(await evalIn(above), was, "nothing above the panel moves");
      assert.equal(await evalIn<boolean>(`document.activeElement === ${beta}`), true, "Esc gives the row the focus");
      assert.equal(await evalIn<string>(`${beta}.getAttribute("aria-expanded")`), "false");

      // Enter opens it again from the row, and Collapse closes it.
      await evalIn(
        `document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".sp .sp-turn"))`));
      await evalIn(
        `[...document.querySelectorAll(".sp-head button")].find((b) => b.textContent === "Collapse").click()`,
      );
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".sp")`));
      assert.equal(
        await evalIn<boolean>(`document.activeElement === ${beta}`),
        true,
        "Collapse gives the row the focus",
      );
      assert.deepEqual(await evalIn(above), was);
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      ledger.drop(now - 13 * 60_000, now, routeIn(9700, 9712));
    }
  });

  test("at 390px a session panel with a tool call open fits the screen, and nothing on the page overflows", async () => {
    clearErrors();
    await openSessionPanel(390, "light");
    await evalIn(`document.querySelector(".sp-fold.tool .sp-fold-line").click()`);
    await evalIn(`document.querySelector(".sp-fold.think .sp-fold-line").click()`);
    const fit = await evalIn<{ page: number; inner: number; left: number; right: number; out: string[] }>(`(() => {
      const sp = document.querySelector(".sp");
      const r = sp.getBoundingClientRect();
      // Text in a box of its own may scroll inside it.
      const out = [...sp.querySelectorAll("*")]
        .filter((e) => !e.parentElement.closest(".sp-pre, .sp-fold-body > .sp-plain, .ai-output pre, .ai-output .scroll"))
        .filter((e) => { const b = e.getBoundingClientRect(); return b.width > 0 && (b.right > innerWidth + 0.5 || b.left < -0.5); })
        .map((e) => e.tagName + "." + e.className);
      return { page: document.documentElement.scrollWidth, inner: innerWidth, left: Math.round(r.left), right: Math.round(r.right), out };
    })()`);
    assert.equal(fit.page, fit.inner, "the page does not scroll sideways");
    assert.ok(fit.left >= 0 && fit.right <= fit.inner, `the panel spans ${fit.left}–${fit.right}`);
    assert.deepEqual(fit.out, []);
    assert.deepEqual(pageErrors, []);
  });

  test("a session panel's text reaches 4.5:1 in light and dark, with its folds open and as a timeline", async () => {
    const panelContrast = LOW_CONTRAST_TEXT.replace(
      `document.querySelectorAll("body *")`,
      `document.querySelectorAll(".sp *")`,
    );
    assert.notEqual(panelContrast, LOW_CONTRAST_TEXT);
    for (const theme of ["light", "dark"]) {
      await openSessionPanel(1316, theme);
      await evalIn(`document.querySelector(".sp-fold.tool .sp-fold-line").click()`);
      await evalIn(`document.querySelector(".sp-fold.think .sp-fold-line").click()`);
      assert.deepEqual(await evalIn<string[]>(panelContrast), [], `${theme} conversation`);
      await openSessionPanel(1316, theme, "sess-beta-01");
      assert.deepEqual(await evalIn<string[]>(panelContrast), [], `${theme} timeline`);
    }
  });

  test("Find in a session looks for a phrase in the messages and brings the first message found under the page's header, marked", async () => {
    clearErrors();
    await openSessionPanel(1316);
    const find = async (text: string) => {
      await evalIn(`(() => { const i = document.querySelector(".sp-find input"); i.select(); i.focus(); })()`);
      await cdp?.send("Input.insertText", { text }, pageSession);
      await evalIn(`[...document.querySelectorAll(".sp-find button")].find((b) => b.textContent === "Find").click()`);
      await waitFor(() => evalIn<boolean>(`document.querySelector(".sp").getAttribute("aria-busy") === "false"`));
    };
    assert.equal(
      await evalIn<string>(`document.querySelector(".sp-find input").placeholder`),
      "Find a phrase in the messages",
    );
    await find("What does STEP 12 change");
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".sp-item.hit"))`));
    await new Promise((r) => setTimeout(r, 150));
    const hit = await evalIn<Record<string, unknown>>(`(() => {
      const el = document.querySelector(".sp-item.hit");
      const header = document.querySelector("header.bar").getBoundingClientRect().bottom;
      return {
        hits: document.querySelectorAll(".sp-item.hit").length,
        text: el.querySelector(".sp-user .sp-plain")?.textContent,
        under: Math.round(el.getBoundingClientRect().top - header),
        first: document.querySelector(".sp-convo > .sp-item .sp-fold-line")?.textContent,
        range: document.querySelector(".sp-range")?.textContent,
        miss: Boolean(document.querySelector(".sp-miss")),
      };
    })()`);
    // The CLI starts the page two parts before the message it found, exchange 12's question, part 61.
    assert.deepEqual(hit, {
      hits: 1,
      text: "Question 12: what does step 12 change?",
      under: 12,
      first: "Bashls step-11",
      range: "Parts 59–158",
      miss: false,
    });
    assert.deepEqual(sessionCli?.calls().at(-1)?.slice(-2), ["--find", "What does STEP 12 change"]);

    // Words in a tool call, or apart in one message, are not found; the panel says what it searched.
    for (const words of ["ls step-12", "Question change"]) {
      await find(words);
      assert.equal(
        await evalIn<string>(`document.querySelector(".sp-miss")?.textContent || ""`),
        "No message has this exact phrase; thinking and tool calls are not searched.",
        words,
      );
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("Find marks the message whose rest, past where it is cut, holds the phrase, says so, and Show the rest shows it", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    ledger.merge([
      { ...makeMockRows()[0], t: new Date(now - 30 * 60_000).toISOString(), route_id: 9972, session: "sess-cut-01" },
    ]);
    try {
      await openSessionPanel(1316, "light", "sess-cut-01");
      await evalIn(`(() => { const i = document.querySelector(".sp-find input"); i.select(); i.focus(); })()`);
      await cdp?.send("Input.insertText", { text: "heron sleeps" }, pageSession);
      await evalIn(`[...document.querySelectorAll(".sp-find button")].find((b) => b.textContent === "Find").click()`);
      await waitFor(() =>
        evalIn<boolean>(
          `Boolean(document.querySelector(".sp-item.hit")) && document.querySelector(".sp").getAttribute("aria-busy") === "false"`,
        ),
      );
      const shown = () =>
        evalIn<{ note: string; words: boolean; hits: number }>(`({
          note: document.querySelector(".sp-find .sp-miss")?.textContent || "",
          words: document.querySelector(".sp-item.hit").textContent.includes("The heron sleeps"),
          hits: document.querySelectorAll(".sp-item.hit").length,
        })`);
      assert.deepEqual(await shown(), {
        note: "The phrase is in the marked message, past where it is cut short. Show the rest",
        words: false,
        hits: 1,
      });
      await evalIn(
        `[...document.querySelectorAll(".sp-find button")].find((b) => b.textContent === "Show the rest").click()`,
      );
      await waitFor(async () => (await shown()).words);
      assert.deepEqual(await shown(), { note: "", words: true, hits: 1 });
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      ledger.drop(now - 31 * 60_000, now, routeIn(9972, 9973));
    }
  });

  test("a session panel opened afresh reads its conversation again; Back to the step it was open on shows it as it was left", async () => {
    clearErrors();
    const row = await openSessionPanel(1316);
    const reads = () =>
      (sessionCli?.calls() || []).filter((c) => c[1] === "show" && c[2] === "claude:sess-alpha-01").length;
    const tab = (name: string) =>
      evalIn(
        `[...document.querySelectorAll(".ptabs button")].find((b) => b.textContent.includes(${JSON.stringify(name)})).click()`,
      );
    const shownView = (view: string) =>
      waitFor(() =>
        evalIn<boolean>(
          `new URLSearchParams(location.search).get("view") === ${JSON.stringify(view)} && !document.querySelector("[aria-busy=true]")`,
        ),
      );
    const items = () => evalIn<number>(`document.querySelectorAll(".sp-convo > .sp-item").length`);
    await evalIn(`document.querySelector(".sp-fold.tool .sp-fold-line").click()`);
    const before = reads();

    await tab("Usage");
    await shownView("usage");
    await evalIn(`document.querySelector('.head-steps [aria-label="Back"]').click()`);
    await shownView("requests");
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".sp .sp-item"))`));
    assert.deepEqual(
      [
        await items(),
        await evalIn<string>(`${row}.getAttribute("aria-expanded")`),
        await evalIn<string>(`document.querySelector(".sp-fold.tool .sp-fold-line").getAttribute("aria-expanded")`),
        reads(),
      ],
      [80, "true", "true", before],
      "Back gives the panel back with its fold open, without reading it again",
    );

    // A visit by the tabs is a new step: the row is closed, and opening it reads the conversation again.
    await tab("Usage");
    await shownView("usage");
    await tab("Requests");
    await shownView("requests");
    if (!(await evalIn<boolean>(`Boolean(${row})`)))
      await evalIn(
        `[...document.querySelectorAll(".req-bar .segs button")].find((b) => b.textContent.startsWith("High-cost sessions")).click()`,
      );
    await waitFor(() => evalIn<boolean>(`Boolean(${row})`));
    assert.equal(await evalIn<boolean>(`Boolean(document.querySelector(".sp"))`), false);
    await evalIn(`(${row}.scrollIntoView({ block: "center" }), ${row}.click())`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".sp .sp-item"))`));
    assert.equal(reads(), before + 1);
    assert.equal(
      await evalIn<string>(`document.querySelector(".sp-fold.tool .sp-fold-line").getAttribute("aria-expanded")`),
      "false",
    );
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("with conversation content turned off, Back to a step a panel was open on shows no text it had kept", async () => {
    clearErrors();
    const setConversation = async (on: boolean) => {
      await evalIn(`document.querySelector("[data-open-settings]").click()`);
      await waitFor(() =>
        evalIn<boolean>(`Boolean(document.querySelector(".cfg-modal #cfg-conversation:not(:disabled)"))`),
      );
      await evalIn(`(() => {
        const box = document.querySelector("#cfg-conversation");
        if (box.checked !== ${on}) box.click();
        document.querySelector(".cfg-modal button[type=submit]").click();
      })()`);
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".cfg-modal")`), 8000);
      await waitFor(() => evalIn<boolean>(`!document.querySelector("[aria-busy=true]")`));
    };
    await openSessionPanel(1316);
    assert.match(await evalIn<string>(`document.querySelector(".sp").textContent`), /Question 0/);
    await evalIn(
      `[...document.querySelectorAll(".sp button")].find((b) => b.textContent === "View all requests in this session").click()`,
    );
    await waitFor(() => evalIn<boolean>(`new URLSearchParams(location.search).get("mode") === "records"`));
    try {
      await setConversation(false);
      await evalIn(`document.querySelector('.head-steps [aria-label="Back"]').click()`);
      await waitFor(() => evalIn<boolean>(`new URLSearchParams(location.search).get("mode") === "sessions"`));
      await waitFor(() =>
        evalIn<boolean>(
          `Boolean(document.querySelector(".sp .sp-note")) && document.querySelector(".sp").getAttribute("aria-busy") === "false"`,
        ),
      );
      assert.deepEqual(
        await evalIn(`({
          text: /Question \\d/.test(document.querySelector(".sp").textContent),
          convo: Boolean(document.querySelector(".sp-convo")),
          note: document.querySelector(".sp .sp-note").textContent,
        })`),
        { text: false, convo: false, note: "Conversation content is turned off in the plugin settings." },
      );
    } finally {
      await setConversation(true);
    }
    assert.deepEqual(pageErrors, []);
  });

  test("a session panel's totals say they are the whole session's, and the sessions card says its rows are this range's", async () => {
    clearErrors();
    await openSessionPanel(1316, "light");
    const got = await evalIn<{ scope: string; facts: string; note: string }>(`(() => {
      const sp = document.querySelector(".sp");
      return {
        scope: sp.querySelector(".sp-facts .sp-scope")?.textContent || "",
        facts: sp.querySelector(".sp-facts")?.textContent || "",
        note: sp.closest(".subscription-card").querySelector(".subscription-head .plan")?.textContent || "",
      };
    })()`);
    assert.equal(got.scope, "Whole session");
    assert.match(got.facts, /Whole session \$[\d,.]+ · [^·]+ · [\d,]+ requests?$/);
    assert.equal(got.note, "In this range, by session; click a row to read its conversation");
    assert.deepEqual(pageErrors, []);
  });

  test("a session panel writes its counts with thousands separators, as the rest of the page does", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    ledger.merge(
      Array.from({ length: 1200 }, (_, i) => ({
        ...makeMockRows()[0],
        t: new Date(now - (i + 1) * 60_000).toISOString(),
        route_id: 74000 + i,
        session: "sess-many-01",
      })),
    );
    try {
      await openSessionPanel(1316, "light", "sess-many-01");
      const got = await evalIn<{ facts: string; range: string }>(`({
        facts: document.querySelector(".sp .sp-facts")?.textContent || "",
        range: document.querySelector(".sp .sp-range")?.textContent || "",
      })`);
      assert.match(got.facts, /· 1,200 requests$/);
      assert.match(got.range, / of 1,200$/);
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(now - 21 * 3600_000, now, routeIn(74000, 75200));
    }
  });

  test("Back from a session's requests shows its panel with every page it had loaded, where it was scrolled", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    ledger.merge([
      { ...makeMockRows()[0], t: new Date(now - 30 * 60_000).toISOString(), route_id: 9970, session: "sess-long-01" },
    ]);
    try {
      await openSessionPanel(1316, "dark", "sess-long-01");
      const { range, back } = await backFromSessionRequests(pageSession);
      assert.deepEqual([back.n, back.range, back.busy], [240, range, "false"]);
      assert.ok(Math.abs(back.y - 2400) <= 2, `scrolled to ${back.y}`);
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      ledger.drop(now - 31 * 60_000, now, routeIn(9970, 9971));
    }
  });

  test("a recorded session shows its main agent's conversation, a subagent in a fold where it began that opens its own conversation, and a request's further parts on demand", async () => {
    assert.ok(ledger);
    clearErrors();
    const { recordLine } = await import("../session-fixture.ts");
    const recordings = path.join(tmpDir, "gateway-conversations");
    const settingsFile = path.join(tmpDir, "magpie-settings.json");
    fs.writeFileSync(settingsFile, JSON.stringify({ gatewayConversations: true }));
    const base = Date.now() - 20 * 60_000;
    const sub = "agent-e2e-sub-01";
    const wide = Array.from({ length: 30 }, (_, k) => ({
      role: "assistant",
      kind: "text",
      text: `Part ${k} ${"汉".repeat(7900)}`,
    }));
    // The main agent calls a subagent, which reads a file; their requests interleave in the recording.
    const plan: [string, number, unknown[], unknown[]][] = [
      [
        "main",
        0,
        [{ role: "user", kind: "text", text: "Main question" }],
        [{ role: "assistant", kind: "text", text: "Main answer one" }],
      ],
      [
        "main",
        10,
        [],
        [{ role: "assistant", kind: "tool_use", name: "Task", text: '{"prompt":"inspect the fixture"}' }],
      ],
      [
        "sub",
        11,
        [{ role: "user", kind: "text", text: "Subagent task" }],
        [{ role: "assistant", kind: "tool_use", name: "Read", text: '{"file_path":"fixture.txt"}' }],
      ],
      [
        "sub",
        12,
        [{ role: "tool", kind: "tool_result", text: "fixture file body" }],
        [{ role: "assistant", kind: "text", text: "Subagent answer" }],
      ],
      [
        "main",
        20,
        [{ role: "tool", kind: "tool_result", text: "Task finished" }],
        [{ role: "assistant", kind: "text", text: "Main answer two" }, ...wide],
      ],
    ];
    const template = makeMockRows()[0];
    ledger.merge(
      plan.map(([who, sec], k) => ({
        ...template,
        t: new Date(base + sec * 1000 + 2).toISOString(),
        route_id: 9950 + k,
        in: 10,
        out: 5,
        cache_read: 2,
        cache_write: 3,
        session: "sess-rec-01",
        model: who === "main" ? "claude-opus-5-5" : "claude-haiku-5-5",
        req: who === "main" ? "claude-opus-5-5" : "claude-haiku-5-5",
        cost: 4,
        ...(who === "sub" ? { subagent: sub } : {}),
      })),
    );
    for (const [who, sec, input, output] of plan) {
      const time = base + sec * 1000;
      const file = path.join(recordings, new Date(time).toISOString().slice(0, 10), "e2e", "turns.jsonl");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const model = who === "main" ? "claude-opus-5-5" : "claude-haiku-5-5";
      fs.appendFileSync(
        file,
        recordLine({ session: "sess-rec-01", time, model, input, output } as Parameters<typeof recordLine>[0]),
      );
    }
    try {
      await openSessionPanel(1316, "dark", "sess-rec-01");
      const main = `[...document.querySelectorAll(".sp:not(.nested) > .sp-convo > .sp-item")]`;
      const items = () =>
        evalIn<string[]>(
          `${main}.map((li) => li.querySelector(".sp-fold-line, .sp-plain, .sp-answer")?.textContent || "")`,
        );
      assert.equal(
        await evalIn<string>(`document.querySelector(".sp .sp-src").textContent`),
        "From magpie's gateway recording",
      );
      await evalIn(`document.querySelector(".sp-usage summary").click()`);
      const usage = await evalIn<string[]>(
        `[...document.querySelectorAll(".sp-usage-grid span")].map(el => el.innerText)`,
      );
      assert.deepEqual(usage, ["Main agent", "3", "60", "$12.00", `Subagent ${sub}`, "2", "40", "$8.00"]);
      const first = await items();
      assert.deepEqual(first.slice(0, 3), ["Main question", "Main answer one", "Taskinspect the fixture"]);
      assert.equal(first.length, 4);
      assert.match(
        first[3],
        new RegExp(
          `^Subagent ${sub}2 requests · claude-haiku-5-5 · \\$8\\.00 · \\d\\d:\\d\\d:\\d\\d–\\d\\d:\\d\\d:\\d\\d$`,
        ),
      );

      // The subagent's own conversation, its tool call paired with its own result.
      await evalIn(`document.querySelector(".sp-fold.subagent .sp-fold-line").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".sp.nested .sp-item"))`));
      await evalIn(`document.querySelector(".sp.nested .sp-fold.tool .sp-fold-line").click()`);
      const nested = await evalIn<Record<string, unknown>>(`(() => {
        const n = document.querySelector(".sp.nested");
        return {
          label: n.getAttribute("aria-label"),
          head: Boolean(n.querySelector(".sp-head, .sp-find")),
          items: [...n.querySelectorAll(".sp-convo > .sp-item")].map((li) => (li.querySelector(".sp-fold-line, .sp-plain, .sp-answer")?.textContent || "").slice(0, 40)),
          result: n.querySelectorAll(".sp-fold.tool .sp-pre")[1]?.textContent,
        };
      })()`);
      assert.deepEqual(nested, {
        label: `Conversation of subagent ${sub}`,
        head: false,
        items: ["Subagent task", "Readfixture.txt", "Subagent answer"],
        result: "fixture file body",
      });

      // The main agent's next request: its Task call gets its result, and the request's parts past the answer's size
      // come on demand.
      await evalIn(
        `[...document.querySelectorAll(".sp:not(.nested) > .sp-foot button")].find((b) => b.textContent === "Load more").click()`,
      );
      await waitFor(() =>
        evalIn<boolean>(
          `[...document.querySelectorAll(".sp button")].some((b) => /^Show \\d+ more parts$/.test(b.textContent))`,
        ),
      );
      await evalIn(
        `document.querySelector(".sp:not(.nested) > .sp-convo > .sp-item .sp-fold.tool .sp-fold-line").click()`,
      );
      assert.equal(
        await evalIn<string>(
          `document.querySelectorAll(".sp:not(.nested) > .sp-convo > .sp-item .sp-fold.tool .sp-pre")[1]?.textContent`,
        ),
        "Task finished",
      );
      const parts = () => evalIn<number>(`${main}.filter((li) => li.textContent.startsWith("Part ")).length`);
      const shown = await parts();
      const more = await evalIn<string>(
        `[...document.querySelectorAll(".sp button")].find((b) => /^Show \\d+ more parts$/.test(b.textContent)).textContent`,
      );
      assert.equal(more, `Show ${30 - shown} more parts`);
      await evalIn(
        `[...document.querySelectorAll(".sp button")].find((b) => /^Show \\d+ more parts$/.test(b.textContent)).click()`,
      );
      await waitFor(async () => (await parts()) > shown);
      const after = await parts();
      const left = await evalIn<string | null>(
        `[...document.querySelectorAll(".sp button")].find((b) => /^Show \\d+ more parts$/.test(b.textContent))?.textContent ?? null`,
      );
      assert.equal(left, after < 30 ? `Show ${30 - after} more parts` : null);
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      ledger.drop(base - 60_000, base + 60_000, routeIn(9950, 9960));
      fs.rmSync(recordings, { recursive: true, force: true });
      fs.rmSync(settingsFile, { force: true });
    }
  });

  test("live traffic fetches itself again every few seconds while shown, one fetch at a time and without dimming, and not while the page or magpie's window is hidden", async () => {
    assert.ok(magpieStub);
    await setViewport(1280, 800, false);
    clearErrors();
    const stub = magpieStub;
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const route = (id: number, ago: number) => ({
      id,
      time: new Date(Date.now() - ago).toISOString(),
      done: true,
      status: 200,
      ms: 900,
      callerKey: "k1",
      callerKeyName: "team-alpha",
      model: "claude-opus-5-5",
      provider: "anthropic",
      order: [{ provider: "anthropic", who: "acct-alpha@example.com", used: 40 }],
    });
    stub.routes = [route(9601, 60_000)];
    try {
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=requests&period=7d&mode=live&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
      );
      await waitFor(() => evalIn<boolean>(`document.querySelectorAll("tr.req-row").length === 1`));
      await evalIn(`(() => {
        window.__dimmed = [];
        const check = () => {
          if (document.body.classList.contains("busy")) window.__dimmed.push("busy");
          if (document.querySelector("[aria-busy=true], .skeleton")) window.__dimmed.push("skeleton");
        };
        new MutationObserver(check).observe(document.documentElement, { subtree: true, childList: true, attributes: true });
      })()`);
      // A fetch that outlasts the interval: the next one waits for it to end.
      stub.traceDelayMs = 6000;
      stub.traceMostAtOnce = 0;
      stub.routes = [route(9602, 1000), ...stub.routes];
      await waitFor(() => evalIn<boolean>(`document.querySelectorAll("tr.req-row").length === 2`), 14000);
      assert.equal(stub.traceMostAtOnce, 1);
      assert.deepEqual(await evalIn<string[]>("window.__dimmed"), []);
      stub.traceDelayMs = 0;

      await evalIn(
        `Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" }); document.dispatchEvent(new Event("visibilitychange"))`,
      );
      const hidden = stub.traceCalls;
      await sleep(5600);
      assert.equal(stub.traceCalls, hidden, "fetched while the page was hidden");

      await evalIn(`window.postMessage({ magpie: 1, event: "visibility", data: { visible: false } }, "*")`);
      await sleep(100);
      await evalIn(`delete document.visibilityState; document.dispatchEvent(new Event("visibilitychange"))`);
      const away = stub.traceCalls;
      await sleep(5600);
      assert.equal(stub.traceCalls, away, "fetched while magpie's window hid the page");

      await evalIn(`window.postMessage({ magpie: 1, event: "visibility", data: { visible: true } }, "*")`);
      await waitFor(async () => stub.traceCalls > away, 7000);
      assert.deepEqual(await evalIn<string[]>("window.__dimmed"), []);
      assert.deepEqual(pageErrors, []);
    } finally {
      stub.routes = [];
      stub.traceDelayMs = 0;
    }
  });

  test("beside magpie's sidebar (820-900px) live traffic keeps its table in its card with the duration in view, and an account cooling down is a chip with its address as written", async () => {
    assert.ok(magpieStub);
    clearErrors();
    const now = Date.now();
    const account = "Someone.With.A.Long.Account.Name@Example-Company.com";
    magpieStub.routes = Array.from({ length: 3 }, (_, i) => ({
      id: 9700 + i,
      time: new Date(now - (3 - i) * 40_000).toISOString(),
      done: true,
      status: 200,
      ms: 300_000,
      callerKey: "k-long-live",
      callerKeyName: "ci-runner-nightly-builds-production-eu-west-1-canary-shadow-traffic",
      agent: "claude-code/2.1.0 (headless; nightly refactor batch for the shared platform monorepo)",
      model: "claude-sonnet-5-5-20261101-extended-context-preview",
      provider: "anthropic",
      folder: "/Users/someone/projects/a-very-long-monorepo-name/packages/a-deeply-nested-package",
      order: [{ provider: "anthropic", who: account, used: 42 }],
    }));
    magpieStub.lifted = { [`anthropic@${account}`]: new Date(now + 3600_000).toISOString() };
    try {
      for (const width of [820, 860, 900]) {
        await setViewport(width, 800, false);
        await goto(
          `http://127.0.0.1:${pluginPort}/?view=requests&period=7d&mode=live&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
        );
        await waitFor(() => evalIn<boolean>(`document.querySelectorAll("tr.req-row").length === 3`));
        const fit = await evalIn<{ over: number; duration: number }>(`(() => {
          const box = document.querySelector("tr.req-row").closest(".scroll");
          const last = [...box.querySelectorAll("thead th")].pop();
          return { over: box.scrollWidth - box.clientWidth, duration: Math.round(last.getBoundingClientRect().right - box.getBoundingClientRect().right) };
        })()`);
        assert.ok(fit.over <= 1 && fit.duration <= 1, `${width}: ${JSON.stringify(fit)}`);
        const chip = await evalIn<{
          transform: string;
          name: string;
          title: string;
          height: number;
          past: number;
        }>(`(() => {
          const c = document.querySelector(".cooldowns .acct-chip");
          const card = c.closest(".subscription-card").getBoundingClientRect();
          return { transform: getComputedStyle(c).textTransform, name: c.querySelector(".v").textContent, title: c.title, height: c.getBoundingClientRect().height, past: Math.round(c.getBoundingClientRect().right - card.right) };
        })()`);
        assert.deepEqual([chip.transform, chip.name], ["none", `anthropic@${account}`], `${width}`);
        assert.ok(chip.title.startsWith(`anthropic@${account} · `), chip.title);
        assert.ok(chip.height <= 22 && chip.past <= 0, `${width}: ${JSON.stringify(chip)}`);
      }
      assert.deepEqual(pageErrors, []);
    } finally {
      magpieStub.routes = [];
      magpieStub.lifted = {};
    }
  });

  test("live traffic's time column is as wide as records', with no blank space before the time, and names the key and agent as the records do", async () => {
    assert.ok(magpieStub);
    clearErrors();
    const now = Date.now();
    magpieStub.routes = Array.from({ length: 3 }, (_, i) => ({
      id: 9800 + i,
      time: new Date(now - (3 - i) * 40_000).toISOString(),
      done: true,
      status: 200,
      ms: 4200,
      agent: "claude",
      model: "claude-opus-5-5",
      provider: "anthropic",
      order: [{ provider: "anthropic", who: "acct-alpha@example.com", used: 12 }],
    }));
    try {
      await setViewport(1280, 900, false);
      /** The time column of the shown table: its width, the blank space before its caret, and its alignment. */
      const timeColumn = async (mode: string) => {
        await goto(`http://127.0.0.1:${pluginPort}/?view=requests&period=7d&mode=${mode}&${darkTheme}`);
        await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".view-stage tr.req-row").length >= 3`));
        return evalIn<{ width: number; blank: number; align: string; caret: number }>(`(() => {
          const table = document.querySelector(".view-stage tr.req-row").closest("table");
          const cell = table.querySelector("tr.req-row > td");
          const c = cell.getBoundingClientRect();
          const caret = cell.firstElementChild.getBoundingClientRect();
          return {
            width: Math.round(c.width),
            blank: Math.round(caret.left - c.left - parseFloat(getComputedStyle(cell).paddingLeft)),
            align: getComputedStyle(cell).textAlign,
            caret: Math.round(caret.left - table.getBoundingClientRect().left),
          };
        })()`);
      };
      const records = await timeColumn("records");
      const live = await timeColumn("live");
      assert.ok(live.blank <= 4, `live: ${JSON.stringify(live)}`);
      assert.ok(
        Math.abs(live.width - records.width) <= 1,
        `live ${JSON.stringify(live)}, records ${JSON.stringify(records)}`,
      );
      assert.equal(live.align, records.align);
      assert.equal(live.caret, records.caret);
      const names = await evalIn<string[][]>(
        `[...document.querySelectorAll(".view-stage tr.req-row")].map((tr) => [...tr.children[2].querySelectorAll("div")].map((d) => d.textContent))`,
      );
      assert.deepEqual(names, Array(3).fill(["(no gateway key)", "Claude Code"]));
      assert.deepEqual(pageErrors, []);
    } finally {
      magpieStub.routes = [];
    }
  });
}
