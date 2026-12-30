// Rolled-up days (ledger/rollup.ts): a ledger restored from a saved copy holds its older days as
// rollup entries, and every view, change and new clock must come out as from the rows themselves.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import { after, before, test } from "node:test";
import { build } from "../src/server/build.ts";
import { Ledger } from "../src/server/ledger.ts";
import { writeSyntheticStore } from "./synthetic.mjs";

const DAY = 86400000;
const NOW = Date.UTC(2026, 11, 4, 4);
const CLOCK = { offset: 480, shift: 0 };
const realNow = Date.now;
let root = "";
let saved = "";

before(async () => {
  Date.now = () => NOW;
  root = await fs.mkdtemp(`${os.tmpdir()}/rollup-test-`);
  saved = `${root}/saved`;
  await writeSyntheticStore(saved, { rows: 24000, days: 40, now: NOW, clock: CLOCK, seed: 7 });
});

after(async () => {
  Date.now = realNow;
  await fs.rm(root, { recursive: true, force: true });
});

let copies = 0;
/** A ledger restored from its own copy of the saved store. */
async function restored() {
  const dir = `${root}/copy-${++copies}`;
  await fs.cp(saved, dir, { recursive: true });
  const l = new Ledger({ dir, source: "local", now: () => NOW, page: async () => ({ rows: [] }) });
  await l.restore();
  l.ready = true;
  return l;
}

const rowsOf = (l) => l.records().map(({ day, hour, upKeyLabel, ...r }) => r);

/** A ledger without a saved copy, so without rollups, holding the rows of `l`. */
function inMemory(l) {
  const ref = new Ledger({ now: () => NOW, page: async () => ({ rows: [] }) });
  ref.adoptClock(l.clock);
  ref.mergeRows(rowsOf(l));
  ref.ready = true;
  ref.oldest = l.oldest;
  return ref;
}

const magpie = { hasAdmin: false, quotas: async () => ({ data: [] }), trace: async () => ({ routes: [] }), clear() {} };

/** View queries over windows within, across and cutting into rolled-up days. */
function variants(l) {
  const day = (n) => l.date(-n, NOW);
  const model = l.rows.model.at(l.rows.n - 1);
  const periods = [
    "period=today",
    "period=7d",
    "period=30d",
    "period=all",
    "period=hours&hours=500",
    `period=day&day=${day(20)}`,
    `period=custom&from=${day(25)}&to=${day(12)}&fromAt=13:07&toAt=09:41`,
  ];
  const out = [];
  for (const p of periods) {
    for (const q of [p, `${p}&model=${encodeURIComponent(model)}`]) {
      out.push(["usage", q], ["analysis", q], ["anomalies", q], ["accounts", q], ["requests", `${q}&mode=sessions`]);
    }
    out.push(
      ["analysis", `${p}&rows=session&cols=day&metric=p95Ms`],
      ["analysis", `${p}&rows=model&cols=hourOfDay&metric=avgCost`],
      ["requests", `${p}&mode=records`],
      ["requests", `${p}&mode=records&page=9`],
      ["requests", `${p}&mode=records&sort=cost`],
      ["requests", `${p}&mode=records&sort=ms&page=3`],
      ["requests", `${p}&mode=records&sort=in&model=${encodeURIComponent(model)}`],
      ["requests", `${p}&mode=records&sort=recent:asc&page=4`],
      ["requests", `${p}&mode=records&sort=ttft:asc`],
      ["requests", `${p}&mode=records&sort=status&page=2`],
      ["requests", `${p}&mode=records&sort=model&page=5`],
      ["requests", `${p}&mode=records&sort=key:desc&q=17`],
      ["requests", `${p}&mode=records&q=17`],
      ["requests", `${p}&mode=sessions&q=17`],
    );
  }
  return out;
}

/** Asserts that every view variant of `l` is the JSON of the same view of `ref`. */
async function sameViews(l, ref) {
  for (const [view, q] of variants(ref)) {
    const a = await build(magpie, l, view, new URLSearchParams(q));
    const b = await build(magpie, ref, view, new URLSearchParams(q));
    assert.equal(JSON.stringify(a.data), JSON.stringify(b.data), `${view} ${q}`);
    assert.equal(JSON.stringify(a.lists), JSON.stringify(b.lists), `${view} ${q} option lists`);
  }
}

