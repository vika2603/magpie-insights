// Model checks: which accounts are asked and how, what is kept, and what the detectors make of the answers. No test
// reaches a model or downloads a library.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { FingerprintChecks } from "../src/server/fingerprint/checks.ts";
import { verdictOf } from "../src/server/fingerprint/dubias.ts";
import { divergence, OneWord } from "../src/server/fingerprint/oneWord.ts";
import { modelUses } from "../src/server/fingerprint/uses.ts";
import { Magpie } from "../src/server/magpie.ts";
import { spelled } from "../src/shared/fingerprint.ts";
import { DAY, HOUR, ledgerOf, req } from "./fixtures.mjs";

const ACCOUNTS = [
  {
    pin: "claude/1",
    provider: "claude",
    account: "claude/a",
    name: "a",
    asks: "claude",
    on: true,
    served: true,
    models: ["claude-opus-5-5"],
  },
  {
    pin: "relay/k",
    provider: "relay",
    account: "relay/k",
    name: "k",
    asks: "relay",
    on: true,
    served: true,
    models: ["claude/claude-opus-5.5", "x/other"],
  },
];

/** A detector of three questions that takes any answer but "wrong" for the model's. */
const detector = (more = {}) => ({
  id: "stub",
  name: "Stub",
  url: "",
  needsReference: false,
  requests: 3,
  library: async () => ({ builtAt: "2026-12-01T00:00:00Z", models: [] }),
  download: async () => {},
  knownAs: async (model) => (model === "claude-opus-5.5" ? model : null),
  questions: () => ["1", "2", "3"].map((id) => ({ id, prompt: `Question ${id}`, maxTokens: 10 })),
  read: async (_model, answers) => ({
    verdict: answers.some((a) => a.text === "wrong") ? "differs" : "match",
    candidates: [],
    distance: null,
    used: answers.length,
  }),
  ...more,
});

