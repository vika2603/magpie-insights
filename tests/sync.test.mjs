// How the ledger keeps in step with magpie over time: when it polls and sweeps, what a poll reads,
// and which past days it reads again. A fake clock drives the ledger and a stub magpie whose rows
// appear once the clock reaches the time magpie wrote them.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { build } from "../src/server/build.ts";
import { Ledger } from "../src/server/ledger.ts";
import { createServer } from "../src/server/server.ts";
import { addDays, localDate as dateBy, LOCAL_CLOCK } from "../src/server/util.ts";
import { DAY, daySeries, HOUR, ledgerOf, req, stubMagpie, zoned } from "./fixtures.mjs";

/** magpie's date `offset` days after `now` by this process's clock, which a ledger keeps until it reads magpie's. */
const localDate = (offset = 0, now = Date.now()) => dateBy(offset, now, LOCAL_CLOCK);

const MINUTE = 60000;
const TICK = 20000;
/** A span of at most this many rows that differs from magpie's is read whole (ledger/sync.ts). */
const MEND_ROWS = 40;

const at = (day, hh = 12, mm = 0, ss = 0) =>
  new Date(
    `${day}T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}`,
  ).getTime();

const dayOf = (row) => localDate(0, Date.parse(row.t));

/** When a range with minute ends ends, ms; -Infinity for other periods. */
const rangeEnd = (period) =>
  /T\d{2}:\d{2}$/.test(period) ? new Date(period.split("..")[1]).getTime() : Number.NEGATIVE_INFINITY;

/**
 * The totals magpie gives a page and each point of its series: requests, of them the canceled and
 * the failed, tokens and cost over its rows but the rejected ones and its own calls
 * (usage/request_cells.go), and those `leftOut` says it skips.
 */
function seriesTotals(rows, leftOut) {
  const sum = { calls: 0, errors: 0, canceled: 0, input: 0, output: 0, cache_read: 0, cache_write: 0, cost: 0 };
  for (const r of rows) {
    if (r.rejected || (!r.provider && r.status >= 400) || leftOut(r)) continue;
    if (r.source === "probe" || r.source === "mcp" || r.source === "search") continue;
    if (!r.handed_on) {
      sum.calls++;
      if (r.canceled) sum.canceled++;
      else if (r.status >= 400 || r.err) sum.errors++;
    }
    sum.input += r.in || 0;
    sum.output += r.out || 0;
    sum.cache_read += r.cache_read || 0;
    sum.cache_write += r.cache_write || 0;
    if (r.priced !== false) sum.cost += r.cost || 0;
  }
  return sum;
}

/** An hourly series point at `t` in this process's zone, as magpie gives it with its day starting at midnight. */
const hourPoint = (t) => ({
  time: zoned(t, -new Date(t).getTimezoneOffset()),
  label: String(new Date(t).getHours()).padStart(2, "0"),
});

/**
 * A magpie at this process's clock and zone. `add` gives it a row that it lists from `writtenAt` on,
 * as magpie writes a call when it ends but stamps it with its start; `mend` and `remove` change and
 * take out a row at once. A page gives back its period with the totals of its rows. A one-day page
 * and a range with minute ends ("2026-12-04T09:15..2026-12-04T11:00", times of this zone) have an
 * hourly series, and a range of days a daily one. Without `ranges` it reads a range with minute ends
 * as the last 30 days, as magpie did before it knew them. `served` lists each page given: its
 * period, when it was asked for, its limit and how many rows it gave.
 * While `down`, every request fails.
 */
