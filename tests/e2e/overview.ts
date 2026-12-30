import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { AccountRecord } from "../../src/server/magpie.ts";
import { FILTERS } from "../../src/shared/constants.ts";
import { formatFilterValue } from "../../src/shared/filters.ts";
import type { HubData, HubEvent, NeedItem } from "../../src/shared/hub.ts";
import { type EventLink, eventLink, needLink } from "../../src/shared/hubText.ts";
import { ZH } from "../../src/shared/i18n-zh.ts";
import { threadNeeds } from "../../src/shared/needs.ts";
import type { AiThreadSummary } from "../../src/shared/types.ts";
import type { AccountsFixture } from "./accounts-fixture.ts";
import { LIGHT_TK, LOW_CONTRAST_TEXT } from "./fixtures.ts";
import {
  cdp,
  clearErrors,
  configStore,
  consoleErrors,
  evalIn,
  goto,
  ledger,
  magpieStub,
  pageErrors,
  pageSession,
  pluginPort,
  proxyPort,
  routeIn,
  setViewport,
  startPlugin,
  tmpDir,
  waitFor,
} from "./harness.ts";
import {
  analysisRows,
  dropFailures,
  failureRows,
  frameWhere,
  HELD,
  hubShown,
  hubUrl,
  planChange,
  say,
  shot,
  themes,
  withAccounts,
  withAdmin,
} from "./helpers.ts";

