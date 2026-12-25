// The automatic review (src/server/review.ts): what it asks the AI about and how often, what Overview and Failures
// show of the answers, and the items the reader marks resolved.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { parseJudgements } from "../src/server/ai/judge.ts";
import { build } from "../src/server/build.ts";
import { withLang } from "../src/server/lang.ts";
import { MAX_CALLS, Review } from "../src/server/review.ts";
import { chatSession } from "../src/shared/session.ts";
import { atNoon, HOUR, ledgerOf, req, stubMagpie } from "./fixtures.mjs";

const MIN = 60_000;
const SPEC = "context_management: Extra inputs are not permitted";

/** A magpie whose model answers with `verdicts`: an entry for each item, by a word its lines hold. */
const magpieOf = (verdicts, more = {}) => {
  const asked = [];
  const magpie = stubMagpie({
    models: async () => ["m"],
    chatStream: async (o) => {
      asked.push(o);
      const text = o.messages[1].content;
      const items = text
        .slice(text.indexOf("Items:"))
        .split(/\n(?=\d+\. )/)
        .slice(1)
        .map((lines, i) => {
          const hit = Object.entries(verdicts).find(([word]) => lines.includes(word));
          return hit && { n: i + 1, verdict: hit[1], what: `about ${hit[0]}`, fix: hit[1] === "ignore" ? "" : "do it" };
        })
        .filter(Boolean);
      return { text: JSON.stringify({ items }), usage: { prompt_tokens: 900, completion_tokens: 100 } };
    },
    ...more,
  });
  return { magpie, asked };
};

const reviewOf = (magpie, ledger, o = {}) => {
  const settings = { on: true, model: "m", ...o.settings };
  return {
    settings,
    review: new Review({ file: o.file ?? "", magpie, ledger: () => ledger, settings: () => settings }),
  };
};

const viewOf = async (magpie, ledger, view) =>
  (await build(magpie, ledger, view, new URLSearchParams("period=24h"))).data;
const overview = async (review, magpie, ledger) =>
  withLang("en", () => viewOf(magpie, ledger, "overview")).then((d) => withLang("en", () => review.overview(d)));

const failed = (at, err, o = {}) => req(at, { cost: 0, status: 400, err, ...o });

test("off, the review asks nothing and shows no errors, and the reader can still mark an item resolved", async (t) => {
  atNoon(t);
  const now = Date.now();
  const rows = [failed(now - HOUR, "Your account is on hold", { status: 403 }), failed(now - 2 * HOUR, SPEC)];
  const ledger = ledgerOf(rows);
  const { magpie, asked } = magpieOf({});
  const { review } = reviewOf(magpie, ledger, { settings: { on: false } });
  await review.run(true);
  assert.equal(asked.length, 0);
  const d = await overview(review, magpie, ledger);
  assert.equal(d.review.on, false);
  assert.equal(d.incidents, undefined, "what is only for the AI stays on the service");
  assert.ok(d.needs.length > 0 && d.needs.every((x) => x.kind !== "errors"));
  const [item] = d.needs;
  review.mark(item.id, "", true);
  const after = await overview(review, magpie, ledger);
  assert.ok(!after.needs.some((x) => x.id === item.id));
  assert.deepEqual(
    after.review.resolved.map((x) => x.id),
    [item.id],
  );
  review.mark(item.id, "", false);
  assert.ok((await overview(review, magpie, ledger)).needs.some((x) => x.id === item.id));
});

