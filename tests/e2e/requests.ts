import assert from "node:assert/strict";
import { test } from "node:test";
import { DARK_TK } from "./fixtures.ts";
import { clearErrors, evalIn, goto, magpieStub, pageErrors, pluginPort, setViewport, waitFor } from "./harness.ts";
import { darkTheme } from "./helpers.ts";

export function registerRequestsTests(): void {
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
