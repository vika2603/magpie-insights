// The sessions list of the requests view: the sessions magpie lists and those of the ledger as one, joined by id, their
// order, filters and search, and how often magpie is asked for them.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { AiStore } from "../src/server/ai/index.ts";
import { build } from "../src/server/build.ts";
import { ConfigStore } from "../src/server/config.ts";
import { withLang } from "../src/server/lang.ts";
import { createOps } from "../src/server/ops.ts";
import { createMagpieSessions, passageOf } from "../src/server/sessions/magpie.ts";
import { CARD_CHAT, REVIEW_CHAT, SESSION_COLUMNS } from "../src/shared/constants.ts";
import { chatSession } from "../src/shared/session.ts";
import { nextSort, sortingOf } from "../src/shared/sorting.ts";
import { atNoon, DAY, HOUR, ledgerOf, req, stubMagpie } from "./fixtures.mjs";
import { writeFakeMagpie } from "./session-fixture.ts";

const KEY = `sk-${"m4sk".repeat(6)}`;
const said = (text) => [{ role: "user", kind: "text", text }];

function setup(t, rows, sessions, { denied, remote = false, aiStore = new AiStore(20) } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insights-list-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { bin, calls } = writeFakeMagpie(dir, sessions, denied);
  const configStore = new ConfigStore({ file: path.join(dir, "config.json"), defaults: {} });
  const ledger = ledgerOf(rows);
  const ops = createOps({
    magpie: stubMagpie({ remote }),
    ledger,
    source: "",
    aiModel: "",
    magpieBin: "",
    aiStore,
    configStore,
    onUrlChanged: null,
    sessions: { bin, recordings: "", settingsFile: "" },
  });
  const view = async (q) =>
    (
      await ops.table.view({
        q: new URLSearchParams(/\bbrief=/.test(q) ? `view=requests&${q}` : `view=requests&brief=1&${q}`),
      })
    ).body.data;
  return { ops, calls, configStore, ledger, view };
}

/** Three sessions of today and before: one only in the ledger, one in both, one that never went through the gateway. */
function three(t, more) {
  atNoon(t);
  const now = Date.now();
  const rows = [
    req(now - 3 * HOUR, { agent: "claude", session: "gone", model: "m1", cost: 2, callerKeyName: "Desk" }),
    req(now - 2 * HOUR, { agent: "claude", session: "both", model: "m1", cost: 1 }),
    req(now - 3 * DAY, { agent: "claude", session: "both", model: "m1", cost: 4 }),
    req(now - 5 * DAY, { agent: "claude", session: "old", model: "m2", cost: 9 }),
  ];
  const sessions = {
    "claude:both": {
      title: "Paint the harbour",
      cwd: "/home/ada/work/boats",
      start: now - 3 * DAY,
      last: now - 2 * HOUR,
      parts: said("Where is the lighthouse drawn?"),
    },
    "codex:never": {
      title: `Sort the shells ${KEY}`,
      cwd: "/home/ada/beach",
      start: now - 90 * 60000,
      last: now - HOUR,
      models: [
        { model: "m-small", cost: 0.25 },
        { model: "m-big", cost: 0.5 },
      ],
      input: 700,
      output: 300,
      parts: said(`The lighthouse key is ${KEY} for now`),
    },
    "claude:older": { title: "Count gulls", cwd: "/home/ada/beach", last: now - 9 * DAY, parts: said("One gull") },
  };
  return { now, ...setup(t, rows, sessions, more) };
}

