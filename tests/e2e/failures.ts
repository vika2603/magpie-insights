import assert from "node:assert/strict";
import { test } from "node:test";
import { ZH } from "../../src/shared/i18n-zh.ts";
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
  proxyPort,
  routeIn,
  setViewport,
  waitFor,
} from "./harness.ts";
import {
  ccRow,
  clickTab,
  dropFailures,
  FAIL_ROUTES,
  failureRows,
  frameWhere,
  HELD,
  ON_HOLD,
  say,
  shot,
  tabOn,
  themes,
} from "./helpers.ts";

export function registerFailuresTests(): void {
  /** Page expression: the open cause panel's cause, or null. */
  const openCause = `(document.querySelector(".fail-cause.open")?.dataset.cause ?? null)`;

  test("failures: an account on hold behind failover is the first thing on the page, wide and on a phone, light and dark, in Chinese and English, and Usage shows no alert line for it", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    try {
      ledger.merge(failureRows(now));
      for (const [width, height, mobile] of [
        [1316, 900, false],
        [390, 844, true],
      ] as const) {
        await setViewport(width, height, mobile);
        for (const [theme, tk] of themes) {
          for (const lang of ["zh", "en"]) {
            const at = `${width} ${theme} ${lang}`;
            await goto(`http://127.0.0.1:${pluginPort}/?view=anomalies&period=7d&lang=${lang}&${tk}`);
            await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".fail-item"))`));
            const first = await evalIn<{
              text: string;
              top: number;
              bottom: number;
              bar: number;
              buttons: string[];
              wide: boolean;
            }>(`(() => {
              const item = document.querySelector(".fail-item");
              const r = item.getBoundingClientRect();
              return {
                text: item.innerText,
                top: r.top,
                bottom: r.bottom,
                bar: document.querySelector("header.bar").getBoundingClientRect().bottom,
                buttons: [...item.querySelectorAll("button")]
                  .filter((b) => { const q = b.getBoundingClientRect(); return q.top >= 0 && q.bottom <= innerHeight; })
                  .map((b) => b.textContent),
                wide: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
              };
            })()`);
            for (const want of [say(lang, "Account suspended"), HELD, say(lang, "Still happening")]) {
              assert.ok(first.text.includes(want), `${at}: ${want} in ${first.text}`);
            }
            assert.ok(first.top >= first.bar - 1 && first.bottom <= height, `${at}: ${JSON.stringify(first)}`);
            assert.deepEqual(
              first.buttons,
              [say(lang, "Switch off in Accounts ›"), say(lang, "View requests ›"), say(lang, "Mark resolved")],
              at,
            );
            assert.equal(first.wide, false, at);
          }
        }
      }

      await setViewport(1316, 900, false);
      await goto(`http://127.0.0.1:${pluginPort}/?view=usage&lang=zh&theme=light`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .kpi-card"))`));
      assert.equal(await evalIn<boolean>(`Boolean(document.querySelector(".alerts, .alert-item"))`), false);
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      dropFailures(now);
    }
  });

  test("failures: View requests opens the held account's records found by the message's first sentence, the held try first, and Switch off opens its row on Accounts", async () => {
    assert.ok(ledger);
    clearErrors();
    await setViewport(1316, 900, false);
    const now = Date.now();
    const button = (label: string) =>
      `[...document.querySelector(".fail-item").querySelectorAll("button")].find((b) => b.textContent === ${JSON.stringify(label)})`;
    try {
      ledger.merge(failureRows(now));
      await goto(`http://127.0.0.1:${pluginPort}/?view=anomalies&period=today&model=other&lang=en&theme=light`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".fail-item"))`));
      await evalIn(`${button("View requests ›")}.click()`);
      await waitFor(
        () =>
          evalIn<boolean>(
            `location.search.includes("view=requests") && document.querySelectorAll("tr.req-row").length > 0`,
          ),
        8000,
      );
      const q = new URLSearchParams(await evalIn<string>("location.search"));
      assert.deepEqual(
        ["mode", "sort", "period", "account", "q", "model"].map((k) => q.get(k)),
        ["records", "recent", "7d", `claude-code/${HELD}`, "Your account is on hold and can't use Claude Code.", null],
      );
      assert.match(await evalIn<string>(`document.querySelector("tr.req-row").textContent`), /Your account is on hold/);

      await goto(`http://127.0.0.1:${pluginPort}/?view=anomalies&period=7d&lang=en&theme=light`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".fail-item"))`));
      await evalIn(`${button("Switch off in Accounts ›")}.click()`);
      const row = `document.querySelector('[data-row="a:claude-code/${HELD}"]')`;
      await waitFor(() => evalIn<boolean>(`location.search.includes("view=accounts") && Boolean(${row})`), 8000);
      assert.equal(new URLSearchParams(await evalIn<string>("location.search")).get("row"), `a:claude-code/${HELD}`);
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      dropFailures(now);
    }
  });

  test("failures: on a quiet day the box says nothing needs the reader and nothing on the first screen is red, and a range without failures shows its figures on one line and no chart", async () => {
    clearErrors();
    for (const [width, height, mobile] of [
      [1316, 900, false],
      [390, 844, true],
    ] as const) {
      await setViewport(width, height, mobile);
      for (const [theme, tk] of themes) {
        for (const lang of ["zh", "en"]) {
          const at = `${width} ${theme} ${lang}`;
          await goto(`http://127.0.0.1:${pluginPort}/?view=anomalies&period=hours&hours=1&lang=${lang}&${tk}`);
          await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".fail-now.quiet"))`));
          const quiet = await evalIn<{
            text: string;
            red: string[];
            chart: boolean;
            health: string;
            lines: number;
          }>(`(() => {
            const probe = document.createElement("i");
            document.body.append(probe);
            const reds = new Set(["var(--red)", "var(--red-ink)", "var(--red-soft)"].map((c) => {
              probe.style.color = c;
              return getComputedStyle(probe).color;
            }));
            probe.remove();
            const red = [];
            for (const el of document.querySelectorAll(".view-stage *")) {
              const r = el.getBoundingClientRect();
              if (!r.width || !r.height || r.top >= innerHeight || r.bottom <= 0) continue;
              const s = getComputedStyle(el);
              if (s.visibility === "hidden" || s.display === "none") continue;
              for (const v of [s.color, s.backgroundColor, s.borderTopColor, s.fill, s.stroke]) {
                if (reds.has(v) && (v !== s.borderTopColor || parseFloat(s.borderTopWidth) > 0)) red.push(el.className + " " + v);
              }
            }
            const fig = document.querySelector(".fail-figures");
            const tops = new Set([...fig.children].map((c) => Math.round(c.getBoundingClientRect().top)));
            return {
              text: document.querySelector(".fail-now").innerText,
              red,
              chart: Boolean(document.querySelector("#fail-trend")),
              health: fig.innerText,
              lines: tops.size,
            };
          })()`);
          assert.ok(quiet.text.includes(say(lang, "No failure needs you right now")), `${at}: ${quiet.text}`);
          assert.ok(
            quiet.text.includes(
              say(lang, "No account or gateway key keeps failing; the failures below need nothing from you."),
            ),
            at,
          );
          assert.deepEqual(quiet.red, [], at);
          assert.equal(quiet.chart, false, at);
          assert.ok(quiet.health.includes(say(lang, "No failures")), `${at}: ${quiet.health}`);
          assert.equal(quiet.lines, 1, `${at}: ${quiet.health}`);
        }
      }
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("failures: a range with only a cancellation and a retry reads no failures and names yesterday's open item, which says when it began and last failed, and the log's title names its rows as they are, wide and on a phone, light and dark, in Chinese and English", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    const evening = new Date(now);
    evening.setDate(evening.getDate() - 1);
    const began = evening.setHours(20, 53, 0, 0);
    const day = `${String(evening.getMonth() + 1).padStart(2, "0")}-${String(evening.getDate()).padStart(2, "0")}`;
    const empty = { in: 0, out: 0, cache_read: 0, cache_write: 0, cost: 0 };
    const held = (t: number, route: number) =>
      ccRow(t, { route_id: route, providerAccount: HELD, status: 403, err: ON_HOLD, ...empty });
    const at = now - 5 * 60_000;
    const rows = [
      // Yesterday evening the held account failed two requests, and nothing has answered on it since.
      held(began, 61400),
      held(began + 23 * 60_000, 61401),
      // In the last hour: a request the caller cancelled, and one another account answered after two accounts'
      // tries hit a rate limit.
      ccRow(at, { route_id: 61402, status: 499, err: "the agent canceled the request", canceled: true }),
      ccRow(at + 1000, { route_id: 61403, providerAccount: "acct-y@example.com", tries: 3 }),
      ...["acct-z@example.com", "acct-w@example.com"].map((account, k) =>
        ccRow(at + 1010 + k * 10, {
          route_id: 61403,
          providerAccount: account,
          status: 429,
          err: "rate limit exceeded",
          handed_on: true,
          ...empty,
        }),
      ),
    ];
    try {
      ledger.merge(rows);
      for (const [width, height, mobile] of [
        [1316, 900, false],
        [390, 844, true],
      ] as const) {
        await setViewport(width, height, mobile);
        for (const [theme, tk] of themes) {
          for (const lang of ["zh", "en"]) {
            const where = `${width} ${theme} ${lang}`;
            await goto(
              `http://127.0.0.1:${pluginPort}/?view=anomalies&period=hours&hours=1&fo=limitHit&lang=${lang}&${tk}`,
            );
            await waitFor(() =>
              evalIn<boolean>(
                `Boolean(document.querySelector(".fail-item") && document.querySelector(".fail-cause.open .fc-n"))`,
              ),
            );
            const page = await evalIn<{
              item: string;
              health: string;
              log: string;
              counts: string;
              countsCut: boolean;
              message: string;
              view: string;
              wide: boolean;
            }>(`(() => {
              const counts = document.querySelector('.fail-cause[data-cause="limitHit"] .fc-counts');
              return {
                item: document.querySelector(".fail-item").innerText,
                health: document.querySelector(".fail-figures").innerText,
                log: document.querySelector(".fail-log .fail-fold").innerText,
                counts: counts.innerText,
                countsCut: counts.scrollWidth > counts.clientWidth + 1,
                message: document.querySelector(".fail-cause.open .fc-n").innerText,
                view: document.querySelector(".view-stage").innerText,
                wide: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
              };
            })()`);
            const span = lang === "zh" ? `${day} 20:53 至 21:16` : `From ${day} 20:53 to 21:16`;
            assert.ok(page.item.includes(span), `${where}: ${page.item}`);
            const retried = say(lang, "Succeeded on retry {n}").replace("{n}", "1");
            for (const want of [
              say(lang, "No failures"),
              lang === "zh"
                ? ZH["{n} open {n:issue|issues} from yesterday"].replace("{n}", "1")
                : "1 open issue from yesterday",
              retried,
            ]) {
              assert.ok(page.health.includes(want), `${where}: ${want} in ${page.health}`);
            }
            // The one request retried is 1 in request terms and its two tries other accounts finished are 2 wherever
            // tries are counted: the cause's row, its message and the log; no other count says retry.
            assert.match(page.log, new RegExp(`^${say(lang, "Full log")} \\d+ · `), where);
            const tries = say(lang, "{n} done on another account").replace("{n}", "2");
            for (const want of [say(lang, "{n} cancelled").replace("{n}", "1"), tries]) {
              assert.ok(page.log.includes(want), `${where}: ${want} in ${page.log}`);
            }
            assert.ok(page.counts.endsWith(tries), `${where}: ${page.counts}`);
            assert.equal(page.countsCut, false, `${where}: the cause's counts are cut: ${page.counts}`);
            assert.equal(page.message, tries, where);
            const retryWord = say(lang, "Succeeded on retry {n}").replace(" {n}", "").replace("{n}", "");
            assert.equal(page.view.split(retryWord).length - 1, 1, `${where}: ${retryWord} once in ${page.view}`);
            assert.equal(/fail/i.test(page.log) || page.log.includes("失败"), false, `${where}: ${page.log}`);
            assert.equal(page.wide, false, where);
            await shot(`failures-yesterday-${width}-${theme}-${lang}`);
          }
        }
      }
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      ledger.drop(began - 60_000, now + 60_000, routeIn(...FAIL_ROUTES));
    }
  });

  test("failures: the page uses none of the old internal words, in Chinese or English, with a cause panel, the calm causes, the resolved items and the log open", async () => {
    assert.ok(ledger);
    clearErrors();
    await setViewport(1316, 900, false);
    const now = Date.now();
    const banned = {
      zh: ["转交", "本地拦截", "类型", "上游失败"],
      en: [/\bkind\b/i, /handed on/i, /local rejection/i, /upstream failure/i],
    };
    try {
      ledger.merge(failureRows(now));
      for (const lang of ["zh", "en"] as const) {
        for (const fo of ["blocked", "connection", "clientSetup", "canceled"]) {
          await goto(
            `http://127.0.0.1:${pluginPort}/?view=anomalies&period=7d&records=1&fo=${fo}&fr=1&lang=${lang}&theme=light`,
          );
          await waitFor(() => evalIn<boolean>(`${openCause} === ${JSON.stringify(fo)}`));
          const text = await evalIn<string>(`(() => {
            const parts = [...document.querySelectorAll(".fail-now, .fail-health, .fail-causes, .fail-log")];
            const titles = parts.flatMap((p) => [...p.querySelectorAll("[title], [aria-label]")])
              .map((el) => (el.getAttribute("title") || "") + " " + (el.getAttribute("aria-label") || ""));
            return [...parts.map((p) => p.innerText), ...titles].join("\\n");
          })()`);
          assert.ok(text.includes(say(lang, "Full log")), `${lang} ${fo}`);
          for (const word of banned[lang]) {
            const hit = typeof word === "string" ? text.includes(word) : word.test(text);
            assert.equal(hit, false, `${lang} ${fo}: ${word}`);
          }
        }
      }
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      dropFailures(now);
    }
  });

  test("failures: an open cause panel and the open log stay through three polls that bring new failures, a log row opens its session, and Back comes back to the panel", async () => {
    assert.ok(cdp && ledger);
    const l = ledger;
    await setViewport(1280, 800, false);
    clearErrors();
    const now = Date.now();
    // The page asks every 15 s whether its records changed; here every 300 ms.
    const { identifier } = (await cdp.send(
      "Page.addScriptToEvaluateOnNewDocument",
      {
        source: `(() => {
          const later = window.setTimeout;
          window.setTimeout = (fn, ms, ...args) => later(fn, ms === 15000 ? 300 : ms, ...args);
        })()`,
      },
      pageSession,
    )) as { identifier: string };
    const total = `(document.querySelector("#records-card .fail-fold")?.textContent || "")`;
    const records = `document.querySelectorAll("#records-card tbody tr.fail-row")`;
    try {
      l.merge(failureRows(now));
      await goto(`http://127.0.0.1:${pluginPort}/?view=anomalies&period=7d&lang=en&theme=light`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector('.fail-cause[data-cause="connection"]'))`));
      await evalIn(`window.__alive = 1`);
      await evalIn(`document.querySelector('.fail-cause[data-cause="connection"] .fc-row').click()`);
      await waitFor(() =>
        evalIn<boolean>(`${openCause} === "connection" && location.search.includes("fo=connection")`),
      );
      await evalIn(`document.querySelector("#records-card .fail-fold").click()`);
      await waitFor(() => evalIn<boolean>(`${records}.length > 0`));
      for (let n = 1; n <= 3; n++) {
        const before = await evalIn<string>(total);
        l.merge([
          ccRow(now - n * 1000, {
            route_id: 61500 + n,
            providerAccount: "acct-y@example.com",
            status: 502,
            err: `API Error: Connection dropped (ECONNRESET) on poll ${n}`,
          }),
        ]);
        await waitFor(() => evalIn<boolean>(`${total} !== ${JSON.stringify(before)}`), 8000).catch(() =>
          assert.fail(`poll ${n} brought no new data`),
        );
        assert.equal(await evalIn(openCause), "connection", `poll ${n}: the panel closed`);
        assert.ok((await evalIn<number>(`${records}.length`)) > 0, `poll ${n}: the log folded`);
      }
      assert.equal(await evalIn<number>("window.__alive"), 1, "the page was loaded again");

      // Only a record with a session leads anywhere: to that session's requests.
      await evalIn(`[...${records}].find((tr) => tr.tabIndex === 0 && tr.textContent.includes("ECONNRESET")).click()`);
      await waitFor(
        () =>
          evalIn<boolean>(
            `new URLSearchParams(location.search).get("view") === "requests" && document.querySelectorAll("tr.req-row").length > 0`,
          ),
        8000,
      );
      const q = new URLSearchParams(await evalIn<string>("location.search"));
      assert.deepEqual([q.get("mode"), q.get("session")], ["records", "sess-conn-01"]);
      await evalIn(`document.querySelectorAll(".head-steps button")[0].click()`);
      await waitFor(
        () => evalIn<boolean>(`location.search.includes("view=anomalies") && ${openCause} === "connection"`),
        8000,
      );
      assert.ok((await evalIn<number>(`${records}.length`)) > 0);
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier }, pageSession);
      dropFailures(now);
    }
  });

  test("failures: a panel's View these requests narrows the log to that message and brings it into view in one click, and the log's cause select filters it", async () => {
    assert.ok(ledger);
    clearErrors();
    await setViewport(1280, 800, false);
    const now = Date.now();
    const records = `document.querySelectorAll("#records-card tbody tr.fail-row")`;
    const param = async (name: string) => new URLSearchParams(await evalIn<string>("location.search")).get(name);
    try {
      ledger.merge(failureRows(now));
      // The held account's message: its one try finished on another account, so nothing of it failed.
      await goto(`http://127.0.0.1:${pluginPort}/?view=anomalies&period=7d&fo=blocked&lang=en&theme=light`);
      const heldCount = await waitFor(() =>
        evalIn<string | null>(`document.querySelector(".fail-cause.open .fc-n")?.textContent ?? null`),
      );
      assert.equal(heldCount, "1 done on another account");

      await goto(`http://127.0.0.1:${pluginPort}/?view=anomalies&period=7d&fo=connection&lang=en&theme=light`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".fail-cause.open .fc-go"))`));
      assert.equal(await evalIn<string>(`document.querySelector(".fail-cause.open .fc-n").textContent`), "6");
      await evalIn(`document.querySelector(".fail-cause.open .fc-go").click()`);
      const inView = `(() => {
        const top = document.getElementById("records-card").getBoundingClientRect().top;
        return top >= document.querySelector("header.bar").getBoundingClientRect().bottom - 2 && top <= innerHeight - 80;
      })()`;
      await waitFor(() => evalIn<boolean>(`${records}.length === 6 && ${inView}`), 8000).catch(async () =>
        assert.fail(
          `one click did not bring the message's 6 records into view: ${await evalIn<string>(
            `JSON.stringify({ n: ${records}.length, top: document.getElementById("records-card").getBoundingClientRect().top, y: scrollY, h: document.documentElement.scrollHeight, q: location.search })`,
          )}`,
        ),
      );
      assert.equal(await param("records"), "1");
      assert.ok(await param("msg"));
      assert.equal(await evalIn(openCause), "connection");
      // Without the message the log lists every failure of the range again, the other causes' too.
      await evalIn(`document.querySelector("#records-card .chip .x").click()`);
      await waitFor(() => evalIn<boolean>(`${records}.length > 6`));
      assert.equal(await param("msg"), null);

      await evalIn(`document.querySelector("#records-card .pick-chip").click()`);
      await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".menu-pop .menu-item").length > 1`));
      await evalIn(
        `[...document.querySelectorAll(".menu-pop .menu-item")].find((x) => x.textContent.startsWith("Cancelled by the caller")).click()`,
      );
      await waitFor(() =>
        evalIn<boolean>(
          `${records}.length > 0 && [...${records}].every((tr) => tr.textContent.includes("Cancelled by the caller"))`,
        ),
      );
      assert.equal(await param("cause"), "canceled");
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      dropFailures(now);
    }
  });

  test("failures: an account that keeps failing marks the causes of its tries to be fixed and is named on their rows, wide and on a phone, in Chinese and English", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    const failing = "acct-g@example.com";
    const refused = Array.from({ length: 6 }, (_, k) =>
      ccRow(now - (30 - k) * 60_000, {
        route_id: 61300 + k,
        provider: "omlx",
        providerName: "oMLX",
        providerAccount: failing,
        status: 502,
        err: 'Post "http://127.0.0.1:8000/v1/chat/completions": dial tcp 127.0.0.1:8000: connect: connection refused',
        in: 0,
        out: 0,
        cache_read: 0,
        cache_write: 0,
        cost: 0,
      }),
    );
    try {
      ledger.merge([...failureRows(now), ...refused]);
      for (const [width, height, mobile] of [
        [1316, 900, false],
        [390, 844, true],
      ] as const) {
        await setViewport(width, height, mobile);
        for (const lang of ["zh", "en"]) {
          const at = `${width} ${lang}`;
          await goto(`http://127.0.0.1:${pluginPort}/?view=anomalies&period=7d&lang=${lang}&theme=light`);
          await waitFor(() =>
            evalIn<boolean>(`Boolean(document.querySelector('.fail-cause[data-cause="connection"]'))`),
          );
          const row = await evalIn<{
            items: string[];
            causes: string[];
            chip: string;
            who: string;
            whoShown: boolean;
            wide: boolean;
          }>(`(() => {
            const row = document.querySelector('.fail-cause[data-cause="connection"]');
            const who = row.querySelector(".fc-who");
            const r = who?.getBoundingClientRect();
            return {
              items: [...document.querySelectorAll(".fail-item")].map((i) => i.querySelector(".fi-label")?.textContent ?? ""),
              causes: [...document.querySelectorAll(".fail-cause")].map((c) => c.dataset.cause),
              chip: row.querySelector(".fc-chip").textContent,
              who: who?.textContent ?? "",
              whoShown: Boolean(r && r.width > 0 && r.height > 0 && r.right <= innerWidth),
              wide: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
            };
          })()`);
          assert.ok(row.items.includes(say(lang, "Account keeps failing")), `${at}: ${JSON.stringify(row)}`);
          assert.deepEqual(row.causes.slice(0, 2), ["blocked", "connection"], at);
          assert.equal(row.chip, say(lang, "Fix"), at);
          assert.equal(row.who, say(lang, "Account keeps failing: {who}").replace("{who}", `oMLX · ${failing}`), at);
          assert.ok(row.whoShown, `${at}: the account is named on the row: ${JSON.stringify(row)}`);
          assert.equal(row.wide, false, at);
        }
      }
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      dropFailures(now);
    }
  });

  test("failures inside magpie's frame, by fetch and by page loads: View these requests brings the narrowed log into view, Back from another view and a reload come back where the reader left the page, and Escape lifts the narrowing, then closes the cause panel", async () => {
    assert.ok(ledger);
    clearErrors();
    await setViewport(1280, 560, false);
    const now = Date.now();
    const records = `document.querySelectorAll("#records-card tbody tr.fail-row")`;
    const inView = `(() => {
      const top = document.getElementById("records-card").getBoundingClientRect().top;
      return top >= document.querySelector("header.bar").getBoundingClientRect().bottom - 2 && top <= innerHeight - 80;
    })()`;
    const param = async (name: string, sid: string) =>
      new URLSearchParams(await evalIn<string>("location.search", sid)).get(name);
    const pressEscape = (sid: string) =>
      evalIn(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`, sid);
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    /** The page comes to rest at `y` and stays there. */
    const restsAt = async (y: number, sid: string, at: string) => {
      await waitFor(async () => Math.abs((await evalIn<number>("Math.round(scrollY)", sid)) - y) <= 1, 3000).catch(
        () => {},
      );
      await sleep(800);
      const got = await evalIn<number>("Math.round(scrollY)", sid);
      assert.ok(Math.abs(got - y) <= 1, `${at}: the page is at ${got}, not where the reader left it at ${y}`);
    };
    try {
      ledger.merge(failureRows(now));
      for (const navigation of [false, true]) {
        const label = navigation ? "by page loads" : "by fetch";
        harness.blockCrossOriginFetch = navigation;
        await goto(`http://127.0.0.1:${proxyPort}/host?view=anomalies&period=7d`);
        let sid = await waitFor(
          () => frameWhere(`document.querySelector('.fail-cause[data-cause="connection"]')`),
          8000,
        );
        await evalIn(
          `window.__FIRST = 1; document.querySelector('.fail-cause[data-cause="connection"] .fc-row').click()`,
          sid,
        );
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".fail-cause.open .fc-go"))`, sid));
        // Scrolled a little, as a reader on the way to the panel is: a page load carries the position along.
        await evalIn("scrollTo(0, 100)", sid);
        await sleep(300);
        assert.equal(await evalIn<boolean>(inView, sid), false, `${label}: the log starts below the screen`);

        await evalIn(`document.querySelector(".fail-cause.open .fc-go").click()`, sid);
        sid = await waitFor(() => frameWhere(`${records}.length === 6 && ${openCause} === "connection"`), 8000);
        assert.equal(
          await evalIn<boolean>("window.__FIRST === 1", sid),
          !navigation,
          `${label}: the step is ${navigation ? "a page load" : "fetched"}`,
        );
        await waitFor(() => evalIn<boolean>(inView, sid), 3000).catch(async () =>
          assert.fail(
            `${label}: the narrowed log is not in view: ${await evalIn<string>(
              `JSON.stringify({ top: document.getElementById("records-card").getBoundingClientRect().top, y: scrollY, q: location.search })`,
              sid,
            )}`,
          ),
        );
        assert.ok(await param("msg", sid), label);

        // Back up where they clicked, the reader leaves for another view and comes back, then reloads: the page opens
        // where they left it each time, not at the log the address names.
        await evalIn("scrollTo(0, 100)", sid);
        // Where the page has come to rest is where the reader leaves it.
        let kept = -1;
        await waitFor(async () => {
          const y = await evalIn<number>("Math.round(scrollY)", sid);
          const still = y === kept;
          kept = y;
          return still;
        }, 3000);
        await sleep(300);
        assert.equal(await evalIn<number>("Math.round(scrollY)", sid), kept, `${label}: the page keeps still`);
        assert.equal(await evalIn<boolean>(inView, sid), false, `${label}: the log is out of view at ${kept}`);
        await clickTab("Usage", sid);
        sid = await waitFor(
          () => frameWhere(`${tabOn("Usage")} && Boolean(document.querySelector(".view-stage .kpi-card"))`),
          8000,
        );
        await evalIn(`document.querySelectorAll(".head-steps button")[0].click()`, sid);
        sid = await waitFor(() => frameWhere(`${records}.length === 6 && ${openCause} === "connection"`), 8000);
        await restsAt(kept, sid, `${label}: Back`);
        await evalIn("window.__BEFORE_RELOAD = 1; location.reload()", sid);
        sid = await waitFor(
          () =>
            frameWhere(
              `window.__BEFORE_RELOAD === undefined && ${records}.length === 6 && ${openCause} === "connection"`,
            ),
          8000,
        );
        await restsAt(kept, sid, `${label}: a reload`);

        // Escape lifts the narrowing first; the panel it came from stays open.
        await evalIn("window.__SECOND = 1", sid);
        await pressEscape(sid);
        sid = await waitFor(
          () => frameWhere(`!new URLSearchParams(location.search).has("msg") && ${records}.length > 6`),
          8000,
        );
        assert.equal(await evalIn(openCause, sid), "connection", `${label}: the panel stays open`);
        assert.equal(await evalIn<boolean>("window.__SECOND === 1", sid), !navigation, label);

        // Then it closes the panel, which needs no load.
        await evalIn("window.__THIRD = 1", sid);
        await pressEscape(sid);
        await waitFor(() => evalIn<boolean>(`${openCause} === null`, sid));
        assert.equal(await param("fo", sid), null, label);
        assert.equal(await evalIn<boolean>("window.__THIRD === 1", sid), true, `${label}: the panel closed in place`);
        assert.ok((await evalIn<number>(`${records}.length`, sid)) > 6, `${label}: the log stays open`);
      }
      assert.deepEqual(pageErrors, []);
    } finally {
      harness.blockCrossOriginFetch = false;
      dropFailures(now);
    }
  });

  test("failures on a phone: the needs-you items, the causes and the log fit the screen's width, every button and row is at least 44px tall, and the first item and its buttons are on the first screen, light and dark, Chinese and English", async () => {
    assert.ok(ledger);
    clearErrors();
    await setViewport(390, 844, true);
    const now = Date.now();
    try {
      ledger.merge(failureRows(now));
      for (const [theme, tk] of themes) {
        for (const lang of ["zh", "en"]) {
          const at = `${theme} ${lang}`;
          await goto(
            `http://127.0.0.1:${pluginPort}/?view=anomalies&period=7d&records=1&fo=connection&fr=1&lang=${lang}&${tk}`,
          );
          await waitFor(() => evalIn<boolean>(`document.querySelectorAll("#records-card tr.fail-row").length > 0`));
          const fit = await evalIn<{ wide: string[]; short: string[]; page: boolean; first: number }>(`(() => {
            const parts = [".fail-item", ".fc-row", ".fc-panel", "#records-card tr.fail-row", "#records-card .tbl"];
            const wide = parts.flatMap((sel) => [...document.querySelectorAll(sel)])
              .filter((el) => el.getBoundingClientRect().right > innerWidth + 1 || el.scrollWidth > el.clientWidth + 1)
              .map((el) => el.className + ": " + el.textContent.slice(0, 40));
            const taps = [...document.querySelectorAll(".fail-now button, .fail-causes button, .fc-row, #records-card button, #records-card tr.fail-row")]
              .filter((el) => el.getClientRects().length > 0);
            const short = taps.filter((el) => el.getBoundingClientRect().height < 44 - 0.5)
              .map((el) => el.tagName + "." + el.className + " " + Math.round(el.getBoundingClientRect().height) + ": " + el.textContent.slice(0, 30));
            const first = document.querySelector(".fail-item");
            const buttons = [...first.querySelectorAll("button")].map((b) => b.getBoundingClientRect().bottom);
            return {
              wide,
              short,
              page: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
              first: Math.max(first.getBoundingClientRect().bottom, ...buttons),
            };
          })()`);
          assert.deepEqual(fit.wide, [], at);
          assert.deepEqual(fit.short, [], at);
          assert.equal(fit.page, false, at);
          assert.ok(fit.first <= 844, `${at}: the first item ends at ${fit.first}`);
        }
      }
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      dropFailures(now);
    }
  });

  test("requests another model answered are counted on the failures page, which opens them by the model sent and the one that answered; a request in the list names it, on a wide page and a phone", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    const long = "vendor/region/a-rather-long-model-name-20260101-preview-highspeed";
    const swapped = (i: number, served: string) =>
      ccRow(now - 60_000 * (i + 1), {
        route_id: 74000 + i,
        model: "claude-opus-5-5",
        served,
        swapped: true,
        cost: 0.2,
      });
    try {
      ledger.merge([swapped(0, "gpt-6.2-astra"), swapped(1, "gpt-6.2-astra"), swapped(2, long)]);
      const says = `[...document.querySelectorAll(".fail-figures button.fig")].map((b) => b.textContent).join()`;
      const fits = async (where: string) =>
        assert.equal(await evalIn<boolean>(`document.documentElement.scrollWidth <= innerWidth`), true, where);
      for (const [width, height, lang, text] of [
        [1316, 900, "en", "Answered by another model 3"],
        [390, 844, "zh", ZH["Answered by another model {n}"].replace("{n}", "3")],
      ] as const) {
        await setViewport(width, height, width < 500);
        await goto(`http://127.0.0.1:${pluginPort}/?view=anomalies&period=7d&lang=${lang}&theme=light`);
        await waitFor(async () => (await evalIn<string>(says)) === text);
        await fits(`failures ${width}`);
        await shot(`answered-by-failures-${width}-${lang}`);
        await evalIn(`document.querySelector(".fail-figures button.fig").click()`);
        await waitFor(() =>
          evalIn<boolean>(
            `new URLSearchParams(location.search).get("view") === "analysis" && document.querySelectorAll("table tbody tr").length > 0`,
          ),
        );
        const table = await evalIn<string>(`document.querySelector("table").textContent`);
        for (const name of ["claude-opus-5-5", "gpt-6.2-astra", long])
          assert.ok(table.includes(name), `${name}: ${table}`);
        assert.ok(!table.includes("claude-sonnet"), "only the requests another model answered");
        await shot(`answered-by-analysis-${width}-${lang}`);
        await goto(`http://127.0.0.1:${pluginPort}/?view=requests&mode=records&period=7d&lang=${lang}&theme=light`);
        await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".answered-by").length === 3`));
        assert.match(await evalIn<string>(`document.querySelector(".answered-by").textContent`), /gpt-6\.2-astra/);
        await fits(`requests ${width}`);
        await shot(`answered-by-requests-${width}-${lang}`);
      }
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      ledger.drop(now - 3_600_000, now + 60_000, routeIn(74000, 74100));
    }
  });
}
