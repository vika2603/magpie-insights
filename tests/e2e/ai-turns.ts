// How the assistant's turn ends and goes on, on the AI page and in the dock: messages sent while it runs, a stop, a
// failure, and Continue after either.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DARK_TK, LIGHT_TK } from "./fixtures.ts";
import {
  cdp,
  clearErrors,
  consoleErrors,
  evalIn,
  type MagpieStub,
  magpieStub,
  pageErrors,
  pageSession,
  pluginPort,
  setViewport,
  waitFor,
} from "./harness.ts";
import { say, shot } from "./helpers.ts";

const PLACES = [
  { name: "page", query: "view=ai", box: "ai-input", stream: ".ai-main .ai-stream" },
  { name: "dock", query: "view=usage&period=7d&coai=1", box: "coai-input", stream: ".coai-body .ai-stream" },
] as const;
type Place = (typeof PLACES)[number];

const LOOKS = [
  { lang: "en", theme: "dark", tk: DARK_TK },
  { lang: "zh", theme: "light", tk: LIGHT_TK },
] as const;

/**
 * Opens `place` with no conversation shown, or with `thread`. The document of a thread whose turn runs goes on loading
 * until the turn ends, so only the composer is waited for.
 */
const open = async (
  place: Place,
  { lang, theme, tk }: (typeof LOOKS)[number] = LOOKS[0],
  thread = "",
): Promise<void> => {
  const shown = thread ? `&thread=${thread}` : "";
  const url = `http://127.0.0.1:${pluginPort}/?${place.query}${shown}&lang=${lang}&theme=${theme}&tk=${encodeURIComponent(tk)}`;
  await evalIn(`window.__left = true`);
  await cdp?.send("Page.navigate", { url }, pageSession);
  await waitFor(() =>
    evalIn<boolean>(`!window.__left && Boolean(document.getElementById(${JSON.stringify(place.box)}))`),
  );
  await new Promise((r) => setTimeout(r, 250));
};

/** Types each text into the composer and presses Enter, one right after the other. */
const send = (place: Place, ...texts: string[]): Promise<unknown> =>
  evalIn(`(async () => {
    const box = document.getElementById(${JSON.stringify(place.box)});
    for (const text of ${JSON.stringify(texts)}) {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, text);
      box.dispatchEvent(new Event("input", { bubbles: true }));
      await new Promise((r) => requestAnimationFrame(() => r()));
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await new Promise((r) => requestAnimationFrame(() => r()));
    }
  })()`);

/** The conversation's lines in order, each with what it is and its button in brackets. */
const lines = (place: Place): Promise<string[]> =>
  evalIn(`(() => {
    const kinds = { "ai-msg-user": "user", "ai-msg-bot": "reply", "ai-held-note": "note", "ai-notice": "notice", "ai-err-row": "error" };
    return [...document.querySelector(${JSON.stringify(place.stream)}).querySelectorAll("." + Object.keys(kinds).join(", ."))].map((x) => {
      const kind = x.classList.contains("is-held") ? "unread" : kinds[Object.keys(kinds).find((c) => x.classList.contains(c))];
      const line = (x.querySelector(".ai-output") || x).cloneNode(true);
      for (const b of line.querySelectorAll("button")) b.replaceWith(" [" + b.textContent + "]");
      return kind + ": " + line.textContent.trim().replace(/\\s+/g, " ");
    });
  })()`);

const running = (): Promise<boolean> => evalIn<boolean>(`Boolean(document.querySelector(".btn-stop"))`);
const ended = (): Promise<unknown> => waitFor(async () => !(await running()));
const click = (selector: string): Promise<unknown> =>
  evalIn(`document.querySelector(${JSON.stringify(selector)}).click()`);
const threadInUrl = (): Promise<string> => evalIn<string>(`new URLSearchParams(location.search).get("thread") || ""`);

/** Runs `fn` with the stub model's replies that wait held back until it calls what it is given. */
const heldBack = async (fn: (letGo: () => void) => Promise<void>): Promise<void> => {
  const stub = magpieStub as MagpieStub;
  let letGo = () => {};
  stub.chatHold = new Promise<void>((r) => {
    letGo = r;
  });
  try {
    await fn(letGo);
  } finally {
    letGo();
    stub.chatHold = null;
  }
};