function fakeMagpie(clock, { leftOut = () => false, ranges = true } = {}) {
  const kept = [];
  const asked = [];
  const served = [];
  const state = { down: false };
  const visible = () => kept.filter((x) => x.writtenAt <= clock() && !x.gone).map((x) => x.row);
  const page = async (period, offset = 0, limit = 500) => {
    asked.push(period);
    if (state.down) throw new Error("magpie is not running");
    let rows = visible();
    let series;
    let answered = period;
    const last = /^last:(\d+)([hs])$/.exec(period);
    const timed = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})\.\.(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})$/.exec(period);
    if (timed && !ranges) {
      answered = "30d";
      rows = rows.filter((r) => Date.parse(r.t) >= clock() - 30 * DAY);
    } else if (timed) {
      const [from, to] = [new Date(timed[1]).getTime(), new Date(timed[2]).getTime()];
      rows = rows.filter((r) => Date.parse(r.t) >= from && Date.parse(r.t) < to);
      series = [];
      for (let h = new Date(from).setMinutes(0, 0, 0); h < to; h += HOUR) {
        const inHour = rows.filter((r) => Date.parse(r.t) >= h && Date.parse(r.t) < h + HOUR);
        series.push({ ...hourPoint(h), ...seriesTotals(inHour, leftOut) });
      }
    } else if (last) {
      const ms = Number(last[1]) * (last[2] === "h" ? HOUR : 1000);
      rows = rows.filter((r) => Date.parse(r.t) >= clock() - ms);
    } else if (period === "all") {
      const first = rows.map(dayOf).sort()[0] || localDate(0, clock());
      return { rows: [], series: [{ time: `${first}T00:00:00Z` }] };
    } else if (period.includes("..")) {
      const [from, to] = period.split("..");
      rows = rows.filter((r) => dayOf(r) >= from && dayOf(r) <= to);
      if (from === to) {
        const hours = daySeries(from);
        const hourOf = (r) => Math.floor((Date.parse(r.t) - Date.parse(hours[0].time)) / HOUR);
        series = hours.map((p, i) => ({
          ...p,
          ...seriesTotals(
            rows.filter((r) => hourOf(r) === i),
            leftOut,
          ),
        }));
      } else {
        series = [];
        for (let d = from; d <= to; d = addDays(d, 1)) {
          series.push({
            time: `${d}T00:00:00Z`,
            label: d,
            ...seriesTotals(
              rows.filter((r) => dayOf(r) === d),
              leftOut,
            ),
          });
        }
      }
    }
    rows.sort((a, b) => Date.parse(b.t) - Date.parse(a.t));
    const out = rows.slice(offset, offset + limit);
    served.push({ period, at: clock(), limit, rows: out.length });
    return { period: answered, total: rows.length, rows: out, series, ...seriesTotals(rows, leftOut) };
  };
  const entryOf = (row) => kept.find((x) => x.row === row);
  return {
    asked,
    served,
    state,
    page,
    visible,
    add(row, writtenAt = clock()) {
      kept.push({ row, writtenAt, gone: false });
      return row;
    },
    mend(row, changes) {
      const entry = entryOf(row);
      entry.row = { ...row, ...changes };
      return entry.row;
    },
    remove(row) {
      entryOf(row).gone = true;
    },
    /** The one-day pages asked for, by day. */
    daysRead: () => asked.filter((p) => /^(\S{10})\.\.\1$/.test(p)).map((p) => p.slice(0, 10)),
  };
}

/** Each day's requests, tries, tokens and cost as the analysis view shows them. */
async function viewTotals(l, days) {
  const out = {};
  for (const d of days) {
    const q = new URLSearchParams({ period: "custom", from: d, to: d });
    const { total } = (await build(stubMagpie(), l, "analysis", q)).data;
    out[d] = [
      total.calls,
      total.tries,
      total.input + total.output + total.cacheRead + total.cacheWrite,
      total.cost.toFixed(6),
    ];
  }
  return out;
}

/** The days `from` to `to` days after `t`, oldest first. */
const daysAround = (t, from, to) => Array.from({ length: to - from + 1 }, (_, i) => localDate(from + i, t));

