// What this plugin relies on in magpie's answers: the JSON names of the fields it reads, as magpie's
// Go structs declare them, and the counting rules of magpie's usage totals (internal/usage:
// Totals.count and add, Record.Failed and Canceled, Record.IsRejected and IsProbe). The cases of
// magpie's own tests are ported as request pages built with synthetic values, read through the
// plugin's client, ledger and analysis view, and compared with the totals magpie gives such a page.
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { build } from "../src/server/build.ts";
import { Magpie } from "../src/server/magpie.ts";
import { localDate as dateBy, LOCAL_CLOCK } from "../src/server/util.ts";
import { ledgerOf, stubMagpie } from "./fixtures.mjs";

/** magpie's date `offset` days after `now` by this process's clock, which a ledger keeps until it reads magpie's. */
const localDate = (offset = 0, now = Date.now()) => dateBy(offset, now, LOCAL_CLOCK);

const names = (s) => s.split(" ");

// usage.Record (internal/usage/usage.go), usage.Row (internal/usage/ledger.go) and usageapi.Row
// (internal/usageapi/usageapi.go), which make one row of GET /v1/magpie/usage/requests.
const REQUEST_ROW = names(
  "operation route_id t agent provider host providerKeyId providerKeyName providerAccount callerKeyId callerKeyName " +
    "callerIssuerId session_provider session_account session_official_login model req served wire upstream in out " +
    "cache_read cache_write cache_write_1h cache_unknown reasoning effort tier_asked tier_sent tier_served ms ttft_ms " +
    "first_text_ms compaction first_reasoning_ms reasoning_hidden sent_ms own_ms masking_ms retried_ms queued_ms flow_ms " +
    "status err err_type rid response_id ep stop session native_session subagent parent_agent rejected tries handed_on " +
    "up_bytes plain_bytes down_bytes image_files_saved image_files up_parts ws kind via archive computer source cost " +
    "credits client_ip client_fwd session_role priced swapped routed client callerKeyLabel agentName icon providerName " +
    "access pricing_model computerName canceled signed_in",
);
const UP_PARTS = names("system tools images");
// usage.Totals (internal/usage/usage.go)
const TOTALS = names(
  "calls errors retried canceled loops input output cache_read cache_write cache_write_1h cache_unknown " +
    "cache_unknown_calls reasoning cost unpriced credits credited timed ttft_ms decode_ms decode_out decode_n floor_out " +
    "floor_ms floor_n rates up_bytes down_bytes image_files_saved up_calls up_measured up_system up_tools up_images",
);
// usage.SeriesPoint: usage.Point (label, time and Totals) and by
const SERIES_POINT = [...names("label time by"), ...TOTALS];
// usageapi.Ledger, with usage.Totals inline
const REQUESTS_PAGE = [
  ...names(
    "callerKeys period rows offset total bucket series by chartBy day provider through direct reported agents " +
      "providers purposes accounts computers speeds provider_speeds speed_min big_write tools",
  ),
  ...TOTALS,
];
// provider.Quota and provider.QuotaSpan (internal/provider/quotas.go), provider.WindowHolds
// (window_holds.go); the reset credits as the live /v1/magpie/quotas names them
const QUOTA = names(
  "provider name kind plan user windows balance balanceSplit sharedBalance error asOf readDeferred readWhenAsked " +
    "readError readAt until renew resets resetsUsed actions lastServedAt last from alias seat",
);
const QUOTA_WINDOW = names(
  "unlimited name used remaining resetsAt display text lane amount limit unit pool runsOutAt runsOut outlasts balance " +
    "spent spentSince holds holdsWhy aside group",
);
const WINDOW_HOLDS = names("tokens cost baseCost priced used calls cacheRead cacheWrite routed since prevAt");
const RESET_CREDITS = names("count until each id");
// provider.ResetUse (internal/provider/codex_resets_used.go)
const RESET_USE = names("user at why windows");
// GET /v1/magpie/quotas/history, as the live magpie names it
const QUOTA_HISTORY = names("provider user lines");
const QUOTA_HISTORY_LINE = names("name points");
const QUOTA_HISTORY_POINT = names("at left start resetsAt");
// the account list of GET /v1/magpie/accounts (internal/gateway/accounts_list.go)
const ACCOUNT = names("provider providerName id pin kind label user plan on models");
// access.Key (internal/access/access.go) with what keyRow adds (internal/gui/caller_keys.go), and
// budget.Status and budget.Spending (internal/budget/budget.go)
const GATEWAY_KEY = names(
  "id name off lan secret masked limit moreLimits models aliases accounts mcp quotas readOnly browser admin memory " +
    "expires issuer issues maxConcurrency maxSessions serviceTier redact routing used usedAll spend",
);
const KEY_LIMIT = names(
  "period days hours start reset calls tokens cost unpriced inFlight reserved reservedCost tokenLimit costLimit " +
    "cacheReads models tokensLeft costLeft spent account accountWindow resetUnknown usedPct accountUsed " +
    "accountUsedUnknown stopped",
);
const KEY_SPEND = names("calls tokens cost unpriced");
const GATEWAY_KEYS = names("keys accountNames accountGroups");

