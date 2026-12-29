// Model checks: which accounts are asked and how, what is kept, and what the detectors make of the answers. No test
// reaches a model or downloads a library.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { messageFor, sendAlert } from "../src/server/fingerprint/alert.ts";
import { FingerprintChecks as Checks, together } from "../src/server/fingerprint/checks.ts";
import { closeOf, Dubias, verdictOf } from "../src/server/fingerprint/dubias.ts";
import { divergence, OneWord } from "../src/server/fingerprint/oneWord.ts";
import { recordedOf } from "../src/server/fingerprint/recorded.ts";
import { alertOf } from "../src/server/fingerprint/schedule.ts";
import { modelUses } from "../src/server/fingerprint/uses.ts";
import { withLang } from "../src/server/lang.ts";
import { ApiError, Magpie } from "../src/server/magpie.ts";
import { executeReadTool, summarizeToolResult } from "../src/server/tools/index.ts";
import { likeOf, spelled } from "../src/shared/fingerprint.ts";
import { unfitNeeds } from "../src/shared/needs.ts";
import { DAY, HOUR, ledgerOf, req } from "./fixtures.mjs";

class FingerprintChecks extends Checks {
  constructor(options) {
    super({ gapMs: 0, ...options });
  }
}

const MODEL = "claude-opus-5.5";
const models = (...ids) => ids.map((id) => ({ id, levels: ["low", "high"] }));
const ACCOUNTS = [
  { pin: "claude/1", provider: "claude", account: "claude/a", name: "a", asks: "claude", on: true, served: true },
  { pin: "relay/k", provider: "relay", account: "relay/k", name: "k", asks: "relay", on: true, served: true },
];
ACCOUNTS[0].models = models("claude-opus-5-5");
ACCOUNTS[1].models = models("claude/claude-opus-5.5", "x/other");

const on = ({ model = MODEL, accounts = ["claude/1"], reference, ...how } = {}) => ({
  detector: "stub",
  targets: [{ model, accounts, reference }],
  ...how,
});

/** Three questions a round; the share of answers other than "wrong" is the fit. */
const detector = (more = {}) => ({
  id: "stub",
  name: "Stub",
  url: "",
  needsReference: false,
  requests: 3,
  clients: false,
  library: async () => ({ builtAt: "2026-12-01T00:00:00Z", models: [] }),
  download: async () => {},
  knownAs: async (model) => (model === MODEL ? model : null),
  questions: () => ["1", "2", "3"].map((id) => ({ id, prompt: `Question ${id}`, maxTokens: 10 })),
  async read(model, answers) {
    const fit = answers.filter((a) => a.text !== "wrong").length / answers.length;
    const figures = { candidates: [], distance: null, fit, used: answers.length };
    return { ...figures, verdict: await this.verdict(model, figures) };
  },
  verdict: async (_model, { fit }) => {
    if (fit >= 0.75) return "match";
    return fit <= 0.25 ? "differs" : "unsure";
  },
  ...more,
});

function stubMagpie(reply) {
  const asked = [];
  return {
    asked,
    accountModels: async () => ACCOUNTS,
    chatStream: async (options) => {
      asked.push(options);
      return { text: await reply(options, asked.length), usage: { prompt_tokens: 1, completion_tokens: 2 } };
    },
  };
}