test("sessions list: magpie's sessions and the ledger's are one list by recent activity, going on past the range", async (t) => {
  const { view } = three(t);
  const d = await view("period=today");
  assert.deepEqual([d.mode, d.sort, d.why, d.asks], ["sessions", "recent", undefined, true]);
  assert.deepEqual(
    d.sessions.map((s) => [s.id, Boolean(s.earlier), Boolean(s.estimated)]),
    [
      ["never", false, true],
      ["both", false, false],
      ["gone", false, false],
      ["old", true, false],
      ["older", true, true],
    ],
  );
  assert.deepEqual([d.sessionTotal, d.shownTotal, d.sessionCount], [2, 5, 2]);
  assert.equal(d.kpi.cost, 3, "the key figures are the ledger's, of the range");
  const [never, both, gone] = d.sessions;
  assert.deepEqual([both.title, both.folder, both.cost, both.calls], ["Paint the harbour", "work/boats", 1, 1]);
  assert.equal(gone.title, "");
  assert.equal(never.title, "Sort the shells sk-***");
  assert.deepEqual(
    [never.agent, never.topModel, never.modelsCount, never.tokens, never.cost, never.folder],
    ["codex", "m-big", 2, 1000, 0.75, "ada/beach"],
  );
  assert.deepEqual([never.calls, never.maxContext, never.hitRate, never.errors], [null, null, null, null]);
  assert.match(never.day, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(never.last.startsWith(never.day) && d.sessions[3].day < never.day);

  // Another order ranks the range's sessions, what magpie estimates among them, and unknown figures come last.
  assert.deepEqual(
    (await view("period=today&sort=cost")).sessions.map((s) => s.id),
    ["gone", "both", "never"],
  );
  assert.deepEqual(
    (await view("period=today&sort=calls")).sessions.map((s) => s.id),
    ["gone", "both", "never"],
  );
  assert.equal((await view("period=today&sort=cost")).sessionTotal, 2, "the same are counted in any order");
  assert.equal((await view("period=yesterday")).asks, false, "no session of that day has questions to read");
  // A range that ended goes on into what was before it, not after.
  assert.deepEqual(
    (await view(`period=yesterday`)).sessions.map((s) => [s.id, s.cost]),
    [
      ["both", 4],
      ["old", 9],
      ["older", 0],
    ],
  );
});

test("sessions list: each column sorts both ways, with the sessions that have nothing in it last", async (t) => {
  const { view } = three(t);
  const ids = async (sort) => (await view(`period=30d&sort=${sort}`)).sessions.map((s) => s.id);
  assert.deepEqual(await ids("cost"), ["old", "both", "gone", "never", "older"]);
  assert.deepEqual(await ids("cost:asc"), ["older", "never", "gone", "both", "old"]);
  // Those that never went through the gateway have no requests to count.
  assert.deepEqual(await ids("calls"), ["both", "old", "gone", "never", "older"]);
  assert.deepEqual(await ids("calls:asc"), ["old", "gone", "both", "never", "older"]);
  // "Count gulls", "Paint the harbour", "Sort the shells"; the ledger's own have no title.
  assert.deepEqual(await ids("title"), ["older", "both", "never", "old", "gone"]);
  assert.deepEqual(await ids("title:desc"), ["never", "both", "older", "old", "gone"]);
  // The latest first go on into those before the range; the oldest first start with the range.
  const oldest = await view("period=today&sort=recent:asc");
  assert.deepEqual(
    [oldest.sessions.map((s) => s.id), oldest.desc, oldest.sessionTotal],
    [["gone", "both", "never"], false, 2],
  );
  const unknown = await view("period=today&sort=nothing:asc");
  assert.deepEqual([unknown.sort, unknown.desc], ["recent", true]);
});

test("sessions list: sessions of a request or two are folded into a line, unless magpie lists them, words are searched or there are no others", async (t) => {
  atNoon(t);
  const now = Date.now();
  const of = (session, n, more, ago = HOUR) =>
    Array.from({ length: n }, (_, k) => req(now - ago - k * 1000, { agent: "codex", session, cost: 1, ...more }));
  const { view, ops } = setup(
    t,
    [
      ...of("long", 3),
      ...of("check", 1),
      ...of("pair", 2, { model: "m2" }),
      ...of("mine", 1),
      // Most of its requests were before the range.
      ...of("back", 1),
      ...of("back", 5, {}, 4 * DAY),
    ],
    { "codex:mine": { title: "Tie a knot", last: now - HOUR, parts: said("knot") } },
  );
  const ids = (d) => d.sessions.map((s) => s.id).sort();
  const d = await view("period=today&brief=");
  assert.deepEqual([ids(d), d.sessionTotal, d.brief], [["back", "long", "mine"], 3, { n: 2, cost: 3, shown: false }]);
  assert.equal(d.sessionCount, 5, "the figures are of them all");
  const all = await view("period=today");
  assert.deepEqual([ids(all), all.brief.shown], [["back", "check", "long", "mine", "pair"], true]);
  const only = await view("period=today&brief=&model=m2");
  assert.deepEqual([ids(only), only.sessionTotal, only.brief], [["pair"], 1, undefined]);
  assert.deepEqual(ids(await view("period=today&brief=&q=check")), ["check"]);
  const { body } = await ops.table.export({ q: new URLSearchParams("view=requests&period=today") });
  assert.equal(body.rows, 5, "a copy has them all");
});

test("a header asks for its column's first way, then the other, then the list's own order", () => {
  const click = (sort, by) => nextSort(sortingOf(sort, SESSION_COLUMNS), by);
  assert.deepEqual(
    ["", "cost", "cost:asc"].map((sort) => click(sort, "cost")),
    ["cost", "cost:asc", null],
  );
  assert.deepEqual(
    ["cost", "title", "title:desc"].map((sort) => click(sort, "title")),
    ["title", "title:desc", null],
  );
  assert.deepEqual(
    ["", "recent:asc"].map((sort) => click(sort, "recent")),
    ["recent:asc", null],
  );
});

test("sessions list: one whose calls were all refused, or whose requests left the ledger, is listed as magpie has it", async (t) => {
  const now = Date.now();
  const at = now - 30 * 60000;
  const { view, ledger } = setup(
    t,
    [
      req(at, { agent: "claude", session: "refused", rejected: true, status: 401, cost: 0 }),
      req(at, { agent: "claude", session: "left", route_id: 77 }),
    ],
    {
      "claude:refused": { title: "Moor the boat", last: at, parts: said("moor") },
      "claude:left": { title: "Weigh the anchor", last: at, parts: said("weigh") },
    },
  );
  const list = async () =>
    (await view("period=24h")).sessions
      .map((s) => [s.title, Boolean(s.estimated)])
      .sort((a, b) => (a[0] < b[0] ? -1 : 1));
  assert.deepEqual(await list(), [
    ["Moor the boat", true],
    ["Weigh the anchor", false],
  ]);
  ledger.drop(at - 1, at + 1);
  assert.deepEqual(await list(), [
    ["Moor the boat", true],
    ["Weigh the anchor", true],
  ]);
});

test("sessions list: filters on agent, model and folder take in every session, any other only the ledger's", async (t) => {
  const { view, ledger } = three(t);
  const ids = async (q) => (await view(`period=today&${q}`)).sessions.map((s) => s.id);
  assert.deepEqual(await ids("agent=codex"), ["never"]);
  assert.deepEqual(await ids("model=m-small"), ["never"]);
  assert.deepEqual(await ids("model=m2"), ["old"]);
  assert.deepEqual(await ids("folder=ada/beach"), ["never", "older"]);
  // The ledger does not know the folder of its own session until magpie lists it.
  assert.deepEqual(await ids("folder=work/boats"), ["both"]);
  assert.equal(ledger.folders.get("both"), "work/boats");
  assert.deepEqual(await ids("status=200"), ["both", "gone", "old"]);
  assert.deepEqual(await ids("agent=!codex&folder=ada/beach"), ["older"]);
});

test("sessions list: a search looks at titles, folders, ids and keys of every session, and at what was said", async (t) => {
  const { view, calls } = three(t);
  const found = async (q) => {
    const d = await view(`period=today&q=${encodeURIComponent(q)}`);
    return { ids: d.sessions.map((s) => s.id), d };
  };
  assert.deepEqual((await found("GULLS")).ids, ["older"], "a title, before the range");
  assert.deepEqual((await found("boats harbour")).ids, ["both"], "every word, wherever each is");
  assert.deepEqual((await found("desk")).ids, ["gone"], "a gateway key's name");
  const { ids, d } = await found("lighthouse");
  assert.deepEqual(ids, ["never", "both"]);
  assert.deepEqual(d.said, { searched: true, more: false });
  assert.deepEqual(
    d.sessions.map((s) => [s.passage.before, s.passage.match, s.passage.after]),
    [
      ["The ", "lighthouse", " key is sk-*** for now"],
      ["Where is the ", "lighthouse", " drawn?"],
    ],
  );
  assert.ok(d.sessions.every((s) => !s.earlier));
  assert.deepEqual([d.kpi.cost, d.sessionTotal, d.shownTotal], [1, 2, 2], "the figures are of the sessions found");
  assert.equal((await found("-rf")).d.sessions.length, 0, "words are never read as an option");
  const searches = calls().filter((c) => c[1] === "search");
  assert.deepEqual(searches.at(-1).slice(-2), ["--", "-rf"]);
  assert.equal((await found("gone")).d.said.searched, true);
});

test("sessions list: while magpie indexes what was said, a search gives what was found so far, and goes on when asked again", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insights-index-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sessions = { "claude:a": { parts: said("a gull") }, "claude:b": { parts: said("another gull") } };
  const { bin, calls } = writeFakeMagpie(dir, sessions, [], { indexed: [0, 0, 1] });
  const magpie = { remote: false };
  const local = createMagpieSessions({ bin, magpie, indexWaitMs: 20 });
  const search = async () => {
    const { value } = await local.search("gull");
    return [value.hits.size, value.indexing];
  };
  assert.deepEqual(await search(), [0, { done: 0, total: 2 }]);
  assert.deepEqual(await search(), [0, { done: 0, total: 2 }]);
  assert.deepEqual(await search(), [1, { done: 1, total: 2 }]);
  const view = () =>
    build(stubMagpie(), ledgerOf([]), "requests", new URLSearchParams("q=gull"), null, {
      sessions: { sessions: local, showText: () => true },
    });
  const done = await view();
  assert.deepEqual([done.data.said, done.partial], [{ searched: true, more: false }, undefined]);
  // A wait in which nothing was indexed was too short for a session; the one after is longer.
  const waits = calls()
    .filter((c) => c[1] === "search")
    .map((c) => c[c.indexOf("--wait") + 1]);
  assert.deepEqual(waits, ["20ms", "20ms", "40ms", "40ms"]);

  const again = writeFakeMagpie(path.join(dir, "2"), sessions, [], { indexed: [1] });
  const fresh = { sessions: createMagpieSessions({ bin: again.bin, magpie, indexWaitMs: 20 }), showText: () => true };
  const part = await build(stubMagpie(), ledgerOf([]), "requests", new URLSearchParams("q=gull"), null, {
    sessions: fresh,
  });
  assert.deepEqual(
    [part.partial, part.data.said.indexing],
    [true, { done: 1, total: 2 }],
    "the page asks for it again",
  );
});

