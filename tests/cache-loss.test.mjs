import assert from "node:assert/strict";
import { test } from "node:test";
import { cacheLoss } from "../src/server/cacheLoss.ts";
import { Ledger } from "../src/server/ledger.ts";
import { chargedAt, ratesOf } from "../src/server/rates.ts";
import { viewContext } from "../src/server/views/index.ts";

const NOW = Date.parse("2026-12-04T12:00:00Z");
const MIN = 60_000;
const near = (a, b, share = 0.001) => Math.abs(a - b) <= Math.abs(b) * share;

/** What a request costs at $4 / $20 a million, cache reads at $0.20, writes at `write` times the input. */
const LIST = { input: 4e-6, output: 20e-6, read: 0.2e-6 };
const costOf = (r, write, at = LIST) =>
  (r.input + write * r.written) * at.input + r.output * at.output + r.read * at.read;

/** `n` requests of varied sizes at the rates. */
const charged = (n, write, at) =>
  Array.from({ length: n }, (_, i) => {
    const r = {
      input: 3 + (i % 5),
      output: 200 + ((i * 97) % 900),
      read: 40_000 + i * 1100,
      written: 500 + ((i * 331) % 4000),
    };
    return { ...r, cost: costOf(r, write, at) };
  });

test("rates: a model's prices are told from its costs, each of several apart, and a write kept an hour from one kept 5 minutes", () => {
  const fast = { input: 8e-6, output: 40e-6, read: 0.4e-6 };
  const rows = [...charged(60, 1.25), ...charged(40, 2), ...charged(30, 1.25, fast)];
  const prices = ratesOf(rows);
  assert.equal(prices.length, 2, JSON.stringify(prices));
  for (const [p, want] of [
    [prices[0], LIST],
    [prices[1], fast],
  ])
    for (const k of ["input", "output", "read"]) assert.ok(near(p[k], want[k]), `${k} ${p[k]}`);
  assert.deepEqual(
    [rows[3], rows[70], rows[110]].map((r) => {
      const { rates, write } = chargedAt(prices, r);
      return [prices.indexOf(rates), write];
    }),
    [
      [0, 1.25],
      [0, 2],
      [1, 1.25],
    ],
  );
  // Too few requests tell no price.
  assert.deepEqual(ratesOf(charged(4, 1.25)), []);
  assert.equal(chargedAt([], rows[0]), null);
});

let routeId = 0;
/** A request `min` minutes before NOW. `write`: how long its cache is kept, as a multiple of the input's price. */
const row = (min, o = {}) => {
  const r = { input: 5, output: 300 + (routeId % 7) * 40, read: 0, written: 0, ...o };
  return {
    route_id: ++routeId,
    t: new Date(NOW - min * MIN).toISOString(),
    provider: "claude",
    providerName: "Claude",
    providerAccount: o.account ?? "one@example.com",
    agent: "claude-code",
    agentName: "Claude Code",
    callerKeyName: "laptop",
    model: o.model ?? "opus",
    session: o.session ?? "s",
    in: r.input,
    out: r.output,
    cache_read: r.read,
    cache_write: r.written,
    cost: o.status >= 400 ? 0 : costOf(r, o.write ?? 1.25),
    priced: true,
    status: o.status ?? 200,
    ms: 2000,
    ...o.raw,
  };
};

const lossOf = async (rows, query = "period=24h") => {
  const ledger = new Ledger({ now: () => NOW, page: async () => ({ rows: [] }) });
  ledger.merge(rows);
  ledger.ready = true;
  const now = Date.now;
  Date.now = () => NOW;
  try {
    return await cacheLoss(viewContext({}, ledger, new URLSearchParams(query)));
  } finally {
    Date.now = now;
  }
};

/** Requests of another session that read all their cache held, for the model's prices to be told from. */
const steady = (o = {}) =>
  Array.from({ length: 12 }, (_, i) =>
    row(700 - i, {
      session: `steady-${o.account ?? ""}${o.model ?? ""}`,
      read: 20_000 + i * 500,
      written: 500 + (i % 3) * 70,
      ...o,
    }),
  );

/** A session with 100,000 tokens cached `min` minutes ago. */
const cached = (min, o = {}) => row(min, { read: 90_000, written: 10_000, ...o });
/** The same context sent again, none of it read. */
const again = (min, o = {}) => row(min, { read: 0, written: 101_000, ...o });
/** What writing 100,000 tokens again costs over reading them. */
const LOST = 100_000 * (1.25 * LIST.input - LIST.read);

