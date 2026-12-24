import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "../src/server/build.ts";
import { withLang } from "../src/server/lang.ts";
import { classify } from "../src/server/views/attention.ts";
import { CAUSES, itemWhenText, openIssuesText, searchPhrase } from "../src/shared/causes.ts";
import { fmtClock } from "../src/shared/format.ts";
import { t } from "../src/shared/i18n.ts";
import { buildViewportContext } from "../src/shared/viewport.ts";
import { atNoon, DAY, HOUR, ledgerOf, req, requireBuild, stubMagpie } from "./fixtures.mjs";

requireBuild();

const view = async (l, q, magpie = stubMagpie()) => (await build(magpie, l, "anomalies", new URLSearchParams(q))).data;

const ON_HOLD =
  "Your account is on hold and can't use Claude Code. View details or appeal: https://claude.ai/restricted";

/** A Claude Code account's row: the provider and account the banned-account case names. */
const cc = (account, o = {}) => ({
  provider: "claude-code",
  providerName: "Claude Code",
  providerAccount: account,
  ...o,
});

/** magpie's account list: each named account signed in and switched on, unless `off` names it. */
const accountsMagpie = (names, { off = [], quotas = [] } = {}) =>
  stubMagpie({
    accounts: async () => ({
      data: names.map((user) => ({ provider: "claude-code", kind: "account", user, on: !off.includes(user) })),
    }),
    quotas: async () => ({ data: quotas }),
  });

/** A request on account Y that magpie handed on from account X after X answered 403 "on hold". */
function banRows(now, { rescued = true } = {}) {
  const route = 9_000_001;
  const held = cc("x@a", { status: 403, err: ON_HOLD, in: 0, out: 0, cost: 0, route_id: route, session: "s-ban" });
  if (!rescued) return [req(now - 7 * 60_000, held)];
  return [
    req(now - 7 * 60_000, cc("y@a", { tries: 2, route_id: route, session: "s-ban" })),
    req(now - 7 * 60_000 + 29, { ...held, handed_on: true }),
  ];
}

const pick = (a) => ({
  cause: a.cause,
  scope: a.scope.id,
  failed: a.failed,
  rescued: a.rescued,
  ongoing: a.ongoing,
});

/* ------------------------------ Classification ------------------------------ */