export function registerOverviewTests(): void {
  test("the automatic review: turned on from the strip, what it finds to do shows with how to do it, and all else waits behind one fold, by why; an item marked resolved goes there and comes back", async () => {
    clearErrors();
    const texts = (sel: string) =>
      evalIn<string[]>(`[...document.querySelectorAll(${JSON.stringify(sel)})].map((x) => x.innerText.trim())`);
    const press = (label: string) =>
      evalIn(
        `[...document.querySelectorAll(".hub-needs button")].find((b) => b.innerText.trim().startsWith(${JSON.stringify(label)})).click()`,
      );
    const todo = ".hub-needs > .hub-needs-items .hub-need-text";
    const advised = async () => (await texts(".hub-need-advice")).some((x) => x.startsWith("Do step 1"));
    const groups = () => texts(".hub-later h4");
    try {
      await withAccounts(async () => {
        await setViewport(1280, 800, false);
        await goto(hubUrl("view=overview&period=today&lang=en&theme=light&nm=1"));
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".hub-turn-on")) && ${hubShown}`));
        assert.equal(await advised(), false);
        await press("Let the AI judge");
        await waitFor(() => evalIn<boolean>(`document.getElementById("cfg-review")?.disabled === false`));
        await evalIn(`document.getElementById("cfg-review").click()`);
        await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("cfg-review-model"))`));
        await evalIn(`document.querySelector(".cfg-btn-pri").click()`);
        await waitFor(() => evalIn<boolean>(`!document.querySelector(".cfg-modal")`));
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".hub-look"))`));
        await press("Check again");
        await waitFor(advised);
        assert.ok((await groups()).includes("Harmless, says the AI"), `${await groups()}`);
        await waitFor(async () => /Checked by the AI/.test((await texts(".hub-ai"))[0]));
        assert.equal(await evalIn<string>(`document.querySelector(".hub-ai").title`), "1 request today, 2.3K tokens");
        await shot("overview-review-1280-light");

        const first = (await texts(todo))[0];
        await evalIn(`document.querySelector(".hub-needs > .hub-needs-items .hub-mark").click()`);
        await waitFor(async () => (await groups()).includes("You marked resolved"));
        assert.ok(!(await texts(todo)).includes(first));
        await evalIn(
          `[...document.querySelectorAll(".hub-mark")].find((b) => b.innerText.trim() === "Show again").click()`,
        );
        await waitFor(async () => (await texts(todo)).includes(first));

        // Folded, the strip holds only what there is to do.
        await evalIn(`document.querySelector(".hub-more").click()`);
        await waitFor(async () => !(await groups()).length);
        assert.deepEqual(await texts(".hub-ai"), []);
        await shot("overview-review-folded-1280-light");

        await setViewport(390, 844, true);
        await goto(hubUrl("view=overview&period=today&lang=en&theme=light&nm=1"));
        await waitFor(advised);
        const phone = await evalIn<{ over: number; marks: number[] }>(`({
        over: document.documentElement.scrollWidth - innerWidth,
        marks: [...document.querySelectorAll(".hub-mark")].map((b) => Math.round(b.getBoundingClientRect().height)),
      })`);
        assert.ok(phone.over <= 1 && phone.marks.every((h) => h >= 44), JSON.stringify(phone));
        await shot("overview-review-390-light");
        assert.deepEqual(pageErrors, []);
        assert.deepEqual(consoleErrors, []);
      });
    } finally {
      configStore.save({ review: false });
      await setViewport(1280, 800, false);
    }
  });

  test("an address without a view or naming Overview opens the hub; one of the former Overview page opens Usage with every parameter kept and then reads view=usage; Back comes back to it, and the old page's remembered tab restores on Usage", async () => {
    clearErrors();
    await setViewport(1280, 800, false);
    const base = `http://127.0.0.1:${pluginPort}/?lang=en&theme=light&period=7d`;
    const usageShown = `document.querySelector('.ptabs [aria-selected="true"]')?.id === "tab-usage" && Boolean(document.querySelector(".view-stage .kpi-card"))`;
    const keyDetail = `[...document.querySelectorAll(".view-stage .subscription-card b")].some((b) => b.textContent === "Accounts used")`;
    for (const extra of ["", "&view=overview"]) {
      await goto(`${base}${extra}`);
      await waitFor(() =>
        evalIn<boolean>(
          `document.querySelector('.ptabs [aria-selected="true"]')?.id === "tab-overview" && ${hubShown}`,
        ),
      ).catch(() => assert.fail(`${extra || "no view"}: not the hub`));
    }
    for (const [extra, shown] of [
      ["open=k1", `Boolean(document.querySelector('#key-tbody tr[aria-expanded="true"]'))`],
      ["trend=agent", "true"],
      ["td=model", "true"],
      ["ks=calls:a", "true"],
      ["callerKey=k1", keyDetail],
      ["model=claude-opus-5-5", "true"],
    ]) {
      await goto(`${base}&view=overview&${extra}`);
      await waitFor(() => evalIn<boolean>(`${usageShown} && ${shown}`)).catch(() => assert.fail(`${extra}: not Usage`));
      const q = new URLSearchParams(await evalIn<string>("location.search"));
      assert.equal(q.get("view"), "usage", extra);
      const [k, v] = extra.split("=");
      assert.equal(q.get(k), v, `${extra}: ${q}`);
      assert.equal(q.get("period"), "7d", `${extra}: ${q}`);
    }

    // The key detail's address, left for Analysis and come back to
    await goto(`${base}&view=overview&callerKey=k1`);
    await waitFor(() => evalIn<boolean>(`${usageShown} && ${keyDetail}`));
    await evalIn(`document.querySelector("#tab-analysis").click()`);
    await waitFor(() => evalIn<boolean>(`new URLSearchParams(location.search).get("view") === "analysis"`));
    await evalIn(`document.querySelector('.head-steps [aria-label="Back"]').click()`);
    await waitFor(() => evalIn<boolean>(`${usageShown} && ${keyDetail}`));

    // Parameters the old page left in the tab memory
    await goto(`${base}&view=analysis&m=${encodeURIComponent(JSON.stringify({ overview: "td=model" }))}`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .aa-table"))`));
    await evalIn(`document.querySelector("#tab-usage").click()`);
    await waitFor(() => evalIn<boolean>(usageShown));
    const back = new URLSearchParams(await evalIn<string>("location.search"));
    assert.deepEqual([back.get("view"), back.get("td")], ["usage", "model"]);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  /**
   * Puts the accounts of failureRows in magpie's account list: an account signed in to that the list leaves out counts
   * as removed, its item as closed and its Accounts row as hidden.
   */
  const listFailing = (fx: AccountsFixture): void => {
    for (const user of [HELD, "acct-y@example.com"])
      fx.accounts.push({ provider: "claude-code", kind: "account", user, label: user, on: true } as AccountRecord);
  };

  /** The page state the hub's document was served with. */
  const servedState = <T>(): Promise<T> => evalIn<T>(`JSON.parse(document.getElementById("state").textContent)`);
  /** Page expression: the items the served hub lists, AI threads with cards waiting among them. */
  /** How many items ask something of the reader, and how many do not. */
  const needCounts = `(() => {
    const s = JSON.parse(document.getElementById("state").textContent);
    const cards = (s.aiMeta?.threads || []).filter((x) => x.pending > 0).length;
    const todo = s.data.needs.filter((x) => x.level === "danger").length;
    return { todo: todo + cards, later: s.data.needs.length - todo };
  })()`;

  test("the hub opens by default and at view=overview, at 1316 and 390px in Chinese and English, light and dark: what needs you first, right now, then its panels, the spend and the events in a column of their own; no filters, Copy CSV or table; one screen at 1316px, one column on a phone with every link a finger's size; text on the tinted strip readable", async () => {
    assert.ok(ledger && cdp);
    clearErrors();
    const now = Date.now();
    await withAccounts(async (fx) => {
      listFailing(fx);
      assert.ok(ledger);
      ledger.merge(failureRows(now));
      try {
        for (const [width, height, mobile] of [
          [1316, 900, false],
          [390, 844, true],
        ] as const) {
          await setViewport(width, height, mobile);
          for (const [theme, tk] of themes) {
            for (const lang of ["zh", "en"]) {
              const at = `${width} ${theme} ${lang}`;
              // The first opens without a view, the rest name the hub's.
              await goto(
                hubUrl(
                  `${width === 1316 && theme === "light" && lang === "zh" ? "" : "view=overview&"}lang=${lang}&${tk}`,
                ),
              );
              await waitFor(() => evalIn<boolean>(hubShown)).catch(() => assert.fail(`${at}: no hub`));
              const page = await evalIn<{
                tab: string;
                order: string[];
                panels: string[];
                cut: string[];
                columns: number;
                causes: boolean;
                filters: number;
                copy: boolean;
                breakdown: number;
                head: string;
                items: number;
                more: string;
                tint: string;
                height: number;
                lastBottom: number;
                overflow: number;
              }>(`(() => {
                const q = (s) => document.querySelector(s);
                const top = (el) => el.getBoundingClientRect().top;
                const parts = [".hub-needs", ".hub-now", ".hub-usage"].map(q);
                const panels = [...document.querySelectorAll(".hub .hub-panel")];
                const byColumn = [...panels].sort((a, b) => a.closest(".hub-side, .hub-main").getBoundingClientRect().left - b.closest(".hub-side, .hub-main").getBoundingClientRect().left || top(a) - top(b) || a.getBoundingClientRect().left - b.getBoundingClientRect().left);
                return {
                  tab: q('.ptabs [aria-selected="true"]').id,
                  order: parts.map((el) => el.className.split(" ")[0] + "@" + Math.round(top(el))),
                  panels: byColumn.map((p) => p.querySelector(".hub-head b").textContent),
                  cut: panels.map((p) => p.querySelector(".hub-head b")).filter((b) => b.scrollWidth > b.clientWidth).map((b) => b.textContent),
                  columns: new Set(panels.map((p) => Math.round(p.getBoundingClientRect().left))).size,
                  causes: Boolean(JSON.parse(document.getElementById("state").textContent).data.causes?.list.length),
                  filters: document.querySelectorAll(".view-stage .view-bar .filter-btn, .view-stage .view-bar .chip").length,
                  copy: Boolean(q("header.bar [data-export]")),
                  breakdown: document.querySelectorAll(".hub .segs:not(.hub-switch), .hub table, .hub .ranking").length,
                  head: q(".hub-needs-head b")?.textContent || "",
                  items: document.querySelectorAll(".hub-need").length,
                  more: q(".hub-more")?.textContent || "",
                  tint: q(".hub-needs").className,
                  height: document.documentElement.scrollHeight,
                  lastBottom: Math.max(...panels.map((p) => p.getBoundingClientRect().bottom)),
                  overflow: document.documentElement.scrollWidth - innerWidth,
                };
              })()`);
              assert.equal(page.tab, "tab-overview", at);
              // The hub's answers carry no filter option lists; the page draws it from what it has.
              assert.equal(
                await evalIn<boolean>(`"lists" in JSON.parse(document.getElementById("state").textContent)`),
                false,
                at,
              );
              const tops = page.order.map((x) => Number(x.split("@")[1]));
              assert.ok(tops[0] < tops[1] && tops[1] < tops[2], `${at}: ${page.order}`);
              const names = [
                "Usage",
                ...(page.causes ? ["Why the cost changed"] : []),
                "Sessions",
                "Accounts",
                "Failures & retries",
                "Gateway keys",
                "Top costs",
                "Recent events",
              ];
              assert.deepEqual(
                page.panels,
                names.map((x) => say(lang, x)),
                at,
              );
              assert.deepEqual(page.cut, [], `${at}: panel names cut short`);
              assert.equal(page.columns, mobile ? 1 : 3, at);
              assert.equal(page.filters, 0, `${at}: filter controls`);
              assert.equal(page.copy, false, `${at}: Copy CSV`);
              assert.equal(page.breakdown, 0, `${at}: a switch, table or ranking`);
              const { todo: n, later } = await evalIn<{ todo: number; later: number }>(needCounts);
              assert.ok(n > 1 && later > 1, `${at}: ${n} to do, ${later} not urgent`);
              assert.equal(page.head, lang === "zh" ? `现在需要你处理 ${n} 件` : `${n} things need you now`, at);
              assert.equal(page.items, Math.min(n, 3), at);
              const [zh, en] =
                n > 3
                  ? [`另有 ${n - 3 + later} 件 ▾`, `${n - 3 + later} more ▾`]
                  : [`${later} 件不用急 ▾`, `${later} not urgent ▾`];
              assert.equal(page.more, lang === "zh" ? zh : en, at);
              assert.match(page.tint, /\bdanger\b/, at);
              assert.ok(page.overflow <= 1, `${at}: ${page.overflow}px sideways`);
              if (!mobile) {
                assert.ok(page.lastBottom <= height, `${at}: the panels end at ${page.lastBottom}px`);
                const parts = await evalIn<string>(
                  `[...document.querySelectorAll("header.bar, .view-bar, .hub > *, .hub-grid > *, .hub-main > *, p.foot")].map((el) => el.className.split(" ")[0] + " " + Math.round(el.getBoundingClientRect().top) + "+" + Math.round(el.getBoundingClientRect().height)).join(", ")`,
                );
                assert.ok(page.height <= height, `${at}: the page is ${page.height}px tall: ${parts}`);
              } else {
                // Every button of the hub a finger's size, and the one a tap at its middle lands on.
                const small = await evalIn<string[]>(`(() => {
                  const out = [];
                  for (const b of document.querySelectorAll(".view-stage .hub button")) {
                    if (!b.getClientRects().length) continue;
                    b.scrollIntoView({ block: "center" });
                    const r = b.getBoundingClientRect();
                    const hit = b.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
                    if (r.height < 44 || !hit) out.push(b.className + " " + Math.round(r.height) + " " + hit);
                  }
                  scrollTo(0, 0);
                  return out;
                })()`);
                assert.deepEqual(small, [], at);
                await evalIn(`document.querySelector(".head-more").click()`);
                await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".page-menu button").length > 0`));
                const menu = await evalIn<string[]>(
                  `[...document.querySelectorAll(".page-menu button")].map((b) => b.textContent)`,
                );
                assert.ok(
                  menu.includes(say(lang, "Settings")) && !menu.includes(say(lang, "Copy CSV")),
                  `${at}: ${menu}`,
                );
                await evalIn(`document.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }))`);
              }
              assert.deepEqual(await evalIn<string[]>(LOW_CONTRAST_TEXT), [], at);
              await shot(`hub-${width}-${lang}-${theme}`);
            }
          }
        }

        // The fold opens the rest in place and closes again, and the address keeps it.
        await setViewport(1316, 900, false);
        await goto(hubUrl(`view=overview&lang=en&theme=light&tk=${encodeURIComponent(LIGHT_TK)}`));
        await waitFor(() => evalIn<boolean>(hubShown));
        const { todo, later } = await evalIn<{ todo: number; later: number }>(needCounts);
        await evalIn(`document.querySelector(".hub-more").click()`);
        await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".hub-need").length === ${todo + later}`));
        assert.equal(await evalIn<string>(`new URLSearchParams(location.search).get("nm")`), "1");
        assert.equal(await evalIn<string>(`document.querySelector(".hub-more").textContent`), "Show fewer ▴");
        await evalIn(`document.querySelector(".hub-more").click()`);
        await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".hub-need").length === ${Math.min(todo, 3)}`));
        assert.equal(await evalIn<string | null>(`new URLSearchParams(location.search).get("nm")`), null);
      } finally {
        dropFailures(now);
      }
    });
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("the hub: each needs-you item and each event opens the page it names, which shows it: the Failures item marked, an Accounts row opened, the cause, Usage of a new model, the AI thread; an account item of a range that has ended opens Accounts for today; each panel head opens its view", async () => {
    assert.ok(ledger);
    clearErrors();
    await setViewport(1316, 900, false);
    const now = Date.now();
    const look = `lang=en&theme=light&tk=${encodeURIComponent(LIGHT_TK)}`;
    interface Served {
      data: { needs: NeedItem[]; events: HubEvent[]; keys: { bars: { id: string }[] }; spend: HubData["spend"] };
      aiMeta?: { threads: AiThreadSummary[] };
    }
    /** Clicks the `i`th of `sel` on the hub opened anew at `q`, and waits for the view it leads to. */
    const follow = async (q: string, sel: string, i: number): Promise<URLSearchParams> => {
      await goto(hubUrl(q));
      await waitFor(() => evalIn<boolean>(hubShown));
      await evalIn(`document.querySelectorAll(${JSON.stringify(sel)})[${i}].click()`);
      await waitFor(() =>
        evalIn<boolean>(
          `new URLSearchParams(location.search).get("view") !== "overview" && Boolean(document.querySelector(".view-stage:not([aria-busy])"))`,
        ),
      );
      return new URLSearchParams(await evalIn<string>("location.search"));
    };
    /** Page expression: whether the page shows what `link` names. */
    const shows = (link: EventLink): string => {
      if (link.fi) return `document.querySelectorAll(".view-stage .is-focus").length === 1`;
      if (link.card) return `Boolean(document.querySelector(".ai-action.is-focus"))`;
      if (link.row)
        return `document.querySelector('[data-row="' + CSS.escape(${JSON.stringify(link.row)}) + '"]')?.ariaExpanded === "true"`;
      if (link.fo) return `document.querySelector(".fail-cause.open")?.dataset.cause === ${JSON.stringify(link.fo)}`;
      if (link.model) return `Boolean(document.querySelector('.view-stage [data-filter="model"].on'))`;
      if (link.thread) return `Boolean(document.getElementById("ai-input"))`;
      return "true";
    };
    /** Follows the `i`th of `sel` and checks the address and the page against `link`. */
    const check = async (q: string, sel: string, i: number, link: EventLink, what: string) => {
      const got = await follow(q, sel, i);
      for (const [k, v] of Object.entries(link)) {
        const want = (FILTERS as readonly string[]).includes(k) ? formatFilterValue([v].flat()) : v;
        assert.equal(got.get(k) ?? "", want, `${what}: ${k} in ${got}`);
      }
      await waitFor(() => evalIn<boolean>(shows(link)), 6000).catch(() =>
        assert.fail(`${what}: ${got} does not show it`),
      );
    };

    await withAccounts(async (fx) => {
      listFailing(fx);
      assert.ok(ledger);
      ledger.merge(failureRows(now));
      try {
        await goto(hubUrl(`view=overview&period=7d&nm=1&${look}`));
        await waitFor(() => evalIn<boolean>(hubShown));
        const served = await servedState<Served>();
        const needs = [...served.data.needs, ...threadNeeds(served.aiMeta?.threads)];
        const kinds = new Set(needs.map((x) => (x.kind === "cause" ? "cause" : x.scope.kind)));
        assert.ok(kinds.has("cause") && kinds.has("account") && kinds.has("key"), `items: ${[...kinds]}`);
        for (const [i, x] of needs.entries())
          await check(`view=overview&period=7d&nm=1&${look}`, ".hub-need", i, needLink(x), `item ${x.id}`);

        const events = served.data.events;
        assert.ok(events.length > 0, "no events");
        for (const [i, e] of events.entries())
          await check(`view=overview&period=7d&${look}`, ".hub-ev", i, eventLink(e), `event ${e.kind} ${e.scope.id}`);

        // Yesterday's errors are not now's: an account item opens Accounts for today.
        const i = needs.findIndex((x) => x.scope.kind === "account" && x.kind !== "cause");
        const yesterday = await follow(`view=overview&period=yesterday&nm=1&${look}`, ".hub-need", i);
        assert.deepEqual(
          [yesterday.get("view"), yesterday.get("row"), yesterday.get("period")],
          ["accounts", `a:${needs[i].scope.id}`, "today"],
        );

        // Each panel's head opens its view.
        const tightest = served.data.keys.bars[0]?.id;
        await goto(hubUrl(`view=overview&period=7d&${look}`));
        await waitFor(() => evalIn<boolean>(hubShown));
        const heads = await evalIn<string[]>(
          `[...document.querySelectorAll("button.hub-head b")].map((b) => b.textContent)`,
        );
        const leads: Record<string, Record<string, string>> = {
          Usage: { view: "usage" },
          "Why the cost changed": { view: "analysis" },
          Sessions: { view: "requests", mode: "sessions", sort: "cost" },
          Accounts: { view: "accounts" },
          "Failures & retries": { view: "anomalies" },
          "Gateway keys": { view: "accounts", row: `k:${tightest}` },
        };
        assert.ok(heads.length >= 5, `heads: ${heads}`);
        for (const [n, name] of heads.entries()) {
          const got = await follow(`view=overview&period=7d&${look}`, "button.hub-head", n);
          assert.ok(leads[name], `no view known for ${name}`);
          for (const [k, v] of Object.entries(leads[name])) assert.equal(got.get(k), v, `${name}: ${got}`);
          assert.equal(got.get("period"), "7d", `${name} keeps the range`);
        }

        // The spend is ranked by what the reader picks, and a line of it opens Usage of that value.
        await goto(hubUrl(`view=overview&period=7d&${look}`));
        await waitFor(() => evalIn<boolean>(hubShown));
        await evalIn(
          `[...document.querySelectorAll(".hub-switch .opt")].find((b) => b.textContent === "Agent").click()`,
        );
        const agent = served.data.spend.agent.top[0];
        await waitFor(() =>
          evalIn<boolean>(
            `document.querySelector(".hub-spend .hub-rank-name")?.textContent === ${JSON.stringify(agent.name)}`,
          ),
        );
        await evalIn(`document.querySelector(".hub-spend .hub-rank").click()`);
        await waitFor(() => evalIn<boolean>(`new URLSearchParams(location.search).get("view") === "usage"`));
        assert.equal(await evalIn<string>(`new URLSearchParams(location.search).get("agent")`), agent.id);
      } finally {
        dropFailures(now);
      }
    });

    // An AI thread with a change waiting is among the items, and opens the thread.
    const restore = withAdmin([]);
    try {
      await planChange();
      await setViewport(1316, 900, false);
      await goto(hubUrl(`view=overview&nm=1&${look}`));
      await waitFor(() => evalIn<boolean>(hubShown));
      const served = await servedState<Served>();
      const needs = [...served.data.needs, ...threadNeeds(served.aiMeta?.threads)];
      const i = needs.findIndex((x) => x.kind === "aiCards");
      assert.ok(i >= 0, "no AI item");
      await check(`view=overview&nm=1&${look}`, ".hub-need", i, needLink(needs[i]), "AI item");
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-action.pending"))`));
      await evalIn(`document.querySelector(".ai-action.pending .ai-action-btns .text.action").click()`);
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".ai-action.pending")`));
    } finally {
      restore();
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("a hub built while magpie's quotas, accounts and gateway keys are slow shows its ledger parts at once, Accounts and Keys as skeletons and the strip's Failures items with a note, asks again each second, and fills the panels within 2s of the reads landing without moving the strip or a panel", async () => {
    assert.ok(magpieStub && ledger);
    clearErrors();
    await setViewport(1316, 900, false);
    const now = Date.now();
    const boxes = `[document.querySelector(".hub-needs"), document.querySelector(".hub-now"), ...document.querySelectorAll(".hub .hub-panel")].map((el) => { const r = el.getBoundingClientRect(); return [Math.round(r.top), Math.round(r.height)]; })`;
    await withAccounts(async (fx) => {
      listFailing(fx);
      assert.ok(ledger);
      ledger.merge(failureRows(now));
      const stub = magpieStub as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      // The page names accounts from magpie's account list as last read (lookup.ts currentNames), which a slow read
      // of it leaves as it was; the stub keeps no answers, so it is given that list here.
      const kept = magpieStub as unknown as { latest?: (source: string) => unknown };
      kept.latest = (source) => (source === "accounts" ? { data: fx.accounts } : undefined);
      const slow = ["quotas", "accounts", "gatewayKeys"];
      const own = Object.fromEntries(slow.map((k) => [k, stub[k]]));
      let until = 0;
      let asked = 0;
      for (const k of slow)
        stub[k] = async (...args: unknown[]) => {
          if (k === "quotas") asked++;
          const wait = until - Date.now();
          if (wait > 0) await new Promise((r) => setTimeout(r, wait));
          return own[k].apply(magpieStub, args);
        };
      try {
        until = Date.now() + 3500;
        await goto(hubUrl(`view=overview&lang=en&theme=light&tk=${encodeURIComponent(LIGHT_TK)}`));
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".hub .hub-panel"))`));
        const first = await evalIn<{ busy: number; wait: string; items: number; usage: boolean; failures: boolean }>(`({
          busy: document.querySelectorAll(".hub-now-panel [aria-busy] .skeleton").length,
          wait: document.querySelector(".hub-needs-wait")?.textContent || "",
          items: document.querySelectorAll(".hub-need").length,
          usage: Boolean(document.querySelector(".hub-usage .ai-vis-kpis")),
          failures: Boolean(document.querySelector(".hub-panel:not(.hub-now-panel) .hub-big")),
        })`);
        assert.ok(Date.now() < until, "the hub waited for magpie");
        assert.ok(first.busy >= 8, `skeletons ${first.busy}`);
        assert.deepEqual(
          [first.wait, first.items > 0, first.usage, first.failures],
          ["Reading account states…", true, true, true],
        );
        const before = await evalIn<number[][]>(boxes);
        await waitFor(
          () =>
            evalIn<boolean>(
              `document.querySelectorAll(".hub-bar").length > 0 && !document.querySelector(".hub [aria-busy]")`,
            ),
          8000,
        );
        const late = Date.now() - until;
        assert.ok(late <= 2000, `filled ${late}ms after the reads landed`);
        assert.ok(asked >= 3, `the hub was asked for ${asked} times`);
        const after = await evalIn<number[][]>(boxes);
        assert.equal(after.length, before.length);
        for (const [i, [top]] of before.entries())
          assert.ok(Math.abs(after[i][0] - top) <= 2, `part ${i} moved: ${top} → ${after[i][0]}`);
        assert.equal(await evalIn<string>(`document.querySelector(".hub-needs-wait")?.textContent || ""`), "");
      } finally {
        Object.assign(stub, own);
        delete kept.latest;
        dropFailures(now);
      }
    });
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("Overview, opened again after a night, says in a line what happened since; it opens Usage over that time, fills in a question for the AI and closes; on a wide page and a phone", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    const seen = now - 9 * 3_600_000;
    const line = `document.querySelector(".hub-away")?.innerText.replace(/\\s+/g, " ").trim() ?? ""`;
    try {
      ledger.merge(failureRows(now));
      for (const [width, height, lang] of [
        [1316, 900, "en"],
        [390, 844, "zh"],
      ] as const) {
        fs.writeFileSync(path.join(tmpDir, "last-seen.json"), JSON.stringify({ at: seen }));
        await startPlugin("a".repeat(32));
        await setViewport(width, height, width < 500);
        await goto(hubUrl(`view=overview&lang=${lang}&theme=light&tk=${encodeURIComponent(LIGHT_TK)}`));
        const said = await waitFor(() => evalIn<string>(line));
        if (lang === "en")
          assert.match(
            said,
            /^Since you last looked, .*: \d+ requests · \$[\d.]+ · \d+ failed.* · \d+ events? › Ask what happened$/,
          );
        else assert.ok(said.endsWith(`› ${ZH["Ask what happened"]}`), said);
        assert.equal(await evalIn<boolean>(`document.documentElement.scrollWidth <= innerWidth`), true);
        await shot(`hub-away-${width}-${lang}`);
        await evalIn(`document.querySelector(".hub-away .hub-link").click()`);
        const asked = await waitFor(() =>
          evalIn<string>(
            `document.querySelector(".coai-body, .coai-panel, body")?.querySelector(".coai textarea, textarea")?.value || ""`,
          ),
        );
        if (lang === "en") assert.match(asked, /^What happened in magpie since /);
      }
      await setViewport(1316, 900, false);
      await goto(hubUrl(`view=overview&lang=en&theme=light&tk=${encodeURIComponent(LIGHT_TK)}`));
      await waitFor(() => evalIn<string>(line));
      await evalIn(`document.querySelector(".hub-away .hub-now").click()`);
      await waitFor(() => evalIn<boolean>(`new URLSearchParams(location.search).get("view") === "usage"`));
      const { period, fromAt } = await evalIn<Record<string, string>>(
        `Object.fromEntries(new URLSearchParams(location.search))`,
      );
      assert.deepEqual([period, fromAt], ["custom", new Date(seen).toTimeString().slice(0, 5)]);
      await evalIn(`document.querySelector('button[aria-label="Back"]').click()`);
      await waitFor(() => evalIn<string>(line));
      await evalIn(`document.querySelector(".hub-away .icon-btn").click()`);
      await waitFor(async () => !(await evalIn<string>(line)));
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      dropFailures(now);
    }
  });

  test("requests another model answered show in Failures and among the events; the event opens those requests, the panel's line each model by the one that answered", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    const base = 65_000;
    const rows = analysisRows(base, now)
      .slice(0, 5)
      .map((r, i) => ({
        ...r,
        t: new Date(now - (i + 1) * 1000).toISOString(),
        model: "claude/e2e-asked",
        served: i < 4 ? "e2e-answered" : "e2e-second",
        swapped: true,
      }));
    ledger.merge(rows);
    const text = "4 requests to claude/e2e-asked answered by e2e-answered";
    const event = `[...document.querySelectorAll(".hub-ev")].find((b) => b.title === ${JSON.stringify(text)})`;
    const line = `document.querySelector(".hub-swapped")`;
    const param = (name: string) => evalIn<string | null>(`new URLSearchParams(location.search).get("${name}")`);
    try {
      for (const [width, height] of [
        [1316, 900],
        [390, 844],
      ] as const) {
        await setViewport(width, height, width < 500);
        await goto(hubUrl(`view=overview&lang=en&theme=light&tk=${encodeURIComponent(LIGHT_TK)}`));
        await waitFor(() => evalIn<boolean>(`Boolean(${event} && ${line})`));
        assert.equal(await evalIn<boolean>(`document.documentElement.scrollWidth <= innerWidth`), true);
        await shot(`hub-answered-by-${width}`);
      }
      await setViewport(1316, 900, false);
      await evalIn(`${event}.click()`);
      await waitFor(async () => (await param("view")) === "requests");
      const shown = () =>
        evalIn<number>(
          `[...document.querySelectorAll(".tbl tbody tr")].filter((r) => r.textContent.includes("e2e-answered")).length`,
        );
      await waitFor(async () => (await shown()) === 4);
      assert.deepEqual([await param("model"), await param("served")], ["claude/e2e-asked", "e2e-answered"]);

      await evalIn(`document.querySelector('button[aria-label="Back"]').click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(${line})`));
      await evalIn(`${line}.click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-table tbody td.aa-cell"))`));
      const table = await evalIn<string>(`document.querySelector(".aa-table > .scroll").innerText`);
      for (const name of ["claude/e2e-asked", "e2e-answered", "e2e-second"]) assert.ok(table.includes(name), name);
      assert.deepEqual([...pageErrors, ...consoleErrors], []);
    } finally {
      ledger.drop(now - 60_000, now, routeIn(base, base + 5));
    }
  });

  test("the report card: a deck of pictures that leaves the costs out when asked, takes its words and its ground from this page or from the AI, can be of one key, and goes to magpie one by one, all or as one long picture", async () => {
    assert.ok(cdp && magpieStub);
    clearErrors();
    await setViewport(1316, 900, false);
    await goto(`http://127.0.0.1:${proxyPort}/desktop?bridge=1&view=overview`);
    const link = `document.querySelector(".head-card")`;
    const sid = await waitFor(() => frameWhere(`Boolean(${link})`), 8000);
    const card = `document.querySelector(".rcard-slide.on canvas")`;
    const label = () => evalIn<string>(`${card}.getAttribute("aria-label")`, sid);
    const button = (name: string) =>
      `[...document.querySelectorAll(".rcard button")].find((b) => b.innerText.trim() === ${JSON.stringify(name)})`;
    const click = async (name: string) => {
      await waitFor(() => evalIn<boolean>(`Boolean(${button(name)}) && !${button(name)}.disabled`, sid));
      await evalIn(`${button(name)}.click()`, sid);
    };
    const mark = (name: string) => evalIn(`document.querySelector('.rcard-mark[aria-label="${name}"]').click()`, sid);
    const next = () => evalIn(`document.querySelector('.rcard [aria-label="Next picture"]').click()`, sid);
    const said = () => evalIn<string>(`document.querySelector(".rcard-note").innerText`, sid);
    /** The words of every picture, from the shown one on until it comes round again. */
    const round = async (): Promise<string[]> => {
      const all: string[] = [];
      do {
        all.push(await label());
        await next();
        await waitFor(async () => (await label()) !== all.at(-1));
      } while ((await label()) !== all[0] && all.length < 12);
      return all;
    };
    await evalIn(`${link}.click()`, sid);
    await waitFor(() => evalIn<boolean>(`Boolean(${card})`, sid), 8000);
    assert.match(await label(), /^Cover: /);
    await click("Pause");
    await mark("Report card");
    await waitFor(async () => /^Report card: .*Worth at API list prices: \$/.test(await label()));
    const inked = `(() => {
      const c = ${card};
      const at = (x, y) => [...c.getContext("2d").getImageData(x, y, 1, 1).data].join();
      return c.width === 1080 && at(4, 4) !== at(4, 1430) && at(4, 4) !== "0,0,0,0";
    })()`;
    await waitFor(() => evalIn<boolean>(inked, sid));
    await shot("report-card");
    await click("Costs");
    await waitFor(async () => /Tokens: /.test(await label()));
    await mark("Cover");
    await waitFor(async () => (await label()).startsWith("Cover: "));
    const seen = await round();
    assert.ok(seen.length >= 7, seen.join("\n"));
    assert.match(seen.at(-1) ?? "", /^Achievements: /);
    assert.doesNotMatch(seen.join("\n"), /\$/);

    // Nothing goes to a model before the reader asks; a line with a figure it was not told is this page's own.
    const calls = magpieStub.chatCalls;
    await click("Words");
    await click("By AI");
    await waitFor(() => evalIn<boolean>(`Boolean(${button("Have the AI write")})`, sid));
    assert.equal(magpieStub.chatCalls, calls);
    await click("Have the AI write");
    await waitFor(async () => (await label()).includes("Queue Whisperer"));
    assert.equal(magpieStub.chatCalls, calls + 1);
    const written = await round();
    assert.ok(written.includes("Written: Shelves are filling up."), written.join("\n"));
    assert.doesNotMatch(written.join("\n"), /99%/);
    await click("Words");
    await click("Offline");
    await waitFor(async () => !(await label()).includes("Queue Whisperer"));

    // The AI paints from the scene alone.
    await click("Background");
    await click("Ink wash");
    await click("Paint");
    await waitFor(async () => (await said()) === "Painted by fixture/image-1");
    assert.equal(await evalIn<boolean>(`Boolean(document.querySelector(".rcard-sky.on"))`, sid), true);
    assert.match(magpieStub.lastPainted, /ink wash landscape/);
    assert.doesNotMatch(magpieStub.lastPainted, /\d{2}/);

    interface Sent {
      method: string;
      type: string;
      w: number;
      h: number;
    }
    const sent = async (n: number): Promise<Sent[]> => {
      await waitFor(() => evalIn<boolean>(`window.__images.length >= ${n}`), 15_000);
      return evalIn<Sent[]>(`window.__images`);
    };
    await click("Copy image");
    const [copied] = await sent(1);
    assert.deepEqual([copied.method, copied.type, copied.w, copied.h], ["image.copy", "image/png", 1080, 1440]);
    await waitFor(async () => (await said()) === "Copied as an image");
    await click("Save");
    await click(`Save all ${seen.length}`);
    await sent(1 + seen.length);
    await waitFor(async () => (await said()) === `Saved ${seen.length} pictures`);
    await click("Save");
    await click("Save as one long picture");
    const long = (await sent(2 + seen.length)).at(-1);
    assert.deepEqual([long?.method, long?.w, long?.h], ["image.save", 1080, 1440 * seen.length]);

    // One key's card, whose name is on it only when asked.
    await click("All the time");
    const names = await evalIn<string[]>(
      `[...document.querySelectorAll(".rcard-choices.column button")].map((b) => b.innerText.trim())`,
      sid,
    );
    assert.equal(names[0], "All keys");
    assert.ok(names.length > 1, "no key to pick");
    await click(names[1]);
    await waitFor(async () => (await label()).startsWith("Cover: "));
    const named = `document.querySelector(".rcard-check input")`;
    await waitFor(() => evalIn<boolean>(`Boolean(${named})`, sid));
    assert.equal(await evalIn<boolean>(`${named}.checked`, sid), false);
    assert.deepEqual([...pageErrors, ...consoleErrors], []);
  });

  test("the report card's dialog: it holds the focus and the page's shortcuts wait, the arrow keys turn it, its neighbours stay behind it, its parts answer to a pointer, its controls go while the reader rests, Escape closes a panel first and gives the focus back, and it fits a phone", async () => {
    assert.ok(cdp);
    clearErrors();
    const link = `document.querySelector(".head-card")`;
    const card = `document.querySelector(".rcard-slide.on canvas")`;
    const open = async () => {
      await goto(hubUrl("view=overview&lang=en"));
      await waitFor(() => evalIn<boolean>(`Boolean(${link})`));
      await evalIn(`${link}.focus(); ${link}.click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(${card})`), 8000);
    };
    await setViewport(1316, 900, false);
    await open();
    assert.equal(await evalIn<boolean>(`Boolean(document.activeElement.closest(".rcard"))`), true);
    const press = (key: string) =>
      evalIn(
        `document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(key)}, bubbles: true }))`,
      );
    const label = () => evalIn<string>(`${card}.getAttribute("aria-label")`);
    await press("ArrowLeft");
    await waitFor(async () => (await label()).startsWith("Achievements: "));
    await press("ArrowRight");
    await waitFor(async () => (await label()).startsWith("Cover: "));
    const front = await evalIn<string[]>(`(() => {
      const deck = document.querySelector(".rcard-deck");
      deck.style.animation = "none";
      deck.offsetWidth;
      deck.style.animation = "";
      const [entrance] = deck.getAnimations();
      entrance.pause();
      entrance.currentTime = 80;
      const r = document.querySelector(".rcard-slide.on").getBoundingClientRect();
      const at = (x) => document.elementFromPoint(x, r.top + r.height / 2).closest(".rcard-slide").dataset.offset;
      const seen = [at(r.left + 8), at(r.right - 8)];
      entrance.finish();
      return seen;
    })()`);
    assert.deepEqual(front, ["0", "0"], "a neighbour covers the shown picture as the deck comes in");

    /** Has a mouse point at, or click, a place of the shown picture in the picture's own pixels. */
    const mouse = (type: "pointermove" | "click", x: number, y: number) =>
      evalIn(`(() => {
        const r = ${card}.getBoundingClientRect();
        const at = { clientX: r.left + (${x} / 1080) * r.width, clientY: r.top + (${y} / 1440) * r.height };
        const Kind = ${JSON.stringify(type)} === "click" ? MouseEvent : PointerEvent;
        ${card}.dispatchEvent(new Kind(${JSON.stringify(type)}, { ...at, bubbles: true, pointerType: "mouse" }));
      })()`);
    const tip = () => evalIn<string>(`document.querySelector(".rcard-tip")?.innerText ?? ""`);
    const pointed = (x: number, y: number) =>
      waitFor(async () => {
        await mouse("pointermove", x, y);
        return tip();
      }, 8000);
    assert.match(await pointed(540, 1200), /^\d{4}\.\d\d\.\d\d\n/, "a bar of the cover tells its day");
    await evalIn(`document.querySelector('.rcard-mark[aria-label="Hardest day"]').click()`);
    await waitFor(async () => (await label()).startsWith("Hardest day: ") && !(await tip()));
    const before = await label();
    assert.equal(await pointed(100, 440), "Click for another line");
    await mouse("click", 100, 440);
    await waitFor(async () => (await label()) !== before);
    assert.match(await label(), /^Hardest day: /, "a click on a line turns no page");
    const after = await label();
    await mouse("click", 100, 440);
    await waitFor(async () => (await label()) !== after);

    /** Clicks a place of the page as a mouse does, on whatever is there. */
    const clickAt = async (x: number, y: number) => {
      for (const type of ["mouseMoved", "mousePressed", "mouseReleased"])
        await cdp?.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 }, pageSession);
    };
    const shownAt = () =>
      evalIn<number>(`[...document.querySelectorAll(".rcard-mark")].findIndex((m) => m.hasAttribute("aria-current"))`);
    await evalIn(`document.querySelector('.rcard-mark[aria-label="Cover"]').click()`);
    await waitFor(async () => (await shownAt()) === 0);
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".rcard-slide.on").getAnimations().length`));
    const box = await evalIn<{ left: number; right: number; bottom: number; middle: number }>(`(() => {
      const r = ${card}.getBoundingClientRect();
      return { left: r.left, right: r.right, bottom: r.bottom, middle: r.left + r.width / 2 };
    })()`);
    for (let i = 0; i < 3; i++) await clickAt(box.middle, box.bottom - 12);
    await waitFor(async () => (await shownAt()) === 3);
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".rcard-slide.on").getAnimations().length`));
    await clickAt(box.left - 60, 450);
    await waitFor(async () => (await shownAt()) === 2);
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".rcard-slide.on").getAnimations().length`));
    await clickAt(box.right + 60, 450);
    await waitFor(async () => (await shownAt()) === 3);
    const quiet = () => evalIn<boolean>(`document.querySelector(".rcard").classList.contains("quiet")`);
    assert.equal(await quiet(), false);
    await waitFor(quiet);
    await press("2");
    assert.equal(await quiet(), false, "a key brings the controls back");
    const sound = `document.querySelector(".rcard-sound")`;
    const heard = () => evalIn<string>(`${sound}.getAttribute("aria-pressed")`);
    assert.equal(await heard(), "true");
    await evalIn(`${sound}.click()`);
    await waitFor(async () => (await heard()) === "false");
    const panel = () => evalIn<boolean>(`Boolean(document.querySelector(".rcard-panel"))`);
    await evalIn(`document.querySelector(".rcard-bar button").click()`);
    await waitFor(panel);
    await press("Escape");
    await waitFor(async () => !(await panel()));
    await press("Escape");
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".rcard")`));
    await waitFor(() => evalIn<boolean>(`document.activeElement === ${link}`));
    assert.equal(await evalIn<boolean>(hubShown), true, "a shortcut left Overview behind the card");

    // On a phone it is in the header's menu.
    await setViewport(390, 844, true);
    await goto(hubUrl("view=overview&lang=en"));
    await waitFor(() => evalIn<boolean>(`Boolean(${link})`));
    assert.equal(await evalIn<number>(`${link}.getClientRects().length`), 0);
    await evalIn(`document.querySelector(".head-more").click()`);
    const entry = `[...document.querySelectorAll(".page-menu button")].find((b) => b.textContent === "Your report card")`;
    await waitFor(() => evalIn<boolean>(`Boolean(${entry})`));
    await evalIn(`${entry}.click()`);
    await waitFor(() => evalIn<boolean>(`Boolean(${card})`), 8000);
    assert.equal(await heard(), "false", "the sound stays off once it was turned off");
    const loaded = () =>
      evalIn<number[]>(
        `performance.getEntriesByType("resource").filter((e) => e.name.endsWith(".mp3")).map((e) => e.responseStatus)`,
      );
    assert.deepEqual(await loaded(), [], "music is loaded with the sound off");
    await evalIn(`${sound}.click()`);
    await waitFor(async () => (await loaded()).length > 0);
    assert.deepEqual(await loaded(), [200]);
    await evalIn(`document.querySelector(".rcard-bar button").click()`);
    await waitFor(panel);
    const out = await evalIn<string[]>(`[...document.querySelectorAll(".rcard-head, .rcard-bar, .rcard-panel")]
      .filter((e) => { const r = e.getBoundingClientRect(); return r.left < 0 || r.right > innerWidth || r.bottom > innerHeight; })
      .map((e) => e.className)`);
    assert.deepEqual(out, []);
    await shot("report-card-phone");
    await setViewport(1316, 900, false);
    assert.deepEqual([...pageErrors, ...consoleErrors], []);
  });
}
