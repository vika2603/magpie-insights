import assert from "node:assert/strict";
import { test } from "node:test";
import { ZH } from "../../src/shared/i18n-zh.ts";
import { ROUTE_BASE } from "./accounts-fixture.ts";
import { DARK_TK, LIGHT_TK, LOW_CONTRAST_TEXT, RENDER_COUNTER } from "./fixtures.ts";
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
  waitFor,
} from "./harness.ts";
import { darkTheme, expanded, say, shot, withAccounts } from "./helpers.ts";

export function registerAccountsTests(): void {
  test("accounts beside magpie's sidebar: arrows are icons, the account and key lists fit, filters beyond two join More at 820px, and small text passes", async () => {
    assert.ok(magpieStub);
    clearErrors();
    const pageUrl = (q: string, theme = "light") =>
      `http://127.0.0.1:${pluginPort}/?${q}&period=24h&lang=en&theme=${theme}&tk=${encodeURIComponent(theme === "light" ? LIGHT_TK : DARK_TK)}`;
    const overflowing = `[...document.querySelectorAll(".view-stage .scroll")]
      .filter((s) => s.offsetWidth && s.scrollWidth > s.clientWidth + 1)
      .map((s) => s.firstElementChild.className + ": " + s.scrollWidth + " > " + s.clientWidth)`;
    const textArrows = `[...document.querySelectorAll(".view-bar button, .view-stage button, .view-stage th")].map((e) => e.textContent).filter((x) => /[←→↓↑↗›]/.test(x))`;
    const ready = () =>
      waitFor(() =>
        evalIn<boolean>(
          `Boolean(document.querySelector(".view-bar .filter-btn") && document.querySelector(".view-stage .subscription-card"))`,
        ),
      );

    await setViewport(1000, 800, false);
    await goto(pageUrl("view=accounts&provider=anthropic"));
    await ready();
    assert.deepEqual(await evalIn<string[]>(textArrows), []);
    assert.deepEqual(await evalIn<string[]>(LOW_CONTRAST_TEXT), []);

    magpieStub.hasAdmin = true;
    try {
      // Views are cached by their query, so each query below is one no earlier build has seen.
      const listsFit = `[...document.querySelectorAll(".view-stage .acct-list")]
        .filter((l) => l.scrollWidth > l.clientWidth + 1)
        .map((l) => l.scrollWidth + " > " + l.clientWidth)`;
      await goto(pageUrl("view=accounts"));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .acct-row[data-row^='k:']"))`));
      assert.deepEqual(await evalIn<string[]>(overflowing), []);
      assert.deepEqual(await evalIn<string[]>(listsFit), []);

      await setViewport(820, 800, false);
      await goto(pageUrl("view=accounts"));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .acct-row[data-row^='k:']"))`));
      assert.deepEqual(await evalIn<string[]>(listsFit), []);
      const bar = await evalIn<{ rows: number; buttons: string[] }>(`(() => {
        const tops = [];
        for (const e of document.querySelector(".view-bar").children) {
          const y = e.getBoundingClientRect().top;
          if (e.offsetWidth && !tops.some((t) => Math.abs(t - y) < 8)) tops.push(y);
        }
        return { rows: tops.length, buttons: [...document.querySelectorAll(".view-bar .filter-btn")].map((b) => b.textContent) };
      })()`);
      assert.equal(bar.rows, 1, `filter bar on ${bar.rows} rows`);
      assert.ok(!bar.buttons.includes("Upstream account"), bar.buttons.join(" | "));
      assert.deepEqual(await evalIn<string[]>(overflowing), []);
      await evalIn(
        `[...document.querySelectorAll(".view-bar .filter-btn")].find((b) => b.textContent === "More").click()`,
      );
      await waitFor(() => evalIn<boolean>(`document.activeElement?.closest(".pop") != null`));
      assert.equal(await evalIn<string>(`document.querySelector(".pop li")?.textContent`), "Upstream account");
      await evalIn(
        `document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))`,
      );
      await waitFor(() => evalIn<boolean>(`document.activeElement?.closest(".filter-pop") != null`));
      await evalIn(
        `document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`,
      );

      await setViewport(1000, 800, false);
      for (const theme of ["light", "dark"]) {
        for (const q of ["view=accounts&callerKey=k1", "view=analysis&rows=model&cols=callerKey"]) {
          await goto(pageUrl(q, theme));
          await ready();
          assert.deepEqual(await evalIn<string[]>(LOW_CONTRAST_TEXT), [], `${theme} ${q}`);
        }
      }
    } finally {
      magpieStub.hasAdmin = false;
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  /** A real mouse click at the middle of the row's first later cell that holds no button or link. */
  const clickRowBlank = async (rowSel: string, sid = pageSession): Promise<void> => {
    assert.ok(cdp);
    const at = await evalIn<{ x: number; y: number } | null>(
      `(() => {
        const row = document.querySelector(${JSON.stringify(rowSel)});
        if (!row) return null;
        row.scrollIntoView({ block: "center" });
        const cell = [...row.cells].slice(1).find((c) => c.offsetWidth > 0 && !c.querySelector("button, a, [role=button]"));
        const r = cell.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`,
      sid,
    );
    assert.ok(at, `no row ${rowSel}`);
    for (const type of ["mousePressed", "mouseReleased"]) {
      await cdp.send("Input.dispatchMouseEvent", { type, x: at.x, y: at.y, button: "left", clickCount: 1 }, sid);
    }
  };

  test("a row that leads somewhere is clicked anywhere: accounts' key and account rows open in place, analysis rows and pivot names pick, and a button inside keeps its own click", async () => {
    clearErrors();
    await setViewport(1280, 900, false);
    const pageUrl = (q: string) => `http://127.0.0.1:${pluginPort}/?${q}&period=24h&lang=en&theme=light`;
    const search = () => evalIn<string>(`location.search`);
    const shown = (sel: string) =>
      waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(${JSON.stringify(sel)}))`));

    // A gateway key's and an account's row open their panels in place, wherever they are clicked; the panel's
    // buttons keep their own clicks. Views are cached by their query, so the admin key's lists come under a query not
    // used before.
    assert.ok(magpieStub);
    magpieStub.hasAdmin = true;
    try {
      const clickRow = async (sel: string) => {
        const at = await evalIn<{ x: number; y: number }>(`(() => {
          const el = document.querySelector(${JSON.stringify(sel)});
          el.scrollIntoView({ block: "center" });
          const r = el.getBoundingClientRect();
          return { x: r.right - 4, y: r.top + r.height / 2 };
        })()`);
        assert.ok(cdp);
        for (const type of ["mousePressed", "mouseReleased"]) {
          await cdp.send("Input.dispatchMouseEvent", { type, ...at, button: "left", clickCount: 1 }, pageSession);
        }
      };
      await goto(pageUrl("view=accounts&agent=claude"));
      for (const row of [".view-stage .acct-row[data-row^='k:']", ".view-stage .acct-row[data-row^='a:']"]) {
        await shown(row);
        await clickRow(row);
        await waitFor(() => evalIn<boolean>(`document.querySelector(${JSON.stringify(row)}).ariaExpanded === "true"`));
        assert.match(await search(), /view=accounts&.*row=/);
      }
      assert.equal(await evalIn<number>(`document.querySelectorAll(".view-stage [aria-expanded=true]").length`), 1);

      // Copy name in a key's panel copies and stays.
      await clickRow(".view-stage .acct-row[data-row^='k:']");
      await shown(".acct-panel .acct-links button:nth-child(2)");
      await evalIn(`document.querySelector(".acct-panel .acct-links button:nth-child(2)").click()`);
      await new Promise((r) => setTimeout(r, 400));
      assert.match(await search(), /view=accounts/);
      assert.equal(await evalIn<string>(`document.querySelector("#toast")?.textContent || ""`), "Copied Key name");
    } finally {
      magpieStub.hasAdmin = false;
    }

    // Analysis: a row of the table without a split picks itself, and so does the name cell of a pivot row.
    await goto(pageUrl("view=analysis&cols=none"));
    await shown(".view-stage .aa-table tbody tr[tabindex]");
    await clickRowBlank(".view-stage .aa-table tbody tr[tabindex]");
    await waitFor(async () => /cell=/.test(await search()));
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .aa-table tbody tr.picked"))`));

    await goto(pageUrl("view=analysis&cols=provider"));
    await shown(".view-stage .aa-table tbody td[role=button]:first-child");
    const at = await evalIn<{ x: number; y: number }>(
      `(() => {
        const td = document.querySelector(".view-stage .aa-table tbody td[role=button]:first-child");
        td.scrollIntoView({ block: "center" });
        const r = td.getBoundingClientRect();
        return { x: r.right - 3, y: r.bottom - 3 };
      })()`,
    );
    assert.ok(cdp);
    for (const type of ["mousePressed", "mouseReleased"]) {
      await cdp.send(
        "Input.dispatchMouseEvent",
        { type, x: at.x, y: at.y, button: "left", clickCount: 1 },
        pageSession,
      );
    }
    await waitFor(async () => /cell=/.test(await search()));
    assert.deepEqual(pageErrors, []);
  });

  const accountsUrl = (q: string) =>
    `http://127.0.0.1:${pluginPort}/?view=accounts&${q}&lang=en&theme=light&tk=${encodeURIComponent(LIGHT_TK)}`;
  /** Every list row: its key, its top on screen and its height. */
  const listRows = () =>
    evalIn<{ y: number; keys: string[]; tops: number[]; heights: number[] }>(`(() => {
      const rows = [...document.querySelectorAll(".view-stage .acct-row[data-row]")];
      return {
        y: scrollY,
        keys: rows.map((r) => r.dataset.row),
        tops: rows.map((r) => r.getBoundingClientRect().top),
        heights: rows.map((r) => r.getBoundingClientRect().height),
      };
    })()`);
  /** A real click on a row, right of its name; a row off screen is scrolled into view first. */
  const clickListRow = async (key: string): Promise<void> => {
    assert.ok(cdp);
    const at = await evalIn<{ x: number; y: number }>(`(() => {
      const row = document.querySelector('[data-row="' + CSS.escape(${JSON.stringify(key)}) + '"]');
      if (row.getBoundingClientRect().bottom > innerHeight) row.scrollIntoView({ block: "center" });
      const r = row.getBoundingClientRect();
      return { x: r.right - 6, y: r.top + r.height / 2 };
    })()`);
    for (const type of ["mousePressed", "mouseReleased"]) {
      await cdp.send("Input.dispatchMouseEvent", { type, ...at, button: "left", clickCount: 1 }, pageSession);
    }
  };

  test("accounts: over the figures, each provider's verdict says whether one account fewer would do and what that rests on, beside what was used and what lapsed; other filters leave it out", async () => {
    clearErrors();
    const DAY = 86400_000;
    await withAccounts(async (fx) => {
      const now = Date.now();
      const iso = (ms: number) => new Date(ms).toISOString();
      const reset = now + 5 * DAY;
      const start = reset - 7 * DAY;
      const users = ["main@example.com", "backup@example.com"];
      fx.quotas = fx.quotas.filter((q) => q.provider === "claude" && users.includes(q.user || ""));
      fx.accounts = fx.accounts.filter((x) => x.provider === "claude" && users.includes(x.user || ""));
      // Both used a third of the last two weeks, so either could have held the other's load.
      fx.history = users.map((user) => ({
        provider: "claude",
        user,
        lines: [
          {
            name: "7 days",
            points: [
              ...[2, 1].flatMap((k) => {
                const from = start - k * 7 * DAY;
                const at = (ms: number, left: number) => ({
                  at: iso(ms),
                  left,
                  start: iso(from),
                  resetsAt: iso(from + 7 * DAY),
                });
                return [at(from + DAY, 90), at(from + 6 * DAY, 66)];
              }),
              { at: iso(now - 3600_000), left: 95, start: iso(start), resetsAt: iso(reset) },
            ],
          },
        ],
      }));
      const pools = () =>
        evalIn<{ who: string; says: string; why: string; sums: string[] }[]>(
          `[...document.querySelectorAll(".acct-pool")].map((x) => ({
            who: x.querySelector(".pool-who").innerText.replace(/\\s+/g, " "),
            says: x.querySelector(".pool-says").innerText.trim(),
            why: x.querySelector(".pool-why").innerText,
            sums: [...x.querySelectorAll(".pool-sums span")].map((s) => s.innerText),
          }))`,
        );
      const url = (o: string) => `http://127.0.0.1:${pluginPort}/?view=accounts&period=7d&lang=en&theme=light${o}`;
      await setViewport(1280, 800, false);
      await goto(url(""));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".acct-pool"))`));
      const [claude, ...rest] = await pools();
      assert.deepEqual([claude.who, claude.says, rest.length], ["Claude 2 accounts", "One account fewer would do", 0]);
      assert.match(claude.why, /^Least used account: ≈ \$[\d.,]+ a day\. The others leave ≈ \$[\d.,]+ a day unused\.$/);
      assert.match(claude.sums[1], /^≈ \$[\d.,]+ a day lapsed unused \(\d+%\)$/);
      assert.ok(await evalIn<boolean>(`Boolean(document.querySelector(".pool-note"))`));
      await shot("accounts-pools-1280-light");
      await setViewport(390, 844, true);
      await goto(url("&theme=dark"));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".acct-pool"))`));
      assert.ok((await evalIn<number>(`document.documentElement.scrollWidth - innerWidth`)) <= 1);
      await shot("accounts-pools-390-dark");
      await setViewport(1280, 800, false);
      await goto(url("&callerKey=kf-cc"));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".acct-tiles"))`));
      assert.deepEqual(await pools(), []);
    });
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("accounts: a row shows at most six items and the first screen every account that needs attention; a panel opens under its row, moving only the rows below it, one at a time", async () => {
    clearErrors();
    await setViewport(1316, 820, false);
    await withAccounts(async () => {
      await goto(accountsUrl("period=today"));
      await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".acct-row[data-row^='a:']").length === 12`));
      const items = await evalIn<{ accounts: number[]; keys: number[] }>(`(() => {
        const count = (sel) => [...document.querySelectorAll(sel)].map((r) => r.querySelectorAll(":scope > [data-slot]").length);
        return { accounts: count(".acct-row[data-row^='a:']"), keys: count(".acct-row[data-row^='k:']") };
      })()`);
      assert.ok(Math.max(...items.accounts) <= 6, `account row items ${items.accounts}`);
      assert.ok(items.keys.length > 0 && Math.max(...items.keys) <= 5, `key row items ${items.keys}`);
      // A title only where the text is cut short; an account with a balance alone shows it in its row.
      assert.deepEqual(
        await evalIn<string[]>(
          `[...document.querySelectorAll(".acct-list [title]")].filter((el) => el.scrollWidth <= el.clientWidth).map((el) => el.title)`,
        ),
        [],
      );
      assert.match(
        await evalIn<string>(`document.querySelector('[data-row="a:deepseek/ds@example.com"]').innerText`),
        /Balance\s+¥120\.50/,
      );
      // The first screen: every account that needs attention, with its windows, time and status.
      assert.deepEqual(
        await evalIn<string[]>(
          `[...document.querySelector(".acct-list .acct-group").querySelectorAll(".acct-row")].filter((r) => r.getBoundingClientRect().bottom > innerHeight).map((r) => r.dataset.row)`,
        ),
        [],
      );

      const before = await listRows();
      assert.ok(
        before.heights.every((h) => h >= 40),
        `rows ${before.heights}`,
      );
      await clickListRow(before.keys[2]);
      await waitFor(() => expanded(before.keys[2]));
      const opened = await listRows();
      const panel = await evalIn<number>(`document.querySelector(".acct-panel").getBoundingClientRect().height`);
      assert.ok(panel > 60, `panel ${panel}px`);
      assert.equal(opened.y, before.y);
      before.tops.forEach((top, i) => {
        const shift = i <= 2 ? 0 : panel;
        assert.ok(Math.abs(opened.tops[i] - top - shift) <= 1, `row ${i + 1}: ${top} → ${opened.tops[i]}`);
        assert.ok(Math.abs(opened.heights[i] - before.heights[i]) <= 0.5, `row ${i + 1} height`);
      });

      await clickListRow(before.keys[4]);
      await waitFor(() => expanded(before.keys[4]));
      assert.equal(await evalIn<number>(`document.querySelectorAll("[aria-expanded=true]").length`), 1);
      await evalIn(
        `document.querySelector('[data-row="' + CSS.escape(${JSON.stringify(before.keys[4])}) + '"]').dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`,
      );
      await waitFor(async () => !(await expanded(before.keys[4])));
      assert.equal(
        await evalIn<string>(`document.activeElement?.dataset.row || ""`),
        before.keys[4],
        "the focus goes back to the row",
      );
      const closed = await listRows();
      before.tops.forEach((top, i) => {
        assert.ok(Math.abs(closed.tops[i] + closed.y - top - before.y) <= 1, `row ${i + 1} back in place`);
      });
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    });
  });

  test("accounts: a refresh keeps the order, the open panel and the scroll position when new data ranks the rows otherwise, and the summary names the account that became urgent; a reload opens the same panel", async () => {
    clearErrors();
    await setViewport(1316, 700, false);
    await withAccounts(async (fx) => {
      assert.ok(ledger);
      const open = "a:gemini/g1@example.com";
      await goto(accountsUrl(`period=24h&row=${encodeURIComponent(open)}`));
      await waitFor(() => expanded(open));
      await evalIn(`window.scrollTo(0, 260)`);
      await new Promise((r) => setTimeout(r, 200));
      const before = await listRows();
      assert.equal(before.y, 260);
      // g2's 5-hour window now at 97% would put it among the urgent ones, and new requests change every cost.
      const g2 = fx.quotas.find((q) => q.user === "g2@example.com");
      assert.ok(g2?.windows?.[0]);
      g2.windows[0].used = 97;
      ledger.merge(
        fx.rows.slice(0, 6).map((r, i) => ({
          ...r,
          route_id: ROUTE_BASE + 900 + i,
          providerAccount: "g2@example.com",
          provider: "gemini",
          providerName: "Gemini",
          cost: 40,
        })),
      );
      await waitFor(
        () => evalIn<boolean>(`document.querySelector(".acct-summary").textContent.includes("g2@example.com")`),
        20_000,
      );
      const after = await listRows();
      assert.deepEqual(after.keys, before.keys);
      assert.equal(after.y, before.y);
      assert.ok(await expanded(open));

      // The browser restores nothing of its own, so only the page can bring the position back.
      await evalIn(`history.scrollRestoration = "manual"`);
      assert.ok(cdp);
      await cdp.send("Page.reload", {}, pageSession);
      await waitFor(() => expanded(open));
      await new Promise((r) => setTimeout(r, 300));
      assert.ok(Math.abs((await evalIn<number>("scrollY")) - before.y) <= 2, "the reload keeps the scroll position");
      assert.equal(await evalIn<string>("history.scrollRestoration"), "manual");
      assert.deepEqual(pageErrors, []);
    });
  });

  test("accounts: with no new data, a row reads its window's reset and its cooldown's end as they pass", async () => {
    clearErrors();
    await setViewport(1316, 820, false);
    await withAccounts(async (fx) => {
      assert.ok(magpieStub);
      const at = Date.now() + 6000;
      const g1 = fx.quotas.find((q) => q.user === "g1@example.com");
      assert.ok(g1?.windows?.[0]);
      g1.windows[0].resetsAt = new Date(at).toISOString();
      magpieStub.lifted = { "workbuddy@wb@example.com": new Date(at).toISOString() };
      await goto(accountsUrl("period=today"));
      const g1Text = `document.querySelector('[data-row="a:gemini/g1@example.com"]')?.textContent || ""`;
      const wbDot = `document.querySelector('[data-row="a:workbuddy/wb@example.com"] .acct-dot')?.className || ""`;
      await waitFor(async () => (await evalIn<string>(g1Text)).includes("5 hours"));
      assert.doesNotMatch(await evalIn<string>(g1Text), /awaiting reading/);
      assert.equal(await evalIn<string>(wbDot), "acct-dot warn");
      // Long before the page asks whether the data changed (every 15 s), and it has not.
      await new Promise((r) => setTimeout(r, Math.max(0, at - Date.now())));
      await waitFor(
        async () =>
          /awaiting reading/.test(await evalIn<string>(g1Text)) && (await evalIn<string>(wbDot)) === "acct-dot ok",
        1500,
      );
      assert.deepEqual(pageErrors, []);
    });
  });

  test("accounts: a run-out time that has passed reads as now in the row, the panel and the summary, in English and Chinese", async () => {
    clearErrors();
    await setViewport(1316, 820, false);
    await withAccounts(async (fx) => {
      // g1's 5-hour window rose 3 points every 5 minutes to 96% 10 minutes ago: at that pace it was full 3 minutes ago.
      const g1 = fx.quotas.find((q) => q.user === "g1@example.com");
      const five = g1?.windows?.[0];
      assert.ok(five?.resetsAt);
      five.used = 96;
      const reset = Date.parse(five.resetsAt);
      const last = Date.now() - 10 * 60_000;
      fx.history.push({
        provider: "gemini",
        user: "g1@example.com",
        lines: [
          {
            name: "5 hours",
            points: Array.from({ length: 11 }, (_, i) => ({
              at: new Date(last - (10 - i) * 5 * 60_000).toISOString(),
              left: 100 - (66 + 3 * i),
              start: new Date(reset - 5 * 3600_000).toISOString(),
              resetsAt: new Date(reset).toISOString(),
            })),
          },
        ],
      });
      const key = "a:gemini/g1@example.com";
      const texts = () =>
        evalIn<{ row: string; panel: string[]; tiles: string[] }>(`(() => ({
          row: document.querySelector('[data-row="${key}"] [data-slot="when"] > :first-child')?.lastChild.textContent || "",
          panel: [...document.querySelectorAll(".acct-wline .wl-notes .warn-text")]
            .map((el) => el.textContent)
            .filter((x) => /Runs out|用尽/.test(x)),
          tiles: [...document.querySelectorAll(".acct-tile")].map((el) => el.innerText.replace(/\\s+/g, " ")),
        }))()`);
      for (const [lang, row, panel, tile] of [
        [
          "en",
          "Runs out now",
          /^Runs out now at the pace of the last \d+m$/,
          "Runs out now Runs out first g1@example.com",
        ],
        ["zh", "即将用尽", /^按最近 \d+ 分钟的速度，即将用尽$/, "即将用尽 最先用尽 g1@example.com"],
      ] as const) {
        await goto(accountsUrl(`period=today&row=${encodeURIComponent(key)}`).replace("lang=en", `lang=${lang}`));
        await waitFor(() => expanded(key));
        const got = await texts();
        assert.equal(got.row, row, lang);
        assert.equal(got.panel.length, 1, `${lang}: ${JSON.stringify(got.panel)}`);
        assert.match(got.panel[0], panel);
        assert.ok(got.tiles.includes(tile), `${lang}: ${JSON.stringify(got.tiles)}`);
      }
      assert.deepEqual(pageErrors, []);
    });
  });

  test("accounts: the page leads with what the quota left is worth and what goes unused at the next resets, and a panel says what a percent was worth in each cycle and what did not go through magpie", async () => {
    clearErrors();
    const key = "a:gemini/g2@example.com";
    try {
      await withAccounts(async (fx) => {
        // g2's week resets in a day at 18%: 10 points rose days ago without a request of its, 8 in the last hours.
        const now = Date.now();
        const reset = now + 24 * 3600_000;
        const week = fx.quotas.find((q) => q.user === "g2@example.com")?.windows?.[1];
        assert.ok(week);
        Object.assign(week, { resetsAt: new Date(reset).toISOString(), holds: undefined });
        fx.history.push({
          provider: "gemini",
          user: "g2@example.com",
          lines: [
            {
              name: "7 days",
              points: [
                [now - 72 * 3600_000, 90],
                [now - 5 * 3600_000, 90],
                [now - 10 * 60_000, 82],
              ].map(([at, left]) => ({
                at: new Date(at).toISOString(),
                left,
                start: new Date(reset - 7 * 24 * 3600_000).toISOString(),
                resetsAt: new Date(reset).toISOString(),
              })),
            },
          ],
        });
        for (const [width, height] of [
          [1316, 820],
          [390, 844],
        ]) {
          await setViewport(width, height, width < 500);
          await goto(accountsUrl("period=today"));
          await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".acct-tile").length === 5`));
          const tiles = await evalIn<string[]>(
            `[...document.querySelectorAll(".acct-tile")].map((x) => x.innerText.replace(/\\s+/g, " "))`,
          );
          assert.match(tiles[0], /^\d+ \/ 12 Accounts ready \d+ need attention$/);
          assert.match(tiles[3], /^≈ \$[\d.,]+ Quota left ≈ \$[\d.,]+ unused at the next resets$/);
          assert.match(tiles[4], /^\$[\d.,]+ Cost .+ \d+%$/);
          // Every window that resets is drawn on one axis, its mark now in the middle of the plot.
          const plots = await evalIn<{ left: number; width: number; now: number; label: string }[]>(
            `[...document.querySelectorAll(".acct-row .course")].map((x) => {
              const r = x.getBoundingClientRect();
              const at = x.querySelector(".course-at").getBoundingClientRect();
              return { left: r.left, width: r.width, now: (at.left + at.width / 2 - r.left) / r.width, label: x.getAttribute("aria-label") };
            })`,
          );
          assert.ok(plots.length >= 8, `${plots.length} plots`);
          for (const x of plots) {
            assert.ok(
              Math.abs(x.left - plots[0].left) < 1 && Math.abs(x.width - plots[0].width) < 1,
              `${width}: ${x.label}`,
            );
            assert.ok(Math.abs(x.now - 0.5) < 0.01, `${width}: now at ${x.now}`);
          }
          assert.ok(
            plots.some((x) => /^7 days: 18% used, ≈ \d+% used by the reset$/.test(x.label)),
            JSON.stringify(plots.map((x) => x.label)),
          );
          const axis = await evalIn<number[][]>(
            `[...document.querySelectorAll(".course-axis > *")].filter((x) => x.getClientRects().length).map((x) => { const r = x.getBoundingClientRect(); return [r.left, r.right]; }).sort((a, b) => a[0] - b[0])`,
          );
          assert.ok(axis.length >= 3 && axis.every((x, i) => !i || x[0] > axis[i - 1][1]), `${width}: dates overlap`);
          assert.ok((await evalIn<number>("document.documentElement.scrollWidth - innerWidth")) <= 1, `${width}`);
          await clickListRow(key);
          await waitFor(() => expanded(key));
          const panel = await evalIn<{ rows: string[][]; text: string; over: number }>(`(() => ({
            rows: [...document.querySelectorAll(".acct-cycles tbody tr")].map((r) => [...r.cells].map((c) => c.innerText.trim())),
            text: document.querySelector(".acct-worth").innerText,
            over: document.documentElement.scrollWidth - innerWidth,
          }))()`);
          assert.equal(panel.rows.length, 1);
          const [span, used, cost, per] = panel.rows[0];
          assert.match(span, / – now$/);
          assert.equal(used, "18%");
          const dollars = (x: string) => Number(x.replace(/[$,]/g, ""));
          assert.ok(Math.abs(dollars(per) - dollars(cost) / 8) < 0.02, `${per} of ${cost} for 8 points`);
          assert.match(panel.text, /82% left, worth ≈ \$/);
          assert.match(panel.text, /≈ 56% of the use in these cycles did not go through magpie/);
          assert.ok(panel.over <= 1, `${width}px: ${panel.over}px wider`);
          await shot(`accounts-worth-${width}`);
        }
        assert.deepEqual(pageErrors, []);
      });
    } finally {
      await setViewport(1280, 800, false);
    }
  });

  test("accounts: Back from a drill-down comes back to the same scroll position, the row still open and the focus on the link used", async () => {
    clearErrors();
    await setViewport(1316, 700, false);
    await withAccounts(async () => {
      await goto(accountsUrl("period=7d"));
      await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".acct-row[data-row^='a:']").length === 12`));
      const key = await evalIn<string>(`(() => {
        window.scrollTo(0, 600);
        const bar = document.querySelector("header.bar").getBoundingClientRect().bottom;
        return [...document.querySelectorAll(".acct-row[data-row^='a:']")].find((r) => r.getBoundingClientRect().top > bar).dataset.row;
      })()`);
      await clickListRow(key);
      await waitFor(() => expanded(key));
      await evalIn(`window.scrollTo(0, 600)`);
      await new Promise((r) => setTimeout(r, 150));
      const left = await evalIn<number>("scrollY");
      assert.equal(left, 600);
      await evalIn(`document.querySelector(".acct-panel [data-focus-key=usage]").click()`);
      await waitFor(() =>
        evalIn<boolean>(`location.search.includes("view=usage") && Boolean(document.querySelector(".kpi-card"))`),
      );
      await evalIn(`document.querySelectorAll(".head-steps button")[0].click()`);
      await waitFor(() => evalIn<boolean>(`location.search.includes("view=accounts")`));
      await waitFor(() => expanded(key));
      await new Promise((r) => setTimeout(r, 300));
      assert.ok(Math.abs((await evalIn<number>("scrollY")) - left) <= 2, `scrollY ${await evalIn<number>("scrollY")}`);
      assert.equal(await evalIn<string>(`document.activeElement?.dataset.focusKey || ""`), "usage");
      assert.deepEqual(pageErrors, []);
    });
  });

  test("accounts: a panel's figures and shares open the requests they count, for that account", async () => {
    clearErrors();
    await setViewport(1316, 820, false);
    await withAccounts(async () => {
      const open = "a:claude/main@example.com";
      const search = async (sel: string) => {
        await goto(accountsUrl(`period=7d&row=${encodeURIComponent(open)}`));
        await waitFor(() => expanded(open));
        await evalIn(`document.querySelector(${JSON.stringify(sel)}).click()`);
        await waitFor(() => evalIn<boolean>(`!location.search.includes("view=accounts")`));
        return new URLSearchParams(await evalIn<string>(`location.search`));
      };
      const usage = await search('.acct-figure[data-focus-key="usage"]');
      assert.equal(usage.get("view"), "usage");
      assert.match(usage.get("account") ?? "", /main@example\.com/);
      const requests = await search('.acct-figure[data-focus-key="details"]');
      assert.deepEqual([requests.get("view"), requests.get("mode")], ["requests", "records"]);
      const model = await search(".share-bars button.share-row");
      assert.equal(model.get("view"), "usage");
      assert.ok(model.get("model") && model.get("account"), String(model));
      assert.deepEqual(pageErrors, []);
    });
  });

  test("accounts on a phone: nothing wider than the screen, rows of 48px or more, finger-sized panel buttons, and each idle key listed once", async () => {
    clearErrors();
    await setViewport(390, 844, true);
    try {
      await withAccounts(async () => {
        const open = "a:claude/main@example.com";
        await goto(accountsUrl(`period=7d&row=${encodeURIComponent(open)}`));
        await waitFor(() => expanded(open));
        const phone = await evalIn<{ over: number; rows: number[]; buttons: number[] }>(`({
          over: document.documentElement.scrollWidth - innerWidth,
          rows: [...document.querySelectorAll(".acct-row")].map((r) => Math.round(r.getBoundingClientRect().height)),
          buttons: [...document.querySelectorAll(".acct-panel .acct-figure")].map((b) => Math.round(b.getBoundingClientRect().height)),
        })`);
        assert.ok(phone.over <= 1, `${phone.over}px wider than the screen`);
        assert.ok(
          phone.rows.every((h) => h >= 48),
          `rows ${phone.rows}`,
        );
        assert.ok(phone.buttons.length >= 2 && phone.buttons.every((h) => h >= 44), `buttons ${phone.buttons}`);
        // At any scroll position, a row's second line ends clear of the AI ball, and a window that reset says so in
        // short.
        const underBall = await evalIn<string[]>(`(async () => {
          const out = new Set();
          const ball = document.querySelector(".coai-fab").getBoundingClientRect();
          const max = document.documentElement.scrollHeight - innerHeight;
          for (let y = 0; y <= max + 20; y += 20) {
            scrollTo(0, y);
            await new Promise((r) => requestAnimationFrame(r));
            for (const el of document.querySelectorAll(".acct-row > [data-slot=win], .acct-row > [data-slot=when]")) {
              const range = document.createRange();
              range.selectNodeContents(el);
              for (const r of range.getClientRects()) {
                if (r.right > ball.left && r.left < ball.right && r.bottom > ball.top && r.top < ball.bottom) out.add(el.textContent);
              }
            }
          }
          scrollTo(0, 0);
          return [...out];
        })()`);
        assert.deepEqual(underBall, []);
        // A row's names, in short, its figures and the words saying a window reset keep their whole width: a title would
        // not help on a phone. The open panel names the windows in full.
        const meters = await evalIn<{ cut: string[]; names: string[]; panel: string[] }>(`(() => {
          const shown = (sel) => [...document.querySelectorAll(sel)].filter((el) => el.getClientRects().length && el.textContent.trim());
          const over = (el) => el.scrollWidth > el.clientWidth + 0.5 || el.getBoundingClientRect().right > el.closest(".win-meter, .acct-row").getBoundingClientRect().right + 0.5;
          return {
            cut: shown(".acct-row .wm-name, .acct-row .wm-n, .acct-row .wm-fig, .acct-row > [data-slot=concurrency]").filter(over).map((el) => el.innerText),
            names: [...new Set(shown(".acct-row[data-row^='a:'] .wm-name").map((el) => el.innerText))],
            panel: [...new Set(shown(".acct-panel .wl-name").map((el) => el.innerText))],
          };
        })()`);
        assert.deepEqual(meters.cut, []);
        assert.ok(
          ["5h", "7d", "Total"].every((n) => meters.names.includes(n)),
          `row names ${meters.names}`,
        );
        assert.ok(
          ["5 hours", "7 days"].every((n) => meters.panel.includes(n)),
          `panel names ${meters.panel}`,
        );
        const mainRow = await evalIn<string>(
          `document.querySelector('[data-row="a:claude/main@example.com"]').innerText`,
        );
        assert.match(mainRow, /Has reset/);
        assert.doesNotMatch(mainRow, /awaiting/);

        const listed: string[] = [];
        for (const tab of ["With limits", "No limit", "No requests"]) {
          await evalIn(
            `[...document.querySelectorAll(".section .segs button")].find((b) => b.textContent.startsWith(${JSON.stringify(tab)})).click()`,
          );
          await waitFor(() =>
            evalIn<boolean>(
              `[...document.querySelectorAll(".section .segs button.on")].some((b) => b.textContent.startsWith(${JSON.stringify(tab)}))`,
            ),
          );
          await new Promise((r) => setTimeout(r, 100));
          listed.push(
            ...(await evalIn<string[]>(
              `[...document.querySelectorAll(".acct-row[data-row^='k:']")].map((r) => r.dataset.row)`,
            )),
          );
          assert.ok((await evalIn<number>(`document.documentElement.scrollWidth - innerWidth`)) <= 1, tab);
        }
        for (const idle of ["k:kf-idle1", "k:kf-idle2", "k:kf-idle3"]) {
          assert.equal(listed.filter((k) => k === idle).length, 1, idle);
        }
        assert.deepEqual(pageErrors, []);
      });
    } finally {
      await setViewport(1280, 800, false);
    }
  });

  test("an account's cooldown counts down each second without drawing the accounts view again, and goes when it ends", async () => {
    assert.ok(cdp && magpieStub);
    await setViewport(1280, 800, false);
    clearErrors();
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const { identifier } = (await cdp.send(
      "Page.addScriptToEvaluateOnNewDocument",
      { source: RENDER_COUNTER },
      pageSession,
    )) as { identifier: string };
    magpieStub.lifted = { "anthropic@acct-alpha@example.com": new Date(Date.now() + 9000).toISOString() };
    const badge = `([...document.querySelectorAll(".view-stage .badge")].map((b) => b.textContent).find((x) => x.startsWith("Cooling down ·")) || "")`;
    try {
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=accounts&period=7d&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
      );
      const first = await waitFor(() => evalIn<string>(badge));
      assert.match(first, /^Cooling down · 0:0\d$/);
      const from = await evalIn<number>("window.__renders.length");
      await sleep(2300);
      assert.notEqual(await evalIn<string>(badge), first);
      // Each tick draws the badge alone: a few components, not the hundreds of the view.
      const renders = await evalIn<number[]>(`window.__renders.slice(${from})`);
      assert.ok(renders.length >= 2 && Math.max(...renders) <= 4, JSON.stringify(renders));
      // The badge goes once the cooldown ends, in place.
      await waitFor(() => evalIn<boolean>(`${badge} === ""`), 10000);
      assert.ok(await evalIn<boolean>(`Boolean(document.querySelector(".view-stage .acct-row[data-row^='a:']"))`));
      assert.deepEqual(pageErrors, []);
    } finally {
      magpieStub.lifted = {};
      await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier }, pageSession);
    }
  });

  test("a key's total limit, which never resets, forecasts when it runs out without speaking of a reset", async () => {
    assert.ok(magpieStub);
    await setViewport(1280, 900, false);
    clearErrors();
    magpieStub.hasAdmin = true;
    magpieStub.totalLimit = true;
    try {
      // A key's forecasts, read in its open panel. A range no other test reads the accounts in: the service keeps a
      // view it built for a while, and the stub never says that its keys changed
      const forecastsOf = async (id: string): Promise<string[]> => {
        await goto(
          `http://127.0.0.1:${pluginPort}/?view=accounts&period=hours&hours=47&row=${encodeURIComponent(`k:${id}`)}&${darkTheme}`,
        );
        await waitFor(() =>
          evalIn<boolean>(`document.querySelectorAll(".view-stage .acct-panel .aa-forecast").length >= 2`),
        );
        return evalIn<string[]>(
          `[...document.querySelectorAll(".view-stage .acct-panel .aa-forecast")].map((f) => f.textContent)`,
        );
      };
      const beta = await forecastsOf("k2");
      assert.match(beta[0] || "", /^Runs out .+ at the pace so far$/, JSON.stringify(beta));
      assert.match(beta[1] || "", /^Tokens run out .+ at the pace so far$/, JSON.stringify(beta));
      const alpha = await forecastsOf("k1");
      assert.ok(
        alpha.every((x) => x.endsWith(", before it resets")),
        `a daily limit still runs out before its reset: ${JSON.stringify(alpha)}`,
      );
    } finally {
      magpieStub.hasAdmin = false;
      magpieStub.totalLimit = false;
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("accounts: by urgency the group header alone counts the accounts needing attention; by name the summary counts them", async () => {
    clearErrors();
    await setViewport(1316, 900, false);
    await withAccounts(async () => {
      const read = () =>
        evalIn<{ summary: string[]; heads: string[] }>(`({
          summary: [...document.querySelectorAll(".acct-summary > span")].map((el) => el.textContent),
          heads: [...document.querySelectorAll(".acct-group-head")].map((el) => el.textContent),
        })`);
      await goto(accountsUrl("period=7d"));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".acct-group-head"))`));
      const urgent = await read();
      const n = Number(/^Needs attention \((\d+)\)$/.exec(urgent.heads[0])?.[1]);
      assert.ok(n > 0, JSON.stringify(urgent.heads));
      assert.ok(!urgent.summary.some((x) => x.startsWith("Needs attention")), JSON.stringify(urgent.summary));
      await goto(accountsUrl("period=7d&asort=name"));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .acct-row[data-row]"))`));
      const byName = await read();
      assert.deepEqual(byName.heads, []);
      assert.ok(byName.summary.includes(`Needs attention ${n}`), JSON.stringify(byName.summary));
      assert.deepEqual(pageErrors, []);
    });
  });

  test("accounts: the range comes after the filters, named for the figures it sets, on one row at 1316px and whole on a phone", async () => {
    clearErrors();
    await withAccounts(async () => {
      for (const [width, phone] of [
        [1316, false],
        [390, true],
      ] as const) {
        await setViewport(width, 844, phone);
        for (const lang of ["en", "zh"]) {
          await goto(accountsUrl("period=7d").replace("lang=en", `lang=${lang}`));
          await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .acct-row[data-row]"))`));
          const range = await evalIn<{
            last: boolean;
            name: string;
            tip: string;
            right: number;
            row: boolean;
          }>(`(() => {
            const el = document.querySelector(".view-bar .range-last");
            const filter = document.querySelector(".view-bar .filter-btn").getBoundingClientRect();
            const box = el.getBoundingClientRect();
            return {
              last: el === el.parentElement.lastElementChild,
              name: el.firstElementChild.textContent,
              tip: el.title,
              right: box.right,
              row: Math.abs(box.top + box.height / 2 - filter.top - filter.height / 2) < 4,
            };
          })()`);
          assert.deepEqual(
            [range.last, range.name, range.tip, range.row],
            [
              true,
              say(lang, "Usage period"),
              say(lang, "Rows show the state now; the range sets the In range figures"),
              !phone,
            ],
          );
          assert.ok(range.right <= width, `${lang} ${width}: ${range.right}`);
        }
      }
      assert.deepEqual(pageErrors, []);
    });
  });

  test("accounts: two upstream keys of one name read apart by the ends of their fingerprints; other rows keep their names", async () => {
    clearErrors();
    await setViewport(1316, 900, false);
    await withAccounts(async (fx) => {
      assert.ok(ledger);
      ledger.merge(
        ["fp7c41aa90", "fp2b51aa90"].map((fp, i) => ({
          ...fx.rows[0],
          route_id: ROUTE_BASE + 950 + i,
          provider: "anthropic",
          providerName: "Anthropic",
          providerAccount: "",
          providerKeyId: fp,
          providerKeyName: "Team key",
        })),
      );
      await goto(accountsUrl("period=7d&asort=name"));
      const names = `Object.fromEntries([...document.querySelectorAll(".view-stage .acct-row[data-row^='a:']")]
        .map((r) => [r.dataset.row, r.querySelector(".acct-name b").textContent]))`;
      await waitFor(async () => Object.keys(await evalIn<Record<string, string>>(names)).some((k) => k.includes("fp")));
      const got = await evalIn<Record<string, string>>(names);
      const twins = Object.entries(got).filter(([k]) => k.startsWith("a:anthropic/"));
      assert.deepEqual(twins.map(([, name]) => name).sort(), ["Team key · …41aa90", "Team key · …51aa90"]);
      assert.equal(got["a:gemini/g1@example.com"], "g1@example.com");
      assert.deepEqual(pageErrors, []);
    });
  });

  test("accounts: the filter bar keeps one row at 1316px and the list's states sit beside its sort, each whole on a phone, in English and Chinese", async () => {
    clearErrors();
    await withAccounts(async () => {
      const bar = `(() => {
        const tops = [];
        for (const e of document.querySelector(".view-bar").children) {
          const y = e.getBoundingClientRect().top;
          if (e.offsetWidth && !tops.some((t) => Math.abs(t - y) < 8)) tops.push(y);
        }
        return tops.length;
      })()`;
      const states = `(() => {
        const segs = document.querySelector(".view-stage .section > .segs.acct-states");
        return segs && {
          names: [...segs.querySelectorAll("button")].map((b) => b.getAttribute("aria-label") || b.textContent),
          shown: [...segs.querySelectorAll("button")].map((b) => b.innerText),
          hidden: segs.scrollWidth > segs.clientWidth + 1,
          onRow: Math.abs(segs.getBoundingClientRect().top - segs.parentElement.querySelector(".label").getBoundingClientRect().top) < 12,
          inBar: document.querySelectorAll(".view-bar .segs").length > 1,
        };
      })()`;
      const full = ["All accounts", "Warning or error", "Cooling down", "Disabled/removed"];
      for (const lang of ["en", "zh"]) {
        await setViewport(1316, 900, false);
        await goto(
          `http://127.0.0.1:${pluginPort}/?view=accounts&period=7d&lang=${lang}&theme=light&tk=${encodeURIComponent(LIGHT_TK)}`,
        );
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .acct-row[data-row]"))`));
        assert.equal(await evalIn<number>(bar), 1, `${lang}: the filter bar's rows`);
        const wide = await evalIn<{
          names: string[];
          shown: string[];
          hidden: boolean;
          onRow: boolean;
          inBar: boolean;
        }>(states);
        assert.deepEqual(wide, {
          names: full.map((x) => say(lang, x)),
          shown: full.map((x) => say(lang, x)),
          hidden: false,
          onRow: true,
          inBar: false,
        });
        await shot(`accounts-1316-light-${lang}`);
        const before = await evalIn<number>(
          `document.querySelectorAll(".view-stage .acct-row[data-row^='a:']").length`,
        );
        await evalIn(`document.querySelectorAll(".view-stage .acct-states button")[2].click()`);
        await waitFor(() =>
          evalIn<boolean>(
            `document.querySelectorAll(".view-stage .acct-states button")[2].getAttribute("aria-pressed") === "true"`,
          ),
        );
        const after = await evalIn<number>(`document.querySelectorAll(".view-stage .acct-row[data-row^='a:']").length`);
        assert.ok(after > 0 && after < before, `cooling down: ${after} of ${before}`);

        await setViewport(390, 844, true);
        await goto(
          `http://127.0.0.1:${pluginPort}/?view=accounts&period=7d&lang=${lang}&theme=light&tk=${encodeURIComponent(LIGHT_TK)}`,
        );
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .acct-row[data-row]"))`));
        const phone = await evalIn<{ names: string[]; shown: string[]; hidden: boolean }>(states);
        assert.deepEqual([phone.names, phone.hidden], [full.map((x) => say(lang, x)), false], lang);
        await shot(`accounts-390-light-${lang}`);
        // The short names, which say less than the full ones, so that the group fits a narrow phone's row whole
        const short = ["All", "Alerts", "Cooling", "Off"].map((x) =>
          lang === "en" ? x : ZH[`${x}@@short account state`],
        );
        for (const width of [360, 320]) {
          await setViewport(width, 844, true);
          await goto(
            `http://127.0.0.1:${pluginPort}/?view=accounts&period=7d&lang=${lang}&theme=light&tk=${encodeURIComponent(LIGHT_TK)}`,
          );
          await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .acct-row[data-row]"))`));
          const narrow = await evalIn<{ shown: string[]; hidden: boolean; right: number }>(
            `({ ...${states}, right: document.querySelector(".view-stage .acct-states").getBoundingClientRect().right })`,
          );
          assert.deepEqual([narrow.hidden, narrow.right <= width], [false, true], `${lang} ${width}: ${narrow.right}`);
          assert.deepEqual(narrow.shown, short, `${lang} ${width}`);
          await shot(`accounts-${width}-light-${lang}`);
        }
        assert.deepEqual(phone.shown, short, `${lang} 390`);
        assert.ok(
          short.every((x, i) => x.length < say(lang, full[i]).length),
          `${lang}: short names ${short}`,
        );
      }
    });
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });
}
