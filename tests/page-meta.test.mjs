// The date picker's days and the AI models and threads in a view's answer: sent with a version, and
// left out while the page sends back the version it has, as the filter lists are.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AiStore } from "../src/server/ai/index.ts";
import { createOps } from "../src/server/ops.ts";
import { viewDataKey } from "../src/shared/params.ts";
import { HOUR, ledgerOf, req, stubMagpie } from "./fixtures.mjs";

function opsOf(ledger, aiStore = new AiStore(20)) {
  const counts = { quotas: 0 };
  const magpie = stubMagpie({
    models: async () => ["m1", "m2"],
    quotas: async () => {
      counts.quotas++;
      return { data: [] };
    },
  });
  const ops = createOps({
    magpie,
    ledger,
    source: "",
    aiModel: "",
    magpieBin: "",
    aiStore,
    configStore: null,
    onUrlChanged: null,
  });
  return { ops, counts };
}

const view = async (ops, query) => (await ops.table.view({ q: new URLSearchParams(query) })).body;
const held = (s) => `dv=${s.daysVersion}&av=${s.aiMeta.version}`;

test("page meta: a page that sends the versions it has gets the days and AI meta left out, also from the view cache", async () => {
  const now = Date.now();
  const { ops, counts } = opsOf(ledgerOf([req(now - 3 * HOUR), req(now - 2 * HOUR)]));
  const first = await view(ops, "view=overview&period=7d");
  assert.ok(first.days.length > 0);
  assert.equal(typeof first.daysVersion, "string");
  assert.equal(typeof first.aiMeta.version, "string");
  assert.deepEqual(first.aiMeta.models, ["m1", "m2"]);
  assert.equal(counts.quotas, 1);

  const again = await view(ops, `view=overview&period=7d&${held(first)}`);
  assert.equal(counts.quotas, 1, "the answer came from the view cache");
  assert.equal(again.days, undefined);
  assert.equal(again.aiMeta, undefined);
  assert.equal(again.daysVersion, first.daysVersion);
  assert.ok(again.data, "the view's own data is still sent");

  const other = await view(ops, `view=analysis&period=7d&${held(first)}`);
  assert.equal(other.days, undefined);
  assert.equal(other.aiMeta, undefined);

  const stale = await view(ops, "view=overview&period=7d&dv=old&av=old");
  assert.deepEqual(stale.days, first.days);
  assert.deepEqual(stale.aiMeta, first.aiMeta);
});

test("page meta: a row merged into a new day, or a new thread, brings the part back with a new version", async () => {
  const now = Date.now();
  const ledger = ledgerOf([req(now - HOUR)]);
  const store = new AiStore(20);
  const { ops } = opsOf(ledger, store);
  const first = await view(ops, "view=overview&period=7d");

  ledger.merge([req(now - 3 * 24 * HOUR)]);
  const days = await view(ops, `view=overview&period=7d&${held(first)}`);
  assert.notEqual(days.daysVersion, first.daysVersion);
  assert.equal(days.days.length, first.days.length + 1);
  assert.equal(days.aiMeta, undefined, "the AI meta did not change");

  const thread = store.create({ model: "m1" });
  thread.items.push({ role: "user", text: "Why did cost rise?", at: "" });
  const threads = await view(ops, `view=overview&period=7d&dv=${days.daysVersion}&av=${first.aiMeta.version}`);
  assert.equal(threads.days, undefined, "the days did not change");
  assert.notEqual(threads.aiMeta.version, first.aiMeta.version);
  assert.deepEqual(
    threads.aiMeta.threads.map((x) => x.id),
    [thread.id],
  );
});

test("page meta: today's running figures come apart from the days, whose version follows the past days only", async (t) => {
  // Noon, so the requests a second before now fall today whatever the time the test runs at.
  const now = new Date().setHours(12, 0, 0, 0);
  t.mock.timers.enable({ apis: ["Date"], now });
  const ledger = ledgerOf([req(now - 3 * 24 * HOUR, { cost: 4 }), req(now - 1000, { cost: 1 })]);
  const { ops } = opsOf(ledger);
  const first = await view(ops, "view=overview&period=7d");
  const today = first.days[0];
  assert.deepEqual(first.today, today);
  assert.equal(today.cost, 1);

  ledger.merge([req(now - 500, { cost: 2 })]);
  const running = await view(ops, `view=overview&period=7d&${held(first)}`);
  assert.equal(running.daysVersion, first.daysVersion);
  assert.equal(running.days, undefined);
  assert.deepEqual(running.today, { date: today.date, cost: 3, calls: 2 });
  const whole = await view(ops, "view=overview&period=7d");
  assert.deepEqual(whole.days[0], running.today, "a page without the days' version gets them whole");

  ledger.merge([req(now - 3 * 24 * HOUR + 1000, { cost: 8 })]);
  const past = await view(ops, `view=overview&period=7d&${held(first)}`);
  assert.notEqual(past.daysVersion, first.daysVersion);
  assert.equal(past.days.find((d) => d.date === first.days[1].date).cost, 12);
});

test("page meta: a sync request and a page document carry everything", async () => {
  const now = Date.now();
  const { ops } = opsOf(ledgerOf([req(now - HOUR)]));
  const first = await view(ops, "view=overview&period=7d");
  const synced = await view(ops, `view=overview&period=7d&sync=1&ls=${first.lists.version}&${held(first)}`);
  assert.deepEqual(synced.days, first.days);
  assert.deepEqual(synced.aiMeta, first.aiMeta);
  assert.ok(synced.lists);

  const { body } = await ops.pageState(new URLSearchParams(`view=overview&period=7d&${held(first)}`), "tok");
  assert.deepEqual(body.days, first.days);
  assert.deepEqual(body.aiMeta, first.aiMeta);
  assert.equal(body.daysVersion, first.daysVersion);
});

test("page meta: the versions the page sends do not change a view's cache key", () => {
  const plain = new URLSearchParams("view=overview&period=7d&model=m1");
  const versioned = new URLSearchParams("view=overview&period=7d&model=m1&ls=a&dv=b&av=c");
  assert.equal(viewDataKey(versioned), viewDataKey(plain));
});
