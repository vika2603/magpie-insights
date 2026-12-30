// A list that loads more as it is scrolled asks for the rows a page adds alone, and puts them after those shown.
import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "../src/server/build.ts";
import { pagesShown, withMore } from "../src/ui/moreRows.ts";
import { atNoon, ledgerOf, req, stubMagpie } from "./fixtures.mjs";

const rowsOf = (n, o = () => ({})) =>
  Array.from({ length: n }, (_, i) =>
    req(Date.now() - (n - i) * 1000, { route_id: i + 1, session: `s${i % 70}`, ...o(i) }),
  );
const viewOf = async (rows, view, query) => ({
  view,
  ...(await build(stubMagpie(), ledgerOf(rows), view, new URLSearchParams(query))),
});

test("the rows of each page, put after those before it, are the list as a whole", async (t) => {
  atNoon(t);
  const rows = rowsOf(120, (i) => ({ status: 500, err: `boom ${i % 3}` }));
  for (const [view, query, list] of [
    ["requests", "period=today&mode=records", "records"],
    ["requests", "period=today&mode=sessions&brief=1", "sessions"],
    ["anomalies", "period=today&records=1", "events"],
  ]) {
    let shown = await viewOf(rows, view, query);
    const { pages } = shown.data;
    assert.ok(pages > 1);
    for (let page = 2; page <= pages; page++) {
      const next = await viewOf(rows, view, `${query}&page=${page}&add=1`);
      assert.ok(next.data[list].length <= 50, "a page alone");
      shown = withMore(shown, next);
      assert.equal(pagesShown(shown), page);
    }
    const whole = await viewOf(rows, view, `${query}&page=${pages}`);
    assert.deepEqual(shown.data[list], whole.data[list], list);
    assert.equal(shown.data[list].length, whole.data.shownTotal);
  }
});

test("a row that new ones pushed on to the next page is not shown twice, and another list's rows are not taken", async (t) => {
  atNoon(t);
  const rows = rowsOf(120);
  const shown = await viewOf(rows.slice(0, 117), "requests", "period=today&mode=records");
  const next = await viewOf(rows, "requests", "period=today&mode=records&page=2&add=1");
  const { records } = withMore(shown, next).data;
  assert.deepEqual([records.length, new Set(records.map((r) => r.routeId)).size], [97, 97]);
  assert.equal(withMore(shown, await viewOf(rows, "requests", "period=today&mode=sessions&page=2&add=1")), null);
});