async function ended(checks) {
  for (;;) {
    const answer = await checks.answer();
    if (!answer.running) return answer;
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function checked(reply, how = {}, more = {}) {
  const magpie = stubMagpie(reply);
  const checks = new FingerprintChecks({ magpie, detectors: [detector(more)] });
  await checks.start(on({ accounts: ["claude/1"], ...how }));
  return { magpie, checks, answer: await ended(checks) };
}

test("a model's ids at different accounts fall under one name", () => {
  for (const id of ["claude-opus-5-5", "claude/claude-opus-5.5", "Claude-Opus-5-5-20261120"])
    assert.equal(spelled(id), "claude-opus-5.5");
  // A release's four digits are part of the name.
  assert.equal(spelled("workbuddy/deepseek-v4.1-flash-1214"), "deepseek-v4.1-flash-1214");
});

test("a release of the model asked for fits it, and another release than the one named is not called another model", () => {
  assert.equal(verdictOf("deepseek-v4.1-flash", "deepseek-v4.1-flash-1214"), "match");
  assert.equal(verdictOf("deepseek-v4-flash-0731", "deepseek-v4-flash"), "unsure");
  assert.equal(verdictOf("deepseek-v4-flash", "deepseek-v4-pro-0813"), "differs");
  assert.equal(verdictOf("glm-5.3-flash", "glm-5.3-flashx"), "differs");
});

test("each account is asked for its own id of the model, pinned to it, and its answers are read apart", async () => {
  const { magpie, answer } = await checked(({ account }) => (account === "relay/k" ? "wrong" : "right"), {
    accounts: ["claude/1", "relay/k"],
    rounds: 3,
  });
  assert.deepEqual(
    answer.checks.map((c) => [c.account, c.asked, c.reading.verdict, c.rounds.map((r) => [r.ended, r.tokens])]),
    [
      ["claude/1", "claude/claude-opus-5-5", "match", Array(3).fill([3, 9])],
      ["relay/k", "relay/claude/claude-opus-5.5", "differs", Array(3).fill([3, 9])],
    ],
  );
  assert.ok(magpie.asked.every((x) => x.model.startsWith(`${x.account.split("/")[0]}/`)));
  assert.deepEqual(
    answer.models.filter((m) => m.known.stub).map((m) => [m.model, m.efforts]),
    [[MODEL, ["low", "high"]]],
  );
});

test("automatic rounds end with one that fits, take three to call a model another, and stop at five", async () => {
  const rounds = async (reply) => {
    const [c] = (await checked(reply)).answer.checks;
    return [c.rounds.length, c.reading.verdict];
  };
  assert.deepEqual(await rounds(() => "right"), [1, "match"]);
  assert.deepEqual(await rounds(() => "wrong"), [3, "differs"]);
  assert.deepEqual(await rounds((_, n) => (Math.ceil(n / 3) % 2 ? "wrong" : "right")), [5, "unsure"]);
});

test("a round that tells nothing is made up for by one more", async () => {
  const { read } = detector();
  let reads = 0;
  const more = {
    async read(model, answers) {
      const reading = await read.call(this, model, answers);
      return ++reads === 1 ? { ...reading, fit: null, verdict: "unsure" } : reading;
    },
  };
  const [c] = (await checked(() => "wrong", { rounds: 3 }, more)).answer.checks;
  assert.deepEqual([c.rounds.length, c.reading.verdict], [4, "differs"]);
});

test("one round that does not fit is only doubtful, and a round that tells nothing does not count", async () => {
  const d = detector();
  const reading = (fit) => ({
    verdict: "",
    candidates: [{ model: "m", name: "m", confidence: 1 }],
    distance: null,
    fit,
    used: 3,
  });
  const verdict = async (...fits) => (await together(d, MODEL, fits.map(reading))).verdict;
  assert.equal(await verdict(0), "suspect");
  assert.equal(await verdict(0, 0, 0), "differs");
  assert.equal(await verdict(1, null, null), "match");
  assert.equal(await verdict(1, 0), "unsure");
});

test("each reasoning effort is a check of its own, one the model does not take is left out", async () => {
  const { magpie, answer } = await checked(() => "right", { efforts: ["", "low", "ultra"], rounds: 2 });
  assert.deepEqual(
    answer.checks.map((c) => [c.effort, c.rounds.length]),
    [
      ["", 2],
      ["low", 2],
    ],
  );
  assert.equal(magpie.asked.filter((x) => x.effort === "low").length, 6);
});

test("fast mode is asked for where the account offers the model in it, and never of a Claude model", async () => {
  const magpie = stubMagpie(() => "right");
  const listed = (ids, fast) => ids.map((id) => ({ id, levels: [], ...(fast ? { fast } : {}) }));
  magpie.accountModels = async () => [
    { ...ACCOUNTS[0], models: listed(["gpt-6-luna", "claude-opus-5-5"], true) },
    { ...ACCOUNTS[1], models: listed(["gpt-6-luna"]) },
  ];
  const checks = new FingerprintChecks({ magpie, detectors: [detector({ knownAs: async (m) => m })] });
  const targets = [
    { model: "gpt-6-luna", accounts: ["claude/1", "relay/k"] },
    { model: MODEL, accounts: ["claude/1"] },
  ];
  await checks.start({ detector: "stub", targets, speeds: [false, true], rounds: 1 });
  const answer = await ended(checks);
  assert.deepEqual(
    answer.checks.map((c) => [c.model, c.account, c.fast]),
    [
      ["gpt-6-luna", "claude/1", undefined],
      ["gpt-6-luna", "claude/1", true],
      ["gpt-6-luna", "relay/k", undefined],
      [MODEL, "claude/1", undefined],
    ],
  );
  assert.equal(magpie.asked.filter((x) => x.tier === "priority").length, 3);
});

test("an answer too short is asked for again, a refused request is not", async () => {
  const usable = ({ text }) => text !== "short";
  const again = await checked((_, n) => (n <= 2 ? "short" : "right"), { rounds: 1 }, { usable });
  assert.deepEqual([again.magpie.asked.length, again.answer.checks[0].rounds[0].requests], [5, 5]);
  assert.equal(again.answer.checks[0].reading.verdict, "match");
  const refused = await checked(() => Promise.reject(new ApiError(404, "not served")), { rounds: 1 }, { usable });
  assert.equal(refused.magpie.asked.length, 3);
  assert.match(refused.answer.checks[0].error, /not served/);
});

test("no more checks run at once than allowed, and the next begins as soon as one ends", async () => {
  const under = new Map();
  const seen = [];
  const reply = async ({ account, effort }) => {
    const check = `${account} ${effort}`;
    under.set(check, (under.get(check) ?? 0) + 1);
    if (!seen.includes(check)) seen.push(check);
    assert.ok([...under.values()].filter(Boolean).length <= 2);
    // The first takes until every other check has begun.
    if (check === seen[0]) while (seen.length < 4) await new Promise((r) => setTimeout(r, 1));
    await new Promise((r) => setTimeout(r, 2));
    under.set(check, under.get(check) - 1);
    return "right";
  };
  const { answer } = await checked(reply, { accounts: ["claude/1", "relay/k"], efforts: ["", "low"], parallel: 2 });
  assert.ok(answer.checks.every((c) => c.reading.verdict === "match"));
  assert.deepEqual(seen, ["claude/1 ", "relay/k ", "claude/1 low", "relay/k low"]);
});

const settle = async () => {
  for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r));
};