test("sessions list: a passage is masked whole, so a key cut by the match does not show", () => {
  const cut = { before: `use ${KEY.slice(0, 9)}`, match: KEY.slice(9, 13), after: `${KEY.slice(13)} now` };
  assert.deepEqual(passageOf(cut), { before: "use sk-*** now", match: "", after: "" });
  const tail = passageOf({ before: `…${KEY.slice(6)} and the `, match: "boat", after: " sails" });
  assert.deepEqual(tail, { before: "… and the ", match: "boat", after: " sails" });
});

test("sessions list: magpie is asked once for some seconds, by the sessions and the log, and by no other view", async (t) => {
  const { view, ops, calls } = three(t);
  const other = (name) => ops.table.view({ q: new URLSearchParams(`view=${name}&period=today`) });
  for (const name of ["overview", "usage", "analysis", "accounts", "anomalies"]) await other(name);
  assert.equal(calls().length, 0);
  await Promise.all([view("period=today"), view("period=7d"), view("period=today&page=2")]);
  const log = await view("period=today&mode=records");
  assert.deepEqual(
    log.records.map((r) => [r.session, r.title]),
    [
      ["both", "Paint the harbour"],
      ["gone", ""],
    ],
  );
  assert.equal(calls().length, 1);
  t.mock.timers.tick(30_000);
  // The list there is comes at once, and the page asks again for the newer one.
  const body = async () => (await other("requests")).body;
  const first = await body();
  assert.deepEqual([first.partial, first.data.sessions.length > 0], [true, true]);
  while ((await body()).partial) await new Promise((r) => setTimeout(r, 10));
  assert.equal(calls().length, 2);
  await ops.table.sync({ q: new URLSearchParams() });
  await view("period=today");
  assert.equal(calls().length, 3, "a refresh asks anew");
});