async function tempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "insights-sync-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A copy saved at `savedAt` of `rows`, in `dir`, as a ledger that ran then would leave it. */
async function savedCopy(dir, rows, savedAt, keepDays) {
  const l = new Ledger({ dir, source: "local", now: () => savedAt, keepDays, page: async () => ({ rows: [] }) });
  l.merge(rows);
  l.ready = true;
  l.oldest = localDate(-(keepDays - 1), savedAt);
  await l.save();
}

/** A started ledger on the fake clock, done with its startup load. */
async function startedLedger(t, clock, magpie, options = {}) {
  const l = new Ledger({ now: clock, keepDays: 3, page: magpie.page, ...options });
  t.after(() => l.stop());
  l.start();
  await l.sync.busy;
  return l;
}

/** Moves the clock on by `ms` in steps of the service's timer, running what each step starts. */
async function pass(l, clock, ms, each = () => {}) {
  for (let left = ms; left > 0; left -= TICK) {
    clock.now += TICK;
    each(clock.now);
    l.sync.tick();
    await l.sync.busy;
  }
}

const fakeClock = (start) => {
  const clock = () => clock.now;
  clock.now = start;
  return clock;
};

test("the poll stops after five minutes without a request and resumes at once with the next; the sweep runs hourly while idle", async (t) => {
  const t0 = at("2026-12-04", 9);
  const clock = fakeClock(t0);
  const magpie = fakeMagpie(clock);
  const l = await startedLedger(t, clock, magpie);
  magpie.served.length = 0;
  // A read of new rows asks a range that runs past now; a sweep also checks today from its start.
  const reads = () => magpie.served.filter((x) => rangeEnd(x.period) > x.at).length;
  const sweeps = () => magpie.served.filter((x) => x.period.startsWith("2026-12-04T00:00..")).length;
  const polls = () => reads() - sweeps();

  await pass(l, clock, MINUTE);
  assert.equal(reads(), 0, "no request yet");

  l.sync.active();
  await l.sync.busy;
  assert.deepEqual([reads(), sweeps()], [2, 1], "the first request after an idle spell polls at once, then sweeps");
  await pass(l, clock, 10 * MINUTE);
  // Ticks 20 s to 280 s after the request poll; from 300 s on the service is idle.
  assert.equal(polls(), 1 + 14);
  assert.equal(sweeps(), 1, "the active spell was too short for another sweep");

  // Idle: the sweep runs an hour after the last one began, which was at the request.
  await pass(l, clock, t0 + MINUTE + HOUR - TICK - clock.now);
  assert.equal(sweeps(), 1);
  await pass(l, clock, TICK);
  assert.equal(sweeps(), 2);
  await pass(l, clock, HOUR);
  assert.equal(sweeps(), 3);
  assert.equal(polls(), 1 + 14, "no poll while idle but the sweeps' own");

  l.sync.active();
  await l.sync.busy;
  assert.equal(sweeps(), 4);
  await pass(l, clock, 10 * MINUTE - TICK, () => l.sync.active());
  assert.deepEqual([polls(), sweeps()], [1 + 14 + 1 + 29, 4]);
  await pass(l, clock, TICK, () => l.sync.active());
  assert.equal(sweeps(), 5, "while requests come in, the sweep runs ten minutes after the last one");
});

test("after a pause the ledger has what is new, and says so, before it checks what it has", async (t) => {
  const t0 = at("2026-12-04", 9);
  const clock = fakeClock(t0);
  const magpie = fakeMagpie(clock);
  const l = await startedLedger(t, clock, magpie);
  await pass(l, clock, HOUR / 2);
  magpie.add(req(clock.now - 1000));
  const seen = [];
  const { markSynced } = l;
  l.markSynced = () => {
    seen.push([
      l.status().rows,
      magpie.served.some((x) => x.period.startsWith("2026-12-04T00:00..") && x.at === clock.now),
    ]);
    markSynced.call(l);
  };
  l.sync.active();
  await l.sync.busy;
  assert.deepEqual(seen[0], [1, false]);
  assert.equal(l.status().syncedAt, clock.now);
});