test("a rate-limited account is left alone a while, then asked again", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const magpie = stubMagpie((_, n) => (n <= 3 ? Promise.reject(new ApiError(429, "slow down")) : "right"));
  const checks = new FingerprintChecks({ magpie, detectors: [detector({ usable: () => true })] });
  await checks.start(on({ rounds: 1 }));
  await settle();
  t.mock.timers.tick(9000);
  await settle();
  assert.equal(magpie.asked.length, 3);
  t.mock.timers.tick(1000);
  await settle();
  const [check] = checks.live().checks;
  assert.deepEqual([magpie.asked.length, check.reading?.verdict, checks.live().running], [6, "match", false]);
});

test("an account is sent its requests one after another, whatever runs at once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const sent = [];
  const magpie = stubMagpie(({ account }) => {
    sent.push([account, Date.now() - 1_000_000]);
    return "right";
  });
  const checks = new FingerprintChecks({ magpie, detectors: [detector()], gapMs: 500 });
  await checks.start(on({ accounts: ["claude/1", "relay/k"], rounds: 1 }));
  for (let i = 0; i < 4; i++) {
    await settle();
    t.mock.timers.tick(500);
  }
  await settle();
  for (const pin of ["claude/1", "relay/k"])
    assert.deepEqual(
      sent.filter(([account]) => account === pin).map(([, at]) => at),
      [0, 500, 1000],
    );
});

test("a check through an agent asks magpie until when an account is limited, and gives up one that is for long", async () => {
  const refused = Object.assign(new ApiError(429, "at its cap"), { retryAfter: 3600 });
  const magpie = stubMagpie(() => Promise.reject(refused));
  let asked = 0;
  const clients = () => ({
    list: async () => [{ id: "claude", bin: "/claude", version: "1", named: false }],
    ask: async () => {
      asked += 1;
      throw new ApiError(429, "exceeded retry limit, last status: 429 Too Many Requests");
    },
  });
  const detectors = [detector({ clients: true, usable: () => true })];
  const checks = new FingerprintChecks({ magpie, detectors, clients, signIn: () => [] });
  await checks.start(on({ rounds: 1, efforts: ["", "low"], parallel: 1 }));
  const answer = await ended(checks);
  assert.deepEqual([asked, magpie.asked.length], [3, 1]);
  for (const c of answer.checks) assert.match(c.error, /^限流中，\d\d-\d\d \d\d:\d\d 恢复$/);
});

test("an account whose every request fails shows why, and the others still end", async () => {
  const reply = ({ account }) => {
    if (account === "relay/k") throw new Error("switched off");
    return "right";
  };
  const [off, on] = (await checked(reply, { accounts: ["relay/k", "claude/1"] })).answer.checks;
  assert.deepEqual([off.state, off.rounds.length, on.state], ["failed", 1, "done"]);
  assert.match(off.error, /switched off/);
});

/** Answers nothing until it is stopped. */
const silent = ({ signal }) =>
  new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));

test("several models are checked at once, each at its own accounts, and the rest wait", async () => {
  const magpie = stubMagpie(silent);
  const checks = new FingerprintChecks({ magpie, detectors: [detector({ knownAs: async (m) => m })] });
  const targets = [
    { model: MODEL, accounts: ["claude/1", "relay/k"] },
    { model: "other", accounts: ["relay/k", "claude/1"] },
  ];
  await checks.start({ detector: "stub", targets, parallel: 2 });
  while (magpie.asked.length < 6) await new Promise((r) => setTimeout(r, 1));
  const { checks: made } = checks.live();
  assert.deepEqual(
    made.map((c) => [c.model, c.asked, c.rounds[0].state]),
    [
      [MODEL, "claude/claude-opus-5-5", "running"],
      [MODEL, "relay/claude/claude-opus-5.5", "running"],
      ["other", "relay/x/other", "waiting"],
    ],
  );
  assert.equal(new Set(made.map((c) => c.run)).size, 1);
  checks.stop();
  await ended(checks);
});

test("a model that does not stop is cut off once it said enough", async () => {
  const reply = ({ onDelta, signal }, n) => {
    if (n !== 1) return "right";
    onDelta("on and on");
    return silent({ signal: signal.aborted ? AbortSignal.timeout(1) : signal });
  };
  const enough = ({ text }) => text.length > 5;
  const { answer } = await checked(reply, { rounds: 1 }, { enough, usable: () => true });
  assert.deepEqual([answer.checks[0].reading.used, answer.checks[0].rounds[0].requests], [3, 3]);
});

