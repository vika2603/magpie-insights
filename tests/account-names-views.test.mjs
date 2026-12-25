// Views, texts and copies name an account by the alias magpie has for it: the names a page state carries, the
// records and live routing the page names accounts in, the Failures items, Analysis sorted by name, the CSV copy,
// the AI snapshot and the AI's tools. Filters and addresses keep the account's own id.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AiStore } from "../src/server/ai/index.ts";
import { withLang } from "../src/server/lang.ts";
import { createOps } from "../src/server/ops.ts";
import { executeReadTool } from "../src/server/tools/index.ts";
import { attentionWho, failingText } from "../src/shared/causes.ts";
import { buildViewportContext } from "../src/shared/viewport.ts";
import { ACCOUNTS } from "./account-names-fixture.mjs";
import { HOUR, ledgerOf, req, stubMagpie } from "./fixtures.mjs";

const ANN = "claude/ann@mail.test";
const REVOKED = "Failed to authenticate: OAuth token revoked. Please log in again or contact your administrator.";

/** Requests of ann (alias "work") and bob (none) on Claude, ann's email on ChatGPT, and a revoked sign-in of ann's. */
function rows(now = Date.now()) {
  return [
    req(now - 3 * HOUR, { providerAccount: "ann@mail.test", cost: 1 }),
    req(now - 3 * HOUR + 1, { providerAccount: "bob@mail.test", cost: 2 }),
    req(now - 2 * HOUR, { provider: "codex", providerName: "ChatGPT", providerAccount: "ann@mail.test", cost: 4 }),
    req(now - HOUR, { providerAccount: "ann@mail.test", status: 401, err: REVOKED, cost: 0, in: 0, out: 0 }),
  ];
}

/** Ops over `ledgerRows` whose magpie's account list is `list()` at each read. */
function opsOf(ledgerRows, list = () => ACCOUNTS, more = {}) {
  const magpie = stubMagpie({ accounts: async () => ({ data: list() }), ...more });
  return createOps({
    magpie,
    ledger: ledgerOf(ledgerRows),
    source: "",
    aiModel: "",
    magpieBin: "",
    aiStore: new AiStore(20),
    configStore: null,
    onUrlChanged: null,
  });
}

const view = async (ops, query) => (await withLang("en", () => ops.table.view({ q: new URLSearchParams(query) }))).body;
const changed = async (ops, query) => (await ops.table.version({ q: new URLSearchParams(query) })).body.changed;

test("a page state carries the account names once, and leaves them out while the page has their version", async () => {
  const ops = opsOf(rows());
  const first = await view(ops, "view=analysis&period=7d&rows=account");
  assert.equal(first.names.byId[ANN].name, "work");
  assert.equal(first.names.byId["codex/ann@mail.test"], undefined, "the email's ChatGPT account has no alias");

  const held = await view(ops, `view=analysis&period=7d&rows=account&nv=${first.names.version}`);
  assert.equal(held.names, undefined);
  assert.ok(held.data.rows.length > 0, "the view's own data is still sent");
  assert.deepEqual((await view(ops, "view=analysis&period=7d&rows=account&nv=old")).names, first.names);
  const synced = await view(ops, `view=analysis&period=7d&rows=account&sync=1&nv=${first.names.version}`);
  assert.deepEqual(synced.names, first.names, "a sync asks for everything");

  // Account rows keep the account's own id and name: the page names them, so an alias is not repeated per row.
  const ids = first.data.rows.map((r) => r.id);
  assert.ok(ids.includes(ANN));
  assert.ok(!JSON.stringify(first.data).includes("work"));
});

