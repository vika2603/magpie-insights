import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import {
  cdp,
  clearErrors,
  consoleErrors,
  evalIn,
  goto,
  magpieStub,
  pageErrors,
  pageSession,
  pluginPort,
  setViewport,
  tmpDir,
  waitFor,
} from "./harness.ts";

const open = async (width = 1316) => {
  await setViewport(width, 900, width < 600);
  await goto(`http://127.0.0.1:${pluginPort}/?view=checks&lang=en&theme=light`);
  await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ck-tile"))`));
};
const providers = () =>
  evalIn<string[]>(
    `[...document.querySelectorAll(".ck-tile .ck-who .ck-note")].map((x) => x.textContent.split(" · ")[0])`,
  );
const chosen = () =>
  evalIn<string[]>(`[...document.querySelectorAll(".ck-models .pick-chip.on")].map((x) => x.textContent)`);

export function registerChecksTests(): void {
  test("model checks: a model and the accounts in use are picked from the start, one click checks them, and the result stays on the account's tile and among the past checks", async () => {
    clearErrors();
    await open();
    assert.deepEqual(await providers(), ["Relay"]);
    assert.equal(await evalIn(`document.querySelector(".ck-past")`), null);
    await evalIn(`document.querySelector(".ck-go .cfg-btn-pri").click()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ck-dial.running"))`));
    // The settings stand meanwhile, and the check can be stopped.
    assert.deepEqual(
      await evalIn(`[
        document.querySelector(".ck-how").disabled,
        document.querySelector(".ck-go button").textContent,
      ]`),
      [true, "Stop"],
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ck-tile .ck-verdict.match"))`));
    await waitFor(() => evalIn<boolean>(`document.querySelector(".ck-tile .ck-score b").textContent === "90"`));
    assert.deepEqual(
      await evalIn(`[
        document.querySelectorAll(".ck-past > li").length,
        document.querySelector(".ck-go .cfg-btn-pri").textContent,
      ]`),
      [1, "Check"],
    );
    // What it came to is a click away.
    await evalIn(`document.querySelector(".ck-open").click()`);
    await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".ck-panel .ck-candidate").length === 1`));
    await evalIn(`document.querySelector(".ck-open").click()`);
    await waitFor(() => evalIn<boolean>(`document.querySelector(".ck-panel") === null`));
    // Its run is told by account, opens to the same, and is deleted until that is undone.
    assert.match(await evalIn<string>(`document.querySelector(".ck-went").textContent`), /Fits$/);
    await evalIn(`document.querySelector(".ck-line-open").click()`);
    await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".ck-run .ck-candidate").length === 1`));
    await evalIn(`document.querySelector(".ck-delete").click()`);
    await waitFor(() => evalIn<boolean>(`document.querySelector(".ck-past") === null`));
    await evalIn(`document.querySelector("#toast button").click()`);
    await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".ck-past > li").length === 1`));
    await evalIn(`document.querySelector(".ck-clear").click()`);
    await waitFor(() => evalIn<boolean>(`document.querySelector(".ck-clear").textContent === "Delete all 1?"`));
    await evalIn(`document.querySelector(".ck-clear").click()`);
    await waitFor(() => evalIn<boolean>(`document.querySelector(".ck-past") === null`));
    await evalIn(`document.querySelector("#toast button").click()`);
    await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".ck-past > li").length === 1`));
    assert.deepEqual([...pageErrors, ...consoleErrors], []);
  });

  test("model checks: a model without a chip is found by its name in the list of all, takes a chip, and is checked beside the one picked before", async () => {
    assert.ok(cdp);
    clearErrors();
    await open();
    const chips = () =>
      evalIn<string[]>(`[...document.querySelectorAll(".ck-models .pick-chip:not(.menu)")].map((x) => x.textContent)`);
    const before = await chips();
    assert.ok(!before.includes("qwen4-max"), `${before}`);
    await evalIn(`document.querySelector(".ck-models .pick-chip.menu").click()`);
    await waitFor(() => evalIn<boolean>(`document.activeElement?.closest(".pick-list .search") != null`));
    await cdp.send("Input.insertText", { text: "qwen4" }, pageSession);
    await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".pick-list [role=option]").length === 1`));
    await evalIn(`document.querySelector(".pick-list [role=option]").click()`);
    await waitFor(async () => (await chosen()).length === 2);
    assert.deepEqual(await chips(), [...before, "qwen4-max"]);
    assert.deepEqual(
      await evalIn(`[...new Set([...document.querySelectorAll(".ck-tile .ck-who b")].map((x) => x.textContent))]`),
      await chosen(),
    );
    const [first] = await chosen();
    const press = (text: string) =>
      evalIn(`[...document.querySelectorAll(".ck-pick-all button")].find((x) => x.textContent === "${text}").click()`);
    await press("Clear");
    await waitFor(async () => (await chosen()).join() === first);
    await press("Select all");
    await waitFor(async () => (await chosen()).join() === `${first},qwen4-max`);
    for (const left of [1, 0]) {
      await evalIn(`document.querySelector(".ck-models .pick-chip.on").click()`);
      await waitFor(async () => (await chosen()).length === left);
    }
    assert.equal(await evalIn(`document.querySelector(".ck-go .cfg-btn-pri").disabled`), true);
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
    await waitFor(async () => (await button()).startsWith("Auto rounds"));
    assert.deepEqual([...pageErrors, ...consoleErrors], []);
  });

  test("model checks: a round is added with the plus, and each effort picked has a tile", async () => {
    clearErrors();
    await open();
    await evalIn(`document.querySelector(".ck-more-round").click()`);
    await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".ck-tile .ck-rounds .ck-dot.match").length === 2`));
    await evalIn(`[...document.querySelectorAll(".ck-efforts button")].find((x) => x.textContent === "low").click()`);
    await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".ck-tile").length === 2`));
    assert.deepEqual([...pageErrors, ...consoleErrors], []);
  });

  test("model checks: a model with a fast mode can be checked both ways, a Claude model has no speed to pick", async () => {
    clearErrors();
    await open();
    const speed = `document.querySelector('.ck-set[aria-label="Speed"]')`;
    const chip = (model: string) => evalIn(`document.querySelector('.ck-models [data-model="${model}"]').click()`);
    assert.equal(await evalIn(speed), null);
    await chip("gpt-6-luna");
    await chip("claude-opus-5.5");
    await waitFor(() => evalIn<boolean>(`${speed} !== null`));
    await evalIn(`[...${speed}.querySelectorAll("button")].find((x) => x.textContent === "Fast").click()`);
    await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".ck-tile").length === 2`));
    assert.deepEqual(
      await evalIn(`[...document.querySelectorAll(".ck-tile .ck-note")].map((x) => x.textContent.split(" · ").at(-1))
        .filter((x) => x === "Default" || x === "Fast")`),
      ["Default", "Fast"],
    );
    assert.deepEqual([...pageErrors, ...consoleErrors], []);
  });

  test("model checks: an account picked is the only one checked until it is let go, and several with several models are a table", async () => {
    clearErrors();
    await open();
    const click = (i: number) => evalIn(`document.querySelectorAll(".ck-accounts .pick-chip")[${i}].click()`);
    const pressed = () =>
      evalIn(`[...document.querySelectorAll(".ck-accounts .pick-chip")].map((x) => x.getAttribute("aria-pressed"))`);
    assert.deepEqual([await pressed(), await providers()], [["true", "false", "false"], ["Relay"]]);
    await click(2);
    await waitFor(async () => (await providers()).join() === "Claude");
    assert.deepEqual(await pressed(), ["false", "false", "true"]);
    await click(1);
    await waitFor(async () => (await providers()).length === 2);
    await evalIn(`[...document.querySelectorAll(".ck-efforts button")].find((x) => x.textContent === "low").click()`);
    await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".ck-table .ck-tile").length === 4`));
    assert.deepEqual(await evalIn(`[...document.querySelectorAll(".ck-row .ck-note")].map((x) => x.textContent)`), [
      "Relay",
      "Claude",
    ]);
    await click(0);
    await waitFor(() => evalIn<boolean>(`document.querySelector(".ck-table") === null`));
    assert.deepEqual([...pageErrors, ...consoleErrors], []);
  });

  test("model checks: an account that does not fit is paused once its card is confirmed, and put back by Undo", async () => {
    assert.ok(cdp && magpieStub);
    clearErrors();
    magpieStub.swapped = true;
    const set = path.join(tmpDir, "pool-set");
    const sent = () => (fs.existsSync(set) ? fs.readFileSync(set, "utf8").trim().split("\n") : []);
    const press = (text: string) =>
      evalIn(`[...document.querySelectorAll(".ck-pause button")].find((x) => x.textContent === "${text}").click()`);
    try {
      await open();
      await evalIn(`document.querySelector(".ck-models .pick-chip.menu").click()`);
      await waitFor(() => evalIn<boolean>(`document.activeElement?.closest(".pick-list .search") != null`));
      await cdp.send("Input.insertText", { text: "swapped" }, pageSession);
      await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".pick-list [role=option]").length === 1`));
      await evalIn(`document.querySelector(".pick-list [role=option]").click()`);
      await waitFor(async () => (await chosen()).length === 2);
      await evalIn(`document.querySelector('.ck-models [data-model="claude-opus-5.5"]').click()`);
      await waitFor(async () => (await chosen()).join() === "swapped-1");
      await evalIn(`document.querySelector(".ck-go .cfg-btn-pri").click()`);
      // Three rounds before an account is said not to fit.
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ck-tile .ck-verdict.differs"))`), 40_000);
      await waitFor(() => evalIn<boolean>(`document.querySelector(".ck-go .cfg-btn-pri")?.textContent === "Check"`));
      await evalIn(`document.querySelector(".ck-open").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ck-pause button"))`));
      await press("Pause this account");
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ck-pause .ai-action.pending"))`));
      assert.match(await evalIn<string>(`document.querySelector(".ck-pause").textContent`), /b@example\.com/);
      assert.deepEqual(sent(), []);
      await press("Cancel");
      await waitFor(() => evalIn<boolean>(`document.querySelector(".ck-pause .ai-action") === null`));
      await press("Pause this account");
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ck-pause .ai-action.pending"))`));
      await press("Confirm");
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ck-paused"))`));
      assert.equal(await evalIn(`document.querySelector(".ck-paused").textContent`), "Paused b@example.comUndo");
      const paused = "provider pool codex --accounts a@example.com · 100X";
      assert.deepEqual(sent(), [paused]);
      await evalIn(`document.querySelector(".ck-paused button").click()`);
      await waitFor(() => evalIn<boolean>(`document.querySelector(".ck-paused") === null`));
      assert.deepEqual(sent(), [paused, `${paused},b@example.com`]);
      // Its result would stand on Overview in the tests after this one.
      const runs = await evalIn<number>(`document.querySelectorAll(".ck-past > li").length`);
      await evalIn(`document.querySelector(".ck-delete").click()`);
      await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".ck-past > li").length === ${runs - 1}`));
      assert.deepEqual([...pageErrors, ...consoleErrors], []);
    } finally {
      magpieStub.swapped = false;
    }
  });

  test("model checks on a phone: the page does not scroll sideways, and the strip of models shows the one picked", async () => {
    clearErrors();
    await open(390);
    await evalIn(`[...document.querySelectorAll(".ck-models .pick-chip:not(.menu)")].at(-1).click()`);
    const seen = await waitFor(() =>
      evalIn<{ left: number; right: number } | null>(`(() => {
        const strip = document.querySelector(".ck-models").getBoundingClientRect();
        const on = [...document.querySelectorAll(".ck-models .pick-chip.on")].at(-1).getBoundingClientRect();
        return on.left >= strip.left && on.right <= strip.right ? { left: on.left, right: on.right } : null;
      })()`),
    );
    assert.ok(seen.left >= 0 && seen.right <= 390);
    assert.ok(await evalIn<boolean>(`document.documentElement.scrollWidth <= innerWidth`));
    assert.deepEqual([...pageErrors, ...consoleErrors], []);
  });
}