test("a request that takes much longer than the others of its round is asked again", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
  const magpie = stubMagpie((options, n) => (n === 3 ? silent(options) : "right"));
  const checks = new FingerprintChecks({ magpie, detectors: [detector({ usable: () => true })] });
  await checks.start(on({ rounds: 1 }));
  while (checks.live().checks[0].rounds[0].ended < 2) await new Promise((r) => setTimeout(r, 1));
  t.mock.timers.tick(59_000);
  assert.equal(magpie.asked.length, 3);
  t.mock.timers.tick(2000);
  const [check] = (await ended(checks)).checks;
  assert.deepEqual([magpie.asked.length, check.rounds[0].error, check.reading.verdict], [4, undefined, "match"]);
});

test("a check runs alone, can be stopped, and is stopped rather than running after a restart", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insights-checks-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "checks.json");
  const magpie = stubMagpie(
    ({ signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))),
  );
  const checks = new FingerprintChecks({ file, magpie, detectors: [detector()] });
  const what = on({ accounts: ["claude/1"], rounds: 3 });
  await checks.start(what);
  await assert.rejects(checks.start(what), { status: 409 });
  const restarted = await new FingerprintChecks({ file, magpie, detectors: [detector()] }).answer();
  assert.deepEqual([restarted.running, restarted.checks[0].state], [false, "stopped"]);
  checks.stop();
  const [check] = (await ended(checks)).checks;
  assert.deepEqual(
    [check.state, check.error, check.rounds.map((r) => r.state)],
    ["stopped", undefined, Array(3).fill("stopped")],
  );
});

test("while a check runs it counts the numbers named so far", async () => {
  const held = [];
  const magpie = {
    accountModels: async () => ACCOUNTS,
    chatStream: ({ onDelta, messages }) =>
      new Promise((resolve) => {
        const n = messages[0].content.slice(-1);
        onDelta(`${n}00, `);
        held.push(() => {
          onDelta(`${n}01`);
          resolve({ text: `${n}00, ${n}01`, usage: null });
        });
      }),
  };
  const habits = (replies) => [replies.join(" ").match(/\d+/g)?.length ?? 0];
  const checks = new FingerprintChecks({ magpie, detectors: [detector({ habits })] });
  await checks.start(on({ accounts: ["claude/1"] }));
  const named = () => checks.live().checks[0].habits[0];
  while (held.length < 3) await new Promise((r) => setTimeout(r, 1));
  assert.equal(named(), 3);
  held[0]();
  await new Promise((r) => setTimeout(r, 1));
  assert.equal(named(), 4);
  held[1]();
  held[2]();
  const [check] = (await ended(checks)).checks;
  assert.deepEqual([check.habits, checks.live().running], [[6], false]);
});

test("a round is added to a check that ended, unless the library changed since", async () => {
  let builtAt = "2026-12-01T00:00:00Z";
  const library = async () => ({ builtAt, models: [] });
  const { checks, answer } = await checked((_, n) => (n <= 3 ? "wrong" : "right"), { rounds: 1 }, { library });
  const [{ id, reading }] = answer.checks;
  assert.equal(reading.verdict, "suspect");
  await checks.more(id);
  const [after] = (await ended(checks)).checks;
  assert.deepEqual([after.rounds.length, after.reading.fit], [2, 0.5]);
  builtAt = "2026-12-20T00:00:00Z";
  await assert.rejects(checks.more(id), { status: 409 });
  await assert.rejects(checks.more("none"), { status: 404 });
});

test("the first check downloads the library it needs, and later ones do not", async () => {
  let builtAt = null;
  let downloads = 0;
  const { checks } = await checked(
    () => "right",
    {},
    {
      library: async () => builtAt && { builtAt, models: [] },
      download: async () => {
        downloads += 1;
        builtAt = "2026-12-01T00:00:00Z";
      },
      knownAs: async (model) => (builtAt ? model : null),
    },
  );
  await checks.start(on({ accounts: ["claude/1"] }));
  const answer = await ended(checks);
  assert.deepEqual([downloads, answer.checks.length, answer.checks[0].libraryAt], [1, 2, builtAt]);
});

test("models are listed by their use in the last 30 days, those of no account magpie serves last", async () => {
  const now = Date.now();
  const ledger = ledgerOf([
    ...Array.from({ length: 3 }, (_, k) => req(now - HOUR + k, { model: "other" })),
    req(now - HOUR, { model: "claude-opus-5-5" }),
    req(now - 40 * DAY, { model: "claude-opus-5-5" }),
  ]);
  const listed = async (accounts) => {
    const magpie = { ...stubMagpie(() => ""), accountModels: async () => accounts };
    const checks = new FingerprintChecks({ magpie, detectors: [detector()], uses: () => modelUses(ledger) });
    return (await checks.answer()).models.map((m) => [m.model, m.uses]);
  };
  assert.deepEqual(await listed(ACCOUNTS), [
    ["other", 3],
    [MODEL, 1],
  ]);
  assert.deepEqual(await listed([ACCOUNTS[0], { ...ACCOUNTS[1], served: false }]), [
    [MODEL, 1],
    ["other", 3],
  ]);
});