test("a restart with a saved copy counts only the days the copy lacks as still to read", async (t) => {
  const t0 = at("2026-12-04", 9);
  for (const [savedAt, total] of [
    [t0 - HOUR, 0],
    [t0 - 24 * HOUR, 1],
  ]) {
    const dir = await tempDir(t);
    await savedCopy(dir, [req(savedAt - HOUR)], savedAt, 3);
    const l = await startedLedger(t, fakeClock(t0), fakeMagpie(fakeClock(t0)), { dir, source: "local" });
    assert.deepEqual(l.status().progress, { done: total, total });
  }
});

test("a three-hour pause loses no rows: the first poll after it reads back to an hour before the last successful poll", async (t) => {
  const t0 = at("2026-12-04", 9);
  const clock = fakeClock(t0);
  const magpie = fakeMagpie(clock);
  magpie.add(req(t0 - 2 * HOUR));
  const l = await startedLedger(t, clock, magpie);
  l.sync.active();
  await l.sync.busy;
  await pass(l, clock, 5 * MINUTE, (now) => magpie.add(req(now - 1000)));

  // Three hours without a request: calls keep coming, among them long ones magpie writes when they
  // end, after the last idle sweep, stamped with when they began.
  const pauseEnd = clock.now + 3 * HOUR;
  for (const began of [t0 + 20 * MINUTE, t0 + 70 * MINUTE, t0 + 130 * MINUTE]) {
    magpie.add(req(began, { ms: pauseEnd - began }), pauseEnd);
  }
  let step = 0;
  await pass(l, clock, 3 * HOUR, (now) => {
    if (++step % 30 === 0) magpie.add(req(now - 1000));
  });
  assert.ok(l.status().rows < magpie.visible().length, "the long calls are not in the ledger before the poll");

  clock.now += MINUTE;
  l.sync.active();
  await l.sync.busy;
  assert.equal(l.status().rows, magpie.visible().length);
});

test("polls that fail leave the window open: the next one that succeeds reads back to the last success", async (t) => {
  const t0 = at("2026-12-04", 9);
  const clock = fakeClock(t0);
  const magpie = fakeMagpie(clock);
  const l = await startedLedger(t, clock, magpie);
  await l.poll();
  magpie.state.down = true;
  for (let i = 0; i < 12; i++) {
    clock.now += 10 * MINUTE;
    magpie.add(req(clock.now - MINUTE));
    await l.poll();
  }
  assert.equal(l.status().rows, 0);
  magpie.state.down = false;
  await l.poll();
  assert.equal(l.status().rows, 12);
});

test("a sweep reads again the past days whose rows magpie added, changed or removed since they were read, and only those", async (t) => {
  const t0 = at("2026-12-04", 9);
  const clock = fakeClock(t0);
  const magpie = fakeMagpie(clock);
  const days = daysAround(t0, -6, -1);
  const rowsOf = {};
  for (const d of days) rowsOf[d] = [9, 10, 11].map((h) => magpie.add(req(at(d, h)), t0 - 7 * DAY));
  const l = await startedLedger(t, clock, magpie, { keepDays: 10 });
  magpie.asked.length = 0;
  // A session file read for the first time brings a call of five days ago, the tokens of a call of
  // three days ago are mended, and a call of four days ago turns out to be another's.
  magpie.add(req(at(days[1], 15)));
  magpie.mend(rowsOf[days[3]][0], { out: 900, cost: 3 });
  magpie.remove(rowsOf[days[2]][1]);
  clock.now += 10 * MINUTE;
  await l.sweep();
  assert.deepEqual(magpie.daysRead().sort(), [days[1], days[2], days[3]].sort());
  assert.deepEqual(await viewTotals(l, days), await viewTotals(ledgerOf(magpie.visible()), days));
  magpie.asked.length = 0;
  await l.sweep();
  assert.deepEqual(magpie.daysRead(), [], "nothing changed since");
});

