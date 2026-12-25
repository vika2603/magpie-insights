import assert from "node:assert/strict";
import { test } from "node:test";
import { COLOR_FNS, DARK_TK, LIGHT_TK, LOW_CONTRAST_TEXT, withTokens } from "./fixtures.ts";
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
import { analysisRows } from "./helpers.ts";

export function registerThemeTests(): void {
  test("light theme: correct background and no errors", async () => {
    clearErrors();
    await goto(`http://127.0.0.1:${pluginPort}/?view=usage&lang=en&theme=light`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ptabs button.on"))`));
    const bg = await evalIn<string>(`getComputedStyle(document.documentElement).backgroundColor`);
    assert.equal(bg, "rgb(244, 244, 246)");
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("light theme at 1000px: small labels reach 4.5:1, and the analysis table fits, sorts through the URL and keeps its names in view", async () => {
    await setViewport(1000, 900, false);
    clearErrors();
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=accounts&period=7d&lang=en&theme=light&row=${encodeURIComponent("a:anthropic/acct-alpha@example.com")}`,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".acct-panel .acct-figure"))`));
    // Every text of the list and the open panel, their colours mixed from the theme's as the page draws them
    assert.deepEqual(await evalIn<string[]>(LOW_CONTRAST_TEXT), []);

    await goto(`http://127.0.0.1:${pluginPort}/?view=analysis&period=7d&rows=model&cols=callerKey&lang=en&theme=light`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage table .th-sort"))`));
    const layout = await evalIn<{ fits: boolean; first: string; sortable: number }>(`(() => {
      const t = document.querySelector(".view-stage table");
      return {
        fits: t.scrollWidth <= t.closest(".scroll").clientWidth + 1,
        first: getComputedStyle(t.querySelector("tbody td")).position,
        sortable: t.querySelectorAll("thead th[aria-sort], thead th .th-sort").length,
      };
    })()`);
    assert.ok(layout.fits, "analysis table wider than its card at 1000px");
    assert.equal(layout.first, "static", "the names stick only while the table is scrolled sideways");
    assert.ok(layout.sortable > 2);
    const totals = () =>
      evalIn<number[]>(
        `[...document.querySelector(".view-stage table").querySelectorAll("tbody tr:not(.aa-fold)")].map((tr) => Number(tr.querySelector("td.aa-total b")?.textContent.replace(/[$,]/g, "")))`,
      );
    // The ranking is by the total, highest first, so Total is lit descending and a click turns it ascending.
    assert.equal(
      await evalIn<string>(`document.querySelector(".view-stage table th[aria-sort=descending]")?.textContent || ""`),
      "Total",
    );
    await evalIn(
      `[...document.querySelectorAll(".view-stage table .th-sort")].find((b) => b.textContent === "Total").click()`,
    );
    await waitFor(() => evalIn<boolean>(`new URLSearchParams(location.search).get("sort") === "total"`));
    await waitFor(() =>
      evalIn<boolean>(`document.querySelector(".view-stage table th[aria-sort=ascending]")?.textContent === "Total"`),
    );
    const ascending = await totals();
    assert.ok(ascending.length >= 2);
    assert.deepEqual(
      ascending,
      [...ascending].sort((a, b) => a - b),
    );
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("light and dark with a chosen mid-blue accent: small text reaches 4.5:1 in the Usage, requests, failures and AI views", async () => {
    await setViewport(1000, 800, false);
    const today = new Date().toLocaleDateString("sv");
    const pages = [
      "view=usage",
      `view=usage&period=custom&from=${today}&to=${today}`,
      "view=requests&mode=records",
      "view=requests&mode=sessions",
      "view=anomalies",
      "view=ai",
    ];
    for (const [theme, tk] of [
      ["light", LIGHT_TK],
      ["dark", DARK_TK],
    ]) {
      for (const q of pages) {
        await goto(`http://127.0.0.1:${pluginPort}/?${q}&lang=en&theme=${theme}&tk=${encodeURIComponent(tk)}`);
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ptabs button.on"))`));
        assert.deepEqual(await evalIn<string[]>(LOW_CONTRAST_TEXT), [], `${theme} ${q}`);
      }
    }
  });

  test("accent-filled controls read at 4.5:1 when the host sends an accent without its ink, light and dark, and an ink the host sends is kept", async () => {
    await setViewport(1280, 800, false);
    clearErrors();
    const today = new Date().toLocaleDateString("sv");
    const pressEscape = () =>
      evalIn(
        `(document.activeElement || document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`,
      );
    // Each control's text or mark against its own fill.
    const inks = `(() => {
      ${COLOR_FNS}
      return [...document.querySelectorAll(".filter-pop .fp-apply, .range-menu .rm-day.end, .btn-primary")]
        .filter((el) => el.getClientRects().length)
        .map((el) => [el.className, ratio(parse(getComputedStyle(el).color), ground(el)), getComputedStyle(el).color]);
    })()`;
    const measure = async (theme: string, tk: string) => {
      const url = (q: string) =>
        `http://127.0.0.1:${pluginPort}/?${q}&lang=en&theme=${theme}&tk=${encodeURIComponent(tk)}`;
      const found: [string, number, string][] = [];
      await goto(url(`view=usage&period=custom&from=${today}&to=${today}`));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector('.view-bar [data-filter="model"]'))`));
      await evalIn(`document.querySelector('.view-bar [data-filter="model"]').click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".filter-pop .fp-apply"))`));
      found.push(...(await evalIn<[string, number, string][]>(inks)));
      await pressEscape();
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".filter-pop")`));
      await evalIn(`document.querySelector(".view-bar .range-opt").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".range-menu .rm-day.end"))`));
      found.push(...(await evalIn<[string, number, string][]>(inks)));
      await pressEscape();
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".range-menu")`));
      await goto(url("view=ai"));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-box .btn-primary"))`));
      found.push(...(await evalIn<[string, number, string][]>(inks)));
      return found;
    };
    for (const [theme, tk] of [
      ["light", LIGHT_TK],
      ["dark", DARK_TK],
      ["light", withTokens(LIGHT_TK, { accent: "#8b5cf6" })],
      ["dark", withTokens(DARK_TK, { accent: "#8b5cf6" })],
    ]) {
      const found = await measure(theme, tk);
      assert.deepEqual(
        found.map(([c]) => c.split(" ")[0]).sort(),
        ["btn-primary", "fp-apply", "rm-day"],
        JSON.stringify(found),
      );
      for (const [c, r] of found) assert.ok(r >= 4.5, `${theme} ${c}: ${r.toFixed(2)}`);
    }
    // magpie sends the ink with its accent; the page takes it as sent.
    const sent = await measure("light", withTokens(LIGHT_TK, { "accent-fg": "#fffffe" }));
    assert.deepEqual([...new Set(sent.map(([, , color]) => color))], ["rgb(255, 255, 254)"]);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("heat cells keep their text at 4.5:1 on the tint of any accent the host sends, light and dark", async () => {
    assert.ok(ledger);
    await setViewport(1280, 800, false);
    clearErrors();
    // Cells of 10 requests or more are shaded.
    const now = Date.now();
    ledger.merge(analysisRows(36000, now));
    const heatText = LOW_CONTRAST_TEXT.replace(
      `document.querySelectorAll("body *")`,
      `document.querySelectorAll("td.heat, td.heat *")`,
    );
    assert.notEqual(heatText, LOW_CONTRAST_TEXT);
    for (const [theme, base] of [
      ["light", LIGHT_TK],
      ["dark", DARK_TK],
    ]) {
      for (const accent of ["#f97316", "#facc15", "#3b82f6", "#8b5cf6", "#000000", "#ffffff"]) {
        const tk = withTokens(base, { accent });
        await goto(
          `http://127.0.0.1:${pluginPort}/?view=analysis&period=7d&rows=callerKey&cols=model&lang=en&theme=${theme}&tk=${encodeURIComponent(tk)}`,
        );
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("td.heat.aa-cell.aa-h5"))`));
        assert.deepEqual(await evalIn<string[]>(heatText), [], `${theme} ${accent}`);
      }
    }
    ledger.drop(now - 24 * 3600_000, now, routeIn(36000, 36288));
    assert.deepEqual(pageErrors, []);
  });

  test("the open view and a chosen option sit on magpie's grey thumb in its own accent's ink, and on the thumb and ink magpie derives from a chosen accent, light and dark", async () => {
    await setViewport(1280, 800, false);
    clearErrors();
    // Each switch's chosen thumb and ink, and whether they are the theme's grey thumb and its text colour.
    const marks = `(() => {
      ${COLOR_FNS}
      const probe = document.createElement("i");
      document.body.append(probe);
      probe.style.cssText = "background: var(--seg-thumb); color: var(--fg)";
      const grey = getComputedStyle(probe).backgroundColor;
      const fg = getComputedStyle(probe).color;
      probe.remove();
      return [".ptabs", ".segs"].map((sel) => {
        const box = [...document.querySelectorAll(sel)].find((b) => b.querySelector(":scope > .on") && b.getClientRects().length);
        const thumb = getComputedStyle(box.querySelector(":scope > .thumb")).backgroundColor;
        const ink = getComputedStyle(box.querySelector(":scope > .on")).color;
        const hex = (c) => "#" + parse(c).slice(0, 3).map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");
        return {
          sel,
          thumb: thumb === grey ? "grey" : hex(thumb),
          ink: ink === fg ? "fg" : hex(ink),
          ratio: ratio(parse(ink), over(parse(thumb), ground(box))),
        };
      });
    })()`;
    const read = async (theme: string, tk: string) => {
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=${theme}&tk=${encodeURIComponent(tk)}`,
      );
      await waitFor(() =>
        evalIn<boolean>(`Boolean(document.querySelector(".segs > .on") && document.querySelector(".ptabs > .on"))`),
      );
      return evalIn<{ sel: string; thumb: string; ink: string; ratio: number }[]>(marks);
    };
    const hex = (h: string) => [1, 3, 5].map((i) => Number.parseInt(h.slice(i, i + 2), 16));
    const near = (got: string, want: string, by: number) =>
      Math.max(...hex(got).map((v, i) => Math.abs(v - hex(want)[i]))) <= by;
    // With magpie's own accent the host sets no marks: grey thumbs and the theme's text.
    for (const [theme, tk, accent] of [
      ["light", LIGHT_TK, "#4f46e5"],
      ["dark", DARK_TK, "#a5b4fc"],
    ]) {
      const got = await read(theme, withTokens(tk, { accent }));
      assert.deepEqual(
        got.map(({ sel, thumb, ink }) => ({ sel, thumb, ink })),
        [
          { sel: ".ptabs", thumb: "grey", ink: "fg" },
          { sel: ".segs", thumb: "grey", ink: "fg" },
        ],
        theme,
      );
    }
    // Violet picked in magpie: the accent it sends a page, and the thumb and ink it draws (look-accents.json).
    for (const [theme, tk, accent, fill, mark] of [
      ["light", LIGHT_TK, "#7c3aed", "#efe7fd", "#7c3aed"],
      ["dark", DARK_TK, "#a171f2", "#544473", "#cbb0f8"],
    ]) {
      for (const got of await read(theme, withTokens(tk, { accent }))) {
        assert.ok(near(got.thumb, fill, 2) && near(got.ink, mark, 3), `${theme} ${JSON.stringify(got)}`);
        assert.ok(got.ratio >= 4.5, `${theme} ${JSON.stringify(got)}`);
      }
    }
    assert.deepEqual(pageErrors, []);
  });

  test("placeholders read at 4.5:1 in both themes, the view bar's pop-up buttons say they open a dialog and whether it is open, and the view switch is a named tab list", async () => {
    await setViewport(1280, 800, false);
    clearErrors();
    const pageUrl = (q: string, theme: string) =>
      `http://127.0.0.1:${pluginPort}/?${q}&lang=en&theme=${theme}&tk=${encodeURIComponent(theme === "dark" ? DARK_TK : LIGHT_TK)}`;
    const placeholders = `(() => { ${COLOR_FNS}
      return [...document.querySelectorAll("input[placeholder], textarea[placeholder]")].filter((el) => el.getClientRects().length).map((el) => {
        const g = ground(el);
        return [el.id || el.className || el.tagName, ratio(over(parse(getComputedStyle(el, "::placeholder").color), g), g)];
      });
    })()`;
    for (const theme of ["light", "dark"]) {
      const seen: [string, number][] = [];
      for (const q of ["view=usage&period=7d", "view=requests&period=7d&mode=records", "view=ai"]) {
        await goto(pageUrl(q, theme));
        await waitFor(() =>
          evalIn<boolean>(`Boolean(document.querySelector("#key-search, #req-search, .ai-textarea"))`),
        );
        seen.push(...(await evalIn<[string, number][]>(placeholders)));
      }
      await goto(pageUrl("view=usage&period=7d", theme));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector('.view-bar [data-filter="model"]'))`));
      await evalIn(`document.querySelector('.view-bar [data-filter="model"]').click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".filter-pop input"))`));
      seen.push(...(await evalIn<[string, number][]>(placeholders)));
      assert.ok(seen.length >= 5, JSON.stringify(seen));
      for (const [what, r] of seen) assert.ok(r >= 4.5, `${theme} ${what}: ${r.toFixed(2)}`);
    }

    await goto(pageUrl("view=usage&period=7d", "dark"));
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector('.view-bar [data-filter="model"]'))`));
    const popups = `[...document.querySelectorAll(".view-bar [aria-haspopup]")].map((b) => b.textContent.trim() + ":" + b.getAttribute("aria-haspopup") + ":" + b.getAttribute("aria-expanded"))`;
    const closed = await evalIn<string[]>(popups);
    assert.deepEqual(closed.map((x) => x.split(":").slice(0, 2).join(":")).sort(), [
      "Agent:dialog",
      "Custom:dialog",
      "Gateway key:dialog",
      "Model:dialog",
      "More:dialog",
      "Provider:dialog",
    ]);
    assert.ok(
      closed.every((x) => x.endsWith(":false")),
      JSON.stringify(closed),
    );
    const pressEscape = () =>
      evalIn(
        `(document.activeElement || document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`,
      );
    for (const [opener, name] of [
      [`document.querySelector('.view-bar [data-filter="model"]')`, "Model"],
      [
        `[...document.querySelectorAll(".view-bar [aria-haspopup]")].find((b) => b.textContent.trim() === "More")`,
        "More",
      ],
      [
        `[...document.querySelectorAll(".view-bar [aria-haspopup]")].find((b) => b.textContent.trim() === "Custom")`,
        "Custom",
      ],
    ]) {
      await evalIn(`${opener}.click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector('.pop[role="dialog"]'))`));
      assert.deepEqual(
        (await evalIn<string[]>(popups)).filter((x) => x.endsWith(":true")),
        [`${name}:dialog:true`],
      );
      assert.ok(await evalIn<string>(`document.querySelector('.pop[role="dialog"]').getAttribute("aria-label")`));
      await pressEscape();
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".pop")`));
      assert.equal(await evalIn<boolean>(`${opener}.getAttribute("aria-expanded") === "false"`), true, name);
    }
    assert.deepEqual(
      await evalIn<string[]>(
        `[...document.querySelectorAll('[role="tablist"]')].map((n) => n.getAttribute("aria-label"))`,
      ),
      ["Views"],
    );
    assert.deepEqual(pageErrors, []);
  });

  test("the view bar's pop-up buttons are drawn as magpie's session pickers, a filter in use as a set one, light and dark, and Custom is the periods' last option that opens the calendar and names the range it picks under the thumb", async () => {
    clearErrors();
    const pageUrl = (q: string, theme: string) =>
      `http://127.0.0.1:${pluginPort}/?${q}&lang=en&theme=${theme}&tk=${encodeURIComponent(theme === "dark" ? DARK_TK : LIGHT_TK)}`;
    const periods = `[...document.querySelectorAll(".view-bar .segs")].find((g) => [...g.children].some((b) => b.textContent === "7d"))`;
    for (const [theme, width] of [
      ["light", 1280],
      ["dark", 820],
    ] as const) {
      await setViewport(width, 800, false);
      await goto(pageUrl("view=usage&period=7d&model=claude-opus-5-5", theme));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector('.view-bar [data-filter="provider"]'))`));
      const looks = await evalIn<{
        pickers: string[];
        want: string;
        set: string;
        wantSet: string;
        actions: string[];
        bar: number[];
      }>(`(() => {
        const bar = document.querySelector(".view-bar");
        const probe = document.createElement("span");
        probe.style.cssText = "border: 1px solid var(--line); background: var(--card)";
        bar.append(probe);
        let p = getComputedStyle(probe);
        const want = ["26px", "1px", p.borderTopColor, p.backgroundColor].join();
        probe.style.cssText = "border: 1px solid var(--line-2); background: var(--pill); color: var(--fg)";
        p = getComputedStyle(probe);
        const wantSet = [p.borderTopColor, p.backgroundColor, p.color, p.backgroundColor].join();
        probe.remove();
        const on = bar.querySelector(".filter-btn.on");
        const os = getComputedStyle(on);
        const look = (b) => { const s = getComputedStyle(b); return [b.getBoundingClientRect().height + "px", s.borderTopWidth, s.borderTopColor, s.backgroundColor].join(); };
        return {
          pickers: [...bar.querySelectorAll(".filter-btn:not(.on, .is-action)")].map((b) => b.textContent.trim() + ":" + look(b)),
          want,
          set: [os.borderTopColor, os.backgroundColor, os.color, getComputedStyle(on.parentElement.querySelector(".filter-clear-x")).backgroundColor].join(),
          wantSet,
          actions: [...bar.querySelectorAll(".filter-btn.is-action")].map((b) => { const s = getComputedStyle(b); return s.borderTopColor + "/" + s.backgroundColor; }),
          bar: [bar.scrollWidth, bar.clientWidth, Math.max(...[...bar.querySelectorAll("button")].map((b) => b.getBoundingClientRect().right)), bar.getBoundingClientRect().right],
        };
      })()`);
      assert.ok(looks.pickers.length >= 3, JSON.stringify(looks));
      for (const picker of looks.pickers)
        assert.equal(picker.slice(picker.indexOf(":") + 1), looks.want, `${theme}: ${picker}`);
      assert.deepEqual(looks.actions, ["rgba(0, 0, 0, 0)/rgba(0, 0, 0, 0)"], `${theme}: Reset is drawn without a box`);
      assert.equal(looks.set, looks.wantSet, `${theme}: a filter in use is not marked as magpie marks a set picker`);
      assert.ok(
        looks.bar[0] <= looks.bar[1] && looks.bar[2] <= looks.bar[3] + 0.5,
        `${theme} ${width}px: ${looks.bar}`,
      );
    }

    await setViewport(1280, 800, false);
    await goto(pageUrl("view=usage&period=7d", "light"));
    await waitFor(() => evalIn<boolean>(`Boolean(${periods})`));
    const custom = `${periods}.lastElementChild`;
    assert.deepEqual(
      await evalIn<string[]>(
        `[${custom}.textContent, ${custom}.getAttribute("aria-pressed"), ${custom}.getAttribute("aria-haspopup")]`,
      ),
      ["Custom", "false", "dialog"],
    );
    await evalIn(`${custom}.click()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".range-menu .rm-quick"))`));
    assert.equal(await evalIn<string>(`${custom}.getAttribute("aria-expanded")`), "true");
    await evalIn(
      `[...document.querySelectorAll(".range-menu .rm-quick button")].find((b) => b.textContent === "Last month").click()`,
    );
    await waitFor(() => evalIn<boolean>(`new URLSearchParams(location.search).get("period") === "custom"`));
    await waitFor(() => evalIn<boolean>(`${custom}.classList.contains("on")`));
    const picked = await evalIn<string[]>(
      `[${custom}.textContent, ${custom}.getAttribute("aria-pressed"), String(${periods}.querySelectorAll(".on").length)]`,
    );
    assert.notEqual(picked[0], "Custom");
    assert.match(picked[0], /\d/);
    assert.deepEqual(picked.slice(1), ["true", "1"]);
    await waitFor(() =>
      evalIn<boolean>(`(() => {
        const t = ${periods}.querySelector(":scope > .thumb").getBoundingClientRect();
        const b = ${custom}.getBoundingClientRect();
        return Math.abs(t.left - b.left) < 1 && Math.abs(t.width - b.width) < 1;
      })()`),
    );
    assert.deepEqual(pageErrors, []);
  });

  test("colours magpie does not send are mixed from the theme's own, and an empty filter checkbox reaches 3:1 on its popup", async () => {
    await setViewport(1280, 800, false);
    const rgb = (s: string): number[] => {
      const srgb = s.match(/^color\(srgb ([^)]+)\)/);
      if (srgb)
        return srgb[1]
          .split(/[ /]+/)
          .slice(0, 3)
          .map((v) => Number(v) * 255);
      return (s.match(/[\d.]+/g) || []).slice(0, 3).map(Number);
    };
    const hex = (h: string) => [1, 3, 5].map((i) => Number.parseInt(h.slice(i, i + 2), 16));
    const mix = (a: string, p: number, b: string) => hex(a).map((v, i) => v * p + hex(b)[i] * (1 - p));
    const lum = (c: number[]) => {
      const f = (v: number) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
      return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
    };
    const ratio = (a: number[], b: number[]) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
    for (const [theme, tk] of [
      ["dark", DARK_TK],
      ["light", LIGHT_TK],
    ]) {
      const c = JSON.parse(Buffer.from(tk, "base64").toString()) as Record<string, string>;
      await goto(`http://127.0.0.1:${pluginPort}/?view=usage&lang=en&theme=${theme}&tk=${encodeURIComponent(tk)}`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-bar .filter-btn"))`));
      const got = await evalIn<Record<string, string>>(`(() => {
        const probe = document.createElement("div");
        document.body.append(probe);
        const out = {};
        for (const v of ["--pill", "--line-2", "--card-2", "--ctl-fg", "--pop-bg"]) {
          probe.style.backgroundColor = "var(" + v + ")";
          out[v] = getComputedStyle(probe).backgroundColor;
        }
        probe.remove();
        return out;
      })()`);
      const want: Record<string, number[]> = {
        "--pill": mix(c.fg, 0.06, c.card),
        "--line-2": mix(c.line, 0.6, c.card),
        "--card-2": mix(c.bg, 0.5, c.card),
        "--ctl-fg": mix(c.fg, 0.68, c.card),
        "--pop-bg": hex(c.card),
      };
      for (const [v, w] of Object.entries(want)) {
        const g = rgb(got[v]);
        assert.ok(
          g.every((x, i) => Math.abs(x - w[i]) <= 1.5),
          `${theme} ${v}: ${got[v]}, want ${w.map(Math.round)}`,
        );
      }
      assert.ok(ratio(rgb(got["--ctl-fg"]), rgb(got["--pill"])) >= 4.5, `${theme} control text on a pill`);

      await evalIn(
        `[...document.querySelectorAll(".view-bar .filter-btn")].find((b) => b.textContent.includes("Model")).click()`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".filter-pop li:not(.on) .fp-box"))`));
      const box = await evalIn<{ border: string; ground: string }>(`({
        border: getComputedStyle(document.querySelector(".filter-pop li:not(.on) .fp-box")).borderTopColor,
        ground: getComputedStyle(document.querySelector(".filter-pop")).backgroundColor,
      })`);
      assert.ok(ratio(rgb(box.border), rgb(box.ground)) >= 3, `${theme} empty checkbox: ${JSON.stringify(box)}`);
      await evalIn(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
    }
  });

  test("text fields have borders of 3:1 or more against what is around them, focused or not, the calendar's weekday letters and time dash read at 4.5:1, and the custom range is drawn as the other periods, light and dark", async () => {
    await setViewport(1280, 800, false);
    clearErrors();
    const pageUrl = (q: string, theme: string) =>
      `http://127.0.0.1:${pluginPort}/?${q}&lang=en&theme=${theme}&tk=${encodeURIComponent(theme === "light" ? LIGHT_TK : DARK_TK)}`;
    const pressEscape = () =>
      evalIn(
        `(document.activeElement || document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`,
      );
    // A border composited over its field's fill, against the colour around the field, once its transition is over.
    const border = (sel: string) =>
      evalIn<number>(`(async () => {
        ${COLOR_FNS}
        await new Promise((r) => setTimeout(r, 250));
        const el = document.querySelector(${JSON.stringify(sel)});
        return ratio(over(parse(getComputedStyle(el).borderTopColor), ground(el)), ground(el.parentElement));
      })()`);
    const blur = () => evalIn(`document.activeElement?.blur()`);
    for (const theme of ["light", "dark"]) {
      const fields: [string, number][] = [];
      await goto(pageUrl("view=usage&period=7d", theme));
      await waitFor(() =>
        evalIn<boolean>(
          `Boolean(document.querySelector(".view-stage .subscription-card") && !document.querySelector("[aria-busy=true]"))`,
        ),
      );
      fields.push(["search box", await border(".view-stage .search-box")]);
      const look = (sel: string) =>
        evalIn<string>(
          `(() => { const s = getComputedStyle(document.querySelector(${JSON.stringify(sel)})); return [s.borderTopColor, s.backgroundColor, s.color].join(); })()`,
        );
      assert.equal(
        await look(".view-bar .range-opt"),
        await look(".view-bar .segs .opt:not(.on, .range-opt)"),
        `${theme}: the custom range is drawn apart from the other periods`,
      );

      await evalIn(`document.querySelector('.view-bar [data-filter="model"]').click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".filter-pop .search input"))`));
      await evalIn(`document.querySelector(".filter-pop .search input").focus()`);
      fields.push(["picker search, focused", await border(".filter-pop .search")]);
      await evalIn(`document.querySelector(".filter-pop .fp-apply").focus()`);
      fields.push(["picker search", await border(".filter-pop .search")]);
      await pressEscape();
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".filter-pop")`));

      await evalIn(`document.querySelector(".view-bar .range-opt").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".range-menu .rm-wd"))`));
      await blur();
      fields.push(["calendar time", await border(".range-menu .rm-times:not(.rm-hours) .rm-time")]);
      const small = await evalIn<[string, number][]>(`(() => {
        ${COLOR_FNS}
        return [...document.querySelectorAll(".range-menu .rm-wd, .range-menu .rm-dash")].map((el) => {
          const bg = ground(el);
          return [el.className + " '" + el.textContent + "'", ratio(over(parse(getComputedStyle(el).color), bg), bg)];
        });
      })()`);
      assert.ok(small.length >= 9, JSON.stringify(small));
      for (const [what, r] of small) assert.ok(r >= 4.5, `${theme} ${what}: ${r.toFixed(2)}`);
      await pressEscape();
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".range-menu")`));

      await evalIn(`document.querySelector("[data-open-settings]").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".cfg-modal .cfg-input"))`));
      await blur();
      fields.push(["settings field", await border(".cfg-modal .cfg-input")]);
      await evalIn(`document.querySelector(".cfg-close").click()`);
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".cfg-modal")`));

      await goto(pageUrl("view=ai", theme));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-stage .ai-box"))`));
      await blur();
      fields.push(["AI composer", await border(".ai-stage .ai-box")]);
      for (const [what, r] of fields) assert.ok(r >= 3, `${theme} ${what}: ${r.toFixed(2)}`);
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("quota meters fill with the theme's accent as magpie's do, whatever their pace, and amber once full", async () => {
    assert.ok(magpieStub);
    await setViewport(1280, 800, false);
    clearErrors();
    const pageUrl = (q: string, theme = "dark") =>
      `http://127.0.0.1:${pluginPort}/?${q}&lang=en&theme=${theme}&tk=${encodeURIComponent(theme === "light" ? LIGHT_TK : DARK_TK)}`;
    magpieStub.hasAdmin = true;
    try {
      await goto(pageUrl("view=accounts&period=7d"));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .quota-track > i"))`));
      const meters = await evalIn<{ accent: string; amber: string; fills: string[] }>(`(() => {
        const probe = document.createElement("i");
        document.body.append(probe);
        probe.style.color = "var(--accent)";
        const accent = getComputedStyle(probe).color;
        probe.style.color = "var(--amber)";
        const amber = getComputedStyle(probe).color;
        probe.remove();
        const fills = [...document.querySelectorAll(".view-stage .quota-track > i")]
          .filter((i) => !i.style.background)
          .map((i) => (i.parentElement.classList.contains("full") ? "full " : "") + getComputedStyle(i).backgroundColor);
        return { accent, amber, fills };
      })()`);
      assert.ok(meters.fills.length >= 2, JSON.stringify(meters));
      for (const f of meters.fills) {
        assert.equal(f, f.startsWith("full ") ? `full ${meters.amber}` : meters.accent, JSON.stringify(meters));
      }
    } finally {
      magpieStub.hasAdmin = false;
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("as in magpie: requests sort with its switch, popups are see-through over a blur, empty states lead with a bold line, and small icons come in its sizes and strokes", async () => {
    await setViewport(1280, 800, false);
    clearErrors();
    const pageUrl = (q: string, theme = "dark") =>
      `http://127.0.0.1:${pluginPort}/?${q}&lang=en&theme=${theme}&tk=${encodeURIComponent(theme === "light" ? LIGHT_TK : DARK_TK)}`;
    const ready = () =>
      waitFor(() =>
        evalIn<boolean>(
          `Boolean(document.querySelector(".view-stage .subscription-card") && !document.querySelector("[aria-busy=true]"))`,
        ),
      );
    await goto(pageUrl("view=requests&period=7d&mode=records"));
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-tabs"))`));
    assert.deepEqual(
      await evalIn<string[]>(
        `[...document.querySelectorAll(".view-stage .segs")].map((g) => g.className + ":" + (g.getAttribute("aria-label") || ""))`,
      ),
      ["segs view-tabs:", "segs:", "segs sortby narrow-sort:Sort by"],
    );
    await evalIn(`document.querySelector('.view-bar [data-filter="model"]').click()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".filter-pop"))`));
    const pop = await evalIn<{ alpha: number; blur: string }>(
      `(() => { ${COLOR_FNS} const s = getComputedStyle(document.querySelector(".filter-pop")); return { alpha: parse(s.backgroundColor)[3], blur: s.backdropFilter }; })()`,
    );
    assert.deepEqual(pop, { alpha: 0.95, blur: "blur(24px)" });
    await evalIn(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);

    const day = new Date(Date.now() - 30 * 86400_000).toLocaleDateString("sv");
    await goto(pageUrl(`view=analysis&period=custom&from=${day}&to=${day}`));
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .empty-state"))`));
    const empties = await evalIn<string[]>(
      `[...document.querySelectorAll(".view-stage .empty-state")].map((e) => { const b = e.firstElementChild; return b ? b.tagName + " " + getComputedStyle(b).display : "none"; })`,
    );
    assert.ok(empties.length >= 1 && empties.every((x) => x === "B block"), empties.join());

    const sizes = new Set<number>();
    const strokes = new Set<number>();
    for (const q of [
      "view=usage&period=7d",
      "view=analysis&period=7d",
      "view=requests&period=7d&mode=sessions",
      "view=anomalies&period=7d",
      "view=accounts&period=7d",
    ]) {
      await goto(pageUrl(q));
      await ready();
      const shown = await evalIn<{ sizes: number[]; strokes: number[] }>(`(() => {
        const icons = [...document.querySelectorAll("svg[width]")].filter((s) => Number(s.getAttribute("width")) <= 20 && s.getClientRects().length);
        return {
          sizes: icons.map((s) => Math.round(s.getBoundingClientRect().width)),
          strokes: icons.flatMap((s) => [s, ...s.querySelectorAll("[stroke-width]")]).map((e) => Number(e.getAttribute("stroke-width"))).filter(Boolean),
        };
      })()`);
      for (const w of shown.sizes) sizes.add(w);
      for (const w of shown.strokes) strokes.add(w);
    }
    assert.deepEqual(
      [...sizes].filter((w) => ![10, 12, 14, 16].includes(w)),
      [],
      `icon sizes ${[...sizes].sort((a, b) => a - b)}`,
    );
    // magpie's icons are drawn at 1.6 or lighter
    assert.deepEqual(
      [...strokes].filter((w) => w > 1.6),
      [],
      `icon strokes ${[...strokes].sort((a, b) => a - b)}`,
    );

    // A sort header's arrow is as heavy on screen as the chevrons beside it in the view bar
    await goto(pageUrl("view=usage&period=7d"));
    await ready();
    const onScreen = (sel: string) =>
      evalIn<number>(`(() => {
        const svg = document.querySelector(${JSON.stringify(sel)});
        const w = Number(svg.querySelector("[stroke-width]")?.getAttribute("stroke-width") || svg.getAttribute("stroke-width"));
        return Math.round((w * svg.getBoundingClientRect().width * 100) / svg.viewBox.baseVal.width) / 100;
      })()`);
    assert.equal(await onScreen("th[aria-sort] .th-sort svg"), await onScreen(".view-bar .filter-btn svg"));
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("the stylesheets keep their cascade in one bundle: a phone's AI page header, narrow dashboard panel head and popup rows, the header's settings dot, the tool calls' chevron and the cooldown list", async () => {
    assert.ok(cdp);
    clearErrors();
    const theme = `lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`;
    await setViewport(390, 844, true);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, pageSession);
    try {
      await goto(`http://127.0.0.1:${pluginPort}/?view=ai&${theme}`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("ai-input"))`));
      assert.equal(
        await evalIn<string>(
          `(() => { const s = getComputedStyle(document.querySelector("header.bar")); return s.paddingLeft + " " + s.paddingRight; })()`,
        ),
        "12px 12px",
        "the AI page's header on a phone",
      );
      assert.equal(
        await evalIn<string>(`(() => {
          const panel = document.createElement("section");
          panel.className = "subscription-card ai-dash-panel span-1";
          panel.style.width = "280px";
          panel.innerHTML = '<div class="subscription-head"><b>Spend</b><span class="plan">7 days</span></div>';
          document.body.append(panel);
          const head = getComputedStyle(panel.firstElementChild);
          const out = head.flexWrap + " " + head.rowGap;
          panel.remove();
          return out;
        })()`),
        "wrap 7px",
        "a narrow dashboard panel's head on a phone",
      );
      await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&${theme}`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".kpi-card"))`));
      await evalIn(
        `[...document.querySelectorAll("button[aria-haspopup]")].find((b) => b.textContent.trim() === "Model").click()`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".pop ul.opts li"))`));
      assert.deepEqual(
        await evalIn<number[]>(
          `[...new Set([...document.querySelectorAll(".pop ul.opts li")].map((li) => li.getBoundingClientRect().height))]`,
        ),
        [38],
        "a popup's rows on a phone",
      );
    } finally {
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false }, pageSession);
    }

    await setViewport(1280, 800, false);
    await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&${theme}`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".head-global .cfg-dot"))`));
    // A tool call's row and a cooldown list as the views draw them
    const looks = await evalIn<Record<string, unknown>>(`(() => {
      const box = document.createElement("div");
      box.innerHTML =
        '<details class="ai-tool"><summary><b>Read usage</b></summary><pre class="ai-tool-body">{}</pre></details>' +
        '<details class="ai-tool" open><summary><b>Read usage</b></summary><pre class="ai-tool-body">{}</pre></details>' +
        '<span class="cooldowns"><span class="acct-chip">a</span><span class="acct-chip">b</span></span>' +
        '<i style="background: var(--amber)"></i>';
      document.body.append(box);
      const turn = (tool) => {
        const m = new DOMMatrixReadOnly(getComputedStyle(tool.querySelector("summary"), "::before").transform);
        return Math.round((Math.atan2(m.b, m.a) * 180) / Math.PI);
      };
      const [closed, open] = box.querySelectorAll(".ai-tool");
      const dot = getComputedStyle(document.querySelector(".head-global .cfg-dot"));
      const cd = getComputedStyle(box.querySelector(".cooldowns"));
      const out = {
        dot: [dot.position, dot.width, dot.height, dot.borderRadius],
        amber: dot.backgroundColor === getComputedStyle(box.querySelector("i")).backgroundColor,
        chevron: [turn(closed), turn(open)],
        cooldowns: [cd.display, cd.flexWrap, cd.columnGap],
      };
      box.remove();
      return out;
    })()`);
    assert.deepEqual(looks, {
      dot: ["absolute", "5px", "5px", "999px"],
      amber: true,
      chevron: [-45, 45],
      cooldowns: ["flex", "wrap", "6px"],
    });
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("the stylesheets keep their cascade in one bundle: a phone's AI page header, narrow dashboard panel head and popup rows, the header's settings dot, the tool calls' chevron and the cooldown list", async () => {
    assert.ok(cdp);
    clearErrors();
    const theme = `lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`;
    await setViewport(390, 844, true);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, pageSession);
    try {
      await goto(`http://127.0.0.1:${pluginPort}/?view=ai&${theme}`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("ai-input"))`));
      assert.equal(
        await evalIn<string>(
          `(() => { const s = getComputedStyle(document.querySelector("header.bar")); return s.paddingLeft + " " + s.paddingRight; })()`,
        ),
        "12px 12px",
        "the AI page's header on a phone",
      );
      assert.equal(
        await evalIn<string>(`(() => {
          const panel = document.createElement("section");
          panel.className = "subscription-card ai-dash-panel span-1";
          panel.style.width = "280px";
          panel.innerHTML = '<div class="subscription-head"><b>Spend</b><span class="plan">7 days</span></div>';
          document.body.append(panel);
          const head = getComputedStyle(panel.firstElementChild);
          const out = head.flexWrap + " " + head.rowGap;
          panel.remove();
          return out;
        })()`),
        "wrap 7px",
        "a narrow dashboard panel's head on a phone",
      );
      await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&${theme}`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".kpi-card"))`));
      await evalIn(
        `[...document.querySelectorAll("button[aria-haspopup]")].find((b) => b.textContent.trim() === "Model").click()`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".pop ul.opts li"))`));
      assert.deepEqual(
        await evalIn<number[]>(
          `[...new Set([...document.querySelectorAll(".pop ul.opts li")].map((li) => li.getBoundingClientRect().height))]`,
        ),
        [38],
        "a popup's rows on a phone",
      );
    } finally {
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false }, pageSession);
    }

    await setViewport(1280, 800, false);
    await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&${theme}`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".head-global .cfg-dot"))`));
    // A tool call's row and a cooldown list as the views draw them
    const looks = await evalIn<Record<string, unknown>>(`(() => {
      const box = document.createElement("div");
      box.innerHTML =
        '<details class="ai-tool"><summary><b>Read usage</b></summary><pre class="ai-tool-body">{}</pre></details>' +
        '<details class="ai-tool" open><summary><b>Read usage</b></summary><pre class="ai-tool-body">{}</pre></details>' +
        '<span class="cooldowns"><span class="acct-chip">a</span><span class="acct-chip">b</span></span>' +
        '<i style="background: var(--amber)"></i>';
      document.body.append(box);
      const turn = (tool) => {
        const m = new DOMMatrixReadOnly(getComputedStyle(tool.querySelector("summary"), "::before").transform);
        return Math.round((Math.atan2(m.b, m.a) * 180) / Math.PI);
      };
      const [closed, open] = box.querySelectorAll(".ai-tool");
      const dot = getComputedStyle(document.querySelector(".head-global .cfg-dot"));
      const cd = getComputedStyle(box.querySelector(".cooldowns"));
      const out = {
        dot: [dot.position, dot.width, dot.height, dot.borderRadius],
        amber: dot.backgroundColor === getComputedStyle(box.querySelector("i")).backgroundColor,
        chevron: [turn(closed), turn(open)],
        cooldowns: [cd.display, cd.flexWrap, cd.columnGap],
      };
      box.remove();
      return out;
    })()`);
    assert.deepEqual(looks, {
      dot: ["absolute", "5px", "5px", "999px"],
      amber: true,
      chevron: [-45, 45],
      cooldowns: ["flex", "wrap", "6px"],
    });
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });
}
