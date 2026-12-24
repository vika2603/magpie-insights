// How the assistant's turn ends and goes on, on the AI page and in the dock: messages sent while it runs, a stop, a
// failure, and Continue after either; and what the page shows when it is reloaded, turned to another chat or cut off
// from the service meanwhile.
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
  startPlugin,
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

/** Types each text into the composer, one right after the other, and presses Enter after each but with `enter` off. */
const write = (place: Place, texts: string[], enter = true): Promise<unknown> =>
  evalIn(`(async () => {
    const box = document.getElementById(${JSON.stringify(place.box)});
    for (const text of ${JSON.stringify(texts)}) {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, text);
      box.dispatchEvent(new Event("input", { bubbles: true }));
      await new Promise((r) => requestAnimationFrame(() => r()));
      if (${enter}) box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await new Promise((r) => requestAnimationFrame(() => r()));
    }
  })()`);
const send = (place: Place, ...texts: string[]): Promise<unknown> => write(place, texts);
const written = (place: Place): Promise<string> => evalIn<string>(`document.getElementById("${place.box}").value`);

/** Opens the chat of that title, 24 characters at most, from the AI page's side list or the dock's history. */
const pick = async (place: Place, title: string): Promise<void> => {
  const inList = (selector: string): string =>
    `[...document.querySelectorAll("${selector}")].find((x) => x.textContent.includes(${JSON.stringify(title)}))`;
  if (place.name === "page") {
    await evalIn(`${inList(".ai-side-pick")}.click()`);
    return;
  }
  await evalIn(
    `[...document.querySelectorAll(".coai-head button")].find((x) => x.textContent.includes("History")).click()`,
  );
  await waitFor(() => evalIn<boolean>(`Boolean(${inList(".pop li")})`));
  await evalIn(`${inList(".pop li")}.click()`);
};

/**
 * Has the page's own requests of the service go through `body`, code that sees the operation as `op`, what was sent as
 * `init`, and asks the service itself with `ask()`.
 */