test("a trusted account's answers are asked for once an effort and compared with again", async () => {
  const seen = [];
  const more = {
    needsReference: true,
    read: async (_model, answers, reference) => {
      seen.push(reference.length);
      return { verdict: "match", candidates: [], distance: 0, fit: 1, used: answers.length };
    },
  };
  await assert.rejects(
    checked(() => "right", { accounts: ["relay/k"] }, more),
    { status: 400 },
  );
  const how = { accounts: ["relay/k"], reference: "claude/1", rounds: 2 };
  const { magpie, checks } = await checked(() => "right", how, more);
  await checks.start(on({ ...how, efforts: ["", "low"] }));
  await ended(checks);
  assert.deepEqual(seen, Array(6).fill(3));
  assert.equal(magpie.asked.filter((x) => x.account === "claude/1").length, 6);
});

test("one-word answers: the same habits fit, others do not, and too few tell nothing", async () => {
  const oneWord = new OneWord();
  const questions = oneWord.questions();
  assert.equal(questions.length, oneWord.requests);
  const habits = { hundred: "42", color: "Blue.", animal: "Fox", ten: "seven", letter: "K", coin: "Heads" };
  const others = { hundred: "73", color: "teal", animal: "otter", ten: "4", letter: "q", coin: "tails" };
  const answers = (words) =>
    questions.flatMap((question) => {
      const text = words[question.id.split(":")[0]];
      return text ? [{ question, text }] : [];
    });
  const read = async (words) => oneWord.read("m", answers(words), answers(habits));
  // Spelled otherwise, the answers are the same.
  const same = await read({ hundred: "forty-two", color: "blue", animal: "fox", ten: "7", letter: "k", coin: "head" });
  assert.deepEqual([same.verdict, same.distance], ["match", 0]);
  const apart = await read(others);
  assert.deepEqual([apart.verdict, apart.distance], ["differs", 1]);
  assert.equal((await read({ hundred: "42", color: "blue" })).verdict, "unusable");
});

test("the distance of two distributions", () => {
  const counts = (o) => new Map(Object.entries(o));
  assert.equal(divergence(counts({ a: 2, b: 2 }), counts({ a: 10, b: 10 })), 0);
  assert.equal(divergence(counts({ a: 3 }), counts({ b: 5 })), 1);
  const half = divergence(counts({ a: 1, b: 1 }), counts({ a: 1 }));
  assert.ok(Math.abs(half - 0.3113) < 1e-4);
});