const ANSWER = "reply: This is a simulated E2E streamed reply: test passed.";

export function registerAiTurnsTests(): void {
  test("a message sent while a reply runs shows as unread, after a reload too, and is answered next; two sent at once in a new chat go to one conversation", async () => {
    clearErrors();
    await setViewport(1280, 800, false);
    for (const place of PLACES)
      await heldBack(async (letGo) => {
        await open(place);
        await send(place, "answer when let go", "hello");
        const unread = [
          "user: answer when let go",
          "unread: hello",
          "note: The assistant reads this at its next step.",
        ];
        await waitFor(async () => (await lines(place)).length === 3 && Boolean(await threadInUrl()));
        assert.deepEqual(await lines(place), unread, place.name);
        assert.equal(await evalIn(`document.getElementById("${place.box}").value`), "");
        assert.equal(
          await evalIn(`document.getElementById("${place.box}").placeholder`),
          "Add to or correct the running task",
        );
        await shot(`turn-unread-${place.name}`);

        const thread = await threadInUrl();
        await open(place, LOOKS[1], thread);
        await waitFor(async () => (await lines(place)).length === 3);
        assert.deepEqual(await lines(place), [
          ...unread.slice(0, 2),
          `note: ${say("zh", "The assistant reads this at its next step.")}`,
        ]);
        await shot(`turn-unread-${place.name}-zh`);

        letGo();
        await waitFor(async () => (await lines(place)).at(-1) === ANSWER && !(await running()));
        assert.deepEqual(await lines(place), ["user: answer when let go", "reply: Let go.", "user: hello", ANSWER]);
        assert.equal(await threadInUrl(), thread);
      });
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("Stop keeps the text the reply had and the page says so; Continue goes on from there without a new message", async () => {
    clearErrors();
    await setViewport(1280, 800, false);
    for (const place of PLACES)
      for (const look of LOOKS)
        await heldBack(async () => {
          await open(place, look);
          await send(place, "pause halfway");
          await waitFor(async () => (await lines(place)).includes("reply: The first half."));
          await click(".btn-stop");
          await ended();
          const stopped = [
            "user: pause halfway",
            "reply: The first half.",
            `notice: ${say(look.lang, "You stopped the reply here.")} [${say(look.lang, "Continue")}]`,
          ];
          assert.deepEqual(await lines(place), stopped, place.name);
          await shot(`turn-stopped-${place.name}-${look.lang}`);

          await click("[data-ai-continue]");
          await waitFor(async () => (await lines(place)).at(-1) === ANSWER && !(await running()));
          assert.deepEqual(await lines(place), [
            ...stopped.slice(0, 2),
            `notice: ${say(look.lang, "You stopped the reply here.")}`,
            ANSWER,
          ]);
        });
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("a turn that fails says why: Retry asks again without repeating the question, and a reply cut halfway keeps its text, offers Continue and, once continued, still says where it broke off", async () => {
    clearErrors();
    await setViewport(1280, 800, false);
    const stub = magpieStub as unknown as { chatStream: (opts: { onDelta?: (text: string) => void }) => unknown };
    const chat = stub.chatStream;
    const failOnce = (words: string): void => {
      stub.chatStream = (opts) => {
        stub.chatStream = chat;
        if (words) opts.onDelta?.(words);
        throw new Error("upstream is down");
      };
    };
    try {
      for (const place of PLACES)
        for (const [words, button] of [
          ["", "Retry"],
          ["Half an answer.", "Continue"],
        ]) {
          await open(place);
          failOnce(words);
          await send(place, "hello");
          await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-err-row [data-ai-continue]"))`));
          const asked = ["user: hello", ...(words ? [`reply: ${words}`] : [])];
          assert.deepEqual(await lines(place), [...asked, `error: Error: upstream is down [${button}]`], place.name);
          await shot(`turn-failed-${place.name}-${button}`);
          await click("[data-ai-continue]");
          await waitFor(async () => (await lines(place)).at(-1) === ANSWER && !(await running()));
          const brokeOff = words ? ["notice: Error: upstream is down"] : [];
          assert.deepEqual(await lines(place), [...asked, ...brokeOff, ANSWER], place.name);
        }
    } finally {
      stub.chatStream = chat;
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });
}