test("sessions list: with content off there are no titles, passages or searches", async (t) => {
  const { view, configStore, calls } = three(t);
  configStore.save({ showConversation: false });
  const d = await view("period=today&q=lighthouse");
  assert.deepEqual([d.sessions.length, d.why, d.said.searched], [0, "off", false]);
  const all = await view("period=today");
  assert.deepEqual(all.sessions.map((s) => s.id).slice(0, 2), ["never", "both"]);
  assert.ok(all.sessions.every((s) => s.title === ""));
  assert.ok(!calls().some((c) => c[1] === "search"));
});

test("sessions list: a magpie elsewhere is not asked, and the ledger's sessions are listed alone", async (t) => {
  const far = three(t, { remote: true });
  const there = await far.view("period=today");
  assert.deepEqual(
    [there.why, there.asks, there.sessions.map((s) => s.id)],
    ["remote", false, ["both", "gone", "old"]],
  );
  assert.equal(far.calls().length, 0);
});

test("sessions list: its copy has every session, and the page's document the open one's first page", (t) =>
  withLang("en", async () => {
    const { ops } = three(t);
    const { body } = await ops.table.export({ q: new URLSearchParams("view=requests&period=today") });
    assert.equal(body.rows, 5);
    const lines = body.text.split("\n");
    assert.ok(lines[0].startsWith("Session,Title,Project folder,"));
    assert.match(lines[1], /^never,Sort the shells sk-\*\*\*,ada\/beach,,codex,m-big,,0\.75,/);
    assert.ok(lines[1].endsWith(",Cost estimated from the transcript"));

    const page = async (q) => (await ops.pageState(new URLSearchParams(q), "tok")).body;
    const open = await page("view=requests&brief=1&period=today&sid=both");
    assert.equal(open.session.parts[0].text, "Where is the lighthouse drawn?");
    assert.equal(open.data.sessions.length, 5, "the list is the same whatever session is open");
    assert.equal((await page("view=requests&period=today")).session, undefined);
    assert.equal((await page("view=requests&period=today&sid=nobody")).session, undefined);
    assert.equal((await page("view=usage&period=today&sid=both")).session, undefined);
  }));

