import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { AiStore } from "../src/server/ai/index.ts";
import { build } from "../src/server/build.ts";
import { createOps } from "../src/server/ops.ts";
import { OTHER } from "../src/server/stats.ts";
import { executeReadTool, summarizeToolResult } from "../src/server/tools/index.ts";
import { foldRows, rowChange, rowsNote } from "../src/shared/analysisTable.ts";
import { cellParam, parseCellParam } from "../src/shared/cellParam.ts";
import { setLangSource } from "../src/shared/i18n.ts";
import { tableCsv } from "../src/shared/tableExport.ts";
import { buildViewportContext } from "../src/shared/viewport.ts";
import { atNoon, DAY, HOUR, ledgerOf, req, stubMagpie } from "./fixtures.mjs";

const pivotOf = async (rows, query) =>
  (await build(stubMagpie(), ledgerOf(rows), "analysis", new URLSearchParams(query))).data;

test("analysis: show all lists every row instead of merging the rest into Other", async () => {
  const now = Date.now() - HOUR;
  const rows = Array.from({ length: 45 }, (_, i) => req(now + i, { model: `m${String(i).padStart(2, "0")}` }));
  const top = await pivotOf(rows, "period=7d&rows=model&cols=none");
  assert.equal(top.rows.length, 41);
  assert.equal(top.rows.at(-1).id, OTHER);
  const all = await pivotOf(rows, "period=7d&rows=model&cols=none&all=1");
  assert.equal(all.all, true);
  assert.equal(all.rows.length, 45);
  assert.ok(!all.rows.some((r) => r.id === OTHER));
});

test("analysis: hour columns over many hours switch to dates unless all are asked for", async () => {
  const now = Date.now();
  const rows = Array.from({ length: 70 }, (_, i) => req(now - i * HOUR - 60000));
  const coarse = await pivotOf(rows, "period=7d&rows=callerKey&cols=hour");
  assert.equal(coarse.colDim, "day");
  assert.equal(coarse.colFrom, "hour");
  assert.ok(coarse.columns.length <= 4);
  const fine = await pivotOf(rows, "period=7d&rows=callerKey&cols=hour&all=1");
  assert.equal(fine.colDim, "hour");
  assert.equal(fine.colFrom, "");
  assert.equal(fine.columns.length, 70);
});

test("analysis: show all coarsens time columns past 100 instead of listing every hour", async () => {
  const now = Date.now();
  const rows = Array.from({ length: 150 }, (_, i) => req(now - i * HOUR - 60000));
  const d = await pivotOf(rows, "period=30d&rows=callerKey&cols=hour&all=1");
  assert.equal(d.colDim, "day");
  assert.equal(d.colFrom, "hour");
  assert.ok(d.columns.length <= 8);
});

test("analysis: a sort orders every row before the top 40 are picked, and Other stays last", async () => {
  const now = Date.now() - HOUR;
  // m00..m44 by falling cost; only m44, the cheapest, was used by key k2.
  const rows = Array.from({ length: 45 }, (_, i) =>
    req(now + i, { model: `m${String(i).padStart(2, "0")}`, cost: 100 - i }),
  );
  rows.push(req(now + 50, { model: "m44", callerKeyId: "k2", callerKeyName: "K2", cost: 1 }));
  rows.push(req(now - 8 * DAY, { model: "m00", cost: 200 }));
  const ids = (d) => d.rows.map((r) => r.id);

  const byRank = await pivotOf(rows, "period=7d&rows=model&cols=callerKey");
  assert.equal(byRank.sort, "");
  assert.ok(!ids(byRank).includes("m44"));

  const byCol = await pivotOf(rows, "period=7d&rows=model&cols=callerKey&sort=-col:k2");
  assert.equal(byCol.sort, "-col:k2");
  assert.equal(ids(byCol)[0], "m44");
  assert.equal(ids(byCol).at(-1), OTHER);
  assert.equal(byCol.rows.length, 41);

  const cheapest = await pivotOf(rows, "period=7d&rows=model&cols=none&sort=total");
  assert.deepEqual(ids(cheapest).slice(0, 2), ["m44", "m43"]);
  assert.equal(ids(cheapest).at(-1), OTHER);

  const byName = await pivotOf(rows, "period=7d&rows=model&cols=none&sort=-name");
  assert.equal(ids(byName)[0], "m44");

  // m00 cost 200 the week before and 100 now; every other model is new, so it falls the most.
  const fall = await pivotOf(rows, "period=7d&rows=model&cols=none&sort=delta");
  assert.equal(ids(fall)[0], "m00");
  const rise = await pivotOf(rows, "period=7d&rows=model&cols=none&sort=-delta");
  assert.equal(ids(rise)[0], "m01");

  const share = await pivotOf(rows, "period=7d&rows=model&cols=callerKey&sort=-pct:k2");
  assert.equal(ids(share)[0], "m44");
  const bogus = await pivotOf(rows, "period=7d&rows=model&cols=none&sort=nope");
  assert.equal(bogus.sort, "");
  assert.deepEqual(ids(bogus), ids(byRank));
});

test("analysis: a cell carries the metric and what its tooltip shows, not every statistic", async () => {
  const now = Date.now() - HOUR;
  const d = await pivotOf([req(now, { cost: 1 / 3 })], "period=7d&rows=callerKey&cols=model&metric=avgMs");
  const cell = d.rows[0].cells.m1;
  assert.deepEqual(Object.keys(cell).sort(), [
    "avgMs",
    "avgTtft",
    "calls",
    "cost",
    "errors",
    "hitRate",
    "rejected",
    "tokens",
  ]);
  assert.equal(cell.cost, 0.333333);
  assert.equal(cell.avgMs, 2000);
});

