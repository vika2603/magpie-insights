import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { DARK_TK, LIGHT_TK, LOW_CONTRAST_TEXT, makeMockRows } from "./fixtures.ts";
import {
  askedAt,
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
  routeIn,
  sessionCli,
  setViewport,
  tmpDir,
  waitFor,
} from "./harness.ts";
import { backFromSessionRequests, openRequestLog, shot } from "./helpers.ts";

const PANE = `document.querySelector(".sess-scroll")`;
const rowOf = (id: string) => `document.querySelector('[data-sess-row="${id}"]')`;
const param = (name: string) => evalIn<string | null>(`new URLSearchParams(location.search).get("${name}")`);
const idle = () =>
  waitFor(() =>
    evalIn<boolean>(
      `Boolean(document.querySelector(".sp .sp-item, .sp .sp-turn")) && document.querySelector(".sp").getAttribute("aria-busy") === "false"`,
    ),
  );
const named = (scope: string, text: string) =>
  `[...document.querySelectorAll("${scope} button")].find((b) => b.textContent === ${JSON.stringify(text)})`;

const KEYS: Record<string, { code: string; windowsVirtualKeyCode: number; text?: string }> = {
  Enter: { code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  Escape: { code: "Escape", windowsVirtualKeyCode: 27 },
  End: { code: "End", windowsVirtualKeyCode: 35 },
  Home: { code: "Home", windowsVirtualKeyCode: 36 },
  ArrowRight: { code: "ArrowRight", windowsVirtualKeyCode: 39 },
  ArrowDown: { code: "ArrowDown", windowsVirtualKeyCode: 40 },
  j: { code: "KeyJ", windowsVirtualKeyCode: 74, text: "j" },
  k: { code: "KeyK", windowsVirtualKeyCode: 75, text: "k" },
};
/** Presses a key of the keyboard in the page. */
const press = async (key: string): Promise<void> => {
  for (const type of ["keyDown", "keyUp"])
    await cdp?.send("Input.dispatchKeyEvent", { type, key, ...KEYS[key] }, pageSession);
};
const typeIn = (text: string) => cdp?.send("Input.insertText", { text }, pageSession);

const listUrl = (query = "", theme = "light") =>
  `http://127.0.0.1:${pluginPort}/?view=requests&period=7d&mode=sessions&brief=1&lang=en&theme=${theme}&tk=${encodeURIComponent(theme === "dark" ? DARK_TK : LIGHT_TK)}${query}`;

/** The sessions list at `width`, with the session `id` open beside it, or over it on a narrow page. */
/** Presses the key that finds words on a page: ⌘F, or Ctrl+F off a Mac. */
const findKey = () =>
  evalIn(`(() => {
    const mac = /Mac/.test(navigator.platform);
    document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "f", metaKey: mac, ctrlKey: !mac, bubbles: true, cancelable: true }));
  })()`);

const openSession = async (
  id = "sess-alpha-01",
  { width = 1316, height = 900, theme = "light", query = "" } = {},
): Promise<void> => {
  await setViewport(width, height, width < 600);
  await goto(listUrl(query, theme));
  await waitFor(() => evalIn<boolean>(`Boolean(${rowOf(id)})`));
  await evalIn(`(${rowOf(id)}.scrollIntoView({ block: "center" }), ${rowOf(id)}.click())`);
  await idle();
};

/** Requests of the session `id` in the ledger while `fn` runs: at `times`, each costing `costs[k]`, answered as `msg_k`. */
const withRequests = async (
  id: string,
  times: number[],
  fn: () => Promise<void>,
  costs: (k: number) => number = () => 0.1,
): Promise<void> => {
  assert.ok(ledger && magpieStub);
  const row = makeMockRows()[0];
  const from = 75000;
  const rows = times.map((t, k) => ({
    ...row,
    t: new Date(t).toISOString(),
    route_id: from + k,
    response_id: `msg_${k}`,
    session: id,
    cost: costs(k),
  }));
  ledger.merge(rows);
  magpieStub.records = rows;
  try {
    await fn();
  } finally {
    magpieStub.records = [];
    ledger.drop(Math.min(...times) - 1000, Math.max(...times) + 1000, routeIn(from, from + times.length));
  }
};

/** The session with 30 dated questions: one request 20 s after each; the fourth cost $5, the 21st $4. */
const withQuestions = (fn: () => Promise<void>) =>
  withRequests(
    "sess-asked-01",
    askedAt.map((t) => t + 20_000),
    fn,
    (k) => ({ 3: 5, 20: 4 })[k] ?? 0.1,
  );
const clock = (ms: number) => evalIn<string>(`new Date(${ms}).toTimeString().slice(0, 5)`);

/** What happens to the pages of a session asked for while `fn` runs: they wait until let go, or fail. */
const holdingPages = async (fn: (held: { letGo: () => void; fail: () => void }) => Promise<void>): Promise<void> => {
  const client = cdp;
  assert.ok(client);
  const held: [string, string | undefined][] = [];
  let open: "" | "go" | "fail" = "";
  const end = ([requestId, sid]: [string, string | undefined]) =>
    open === "fail"
      ? client.send("Fetch.failRequest", { requestId, errorReason: "Failed" }, sid).catch(() => {})
      : client.send("Fetch.continueRequest", { requestId }, sid).catch(() => {});
  const all = (how: "go" | "fail") => () => {
    open = how;
    for (const x of held.splice(0)) void end(x);
    open = "";
  };
  harness.onFetchPaused = (requestId, sid) => {
    held.push([requestId, sid]);
  };
  await client.send("Fetch.enable", { patterns: [{ urlPattern: "*format=session&*" }] }, pageSession);
  try {
    await fn({ letGo: all("go"), fail: all("fail") });
  } finally {
    all("go")();
    await client.send("Fetch.disable", {}, pageSession);
  }
};

/** How far the pane is from the end of what it shows. */
const leftBelow = () => evalIn<number>(`${PANE}.scrollHeight - ${PANE}.scrollTop - ${PANE}.clientHeight`);
/** Goes up until the conversation is read from its start. */
const toStart = () =>
  waitFor(async () => {
    await evalIn(`${PANE}.scrollTop = 0`);
    return evalIn<boolean>(`!document.querySelector(".sp-lead")`);
  });
/** The rail once it has a line for each of the 30 questions. */
const railShown = () => waitFor(() => evalIn<boolean>(`document.querySelectorAll(".sp-rail > i").length === 30`));

/** Which question the rail marks, and how far under the pane's top its message is. */
const atQuestion = (k: number) =>
  evalIn<{ here: number; under: number | null }>(`(() => {
    const el = document.querySelector('[data-question="${k}"]');
    const under = el && el.getBoundingClientRect().top - ${PANE}.getBoundingClientRect().top;
    return {
      here: [...document.querySelectorAll(".sp-rail > i")].findIndex((x) => x.classList.contains("here")),
      // The pane scrolls by whole pixels, the messages are not as tall.
      under: el && (Math.abs(under - 12) < 1 ? 12 : Math.round(under)),
    };
  })()`);

export function registerSessionsTests(): void {
  test("the sessions list has every session under its title by day, those before the range after a line, and one that never went through the gateway with its estimate", async () => {
    clearErrors();
    await setViewport(1316, 900, false);
    await goto(listUrl().replace("period=7d", "period=24h"));
    await waitFor(() => evalIn<boolean>(`Boolean(${rowOf("sess-old-01")})`));
    const got = await evalIn<Record<string, unknown>>(`(() => {
      const rows = [...document.querySelectorAll(".sess-table > .scroll tbody > tr")];
      const at = (el) => rows.indexOf(el);
      const old = ${rowOf("sess-old-01")};
      const heads = [...document.querySelector(".sess-table > .scroll thead tr").cells].map((c) => c.textContent);
      const cell = (head) => old.cells[heads.indexOf(head)].textContent;
      const day = rows.slice(0, at(old)).findLast((r) => r.classList.contains("sess-day"));
      return {
        title: ${rowOf("sess-alpha-01")}.querySelector(".sess-title").textContent,
        id: ${rowOf("sess-alpha-01")}.textContent.includes("sess-alpha-01"),
        first: rows[0].className,
        inRange: at(${rowOf("sess-alpha-01")}) < at(document.querySelector(".sess-earlier")),
        before: at(old) > at(document.querySelector(".sess-earlier")),
        dated: /^[A-Z][a-z]{2}, [A-Z][a-z]{2} \\d+$/.test(day.textContent),
        old: ["Requests", "Cost", "Cache hit", "Failed"].map(cell),
        tab: document.querySelector(".view-tabs [aria-pressed=true]")?.textContent.startsWith("Sessions: "),
      };
    })()`);
    assert.deepEqual(got, {
      title: "Fixture session",
      id: false,
      first: "sess-day",
      inRange: true,
      before: true,
      dated: true,
      old: ["—", "≈ $1.25", "—", "—"],
      tab: true,
    });
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("sessions of a request or two are a line under the list, which shows and hides them", async () => {
    clearErrors();
    await withRequests("sess-short-01", [Date.now() - 60_000], async () => {
      await setViewport(1316, 900, false);
      await goto(listUrl().replace("&brief=1", ""));
      const line = `[...document.querySelectorAll(".sess-note")].find((x) => x.textContent.includes("of only a request or two"))`;
      await waitFor(() => evalIn<boolean>(`Boolean(${line})`));
      assert.equal(await evalIn<boolean>(`Boolean(${rowOf("sess-short-01")})`), false);
      await evalIn(`${line}.querySelector("button").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(${rowOf("sess-short-01")})`));
      assert.equal(await evalIn<string>(`${line}.querySelector("button").textContent`), "Hide");
      await evalIn(`${line}.querySelector("button").click()`);
      await waitFor(() => evalIn<boolean>(`!${rowOf("sess-short-01")}`));
    });
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("the headers of the sessions and of the request log sort them both ways and back, by mouse and by keys, and a narrow list keeps the column it is sorted by", async () => {
    clearErrors();
    await setViewport(1316, 900, false);
    await goto(listUrl());
    await waitFor(() => evalIn<boolean>(`Boolean(${rowOf("sess-alpha-01")})`));
    const button = (label: string) =>
      `[...document.querySelectorAll(".tbl > .scroll thead .th-sort")].find((b) => b.textContent === ${JSON.stringify(label)})`;
    const sorted = () =>
      evalIn<string[]>(`(() => {
        const th = document.querySelector(".tbl > .scroll thead th[aria-sort]");
        return [new URL(location.href).searchParams.get("sort") ?? "", th.textContent, th.getAttribute("aria-sort")];
      })()`);
    const click = async (label: string, want: string[]) => {
      await evalIn(`${button(label)}.click()`);
      await waitFor(async () => String(await sorted()) === String(want));
    };
    assert.deepEqual(await sorted(), ["", "Last active", "descending"]);
    assert.equal(await evalIn<string>(`getComputedStyle(document.querySelector(".narrow-sort")).display`), "none");
    await click("Cost", ["cost", "Cost", "descending"]);
    const costs = () =>
      evalIn<number[]>(
        `[...document.querySelectorAll(".sess-table > .scroll tbody .cost-bar-wrap > span")].map((x) => Number(x.textContent.replace(/[^0-9.]/g, "")))`,
      );
    const down = await costs();
    assert.ok(down.length > 2);
    assert.deepEqual(
      down,
      [...down].sort((a, b) => b - a),
    );
    await click("Cost", ["cost:asc", "Cost", "ascending"]);
    const up = await costs();
    assert.deepEqual(
      up,
      [...up].sort((a, b) => a - b),
    );
    await click("Cost", ["", "Last active", "descending"]);

    await evalIn(`${button("Failed")}.focus()`);
    await press("Enter");
    await waitFor(async () => (await sorted())[0] === "errors");
    await setViewport(560, 900, false);
    await waitFor(() =>
      evalIn<boolean>(
        `String([...document.querySelector(".sess-table > .scroll thead tr").cells].filter((c) => c.offsetWidth).map((c) => c.textContent)) === "Session,Failed"`,
      ),
    );

    await setViewport(1316, 900, false);
    await goto(listUrl().replace("mode=sessions", "mode=records"));
    await waitFor(() => evalIn<boolean>(`Boolean(${button("Duration")})`));
    await click("Duration", ["ms", "TTFT / Duration", "descending"]);
    await click("TTFT", ["ttft", "TTFT / Duration", "descending"]);
    await click("Model & error", ["model", "Model & error", "ascending"]);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("a wide list has columns for the agent and the folder and shares its room among them all, a narrower one says both under the title", async () => {
    clearErrors();
    const look = () =>
      evalIn<{ heads: string[]; name: string; title: number; over: number }>(`(() => {
        const table = document.querySelector(".sess-table > .scroll > table");
        const heads = [...table.tHead.rows[0].cells].filter((c) => c.offsetWidth);
        return {
          heads: heads.map((c) => c.textContent),
          name: ${rowOf("sess-alpha-01")}.querySelector(".sess-cell").innerText,
          title: heads[0].offsetWidth / table.offsetWidth,
          over: table.offsetWidth - table.parentElement.clientWidth,
        };
      })()`);
    const FIGURES = ["Requests", "Cost", "Context", "Cache hit", "Failed", "Last active"];
    for (const [width, heads, name] of [
      [1660, ["Session", "Agent", "Folder", "Model", ...FIGURES], "Fixture session\nteam-alpha"],
      [1160, ["Session", "Folder", "Model", ...FIGURES], "Fixture session\nteam-alpha · Claude Code"],
      [1060, ["Session", "Model", ...FIGURES], "Fixture session\nteam-alpha · Claude Code · fixture"],
    ] as const) {
      await setViewport(width, 900, false);
      await goto(listUrl());
      await waitFor(() => evalIn<boolean>(`Boolean(${rowOf("sess-alpha-01")})`));
      const got = await look();
      assert.deepEqual([got.heads, got.name.trim(), got.over], [heads, name, 0], `${width}`);
      assert.ok(got.title < 0.4, `${width}: the first column takes ${got.title.toFixed(2)} of the table`);
    }
    assert.deepEqual([...consoleErrors, ...pageErrors], []);
  });

  test("opening a session moves nothing of the page around it; its title row stands over the conversation, the close button in the corner, and the conversation is a column in the middle of the pane, no wider than it reads well", async () => {
    clearErrors();
    const around = () =>
      evalIn<Record<string, number[]>>(`(() => {
        const at = {};
        for (const x of [".page-head", ".view-tabs", ".view-bar", ".notice", ".view-bar .search-box", ".sess-browser"]) {
          const b = document.querySelector(x)?.getBoundingClientRect();
          if (b) at[x] = [b.left, b.right, b.top];
        }
        return at;
      })()`);
    // Wider than the page grows, as wide, and narrower; with a notice over the list, and without.
    for (const [width, period] of [
      [1800, "7d"],
      [1480, "today"],
      [1316, "7d"],
    ] as const) {
      await setViewport(width, 900, false);
      await goto(listUrl().replace("period=7d", `period=${period}`));
      await waitFor(() => evalIn<boolean>(`Boolean(${rowOf("sess-alpha-01")})`));
      const before = await around();
      assert.equal(".notice" in before, period === "7d");
      await evalIn(`${rowOf("sess-alpha-01")}.click()`);
      await idle();
      assert.deepEqual(await around(), before, `${width}`);

      const { corner, scrolls, column, past } = await evalIn<Record<string, number[]>>(`(() => {
        const rect = (x) => document.querySelector(x).getBoundingClientRect();
        const card = rect(".sess-browser");
        const close = rect(".sp-close");
        const box = ${PANE};
        const edge = box.getBoundingClientRect().left + box.clientWidth;
        return {
          corner: [card.right - close.right, close.top - card.top],
          scrolls: [box.getBoundingClientRect().top, rect(".sp-head").bottom, rect(".sp-head").top, rect(".sp-top").bottom],
          column: [rect(".sp-convo").left - box.getBoundingClientRect().left, rect(".sp-convo").width],
          past: [".sp-user", ".sp-answer"].map((x) => Math.round(edge - rect(x).right)),
        };
      })()`);
      assert.ok(Math.abs(corner[0] - corner[1]) <= 2 && corner[0] < 20, `${width}: the close button, ${corner}`);
      assert.equal(scrolls[0], scrolls[1], `${width}: what scrolls starts under the head`);
      assert.equal(scrolls[2], scrolls[3], `${width}: the head stands under the title row`);
      assert.ok(column[1] <= 800 && column[0] > 20, `${width}: the conversation's column, ${column}`);
      assert.ok(past[0] === past[1] && past[0] > 20, `${width}: room right of a message and an answer, ${past}`);
    }
    assert.deepEqual([...consoleErrors, ...pageErrors], []);
  });

  test("a session opens beside the list, which narrows to titles, at its newest part: what it is and came to, the question, the answer in Markdown, thinking folded, a tool call that opens to its input and result, and the page before as its start is neared", async () => {
    clearErrors();
    await openSession();
    const shown = await evalIn<Record<string, unknown>>(`(() => {
      const sp = document.querySelector(".sp");
      const list = document.querySelector(".sess-list").getBoundingClientRect();
      return {
        beside: list.width === 320 && Math.abs(sp.closest(".sess-read").getBoundingClientRect().left - list.right) < 2,
        current: ${rowOf("sess-alpha-01")}.getAttribute("aria-current"),
        label: sp.getAttribute("aria-label"),
        title: document.querySelector(".sp-title").textContent,
        facts: [...document.querySelectorAll(".sp-facts > span")].map((x) => x.textContent),
        cost: document.querySelector(".sp-cost").textContent,
        question: sp.querySelector(".sp-user .sp-plain").textContent,
        newest: [...sp.querySelectorAll(".sp-user .sp-plain")].at(-1).textContent,
        bold: sp.querySelector(".sp-answer strong").textContent,
        thinking: sp.querySelector(".sp-fold.think .sp-fold-line").textContent,
        open: sp.querySelectorAll(".sp-fold.open").length,
        tool: sp.querySelector(".sp-fold.tool .sp-fold-line").textContent,
        more: Boolean(sp.querySelector(".sp-foot.more")),
      };
    })()`);
    assert.deepEqual(shown, {
      beside: true,
      current: "true",
      label: "Conversation of Fixture session",
      title: "Fixture session",
      facts: ["team-alpha", "Claude Code", "fixture", "claude-opus-5-5+1"],
      cost: "In all $0.42",
      question: "Question 20: what does step 20 change?",
      newest: "Question 39: what does step 39 change?",
      bold: "Answer 20.",
      thinking: "Thinking23 characters",
      open: 0,
      tool: "Bashls step-20",
      more: false,
    });
    assert.ok((await leftBelow()) <= 1, "at its end");
    assert.deepEqual(
      sessionCli
        ?.calls()
        .filter((c) => c[1] === "show")
        .at(-1)
        ?.slice(0, 3),
      ["sessions", "show", "claude:sess-alpha-01"],
      "the CLI is asked for the ledger's agent and session",
    );

    await evalIn(`document.querySelector(".sp-fold.tool .sp-fold-line").click()`);
    const pres = await evalIn<string[]>(
      `[...document.querySelectorAll(".sp-fold.tool.open .sp-pre")].map((p) => p.textContent)`,
    );
    assert.equal(pres[0], "command: ls step-20\ndescription: List step 20");
    assert.equal(pres[1], "step-20/a\nstep-20/b");

    // Each message of the user's can be copied, and what the model ended the turn with.
    const copied = await evalIn<string[]>(`(() => {
      const got = [];
      const real = document.execCommand;
      document.execCommand = () => got.push(document.activeElement.value) > 0;
      for (const of of [".sp-user", ".sp-answer"]) [...document.querySelectorAll(of + " .sp-copy")].at(-1).click();
      document.execCommand = real;
      return got;
    })()`);
    assert.equal(copied[0], "Question 39: what does step 39 change?");
    assert.match(copied[1], /^\*\*Answer 39\.\*\*/, "as it was written, in Markdown");

    // A page of 100 parts is 20 exchanges of 4 rows; the one before comes while the reader is still in the last.
    const items = `document.querySelectorAll(".sp-convo > .sp-item").length`;
    assert.equal(await evalIn<number>(items), 80);
    const third = `[...document.querySelectorAll(".sp-convo > .sp-item")].at(-78)`;
    await evalIn(
      `${PANE}.scrollTop += ${third}.getBoundingClientRect().top - ${PANE}.getBoundingClientRect().top - 100`,
    );
    const top = `${third}.getBoundingClientRect().top`;
    const was = await evalIn<number>(top);
    await waitFor(() => evalIn<boolean>(`${items} === 160`));
    // A pane scrolls by whole pixels, and rows may be a part of one taller.
    const moved = (await evalIn<number>(top)) - was;
    assert.ok(Math.abs(moved) < 1, `nothing on screen moves: ${moved}`);
    assert.equal(await evalIn<boolean>(`Boolean(document.querySelector(".sp-lead"))`), false);
    // From up there a button leads to the end.
    await evalIn(`document.querySelector(".sp-newer button").click()`);
    await waitFor(async () => (await leftBelow()) <= 1);
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".sp-newer")`));
    assert.equal(await evalIn<string>(`document.querySelector(".sp-src").textContent`), "From the local transcript");
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("the rail has a line per question, the longest where the reader is and those that took most of the cost in a color; it tells of the one pointed at and goes to it by a click or the keys, loaded or not", async () => {
    clearErrors();
    await withQuestions(async () => {
      await openSession("sess-asked-01");
      await railShown();
      await new Promise((r) => setTimeout(r, 300));
      const rail = await evalIn<{ dear: number[]; long: number[]; head: string[]; role: (string | null)[] }>(`(() => {
        const lines = [...document.querySelectorAll(".sp-rail > i")];
        const widths = lines.map((x) => x.firstChild.getBoundingClientRect().width);
        const box = document.querySelector(".sp-rail");
        return {
          dear: lines.flatMap((x, k) => (x.classList.contains("dear") ? [k] : [])),
          long: widths.flatMap((w, k) => (w === Math.max(...widths) ? [k] : [])),
          head: [...document.querySelectorAll('[data-question="29"] .sp-who > :not(.sp-copy)')].map((x) => x.textContent),
          role: ["role", "aria-valuenow", "aria-valuemax"].map((x) => box.getAttribute(x)),
        };
      })()`);
      assert.deepEqual(rail, {
        dear: [3, 20],
        long: [29],
        head: [await clock(askedAt[29]), "$0.10"],
        role: ["slider", "30", "30"],
      });
      await shot("session-rail");

      const line = (k: number) =>
        evalIn<{ x: number; y: number }>(`(() => {
          const r = document.querySelectorAll(".sp-rail > i")[${k}].getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        })()`);
      const mouse = async (type: string, k: number) =>
        cdp?.send(
          "Input.dispatchMouseEvent",
          { type, ...(await line(k)), button: type === "mouseMoved" ? "none" : "left", clickCount: 1 },
          pageSession,
        );
      await mouse("mouseMoved", 3);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".sp-card"))`));
      assert.deepEqual(
        await evalIn<string[]>(`[...document.querySelector(".sp-card").children].map((x) => x.textContent)`),
        ["Asked 3: how do the nets hold in wind 3?", `4/30 · ${await clock(askedAt[3])} · $5.00 · 1 request · 24s`],
      );

      // Question 4 is on a page not read yet.
      assert.equal(await evalIn<boolean>(`Boolean(document.querySelector('[data-question="3"]'))`), false);
      await mouse("mousePressed", 3);
      await mouse("mouseReleased", 3);
      await waitFor(async () => (await atQuestion(3)).here === 3);
      assert.deepEqual(await atQuestion(3), { here: 3, under: 12 });
      // And stays where it is as the page before comes.
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector('[data-question="0"]'))`));
      assert.deepEqual(await atQuestion(3), { here: 3, under: 12 });
      await cdp?.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 900, y: 500 }, pageSession);
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".sp-card")`));

      await evalIn(`document.querySelector(".sp-rail").focus()`);
      await press("ArrowDown");
      await waitFor(async () => (await atQuestion(4)).here === 4);
      assert.equal((await atQuestion(4)).under, 12);
      await press("End");
      await waitFor(async () => (await atQuestion(29)).here === 29);
      await press("Home");
      await waitFor(async () => (await atQuestion(0)).here === 0);

      // Reading on moves the mark.
      await evalIn(
        `${PANE}.scrollTop += document.querySelector('[data-question="2"]').getBoundingClientRect().top - ${PANE}.getBoundingClientRect().top - 6`,
      );
      await waitFor(async () => (await atQuestion(2)).here === 2);
    });
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("the questions list ranks what was asked by its cost, opens a question in its session beside the list, goes to the next with j, and keeps its place over a reload", async () => {
    clearErrors();
    await withQuestions(async () => {
      await setViewport(1316, 900, false);
      await goto(listUrl());
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".sessions-by"))`));
      await evalIn(
        `[...document.querySelectorAll(".sessions-by button")].find((b) => b.textContent === "By question").click()`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".asked-table [data-sess-row]"))`));
      assert.ok(
        await evalIn<boolean>(
          `document.querySelector(".view-tabs [aria-pressed=true]").textContent.startsWith("Sessions: ")`,
        ),
      );
      const rows = () =>
        evalIn<string[][]>(
          `[...document.querySelectorAll("[data-sess-row]")].slice(0, 2).map((r) =>
            [r.querySelector(".asked-text").textContent.split(":")[0], r.cells[2].textContent, r.querySelector(".cost-strong span").textContent])`,
        );
      assert.deepEqual(await rows(), [
        ["Asked 3", "1", "$5.00"],
        ["Asked 20", "1", "$4.00"],
      ]);
      assert.match(
        await evalIn<string>(`document.querySelector(".sess-browser .plan").textContent`),
        /^\d+ questions(, \d+ of them \d+% of this range's cost)?$/,
      );
      const picked = () =>
        evalIn<number>(
          `[...document.querySelectorAll("[data-sess-row]")].findIndex((r) => r.classList.contains("picked"))`,
        );

      await evalIn(`document.querySelector("[data-sess-row]").click()`);
      await waitFor(async () => (await atQuestion(3).catch(() => null))?.here === 3);
      assert.deepEqual([await atQuestion(3), await picked()], [{ here: 3, under: 12 }, 0]);
      await press("j");
      await waitFor(async () => (await atQuestion(20).catch(() => null))?.here === 20);
      assert.deepEqual(
        [await atQuestion(20), await picked(), await param("sid")],
        [{ here: 20, under: 12 }, 1, "sess-asked-01"],
      );
      await shot("questions-open");

      await goto(await evalIn<string>("location.href"));
      await waitFor(async () => (await atQuestion(20).catch(() => null))?.here === 20);
      assert.deepEqual([await atQuestion(20), await picked()], [{ here: 20, under: 12 }, 1]);
      // The page the document came with is of that question alone.
      await press("k");
      await waitFor(async () => (await atQuestion(3).catch(() => null))?.here === 3);

      await press("Escape");
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".reading")`));
      await waitFor(() => evalIn<boolean>(`document.activeElement === document.querySelector("[data-sess-row]")`));

      await setViewport(390, 844, true);
      const narrow = await evalIn<{ over: number; shown: string[] }>(`({
        over: document.documentElement.scrollWidth - innerWidth,
        shown: [...document.querySelectorAll(".asked-table .scroll > table > thead th")].filter((x) => x.getClientRects().length).map((x) => x.textContent),
      })`);
      assert.deepEqual(narrow, { over: 0, shown: ["Question", "Cost"] });
    });
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("a rail with more lines than fit scrolls to the question the reader is at, and fades where it goes on", async () => {
    clearErrors();
    await withQuestions(async () => {
      await setViewport(1316, 420, false);
      await openSession("sess-asked-01", { height: 420 });
      await railShown();
      const rail = () =>
        evalIn<{ top: number; inView: number[]; cut: string[] }>(`(() => {
          const box = document.querySelector(".sp-rail");
          const room = box.getBoundingClientRect();
          return {
            top: box.scrollTop,
            inView: [...box.children].map((x) => x.getBoundingClientRect())
              .flatMap((r, k) => (r.top >= room.top - 1 && r.bottom <= room.bottom + 1 ? [k] : [])),
            cut: [...box.classList].filter((x) => x.startsWith("cut")),
          };
        })()`);
      await waitFor(async () => (await rail()).inView.includes(29));
      const end = await rail();
      assert.ok(end.top > 0 && !end.inView.includes(0), JSON.stringify(end));
      assert.deepEqual(end.cut, ["cut-top"]);

      // A line is found by its place on screen, wherever the rail is scrolled to.
      const at = await evalIn<{ x: number; y: number }>(`(() => {
        const r = document.querySelectorAll(".sp-rail > i")[25].getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + 4 };
      })()`);
      for (const type of ["mousePressed", "mouseReleased"])
        await cdp?.send("Input.dispatchMouseEvent", { type, ...at, button: "left", clickCount: 1 }, pageSession);
      await waitFor(async () => (await atQuestion(25)).here === 25);
      await cdp?.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 900, y: 300 }, pageSession);
      await evalIn(`document.querySelector(".sp-rail").focus()`);
      await press("Home");
      await waitFor(async () => (await rail()).top === 0);
      await waitFor(async () => (await rail()).cut.join() === "cut-end");
    });
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("the steps between two messages fold into a line that names the tools that ran most, and stay open as earlier pages come above them", async () => {
    clearErrors();
    await withQuestions(async () => {
      await openSession("sess-asked-01", {
        query: `&sid=sess-asked-01&st=${encodeURIComponent(new Date(askedAt[21] + 20_000).toISOString())}`,
      });
      await waitFor(async () => (await atQuestion(21)).here === 21);
      const steps = `document.querySelector('[data-question="21"]').nextElementSibling`;
      assert.equal(await evalIn<string>(`${steps}.querySelector(".sp-fold-line").textContent`), "5 stepsBash 3 · Read");
      await evalIn(`${steps}.querySelector(".sp-fold-line").click()`);
      assert.deepEqual(
        await evalIn<string[]>(`[...${steps}.querySelectorAll(".sp-steps .sp-fold-line")].map((x) => x.textContent)`),
        ["Thinking26 characters", "Bashmake 21", "Bashmake test 21", "Bashls nets 21", "Readcat knots.txt 21"],
      );
      // Pages before it are read until enough is above, and the rest as the reader goes up.
      const top = await evalIn<number>(`Math.round(${steps}.getBoundingClientRect().top)`);
      await waitFor(() => evalIn<boolean>(`document.querySelector(".sp").getAttribute("aria-busy") === "false"`));
      await new Promise((r) => setTimeout(r, 300));
      assert.deepEqual(
        await evalIn(
          `[${steps}.querySelector(".sp-fold").classList.contains("open"), Math.round(${steps}.getBoundingClientRect().top)]`,
        ),
        [true, top],
      );
      await waitFor(async () => {
        await evalIn(`${PANE}.scrollTop = Math.min(${PANE}.scrollTop, 200)`);
        return evalIn<boolean>(`!document.querySelector(".sp-lead")`);
      });
      assert.equal(await evalIn<boolean>(`${steps}.querySelector(".sp-fold").classList.contains("open")`), true);
    });
    assert.deepEqual(pageErrors, []);
  });

  test("what the agent wrote in the user's place is not shown as said by them: a stop is a line across, a summary to go on from a fold", async () => {
    clearErrors();
    await openSession("sess-old-01");
    const shown = await evalIn<{ said: number; stopped: string[]; folds: string[] }>(`({
      said: document.querySelectorAll(".sp .sp-user").length,
      stopped: [...document.querySelectorAll(".sp .sp-stopped")].map((x) => x.textContent),
      folds: [...document.querySelectorAll(".sp .sp-fold.context b")].map((x) => x.textContent),
    })`);
    assert.deepEqual(shown, {
      said: 3,
      stopped: ["Stopped by the user"],
      folds: ["Summary of the conversation before"],
    });
    await evalIn(`document.querySelector(".sp .sp-fold.context .sp-fold-line").click()`);
    await waitFor(() =>
      evalIn<boolean>(
        `(document.querySelector(".sp .sp-fold.context .sp-fold-body")?.textContent || "").includes("The lamp is lit.")`,
      ),
    );
    assert.deepEqual([...consoleErrors, ...pageErrors], []);
  });

  test("the arrow keys and j and k go from session to session, and Esc, the close button and Back give the list back as it was, at the session read last", async () => {
    clearErrors();
    await openSession();
    const ids = await evalIn<string[]>(
      `[...document.querySelectorAll("[data-sess-row]")].map((r) => r.dataset.sessRow)`,
    );
    const at = ids.indexOf("sess-alpha-01");
    assert.ok(at >= 0 && at + 2 < ids.length);
    await press("ArrowDown");
    await waitFor(async () => (await param("sid")) === ids[at + 1]);
    await press("j");
    await waitFor(async () => (await param("sid")) === ids[at + 2]);
    await press("k");
    await waitFor(async () => (await param("sid")) === ids[at + 1]);
    assert.equal(await evalIn<string>(`document.activeElement.dataset.sessRow`), ids[at + 1]);
    // From inside a conversation the keys go on to the next one.
    await evalIn(`${PANE}.focus()`);
    await press("k");
    await waitFor(async () => (await param("sid")) === ids[at]);
    assert.equal(await evalIn<boolean>(`document.activeElement === ${PANE}`), true);
    await idle();
    await press("ArrowDown");
    await waitFor(() => evalIn<boolean>(`${PANE}.scrollTop > 0`));
    assert.equal(await param("sid"), ids[at], "there the arrows scroll");
    await press("j");
    await waitFor(async () => (await param("sid")) === ids[at + 1]);

    const closed = async (how: string) => {
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".sp")`));
      assert.deepEqual(
        await evalIn(
          `[new URLSearchParams(location.search).get("sid"), document.querySelectorAll("[data-sess-row]").length]`,
        ),
        [null, ids.length],
        how,
      );
    };
    await press("Escape");
    await closed("Esc");
    await waitFor(() => evalIn<boolean>(`document.activeElement.dataset.sessRow === ${JSON.stringify(ids[at + 1])}`));
    await press("Enter");
    await idle();
    await evalIn(`document.querySelector(".sp-close").click()`);
    await closed("the close button");
    await evalIn(`${rowOf("sess-alpha-01")}.click()`);
    await idle();
    await press("j");
    await waitFor(async () => (await param("sid")) === ids[at + 1]);
    await evalIn(`document.querySelector('.head-steps [aria-label="Back"]').click()`);
    await closed("one step Back, however many sessions were read");
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("words searched in the list open a session where they are, in the folds that hold them, marked; the box in its head finds others, and says when no part has them all", async () => {
    clearErrors();
    await setViewport(1316, 900, false);
    await goto(listUrl());
    await evalIn(`document.querySelector("#req-search").focus()`);
    await typeIn("knots.txt 21");
    await press("Enter");
    await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".sess-passage mark").length >= 2`));
    assert.deepEqual(
      await evalIn(
        `[...document.querySelectorAll("[data-sess-row]")].map((r) => [r.dataset.sessRow, r.querySelector(".sess-passage mark").textContent])`,
      ),
      [["sess-asked-01", "knots.txt"]],
    );
    await evalIn(`${rowOf("sess-asked-01")}.click()`);
    await idle();
    const found = () =>
      evalIn<{ marks: string[]; hits: number; step: string; under: number; box: string | null; note: string }>(`(() => {
        const hit = document.querySelector(".sp-item.hit");
        return {
          marks: [...new Set([...(CSS.highlights.get("found-words") || [])].map((r) => r.toString()))],
          hits: document.querySelectorAll(".sp-item.hit").length,
          step: hit?.querySelector(".sp-fold-line, .sp-plain")?.textContent ?? "",
          under: hit && Math.round(hit.getBoundingClientRect().top - ${PANE}.getBoundingClientRect().top),
          box: document.querySelector(".sp-top input")?.value ?? null,
          note: document.querySelector(".sp-count")?.textContent ?? "",
        };
      })()`);
    assert.deepEqual(await found(), {
      marks: ["knots.txt", "21"],
      hits: 1,
      step: "Readcat knots.txt 21",
      under: 12,
      box: null,
      note: "",
    });
    assert.equal(await evalIn<string>(`document.querySelector(".sp-title").textContent`), "Mend the harbour nets");
    // The count moves on before the page does, and until that is there no key or button goes further.
    const counted = (note: RegExp) =>
      waitFor(
        async () => note.test((await found()).note) && !(await evalIn(`!!document.querySelector(".sp-convo.leaving")`)),
      );

    // The box opens with the words last found, to be typed over.
    await evalIn(`document.querySelector('.sp-top [aria-label="Find words in the conversation"]').click()`);
    await waitFor(async () => (await found()).box === "knots.txt 21");
    await typeIn('"in WIND 12"');
    await press("Enter");
    await waitFor(async () => (await found()).step.startsWith("Asked 12"));
    assert.deepEqual((await found()).marks, ["in wind 12"], "in any case, and side by side when in quotes");
    await typeIn(" or not");
    await press("Enter");
    await waitFor(async () => (await found()).note === "Not found");
    assert.deepEqual([(await found()).marks, (await found()).hits], [[], 0]);

    // The find key takes the words in the box to type over. Of many places the newest is shown first, and Enter goes back.
    await findKey();
    await typeIn("wind");
    await press("Enter");
    await counted(/^(\d+) \/ \1$/);
    const last = (await found()).step;
    const many = Number((await found()).note.split(" / ")[1]);
    assert.ok(many > 2, `${many}`);
    await press("Enter");
    await counted(new RegExp(`^${many - 1} / ${many}$`));
    assert.notEqual((await found()).step, last);
    for (const at of [many, 1]) {
      await evalIn(`document.querySelector('.sp-find [aria-label="The one after"]').click()`);
      await counted(new RegExp(`^${at} / ${many}$`));
      assert.equal((await found()).hits, 1);
    }
    // What the tool calls have of the words is a click away.
    await findKey();
    await typeIn("knots");
    await press("Enter");
    await waitFor(() => evalIn<boolean>(`document.querySelector(".sp-others:enabled")?.textContent === "10 in steps"`));
    await evalIn(`document.querySelector(".sp-others").click()`);
    await counted(/^Steps: 10 \/ 10$/);
    assert.match((await found()).step, /^Readcat knots\.txt/);

    // Esc closes the box, and gives the keys to the conversation; the next Esc closes the session.
    await press("Escape");
    await waitFor(async () => (await found()).box === null);
    assert.equal(await evalIn<boolean>(`document.activeElement === ${PANE}`), true);
    await press("Escape");
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".sp")`));
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("a find brings words far down a long message into view, showing it whole", async () => {
    clearErrors();
    await openSession("sess-cut-01");
    await evalIn(`document.querySelector('.sp-top [aria-label="Find words in the conversation"]').click()`);
    await waitFor(() => evalIn<boolean>(`document.activeElement.type === "search"`));
    await typeIn("heron river");
    await press("Enter");
    await waitFor(() => evalIn<boolean>(`CSS.highlights.get("found-words")?.size === 2`));
    assert.deepEqual(
      await evalIn(`(() => {
        const pane = ${PANE}.getBoundingClientRect();
        const word = [...CSS.highlights.get("found-words")][0].getBoundingClientRect();
        return { word: word.top > pane.top && word.bottom < pane.bottom, rest: Boolean(document.querySelector(".sp-item.hit .sp-tail")) };
      })()`),
      { word: true, rest: false },
    );
    assert.deepEqual(pageErrors, []);
  });

  test("a message with little after it on the page loaded is brought to the pane's top all the same, and stays there as the rest comes", async () => {
    clearErrors();
    await openSession("sess-old-01");
    await evalIn(`document.querySelector(".sp-top [aria-label='Find words in the conversation']").click()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".sp-top input"))`));
    await typeIn("winds the clockwork");
    await press("Enter");
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".sp-item.hit"))`));
    // The next page is read by itself.
    await waitFor(() =>
      evalIn<boolean>(`document.querySelector(".sp-convo").textContent.includes("The keeper does.")`),
    );
    const [gap, answer] = await evalIn<[number, string]>(`(() => {
      return [
        Math.round(document.querySelector(".sp-item.hit").getBoundingClientRect().top - ${PANE}.getBoundingClientRect().top),
        document.querySelector(".sp-convo > :last-child .sp-answer").textContent.slice(0, 16),
      ];
    })()`);
    assert.ok(Math.abs(gap - 12) <= 1, `${gap}`);
    assert.equal(answer, "The keeper does.", "a mark of the agent's own app is left out");
    assert.deepEqual([...consoleErrors, ...pageErrors], []);
  });

  test("a request in the log names its session, and opens the conversation at the question it was made for", async () => {
    clearErrors();
    await withQuestions(async () => {
      await setViewport(1316, 900, false);
      await goto(listUrl("&session=sess-asked-01").replace("mode=sessions", "mode=records"));
      await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".view-stage tr.req-row").length === 30`));
      const row = `document.querySelectorAll(".view-stage tr.req-row")[29 - 20]`;
      assert.match(await evalIn<string>(`${row}.textContent`), /Mend the harbour nets/);
      await evalIn(`${row}.click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(${named(".view-stage", "Open in the conversation")})`));
      await evalIn(`${named(".view-stage", "Open in the conversation")}.click()`);
      await idle();
      await waitFor(async () => (await atQuestion(20)).here === 20);
      assert.deepEqual([await param("sid"), await atQuestion(20)], ["sess-asked-01", { here: 20, under: 12 }]);
      // A link to it opens there too.
      await evalIn("location.reload()");
      await waitFor(async () => (await atQuestion(20)).under === 12);
    });
    assert.deepEqual(pageErrors, []);
  });

  test("a session magpie has no transcript of shows its requests, and says why and how to keep conversations from now on", async () => {
    clearErrors();
    await openSession("sess-beta-01");
    assert.deepEqual(
      await evalIn(`({
        title: document.querySelector(".sp-title").textContent,
        note: document.querySelector(".sp-note").textContent,
        turns: document.querySelectorAll(".sp .sp-turn").length,
        source: document.querySelector(".sp-src").textContent,
        find: Boolean(document.querySelector('.sp-top [aria-label="Find words in the conversation"]')),
        rail: Boolean(document.querySelector(".sp-rail")),
      })`),
      {
        title: "Codex · sess-bet",
        note: 'magpie has no transcript of this session: its agent kept none, or has deleted it. To keep conversations from now on, turn on "Record gateway conversations" in magpie\'s Sessions.',
        turns: 1,
        source: "No text, only the request timeline",
        find: false,
        rail: false,
      },
    );
    assert.deepEqual(pageErrors, []);
  });

  test("a request of a session opens in place: its figures, why its content is not to be had, and all of it where magpie's request archive has it", async () => {
    clearErrors();
    assert.ok(ledger);
    const tb = ledger.rowsFor([]);
    const i = Array.from({ length: tb.n }, (_, k) => k).find((k) => tb.session.at(k) === "sess-beta-01") ?? -1;
    const begun = new Date(tb.t[i]).toISOString();
    const dir = path.join(tmpDir, "request-archive", begun.slice(0, 10));
    const stub = magpieStub as unknown as {
      routeRecord?: (...args: number[]) => Promise<unknown>;
      tellsRoutes: () => Promise<boolean>;
    };
    const { tellsRoutes } = stub;
    const turn = `document.querySelector(".sp .sp-turn")`;
    const notes = () =>
      evalIn<string>(`[...document.querySelectorAll(".sp-turn-more .rc-note")].map((x) => x.textContent).join(" ")`);
    const fold = (name: string) =>
      `[...document.querySelectorAll(".rc-name")].find((x) => x.querySelector("b").textContent === ${JSON.stringify(name)})`;
    try {
      await openSession("sess-beta-01");
      assert.equal(await evalIn<string>(`${turn}.getAttribute("aria-expanded")`), "false");
      await evalIn(`${turn}.click()`);
      await waitFor(async () => /turn on "Request archive"/.test(await notes()));
      assert.match(await notes(), /^This computer has no file of this session/);
      assert.equal(await evalIn<boolean>(`Boolean(${fold("Why this account")})`), false, "a magpie that cannot tell");
      assert.match(
        await evalIn<string>(`document.querySelector(".sp-turn-more .req-facts").textContent`),
        new RegExp(`Route number ${tb.routeId[i] || "—"}.*Input.*Output`),
      );
      if (tb.routeId[i]) {
        const seat = (who: string, more = {}) => ({ model: "codex/m", name: "ChatGPT", who, ...more });
        let asked: number[] = [];
        stub.routeRecord = async (...args: number[]) => {
          asked = args;
          return {
            route: {
              affinity: { kept: false, why: "spent" },
              tries: [
                seat("first@example.com", { done: true, status: 429, error: "usage limit reached", ms: 800 }),
                seat("second@example.com", { done: true, status: 200, ms: 2400 }),
              ],
              order: [seat("first@example.com", { used: 97 }), seat("second@example.com", { used: 12 })],
              left: [seat("third@example.com", { why: "usage_cap" })],
            },
          };
        };
        stub.tellsRoutes = async () => true;
        await evalIn(`${turn}.click()`);
        await waitFor(() => evalIn<boolean>(`!document.querySelector(".sp-turn-more")`));
        await evalIn(`${turn}.click()`);
        await waitFor(() => evalIn<boolean>(`Boolean(${fold("Why this account")})`));
        await evalIn(`${fold("Why this account")}.click()`);
        await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".rr-seats > li").length === 3`));
        assert.deepEqual(asked, [tb.routeId[i], Math.floor(tb.t[i] / 1000) * 1000]);
        assert.equal(
          await evalIn<string>(`document.querySelector(".rr-why").textContent`),
          "The account that answered before had used up its quota.",
        );
        assert.deepEqual(
          await evalIn<string[]>(
            `[...document.querySelectorAll(".rr-seats > li")].map((x) => [...x.children].map((c) => c.textContent).join(" | "))`,
          ),
          [
            "ChatGPT · first@example.com | 97% used | failed: usage limit reached",
            "ChatGPT · second@example.com | 12% used | answered in 2.4s",
            "ChatGPT · third@example.com |  | left out: at the usage cap you set",
          ],
        );
        await shot("request-route");
      }
      await evalIn(`${turn}.click()`);
      assert.equal(await evalIn<number>(`document.querySelectorAll(".sp-turn-more").length`), 0);

      if (!tb.routeId[i]) return;
      const body = {
        model: "m",
        stream: true,
        instructions: "Answer in one line.",
        tools: [{ type: "function", name: "chart", description: "Reads a chart" }],
        input: Array.from({ length: 40 }, (_, k) => ({
          role: k === 38 ? "assistant" : "user",
          content: `where is harbour ${k}?`,
        })),
      };
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, `${begun.slice(11, 19).replaceAll(":", "")}-00000000000000aa.json`),
        JSON.stringify({
          id: "x",
          call: { id: 1, route: tb.routeId[i] },
          request: {
            method: "POST",
            path: "/v1/responses",
            headers: { "User-Agent": ["boat/1"] },
            body: JSON.stringify(body),
          },
          response: { status: 200, body: 'data: {"type":"response.output_text.delta","delta":"By the sea."}\n\n' },
        }),
      );
      await evalIn(`${turn}.click()`);
      await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".rc-side > h4").length === 4`));
      const listed = () =>
        evalIn<number>(`${fold("Messages")}.closest(".rc-fold").querySelectorAll(".rc-in > .rc-fold").length`);
      const shown = await evalIn<{ sides: string[]; open: string[] }>(`(() => ({
        sides: [...document.querySelectorAll(".rc-side > h4")].map((x) => x.firstChild.textContent),
        open: [...document.querySelectorAll(".rc .rc-body")].map((x) => x.textContent),
      }))()`);
      assert.deepEqual(shown.sides, [
        "Added to the conversation",
        "The model answered",
        "The whole request",
        "The whole answer",
      ]);
      assert.deepEqual(shown.open, ["where is harbour 39?", "By the sea."], "what is new is open, the whole folded");
      await evalIn(`${fold("Parameters")}.click()`);
      assert.deepEqual(
        await evalIn<string[]>(`[...document.querySelector(".rc-fields").children].map((x) => x.textContent)`),
        ["modelm", "streamtrue"],
      );
      await evalIn(`${fold("Messages")}.click()`);
      assert.equal(await listed(), 30);
      await evalIn(`${named(".rc-whose", "The user's 39")}.click()`);
      await waitFor(async () => (await listed()) === 39);
      await evalIn(`${named(".rc-whose", "All 40")}.click()`);
      await waitFor(async () => (await listed()) === 30);
      await shot("request-content");
      await evalIn(`${named(".rc", "Show the 10 before these")}.click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(${fold("1 · user")})`));
      for (const [name, text] of [
        ["System prompt", "Answer in one line."],
        ["Its words", "By the sea."],
        ["Tools", "chart"],
      ]) {
        await evalIn(`${fold(name)}.click()`);
        assert.match(await evalIn<string>(`${fold(name)}.closest(".rc-fold").textContent`), new RegExp(text));
      }
      assert.deepEqual([...consoleErrors, ...pageErrors], []);
    } finally {
      stub.tellsRoutes = tellsRoutes;
      fs.rmSync(path.join(tmpDir, "request-archive"), { recursive: true, force: true });
    }
  });

  test("beside its conversation a session has its requests, each under its question with what it added and what came back, and one leads to the other", async () => {
    clearErrors();
    const visible = (what: string) =>
      `[...document.querySelectorAll(${JSON.stringify(what)})].filter((x) => x.getClientRects().length)`;
    const opt = (k: number) => `document.querySelectorAll(".sp-shows .opt")[${k}]`;
    await withQuestions(async () => {
      await openSession("sess-asked-01");
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".sp-shows"))`));
      assert.equal(await evalIn<string>(`${opt(2)}.innerText`), "Requests");
      await railShown();
      await evalIn(`${opt(2)}.click()`);
      await waitFor(() => evalIn<boolean>(`${visible(".sp-turn")}.length === 30`));
      const listed = await evalIn<{ over: number; first: string; said: number }>(`({
        over: ${visible(".sp-for")}.length,
        first: ${visible(".sp-for")}[0].textContent,
        said: ${visible(".sp-convo")}.length,
      })`);
      assert.deepEqual([listed.over, listed.said], [30, 0]);
      assert.match(listed.first, /^Question 1Asked 0: how do the nets hold in wind 0\?.*\$0\.10 · 1 request/);

      await evalIn(`${visible(".sp-turn")}[6].click()`);
      await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".rc-side").length === 2`));
      const sides = await evalIn<string[][]>(
        `[...document.querySelectorAll(".rc-side")].map((x) => [...x.querySelectorAll(".rc-name > b")].map((b) => b.textContent))`,
      );
      assert.deepEqual(sides, [["Result of Bash", "Result of Bash", "Result of Bash", "Result of Read"], ["Reply"]]);
      assert.match(
        await evalIn<string>(`document.querySelectorAll(".rc-side")[1].querySelector("pre").textContent`),
        /^\*\*Told 6\./,
      );
      assert.match(
        await evalIn<string>(`document.querySelector(".rc").textContent`),
        /From the agent's own file.*turn on "Request archive"/,
      );
      await shot("session-requests");

      // To the question of the request, on a page of the conversation not read yet or read.
      await evalIn(`${visible(".sp-turn")}[20].click()`);
      await waitFor(() => evalIn<boolean>(`${visible(".sp-turn-more")}.length === 2`));
      await evalIn(`${visible(".sp-turn-more")}[1].querySelector(".text.action").click()`);
      await waitFor(async () => (await atQuestion(20)).here === 20);
      assert.deepEqual(await atQuestion(20), { here: 20, under: 12 });
      assert.equal(await evalIn<number>(`${visible(".sp-timeline")}.length`), 0);

      // And back: the list as it was left, or from a question's own requests on.
      await evalIn(`${opt(2)}.click()`);
      assert.equal(await evalIn<number>(`${visible(".sp-turn-more")}.length`), 2);
      await evalIn(`${opt(0)}.click()`);
      await evalIn(`document.querySelector('[data-question="20"] button.sp-spent').click()`);
      // The question's own are in view, with those before it read above.
      const own = `${visible(".sp-for")}.find((x) => x.textContent.startsWith("Question 21"))`;
      const pane = `${visible(".sess-scroll")}[0]`;
      await waitFor(() => evalIn<boolean>(`${visible(".sp-turn")}.length === 30`));
      const [under, height] = await evalIn<number[]>(
        `[Math.round(${own}.getBoundingClientRect().top - ${pane}.getBoundingClientRect().top), ${pane}.clientHeight]`,
      );
      assert.ok(under >= 0 && under < height, `${under}px under the pane's top`);

      await setViewport(390, 844, true);
      await evalIn(`${visible(".sp-turn")}[3].click()`);
      await waitFor(() => evalIn<boolean>(`${visible(".rc-side")}.length > 0`));
      assert.equal(await evalIn<number>("document.documentElement.scrollWidth - innerWidth"), 0);
      const [title, asked] = await evalIn<number[]>(
        `[document.querySelector(".sp-title"), ${visible(".sp-for-text")}[0]].map((x) => x.getBoundingClientRect().width)`,
      );
      assert.ok(title > 180 && asked > 180, `the title has ${title}px and a question ${asked}px`);
      await shot("session-requests-390");
    });
    assert.deepEqual([...consoleErrors, ...pageErrors], []);
  });

  test("a reader faster than the pages come sees lines where the conversation goes on and what is being read, or why it failed, never a blank pane", async () => {
    clearErrors();
    const room = () =>
      evalIn<{ lines: number; says: string; inView: boolean }>(`(() => {
        const pane = ${PANE}.getBoundingClientRect();
        const next = document.querySelector(".sp-lead > .sp-next");
        const r = next?.getBoundingClientRect();
        return {
          lines: [...document.querySelectorAll(".sp-awaited > .skeleton")].filter((x) => {
            const y = x.getBoundingClientRect();
            return y.top > pane.top && y.bottom < pane.bottom;
          }).length,
          says: next?.textContent ?? "",
          inView: Boolean(r) && r.top >= pane.top && r.bottom <= pane.bottom,
        };
      })()`);
    await openSession("sess-long-01");
    await holdingPages(async ({ letGo, fail }) => {
      await evalIn(`${PANE}.scrollTop = 0`);
      await waitFor(async () => (await room()).says === "Reading back…");
      const waits = await room();
      assert.ok(waits.lines > 10 && waits.inView, JSON.stringify(waits));
      await evalIn(`(() => {
        window.saidNext = new Set();
        new MutationObserver(() => window.saidNext.add(document.querySelector(".sp-next")?.textContent ?? "")).observe(
          document.querySelector(".sp-lead"),
          { childList: true, subtree: true, characterData: true, attributes: true },
        );
      })()`);
      await shot("session-reading-on");
      // It says so before the page is asked for.
      await waitFor(async () => {
        fail();
        return /Load earlier$/.test((await room()).says);
      });
      assert.ok((await room()).inView, "the failure is said where the reader is");
      const rows = await evalIn<number>(`document.querySelectorAll(".sp-item").length`);
      await evalIn(`${named(".sp-next", "Load earlier")}.click()`);
      await waitFor(async () => (await room()).says === "Reading back…");
      await evalIn(`window.saidNext.clear()`);
      await waitFor(async () => {
        letGo();
        return evalIn<boolean>(`(() => {
          ${PANE}.scrollTop = 0;
          return document.querySelector(".sp-next") === null;
        })()`);
      });
      assert.deepEqual(
        await evalIn<string[]>(`[...window.saidNext].filter((x) => x && x !== "Reading back…")`),
        [],
        "it says one thing from page to page",
      );
      assert.ok((await evalIn<number>(`document.querySelectorAll(".sp-item").length`)) > rows);
    });
    // A question whose page is still being read is marked at once.
    await withQuestions(async () => {
      await openSession("sess-asked-01");
      await railShown();
      await waitFor(() => evalIn<boolean>(`document.querySelector(".sp").getAttribute("aria-busy") === "false"`));
      await holdingPages(async ({ letGo }) => {
        assert.equal(await evalIn<boolean>(`Boolean(document.querySelector('[data-question="0"]'))`), false);
        await evalIn(`document.querySelector(".sp-rail").focus()`);
        await press("Home");
        await waitFor(() =>
          evalIn<boolean>(`document.querySelector(".sp-card > span")?.textContent === "Opening question 1…"`),
        );
        assert.equal(
          await evalIn<number>(
            `[...document.querySelectorAll(".sp-rail > i")].findIndex((x) => x.classList.contains("going"))`,
          ),
          0,
        );
        letGo();
        await waitFor(async () => (await atQuestion(0)).here === 0);
        // Its end is not loaded any more, and the button reads it again.
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".sp-newer"))`));
      });
      await waitFor(async () => {
        await evalIn(`document.querySelector(".sp-newer button")?.click()`);
        return (await leftBelow()) <= 1 && (await atQuestion(29)).here === 29;
      });
    });
    assert.deepEqual(pageErrors, []);
  });

  test("a session's menu copies the command that resumes it and its id, and its requests open in the log", async () => {
    clearErrors();
    await openSession();
    const menu = `document.querySelector('.sp-top [aria-haspopup="menu"]')`;
    const toast = () => evalIn<string>(`document.querySelector("#toast")?.textContent || ""`);
    // Copying takes a press of the user's, which a click from here is not.
    await evalIn(
      `(window.__copied = [], document.execCommand = () => window.__copied.push(document.activeElement.value) > 0)`,
    );
    for (const [item, said] of [
      ["Copy the command that resumes it", "Copied the command"],
      ["Copy the session ID", "Copied Session ID"],
      ["Copy the folder's path", "Copied the folder"],
    ]) {
      await evalIn(`${menu}.click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".menu-item"))`));
      await evalIn(
        `[...document.querySelectorAll(".menu-item")].find((b) => b.textContent === ${JSON.stringify(item)}).click()`,
      );
      await waitFor(async () => (await toast()) === said);
    }
    assert.deepEqual(await evalIn("window.__copied"), [
      "claude --resume sess-alpha-01",
      "sess-alpha-01",
      "/work/fixture",
    ]);

    await openRequestLog(pageSession);
    await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".view-stage tr.req-row").length === 2`));
    assert.deepEqual(
      [await param("mode"), await param("session"), await param("sid")],
      ["records", "sess-alpha-01", null],
    );
    assert.deepEqual(pageErrors, []);
  });

  test("a session's subagents have a list beside its conversation, by task and cost; each opens in the pane, leads back and to its requests, and Back gives it as it was left", async () => {
    assert.ok(ledger);
    clearErrors();
    const id = "sess-asked-01";
    const from = 76000;
    const long =
      "Read every log of the harbour master since the spring tide and list the boats that came in without a light";
    // One of Claude Code's own, one of a workflow, and as many as do not fit the list.
    const notes: [string, string, string, string][] = [
      ["a1f0", "", "Explore", long],
      ["a2f0", "workflows/run-1", "general-purpose", "Mend the third net"],
    ];
    const row = makeMockRows()[0];
    const add = (k: number, cost: number, subagent = "") => ({
      ...row,
      t: new Date(askedAt[0] + 20_000 + k * 1000).toISOString(),
      route_id: from + k,
      session: id,
      cost,
      subagent,
    });
    const others = Array.from({ length: 20 }, (_, k) => add(k + 4, 0.1, `unnamed-subagent-with-a-long-id-${k}`));
    ledger.merge([add(0, 2), add(1, 5, "a1f0"), add(2, 1, "a1f0"), add(3, 3, "a2f0"), ...others]);
    for (const [sub, dir, agentType, description] of notes) {
      const file = path.join(tmpDir, id, "subagents", dir, `agent-${sub}.meta.json`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ agentType, description }));
    }
    const list = `document.querySelector(".sp-agents")`;
    const button = named(".sp-shows", "Subagents");
    const filled = () => waitFor(() => evalIn<boolean>(`${list}?.getAttribute("aria-busy") === "false"`));
    try {
      for (const [width, theme] of [
        [1316, "light"],
        [390, "dark"],
      ] as const) {
        await openSession(id, { width, theme });
        await waitFor(() => evalIn<boolean>(`Boolean(${button})`));
        assert.equal(await evalIn<boolean>(`${list}.getClientRects().length === 0`), true);
        await evalIn(`${button}.click()`);
        await filled();
        // Those nothing tells the task of are one line until asked for.
        assert.equal(await evalIn<number>(`${list}.querySelectorAll("button.sp-agent").length`), 2);
        await waitFor(async () =>
          (await evalIn<string>(`${list}.innerText`)).includes("20 without a recorded conversation ($2.00)"),
        );
        await evalIn(`${named(".sp-agents", "Show")}.click()`);
        await waitFor(() => evalIn<boolean>(`document.getAnimations().every((x) => x.playState !== "running")`));
        const got = await evalIn<{ rows: string[][]; fits: boolean; scrolls: boolean; low: string[] }>(`(() => {
          const list = ${list}.parentElement;
          return {
            rows: [...list.querySelectorAll(".sp-agent")].slice(0, 4).map((x) => [...x.children].map((y) => y.textContent)),
            fits: list.scrollWidth <= list.clientWidth && document.documentElement.scrollWidth <= innerWidth,
            scrolls: list.scrollHeight > list.clientHeight,
            low: ${LOW_CONTRAST_TEXT},
          };
        })()`);
        const at = await clock(askedAt[0] + 21_000);
        assert.deepEqual(
          got.rows.map(([name, , cost]) => [name, cost]),
          [
            ["Main agent", "$2.00"],
            [long, "$6.00"],
            ["Mend the third net", "$3.00"],
            ["Subagent unnamed-subagent-with-a-long-id-0", "$0.10"],
          ],
        );
        assert.ok(got.rows[1][1].startsWith("Explore · ") && got.rows[1][1].includes(at), got.rows[1][1]);
        assert.match(got.rows[1][1], / · 2 requests$/);
        assert.deepEqual([got.fits, got.scrolls, got.low], [true, true, []], `${width}`);
        await shot(`session-agents-${width}-${theme}`);
      }

      await openSession(id);
      await waitFor(() => evalIn<boolean>(`Boolean(${button})`));
      await evalIn(`${button}.click()`);
      await filled();
      const opened = `document.querySelector(".sp-sub-top")`;
      const openFirst = async () => {
        await evalIn(`${list}.querySelectorAll("button")[0].click()`);
        await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".sp-sub .sp-turn").length === 2`));
      };
      await openFirst();
      assert.equal(await evalIn<string>(`${opened}.querySelector("b").textContent`), long);
      assert.equal(
        await evalIn<string>(`document.querySelector(".sp-sub .sp-note").textContent`),
        "Its conversation was not recorded.",
      );
      assert.equal(await evalIn<boolean>(`${list}.getClientRects().length === 0`), true);
      // Esc goes back to the list, and only from there closes the session.
      await press("Escape");
      await waitFor(() => evalIn<boolean>(`${opened} === null && ${list}.getClientRects().length === 1`));
      assert.equal(await param("sid"), id);

      await openFirst();
      await evalIn(`${named(".sp-sub-top", "View requests")}.click()`);
      await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".view-stage tr.req-row").length === 2`));
      assert.deepEqual(
        [await param("mode"), await param("session"), await param("subagent"), await param("sid")],
        ["records", id, "a1f0", null],
      );
      await evalIn(`document.querySelector('.head-steps [aria-label="Back"]').click()`);
      await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".sp-sub .sp-turn").length === 2`));
      await evalIn(`${named(".sp-sub-top", "Back to the session")}.click()`);
      await filled();
      assert.equal(await evalIn<boolean>(`${list}.getClientRects().length === 1`), true);
    } finally {
      ledger.drop(askedAt[0], askedAt[0] + 60_000, routeIn(from, from + 30));
      fs.rmSync(path.join(tmpDir, id), { recursive: true, force: true });
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("a long list of sessions and the request log load more as their end is neared, alone and beside a conversation, and stay loaded over a reload", async () => {
    assert.ok(ledger);
    clearErrors();
    const from = 77000;
    const n = 130;
    const start = Date.now() - 20 * 60_000;
    const row = makeMockRows()[0];
    // Two requests a session, as those of one are folded away.
    const added = Array.from({ length: 2 * n }, (_, k) => ({
      ...row,
      t: new Date(start + k * 1000).toISOString(),
      route_id: from + k,
      session: `sess-many-${k % n}`,
      cost: 0.01,
    }));
    ledger.merge(added);
    const rows = () => evalIn<number>(`document.querySelectorAll(".view-stage tr.req-row").length`);
    const toEnd = () => evalIn(`window.scrollTo(0, document.documentElement.scrollHeight)`);
    try {
      await setViewport(1316, 900, false);
      await goto(listUrl());
      await waitFor(async () => (await rows()) >= 30);
      assert.equal(await param("page"), null, "no more than is near");
      await toEnd();
      await waitFor(async () => (await rows()) >= 60);
      const asked = await evalIn<string[]>(
        `performance.getEntriesByType("resource").map((x) => x.name).filter((x) => x.includes("page=2"))`,
      );
      assert.ok(asked.length > 0 && asked[0].includes("add=1"), "the added rows alone");
      const y = await evalIn<number>("window.scrollY");
      assert.ok(y > 300, `${y}`);
      await evalIn("location.reload()");
      await waitFor(async () => (await rows()) >= 60 && Math.abs((await evalIn<number>("window.scrollY")) - y) < 40);

      await evalIn(`document.querySelectorAll(".view-stage tr.req-row")[40].click()`);
      await idle();
      const list = `document.querySelector(".sess-list")`;
      const before = await rows();
      await evalIn(`${list}.scrollTop = ${list}.scrollHeight`);
      await waitFor(async () => (await rows()) > before);
      assert.ok(await evalIn<boolean>(`${list}.scrollTop > 500`), "the list stays where it was scrolled");

      // A long list is read again from its first page once the reader is back at its top.
      await goto(listUrl());
      for (const more of [30, 60, 90, 120]) {
        await waitFor(async () => (await rows()) >= more);
        await toEnd();
      }
      await evalIn("window.scrollTo(0, 0)");
      await waitFor(async () => (await rows()) < 90 && Number((await param("page")) ?? 1) < 3);

      await goto(listUrl().replace("mode=sessions", "mode=records"));
      await waitFor(async () => (await rows()) >= 50);
      await toEnd();
      await waitFor(async () => (await rows()) >= 100);
    } finally {
      ledger.drop(start - 1000, start + 2 * n * 1000 + 1000, routeIn(from, from + 2 * n));
    }
    assert.deepEqual([...pageErrors, ...consoleErrors], []);
  });

  test("at 390px an open session takes the page, with its folds open nothing overflows, and All sessions leads back", async () => {
    clearErrors();
    await withQuestions(async () => {
      await openSession("sess-asked-01", { width: 390 });
      await evalIn(`document.querySelectorAll(".sp .sp-fold-line").forEach((b) => b.click())`);
      await evalIn(`document.querySelectorAll(".sp-steps .sp-fold-line").forEach((b) => b.click())`);
      await shot("session-390-light-en");
      const fit = await evalIn<{ page: number; inner: number; list: boolean; out: string[] }>(`(() => {
        const sp = document.querySelector(".sp");
        // Text in a box of its own may scroll inside it.
        const out = [...sp.querySelectorAll("*")]
          .filter((e) => !e.parentElement.closest(".sp-pre, .sp-fold-body > .sp-plain, .ai-output pre, .ai-output .scroll"))
          .filter((e) => { const b = e.getBoundingClientRect(); return b.width > 0 && (b.right > innerWidth + 0.5 || b.left < -0.5); })
          .map((e) => e.tagName + "." + e.className);
        return { page: document.documentElement.scrollWidth, inner: innerWidth, list: document.querySelector(".sess-list").getClientRects().length > 0, out };
      })()`);
      assert.deepEqual(fit, { page: 390, inner: 390, list: false, out: [] });
      await evalIn(`document.querySelector(".sess-back").click()`);
      await waitFor(() =>
        evalIn<boolean>(
          `!document.querySelector(".sp") && document.querySelector(".sess-list").getClientRects().length > 0`,
        ),
      );
    });
    assert.deepEqual(pageErrors, []);
  });

  test("an open session's text reaches 4.5:1 in light and dark, with its folds and its find box open, and as a timeline", async () => {
    const contrast = LOW_CONTRAST_TEXT.replace(
      `document.querySelectorAll("body *")`,
      `document.querySelectorAll(".sp *")`,
    );
    assert.notEqual(contrast, LOW_CONTRAST_TEXT);
    await withQuestions(async () => {
      for (const theme of ["light", "dark"]) {
        await openSession("sess-asked-01", { theme });
        await evalIn(`document.querySelectorAll(".sp .sp-fold-line").forEach((b) => b.click())`);
        // Details that show under the pointer count too.
        await evalIn(
          `document.head.insertAdjacentHTML("beforeend", "<style>.sp-fold-sum, .sp-meta { opacity: 1 !important; transition: none !important; }</style>")`,
        );
        assert.deepEqual(await evalIn<string[]>(contrast), [], `${theme} conversation`);
        await evalIn(`document.querySelector('.sp-top [aria-label="Find words in the conversation"]').click()`);
        assert.deepEqual(await evalIn<string[]>(contrast), [], `${theme} find box`);
        await openSession("sess-beta-01", { theme });
        assert.deepEqual(await evalIn<string[]>(contrast), [], `${theme} timeline`);
      }
    });
  });

  test("Back to the step a session was open on shows it as it was left, and coming to it by the tabs reads it again", async () => {
    clearErrors();
    await openSession();
    /** Where each read of it began. */
    const reads = () =>
      (sessionCli?.calls() || [])
        .filter((c) => c[1] === "show" && c[2] === "claude:sess-alpha-01")
        .map((c) => c[c.indexOf("--from") + 1]);
    const tab = async (name: string, view: string) => {
      await evalIn(
        `[...document.querySelectorAll(".ptabs button")].find((b) => b.textContent.includes(${JSON.stringify(name)})).click()`,
      );
      await shownView(view);
    };
    const shownView = (view: string) =>
      waitFor(
        async () =>
          (await param("view")) === view && (await evalIn<boolean>(`!document.querySelector("[aria-busy=true]")`)),
      );
    const tool = `document.querySelector(".sp-fold.tool .sp-fold-line")`;
    await toStart();
    await evalIn(`${tool}.click()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".sp-fold.tool.open"))`));
    await evalIn(`${PANE}.scrollTop = 500`);
    await new Promise((r) => setTimeout(r, 100));
    const before = reads();

    await tab("Usage", "usage");
    await evalIn(`document.querySelector('.head-steps [aria-label="Back"]').click()`);
    await shownView("requests");
    await idle();
    assert.deepEqual(
      [await evalIn(`[${tool}.getAttribute("aria-expanded"), Math.round(${PANE}.scrollTop)]`), reads()],
      [
        ["true", 500],
        [...before, "200"],
      ],
      "with its fold open, where it was scrolled, reading only what came after its end",
    );

    // A visit by the tabs is a new step, at the same session.
    await tab("Usage", "usage");
    await tab("Requests", "requests");
    await idle();
    assert.ok(reads().length > before.length + 1);
    assert.equal(await evalIn(`${tool}.getAttribute("aria-expanded")`), "false");
    assert.ok((await leftBelow()) <= 1, "at its newest part");
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("with conversation content turned off, Back to a step a session was open on shows no text it had kept", async () => {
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
    await openSession();
    assert.match(await evalIn<string>(`document.querySelector(".sp").textContent`), /Question 39/);
    await openRequestLog(pageSession);
    await waitFor(async () => (await param("mode")) === "records");
    try {
      await setConversation(false);
      await evalIn(`document.querySelector('.head-steps [aria-label="Back"]').click()`);
      await waitFor(async () => (await param("mode")) === "sessions");
      await waitFor(() =>
        evalIn<boolean>(
          `Boolean(document.querySelector(".sp .sp-note")) && document.querySelector(".sp").getAttribute("aria-busy") === "false"`,
        ),
      );
      assert.deepEqual(
        await evalIn(`({
          text: /Question \\d|Fixture session/.test(document.querySelector(".sess-browser").textContent),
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

  test("Back from a session's requests shows it with every page it had loaded, where it was scrolled", async () => {
    clearErrors();
    await withRequests("sess-long-01", [Date.now() - 30 * 60_000], async () => {
      await openSession("sess-long-01", { theme: "dark" });
      const { left, back } = await backFromSessionRequests(pageSession);
      assert.deepEqual(back, left);
    });
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("a recorded session shows its main agent's conversation, a subagent in a line where it began that opens its own in the pane, and a request's further parts on demand", async () => {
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
      await openSession("sess-rec-01", { theme: "dark" });
      const main = `[...document.querySelectorAll(".sp > .sp-convo > .sp-item")].filter((x) => !x.closest(".sp-sub"))`;
      const items = () =>
        evalIn<string[]>(
          `${main}.map((li) => li.querySelector(".sp-fold-line, .sp-plain, .sp-answer")?.textContent || "")`,
        );
      // The newest request is read first, and those before it as the reader goes up.
      await toStart();
      const first = await items();
      assert.deepEqual(first.slice(0, 3), ["Main question", "Main answer one", "Taskinspect the fixture"]);
      // It goes by its id until what it was asked is read.
      await waitFor(async () => (await items())[3] === "SubagentSubagent task$8.00");
      assert.match(
        await evalIn<string>(`document.querySelector(".sp-sent").title`),
        /\n2 requests · claude-haiku-5-5 · \$8\.00 · \d\d:\d\d:\d\d–\d\d:\d\d:\d\d$/,
      );

      // The subagent's own conversation takes the pane, its tool call paired with its own result.
      await evalIn(`document.querySelector(".sp-sent").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".sp-sub .sp-item"))`));
      await evalIn(`document.querySelector(".sp-sub .sp-fold.tool .sp-fold-line").click()`);
      const inPane = await evalIn<Record<string, unknown>>(`(() => {
        const n = document.querySelector(".sp-sub .sp");
        return {
          label: n.getAttribute("aria-label"),
          head: Boolean(n.querySelector(".sp-head, .sp-find")),
          items: [...n.querySelectorAll(".sp-convo > .sp-item")].map((li) => (li.querySelector(".sp-fold-line, .sp-plain, .sp-answer")?.textContent || "").slice(0, 40)),
          result: n.querySelectorAll(".sp-fold.tool .sp-pre")[1]?.textContent,
        };
      })()`);
      assert.deepEqual(inPane, {
        label: `Conversation of subagent ${sub.slice(0, 12)}`,
        head: false,
        items: ["Subagent task", "Readfixture.txt", "Subagent answer"],
        result: "fixture file body",
      });
      await shot("session-subagent");
      // The find key finds words in the subagent's own conversation.
      await findKey();
      await waitFor(() => evalIn<boolean>(`Boolean(document.activeElement.closest(".sp-sub .sp-find"))`));
      await typeIn("subagent answer");
      await press("Enter");
      await waitFor(() => evalIn<boolean>(`document.querySelector(".sp-sub .sp-count")?.textContent === "1 / 1"`));
      assert.equal(
        await evalIn(`document.querySelector(".sp-sub .sp-item.hit .sp-answer").textContent`),
        "Subagent answer",
      );
      await press("Escape");
      await waitFor(() => evalIn<boolean>(`document.querySelector(".sp-sub .sp-find") === null`));
      await evalIn(`${named(".sp-sub-top", "Back to the session")}.click()`);
      await waitFor(() => evalIn<boolean>(`document.querySelector(".sp-sub") === null`));

      // The Task call has its result, of the next request, whose parts past the answer's size come on demand.
      await waitFor(() =>
        evalIn<boolean>(
          `[...document.querySelectorAll(".sp button")].some((b) => /^Show \\d+ more parts$/.test(b.textContent))`,
        ),
      );
      await evalIn(`document.querySelector(".sp > .sp-convo > .sp-item .sp-fold.tool .sp-fold-line").click()`);
      assert.equal(
        await evalIn<string>(
          `document.querySelectorAll(".sp > .sp-convo > .sp-item .sp-fold.tool .sp-pre")[1]?.textContent`,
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
      assert.equal(
        await evalIn<string>(`document.querySelector(".sp > .sp-foot").textContent`),
        "From magpie's gateway recording",
      );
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

  test("an open session goes on by itself: at its end the pane follows what comes; further up it stays where it is and a button leads to what came", async () => {
    assert.ok(sessionCli);
    clearErrors();
    const store = path.join(path.dirname(sessionCli.bin), "sessions.json");
    const was = fs.readFileSync(store, "utf8");
    const transcript = path.join(tmpDir, "alpha.jsonl");
    fs.writeFileSync(transcript, "");
    const say = (text: string) => {
      const data = JSON.parse(fs.readFileSync(store, "utf8"));
      data.sessions["claude:sess-alpha-01"].parts.push(
        { role: "user", kind: "text", text: `Asked: ${text}` },
        { role: "assistant", kind: "text", text: `${text}. ${"More of it. ".repeat(80)}`, model: "m-fixture" },
      );
      fs.writeFileSync(store, JSON.stringify(data));
      fs.appendFileSync(transcript, `${text}\n`);
    };
    const shows = (text: string) =>
      evalIn<boolean>(`${PANE}.textContent.includes(${JSON.stringify(`Asked: ${text}`)})`);
    const place = () =>
      evalIn<{ top: number; left: number; button: boolean }>(`(() => {
        const p = ${PANE};
        const button = p.querySelector(".sp-newer")?.textContent === "New below";
        return { top: p.scrollTop, left: p.scrollHeight - p.scrollTop - p.clientHeight, button };
      })()`);
    try {
      await openSession();
      say("something new");
      await waitFor(() => shows("something new"), 15_000);
      const end = await place();
      assert.ok(end.left <= 1 && !end.button, JSON.stringify(end));

      await evalIn(`${PANE}.scrollTop -= 700`);
      const up = await place();
      say("something later");
      await waitFor(() => shows("something later"), 15_000);
      await waitFor(async () => (await place()).button);
      assert.equal((await place()).top, up.top);
      await evalIn(`${named(".sp-newer", "New below")}.click()`);
      await waitFor(async () => !(await place()).button);
      assert.ok((await place()).left <= 1);
      assert.deepEqual([...pageErrors, ...consoleErrors], []);
    } finally {
      fs.writeFileSync(store, was);
    }
  });
  test("what the user asked last comes in by itself once magpie's archive has it, after its request was recorded without the words", async () => {
    assert.ok(ledger);
    clearErrors();
    const { recordLine } = await import("../session-fixture.ts");
    const recordings = path.join(tmpDir, "gateway-conversations");
    const settingsFile = path.join(tmpDir, "magpie-settings.json");
    const archive = path.join(tmpDir, "request-archive");
    fs.writeFileSync(settingsFile, JSON.stringify({ gatewayConversations: true }));
    const base = Date.now() - 5 * 60_000;
    const ask = { role: "user", kind: "text", text: "Mend the net" } as const;
    const says = (text: string) => [{ role: "assistant", kind: "text", text }] as const;
    // The recorder cut the second question off, after an answer that had ended its turn.
    const sent = [
      { input: [ask], output: says("The net is mended") },
      {
        input: [ask, { role: "tool", kind: "tool_result", text: "to", cut: 2 }],
        cut: true,
        output: says("The boat is painted"),
      },
    ];
    const template = makeMockRows()[0];
    ledger.merge(
      sent.map((_, k) => ({
        ...template,
        t: new Date(base + k * 60_000 + 2).toISOString(),
        route_id: 9970 + k,
        session: "sess-late-01",
      })),
    );
    for (const [k, x] of sent.entries()) {
      const time = base + k * 60_000;
      const file = path.join(recordings, new Date(time).toISOString().slice(0, 10), "late", "turns.jsonl");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(
        file,
        recordLine({ session: "sess-late-01", time, ...x } as unknown as Parameters<typeof recordLine>[0]),
      );
    }
    const items = () =>
      evalIn<string[]>(`[...document.querySelectorAll(".sp-convo > .sp-item")].map((li) => li.textContent)`);
    try {
      await openSession("sess-late-01");
      await waitFor(async () => (await items()).some((x) => x.includes("The boat is painted")));
      const before = await items();
      assert.ok(!before.some((x) => x.includes("Paint the boat")), before.join("|"));

      const at = new Date(base + 60_002).toISOString();
      fs.mkdirSync(path.join(archive, at.slice(0, 10)), { recursive: true });
      const text = (role: string, words: string) => ({ role, content: [{ type: "text", text: words }] });
      const messages = [text("user", "Mend the net"), text("assistant", "The net is mended")];
      fs.writeFileSync(
        path.join(archive, at.slice(0, 10), `${at.slice(11, 19).replaceAll(":", "")}-9971.json`),
        JSON.stringify({
          call: { id: 1, route: 9971 },
          request: { body: JSON.stringify({ messages: [...messages, text("user", "Paint the boat")] }) },
          response: {},
        }),
      );
      await waitFor(async () => (await items()).some((x) => x.includes("Paint the boat")), 15_000);
      const after = await items();
      assert.equal(after.length, before.length, "in its place, with nothing shown twice");
      assert.deepEqual([...pageErrors, ...consoleErrors], []);
    } finally {
      ledger.drop(base - 60_000, base + 120_000, routeIn(9970, 9972));
      for (const x of [recordings, archive, settingsFile]) fs.rmSync(x, { recursive: true, force: true });
    }
  });

  test("a conversation that names no session and was summed up is one session, read from its newest part back to its first question", async () => {
    assert.ok(ledger);
    clearErrors();
    const settingsFile = path.join(tmpDir, "magpie-settings.json");
    const archive = path.join(tmpDir, "request-archive");
    fs.writeFileSync(settingsFile, JSON.stringify({ requestArchiveLocal: true }));
    const base = Date.now() - 5 * 60_000;
    const text = (role: string, ...words: string[]) => ({
      role,
      content: words.map((x) => ({ type: "text", text: x })),
    });
    const step = (k: number) => {
      const id = `toolu_01Knot${String(k).padStart(12, "0")}`;
      return [
        text("user", `Tie knot ${k}. ${"Pull it tight. ".repeat(12)}`),
        { role: "assistant", content: [{ type: "tool_use", id, name: "bash", input: { command: `tie ${k}` } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: `tied ${k}` }] },
        text("assistant", `Knot ${k} holds.`),
      ];
    };
    const steps = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, k) => step(from + k)).flat();
    const summary = "Sixty knots are asked for. All of them are tied so far, and each was pulled tight.";
    const sent = [
      {
        messages: [...steps(1, 60), text("user", "You are performing a CONTEXT CHECKPOINT COMPACTION.")],
        answer: summary,
      },
      {
        messages: [
          text(
            "user",
            "This is an automatically generated checkpoint of it.\n\n<compacted-summary>",
            summary,
            "</compacted-summary>",
          ),
          ...steps(59, 62),
          text("user", "Now coil the rope"),
        ],
        answer: "The rope is coiled.",
      },
    ];
    const template = makeMockRows()[0];
    const { session: _, ...row } = template;
    ledger.merge(
      sent.map((__, k) => ({
        ...row,
        t: new Date(base + k * 60_000 + 2).toISOString(),
        route_id: 9980 + k,
        agent: "dsh",
      })),
    );
    for (const [k, { messages, answer }] of sent.entries()) {
      const at = new Date(base + k * 60_000).toISOString();
      fs.mkdirSync(path.join(archive, at.slice(0, 10)), { recursive: true });
      const block = { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } };
      const delta = { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: answer } };
      fs.writeFileSync(
        path.join(archive, at.slice(0, 10), `${at.slice(11, 19).replaceAll(":", "")}-${9980 + k}.json`),
        JSON.stringify({
          call: { id: 1, route: 9980 + k },
          request: { body: JSON.stringify({ messages }) },
          response: { body: [block, delta].map((x) => `data: ${JSON.stringify(x)}`).join("\n\n") },
        }),
      );
    }
    const asked = () =>
      evalIn<string[]>(
        `[...document.querySelectorAll(".sp-convo .sp-user")].map((x) => /Tie knot \\d+|Now coil the rope/.exec(x.textContent)?.[0] ?? x.textContent)`,
      );
    try {
      await goto(`${listUrl()}&agent=dsh`);
      await waitFor(async () => (await evalIn<number>(`document.querySelectorAll("tr.req-row").length`)) > 0);
      const rows = await evalIn<string[]>(`[...document.querySelectorAll("tr.req-row")].map((x) => x.textContent)`);
      assert.equal(rows.filter((x) => x.includes("Tie knot")).length, 1, rows.join("|"));
      assert.equal(rows.filter((x) => x.includes("knots are asked for")).length, 0, "the summary names no session");
      await evalIn(
        `[...document.querySelectorAll("tr.req-row")].find((x) => x.textContent.includes("Tie knot 1.")).click()`,
      );
      await waitFor(() =>
        evalIn<boolean>(`document.querySelector(".sp-convo")?.textContent.includes("The rope is coiled.")`),
      );
      await waitFor(async () => {
        await evalIn(`${PANE}.scrollTop = 0`);
        return (await asked())[0] === "Tie knot 1";
      });
      const whole = [...Array.from({ length: 62 }, (___, k) => `Tie knot ${k + 1}`), "Now coil the rope"];
      assert.deepEqual(await asked(), whole);
      assert.equal(await evalIn<number>(`document.querySelectorAll(".sp-rail > i").length`), whole.length);
      assert.deepEqual([...pageErrors, ...consoleErrors], []);
    } finally {
      ledger.drop(base - 60_000, base + 120_000, routeIn(9980, 9982));
      for (const x of [archive, settingsFile]) fs.rmSync(x, { recursive: true, force: true });
    }
  });

  test("an answer in JSON is laid out by its names, in one order for every thing of a list, and a tool's result whose rest could not be read has its button back", async () => {
    assert.ok(sessionCli);
    clearErrors();
    const store = path.join(path.dirname(sessionCli.bin), "sessions.json");
    const was = fs.readFileSync(store, "utf8");
    const long = "The rope chafes where it passes over the rail, and parts under load. ".repeat(2).trim();
    const findings = [
      { file: "net.ts", line: 3, fix: "Splice it", problem: long },
      { file: "sail.ts", line: 9, fix: long, problem: long },
    ];
    const data = JSON.parse(was);
    data.sessions["claude:sess-alpha-01"].parts.push(
      { role: "user", kind: "text", text: "Look it over" },
      { role: "assistant", kind: "tool_use", name: "Bash", text: '{"command":"cat log"}' },
      { role: "tool", kind: "tool_result", text: `${"knot ".repeat(3000)}the end` },
      { role: "assistant", kind: "text", text: JSON.stringify({ findings }), model: "m-fixture" },
    );
    fs.writeFileSync(store, JSON.stringify(data));
    const last = `[...document.querySelectorAll(".sp-fold.tool")].at(-1)`;
    try {
      await openSession();
      const names = await evalIn<string[][]>(
        `[...document.querySelectorAll(".jv-list > li")].map((li) => [...li.querySelectorAll("dt, .jv-name")].map((x) => x.textContent))`,
      );
      assert.deepEqual(names, [
        ["file", "line", "fix", "problem"],
        ["file", "line", "fix", "problem"],
      ]);
      await evalIn(`${named(".jv", "Show the JSON")}.click()`);
      await waitFor(() => evalIn<boolean>(`document.querySelector(".jv .sp-pre")?.textContent.includes('"line": 9')`));

      await holdingPages(async ({ fail, letGo }) => {
        await evalIn(`${last}.querySelector(".sp-fold-line").click()`);
        const tail = () => evalIn<string>(`${last}.querySelector(".sp-tail button")?.textContent ?? ""`);
        await waitFor(async () => /^Loading/.test(await tail()));
        fail();
        await waitFor(async () => /^Show|^Load more/.test(await tail()));
        await evalIn(`${last}.querySelector(".sp-tail button").click()`);
        await waitFor(async () => /^Loading/.test(await tail()));
        letGo();
        await waitFor(() => evalIn<boolean>(`${last}.textContent.includes("the end")`));
      });
      assert.deepEqual(pageErrors, []);
    } finally {
      fs.writeFileSync(store, was);
    }
  });

  test("on a phone the sessions list moves neither sideways nor its header row with the reader", async () => {
    clearErrors();
    await setViewport(390, 420, true);
    await goto(listUrl());
    await waitFor(() => evalIn<boolean>(`document.querySelectorAll("[data-sess-row]").length > 3`));
    const at = () =>
      evalIn<{ left: number; cue: boolean; head: number }>(`(() => {
        const tbl = document.querySelector(".sess-list .tbl"), box = tbl.querySelector(":scope > .scroll");
        box.scrollLeft = 99;
        const first = tbl.querySelector("[data-sess-row]").getBoundingClientRect().top;
        const cue = tbl.matches(".more-left, .more-right");
        return { left: box.scrollLeft, cue, head: Math.round(first - tbl.querySelector(".tbl-head").getBoundingClientRect().top) };
      })()`);
    const top = await at();
    assert.deepEqual([top.left, top.cue], [0, false]);
    await evalIn(`document.querySelector(".sess-list [data-sess-row]").scrollIntoView({ block: "start" })`);
    await waitFor(() =>
      evalIn<boolean>(`document.querySelector(".sess-list [data-sess-row]").getBoundingClientRect().top < 100`),
    );
    assert.deepEqual(await at(), top, "the header row went with the rows");
    assert.deepEqual(pageErrors, []);
  });

  test("a conversation draws its diagrams, links its files and shows its pictures, each of which opens to the window's size", async () => {
    clearErrors();
    assert.ok(sessionCli);
    const store = path.join(path.dirname(sessionCli.bin), "sessions.json");
    const was = fs.readFileSync(store, "utf8");
    const data = JSON.parse(was);
    const transcript = path.join(tmpDir, "alpha.jsonl");
    // Four pixels of one color.
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGOIjvkARAwQCgAr/gadmuC/zQAAAABJRU5ErkJggg==";
    const onDisk = path.join(path.dirname(transcript), "a net.png");
    fs.writeFileSync(onDisk, Buffer.from(png, "base64"));
    const words = "[Image #7] Is this the net?";
    const source = { type: "base64", media_type: "image/png", data: png };
    const line = {
      type: "user",
      message: {
        content: [
          { type: "text", text: words },
          { type: "image", source },
        ],
      },
    };
    fs.writeFileSync(transcript, `${JSON.stringify(line)}\n`);
    const answer = [
      "It is. [Its plan](/Users/ada/nets/plan.md) says:",
      "```mermaid\nflowchart TD\n  A[Cast] --> B{Fish?}\n  B -->|no| A\n```",
      "```mermaid\nno diagram at all\n```",
      `![the net](<${onDisk}>)`,
    ].join("\n\n");
    data.sessions["claude:sess-alpha-01"].parts.push(
      { role: "user", kind: "text", text: words },
      { role: "user", kind: "image", text: "" },
      { role: "assistant", kind: "text", text: answer, model: "m-fixture" },
    );
    fs.writeFileSync(store, JSON.stringify(data));
    try {
      for (const [width, theme] of [
        [1316, "light"],
        [390, "dark"],
      ] as const) {
        await openSession("sess-alpha-01", { width, theme });
        await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".md-diagram img").length === 1`));
        await evalIn(`document.querySelector(".sp-pics")?.scrollIntoView()`);
        await waitFor(() =>
          evalIn<boolean>(`document.querySelectorAll(".sp-pics img, .sp-answer .pic img").length === 3`),
        );
        const got = await evalIn<Record<string, unknown>>(`(() => {
          const user = [...document.querySelectorAll(".sp-user")].at(-1);
          const diagram = document.querySelector(".md-diagram img");
          return {
            words: user.querySelector(".sp-plain").textContent,
            chips: user.querySelectorAll(".sp-chip").length,
            loose: document.querySelectorAll(".sp-item > .sp-chip").length,
            drawn: diagram.naturalWidth > 50 && diagram.naturalHeight > 50,
            code: [...document.querySelectorAll(".sp-answer pre")].at(-1).textContent,
            file: document.querySelector(".md-file").title.split("\\n")[0],
            fits: document.documentElement.scrollWidth <= innerWidth,
          };
        })()`);
        assert.deepEqual(got, {
          words: "Is this the net?",
          chips: 0,
          loose: 0,
          drawn: true,
          code: "no diagram at all",
          file: "/Users/ada/nets/plan.md",
          fits: true,
        });
        await shot(`session-pictures-${width}`);
        await evalIn(`document.querySelector(".md-diagram .pic").click()`);
        await waitFor(() => evalIn<boolean>(`document.querySelector(".pic-view")?.open === true`));
        await press("Escape");
        await waitFor(() => evalIn<boolean>(`!document.querySelector(".pic-view")`));
        assert.equal(
          await evalIn<boolean>(`Boolean(document.querySelector(".sp-title"))`),
          true,
          "the session stays open",
        );
      }
      await evalIn(`document.querySelector(".md-diagram-as").click()`);
      assert.match(await evalIn<string>(`document.querySelector(".md-diagram pre").textContent`), /^flowchart TD/);
      assert.deepEqual([...pageErrors, ...consoleErrors], []);
    } finally {
      fs.writeFileSync(store, was);
      fs.writeFileSync(transcript, "");
      fs.rmSync(onDisk, { force: true });
    }
  });

  test("a session tells at a glance how its context went and what it was spent on, and a costly message leads to its place", async () => {
    clearErrors();
    await withQuestions(async () => {
      for (const [width, theme] of [
        [1316, "light"],
        [390, "dark"],
      ] as const) {
        await openSession("sess-asked-01", { width, theme });
        await railShown();
        await evalIn(`document.querySelectorAll(".sp-shows .opt")[1].click()`);
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".so-chart svg"))`));
        await waitFor(() => evalIn<boolean>(`document.getAnimations().every((x) => x.playState !== "running")`));
        const got = await evalIn<{ costliest: string[]; fits: boolean; low: string[] }>(`(() => ({
          costliest: [...document.querySelectorAll(".so-rows > li > button")].slice(0, 2).map((x) => x.querySelector("b").textContent),
          fits: document.documentElement.scrollWidth <= innerWidth,
          low: ${LOW_CONTRAST_TEXT},
        }))()`);
        assert.deepEqual(got, { costliest: ["$5.00", "$4.00"], fits: true, low: [] });
        await shot(`session-overview-${width}`);
      }
      await evalIn(`document.querySelectorAll(".so-rows > li > button")[1].click()`);
      await waitFor(async () => (await atQuestion(20)).here === 20);
    });
    assert.deepEqual([...pageErrors, ...consoleErrors], []);
  });
  test("the list beside a session is as wide as its edge is dragged, goes past its least width or by a button, and comes back as it was", async () => {
    clearErrors();
    await openSession();
    const wide = () => evalIn<number>(`document.querySelector(".sess-list").offsetWidth`);
    const drag = async (by: number) => {
      const { x, y } = await evalIn<{ x: number; y: number }>(`(() => {
        const r = document.querySelector(".sess-split").getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + 200 };
      })()`);
      const mouse = (type: string, to: number) =>
        cdp?.send(
          "Input.dispatchMouseEvent",
          { type, x: to, y, button: "left", buttons: 1, clickCount: 1 },
          pageSession,
        );
      await mouse("mousePressed", x);
      for (const part of [0.5, 1]) await mouse("mouseMoved", x + by * part);
      await mouse("mouseReleased", x + by);
    };
    const toggle = async (box: string, name: string) => {
      await evalIn(`document.querySelector('${box} [aria-label="${name}"]').click()`);
      await waitFor(() => evalIn<boolean>(`document.activeElement.classList.contains("list-toggle")`));
      return evalIn<string>(`document.activeElement.getAttribute("aria-label")`);
    };
    try {
      assert.equal(await wide(), 320);
      await drag(80);
      await waitFor(async () => (await wide()) === 400);
      await drag(-120);
      await waitFor(async () => (await wide()) === 280);
      await drag(-40);
      await waitFor(async () => (await wide()) === 240);
      await drag(-200);
      await waitFor(async () => (await wide()) === 0);
      assert.equal(await evalIn<boolean>(`Boolean(document.querySelector(".sp-convo"))`), true);
      assert.equal(await toggle(".sp-top", "Show the list"), "Hide the list", "the button goes with the focus");
      await waitFor(async () => (await wide()) === 240);
      await evalIn(`document.querySelector(".sess-split").focus()`);
      await press("ArrowRight");
      await waitFor(async () => (await wide()) === 256);
      // Another page of the browser finds it as it was left.
      await openSession();
      assert.equal(await wide(), 256);
      assert.equal(await evalIn<boolean>(`Boolean(document.querySelector(".sp-top .list-toggle"))`), false);
      assert.equal(await toggle(".sess-list", "Hide the list"), "Show the list");
      await waitFor(async () => (await wide()) === 0);
      assert.deepEqual([...pageErrors, ...consoleErrors], []);
    } finally {
      await evalIn(`localStorage.removeItem("insights:list-width")`);
    }
  });
}