test("sessions list: the plugin's own requests go by what they are for", async (t) => {
  atNoon(t);
  const own = [REVIEW_CHAT, CARD_CHAT].map(chatSession);
  const { view } = setup(
    t,
    own.map((session, k) => req(Date.now() - HOUR + k, { agent: "magpie-insights", session })),
    {},
  );
  const { sessions } = await withLang("en", () => view("period=today"));
  assert.deepEqual(sessions.map((x) => x.title).sort(), ["Automatic review", "Report card"]);
});

test("sessions list: a chat of the assistant is a session under its title, in the list, its records and its panel, unless conversations are hidden", async (t) => {
  atNoon(t);
  const aiStore = new AiStore(20);
  const chat = aiStore.create({ model: "m1" });
  chat.title = "Who spent the most";
  const id = chatSession(chat.id);
  const at = Date.now() - HOUR;
  const rows = [
    req(at, { agent: "magpie-insights", session: id, model: "m1", cost: 2 }),
    req(at + 1000, { agent: "magpie-insights", session: id, model: "m1", cost: 1 }),
    req(at + 2000, { agent: "magpie-insights", session: "insights-gone", model: "m1", cost: 1 }),
  ];
  const { ops, configStore, view } = setup(t, rows, {}, { aiStore });
  const titles = (list) => Object.fromEntries(list.map((x) => [x.id ?? x.session, x.title]));
  const head = async () => (await ops.table.session({ q: new URLSearchParams({ id, src: "timeline" }) })).body.head;
  assert.deepEqual(titles((await view("period=today")).sessions), { [id]: "Who spent the most", "insights-gone": "" });
  assert.deepEqual(
    (await view("period=today&q=who+spent")).sessions.map((x) => x.id),
    [id],
  );
  assert.equal(titles((await view("period=today&mode=records")).records)[id], "Who spent the most");
  const spent = async (thread) => (await ops.table.spend({ q: new URLSearchParams({ thread }) })).body;
  assert.deepEqual(
    [await spent(chat.id), await spent("0ld")],
    [
      { calls: 2, cost: 3 },
      { calls: 0, cost: 0 },
    ],
  );
  const { title, calls, cost } = await head();
  assert.deepEqual([title, calls, cost], ["Who spent the most", 2, 3]);

  configStore.save({ showConversation: false });
  assert.equal((await head()).title, "");
  assert.equal(titles((await view("period=today&sort=cost")).sessions)[id], "");
});