/** Each failure shape of audit.md section 3, anonymized, with the cause it means. */
const SHAPES = [
  ["blocked", { status: 403, err: ON_HOLD }],
  [
    "blocked",
    {
      status: 403,
      err: 'Antigravity (local agy CLI): {"type":"permission_error","message":"agy bridge: Google has disabled this account"}',
    },
  ],
  ["blocked", { status: 403, err: "Nomi: Forbidden: Your account is on hold and can't use Claude Code." }],
  ["signedOut", { status: 502, err: "Claude Code could not authenticate this account; sign in again in magpie" }],
  [
    "signedOut",
    {
      status: 401,
      err: "Failed to authenticate: OAuth token revoked. Please log in again or contact your administrator.",
    },
  ],
  [
    "signedOut",
    {
      status: 502,
      err: "Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in.",
    },
  ],
  ["signedOut", { status: 502, err: "Not logged in · Please run /login" }],
  ["signedOut", { status: 0, err: "Login expired · Please run /login", source: "log" }],
  ["signedOut", { status: 503, err: "Anthropic: Service Unavailable: credential validation failed" }],
  ["signedOut", { status: 401, err: "" }],
  [
    "noCredit",
    {
      status: 400,
      err: "Anthropic: Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.",
    },
  ],
  ["noCredit", { status: 402, err: "" }],
  [
    "toolOutdated",
    {
      status: 502,
      err: "Antigravity (local agy CLI): agy 1.5.9 is older than 1.5.19, the oldest version this plugin was checked on. Update agy.",
    },
  ],
  ["keySetup", { status: 403, err: "model not allowed for the gateway key", provider: "", rejected: true }],
  ["keySetup", { status: 403, err: "every account outside the key's accounts", provider: "", rejected: true }],
  ["keySetup", { status: 403, err: "every account outside the group's accounts", provider: "", rejected: true }],
  ["keySetup", { status: 403, err: "", provider: "", rejected: true }],
  ["keySetup", { status: 502, err: "Nomi: gateway key team may not use model m9" }],
  ["clientSetup", { status: 404, err: "unknown model", provider: "", rejected: true }],
  ["clientSetup", { status: 404, err: "provider switched off", provider: "", rejected: true }],
  // magpie's Chinese "AI gateway has no such path", as the local gateway words it in Chinese.
  ["clientSetup", { status: 404, err: "AI 网关没有这个路径", provider: "", rejected: true }],
  ["clientSetup", { status: 404, err: "", provider: "", rejected: true }],
  [
    "yourLimits",
    { status: 429, err: "every account held: set not to spend extra usage", provider: "", rejected: true },
  ],
  ["yourLimits", { status: 429, err: "gateway key budget spent", provider: "", rejected: true }],
  ["yourLimits", { status: 429, err: "", provider: "", rejected: true }],
  [
    "providerError",
    { status: 503, err: "Antigravity (local agy CLI): agy bridge: this conversation already has an active response" },
  ],
  ["providerError", { status: 503, err: "agy bridge: Antigravity has no capacity for this model now" }],
  ["providerError", { status: 503, err: "Anthropic: Service temporarily unavailable" }],
  ["providerError", { status: 529, err: "" }],
  ["providerError", { status: 500, err: "" }],
  [
    "connection",
    { status: 502, err: "API Error: Connection dropped (ECONNRESET). Check the proxy set in your settings." },
  ],
  ["connection", { status: 502, err: 'Post "http://relay.invalid/v1/messages": EOF' }],
  [
    "connection",
    {
      status: 502,
      err: 'Post "http://127.0.0.1:8000/v1/chat/completions": dial tcp 127.0.0.1:8000: connect: connection refused',
    },
  ],
  ["connection", { status: 200, err: "Claude Code's stream from Anthropic was cut short after the reply had begun" }],
  [
    "connection",
    { status: 502, err: "Antigravity (local agy CLI): an empty reply (the model answered nothing; try again)" },
  ],
  ["connection", { status: 502, err: "dial tcp: lookup relay.invalid: no such host" }],
  ["limitHit", { status: 429, err: "You've hit your 5-hour limit · resets 3:00am (UTC)" }],
  ["limitHit", { status: 429, err: "You've hit your weekly limit · resets Nov 30, 9am (UTC)" }],
  ["limitHit", { status: 429, err: "Antigravity: agy bridge: Antigravity quota reached: Individual quota reached." }],
  ["limitHit", { status: 429, err: "Antigravity: You have exhausted your capacity on this model. Resets in 30s." }],
  ["limitHit", { status: 429, err: "" }],
  ["modelMissing", { status: 400, err: "agy bridge: model gemini-9-neon is unavailable to this agy account" }],
  [
    "modelMissing",
    {
      status: 404,
      err: "There's an issue with the selected model (claude-opus-5.5). It may not exist or you may not have access to it.",
    },
  ],
  ["modelMissing", { status: 404, err: "Antigravity: Requested entity was not found." }],
  // A provider's safety refusal, as magpie writes it (gateway.go refusedError, upstream_said.go refusalTold,
  // fallback.go refusedNote and highRiskRefusal).
  [
    "refused",
    { status: 400, err: "claude-sonnet-5-5 refused this request (safety filter: content_filter) via Claude Code" },
  ],
  [
    "refused",
    {
      status: 400,
      err: "claude-opus-5-5 refused this request (safety filter: refusal (category cyber: This request triggered cyber-related safeguards.)) via Claude Code",
    },
  ],
  [
    "refused",
    {
      status: 400,
      err: "Codex: Invalid prompt (HTTP 400, code cyber_policy)\nmagpie: gpt-6-astra refused this request (safety filter: cyber_policy) via Codex",
    },
  ],
  ["refused", { status: 200, err: "safety filter: content_filter" }],
  ["refused", { status: 400, err: "The request was rejected because it was considered high risk" }],
  // A request the provider or the client could not take as sent, whatever its content.
  ["badRequest", { status: 400, err: "Prompt is too long" }],
  [
    "badRequest",
    {
      status: 400,
      err: "Prompt is too long (Claude Code's own check, before Anthropic was asked: it holds a conversation to its own limit for the account, 200K once Anthropic has said the account needs extra usage for long context. Compact the conversation, or turn on extra usage for the Claude account.)",
    },
  ],
  [
    "badRequest",
    {
      status: 400,
      err: "OpenAI: This model's maximum context length is 272000 tokens. However, your messages resulted in 301234 tokens.",
    },
  ],
  ["badRequest", { status: 400, err: "Codex: input_image image_url could not parse image: Format error" }],
  ["badRequest", { status: 400, err: "WorkBuddy: Invalid request parameters" }],
  [
    "badRequest",
    {
      status: 413,
      err: "Anthropic: Anthropic answered an empty reply; a proxy in front of it answers so for a request larger than it takes",
    },
  ],
  [
    "badRequest",
    {
      status: 413,
      err: "Anthropic: Request Entity Too Large (HTTP 413: the request is 40.2 MB, over the 32 MB Anthropic takes in one request, it has no earlier image to leave out)",
    },
  ],
  ["canceled", { status: 499, err: "the agent canceled the request", canceled: true }],
  ["canceled", { status: 499, err_type: "agent_canceled", canceled: true }],
  ["other", { status: 451, err: "" }],
  ["other", { status: 404, err: "" }],
  ["other", { status: 403, err: "API Error: Request blocked before it reached Anthropic's API (HTTP 403)" }],
];

test("classification: every failure shape of the audit lands in its cause, by flags, then message, then status", () => {
  const now = Date.now() - HOUR;
  const l = ledgerOf(SHAPES.map(([, o], k) => req(now - k * 1000, { route_id: 50_000 + k, ...o })));
  const tb = l.rows;
  const got = [];
  for (let i = 0; i < tb.n; i++) got.push([tb.routeId[i] - 50_000, classify(tb, i)]);
  got.sort((a, b) => a[0] - b[0]);
  assert.deepEqual(
    got.map(([k, c]) => [k, c]),
    SHAPES.map(([c], k) => [k, c]),
  );
});

test("a needs-you item's requests are found by its newest message's first sentence, up to a digit or an address", () => {
  assert.equal(searchPhrase(ON_HOLD), "Your account is on hold and can't use Claude Code.");
  assert.equal(
    searchPhrase("Claude Code could not authenticate this account; sign in again in magpie"),
    "Claude Code could not authenticate this account; sign in again in magpie".slice(0, 60).trim(),
  );
  assert.equal(searchPhrase("agy 1.5.9 is older than 1.5.19"), "agy");
  assert.equal(searchPhrase("model not allowed for the gateway key"), "model not allowed for the gateway key");
});

/* ------------------------------ The banned account ------------------------------ */