test("accounts' models come with their efforts, and an account is served when magpie lists any of its provider's", async (t) => {
  const row = (id, owner) => ({ id, owned_by: owner, reasoning_levels: ["low", "high"] });
  const relay = { provider: "relay", kind: "key", id: "k", pin: "relay/k", on: true };
  const claude = { provider: "claude", kind: "account", id: "1", pin: "claude/1", user: "a", on: true };
  const answers = {
    "/v1/magpie/accounts?models=full": [
      { ...relay, models: [row("relay/x/m", "relay")] },
      { ...claude, models: [row("claude/m", "claude")] },
    ],
    "/v1/models": [row("m", "relay")],
  };
  const server = http.createServer((rq, res) => {
    const data = answers[rq.url];
    res.writeHead(data ? 200 : 404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ data }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const listed = async () => {
    const accounts = await new Magpie({ url: `http://127.0.0.1:${server.address().port}` }).accountModels();
    return accounts.map((a) => [a.pin, a.served, a.models]);
  };
  assert.deepEqual(await listed(), [
    ["relay/k", true, [{ id: "x/m", levels: ["low", "high"] }]],
    ["claude/1", false, [{ id: "m", levels: ["low", "high"] }]],
  ]);
  answers["/v1/magpie/accounts?models=full"] = [relay];
  answers["/v1/magpie/accounts?models=1"] = [{ ...relay, models: ["x/m"] }];
  assert.deepEqual(await listed(), [["relay/k", true, [{ id: "x/m", levels: [] }]]]);
});

/** Checks with a schedule due now, whose alerts are kept, and its file to start it again from. */
async function scheduled(t, reply, { everyHours = 6 } = {}) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-29T00:00:00Z") });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insights-schedule-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const magpie = stubMagpie(reply);
  const alerts = [];
  const make = () =>
    new FingerprintChecks({
      file: path.join(dir, "checks.json"),
      magpie,
      detectors: [detector()],
      alert: async (alert, to) => void alerts.push([alert, to]),
    });
  const checks = make();
  checks.setSchedule(on({ accounts: ["claude/1", "relay/k"], rounds: 5 }), everyHours, {
    notify: false,
    webhook: "https://hooks.example.com/services/secret-1234",
  });
  const later = (hours) => t.mock.timers.tick(hours * HOUR);
  return { magpie, alerts, checks, make, later };
}

test("nothing is asked until the reader's schedule is due, then once an interval, and again no more once it is off", async (t) => {
  const { magpie, checks, make, later } = await scheduled(t, () => "right");
  await checks.tick();
  later(5);
  await checks.tick();
  assert.equal(magpie.asked.length, 0);
  // Due since long, as after a night asleep, it runs once; one round is enough where it fits.
  later(20);
  const again = make();
  await again.tick();
  await again.tick();
  assert.equal(magpie.asked.length, 6);
  const { schedule } = await again.answer();
  assert.deepEqual(
    [schedule.everyHours, schedule.models, schedule.accounts, schedule.nextAt, schedule.error],
    [6, [MODEL], 2, "2026-12-30T07:00:00.000Z", ""],
  );
  assert.equal(schedule.webhook, "https://hooks.example.com/…1234");
  again.clearSchedule();
  later(7);
  await make().tick();
  assert.equal(magpie.asked.length, 6);
});

test("an alert goes out when an account stops fitting and when it fits again, not each time between", async (t) => {
  let relay = "right";
  const { alerts, checks, later } = await scheduled(t, ({ account }) => (account === "relay/k" ? relay : "right"));
  const next = async (answer) => {
    relay = answer;
    later(6);
    await checks.tick();
    return alerts.length;
  };
  assert.equal(await next("right"), 0);
  assert.equal(await next("wrong"), 1);
  assert.equal(await next("wrong"), 1);
  assert.equal(await next("right"), 2);
  assert.match(alerts[0][0].title, /1 项不符/);
  assert.match(alerts[0][0].text, /^relay · k：claude-opus-5\.5 的回答像/);
  assert.match(alerts[1][0].text, /恢复相符$/);
  assert.equal(alerts[0][1].webhook, "https://hooks.example.com/services/secret-1234");
});

test("a scheduled check that cannot begin says why and is tried again in an hour", async (t) => {
  const { magpie, checks, later } = await scheduled(t, () => "right");
  const { accountModels } = magpie;
  magpie.accountModels = async () => {
    throw new Error("magpie is not running");
  };
  later(6);
  await checks.tick();
  magpie.accountModels = accountModels;
  const { schedule } = await checks.answer();
  assert.deepEqual([schedule.error, schedule.nextAt], ["magpie is not running", "2026-12-29T07:00:00.000Z"]);
  later(1);
  await checks.tick();
  assert.deepEqual([magpie.asked.length, (await checks.answer()).schedule.error], [6, ""]);
});

test("a schedule keeps its address when it is saved with the hidden one, and takes no other interval", async (t) => {
  const { alerts, checks } = await scheduled(t, () => "right");
  const { webhook } = (await checks.answer()).schedule;
  await checks.testAlert({ notify: false, webhook });
  assert.equal(alerts[0][1].webhook, "https://hooks.example.com/services/secret-1234");
  assert.throws(() => checks.setSchedule(on(), 1, { notify: false, webhook: "" }), { status: 400 });
  assert.throws(() => checks.setSchedule(on(), 24, { notify: false, webhook: "file:///etc/passwd" }), /http/);
  await assert.rejects(checks.testAlert({ notify: false, webhook: "" }), { status: 400 });
});

test("an account is named on Overview while its newest check does not fit", async () => {
  let reply = "wrong";
  const { checks } = await checked(() => reply, { efforts: ["low"] });
  const [unfit] = checks.unfit();
  assert.deepEqual([unfit.id, unfit.provider, unfit.name, unfit.models], ["claude/a", "claude", "a", [MODEL]]);
  assert.deepEqual(checks.unfit(Date.now() + 8 * DAY), []);
  const [need] = unfitNeeds([unfit]);
  assert.deepEqual([need.scope.id, need.level, need.model], ["claude/a", "danger", MODEL]);
  reply = "right";
  await checks.start(on({ efforts: ["low"] }));
  await ended(checks);
  assert.deepEqual(checks.unfit(), []);
});

test("an alert is written as the service behind the address reads it, without the names of mail accounts", async (t) => {
  const alert = { title: "T", text: "x" };
  assert.deepEqual(messageFor("https://discord.com/api/webhooks/1/a", alert), { content: "T\nx" });
  assert.deepEqual(messageFor("https://open.feishu.cn/open-apis/bot/v2/hook/a", alert), {
    msg_type: "text",
    content: { text: "T\nx" },
  });
  assert.deepEqual(messageFor("https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=a", alert), {
    msgtype: "text",
    text: { content: "T\nx" },
  });
  const got = [];
  let answer = "{}";
  const server = http.createServer((rq, res) => {
    let body = "";
    rq.on("data", (d) => (body += d)).on("end", () => {
      got.push(JSON.parse(body));
      res.end(answer);
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const to = { notify: false, webhook: `http://127.0.0.1:${server.address().port}/hook` };
  await sendAlert({ title: "T", text: "ChatGPT · someone@example.com: m" }, to);
  assert.equal(got[0].body, "ChatGPT · so***@example.com: m");
  answer = '{"errcode":310000,"errmsg":"keywords not in content"}';
  await assert.rejects(sendAlert(alert, to), /keywords not in content/);
});

test("the AI reads the newest check of each account, by the name the page shows", async () => {
  let reply = "right";
  const { checks, magpie } = await checked(() => reply, { accounts: ["claude/1", "relay/k"] });
  reply = "wrong";
  await checks.start(on({ accounts: ["relay/k"] }));
  await ended(checks);
  const read = (args) =>
    withLang("en", () => executeReadTool("get_model_checks", args, { magpie, checks, ledger: ledgerOf([]), bin: "" }));
  const res = await read({});
  assert.deepEqual(
    res.checks.map((c) => [c.model, c.account, c.verdict, c.rounds]),
    [
      [MODEL, "k", "differs", 3],
      [MODEL, "a", "match", 1],
    ],
  );
  assert.equal(
    withLang("en", () => summarizeToolResult("get_model_checks", res)),
    "2 checks · 1 does not fit",
  );
  assert.equal((await read({ model: "gpt" })).checks.length, 0);
});

test("what the upstream names in magpie's records settles a doubtful check, and leaves one that fits alone", async () => {
  const asked = [];
  const recorded = async (sessions, _since, account) => {
    asked.push([sessions.size, account]);
    return { requests: 3, others: { "other-model": 2 }, tiers: {}, elsewhere: 0 };
  };
  const outcome = async (reply) => {
    const checks = new FingerprintChecks({ magpie: stubMagpie(reply), detectors: [detector()], recorded });
    await checks.start(on({ rounds: 1 }));
    const [c] = (await ended(checks)).checks;
    return [c.reading.verdict, likeOf(c), checks.unfit().map((x) => x.like)];
  };
  assert.deepEqual(await outcome(() => "wrong"), ["differs", "other-model", [["other-model"]]]);
  assert.equal((await outcome(() => "right"))[0], "match");
  assert.deepEqual(asked, [
    [1, "claude/a"],
    [1, "claude/a"],
  ]);
});

test("a check's records are found by their sessions, failed tries and other sessions left out", async () => {
  const now = Date.now();
  const own = { provider: "relay", providerAccount: "k", model: "m", session: "s" };
  const ledger = ledgerOf([
    req(now - 5000, { ...own, served: "n", swapped: true, tier_served: "default" }),
    req(now - 4000, { ...own, status: 500 }),
    req(now - 3000, { ...own, providerAccount: "j" }),
    req(now - 2000, { ...own, session: "another", served: "n", swapped: true }),
  ]);
  let polls = 0;
  const source = { poll: async () => void polls++, rowsFor: (w) => ledger.rowsFor(w) };
  assert.deepEqual(await recordedOf(source, new Set(["s"]), now - 6000, "relay/k"), {
    requests: 2,
    others: { n: 1 },
    tiers: { default: 1 },
    elsewhere: 1,
  });
  assert.equal(polls, 1);
});

test("a check goes on and ends where it cannot be saved, and a shutdown ends one under way", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insights-unsaved-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "file"), "");
  const make = (reply) =>
    new FingerprintChecks({
      file: path.join(dir, "file", "checks.json"),
      magpie: stubMagpie(reply),
      detectors: [detector()],
    });
  const checks = make(() => "right");
  await checks.start(on({ rounds: 1 }));
  assert.equal((await ended(checks)).checks[0].reading.verdict, "match");
  const going = make(silent);
  await going.start(on({ rounds: 1 }));
  await going.close();
  const { checks: made, running } = await going.answer();
  assert.deepEqual([made[0].state, running], ["stopped", false]);
});

test("a round added is recorded apart from those before it", async () => {
  const asked = [];
  const recorded = async (sessions) => {
    asked.push([...sessions]);
    return { requests: 3, others: {}, tiers: {}, elsewhere: 0 };
  };
  const checks = new FingerprintChecks({ magpie: stubMagpie(() => "right"), detectors: [detector()], recorded });
  await checks.start(on({ rounds: 1 }));
  const [c] = (await ended(checks)).checks;
  await checks.more(c.id);
  assert.equal((await ended(checks)).checks[0].recorded.requests, 6);
  assert.equal(new Set(asked.flat()).size, 2);
});

test("an alert of many changes names the first and counts the rest", () => {
  const checks = Array.from({ length: 30 }, (_, i) => ({
    model: `m${i}`,
    account: "a/1",
    reading: { verdict: "differs", candidates: [{ name: "x" }] },
  }));
  const lines = alertOf(checks).text.split("\n");
  assert.deepEqual([lines.length, lines.at(-1)], [13, "另有 18 项"]);
});

/** How often relay/k was asked, and its checks, when each of its requests fails with `e`; claude/1 answers. */
async function refused(e, how = {}) {
  const reply = ({ account }) => (account === "relay/k" ? Promise.reject(e) : "right");
  const { magpie, answer } = await checked(
    reply,
    { accounts: ["relay/k", "claude/1"], efforts: ["", "low", "high"], rounds: 5, parallel: 1, ...how },
    { usable: () => true },
  );
  const own = answer.checks.filter((c) => c.account === "relay/k");
  assert.ok(answer.checks.every((c) => own.includes(c) || c.reading.verdict === "match"));
  return { asked: magpie.asked.filter((x) => x.account === "relay/k").length, own };
}

test("an account that is signed out is not asked again, in none of its checks, and says so", async () => {
  const { asked, own } = await refused(new ApiError(401, "Codex is signed out (token refresh failed)"));
  assert.equal(asked, 3);
  assert.deepEqual(
    own.map((c) => [c.state, c.error]),
    Array(3).fill(["failed", "登录已失效，请重新登录"]),
  );
});

test("a question the upstream flags is not sent again, and after three of them the account is left alone", async () => {
  const { asked, own } = await refused(new ApiError(502, "Invalid prompt: your prompt was flagged as potentially …"));
  assert.equal(asked, 3);
  assert.match(own[2].error, /多次拒绝/);
});

test("an account that only fails is given up after a few requests, whatever the error", async () => {
  const { asked, own } = await refused(new ApiError(502, "bad gateway"));
  assert.ok(asked >= 6 && asked <= 8, `${asked}`);
  assert.equal(own[2].error, "bad gateway");
});

test("an account that lacks one model is still asked for the others", async () => {
  const magpie = stubMagpie(({ model }) =>
    model.endsWith("other") ? "right" : Promise.reject(new ApiError(404, "no such model")),
  );
  const checks = new FingerprintChecks({ magpie, detectors: [detector({ knownAs: async (m) => m })] });
  const targets = [MODEL, "other"].map((model) => ({ model, accounts: ["relay/k"] }));
  await checks.start({ detector: "stub", targets, efforts: ["", "low"], rounds: 3, parallel: 1 });
  const { checks: made } = await ended(checks);
  assert.deepEqual(
    made.map((c) => [c.model, c.reading?.verdict ?? c.error]),
    [
      [MODEL, "no such model"],
      [MODEL, "no such model"],
      ["other", "match"],
      ["other", "match"],
    ],
  );
  assert.equal(magpie.asked.filter((x) => !x.model.endsWith("other")).length, 3);
});

test("a run of more checks than are kept keeps them all, and the runs before it go", async () => {
  const ids = Array.from({ length: 210 }, (_, i) => `model-${i}`);
  const magpie = {
    ...stubMagpie(() => "right"),
    accountModels: async () => [{ ...ACCOUNTS[0], models: models(...ids) }],
  };
  const checks = new FingerprintChecks({ magpie, detectors: [detector({ knownAs: async (m) => m })] });
  const targets = ids.map((model) => ({ model, accounts: ["claude/1"] }));
  await checks.start({ detector: "stub", targets: targets.slice(0, 1) });
  const [before] = (await ended(checks)).checks;
  await checks.start({ detector: "stub", targets });
  const { checks: made } = await ended(checks);
  assert.equal(made.length, 210);
  assert.ok(made.every((c) => c.reading?.verdict === "match" && c.run !== before.run));
});

test("another model that the library can hardly tell from the one asked for makes a check doubtful, not unfit", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insights-close-"));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const file = path.join(dir, "dubias.bin");
  const index = {
    models: [
      {
        id: "gpt-6.3-astra",
        nearest_models: [
          { model: "gpt-6-astra", distance: 1.04 },
          { model: "gpt-5.5", distance: 1.18 },
        ],
      },
      { id: "gpt-6-astra", nearest_models: [] },
    ],
  };
  fs.writeFileSync(`${file}.close.json`, JSON.stringify(closeOf(index)));
  const told = (asked, name) =>
    new Dubias(file).verdict(asked, {
      candidates: [{ model: name, name, confidence: 0.9 }],
      distance: null,
      fit: 0,
      used: 3,
    });
  assert.equal(await told("gpt-6.3-astra", "gpt-6-astra"), "suspect");
  assert.equal(await told("gpt-6-astra", "gpt-6.3-astra"), "suspect", "listed under the other only");
  assert.equal(await told("gpt-6.3-astra", "gpt-5.5"), "differs");
});

test("a past run is deleted by itself or with all others, not the one under way, and comes back when undone", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insights-deleted-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let reply = () => "right";
  const options = { file: path.join(dir, "checks.json"), detectors: [detector()] };
  const checks = new FingerprintChecks({ ...options, magpie: stubMagpie((...x) => reply(...x)) });
  const runs = async (of = checks) => [...new Set((await of.answer()).checks.map((c) => c.run))];
  for (let i = 0; i < 3; i++) {
    await checks.start(on({ rounds: 1 }));
    await ended(checks);
  }
  const [third, second, first] = await runs();
  checks.delete(second);
  assert.deepEqual(await runs(), [third, first]);
  assert.deepEqual(await runs(new FingerprintChecks({ ...options, magpie: stubMagpie(reply) })), [third, first]);
  checks.restore();
  assert.deepEqual(await runs(), [third, second, first]);
  reply = silent;
  await checks.start(on({ rounds: 1 }));
  checks.delete();
  const [going, ...none] = await runs();
  assert.deepEqual([none.length, [third, second, first].includes(going)], [0, false]);
  await checks.close();
  checks.restore();
  assert.deepEqual(await runs(), [going, third, second, first]);
});
