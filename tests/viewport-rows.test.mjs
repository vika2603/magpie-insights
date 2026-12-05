// The AI snapshot of a paged table says how many rows its page shows, how many there are in all, the page size, and
// how many of the page's rows it lists, so the model need not count them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "../src/server/build.ts";
import { withLang } from "../src/server/lang.ts";
import { buildViewportContext } from "../src/shared/viewport.ts";
import { atNoon, ledgerOf, req, stubMagpie } from "./fixtures.mjs";

const snapshotOf = (rows, query) =>
  withLang("en", async () => {
    const state = await build(stubMagpie(), ledgerOf(rows), "requests", new URLSearchParams(query));
    return buildViewportContext({ view: "requests", ...state }).summary;
  });

const rowsOf = (n) => Array.from({ length: n }, (_, i) => req(Date.now() - (i + 1) * 60000, { session: `s${i % 70}` }));

test("request records: a full page, the last page and a single page each state their rows and page size", async (t) => {
  atNoon(t);
  const rows = rowsOf(120);
  assert.match(
    await snapshotOf(rows, "period=today&mode=records"),
    /- Rows on this page: 50 of 120 \(page 1 of 3, 50 per page\); listed below: 18/,
  );
  assert.match(
    await snapshotOf(rows, "period=today&mode=records&page=3"),
    /- Rows on this page: 20 of 120 \(page 3 of 3, 50 per page\); listed below: 18/,
  );
  assert.match(
    await snapshotOf(rowsOf(7), "period=today&mode=records"),
    /- Rows on this page: 7, all of them \(one page\); listed below: 7/,
  );
});

test("the session ranking states its rows and its page size of 30", async (t) => {
  atNoon(t);
  assert.match(
    await snapshotOf(rowsOf(120), "period=today&mode=sessions&page=3"),
    /- Rows on this page: 10 of 70 \(page 3 of 3, 30 per page\); listed below: 10/,
  );
});
