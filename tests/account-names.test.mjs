// The rule that names an account by the alias magpie has for it (server/lookup.ts accountNames, shared/accountNames.ts):
// which accounts get a name, how two accounts with one name are told apart, the reference the AI acts on, and reading
// the names without waiting for magpie.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { withLang } from "../src/server/lang.ts";
import { accountNames, buildAccountLookup, currentNames } from "../src/server/lookup.ts";
import { Magpie } from "../src/server/magpie.ts";
import { accountsText } from "../src/server/tools/change.ts";
import { gatewayKeys } from "../src/server/views/common.ts";
import { accountForAi, accountName, accountTitle } from "../src/shared/accountNames.ts";
import { ACCOUNTS } from "./account-names-fixture.mjs";

test("an account magpie has an alias for is named by it; one without, and an upstream key, are left to their own names", () => {
  const names = accountNames(ACCOUNTS);
  assert.deepEqual(names.byId["claude/ann@mail.test"], { name: "work", ref: "claude/work" });
  assert.equal(accountName(names, "claude/ann@mail.test", "ann@mail.test"), "work");
  assert.equal(accountName(names, "CLAUDE/Ann@Mail.test", "ann@mail.test"), "work", "ids are matched without case");
  assert.equal(names.byId["claude/bob@mail.test"], undefined, "a label equal to the user is no alias");
  assert.equal(accountName(names, "claude/bob@mail.test", "bob@mail.test"), "bob@mail.test");
  assert.equal(accountName(names, "anthropic/fp1", "prod key"), "prod key");
  assert.ok(!Object.keys(names.byId).some((id) => id.startsWith("anthropic/")));
});

test("the same email on two providers keeps each provider's own name", () => {
  const names = accountNames(ACCOUNTS);
  assert.equal(accountName(names, "claude/ann@mail.test", "ann@mail.test"), "work");
  assert.equal(accountName(names, "codex/ann@mail.test", "ann@mail.test"), "ann@mail.test");

  // Without an alias on either, each is told apart by its provider where nothing else shows it.
  const both = accountNames([
    {
      provider: "claude",
      kind: "account",
      id: "c1",
      user: "ann@mail.test",
      label: "ann@mail.test",
      providerName: "Claude",
    },
    { provider: "codex", kind: "account", id: "x1", user: "ann@mail.test", providerName: "ChatGPT" },
  ]);
  assert.equal(accountName(both, "claude/ann@mail.test", "ann@mail.test"), "ann@mail.test · Claude");
  assert.equal(accountName(both, "codex/ann@mail.test", "ann@mail.test"), "ann@mail.test · ChatGPT");
  assert.equal(accountName(both, "codex/ann@mail.test", "ann@mail.test", true), "ann@mail.test");
  assert.equal(accountForAi(both, "codex/ann@mail.test", "ann@mail.test"), "ann@mail.test");
  assert.equal(
    accountTitle(both, "codex/ann@mail.test", "ann@mail.test"),
    "ann@mail.test · ChatGPT",
    "no second email",
  );
});

test("two accounts with one alias are told apart: by their provider, or by the start of their user within one provider", () => {
  const names = accountNames(ACCOUNTS);
  assert.deepEqual(names.byId["codex/cat@mail.test"], { name: "tn", alone: "tn · ChatGPT", ref: "codex/tn" });
  assert.deepEqual(names.byId["workbuddy/cat"], { name: "tn", alone: "tn · WorkBuddy", ref: "workbuddy/tn" });
  assert.equal(accountName(names, "codex/cat@mail.test", "cat@mail.test", true), "tn", "beside its provider");
  assert.equal(accountName(names, "codex/cat@mail.test", "cat@mail.test"), "tn · ChatGPT");

  // The alias alone would name either account of the provider, so the AI's reference is the account's id.
  assert.deepEqual(names.byId["claude/dan.one@mail.test"], { name: "team · dan…", ref: "claude/c3" });
  assert.deepEqual(names.byId["claude/dave@mail.test"], { name: "team · dav…", ref: "claude/c4" });
  const shown = Object.values(names.byId).map((a) => a.alone || a.name);
  assert.equal(new Set(shown).size, shown.length, "no two accounts show the same name");
});

/** Accounts of Claude with `label`, one per user, ids t0, t1, … */
const claudeTeam = (label, ...users) =>
  users.map((user, i) => ({ provider: "claude", kind: "account", id: `t${i}`, user, label, providerName: "Claude" }));