test("criterion 1: a 403 'on hold' try handed on to an account that answered opens one item for the held account, and Accounts names it", async () => {
  const now = Date.now();
  const l = ledgerOf(banRows(now));
  const magpie = accountsMagpie(["x@a", "y@a"]);
  const d = await view(l, "period=7d", magpie);
  assert.deepEqual(d.now.open.map(pick), [
    { cause: "blocked", scope: "claude-code/x@a", failed: 0, rescued: 1, ongoing: true },
  ]);
  const [item] = d.now.open;
  assert.equal(item.scope.name, "x@a");
  assert.equal(item.scope.provider, "Claude Code");
  assert.equal(item.appeal, "https://claude.ai/restricted");
  assert.equal(item.closed, "");
  // The try counts under its cause as rescued; the request Y answered is no failure.
  const blocked = d.causes.find((g) => g.cause === "blocked");
  assert.deepEqual([blocked.failed, blocked.rescued, blocked.openItems, d.causes[0].cause], [0, 1, 1, "blocked"]);
  assert.equal(d.health.failed, 0);

  const acc = (await build(magpie, l, "accounts", new URLSearchParams("period=7d"))).data;
  const x = acc.accounts.find((a) => a.id === "claude-code/x@a");
  assert.equal(x.attention.cause, "blocked");
  assert.equal(x.attention.ongoing, true);
  assert.equal(acc.accounts.find((a) => a.id === "claude-code/y@a").attention, null);
});

test("criterion 2: with no other account the held request fails, and the item counts it as failed", async () => {
  const now = Date.now();
  const d = await view(ledgerOf(banRows(now, { rescued: false })), "period=7d", accountsMagpie(["x@a"]));
  assert.deepEqual(d.now.open.map(pick), [
    { cause: "blocked", scope: "claude-code/x@a", failed: 1, rescued: 0, ongoing: true },
  ]);
  assert.equal(d.health.failed, 1);
});

test("criterion 3: the item stays whatever the range and filters; only the rest of the page follows them", async (ctx) => {
  atNoon(ctx);
  const now = Date.now();
  const l = ledgerOf([...banRows(now), req(now - 2 * DAY, cc("y@a", { callerKeyId: "k2" }))]);
  const magpie = accountsMagpie(["x@a", "y@a"]);
  for (const q of ["period=yesterday", "period=30d", "period=7d&callerKey=k2", "period=all&model=other"]) {
    const d = await view(l, q, magpie);
    assert.deepEqual(
      d.now.open.map(pick),
      [{ cause: "blocked", scope: "claude-code/x@a", failed: 0, rescued: 1, ongoing: true }],
      q,
    );
  }
  assert.deepEqual((await view(l, "period=yesterday", magpie)).causes, []);
  assert.deepEqual((await view(l, "period=7d&callerKey=k2", magpie)).causes, []);
});

test("criterion 4: the item closes once the account answers again, is switched off, or is gone from magpie's list, and one item stays one", async () => {
  const now = Date.now();
  const later = cc("x@a", { route_id: 9_000_009 });
  // Two more failures while it is open: still one item.
  const more = [
    req(now - 6 * 60_000, cc("x@a", { status: 403, err: ON_HOLD, handed_on: true })),
    req(now - 5 * 60_000, cc("x@a", { status: 403, err: ON_HOLD })),
  ];
  const open = await view(ledgerOf([...banRows(now), ...more]), "period=7d", accountsMagpie(["x@a", "y@a"]));
  assert.deepEqual(open.now.open.map(pick), [
    { cause: "blocked", scope: "claude-code/x@a", failed: 1, rescued: 2, ongoing: true },
  ]);

  const closedBy = async (rows, magpie) => {
    const d = await view(ledgerOf(rows), "period=7d", magpie);
    assert.equal(d.now.open.length, 0, JSON.stringify(d.now.open));
    assert.equal(d.now.resolved.length, 1);
    return d.now.resolved[0];
  };
  const recovered = await closedBy([...banRows(now), req(now - 60_000, later)], accountsMagpie(["x@a", "y@a"]));
  assert.equal(recovered.closed, "recovered");
  assert.ok(recovered.closedAt);
  assert.equal((await closedBy(banRows(now), accountsMagpie(["x@a", "y@a"], { off: ["x@a"] }))).closed, "off");
  assert.equal((await closedBy(banRows(now), accountsMagpie(["y@a"]))).closed, "removed");
  // A cause group still lists the try in the range; the chip says nothing is open.
  const d = await view(ledgerOf(banRows(now)), "period=7d", accountsMagpie(["y@a"]));
  assert.deepEqual(
    d.causes.map((g) => [g.cause, g.openItems]),
    [["blocked", 0]],
  );

  // Without magpie's list nothing can be told switched off or removed; a remote magpie's account is never removed.
  const unlisted = await view(ledgerOf(banRows(now)), "period=7d", stubMagpie());
  assert.equal(unlisted.now.open.length, 1);
  const remote = accountsMagpie(["y@a"], {
    quotas: [{ provider: "claude-code", kind: "subscription", user: "x@a", from: "Nomi", windows: [] }],
  });
  assert.equal((await view(ledgerOf(banRows(now)), "period=7d", remote)).now.open.length, 1);
});

/* ------------------------------ Other needs-you rules ------------------------------ */