test("at startup, an older day of the saved copy that is short against magpie is read again; the days that match are not", async (t) => {
  const store = path.join(await tempDir(t), "requests");
  const t0 = at("2026-12-04", 9);
  const clock = fakeClock(t0);
  const magpie = fakeMagpie(clock);
  const days = daysAround(t0, -60, -1);
  for (const d of days) for (const h of [9, 14]) magpie.add(req(at(d, h)), t0 - 70 * DAY);
  // The copy was saved yesterday, before magpie brought a call of 40 days ago.
  const short = days[20];
  const late = magpie.add(req(at(short, 16), { cost: 0.043 }), t0 - 12 * HOUR);
  await savedCopy(
    store,
    magpie.visible().filter((r) => r !== late),
    t0 - DAY,
    92,
  );
  const theirs = await viewTotals(ledgerOf(magpie.visible()), days);
  const before = await viewTotals(ledgerOf(magpie.visible().filter((r) => r !== late)), days);
  assert.notDeepEqual(before[short], theirs[short], "the views tell the short day apart");
  assert.deepEqual(before[days[19]], theirs[days[19]]);
  const l = new Ledger({ dir: store, source: "local", now: clock, keepDays: 92, page: magpie.page });
  await l.initial();
  const read = magpie.daysRead();
  assert.ok(read.includes(short), "the short day was read again");
  assert.deepEqual(
    read.filter((d) => d < localDate(-2, t0)),
    [short],
    "of the days before the save, only the short one",
  );
  assert.deepEqual(await viewTotals(l, days), theirs);
});

test("a day whose totals differ from magpie's only by how they are counted is read once, not at every sweep", async (t) => {
  const store = path.join(await tempDir(t), "requests");
  const t0 = at("2026-12-04", 9);
  const clock = fakeClock(t0);
  // magpie's series leaves out rows the ledger sums, so the two never agree on that day.
  const magpie = fakeMagpie(clock, { leftOut: (r) => r.kind === "review" });
  const days = daysAround(t0, -6, -1);
  for (const d of days) magpie.add(req(at(d, 9)), t0 - 7 * DAY);
  magpie.add(req(at(days[2], 10), { kind: "review" }), t0 - 7 * DAY);
  await savedCopy(store, magpie.visible(), t0 - DAY, 10);
  const l = new Ledger({ dir: store, source: "local", now: clock, keepDays: 10, page: magpie.page });
  await l.initial();
  for (let i = 0; i < 3; i++) {
    clock.now += 10 * MINUTE;
    await l.sweep();
  }
  assert.deepEqual(
    magpie.daysRead().filter((d) => d === days[2]),
    [days[2]],
  );
});

test("an older day magpie has nothing of keeps its rows, and so do the rows of magpie's first day that magpie lacks", async (t) => {
  const store = path.join(await tempDir(t), "requests");
  const t0 = at("2026-12-04", 9);
  const clock = fakeClock(t0);
  const magpie = fakeMagpie(clock);
  const days = daysAround(t0, -6, -1);
  for (const d of days.slice(1)) magpie.add(req(at(d, 9)), t0 - 7 * DAY);
  // The copy holds a day before magpie's first, and a call of magpie's first day that magpie lost.
  const before = req(at(days[0], 9));
  const lost = req(at(days[1], 7));
  await savedCopy(store, [before, lost, ...magpie.visible()], t0 - DAY, 10);
  const l = new Ledger({ dir: store, source: "local", now: clock, keepDays: 10, page: magpie.page });
  await l.initial();
  await l.sweep();
  assert.ok(magpie.daysRead().includes(days[1]), "magpie's first day was read again");
  assert.equal(l.status().rows, magpie.visible().length + 2);
});