test("rollup: a restored ledger holds its older days as entries and builds every view as from its rows", async () => {
  const l = await restored();
  const ref = inMemory(l);
  assert.ok(l.frozen.size >= 30, "days older than a week are rolled up");
  assert.ok(l.rows.n < 0.6 * ref.rows.n, "entries take the place of most old rows");
  assert.equal(l.status().rows, ref.rows.n);
  assert.deepEqual(l.records(), ref.records());
  assert.deepEqual(l.totalsByDay(), ref.totalsByDay());
  await sameViews(l, ref);
  assert.ok(l.frozen.size >= 30 - 4, "days views put back as rows are rolled up again but the last few");
});

test("rollup: the questions list has each question's requests of rolled-up days as from their rows", async () => {
  const l = await restored();
  const ref = inMemory(l);
  const rows = ref.rows;
  const seen = new Map();
  for (let i = 0; i < rows.n; i++) if (rows.session.at(i)) seen.set(rows.session.at(i), rows.t[i]);
  const sessions = [...seen].map(([id, last]) => ({ id, agent: "claude", title: id, cwd: "/a/b", models: [], last }));
  const start = NOW - 41 * DAY;
  // A question every seven hours, so that hours are cut and days have several.
  const asked = Array.from({ length: 140 }, (_, k) => ({
    time: start + k * 7 * 3600000 + 1234567,
    text: `Q${k}`,
    at: k,
  }));
  const source = {
    sessions: {
      list: async () => ({ ok: true, value: sessions }),
      latest: async () => ({ answer: { ok: true, value: sessions }, older: false }),
      kept: () => sessions,
      lacks: () => false,
    },
    showText: () => true,
    asked: async () => asked,
  };
  const day = (n) => l.date(-n, NOW);
  for (const q of [
    "period=all",
    "period=30d&sort=ms",
    `period=custom&from=${day(25)}&to=${day(12)}&fromAt=13:07&toAt=09:41`,
  ]) {
    const of = async (ledger) =>
      (await build(magpie, ledger, "requests", new URLSearchParams(`mode=questions&${q}`), null, { sessions: source }))
        .data;
    const a = await of(l);
    assert.ok(a.shownTotal > 30, `${q} has questions`);
    assert.equal(JSON.stringify(a), JSON.stringify(await of(ref)), q);
  }
});

test("rollup: rows merged into a rolled-up day put it back as rows; once saved it is rolled up again", async () => {
  const l = await restored();
  const ref = inMemory(l);
  const old = rowsOf(l).filter((r) => r.t < NOW - 20 * DAY);
  const changed = { ...old.findLast((r) => r.routeId), out: 123456, cost: 2.5 };
  const added = { ...old[0], routeId: 9e8, t: old[0].t + 1000, model: "model-new" };
  const d = Math.floor(changed.t / DAY);
  for (const x of [l, ref]) assert.equal(x.mergeRows([changed, added]), 2);
  assert.ok(!l.frozen.has(d));
  await sameViews(l, ref);
  await l.save();
  assert.ok(l.frozen.has(d), "the day is rolled up again once saved whole");
  await sameViews(l, ref);
  const again = new Ledger({ dir: l.store.dir, source: "local", now: () => NOW, page: async () => ({ rows: [] }) });
  await again.restore();
  again.ready = true;
  assert.deepEqual(again.records(), ref.records());
});

test("rollup: dropping rows from part of a rolled-up day or a whole one", async () => {
  const l = await restored();
  const ref = inMemory(l);
  const cut = (n, h) => Math.floor(NOW / DAY - n) * DAY + h * 3600000;
  const model = l.rows.model.at(0);
  for (const x of [l, ref]) {
    x.drop(cut(30, 13.5), cut(27, 6));
    x.drop(cut(20, 0), cut(19, 0));
    x.drop(cut(15, 0), cut(12, 0), (i) => x.rows.model.at(i) === model);
  }
  assert.deepEqual(l.records(), ref.records());
  await sameViews(l, ref);
});

