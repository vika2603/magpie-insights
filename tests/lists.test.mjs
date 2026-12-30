// The filter option lists: their content version, which lets the page keep them across polls, the
// date picker's day totals sent with every view, and the lists worked out again only for the days
// that changed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AiStore } from "../src/server/ai/index.ts";
import { withLang } from "../src/server/lang.ts";
import { Ledger } from "../src/server/ledger.ts";
import { createOps } from "../src/server/ops.ts";
import { dayOptions, filterOptions, valuesIn, viewContext } from "../src/server/views/filter.ts";
import { DAY, HOUR, ledgerOf, req, stubMagpie } from "./fixtures.mjs";

const opsOf = (ledger) =>
  createOps({
    magpie: stubMagpie(),
    ledger,
    source: "",
    aiModel: "",
    magpieBin: "",
    aiStore: new AiStore(20),
    configStore: null,
    onUrlChanged: null,
  });

const view = async (ops, query) => (await ops.table.view({ q: new URLSearchParams(query) })).body;
const callsOf = (days) => days.reduce((sum, d) => sum + d.calls, 0);

test("lists: a poll that adds rows of values already listed leaves the lists out for a page that has them, and sends the day totals", async () => {
  const now = Date.now();
  const l = ledgerOf([req(now - 3 * HOUR, { cost: 2 }), req(now - 2 * HOUR, { model: "m2", cost: 1 })]);
  const ops = opsOf(l);
  const first = await view(ops, "view=usage&period=7d");
  assert.deepEqual(
    first.lists.model.map((m) => m.id),
    ["m1", "m2"],
  );
  assert.equal(callsOf(first.days), 2);

  const version = l.version;
  l.merge([req(now - HOUR, { cost: 2 })]);
  assert.ok(l.version > version, "the poll changed the ledger");
  const again = await view(ops, `view=usage&period=7d&ls=${first.lists.version}`);
  assert.equal(again.lists, undefined, "the lists are the same");
  assert.equal(callsOf(again.days), 3, "the day totals count the new row");

  l.merge([req(now - HOUR + 1000, { model: "m3", cost: 9 })]);
  const changed = await view(ops, `view=usage&period=7d&ls=${first.lists.version}`);
  assert.notEqual(changed.lists.version, first.lists.version);
  assert.deepEqual(
    changed.lists.model.map((m) => m.id),
    ["m3", "m1", "m2"],
  );
});

test("lists: the hub, which has no filters, sends no lists, and the next view a page without them opens sends them", async () => {
  const now = Date.now();
  const l = ledgerOf([req(now - 2 * HOUR, { cost: 2 }), req(now - HOUR, { model: "m2", cost: 1 })]);
  const ops = opsOf(l);
  const hub = await view(ops, "view=overview&period=7d");
  assert.equal(hub.error, undefined);
  assert.equal(hub.lists, undefined);
  assert.equal((await ops.pageState(new URLSearchParams("view=overview&period=7d"), "token")).body.lists, undefined);
  // From the cache too.
  assert.equal((await view(ops, "view=overview&period=7d")).lists, undefined);
  const usage = await view(ops, "view=usage&period=7d");
  assert.deepEqual(
    usage.lists.model.map((m) => m.id),
    ["m1", "m2"],
  );
});

test("lists: subagents are listed newest first", () => {
  const now = Date.now();
  const l = ledgerOf([
    req(now - 5 * HOUR, { subagent: "sub-old", cost: 9 }),
    req(now - 4 * HOUR),
    req(now - 3 * HOUR, { subagent: "sub-new", cost: 1 }),
    req(now - 2 * HOUR, { subagent: "sub-old" }),
  ]);
  assert.deepEqual(
    filterOptions(l).subagent.map((s) => [s.id, s.name]),
    [
      ["sub-new", "sub-new"],
      ["sub-old", "sub-old"],
    ],
  );
});