test("calls that subagents of one session logged in the same microsecond are each kept, and a mended one replaces its own", () => {
  const t = "2026-12-01T09:00:00.123456Z";
  const logged = (subagent, out) => ({
    ...req(Date.parse(t), { out }),
    t,
    route_id: 0,
    source: "log",
    session: "s1",
    subagent,
  });
  const l = ledgerOf([logged("explore", 5), logged("review", 7)]);
  assert.equal(l.status().rows, 2);
  l.merge([logged("review", 70)]);
  assert.deepEqual(
    l
      .records()
      .map((r) => r.out)
      .sort((a, b) => a - b),
    [5, 70],
  );
});

test("a sweep reads at most eight changed older days, newest first, and the next sweep the rest", async (t) => {
  const t0 = at("2026-12-04", 9);
  const clock = fakeClock(t0);
  const magpie = fakeMagpie(clock);
  const days = daysAround(t0, -12, -1);
  for (const d of days) magpie.add(req(at(d, 9)), t0 - 13 * DAY);
  const l = await startedLedger(t, clock, magpie, { keepDays: 20 });
  const changed = days.slice(0, 10);
  for (const d of changed) magpie.add(req(at(d, 15)));
  const older = () => magpie.daysRead().filter((d) => d < localDate(-1, t0));
  magpie.asked.length = 0;
  await l.sweep();
  assert.deepEqual(older(), changed.slice(2).reverse());
  magpie.asked.length = 0;
  await l.sweep();
  assert.deepEqual(older(), changed.slice(0, 2).reverse());
  assert.deepEqual(await viewTotals(l, days), await viewTotals(ledgerOf(magpie.visible()), days));
});

/** The pages magpie gave since `mark` (an index into `served`) and the rows they gave in all. */
function readSince(magpie, mark) {
  const pages = magpie.served.slice(mark);
  return { pages, rows: pages.reduce((n, x) => n + x.rows, 0) };
}

/** Moves the clock on by `ms` with a request and a one-second call every tick, as while the page is open. */
const busy = (l, clock, magpie, ms) =>
  pass(l, clock, ms, (now) => {
    l.sync.active();
    magpie.add(req(now - 1000));
  });

test("each poll reads magpie's rows from the minute the last one began, and a call written forty minutes after it began comes with the next poll", async (t) => {
  const t0 = at("2026-12-04", 9);
  const clock = fakeClock(t0);
  const magpie = fakeMagpie(clock);
  for (let s = t0 - HOUR; s < t0; s += TICK) magpie.add(req(s), s + 1000);
  const l = await startedLedger(t, clock, magpie);
  l.sync.active();
  await l.sync.busy;
  const late = magpie.add(req(t0 + 5 * MINUTE, { ms: 40 * MINUTE }), t0 + 45 * MINUTE);
  const mark = magpie.served.length;
  await busy(l, clock, magpie, 45 * MINUTE - TICK);
  assert.ok(!magpie.visible().includes(late));
  assert.equal(l.status().rows, magpie.visible().length);

  await busy(l, clock, magpie, TICK);
  assert.ok(magpie.visible().includes(late));
  assert.equal(l.status().rows, magpie.visible().length, "the late call came with the poll after it was written");
  const today = localDate(0, t0);
  assert.deepEqual(await viewTotals(l, [today]), await viewTotals(ledgerOf(magpie.visible()), [today]));

  const written = 45 * 3 + 1;
  const { pages, rows } = readSince(magpie, mark);
  const polls = pages.filter((x) => rangeEnd(x.period) > x.at);
  assert.ok(polls.length >= 135);
  assert.ok(
    polls.every((x) => x.rows <= 5),
    "a poll gives the calls of at most the last 80 s",
  );
  assert.ok(rows < 5 * written, `${rows} rows read for ${written} written`);
});