test("rollup: a new day clock dates rolled-up days anew", async () => {
  const l = await restored();
  const frozen = l.frozen.size;
  const ref = inMemory(l);
  for (const x of [l, ref]) x.adoptClock({ offset: -300, shift: 0 });
  assert.equal(l.frozen.size, frozen);
  await sameViews(l, ref);
});

test("rollup: a rolled-up day whose segment cannot be read is fetched again", async () => {
  const l = await restored();
  const d = [...l.frozen].sort((a, b) => a - b)[3];
  const name = new Date(d * DAY).toISOString().slice(0, 10);
  await fs.writeFile(`${l.store.dir}/${name}.seg`, "not a segment");
  const logged = [];
  l.log = (m) => logged.push(m);
  const tb = l.rows;
  let entry = tb.lowerBound(d * DAY);
  while (tb.entry[entry] === 0) entry++;
  // A window that starts within the day's first entry puts the day back as rows.
  l.rowsFor([{ start: tb.t[entry] + 1, end: NOW }]);
  assert.ok(!l.frozen.has(d));
  assert.ok(l.pending.has(l.date(0, d * DAY)) && l.pending.has(l.date(0, (d + 1) * DAY - 1)));
  assert.equal(l.rows.lowerBound(d * DAY), l.rows.lowerBound((d + 1) * DAY), "the day holds no rows until fetched");
  assert.equal(logged.length, 1);
});

test("rollup: rowsFor puts back as rows a rolled-up day a window starts within an entry of, and a save keeps at most four such days", async () => {
  const l = await restored();
  const ref = inMemory(l);
  const frozen = [...l.frozen].sort((a, b) => a - b);
  /** Rows from `start` on, an entry counted by the rows it stands for. */
  const rowsFrom = (tb, start) => {
    let n = 0;
    for (let i = tb.lowerBound(start); i < tb.n; i++) n += tb.weight(i);
    return n;
  };
  for (const d of frozen.slice(0, 6)) {
    const tb = l.rows;
    const end = tb.lowerBound((d + 1) * DAY);
    let i = tb.lowerBound(d * DAY);
    while (i < end && (tb.entry[i] === 0 || tb.tEnd(i) - tb.t[i] < 2)) i++;
    assert.ok(i < end, "the day has an entry over more than one moment");
    const start = Math.floor((tb.t[i] + tb.tEnd(i)) / 2);
    assert.ok(rowsFrom(tb, start) < rowsFrom(ref.rows, start), "a whole entry leaves out its rows after the start");
    const readied = l.rowsFor([{ start, end: NOW }]);
    assert.ok(!l.frozen.has(d));
    assert.equal(rowsFrom(readied, start), rowsFrom(ref.rows, start));
    // Rolled up again only by a save, which has nothing to write here; OPEN_DAYS in ledger.ts.
    await l.save();
    assert.ok(!l.frozen.has(d), "the day needed last stays rows");
    assert.ok(frozen.filter((x) => !l.frozen.has(x)).length <= 4, "days put back before the last four are rolled up");
  }
});

test("rollup: live traffic counts the requests, sessions and key figures the other lists count", async () => {
  const l = await restored();
  const tb = l.rows;
  // The synthetic rows run to the end of NOW's UTC day; the model is one of the last 7 days.
  let last = tb.lowerBound(NOW) - 1;
  while (!tb.session.at(last)) last--;
  const model = tb.model.at(last);
  for (const q of ["period=30d", "period=30d&q=17", `period=7d&model=${encodeURIComponent(model)}`, "period=all"]) {
    const figures = async (mode) => {
      const { kpi, totalRecords, sessionCount } = (
        await build(magpie, l, "requests", new URLSearchParams(`${q}&mode=${mode}`))
      ).data;
      return { kpi, totalRecords, sessionCount };
    };
    const records = await figures("records");
    assert.ok(records.totalRecords > 0 && records.sessionCount > 0, q);
    assert.deepEqual(await figures("live"), records, q);
    // A search looks for sessions there, and for records here.
    if (!q.includes("q=")) assert.deepEqual(await figures("sessions"), records, q);
  }
});