test("analysis: each cell counts its tries without a known price, as do the row, column and grand totals", async () => {
  const now = Date.now() - HOUR;
  const d = await pivotOf(
    [
      req(now, { model: "m1", cost: 2 }),
      req(now + 1, { model: "m2", priced: false, cost: 0 }),
      req(now + 2, { model: "m2", priced: false, cost: 0 }),
      req(now + 3, { model: "m2", callerKeyId: "k2", priced: false, cost: 0 }),
    ],
    "period=7d&rows=callerKey&cols=model",
  );
  const k1 = d.rows.find((r) => r.id === "k1");
  assert.equal(k1.cells.m2.unpriced, 2);
  assert.equal(k1.cells.m1.unpriced, undefined, "absent when none");
  assert.equal(k1.stat.unpriced, 2);
  assert.equal(d.rows.find((r) => r.id === "k2").cells.m2.unpriced, 1);
  assert.equal(d.columns.find((c) => c.id === "m2").stat.unpriced, 3);
  assert.equal(d.total.unpriced, 3);
});

test("analysis: date columns over many days switch to weeks", async () => {
  const rows = Array.from({ length: 70 }, (_, i) => req(Date.now() - i * DAY - HOUR));
  const d = await pivotOf(rows, "period=all&rows=callerKey&cols=day");
  assert.equal(d.colDim, "week");
  assert.equal(d.colFrom, "day");
  assert.ok(d.columns.length <= 11);
});

test("analysis: the previous period's values come by the same rows and cells", async () => {
  const now = Date.now() - HOUR;
  const rows = [
    req(now, { callerKeyId: "k1", model: "m1", cost: 3 }),
    req(now + 1, { callerKeyId: "k2", callerKeyName: "K2", model: "m1", cost: 5 }),
    req(now - 8 * DAY, { callerKeyId: "k1", model: "m1", cost: 2 }),
    req(now - 8 * DAY + 1, { callerKeyId: "k1", model: "m2", cost: 4 }),
  ];
  const d = await pivotOf(rows, "period=7d&rows=callerKey&cols=model");
  assert.ok(d.compare.label);
  assert.equal(d.compare.total, 6);
  assert.equal(d.compare.rows.k1, 6);
  assert.equal(d.compare.rows.k2, undefined);
  assert.equal(d.compare.cells["k1\u001fm1"], 2);
  // m2 had no use this period and the columns have no "Other", so its previous cost has no cell.
  assert.equal(d.compare.cells["k1\u001fm2"], undefined);
  const all = await pivotOf(rows, "period=all&rows=callerKey&cols=model");
  assert.equal(all.compare, null);
});

test("analysis: a cell breaks down by the one dimension asked for off its axes, else by the first that splits it", async () => {
  const now = Date.now() - HOUR;
  const rows = [req(now, { effort: "high" }), req(now + 1, { effort: "low", callerKeyId: "k2" })];
  const d = await pivotOf(rows, "period=7d&rows=model&cols=none&cell=m1&parts=effort");
  assert.deepEqual(d.cell.partDims, ["effort"]);
  assert.deepEqual(d.cell.parts.effort.map((x) => x.id).sort(), ["high", "low"]);
  const dflt = await pivotOf(rows, "period=7d&rows=model&cols=none&cell=m1");
  assert.deepEqual(dflt.cell.partDims, ["callerKey"], "provider, account and agent each hold the whole cell");
  const offAxes = await pivotOf(rows, "period=7d&rows=provider&cols=account&cell=claude%1Fclaude%2Fx%40a&parts=model");
  assert.deepEqual(offAxes.cell.partDims, ["model"], "one asked for wins though it splits nothing");
  const axis = await pivotOf(rows, "period=7d&rows=provider&cols=account&cell=claude%1Fclaude%2Fx%40a&parts=account");
  assert.deepEqual(axis.cell.partDims, ["callerKey"], "an axis is no breakdown");
});

test("analysis: the default breakdown skips a dimension whose largest part holds 95% of the metric, and falls back to the first off the axes when every one does", async () => {
  const now = Date.now() - HOUR;
  // One provider, agent, key and effort hold everything; account a@a holds 99% of the cost and half the requests.
  const rows = [req(now, { providerAccount: "a@a", cost: 99 }), req(now + 1, { providerAccount: "b@a", cost: 1 })];
  const open = (q) => pivotOf(rows, `period=7d&rows=model&cols=none&cell=m1&${q}`);
  assert.deepEqual((await open("metric=calls")).cell.partDims, ["account"], "requests split by account");
  const byCost = await open("metric=cost");
  assert.deepEqual(byCost.cell.partDims, ["provider"], "no candidate splits the cost, so the first off the axes");
  assert.deepEqual((await open("metric=hitRate")).cell.partDims, ["provider"], "a ratio splits by cost");

  rows.push(req(now + 2, { providerAccount: "b@a", cost: 20 }));
  const split = await open("metric=cost");
  assert.deepEqual(split.cell.partDims, ["account"], "a@a holds 99 of 120");
  assert.deepEqual(
    split.cell.parts.account.map((x) => [x.name, x.cost]),
    [
      ["a@a", 99],
      ["b@a", 21],
    ],
  );
  const asked = await open("metric=cost&parts=provider");
  assert.deepEqual(asked.cell.partDims, ["provider"], "one asked for wins though it splits nothing");
  assert.deepEqual(
    asked.cell.parts.provider.map((x) => x.cost),
    [120],
  );
});

