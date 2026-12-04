// The row table's record ids and call keys against those of the same row as a record (rows.ts):
// merges and saves look rows up by both, so the two must never differ.
import assert from "node:assert/strict";
import { test } from "node:test";
import { callOf, compact, uidOf } from "../src/server/ledger/rows.ts";
import { RowTable } from "../src/server/ledger/table.ts";

test("a table row has the record id and call key of its record, with or without a route id", () => {
  const tb = new RowTable();
  const raw = [
    { t: "2026-12-01T10:00:00.123456Z", route_id: 41, agent: "claude-code", session: "s1", in: 10, out: 5 },
    {
      t: "2026-12-01T10:00:00.123456Z",
      agent: "codex",
      session: "s2",
      subagent: "sub-a",
      in: 1200,
      out: 300,
      cache_read: 70000,
      cache_write: 500,
      reasoning: 90,
    },
    { t: "2026-12-01T10:00:01.5Z", agent: "codex", native_session: "s3", in: 3, out: 2 },
  ];
  tb.append(raw.map(compact));
  assert.equal(tb.n, raw.length);
  for (let i = 0; i < tb.n; i++) {
    const r = tb.record(i);
    assert.equal(tb.uid(i), uidOf(r), `uid of row ${i}`);
    assert.equal(tb.call(i), callOf(r), `call of row ${i}`);
  }
  assert.equal(tb.uid(0), `${Date.parse(raw[0].t)}.456|41`);
  assert.equal(tb.uid(1), `${Date.parse(raw[1].t)}.456|codex|s2|sub-a|1200|300|70000|500|90`);
});