test("criterion 5: 241 tries handed on after 'could not authenticate' make one signed-out item and one message, not 241 rows", async () => {
  const now = Date.now();
  const rows = [];
  for (let k = 0; k < 241; k++) {
    const route = 9_100_000 + k;
    rows.push(req(now - 20 * HOUR + k * 60_000, cc("y@a", { route_id: route, tries: 2 })));
    rows.push(
      req(now - 20 * HOUR + k * 60_000 + 10, {
        ...cc("a@a"),
        route_id: route,
        status: 502,
        err: "Claude Code could not authenticate this account; sign in again in magpie",
        handed_on: true,
      }),
    );
  }
  const d = await view(ledgerOf(rows), "period=7d", accountsMagpie(["a@a", "y@a"]));
  assert.deepEqual(d.now.open.map(pick), [
    { cause: "signedOut", scope: "claude-code/a@a", failed: 0, rescued: 241, ongoing: false },
  ]);
  const g = d.causes.find((x) => x.cause === "signedOut");
  assert.deepEqual([g.rescued, g.messages.length, g.messageTotal, g.messages[0].rescued], [241, 1, 1, 241]);
  assert.equal(d.health.retriedOk, 241);
});

test("criterion 6: an account whose last tries all failed with watch causes is failing until it answers again", async () => {
  const now = Date.now();
  const refused = {
    ...cc("g@a"),
    status: 502,
    err: 'Post "http://127.0.0.1:8000/v1/chat/completions": dial tcp 127.0.0.1:8000: connect: connection refused',
    handed_on: true,
  };
  const run = (n, from) =>
    Array.from({ length: n }, (_, k) => [
      req(from + k * 1000, cc("y@a", { route_id: 9_200_000 + k, tries: 2 })),
      req(from + k * 1000 + 10, { ...refused, route_id: 9_200_000 + k }),
    ]).flat();
  const magpie = accountsMagpie(["g@a", "y@a"]);
  const failing = await view(
    ledgerOf([req(now - 3 * HOUR, cc("g@a")), ...run(14, now - 2 * HOUR)]),
    "period=7d",
    magpie,
  );
  assert.deepEqual(failing.now.open.map(pick), [
    { cause: "failing", scope: "claude-code/g@a", failed: 0, rescued: 14, ongoing: false },
  ]);
  assert.equal(failing.now.open[0].streak, 14);
  // The connection failures still count under their own cause.
  assert.equal(failing.causes.find((g) => g.cause === "connection").rescued, 14);

  const four = await view(ledgerOf(run(4, now - 2 * HOUR)), "period=7d", magpie);
  assert.equal(four.now.open.length, 0);

  const answered = await view(
    ledgerOf([...run(14, now - 2 * HOUR), req(now - HOUR, cc("g@a", { route_id: 9_299_999 }))]),
    "period=7d",
    magpie,
  );
  assert.deepEqual(
    answered.now.resolved.map((a) => [a.cause, a.closed]),
    [["failing", "recovered"]],
  );
  assert.equal(answered.now.open.length, 0);

  // An account cause open on the account says more than its failing.
  const both = await view(
    ledgerOf([...run(14, now - 2 * HOUR), req(now - HOUR, cc("g@a", { status: 403, err: ON_HOLD }))]),
    "period=7d",
    magpie,
  );
  assert.deepEqual(
    both.now.open.map((a) => a.cause),
    ["blocked"],
  );
});

test("criterion 7: a key's blocked model needs the reader at 3 blocks in 24 h or 1 in the last hour, not at 1 four hours ago", async () => {
  const now = Date.now();
  const blocked = (at, o = {}) =>
    req(at, {
      provider: "",
      providerAccount: "",
      rejected: true,
      status: 403,
      err: "model not allowed for the gateway key",
      callerKeyId: "kh",
      callerKeyName: "H",
      model: "",
      req: "claude-fable-5-2",
      ...o,
    });
  const three = await view(
    ledgerOf([blocked(now - 20 * HOUR), blocked(now - 10 * HOUR), blocked(now - 4 * HOUR)]),
    "period=7d",
  );
  assert.deepEqual(
    three.now.open.map((a) => [a.cause, a.scope.kind, a.scope.id, a.scope.name, a.model, a.failed, a.ongoing]),
    [["keySetup", "key", "kh", "H", "claude-fable-5-2", 3, false]],
  );
  const recent = await view(ledgerOf([blocked(now - 20 * 60_000)]), "period=7d");
  assert.deepEqual(
    recent.now.open.map((a) => [a.cause, a.ongoing]),
    [["keySetup", true]],
  );
  const old = await view(ledgerOf([blocked(now - 4 * HOUR)]), "period=7d");
  assert.equal(old.now.open.length, 0);
  assert.deepEqual(
    old.causes.map((g) => [g.cause, g.blocked, g.openItems]),
    [["keySetup", 1, 0]],
  );
  // That key getting that model answered closes it.
  const answered = await view(
    ledgerOf([
      blocked(now - 30 * 60_000),
      req(now - 10 * 60_000, {
        callerKeyId: "kh",
        callerKeyName: "H",
        model: "claude-fable-5-2",
        req: "claude-fable-5-2",
      }),
    ]),
    "period=7d",
  );
  assert.deepEqual([answered.now.open.length, answered.now.resolved.map((a) => a.closed)], [0, ["recovered"]]);
  // Another model of the key is another item, and another key another still.
  const two = await view(
    ledgerOf([
      blocked(now - 30 * 60_000),
      blocked(now - 20 * 60_000, { req: "m2" }),
      blocked(now - 10 * 60_000, { callerKeyId: "kz" }),
    ]),
    "period=7d",
  );
  assert.equal(two.now.open.length, 3);
});