test("a call written ninety minutes after it began, before the hour a poll checks, comes with the next sweep", async (t) => {
  const t0 = at("2026-12-04", 9);
  const clock = fakeClock(t0);
  const magpie = fakeMagpie(clock);
  const l = await startedLedger(t, clock, magpie);
  l.sync.active();
  await l.sync.busy;
  const late = magpie.add(req(t0 + 5 * MINUTE, { ms: 90 * MINUTE }), t0 + 95 * MINUTE);
  await busy(l, clock, magpie, 95 * MINUTE);
  assert.ok(magpie.visible().includes(late));
  assert.equal(l.status().rows, magpie.visible().length - 1, "polls check only the hour before");
  await busy(l, clock, magpie, 10 * MINUTE);
  assert.equal(l.status().rows, magpie.visible().length);
});

test("a call magpie took out within the hour before the last poll goes with the next poll", async (t) => {
  const t0 = at("2026-12-04", 9);
  const clock = fakeClock(t0);
  const magpie = fakeMagpie(clock);
  const l = await startedLedger(t, clock, magpie);
  l.sync.active();
  await l.sync.busy;
  await busy(l, clock, magpie, 20 * MINUTE);
  const gone = magpie.visible().find((r) => Date.parse(r.t) > t0 + 5 * MINUTE);
  magpie.remove(gone);
  assert.equal(l.status().rows, magpie.visible().length + 1);
  await busy(l, clock, magpie, TICK);
  assert.equal(l.status().rows, magpie.visible().length);
  assert.ok(!l.records().some((r) => r.routeId === gone.route_id));
});

test("a span whose rows magpie counts otherwise than the ledger is read once, and rows magpie counts in no total are read too", async (t) => {
  const t0 = at("2026-12-04", 9);
  const clock = fakeClock(t0);
  // magpie's totals leave out a review call that the ledger counts; a call it turned away is in none.
  const magpie = fakeMagpie(clock, { leftOut: (r) => r.kind === "review" });
  const l = await startedLedger(t, clock, magpie);
  l.sync.active();
  await l.sync.busy;
  await busy(l, clock, magpie, 10 * MINUTE);
  magpie.add(req(clock.now - 8 * MINUTE, { kind: "review" }));
  magpie.add(req(clock.now - 9 * MINUTE, { provider: "", status: 401, rejected: true }));
  const mark = magpie.served.length;
  await busy(l, clock, magpie, 30 * MINUTE);
  assert.equal(l.status().rows, magpie.visible().length);
  const rereads = readSince(magpie, mark).pages.filter((x) => x.limit > 1 && rangeEnd(x.period) <= x.at);
  assert.equal(rereads.length, 1, "the span was read again once");
});

test("a magpie without ranges with minute ends is polled for a rolling window, and today is read whole at each sweep", async (t) => {
  const t0 = at("2026-12-04", 9);
  const clock = fakeClock(t0);
  const magpie = fakeMagpie(clock, { ranges: false });
  magpie.add(req(t0 - 10 * DAY), t0 - 10 * DAY);
  const l = await startedLedger(t, clock, magpie);
  l.sync.active();
  await l.sync.busy;
  const late = magpie.add(req(t0 + 2 * MINUTE, { ms: 30 * MINUTE }), t0 + 32 * MINUTE);
  await busy(l, clock, magpie, 40 * MINUTE);
  assert.ok(magpie.visible().includes(late));
  assert.equal(l.status().rows, magpie.visible().length - 1, "the row of ten days ago is out of the three days kept");
  const timed = magpie.asked.filter((p) => /T\d{2}:\d{2}$/.test(p));
  assert.equal(timed.length, 1, "ranges are tried once");
  assert.ok(magpie.asked.filter((p) => p.startsWith("last:")).length >= 100);
  assert.ok(magpie.daysRead().filter((d) => d === localDate(0, t0)).length >= 4, "today is read at each sweep");
});