test("on, one request judges everything new, its answers sort the items, and nothing is asked again meanwhile", async (t) => {
  atNoon(t);
  const now = Date.now();
  const ledger = ledgerOf([
    failed(now - 5 * HOUR, SPEC),
    failed(now - 4 * HOUR, "socket hang up", { status: 502 }),
    failed(now - 3 * HOUR, "overloaded, try later", { status: 529 }),
    req(now - 3 * HOUR, { cost: 0, status: 499, canceled: true, err: "client gone" }),
    failed(now - 2 * HOUR, "the review's own", { session: chatSession("review") }),
  ]);
  const { magpie, asked } = magpieOf({ context_management: "act", "socket hang up": "watch", overloaded: "ignore" });
  const { review } = reviewOf(magpie, ledger);
  await review.run();
  assert.equal(asked.length, 1);
  const [{ messages, session, tools }] = asked;
  assert.equal(session, chatSession("review"));
  assert.ok(!tools);
  assert.doesNotMatch(messages[1].content, /client gone|the review's own/);
  const d = await overview(review, magpie, ledger);
  const errors = d.needs.filter((x) => x.kind === "errors");
  assert.deepEqual(
    errors.map((x) => [x.ai.verdict, x.level, x.ai.what, x.ai.fix]),
    [
      ["act", "danger", "about context_management", "do it"],
      ["watch", "warn", "about socket hang up", "do it"],
    ],
  );
  assert.deepEqual(
    d.review.ignored.map((x) => x.ai.what),
    ["about overloaded"],
  );
  assert.deepEqual([d.review.calls, d.review.tokens], [1, 1000]);

  const f = withLang("en", async () => review.failures(await viewOf(magpie, ledger, "anomalies")));
  const told = (await f).causes.flatMap((g) => g.messages).filter((m) => m.ai);
  assert.deepEqual(told.map((m) => m.ai.verdict).sort(), ["act", "ignore", "watch"]);

  await review.run();
  await review.run(true);
  assert.equal(asked.length, 1, "nothing new to judge");
});

test("an item marked resolved comes back when it fails again, and is judged once it is much worse", async (t) => {
  atNoon(t);
  const now = Date.now();
  const rows = [failed(now - HOUR, SPEC)];
  const { magpie, asked } = magpieOf({ context_management: "act" });
  let ledger = ledgerOf(rows);
  const settings = { on: true, model: "m" };
  const review = new Review({ file: "", magpie, ledger: () => ledger, settings: () => settings });
  await review.run(true);
  const [x] = (await overview(review, magpie, ledger)).needs.filter((i) => i.kind === "errors");
  review.mark(x.id, "", true);
  assert.equal(
    (await overview(review, magpie, ledger)).needs.some((i) => i.id === x.id),
    false,
  );
  t.mock.timers.setTime(now + HOUR);
  ledger = ledgerOf([...rows, failed(now + 50 * MIN, SPEC)]);
  const back = (await overview(review, magpie, ledger)).needs.find((i) => i.id === x.id);
  assert.equal(back?.again, true);
  await review.run(true);
  assert.equal(asked.length, 1, "one more failure is not worth another request");
  ledger = ledgerOf([...rows, ...Array.from({ length: 9 }, (_, i) => failed(now + (40 + i) * MIN, SPEC))]);
  await review.run(true);
  assert.equal(asked.length, 2);
  assert.match(asked[1].messages[1].content, /marked it resolved, and it happened again/);
});

test("judgements and marks last over a restart; a failed request waits, and a day has a limit", async (t) => {
  atNoon(t);
  const now = Date.now();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "review-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "review.json");
  let n = 0;
  const wording = (i) =>
    `strange fault ${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}`;
  let ledger = ledgerOf([failed(now - HOUR, wording(0))]);
  const { magpie, asked } = magpieOf({ "strange fault": "watch" });
  const settings = { on: true, model: "m" };
  const make = () => new Review({ file, magpie, ledger: () => ledger, settings: () => settings });
  let review = make();
  await review.run(true);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  review = make();
  assert.equal((await overview(review, magpie, ledger)).needs.filter((x) => x.ai).length, 1);
  while (n < MAX_CALLS + 3) {
    n++;
    ledger = ledgerOf([failed(now - HOUR, wording(n))]);
    await review.run(true);
  }
  assert.equal(asked.length, MAX_CALLS);
  assert.equal((await overview(review, magpie, ledger)).review.capped, true);

  const broken = magpieOf({}, { chatStream: async () => Promise.reject(new Error("no upstream")) }).magpie;
  const other = reviewOf(broken, ledger).review;
  await other.run();
  assert.match((await overview(other, broken, ledger)).review.error, /no upstream/);
});

test("a reply is read whatever is around its JSON, and an entry without a verdict, a text or an item is left out", () => {
  const items = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const text = `Here:\n\`\`\`json\n${JSON.stringify({
    items: [
      { n: 1, verdict: "act", what: " two\n lines ", fix: "x" },
      { n: 2, verdict: "maybe", what: "x" },
      { n: 3, verdict: "watch", what: "" },
      { n: 9, verdict: "watch", what: "x" },
    ],
  })}\n\`\`\``;
  assert.deepEqual(
    [...parseJudgements(text, items, "T")],
    [["a", { verdict: "act", what: "two lines", fix: "x", at: "T" }]],
  );
  assert.equal(parseJudgements("no idea", items, "T").size, 0);
});