test("an open failing account is found among the causes: those of its failed tries since it began need fixing, name it and come first", async () => {
  const now = Date.now();
  const tries = (err, n, from) =>
    Array.from({ length: n }, (_, k) => req(from + k * 1000, { ...cc("g@a"), status: 502, err, handed_on: true }));
  const refused =
    'Post "http://127.0.0.1:8000/v1/chat/completions": dial tcp 127.0.0.1:8000: connect: connection refused';
  const l = ledgerOf([
    // Before the run, an overload on g@a that y@a's answer for another request does not touch.
    ...tries("Overloaded", 1, now - 5 * HOUR),
    req(now - 4 * HOUR, cc("g@a")),
    ...tries(refused, 4, now - 2 * HOUR),
    ...tries("Service temporarily unavailable", 2, now - HOUR - 30 * 60_000),
    // Another account's connection failures.
    req(now - 3 * HOUR, { ...cc("y@a"), status: 502, err: "API Error: Connection dropped (ECONNRESET)" }),
  ]);
  const magpie = accountsMagpie(["g@a", "y@a"]);
  const d = await view(l, "period=7d", magpie);
  assert.deepEqual(
    d.now.open.map((a) => [a.cause, a.scope.id, a.streak]),
    [["failing", "claude-code/g@a", 6]],
  );
  const id = d.now.open[0].id;
  assert.deepEqual(
    d.causes.map((g) => [g.cause, g.openItems, g.failing]),
    // Both hold the item; the one seen last comes first.
    [
      ["providerError", 1, [id]],
      ["connection", 1, [id]],
    ],
  );
  // Only the tries since the item began count: an overload before an answered try needs nothing.
  const early = await view(
    ledgerOf([...tries("Overloaded", 1, now - 5 * HOUR), req(now - 4 * HOUR, cc("g@a"))]),
    "period=7d",
    magpie,
  );
  assert.deepEqual(
    early.causes.map((g) => [g.cause, g.openItems, g.failing]),
    [["providerError", 0, []]],
  );

  const { buildCopyPacket } = await import("../src/server/views/packet.ts");
  const { viewContext } = await import("../src/server/views/filter.ts");
  const packet = await buildCopyPacket(viewContext(magpie, l, new URLSearchParams("period=7d")));
  const json = JSON.parse(packet.slice(packet.indexOf("```json") + 7, packet.lastIndexOf("```")));
  assert.deepEqual(json.failureCauses[0].accountsKeepFailing, ["Claude Code · g@a"]);
  const summary = withLang("en", () => buildViewportContext({ view: "anomalies", data: d }).summary);
  assert.match(summary, /- Connection dropped \[Fix\] · Account keeps failing: Claude Code · g@a · /);
});

test("a range without failures names the open item from yesterday, which says when it began and last failed", async () => {
  const now = Date.now();
  const evening = new Date(now);
  evening.setDate(evening.getDate() - 1);
  const began = evening.setHours(20, 53, 0, 0);
  const held = (at) => req(at, cc("x@a", { status: 403, err: ON_HOLD, cost: 0 }));
  // Today the caller cancelled a request, and nothing failed.
  const rows = [
    held(began),
    held(began + 23 * 60_000),
    req(now - 1000, cc("y@a", { status: 499, err: "the agent canceled the request", canceled: true })),
  ];
  const d = await view(ledgerOf(rows), "period=today", accountsMagpie(["x@a", "y@a"]));
  assert.deepEqual(
    d.now.open.map((a) => [a.cause, a.failed, a.ongoing]),
    [["blocked", 2, false]],
  );
  assert.deepEqual([d.health.failed, d.health.blocked, d.health.canceled], [0, 0, 1]);
  const day = fmtClock(new Date(began).toISOString()).slice(0, 5);
  const en = withLang("en", () => buildViewportContext({ view: "anomalies", data: d }).summary);
  assert.match(en, /^- 1 request · No failures · 1 open issue from yesterday · Cancelled by the caller 1$/m);
  assert.ok(en.includes(`x@a · Account suspended · From ${day} 20:53 to 21:16 · 2 requests failed · Switch`), en);
  const zh = withLang("zh", () => buildViewportContext({ view: "anomalies", data: d }).summary);
  assert.ok(zh.includes("没有失败 · 昨天的 1 件事仍需处理 · 调用方取消 1"), zh);
  assert.ok(zh.includes(`${day} 20:53 至 21:16`), zh);
});

test("an item's time reads since when while it goes on, else from its first failure to its last, each day's date once and today's none", () =>
  withLang("en", () => {
    const now = new Date(2026, 11, 5, 6, 16).getTime();
    const at = (day, hour, minute) => new Date(2026, 11, day, hour, minute).toISOString();
    const when = (first, last, ongoing = false, dateToday = false) =>
      itemWhenText({ ongoing, first, last }, { now, dateToday });
    assert.equal(when(at(4, 20, 53), at(5, 6, 10), true), "Since 12-04 20:53");
    assert.equal(when(at(4, 20, 53), at(4, 21, 16)), "From 12-04 20:53 to 21:16");
    assert.equal(when(at(4, 20, 53), at(5, 1, 10)), "From 12-04 20:53 to 12-05 01:10");
    assert.equal(when(at(5, 0, 53), at(5, 1, 10)), "From 00:53 to 01:10");
    assert.equal(when(at(5, 0, 53), at(5, 0, 53)), "At 00:53");
    assert.equal(when(at(5, 0, 53), at(5, 1, 10), false, true), "From 12-05 00:53 to 01:10");
  }));