test("rollup: the sync's totals of a span within rolled-up days count every row", async () => {
  const l = await restored();
  const ref = inMemory(l);
  const d = [...l.frozen].sort((a, b) => a - b)[5];
  // Minute ends within two rolled-up days, as the sync checks spans.
  const a = d * DAY + 7 * 3600000 + 13 * 60000;
  const b = a + 30 * 3600000;
  assert.ok(l.frozen.has(d) && l.frozen.has(d + 1));
  const { cost, ...ours } = l.totalsIn(a, b);
  const { cost: refCost, ...theirs } = ref.totalsIn(a, b);
  assert.ok(theirs.rows > 0);
  assert.deepEqual(ours, theirs);
  assert.ok(Math.abs(cost - refCost) <= 1e-9 * refCost);
});

test("rollup: the accounts view readies its rows once, quota cycles included, so building it again reads no rolled-up day back", async () => {
  const l = await restored();
  const ref = inMemory(l);
  const iso = (t) => new Date(t).toISOString();
  // Cycles whose starts and resets cut into rollup entries of seven rolled-up days: more days than the ledger keeps
  // put back as rows between views.
  const tb = l.rows;
  const cuts = [];
  const days = new Set();
  for (let i = 0; i < tb.n && cuts.length < 7; i++) {
    const d = Math.floor(tb.t[i] / DAY);
    if (tb.entry[i] === 0 || days.has(d) || tb.tEnd(i) - tb.t[i] < 10 * 60000) continue;
    days.add(d);
    cuts.push(tb.t[i] + 5 * 60000);
  }
  assert.equal(cuts.length, 7);
  const points = [];
  for (let k = 0; k + 1 < cuts.length; k++) {
    const [start, resetsAt] = [iso(cuts[k]), iso(cuts[k + 1])];
    points.push(
      { at: iso(cuts[k] + 60000), left: 90, start, resetsAt },
      { at: iso(cuts[k + 1] - 60000), left: 20, start, resetsAt },
    );
  }
  const withCycles = {
    ...magpie,
    quotas: async () => ({
      data: [{ provider: "claude", user: "a@b", windows: [{ name: "Week", used: 30, resetsAt: iso(NOW + 2 * DAY) }] }],
    }),
    quotasHistory: async () => ({ data: [{ provider: "claude", user: "a@b", lines: [{ name: "Week", points }] }] }),
  };
  const q = () => new URLSearchParams("period=7d");
  const first = await build(withCycles, l, "accounts", q());
  assert.equal(first.data.accounts.find((a) => a.account === "a@b")?.pastCycles.length, 6);
  assert.equal(JSON.stringify(first.data), JSON.stringify((await build(withCycles, ref, "accounts", q())).data));

  // The first build also readies the days of the filter lists, which are kept from then on.
  await build(withCycles, l, "accounts", q());
  const readDay = l.store.readDay.bind(l.store);
  let reads = 0;
  l.store.readDay = (d) => {
    reads++;
    return readDay(d);
  };
  const again = await build(withCycles, l, "accounts", q());
  assert.equal(reads, 0, "days read back from disk");
  assert.equal(JSON.stringify(again.data), JSON.stringify(first.data));

  // Polls bring rows: each time the states and then the filter lists are worked out again. The lists' read puts back
  // no day, so the days the states put back stay rows for the next build.
  for (const [k, t] of [NOW - 120000, NOW - 60000].entries()) {
    const row = { t: new Date(t).toISOString(), route_id: k + 1, provider: "claude", model: "m", status: 200 };
    l.merge([row]);
    ref.merge([row]);
    const merged = await build(withCycles, l, "accounts", q());
    assert.equal(reads, 0, `days read back from disk after poll ${k + 1}`);
    assert.equal(JSON.stringify(merged.data), JSON.stringify((await build(withCycles, ref, "accounts", q())).data));
  }
});