test("an alias changed in magpie reaches the page at its next poll, and a filter by the account still selects its requests", async () => {
  let list = ACCOUNTS;
  const ops = opsOf(rows(), () => list);
  const query = `view=requests&mode=records&period=7d&account=${encodeURIComponent(ANN)}`;
  const first = await view(ops, query);
  const poll = `${query}&lv=${first.ledgerVersion}&mv=${first.magpieVersion}`;
  assert.equal(await changed(ops, `${poll}&nv=${first.names.version}`), false);

  list = ACCOUNTS.map((a) => (a.id === "c1" ? { ...a, label: "office" } : a));
  assert.equal(await changed(ops, `${poll}&nv=${first.names.version}`), true);
  const next = await view(ops, `${query}&nv=${first.names.version}`);
  assert.equal(next.names.byId[ANN].name, "office");
  assert.equal(next.filter.account, ANN);
  assert.deepEqual(
    next.data.records.map((r) => [r.accountId, r.account]),
    first.data.records.map((r) => [r.accountId, r.account]),
  );
  assert.equal(next.data.records.length, 2);
});

test("records carry the account's id, and the search finds an account by its alias as well as its own name", async () => {
  const ops = opsOf(rows());
  const all = await view(ops, "view=requests&mode=records&period=7d");
  const codex = all.data.records.find((r) => r.provider === "ChatGPT");
  assert.deepEqual([codex.account, codex.accountId], ["ann@mail.test", "codex/ann@mail.test"]);

  const byAlias = await view(ops, "view=requests&mode=records&period=7d&q=work");
  assert.deepEqual(
    byAlias.data.records.map((r) => r.accountId),
    [ANN, ANN],
    "the alias of ann's Claude account does not find her ChatGPT account",
  );
  const byEmail = await view(ops, "view=requests&mode=records&period=7d&q=ann%40mail");
  assert.equal(byEmail.data.records.length, 3);
});

test("live routing names each account by its id and own name: a signed-in account, an upstream key and those cooling down", async () => {
  const now = Date.now();
  const trace = async () => ({
    now: new Date(now).toISOString(),
    lifted: {
      "claude@ann@mail.test": new Date(now + HOUR).toISOString(),
      "claude@gone@mail.test": new Date(now + HOUR).toISOString(),
    },
    routes: [
      {
        id: 1,
        time: new Date(now - 1000).toISOString(),
        done: true,
        status: 200,
        provider: "claude",
        order: [{ provider: "claude", who: "ann@mail.test", id: "ann@mail.test" }],
        left: [{ provider: "anthropic", id: "fp1" }],
      },
    ],
  });
  const ops = opsOf(rows(), () => ACCOUNTS, { trace });
  const live = (await view(ops, "view=requests&mode=live")).data.live;
  const [route] = live.routes;
  assert.deepEqual([route.picked.account, route.picked.accountId], ["ann@mail.test", ANN]);
  assert.deepEqual(
    route.skipped.map((x) => [x.account, x.accountId]),
    [["prod key", "anthropic/fp1"]],
  );
  // An account magpie's list lacks keeps the address as the trace writes it.
  assert.deepEqual(
    live.cooldowns.map((x) => [x.account, x.accountId]),
    [
      ["ann@mail.test", ANN],
      ["claude@gone@mail.test", "claude/gone@mail.test"],
    ],
  );
});

test("Analysis sorted by name orders account rows by the names the page shows", async () => {
  const ops = opsOf(rows().slice(0, 2));
  const d = (await view(ops, "view=analysis&period=7d&rows=account&cols=none&sort=name")).data;
  assert.deepEqual(
    d.rows.map((r) => r.id),
    ["claude/bob@mail.test", ANN],
    "bob@… comes before work",
  );
});

test("the Failures items name an account by its alias", async () => {
  const ops = opsOf(rows());
  const failures = await view(ops, "view=anomalies&period=7d");
  const [item] = failures.data.now.open;
  assert.deepEqual(item.scope, { kind: "account", id: ANN, name: "ann@mail.test", provider: "Claude" });
  await withLang("en", () => {
    assert.equal(attentionWho(item, failures.names), "Claude · work");
    assert.equal(failingText([item], failures.names), "Account keeps failing: Claude · work");
  });
});