const MAGPIE_TS = fs.readFileSync(new URL("../src/server/magpie.ts", import.meta.url), "utf8");

/** The members of one of magpie.ts's response interfaces, with the names inside an inline object type. */
function declared(name) {
  const body = new RegExp(`export interface ${name} \\{\\n([\\s\\S]*?)\\n\\}`).exec(MAGPIE_TS)?.[1];
  assert.ok(body, `interface ${name} in magpie.ts`);
  const members = {};
  for (const [, field, type] of body.matchAll(/^ {2}(\w+)\??: (.*);$/gm)) {
    members[field] = [...type.matchAll(/(\w+)\??:/g)].map((m) => m[1]);
  }
  return members;
}

test("every field the plugin reads from magpie's answers is one magpie's Go structs send", () => {
  const cases = [
    ["RawRequestRow", REQUEST_ROW, { up_parts: UP_PARTS }],
    ["SeriesPoint", SERIES_POINT],
    ["RequestsResponse", REQUESTS_PAGE],
    ["QuotaWindow", QUOTA_WINDOW, { holds: WINDOW_HOLDS }],
    ["QuotaEntry", QUOTA, { resets: RESET_CREDITS, resetsUsed: RESET_USE }],
    ["QuotasResponse", ["data"]],
    ["QuotaHistoryPoint", QUOTA_HISTORY_POINT],
    ["QuotaHistoryEntry", QUOTA_HISTORY, { lines: [...QUOTA_HISTORY_LINE] }],
    ["QuotasHistoryResponse", ["data"]],
    ["AccountRecord", ACCOUNT],
    ["AccountsResponse", ["data"]],
    ["GatewayKeyLimit", KEY_LIMIT],
    ["GatewayKeyRecord", GATEWAY_KEY, { spend: KEY_SPEND }],
    ["GatewayKeysResponse", GATEWAY_KEYS],
  ];
  for (const [name, sent, nested = {}] of cases) {
    const members = declared(name);
    for (const [field, inner] of Object.entries(members)) {
      assert.ok(sent.includes(field), `${name}.${field} is not in magpie's answer`);
      for (const f of inner) {
        assert.ok(nested[field]?.includes(f), `${name}.${field}.${f} is not in magpie's answer`);
      }
    }
  }
});

/** A row as magpie lists it, at `s` seconds past noon yesterday; the values are synthetic. */
const row = (s, fields) => ({
  t: new Date(`${localDate(-1)}T12:00:${String(s).padStart(2, "0")}`).toISOString(),
  agent: "claude",
  agentName: "Claude",
  icon: "",
  provider: "p",
  providerName: "P",
  model: "m",
  in: 0,
  out: 0,
  cache_read: 0,
  cache_write: 0,
  ms: 10,
  status: 200,
  cost: 0,
  priced: true,
  ...fields,
});

/** The plugin's client reading a page of these rows from a magpie that answers them. */
async function readPage(rows) {
  const page = { rows, offset: 0, total: rows.length, bucket: "hour", series: [] };
  const magpie = new Magpie({
    localAddr: "127.0.0.1:9",
    get: async () => ({ status: 200, text: JSON.stringify(page) }),
  });
  return (await magpie.page(`${localDate(-1)}..${localDate(-1)}`)).rows;
}

