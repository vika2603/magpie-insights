// forecast_spend: spend so far in the day, week or month, burn rates back from now, and the projection to the period's
// end with its range and basis, for all traffic or one key, account, provider or model.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withLang } from "../src/server/lang.ts";
import { executeReadTool, summarizeToolResult } from "../src/server/tools/index.ts";
import { ledgerOf, req, stubMagpie } from "./fixtures.mjs";

/** Thursday 2026-12-10 12:00 on this process's clock, which the ledger keeps until it reads magpie's. */
const at = (day, hour, minute = 0) => new Date(2026, 11, day, hour, minute).getTime();
const NOW = at(10, 12);

function forecastLedger() {
  return ledgerOf([
    req(at(10, 11, 30), { cost: 2 }),
    req(at(10, 8), { cost: 4 }),
    req(at(10, 9), { cost: 1, callerKeyId: "k2", callerKeyName: "K2", model: "m2" }),
    req(at(9, 14), { cost: 6 }),
    req(at(8, 10), { cost: 8 }),
    req(at(2, 10), { cost: 10 }),
    req(new Date(2026, 10, 15, 10).getTime(), { cost: 20 }),
  ]);
}

const forecast = (args) =>
  withLang("en", () =>
    executeReadTool("forecast_spend", args, { magpie: stubMagpie(), ledger: forecastLedger(), bin: "" }),
  );

test("the month's projection is spent so far plus the last day's rate over the hours left, with its range and basis", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const res = await forecast({});
  assert.equal(res.horizon, "month");
  assert.equal(res.spentUsd, 31);
  assert.equal(res.period.hoursLeft, 516);
  assert.deepEqual(res.burnRates.last24h, { costUsd: 13, perHourUsd: 0.5417, requests: 4 });
  assert.deepEqual(res.burnRates.last6h, { costUsd: 7, perHourUsd: 1.1667, requests: 3 });
  assert.deepEqual(res.burnRates.last7d.costUsd, 21);
  assert.deepEqual(
    [res.projection.totalUsd, res.projection.lowUsd, res.projection.highUsd],
    [310.5, 95.5, 633],
    "the 24h rate, then the slowest (7 days) and the fastest (6 hours)",
  );
  assert.match(res.projection.basis, /last 24 hours' average of \$0\.5417 per hour over the 516 hours left/);
  assert.equal(res.previousPeriod.costUsd, 20);
  assert.match(res.notes.join(" "), /key limits were not read: that needs the plugin's admin key/);
  assert.equal(
    await withLang("en", () => summarizeToolResult("forecast_spend", res)),
    "$31 so far · about $310.5 by the end of this month",
  );
});

test("a day's or a week's forecast, and one of a key, a model or an account", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const day = await forecast({ horizon: "day" });
  assert.deepEqual([day.spentUsd, day.period.hoursLeft, day.projection.totalUsd], [7, 12, 13.5]);
  const week = await forecast({ horizon: "week" });
  assert.equal(week.spentUsd, 21, "the week starts on Monday");
  assert.equal(week.previousPeriod.costUsd, 10);

  const key = await forecast({ scope: "key", id: "K2", horizon: "day" });
  assert.deepEqual([key.id, key.spentUsd, key.projection.totalUsd], ["K2 (k2)", 1, 1.5]);
  const model = await forecast({ scope: "model", id: "m2" });
  assert.equal(model.spentUsd, 1);
  const account = await forecast({ scope: "account", id: "claude/x@a" });
  assert.equal(account.spentUsd, 31);
  assert.ok(Array.isArray(account.quotaWindows));
});

test("an account to forecast is named as the other tools name it, its alias or reference", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const magpie = stubMagpie({
    accounts: async () => ({ data: [{ provider: "claude", kind: "account", id: "c1", user: "x@a", label: "work" }] }),
  });
  const ledger = forecastLedger();
  const run = (args) => withLang("en", () => executeReadTool("forecast_spend", args, { magpie, ledger, bin: "" }));
  const byAlias = await run({ scope: "account", id: "claude/work" });
  assert.deepEqual([byAlias.id, byAlias.spentUsd], ["claude/work (claude/x@a)", 31]);
  assert.equal((await run({ scope: "account", id: "work (claude/work)" })).spentUsd, 31);
  await assert.rejects(run({ scope: "account", id: "claude/nobody" }), /No account is named "claude\/nobody"/);
});

test("an unknown scope or horizon, or a scope without its id, is an error naming what is accepted", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  assert.match(
    (await forecast({ scope: "team" })).error,
    /Unknown scope: team\. Use all, key, account, provider, model/,
  );
  assert.match((await forecast({ horizon: "year" })).error, /Unknown horizon: year\. Use day, week, month/);
  assert.match((await forecast({ scope: "key" })).error, /A forecast for one key needs its id/);
});
