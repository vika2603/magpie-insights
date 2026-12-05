// The service's debug lines: a read it can do without that fails gives its fallback as before, and while
// MAGPIE_INSIGHTS_DEBUG is set it writes a line to stderr naming what failed and why, keys masked.
import assert from "node:assert/strict";
import { test } from "node:test";
import { currentNames } from "../src/server/lookup.ts";
import { debugFallback, debugLog } from "../src/server/util.ts";

const TOKEN = "abcdef0123456789abcdef";

/** The lines written to stderr during the test, with MAGPIE_INSIGHTS_DEBUG set to `value` (unset when undefined). */
function stderrWith(t, value) {
  const before = process.env.MAGPIE_INSIGHTS_DEBUG;
  if (value === undefined) delete process.env.MAGPIE_INSIGHTS_DEBUG;
  else process.env.MAGPIE_INSIGHTS_DEBUG = value;
  t.after(() => {
    if (before === undefined) delete process.env.MAGPIE_INSIGHTS_DEBUG;
    else process.env.MAGPIE_INSIGHTS_DEBUG = before;
  });
  const lines = [];
  t.mock.method(console, "error", (line) => lines.push(String(line)));
  return lines;
}

const refused = () => Promise.reject(new Error(`upstream refused Authorization: Bearer ${TOKEN}`));

test("with debugging on, a failed read gives its fallback and writes one line naming it and why, its key masked", async (t) => {
  const lines = stderrWith(t, "1");
  assert.equal(await refused().catch(debugFallback("read magpie's accounts", null)), null);
  assert.deepEqual(await refused().catch(debugFallback("read magpie's quotas", { data: [] })), { data: [] });
  assert.equal(await refused().catch(debugFallback("remove an image")), undefined);
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^\[magpie-insights\] debug: read magpie's accounts failed: upstream refused Authorization/);
  assert.ok(
    lines.every((l) => !l.includes(TOKEN)),
    "the key is masked",
  );
  debugLog("a note without an error");
  assert.equal(lines.at(-1), "[magpie-insights] debug: a note without an error");
});

test("debugging is off unless MAGPIE_INSIGHTS_DEBUG is set to something other than empty, 0, false or off", async (t) => {
  for (const value of [undefined, "", "0", "false", "off", " OFF "]) {
    await t.test(value === undefined ? "unset" : JSON.stringify(value), async (t) => {
      const lines = stderrWith(t, value);
      assert.equal(await refused().catch(debugFallback("read magpie's accounts", null)), null);
      assert.deepEqual(lines, []);
    });
  }
});

test("account names come without magpie's account list when it fails, and the failure is a debug line", async (t) => {
  const lines = stderrWith(t, "on");
  const names = await currentNames({
    accounts: async () => {
      throw new Error("magpie answered 502");
    },
  });
  assert.deepEqual(names, await currentNames(null), "the same names as with no account list");
  assert.deepEqual(lines, [
    "[magpie-insights] debug: read magpie's accounts for their names failed: magpie answered 502",
  ]);
});