test("the CSV copy names accounts as the page does, with each account's own name in a column beside", async () => {
  const ops = opsOf(rows());
  const copy = async (query) =>
    (await withLang("en", () => ops.table.export({ q: new URLSearchParams(query) }))).body.text.split("\n");

  const [head, ...records] = await copy("view=requests&mode=records&period=7d");
  assert.match(head, /,Provider,Account,Account \(raw name\),Input,/);
  assert.ok(records.some((line) => line.includes(",Claude,work,ann@mail.test,")));
  assert.ok(records.some((line) => line.includes(",ChatGPT,ann@mail.test,ann@mail.test,")));

  const [pivotHead, ...pivot] = await copy("view=analysis&period=7d&rows=account&cols=none");
  assert.match(pivotHead, /^Upstream account,Account \(raw name\),/);
  assert.ok(pivot.some((line) => line.startsWith("work,ann@mail.test,")));

  const [byColumn] = await copy("view=analysis&period=7d&rows=model&cols=account");
  assert.match(byColumn, /,work · ann@mail\.test(,|$)/, "an account's column gives its own name after the alias");
  assert.match(byColumn, /,bob@mail\.test(,|$)/);
});

test("the AI snapshot names an account by its alias with a reference the AI can act on, and leaves the email out", async () => {
  const ops = opsOf(rows());
  const snapshot = async (query) => {
    const state = await view(ops, query);
    return withLang("en", () => buildViewportContext({ ...state }).summary);
  };
  const records = await snapshot(`view=requests&mode=records&period=7d&account=${encodeURIComponent(ANN)}`);
  assert.match(records, /Upstream account=work \(claude\/work\)/);
  assert.match(records, /Claude\/work \(claude\/work\)/);
  assert.ok(!records.includes("ann@mail.test"));

  const failures = await snapshot("view=anomalies&period=7d");
  assert.match(failures, /Claude · work \(claude\/work\)/);
});

test("the Accounts snapshot and the copied packet give an alias with a reference, never beside its email", async () => {
  const now = Date.now();
  const ops = opsOf([
    req(now - 1000, { providerAccount: "ann@mail.test", cost: 1 }),
    req(now - 2000, { providerAccount: "dan.one@mail.test", cost: 1 }),
  ]);
  const state = await view(ops, "view=accounts&period=7d");
  const summary = withLang("en", () => buildViewportContext({ ...state }).summary);
  assert.match(summary, /- work \(claude\/work\) \[Claude\]/);
  assert.match(summary, /- team · dan… \(claude\/c3\) \[Claude\]/);
  // ann@mail.test is also an account of ChatGPT without an alias, which has no other name.
  assert.doesNotMatch(summary, /(?:dan\.one|dave|cat)@mail\.test|ann@mail\.test.*\[Claude\]/);

  const packet = (await withLang("en", () => ops.table.packet({ q: new URLSearchParams("view=usage&period=7d") }))).body
    .prompt;
  const json = JSON.parse(packet.slice(packet.indexOf("{"), packet.lastIndexOf("}") + 1));
  assert.deepEqual(json.accounts.map((a) => a.account).sort(), ["team · dan… (claude/c3)", "work (claude/work)"]);
});

test("the AI's live routing and configuration name accounts by the rule, with the references magpie's CLI takes", async () => {
  const now = Date.now();
  const trace = async () => ({
    now: new Date(now).toISOString(),
    lifted: {
      "claude@ann@mail.test": new Date(now + HOUR).toISOString(),
      "claude@gone@mail.test": new Date(now + HOUR).toISOString(),
    },
    routes: [
      {
        id: 1,
        time: new Date(now - 1000).toISOString(),
        done: true,
        status: 200,
        provider: "claude",
        order: [{ provider: "claude", who: "dan.one@mail.test", id: "c3" }],
        left: [
          { provider: "claude", who: "ann@mail.test", id: "c1" },
          { provider: "anthropic", id: "fp1" },
        ],
      },
    ],
  });
  const magpie = stubMagpie({ accounts: async () => ({ data: ACCOUNTS }), trace });
  const rows = [req(now - 1000, { providerAccount: "dan.one@mail.test", cost: 1 })];
  const ctx = { magpie, ledger: ledgerOf(rows), bin: "" };
  const live = await withLang("en", () => executeReadTool("get_live_trace", {}, ctx));
  const [route] = live.recentRoutes;
  assert.equal(route.picked.account, "team · dan… (claude/c3)");
  assert.deepEqual(
    route.skipped.map((x) => x.account),
    ["work (claude/work)", "prod key"],
  );
  assert.deepEqual(Object.keys(live.cooldownAccounts), ["work (claude/work)", "claude@gone@mail.test"]);

  const config = await withLang("en", () => executeReadTool("list_magpie_config", { section: "accounts" }, ctx));
  const dan = config.accounts.find((a) => a.email === "dan.one@mail.test");
  assert.deepEqual([dan.displayName, dan.cliRef], ["team · dan…", "claude/c3"]);
});

