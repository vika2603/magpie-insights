import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { artPrompt } from "../src/server/ai/cardArt.ts";
import { cardFacts, cardWords, parseWords } from "../src/server/ai/cardWords.ts";
import { Ledger } from "../src/server/ledger.ts";
import { Magpie } from "../src/server/magpie.ts";
import { reportCard } from "../src/server/reportCard.ts";
import * as serverText from "../src/shared/i18n.ts";

// Days and hours are read by the local clock.
process.env.TZ = "UTC";
const NOW = Date.parse("2026-12-10T12:00:00Z");
const DAY = 86_400_000;

const out = await esbuild.build({
  stdin: {
    contents: `
      export { cardText, headText } from "./src/ui/reportCardText.ts";
      export { tuneOf } from "./src/ui/cardMusic.ts";
      export { hueSkin, SKINS } from "./src/ui/cardSkins.ts";
      export { achievementsOf, titleOf } from "./src/ui/achievements.ts";
      export { pagesOf, wordsOf } from "./src/ui/cardWords.ts";
      export { fmtLarge } from "./src/ui/format.ts";
      export { setLangSource, t } from "./src/shared/i18n.ts";`,
    resolveDir: fileURLToPath(new URL("..", import.meta.url)),
    loader: "ts",
  },
  bundle: true,
  format: "esm",
  write: false,
  logLevel: "silent",
});
const {
  achievementsOf,
  cardText,
  fmtLarge,
  headText,
  hueSkin,
  pagesOf,
  setLangSource,
  SKINS,
  t,
  titleOf,
  tuneOf,
  wordsOf,
} = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString("base64")}`);
setLangSource(() => "en");
serverText.setLangSource(() => "en");

let routeId = 0;
/** A request on day `day` before today's, at `hour` UTC. */
const row = (day, hour, o = {}) => ({
  route_id: ++routeId,
  t: new Date(Date.parse("2026-12-10T00:00:00Z") - day * DAY + hour * 3_600_000 + (routeId % 600) * 1000).toISOString(),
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
const many = (n, day, hour, o) => Array.from({ length: n }, () => row(day, hour, o));

const EVERY = { start: Number.NEGATIVE_INFINITY, end: Number.POSITIVE_INFINITY };
const cardOf = async (
  rows,
  { lost = 0, period = "all", win = EVERY, filters = {}, folders = {}, titles = {} } = {},
) => {
  const ledger = new Ledger({ now: () => NOW, page: async () => ({ rows: [] }) });
  ledger.merge(rows);
  ledger.ready = true;
  ledger.noteFolders(Object.entries(folders).map(([session, folder]) => ({ session, folder })));
  return reportCard(ledger, period, win, filters, {
    cacheLost: lost,
    home: "Users/someone",
    titlesOf: async () => new Map(Object.entries(titles)),
  });
};
const earnedIn = (card, money = true) =>
  achievementsOf(card, money)
    .filter((a) => a.earned)
    .map((a) => a.id);

test("report card: totals, the longest run of days, the costliest session with its subagents, and limits by episode", async () => {
  const limited = { status: 429, err: "rate limit reached", cost: 0, in: 0, out: 0, cache_read: 0, session: "" };
  const card = await cardOf(
    [
      row(9, 10),
      // Four days in a row, the second the costliest.
      row(5, 10),
      row(4, 10, { session: "big", cost: 20, subagent: "a" }),
      row(4, 10, { session: "big", cost: 20, subagent: "b" }),
      row(4, 11, { session: "big", cost: 2 }),
      row(3, 10, { model: "group/haiku" }),
      row(3, 10, { model: "other/haiku", cost: 0 }),
      // Two failures within half an hour are one time at the limit; one hours later is another.
      row(2, 12, limited),
      row(2, 12, limited),
      row(2, 18, limited),
    ],
    { lost: 7 },
  );
  assert.deepEqual([card.activeDays, card.streak, card.sessions, card.subagents], [5, 4, 2, 2]);
  assert.equal(card.cost, 45);
  assert.deepEqual(card.costliest, { cost: 42, calls: 3, subagents: 2, agent: "Claude Code" });
  assert.deepEqual([card.busiest.cost, card.busiest.calls], [42, 3]);
  assert.equal(card.limits, 2);
  assert.equal(card.cacheLost, 7);
  assert.equal(card.output, 350);
  // A model asked for through two groups is one.
  assert.equal(card.modelCount, 2);
  assert.deepEqual(
    card.models.map((m) => [m.name, Math.round(m.share * 45)]),
    [
      ["opus", 44],
      ["haiku", 1],
    ],
  );
  assert.equal(
    card.hours.reduce((sum, n) => sum + n, 0),
    card.calls,
  );
  assert.equal(
    card.days.reduce((sum, d) => sum + d.calls, 0),
    card.calls,
  );
  assert.equal(card.hours[card.peakHour], Math.max(...card.hours));
});

test("report card: projects and sessions by their requests, copies and worktrees of a project as one, home folders without their names, and nothing of them told to a model", async () => {
  const worked = { copy: "other/hidden-client", tree: "hidden-client/fix-1", main: "code/hidden-client" };
  const folders = { ...worked, tool: "code/tool", code: "someone/code", home: "Users/someone", away: "home/visitor" };
  const card = await cardOf(
    [
      ...many(5, 9, 12, { session: "main" }),
      ...many(4, 7, 12, { session: "tree", cost: 2 }),
      ...many(2, 6, 12, { session: "copy" }),
      ...many(3, 5, 2, { session: "tool", agent: "codex", agentName: "Codex" }),
      // A folder that holds projects busier than itself, and a home folder, take none of them in.
      ...many(2, 5, 12, { session: "code" }),
      row(5, 12, { session: "home" }),
      row(5, 12, { session: "away" }),
      row(3, 12, { session: "" }),
    ],
    { folders, titles: { main: "Hidden title" } },
  );
  assert.deepEqual(
    card.projects.map((p) => [p.name, p.calls, p.cost, p.days, p.first]),
    [
      ["hidden-client", 11, 15, 3, "2026-12-01"],
      ["tool", 3, 3, 1, "2026-12-05"],
      ["code", 2, 2, 1, "2026-12-05"],
      ["~", 2, 2, 1, "2026-12-05"],
    ],
  );
  assert.equal(card.nightProject, "tool");
  assert.deepEqual(
    card.repeats.map((s) => [s.name, s.calls]),
    [
      ["Hidden title", 5],
      ["", 4],
      ["", 3],
      ["", 2],
    ],
  );
  assert.deepEqual([card.agentCount, card.agents[0].name], [2, "Claude Code"]);
  const pages = pagesOf(card);
  assert.ok(pages.includes("project") && pages.includes("partner"));
  assert.ok(!pages.includes("repeat"), "five requests are no session on repeat");
  assert.doesNotMatch(cardFacts(card, true), /hidden/i);
  const lines = [0, 1, 2].map((turn) => wordsOf(card, { money: true, picked: "", turn }).lines.project);
  assert.doesNotMatch(lines.join(), /hidden/i);
});

test("report card: the latest night is the one that went on the longest after midnight, and 5 a.m. is morning", async () => {
  const card = await cardOf([row(5, 1), row(4, 4), row(4, 2), row(3, 5), row(2, 23)]);
  assert.equal(card.nights, 2);
  assert.equal(card.latest.day, "2026-12-06");
  assert.match(card.latest.time, /^04:/);
  assert.equal((await cardOf([row(3, 5), row(2, 23)])).latest, null);
});

test("report card: a card of some days holds those days only", async () => {
  const rows = [row(20, 10, { cost: 500 }), row(3, 10), row(1, 10)];
  const card = await cardOf(rows, { period: "7d", win: { start: NOW - 7 * DAY, end: NOW } });
  assert.deepEqual([card.period, card.calls, card.cost, card.from], ["7d", 2, 2, "2026-12-07"]);
});

test("report card: one key's card holds its requests only, and is not called the reader's own", async () => {
  const rows = [
    row(2, 10, { callerKeyId: "k1" }),
    row(1, 10, { callerKeyId: "k1" }),
    row(1, 11, { callerKeyId: "k2", cost: 50 }),
  ];
  const card = await cardOf(rows, { filters: { callerKey: "k1" } });
  assert.deepEqual([card.calls, card.cost], [2, 2]);
  const title = (owner) => headText(card, owner).title;
  assert.deepEqual(
    [title(null), title(""), title("Ann")],
    ["My 2026 with AI agents", "2026 with AI agents", "Ann's 2026 with AI agents"],
  );
});

test("report card: it names no account, provider, key or session, and without costs neither an amount nor a sign of one", async () => {
  const rich = [row(2, 10, { cost: 9000 }), row(1, 10, { cost: 12 })];
  const card = await cardOf(rich, { lost: 5 });
  const secrets = /secret|someone|relay/i;
  assert.doesNotMatch(JSON.stringify(card), secrets);
  assert.doesNotMatch(cardFacts(card, true), secrets);
  const shown = (money) =>
    JSON.stringify([
      cardText(card, money),
      achievementsOf(card, money),
      wordsOf(card, { money, picked: "whale", turn: 0 }),
      cardFacts(card, money),
    ]);
  assert.match(shown(true), /\$9,012/);
  assert.doesNotMatch(shown(false), /\$|spender/i);
});

test("report card: records without a price or without requests still make a card, with the pictures they have figures for", async () => {
  const free = await cardOf([row(1, 10, { cost: 0, priced: false }), row(1, 11, { cost: 0, priced: false })]);
  assert.equal(free.models[0].share, 1);
  const text = cardText(free, true);
  assert.equal(text.main.label, "Tokens");
  const words = wordsOf(free, { money: true, picked: "", turn: 1 });
  assert.doesNotMatch(JSON.stringify([text, words, achievementsOf(free, true)]), /\$0|NaN|undefined|Infinity/);
  assert.deepEqual(pagesOf(free), ["cover", "models", "day", "calendar", "words", "card", "wall"]);
  const none = await cardOf([]);
  assert.deepEqual([none.calls, none.from, none.latest, none.costliest, none.busiest], [0, "", null, null, null]);
});

test("achievements: a habit takes some requests and days to show, and a goal grows with the time", async () => {
  assert.equal(earnedIn(await cardOf(many(3, 1, 2))).includes("night"), false, "three requests are no habit");
  const nights = [1, 3, 5].flatMap((d) => many(20, d, 2));
  assert.equal(earnedIn(await cardOf(nights)).includes("night"), true);
  assert.equal(earnedIn(await cardOf(nights.slice(0, 40))).includes("night"), false, "two days are no habit");

  const team = Array.from({ length: 40 }, (_, i) => row(1, 12, { subagent: `s${i}` }));
  const week = await cardOf(team, { period: "7d", win: { start: NOW - 7 * DAY, end: NOW } });
  assert.equal(earnedIn(week).includes("foreman"), true);
  assert.equal(earnedIn(await cardOf(team)).includes("foreman"), false);
});

test("achievements: a title that was not earned cannot be picked", async () => {
  const card = await cardOf([1, 3, 5].flatMap((d) => many(20, d, 2)));
  assert.equal(titleOf(card, true, "cache").name, "Night owl");
  assert.equal(titleOf(card, true, "foreman").name, "Night owl");
  assert.equal(titleOf(await cardOf([row(1, 12)]), true, "night").name, "Slow and steady");
});

const PAGES = ["night", "day"];
const FACTS =
  "Requests: 228,961; tokens: 38.8B; from midnight to 5 a.m.: 17%\nLatest night: 2026-12-05, requests until 04:37";
const reply = (o) => JSON.stringify({ name: "Night Shift Boss", why: "Fine work", badge: "owl", ...o });
const parse = (o) => parseWords(reply(o), FACTS, PAGES, "en");

test("the AI's words: figures it was told pass, and any other figure, unit or amount is refused", () => {
  for (const why of [
    "228,961 requests, no regrets",
    "38.8B tokens gone",
    "17% of it by moonlight",
    "Until 4:37, one job",
  ])
    assert.equal(parse({ why })?.why, why);
  for (const why of [
    "229,000 requests, no regrets",
    "38.8M tokens gone",
    "Ahead of 99% of users",
    "Thirty-eight billion tokens",
    "$38 well spent",
    "17 requests by moonlight",
  ])
    assert.equal(parse({ why }), null, why);
});

test("the AI's words: a picture's line that does not fit is left out, a title that does not fit refuses all", () => {
  const got = parse({ lines: { night: "Still going at 04:37", day: "512 requests before lunch", wall: "x" } });
  assert.deepEqual(got.lines, { night: "Still going at 04:37" });
  assert.equal(parse({ name: "A title that goes on for far too long" }), null);
  assert.equal(parse({ badge: "<b>" }).badge, "trophy");
  assert.equal(parseWords("no JSON here", FACTS, PAGES, "en"), null);
});

test("the AI's words: in Chinese a figure keeps its unit", () => {
  serverText.setLangSource(() => "zh");
  const large = serverText.t("{n} hundred million", { n: "388" });
  const small = serverText.t("{n} ten thousand", { n: "388" });
  const read = (why) => parseWords(reply({ name: "X", why }), `tokens: ${large}`, [], "zh");
  assert.ok(read(`${large} token`));
  assert.equal(read(`${small} token`), null);
  // "Three ten-thousands" and "nine tenths" are numbers; the unit in a figure of speech is none.
  const unit = serverText.t("{n} ten thousand", { n: "" }).trim();
  assert.equal(read(`\u4e09${unit} token`), null);
  assert.equal(read("\u4e5d\u6210 token"), null);
  assert.ok(read(`${unit}\u5251\u5f52\u5b97`));
  serverText.setLangSource(() => "en");
});

test("the AI's words: a refused reply is asked for once more, then given up", async () => {
  const card = await cardOf([row(2, 3), row(1, 10)]);
  const magpie = (...replies) => ({
    asked: [],
    modelInfo: async () => [],
    async chatStream(o) {
      this.asked.push(o);
      return { text: replies[this.asked.length - 1], toolCalls: [], usage: null };
    },
  });
  const options = { style: "roast", money: false, avoid: ["Old Title"] };
  const second = magpie(reply({ why: "Beats 99% of users" }), reply({}));
  const words = await cardWords(second, "m", card, options);
  assert.deepEqual(
    [words.name, words.style, words.money, second.asked.length],
    ["Night Shift Boss", "roast", false, 2],
  );
  assert.match(second.asked[0].messages[1].content, /Old Title/);
  assert.doesNotMatch(second.asked[0].messages[1].content, /\$/);
  const never = magpie("", "", "");
  await assert.rejects(cardWords(never, "m", card, options), /nothing that fits/);
  assert.equal(never.asked.length, 2);
});

test("the pictures' words: the AI's where it gave them, this page's own for the rest, and none told the costs once those are off", async () => {
  const card = await cardOf([row(2, 3), row(1, 10)]);
  const ai = {
    name: "Moon Boss",
    badge: "moon",
    why: "Fine work",
    lines: { night: "Moonlight" },
    style: "roast",
    period: "all",
    money: true,
  };
  const words = wordsOf(card, { money: true, picked: "", turn: 0, ai });
  assert.deepEqual([words.name, words.lines.night, words.byAi], ["Moon Boss", "Moonlight", ["card", "night"]]);
  assert.notEqual(words.lines.day, "");
  assert.deepEqual(wordsOf(card, { money: false, picked: "", turn: 0, ai }).byAi, []);
  assert.deepEqual(wordsOf({ ...card, period: "7d" }, { money: true, picked: "", turn: 0, ai }).byAi, []);
  const own = [0, 1, 2].map((turn) => wordsOf(card, { money: true, picked: "", turn }).lines.night);
  assert.equal(new Set(own).size, 3, "asking for other lines gives others");
});

test("the ground the AI paints: it is told the scene, the reader's own when they gave one, and nothing of the records", () => {
  assert.match(artPrompt("ink", ""), /ink wash landscape/);
  const own = artPrompt("ink", `  a lighthouse\n in fog ${"x".repeat(400)}`);
  assert.match(own, /The scene: a lighthouse in fog x+\./);
  assert.doesNotMatch(own, /ink wash|x{200}/);
});

test("magpie's drawing models: only those its listing marks as such, and a reply without a picture is an error", async () => {
  const listed = { data: [{ id: "a/chat" }, { id: "b/draw", kind: "image" }] };
  let answer = { model: "b/draw", data: [{ b64_json: "QUJD", mime_type: "image/webp" }] };
  let status = 200;
  const asked = [];
  const magpie = new Magpie({
    get: async (url) => {
      asked.push(url);
      return { status: 200, text: JSON.stringify(listed) };
    },
    post: async (url, _headers, body) => {
      asked.push(url, JSON.parse(body).prompt);
      return { status, text: JSON.stringify(answer) };
    },
  });
  assert.deepEqual(await magpie.drawers(), ["b/draw"]);
  assert.match(asked[0], /\/v1\/models\?kind=image$/);
  assert.deepEqual(await magpie.draw("a hill", "s"), { image: "data:image/webp;base64,QUJD", model: "b/draw" });
  assert.equal(asked.at(-1), "a hill");
  for (const data of [[], [{ b64_json: "" }], [{ b64_json: "QUJD", mime_type: "image/svg+xml" }]]) {
    answer = { data };
    await assert.rejects(magpie.draw("a hill", "s"), /no picture/);
  }
  status = 400;
  answer = { error: { message: "no model to draw with" } };
  await assert.rejects(magpie.draw("a hill", "s"), /no model to draw with/);
});

test("the music: a busy hour is a high and loud note, an idle one a rest", () => {
  const hours = new Array(24).fill(0);
  Object.assign(hours, { 9: 50, 14: 100, 20: 5 });
  const tune = tuneOf(hours);
  assert.equal(tune.length, 24);
  assert.deepEqual([tune[0], tune[20]], [null, null]);
  assert.ok(tune[14].pitch > tune[9].pitch && tune[14].loud > tune[9].loud && tune[14].loud <= 1);
  assert.deepEqual(new Set(tuneOf(new Array(24).fill(0))), new Set([null]));
});

test("the grounds of the pictures: white words can be read on any hue", () => {
  const linear = (v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4);
  const contrast = (color) => {
    const [r, g, b] = color.match(/\d+/g).map((v) => linear(Number(v)));
    return 1.05 / (0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05);
  };
  for (let hue = 0; hue < 360; hue += 5) {
    const { from, to } = hueSkin(hue);
    assert.ok(contrast(from) >= 4.5, `hue ${hue}: ${contrast(from)}`);
    assert.ok(contrast(to) >= 4.5, `hue ${hue}, below`);
  }
  assert.equal(new Set(SKINS.map((s) => s.id)).size, SKINS.length);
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
