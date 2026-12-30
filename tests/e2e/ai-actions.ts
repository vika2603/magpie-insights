import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { withLang } from "../../src/server/lang.ts";
import type { Ledger } from "../../src/server/ledger.ts";
import type { Magpie } from "../../src/server/magpie.ts";
import { planWriteAction } from "../../src/server/tools/index.ts";
import { fmtClock } from "../../src/shared/format.ts";
import { ZH } from "../../src/shared/i18n-zh.ts";
import { DARK_TK, LOW_CONTRAST_TEXT } from "./fixtures.ts";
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
  setViewport,
  startPlugin,
  tmpDir,
  waitFor,
} from "./harness.ts";
import { adminKeys, planChange, saveThreads, shot, withAdmin } from "./helpers.ts";

export function registerAiActionsTests(): void {
  test("the AI page and the dock show an executed action and the pending actions' bar in the same words", async () => {
    // A thread with an executed action and two pending ones, saved before the service starts again. A save the
    // running service has pending (300 ms after a change) lands first, so it does not replace this one.
    await new Promise((r) => setTimeout(r, 500));
    const file = path.join(tmpDir, "ai-threads.json");
    const saved = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { version: 1, threads: [] };
    const thread = "a5a5a5a5";
    const action = (actionId: string, status: string) => ({
      role: "action",
      actionId,
      title: `Set a daily limit (${actionId})`,
      commandPreview: `limit ${actionId}`,
      status,
    });
    const actions = [action("act-1", "done"), action("act-2", "pending"), action("act-3", "pending")];
    saved.threads.push({
      id: thread,
      title: "Daily limits",
      model: "claude-sonnet-5-5",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      running: false,
      error: "",
      messages: [],
      items: [
        { role: "user", text: "set daily limits" },
        {
          role: "assistant",
          text: "Three limits are planned.",
          model: "claude-sonnet-5-5",
          ms: 1234,
          usage: { prompt_tokens: 1200, completion_tokens: 80 },
        },
        ...actions,
      ],
      actions,
    });
    fs.writeFileSync(file, JSON.stringify(saved));
    await startPlugin("a".repeat(32));

    interface Thread {
      badges: string[];
      bar: string;
      buttons: string[];
      meta: string;
    }
    const threadIn = (scope: string) =>
      evalIn<Thread>(`(() => {
        const root = document.querySelector(${JSON.stringify(scope)});
        const bar = root.querySelector(".ai-batch-bar");
        return {
          badges: [...root.querySelectorAll(".ai-action .badge")].map((b) => b.className + ": " + b.textContent),
          bar: bar ? bar.querySelector("span").textContent : "",
          buttons: bar ? [...bar.querySelectorAll("button")].map((b) => b.textContent) : [],
          meta: root.querySelector(".ai-msg-meta").textContent,
        };
      })()`);
    const theme = `lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`;
    await setViewport(1280, 900, false);
    clearErrors();
    await goto(`http://127.0.0.1:${pluginPort}/?view=ai&thread=${thread}&${theme}`);
    await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".ai-stream .ai-action").length === 3`));
    const page = await threadIn(".ai-stream");
    await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&coai=1&thread=${thread}&${theme}`);
    await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".coai-body .ai-action").length === 3`));
    const dock = await threadIn(".coai-body");

    const shown = {
      badges: ["badge ok: Executed", "badge warn: Pending confirmation", "badge warn: Pending confirmation"],
      bar: "Pending actions: 2",
      buttons: ["Confirm all", "Cancel all"],
    };
    assert.deepEqual({ ...page, meta: undefined }, { ...shown, meta: undefined }, "AI page");
    assert.deepEqual({ ...dock, meta: undefined }, { ...shown, meta: undefined }, "dock");
    // The reply's time as every other duration on the page; only the AI page names the counts as tokens.
    assert.match(page.meta, /^claude-sonnet-5-5 · 1\.2s · 1\.2K→80 tok/);
    assert.match(dock.meta, /^claude-sonnet-5-5 · 1\.2s · 1\.2K→80Copy$/);

    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("a planned change waits for the user's confirmation, and once confirmed it runs and the reply goes on without another message", async () => {
    clearErrors();
    const adminCalls: unknown[] = [];
    const restore = withAdmin(adminCalls);
    try {
      assert.deepEqual(
        await planChange(),
        { status: "Waiting for your confirmation…", spinner: false, stop: true, send: true },
        "the turn waits for the user, who can stop it or answer instead",
      );
      assert.deepEqual(adminCalls, [], "nothing runs before the confirmation");

      await evalIn(`document.querySelector(".ai-action.pending .ai-action-btns .btn-primary").click()`);
      await waitFor(
        () =>
          evalIn<boolean>(`(() => {
            const text = document.querySelector(".ai-stream")?.textContent || "";
            return text.includes("Concurrency of team-alpha is now 2.") && !document.querySelector("[data-ai-stop]");
          })()`),
        8000,
      );
      assert.deepEqual(adminCalls, [["gateway-keys/concurrency-key", { key: "k1", maxConcurrency: 2 }]]);
      assert.equal(await evalIn<number>(`document.querySelectorAll(".ai-action.done").length`), 1);
      assert.equal(await evalIn<number>(`document.querySelectorAll(".ai-stream .ai-msg-user").length`), 1);
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      restore();
    }
  });

  test("Stop while a confirmed change executes keeps the turn running until its outcome is in, then ends it with the change shown as run", async () => {
    clearErrors();
    const adminCalls: unknown[] = [];
    const restore = withAdmin(adminCalls, 4500);
    try {
      await planChange();
      await evalIn(`document.querySelector(".ai-action.pending .ai-action-btns .btn-primary").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-action.running"))`));
      await evalIn(`document.querySelector("[data-ai-stop]").click()`);
      // Past the page's 3 s fallback for a stop the service does not answer.
      await new Promise((r) => setTimeout(r, 3600));
      assert.deepEqual(
        await evalIn(`({
          stop: Boolean(document.querySelector("[data-ai-stop]")),
          executing: Boolean(document.querySelector(".ai-action.running")),
        })`),
        { stop: true, executing: true },
        "the page keeps the turn while the change executes",
      );
      assert.deepEqual(adminCalls, []);
      await waitFor(
        () =>
          evalIn<boolean>(
            `Boolean(document.querySelector(".ai-action.done") && !document.querySelector("[data-ai-stop]"))`,
          ),
        8000,
      );
      assert.deepEqual(adminCalls, [["gateway-keys/concurrency-key", { key: "k1", maxConcurrency: 2 }]]);
      assert.ok(
        !(await evalIn<string>(`document.querySelector(".ai-stream").textContent`)).includes(
          "Concurrency of team-alpha",
        ),
        "a stopped turn does not ask the model again",
      );
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      restore();
    }
  });

  test("after a restart a thread with an open or interrupted card offers the card instead of Retry, and a Confirm the service already runs shows the card executing, not failed", async () => {
    clearErrors();
    const token = "a".repeat(32);
    const id = "c0ffee01";
    const actionId = "e2ecap01";
    const ask = "cap team-alpha at 2 concurrent requests";
    const call = { name: "set_key_concurrency", arguments: JSON.stringify({ keyId: "team-alpha", concurrency: "2" }) };
    /** A thread the service saved while its turn ran, with a card in `status` unless that is empty. */
    const savedThread = (threadId: string, cardId: string, status: string) => {
      const action = {
        actionId: cardId,
        tool: "set_key_concurrency",
        title: "Cap team-alpha at 2 concurrent requests",
        reason: "e2e",
        steps: [{ call: "gateway-keys/concurrency-key", body: { key: "k1", maxConcurrency: 2 } }],
        commandPreview: 'admin gateway-keys/concurrency-key {"key":"k1","maxConcurrency":2}',
        status,
        output: "",
        toolCallId: "tc-saved",
      };
      const { steps: _, ...card } = action;
      const head = [
        { role: "system", content: "sys" },
        { role: "user", content: ask },
      ];
      return {
        id: threadId,
        title: "Cap team-alpha",
        model: "claude-sonnet-5-5",
        running: true,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        messages: status
          ? [
              ...head,
              { role: "assistant", content: "", tool_calls: [{ id: "tc-saved", type: "function", function: call }] },
              { role: "tool", tool_call_id: "tc-saved", content: JSON.stringify({ status: "awaiting_confirmation" }) },
            ]
          : head,
        items: [{ role: "user", text: ask, at: "" }, ...(status ? [{ role: "action", ...card }] : [])],
        actions: status ? [action] : [],
      };
    };
    const threads = [
      // Saved while the turn waited for the card, while the card ran, and while the model answered
      savedThread(id, actionId, "pending"),
      savedThread("c0ffee02", "e2ecap02", "running"),
      savedThread("c0ffee03", "", ""),
    ];
    const open = async (threadId: string, ready: string) => {
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=ai&thread=${threadId}&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(${JSON.stringify(ready)}))`));
      return evalIn<{ banner: string; retry: boolean; check: boolean }>(`(() => {
        const row = document.querySelector(".ai-err-row");
        const buttons = [...document.querySelectorAll(".ai-stream button")].map((b) => b.textContent);
        return {
          banner: row?.textContent || "",
          retry: [...(row?.querySelectorAll("button") || [])].some((b) => b.textContent === "Retry"),
          check: buttons.includes("Ask AI to check"),
        };
      })()`);
    };
    const adminCalls: unknown[] = [];
    const restore = withAdmin(adminCalls, 1500);
    try {
      await saveThreads(threads, token);
      await setViewport(1280, 800, false);

      const plain = await open("c0ffee03", ".ai-err-row");
      assert.deepEqual([plain.retry, plain.check], [true, false], "a reply cut off without a card can be asked again");
      const interrupted = await open("c0ffee02", ".ai-action.interrupted");
      assert.deepEqual(
        [interrupted.retry, interrupted.check],
        [false, true],
        "a card that may have run is checked, not asked for again",
      );
      const waiting = await open(id, ".ai-action.pending .btn-primary");
      assert.match(waiting.banner, /Confirm or cancel the open card to continue\./);
      assert.equal(waiting.retry, false, "an open card is decided, not asked for again");

      // Another tab confirms the card first; this page has not heard of it.
      const service = `http://127.0.0.1:${pluginPort}/`;
      const other = fetch(`${service}?format=ai-action`, {
        method: "POST",
        body: JSON.stringify({ thread: id, actionId, approve: "1", pageToken: token }),
      });
      await waitFor(async () => {
        const res = await fetch(`${service}?format=json&view=ai&thread=${id}&token=${token}`);
        const state = (await res.json()) as { data?: { activeThread?: { items: { status?: string }[] } } };
        return state.data?.activeThread?.items.some((x) => x.status === "running");
      });
      await evalIn(`document.querySelector(".ai-action.pending .btn-primary").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-action.running"))`));
      assert.equal(
        await evalIn<string>(`document.getElementById("toast")?.textContent || ""`),
        "This action is already being executed",
      );
      assert.equal((await other).status, 200);
      assert.deepEqual(adminCalls, [["gateway-keys/concurrency-key", { key: "k1", maxConcurrency: 2 }]], "it ran once");
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      restore();
    }
  });

  test("a message sent while a confirmed change executes and then stopped, or sent between two stops, stays unanswered", async () => {
    assert.ok(magpieStub);
    clearErrors();
    const adminCalls: unknown[] = [];
    const restore = withAdmin(adminCalls, 3000);
    const stub = magpieStub as unknown as Record<string, (...args: unknown[]) => unknown>;
    const chat = stub.chatStream;
    let modelCalls = 0;
    stub.chatStream = (...args: unknown[]) => {
      modelCalls++;
      return chat.apply(magpieStub, args);
    };
    const users = () => evalIn<number>(`document.querySelectorAll(".ai-stream .ai-msg-user").length`);
    const send = async (text: string) => {
      await evalIn(`(() => {
        const box = document.getElementById("ai-input");
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, ${JSON.stringify(text)});
        box.dispatchEvent(new Event("input", { bubbles: true }));
        box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      })()`);
      await waitFor(async () => (await users()) === 2);
    };
    const stop = async () => {
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("[data-ai-stop]"))`));
      await evalIn(`document.querySelector("[data-ai-stop]").click()`);
      await new Promise((r) => setTimeout(r, 200));
    };
    try {
      for (const order of [
        ["send", "stop"],
        ["stop", "send", "stop"],
      ]) {
        const at = order.join(", ");
        adminCalls.length = 0;
        await planChange();
        modelCalls = 0;
        await evalIn(`document.querySelector(".ai-action.pending .ai-action-btns .btn-primary").click()`);
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-action.running"))`));
        for (const step of order) await (step === "send" ? send("what is my spend today?") : stop());
        const ended = `Boolean(document.querySelector(".ai-action.done") && !document.querySelector("[data-ai-stop]"))`;
        await waitFor(() => evalIn<boolean>(ended), 10_000);
        await new Promise((r) => setTimeout(r, 800));
        assert.equal(modelCalls, 0, `${at}: no model call answers the message`);
        assert.equal(adminCalls.length, 1, `${at}: the confirmed change ran`);

        // As the service has the thread
        await goto(
          `http://127.0.0.1:${pluginPort}/?view=ai&thread=${await evalIn<string>(`new URLSearchParams(location.search).get("thread")`)}&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
        );
        await waitFor(() => evalIn<boolean>(ended));
        assert.deepEqual(
          await evalIn(
            `[...document.querySelectorAll(".ai-stream .ai-msg-user, .ai-stream .ai-msg-bot")].map((x) => x.className + ": " + x.textContent.slice(0, 40))`,
          ),
          ["ai-msg-user: cap team-alpha at 2 concurrent requests", "ai-msg-user: what is my spend today?"],
          `${at}: the message stays as sent, with no answer`,
        );
      }
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      stub.chatStream = chat;
      restore();
    }
  });

  /** Where a test looks at an action card: the AI page at a desktop's and a phone's width, and the dock. */
  const CARD_PLACES = [
    { name: "page-1316", width: 1316, height: 1900, mobile: false, dock: false },
    { name: "page-390", width: 390, height: 2600, mobile: true, dock: false },
    { name: "dock-1316", width: 1316, height: 900, mobile: false, dock: true },
  ] as const;

  /** The address that shows `thread` in `place`, in `lang` and `theme`. */
  const cardsAt = (thread: string, place: (typeof CARD_PLACES)[number], lang: string, theme: string): string => {
    const look = `lang=${lang}&theme=${theme}${theme === "dark" ? `&tk=${encodeURIComponent(DARK_TK)}` : ""}`;
    const view = place.dock ? "view=usage&period=7d&coai=1" : "view=ai";
    return `http://127.0.0.1:${pluginPort}/?${view}&thread=${thread}&${look}`;
  };

  /**
   * Opens `url` and waits for `count` of `selector` in the new document. The page of a running turn streams until the
   * turn ends, so it never finishes loading, as `goto` waits for.
   */
  const openStreaming = async (url: string, selector: string, count: number): Promise<void> => {
    assert.ok(cdp);
    await evalIn(`window.__left = true`);
    await cdp.send("Page.navigate", { url }, pageSession);
    await waitFor(() =>
      evalIn<boolean>(`!window.__left && document.querySelectorAll(${JSON.stringify(selector)}).length === ${count}`),
    );
    await new Promise((r) => setTimeout(r, 250));
  };

  interface CardShown {
    status: string;
    risk: string;
    folded: boolean;
    badges: string[];
    buttons: string[];
    undo: string;
    fits: boolean;
  }

  /** Each action card in `scope` as the user sees it, and whether it keeps within its place. */
  const cardsShown = (scope: string) =>
    evalIn<CardShown[]>(`[...document.querySelectorAll(${JSON.stringify(`${scope} .ac`)})].map((c) => {
      const box = c.getBoundingClientRect();
      const room = c.parentElement.getBoundingClientRect();
      return {
        status: ["pending", "queued", "running", "done", "failed", "canceled", "interrupted"].find((s) => c.classList.contains(s)),
        risk: ["low", "medium", "high"].find((s) => c.classList.contains(s)) || "",
        folded: c.classList.contains("folded"),
        badges: [...c.querySelectorAll(".badge")].map((b) => b.textContent),
        buttons: [...c.querySelectorAll("button:not(.ac-toggle)")].map((b) => b.textContent.trim()),
        undo: c.querySelector(".ac-undo")?.className || "",
        fits: box.left >= room.left - 0.5 && box.right <= room.right + 0.5 && c.scrollWidth <= c.clientWidth + 1,
      };
    })`);

  test("an action card in every status says what it changes, its risk and whether it can be undone, and a decided one folds to a line that opens on click: on the AI page at 1316 and 390px and in the dock, light and dark, in English and Chinese", async () => {
    type Plan = Awaited<ReturnType<typeof planWriteAction>>;
    const group = { id: "g1", name: "core", accounts: ["anthropic/acct-alpha@example.com"] };
    /** A thread of cards planned in `lang` as a turn plans them, then given the statuses they are shown in. */
    const threadIn = (id: string, lang: "en" | "zh") =>
      withLang(lang, async () => {
        let keys = adminKeys();
        const reader = {
          hasAdmin: true,
          remote: false,
          adminRead: async (p: string) => {
            if (p === "gateway-keys") return { keys: structuredClone(keys) };
            if (p === "account-groups") return { groups: [group] };
            throw new Error(`The stub has no admin/${p}`);
          },
        } as unknown as Magpie;
        // `undo`: planned as a card's Undo plans it, which may use the actions only undo cards have
        const plan = (tool: string, args: Record<string, unknown>, undo = false) =>
          planWriteAction(
            tool,
            { reason: "", ...args },
            { magpie: reader, cli: false, bin: "", ledger: ledger as Ledger, undo },
          );
        const allModels = await plan("set_key_models", { keyId: "team-alpha", models: ["all"] });
        const quotas = await plan("manage_gateway_key", { action: "quotas", keyId: "team-alpha", value: "on" });
        const limit = await plan("set_key_limit", { keyId: "team-beta", action: "add", period: "day", cost: 20 });
        const readOnly = await plan("manage_gateway_key", { action: "access", keyId: "team-beta", value: "read-only" });
        const beta = await plan("set_key_concurrency", { keyId: "team-beta", concurrency: "3" });
        const alpha = await plan("set_key_concurrency", { keyId: "team-alpha", concurrency: "2" });
        const sonnet = { keyId: "team-beta", models: ["claude-sonnet-5-5"] };
        const shown = await plan("set_key_models", sonnet);
        const remove = await plan("manage_account_group", { action: "remove", name: "core" });
        // allModels ran, and someone held team-beta to one model after `shown` was planned
        keys = adminKeys();
        delete keys[0].models;
        keys[1].models = ["claude-opus-5-5"];
        const stale = await plan("set_key_models", sonnet);
        const inverse = allModels.change?.undo;
        assert.ok(inverse);
        const undo = await plan(inverse.tool, inverse.args, true);
        // Undo cards of limit changes: one adding a removed limit back, with what it does to the counter and the order,
        // and one whose limit is gone, which cannot run
        keys[1].limit = { period: "week", cost: 50 };
        const since = "2026-12-05T01:20:41.585789+08:00";
        const back = { keyId: "team-beta", action: "restore", limit: { period: "day", cost: 20, since }, at: 0 };
        const restore = await plan("set_key_limit", back, true);
        const gone = await plan(
          "set_key_limit",
          {
            keyId: "team-beta",
            action: "drop",
            limit: { period: "month", cost: 100 },
          },
          true,
        );
        const card = (p: Plan, status: string, more: Record<string, unknown> = {}) => {
          const { steps: _steps, args: _args, basis: _basis, ...item } = p;
          const undoOf = (more.undoOf as { actionId?: string } | undefined)?.actionId;
          return {
            action: { ...p, status, output: "", ...more, ...(undoOf ? { undoOf } : {}) },
            item: { role: "action", ...item, status, output: "", ...more },
          };
        };
        const undoes = (title: string) => ({ undoOf: { actionId: "e2edone0", title } });
        const cards = [
          card(allModels, "done", { output: "OK", undoneBy: undo.actionId }),
          card(quotas, "done", { output: "OK" }),
          card(limit, "failed", { output: "magpie answered 503: the limits are being saved, try again" }),
          card(readOnly, "canceled"),
          card(beta, "interrupted"),
          card(alpha, "pending"),
          card(stale, "pending", {
            stale: [
              {
                label: shown.change?.rows[0].label,
                shown: shown.change?.rows[0].before,
                now: stale.change?.rows[0].before,
              },
            ],
          }),
          card(remove, "pending"),
          card(undo, "pending", { undoOf: { actionId: allModels.actionId, title: allModels.title } }),
          card(restore, "pending", undoes("Remove key team-beta's limit of $20 per day")),
          card(gone, "pending", undoes("Limit key team-beta to $100 per month")),
        ];
        return {
          id,
          title: "Tidy the keys",
          model: "claude-sonnet-5-5",
          createdAt: Date.now(),
          updatedAt: Date.now(),
          running: false,
          error: "",
          messages: [
            { role: "system", content: "sys" },
            { role: "user", content: "tidy the keys" },
          ],
          items: [
            { role: "user", text: "tidy the keys", at: "" },
            { role: "assistant", text: "Eleven changes are planned.", model: "claude-sonnet-5-5", ms: 1200 },
            ...cards.map((c) => c.item),
          ],
          actions: cards.map((c) => c.action),
        };
      });
    const threads = { en: "acacac01", zh: "acacac02" } as const;
    await saveThreads([await threadIn(threads.en, "en"), await threadIn(threads.zh, "zh")]);

    for (const lang of ["en", "zh"] as const) {
      const tr = (s: string) => (lang === "zh" ? ZH[s] : s);
      const expected: Omit<CardShown, "fits">[] = [
        { status: "done", risk: "medium", folded: true, badges: [tr("Executed")], buttons: [], undo: "" },
        { status: "done", risk: "low", folded: true, badges: [tr("Executed")], buttons: [tr("Undo")], undo: "" },
        { status: "failed", risk: "medium", folded: true, badges: [tr("Execution failed")], buttons: [], undo: "" },
        { status: "canceled", risk: "high", folded: true, badges: [tr("Cancelled")], buttons: [], undo: "" },
        {
          status: "interrupted",
          risk: "medium",
          folded: false,
          badges: [tr("Interrupted"), tr("Medium risk")],
          buttons: [tr("Ask AI to check")],
          undo: "",
        },
        {
          status: "pending",
          risk: "medium",
          folded: false,
          badges: [tr("Medium risk")],
          buttons: [tr("Confirm"), tr("Cancel")],
          undo: "ac-undo",
        },
        {
          status: "pending",
          risk: "high",
          folded: false,
          badges: [tr("magpie changed"), tr("High risk")],
          buttons: [tr("Confirm with current values"), tr("Cancel")],
          undo: "ac-undo",
        },
        {
          status: "pending",
          risk: "high",
          folded: false,
          badges: [tr("High risk")],
          buttons: [tr("Confirm"), tr("Cancel")],
          undo: "ac-undo no",
        },
        // undo cards say nothing of undoing them in turn
        {
          status: "pending",
          risk: "medium",
          folded: false,
          badges: [tr("Medium risk")],
          buttons: [tr("Confirm"), tr("Cancel")],
          undo: "",
        },
        {
          status: "pending",
          risk: "medium",
          folded: false,
          badges: [tr("Medium risk")],
          buttons: [tr("Confirm"), tr("Cancel")],
          undo: "",
        },
        { status: "pending", risk: "", folded: false, badges: [tr("Can't run")], buttons: [tr("Cancel")], undo: "" },
      ];
      for (const theme of ["dark", "light"]) {
        for (const place of CARD_PLACES) {
          const at = `${place.name} ${theme} ${lang}`;
          const scope = place.dock ? ".coai-body" : ".ai-stream";
          clearErrors();
          await setViewport(place.width, place.height, place.mobile);
          await goto(cardsAt(threads[lang], place, lang, theme));
          await waitFor(() =>
            evalIn<boolean>(`document.querySelectorAll(${JSON.stringify(`${scope} .ac`)}).length === 11`),
          );
          const cards = await cardsShown(scope);
          assert.deepEqual(
            cards.map(({ fits: _, ...c }) => c),
            expected,
            at,
          );
          assert.deepEqual(
            cards.map((c) => c.fits),
            cards.map(() => true),
            `${at}: every card keeps within its place`,
          );
          assert.ok(
            await evalIn<boolean>(`document.documentElement.scrollWidth <= window.innerWidth`),
            `${at}: no sideways scroll`,
          );
          assert.deepEqual(
            await evalIn(
              `[...document.querySelectorAll(${JSON.stringify(`${scope} .ai-batch-bar span:not(.grow)`)})].map((s) => s.textContent)`,
            ),
            [
              tr("Pending actions: {n}").replace("{n}", "5"),
              tr("{n} high-risk: confirm them one by one").replace("{n}", "2"),
            ],
            `${at}: the bar counts the cards that can be confirmed and the high-risk ones it leaves out`,
          );
          if (place.dock)
            await evalIn(`(() => { const b = document.querySelector(".coai-body"); b.scrollTop = b.scrollHeight; })()`);
          await shot(`cards-${place.name}-${theme}-${lang}`);
          assert.deepEqual(pageErrors, [], at);
          assert.deepEqual(consoleErrors, [], at);
        }
      }
    }

    // A folded card opens on click to show what it changed, and that an undo card is open below
    await setViewport(1316, 1900, false);
    await goto(cardsAt(threads.en, CARD_PLACES[0], "en", "dark"));
    await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".ai-stream .ac").length === 11`));
    assert.deepEqual(
      await evalIn(`[...document.querySelectorAll(".ai-stream .ac-undo")].map((x) => x.textContent)`),
      [
        "Can be undone once it has run.",
        "Can be undone once it has run.",
        "Can't be undone: A deleted group can't be restored from the card.",
      ],
      "an irreversible change says so before it is confirmed",
    );
    assert.deepEqual(
      await evalIn(`[...document.querySelectorAll(".ai-stream .ac.pending")].slice(-2).map((c) => ({
        notes: [...c.querySelectorAll(".ac-notes li")].map((x) => x.textContent),
        notice: c.querySelector(".ac-notice")?.textContent || "",
      }))`),
      [
        {
          notes: [
            // magpie's time with its own offset, shown in the reader's zone, which Chrome takes from this process
            `Its usage counts from the start of its period again, not from its reset at ${fmtClock("2026-12-05T01:20:41.585789+08:00")}.`,
            "magpie adds it after the key's other limits, as limit #2; it was #1.",
          ],
          notice: "",
        },
        { notes: [], notice: "Key team-beta no longer has its limit of $100 per month, so there is nothing to undo." },
      ],
      "an undo card says what it does beyond its rows, or why it cannot run",
    );
    await evalIn(`document.querySelector(".ai-stream .ac.folded .ac-toggle").click()`);
    assert.deepEqual(
      await evalIn(`(() => {
        const c = document.querySelector(".ai-stream .ac.folded");
        return {
          expanded: c.querySelector(".ac-toggle").getAttribute("aria-expanded"),
          rows: [...c.querySelectorAll(".ac-row")].map((r) => r.textContent),
          undone: c.querySelector(".ac-undone")?.textContent,
          output: c.querySelector(".ac-out")?.textContent,
        };
      })()`),
      {
        expanded: "true",
        rows: ["Allowed modelsBefore: claude-opus-5-5, claude-sonnet-5-5→After: All models"],
        undone: "An undo card is open below.",
        output: "OK",
      },
    );
    await shot("cards-opened-done-1316-dark-en");
    await evalIn(`document.querySelector(".ai-stream .ac.folded .ac-toggle").click()`);
    assert.equal(
      await evalIn(`document.querySelector(".ai-stream .ac.folded .ac-rows")`),
      null,
      "a second click folds it",
    );

    for (const [width, height, mobile] of [
      [1280, 720, false],
      [390, 844, true],
    ] as const) {
      await setViewport(width, height, mobile);
      const scroll = await evalIn<{ page: number; chat: number }>(`(() => {
        const root = document.scrollingElement;
        const chat = document.querySelector(".ai-main");
        return { page: root.scrollHeight - root.clientHeight, chat: chat.scrollHeight - chat.clientHeight };
      })()`);
      assert.ok(scroll.chat > 0, `the long conversation scrolls at ${width}px`);
      assert.equal(scroll.page, 0, `the AI page fits the viewport at ${width}px`);
    }
  });

  test("a card of a change only magpie can explain says why first, then shows the command with what magpie says before it, or the call with what it sets, and magpie's help folded", async () => {
    const bin = path.join(tmpDir, "magpie-queue");
    const help = "usage:\n  magpie provider queue <id> [<n> | off]  how many requests wait when every account is busy";
    fs.writeFileSync(
      bin,
      `#!/bin/sh\ncase "$*" in\n  "provider queue codex") echo "ChatGPT · at most 10 requests wait" ;;\n  "provider queue --help") printf '%s\\n' '${help}' ;;\n  *) exit 1 ;;\nesac\n`,
      { mode: 0o755 },
    );
    const magpie = {
      hasAdmin: true,
      remote: false,
      adminRead: async () => ({ keys: [{ id: "k1", name: "team-alpha", mcp: ["files"] }] }),
    } as unknown as Magpie;
    const threadIn = (id: string, lang: "en" | "zh") =>
      withLang(lang, async () => {
        const plan = (args: Record<string, unknown>) =>
          planWriteAction("change_magpie", args, { magpie, cli: true, bin, ledger: ledger as Ledger });
        const plans = [
          await plan({
            command: ["provider", "queue", "codex", "20"],
            check: ["provider", "queue", "codex"],
            reason: "Lets 20 requests wait for ChatGPT instead of 10, so that fewer are refused.",
          }),
          await plan({
            call: "gateway-keys/mcp-key",
            body: { key: "k1", mcp: ["files", "web/search"] },
            reason: "Lets the key use the web server's search too.",
          }),
        ];
        const items = plans.map(({ steps: _steps, args: _args, basis: _basis, ...item }) => ({
          ...item,
          role: "action",
        }));
        const now = Date.now();
        return {
          id,
          title: "Queue and servers",
          model: "claude-sonnet-5-5",
          createdAt: now,
          updatedAt: now,
          running: false,
          error: "",
          messages: [{ role: "system", content: "sys" }],
          items: [{ role: "user", text: "let more wait", at: "" }, ...items],
          actions: plans,
        };
      });
    const threads = { en: "acacac03", zh: "acacac04" } as const;
    await saveThreads([await threadIn(threads.en, "en"), await threadIn(threads.zh, "zh")]);

    for (const [lang, theme] of [
      ["en", "dark"],
      ["zh", "light"],
    ] as const) {
      const tr = (s: string) => (lang === "zh" ? ZH[s] : s);
      for (const place of CARD_PLACES) {
        const at = `${place.name} ${theme} ${lang}`;
        const scope = place.dock ? ".coai-body" : ".ai-stream";
        clearErrors();
        await setViewport(place.width, place.height, place.mobile);
        await goto(cardsAt(threads[lang], place, lang, theme));
        await waitFor(() =>
          evalIn<boolean>(`document.querySelectorAll(${JSON.stringify(`${scope} .ac`)}).length === 2`),
        );
        assert.deepEqual(
          (await cardsShown(scope)).map((c) => [c.risk, c.buttons, c.undo, c.fits]),
          Array(2).fill(["high", [tr("Confirm"), tr("Cancel")], "ac-undo no", true]),
          at,
        );
        // What each card says, in its order; the help is there, folded.
        const said = await evalIn<
          string[][]
        >(`[...document.querySelectorAll(${JSON.stringify(`${scope} .ac`)})].map((c) =>
          [...c.querySelectorAll(".ac-reason, .ac-row, .ac-code, .ac-says, .ac-cmd > summary, .ac-effect")]
            .filter((x) => !x.closest("details:not([open]) > :not(summary)"))
            .map((x) => x.className + ": " + x.textContent.trim()))`);
        const effect = `ac-effect: ${tr("Insights runs this as it is and can't say what it does to your traffic. Read it before you confirm.")}`;
        const why = tr("AI's reason");
        assert.deepEqual(
          said,
          [
            [
              `ac-reason: ${why} Lets 20 requests wait for ChatGPT instead of 10, so that fewer are refused.`,
              "ac-code: magpie provider queue codex 20",
              `ac-says: ${tr("Before, {command} says:").replace("{command}", "magpie provider queue codex")}`,
              "ac-code: ChatGPT · at most 10 requests wait",
              `: ${tr("magpie's help on this command")}`,
              effect,
            ],
            [
              `ac-reason: ${why} Lets the key use the web server's search too.`,
              `ac-row: mcp${tr("Before:")} files→${tr("After:")} files${lang === "zh" ? "、" : ", "}web/search`,
              'ac-code: admin gateway-keys/mcp-key {"key":"k1","mcp":["files","web/search"]}',
              effect,
            ],
          ],
          at,
        );
        // The arrow between two values is a mark, not text.
        const low = (await evalIn<string[]>(LOW_CONTRAST_TEXT)).filter((x) => !x.startsWith("ac-arrow"));
        assert.deepEqual(low, [], at);
        await shot(`cards-raw-${place.name}-${theme}-${lang}`);
        assert.deepEqual([...pageErrors, ...consoleErrors], [], at);
      }
    }
  });

  test('"Confirm all" runs the open cards one after another, showing the one executing and the ones queued, and leaves a high-risk card for the user to decide on its own', async () => {
    const calls: unknown[] = [];
    let open = () => {};
    const gate = new Promise<void>((r) => {
      open = r;
    });
    const restore = withAdmin(calls, 0, { gate });
    try {
      clearErrors();
      await planChange("cap both teams");
      await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".ai-stream .ai-action.pending").length === 3`));
      const thread = await evalIn<string>(`new URLSearchParams(location.search).get("thread")`);
      assert.deepEqual(
        await evalIn(`[...document.querySelectorAll(".ai-stream .ac-title")].map((x) => x.textContent)`),
        [
          "Lower key team-alpha's cap on requests at once from 4 to 2",
          "Cap key team-beta's requests at once at 3",
          "Make key team-beta read-only",
        ],
      );
      await evalIn(`document.querySelector(".ai-batch-bar .btn-primary").click()`);
      const statuses = `[...document.querySelectorAll(".ai-stream .ac")].map((c) => [...c.classList].find((s) => ["pending", "queued", "running", "done", "canceled"].includes(s)))`;
      await waitFor(async () => (await evalIn<string[]>(statuses)).join() === "running,queued,pending");
      for (const lang of ["en", "zh"] as const) {
        const tr = (s: string) => (lang === "zh" ? ZH[s] : s);
        for (const theme of ["dark", "light"]) {
          for (const place of CARD_PLACES) {
            const at = `${place.name} ${theme} ${lang}`;
            const scope = place.dock ? ".coai-body" : ".ai-stream";
            await setViewport(place.width, place.dock ? place.height : 1100, place.mobile);
            // The page of a running turn streams until the turn ends, so it never finishes loading.
            await openStreaming(cardsAt(thread, place, lang, theme), `${scope} .ac`, 3);
            const cards = await cardsShown(scope);
            assert.deepEqual(
              cards.map((c) => [c.status, c.badges, c.buttons, c.fits]),
              [
                ["running", [tr("Executing…"), tr("Medium risk")], [], true],
                ["queued", [tr("Queued"), tr("Medium risk")], [], true],
                ["pending", [tr("High risk")], [tr("Confirm"), tr("Cancel")], true],
              ],
              at,
            );
            if (place.dock)
              await evalIn(
                `(() => { const b = document.querySelector(".coai-body"); b.scrollTop = b.scrollHeight; })()`,
              );
            await shot(`cards-running-${place.name}-${theme}-${lang}`);
          }
        }
      }
      assert.deepEqual(calls, [], "nothing ran while magpie took its time");
      await setViewport(1280, 900, false);
      await openStreaming(cardsAt(thread, CARD_PLACES[0], "en", "dark"), ".ai-stream .ac", 3);
      open();
      await waitFor(async () => (await evalIn<string[]>(statuses)).join() === "done,done,pending", 8000);
      assert.deepEqual(calls, [
        ["gateway-keys/concurrency-key", { key: "k1", maxConcurrency: 2 }],
        ["gateway-keys/concurrency-key", { key: "k2", maxConcurrency: 3 }],
      ]);
      await evalIn(`document.querySelector(".ai-stream .ac.pending .ac-btns .text.action").click()`);
      await waitFor(
        () =>
          evalIn<boolean>(
            `document.querySelector(".ai-stream").textContent.includes("The caps are set.") && !document.querySelector("[data-ai-stop]")`,
          ),
        8000,
      );
      assert.deepEqual(await evalIn<string[]>(statuses), ["done", "done", "canceled"]);
      assert.equal(calls.length, 2, "the high-risk card did not run");
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      open();
      restore();
    }
  });

  test("the answer to Confirm, when the reply ends before it arrives, does not bring back the chat as it was before", async () => {
    const calls: unknown[] = [];
    const restore = withAdmin(calls, 0, { keys: adminKeys() });
    try {
      clearErrors();
      await planChange();
      // The page gets the answer once the reply has ended; whether Stop shows again is noted from then on.
      await evalIn(`(() => {
        const fetch = window.fetch;
        const stop = () => document.querySelector("[data-ai-stop]");
        window.fetch = async (url, init) => {
          const res = await fetch(url, init);
          if (new URL(String(url), location.href).searchParams.get("format") !== "ai-action") return res;
          const body = await res.text();
          while (stop() || !document.querySelector(".ai-stream .ac.done")) await new Promise((r) => setTimeout(r, 20));
          window.__again = false;
          new MutationObserver(() => { if (stop()) window.__again = true; }).observe(document.body, { childList: true, subtree: true });
          setTimeout(() => { window.__answered = true; }, 600);
          return new Response(body, { status: res.status });
        };
      })()`);
      await evalIn(`document.querySelector(".ai-action.pending .ai-action-btns .btn-primary").click()`);
      await waitFor(() => evalIn<boolean>(`window.__answered === true`));
      assert.equal(await evalIn(`window.__again`), false);
      assert.equal(calls.length, 1);
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      restore();
    }
  });

  test("a card whose values magpie changed after it was planned runs nothing on Confirm, shows magpie's values now and runs once confirmed again; its Undo plans the inverse change as a card of its own, which puts the value back once confirmed", async () => {
    const calls: unknown[] = [];
    const keys = adminKeys();
    const reads = { delayMs: 0 };
    const restore = withAdmin(calls, 0, { keys, reads });
    const title = () =>
      evalIn<string[]>(
        `[...document.querySelectorAll(".ai-stream .ac-title, .ai-stream .ac-line-title")].map((x) => x.textContent)`,
      );
    try {
      clearErrors();
      await planChange();
      assert.deepEqual(await title(), ["Lower key team-alpha's cap on requests at once from 4 to 2"]);
      // The thread's own update can bring the stale card before the answer to Confirm, whose toast and button state
      // come with that answer. The page handles the answer in the microtasks after reading its body; the timer counts
      // it after them.
      await evalIn(`(() => {
        window.__confirmed = 0;
        const fetch = window.fetch;
        window.fetch = (url, init) => {
          if (new URL(String(url), location.href).searchParams.get("format") !== "ai-action") return fetch(url, init);
          return fetch(url, init).then((res) => {
            const json = res.json.bind(res);
            res.json = () => json().then((body) => {
              setTimeout(() => window.__confirmed++);
              return body;
            });
            return res;
          });
        };
      })()`);
      // Someone changes the cap before the user confirms
      keys[0].maxConcurrency = 3;
      await evalIn(`document.querySelector(".ai-action.pending .ai-action-btns .btn-primary").click()`);
      await waitFor(() => evalIn<boolean>(`window.__confirmed === 1`));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-stream .ac.pending .ac-notice"))`));
      assert.deepEqual(
        await evalIn(`(() => {
          const c = document.querySelector(".ai-stream .ac");
          return {
            badges: [...c.querySelectorAll(".badge")].map((b) => b.textContent),
            fields: [...c.querySelectorAll(".ac-stale li")].map((x) => x.textContent),
            rows: [...c.querySelectorAll(".ac-row")].map((r) => r.textContent),
            confirm: c.querySelector(".ac-btns .btn-primary").textContent,
            toast: document.getElementById("toast")?.textContent || "",
          };
        })()`),
        {
          badges: ["magpie changed", "Medium risk"],
          fields: ["Max concurrent requests: the card showed 4, magpie has 3"],
          rows: ["Max concurrent requestsBefore: 3→After: 2"],
          confirm: "Confirm with current values",
          toast: "magpie changed since this was planned, so nothing ran: check the new values and confirm again",
        },
      );
      assert.deepEqual(await title(), ["Lower key team-alpha's cap on requests at once from 3 to 2"]);
      assert.deepEqual(calls, [], "nothing ran");
      await shot("stale-page-1280-dark-en");

      await evalIn(`document.querySelector(".ai-action.pending .ai-action-btns .btn-primary").click()`);
      await waitFor(
        () =>
          evalIn<boolean>(
            `document.querySelector(".ai-stream").textContent.includes("Concurrency of team-alpha is now 2.") && !document.querySelector("[data-ai-stop]")`,
          ),
        8000,
      );
      assert.deepEqual(calls, [["gateway-keys/concurrency-key", { key: "k1", maxConcurrency: 2 }]]);
      assert.equal(keys[0].maxConcurrency, 2);

      // Undo, from the done card's line; while magpie is read for it, Undo cannot be asked for again
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-stream .ac.done .ac-line-undo"))`));
      reads.delayMs = 800;
      await evalIn(`document.querySelector(".ai-stream .ac.done .ac-line-undo").click()`);
      await waitFor(() =>
        evalIn<boolean>(`document.querySelector(".ai-stream .ac.done .ac-line-undo")?.disabled === true`),
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-stream .ac.pending .ac-undoes"))`));
      reads.delayMs = 0;
      assert.deepEqual(await title(), [
        "Lower key team-alpha's cap on requests at once from 3 to 2",
        "Raise key team-alpha's cap on requests at once from 2 to 3",
      ]);
      assert.deepEqual(
        await evalIn(`(() => {
          const c = document.querySelector(".ai-stream .ac.pending");
          return {
            undoes: c.querySelector(".ac-undoes").textContent,
            undoLine: c.querySelector(".ac-undo")?.textContent || "",
            rows: [...c.querySelectorAll(".ac-row")].map((r) => r.textContent),
            again: Boolean(document.querySelector(".ai-stream .ac.done .ac-line-undo")),
            toast: document.getElementById("toast")?.textContent || "",
          };
        })()`),
        {
          undoes: "Undoes: Lower key team-alpha's cap on requests at once from 3 to 2",
          undoLine: "",
          rows: ["Max concurrent requestsBefore: 2→After: 3"],
          again: false,
          toast: "An undo card was added: confirm it to undo the change",
        },
      );
      assert.equal(calls.length, 1, "the undo waits for its confirmation");
      await shot("undo-page-1280-dark-en");

      await evalIn(`document.querySelector(".ai-stream .ac.pending .ac-btns .btn-primary").click()`);
      await waitFor(
        () =>
          evalIn<boolean>(
            `document.querySelectorAll(".ai-stream .ac.done").length === 2 && !document.querySelector("[data-ai-stop]")`,
          ),
        8000,
      );
      assert.deepEqual(calls[1], ["gateway-keys/concurrency-key", { key: "k1", maxConcurrency: 3 }]);
      assert.equal(keys[0].maxConcurrency, 3, "the cap is back to what it was");
      await evalIn(`document.querySelector(".ai-stream .ac.done .ac-toggle").click()`);
      assert.equal(
        await evalIn(`document.querySelector(".ai-stream .ac.done .ac-undone")?.textContent`),
        "Undone by the card below.",
      );
      assert.equal(
        await evalIn(`document.querySelectorAll(".ai-stream .ac-line-undo").length`),
        0,
        "the change is undone, and an undo is not undone in turn",
      );
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      restore();
    }
  });

  test("the key a card issues is copied from its line, whole, while the chat and the page show it masked", async () => {
    const KEY = `sk-magpie-${"e2e0".repeat(6)}`;
    const restore = withAdmin([]);
    const stub = magpieStub as unknown as Record<string, unknown>;
    stub.issueKey = async () => ({ name: "ci", key: KEY, expires: "2026-12-24T12:00:00Z" });
    try {
      clearErrors();
      await planChange("issue a key for ci");
      const card = () => evalIn<string>(`document.querySelector(".ai-stream .ac").textContent`);
      assert.match(await card(), /copy the key from this card within 10 minutes/);
      await evalIn(`document.querySelector(".ai-action.pending .ai-action-btns .btn-primary").click()`);
      const button = `document.querySelector(".ai-stream .ac.done .ac-line-undo")`;
      await waitFor(() => evalIn<boolean>(`${button}?.textContent === "Copy the key"`));
      await waitFor(() =>
        evalIn<boolean>(`document.querySelector(".ai-stream").textContent.includes("The key for ci is issued.")`),
      );
      await shot("issued-key-1280-dark-en");
      await evalIn(
        `(window.__copied = [], document.execCommand = () => window.__copied.push(document.activeElement.value) > 0)`,
      );
      await evalIn(`${button}.click()`);
      await waitFor(() => evalIn<boolean>(`window.__copied.length === 1`));
      assert.deepEqual(await evalIn(`window.__copied`), [KEY]);
      assert.ok(!(await evalIn<string>(`document.documentElement.outerHTML`)).includes(KEY));
      await evalIn(`document.querySelector(".ai-stream .ac.done .ac-toggle").click()`);
      assert.match(await card(), /ci · sk-\*\*\*/);
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      delete stub.issueKey;
      restore();
    }
  });

  const PENDING = ".ai-stream .ai-action.pending";
  const plan = (tool: string, args: Record<string, unknown>) =>
    planChange(`plan ${tool} ${JSON.stringify({ ...args, reason: "Asked for in the chat" })}`);
  const confirmCard = () => evalIn(`document.querySelector("${PENDING} .btn-primary").click()`);
  const replied = () =>
    waitFor(() => evalIn<boolean>(`document.querySelector(".ai-stream").textContent.includes("All set.")`));
  /** Whether anything of the card lies outside it at the page's width now. */
  const cardFits = () =>
    evalIn<boolean>(`(() => {
        const card = document.querySelector(".ai-stream .ac");
        const { left, right } = card.getBoundingClientRect();
        return card.scrollWidth <= card.clientWidth + 1 && [...card.querySelectorAll("*")].every((x) => {
          const r = x.getBoundingClientRect();
          return !r.width || (r.left >= left - 1 && r.right <= right + 1);
        });
      })()`);

  test("a card makes a new key with its models, accounts and limit, and says what the key may do before it exists", async () => {
    const KEY = `sk-magpie-${"e2e1".repeat(6)}`;
    const keys = adminKeys();
    const calls: [string, Record<string, unknown>][] = [];
    const restore = withAdmin([], 0, { keys });
    const stub = magpieStub as unknown as Record<string, unknown>;
    stub.admin = async (call: string, body: Record<string, unknown>) => {
      calls.push([call, body]);
      if (call !== "gateway-keys/add-key") return {};
      keys.push({ id: "k-new", name: body.name });
      return { keys, secret: KEY };
    };
    try {
      clearErrors();
      const models = "group/claude-fable-latest,group/claude-opus-latest,group/claude-haiku-latest";
      await plan("manage_gateway_key", { action: "create", name: "laptop", models, period: "week", cost: 500 });
      const text = await evalIn<string>(`document.querySelector("${PENDING}").textContent`);
      assert.match(text, /Create key laptop, limited to \$500 per week/);
      assert.match(text, /The AI never sees it/);
      await shot("create-key-1280-dark-en");
      await confirmCard();
      await replied();
      assert.deepEqual(
        calls.map(([call]) => call),
        ["gateway-keys/add-key", "gateway-keys/models-key", "gateway-keys/limit-key"],
      );
      const button = `document.querySelector(".ai-stream .ac.done .ac-line-undo")`;
      assert.equal(await evalIn(`${button}.textContent`), "Copy the key");
      assert.ok(!(await evalIn<string>(`document.documentElement.outerHTML`)).includes(KEY));
      assert.deepEqual([...pageErrors, ...consoleErrors], []);
    } finally {
      restore();
    }
  });

  test("a command that needs a key asks for it on its card, unseen unless shown, and the page forgets it once sent", async () => {
    const TYPED = `pk-${"e2e2".repeat(7)}`;
    clearErrors();
    await plan("change_magpie", { command: ["provider", "key", "relay", "-"] });
    const input = `document.querySelector("${PENDING} .ac-asks .cfg-input")`;
    const state = () =>
      evalIn(`[${input}.type, ${input}.value.length, document.querySelector("${PENDING} .btn-primary").disabled]`);
    assert.deepEqual(await state(), ["password", 0, true], "nothing to confirm before the key is there");
    await evalIn(`(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(${input}, ${JSON.stringify(` ${TYPED} `)});
      ${input}.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    assert.deepEqual(await state(), ["password", TYPED.length + 2, false]);
    await evalIn(`document.querySelector("${PENDING} .ac-seen input").click()`);
    assert.deepEqual(await state(), ["text", TYPED.length + 2, false]);
    await evalIn(`document.querySelector("${PENDING} .ac-seen input").click()`);
    await shot("asks-key-1280-dark-en");
    await setViewport(390, 844, true);
    assert.ok(await cardFits());
    await evalIn(`document.querySelector("${PENDING} .ac-asks").scrollIntoView({ block: "center" })`);
    await shot("asks-key-390-dark-en");
    await confirmCard();
    await replied();
    assert.equal(fs.readFileSync(path.join(tmpDir, "typed-key"), "utf8"), `${TYPED}\n`);
    const kept = await evalIn<string>(
      `document.documentElement.outerHTML + [...document.querySelectorAll("input")].map((x) => x.value).join() + location.href`,
    );
    assert.ok(!kept.includes(TYPED));
    await new Promise((r) => setTimeout(r, 500));
    assert.ok(!fs.readFileSync(path.join(tmpDir, "ai-threads.json"), "utf8").includes(TYPED));
    assert.deepEqual([...pageErrors, ...consoleErrors], []);
  });

  test("while a sign-in waits for the user, its card shows the page to open and the code to confirm there", async () => {
    clearErrors();
    await plan("change_magpie", { command: ["accounts", "add", "codex"] });
    await confirmCard();
    const link = `document.querySelector(".ai-stream .ac.running .ac-out a")`;
    await waitFor(() => evalIn<boolean>(`Boolean(${link})`));
    assert.deepEqual(await evalIn(`[${link}.href, ${link}.target]`), [
      "https://auth.example.com/codex/device?state=a1b2c3d4e5f6a7b8c9d0",
      "_blank",
    ]);
    assert.match(
      await evalIn<string>(`document.querySelector(".ai-stream .ac.running .ac-out").textContent`),
      /confirm the code WXYZ-1234/,
    );
    await shot("sign-in-1280-dark-en");
    await setViewport(390, 844, true);
    assert.ok(await cardFits());
    await shot("sign-in-390-dark-en");
    fs.writeFileSync(path.join(tmpDir, "signed"), "");
    await replied();
    assert.equal(await evalIn(`document.querySelectorAll(".ai-stream .ac.done").length`), 1);
    assert.deepEqual([...pageErrors, ...consoleErrors], []);
  });

  test("a done card, opened later, shows its traffic since the change beside the same hours before, on a wide page and a phone, also with large figures", async () => {
    clearErrors();
    const at = Date.now() - 6 * 3_600_000;
    const title = "Limit key team-alpha to $20 a day";
    const change = {
      subject: { kind: "key", name: "team-alpha" },
      rows: [{ label: "Limit", before: "No limit", after: "$20 a day" }],
      effect: "magpie refuses the key's requests over the limit until the next day.",
      impact: [],
      risk: "medium",
      noUndo: "An older card.",
      route: "cli",
    };
    const action = { actionId: "act-since", tool: "set_key_limit", title, commandPreview: "limit k1", status: "done" };
    const talk = {
      id: "10a6ca20",
      title: "Limit team-alpha",
      model: "claude-sonnet-5-5",
      items: [
        { role: "user", text: "Limit team-alpha." },
        { role: "action", ...action, change },
      ],
      actions: [
        {
          ...action,
          reason: "",
          steps: [{ cli: ["x"] }],
          output: "",
          change,
          decidedAt: at,
          query: { kind: "key", key: "k1" },
        },
      ],
      messages: [{ role: "user", content: "Limit team-alpha." }],
      createdAt: at,
      updatedAt: at,
      running: false,
      error: "",
    };
    await saveThreads([talk]);
    const figures = () =>
      evalIn<string[]>(`[...document.querySelectorAll(".ac-since dl > div")].map((x) => x.textContent)`);
    const wide = () =>
      evalIn<number>(
        `document.getElementById("ai-scroll").scrollWidth - document.getElementById("ai-scroll").clientWidth`,
      );
    const openCard = async (width: number, lang: string, before = "") => {
      await setViewport(width, 844, width < 500);
      await goto(`http://127.0.0.1:${pluginPort}/?view=ai&thread=10a6ca20&lang=${lang}&theme=light`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-action.done .ac-toggle"))`));
      if (before) await evalIn(before);
      await evalIn(`document.querySelector(".ai-action.done .ac-toggle").click()`);
      await waitFor(async () => (await figures()).length === 4);
    };
    await openCard(1280, "en");
    // The records begin today, so there is nothing before to compare with.
    const [requests, failed, blocked, cost] = await figures();
    assert.match(requests, /^Requests\d+$/);
    assert.match(failed, /^Failed\d+$/);
    assert.match(blocked, /^Blocked\d+$/);
    assert.match(cost, /^Cost\$[\d.]+$/);
    assert.equal(
      await evalIn(`document.querySelector(".ac-since p").textContent`),
      "Traffic in the 6.0h since the change",
    );
    await shot("card-since-1280-light-en");

    const traffic = {
      spanMs: 7 * 86_400_000,
      daysEarlier: 7,
      after: { requests: 1204567, failed: 40321, blocked: 12044, cost: 12345.67 },
      before: { requests: 2204567, failed: 321, blocked: 0, cost: 23456.78 },
    };
    await openCard(
      390,
      "zh",
      `(() => {
        const ask = window.fetch.bind(window);
        window.fetch = (url, init) =>
          new URL(url, location.href).searchParams.get("format") === "ai-outcome"
            ? Promise.resolve(new Response(${JSON.stringify(JSON.stringify({ traffic }))}, { headers: { "Content-Type": "application/json" } }))
            : ask(url, init);
      })()`,
    );
    assert.match((await figures())[0], /1,204,567.*2,204,567$/);
    assert.match(await evalIn<string>(`document.querySelector(".ac-since p").textContent`), /\u540e 7 \u5929\u7684/);
    assert.equal(await wide(), 0);
    await shot("card-since-390-light-zh");
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });
}