test("the AI's tools name accounts by alias with a reference, and keep the id that filters take", async () => {
  const magpie = stubMagpie({ accounts: async () => ({ data: ACCOUNTS }) });
  const ctx = { magpie, ledger: ledgerOf(rows()), bin: "" };
  const pivot = await withLang("en", () => executeReadTool("pivot_usage", { row: "account", period: "7d" }, ctx));
  const ann = pivot.rows.find((r) => r.id === ANN);
  assert.equal(ann.name, "work (claude/work)");
  assert.equal(pivot.rows.find((r) => r.id === "codex/ann@mail.test").name, "ann@mail.test");

  const usage = await withLang("en", () => executeReadTool("query_usage", { period: "7d" }, ctx));
  assert.equal(usage.needsYou[0].who, "Claude · work (claude/work)");
});

/** A request of each account of the fixture list, the upstream key and an account magpie no longer lists, each its own cost. */
function everyAccount(now = Date.now()) {
  const on = (provider, providerName, providerAccount, cost, o = {}) =>
    req(now - HOUR - cost, { provider, providerName, providerAccount, cost, ...o });
  return [
    on("claude", "Claude", "ann@mail.test", 1),
    on("claude", "Claude", "bob@mail.test", 2),
    on("codex", "ChatGPT", "ann@mail.test", 4),
    on("claude", "Claude", "dan.one@mail.test", 8),
    on("claude", "Claude", "dave@mail.test", 16),
    on("codex", "ChatGPT", "cat@mail.test", 32),
    on("workbuddy", "WorkBuddy", "Cat", 64),
    on("anthropic", "Anthropic", "", 128, { providerKeyId: "fp1" }),
    on("claude", "Claude", "gone@mail.test", 256),
  ];
}

test("an account filter of the AI's tools takes the account by id, by alias, by provider/alias, by provider/id and by the name the tools give it", async () => {
  const magpie = stubMagpie({ accounts: async () => ({ data: ACCOUNTS }) });
  const ctx = { magpie, ledger: ledgerOf(everyAccount()), bin: "" };
  const cost = async (account) =>
    (await withLang("en", () => executeReadTool("query_usage", { period: "7d", account }, ctx))).kpi.costUsd;
  const rowIds = async (account) =>
    (await withLang("en", () => executeReadTool("pivot_usage", { period: "7d", row: "account", account }, ctx))).rows
      .map((r) => r.id)
      .sort();

  // An account with an alias, by each name the tools give it.
  for (const name of [ANN, "work", "claude/work", "Claude/Work", "claude/c1", "work (claude/work)"]) {
    assert.deepEqual(await rowIds(name), [ANN], name);
    assert.equal(await cost(name), 1, name);
  }
  // One without, by its id and by magpie's id of it.
  for (const name of ["claude/bob@mail.test", "claude/c2"]) {
    assert.deepEqual(await rowIds(name), ["claude/bob@mail.test"], name);
    assert.equal(await cost(name), 2, name);
  }
  // One alias in two providers, and twice in one: each by its reference or its name with it.
  assert.equal(await cost("codex/tn"), 32);
  assert.equal(await cost("workbuddy/tn"), 64);
  assert.equal(await cost("tn · ChatGPT (codex/tn)"), 32);
  assert.equal(await cost("claude/c3"), 8);
  assert.equal(await cost("team · dav… (claude/c4)"), 16);
  // An upstream key by its label or its id, and an account only the ledger has by its id.
  assert.equal(await cost("prod key"), 128);
  assert.equal(await cost("anthropic/fp1"), 128);
  assert.equal(await cost("claude/gone@mail.test"), 256);

  // Lists and exclusions.
  assert.deepEqual(await rowIds("work,codex/tn"), [ANN, "codex/cat@mail.test"]);
  assert.equal(await cost(["work", "claude/c3"]), 9);
  assert.equal(await cost("!work,claude/c3"), 511 - 1 - 8);
  const left = await withLang("en", () =>
    executeReadTool("pivot_usage", { period: "7d", row: "account", account: "!claude/work" }, ctx),
  );
  assert.ok(!left.rows.some((r) => r.id === ANN));
  assert.equal(left.scope.account, `!${ANN}`, "the scope names the account by the id the page's filters take");
});

