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
    await waitFor(() => evalIn<boolean>(`document.activeElement?.type === "search"`));
    await cdp.send("Input.insertText", { text: "qwen4" }, pageSession);
    await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".ck-all [role=option]").length === 1`));
    await evalIn(`document.querySelector(".ck-all [role=option]").click()`);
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

  test("model checks: none runs by itself until a schedule is turned on, which shows when the next one is due", async () => {
    clearErrors();
    await open();
    const press = (selector: string, text: string) =>
      evalIn(`[...document.querySelectorAll("${selector}")].find((x) => x.textContent === "${text}").click()`);
    const line = () => evalIn<string | null>(`document.querySelector(".ck-scheduled")?.textContent ?? null`);
    const dialog = async () => {
      await evalIn(`document.querySelector(".ck-schedule").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ck-acts"))`));
    };
    assert.equal(await line(), null);
    await dialog();
    await press(".ck-extra button", "Weekly");
    await press(".ck-acts button", "Turn on");
    assert.match((await waitFor(line)) ?? "", /^Weekly · .+ · 1 account · next /);
    await dialog();
    await press(".ck-acts button", "Turn off");
    await waitFor(async () => (await line()) === null);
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