test('analysis: a "(none)" row or column opens like any other, and an open row carries no column', async () => {
  const now = Date.now() - HOUR;
  const rows = [
    req(now, { model: "", cost: 1 }),
    req(now + 1, { model: "", callerKeyId: "k2", callerKeyName: "K2", cost: 2 }),
    req(now + 2, { cost: 4 }),
    req(now + 3, { callerKeyId: "k2", callerKeyName: "K2", cost: 8 }),
  ];
  const byModel = "period=7d&rows=model&cols=callerKey";
  const byKey = "period=7d&rows=callerKey&cols=model";
  const listed = await pivotOf(rows, byModel);
  assert.ok(
    listed.rows.some((r) => r.id === ""),
    "the rows have a (none) row",
  );
  assert.equal(listed.cell, undefined, "nothing is open without a cell");
  assert.ok(
    (await pivotOf(rows, byKey)).columns.some((c) => c.id === ""),
    "the columns have a (none) column",
  );

  const open = (query, cell) => pivotOf(rows, `${query}&cell=${encodeURIComponent(cell)}`);
  const noneRow = await open(byModel, cellParam(""));
  assert.deepEqual([noneRow.cell.row, "col" in noneRow.cell, noneRow.cell.calls, noneRow.cell.cost], ["", false, 2, 3]);
  const noneCell = await open(byModel, cellParam("", "k2"));
  assert.deepEqual([noneCell.cell.row, noneCell.cell.col, noneCell.cell.calls, noneCell.cell.cost], ["", "k2", 1, 2]);
  const noneCol = await open(byKey, cellParam("k1", ""));
  assert.deepEqual([noneCol.cell.row, noneCol.cell.col, noneCol.cell.calls, noneCol.cell.cost], ["k1", "", 1, 1]);
  const row = await open(byModel, cellParam("m1"));
  assert.deepEqual([row.cell.row, "col" in row.cell, row.cell.calls], ["m1", false, 2]);
  // an address written before empty ids were marked keeps naming the (none) column
  const old = await open(byKey, "k1\u001f");
  assert.deepEqual([old.cell.col, old.cell.calls], ["", 1]);

  assert.equal(parseCellParam(""), null);
  for (const [r, c] of [
    ["", undefined],
    ["m1", undefined],
    ["", ""],
    ["m1", ""],
    ["", "k1"],
    ["m1", "k1"],
  ]) {
    const back = parseCellParam(cellParam(r, c));
    assert.deepEqual([back.row, back.col], [r, c], JSON.stringify([r, c]));
    assert.ok(cellParam(r, c), "a parameter that names something is never empty");
  }
});

test("analysis: a date compares with the date as far before it as the baseline lies", async () => {
  const now = Date.now();
  const at = now - 2 * DAY - HOUR;
  const rows = [req(at, { cost: 3 }), req(at - 7 * DAY, { cost: 2 }), req(at - 8 * DAY, { cost: 5 })];
  const d = await pivotOf(rows, "period=7d&rows=model&cols=day");
  assert.equal(d.compare.unmatched, "");
  assert.equal(d.compare.cells[`m1\u001f${dateOf(at)}`], 2);
  assert.equal(d.compare.rows.m1, 7);
  const byDay = await pivotOf(rows, "period=7d&rows=day&cols=model");
  assert.equal(byDay.compare.rows[dateOf(at)], 2);
  assert.equal(byDay.compare.cells[`${dateOf(at)}\u001fm1`], 2);
  const week = await pivotOf(rows, "period=7d&rows=model&cols=day&vs=week");
  assert.equal(week.compare.cells[`m1\u001f${dateOf(at)}`], 2);
});

test("analysis: a sort by change orders dates by the change shown; weeks that do not line up keep their time order", async () => {
  const now = Date.now();
  // The dates' costs are 10, 5 and 8 against 9, 1 and 8 a week before: changes of +1, +4 and 0.
  const [a, b, c] = [2, 3, 4].map((n) => now - n * DAY - HOUR);
  const rows = [
    ...[a, b, c].map((at, i) => req(at, { cost: [10, 5, 8][i] })),
    ...[a, b, c].map((at, i) => req(at - 7 * DAY, { cost: [9, 1, 8][i] })),
  ];
  const d = await pivotOf(rows, "period=7d&rows=day&cols=model&sort=-delta");
  assert.equal(d.sort, "-delta");
  assert.deepEqual(
    d.rows.map((r) => r.id),
    [b, a, c].map(dateOf),
  );
  // 30 days are not whole weeks, so weeks have no change to sort by: the sort is dropped, and the lit header with it.
  const weeks = await pivotOf(rows, "period=30d&rows=week&cols=model&sort=-delta");
  assert.equal(weeks.compare.unmatched, "week");
  assert.equal(weeks.sort, "");
  const ids = weeks.rows.map((r) => r.id);
  assert.deepEqual(ids, ids.toSorted());
});

test("analysis: a page's sort by a column its table does not show gives way to the ranking, which the pivot tool keeps for any metric", async () => {
  const now = Date.now() - HOUR;
  // By cost m1, m2, m3; by cache read m3, m2, m1.
  const rows = [1, 2, 3].map((i) => req(now + i, { model: `m${i}`, cost: 4 - i, cache_read: 100 * i }));
  const ids = (d) => d.rows.map((r) => r.id);
  const byCost = await pivotOf(rows, "period=7d&rows=model&cols=none&metric=cost&sort=-eff:cacheRead");
  assert.equal(byCost.sort, "");
  assert.deepEqual(ids(byCost), ["m1", "m2", "m3"]);
  const byCache = await pivotOf(rows, "period=7d&rows=model&cols=none&metric=hitRate&sort=-eff:cacheRead");
  assert.equal(byCache.sort, "-eff:cacheRead");
  assert.deepEqual(ids(byCache), ["m3", "m2", "m1"]);
  // A column no longer shown, and a share of the row of a ratio, sort nothing either.
  assert.equal((await pivotOf(rows, "period=7d&rows=callerKey&cols=model&sort=-col:gone")).sort, "");
  assert.equal((await pivotOf(rows, "period=7d&rows=callerKey&cols=model&metric=hitRate&sort=-pct:m1")).sort, "");
  const ctx = { magpie: stubMagpie(), ledger: ledgerOf(rows), bin: "" };
  const tool = await executeReadTool("pivot_usage", { period: "7d", row: "model", sort: "-eff:cacheRead" }, ctx);
  assert.equal(tool.sort, "-eff:cacheRead");
  assert.equal(tool.rows[0].id, "m3");
});