function stubMagpie(reply) {
  const asked = [];
  return {
    asked,
    accountModels: async () => ACCOUNTS,
    chatStream: async (options) => {
      asked.push(options);
      return { text: await reply(options), usage: { prompt_tokens: 1, completion_tokens: 2 } };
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
  const magpie = stubMagpie(({ account }) => (account === "relay/k" ? "wrong" : "right"));
  const checks = new FingerprintChecks({ magpie, detectors: [detector()] });
  await checks.start({ detector: "stub", model: "claude-opus-5.5", accounts: ["claude/1", "relay/k"] });
  const answer = await ended(checks);
  assert.deepEqual(
    answer.checks.map((c) => [c.account, c.asked, c.reading.verdict, c.ended, c.tokens]),
    [
      ["claude/1", "claude/claude-opus-5-5", "match", 3, 9],
      ["relay/k", "relay/claude/claude-opus-5.5", "differs", 3, 9],
    ],
  );
  assert.ok(magpie.asked.every((x) => x.model.startsWith(`${x.account.split("/")[0]}/`)));
  assert.deepEqual(
    answer.models.filter((m) => m.detectors.length).map((m) => m.model),
    ["claude-opus-5.5"],
  );
});

test("an account whose every request fails shows why, and the others still end", async () => {
  const magpie = stubMagpie(({ account }) => {
    if (account === "relay/k") throw new Error("switched off");
    return "right";
  });
  const checks = new FingerprintChecks({ magpie, detectors: [detector()] });
  await checks.start({ detector: "stub", model: "claude-opus-5.5", accounts: ["relay/k", "claude/1"] });
  const [off, on] = (await ended(checks)).checks;
  assert.equal(off.state, "failed");
  assert.match(off.error, /switched off/);
  assert.equal(on.reading.verdict, "match");
});

test("a check runs alone, can be stopped, and is stopped rather than running after a restart", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insights-checks-"));
  try {
    const file = path.join(dir, "checks.json");
    const magpie = stubMagpie(
      ({ signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))),
    );
    const checks = new FingerprintChecks({ file, magpie, detectors: [detector()] });
    const what = { detector: "stub", model: "claude-opus-5.5", accounts: ["claude/1"] };
    await checks.start(what);
    await assert.rejects(checks.start(what), { status: 409 });
    const restarted = await new FingerprintChecks({ file, magpie, detectors: [detector()] }).answer();
    assert.deepEqual([restarted.running, restarted.checks[0].state], [false, "stopped"]);
    checks.stop();
    const [check] = (await ended(checks)).checks;
    assert.deepEqual([check.state, check.error], ["stopped", undefined]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("while a check runs it tells the end of what the model has said, and no more once it ended", async () => {
  const held = [];
  const magpie = {
    accountModels: async () => ACCOUNTS,
    chatStream: ({ onDelta, messages }) =>
      new Promise((resolve) => {
        const n = messages[0].content.slice(-1);
        onDelta(`${n}00, `);
        held.push(() => {
          onDelta(`${n}01`);
          resolve({ text: "right", usage: null });
        });
      }),
  };
  const checks = new FingerprintChecks({ magpie, detectors: [detector()] });
  await checks.start({ detector: "stub", model: "claude-opus-5.5", accounts: ["claude/1"] });
  const heard = async () => (await checks.answer()).checks[0].heard;
  while (held.length < 3) await new Promise((r) => setTimeout(r, 1));
  // One answer is followed at a time, though three come at once.
  assert.equal(await heard(), "100,");
  held[0]();
  assert.equal(await heard(), "100, 101");
  held[1]();
  held[2]();
  const [check] = (await ended(checks)).checks;
  assert.deepEqual([check.state, "heard" in check], ["done", false]);
});

test("the first check downloads the library it needs, and later ones do not", async () => {
  let builtAt = null;
  let downloads = 0;
  const lacking = detector({
    library: async () => builtAt && { builtAt, models: [] },
    download: async () => {
      downloads += 1;
      builtAt = "2026-12-01T00:00:00Z";
    },
    knownAs: async (model) => (builtAt ? model : null),
  });
  const checks = new FingerprintChecks({ magpie: stubMagpie(() => "right"), detectors: [lacking] });
  assert.equal((await checks.answer()).detectors[0].libraryAt, null);
  for (let i = 0; i < 2; i++) {
    await checks.start({ detector: "stub", model: "claude-opus-5.5", accounts: ["claude/1"] });
    await ended(checks);
  }
  const answer = await checks.answer();
  assert.deepEqual([downloads, answer.checks.length, answer.checks[0].libraryAt], [1, 2, builtAt]);
});

test("models are listed by their use in the last 30 days, whatever each account calls them, after them those magpie serves no account of", async () => {
  const now = Date.now();
  const rows = [
    ...Array.from({ length: 3 }, (_, k) => req(now - HOUR + k, { model: "other" })),
    req(now - HOUR, { model: "claude-opus-5-5" }),
    req(now - 40 * DAY, { model: "claude-opus-5-5" }),
  ];
  const ledger = ledgerOf(rows);
  const checks = new FingerprintChecks({
    magpie: stubMagpie(() => ""),
    detectors: [detector()],
    uses: () => modelUses(ledger),
  });
  assert.deepEqual(
    (await checks.answer()).models.map((m) => [m.model, m.uses]),
    [
      ["other", 3],
      ["claude-opus-5.5", 1],
    ],
  );
  const away = {
    ...stubMagpie(() => ""),
    accountModels: async () => [{ ...ACCOUNTS[0] }, { ...ACCOUNTS[1], served: false }],
  };
  const kept = new FingerprintChecks({ magpie: away, detectors: [detector()], uses: () => modelUses(ledger) });
  assert.deepEqual(
    (await kept.answer()).models.map((m) => m.model),
    ["claude-opus-5.5", "other"],
  );
});

test("a trusted account's answers are asked for once and compared with again", async () => {
  const magpie = stubMagpie(() => "right");
  const seen = [];
  const compares = detector({
    needsReference: true,
    read: async (_model, answers, reference) => {
      seen.push(reference.length);
      return { verdict: "match", candidates: [], distance: 0, used: answers.length };
    },
  });
  const checks = new FingerprintChecks({ magpie, detectors: [compares] });
  const what = { detector: "stub", model: "claude-opus-5.5", accounts: ["relay/k"] };
  await assert.rejects(checks.start(what), { status: 400 });
  for (let i = 0; i < 2; i++) {
    await checks.start({ ...what, reference: "claude/1" });
    await ended(checks);
  }
  assert.deepEqual(seen, [3, 3]);
  assert.equal(magpie.asked.filter((x) => x.account === "claude/1").length, 3);
  const [again, first] = (await checks.answer()).checks;
  assert.deepEqual([first.requests, again.requests], [6, 3]);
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

test("an account is served when magpie's list of models has any of its provider's", async (t) => {
  const answers = {
    "/v1/magpie/accounts?models=1": [
      { provider: "relay", kind: "key", id: "k", pin: "relay/k", on: true, models: ["claude/claude-opus-5-5"] },
      {
        provider: "claude",
        kind: "account",
        id: "1",
        pin: "claude/1",
        user: "a",
        on: true,
        models: ["claude-opus-5-5"],
      },
    ],
    "/v1/models": [{ id: "relay/claude/claude-opus-5-5" }],
  };
  const server = http.createServer((rq, res) => {
    const data = answers[rq.url];
    res.writeHead(data ? 200 : 404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ data }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const accounts = await new Magpie({ url: `http://127.0.0.1:${server.address().port}` }).accountModels();
  assert.deepEqual(
    accounts.map((a) => [a.pin, a.on, a.served]),
    [
      ["relay/k", true, true],
      ["claude/1", true, false],
    ],
  );
});