/** The plugin's totals of the day under `filters`, by the names of magpie's Totals. */
async function pluginTotals(rows, filters = {}) {
  const l = ledgerOf(await readPage(rows));
  const q = new URLSearchParams({ period: "custom", from: localDate(-1), to: localDate(-1), ...filters });
  const { total } = (await build(stubMagpie(), l, "analysis", q)).data;
  return {
    calls: total.calls,
    errors: total.errors,
    retried: total.retriedOk,
    canceled: total.canceled,
    input: total.input,
    output: total.output,
    cache_read: total.cacheRead,
    cache_write: total.cacheWrite,
    cost: Math.round(total.cost * 1e6) / 1e6,
    unpriced: total.unpriced,
  };
}

/** magpie's totals of a page: those named, and 0 for the rest. */
const magpieTotals = (sums) => ({
  calls: 0,
  errors: 0,
  retried: 0,
  canceled: 0,
  input: 0,
  output: 0,
  cache_read: 0,
  cache_write: 0,
  cost: 0,
  unpriced: 0,
  ...sums,
});

const AGENT_CANCELED = "the agent canceled the request";

test("requests, not tries: a try handed on is no request and no failure but its tokens count, and an answer after a failed try is retried (TestRequestsCountedOnceWithTheirRetries)", async () => {
  // magpie marks the tries handed on, also those logged before it wrote handed_on, and the tries of
  // the answer that ends their request.
  const rows = [
    row(1, {
      provider: "yylx",
      in: 10,
      status: 400,
      err: "content blocked by the safety filter",
      route_id: 101,
      handed_on: true,
      cost: 0.0004,
    }),
    row(2, { provider: "b", in: 10, out: 5, route_id: 101, tries: 2, cost: 0.0009 }),
    row(3, {
      agent: "codex",
      provider: "a",
      in: 20,
      status: 400,
      err: "refused",
      route_id: 102,
      handed_on: true,
      cost: 0.0008,
    }),
    row(4, { agent: "codex", provider: "c", in: 20, out: 7, route_id: 102, tries: 3, cost: 0.0013 }),
    row(5, { agent: "codex", provider: "a", status: 502, err: "bad gateway", route_id: 103, tries: 2 }),
    row(6, { agent: "codex", provider: "a", in: 1, out: 1, route_id: 104, cost: 0.0001 }),
    row(7, { agent: "codex", provider: "a", status: 429 }),
  ];
  assert.deepEqual(
    await pluginTotals(rows),
    magpieTotals({ calls: 5, errors: 2, retried: 2, input: 61, output: 13, cost: 0.0035 }),
  );
  // The filters magpie's request page shares with the plugin.
  assert.deepEqual(
    await pluginTotals(rows, { agent: "codex" }),
    magpieTotals({ calls: 4, errors: 2, retried: 1, input: 41, output: 8, cost: 0.0022 }),
  );
  assert.deepEqual(
    await pluginTotals(rows, { provider: "a" }),
    magpieTotals({ calls: 3, errors: 2, input: 21, output: 1, cost: 0.0009 }),
  );
});

test("a request a fallback answered is retried, and one its agent canceled after a failed try is canceled, not retried (TestFailedKeepsRequestsAFallbackAnswered)", async () => {
  const rows = [
    row(1, { provider: "good", model: "m2", req: "bad/m1", in: 5, out: 2, route_id: 1, tries: 2 }),
    row(2, { provider: "good", model: "m2", req: "bad/m1", in: 5, out: 2, route_id: 2 }),
    row(3, { provider: "bad", model: "m1", in: 5, status: 429, err: "rate limited", route_id: 3, handed_on: true }),
    row(4, { provider: "good", model: "m2", in: 5, out: 2, route_id: 3, tries: 2 }),
    row(5, { provider: "bad", model: "m1", status: 429, err: "rate limited", route_id: 4 }),
    row(6, {
      provider: "good",
      model: "m2",
      status: 499,
      err: AGENT_CANCELED,
      err_type: "agent_canceled",
      canceled: true,
      route_id: 5,
      tries: 2,
    }),
  ];
  assert.deepEqual(
    await pluginTotals(rows),
    magpieTotals({ calls: 5, errors: 1, retried: 2, canceled: 1, input: 20, output: 6 }),
  );
});

