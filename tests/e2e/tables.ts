import assert from "node:assert/strict";
import { type before, test } from "node:test";
import type { AccountRecord, RawRequestRow } from "../../src/server/magpie.ts";
import { BC, DARK_TK, LIGHT_TK, makeMockRows } from "./fixtures.ts";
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
  setViewport,
  waitFor,
} from "./harness.ts";
import { analysisRows, darkTheme, dropPrefixed, fingers, prefixedRows, say, shot, tap } from "./helpers.ts";

export function registerTablesTests(): void {
  test("an open row and its details are one block of one shade: no rule at their edge, and a table inside takes the shade", async () => {
    clearErrors();
    await setViewport(1280, 900, false);
    await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=24h&lang=en&theme=light`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#key-tbody tr[tabindex]"))`));
    await evalIn(`document.querySelector("#key-tbody tr[tabindex]").click()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#key-tbody tr.sub table td"))`));
    const look = await evalIn<{ row: string; sub: string; nested: string[]; ruled: string[] }>(`(() => {
      const row = document.querySelector("#key-tbody tr[aria-expanded=true]");
      const sub = row.nextElementSibling;
      const bg = (e) => getComputedStyle(e).backgroundColor;
      return {
        row: bg(row.cells[1]),
        sub: bg(sub.cells[0]),
        nested: [...new Set([...sub.querySelectorAll("th, td")].map(bg).filter((c) => c !== "rgba(0, 0, 0, 0)"))],
        ruled: [sub.cells[0], ...sub.cells[0].children].filter((e) => parseFloat(getComputedStyle(e).borderLeftWidth) > 0).map((e) => e.className),
      };
    })()`);
    assert.equal(look.sub, look.row, "the details take the open row's shade");
    assert.deepEqual(
      look.nested.filter((c) => c !== look.sub),
      [],
      "cells of the table inside are the same shade or clear",
    );
    assert.deepEqual(look.ruled, [], "no rule down the details' left edge");
    assert.deepEqual(pageErrors, []);
  });

  test("a table box never draws a sideways bar of its own, wide or not, and the bar under a wide table is the page's own scroll bar", async () => {
    clearErrors();
    await setViewport(480, 900, false);
    await goto(`http://127.0.0.1:${pluginPort}/?view=analysis&period=7d&cols=model&lang=en&theme=light`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .tbl.wide > .hscroll"))`));
    const bars = await evalIn<{ boxes: string[]; follower: string; page: string }>(`(() => {
      const bar = (e) => {
        const s = getComputedStyle(e, "::-webkit-scrollbar");
        const t = getComputedStyle(e, "::-webkit-scrollbar-thumb");
        return [s.height, t.borderTopWidth, t.borderTopLeftRadius].join(" ");
      };
      const f = document.querySelector(".view-stage .hscroll");
      return {
        // WebKit keeps the bar a box was given when it was laid out, before the table is known to be wide
        boxes: [...document.querySelectorAll(".view-stage :is(.scroll, .tbl-head-view)")].map((b) => getComputedStyle(b, "::-webkit-scrollbar").height),
        follower: bar(f) + " in a " + f.offsetHeight + "px box",
        page: bar(document.documentElement) + " in a " + getComputedStyle(document.documentElement, "::-webkit-scrollbar").height + " box",
      };
    })()`);
    assert.deepEqual([...new Set(bars.boxes)], ["0px"]);
    assert.equal(bars.follower, bars.page);
    assert.deepEqual(pageErrors, []);
  });

  test("beside magpie's sidebar: at 1000px no table scrolls in its card, at 820px the KPI tiles keep one row and a scrolled table keeps its first column, fades the columns cut on its right and rules its first column while columns lie to its left", async () => {
    const tableFit = `[...document.querySelectorAll(".view-stage .scroll")]
      .filter((s) => s.offsetWidth && s.scrollWidth > s.clientWidth + 1)
      .map((s) => s.closest(".subscription-card")?.querySelector(".subscription-head b")?.textContent + ": " + s.scrollWidth + " > " + s.clientWidth)`;
    await setViewport(1000, 800, false);
    for (const q of [
      "view=usage&period=7d",
      "view=requests&mode=records",
      "view=requests&mode=sessions",
      "view=anomalies",
    ]) {
      await goto(`http://127.0.0.1:${pluginPort}/?${q}&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ptabs button.on"))`));
      assert.deepEqual(await evalIn<string[]>(tableFit), [], q);
    }

    await setViewport(820, 800, false);
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".kpis"))`));
    const tiles = await evalIn<number[]>(
      `[...new Set([...document.querySelectorAll(".kpis > *")].map((e) => Math.round(e.getBoundingClientRect().top)))]`,
    );
    assert.equal(tiles.length, 1, `KPI tiles on ${tiles.length} rows`);

    // Whatever the data, a table wider than its card: the cues follow the box's width alone.
    await evalIn(`document.querySelector(".view-stage .scroll table").style.minWidth = "1400px"`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .tbl.wide"))`));
    // The fade on the right: a band over the box's last 32px that ends in the card's own shade
    const cues = `(() => {
      const tbl = document.querySelector(".view-stage .tbl.wide");
      const box = tbl.querySelector(":scope > .scroll");
      const first = box.querySelector("tbody tr:not(.sub, .empty-row) > :first-child");
      const band = getComputedStyle(tbl, "::after");
      const card = getComputedStyle(tbl.closest(".subscription-card")).backgroundColor;
      return {
        left: tbl.classList.contains("more-left"),
        right: tbl.classList.contains("more-right"),
        fade: band.content !== "none" && band.width === "32px" && band.backgroundImage.endsWith(card + ")"),
        rule: getComputedStyle(first).boxShadow !== "none",
        sticky: getComputedStyle(first).position === "sticky",
      };
    })()`;
    assert.deepEqual(await evalIn(cues), { left: false, right: true, fade: true, rule: false, sticky: false });
    await evalIn(
      `(() => { const b = document.querySelector(".view-stage .tbl.wide > .scroll"); b.scrollLeft = b.scrollWidth; })()`,
    );
    await waitFor(() =>
      evalIn<boolean>(`document.querySelector(".view-stage .tbl.wide").classList.contains("more-left")`),
    );
    assert.deepEqual(await evalIn(cues), { left: true, right: false, fade: false, rule: true, sticky: true });
    assert.deepEqual(
      await evalIn<string[]>(
        `[...document.querySelectorAll(".view-stage .tbl:not(.wide)")].map((b) => b.className).filter((c) => /more-/.test(c))`,
      ),
      [],
      "a table that fits its card shows a cue",
    );
  });

  test("every table keeps its header row in view the same way: a copy sticks under the page's header as rows scroll by, follows the columns sideways, takes the pointer, keeps its corner over the cells scrolling under it, and leaves with the table", async () => {
    assert.ok(cdp);
    clearErrors();
    const barBottom = `document.querySelector("header.bar").getBoundingClientRect().bottom`;
    // Rows tall enough that the table outgrows the window, then the table's top 60px under the page's header.
    const scrollPast = () =>
      evalIn(`(() => {
        const tbl = document.querySelector(".view-stage .tbl");
        const rows = tbl.querySelectorAll(":scope > .scroll > table > tbody > tr");
        rows.forEach((tr) => { tr.style.height = Math.ceil((innerHeight * 2) / rows.length) + "px"; });
        window.scrollBy(0, tbl.getBoundingClientRect().top - ${barBottom} + 60);
      })()`);
    const look = (n: number) =>
      evalIn<{
        bar: number;
        copyTop: number;
        tableTop: number;
        hit: boolean;
        widths: number[];
        lefts: number[];
        hidden: boolean;
        tabbable: number;
      }>(`(() => {
        const tbl = document.querySelector(".view-stage .tbl");
        const own = [...tbl.querySelectorAll(":scope > .scroll > table > thead > tr > th")].filter((th) => th.offsetWidth);
        const copy = [...tbl.querySelectorAll(":scope > .tbl-head th")].filter((th) => th.offsetWidth);
        const r = copy[${n}].getBoundingClientRect();
        return {
          bar: Math.round(${barBottom}),
          copyTop: Math.round(tbl.querySelector(".tbl-head").getBoundingClientRect().top),
          tableTop: Math.round(tbl.getBoundingClientRect().top),
          hit: copy[${n}].contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)),
          // the copy's cells sit where the table's own would: same widths, and lefts as far as the table scrolled
          widths: own.map((th, i) => Math.round(Math.abs(th.getBoundingClientRect().width - copy[i].getBoundingClientRect().width))),
          lefts: own.map((th, i) => Math.round(Math.abs(th.getBoundingClientRect().left - copy[i].getBoundingClientRect().left))),
          hidden: tbl.querySelector(".tbl-head").getAttribute("aria-hidden") === "true",
          tabbable: [...tbl.querySelectorAll(".tbl-head button")].filter((b) => b.tabIndex >= 0).length,
        };
      })()`);

    // The analysis table fits its card at 1280px.
    await setViewport(1280, 600, false);
    await goto(`http://127.0.0.1:${pluginPort}/?view=analysis&period=7d&lang=en&theme=light`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .tbl.aa-table > .tbl-head"))`));
    await scrollPast();
    const fits = await look(1);
    assert.ok(fits.tableTop < fits.bar - 30, `the table's top scrolled under the header: ${fits.tableTop}`);
    assert.equal(fits.copyTop, fits.bar, "the header row sits under the page's header");
    assert.ok(fits.hit, "nothing covers the header row");
    assert.deepEqual([...new Set([...fits.widths, ...fits.lefts])], [0], "the copy lines up with the table's columns");
    assert.deepEqual([fits.hidden, fits.tabbable], [true, 0], "assistive technology and Tab see the table's own row");

    // A press on the copy sorts, as the table's own header would.
    const at = await evalIn<{ x: number; y: number }>(`(() => {
      const r = document.querySelector(".view-stage .tbl-head th:nth-child(2) .th-sort").getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    const before = await evalIn<string>(`location.search`);
    for (const type of ["mousePressed", "mouseReleased"]) {
      await cdp.send(
        "Input.dispatchMouseEvent",
        { type, x: at.x, y: at.y, button: "left", clickCount: 1 },
        pageSession,
      );
    }
    await waitFor(async () => (await evalIn<string>(`location.search`)) !== before);
    assert.match(await evalIn<string>(`location.search`), /[?&]sort=/);

    // At the table's end the copy leaves with its last row.
    const end = await evalIn<{ copyBottom: number; tableBottom: number }>(`(() => {
      const tbl = document.querySelector(".view-stage .tbl");
      tbl.querySelectorAll(":scope > .scroll > table > tbody > tr").forEach((tr) => { tr.style.height = "120px"; });
      window.scrollBy(0, tbl.getBoundingClientRect().bottom - ${barBottom} - 20);
      return {
        copyBottom: Math.round(tbl.querySelector(".tbl-head").getBoundingClientRect().bottom),
        tableBottom: Math.round(tbl.querySelector(":scope > .scroll").getBoundingClientRect().bottom),
      };
    })()`);
    assert.ok(end.copyBottom <= end.tableBottom, `the copy stays within the table: ${JSON.stringify(end)}`);

    // The request log, wider than its card at 820px and scrolled sideways: the copy follows the columns, and its
    // corner cell stays over the header cells that scroll under it.
    await setViewport(820, 600, false);
    await goto(`http://127.0.0.1:${pluginPort}/?view=requests&period=7d&mode=records&lang=en&theme=light`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .tbl > .tbl-head"))`));
    await evalIn(`document.querySelector(".view-stage .tbl > .scroll > table").style.minWidth = "1400px"`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .tbl.wide"))`));
    await scrollPast();
    await evalIn(`document.querySelector(".view-stage .tbl > .scroll").scrollLeft = 200`);
    await waitFor(() =>
      evalIn<boolean>(
        `document.querySelector(".view-stage .tbl-head-view").scrollLeft === document.querySelector(".view-stage .tbl > .scroll").scrollLeft`,
      ),
    );
    const wide = await look(2);
    assert.ok(wide.tableTop < wide.bar - 30, `the table's top scrolled under the header: ${JSON.stringify(wide)}`);
    assert.equal(wide.copyTop, wide.bar, "the header row sits under the page's header");
    assert.ok(wide.hit, "nothing covers the header row");
    assert.deepEqual([...new Set([...wide.widths, ...wide.lefts])], [0], "the copy lines up with the scrolled columns");
    const corner = await evalIn<{ left: number; top: boolean; ruled: boolean; body: boolean }>(`(() => {
      const tbl = document.querySelector(".view-stage .tbl");
      const th = tbl.querySelector(".tbl-head th");
      const r = th.getBoundingClientRect();
      const td = tbl.querySelector(":scope > .scroll > table > tbody > tr:not(.sub, .empty-row) > td");
      const d = td.getBoundingClientRect();
      return {
        // from the table's left edge
        left: Math.round(r.left - tbl.getBoundingClientRect().left),
        // a point near the corner's right edge, where the second column's header scrolled under it, clear of the
        // name column's switch at its right end
        top: th.contains(document.elementFromPoint(r.right - 32, r.top + r.height / 2)),
        ruled: getComputedStyle(th).boxShadow !== "none",
        body: td.contains(document.elementFromPoint(d.right - 4, d.top + d.height / 2)),
      };
    })()`);
    assert.deepEqual(corner, { left: 0, top: true, ruled: true, body: true });
    assert.deepEqual(pageErrors, []);
  });

  test("beside magpie's sidebar with long names and flagged rows: headers keep one line and tables fit their cards at 820, 1000 and 1280px, model ids stay whole, flags show whole, and a table that still scrolls keeps a bar in view", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    // A key with failures, low cache reads and costly requests, so the efficiency table flags it.
    const extra: RawRequestRow[] = Array.from({ length: 12 }, (_, i) => ({
      ...makeMockRows()[0],
      t: new Date(now - (20 + i * 5) * 60_000).toISOString(),
      route_id: 9200 + i,
      callerKeyId: "k-long",
      callerKeyName: "ci-runner-nightly-builds-prod",
      providerAccount: "someone.with.a.long.name@example-company.com",
      session: "6f1c2a9e-4b7d-4e2a-9c1d-3f5e7a8b9c0d",
      cache_read: 1000,
      cost: 0.35,
      status: i % 4 ? 200 : 500,
      err: i % 4 ? undefined : "upstream overloaded",
    }));
    ledger.merge(extra);
    const tableFit = `[...document.querySelectorAll(".view-stage .scroll")]
      .filter((s) => s.offsetWidth && s.scrollWidth > s.clientWidth + 1)
      .map((s) => s.closest(".subscription-card")?.querySelector(".subscription-head b")?.textContent + ": " + s.scrollWidth + " > " + s.clientWidth)`;
    // magpie's table headers never wrap: a header row of one line is about 30px tall, 33px with Analysis' 32px sort
    // targets; two lines would be over 40px.
    const tallHeads = `[...document.querySelectorAll(".view-stage thead tr")]
      .filter((tr) => tr.offsetHeight > 36)
      .map((tr) => tr.closest(".subscription-card")?.querySelector(".subscription-head b")?.textContent + ": " + tr.offsetHeight + "px")`;
    const open = async (q: string) => {
      await goto(
        `http://127.0.0.1:${pluginPort}/?${q}&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}&bc=${encodeURIComponent(BC)}`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage table tbody tr"))`));
    };
    try {
      for (const width of [820, 1000, 1280]) {
        await setViewport(width, 800, false);
        for (const q of [
          "view=usage&period=7d",
          "view=analysis&period=7d",
          "view=analysis&period=7d&cols=none",
          "view=requests&period=7d&mode=sessions",
          "view=requests&period=7d&mode=records",
          "view=anomalies&period=7d&records=1",
        ]) {
          await open(q);
          assert.deepEqual(await evalIn<string[]>(tableFit), [], `${width} ${q}`);
          assert.deepEqual(await evalIn<string[]>(tallHeads), [], `${width} ${q}`);
        }
      }

      // Model ids as column names keep one line; one too long for its column ends in an ellipsis, whole in the title.
      await setViewport(1000, 800, false);
      await open("view=analysis&period=7d&rows=callerKey&cols=model");
      const names = await evalIn<{ text: string; lines: number; title: string }[]>(
        `[...document.querySelectorAll(".aa-table > .scroll thead th.mono")].map((th) => ({ text: th.querySelector(".th-name")?.textContent || "", lines: th.querySelector(".th-name")?.getClientRects().length || 0, title: th.title }))`,
      );
      assert.ok(names.length >= 2, JSON.stringify(names));
      for (const n of names) assert.deepEqual([n.lines, n.title], [1, n.text], JSON.stringify(n));
      // A column's name is shown as it is written, a key's as well as a model's.
      for (const cols of ["model", "callerKey"]) {
        await open(`view=analysis&period=7d&rows=agent&cols=${cols}`);
        const cases = await evalIn<string[]>(
          `[...document.querySelectorAll(".aa-table > .scroll thead .th-name")].map((x) => getComputedStyle(x).textTransform)`,
        );
        assert.ok(cases.length && cases.every((x) => x === "none"), `${cols}: ${cases}`);
      }

      // A session's title and what is under it keep a line each.
      await open("view=requests&period=7d&mode=sessions");
      const lines = await evalIn<number[]>(`[...document.querySelectorAll(".sess-cell > div")].map((x) =>
        Math.round(x.getBoundingClientRect().height / parseFloat(getComputedStyle(x).lineHeight)))`);
      assert.ok(lines.length && lines.every((n) => n === 1), `session cell lines: ${lines}`);

      // The key's cost per request, cache hit rate and failure rate are each tinted, whole, in their metric's table.
      await setViewport(820, 800, false);
      for (const [metric, head] of [
        ["cost", "Cost/req"],
        ["hitRate", "Cache hit"],
        ["failureRate", "Failure rate"],
      ]) {
        await open(`view=analysis&period=7d&cols=none&metric=${metric}`);
        const flags = await evalIn<{ row: string; head: string; whole: boolean }[]>(
          `[...document.querySelectorAll(".aa-table > .scroll tbody .aa-warn")].map((w) => {
            const td = w.closest("td");
            const card = w.closest(".scroll").getBoundingClientRect();
            const r = w.getBoundingClientRect();
            return {
              row: td.parentElement.querySelector(".aa-name").textContent,
              head: td.closest("table").tHead.rows[0].cells[td.cellIndex].textContent,
              whole: w.scrollWidth <= w.clientWidth && r.right <= card.right,
            };
          })`,
        );
        assert.deepEqual(flags, [{ row: "ci-runner-nightly-builds-prod", head, whole: true }], metric);
      }

      // Narrower than its columns, the request log scrolls; its bar stays at the window's bottom and moves the table.
      await setViewport(600, 700, false);
      await open("view=requests&period=7d&mode=records");
      const bar = await evalIn<{ bottom: number; inner: number; table: number; moved: number }>(`(async () => {
        const bar = document.querySelector(".hscroll");
        const box = bar.parentElement.querySelector(":scope > .scroll");
        bar.scrollLeft = 60;
        await new Promise((r) => setTimeout(r, 100));
        return { bottom: Math.round(bar.getBoundingClientRect().bottom), inner: bar.firstElementChild.offsetWidth, table: box.scrollWidth, moved: box.scrollLeft };
      })()`);
      assert.deepEqual(bar, { bottom: 700, inner: bar.table, table: bar.table, moved: 60 });
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      ledger.drop(now - 3600_000, now, routeIn(9200, 9212));
    }
  });

  test("every view with very long key, account and session names fits the page and its cards at 820, 1000 and 1280px, any text cut short ends in an ellipsis and keeps itself whole in a title, live traffic rows keep each text on one line, the KPI tiles' comparisons are never cut, from 1000px the session table fits its card, and at 1280px the request log shows each gateway key up to its cap", async () => {
    assert.ok(ledger && magpieStub);
    clearErrors();
    const now = Date.now();
    const keyName = "ci-runner-nightly-builds-production-eu-west-1-canary-shadow-traffic";
    const session = "6f1c2a9e-4b7d-4e2a-9c1d-3f5e7a8b9c0d";
    const account =
      "someone.with.a.very.long.account.name.for.the.shared.platform.team.workspace@example-company-holdings-international.com";
    const extra: RawRequestRow[] = Array.from({ length: 12 }, (_, i) => ({
      ...makeMockRows()[0],
      t: new Date(now - (20 + i * 5) * 60_000).toISOString(),
      route_id: 9300 + i,
      callerKeyId: "k-very-long",
      callerKeyName: keyName,
      providerAccount: account,
      providerName: "Antigravity (local agy CLI) on the shared platform team's build hosts",
      req: "claude-sonnet-5-5-20261101-extended-context-preview",
      session,
      cost: 0.35,
      status: i % 4 ? 200 : 500,
      err: i % 4 ? undefined : "upstream overloaded",
    }));
    // The period before: thousands of dollars over more than a thousand requests, figures the KPI tiles compare with
    const before: RawRequestRow[] = Array.from({ length: 1200 }, (_, i) => ({
      ...makeMockRows()[0],
      t: new Date(now - 8 * 86400_000 - i * 60_000).toISOString(),
      route_id: 20000 + i,
      cost: 7.13,
    }));
    ledger.merge([...extra, ...before]);
    magpieStub.lifted = { [`anthropic@${account}`]: new Date(now + 3600_000).toISOString() };
    magpieStub.hasAdmin = true;
    magpieStub.routes = Array.from({ length: 3 }, (_, i) => ({
      id: 9400 + i,
      time: new Date(now - (3 - i) * 40_000).toISOString(),
      done: true,
      status: 200,
      ms: 1800,
      callerKey: "k-very-long",
      callerKeyName: keyName,
      agent: "claude-code/2.1.0 (headless; nightly refactor batch for the shared platform monorepo)",
      model: "claude-sonnet-5-5-20261101-extended-context-preview",
      provider: "anthropic",
      folder: "/Users/someone/projects/a-very-long-monorepo-name/packages/a-deeply-nested-package",
      session,
      order: [{ provider: "anthropic", who: account, used: 42 }],
      left: [{ provider: "anthropic", who: "backup@example.com", used: 90 }],
    }));
    // What reaches past the window, or past its card, and is not cut by a box of its own inside that card
    // (a table's scroller or a name's ellipsis): the outermost such element and by how much.
    const overflowing = `(() => {
      const W = document.documentElement.clientWidth;
      const out = [];
      for (const el of document.querySelectorAll("#app *")) {
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height || getComputedStyle(el).visibility === "hidden") continue;
        const card = el.parentElement?.closest(".subscription-card");
        const edge = card ? Math.min(W, card.getBoundingClientRect().right) : W;
        if (r.right <= edge + 1) continue;
        let clipped = false;
        for (let p = el.parentElement; p && p !== card && p !== document.body; p = p.parentElement) {
          if (getComputedStyle(p).overflowX !== "visible") clipped = true;
        }
        if (clipped || out.some((o) => o.el.contains(el))) continue;
        out.push({ el, by: Math.round(r.right - edge) });
      }
      const page = document.documentElement.scrollWidth - W;
      return (page > 1 ? ["page +" + page] : []).concat(
        out.map((o) => o.el.className + " '" + o.el.textContent.trim().slice(0, 30) + "' +" + o.by),
      );
    })()`;
    // Text cut short by an ellipsis whose whole is in no title on it or around it
    const untitled = `(() => {
      const bare = (s) => (s || "").replace(/\\s+/g, "");
      const out = [];
      for (const el of document.querySelectorAll("#app *")) {
        const cs = getComputedStyle(el);
        if (cs.textOverflow !== "ellipsis" || cs.overflowX === "visible" || el.scrollWidth <= el.clientWidth) continue;
        const text = bare(el.textContent);
        if (text && !bare(el.closest("[title]")?.title).includes(text)) out.push(el.className + " '" + el.textContent.trim().slice(0, 40) + "'");
      }
      return out;
    })()`;
    // Texts in the live traffic rows that take more than one line
    const wrapped = `(() => {
      const rows = [...document.querySelectorAll("tr.req-row")];
      const out = [];
      const walk = document.createTreeWalker(document.querySelector("#app"), NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      for (let n = walk.nextNode(); n; n = walk.nextNode()) {
        if (!n.textContent.trim() || !rows.some((r) => r.contains(n))) continue;
        range.selectNodeContents(n);
        const lines = new Set([...range.getClientRects()].map((r) => Math.round(r.top)));
        if (lines.size > 1) out.push("'" + n.textContent.trim().slice(0, 30) + "' " + lines.size);
      }
      return rows.length ? out : ["no live rows"];
    })()`;
    // KPI comparisons cut short: a narrow tile names only the value compared with, which must fit
    const cutComparisons = `[...document.querySelectorAll(".kpi-vs")]
      .filter((x) => x.scrollWidth > x.clientWidth + 1)
      .map((x) => x.textContent + " " + x.scrollWidth + ">" + x.clientWidth)`;
    // A tile's label and figure split over two lines although the pair could have started a line of its own:
    // its sub-lines wrap between pairs, and within one only when it is wider than the tile
    const splitPairs = `[...document.querySelectorAll(".kpi-sub .kv")]
      .filter((x) => {
        const range = document.createRange();
        range.selectNodeContents(x);
        const rects = [...range.getClientRects()];
        const lines = new Set(rects.map((r) => Math.round(r.top))).size;
        return lines > 1 && rects[0].left - x.parentElement.getBoundingClientRect().left > 1;
      })
      .map((x) => x.textContent)`;
    const sessionsScroll = `(() => {
      const box = document.querySelector(".view-stage .sess-table > .scroll");
      return box ? box.scrollWidth - box.clientWidth : -1;
    })()`;
    // A cut name that reaches past its cell's content edge, over the next column, and by how much
    const spilled = `[...document.querySelectorAll("td :is(.clip, .sess-id, .folder-tag, .brand-inline, .sess-title, .sess-facts > span)")]
      .filter((el) => el.offsetWidth)
      .map((el) => {
        const td = el.closest("td");
        const edge = td.getBoundingClientRect().right - parseFloat(getComputedStyle(td).paddingRight);
        return { el, by: Math.round(el.getBoundingClientRect().right - edge) };
      })
      .filter((x) => x.by > 1)
      .map((x) => x.el.className + " '" + x.el.textContent.trim().slice(0, 20) + "' +" + x.by)`;
    // What in an open session reaches past its pane, and is not cut by a box of its own inside it, and by how much
    const panelPast = `[".sp-top", ".sp"].flatMap((x) => {
      const top = document.querySelector(x);
      const box = top.parentElement;
      const edge = box.getBoundingClientRect().left + box.clientLeft + box.clientWidth;
      const out = [];
      for (const el of [top, ...top.querySelectorAll("*")]) {
        const r = el.getBoundingClientRect();
        if (!r.width || r.right <= edge + 1) continue;
        let clipped = false;
        for (let p = el.parentElement; p && p !== box; p = p.parentElement) {
          if (getComputedStyle(p).overflowX !== "visible") clipped = true;
        }
        if (clipped || out.some((o) => o.el.contains(el))) continue;
        out.push({ el, by: Math.round(r.right - edge) });
      }
      return out.map((o) => o.el.className + " '" + o.el.textContent.trim().slice(0, 20) + "' +" + o.by);
    })`;
    // Gateway keys in the request log cut narrower than their cap
    const keysBelowCap = `(() => {
      const cut = [...document.querySelectorAll("tr.req-row td.cell-name .clip")].filter((el) => el.scrollWidth > el.clientWidth);
      if (!cut.length) return ["no key is cut"];
      return cut
        .filter((el) => el.getBoundingClientRect().width < parseFloat(getComputedStyle(el).maxWidth) - 1)
        .map((el) => "'" + el.textContent.trim().slice(0, 20) + "' " + Math.round(el.getBoundingClientRect().width));
    })()`;
    try {
      for (const width of [820, 1000, 1280]) {
        await setViewport(width, 800, false);
        for (const q of [
          "view=usage&period=7d",
          "view=analysis&period=7d",
          "view=analysis&period=7d&cols=none",
          "view=analysis&period=7d&rows=callerKey&cols=model",
          "view=analysis&period=7d&vs=week",
          "view=requests&period=7d&mode=sessions",
          "view=requests&period=7d&mode=records",
          "view=requests&period=7d&mode=live",
          "view=accounts&period=7d",
          "view=anomalies&period=7d",
          "view=ai",
        ]) {
          await goto(
            `http://127.0.0.1:${pluginPort}/?${q}&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}&bc=${encodeURIComponent(BC)}`,
          );
          await waitFor(() =>
            evalIn<boolean>(
              `(() => { const s = document.querySelector(".view-stage"); return Boolean(s && s.offsetHeight > 120 && !document.querySelector("[aria-busy=true]")); })()`,
            ),
          );
          assert.deepEqual(await evalIn<string[]>(overflowing), [], `${width} ${q}`);
          assert.deepEqual(await evalIn<string[]>(spilled), [], `${width} ${q}`);
          assert.deepEqual(await evalIn<string[]>(untitled), [], `${width} ${q}`);
          if (q.endsWith("mode=live")) assert.deepEqual(await evalIn<string[]>(wrapped), [], `${width} ${q}`);
          if (q.startsWith("view=usage")) {
            assert.deepEqual(await evalIn<string[]>(cutComparisons), [], `${width}`);
            assert.deepEqual(await evalIn<string[]>(splitPairs), [], `${width}`);
          }
          if (q.endsWith("mode=sessions") && width >= 1000) {
            assert.ok((await evalIn<number>(sessionsScroll)) <= 1, `${width}: the session table scrolls`);
          }
          if (q.endsWith("mode=sessions")) {
            // The same with the long session open, beside the list from 1000px and in its place below, every fold open.
            await evalIn(`document.querySelector('[data-sess-row="${session}"]').click()`);
            await waitFor(() =>
              evalIn<boolean>(
                `Boolean(document.querySelector(".sp .sp-item")) && document.querySelector(".sp").getAttribute("aria-busy") === "false"`,
              ),
            );
            await evalIn(`document.querySelectorAll(".sp .sp-fold-line, .sp .sp-toggle").forEach((b) => b.click())`);
            await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".sp .sp-fold.open").length >= 2`));
            const open = `${width} ${q} with a session open`;
            assert.deepEqual(await evalIn<string[]>(overflowing), [], open);
            assert.deepEqual(await evalIn<string[]>(spilled), [], open);
            assert.deepEqual(await evalIn<string[]>(untitled), [], open);
            assert.deepEqual(await evalIn<string[]>(panelPast), [], open);
            if (width >= 1000) assert.ok((await evalIn<number>(sessionsScroll)) <= 1, `${open}: the list scrolls`);
          }
          if (q.endsWith("mode=records") && width === 1280) {
            assert.deepEqual(await evalIn<string[]>(keysBelowCap), [], `${width}: gateway keys below their cap`);
          }
        }
        await goto(
          `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=zh&theme=dark&tk=${encodeURIComponent(DARK_TK)}&bc=${encodeURIComponent(BC)}`,
        );
        await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".kpi-vs").length > 0`));
        assert.deepEqual(await evalIn<string[]>(cutComparisons), [], `${width} zh`);
        assert.deepEqual(await evalIn<string[]>(splitPairs), [], `${width} zh`);
      }

      // At 1000px the long key name in the trend ranking is cut; its cost and share stay in view.
      await setViewport(1000, 800, false);
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
      );
      const ranked = await waitFor(() =>
        evalIn<{ cut: boolean; title: string; figures: boolean } | null>(`(() => {
          const name = [...document.querySelectorAll("#trend-ranking .quota-name")].find((n) => n.textContent.includes("ci-runner"));
          if (!name) return null;
          const n = name.closest(".quota").querySelector(".quota-n").getBoundingClientRect();
          return { cut: name.scrollWidth > name.clientWidth, title: name.title, figures: n.right <= name.closest(".subscription-card").getBoundingClientRect().right };
        })()`),
      );
      assert.deepEqual(ranked, { cut: true, title: keyName, figures: true });

      // At 820px the cooling-down account's chip is cut to its card; its title names the account whole.
      await setViewport(820, 800, false);
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=requests&period=7d&mode=live&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
      );
      const badge = await waitFor(() =>
        evalIn<{ cut: boolean; title: string } | null>(`(() => {
          const b = document.querySelector(".acct-stats .cooldowns .acct-chip");
          const v = b?.querySelector(".v");
          return v && { cut: v.scrollWidth > v.clientWidth, title: b.title };
        })()`),
      );
      assert.equal(badge.cut, true);
      assert.ok(badge.title.startsWith(`anthropic@${account} · `), badge.title);
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      magpieStub.hasAdmin = false;
      magpieStub.lifted = {};
      magpieStub.routes = [];
      ledger.drop(now - 3 * 3600_000, now, routeIn(9300, 9312));
      ledger.drop(now - 10 * 86400_000, now - 7 * 86400_000, routeIn(20000, 21200));
    }
  });

  test("a row opened in any table leaves the table as it was, its columns' widths, its width and whether its box scrolls, from a phone to 1280px, with details far longer than the page is wide, which stay in the table's box", async () => {
    assert.ok(ledger && magpieStub);
    clearErrors();
    const now = Date.now();
    const longPath = `/private/tmp/workspaces/a-very-long-monorepo-name/packages/a-deeply-nested-package/src/generated/handlers/${"segment-".repeat(8)}routing-layer.test.ts`;
    const longModel = "claude-sonnet-5-5-20261101-extended-context-preview-with-a-much-longer-build-suffix";
    const account = `someone.with.a.very.long.account.name.${"x".repeat(40)}@example-company-holdings-international.com`;
    const unbroken = `upstream_overloaded:${"0123456789abcdef".repeat(12)}`;
    const extra: RawRequestRow[] = Array.from({ length: 12 }, (_, i) => ({
      ...makeMockRows()[0],
      t: new Date(now - (1 + i) * 60_000).toISOString(),
      route_id: 9800 + i,
      callerKeyId: "k-open-rows",
      callerKeyName: "open-rows-key",
      providerAccount: account,
      agent: `claude-code/2.1.0 (headless; ${"a nightly refactor batch for the shared platform monorepo; ".repeat(3)})`,
      model: `${longModel}-${i % 3}`,
      req: `${longModel}-requested`,
      session: `sess-${"9f8e7d6c5b4a".repeat(8)}`,
      cost: 2,
      status: i % 6 ? 529 : 200,
      err: i % 6 ? unbroken : undefined,
    }));
    ledger.merge(extra);
    magpieStub.routes = [
      {
        id: 9900,
        time: new Date(now - 30_000).toISOString(),
        done: true,
        status: 529,
        ms: 1800,
        callerKey: "k-open-rows",
        callerKeyName: "open-rows-key",
        agent: "claude-code/2.1.0",
        model: longModel,
        provider: "anthropic",
        folder: "/Users/someone/projects/a-very-long-monorepo-name/packages/a-deeply-nested-package",
        session: `sess-${"9f8e7d6c5b4a".repeat(8)}`,
        error: unbroken,
        order: [{ provider: "anthropic", who: account, used: 42 }],
        left: Array.from({ length: 3 }, (_, i) => ({ provider: "anthropic", who: `${i}.${account}`, used: 90 })),
        prompt: {
          tokens: 180_000,
          window: 1_000_000,
          turns: 12,
          parts: [
            {
              kind: "files",
              tokens: 120_000,
              items: Array.from({ length: 4 }, (_, i) => ({ name: `${longPath}.${i}`, tokens: 30_000 - i })),
            },
            { kind: "tools", tokens: 40_000, items: [{ name: `mcp__${"long_tool_name_".repeat(8)}`, tokens: 40_000 }] },
          ],
        },
      },
    ];
    const tables: [string, string, string][] = [
      ["view=requests&period=7d&mode=live", "tr.req-row", "open-rows-key"],
      ["view=requests&period=7d&mode=records", "tr.req-row", "open-rows-key"],
      ["view=usage&period=7d", "#key-tbody tr[aria-expanded]", "open-rows-key"],
    ];
    // The table holding the row: its header cells' widths, its width, and how far its box and the page scroll sideways
    const shape = (row: string) => `(() => {
      const table = ${row}.closest("table");
      const box = table.closest(".scroll");
      const w = (e) => Math.round(e.getBoundingClientRect().width);
      return {
        ths: [...table.tHead.rows[0].cells].map(w),
        table: w(table),
        box: box.scrollWidth - box.clientWidth,
        page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    })()`;
    // What in the open row's details reaches past the table's box and is not cut by a box of its own in them
    const pastBox = `(() => {
      const td = document.querySelector("tr.sub > td");
      const edge = td.closest(".scroll").getBoundingClientRect().right;
      const out = [];
      for (const el of td.querySelectorAll("*")) {
        const r = el.getBoundingClientRect();
        if (!r.width || r.right <= edge + 1) continue;
        let clipped = false;
        for (let p = el.parentElement; p && p !== td; p = p.parentElement) {
          if (getComputedStyle(p).overflowX !== "visible") clipped = true;
        }
        if (!clipped && !out.some((o) => o.contains(el))) out.push(el);
      }
      return out.map((el) => el.tagName + "." + el.className + " '" + el.textContent.trim().slice(0, 30) + "'");
    })()`;
    try {
      for (const width of [390, 600, 820, 1000, 1280]) {
        await setViewport(width, 800, width < 600);
        for (const [q, rowSel, mark] of tables) {
          const at = `${width} ${q}`;
          await goto(`http://127.0.0.1:${pluginPort}/?${q}&lang=en&theme=light`);
          const row = `[...document.querySelectorAll(${JSON.stringify(rowSel)})].find((r) => r.textContent.includes(${JSON.stringify(mark)}))`;
          await waitFor(() => evalIn<boolean>(`Boolean(${row}) && !document.querySelector("[aria-busy=true]")`));
          const before = await evalIn<{ ths: number[]; table: number; box: number; page: number }>(shape(row));
          await evalIn(`${row}.click()`);
          await waitFor(() =>
            evalIn<boolean>(
              `Boolean(document.querySelector("tr.sub > td > *")) && !document.querySelector("[aria-busy=true]")`,
            ),
          );
          await new Promise((r) => setTimeout(r, 100));
          const after = await evalIn<typeof before>(shape(row));
          assert.equal(after.ths.length, before.ths.length, at);
          assert.ok(
            after.ths.every((w, i) => Math.abs(w - before.ths[i]) <= 1) && Math.abs(after.table - before.table) <= 1,
            `${at}: columns ${JSON.stringify(before)} -> ${JSON.stringify(after)}`,
          );
          assert.deepEqual(await evalIn<string[]>(pastBox), [], at);
          assert.ok(
            after.box <= before.box + 1 && after.page <= 1,
            `${at}: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`,
          );
          if (after.box > 1) {
            // A wide table scrolled to its last column: the details stay in the box's view from its padding on the
            // left, clear of its fade on the right, and the bar under the table scrolls as far as the box, which
            // nothing in the rows makes wider than the table.
            const kept = await evalIn<{ left: number; right: number; range: number[] }>(`(async () => {
              const td = document.querySelector("tr.sub > td");
              const box = td.closest(".scroll");
              box.scrollLeft = box.scrollWidth;
              await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
              const b = box.getBoundingClientRect();
              const d = td.firstElementChild.getBoundingClientRect();
              const bar = box.parentElement.querySelector(":scope > .hscroll");
              return {
                left: Math.round(d.left - b.left - parseFloat(getComputedStyle(box).paddingLeft)),
                right: Math.round(b.right - d.right),
                range: [box.scrollWidth - box.clientWidth, bar.scrollWidth - bar.clientWidth],
              };
            })()`);
            assert.ok(
              Math.abs(kept.left) <= 1 && kept.right >= 31 && Math.abs(kept.range[0] - kept.range[1]) <= 1,
              `${at}: ${JSON.stringify(kept)}`,
            );
          }
        }
      }

      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      magpieStub.routes = [];
      ledger.drop(now - 3 * 3600_000, now, routeIn(9800, 9812));
    }
  });

  test("a table's first column stays in the flow until the table scrolls sideways, then holds the box's left edge from the frame of that scroll on, its header copy's too", async () => {
    await setViewport(820, 800, false);
    clearErrors();
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=analysis&period=7d&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .tbl > .tbl-head"))`));
    // Whatever the data, a table wider than its card
    await evalIn(`document.querySelector(".view-stage .tbl > .scroll > table").style.minWidth = "1400px"`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .tbl.wide > .hscroll"))`));
    // The first cells of the rows and of the header copy: how they are placed, and how far from the box's left edge
    const firsts = `(() => {
      const tbl = document.querySelector(".view-stage .tbl.wide");
      const box = tbl.querySelector(":scope > .scroll");
      const cells = [
        ...box.querySelectorAll(":scope > table > * > tr:not(.sub, .empty-row) > :first-child"),
        tbl.querySelector(":scope > .tbl-head thead tr > :first-child"),
      ];
      const edge = box.getBoundingClientRect().left;
      return {
        moreLeft: tbl.classList.contains("more-left"),
        position: [...new Set(cells.map((c) => getComputedStyle(c).position))],
        offset: [...new Set(cells.map((c) => Math.round(c.getBoundingClientRect().left - edge)))],
      };
    })()`;
    const inFlow = { moreLeft: false, position: ["static"], offset: [0] };
    const held = { moreLeft: true, position: ["sticky"], offset: [0] };
    assert.deepEqual(await evalIn(firsts), inFlow);
    // Taken in the first frame after a scroll, before the page renders again. The scroll waits two frames for the
    // header copy and the bar to have followed the last one.
    const afterScroll = (scroller: string, x: number) =>
      evalIn(`new Promise((done) => {
        requestAnimationFrame(() => requestAnimationFrame(() => {
          document.querySelector(${JSON.stringify(scroller)}).scrollLeft = ${x};
          requestAnimationFrame(() => done(${firsts}));
        }));
      })`);
    assert.deepEqual(await afterScroll(".view-stage .tbl.wide > .scroll", 240), held, "scrolled in its box");
    assert.deepEqual(await afterScroll(".view-stage .tbl.wide > .scroll", 0), inFlow, "scrolled back");
    assert.deepEqual(await afterScroll(".view-stage .tbl.wide > .hscroll", 240), held, "scrolled by the window's bar");
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("on a phone a stuck first column covers the box's padding beside it with its row's shade, and holds its place at rest", async () => {
    assert.ok(cdp);
    await setViewport(390, 844, true);
    clearErrors();
    await goto(`http://127.0.0.1:${pluginPort}/?view=requests&period=7d&mode=records&${darkTheme}`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .tbl > .tbl-head"))`));
    // Whatever the data, a table wider than its card
    await evalIn(`document.querySelector(".view-stage .tbl > .scroll > table").style.minWidth = "1400px"`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .tbl.wide > .hscroll"))`));
    await evalIn(
      `window.scrollTo(0, document.querySelector(".view-stage .tbl.wide").getBoundingClientRect().top + scrollY - 120)`,
    );
    // Each shown row's first cell, the header copy's too: how far from the box's left edge, what shows in the box's
    // padding beside it, and whether the shade there is the cell's
    const firsts = `(() => {
      const tbl = document.querySelector(".view-stage .tbl.wide");
      const box = tbl.querySelector(":scope > .scroll");
      const b = box.getBoundingClientRect();
      const pad = parseFloat(getComputedStyle(box).paddingLeft);
      const cells = [
        ...box.querySelectorAll(":scope > table > tbody > tr:not(.sub, .empty-row) > :first-child"),
        tbl.querySelector(":scope > .tbl-head thead tr > :first-child"),
      ].filter((c) => {
        const r = c.getBoundingClientRect();
        return r.top >= 0 && r.bottom <= innerHeight;
      });
      return {
        pad,
        moreLeft: tbl.classList.contains("more-left"),
        offset: [...new Set(cells.map((c) => Math.round(c.getBoundingClientRect().left - b.left)))],
        strip: [...new Set(cells.map((c) => {
          const r = c.getBoundingClientRect();
          const hit = document.elementFromPoint(b.left + pad / 2, r.top + r.height / 2);
          return c === hit || c.contains(hit) ? "its first cell" : (hit?.tagName || "") + "." + (hit?.className || "");
        }))],
        shade: [...new Set(cells.map((c) => getComputedStyle(c, "::before").backgroundColor === getComputedStyle(c).backgroundColor))],
      };
    })()`;
    const atRest = await evalIn<{ pad: number; moreLeft: boolean; offset: number[] }>(firsts);
    assert.equal(atRest.pad, 4, "the box's side padding on a phone");
    assert.deepEqual([atRest.moreLeft, atRest.offset], [false, [4]], "at rest");
    await evalIn(`document.querySelector(".view-stage .tbl.wide > .scroll").scrollLeft = 240`);
    await waitFor(() =>
      evalIn<boolean>(`document.querySelector(".view-stage .tbl.wide").classList.contains("more-left")`),
    );
    assert.deepEqual(await evalIn(firsts), {
      pad: 4,
      moreLeft: true,
      offset: [4],
      strip: ["its first cell"],
      shade: [true],
    });
    // A hovered row's shade and a picked row's reach the padding as well
    const shadeOf = (row: string) =>
      evalIn<{ strip: string; cell: string; plain: string }>(`(() => {
        const c = ${row}.firstElementChild;
        const rows = [...document.querySelectorAll(".view-stage .tbl.wide > .scroll tr.req-row")];
        return {
          strip: getComputedStyle(c, "::before").backgroundColor,
          cell: getComputedStyle(c).backgroundColor,
          plain: getComputedStyle(rows[2].firstElementChild).backgroundColor,
        };
      })()`);
    const second = `document.querySelectorAll(".view-stage .tbl.wide > .scroll tr.req-row")[1]`;
    const y = await evalIn<number>(
      `(() => { const r = ${second}.getBoundingClientRect(); return r.top + r.height / 2; })()`,
    );
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 200, y }, pageSession);
    const hovered = await shadeOf(second);
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 }, pageSession);
    await evalIn(`document.querySelector(".view-stage .tbl.wide > .scroll tr.req-row").click()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage tr.req-row.picked"))`));
    const picked = await shadeOf(`document.querySelector(".view-stage tr.req-row.picked")`);
    for (const [name, x] of [
      ["hovered", hovered],
      ["picked", picked],
    ] as const) {
      assert.equal(x.strip, x.cell, `a ${name} row's shade beside its first cell: ${JSON.stringify(x)}`);
      assert.notEqual(x.cell, x.plain, `a ${name} row has a shade of its own: ${JSON.stringify(x)}`);
    }
    await evalIn(`document.querySelector(".view-stage .tbl.wide > .scroll").scrollLeft = 0`);
    await waitFor(() =>
      evalIn<boolean>(`!document.querySelector(".view-stage .tbl.wide").classList.contains("more-left")`),
    );
    assert.deepEqual(
      await evalIn(`(() => {
        const c = document.querySelector(".view-stage .tbl.wide > .scroll tr.req-row > :first-child");
        return [getComputedStyle(c).position, getComputedStyle(c, "::before").content];
      })()`),
      ["static", "none"],
      "back at rest the column is in the flow again",
    );
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  /* ------------------------------ Account aliases ------------------------------ */

  test("an account with an alias shows by it on Requests, Analysis, Failures and Usage with its own name in the tooltip, at 1316 and 390px in English and Chinese, is picked as a filter by its alias, and the filter outlasts an alias change", async () => {
    assert.ok(ledger && magpieStub);
    const stub = magpieStub;
    clearErrors();
    const now = Date.now();
    const RAW = "e2e-ann@example.com";
    const ID = `anthropic/${RAW}`;
    const named = (label: string): AccountRecord[] => [
      { provider: "anthropic", kind: "account", id: "ann1", pin: "anthropic/ann1", user: RAW, label, on: true },
    ];
    const rows: RawRequestRow[] = Array.from({ length: 6 }, (_, i) => ({
      ...makeMockRows()[0],
      t: new Date(now - (15 + i * 10) * 60_000).toISOString(),
      route_id: 72000 + i,
      providerAccount: RAW,
      session: "",
      cost: 3,
    }));
    rows.push({
      ...makeMockRows()[0],
      t: new Date(now - 5 * 60_000).toISOString(),
      route_id: 72010,
      providerAccount: RAW,
      session: "",
      status: 401,
      err: "Failed to authenticate: OAuth token revoked. Please log in again or contact your administrator.",
      in: 0,
      out: 0,
      cache_read: 0,
      cache_write: 0,
      cost: 0,
    });
    /** Page expression: the visible elements showing `name` whole, with their tooltips. */
    const shownAs = (sel: string, name: string) =>
      evalIn<{ text: string; title: string }[]>(`[...document.querySelectorAll(${JSON.stringify(sel)})]
        .filter((el) => el.getClientRects().length && el.textContent.includes(${JSON.stringify(name)}))
        .map((el) => ({ text: el.textContent.trim(), title: el.getAttribute("title") || "" }))`);
    const rawOnScreen = () => evalIn<boolean>(`document.body.innerText.includes(${JSON.stringify(RAW)})`);
    const setValue = (sel: string, value: string) =>
      evalIn(`(() => {
        const el = document.querySelector(${JSON.stringify(sel)});
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, ${JSON.stringify(value)});
        el.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
    const options = () =>
      evalIn<{ name: string; title: string }[]>(
        `[...document.querySelectorAll(".filter-pop li[role=option] .name")].map((x) => ({ name: x.textContent, title: x.getAttribute("title") || "" }))`,
      );
    try {
      ledger.merge(rows);
      for (const [width, mobile] of [
        [1316, false],
        [390, true],
      ] as const) {
        await setViewport(width, 844, mobile);
        for (const lang of ["en", "zh"]) {
          stub.accountList = named("Ann desk");
          const at = `${width} ${lang}`;
          const page = (q: string) => `http://127.0.0.1:${pluginPort}/?${q}&period=today&lang=${lang}&theme=light`;
          const check = async (where: string, sel: string, name: string) => {
            const seen = await waitFor(async () => {
              const list = await shownAs(sel, name);
              return list.length ? list : null;
            });
            for (const x of seen) assert.ok(x.title.includes(RAW), `${at} ${where}: ${JSON.stringify(x)}`);
            assert.equal(await rawOnScreen(), false, `${at} ${where}: the email shows beside its alias`);
          };

          if (mobile) {
            // A phone leaves the account out of a record's row; the opened row gives it among the figures it hides.
            await goto(page(`view=requests&mode=records&account=${encodeURIComponent(ID)}`));
            await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".req-row"))`));
            await evalIn(`document.querySelector(".req-row").click()`);
            const fig = await waitFor(async () => {
              const list = await shownAs(".phone-figs dd", "Ann desk");
              return list.length ? list : null;
            });
            assert.deepEqual(
              fig.map((x) => x.text),
              ["Anthropic · Ann desk"],
              `${at} the opened record's figures`,
            );
            const tips = await shownAs(".phone-figs dd [title]", "Ann desk");
            assert.ok(tips.length && tips.every((x) => x.title.includes(RAW)), `${at} ${JSON.stringify(tips)}`);
          } else {
            await goto(page("view=requests&mode=records"));
            await check("records", ".req-row [title]", "Ann desk");
          }
          await goto(page("view=analysis&rows=account&cols=none"));
          await check("analysis rows", ".aa-name .aa-link", "Ann desk");
          await goto(page("view=anomalies"));
          await check("needs-you item", ".fail-item .fi-who, .fail-item .fi-who-narrow", "Anthropic · Ann desk");
          await goto(page("view=usage&td=account"));
          await check("trend ranking", ".ranking .quota-name", "Ann desk");

          // Picked from Analysis's filters by its alias, and found by its own name too.
          await goto(page("view=analysis&rows=account&cols=none"));
          await waitFor(() =>
            evalIn<boolean>(
              `Boolean(document.querySelector('.view-bar .filter-btn[aria-haspopup="dialog"]:not([data-filter])'))`,
            ),
          );
          await evalIn(
            `document.querySelector('.view-bar .filter-btn[aria-haspopup="dialog"]:not([data-filter])').click()`,
          );
          const dim = say(lang, "Upstream account");
          await waitFor(() =>
            evalIn<boolean>(
              `[...document.querySelectorAll(".pop li[role=option]")].some((li) => li.querySelector(".name")?.textContent === ${JSON.stringify(dim)})`,
            ),
          );
          await evalIn(
            `[...document.querySelectorAll(".pop li[role=option]")].find((li) => li.querySelector(".name")?.textContent === ${JSON.stringify(dim)}).click()`,
          );
          await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".filter-pop input"))`));
          const only = [{ name: "Ann desk", title: `Ann desk · ${RAW}` }];
          const listed = async (query: string) => {
            await setValue(".filter-pop input", query);
            return waitFor(async () => {
              const list = await options();
              return list.length === 1 ? list : null;
            });
          };
          assert.deepEqual(await listed("e2e-ann"), only, `${at} by its own name`);
          assert.deepEqual(await listed("ann d"), only, `${at} by its alias`);
          await evalIn(`document.querySelector(".filter-pop li[role=option]").click()`);
          await evalIn(`document.querySelector(".filter-pop .fp-apply").click()`);
          await waitFor(() =>
            evalIn<boolean>(`new URLSearchParams(location.search).get("account") === ${JSON.stringify(ID)}`),
          );
          await check("filter chip", ".view-bar .chip", "Ann desk");

          // A saved address of the filter, opened after the alias changed in magpie.
          stub.accountList = named("Ann laptop");
          await goto(await evalIn<string>("location.href"));
          await check("filter chip after the alias changed", ".view-bar .chip", "Ann laptop");
          const after = await evalIn<{ account: string | null; rows: string[] }>(`({
            account: new URLSearchParams(location.search).get("account"),
            rows: [...document.querySelectorAll(".aa-table tbody .aa-name")].map((td) => td.textContent.trim()),
          })`);
          assert.deepEqual(after, { account: ID, rows: ["Ann laptop Anthropic"] }, at);
        }
      }
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      stub.accountList = null;
      ledger.drop(now - 3 * 3600_000, now + 60_000, routeIn(72000, 72100));
    }
  });

  test("on a phone a table's name column narrows at a switch in its header row, shown once the table scrolls sideways and while narrowed, its header row's copy in step, for every table and after a reload, and widens again", async () => {
    assert.ok(ledger && cdp);
    clearErrors();
    const now = Date.now();
    ledger.merge([...prefixedRows(now), ...analysisRows(48000, now)]);
    const KEY = "magpie-insights.narrowNames";
    const page = (q: string, lang = "en", theme = "light") =>
      `http://127.0.0.1:${pluginPort}/?${q}&period=7d&lang=${lang}&theme=${theme}&tk=${encodeURIComponent(theme === "light" ? LIGHT_TK : DARK_TK)}`;
    const overview = (lang = "en", theme = "light") => page("view=usage", lang, theme);
    const analysis = (lang = "en", theme = "light") => page("view=analysis&rows=model&cols=callerKey", lang, theme);
    /** The shown table whose first header reads `label`. */
    const find = (label: string) =>
      `[...document.querySelectorAll(".view-stage .tbl")].find((x) => x.offsetWidth && x.querySelector(":scope > .scroll > table > thead th")?.textContent.trim() === ${JSON.stringify(label)})`;
    type Look = {
      cut: boolean;
      shown: boolean;
      expanded: string | null;
      label: string | null;
      size: number[];
      hits: (boolean | string)[];
      knobInHead: boolean;
      knobGap: number;
      name: number;
      copy: number;
      cells: number[];
      aligned: boolean;
    };
    const look = (label: string) =>
      evalIn<Look>(`(() => {
        const tbl = ${find(label)};
        const box = tbl.querySelector(":scope > .scroll");
        const btn = tbl.querySelector(":scope > .name-fold-bar > .name-fold");
        const b = btn.getBoundingClientRect();
        const knob = btn.firstElementChild.getBoundingClientRect();
        const head = tbl.querySelector(":scope > .tbl-head").getBoundingClientRect();
        const own = [...box.querySelectorAll(":scope > table > thead th")].filter((th) => th.offsetWidth).map((th) => th.getBoundingClientRect());
        const copy = [...tbl.querySelectorAll(":scope > .tbl-head th")].filter((th) => th.offsetWidth).map((th) => th.getBoundingClientRect());
        const cx = b.left + b.width / 2;
        const cy = b.top + b.height / 2;
        return {
          cut: tbl.classList.contains("names-cut"),
          shown: getComputedStyle(btn).visibility === "visible",
          expanded: btn.getAttribute("aria-expanded"),
          label: btn.getAttribute("aria-label"),
          size: [Math.round(b.width), Math.round(b.height)],
          // a finger 20px off the knob's centre either way still lands on the switch
          hits: [[0, 0], [-20, 0], [20, 0], [0, -20], [0, 20]].map(([dx, dy]) => {
            const hit = document.elementFromPoint(cx + dx, cy + dy);
            return btn.contains(hit) || \`\${hit?.tagName}.\${hit?.className}\`;
          }),
          knobInHead: knob.top >= head.top - 0.5 && knob.bottom <= head.bottom + 0.5,
          // the knob lies within the name column, short of its right edge
          knobGap: Math.round(own[0].right - knob.right),
          name: Math.round(own[0].width),
          copy: Math.round(copy[0].width),
          cells: [...new Set([...box.querySelectorAll(":scope > table > tbody > tr:not(.sub, .empty-row) > td:first-child")].map((td) => Math.round(td.getBoundingClientRect().width)))],
          aligned: own.length === copy.length && own.every((r, i) => Math.abs(r.width - copy[i].width) < 1 && Math.abs(r.left - copy[i].left) < 1),
        };
      })()`);
    /**
     * Brings the table's top 240px below the screen's, its header row clear of the page's header, and scrolls it
     * sideways to `left`.
     */
    const place = (label: string, left: number) =>
      evalIn(`(() => {
        const tbl = ${find(label)};
        window.scrollBy(0, tbl.getBoundingClientRect().top - 240);
        tbl.querySelector(":scope > .scroll").scrollLeft = ${left};
      })()`);
    /** As `place`, then waits for the table to mark whether columns lie to its left. */
    const scrollTo = async (label: string, left: number) => {
      await place(label, left);
      await waitFor(() => evalIn<boolean>(`${find(label)}.classList.contains("more-left") === ${left > 0}`));
      await new Promise((r) => setTimeout(r, 100));
    };
    const ready = (label: string) =>
      waitFor(() => evalIn<boolean>(`Boolean(${find(label)}?.querySelector(":scope > .tbl-head"))`));
    const tapSwitch = async (label: string) => {
      const at = await evalIn<{ x: number; y: number }>(`(() => {
        const r = ${find(label)}.querySelector(":scope > .name-fold-bar > .name-fold").getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`);
      await tap(at.x, at.y);
    };
    try {
      await setViewport(390, 844, true);
      await fingers(true);
      await goto(overview());
      await evalIn(`localStorage.removeItem(${JSON.stringify(KEY)})`);
      await goto(overview());
      await ready("Model");

      // At the left edge the switch hides; scrolled sideways it shows, and stays once the scroll is over.
      await scrollTo("Model", 0);
      const rest = await look("Model");
      assert.deepEqual([rest.cut, rest.shown], [false, false], JSON.stringify(rest));
      await scrollTo("Model", 60);
      await new Promise((r) => setTimeout(r, 400));
      const wide = await look("Model");
      assert.deepEqual(
        [wide.shown, wide.expanded, wide.label, wide.knobInHead, wide.knobGap],
        [true, "true", "Narrow the name column", true, 2],
        JSON.stringify(wide),
      );
      assert.ok(
        wide.size.every((x) => x >= 44),
        `a finger's target: ${wide.size}`,
      );
      assert.deepEqual(wide.hits, [true, true, true, true, true], "nothing covers the switch's target");
      assert.ok(wide.name > 100, `the names show whole first: ${wide.name}`);

      // A tap narrows the column: the table's cells, its header row and the header row's copy alike.
      await tapSwitch("Model");
      await waitFor(async () => (await look("Model")).expanded === "false");
      const cut = await look("Model");
      assert.deepEqual(
        [cut.cut, cut.shown, cut.label, cut.knobInHead, cut.knobGap, cut.aligned],
        [true, true, "Show names in full", true, 2, true],
        JSON.stringify(cut),
      );
      assert.deepEqual([wide.name > 100, cut.name], [true, 80], `narrowed from ${wide.name} to ${cut.name}`);
      assert.deepEqual([cut.copy, cut.cells], [cut.name, [cut.name]], JSON.stringify(cut));
      assert.equal(await evalIn<string | null>(`localStorage.getItem(${JSON.stringify(KEY)})`), "1");
      // narrowed, it shows at the left edge too
      await scrollTo("Model", 0);
      assert.equal((await look("Model")).shown, true);

      // After a reload the column stays narrow, with its switch shown at the left edge.
      await goto(overview());
      await ready("Model");
      await scrollTo("Model", 0);
      const kept = await look("Model");
      assert.deepEqual(
        [kept.cut, kept.shown, kept.expanded, kept.copy],
        [true, true, "false", kept.name],
        JSON.stringify(kept),
      );
      assert.equal(kept.name, 80, "kept narrow");

      // The analysis table narrows too, its total and change held beside the narrowed names.
      await goto(analysis());
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-table.names-cut > .tbl-head"))`));
      const aa = await evalIn<{ name: number; pin: number; copy: number }>(`(() => {
        const tbl = document.querySelector(".aa-table");
        const th = tbl.querySelector(":scope > .scroll > table > thead th");
        return {
          name: Math.round(th.getBoundingClientRect().width),
          pin: Math.round(parseFloat(tbl.style.getPropertyValue("--aa-pin1"))),
          copy: Math.round(tbl.querySelector(":scope > .tbl-head th").getBoundingClientRect().width),
        };
      })()`);
      assert.deepEqual([aa.name, aa.pin, aa.copy], [80, 80, 80], "analysis");

      // A tap widens it again, everywhere, and at the left edge the switch hides once more.
      await goto(overview());
      await ready("Model");
      await scrollTo("Model", 0);
      await tapSwitch("Model");
      await waitFor(async () => (await look("Model")).expanded === "true");
      const back = await look("Model");
      assert.deepEqual(
        [back.cut, back.shown, back.label],
        [false, false, "Narrow the name column"],
        JSON.stringify(back),
      );
      assert.equal(back.name, wide.name);
      assert.equal(await evalIn<string | null>(`localStorage.getItem(${JSON.stringify(KEY)})`), null);

      // For the eye: Overview's model table and the analysis, whole and narrowed, light and dark, in both languages.
      for (const lang of ["en", "zh"]) {
        const model = say(lang, "Model");
        for (const theme of ["light", "dark"]) {
          for (const narrow of [false, true]) {
            const state = narrow ? "narrow" : "whole";
            await evalIn(
              narrow
                ? `localStorage.setItem(${JSON.stringify(KEY)}, "1")`
                : `localStorage.removeItem(${JSON.stringify(KEY)})`,
            );
            await goto(overview(lang, theme));
            await ready(model);
            // a narrowed table may fit its box, with nothing to scroll
            await place(model, 80);
            await new Promise((r) => setTimeout(r, 150));
            assert.equal((await look(model)).aligned, true, `${lang} ${theme} ${state}`);
            await shot(`name-fold-overview-390-${theme}-${lang}-${state}`);
            await goto(analysis(lang, theme));
            await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-table > .tbl-head"))`));
            await evalIn(`(() => {
              const tbl = document.querySelector(".aa-table");
              window.scrollBy(0, tbl.getBoundingClientRect().top - 240);
              tbl.querySelector(":scope > .scroll").scrollLeft = 80;
            })()`);
            await waitFor(() => evalIn<boolean>(`document.querySelector(".aa-table").classList.contains("more-left")`));
            await new Promise((r) => setTimeout(r, 100));
            await shot(`name-fold-analysis-390-${theme}-${lang}-${state}`);
          }
        }
      }
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      await evalIn(`localStorage.removeItem(${JSON.stringify(KEY)})`);
      await fingers(false);
      ledger.drop(now - 24 * 3600_000, now, routeIn(48000, 48288));
      dropPrefixed(now);
    }
  });
}