test("accounts of one provider that share an alias are told apart without an email written whole", () => {
  const domains = accountNames(claudeTeam("team", "ann@one.test", "ann@two.test"));
  assert.deepEqual(
    ["claude/ann@one.test", "claude/ann@two.test"].map((id) => domains.byId[id].name),
    ["team · @one", "team · @two"],
    "the same local part on two domains: by the domain",
  );
  const prefixes = accountNames(claudeTeam("team", "ann@mail.test", "anna@mail.test"));
  assert.deepEqual(
    ["claude/ann@mail.test", "claude/anna@mail.test"].map((id) => prefixes.byId[id].name),
    ["team · 1", "team · 2"],
    "a local part that starts the other's, on one domain: by place",
  );
  for (const list of [
    ACCOUNTS,
    claudeTeam("team", "ann@one.test", "ann@two.test"),
    claudeTeam("team", "ann@mail.test", "anna@mail.test"),
  ]) {
    const names = accountNames(list);
    for (const a of list.filter((x) => x.kind !== "key" && x.label.trim() && x.label !== x.user)) {
      const entry = names.byId[`${a.provider}/${a.user}`.toLowerCase()];
      for (const shown of [entry.name, entry.alone || "", entry.ref])
        assert.ok(!shown.toLowerCase().includes(a.user.toLowerCase()), `${shown} does not write ${a.id}'s user`);
    }
  }
});

test("a blank label is no alias, and an alias is read without the spaces around it", () => {
  const list = [
    ...claudeTeam("  ", "ann@mail.test"),
    { provider: "codex", kind: "account", id: "x1", user: "bob@mail.test", label: " work ", providerName: "ChatGPT" },
  ];
  const names = accountNames(list);
  assert.equal(names.byId["claude/ann@mail.test"], undefined);
  assert.deepEqual(names.byId["codex/bob@mail.test"], { name: "work", ref: "codex/work" });
  const lookup = buildAccountLookup(list);
  assert.deepEqual(
    ["claude/t0", "codex/x1"].map((pin) => [lookup.byPin.get(pin).alias, lookup.byPin.get(pin).cliName]),
    [
      ["", "claude/ann@mail.test"],
      ["work", "codex/work"],
    ],
  );
});

test("an alias that is another account's user leaves that user to its own account", () => {
  // fay's own account comes first: the alias of eve's, read later, does not take its place.
  const list = [
    { provider: "claude", kind: "account", id: "f1", user: "fay@mail.test", providerName: "Claude" },
    {
      provider: "claude",
      kind: "account",
      id: "e1",
      user: "eve@mail.test",
      label: "fay@mail.test",
      providerName: "Claude",
    },
  ];
  const lookup = buildAccountLookup(list);
  assert.equal(lookup.byUser.get("claude/fay@mail.test").id, "f1");
  assert.equal(lookup.cliRef("claude/fay@mail.test"), "claude/f1", "the name is no reference to either");
  assert.equal(lookup.cliRef("claude/e1"), "claude/e1");
  const names = accountNames(list);
  assert.deepEqual(
    ["claude/fay@mail.test", "claude/eve@mail.test"].map((id) => names.byId[id]),
    [
      { name: "fay@mail.test · 1", ref: "claude/f1" },
      { name: "fay@mail.test · 2", ref: "claude/e1" },
    ],
  );
  for (const a of Object.values(names.byId)) {
    const info = lookup.byPin.get(a.ref.toLowerCase()) || lookup.byUser.get(a.ref.toLowerCase());
    assert.equal(`${info.provider}/${info.id}`, a.ref);
  }
});

test("a key's or a group's accounts show by the names the page shows, and keep the references magpie's CLI takes", async () => {
  const lookup = buildAccountLookup(ACCOUNTS);
  const groups = new Map([["g1", "core"]]);
  const refs = ["claude/c3", "claude/!c4", "claude/ann@mail.test", "codex/x2", "@g1", "!@g1", "claude/gone"];
  assert.deepEqual(
    refs.map((r) => lookup.formatRef(r, groups)),
    ["claude/team · dan…", "claude/!team · dav…", "claude/work", "codex/tn", "@core", "!@core", "claude/gone"],
  );
  assert.deepEqual(
    refs.map((r) => lookup.cliRef(r, groups)),
    ["claude/c3", "claude/!c4", "claude/work", "codex/tn", "@core", "!@core", "claude/gone"],
  );
  await withLang("en", () =>
    assert.equal(accountsText(["claude/c3", "@g1"], lookup, groups), "claude/team · dan…, @core", "a card's text"),
  );

  const magpie = {
    hasAdmin: true,
    gatewayKeys: async () => ({ keys: [{ id: "k1", name: "ci", accounts: ["claude/c3", "claude/c1", "@g1"] }] }),
    accountGroups: async () => ({ groups: [{ id: "g1", name: "core", accounts: [] }] }),
  };
  const [key] = (await gatewayKeys(magpie, ACCOUNTS)).keys;
  assert.deepEqual(key.accounts, ["claude/team · dan…", "claude/work", "@core"]);
  assert.deepEqual(key.accountRefs, ["claude/c3", "claude/work", "@core"]);
});

