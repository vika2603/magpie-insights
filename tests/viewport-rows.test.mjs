// The AI snapshot of a table that loads more as it is scrolled says how many rows are loaded, how many there are in all,
// and how many it lists, so the model need not count them.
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

test("request records: the rows loaded are those up to the end of a page, the last there is at most", async (t) => {
  atNoon(t);
  const rows = rowsOf(120);
  const loaded = async (page) =>
    (await snapshotOf(rows, `period=today&mode=records${page}`)).match(/- Rows loaded.*/)[0];
  assert.equal(await loaded(""), "- Rows loaded: 50 of 120; listed below: 18");
  assert.equal(await loaded("&page=2"), "- Rows loaded: 100 of 120; listed below: 18");
  assert.equal(await loaded("&page=9"), "- Rows loaded: 120 of 120; listed below: 18");
  assert.match(await snapshotOf(rowsOf(7), "period=today&mode=records"), /- Rows loaded: 7 of 7; listed below: 7/);
});

test("sessions are loaded thirty at a time", async (t) => {
  atNoon(t);
  assert.match(
    await snapshotOf(rowsOf(120), "period=today&mode=sessions&page=2"),
    /- Rows loaded: 60 of 70; listed below: 18/,
  );
});