test("the open items a range without failures names carry the day of their last failure unless it is today or differs", () =>
  withLang("en", () => {
    const now = new Date(2026, 11, 5, 6, 16).getTime();
    const at = (day, hour) => ({ last: new Date(2026, 11, day, hour).toISOString() });
    assert.equal(openIssuesText([at(4, 21)], now), "1 open issue from yesterday");
    assert.equal(openIssuesText([at(4, 21), at(4, 23)], now), "2 open issues from yesterday");
    assert.equal(openIssuesText([at(5, 1)], now), "1 open issue");
    assert.equal(openIssuesText([at(2, 21), at(2, 22)], now), "2 open issues from 12-02");
    assert.equal(openIssuesText([at(4, 21), at(5, 1)], now), "2 open issues");
    assert.equal(openIssuesText([], now), "");
  }));

/** A request gateway key H was blocked from model claude-fable-5-2 at `at`. */
const keyBlock = (at) =>
  req(at, {
    provider: "",
    providerAccount: "",
    rejected: true,
    status: 403,
    err: "model not allowed for the gateway key",
    callerKeyId: "kh",
    callerKeyName: "H",
    model: "",
    req: "claude-fable-5-2",
  });
/** `n` blocks a second apart from `from`. */
const keyBlocks = (n, from) => Array.from({ length: n }, (_, k) => keyBlock(from + k * 1000));
const resolvedOf = (d) => d.now.resolved.map((a) => [a.cause, a.closed, a.failed + a.rescued]);
/** A time as the answer's stamps carry it, to the second. */
const stamped = (ms) => Math.floor(ms / 1000) * 1000;

test("criterion 7: three blocks 30 h ago and one 4 h ago open nothing, and the three read as resolved, quiet since 6 h ago", async () => {
  const now = Date.now();
  const d = await view(ledgerOf([...keyBlocks(3, now - 30 * HOUR), keyBlock(now - 4 * HOUR)]), "period=7d");
  assert.deepEqual(d.now.open, []);
  assert.deepEqual(resolvedOf(d), [["keySetup", "quiet", 3]]);
  const [item] = d.now.resolved;
  assert.equal(Date.parse(item.closedAt), stamped(now - 6 * HOUR + 2000));
  // The block 4 h ago came since, so the item is said to have stopped after its own last block.
  assert.equal(Date.parse(item.last), stamped(now - 30 * HOUR + 2000));
  const summary = withLang("en", () => buildViewportContext({ view: "anomalies", data: d }).summary);
  assert.ok(summary.includes(`Blocked by key settings · No block for 24 h after ${fmtClock(item.last)}`), summary);
});

test("criterion 7: three blocks 5 days ago and one 4 h ago open nothing, and one block 4 h ago alone opens nothing", async () => {
  const now = Date.now();
  const days = await view(ledgerOf([...keyBlocks(3, now - 5 * DAY), keyBlock(now - 4 * HOUR)]), "period=7d");
  assert.deepEqual([days.now.open, days.now.resolved], [[], []]);
  const one = await view(ledgerOf([keyBlock(now - 4 * HOUR)]), "period=7d");
  assert.deepEqual([one.now.open, one.now.resolved], [[], []]);
});

test("criterion 7: a key blocked at a slow, steady rate stays one open item from its first block, each within a day of the one before, until a day without a block", async () => {
  const now = Date.now();
  const at = (hours) => ledgerOf(hours.map((h) => keyBlock(now - h * HOUR)));
  const steady = await view(at([40, 30, 20, 4]), "period=7d");
  assert.deepEqual(
    steady.now.open.map((a) => [a.cause, a.failed, Date.parse(a.first)]),
    [["keySetup", 4, stamped(now - 40 * HOUR)]],
  );
  // Three within a day open it; it stays open while no day has passed since its last block.
  const waiting = await view(at([40, 30, 20]), "period=7d");
  assert.deepEqual(
    waiting.now.open.map((a) => [a.cause, a.failed]),
    [["keySetup", 3]],
  );
  const quiet = await view(at([50, 40, 30]), "period=7d");
  assert.deepEqual([quiet.now.open, resolvedOf(quiet)], [[], [["keySetup", "quiet", 3]]]);
});

test("criterion 6: five refused connections 3 days ago and one 2 h ago leave no account failing; a run a day back reads as resolved, and five more make a new item", async () => {
  const now = Date.now();
  const refused = {
    ...cc("g@a"),
    status: 502,
    err: 'Post "http://127.0.0.1:8000/v1/chat/completions": dial tcp 127.0.0.1:8000: connect: connection refused',
  };
  const tries = (n, from) => Array.from({ length: n }, (_, k) => req(from + k * 1000, refused));
  const magpie = accountsMagpie(["g@a"]);

  const later = await view(ledgerOf([...tries(5, now - 3 * DAY), ...tries(1, now - 2 * HOUR)]), "period=7d", magpie);
  assert.deepEqual([later.now.open, later.now.resolved], [[], []]);

  const quiet = await view(ledgerOf([...tries(5, now - 30 * HOUR), ...tries(1, now - 2 * HOUR)]), "period=7d", magpie);
  assert.deepEqual(quiet.now.open, []);
  assert.deepEqual(resolvedOf(quiet), [["failing", "quiet", 5]]);
  const summary = withLang("en", () => buildViewportContext({ view: "anomalies", data: quiet }).summary);
  assert.ok(
    summary.includes(`Account keeps failing · No failure for 24 h after ${fmtClock(quiet.now.resolved[0].last)}`),
    summary,
  );

  const again = await view(ledgerOf([...tries(5, now - 3 * DAY), ...tries(5, now - 2 * HOUR)]), "period=7d", magpie);
  assert.deepEqual(
    again.now.open.map((a) => [a.cause, a.failed, a.streak, Date.parse(a.first)]),
    [["failing", 5, 5, stamped(now - 2 * HOUR)]],
  );

  // Five tries each within a day of the one before are a run, open from the first until a day without a try.
  const steady = await view(
    ledgerOf([44, 34, 24, 14, 4].flatMap((h) => tries(1, now - h * HOUR))),
    "period=7d",
    magpie,
  );
  assert.deepEqual(
    steady.now.open.map((a) => [a.cause, a.failed, a.streak, Date.parse(a.first)]),
    [["failing", 5, 5, stamped(now - 44 * HOUR)]],
  );
  const stopped = await view(
    ledgerOf([54, 44, 34, 30, 25].flatMap((h) => tries(1, now - h * HOUR))),
    "period=7d",
    magpie,
  );
  assert.deepEqual([stopped.now.open, resolvedOf(stopped)], [[], [["failing", "quiet", 5]]]);
});

