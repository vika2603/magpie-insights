import assert from "node:assert/strict";
import { test } from "node:test";
import { DARK_TK } from "./fixtures.ts";
import {
  clearErrors,
  consoleErrors,
  evalIn,
  goto,
  pageErrors,
  pluginPort,
  setViewport,
  startPlugin,
  waitFor,
} from "./harness.ts";
import { shot } from "./helpers.ts";

export function registerSettingsTests(): void {
  test("settings after the service restarted with another token: the dialog's request loads the page again instead of saying settings cannot be reached", async () => {
    await setViewport(1280, 800, false);
    clearErrors();
    await goto(`http://127.0.0.1:${pluginPort}/?view=usage&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("[data-open-settings]"))`));
    await evalIn(`(() => {
      window.__ALIVE = 1;
      sessionStorage.removeItem("cfgUnreachable");
      new MutationObserver(() => {
        if (document.querySelector(".cfg-modal")?.textContent?.includes("cannot be accessed")) sessionStorage.setItem("cfgUnreachable", "1");
      }).observe(document.body, { subtree: true, childList: true, characterData: true });
    })()`);
    try {
      await startPlugin("c".repeat(32));
      await evalIn(`document.querySelector("[data-open-settings]").click()`);
      await waitFor(
        () =>
          evalIn<boolean>(
            `window.__ALIVE === undefined && document.readyState === "complete" && Boolean(document.querySelector("[data-open-settings]"))`,
          ),
        8000,
      );
      assert.equal(await evalIn<string | null>(`sessionStorage.getItem("cfgUnreachable")`), null);
      assert.doesNotMatch(await evalIn<string>(`location.search`), /token=/);

      // The page loaded again has the new token: the dialog loads the settings.
      await evalIn(`document.querySelector("[data-open-settings]").click()`);
      await waitFor(() => evalIn<boolean>(`document.getElementById("cfg-model-picker")?.disabled === false`));
      assert.equal(await evalIn<boolean>(`Boolean(document.querySelector(".cfg-modal .cfg-banner"))`), false);
      await evalIn(`document.querySelector(".cfg-close").click()`);
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".cfg-modal")`));
    } finally {
      await startPlugin("a".repeat(32));
    }
    assert.deepEqual(pageErrors, []);
  });

  test("settings model picker: ArrowDown moves the active row from the current model and Enter picks the next one", async () => {
    await setViewport(1280, 800, false);
    clearErrors();
    await goto(`http://127.0.0.1:${pluginPort}/?view=usage&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("[data-open-settings]"))`));
    await evalIn(`document.querySelector("[data-open-settings]").click()`);
    // The picker opens once the dialog has loaded the settings.
    await waitFor(() => evalIn<boolean>(`document.getElementById("cfg-model-picker")?.disabled === false`));
    await evalIn(`document.getElementById("cfg-model-picker").click()`);
    await waitFor(() => evalIn<boolean>(`document.activeElement?.closest(".cfg-picker-menu") != null`));
    const rows = await evalIn<{ names: string[]; cur: number; sel: number }>(`(() => {
      const opts = [...document.querySelectorAll(".cfg-picker-menu .cfg-picker-opt")];
      return {
        names: opts.map((li) => li.textContent.trim()),
        cur: opts.findIndex((li) => li.classList.contains("cur")),
        sel: opts.findIndex((li) => li.classList.contains("sel")),
      };
    })()`);
    assert.ok(rows.cur >= 0 && rows.cur < rows.names.length - 1, JSON.stringify(rows));
    assert.equal(rows.sel, rows.cur, "the active row starts at the current model");
    const key = (k: string) =>
      evalIn(
        `document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(k)}, bubbles: true }))`,
      );
    await key("ArrowDown");
    await waitFor(() =>
      evalIn<boolean>(
        `document.querySelector(".cfg-picker-menu .cfg-picker-opt.sel")?.textContent.trim() === ${JSON.stringify(rows.names[rows.cur + 1])}`,
      ),
    );
    await key("Enter");
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".cfg-picker-menu")`));
    assert.equal(
      await evalIn<string>(`document.querySelector(".cfg-picker-val").textContent.trim()`),
      rows.names[rows.cur + 1],
    );
    assert.equal(
      await evalIn<string | undefined>(`document.activeElement?.id`),
      "cfg-model-picker",
      "the focus goes back to the picker button",
    );
    assert.ok(await evalIn<boolean>(`Boolean(document.querySelector(".cfg-modal"))`), "Enter closed the dialog");
    await evalIn(`document.querySelector(".cfg-close").click()`);
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".cfg-modal")`));
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("settings on a phone: each field's hint fits its field whole, in English and Chinese", async () => {
    clearErrors();
    await setViewport(390, 844, true);
    for (const lang of ["en", "zh"]) {
      await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=${lang}&theme=light`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("[data-open-settings]"))`));
      await evalIn(`document.querySelector("[data-open-settings]").click()`);
      await waitFor(() =>
        evalIn<boolean>(
          `Boolean(document.querySelector(".cfg-modal .cfg-input")) && !document.querySelector(".cfg-modal .cfg-input:disabled")`,
        ),
      );
      const cut = await evalIn<string[]>(`(() => {
        const ctx = document.createElement("canvas").getContext("2d");
        return [...document.querySelectorAll(".cfg-modal input[placeholder]")].filter((i) => i.offsetWidth && !i.value).flatMap((i) => {
          const ph = getComputedStyle(i, "::placeholder");
          ctx.font = ph.fontSize + " " + ph.fontFamily;
          const cs = getComputedStyle(i);
          const room = i.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
          const need = ctx.measureText(i.placeholder).width;
          return need > room ? [i.placeholder + ": " + Math.round(need) + " > " + Math.round(room)] : [];
        });
      })()`);
      assert.deepEqual(cut, [], lang);
      await shot(`settings-390-light-${lang}`);
      await evalIn(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".cfg-modal")`));
    }
    assert.deepEqual(pageErrors, []);
  });
}
