import assert from "node:assert/strict";
import { test } from "node:test";
import type { RawRequestRow } from "../../src/server/magpie.ts";
import { DARK_TK, LIGHT_TK, makeMockRows } from "./fixtures.ts";
import {
  blockedFetchCount,
  blockedRequests,
  cdp,
  childSessions,
  clearErrors,
  consoleErrors,
  evalIn,
  frameDocLoads,
  goto,
  harness,
  ledger,
  pageErrors,
  pluginPort,
  proxyPort,
  routeIn,
  setViewport,
  startPlugin,
  waitFor,
} from "./harness.ts";
import { backFromSessionRequests, clickTab, frameWhere, manyKeys, tabOn } from "./helpers.ts";

export function registerFramesTests(): void {
  test("remote sandboxed iframe (Origin: null + SameSite=None): tab switches, an AI send and a settings save run without reload or errors", async () => {
    await setViewport(1280, 800, false);
    harness.blockCrossOriginFetch = false;
    clearErrors();
    await goto(`http://127.0.0.1:${proxyPort}/host`);

    const getIframeSession = async (): Promise<string | null> => {
      for (const sid of childSessions.keys()) {
        try {
          const ok = await evalIn<boolean>(`Boolean(document.querySelector(".ptabs button.on"))`, sid);
          if (ok) return sid;
        } catch {
          /* ignore */
        }
      }
      return null;
    };

    const frameSid = await waitFor(getIframeSession, 8000);
    const env = await evalIn<{ origin: string; bg: string }>(
      `({ origin: window.origin, bg: getComputedStyle(document.documentElement).backgroundColor })`,
      frameSid,
    );
    assert.equal(env.origin, "null");
    assert.equal(env.bg, "rgb(22, 22, 25)");

    await evalIn(`window.__SANDBOX_ALIVE = 1`, frameSid);

    for (const label of ["Analysis", "Accounts & limits", "AI assistant", "Usage"]) {
      await evalIn(
        `(() => {
          const btn = [...document.querySelectorAll(".ptabs button")].find((b) => b.textContent.includes(${JSON.stringify(label)}));
          btn?.click();
        })()`,
        frameSid,
      );
      await waitFor(
        () =>
          evalIn<boolean>(
            `Boolean(document.querySelector(".ptabs button.on")?.textContent?.includes(${JSON.stringify(label)}))`,
            frameSid,
          ),
        6000,
      );
      assert.equal(await evalIn<boolean>(`window.__SANDBOX_ALIVE === 1`, frameSid), true);
    }

    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".coai-fab"))`, frameSid));
    await evalIn(`document.querySelector(".coai-fab")?.click()`, frameSid);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".coai-suggest"))`, frameSid));
    await evalIn(`document.querySelector(".coai-suggest")?.click()`, frameSid);
    await waitFor(
      () =>
        evalIn<boolean>(
          `Boolean(document.querySelector(".coai-body")?.textContent?.includes("test passed"))`,
          frameSid,
        ),
      8000,
    );
    assert.equal(await evalIn<boolean>(`window.__SANDBOX_ALIVE === 1`, frameSid), true);

    // Delete the thread in sandboxed iframe and verify zero-reload clean deletion
    await evalIn(
      `(() => {
        const btn = [...document.querySelectorAll(".coai-head button")].find((b) => b.textContent.includes("History"));
        btn?.click();
      })()`,
      frameSid,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".pop .pop-del"))`, frameSid));
    await evalIn(`document.querySelector(".pop .pop-del")?.click()`, frameSid);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".coai-empty"))`, frameSid));
    assert.equal(await evalIn<boolean>(`window.__SANDBOX_ALIVE === 1`, frameSid), true);

    // Save through the settings API with native form submission blocked by the host.
    await evalIn(`document.querySelector("[data-open-settings]")?.click()`, frameSid);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".cfg-btn-pri:not(:disabled)"))`, frameSid));
    await evalIn(`document.querySelector(".cfg-btn-pri").click()`, frameSid);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".cfg-modal .cfg-banner.ok"))`, frameSid));
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".cfg-modal")`, frameSid));

    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("inside magpie's sandboxed frames, by fetch and by page loads, Back, Forward and a reload come back to each step's scroll position", async () => {
    assert.ok(ledger);
    clearErrors();
    await setViewport(1280, 560, false);
    const now = Date.now();
    ledger.merge(manyKeys(47000, now));
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const usage = `${tabOn("Usage")} && Boolean(document.querySelector(".view-stage .kpi-card"))`;
    const analysis = `${tabOn("Analysis")} && Boolean(document.querySelector(".view-stage .aa-table tbody tr"))`;
    /** The frame's page once it shows `check`, and where it has come to rest, given up to 3 s to reach `y`. */
    const landing = async (check: string, y: number): Promise<{ sid: string; at: number }> => {
      const sid = await waitFor(() => frameWhere(check), 8000);
      let at = -1;
      await waitFor(async () => Math.abs((at = await evalIn<number>("Math.round(scrollY)", sid)) - y) <= 1, 3000).catch(
        () => {},
      );
      return { sid, at };
    };
    const landed: Record<string, number[]> = {};
    const expected: Record<string, number[]> = {};
    try {
      for (const [page, navigation] of [
        ["/host", false],
        ["/host", true],
        ["/desktop", false],
      ] as const) {
        const label = `${page} by ${navigation ? "page loads" : "fetch"}`;
        harness.blockCrossOriginFetch = navigation;
        await goto(`http://127.0.0.1:${proxyPort}${page}?view=usage&period=7d`);
        let sid = await waitFor(() => frameWhere(usage), 8000);
        assert.equal(await evalIn<string>("window.origin", sid), "null", `${label}: an opaque origin`);
        const usageAt = await evalIn<number>("window.__FIRST = 1; scrollTo(0, 300); Math.round(scrollY)", sid);
        assert.equal(usageAt, 300, `${label}: Usage scrolls`);
        await sleep(400);
        await clickTab("Analysis", sid);
        sid = await waitFor(() => frameWhere(analysis), 8000);
        assert.equal(
          await evalIn<boolean>("window.__FIRST === 1", sid),
          !navigation,
          `${label}: the step is ${navigation ? "a page load" : "fetched"}`,
        );
        await sleep(300);
        // Somewhere short of its end, the position the browser would land at by itself.
        const analysisAt = await evalIn<number>(
          "scrollTo(0, Math.min(193, document.documentElement.scrollHeight - innerHeight - 40)); Math.round(scrollY)",
          sid,
        );
        assert.ok(analysisAt > 60, `${label}: the analysis scrolls to ${analysisAt}`);
        await sleep(400);
        await evalIn(`document.querySelectorAll(".head-steps button")[0].click()`, sid);
        const back = await landing(usage, 300);
        await evalIn(`document.querySelectorAll(".head-steps button")[1].click()`, back.sid);
        const forward = await landing(analysis, analysisAt);
        await evalIn("window.__BEFORE_RELOAD = 1; location.reload()", forward.sid);
        const reload = await landing(`${analysis} && window.__BEFORE_RELOAD === undefined`, analysisAt);
        landed[label] = [back.at, forward.at, reload.at];
        expected[label] = [300, analysisAt, analysisAt];
      }
      assert.deepEqual(landed, expected, "Back, Forward and a reload");
      assert.deepEqual(pageErrors, []);
    } finally {
      harness.blockCrossOriginFetch = false;
      ledger.drop(now - 24 * 3600_000, now, routeIn(47000, 47016));
    }
  });

  test("inside magpie's frame, Back from a session's requests shows it with every page it had loaded, where it was scrolled", async () => {
    assert.ok(ledger);
    clearErrors();
    await setViewport(1316, 900, false);
    const now = Date.now();
    ledger.merge([
      { ...makeMockRows()[0], t: new Date(now - 30 * 60_000).toISOString(), route_id: 9971, session: "sess-long-01" },
    ]);
    try {
      await goto(`http://127.0.0.1:${proxyPort}/host?view=requests&period=7d&mode=sessions`);
      const row = `document.querySelector('[data-sess-row="sess-long-01"]')`;
      const sid = await waitFor(() => frameWhere(row), 8000);
      assert.equal(await evalIn<string>("window.origin", sid), "null", "an opaque origin");
      await evalIn(`(${row}.scrollIntoView({ block: "center" }), ${row}.click())`, sid);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".sp .sp-item"))`, sid));
      const { left, back } = await backFromSessionRequests(sid);
      assert.deepEqual(back, left);
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(now - 31 * 60_000, now, routeIn(9971, 9972));
    }
  });

  test("a choice that changes nothing adds no Back step, though the page opened at the scroll position its address names", async () => {
    clearErrors();
    await setViewport(1316, 700, false);
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const usage = `${tabOn("Usage")} && Boolean(document.querySelector(".view-stage .kpi-card"))`;
    const chooseShown = `[...document.querySelectorAll(".view-bar .segs .opt")].find((b) => b.textContent === "7d" && b.getAttribute("aria-pressed") === "true").click()`;
    const backOn = `!document.querySelectorAll(".head-steps button")[0].disabled`;
    const steps: Record<string, boolean> = {};
    try {
      // Reloaded inside magpie's frame, whose address then keeps the position as y.
      await goto(`http://127.0.0.1:${proxyPort}/host?view=usage&period=7d`);
      let sid = await waitFor(() => frameWhere(usage), 8000);
      await evalIn("scrollTo(0, 300)", sid);
      await sleep(500);
      await evalIn("window.__BEFORE_RELOAD = 1; location.reload()", sid);
      sid = await waitFor(() => frameWhere(`${usage} && window.__BEFORE_RELOAD === undefined`), 8000);
      await waitFor(() => evalIn<boolean>(`scrollY === 300 && location.search.includes("y=300")`, sid));
      await evalIn(chooseShown, sid);
      await sleep(600);
      steps.frame = await evalIn<boolean>(backOn, sid);

      // The service's own address, opened with a position.
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&y=200&lang=en&theme=light&tk=${encodeURIComponent(LIGHT_TK)}`,
      );
      await waitFor(() => evalIn<boolean>(`${usage} && scrollY === 200`));
      await evalIn(chooseShown);
      await sleep(600);
      steps.own = await evalIn<boolean>(backOn);
      assert.deepEqual(steps, { frame: false, own: false }, "a Back step after choosing the chosen range");
      assert.deepEqual(pageErrors, []);
    } finally {
      harness.blockCrossOriginFetch = false;
    }
  });

  test("a scroll position the page no longer reaches leaves it at its end, and the page's own scroll then stays", async () => {
    clearErrors();
    await setViewport(1316, 450, false);
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const opened = Date.now();
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&y=3000&lang=en&theme=light&tk=${encodeURIComponent(LIGHT_TK)}`,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .kpi-card"))`));
    const end = await evalIn<number>("document.documentElement.scrollHeight - innerHeight");
    assert.ok(end > 200 && end < 3000, `the page's end ${end}`);
    await waitFor(() =>
      evalIn<boolean>(`Math.abs(scrollY - (document.documentElement.scrollHeight - innerHeight)) <= 1`),
    );
    // A second after the page opened it scrolls itself, as scrollIntoView or a focused part does.
    await sleep(Math.max(0, opened + 1000 - Date.now()));
    await evalIn("scrollTo(0, 50)");
    const seen: number[] = [];
    for (let i = 0; i < 6; i++) {
      await sleep(250);
      seen.push(await evalIn<number>("Math.round(scrollY)"));
    }
    assert.deepEqual(seen, [50, 50, 50, 50, 50, 50]);
    assert.deepEqual(pageErrors, []);
  });

  test("behind a sign-in proxy the settings are saved through magpie's window as the plugin's options, keeping the options the form does not edit, and a page that does not know magpie's origin sends nothing", async () => {
    clearErrors();
    harness.blockCrossOriginFetch = true;
    try {
      const openSettings = async (sid: string) => {
        await evalIn(`document.querySelector(".cfg-btn").click()`, sid);
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".cfg-modal"))`, sid));
      };
      const typeInto = (sel: string, value: string, sid: string) =>
        evalIn(
          `(() => {
            const el = document.querySelector(${JSON.stringify(sel)});
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, ${JSON.stringify(value)});
            el.dispatchEvent(new Event("input", { bubbles: true }));
          })()`,
          sid,
        );
      type Saved = Record<string, unknown>;
      const sets = () => evalIn<Saved[]>(`window.__sets`);

      await goto(`http://127.0.0.1:${proxyPort}/host?bridge=1&view=usage`);
      const sid = await waitFor(() => frameWhere(tabOn("Usage")), 8000);
      await openSettings(sid);
      const shown = await evalIn<{ test: boolean; banner: string; help: string; disabled: boolean }>(
        `({
          test: [...document.querySelectorAll(".cfg-modal button")].some((b) => b.textContent.includes("Test connection")),
          banner: document.querySelector(".cfg-modal .cfg-banner")?.textContent || "",
          help: document.querySelector(".cfg-modal").textContent,
          disabled: document.querySelector(".cfg-modal button[type=submit]").disabled,
        })`,
        sid,
      );
      assert.deepEqual(
        [shown.test, shown.banner, shown.disabled, /saved through magpie as the plugin's options/.test(shown.help)],
        [false, "", false, true],
        JSON.stringify(shown),
      );

      // A new key: every option the form edits, the save's time, and the key's own time; the rest kept.
      await evalIn(`window.__BEFORE_SAVE = 1`, sid);
      await typeInto("#cfg-key-input", "mstats-e2e-key-0001", sid);
      await evalIn(`document.querySelector(".cfg-btn-pri").click()`, sid);
      await waitFor(async () => (await sets()).length === 1);
      const [first] = await sets();
      assert.equal(typeof first.savedAt, "string");
      assert.deepEqual(first, {
        port: 4311,
        extra: "kept",
        url: "",
        key: "mstats-e2e-key-0001",
        aiModel: first.aiModel,
        showConversation: true,
        autoCompact: true,
        webTools: false,
        review: false,
        reviewModel: "",
        keepGb: 0,
        savedAt: first.savedAt,
        keySavedAt: first.savedAt,
      });
      assert.ok(first.aiModel, "the model in effect, written as it is");
      // magpie starts the plugin again; the page then loads again
      const again = await waitFor(() => frameWhere(`${tabOn("Usage")} && window.__BEFORE_SAVE === undefined`), 12000);

      // Nothing set: the key option stays, without a new time of its own.
      await openSettings(again);
      assert.ok(cdp);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#cfg-url-input:not(:disabled)"))`, again));
      await cdp.send(
        "Runtime.evaluate",
        { expression: 'document.getElementById("cfg-url-input").focus()', userGesture: true },
        again,
      );
      assert.equal(await evalIn(`document.activeElement.id`, again), "cfg-url-input");
      for (const type of ["keyDown", "keyUp"]) {
        await cdp.send(
          "Input.dispatchKeyEvent",
          { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: type === "keyDown" ? "\r" : "" },
          again,
        );
      }
      await waitFor(async () => (await sets()).length === 2);
      const second = (await sets())[1];
      assert.equal(second.key, "mstats-e2e-key-0001");
      assert.equal(second.keySavedAt, first.keySavedAt);
      assert.notEqual(second.savedAt, first.savedAt);

      // Without magpie's origin in its address the page sends nothing and says where to change the settings.
      await goto(`http://127.0.0.1:${proxyPort}/host?view=usage`);
      const bare = await waitFor(() => frameWhere(tabOn("Usage")), 8000);
      await openSettings(bare);
      assert.deepEqual(
        await evalIn<[boolean, boolean]>(
          `[/magpie's Plugins page/.test(document.querySelector(".cfg-modal .cfg-banner")?.textContent || ""), document.querySelector(".cfg-modal button[type=submit]").disabled]`,
          bare,
        ),
        [true, true],
      );
      await evalIn(`document.querySelector(".cfg-close").click()`, bare);
    } finally {
      harness.blockCrossOriginFetch = false;
    }
    assert.deepEqual(pageErrors, []);
  });

  test("sandboxed proxy frame across service restarts: the saved token keeps the page as is; a new token reloads it once, then it fetches", async () => {
    harness.blockCrossOriginFetch = false;
    clearErrors();
    await goto(`http://127.0.0.1:${proxyPort}/host?view=usage`);
    const sid = await waitFor(() => frameWhere(tabOn("Usage")), 8000);
    await evalIn(`window.__RESTART_ALIVE = 1`, sid);
    const loadsBefore = frameDocLoads;

    // A restart that loads the saved token.
    await startPlugin("a".repeat(32));
    await clickTab("Analysis", sid);
    // The tab lights up before the fetch completes. Restart only after the page has adopted the new view.
    const analysis = `${tabOn("Analysis")} && Boolean(document.querySelector(".view-stage .aa-table"))`;
    await waitFor(() => evalIn<boolean>(analysis, sid));
    assert.equal(await evalIn<number>(`window.__RESTART_ALIVE`, sid), 1, "the page reloaded");
    assert.equal(frameDocLoads, loadsBefore, "the page navigated");

    // A restart with another token: the next request is refused and the page loads once more.
    await startPlugin("b".repeat(32));
    await clickTab("Accounts", sid);
    const fresh = await waitFor(() => frameWhere(`window.__RESTART_ALIVE === undefined && ${analysis}`), 8000);
    assert.equal(frameDocLoads, loadsBefore + 1, "expected exactly one reload");
    assert.doesNotMatch(await evalIn<string>(`location.search`, fresh), /nf=|token=/);
    await evalIn(`window.__RESTART_ALIVE = 2`, fresh);
    await clickTab("Accounts", fresh);
    await waitFor(() =>
      evalIn<boolean>(`${tabOn("Accounts")} && Boolean(document.querySelector(".view-stage .acct-list"))`, fresh),
    );
    assert.equal(await evalIn<number>(`window.__RESTART_ALIVE`, fresh), 2, "the reloaded page did not fetch");
    assert.equal(frameDocLoads, loadsBefore + 1);
    assert.deepEqual(pageErrors, []);
  });

  test("a view that fails to build shows the error card, whether the page fetches or loads documents", async () => {
    assert.ok(ledger);
    const l = ledger;
    const freshen = l.freshen;
    const failed = `[...document.querySelectorAll(".bad")].some((b) => b.textContent.includes("Failed to read usage from magpie")) && document.body.textContent.includes("connect ECONNREFUSED 127.0.0.1:3425")`;
    try {
      for (const navigation of [false, true]) {
        harness.blockCrossOriginFetch = navigation;
        clearErrors();
        await goto(`http://127.0.0.1:${proxyPort}/host?view=usage`);
        const sid = await waitFor(() => frameWhere(tabOn("Usage")), 8000);
        await evalIn(`window.__BEFORE_FAILURE = 1`, sid);
        l.freshen = async () => {
          throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:3425"), { code: "ECONNREFUSED" });
        };
        await clickTab("Analysis", sid);
        const shown = await waitFor(() => frameWhere(`${tabOn("Analysis")} && ${failed}`), 8000);
        assert.equal(
          await evalIn<boolean>(`window.__BEFORE_FAILURE === 1`, shown),
          !navigation,
          navigation ? "the page loaded a new document" : "the page fetched",
        );
        l.freshen = freshen;
        assert.deepEqual(pageErrors, []);
      }
    } finally {
      l.freshen = freshen;
      harness.blockCrossOriginFetch = false;
    }
  });

  test("remote sandbox fallback (cookie blocked): falls back to document navigation, and tab switches render without a blank screen", async () => {
    harness.blockCrossOriginFetch = true;
    harness.blockedFetchCount = 0;
    harness.frameDocLoads = 0;
    clearErrors();
    await goto(`http://127.0.0.1:${proxyPort}/host?view=usage`);

    const getActiveFrame = async (expectedTab: string, requireFresh = false): Promise<string | null> => {
      for (const sid of childSessions.keys()) {
        try {
          const info = await evalIn<{ txt: string; ready: string; stale: boolean }>(
            `({
              txt: document.querySelector(".ptabs button.on")?.textContent || "",
              ready: document.readyState,
              stale: window.__BEFORE_FALLBACK === 1,
            })`,
            sid,
          );
          if (info.ready === "complete" && info.txt.includes(expectedTab) && (!requireFresh || !info.stale)) {
            return sid;
          }
        } catch {
          /* ignore */
        }
      }
      return null;
    };

    const frameSid1 = await waitFor(() => getActiveFrame("Usage"), 8000);
    await evalIn(`window.__BEFORE_FALLBACK = 1`, frameSid1);
    await evalIn(
      `(() => {
        const btn = [...document.querySelectorAll(".ptabs button")].find((b) => b.textContent.includes("Analysis"));
        btn?.click();
      })()`,
      frameSid1,
    );
    const frameSid2 = await waitFor(() => getActiveFrame("Analysis", true), 8000);
    const after = await evalIn<{ bg: string; stageH: number; search: string }>(
      `({
        bg: getComputedStyle(document.documentElement).backgroundColor,
        stageH: document.querySelector(".view-stage")?.offsetHeight || 0,
        search: window.location.search,
      })`,
      frameSid2,
    );
    assert.equal(after.bg, "rgb(22, 22, 25)");
    assert.ok(after.stageH > 120);
    assert.doesNotMatch(after.search, /nf=/);
    // Each page load asks once whether fetch works (the startup ping); clicks never fetch.
    await waitFor(async () => blockedFetchCount === frameDocLoads);
    assert.equal(blockedFetchCount, frameDocLoads);

    // The next tab switch is a page load too, with one more ping and no other fetch.
    await evalIn(`window.__BEFORE_FALLBACK = 1`, frameSid2);
    await evalIn(
      `(() => {
        const btn = [...document.querySelectorAll(".ptabs button")].find((b) => b.textContent.includes("Usage"));
        btn?.click();
      })()`,
      frameSid2,
    );
    const frameSid3 = await waitFor(() => getActiveFrame("Usage", true), 8000);
    await evalIn(`window.__ROW_EXPAND_ALIVE = 1`, frameSid3);
    const caretW = await evalIn<number>(
      `document.querySelector(".caret svg")?.getBoundingClientRect().width || 0`,
      frameSid3,
    );
    assert.ok(caretW >= 10 && caretW <= 12, `expected compact expand caret SVG 10-12px, got ${caretW}`);

    // Expanding a key row in navigation mode stays local: no reload, no fetch.
    await evalIn(`document.querySelector(".caret")?.closest("tr")?.click()`, frameSid3);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("tr.sub .sub-panel"))`, frameSid3));
    const subCheck = await evalIn<{ alive: boolean; barDisplay: string }>(
      `({
        alive: window.__ROW_EXPAND_ALIVE === 1,
        barDisplay: getComputedStyle(document.querySelector("tr.sub .sub-panel .acct-stats")).display,
      })`,
      frameSid3,
    );
    assert.equal(subCheck.alive, true, "expanding a key row must not trigger page reload");
    assert.equal(subCheck.barDisplay, "flex", "expanded key detail bar must use inline flex layout");

    await waitFor(async () => blockedFetchCount === frameDocLoads);

    // A question from the dock is a page load: the turn is started by navigation and its reply
    // arrives in the page the redirect loads.
    await evalIn(`window.__BEFORE_FALLBACK = 1`, frameSid3);
    await evalIn(`document.querySelector(".coai-fab")?.click()`, frameSid3);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".coai-suggest"))`, frameSid3));
    await evalIn(`document.querySelector(".coai-suggest")?.click()`, frameSid3);
    const frameSid4 = await waitFor(
      () =>
        frameWhere(
          `window.__BEFORE_FALLBACK === undefined && document.querySelector(".coai-body")?.textContent?.includes("test passed")`,
        ),
      8000,
    );
    assert.match(await evalIn<string>(`location.search`, frameSid4), /coai=1/);
    assert.doesNotMatch(await evalIn<string>(`location.search`, frameSid4), /run=|ask=|token=/);
    await waitFor(async () => blockedFetchCount === frameDocLoads);
    assert.equal(blockedFetchCount, frameDocLoads, "at most one blocked fetch per page load");
    assert.deepEqual(pageErrors, []);
  });

  test("Copy CSV copies the view's full table, every record and pivot row for the filters, by fetch or by a page load in navigation mode", async () => {
    assert.ok(ledger);
    await setViewport(1280, 800, false);
    harness.blockCrossOriginFetch = false;
    clearErrors();
    // 60 records of one agent over 45 models: more than a page of records and than the pivot's top 40 rows.
    const now = Date.now();
    const extra: RawRequestRow[] = Array.from({ length: 60 }, (_, i) => ({
      ...makeMockRows()[0],
      t: new Date(now - (5 + i) * 60_000).toISOString(),
      route_id: 9400 + i,
      agent: "export-bot",
      agentName: "Export Bot",
      model: `m-export-${String(i % 45).padStart(2, "0")}`,
      session: `sess-export-${i}`,
    }));
    ledger.merge(extra);
    const records = "view=requests&mode=records&period=7d&agent=export-bot&lang=en&theme=dark";
    try {
      const copy = async (q: string) => {
        await goto(`http://127.0.0.1:${pluginPort}/?${q}&tk=${encodeURIComponent(DARK_TK)}`);
        await waitFor(() =>
          evalIn<boolean>(
            `Boolean(document.querySelector(".view-stage tbody tr") && document.querySelector("[data-export]"))`,
          ),
        );
        const shown = await evalIn<number>(`document.querySelectorAll(".view-stage tbody tr").length`);
        await evalIn(`(() => {
          window.__copied = null;
          document.execCommand = (cmd) => {
            if (cmd === "copy") window.__copied = [...document.querySelectorAll("textarea")].at(-1).value;
            return true;
          };
          document.querySelector("[data-export]").click();
        })()`);
        await waitFor(() => evalIn<boolean>(`window.__copied !== null`));
        return { shown, lines: (await evalIn<string>(`window.__copied`)).split("\n") };
      };
      const log = await copy(records);
      assert.ok(log.shown <= 50, `the request log shows ${log.shown} rows`);
      assert.equal(log.lines.length, 61);
      assert.match(log.lines[0], /^Time,Status,Gateway key,Model,/);
      assert.match(log.lines[1], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2},200,team-alpha,m-export-/);

      const pivot = await copy("view=analysis&period=7d&agent=export-bot&rows=model&cols=none&lang=en&theme=dark");
      assert.ok(pivot.shown <= 42, `the pivot shows ${pivot.shown} rows`);
      assert.equal(pivot.lines.length, 46);
      assert.ok(!pivot.lines.some((l) => l.startsWith("Other,")));
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);

      // Navigation mode: the export is a page load whose document carries the table, shown to copy by hand.
      harness.blockCrossOriginFetch = true;
      await goto(`http://127.0.0.1:${proxyPort}/host?view=usage`);
      const usage = await waitFor(() => frameWhere(tabOn("Usage")), 8000);
      await evalIn(`window.__BEFORE_EXPORT = 1; location.search = ${JSON.stringify(`?${records}`)}`, usage);
      const log2 = await waitFor(
        () =>
          frameWhere(
            `window.__BEFORE_EXPORT === undefined && location.search.includes("agent=export-bot") && document.querySelector("[data-export]")`,
          ),
        8000,
      );
      await evalIn(`window.__BEFORE_EXPORT = 1; document.querySelector("[data-export]").click()`, log2);
      const shownCopy = await waitFor(
        () => frameWhere(`window.__BEFORE_EXPORT === undefined && document.querySelector(".pop textarea.export")`),
        8000,
      );
      const nav = await evalIn<{ lines: number; first: string; search: string; selected: boolean }>(
        `(() => {
          const box = document.querySelector(".pop textarea.export");
          return {
            lines: box.value.split("\\n").length,
            first: box.value.split("\\n")[0],
            search: location.search,
            selected: box.selectionStart === 0 && box.selectionEnd === box.value.length,
          };
        })()`,
        shownCopy,
      );
      assert.equal(nav.lines, 61);
      assert.match(nav.first, /^Time,Status,Gateway key,Model,/);
      assert.ok(nav.selected, "the table is not selected for copying");
      assert.doesNotMatch(nav.search, /export=/);
      assert.deepEqual(pageErrors, []);
    } finally {
      harness.blockCrossOriginFetch = false;
      ledger.drop(now - 70 * 60_000, now, routeIn(9400, 9460));
    }
  });

  test("desktop window frame (ext=1): the sandboxed page loads its bundle from the service by a content name and fetches its views", async () => {
    harness.blockCrossOriginFetch = false;
    clearErrors();
    await goto(`http://127.0.0.1:${proxyPort}/desktop?view=usage`);
    const sid = await waitFor(() => frameWhere(tabOn("Usage")), 8000);
    const page = await evalIn<{ origin: string; src: string; ran: string; inline: number }>(
      `({
        origin: window.origin,
        src: document.querySelector("script[src]")?.getAttribute("src") || "",
        ran: document.querySelector("script[src]")?.dataset.ran || "",
        inline: Math.max(...[...document.scripts].filter((x) => !x.src && !x.type).map((x) => x.text.length), 0),
      })`,
      sid,
    );
    assert.equal(page.origin, "null");
    assert.match(page.src, /^ui\.[0-9a-f]{16}\.js$/);
    assert.equal(page.ran, "1");
    assert.ok(page.inline < 1000, `a script of ${page.inline} characters is inline`);

    await evalIn(`window.__DESKTOP_ALIVE = 1`, sid);
    await clickTab("Analysis", sid);
    await waitFor(() => evalIn<boolean>(`Boolean(${tabOn("Analysis")})`, sid));
    assert.equal(await evalIn<number>(`window.__DESKTOP_ALIVE`, sid), 1, "the tab switch loaded the page again");
    assert.match(await evalIn<string>(`location.search`, sid), /(^|&|\?)ext=1(&|$)/);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  // Observe before clicking so a short-lived success or error cannot disappear between CDP polls. The host
  // receives the PNG only after Chrome has loaded the SVG and encoded the canvas, then has 10 s to reply.
  const exportChart = async (sid: string, chart: string, label: string) => {
    const note = await evalIn<{ text: string; bad: boolean } | null>(
      `new Promise((resolve) => {
        const tools = document.querySelector("${chart} .chart-tools");
        const status = tools.querySelector(".chart-tools-note");
        const observer = new MutationObserver(() => {
          if (!status.textContent) return;
          clearTimeout(timer);
          observer.disconnect();
          resolve({ text: status.textContent, bad: status.classList.contains("bad") });
        });
        const timer = setTimeout(() => {
          observer.disconnect();
          resolve(null);
        }, 20000);
        observer.observe(status, { childList: true, characterData: true, subtree: true });
        tools.querySelector('button[aria-label="${label}"]').click();
      })`,
      sid,
    );
    if (!note) {
      const asked = await evalIn<unknown>(`window.__asked || []`);
      assert.fail(`${chart} ${label}: no result after 20 s, desktop requests: ${JSON.stringify(asked)}`);
    }
    assert.equal(note.bad, false, note.text);
    return note.text;
  };

  test("a chart is copied and saved as a PNG through magpie's desktop window, which names no origin: the chart as drawn, at twice its size, on the card's background, with its title and legend", async () => {
    assert.ok(cdp);
    harness.blockCrossOriginFetch = false;
    clearErrors();
    await setViewport(1280, 900, false);
    await goto(`http://127.0.0.1:${proxyPort}/desktop?bridge=1&view=anomalies`);
    const sid = await waitFor(() => frameWhere(`Boolean(document.querySelector("#fail-trend svg"))`), 8000);
    const chart = await evalIn<{ w: number; h: number; bg: number[]; tools: number; hidden: boolean }>(
      `(() => {
        const box = document.querySelector("#fail-trend");
        const r = box.querySelector(":scope > svg").getBoundingClientRect();
        const bg = getComputedStyle(box.closest(".subscription-card")).backgroundColor.match(/\\d+/g).map(Number);
        return { w: Math.round(r.width), h: Math.round(r.height), bg, tools: box.querySelectorAll(".chart-tools button").length,
          hidden: getComputedStyle(box.querySelector(".chart-tools")).opacity === "0" };
      })()`,
      sid,
    );
    assert.deepEqual([chart.tools, chart.hidden], [2, true], "two buttons, out of sight until the chart is pointed at");

    for (const [i, label] of ["Copy as an image", "Save as an image"].entries()) {
      const note = await exportChart(sid, "#fail-trend", label);
      if (i === 0) assert.equal(note, "Copied as an image");
      else assert.match(note, /^Saved to \/Users\/someone\/Downloads\//);
      assert.equal((await evalIn<unknown[]>(`window.__images`)).length, i + 1);
    }
    const images =
      await evalIn<{ method: string; type: string; w: number; h: number; name: string; corner: number[] }[]>(
        `window.__images`,
      );
    const title = "Failure trend · ";
    for (const [i, method] of ["image.copy", "image.save"].entries()) {
      const img = images[i];
      assert.equal(img.method, method);
      assert.equal(img.type, "image/png");
      assert.equal(img.w, (chart.w + 32) * 2, "the chart's width and a 16px margin each side, at twice the scale");
      assert.ok(img.h >= (chart.h + 32 + 26) * 2, `room for the title and legend: ${img.h}`);
      assert.deepEqual(img.corner.slice(0, 3), chart.bg.slice(0, 3), "the card's background");
    }
    assert.ok(images[1].name.startsWith(title), images[1].name);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("settings in magpie's window open the plugin's sheet there, and say so when magpie does not open it; outside magpie there is no such link", async () => {
    harness.blockCrossOriginFetch = false;
    clearErrors();
    await setViewport(1280, 900, false);
    const openSettings = async (sid?: string) => {
      await evalIn(`document.querySelector("[data-open-settings]").click()`, sid);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".cfg-modal"))`, sid));
    };
    await goto(`http://127.0.0.1:${proxyPort}/desktop?bridge=1&view=usage`);
    const sid = await waitFor(() => frameWhere(`Boolean(document.querySelector("[data-open-settings]"))`), 8000);
    await openSettings(sid);
    const said = () => evalIn<string>(`document.querySelector(".cfg-link").parentElement.textContent`, sid);

    await evalIn(`document.querySelector(".cfg-link").click()`, sid);
    await waitFor(() => evalIn<boolean>(`(window.__opened || []).length === 1`));
    assert.deepEqual(await evalIn<string[]>(`window.__opened`), ["magpie-insights"]);
    assert.doesNotMatch(await said(), /didn't open it/);

    await evalIn(`window.__refuseOpen = true`);
    await evalIn(`document.querySelector(".cfg-link").click()`, sid);
    await waitFor(async () => /didn't open it/.test(await said()));

    await goto(`http://127.0.0.1:${pluginPort}/?view=usage&lang=en`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("[data-open-settings]"))`));
    await openSettings();
    assert.equal(await evalIn<boolean>(`Boolean(document.querySelector(".cfg-link"))`), false);
    assert.deepEqual(pageErrors, []);
  });

  test("a trend whose keys spill into Other is copied as an image too, though Other's id holds a character XML cannot", async () => {
    assert.ok(ledger && cdp);
    harness.blockCrossOriginFetch = false;
    clearErrors();
    await setViewport(1280, 900, false);
    const now = Date.now();
    // 12 keys, more than the trend draws on their own, so the rest is drawn as one Other series.
    ledger.merge(
      Array.from({ length: 24 }, (_, i) => ({
        ...makeMockRows()[0],
        t: new Date(now - (5 + i) * 60_000).toISOString(),
        route_id: 77000 + i,
        callerKeyId: `k-oth-${i % 12}`,
        callerKeyName: `e2e-other-${i % 12}`,
        cost: 20 - (i % 12),
      })),
    );
    try {
      await goto(`http://127.0.0.1:${proxyPort}/desktop?bridge=1&view=usage&period=24h`);
      const sid = await waitFor(
        () =>
          frameWhere(
            `[...document.querySelectorAll("#trend svg [data-series]")].some((x) => x.dataset.series.startsWith("\\u0000"))`,
          ),
        8000,
      );
      assert.equal(await exportChart(sid, "#trend", "Copy as an image"), "Copied as an image");
      const images = await evalIn<{ method: string; type: string }[]>(`window.__images`);
      assert.deepEqual(
        images.map((x) => [x.method, x.type]),
        [["image.copy", "image/png"]],
      );
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      ledger.drop(now - 3600_000, now + 60_000, routeIn(77000, 77100));
    }
  });

  test("cookie proxy and a page with ext=1: the turned-away script loads the page once more with the bundle inline", async () => {
    harness.blockCrossOriginFetch = true;
    harness.blockedFetchCount = 0;
    blockedRequests.length = 0;
    harness.frameDocLoads = 0;
    clearErrors();
    const start = Date.now();
    const seen = () =>
      `turned away:\n${blockedRequests.map((r) => `  +${r.at - start}ms ${r.dest} ${r.url}`).join("\n")}\npage documents: ${frameDocLoads}`;
    const kind = (r: { dest: string; url: string }) => {
      if (/\/ui\.[0-9a-f]{16}\.js$/.test(r.url)) return `${r.dest} bundle`;
      if (/[?&]format=ping(&|$)/.test(r.url)) return `${r.dest} ping`;
      return r.url;
    };
    await goto(`http://127.0.0.1:${proxyPort}/host?ext=1&view=usage`);
    const sid = await waitFor(() => frameWhere(`${tabOn("Usage")} && !document.querySelector("script[src]")`), 8000);
    assert.doesNotMatch(await evalIn<string>(`location.search`, sid), /ext=/);
    // The script request, then the inline page's startup ping. Chrome may ask for the turned-away script twice from
    // the one page that names it, so a bundle request counts once; the inline page pings once.
    await waitFor(async () => blockedRequests.some((r) => kind(r) === "empty ping")).catch((e: Error) => {
      throw new Error(`${e.message}\n${seen()}`);
    });
    const kinds = blockedRequests.map(kind);
    assert.deepEqual([...new Set(kinds)], ["script bundle", "empty ping"], seen());
    assert.equal(kinds.filter((k) => k === "empty ping").length, 1, seen());
    assert.equal(frameDocLoads, 2, `expected the page with ext=1 and one inline page\n${seen()}`);
    assert.deepEqual(pageErrors, []);
  });
}
