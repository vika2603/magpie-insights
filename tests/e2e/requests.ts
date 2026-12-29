import assert from "node:assert/strict";
import { test } from "node:test";
import { DARK_TK } from "./fixtures.ts";
import { clearErrors, evalIn, goto, magpieStub, pageErrors, pluginPort, setViewport, waitFor } from "./harness.ts";
import { darkTheme } from "./helpers.ts";

export function registerRequestsTests(): void {
  test("the newest requests are fetched again every few seconds while shown, one fetch at a time and without dimming, and not while the page or magpie's window is hidden", async () => {
    assert.ok(magpieStub);
    await setViewport(1280, 800, false);
    clearErrors();
    const stub = magpieStub;
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const route = (id: number, ago: number) => ({
      id,
      time: new Date(Date.now() - ago).toISOString(),
      done: false,
      session: "sess-running",
      callerKey: "k1",
      callerKeyName: "team-alpha",
      model: "claude-opus-5-5",
      provider: "anthropic",
      order: [{ provider: "anthropic", who: "acct-alpha@example.com", used: 40 }],
    });
    stub.routes = [route(9601, 60_000)];
    try {
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=requests&period=7d&mode=records&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
      );
      await waitFor(() => evalIn<boolean>(`document.querySelectorAll("tr.req-row.running").length === 1`));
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
      await waitFor(() => evalIn<boolean>(`document.querySelectorAll("tr.req-row.running").length === 2`), 14000);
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

  test("the requests under way stand over the log with who was picked, open to whom was passed over and what the prompt is made of, and fit beside magpie's sidebar", async () => {
    assert.ok(magpieStub);
    clearErrors();
    const account = "Someone.With.A.Long.Account.Name@Example-Company.com";
    magpieStub.routes = [
      {
        id: 9700,
        time: new Date(Date.now() - 40_000).toISOString(),
        done: false,
        callerKey: "k-long-live",
        callerKeyName: "ci-runner-nightly-builds-production-eu-west-1-canary-shadow-traffic",
        agent: "claude",
        model: "claude-sonnet-5-5-20261101-extended-context-preview",
        provider: "anthropic",
        folder: "packages/a-deeply-nested-package",
        session: "sess-running",
        order: [{ provider: "anthropic", who: account, used: 42 }],
        left: [{ provider: "anthropic", who: "acct-beta@example.com", used: 97 }],
        prompt: {
          tokens: 120_000,
          window: 1_000_000,
          turns: 4,
          parts: [{ kind: "files", tokens: 60_000, items: [{ name: "app.ts", tokens: 40_000 }] }],
        },
      },
    ];
    try {
      for (const width of [820, 900, 1280]) {
        await setViewport(width, 800, false);
        await goto(`http://127.0.0.1:${pluginPort}/?view=requests&period=7d&mode=records&${darkTheme}`);
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("tr.req-row.running"))`));
        assert.match(
          await evalIn<string>(`document.querySelector(".view-tabs [aria-pressed=true]").textContent`),
          /^Requests: [\d,]+ · 1 in progress$/,
        );
        const first = await evalIn<boolean>(
          `document.querySelector("tr.req-row") === document.querySelector("tr.req-row.running")`,
        );
        assert.ok(first, `${width}: over the finished ones`);
        await evalIn(`document.querySelector("tr.req-row.running").click()`);
        const detail = await waitFor(() =>
          evalIn<string | null>(`document.querySelector("tr.sub .req-detail")?.textContent ?? null`),
        );
        for (const words of [account, "acct-beta@example.com", "97% used", "files", "app.ts(40.0K)"])
          assert.ok(detail.includes(words), `${width}: ${words} in ${detail}`);
        const over = await evalIn<number[]>(`(() => {
          const box = document.querySelector("tr.req-row").closest(".scroll");
          return [box.scrollWidth - box.clientWidth, document.documentElement.scrollWidth - innerWidth];
        })()`);
        assert.ok(
          over.every((x) => x <= 1),
          `${width}: ${over}`,
        );
      }
      assert.deepEqual(pageErrors, []);
    } finally {
      magpieStub.routes = [];
    }
  });
}