test("analysis: hours of 7 and 30 days compare with the hour a period before at any time of day, Other with the hours it holds, and a baseline a day longer does not", async (t) => {
  // The views' clock is UTC+8; each case pins now at a time of its day.
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-04T12:00:00+08:00") });
  const wall = (stamp) => Date.parse(`${stamp}+08:00`);
  const hourId = (ms) => `${new Date(ms + 8 * HOUR).toISOString().slice(0, 13)}:00`;
  const pivotAt = async (rows, query) => {
    const ledger = ledgerOf(rows);
    ledger.adoptClock({ offset: 480, shift: 0 });
    return (await build(stubMagpie(), ledger, "analysis", new URLSearchParams(query))).data;
  };
  for (const time of ["00:17", "08:17", "23:17"]) {
    const now = wall(`2026-12-04T${time}:00`);
    t.mock.timers.setTime(now);
    for (const [days, query] of [
      [7, "period=7d&rows=hour&cols=model"],
      [30, "period=30d&rows=hour&cols=none&all=1"],
    ]) {
      // The window's first hour, an hour in its middle and the hour now, each with a request a period before.
      const shown = [wall("2026-12-04T00:30:00") - (days - 1) * DAY, now - 2 * DAY - 3 * HOUR, now - 10 * 60000];
      const rows = shown.flatMap((at, i) => [req(at, { cost: 10 + i }), req(at - days * DAY, { cost: 1 + i })]);
      const d = await pivotAt(rows, query);
      const label = `${query} at ${time}`;
      assert.equal(d.compare.unmatched, "", label);
      assert.deepEqual(
        shown.map((at) => d.compare.rows[hourId(at)]),
        [1, 2, 3],
        label,
      );
      if (days === 7) {
        assert.deepEqual(
          shown.map((at) => d.compare.cells[`${hourId(at)}\u001fm1`]),
          [1, 2, 3],
          label,
        );
      }
    }

    // A request in every hour of the range and of the 7 whole days before it, the later hours dearer: the latest 40
    // hours are listed and Other holds the rest. Other's previous value is the hours a week before those, not the
    // baseline's hours past this time of day, whose hours of today have not come yet.
    const start = wall("2026-12-04T00:00:00") - 6 * DAY;
    const hours = Math.floor((now - start) / HOUR) + 1;
    const all = [
      ...Array.from({ length: hours }, (_, k) => req(start + k * HOUR + 5 * 60000, { cost: 100 + k })),
      ...Array.from({ length: 7 * 24 }, (_, k) => req(start - 7 * DAY + k * HOUR + 5 * 60000, { cost: 1 + k })),
    ];
    const d = await pivotAt(all, "period=7d&rows=hour&cols=model");
    const folded = Array.from({ length: hours - 40 }, (_, k) => k);
    const before = folded.reduce((a, k) => a + 1 + k, 0);
    const other = d.rows.find((r) => r.id === OTHER);
    assert.equal(
      other.stat.cost,
      folded.reduce((a, k) => a + 100 + k, 0),
      time,
    );
    assert.equal(d.compare.rows[OTHER], before, time);
    assert.equal(d.compare.cells[`${OTHER}\u001fm1`], before, time);
    assert.deepEqual(
      rowChange(d, other),
      { unit: "pct", value: (other.stat.cost - before) / before, now: other.stat.cost },
      time,
    );
  }
  // In the last hour of the day a custom baseline of the range's 7 days lines up, and one of 8 days does not.
  const rows = [req(wall("2026-12-03T09:30:00"), { cost: 2 }), req(wall("2026-11-26T09:30:00"), { cost: 1 })];
  const custom = (from) => `period=7d&rows=hour&cols=model&vs=custom&vsFrom=${from}&vsTo=2026-11-27`;
  assert.equal((await pivotAt(rows, custom("2026-11-21"))).compare.unmatched, "");
  assert.equal((await pivotAt(rows, custom("2026-11-20"))).compare.unmatched, "hour");
});

test("analysis: across a change of daylight saving time, hours of 7 and 30 days compare with the same clock hour as many days before, and the baseline is whole days", async (t) => {
  // The views read days and hours in this process's zone; America/Los_Angeles moved its clocks on 2026-03-08
  // (no 02:00) and 2026-11-01 (01:00 twice).
  const zone = process.env.TZ;
  process.env.TZ = "America/Los_Angeles";
  t.after(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-08T10:17:00") });
  const pad = (n) => String(n).padStart(2, "0");
  const hourId = (ms) => {
    const d = new Date(ms);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:00`;
  };
  const daysBack = (id, n) => {
    const d = new Date(`${id.slice(0, 10)}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - n);
    return `${d.toISOString().slice(0, 10)}${id.slice(10)}`;
  };
  const sums = (rows) => {
    const out = new Map();
    for (const r of rows) out.set(hourId(Date.parse(r.t)), (out.get(hourId(Date.parse(r.t))) ?? 0) + r.cost);
    return out;
  };
  for (const day of [
    "2026-11-01",
    "2026-11-04",
    "2026-11-08",
    "2026-12-05",
    "2026-03-08",
    "2026-03-15",
    "2026-04-10",
  ]) {
    const now = Date.parse(`${day}T10:17:00`);
    t.mock.timers.setTime(now);
    for (const days of [7, 30]) {
      const first = new Date(`${day}T00:00:00`);
      first.setDate(first.getDate() - (days - 1));
      const from = new Date(first);
      from.setDate(from.getDate() - days);
      // A request 5 minutes into every hour that passed, from the baseline's first midnight until now.
      const rows = [];
      for (let at = from.getTime() + 5 * 60000; at < now; at += HOUR) rows.push(req(at, { cost: rows.length + 1 }));
      const baseline = rows.filter((r) => Date.parse(r.t) < first.getTime());
      const shown = sums(rows.filter((r) => Date.parse(r.t) >= first.getTime()));
      const before = sums(baseline);
      // Built whole, as a copy is, so that no hour is merged into Other to keep the page small.
      const q = new URLSearchParams(`period=${days}d&rows=hour&cols=none&all=1`);
      const d = (await build(stubMagpie(), ledgerOf(rows), "analysis", q, null, { whole: true })).data;
      const label = `${days}d at ${day} 10:17`;
      assert.equal(d.compare.unmatched, "", label);
      assert.equal(
        d.compare.total,
        baseline.reduce((a, r) => a + r.cost, 0),
        `${label}: the baseline is its whole days`,
      );
      const wrong = [...shown.keys()].filter((id) => d.compare.rows[id] !== before.get(daysBack(id, days)));
      assert.deepEqual(
        wrong.map((id) => [id, d.compare.rows[id], before.get(daysBack(id, days))]),
        [],
        label,
      );
    }
  }

  // In the week after the clocks went forward, 02:00 of 2026-03-01 is a week before an hour that never was, so it is
  // in no row: Other's previous value, by row and by cell, is the hours a week before its own hours only.
  const got = {};
  const want = {};
  for (const stamp of ["2026-03-08T03:17", "2026-03-08T10:17", "2026-03-09T10:17"]) {
    const now = Date.parse(`${stamp}:00`);
    t.mock.timers.setTime(now);
    const first = new Date(`${stamp.slice(0, 10)}T00:00:00`);
    first.setDate(first.getDate() - 6);
    const from = new Date(first);
    from.setDate(from.getDate() - 7);
    const rows = [];
    for (let at = from.getTime() + 5 * 60000; at < now; at += HOUR) rows.push(req(at, { cost: rows.length + 1 }));
    const before = sums(rows.filter((r) => Date.parse(r.t) < first.getTime()));
    const d = await pivotOf(rows, "period=7d&rows=hour&cols=model");
    const listed = new Set(d.rows.map((r) => r.id));
    const folded = [...sums(rows.filter((r) => Date.parse(r.t) >= first.getTime())).keys()].filter(
      (id) => !listed.has(id),
    );
    const other = folded.reduce((a, id) => a + (before.get(daysBack(id, 7)) ?? 0), 0);
    assert.ok(listed.has(OTHER) && folded.length > 0, `${stamp}: Other holds hours`);
    got[stamp] = { row: d.compare.rows[OTHER], cell: d.compare.cells[`${OTHER}\u001fm1`] };
    want[stamp] = { row: other, cell: other };
  }
  assert.deepEqual(got, want, "Other's previous value");
});