test("a sweep, idle or not, reads only the hours of today and yesterday whose totals changed, and yesterday whole once three hours after it ended", async (t) => {
  const t0 = at("2026-12-04", 1);
  const clock = fakeClock(t0);
  const magpie = fakeMagpie(clock);
  const today = localDate(0, t0);
  const yesterday = localDate(-1, t0);
  for (let s = at(yesterday, 8); s < t0; s += 2 * MINUTE) magpie.add(req(s), s + 1000);
  const l = await startedLedger(t, clock, magpie);
  assert.deepEqual(magpie.daysRead(), [today, yesterday]);
  const mark = magpie.served.length;
  // Calls get their tokens mended, and session files bring calls of yesterday evening and of today.
  const visible = magpie.visible();
  magpie.mend(
    visible.find((r) => Date.parse(r.t) === at(yesterday, 14, 30)),
    { out: 900, cost: 3 },
  );
  magpie.mend(
    visible.find((r) => Date.parse(r.t) === at(today, 0, 10)),
    { out: 700, cost: 2 },
  );
  magpie.add(req(at(yesterday, 20, 30, 30)));
  magpie.add(req(at(today, 0, 20, 30)));
  clock.now += HOUR;
  await l.sweep();
  const days = [yesterday, today];
  assert.deepEqual(await viewTotals(l, days), await viewTotals(ledgerOf(magpie.visible()), days));
  assert.ok(readSince(magpie, mark).rows < 4 * MEND_ROWS, "three hours were read");
  assert.deepEqual(magpie.daysRead(), [today, yesterday], "no day was read whole");

  clock.now = at(today, 3, 10);
  await l.sweep();
  assert.deepEqual(
    magpie.daysRead(),
    [today, yesterday, yesterday],
    "yesterday is read whole once three hours into today",
  );
  clock.now += 10 * MINUTE;
  await l.sweep();
  assert.equal(magpie.daysRead().length, 3);
});

/** The plugin host's liveness check of a server on `l`: GET /?format=ping without a token. */
async function hostPing(t, l) {
  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const { port } = probe.address();
  await new Promise((r) => probe.close(r));
  const srv = createServer({ magpie: stubMagpie(), ledger: l, port, source: "test", magpieBin: "" });
  await new Promise((r) => srv.listen(port, "127.0.0.1", r));
  t.after(() => new Promise((r) => srv.close(r)));
  return () =>
    new Promise((resolve, reject) => {
      http
        .get({ host: "127.0.0.1", port, path: "/?format=ping" }, (res) => {
          let body = "";
          res.on("data", (c) => {
            body += c;
          });
          res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
        })
        .on("error", reject);
    });
}

test("the host's ping fails once requests have come in for two minutes while no sync task ended and magpie gave no page; failing polls and idle spells do not", async (t) => {
  const t0 = at("2026-12-04", 9);
  const clock = fakeClock(t0);
  const magpie = fakeMagpie(clock);
  let hang = false;
  const page = (...a) => (hang ? new Promise(() => {}) : magpie.page(...a));
  const l = await startedLedger(t, clock, { page });
  const ping = await hostPing(t, l);
  l.sync.active();
  await l.sync.busy;

  magpie.state.down = true;
  await busy(l, clock, magpie, 5 * MINUTE);
  assert.equal(l.sync.stuck(), false, "a poll that fails ends");
  assert.equal((await ping()).status, 200);

  magpie.state.down = false;
  hang = true;
  const step = async () => {
    clock.now += TICK;
    l.sync.active();
    l.sync.tick();
    await new Promise((r) => setImmediate(r));
  };
  for (let i = 0; i < 6; i++) await step();
  assert.equal(l.sync.stuck(), false, "two minutes are not yet past");
  await step();
  assert.equal(l.sync.stuck(), true);
  const failed = await ping();
  assert.equal(failed.status, 503);
  assert.equal(failed.body.ok, false);

  clock.now += 5 * MINUTE;
  assert.equal((await ping()).status, 200, "without requests nothing waits for the sync");
  l.sync.active();
  assert.equal((await ping()).status, 200, "requests that came in again wait two minutes");
});