test("cache loss: what is sent again counts at the price written over the price read, by why it was not read", async () => {
  const cases = {
    unread: [cached(60), again(58)],
    lapsed5m: [cached(60), again(50)],
    model: [...steady({ model: "sonnet" }), cached(60), again(58, { model: "sonnet" })],
    // The last account answers another session a minute later.
    moved: [
      cached(60),
      again(58, { account: "two@example.com" }),
      row(57, { session: "other", read: 9000, written: 300 }),
    ],
    gone: [cached(60), again(58, { account: "two@example.com" })],
  };
  for (const [cause, rows] of Object.entries(cases)) {
    const found = await lossOf([...steady(), ...rows]);
    assert.deepEqual(
      found.causes.map((c) => [c.cause, c.requests, c.sessions]),
      [[cause, 1, 1]],
      cause,
    );
    assert.ok(near(found.lost, LOST), `${cause}: ${found.lost} for ${LOST}`);
    assert.deepEqual(
      found.causes[0].top.map((s) => [s.id, s.agent, s.key]),
      [["s", "Claude Code", "laptop"]],
    );
  }
  // An account that failed is gone, though it serves others again soon after.
  const failed = await lossOf([
    ...steady(),
    cached(60),
    row(59, { status: 529 }),
    again(58, { account: "two@example.com" }),
    row(57, { session: "other", read: 9000, written: 300 }),
  ]);
  assert.deepEqual(
    failed.causes.map((c) => c.cause),
    ["gone"],
  );
});

test("cache loss: a cache kept an hour lapses after an hour, and one kept 5 minutes says what an hour would have come to", async () => {
  const hour = { write: 2 };
  const kept = [...steady(hour), cached(200, hour), again(190, hour)];
  assert.deepEqual(
    (await lossOf(kept)).causes.map((c) => c.cause),
    ["unread"],
  );
  const lapsed = await lossOf([...steady(hour), cached(200, hour), again(130, hour)]);
  assert.deepEqual(
    lapsed.causes.map((c) => c.cause),
    ["lapsed1h"],
  );
  assert.ok(near(lapsed.lost, 100_000 * (2 * LIST.input - LIST.read)), `${lapsed.lost}`);
  assert.deepEqual(lapsed.hour, []);

  const five = await lossOf([...steady(), cached(200), again(190), row(100, { read: 0, written: 102_000 })]);
  // Two lapses, but an hour would have kept only the first; the second's whole write would cost more too.
  assert.equal(five.causes[0].requests, 2);
  const [h] = five.hour;
  assert.equal(h.agent, "Claude Code");
  assert.ok(near(h.saved, LOST), `${h.saved}`);
  const written =
    Array.from({ length: 12 }, (_, i) => 500 + (i % 3) * 70).reduce((a, b) => a + b, 0) + 10_000 + 1000 + 102_000;
  assert.ok(near(h.extra, written * 0.75 * LIST.input), `${h.extra}`);
});

test("cache loss: a summary after compacting, a request sent before the last was answered, a side call and small falls lose nothing", async () => {
  const rows = [
    // Compacted: a fifth of the context goes on.
    cached(60, { session: "compacted" }),
    row(58, { session: "compacted", written: 20_000 }),
    // Sent a second after one that took two.
    cached(60, { session: "parallel" }),
    again(60 - 1 / 60, { session: "parallel" }),
    // A title made beside the conversation.
    cached(60, { session: "side" }),
    row(59, { session: "side", written: 90_000, raw: { kind: "thread_title" } }),
    row(58, { session: "side", read: 100_000, written: 400 }),
    cached(60, { session: "blocks" }),
    row(58, { session: "blocks", read: 95_000, written: 6000 }),
  ];
  const found = await lossOf([...steady(), ...rows]);
  assert.deepEqual([found.lost, found.causes], [0, []]);
});

test("cache loss: a filter keeps the requests it names, held against the ones before them all the same", async () => {
  const rows = [...steady(), cached(60), again(58, { account: "two@example.com" })];
  const two = await lossOf(rows, "period=24h&account=claude%2Ftwo%40example.com");
  assert.deepEqual(
    two.causes.map((c) => [c.cause, c.requests]),
    [["gone", 1]],
  );
  assert.deepEqual((await lossOf(rows, "period=24h&account=claude%2Fone%40example.com")).causes, []);
  // The range begins after the session's first request.
  assert.equal((await lossOf(rows, "period=hours&hours=1")).requests, 1);
  assert.deepEqual(await lossOf([]), { lost: 0, requests: 0, causes: [], days: [], hour: [] });
});