test("lists: a filter's menu has the values of the shown range under the other filters, the most costly first", () => {
  const now = Date.now();
  const l = ledgerOf([
    req(now - 3 * DAY, { model: "m-old", callerKeyId: "k1", cost: 9 }),
    req(now - 3 * HOUR, { model: "m1", callerKeyId: "k1", cost: 1 }),
    req(now - 2 * HOUR, { model: "m2", callerKeyId: "k2", cost: 2 }),
    req(now - HOUR, { model: "m1", callerKeyId: "k2", cost: 3 }),
  ]);
  const ids = (query, key) => valuesIn(viewContext({}, l, new URLSearchParams(query), now), key).map((x) => x.id);
  assert.deepEqual(ids("period=24h", "model"), ["m1", "m2"]);
  assert.deepEqual(ids("period=7d", "model"), ["m-old", "m1", "m2"]);
  assert.deepEqual(ids("period=24h&callerKey=k1", "model"), ["m1"]);
  assert.deepEqual(ids("period=24h&callerKey=k1", "callerKey"), ["k2", "k1"], "its own pick leaves the others in");
  assert.deepEqual(ids("period=24h&model=!m1", "callerKey"), ["k2"]);
});

test("lists: a value renamed since is listed by its newest name", () => {
  const now = Date.now();
  const key = (at, callerKeyName) => req(at, { callerKeyId: "k1", callerKeyName });
  const l = ledgerOf([key(now - 3 * DAY, "Harbour"), key(now - 2 * HOUR, "Quay"), key(now - HOUR, "Pier")]);
  assert.deepEqual(filterOptions(l).callerKey, [{ id: "k1", name: "Pier", extra: "" }]);
});

/** A ledger without a past: the same rows read at once. */
function fresh(l) {
  const out = new Ledger({ page: async () => ({ rows: [] }) });
  out.mergeRows(l.records().map(({ day, hour, upKeyLabel, ...r }) => r));
  out.ready = true;
  return out;
}

test("lists: worked out again for the days that changed, they equal the lists of all rows read at once", () => {
  const now = Date.now();
  const at = (days, hours = 0) => now - days * DAY - hours * HOUR;
  const models = ["m1", "m2", "m3", "m4"];
  const rows = [];
  for (let d = 0; d < 100; d += 3)
    for (let k = 0; k < 4; k++)
      rows.push(
        req(at(d, k * 5), { model: models[(d + k) % 4], subagent: k ? `sub-${d}-${k}` : "", cost: (d % 7) + k }),
      );
  const l = ledgerOf(rows);
  const same = () => {
    const ref = fresh(l);
    assert.deepEqual(filterOptions(l, now), filterOptions(ref, now));
    assert.deepEqual(dayOptions(l), dayOptions(ref));
  };
  same();
  // Today, a day within the 90 days, the day they start in and a day before them.
  l.merge([req(at(0, 0.5), { model: "m5", cost: 40 })]);
  same();
  l.merge([req(at(30, 1), { model: "m4", cost: 100 }), req(at(89.9), { model: "m6" }), req(at(95), { model: "m7" })]);
  same();
  l.drop(at(31), at(29));
  same();
  withLang("zh", same);
  same();
});

test("lists: the day totals worked out alone, again for the days that changed, equal those of the lists", () => {
  const now = Date.now();
  const at = (days, hours = 0) => now - days * DAY - hours * HOUR;
  const rows = [];
  for (let d = 0; d < 40; d += 2) for (let k = 0; k < 3; k++) rows.push(req(at(d, k * 5), { cost: (d % 5) + k }));
  const l = ledgerOf(rows);
  // Asked first, before any lists of the same version, as the hub asks.
  const alone = () => {
    const days = dayOptions(l);
    assert.deepEqual(days, dayOptions(fresh(l)));
    return days;
  };
  const first = alone();
  assert.equal(callsOf(first), rows.length);
  l.merge([req(at(0, 0.5), { cost: 7 }), req(at(10, 1), { cost: 3 })]);
  assert.equal(callsOf(alone()), rows.length + 2);
  l.drop(at(21), at(19));
  alone();
  // Once the lists are worked out for the version, the days come with them.
  const days = dayOptions(l);
  filterOptions(l);
  assert.deepEqual(dayOptions(l), days);
});
