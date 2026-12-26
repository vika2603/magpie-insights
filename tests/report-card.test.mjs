import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { Ledger } from "../src/server/ledger.ts";
import { reportCard } from "../src/server/reportCard.ts";

// Days and hours are read by the local clock.
process.env.TZ = "UTC";
const NOW = Date.parse("2026-12-10T12:00:00Z");
const DAY = 86_400_000;

const out = await esbuild.build({
  stdin: {
    contents: `
      export { cardText, fmtLarge } from "./src/ui/reportCardText.ts";
      export { setLangSource, t } from "./src/shared/i18n.ts";`,
    resolveDir: fileURLToPath(new URL("..", import.meta.url)),
    loader: "ts",
  },
  bundle: true,
  format: "esm",
  write: false,
  logLevel: "silent",
});
const { cardText, fmtLarge, setLangSource, t } = await import(
  `data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString("base64")}`
);
setLangSource(() => "en");

let routeId = 0;
/** A request on day `day` before today's, at `hour` UTC. */
const row = (day, hour, o = {}) => ({
  route_id: ++routeId,
  t: new Date(Date.parse("2026-12-10T00:00:00Z") - day * DAY + hour * 3_600_000 + routeId * 1000).toISOString(),
  provider: "claude",
  providerName: "Secret Relay",
  providerAccount: "someone@example.com",
  agent: "claude-code",
  agentName: "Claude Code",
  callerKeyName: "secret-key",
  model: "group/opus",
  session: "secret-session",
  in: 100,
  out: 50,
  cache_read: 850,
  cache_write: 0,
  cost: 1,
  priced: true,
  status: 200,
  ms: 2000,
  ...o,
});

const cardOf = async (rows, lost = 0) => {
  const ledger = new Ledger({ now: () => NOW, page: async () => ({ rows: [] }) });
  ledger.merge(rows);
  ledger.ready = true;
  return reportCard(ledger, lost);
};

test("report card: totals, the longest run of days, the costliest session with its subagents, and limits by episode", async () => {
  const limited = { status: 429, err: "rate limit reached", cost: 0, in: 0, out: 0, cache_read: 0, session: "" };
  const card = await cardOf(
    [
      row(9, 10),
      // Three days in a row, the second the costliest.
      row(5, 10),
      row(4, 10, { session: "big", cost: 20, subagent: "a" }),
      row(4, 10, { session: "big", cost: 20, subagent: "b" }),
      row(4, 11, { session: "big", cost: 2 }),
      row(3, 10, { model: "group/haiku" }),
      // Two failures within half an hour are one time at the limit; one hours later is another.
      row(3, 12, limited),
      row(3, 12, limited),
      row(3, 18, limited),
    ],
    7,
  );
  assert.deepEqual([card.activeDays, card.streak, card.sessions, card.subagents], [4, 3, 2, 2]);
  assert.equal(card.cost, 45);
  assert.deepEqual(card.costliest, { cost: 42, calls: 3, subagents: 2, agent: "Claude Code" });
  assert.deepEqual([card.busiest.cost, card.busiest.calls], [42, 3]);
  assert.equal(card.limits, 2);
  assert.equal(card.cacheLost, 7);
  assert.equal(
    card.hours.reduce((sum, n) => sum + n, 0),
    card.calls,
  );
  assert.equal(card.hours[card.peakHour], Math.max(...card.hours));
  assert.deepEqual([card.models[0].name, Math.round(card.models[0].share * 45)], ["group/opus", 44]);
});

test("report card: it names no account, provider, key or session, and without costs no amount", async () => {
  const card = await cardOf([row(2, 10), row(1, 10, { cost: 12 })], 5);
  const secrets = /secret|someone|relay/i;
  assert.doesNotMatch(JSON.stringify(card), secrets);
  const shown = JSON.stringify(cardText(card, true));
  assert.doesNotMatch(shown, secrets);
  assert.match(shown, /\$13/);
  assert.match(shown, /"opus"/);
  assert.doesNotMatch(JSON.stringify(cardText(card, false)), /\$/);
});

test("report card: records without a price or without requests still make a card", async () => {
  const free = await cardOf([row(1, 10, { cost: 0, priced: false }), row(1, 11, { cost: 0, priced: false })]);
  assert.equal(free.models[0].share, 1);
  const text = cardText(free, true);
  assert.equal(text.main.label, "Tokens");
  assert.doesNotMatch(JSON.stringify(text), /\$|NaN|undefined/);
  const none = await cardOf([]);
  assert.deepEqual([none.calls, none.from, none.costliest, none.busiest], [0, "", null, null]);
});

test("report card: what stands out most names the reader", async () => {
  const at = (n, hour, o) => Array.from({ length: n }, (_, i) => row(i, hour, { session: `s${i}`, ...o }));
  const personaOf = async (rows) => (await cardOf(rows)).persona;
  // A day apart, so that no run of days is long.
  const noon = Array.from({ length: 6 }, (_, i) => row(2 * i, 12, { cache_read: 0 }));
  assert.equal(await personaOf(noon), "steady");
  assert.equal(await personaOf([...noon, ...at(3, 2)]), "night");
  assert.equal(await personaOf([...noon, ...at(3, 6)]), "early");
  assert.equal(await personaOf(at(40, 12, { cache_read: 0 })), "streak");
  assert.equal(await personaOf([...noon, ...at(6, 12, { subagent: "x", cache_read: 0 })]), "foreman");
  assert.equal(await personaOf(at(5, 12, { cache_read: 9900 })), "cache");
});

test("report card: large counts read in the units of the reader's language", () => {
  assert.equal(fmtLarge(38_750_000_000), "38.75B");
  setLangSource(() => "zh");
  assert.deepEqual([38_750_000_000, 123_456, 950].map(fmtLarge), [
    t("{n} hundred million", { n: "388" }),
    t("{n} ten thousand", { n: "12.3" }),
    "950",
  ]);
  setLangSource(() => "en");
});
