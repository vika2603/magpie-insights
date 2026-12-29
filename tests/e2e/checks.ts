import assert from "node:assert/strict";
import { test } from "node:test";
import {
  cdp,
  clearErrors,
  consoleErrors,
  evalIn,
  goto,
  pageErrors,
  pageSession,
  pluginPort,
  setViewport,
  waitFor,
} from "./harness.ts";

const open = async (width = 1316) => {
  await setViewport(width, 900, width < 600);
  await goto(`http://127.0.0.1:${pluginPort}/?view=checks&lang=en&theme=light`);
  await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ck-tile"))`));
};
const chosen = () => evalIn<string>(`document.querySelector(".ck-chip.on").textContent`);

export function registerChecksTests(): void {
  test("model checks: a model and the accounts in use are picked from the start, one click checks them, what the model says shows as it comes, and the result stays on the account's tile and among the past checks", async () => {
    clearErrors();
    await open();
    assert.deepEqual(
      await evalIn(`[...document.querySelectorAll(".ck-tile")].map((x) => [
        x.querySelector(".ck-who .ck-note").textContent,
        x.querySelector("input").checked,
      ])`),
      [
        ["Relay", true],
        ["Claude", false],
      ],
    );
    assert.equal(await evalIn(`document.querySelector(".ck-past")`), null);
    await evalIn(`document.querySelector(".ck-go .cfg-btn-pri").click()`);
    await waitFor(() => evalIn<boolean>(`/12, 47/.test(document.querySelector(".ck-heard")?.textContent ?? "")`));
    // Nothing can be picked meanwhile, and the check can be stopped.
    assert.deepEqual(
      await evalIn(`[
        [...document.querySelectorAll(".ck-tile input")].every((x) => x.disabled),
        document.querySelector(".ck-go button").textContent,
      ]`),
      [true, "Stop"],
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ck-tile .ck-verdict.match"))`));
    assert.deepEqual(
      await evalIn(`[
        document.querySelector(".ck-tile .ck-score b").textContent,
        document.querySelector(".ck-heard"),
        document.querySelectorAll(".ck-past > li").length,
        document.querySelector(".ck-go .cfg-btn-pri").textContent,
      ]`),
      ["90", null, 1, "Check"],
    );
    assert.deepEqual([...pageErrors, ...consoleErrors], []);
  });

  test("model checks: a model without a chip is found by its name in the list of all, and takes a chip", async () => {
    assert.ok(cdp);
    clearErrors();
    await open();
    const chips = () =>
      evalIn<string[]>(`[...document.querySelectorAll(".ck-chip:not(.more)")].map((x) => x.textContent)`);
    const before = await chips();
    assert.ok(!before.includes("qwen4-max"), `${before}`);
    await evalIn(`document.querySelector(".ck-chip.more").click()`);
    await waitFor(() => evalIn<boolean>(`document.activeElement?.type === "search"`));
    await cdp.send("Input.insertText", { text: "qwen4" }, pageSession);
    await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".ck-all [role=option]").length === 1`));
    await evalIn(`document.querySelector(".ck-all [role=option]").click()`);
    await waitFor(async () => (await chosen()) === "qwen4-max");
    assert.deepEqual(await chips(), [...before.slice(0, -1), "qwen4-max"]);
    assert.equal(await evalIn(`document.querySelector(".ck-all")`), null);
    assert.deepEqual([...pageErrors, ...consoleErrors], []);
  });

  test("model checks: a missing agent is told of before a check, and found once its path is given", async () => {
    clearErrors();
    await open();
    const button = () => evalIn<string>(`document.querySelector(".ck-find").textContent`);
    assert.equal(await button(), "Claude Code not found · Set up");
    await evalIn(`document.querySelector(".ck-find").click()`);
    await waitFor(() => evalIn<boolean>(`document.activeElement?.closest(".ck-path") !== null`));
    await cdp?.send("Input.insertText", { text: "/opt/claude" }, pageSession);
    await evalIn(`document.querySelector(".ck-path button").click()`);
    await waitFor(async () => (await button()) === "");
    assert.deepEqual([...pageErrors, ...consoleErrors], []);
  });

  test("model checks: a round is added with the plus, and each effort picked has a tile", async () => {
    clearErrors();
    await open();
    await evalIn(`document.querySelector(".ck-more-round").click()`);
    await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".ck-tile .ck-rounds .ck-dot.match").length === 2`));
    await evalIn(`[...document.querySelectorAll(".ck-efforts button")].find((x) => x.textContent === "low").click()`);
    await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".ck-tile").length === 4`));
    assert.deepEqual([...pageErrors, ...consoleErrors], []);
  });

  test("model checks on a phone: the page does not scroll sideways, and the strip of models shows the one picked", async () => {
    clearErrors();
    await open(390);
    await evalIn(`[...document.querySelectorAll(".ck-chip:not(.more)")].at(-1).click()`);
    const seen = await waitFor(() =>
      evalIn<{ left: number; right: number } | null>(`(() => {
        const strip = document.querySelector(".ck-models").getBoundingClientRect();
        const on = document.querySelector(".ck-chip.on").getBoundingClientRect();
        return on.left >= strip.left && on.right <= strip.right ? { left: on.left, right: on.right } : null;
      })()`),
    );
    assert.ok(seen.left >= 0 && seen.right <= 390);
    assert.ok(await evalIn<boolean>(`document.documentElement.scrollWidth <= innerWidth`));
    assert.deepEqual([...pageErrors, ...consoleErrors], []);
  });
}
