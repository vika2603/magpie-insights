// The Accounts view's texts: how its rows and panels write times, cycles, shares and run-out forecasts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

async function pageModule() {
  const out = await esbuild.build({
    stdin: {
      contents: `export * from "./src/ui/accountsText.ts"; export { setLangSource } from "./src/shared/i18n.ts";`,
      resolveDir: fileURLToPath(new URL("..", import.meta.url)),
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    platform: "neutral",
    write: false,
    logLevel: "silent",
  });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString("base64")}`);
}

const { cycleSpan, fmtLeft, limitTone, setLangSource, shareList, shortTime, windowRunOutText } = await pageModule();
setLangSource(() => "en");
/** A time on the reader's clock, which the texts write. */
const local = (month, day, hour, minute = 0) => new Date(2026, month - 1, day, hour, minute);
const HOUR = 3_600_000;

test("a cooldown's time left reads m:ss under an hour and h:mm:ss from an hour on", () => {
  assert.equal(fmtLeft(59), "0:59");
  assert.equal(fmtLeft(61), "1:01");
  assert.equal(fmtLeft(3600), "1:00:00");
  assert.equal(fmtLeft(3725), "1:02:05");
});

test("a time later today shows its clock, and a time on another day its date", () => {
  const now = local(12, 4, 9).getTime();
  assert.equal(shortTime(local(12, 4, 13, 40).toISOString(), now), "13:40");
  assert.equal(shortTime(local(12, 7, 10).toISOString(), now), "12-07");
  assert.equal(shortTime(null, now), "");
});

test("a cycle within a day names its day once and both clocks, and a longer one its two dates", () => {
  assert.equal(cycleSpan(local(12, 4, 8).toISOString(), local(12, 4, 13).toISOString()), "12-04 08:00–13:00");
  assert.equal(cycleSpan(local(11, 25, 0).toISOString(), local(12, 2, 0).toISOString()), "11-25–12-02");
});

test("a key's shares list the first three and count the rest with those the list leaves out", () => {
  const shares = [0.5, 0.25, 0.15, 0.1].map((share, i) => ({ name: `k${i}`, share }));
  assert.equal(shareList(shares), "k0 50% · k1 25% · k2 15% · 1 more");
  assert.equal(shareList(shares.slice(0, 2), 2), "k0 50% · k1 25% · 2 more");
  assert.equal(shareList(shares.slice(0, 3)), "k0 50% · k1 25% · k2 15%");
});

test("a key limit is coloured as a quota window: warn from 70%, danger from 85%", () => {
  assert.deepEqual([69.9, 70, 84.9, 85, 100].map(limitTone), ["ok", "warn", "warn", "danger", "danger"]);
});

test("a window's run-out says when, and the span of readings its pace rests on when it is known", () => {
  const now = local(12, 4, 9).getTime();
  assert.equal(windowRunOutText(now, now), "Runs out now");
  assert.equal(windowRunOutText(now - HOUR, now, 3), "Runs out now at the pace of the last 3h");
  assert.equal(windowRunOutText(now, now, 0.5), "Runs out now at the pace of the last 30m");
  assert.equal(windowRunOutText(now + 5 * HOUR, now), "Runs out in ≈ 5 h");
  assert.equal(windowRunOutText(now + 5 * HOUR, now, 1.5), "Runs out in ≈ 5 h at the pace of the last 1.5h");
});