const intercept = (body: string): Promise<unknown> =>
  evalIn(`(() => {
    window.__fetch ??= window.fetch.bind(window);
    window.fetch = async (url, init) => {
      const op = new URL(url, location.href).searchParams.get("format");
      const ask = () => window.__fetch(url, init);
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      ${body}
      return ask();
    };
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

/** Runs `fn` with the stub model's replies that wait held back until it calls what it is given, or `hold` gives anew. */
const heldBack = async (fn: (letGo: () => void, hold: () => () => void) => Promise<void>): Promise<void> => {
  const stub = magpieStub as MagpieStub;
  const held: (() => void)[] = [];
  const hold = (): (() => void) => {
    let letGo = () => {};
    stub.chatHold = new Promise<void>((r) => {
      letGo = r;
    });
    held.push(letGo);
    return letGo;
  };
  try {
    await fn(hold(), hold);
  } finally {
    for (const letGo of held) letGo();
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

  test("a chat reloaded while its reply runs takes another message without showing a word twice; one opened instead shows its own alone, then as after the reply ends", async () => {
    clearErrors();
    await setViewport(1280, 800, false);
    for (const place of PLACES)
      await heldBack(async (letGo, hold) => {
        const other = `other chat, ${place.name}`;
        await open(place);
        await send(place, other);
        await waitFor(async () => (await lines(place)).at(-1) === ANSWER && !(await running()));
        const otherId = await threadInUrl();

        await open(place);
        await send(place, "pause halfway");
        await waitFor(
          async () => (await lines(place)).includes("reply: The first half.") && Boolean(await threadInUrl()),
        );
        const id = await threadInUrl();
        await open(place, LOOKS[0], id);
        assert.deepEqual(await lines(place), ["user: pause halfway", "reply: The first half."], place.name);
        await send(place, "pause halfway again");
        await waitFor(async () => (await lines(place)).length === 4);
        const letGoAgain = hold();
        letGo();
        await waitFor(
          async () => (await lines(place)).length === 4 && !(await lines(place)).at(-1)?.startsWith("note"),
        );
        assert.deepEqual(await lines(place), [
          "user: pause halfway",
          "reply: The first half. The second half.",
          "user: pause halfway again",
          "reply: The first half.",
        ]);

        await pick(place, other);
        const shown = [`user: ${other}`, ANSWER];
        await waitFor(async () => (await lines(place)).at(0) === shown[0]);
        assert.deepEqual([await lines(place), await running(), await threadInUrl()], [shown, false, otherId]);
        letGoAgain();
        await new Promise((r) => setTimeout(r, 400));
        assert.deepEqual([await lines(place), await threadInUrl()], [shown, otherId], place.name);
      });
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("messages the service does not take come back in the order they were written, before what was typed since, and the reply that runs goes on", async () => {
    clearErrors();
    await setViewport(1280, 800, false);
    for (const place of PLACES)
      await heldBack(async (letGo) => {
        await open(place);
        await send(place, "pause halfway");
        await waitFor(async () => (await lines(place)).includes("reply: The first half."));
        await intercept(`if (op === "ai-chat") { await wait(150); throw new TypeError("Failed to fetch"); }`);
        await send(place, "first", "second");
        await write(place, ["and"], false);
        await waitFor(async () => (await written(place)).length > 3);
        assert.equal(await written(place), "first\n\nsecond\n\nand", place.name);
        assert.deepEqual(await lines(place), ["user: pause halfway", "reply: The first half."]);
        letGo();
        await ended();
        assert.deepEqual(await lines(place), ["user: pause halfway", "reply: The first half. The second half."]);
      });
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("messages on their way go to the chat they were written in though another one is opened meanwhile", async () => {
    clearErrors();
    await setViewport(1280, 800, false);
    for (const place of PLACES) {
      const chats = [`one chat in the ${place.name}`, `a second chat in the ${place.name}`];
      const ids: string[] = [];
      for (const title of chats) {
        await open(place);
        await send(place, title);
        await waitFor(async () => (await lines(place)).at(-1) === ANSWER && !(await running()));
        ids.push(await threadInUrl());
      }
      await intercept(`if (op === "ai-chat" && init.method === "POST") await wait(500);`);
      await send(place, "hello", "hello again");
      await pick(place, chats[0]);
      await waitFor(async () => (await lines(place)).at(0) === `user: ${chats[0]}`);
      await new Promise((r) => setTimeout(r, 1500));
      assert.deepEqual(await lines(place), [`user: ${chats[0]}`, ANSWER], place.name);
      assert.deepEqual([await threadInUrl(), await written(place)], [ids[0], ""]);
      await open(place, LOOKS[0], ids[1]);
      const asked = (await lines(place)).filter((x) => x.startsWith("user"));
      assert.deepEqual(asked, [`user: ${chats[1]}`, "user: hello", "user: hello again"], place.name);
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("Stop pressed before the service has the message stops its turn all the same; one that does not reach the service leaves the reply running", async () => {
    clearErrors();
    await setViewport(1280, 800, false);
    for (const place of PLACES)
      await heldBack(async (letGo) => {
        await open(place);
        await intercept(`if (op === "ai-chat" && init.method === "POST") await wait(400);`);
        await send(place, "answer when let go");
        await click(".btn-stop");
        await ended();
        assert.deepEqual(
          await lines(place),
          ["user: answer when let go", "notice: You stopped the reply here. [Continue]"],
          place.name,
        );

        await open(place);
        await send(place, "pause halfway");
        await waitFor(async () => (await lines(place)).includes("reply: The first half."));
        await intercept(`if (op === "ai-stop") throw new TypeError("Failed to fetch");`);
        await click(".btn-stop");
        await new Promise((r) => setTimeout(r, 3300));
        assert.deepEqual(
          [await running(), await lines(place)],
          [true, ["user: pause halfway", "reply: The first half."]],
        );
        letGo();
        await ended();
        assert.equal((await lines(place)).at(-1), "reply: The first half. The second half.");
      });
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("a page cut off from the service while a reply runs says so, and shows what became of the reply once the service is back, whether a stream or the document carried it", async () => {
    clearErrors();
    await setViewport(1280, 800, false);
    const interrupted =
      "error: Error: The service restarted and interrupted this reply. You can send a follow-up to continue. [Continue]";
    for (const place of PLACES)
      for (const from of ["stream", "document"] as const) {
        // The silence that gives a document away takes 12 seconds.
        if (place.name === "dock" && from === "document") continue;
        await heldBack(async () => {
          await open(place);
          await send(place, "pause halfway");
          await waitFor(
            async () => (await lines(place)).includes("reply: The first half.") && Boolean(await threadInUrl()),
          );
          if (from === "document") await open(place, LOOKS[0], await threadInUrl());
          else {
            await intercept(`throw new TypeError("Failed to fetch");`);
          }
          // Saved a moment after the reply began.
          await new Promise((r) => setTimeout(r, 400));
          await startPlugin("a".repeat(32));
          if (from === "stream") {
            const status = (): Promise<string> =>
              evalIn<string>(`document.querySelector(".ai-status-bar")?.textContent`);
            await waitFor(async () => (await status())?.includes("trying again"));
            await shot(`turn-cut-off-${place.name}`);
            await intercept("");
          }
          await waitFor(async () => !(await running()), 20_000);
          const [asked, ...rest] = await lines(place);
          assert.deepEqual([asked, rest.at(-1)], ["user: pause halfway", interrupted], `${place.name}, ${from}`);
        });
      }
    assert.deepEqual(pageErrors, []);
  });
}