test("analysis: a baseline of another length leaves dates, weeks and hours without a previous value, and says so", async () => {
  const now = Date.now();
  const at = now - 2 * DAY - HOUR;
  const rows = [req(at, { cost: 3 }), req(at - 7 * DAY, { cost: 2 })];
  const from = dateOf(at - 9 * DAY);
  const to = dateOf(at - 7 * DAY);
  const d = await pivotOf(rows, `period=7d&rows=model&cols=day&vs=custom&vsFrom=${from}&vsTo=${to}`);
  assert.equal(d.compare.unmatched, "day");
  assert.deepEqual(d.compare.cells, {});
  assert.equal(d.compare.rows.m1, 2, "rows of another dimension still compare");
  const byDay = await pivotOf(rows, `period=7d&rows=day&cols=model&vs=custom&vsFrom=${from}&vsTo=${to}`);
  assert.equal(byDay.compare.unmatched, "day");
  assert.deepEqual(byDay.compare.rows, {});
  assert.equal(byDay.compare.total, 2);
  // 30 days are not whole weeks.
  assert.equal((await pivotOf(rows, "period=30d&rows=model&cols=week")).compare.unmatched, "week");
});

test("analysis: rows of a time dimension come in time order unless a sort is asked for", async () => {
  const day = Date.now() - 3 * DAY;
  const start = new Date(day).setHours(0, 0, 0, 0);
  // By requests the ranking would be 09, 05, 01, 03.
  const rows = [9, 9, 9, 5, 5, 1, 3].map((h, i) => req(start + h * HOUR + 60000 + i));
  const d = await pivotOf(rows, "period=7d&rows=hourOfDay&cols=weekday&metric=calls");
  assert.deepEqual(
    d.rows.map((r) => r.id),
    ["01", "03", "05", "09"],
  );
  const ranked = await pivotOf(rows, "period=7d&rows=hourOfDay&cols=weekday&metric=calls&sort=-total");
  assert.deepEqual(
    ranked.rows.map((r) => r.id),
    ["09", "05", "01", "03"],
  );
});

test("analysis: the cache read/write ratio and output per request are metrics, ranked by cost as ratios are", async () => {
  const now = Date.now() - HOUR;
  const rows = [
    req(now, { model: "big", cost: 10, cache_read: 100, cache_write: 100, out: 10 }),
    req(now + 1, { model: "small", cost: 1, cache_read: 900, cache_write: 1, out: 900 }),
  ];
  for (const metric of ["readWrite", "avgOutput"]) {
    const d = await pivotOf(rows, `period=7d&rows=model&cols=none&metric=${metric}`);
    assert.equal(d.metric, metric);
    assert.deepEqual(
      d.rows.map((r) => r.id),
      ["big", "small"],
    );
  }
  const d = await pivotOf(rows, "period=7d&rows=model&cols=callerKey&metric=readWrite");
  assert.equal(d.rows[1].cells.k1.readWrite, 900);
});

test("analysis: a table without columns collects latency percentiles only for a latency metric", async () => {
  const now = Date.now() - HOUR;
  const rows = [100, 200, 4000].map((ttft, i) => req(now + i, { ttft_ms: ttft }));
  const cost = await pivotOf(rows, "period=7d&rows=callerKey&cols=none");
  assert.equal(cost.total.p95Ttft, undefined);
  assert.equal(cost.rows[0].stat.p95Ttft, undefined);
  const ttft = await pivotOf(rows, "period=7d&rows=callerKey&cols=none&metric=avgTtft");
  assert.ok(ttft.rows[0].stat.p95Ttft > 0);
});

test("analysis: a one-day cell's trend is by hour over that day, and a cell of no time over the range", async (ctx) => {
  atNoon(ctx);
  const at = Date.now() - 2 * DAY - HOUR;
  const rows = [req(at), req(at - HOUR)];
  const day = dateOf(at);
  const d = await pivotOf(rows, `period=7d&rows=model&cols=day&cell=m1%1F${day}`);
  assert.equal(d.cell.bucket, "hour");
  assert.equal(d.cell.series.length, 24);
  assert.ok(d.cell.series.every((b) => b.time.startsWith(day)));
  assert.equal(
    d.cell.series.reduce((n, b) => n + b.calls, 0),
    2,
  );
  const byRow = await pivotOf(rows, `period=7d&rows=day&cols=model&cell=${day}%1Fm1`);
  assert.equal(byRow.cell.series.length, 24);
  const whole = await pivotOf(rows, "period=7d&rows=model&cols=callerKey&cell=m1%1Fk1");
  assert.equal(whole.cell.bucket, "day");
});