test("an account gone from magpie's list, or every account without a list, keeps its own name", () => {
  const names = accountNames(ACCOUNTS);
  assert.equal(accountName(names, "claude/gone@mail.test", "gone@mail.test"), "gone@mail.test");
  assert.equal(accountTitle(names, "claude/gone@mail.test", "gone@mail.test"), "gone@mail.test");
  for (const none of [null, undefined, []]) {
    const empty = accountNames(none);
    assert.deepEqual(empty.byId, {});
    assert.equal(empty.version, accountNames(null).version);
    assert.equal(accountName(empty, "claude/ann@mail.test", "ann@mail.test"), "ann@mail.test");
  }
  assert.equal(accountName(undefined, "claude/ann@mail.test", "ann@mail.test"), "ann@mail.test");
});

test("names are worked out once per account list, and their version follows only the names", () => {
  const names = accountNames(ACCOUNTS);
  assert.equal(accountNames(ACCOUNTS), names);
  assert.equal(accountNames([...ACCOUNTS]).version, names.version);
  const renamed = ACCOUNTS.map((a) => (a.id === "c1" ? { ...a, label: "office" } : a));
  assert.notEqual(accountNames(renamed).version, names.version);
  assert.equal(accountName(accountNames(renamed), "claude/ann@mail.test", "ann@mail.test"), "office");
});

test("the tooltip gives an aliased account's own name too", () => {
  const names = accountNames(ACCOUNTS);
  assert.equal(accountTitle(names, "claude/ann@mail.test", "ann@mail.test"), "work · ann@mail.test");
  assert.equal(accountTitle(names, "codex/cat@mail.test", "cat@mail.test", true), "tn · cat@mail.test");
  assert.equal(accountTitle(names, "claude/bob@mail.test", "bob@mail.test"), "bob@mail.test");
});

test("the AI gets an aliased account with a reference magpie's CLI and the AI's tools resolve to that account", () => {
  const names = accountNames(ACCOUNTS);
  const lookup = buildAccountLookup(ACCOUNTS);
  assert.equal(accountForAi(names, "claude/ann@mail.test", "ann@mail.test"), "work (claude/work)");
  assert.equal(accountForAi(names, "claude/bob@mail.test", "bob@mail.test"), "bob@mail.test");
  for (const [id, a] of Object.entries(names.byId)) {
    const ref = a.ref.toLowerCase();
    const info = lookup.byUser.get(ref) || lookup.byPin.get(ref);
    assert.equal(`${info?.provider}/${info?.email}`.toLowerCase(), id, `${a.ref} names ${id}`);
  }
  assert.equal(lookup.byPin.get("claude/c3").cliName, "claude/c3", "the CLI reference follows the same rule");
  assert.equal(lookup.byPin.get("claude/c1").cliName, "claude/work");
});

test("names are read without waiting for magpie: none before its first answer, the aliases after it", async () => {
  let answer;
  const magpie = new Magpie({ get: () => new Promise((resolve) => (answer = resolve)) });
  assert.equal(magpie.latest("accounts"), undefined);
  assert.deepEqual((await currentNames(magpie)).byId, {}, "a view does not wait for the account list");
  answer({ status: 200, text: JSON.stringify({ data: ACCOUNTS }) });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await currentNames(magpie)).byId["claude/ann@mail.test"].name, "work");

  const down = new Magpie({ get: async () => ({ status: 503, text: "{}" }) });
  assert.deepEqual((await currentNames(down)).byId, {});
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual((await currentNames(down)).byId, {}, "an unreachable magpie leaves accounts their own names");
});

/** The page's naming of Accounts rows (ui/accountsOrder.ts) with the names it was given (ui/accountNames.ts). */
async function pageNaming() {
  const out = await esbuild.build({
    stdin: {
      contents: `export { accountName } from "./src/ui/accountsOrder.ts"; export { setAccountNames } from "./src/ui/accountNames.ts";`,
      resolveDir: fileURLToPath(new URL("..", import.meta.url)),
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    platform: "neutral",
    write: false,
    logLevel: "silent",
  });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString("base64")}`);
}

test("an Accounts row and its summary name an account by the same rule, told apart from another with its alias", async () => {
  const { accountName: rowName, setAccountNames } = await pageNaming();
  const row = (o) => ({ id: "codex/cat@mail.test", account: "cat@mail.test", alias: "tn", keyServed: false, ...o });
  setAccountNames(accountNames(ACCOUNTS));
  assert.equal(rowName(row(), true), "tn", "the row shows the provider under the name");
  assert.equal(rowName(row()), "tn · ChatGPT", "the summary shows the name alone");
  assert.equal(
    rowName(row({ id: "claude/dan.one@mail.test", account: "dan.one@mail.test", alias: "team" })),
    "team · dan…",
  );
  assert.equal(rowName(row({ id: "anthropic/fp1", account: "prod key", alias: "", keyServed: true })), "prod key");
  setAccountNames(undefined);
  assert.equal(rowName(row()), "tn", "without the names, the alias the row carries");
});