/** The rows of TestAgentCanceledIsNoFailure as magpie lists them, but for magpie's own limit. */
const canceledRows = () => [
  row(1, {
    agent: "claude-desktop",
    status: 499,
    err: AGENT_CANCELED,
    canceled: true,
    ms: 25000,
    ttft_ms: 1300,
    route_id: 1,
  }),
  row(2, {
    agent: "claude-desktop",
    status: 499,
    err: AGENT_CANCELED,
    canceled: true,
    tries: 2,
    ms: 9000,
    route_id: 2,
  }),
  row(4, {
    agent: "claude-desktop",
    status: 400,
    err: "Copilot: unsupported beta header(s): tool-search-tool-2025-10-19",
    route_id: 4,
  }),
  row(5, { agent: "claude-desktop", ttft_ms: 900, first_text_ms: 950, ms: 5000, out: 400, route_id: 5 }),
  // logged with its error type, it is the agent's cancel whatever its message says
  row(6, {
    agent: "codex",
    status: 499,
    err: "the client went away",
    err_type: "agent_canceled",
    canceled: true,
    route_id: 6,
  }),
];

test("a request its agent canceled is neither failed nor answered, and no first-token time is read from it (TestAgentCanceledIsNoFailure)", async () => {
  const rows = canceledRows();
  assert.deepEqual(await pluginTotals(rows), magpieTotals({ calls: 5, errors: 1, canceled: 3, output: 400 }));
  const l = ledgerOf(await readPage(rows));
  const q = new URLSearchParams({ period: "custom", from: localDate(-1), to: localDate(-1) });
  assert.equal((await build(stubMagpie(), l, "analysis", q)).data.total.avgTtft, 900);
});

// magpie's Record.Canceled: a 499 is a cancel only with the error type agent_canceled or the
// agent's cancel message, which the page marks `canceled`.
test("a request magpie's own limit ended with 499 is a failure, not a cancel (TestAgentCanceledIsNoFailure, sideLimit)", async () => {
  const sideLimit = row(3, {
    agent: "claude-desktop",
    status: 499,
    err: "magpie stopped waiting: its search had no answer in 2m0s",
    route_id: 3,
  });
  assert.deepEqual(
    await pluginTotals([...canceledRows(), sideLimit]),
    magpieTotals({ calls: 6, errors: 2, canceled: 3, output: 400 }),
  );
});

test("magpie's own calls, MCP tool calls and search asks are listed but counted nowhere, even under a filter that keeps them alone (TestProbeRowsListedNotCounted)", async () => {
  const rows = [
    row(1, { provider: "anthropic", model: "claude-opus-5-5", in: 1000, out: 100, cost: 0.0075 }),
    row(2, {
      agent: "magpie",
      provider: "relay",
      providerAccount: "me",
      model: "gpt-9",
      ep: "/v1/chat/completions",
      status: 401,
      ms: 120,
      err: "unauthorized",
      source: "probe",
      kind: "test",
    }),
    row(3, {
      agent: "magpie",
      provider: "relay",
      ep: "GET /v1/models",
      status: 502,
      ms: 30,
      err: "bad gateway",
      source: "probe",
      kind: "list",
    }),
    row(4, { provider: "relay", source: "mcp", kind: "mcp", in: 50, out: 5, cost: 0.0002 }),
    row(5, { provider: "relay", source: "search", in: 7, cost: 0.0001 }),
  ];
  assert.deepEqual(await pluginTotals(rows), magpieTotals({ calls: 1, input: 1000, output: 100, cost: 0.0075 }));
  assert.deepEqual(await pluginTotals(rows, { provider: "relay" }), magpieTotals({}));
});

test("unpriced counts the tries with tokens but no price, whose cost is left out; rows turned away are in no sum", async () => {
  const rows = [
    row(1, { in: 10, out: 5, cost: 0.01 }),
    row(2, { in: 20, out: 2, priced: false }),
    row(3, { in: 5, status: 429, err: "rate limited", route_id: 9, handed_on: true, priced: false }),
    row(4, { in: 5, out: 1, route_id: 9, tries: 2, cost: 0.002 }),
    row(5, { status: 500, err: "internal error", priced: false }),
    // turned away by magpie's own limit, and refused before any provider was picked
    row(6, { provider: "q", status: 429, err: "too many requests", rejected: true }),
    row(7, { provider: "", status: 401, err: "invalid gateway key" }),
  ];
  assert.deepEqual(
    await pluginTotals(rows),
    magpieTotals({ calls: 4, errors: 1, retried: 1, input: 40, output: 8, cost: 0.012, unpriced: 2 }),
  );
});