test("an account filter that names no account or several is an error naming the candidates by alias and reference, never by email", async () => {
  const magpie = stubMagpie({ accounts: async () => ({ data: ACCOUNTS }) });
  const ctx = { magpie, ledger: ledgerOf(everyAccount()), bin: "" };
  const pivot = (account) =>
    withLang("en", () => executeReadTool("pivot_usage", { period: "7d", row: "account", account }, ctx));
  const usage = (account) => withLang("en", () => executeReadTool("query_usage", { period: "7d", account }, ctx));
  const noEmail = (e) => {
    assert.doesNotMatch(e.message, /@mail\.test/);
    return true;
  };

  for (const call of [pivot, usage]) {
    await assert.rejects(call("team"), (e) => {
      assert.match(e.message, /"team" names 2 accounts: team · dan… \(claude\/c3\), team · dav… \(claude\/c4\)/);
      return noEmail(e);
    });
    await assert.rejects(call("claude/team"), /names 2 accounts/);
    await assert.rejects(call("tn"), (e) => {
      assert.match(e.message, /tn · ChatGPT \(codex\/tn\)/);
      assert.match(e.message, /tn · WorkBuddy \(workbuddy\/tn\)/);
      return noEmail(e);
    });
    await assert.rejects(call("claude/6 · 12-30"), (e) => {
      assert.match(e.message, /No account is named "claude\/6 · 12-30"/);
      assert.match(e.message, /work \(claude\/work\)/, "the provider's accounts are the candidates");
      assert.match(e.message, /claude\/c2/, "one without an alias by magpie's id of it");
      assert.doesNotMatch(e.message, /codex\//);
      return noEmail(e);
    });
    await assert.rejects(call("!work,nobody"), /No account is named "nobody"/);
  }
  // The same email on two providers is two accounts.
  await assert.rejects(pivot("ann@mail.test"), /names 2 accounts: work \(claude\/work\), codex\/x1/);
});

test("payload: the names go once per version, a few hundred bytes for a list as large as a real gateway's", async () => {
  // The shape observed on a real gateway: 19 accounts, 10 signed-in ones with an alias, 4 without, 5 upstream keys.
  const observed = [
    ...Array.from({ length: 10 }, (_, i) => ({
      provider: i < 6 ? "claude" : "codex",
      kind: "account",
      id: `a${i}`,
      user: `user${i}@mail.test`,
      label: `${i + 1} · 12-${String(i + 1).padStart(2, "0")}`,
      providerName: i < 6 ? "Claude" : "ChatGPT",
    })),
    ...Array.from({ length: 4 }, (_, i) => ({
      provider: "claude",
      kind: "account",
      id: `b${i}`,
      user: `plain${i}@mail.test`,
      label: `plain${i}@mail.test`,
      providerName: "Claude",
    })),
    ...Array.from({ length: 5 }, (_, i) => ({ provider: "anthropic", kind: "key", id: `k${i}`, label: `key ${i}` })),
  ];
  const ops = opsOf(rows(), () => observed);
  const first = await view(ops, "view=usage&period=7d");
  const part = JSON.stringify({ names: first.names }).length;
  assert.equal(Object.keys(first.names.byId).length, 10);
  assert.ok(part < 1000, `the names part is ${part} bytes`);
  const held = await view(ops, `view=usage&period=7d&nv=${first.names.version}`);
  assert.equal(held.names, undefined);
});