/* ------------------------------ The rest of the page ------------------------------ */

/** Failures of every kind across two keys, today. */
function mixed(now) {
  return [
    req(now - 50 * 60_000, { status: 502, err: "API Error: Connection dropped (ECONNRESET)", session: "s1" }),
    req(now - 49 * 60_000, { status: 502, err: "API Error: Connection dropped (ECONNRESET)", callerKeyId: "k2" }),
    req(now - 48 * 60_000, { status: 503, err: "Service temporarily unavailable (request 41)" }),
    req(now - 47 * 60_000, { status: 503, err: "Service temporarily unavailable (request 42)", handed_on: true }),
    req(now - 46 * 60_000, { status: 404, err: "unknown model", provider: "", rejected: true }),
    req(now - 45 * 60_000, { status: 499, err: "the agent canceled the request", canceled: true }),
    req(now - 44 * 60_000, { status: 400, err: "Prompt is too long" }),
    req(now - 43 * 60_000, { tries: 2 }),
    req(now - 42 * 60_000),
  ];
}

test("criterion 10: the health figures are the sums over the causes, and a cause's log holds its requests and tries", async (ctx) => {
  atNoon(ctx);
  const now = Date.now();
  const l = ledgerOf(mixed(now));
  const d = await view(l, "period=today");
  const sum = (k) => d.causes.reduce((a, g) => a + g[k], 0);
  assert.deepEqual(
    [d.health.failed, d.health.blocked, d.health.canceled],
    [sum("failed"), sum("blocked"), sum("canceled")],
  );
  assert.deepEqual([d.health.requests, d.health.failed, d.health.blocked, d.health.canceled], [7, 4, 1, 1]);
  assert.equal(d.health.failureRate, 4 / 7);
  assert.equal(d.health.retriedOk, 1);
  assert.equal(
    d.health.trend.reduce((a, b) => a + b.failed, 0),
    d.health.failed,
  );
  assert.equal(
    d.health.trend.reduce((a, b) => a + b.blocked, 0),
    d.health.blocked,
  );
  for (const g of d.causes) {
    const one = await view(l, `period=today&cause=${g.cause}&records=1`);
    assert.equal(one.cause, g.cause);
    assert.equal(one.shownTotal, g.failed + g.blocked + g.canceled + g.rescued, g.cause);
    assert.ok(one.events.every((e) => e.cause === g.cause));
    assert.equal(
      g.series.reduce((a, b) => a + b, 0),
      one.shownTotal,
    );
  }
  // A message's link narrows the log to it: the two overloads differ only in a number.
  const pe = d.causes.find((g) => g.cause === "providerError");
  assert.deepEqual(
    pe.messages.map((m) => [m.count, m.rescued]),
    [[2, 1]],
  );
  const msg = await view(l, `period=today&msg=${encodeURIComponent(pe.messages[0].id)}&records=1`);
  assert.equal(msg.shownTotal, 2);
  assert.deepEqual(
    msg.events.map((e) => [e.status, e.rescued === true]),
    [
      [503, true],
      [503, false],
    ],
  );
});

test("causes come in the page's order: open items first, then watch, then fixes no longer happening, then the calm ones, each with its advice", async () => {
  const now = Date.now();
  const rows = [
    ...mixed(now),
    ...banRows(now),
    req(now - 3 * DAY, { status: 502, err: "Not logged in · Please run /login", providerAccount: "old@a" }),
    req(now - 2 * DAY, { providerAccount: "old@a" }),
  ];
  const d = await view(ledgerOf(rows), "period=7d", accountsMagpie(["x@a", "y@a"]));
  assert.deepEqual(
    d.causes.map((g) => [g.cause, g.advice, g.openItems]),
    [
      ["blocked", "fix", 1],
      ["providerError", "watch", 0],
      ["connection", "watch", 0],
      ["clientSetup", "fix", 0],
      ["signedOut", "fix", 0],
      ["badRequest", "none", 0],
      ["canceled", "none", 0],
    ],
  );
  const c = d.causes.find((g) => g.cause === "connection");
  assert.deepEqual(
    [c.accounts.top.map((x) => x.id), c.keys.top.map((x) => x.id).sort(), c.keys.n, c.models.top.map((x) => x.id)],
    [["claude/x@a"], ["k1", "k2"], 2, ["m1"]],
  );
});