/** Loads a page module: bundled first, since page sources import without file extensions. */
async function loadUi(entry) {
  const out = await esbuild.build({
    entryPoints: [fileURLToPath(new URL(entry, import.meta.url))],
    bundle: true,
    format: "esm",
    platform: "neutral",
    write: false,
    logLevel: "silent",
  });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString("base64")}`);
}

test("a drill-down filter selects the one value it names, even one with a comma or a leading !", async () => {
  const { filterOf } = await loadUi("../src/ui/format.ts");
  assert.deepEqual(filterOf("model", "m1"), { model: "m1" });
  assert.deepEqual(filterOf("model", "a,b"), { model: "a\\,b" });
  assert.deepEqual(filterOf("purpose", "!x"), { purpose: "\\!x" });
  assert.equal(filterOf("model", OTHER), null);
});

test("a ratio's row and column figures are named overall, a sum's total, in the CSV copy and the AI snapshot", async () => {
  const now = Date.now() - HOUR;
  const rows = [req(now), req(now + 1, { model: "m2", callerKeyId: "k2", callerKeyName: "K2" })];
  const of = (metric) =>
    inEnglish(async () => {
      const query = new URLSearchParams(`period=7d&rows=callerKey&cols=model&metric=${metric}`);
      const state = await build(stubMagpie(), ledgerOf(rows), "analysis", query);
      return {
        head: tableCsv({ view: "analysis", data: state.data }).text.split("\n")[0],
        snapshot: buildViewportContext({ view: "analysis", ...state }).summary,
      };
    });
  const ratio = await of("hitRate");
  assert.match(ratio.head, /^Gateway key,Overall,/);
  assert.match(ratio.snapshot, /^- K1 \[overall 80\.0%/m);
  assert.match(ratio.snapshot, /^- Overall by column: m1=80\.0% · m2=80\.0%$/m);
  const sum = await of("cost");
  assert.match(sum.head, /^Gateway key,Total,/);
  assert.match(sum.snapshot, /^- K1 \[total \$1\.00/m);
  assert.match(sum.snapshot, /^- Column totals: m1=\$1\.00 · m2=\$1\.00$/m);
});

test("the footnote counts the rows shown, folded and merged into Other, which add up to every row, and the fold says what it holds", async () => {
  const now = Date.now() - HOUR;
  // 4 models over 1% of the cost and 87 under it: 40 rows and Other with 51, as a busy gateway's 30 days by model and date.
  const rows = Array.from({ length: 91 }, (_, i) =>
    req(now + i, { model: `m${String(i).padStart(2, "0")}`, cost: i < 4 ? 1000 - i : 0.1 }),
  );
  const note = (q) =>
    inEnglish(async () => {
      const d = await pivotOf(rows, `period=30d&rows=model&${q}`);
      const { shown, folded } = foldRows(d, d.rows);
      return { ...rowsNote(d, shown, folded), shown: shown.length, folded: folded.length };
    });
  const byCost = await note("cols=day");
  assert.equal(byCost.caption, "91 rows by Estimated cost: 4 shown, 36 folded, 51 merged into Other");
  assert.deepEqual([byCost.shown, byCost.folded], [4, 37]);
  assert.equal(byCost.fold, "36 more rows and Other (51 merged) · $8.70");
  const byName = await note("cols=none&sort=name");
  assert.equal(byName.caption, "91 rows in the order chosen: 4 shown, 36 folded, 51 merged into Other");
  const all = await note("cols=none&all=1");
  assert.equal(all.caption, "91 rows by Estimated cost", "show all lists every row and folds none");
  assert.equal(all.folded, 0);

  // With 15 rows over 1% and Other among the rest, the fold holds Other alone.
  const many = Array.from({ length: 45 }, (_, i) => req(now + i, { model: `m${String(i).padStart(2, "0")}` }));
  const d = await pivotOf(many, "period=30d&rows=model&cols=none");
  const shown = d.rows.slice(0, 40);
  const held = await inEnglish(() => rowsNote(d, shown, d.rows.slice(40)));
  assert.equal(held.caption, "45 rows by Estimated cost: 40 shown, 5 merged into Other");
  assert.equal(held.fold, "Other (5 merged) · $5.00");
  const zh = rowsNote(d, shown, d.rows.slice(40));
  assert.equal(zh.caption, "共 45 行，按估算费用排序：显示 40 行，5 行并入“其他”");
  assert.equal(zh.fold, "“其他”（并入 5 行） · $5.00");
});

test("analysis: each row has its trend by day, or by hour over two days or less, in 31 buckets at most, and none with a time axis or every row", async (ctx) => {
  atNoon(ctx);
  const now = Date.now();
  const date = (n) => new Date(now - n * DAY).toLocaleDateString("sv-SE");
  const rows = [
    req(now - HOUR, { cost: 3 }),
    req(now - 2 * DAY, { cost: 5 }),
    req(now - 2 * DAY + 1, { model: "m2", cost: 7 }),
    // 45 more models: 40 rows show and Other holds the rest.
    ...Array.from({ length: 45 }, (_, i) =>
      req(now - HOUR + i, { model: `x${String(i).padStart(2, "0")}`, cost: 0.01 }),
    ),
  ];
  const week = await pivotOf(rows, "period=7d&rows=model&cols=callerKey");
  assert.equal(week.trend.bucket, "day");
  assert.deepEqual(
    week.trend.buckets.map((b) => [b.from, b.to]),
    [6, 5, 4, 3, 2, 1, 0].map((n) => [date(n), date(n)]),
  );
  assert.deepEqual(week.trend.rows.m1, [0, 0, 0, 0, 5, 0, 3]);
  assert.deepEqual(week.trend.rows.m2, [0, 0, 0, 0, 7, 0, 0]);
  assert.deepEqual(Object.keys(week.trend.rows).sort(), week.rows.map((r) => r.id).sort());
  assert.equal(week.trend.rows[OTHER].at(-1), 0.07, "Other holds 7 of the 47 models");

  const day = await pivotOf(rows, "period=24h&rows=model&cols=none");
  assert.equal(day.trend.bucket, "hour");
  assert.ok(day.trend.buckets.length >= 23 && day.trend.buckets.length <= 25);
  const lastHour = `${date(0)}T${String(new Date(now - HOUR).getHours()).padStart(2, "0")}:00`;
  assert.deepEqual(day.trend.buckets.at(-1), { from: lastHour, to: lastHour });
  assert.equal(day.trend.rows.m1.at(-1), 3);

  // 91 days in 31 buckets of 3 days, the first from the range's first row.
  const long = await pivotOf([...rows, req(now - 90 * DAY, { cost: 11 })], "period=all&rows=model&cols=none");
  assert.equal(long.trend.buckets.length, 31);
  assert.deepEqual(long.trend.buckets[0], { from: date(90), to: date(88) });
  assert.equal(long.trend.buckets.at(-1).to, date(0));
  assert.deepEqual([long.trend.rows.m1[0], long.trend.rows.m1.reduce((a, b) => a + b, 0)], [11, 19]);

  for (const q of [
    "rows=model&cols=day",
    "rows=model&cols=hour",
    "rows=week&cols=model",
    "rows=model&cols=none&all=1",
  ]) {
    const d = await pivotOf(rows, `period=7d&${q}`);
    assert.equal(d.trend, undefined, q);
  }
});

test("analysis: a ratio's trend has no value in a bucket of fewer than 10 requests", async (ctx) => {
  atNoon(ctx);
  const now = Date.now();
  const rows = [
    ...Array.from({ length: 10 }, (_, i) => req(now - HOUR + i)),
    ...Array.from({ length: 9 }, (_, i) => req(now - 2 * DAY + i)),
  ];
  const d = await pivotOf(rows, "period=7d&rows=model&cols=none&metric=hitRate");
  assert.deepEqual(d.trend.rows.m1, [null, null, null, null, null, null, 0.8]);
  const calls = await pivotOf(rows, "period=7d&rows=model&cols=none&metric=calls");
  assert.deepEqual(calls.trend.rows.m1, [0, 0, 0, 0, 9, 0, 10]);
});

test("the CSV copy of a pivot writes the columns shown in their order, as plain numbers rounded as shown", async () => {
  const stat = { cost: 7518.8943791500005, calls: 3 };
  const state = {
    view: "analysis",
    data: {
      metric: "cost",
      rowDim: "callerKey",
      colDim: "model",
      dims: { callerKey: "Gateway key", model: "Model" },
      columns: [{ id: "m1", name: "m1", stat }],
      rows: [{ id: "k1", name: "K1", stat, cells: { m1: { cost: 0.00123456 } } }],
      compare: { label: "Previous 7d", total: 1000, rows: { k1: 5000 }, cells: {}, unmatched: "" },
    },
  };
  const [head, first] = (await inEnglish(() => tableCsv(state))).text.split("\n");
  assert.equal(head, "Gateway key,Total,Change (%),m1");
  assert.equal(first, "K1,7518.89,50,0.0012");
  const flat = {
    view: "analysis",
    data: {
      ...state.data,
      metric: "hitRate",
      colDim: "",
      columns: [],
      rows: [
        {
          id: "k1",
          name: "K1",
          stat: { hitRate: 0.93149, cacheRead: 1e6 + 0.4, cacheWrite: 10, readWrite: 1e5 + 0.04, cost: 2.005 },
          cells: {},
        },
      ],
      compare: { ...state.data.compare, rows: { k1: 0.9 } },
    },
  };
  const csv = (await inEnglish(() => tableCsv(flat))).text.split("\n");
  assert.equal(
    csv[0],
    "Gateway key,Cache hit rate,Change (pp),Cache read tokens,Cache write tokens,Cache read/write ratio,Estimated cost",
  );
  assert.equal(csv[1], "K1,0.931,3.1,1000000,10,100000,2.01");
});

test("the CSV copy of a pivot writes each change in the unit the page shows it in, a new row's as new, and shares as shown", async () => {
  const stat = { cost: 3, calls: 3, avgTtft: 1250 };
  const data = {
    metric: "cost",
    rowDim: "callerKey",
    colDim: "model",
    dims: { callerKey: "Gateway key", model: "Model" },
    columns: [
      { id: "m1", name: "m1", stat: { cost: 4 } },
      { id: "m2", name: "m2", stat: { cost: 1 } },
    ],
    rows: [
      { id: "k1", name: "K1", stat, cells: { m1: { cost: 2 }, m2: { cost: 1 } } },
      { id: "k2", name: "K2", stat: { cost: 2, avgTtft: 900 }, cells: { m1: { cost: 2 } } },
    ],
    compare: { label: "Previous 7d", total: 1, rows: { k1: 2, k2: 1000 }, cells: {}, unmatched: "" },
  };
  const csvOf = (d, share = null) => inEnglish(() => tableCsv({ view: "analysis", data: d }, share));
  const shares = (await csvOf(data, "row")).text.split("\n");
  assert.deepEqual(shares, [
    "Gateway key,Total,Change (%),m1 (share of row),m2 (share of row)",
    "K1,3,50,0.667,0.333",
    "K2,2,-100,1,",
  ]);
  const ttft = (await csvOf({ ...data, metric: "avgTtft", colDim: "", columns: [] })).text.split("\n");
  assert.match(ttft[0], /^Gateway key,TTFT,Change \(ms\),/);
  // K1 was 2 ms and K2 1000 ms: TTFT changes by 1248 and -100 ms.
  assert.match(ttft[1], /^K1,1250,1248,/);
  assert.match(ttft[2], /^K2,900,-100,/);
  const fresh = { ...data, compare: { ...data.compare, rows: {} } };
  assert.match((await csvOf(fresh)).text.split("\n")[1], /^K1,3,new,/);
});

test("pivot_usage tool: rows by columns with plain ids for merged groups, the previous period and any filter", async () => {
  const now = Date.now() - HOUR;
  const rows = [
    ...Array.from({ length: 10 }, (_, i) => req(now + i, { model: `m${i}`, cost: 10 - i, effort: "high" })),
    req(now + 20, { callerKeyId: "k2", callerKeyName: "K2", model: "m0", cost: 2, effort: "low" }),
    req(now - 8 * DAY, { model: "m0", cost: 4, effort: "high" }),
  ];
  const ctx = { magpie: stubMagpie(), ledger: ledgerOf(rows), bin: "" };
  const res = await executeReadTool("pivot_usage", { period: "7d", row: "callerKey", col: "model" }, ctx);
  assert.equal(res.col, "model");
  assert.equal(res.columns.length, 9);
  assert.deepEqual(res.columns.at(-1), { other: true, name: "Other", value: 3 });
  assert.ok(!JSON.stringify(res).includes(OTHER));
  const k1 = res.rows.find((r) => r.id === "k1");
  assert.equal(k1.value, 55);
  assert.equal(k1.requests, 10);
  assert.equal(k1.previous, 4);
  assert.equal(k1.values[0], 10);
  assert.equal(res.rows.find((r) => r.id === "k2").values[1], null);
  setLangSource(() => "en");
  try {
    assert.equal(summarizeToolResult("pivot_usage", res), "2 rows by Gateway key × Model");
  } finally {
    setLangSource(() => "zh");
  }

  const high = await executeReadTool("pivot_usage", { period: "7d", row: "callerKey", effort: "high" }, ctx);
  assert.deepEqual(
    high.rows.map((r) => [r.id, r.value]),
    [["k1", 55]],
  );
  assert.equal(high.col, null);
  assert.equal(high.rows[0].values, undefined);

  const cheap = await executeReadTool("pivot_usage", { period: "7d", row: "model", sort: "total" }, ctx);
  assert.equal(cheap.sort, "total");
  assert.equal(cheap.rows[0].id, "m9");

  const bad = await executeReadTool("pivot_usage", { row: "nope" }, ctx);
  assert.ok(bad.error);
});

/** `fn` with English interface text; this file's language source is Chinese otherwise. */
async function inEnglish(fn) {
  setLangSource(() => "en");
  try {
    return await fn();
  } finally {
    setLangSource(() => "zh");
  }
}

test("analysis without columns by TTFT gives each row its TTFT p95 beside the average, on the page and in its copy", async () => {
  const now = Date.now() - HOUR;
  const rows = [100, 200, 300, 400, 4000].map((ttft, i) => req(now + i, { ttft_ms: ttft }));
  const d = await pivotOf(rows, "period=7d&rows=callerKey&cols=none&metric=avgTtft");
  const k1 = d.rows.find((r) => r.id === "k1");
  assert.equal(k1.stat.avgTtft, 1000);
  assert.ok(Math.abs(k1.stat.p95Ttft - 4000) <= 4000 * 0.045, String(k1.stat.p95Ttft));
  const csv = await inEnglish(() => tableCsv({ view: "analysis", data: d }));
  const [head, first] = csv.text.split("\n").map((line) => line.split(","));
  const col = head.indexOf("TTFT p95");
  assert.equal(head[col - 2], "TTFT", "after TTFT and its change");
  assert.equal(Number(first[col]), Math.round(k1.stat.p95Ttft));
  // A pivot by another metric does not collect them for its many cells.
  assert.equal((await pivotOf(rows, "period=7d&rows=callerKey&cols=model")).total.p95Ttft, undefined);
});

/** A local calendar date, as the ledger's clock reads it in these tests. */
const dateOf = (ms) => new Date(ms).toLocaleDateString("sv");

test("analysis: changes compare with the previous period, the same period last week or days picked, and say which", async () => {
  const now = Date.now();
  const rows = [req(now - HOUR, { cost: 5 }), req(now - 7 * HOUR, { cost: 3 }), req(now - 7 * DAY - HOUR, { cost: 2 })];
  const day = dateOf(now - 7 * DAY - HOUR);
  const compareOf = async (query) =>
    (await inEnglish(() => pivotOf(rows, `rows=callerKey&cols=none&${query}`))).compare;

  const prev = await compareOf("period=hours&hours=6");
  assert.deepEqual([prev.vs, prev.label, prev.total], ["", "Previous 6h", 3]);
  const week = await compareOf("period=hours&hours=6&vs=week");
  assert.deepEqual([week.vs, week.label, week.total], ["week", "Same period last week", 2]);
  const picked = await compareOf(`period=hours&hours=6&vs=custom&vsFrom=${day}&vsTo=${day}`);
  assert.deepEqual([picked.vs, picked.from, picked.to, picked.total], ["custom", day, day, 2]);
  assert.ok(picked.label && picked.label !== prev.label);
  // Days that run past today ask for the default.
  const ahead = await compareOf(`period=hours&hours=6&vs=custom&vsFrom=${day}&vsTo=${dateOf(now + 2 * DAY)}`);
  assert.equal(ahead.vs, "");
  // A range without a previous period compares with days picked, not with a week earlier.
  assert.equal((await compareOf(`period=all&vs=custom&vsFrom=${day}&vsTo=${day}`)).total, 2);
  assert.equal(await compareOf("period=all&vs=week"), null);
});

test("a cached analysis is built again once rows change in the days it compares with", async () => {
  const now = Date.now();
  const at = now - 7 * DAY - HOUR;
  const ledger = ledgerOf([req(now - HOUR, { cost: 5 }), req(at, { cost: 2 })]);
  const ops = createOps({
    magpie: stubMagpie(),
    ledger,
    source: "",
    aiModel: "",
    magpieBin: "",
    aiStore: new AiStore(20),
    configStore: null,
    onUrlChanged: null,
  });
  const q = `view=analysis&period=hours&hours=6&rows=callerKey&cols=none&vs=custom&vsFrom=${dateOf(at)}&vsTo=${dateOf(at)}`;
  const baselineCost = async () => (await ops.table.view({ q: new URLSearchParams(q) })).body.data.compare.total;
  assert.equal(await baselineCost(), 2);
  ledger.merge([req(at + 1, { cost: 4 })]);
  assert.equal(await baselineCost(), 6);
});

test("the analysis share of row or column survives a trip through the page's URL and fetches nothing", async () => {
  const { readLocalUi, localUiChanges } = await loadUi("../src/ui/urlState.ts");
  const { viewDataKey } = await import("../src/shared/params.ts");
  const q = new URLSearchParams("view=analysis&rows=model");
  for (const [k, v] of Object.entries(localUiChanges({ share: "row" }))) q.set(k, String(v));
  assert.equal(readLocalUi(new URLSearchParams(q.toString())).share, "row");
  assert.equal(viewDataKey(q), viewDataKey(new URLSearchParams("view=analysis&rows=model")));
  assert.deepEqual(localUiChanges({ share: "value" }), { share: null }, "the default leaves the URL");
  assert.equal(readLocalUi(new URLSearchParams("share=nope")).share, "value");
});