test("every failed request Requests & sessions lists is in the failures log for the same range and filters", async () => {
  const now = Date.now();
  const l = ledgerOf([
    ...mixed(now),
    ...banRows(now),
    req(now - 30 * 60_000, { status: 401, err: "", callerKeyId: "k2" }),
  ]);
  for (const q of [
    "period=today",
    "period=today&callerKey=k2",
    "period=7d&model=m1",
    "period=today&account=claude-code%2Fx%40a",
  ]) {
    const records = (await build(stubMagpie(), l, "requests", new URLSearchParams(`${q}&mode=records&sort=recent`)))
      .data.records;
    const failed = records.filter((r) => r.kind !== "ok" && (r.kind !== "retried" || r.status >= 400 || r.message));
    const log = await view(l, `${q}&records=1`);
    const key = (e) => `${e.t}|${e.status}|${e.account}|${e.message}`;
    assert.deepEqual(log.events.map(key).sort(), failed.map(key).sort(), q);
    assert.equal(log.shownTotal, failed.length, q);
  }
});

test("requests another model answered are counted by the range and filters, a try handed on not among them", async () => {
  const now = Date.now() - HOUR;
  const other = { model: "opus", served: "gpt", swapped: true };
  const l = ledgerOf([
    req(now, other),
    req(now + 1000, { ...other, callerKeyId: "k2" }),
    req(now + 2000, { ...other, handed_on: true, status: 500, err: "boom" }),
    req(now + 3000, { model: "opus", served: "opus-20260101" }),
  ]);
  assert.equal((await view(l, "period=7d")).health.answeredByOther, 2);
  assert.equal((await view(l, "period=7d&callerKey=k2")).health.answeredByOther, 1);
  const { records } = (await build(stubMagpie(), l, "requests", new URLSearchParams("period=7d&mode=records"))).data;
  assert.deepEqual(
    records.map((r) => r.served),
    [undefined, "gpt", "gpt", "gpt"],
  );
});

test("the answer sends no issue groups: folded, the log's newest 8; open, a page; each row with its cause and session", async () => {
  const now = Date.now() - HOUR;
  const l = ledgerOf([
    req(now - 20_000, { status: 500, err: "boom", session: "sess-a" }),
    ...Array.from({ length: 9 }, (_, i) => req(now - 9000 + i * 1000, { status: 500, err: "boom" })),
  ]);
  const folded = await view(l, "period=7d&kind=retried&group=%5B%5D");
  for (const gone of ["kind", "counts", "tries", "groups", "groupTotal", "group", "groupParts", "trend"])
    assert.ok(!(gone in folded), gone);
  assert.deepEqual(Object.keys(folded.health).sort(), [
    "answeredByOther",
    "blocked",
    "bucket",
    "canceled",
    "failed",
    "failureRate",
    "prev",
    "requests",
    "retriedOk",
    "trend",
  ]);
  assert.equal(folded.records, false);
  assert.equal(folded.events.length, 8);
  assert.equal(folded.shownTotal, 10);
  assert.ok(folded.events.every((e) => e.cause === "providerError" && e.session === ""));

  const open = await view(l, "period=7d&records=1");
  assert.equal(open.events.length, 10);
  assert.deepEqual(
    open.events.slice(-2).map((e) => e.session),
    ["", "sess-a"],
  );
  assert.deepEqual(open.events.slice(0, 8), folded.events);
  assert.equal(open.causes[0].messages.length, 1);
});

test("a cause lists its 5 most frequent messages and counts the rest", async () => {
  const now = Date.now() - HOUR;
  const rows = [];
  for (let m = 0; m < 7; m++) {
    for (let k = 0; k <= m; k++)
      rows.push(req(now - (m * 10 + k) * 1000, { status: 503 + (m % 2), err: `overloaded zone-${"abcdefg"[m]}` }));
  }
  const d = await view(ledgerOf(rows), "period=7d");
  const [g] = d.causes;
  assert.equal(g.cause, "providerError");
  assert.deepEqual(
    g.messages.map((m) => m.count),
    [7, 6, 5, 4, 3],
  );
  assert.equal(g.messageTotal, 7);
});

test("the failure rate is compared with the previous period, which a range without one leaves out", async () => {
  const now = Date.now();
  const l = ledgerOf([
    req(now - 8 * DAY, { status: 500, err: "x" }),
    req(now - 8 * DAY + 1000),
    req(now - HOUR, { status: 500, err: "x" }),
    ...Array.from({ length: 9 }, (_, k) => req(now - HOUR + (k + 1) * 1000)),
  ]);
  const week = await view(l, "period=7d");
  assert.deepEqual(week.health.prev, { label: t("Previous 7d"), failureRate: 0.5 });
  assert.equal(week.health.failureRate, 0.1);
  assert.equal((await view(l, "period=all")).health.prev, null);
});

test("the copied packet and the AI's usage tool carry the needs-you items and the causes, not the issue groups", async () => {
  const now = Date.now();
  const l = ledgerOf([...mixed(now), ...banRows(now)]);
  const magpie = accountsMagpie(["x@a", "y@a"]);
  const res = await build(magpie, l, "anomalies", new URLSearchParams("period=7d"));
  assert.equal(res.data.now.open[0].cause, "blocked");
  const { buildCopyPacket } = await import("../src/server/views/packet.ts");
  const { viewContext } = await import("../src/server/views/filter.ts");
  const packet = await buildCopyPacket(viewContext(magpie, l, new URLSearchParams("period=7d")));
  const json = JSON.parse(packet.slice(packet.indexOf("```json") + 7, packet.lastIndexOf("```")));
  assert.ok(!("topProblems" in json));
  assert.deepEqual(
    json.needsYou.map((a) => [a.cause, a.who, a.triesHandedOn]),
    [[CAUSES.blocked.label, "Claude Code · x@a", 1]],
  );
  assert.equal(json.failureCauses[0].cause, CAUSES.blocked.label);
});
