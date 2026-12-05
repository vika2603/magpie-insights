// Real headless-Chrome CDP end-to-end regression suite for magpie-insights.
// Covers: Desktop & Mobile viewports, Dark & Light themes, all 7 views, popovers,
// Floating AI dock streaming, Settings modal, and Remote Sandboxed Iframe (Origin: null)
// in both CORS-allowed (Cloudflare Access SameSite=None) and CORS-blocked fallback modes.
import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import zlib from "node:zlib";
import { ConfigStore } from "../../src/server/config.ts";
import { withLang } from "../../src/server/lang.ts";
import { Ledger } from "../../src/server/ledger.ts";
import type { AccountRecord, Magpie, RawRequestRow } from "../../src/server/magpie.ts";
import { createServer } from "../../src/server/server.ts";
import { panelFigures, parsePageQuery, planWriteAction } from "../../src/server/tools/index.ts";
import { dayStart, LOCAL_CLOCK } from "../../src/server/util.ts";
import { dayOptions } from "../../src/server/views/filter.ts";
import { FILTERS } from "../../src/shared/constants.ts";
import { filterValueOf } from "../../src/shared/filters.ts";
import { fmtClock, fmtCount, fmtMetric, fmtMoney } from "../../src/shared/format.ts";
import type { HubEvent, NeedItem } from "../../src/shared/hub.ts";
import { eventLink, needLink } from "../../src/shared/hubText.ts";
import { ZH } from "../../src/shared/i18n-zh.ts";
import { threadNeeds } from "../../src/shared/needs.ts";
import type { AiThreadSummary } from "../../src/shared/types.ts";
import { type AccountsFixture, makeAccountsFixture, ROUTE_BASE, ROUTE_END } from "./accounts-fixture.ts";

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  // Set by GitHub's Ubuntu runner image.
  process.env.CHROME_BIN,
  // Where GitHub's macOS runner image installs Chrome; it sets no variable for it.
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].filter((p): p is string => Boolean(p));

function findChrome(): string {
  for (const p of CHROME_CANDIDATES) {
    if (fs.existsSync(p)) return p;
  }
  return "";
}

/** An Etc/GMT zone in which it is now between 12:00 and 13:00. */
function middayZone(): string {
  const east = ((12 - new Date().getUTCHours() + 36) % 24) - 12;
  return `Etc/GMT${east > 0 ? "-" : "+"}${Math.abs(east)}`;
}

// The views show today by default, and the tests take the mock rows and the failures they add, up to
// about three and a half hours before now, to be of today; one also picks a range of the hours since
// midnight less one that holds every mock row. The suite therefore runs in a zone where it is midday
// whatever the time it is started at: this process and the Chrome it starts read TZ, and the local
// clock is read on each use, not when the modules load.
process.env.TZ = middayZone();

function makeMockRows(): RawRequestRow[] {
  const now = Date.now();
  const hour = 3600_000;
  return [
    {
      t: new Date(now - 10 * 60_000).toISOString(),
      route_id: 1001,
      agent: "claude",
      agentName: "Claude Code",
      provider: "anthropic",
      providerName: "Anthropic",
      providerAccount: "acct-alpha@example.com",
      access: "oauth",
      callerKeyId: "k1",
      callerKeyName: "team-alpha",
      model: "claude-opus-5-5",
      req: "claude-opus-5-5",
      effort: "high",
      ep: "/v1/messages",
      session: "sess-alpha-01",
      stop: "end_turn",
      in: 12000,
      out: 1800,
      cache_read: 95000,
      cache_write: 6000,
      reasoning: 400,
      cost: 0.42,
      priced: true,
      status: 200,
      ms: 4200,
      ttft_ms: 820,
    },
    {
      t: new Date(now - 35 * 60_000).toISOString(),
      route_id: 1002,
      agent: "codex",
      agentName: "Codex",
      provider: "openai",
      providerName: "OpenAI",
      providerAccount: "acct-beta@example.com",
      access: "api",
      callerKeyId: "k2",
      callerKeyName: "team-beta",
      model: "gpt-6.2-sol",
      req: "gpt-6.2-sol",
      effort: "medium",
      ep: "/v1/responses",
      session: "sess-beta-01",
      stop: "stop",
      in: 8500,
      out: 1100,
      cache_read: 40000,
      cache_write: 2000,
      cost: 0.18,
      priced: true,
      status: 200,
      ms: 2800,
      ttft_ms: 510,
    },
    {
      t: new Date(now - 2 * hour).toISOString(),
      route_id: 1003,
      agent: "claude",
      agentName: "Claude Code",
      provider: "anthropic",
      providerName: "Anthropic",
      providerAccount: "acct-alpha@example.com",
      access: "oauth",
      callerKeyId: "k1",
      callerKeyName: "team-alpha",
      model: "claude-sonnet-5-5",
      req: "claude-sonnet-5-5",
      effort: "medium",
      ep: "/v1/messages",
      session: "sess-alpha-01",
      stop: "error",
      in: 5000,
      out: 0,
      cache_read: 0,
      cache_write: 0,
      cost: 0,
      priced: true,
      status: 429,
      err: "rate_limit_exceeded: upstream quota window saturated",
      ms: 350,
      ttft_ms: 0,
    },
  ];
}

/**
 * The render_dashboard arguments the stub model sends for "draw a dashboard": one panel of each kind and a second
 * ranking, in an order whose first ranking leaves its row a column short, with names longer than a panel.
 */
const E2E_DASHBOARD = {
  title: "Today's checkup",
  subtitle: "Today 00:00 - now",
  panels: [
    {
      kind: "kpis",
      title: "Key figures",
      items: [
        { label: "Spend", valueText: "$436.90", sub: "+12% vs yesterday" },
        { label: "Requests", valueText: "12,480" },
        { label: "Failure rate", valueText: "2.4%", tone: "warn" },
        { label: "Cache hit rate", valueText: "81%", tone: "ok" },
      ],
    },
    {
      kind: "bar",
      title: "Spend by gateway key",
      unit: "usd",
      items: [
        { label: "team-alpha-production-pipeline-with-a-very-long-name", value: 182.4, sub: "42% share" },
        { label: "team-beta", value: 96.1, sub: "22% share" },
        { label: "ci-runner", value: 61.7 },
        { label: "ops", value: 22.5 },
      ],
    },
    {
      kind: "trend",
      title: "Daily spend",
      subtitle: "Last 14 days",
      unit: "usd",
      items: Array.from({ length: 14 }, (_, i) => ({
        label: new Date(Date.UTC(2026, 10, 21 + i)).toISOString().slice(5, 10),
        value: 18 + ((i * 7) % 11) * 3,
        tone: i === 13 ? "warn" : "default",
      })),
    },
    {
      kind: "donut",
      title: "Spend by model",
      unit: "usd",
      items: [
        { label: "claude-opus-5-5-with-a-long-deployment-suffix", value: 210.3 },
        { label: "claude-sonnet-5-5", value: 120.8 },
        { label: "gpt-6.2-sol", value: 72.4 },
        { label: "gemini-4-neon", value: 33.4 },
      ],
    },
    {
      kind: "progress",
      title: "Account quotas",
      items: [
        { label: "Alpha main · 5h window", pct: 84, elapsedPct: 48, sub: "16% left · resets in 2.6 h", tone: "danger" },
        { label: "Beta backup · 7 days", pct: 62, elapsedPct: 70, sub: "38% left · resets in 2.1 days" },
        { label: "Gamma · 5h", pct: 21, elapsedPct: 30 },
      ],
    },
    {
      kind: "bar",
      title: "Failures by account",
      unit: "count",
      items: [
        { label: "acct-alpha@example.com", value: 31, tone: "danger" },
        { label: "acct-beta@example.com", value: 9 },
        { label: "acct-gamma@example.com", value: 2 },
      ],
    },
  ],
};

/**
 * The render_dashboard arguments for "draw a dashboard of odd spans": a 14-day trend whose top is $1,121.80, then
 * spans of 3+3 and 3+2+1+2, which leave rows short unless a row's last panel widens to its end; its donut has a 5%
 * slice and three too small to see.
 */
const E2E_SPANS_DASHBOARD = {
  title: "Two weeks",
  subtitle: "Last 14 days",
  panels: [
    {
      kind: "trend",
      title: "Daily spend",
      unit: "usd",
      span: 3,
      items: Array.from({ length: 14 }, (_, i) => ({
        label: new Date(Date.UTC(2026, 10, 21 + i)).toISOString().slice(5, 10),
        value: i === 13 ? 1121.8 : 20 + ((i * 5) % 9) * 40,
      })),
    },
    {
      kind: "bar",
      title: "Spend by gateway key",
      unit: "usd",
      span: 3,
      items: [
        { label: "team-alpha", value: 820.4 },
        { label: "team-beta", value: 301.4 },
      ],
    },
    {
      kind: "bar",
      title: "Failures by account",
      unit: "count",
      span: 3,
      items: [
        { label: "acct-alpha@example.com", value: 31 },
        { label: "acct-beta@example.com", value: 9 },
      ],
    },
    {
      kind: "donut",
      title: "Spend by model",
      unit: "usd",
      span: 2,
      items: [
        { label: "claude-opus-5-5", value: 1061.5 },
        { label: "claude-sonnet-5-5", value: 60.3 },
        { label: "claude-haiku-5-5", value: 0.1 },
        { label: "gemini-4-neon", value: 0.1 },
        { label: "gpt-6.2-sol", value: 0.1 },
      ],
    },
    { kind: "progress", title: "Account quotas", span: 1, items: [{ label: "Alpha main · 5h", pct: 50 }] },
    {
      kind: "kpis",
      title: "Key figures",
      span: 2,
      items: [
        { label: "Spend", valueText: "$1,121.80" },
        { label: "Requests", valueText: "14,837" },
      ],
    },
  ],
};

/** A w × h RGB PNG of one colour; it compresses to a few KB however large it is. */
function solidPng(w: number, h: number, rgb: [number, number, number]): Buffer {
  const row = Buffer.alloc(w * 3 + 1);
  for (let x = 0; x < w; x++) row.set(rgb, 1 + x * 3);
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(zlib.crc32(body));
    return Buffer.concat([len, body, sum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(Buffer.concat(Array.from({ length: h }, () => row)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** The pixel size a PNG's header gives. */
const pngSize = (png: Buffer): [number, number] => [png.readUInt32BE(16), png.readUInt32BE(20)];

/** Page expression: a File of `bytes`, as a paste or a drop brings one. */
const fileExpr = (name: string, type: string, bytes: Buffer): string =>
  `new File([Uint8Array.from(atob(${JSON.stringify(bytes.toString("base64"))}), (c) => c.charCodeAt(0))], ${JSON.stringify(name)}, { type: ${JSON.stringify(type)} })`;

/**
 * The render_dashboard arguments for "draw a dashboard of a partial day": a week's daily cost whose last day, still
 * under way, the model labels with a note in brackets, as models write it.
 */
const E2E_PARTIAL_DASHBOARD = {
  title: "Last 7 days",
  panels: [
    {
      kind: "trend",
      title: "Daily cost",
      unit: "usd",
      items: Array.from({ length: 7 }, (_, i) => ({
        label: `${new Date(Date.UTC(2026, 10, 29 + i)).toISOString().slice(5, 10)}${i === 6 ? " (partial)" : ""}`,
        value: [20, 120, 160, 280, 80, 1617, 870][i],
      })),
    },
    {
      kind: "trend",
      title: "Hourly cost",
      unit: "usd",
      items: [12, 13, 14].map((h, i) => ({
        label: `2026-12-05 ${h}:00${i === 2 ? " (partial)" : ""}`,
        value: [40, 55, 12][i],
      })),
    },
  ],
};

/**
 * The render_dashboard arguments for "draw a ledger dashboard": every panel bound to a query of today, the table's to
 * team-alpha by its name, which the service keeps by id and names by the key list when it shows the dashboard.
 */
const E2E_LEDGER_DASHBOARD = {
  title: "Today from the ledger",
  panels: [
    { kind: "stat", title: "Key figures", query: { metrics: ["cost", "calls", "failureRate", "hitRate"] } },
    { kind: "stack", title: "Cost by model", query: { col: "model" } },
    { kind: "donut", title: "Cost by provider", query: { row: "provider" } },
    { kind: "bar", title: "Cost by gateway key", query: { row: "callerKey" }, span: 2 },
    {
      kind: "table",
      title: "Models of team-alpha",
      query: { row: "model", metrics: ["cost", "calls", "hitRate", "failureRate", "avgTtft"], callerKey: "team-alpha" },
      span: 2,
    },
    { kind: "trend", title: "Requests by hour", query: { metric: "calls" } },
    { kind: "note", text: "One request of team-alpha failed on a rate limit.", tone: "warning", span: 1 },
    {
      kind: "heatmap",
      title: "Requests by model and hour",
      query: { row: "model", col: "hourOfDay", metric: "calls" },
    },
  ],
};

/** The render_dashboard arguments for "draw an account dashboard": accounts ranked, and figures of a key no list has. */
const E2E_ACCOUNT_DASHBOARD = {
  title: "Accounts today",
  panels: [
    { kind: "bar", title: "Cost by account", query: { row: "account" }, w: 6 },
    { kind: "table", title: "Accounts", query: { row: "account", metrics: ["cost", "calls"] }, w: 6 },
    { kind: "stat", title: "A key", query: { metrics: ["cost"], callerKey: "k-e2e-gone" } },
  ],
};

/**
 * The render_dashboard arguments for "draw a sectioned dashboard": three sections, the first with the key figures
 * across the top and a tall trend beside two panels stacked on each other, the second ending in a note on a row of
 * its own.
 */
const E2E_SECTIONS_DASHBOARD = {
  title: "Two weeks in sections",
  subtitle: "Last 14 days",
  sections: [
    {
      title: "Spend",
      note: "Daily cost and where it went",
      panels: [
        {
          kind: "stat",
          title: "Key figures",
          w: 12,
          items: [
            { label: "Spend", value: 436.9, valueText: "$436.90", prev: 390, spark: [20, 24, 22, 30, 28, 35, 33] },
            { label: "Requests", value: 12480, valueText: "12,480", prev: 11020, spark: [8, 9, 9, 10, 11, 12, 12] },
            { label: "Failure rate", value: 2.4, valueText: "2.4%", prev: 1.8, tone: "warn" },
          ],
        },
        {
          kind: "trend",
          title: "Daily spend",
          unit: "usd",
          w: 8,
          h: 2,
          items: Array.from({ length: 14 }, (_, i) => ({
            label: new Date(Date.UTC(2026, 10, 21 + i)).toISOString().slice(5, 10),
            value: 18 + ((i * 7) % 11) * 3,
          })),
        },
        {
          kind: "kpis",
          title: "Today",
          w: 4,
          items: [
            { label: "Spend", valueText: "$41.20" },
            { label: "Requests", valueText: "1,204" },
          ],
        },
        {
          kind: "bar",
          title: "Spend by gateway key",
          unit: "usd",
          w: 4,
          items: [
            { label: "team-alpha", value: 182.4 },
            { label: "team-beta", value: 96.1 },
            { label: "ci-runner", value: 61.7 },
          ],
        },
      ],
    },
    {
      title: "Reliability",
      panels: [
        {
          kind: "bar",
          title: "Failures by account",
          unit: "count",
          w: 6,
          items: [
            { label: "acct-alpha@example.com", value: 31, tone: "danger" },
            { label: "acct-beta@example.com", value: 9 },
          ],
        },
        {
          kind: "progress",
          title: "Account quotas",
          w: 6,
          items: [
            { label: "Alpha main · 5h window", pct: 84, elapsedPct: 48, tone: "danger" },
            { label: "Beta backup · 7 days", pct: 35, elapsedPct: 70 },
          ],
        },
        { kind: "note", text: "acct-alpha failed 31 requests on rate limits.", tone: "warning", w: 6, newRow: true },
      ],
    },
    {
      title: "Limits",
      panels: [
        {
          kind: "table",
          title: "Daily limits",
          w: 12,
          columns: ["Limit", "Used", "Resets"],
          items: [
            { label: "team-alpha", cells: ["$50.00", "$42.10", "in 6h"], tone: "warn" },
            { label: "team-beta", cells: ["$20.00", "$3.40", "in 6h"] },
          ],
        },
      ],
    },
  ],
};

/** The second dashboard of that reply: the kinds whose figures only the model has, such as quotas and projections. */
const E2E_COPIED_DASHBOARD = {
  title: "Quotas and plans",
  subtitle: "From the configuration and my estimates",
  panels: [
    {
      kind: "kpis",
      title: "Limits",
      items: [
        { label: "Keys with a limit", valueText: "3 of 5" },
        { label: "Nearest limit", valueText: "84%", tone: "warn" },
      ],
    },
    {
      kind: "stat",
      title: "Projected month",
      items: [
        { label: "Month spend", value: 312.4, valueText: "$312.40", prev: 240.1, spark: [8, 9, 11, 10, 12, 14, 13] },
        {
          label: "Saved by cache",
          value: 41.2,
          valueText: "$41.20",
          prev: 44,
          spark: [6, 6, 5, 6, 7, 6, 5],
          tone: "ok",
        },
      ],
    },
    {
      kind: "progress",
      title: "Account quotas",
      items: [
        { label: "Alpha main · 5h window", pct: 84, elapsedPct: 48, sub: "16% left", tone: "danger" },
        { label: "Beta backup · 7 days", pct: 35, elapsedPct: 70 },
      ],
    },
    {
      kind: "table",
      title: "Daily limits",
      columns: ["Limit", "Used", "Resets"],
      items: [
        { label: "team-alpha", cells: ["$50.00", "$42.10", "in 6h"], tone: "warn" },
        { label: "team-beta", cells: ["$20.00", "$3.40", "in 6h"] },
      ],
    },
    { kind: "note", title: "Good news", text: "Cache hits held above 80% all week.", tone: "good", span: 2 },
    { kind: "note", text: "team-beta has no weekly limit yet.", span: 2 },
  ],
};

/** The stub model's reply to "answer with code in bold": bold runs holding code spans, one of them with markup. */
const E2E_BOLD_CODE = "Run **the `npm run check` script** first, then **`<b>x</b>` and `y`**.";

/**
 * The stub model's reply to "answer with tables": a table whose cause cells, with code in them, are far longer than a
 * phone is wide beside columns of figures, then a table of more columns than a phone holds.
 */
const E2E_TABLES = [
  "Failures by cause:",
  "",
  "| Cause | Count | Share | Account |",
  "| --- | ---: | ---: | --- |",
  "| Quota used up | 1,204 | 41.2% | acct-alpha |",
  "| Upstream error or overload (mostly `overloaded_error` and `api_error 529`, at the evening peak) | 873 | 29.9% | acct-beta |",
  "| The account lacks the model (such as `gemini-4-neon-high`, `claude-opus-5-5-thinking`) | 512 | 17.5% | acct-gamma |",
  "| The local agent's version is too old (1.5.9, at least 1.5.19 is needed) | 330 | 11.3% | local |",
  "",
  "By hour:",
  "",
  `| ${Array.from({ length: 10 }, (_, k) => `Column ${k}`).join(" | ")} |`,
  `| ${Array(10).fill("---").join(" | ")} |`,
  `| ${Array.from({ length: 10 }, (_, k) => `value-${k}-long`).join(" | ")} |`,
  "",
  "Tables end here.",
].join("\n");

/** What the stub model answers a compaction with. */
const E2E_SUMMARY =
  "1. Asked: the costs.\n2. Found: **key k-1** spent $12.30.\n3. Decided or changed: nothing.\n4. Open: the cap.";

function makeStubMagpie(rows: RawRequestRow[]): Magpie {
  let tracing = 0;
  const stub = {
    localAddr: "127.0.0.1:3425",
    remote: false,
    hasKey: true,
    // A test turns this on to see gateway keys with their limits.
    hasAdmin: false,
    /** A test turns this on to give team-beta a total limit, which never resets, about to run out. */
    totalLimit: false,
    /** Accounts cooling down in the live trace: account → end of its cooldown. */
    lifted: {} as Record<string, string>,
    /** The live trace's routes, as magpie sends them. */
    routes: [] as Record<string, unknown>[],
    /** The messages of the last chat request, as the model got them. */
    lastMessages: [] as { role?: string; content?: unknown }[],
    /** A test sets this to read magpie's quotas, their history, its accounts and gateway keys from the fixture. */
    fixture: null as AccountsFixture | null,
    /** A test sets this to give magpie's account list, without the rest of the fixture. */
    accountList: null as AccountRecord[] | null,
    /** Requests sent to the AI model so far, and of them the summaries a compaction asked for. */
    chatCalls: 0,
    summaries: 0,
    /** The reasoning effort the last chat request asked for; "" for the model's default. */
    lastEffort: "",
    /** Reads of the live trace so far, the most at once, and how long each takes. */
    traceCalls: 0,
    traceMostAtOnce: 0,
    traceDelayMs: 0,
    /** What a question that asks to be answered when let go waits for. */
    chatHold: null as Promise<void> | null,
    /** A refresh drops magpie's cached answers; the stub keeps none. */
    clear() {},
    async requests() {
      return { calls: rows.length, errors: 1, canceled: 0, retried: 0, unpriced: 0, total: rows.length, rows };
    },
    async quotas() {
      if (stub.fixture) return { data: stub.fixture.quotas };
      return {
        quotas: [
          {
            provider: "anthropic",
            user: "acct-alpha@example.com",
            alias: "Alpha main",
            plan: "max",
            windows: [
              {
                name: "5h",
                used: 62,
                startsAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
                resetsAt: new Date(Date.now() + 3 * 3600_000).toISOString(),
              },
            ],
          },
        ],
      };
    },
    async quotasHistory() {
      return { data: stub.fixture?.history || [] };
    },
    async accounts() {
      if (stub.fixture) return { data: stub.fixture.accounts };
      if (stub.accountList) return { data: stub.accountList };
      return {
        accounts: [
          { provider: "anthropic", user: "acct-alpha@example.com", alias: "Alpha main", enabled: true },
          { provider: "openai", user: "acct-beta@example.com", alias: "Beta backup", enabled: true },
        ],
      };
    },
    async gatewayKeys() {
      if (stub.fixture) return { keys: stub.fixture.keys };
      const day = {
        period: "day",
        start: new Date(Date.now() - 10 * 3600_000).toISOString(),
        reset: new Date(Date.now() + 14 * 3600_000).toISOString(),
      };
      return {
        keys: [
          {
            id: "k1",
            name: "team-alpha",
            masked: "mk-****1000",
            admin: "any",
            models: ["claude-opus-5-5", "claude-sonnet-5-5"],
            accounts: ["anthropic/acct-alpha@example.com"],
            maxConcurrency: 4,
            spend: { today: { cost: 3 }, month: { cost: 48 }, total: { cost: 412 } },
            usedAll: [{ ...day, cost: 4, costLimit: 5, tokens: 900_000, tokenLimit: 1_000_000 }],
          },
          {
            id: "k2",
            name: "team-beta",
            masked: "mk-****1001",
            spend: { today: { cost: 1 }, month: { cost: 9 }, total: { cost: 90 } },
            usedAll: [
              { ...day, cost: 1, costLimit: 10 },
              ...(stub.totalLimit
                ? [
                    {
                      period: "total",
                      start: new Date(Date.now() - 30 * 86400_000).toISOString(),
                      cost: 89.99,
                      costLimit: 90,
                      tokens: 4_999_000,
                      tokenLimit: 5_000_000,
                    },
                  ]
                : []),
            ],
          },
        ],
      };
    },
    async accountGroups() {
      return { groups: [] };
    },
    async traces() {
      return { traces: [] };
    },
    async trace() {
      stub.traceCalls++;
      tracing++;
      stub.traceMostAtOnce = Math.max(stub.traceMostAtOnce, tracing);
      try {
        if (stub.traceDelayMs) await new Promise((r) => setTimeout(r, stub.traceDelayMs));
        return { lifted: stub.lifted, routes: stub.routes };
      } finally {
        tracing--;
      }
    },
    async sessions() {
      return { sessions: [] };
    },
    async models() {
      return ["claude-sonnet-5-5", "claude-opus-5-5"];
    },
    /** As if magpie listed only claude-sonnet-5-5 with image input. */
    async imageModels() {
      return ["claude-sonnet-5-5"];
    },
    /** What the listing says of each model: claude-sonnet-5-5 reasons at three levels in a 1M window. */
    async modelEntries() {
      return [
        {
          id: "claude-sonnet-5-5",
          images: true,
          window: 1_000_000,
          maxOutput: 64_000,
          reasoning: true,
          levels: ["low", "medium", "high"],
        },
        { id: "claude-opus-5-5", images: false, window: 200_000, maxOutput: 32_000, reasoning: false, levels: [] },
      ];
    },
    async chatStream({
      messages,
      onDelta,
      effort = "",
    }: {
      messages?: { role?: string; content?: unknown; tool_call_id?: string }[];
      onDelta?: (chunk: string) => void;
      effort?: string;
    }) {
      stub.chatCalls++;
      stub.lastEffort = effort;
      // A compaction asks for a summary of the earlier conversation; it is not the thread's next step.
      if (String(messages?.[0]?.content || "").startsWith("You summarise")) {
        stub.summaries++;
        return { text: E2E_SUMMARY, toolCalls: [], usage: { prompt_tokens: 300, completion_tokens: 40 } };
      }
      stub.lastMessages = messages || [];
      const last = messages?.at(-1);
      if (last?.role === "user" && Array.isArray(last.content)) {
        const n = last.content.filter((p) => p?.type === "image_url").length;
        const text = `I see ${n} image${n === 1 ? "" : "s"}.`;
        onDelta?.(text);
        return { text, toolCalls: [], usage: { prompt_tokens: 900, completion_tokens: 6 } };
      }
      if (last?.role === "tool" && last.tool_call_id === "tc-cap") {
        const ran = JSON.parse(String(last.content)).status === "succeeded";
        const text = ran ? "Concurrency of team-alpha is now 2." : "Left team-alpha as it was.";
        onDelta?.(text);
        return { text, toolCalls: [], usage: { prompt_tokens: 30, completion_tokens: 8 } };
      }
      if (last?.role === "tool" && String(last.tool_call_id).startsWith("tc-both")) {
        const text = "The caps are set.";
        onDelta?.(text);
        return { text, toolCalls: [], usage: { prompt_tokens: 30, completion_tokens: 5 } };
      }
      if (String(last?.content || "").includes("cap both teams")) {
        const call = (id: string, name: string, args: Record<string, unknown>) => ({
          id,
          type: "function",
          function: { name, arguments: JSON.stringify({ ...args, reason: "e2e" }) },
        });
        return {
          text: "",
          toolCalls: [
            call("tc-both-1", "set_key_concurrency", { keyId: "team-alpha", concurrency: "2" }),
            call("tc-both-2", "set_key_concurrency", { keyId: "team-beta", concurrency: "3" }),
            call("tc-both-3", "manage_gateway_key", { action: "access", keyId: "team-beta", value: "read-only" }),
          ],
        };
      }
      if (String(last?.content || "").includes("cap team-alpha")) {
        const args = { keyId: "team-alpha", concurrency: "2", reason: "e2e" };
        const call = { name: "set_key_concurrency", arguments: JSON.stringify(args) };
        return { text: "", toolCalls: [{ id: "tc-cap", type: "function", function: call }] };
      }
      if (messages?.at(-1)?.role === "tool") {
        const text = "The dashboard shows the day.";
        onDelta?.(text);
        return { text, toolCalls: [], usage: { prompt_tokens: 40, completion_tokens: 8 } };
      }
      if (String(messages?.at(-1)?.content || "").includes("draw a ledger dashboard")) {
        const call = (id: string, args: unknown) => ({
          id,
          type: "function",
          function: { name: "render_dashboard", arguments: JSON.stringify(args) },
        });
        return {
          text: "",
          toolCalls: [call("tc-ledger", E2E_LEDGER_DASHBOARD), call("tc-copied", E2E_COPIED_DASHBOARD)],
        };
      }
      if (String(messages?.at(-1)?.content || "").includes("draw an account dashboard")) {
        const call = { name: "render_dashboard", arguments: JSON.stringify(E2E_ACCOUNT_DASHBOARD) };
        return { text: "", toolCalls: [{ id: "tc-accounts", type: "function", function: call }] };
      }
      if (String(messages?.at(-1)?.content || "").includes("draw a sectioned dashboard")) {
        const call = { name: "render_dashboard", arguments: JSON.stringify(E2E_SECTIONS_DASHBOARD) };
        return { text: "", toolCalls: [{ id: "tc-sections", type: "function", function: call }] };
      }
      if (String(messages?.at(-1)?.content || "").includes("draw a dashboard of a partial day")) {
        const call = { name: "render_dashboard", arguments: JSON.stringify(E2E_PARTIAL_DASHBOARD) };
        return { text: "", toolCalls: [{ id: "tc-partial", type: "function", function: call }] };
      }
      if (String(messages?.at(-1)?.content || "").includes("draw a dashboard of odd spans")) {
        const call = { name: "render_dashboard", arguments: JSON.stringify(E2E_SPANS_DASHBOARD) };
        return { text: "", toolCalls: [{ id: "tc-spans", type: "function", function: call }] };
      }
      if (String(messages?.at(-1)?.content || "").includes("draw a dashboard")) {
        const call = { name: "render_dashboard", arguments: JSON.stringify(E2E_DASHBOARD) };
        return { text: "", toolCalls: [{ id: "tc-dash", type: "function", function: call }] };
      }
      if (String(messages?.at(-1)?.content || "").includes("answer with code in bold")) {
        onDelta?.(E2E_BOLD_CODE);
        return { text: E2E_BOLD_CODE, toolCalls: [], usage: { prompt_tokens: 20, completion_tokens: 20 } };
      }
      if (String(messages?.at(-1)?.content || "").includes("answer with tables")) {
        onDelta?.(E2E_TABLES);
        return { text: E2E_TABLES, toolCalls: [], usage: { prompt_tokens: 20, completion_tokens: 90 } };
      }
      if (String(messages?.at(-1)?.content || "").includes("in a burst")) {
        // Chunks closer together than frames, then a pause before the reply ends.
        const parts = Array.from({ length: 40 }, (_, i) => `Burst ${i + 1}. `);
        for (const part of parts) {
          await new Promise((r) => setTimeout(r, 12));
          onDelta?.(part);
        }
        await new Promise((r) => setTimeout(r, 800));
        return { text: parts.join(""), toolCalls: [], usage: { prompt_tokens: 20, completion_tokens: 40 } };
      }
      if (String(messages?.at(-1)?.content || "").includes("answer when let go")) {
        await stub.chatHold;
        const text = "Let go.";
        onDelta?.(text);
        return { text, toolCalls: [], usage: { prompt_tokens: 20, completion_tokens: 3 } };
      }
      if (String(messages?.at(-1)?.content || "").includes("in parts")) {
        const parts = ["Part one. ", "Part two. ", "Part three. ", "Part four. ", "Part five."];
        for (const part of parts) {
          await new Promise((r) => setTimeout(r, 120));
          onDelta?.(part);
        }
        return { text: parts.join(""), toolCalls: [], usage: { prompt_tokens: 20, completion_tokens: 10 } };
      }
      const text = "This is a simulated E2E streamed reply: **test passed**.";
      onDelta?.(text);
      return {
        text,
        toolCalls: [],
        usage: { prompt_tokens: 120, completion_tokens: 18 },
      };
    },
    async testConnection() {
      return { ok: true, checks: { usage: { ok: true }, admin: { ok: true }, models: { ok: true } } };
    },
    // The settings test builds its own client with this transport; without it, it would ask
    // whatever gateway listens on the machine's real 127.0.0.1:3425.
    async httpGet(url: string) {
      if (url.endsWith("/v1/models")) return { status: 200, text: '{"data":[{"id":"claude-sonnet-5-5"}]}' };
      return { status: 200, text: '{"rows":[]}' };
    },
  };
  return stub as unknown as Magpie;
}

interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  sessionId?: string;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

type CdpListener = (params: Record<string, unknown>, sessionId?: string) => void;

class CdpClient {
  private readonly wsUrl: string;
  private ws: WebSocket | null = null;
  private seq = 0;
  private readonly pending = new Map<
    number,
    { resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void }
  >();
  private readonly listeners = new Map<string, CdpListener[]>();

  constructor(wsUrl: string) {
    this.wsUrl = wsUrl;
  }

  async connect(): Promise<void> {
    this.ws = new WebSocket(this.wsUrl);
    const socket = this.ws;
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve(), { once: true });
      socket.addEventListener("error", () => reject(new Error(`could not open the CDP WebSocket ${this.wsUrl}`)), {
        once: true,
      });
    });
    socket.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as CdpMessage;
      if (msg.id !== undefined) {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
          } else {
            entry.resolve(msg.result ?? {});
          }
          return;
        }
      }
      if (msg.method) {
        const list = this.listeners.get(msg.method) ?? [];
        for (const fn of list) fn(msg.params ?? {}, msg.sessionId);
      }
    });
  }

  on(method: string, fn: CdpListener): void {
    const list = this.listeners.get(method) ?? [];
    list.push(fn);
    this.listeners.set(method, list);
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
    const id = ++this.seq;
    const payload: Record<string, unknown> = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      if (!this.ws) {
        reject(new Error("CDP WebSocket is not connected"));
        return;
      }
      this.ws.send(JSON.stringify(payload));
    });
  }

  close(): void {
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
  }
}

/** Chrome started for the suite, and the end of what it has written to stderr so far. */
interface LaunchedChrome {
  proc: ChildProcess;
  wsUrl: string;
  stderr: () => string;
}

/**
 * Starts the suite's Chrome. It gets a minute to offer DevTools, as its first start on a fresh CI runner can take
 * longer than 15s; the time it took goes to stderr, and if it does not start, so do clues to why.
 */
async function launchChrome(chromePath: string, userDataDir: string): Promise<LaunchedChrome> {
  try {
    const chrome = await startChrome(chromePath, userDataDir, [], 60_000);
    process.stderr.write(`Chrome offered DevTools after ${chrome.took} (${machineLoad()})\n`);
    return chrome;
  } catch (err) {
    process.stderr.write(`\n${await startClues(chromePath, `${userDataDir}-verbose`)}\n`);
    throw err;
  }
}

/**
 * Starts Chrome with the suite's flags and `extra`, and waits up to `waitMs` for its DevTools address, which Chrome
 * writes to stderr and to DevToolsActivePort in its profile. If none comes, it ends Chrome and throws, with what
 * Chrome's threads were waiting on and the end of its stderr.
 */
async function startChrome(
  chromePath: string,
  userDataDir: string,
  extra: string[],
  waitMs: number,
): Promise<LaunchedChrome & { took: string }> {
  const args = [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--remote-debugging-port=0",
    `--user-data-dir=${userDataDir}`,
    // A mouse, as magpie's desktop window has (hover type 2 is hover, pointer type 4 is fine): on a machine without
    // input devices, such as a CI runner, Chrome reports no hover and no pointer, and hover-only controls never
    // show. Emulation.setEmulatedMedia ignores these features; touch emulation, which the phone tests turn on,
    // still makes the pointer coarse.
    "--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4",
    ...extra,
    "about:blank",
  ];
  const started = Date.now();
  const proc = spawn(chromePath, args, { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  proc.stderr?.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString("utf8")).slice(-16_000);
  });
  let threads = "";
  let poll: NodeJS.Timeout | undefined;

  try {
    const found = await new Promise<{ wsUrl: string; from: string }>((resolve, reject) => {
      const timer = setTimeout(() => {
        threads = chromeThreads(userDataDir);
        reject(new Error(`no DevTools address after ${waitMs / 1000}s`));
      }, waitMs);
      const offer = (wsUrl: string, from: string) => {
        clearTimeout(timer);
        resolve({ wsUrl, from });
      };
      proc.stderr?.on("data", () => {
        const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) offer(m[1], "stderr");
      });
      const portFile = path.join(userDataDir, "DevToolsActivePort");
      poll = setInterval(() => {
        const [port, wsPath] = fs.existsSync(portFile) ? fs.readFileSync(portFile, "utf8").split("\n") : [];
        // A file read while Chrome writes it can end early, before the whole of the browser's id
        if (/^\d+$/.test(port || "") && /^\/devtools\/browser\/[\da-f-]{36}$/.test(wsPath || "")) {
          offer(`ws://127.0.0.1:${port}${wsPath}`, "DevToolsActivePort");
        }
      }, 100);
      proc.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      proc.once("exit", (code, signal) => {
        clearTimeout(timer);
        reject(new Error(`exited early (${signal || code})`));
      });
    });
    const took = `${((Date.now() - started) / 1000).toFixed(1)}s, first in ${found.from}`;
    return { proc, wsUrl: found.wsUrl, stderr: () => stderr, took };
  } catch (err) {
    await stopChrome(proc);
    throw new Error(
      `Chrome did not start: ${err instanceof Error ? err.message : err}\n${chromePath} ${args.join(" ")}\n` +
        (threads ? `Chrome's threads:\n${threads}\n` : "") +
        `Chrome's stderr:\n${stderr || "(empty)"}`,
    );
  } finally {
    clearInterval(poll);
  }
}

/**
 * Each thread of the Chrome using `userDataDir`, with its state and wait channel (Linux only): a start held up by the
 * disk shows D, and one waiting on a lock, a socket or another process shows S and where it waits.
 */
function chromeThreads(userDataDir: string): string {
  if (process.platform !== "linux") return "";
  const ps = (args: string[]) => spawnSync("ps", args, { encoding: "utf8" }).stdout || "";
  const pids = ps(["-eo", "pid=,args="])
    .split("\n")
    .filter((line) => line.includes(userDataDir))
    .map((line) => line.trim().split(/\s+/)[0]);
  return pids.length ? ps(["-L", "-o", "pid,tid,stat,wchan:32,comm", "-p", pids.join(",")]).trimEnd() : "(none)";
}

/** How long the machine has been up and how busy it is, to read the time Chrome took to start against. */
function machineLoad(): string {
  const load = os.loadavg().map((x) => x.toFixed(2));
  return `uptime ${Math.round(os.uptime())}s, load ${load.join(" ")}, ${os.cpus().length} CPUs`;
}

/**
 * Clues to why Chrome did not start: the machine's uptime and load, what the environment says about buses, sessions,
 * time zones and displays, and a second start with Chrome's own logging on, whose last lines show how far it got.
 */
async function startClues(chromePath: string, userDataDir: string): Promise<string> {
  const env = Object.entries(process.env)
    .filter(([name]) => /dbus|xdg|tz|display|wayland/i.test(name))
    .map(([name, value]) => `${name}=${String(value).slice(0, 80)}`);
  let again: string;
  try {
    const chrome = await startChrome(chromePath, userDataDir, ["--enable-logging=stderr", "--v=1"], 30_000);
    again = `Started again with its logging on, Chrome offered DevTools after ${chrome.took}. Its last lines:\n${chrome.stderr().slice(-6000)}`;
    await stopChrome(chrome.proc);
  } catch (err) {
    again = `Started again with its logging on, Chrome did not start either.\n${err instanceof Error ? err.message : err}`;
  }
  return [
    "Clues to why Chrome did not start:",
    machineLoad(),
    `Environment:\n${env.join("\n") || "(no DBUS, XDG, TZ, DISPLAY or WAYLAND variable)"}`,
    again,
  ].join("\n");
}

/** Ends Chrome and lets go of its output pipes, which its helper processes can hold a while after it; while either
 *  is open, this process cannot exit. Chrome stays in this process's group, so an interrupted run ends it too. */
async function stopChrome(proc: ChildProcess): Promise<void> {
  if (proc.pid !== undefined && proc.exitCode === null && proc.signalCode === null) {
    await new Promise<void>((resolve) => {
      proc.once("exit", () => resolve());
      proc.kill("SIGKILL");
      setTimeout(resolve, 2000).unref();
    });
  }
  proc.stdout?.destroy();
  proc.stderr?.destroy();
}

async function waitFor<T>(fn: () => Promise<T>, timeoutMs = 6000, stepMs = 80): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val as NonNullable<T>;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, stepMs));
  }
  const suffix = lastErr instanceof Error ? `: ${lastErr.message}` : "";
  throw new Error(`waitFor timed out after ${timeoutMs}ms${suffix}`);
}

const BASE_CSS = `:where(html) { background: var(--magpie-bg, Canvas); color: var(--magpie-fg, CanvasText); font: 13px/1.45 -apple-system, BlinkMacSystemFont, system-ui, sans-serif; }\n:where(body) { margin: 0; padding: 20px 24px; }`;
const DARK_TK = Buffer.from(
  JSON.stringify({
    bg: "#161619",
    card: "#1e1e22",
    fg: "#f4f4f5",
    "fg-2": "#d4d4d8",
    muted: "#a1a1aa",
    faint: "#71717a",
    line: "#32323a",
    accent: "#3b82f6",
  }),
).toString("base64");
const BC = Buffer.from(BASE_CSS).toString("base64");
/** magpie's light theme with a chosen mid-blue accent and no accent-soft, as a host may send it. */
const LIGHT_TK = Buffer.from(
  JSON.stringify({
    bg: "#f4f4f6",
    card: "#ffffff",
    fg: "#1c1c21",
    "fg-2": "#4b4b53",
    muted: "#85858d",
    faint: "#b9b9c2",
    line: "#e3e3e8",
    accent: "#3b82f6",
  }),
).toString("base64");

/**
 * Page script run before the page's own. React reports each commit to a devtools hook, and this one records how many
 * function components rendered in it: such a fiber is a new object marked PerformedWork (flag 1), while a subtree
 * left as it was keeps the objects of the commit before.
 */
const RENDER_COUNTER = `(() => {
  let before = new Set();
  window.__renders = [];
  window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true,
    renderers: new Map(),
    inject: () => 1,
    checkDCE() {},
    onCommitFiberUnmount() {},
    onPostCommitFiberRoot() {},
    onCommitFiberRoot(_id, root) {
      const seen = new Set();
      let n = 0;
      const walk = (f) => {
        for (; f; f = f.sibling) {
          seen.add(f);
          if ([0, 11, 14, 15].includes(f.tag) && f.flags & 1 && !before.has(f)) n++;
          walk(f.child);
        }
      };
      walk(root.current);
      before = seen;
      window.__renders.push(n);
    },
  };
})()`;

/** A theme's tokens with some of them changed, as `tk` carries them. */
const withTokens = (base: string, extra: Record<string, string>) =>
  Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(base, "base64").toString()), ...extra })).toString("base64");

/** Colour helpers for page scripts: a computed colour as RGBA, layering, contrast, and the colour behind an element. */
const COLOR_FNS = `
  const parse = (s) => {
    let m = s.match(/^rgba?\\(([^)]+)\\)/);
    if (m) {
      const p = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
      return [p[0], p[1], p[2], p[3] ?? 1];
    }
    m = s.match(/^color\\(srgb ([^)]+)\\)/);
    if (m) {
      const p = m[1].split(/[ /]+/).filter(Boolean).map(Number);
      return [p[0] * 255, p[1] * 255, p[2] * 255, p[3] ?? 1];
    }
    return [0, 0, 0, 0];
  };
  const over = (a, b) => [0, 1, 2].map((i) => a[i] * a[3] + b[i] * (1 - a[3])).concat(1);
  const lum = (c) => {
    const f = (v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
  };
  const ratio = (a, b) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
  const ground = (el) => {
    const layers = [];
    for (let e = el; e; e = e.parentElement) {
      const c = parse(getComputedStyle(e).backgroundColor);
      if (c[3] > 0) layers.push(c);
      if (c[3] >= 1) break;
    }
    let g = [255, 255, 255, 1];
    for (let i = layers.length - 1; i >= 0; i--) g = over(layers[i], g);
    return g;
  };`;

/** Page expression: text elements below WCAG AA (4.5:1, or 3:1 for large text) against their composited ground. */
const LOW_CONTRAST_TEXT = `(() => {
  ${COLOR_FNS}
  const out = [];
  for (const el of document.querySelectorAll("body *")) {
    if (el.closest("svg, button:disabled")) continue;
    if (![...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) continue;
    const cs = getComputedStyle(el);
    if (!el.getClientRects().length || cs.visibility !== "visible") continue;
    let alpha = 1;
    for (let e = el; e; e = e.parentElement) alpha *= Number(getComputedStyle(e).opacity);
    const fg = parse(cs.color);
    fg[3] *= alpha;
    const bg = ground(el);
    const size = parseFloat(cs.fontSize);
    const need = size >= 24 || (size >= 18.66 && Number(cs.fontWeight) >= 700) ? 3 : 4.5;
    const r = ratio(over(fg, bg), bg);
    if (r < need) out.push(el.className + " '" + el.textContent.trim().slice(0, 24) + "' " + r.toFixed(2));
  }
  return out;
})()`;

/** The view switch's steps above a phone's width, loosest first (Controls.tsx TAB_STEPS). */
const DESK_TAB_STEPS = ["", "cramped", "crowded", "packed", "cramped short", "packed short"];

describe("browser end-to-end regression (Chrome CDP)", () => {
  const chromePath = findChrome();
  let tmpDir = "";
  let ledger: Ledger | null = null;
  /** Whether row i of the ledger has a route id from `lo` up to `hi`. */
  const routeIn = (lo: number, hi: number) => (i: number) => {
    const id = (ledger as Ledger).rows.routeId[i];
    return id >= lo && id < hi;
  };
  let pluginSrv: http.Server | null = null;
  let proxySrv: http.Server | null = null;
  let pluginPort = 0;
  let proxyPort = 0;
  let blockCrossOriginFetch = false;
  let blockedFetchCount = 0;
  /** The requests counted in blockedFetchCount, for a failure to name: when, their Sec-Fetch-Dest and their URL. */
  const blockedRequests: { at: number; dest: string; url: string }[] = [];
  /** Page documents the proxy served to the frame (HTML 200), to count reloads and pings per load. */
  let frameDocLoads = 0;
  let startPlugin: (apiToken: string) => Promise<void> = async () => {};
  type MagpieStub = {
    hasAdmin: boolean;
    totalLimit: boolean;
    fixture: AccountsFixture | null;
    accountList: AccountRecord[] | null;
    chatCalls: number;
    summaries: number;
    lastEffort: string;
    lifted: Record<string, string>;
    routes: Record<string, unknown>[];
    traceCalls: number;
    traceMostAtOnce: number;
    traceDelayMs: number;
    lastMessages: { role?: string; content?: unknown }[];
    chatHold: Promise<void> | null;
  };
  let magpieStub: MagpieStub | null = null;
  let chromeProc: ChildProcess | null = null;
  let chromeStderr: (() => string) | null = null;
  let cdp: CdpClient | null = null;
  let pageSession = "";
  let userAgent = "";
  const childSessions = new Map<string, Record<string, unknown>>();
  /** What a test does with a request paused by Fetch.enable; one CDP listener calls it. */
  let onFetchPaused: (requestId: string, sid?: string) => void = (requestId, sid) => {
    void cdp?.send("Fetch.continueRequest", { requestId }, sid).catch(() => {});
  };
  /** magpie's CLI as the session panel reads it: a script over made-up transcripts (tests/session-fixture.ts). */
  let sessionCli: { bin: string; calls: () => string[][] } | null = null;
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];

  const clearErrors = (): void => {
    consoleErrors.length = 0;
    pageErrors.length = 0;
  };

  const evalIn = async <T = unknown>(expr: string, sid = pageSession): Promise<T> => {
    assert.ok(cdp, "CDP client not initialized");
    const r = await cdp.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, sid);
    const ex = r.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
    if (ex) {
      throw new Error(ex.exception?.description || ex.text || "Runtime.evaluate exception");
    }
    const res = r.result as { value?: T } | undefined;
    return res?.value as T;
  };

  const setViewport = async (width: number, height: number, mobile = false): Promise<void> => {
    assert.ok(cdp);
    await cdp.send(
      "Emulation.setDeviceMetricsOverride",
      { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile },
      pageSession,
    );
  };

  const setMotion = async (value: "no-preference" | "reduce"): Promise<void> => {
    assert.ok(cdp);
    await cdp.send(
      "Emulation.setEmulatedMedia",
      { features: [{ name: "prefers-reduced-motion", value }] },
      pageSession,
    );
  };

  const goto = async (url: string): Promise<void> => {
    assert.ok(cdp);
    await cdp.send("Page.navigate", { url }, pageSession);
    await waitFor(() => evalIn<boolean>(`document.readyState === "complete"`));
    await new Promise((r) => setTimeout(r, 250));
  };

  /**
   * Waits until every AI dashboard in `scope` has laid its grids out for its own width (12 columns from 800px, 6 from
   * 520px, else 1): a dashboard measures its width after a resize and lays out again a frame or more later.
   */
  const dashSettled = (scope: string): Promise<boolean> =>
    waitFor(() =>
      evalIn<boolean>(`(() => {
        const dashes = [...document.querySelectorAll(${JSON.stringify(`${scope} .ai-dash`)})];
        const colsFor = (w) => (w >= 800 ? 12 : w >= 520 ? 6 : 1);
        return dashes.length > 0 && dashes.every((d) =>
          [...d.querySelectorAll(".ai-dash-grid")].every((g) => Number(g.dataset.cols) === colsFor(d.clientWidth)),
        );
      })()`),
    );

  const setUp = async (): Promise<void> => {
    assert.ok(chromePath, "Chrome/Chromium binary not found; set CHROME_PATH to run E2E tests");
    assert.ok(
      ["index.html", "ui.js"].every((f) => fs.existsSync(new URL(`../../dist/${f}`, import.meta.url))),
      "run pnpm run build first",
    );
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-plugin-e2e-"));
    const rows = makeMockRows();
    ledger = new Ledger({
      dir: path.join(tmpDir, "ledger"),
      source: "e2e-stub",
      page: async () => ({ rows }),
    });
    await ledger.initial();

    const configStore = new ConfigStore({
      file: path.join(tmpDir, "config.json"),
      defaults: { aiModel: "claude-sonnet-5-5" },
    });
    const magpie = makeStubMagpie(rows);
    magpieStub = magpie as unknown as MagpieStub;
    const { conversation, writeFakeMagpie } = await import("../session-fixture.ts");
    const cli = writeFakeMagpie(path.join(tmpDir, "magpie-cli"), {
      "claude:sess-alpha-01": {
        title: "Fixture session",
        cwd: "/work/fixture",
        parts: conversation(40, { answerChars: 1500 }),
      },
      // Four pages of 15 exchanges.
      "claude:sess-long-01": { title: "Long fixture session", parts: conversation(60, { answerChars: 3200 }) },
      // Exchange 5's answer runs past where a part is cut, and ends with a phrase.
      "claude:sess-cut-01": {
        title: "Cut fixture session",
        parts: conversation(10).map((p, k) =>
          k === 27 ? { ...p, text: `${"A long answer. ".repeat(600)}The heron sleeps by the river.` } : p,
        ),
      },
      // The session of the very-long-names test: a long title and folder, and texts with long runs that do not break.
      "claude:6f1c2a9e-4b7d-4e2a-9c1d-3f5e7a8b9c0d": {
        title: `Fix the nightly builds of the shared platform monorepo ${"and its canary shadow traffic ".repeat(4)}`,
        cwd: "/Users/someone/projects/a-very-long-monorepo-name/packages/a-deeply-nested-package/src/and/deeper",
        parts: [
          {
            role: "user",
            kind: "text",
            text: `Why does https://ci.example-company-holdings-international.com/${"build-artifacts/".repeat(16)}log fail?`,
          },
          { role: "assistant", kind: "thinking", text: `Reading ${"packages/".repeat(60)}`, model: "m-fixture" },
          {
            role: "assistant",
            kind: "text",
            text: [
              "The log says:",
              `\`\`\`\n${"E".repeat(400)}\n\`\`\``,
              `| ${Array.from({ length: 12 }, (_, k) => `column-${k}-with-a-long-header`).join(" | ")} |`,
              `| ${Array(12).fill("---").join(" | ")} |`,
              `| ${Array(12).fill("value").join(" | ")} |`,
              `Run \`${"--flag-".repeat(40)}\` again.`,
            ].join("\n\n"),
            model: "claude-sonnet-5-5-20261101-extended-context-preview",
          },
          {
            role: "assistant",
            kind: "tool_use",
            name: "Bash",
            text: JSON.stringify({ command: `grep -r ${"z".repeat(300)} .`, description: "Find it" }),
            model: "m-fixture",
          },
          { role: "tool", kind: "tool_result", text: "/".repeat(500) },
        ],
      },
    });
    sessionCli = cli;

    const probe = http.createServer();
    await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
    pluginPort = (probe.address() as AddressInfo).port;
    await new Promise<void>((r) => probe.close(() => r()));

    startPlugin = async (apiToken) => {
      if (pluginSrv) {
        const old = pluginSrv;
        old.closeAllConnections();
        await new Promise<void>((r) => old.close(() => r()));
      }
      const srv = createServer({
        magpie,
        ledger: ledger as Ledger,
        port: pluginPort,
        source: "e2e-stub",
        aiModel: "claude-sonnet-5-5",
        configStore,
        aiFile: path.join(tmpDir, "ai-threads.json"),
        apiToken,
        // magpie's recordings, turned on by a test that writes the settings file.
        sessions: {
          bin: cli.bin,
          recordings: path.join(tmpDir, "gateway-conversations"),
          settingsFile: path.join(tmpDir, "magpie-settings.json"),
        },
      });
      await new Promise<void>((r) => srv.listen(pluginPort, "127.0.0.1", r));
      pluginSrv = srv;
    };
    await startPlugin("a".repeat(32));

    proxySrv = http.createServer((req, res) => {
      const u = req.url || "/";
      if (u === "/favicon.ico") {
        res.writeHead(204);
        res.end();
        return;
      }
      const appearance = `lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}&bc=${encodeURIComponent(BC)}`;
      // `/host` is magpie web's window, which frames the service through its proxy; `/desktop` is the
      // desktop window, which frames the service directly, sandboxed, and loads it with ext=1 (page/boot.js).
      const hostPage = new URL(u, "http://host");
      if (hostPage.pathname === "/host" || hostPage.pathname === "/desktop") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        const ext = hostPage.searchParams.get("ext") === "1" ? "&ext=1" : "";
        // `bridge=1`: magpie names its origin in the page's address (as `_o`, magpie web only) and answers the
        // page's options.get and options.set, as pluginpages.js does, keeping what was set in window.__sets, and
        // image.copy and image.save, keeping each picture's size and its centre pixel in window.__images.
        const bridge = hostPage.searchParams.get("bridge") === "1";
        const origin = bridge ? `&_o=${encodeURIComponent(`http://127.0.0.1:${proxyPort}`)}` : "";
        // `view`, `period`, `rows`, `cols` and `mode` pass on to the page.
        const view = ["view", "period", "rows", "cols", "mode"]
          .filter((k) => hostPage.searchParams.has(k))
          .map((k) => `&${k}=${encodeURIComponent(hostPage.searchParams.get(k) || "")}`)
          .join("");
        const frame =
          hostPage.pathname === "/host"
            ? `src="/_magpie/plugin/e2etest/_magpie/service/?${appearance}${ext}${origin}${view}"`
            : `sandbox="allow-scripts" src="http://127.0.0.1:${pluginPort}/?${appearance}&ext=1${view}"`;
        const answers = bridge
          ? `<script>
              window.__options = { port: 4311, url: "", key: "", aiModel: "", extra: "kept" };
              window.__sets = [];
              window.__images = [];
              addEventListener("message", async (e) => {
                const m = e.data;
                if (e.source !== document.getElementById("pf").contentWindow || !m || m.magpie !== 1) return;
                if (m.method === "image.copy" || m.method === "image.save") {
                  const png = m.params.png;
                  window.__asked = (window.__asked || []).concat([[m.method, png && png.type, png && png.size]]);
                  const bmp = await createImageBitmap(png).catch((err) => {
                    window.__asked.push(["decode failed", String(err)]);
                    throw err;
                  });
                  const c = new OffscreenCanvas(bmp.width, bmp.height).getContext("2d");
                  c.drawImage(bmp, 0, 0);
                  window.__images.push({ method: m.method, type: png.type, w: bmp.width, h: bmp.height, name: m.params.name || "",
                    corner: [...c.getImageData(2, 2, 1, 1).data] });
                  const result = m.method === "image.save" ? { path: "/Users/someone/Downloads/" + m.params.name + ".png" } : { ok: true };
                  e.source.postMessage({ magpie: 1, id: m.id, result }, "*");
                  return;
                }
                if (m.method === "options.set") {
                  window.__sets.push(m.params.options);
                  window.__options = m.params.options;
                } else if (m.method !== "options.get") return;
                e.source.postMessage({ magpie: 1, id: m.id, result: window.__options }, "*");
              });
            </script>`
          : "";
        res.end(
          `<!doctype html><html><body style="margin:0;background:#1a1a1e">${answers}<iframe id="pf" style="width:100vw;height:100vh;border:0;display:block" ${frame}></iframe></body></html>`,
        );
        return;
      }
      if (u.startsWith("/_magpie/plugin/e2etest/_magpie/service/")) {
        const qIdx = u.indexOf("?");
        const qs = qIdx >= 0 ? u.slice(qIdx) : "";
        // A proxy that signs readers in by a SameSite cookie gets it only with the frame's own
        // navigations: the frame's fetches and the scripts it loads come without one.
        if (blockCrossOriginFetch && req.headers["sec-fetch-dest"] !== "iframe") {
          blockedFetchCount += 1;
          blockedRequests.push({ at: Date.now(), dest: String(req.headers["sec-fetch-dest"] || ""), url: u });
          res.writeHead(302, { Location: "https://example.invalid/cdn-cgi/access/login" });
          res.end();
          return;
        }
        const fwdHeaders: http.OutgoingHttpHeaders = {};
        if (req.headers.origin) fwdHeaders.origin = req.headers.origin;
        if (req.headers["content-type"]) fwdHeaders["content-type"] = req.headers["content-type"];
        if (req.headers["accept-encoding"]) fwdHeaders["accept-encoding"] = req.headers["accept-encoding"];
        const preq = http.request(
          { hostname: "127.0.0.1", port: pluginPort, path: `/${qs}`, method: req.method, headers: fwdHeaders },
          (pres) => {
            if (
              pres.statusCode === 200 &&
              !qs.includes("format=") &&
              /^text\/html/.test(pres.headers["content-type"] || "")
            )
              frameDocLoads += 1;
            const headers: http.OutgoingHttpHeaders = { ...pres.headers };
            const prevCsp =
              typeof headers["content-security-policy"] === "string" ? headers["content-security-policy"] : "";
            const sandboxCsp =
              "sandbox allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads; frame-ancestors 'self'";
            headers["content-security-policy"] = prevCsp ? `${prevCsp}; ${sandboxCsp}` : sandboxCsp;
            res.writeHead(pres.statusCode || 200, headers);
            pres.pipe(res);
          },
        );
        req.pipe(preq);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    await new Promise<void>((r) => proxySrv?.listen(0, "127.0.0.1", r));
    proxyPort = (proxySrv.address() as AddressInfo).port;

    const launched = await launchChrome(chromePath, path.join(tmpDir, "chrome-profile"));
    chromeProc = launched.proc;
    chromeStderr = launched.stderr;
    cdp = new CdpClient(launched.wsUrl);
    await cdp.connect();

    const targetRes = await cdp.send("Target.createTarget", { url: "about:blank" });
    const targetId = String(targetRes.targetId);
    const attachRes = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    pageSession = String(attachRes.sessionId);

    await cdp.send("Page.enable", {}, pageSession);
    await cdp.send("Runtime.enable", {}, pageSession);
    await cdp.send("Log.enable", {}, pageSession);
    // Pages opened without `lang` follow Accept-Language; pin it so the suite does not depend on this machine's locale.
    userAgent = String((await cdp.send("Browser.getVersion")).userAgent);
    await cdp.send("Emulation.setUserAgentOverride", { userAgent, acceptLanguage: "en-US" }, pageSession);
    // macOS's Reduce Motion reaches headless Chrome as prefers-reduced-motion: reduce, and GitHub's macOS runner image
    // turns it on. Pin a Mac without it; a test of the reduced form sets that itself.
    await setMotion("no-preference");
    await cdp.send(
      "Target.setAutoAttach",
      { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
      pageSession,
    );

    cdp.on("Target.attachedToTarget", async (params) => {
      const info = params.targetInfo as Record<string, unknown> | undefined;
      const sid = typeof params.sessionId === "string" ? params.sessionId : "";
      if (info?.type === "iframe" && sid) {
        childSessions.set(sid, info);
        try {
          await cdp?.send("Runtime.enable", {}, sid);
          await cdp?.send("Log.enable", {}, sid);
        } catch {
          /* ignore detached */
        }
      }
    });
    cdp.on("Fetch.requestPaused", (params, sid) => onFetchPaused(String(params.requestId), sid));
    cdp.on("Target.detachedFromTarget", (params) => {
      if (typeof params.sessionId === "string") childSessions.delete(params.sessionId);
    });
    cdp.on("Runtime.consoleAPICalled", (params) => {
      if (params.type === "error") {
        const args = Array.isArray(params.args)
          ? (params.args as Array<{ value?: unknown; description?: string }>)
          : [];
        const text = args.map((a) => String(a.value ?? a.description ?? "")).join(" ");
        consoleErrors.push(text);
      }
    });
    cdp.on("Runtime.exceptionThrown", (params) => {
      const det = params.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
      pageErrors.push(det?.exception?.description || det?.text || "exception");
    });
    cdp.on("Log.entryAdded", (params) => {
      const entry = params.entry as { level?: string; text?: string } | undefined;
      // Newer Chrome logs a refused focus() in a sandboxed frame without user activation as an error;
      // the focus is simply not moved and the page is unaffected.
      if (entry?.level === "error" && !entry.text?.includes("focus-without-user-activation")) {
        consoleErrors.push(`[log] ${entry.text || ""}`);
      }
    });
  };

  let setUpDone = false;
  before(async () => {
    try {
      await setUp();
      setUpDone = true;
    } catch (err) {
      // node:test prints a hook's error only in its closing summary, which a run stopped from outside never reaches
      process.stderr.write(`\nThe suite's setup failed: ${err instanceof Error ? err.stack : err}\n`);
      throw err;
    }
  });

  // It runs after a failed setup as well, and ends what that setup started, whatever it got to: anything left open,
  // such as Chrome's output pipes or a connection to a server, keeps this process from exiting.
  after(async () => {
    if (!setUpDone && chromeStderr) {
      process.stderr.write(`\nChrome's stderr during the suite's setup:\n${chromeStderr() || "(empty)"}\n`);
    }
    cdp?.close();
    if (chromeProc) await stopChrome(chromeProc);
    ledger?.stop();
    proxySrv?.closeAllConnections();
    pluginSrv?.closeAllConnections();
    if (proxySrv) await new Promise<void>((r) => proxySrv?.close(() => r()));
    if (pluginSrv) await new Promise<void>((r) => pluginSrv?.close(() => r()));
    if (tmpDir) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
      } catch {
        /* ignore residual lock */
      }
    }
  });

  test("desktop dark: all 6 views switch without reload, errors or horizontal overflow, with the theme background", async () => {
    await setViewport(1280, 800, false);
    clearErrors();
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=usage&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}&bc=${encodeURIComponent(BC)}`,
    );

    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ptabs button.on"))`));
    await evalIn(`window.__E2E_ALIVE = 1`);

    const init = await evalIn<{ htmlBg: string; bodyBg: string; overflow: number }>(`({
      htmlBg: getComputedStyle(document.documentElement).backgroundColor,
      bodyBg: getComputedStyle(document.body).backgroundColor,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    })`);
    assert.equal(init.htmlBg, "rgb(22, 22, 25)");
    assert.equal(init.bodyBg, "rgb(22, 22, 25)");
    assert.ok(init.overflow <= 1, `horizontal overflow on usage: ${init.overflow}px`);

    for (const label of [
      "Analysis",
      "Requests & sessions",
      "Accounts & limits",
      "Failures & retries",
      "AI assistant",
      "Usage",
    ]) {
      await evalIn(`(() => {
        const btn = [...document.querySelectorAll(".ptabs button")].find((b) => b.textContent.includes(${JSON.stringify(label)}));
        if (!btn) throw new Error("tab not found: " + ${JSON.stringify(label)});
        btn.click();
      })()`);
      await waitFor(() =>
        evalIn<boolean>(`(() => {
          const on = document.querySelector(".ptabs button.on")?.textContent || "";
          const stage = document.querySelector(".view-stage");
          return on.includes(${JSON.stringify(label)}) && Boolean(stage) && stage.offsetHeight > 120;
        })()`),
      );
      const check = await evalIn<{ alive: boolean; overflow: number }>(`({
        alive: window.__E2E_ALIVE === 1,
        overflow: document.documentElement.scrollWidth - window.innerWidth,
      })`);
      assert.equal(check.alive, true, `tab "${label}" triggered unexpected full page reload`);
      assert.ok(check.overflow <= 1, `horizontal overflow on "${label}": ${check.overflow}px`);
    }

    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("filter popover opens within the viewport and closes on Escape without errors", async () => {
    clearErrors();
    await evalIn(`(() => {
      const btn = [...document.querySelectorAll(".ptabs button")].find((b) => b.textContent.includes("Analysis"));
      btn?.click();
    })()`);
    await waitFor(() =>
      evalIn<boolean>(`Boolean(document.querySelector(".ptabs button.on")?.textContent?.includes("Analysis"))`),
    );
    await evalIn(`(() => {
      const btn = [...document.querySelectorAll("button")].find((b) => b.textContent.includes("Gateway key"));
      if (!btn) throw new Error("filter button not found");
      btn.click();
    })()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".pop"))`));
    const rect = await evalIn<{
      left: number;
      right: number;
      top: number;
      bottom: number;
      w: number;
      h: number;
    }>(`(() => {
      const r = document.querySelector(".pop").getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, w: window.innerWidth, h: window.innerHeight };
    })()`);
    assert.ok(rect.left >= 0 && rect.right <= rect.w + 1);
    assert.ok(rect.top >= 0 && rect.bottom <= rect.h + 1);
    await evalIn(
      `(document.activeElement || document).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`,
    );
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".pop")`));
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("the calendar's today and a quick range are magpie's days, not the browser's", async () => {
    assert.ok(cdp && ledger);
    await setViewport(1280, 800, false);
    clearErrors();
    // magpie at UTC+14 and the browser at UTC-11 are 25 hours apart, so their dates always differ.
    ledger.adoptClock({ offset: 14 * 60, shift: 0 });
    await cdp.send("Emulation.setTimezoneOverride", { timezoneId: "Pacific/Pago_Pago" }, pageSession);
    try {
      const at = (days: number) => new Date(Date.now() + 14 * 3600000 + days * 86400000).toISOString().slice(0, 10);
      const today = at(0);
      const yesterday = at(-1);
      await goto(`http://127.0.0.1:${pluginPort}/?view=usage&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-bar .range-opt"))`));
      await evalIn(`document.querySelector(".view-bar .range-opt").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".rm-day.today"))`));
      const shown = await evalIn<{ today: string; month: string }>(`({
        today: document.querySelector(".rm-day.today").textContent,
        month: document.querySelector(".rm-month").textContent,
      })`);
      const monthOf = (day: string) =>
        new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", { year: "numeric", month: "long", timeZone: "UTC" });
      assert.deepEqual(shown, { today: String(Number(today.slice(8))), month: monthOf(today) });

      await evalIn(`[...document.querySelectorAll(".rm-span")].find((b) => b.textContent === "Yesterday").click()`);
      await waitFor(() => evalIn<boolean>(`new URLSearchParams(location.search).get("period") === "custom"`));
      const range = await evalIn<{ from: string | null; to: string | null; label: string }>(`(() => {
        const q = new URLSearchParams(location.search);
        return { from: q.get("from"), to: q.get("to"), label: document.querySelector(".view-bar .range-opt").textContent };
      })()`);
      const name = new Date(`${yesterday}T12:00:00Z`).toLocaleDateString("en-US", {
        weekday: "short",
        month: "short",
        day: "numeric",
        timeZone: "UTC",
      });
      assert.deepEqual({ from: range.from, to: range.to }, { from: yesterday, to: yesterday });
      assert.ok(range.label.includes(name), `range label "${range.label}" should name ${name}`);
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      await cdp.send("Emulation.setTimezoneOverride", { timezoneId: "" }, pageSession);
      ledger.adoptClock(LOCAL_CLOCK);
    }
  });

  test("filter picker: values picked by keyboard and left out reach the URL, the pill and the picker again", async () => {
    clearErrors();
    const pageUrl = (view: string) =>
      `http://127.0.0.1:${pluginPort}/?view=${view}&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}&bc=${encodeURIComponent(BC)}`;
    await goto(pageUrl("usage"));
    const openModelPicker = () =>
      evalIn(`(() => {
        const btn = [...document.querySelectorAll(".view-bar .filter-btn")].find((b) => b.textContent.includes("Model"));
        if (!btn) throw new Error("model filter button not found");
        btn.click();
      })()`);
    const key = (k: string, ctrl = false) =>
      evalIn(
        `document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(k)}, ctrlKey: ${ctrl}, bubbles: true }))`,
      );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-bar .filter-btn"))`));
    await openModelPicker();
    await waitFor(() => evalIn<boolean>(`document.activeElement?.closest(".filter-pop") !== null`));
    const names = await evalIn<string[]>(
      `[...document.querySelectorAll(".filter-pop li[role=option] .name")].map((x) => x.textContent)`,
    );
    assert.ok(names.length >= 2, `model options: ${names.length}`);
    await key("Enter");
    await key("ArrowDown");
    await key("Enter");
    await waitFor(() =>
      evalIn<boolean>(`document.querySelectorAll(".filter-pop li[aria-selected=true]").length === 2`),
    );
    await evalIn(`(() => {
      const btn = [...document.querySelectorAll(".filter-pop .fp-mode button")].find((b) => b.textContent === "All except selected");
      btn.click();
      document.querySelector(".filter-pop input").focus();
    })()`);
    await key("Enter", true);
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".filter-pop")`));
    await waitFor(() => evalIn<boolean>(`new URLSearchParams(location.search).get("model")?.startsWith("!") === true`));
    const model = await evalIn<string>(`new URLSearchParams(location.search).get("model")`);
    assert.equal(model, `!${[names[0], names[1]].sort().join(",")}`);
    const pill = await evalIn<string>(
      `document.querySelector(".view-bar .filter-btn.on.is-exclude")?.textContent || ""`,
    );
    assert.match(pill, /^Modelnot /);

    await openModelPicker();
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".filter-pop.is-exclude"))`));
    const kept = await evalIn<string[]>(
      `[...document.querySelectorAll(".filter-pop li[aria-selected=true] .name")].map((x) => x.textContent)`,
    );
    assert.deepEqual(kept.sort(), [names[0], names[1]].sort());
    await key("Escape");
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".filter-pop")`));
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
    // The next tests start on the analysis view and watch the page for reloads from here on.
    await goto(pageUrl("analysis"));
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ptabs button.on"))`));
    await evalIn(`window.__E2E_ALIVE = 1`);
  });

  test("floating co-view AI window: borderless nested styles apply, and a streamed send runs without reload or errors", async () => {
    clearErrors();
    await evalIn(`document.querySelector(".coai-fab")?.click()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".coai-win"))`));

    const flat = await evalIn<{
      boxBorder: string | null;
      modelBorder: string | null;
      suggestBorder: string | null;
      winAlpha: number;
    }>(`(() => {
      ${COLOR_FNS}
      const box = document.querySelector(".coai-dock .ai-box");
      const modelBtn = document.querySelector(".coai-dock .ai-box-bar .text.action");
      const suggest = document.querySelector(".coai-suggest");
      return {
        boxBorder: box ? getComputedStyle(box).borderTopWidth : null,
        modelBorder: modelBtn ? getComputedStyle(modelBtn).borderTopWidth : null,
        suggestBorder: suggest ? getComputedStyle(suggest).borderTopWidth : null,
        winAlpha: parse(getComputedStyle(document.querySelector(".coai-win")).backgroundColor)[3],
      };
    })()`);
    assert.equal(flat.boxBorder, "0px");
    assert.equal(flat.modelBorder, "0px");
    assert.equal(flat.suggestBorder, "0px");
    assert.equal(flat.winAlpha, 1, "the page shows through the AI window");

    await evalIn(`document.querySelector(".coai-suggest")?.click()`);
    await waitFor(
      () => evalIn<boolean>(`Boolean(document.querySelector(".coai-body")?.textContent?.includes("test passed"))`),
      8000,
    );
    assert.equal(await evalIn<boolean>(`window.__E2E_ALIVE === 1`), true);

    // Open AI history popover and delete the thread, verifying clean deletion and empty state
    await evalIn(`(() => {
      const btn = [...document.querySelectorAll(".coai-head button")].find((b) => b.textContent.includes("History"));
      if (!btn) throw new Error("AI history button not found");
      btn.click();
    })()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".pop .pop-del"))`));
    await evalIn(`document.querySelector(".pop .pop-del")?.click()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".coai-empty"))`));
    assert.equal(await evalIn<boolean>(`window.__E2E_ALIVE === 1`), true);

    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);

    await evalIn(
      `document.querySelector(".coai-head button[title*='Collapse'], .coai-head button[aria-label*='Collapse']")?.click()`,
    );
  });

  test("settings modal: open, load config, test the connection and close without errors; it holds the keyboard's focus while open and gives it back", async () => {
    assert.ok(cdp);
    const client = cdp;
    clearErrors();
    await evalIn(`(() => { const b = document.querySelector("[data-open-settings]"); b.focus(); b.click(); })()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".cfg-modal"))`));
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".cfg-modal")?.textContent?.includes("Loading")`));
    assert.ok(
      await evalIn<boolean>(`document.activeElement?.closest(".cfg-backdrop") != null`),
      "the dialog takes the focus",
    );
    // Tab, then Shift+Tab, go round the dialog's own controls and never reach the page behind it.
    const outside: string[] = [];
    for (const shift of [false, true]) {
      for (let i = 0; i < 30; i++) {
        for (const type of ["rawKeyDown", "keyUp"]) {
          await client.send(
            "Input.dispatchKeyEvent",
            { type, key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, modifiers: shift ? 8 : 0 },
            pageSession,
          );
        }
        const at = await evalIn<string>(
          `(() => { const a = document.activeElement; return a?.closest(".cfg-backdrop") ? "" : a?.tagName + "." + a?.className; })()`,
        );
        if (at) outside.push(at);
      }
    }
    assert.deepEqual(outside, [], "Tab left the dialog");

    const flatCfg = await evalIn<{ top: string | null; bottom: string | null }>(`(() => {
      const st = document.querySelector(".cfg-status");
      return {
        top: st ? getComputedStyle(st).borderTopWidth : null,
        bottom: st ? getComputedStyle(st).borderBottomWidth : null,
      };
    })()`);
    assert.equal(flatCfg.top, "0px");
    assert.equal(flatCfg.bottom, "1px");

    // A request with a header of its own takes a preflight, which an authenticating proxy such as Cloudflare
    // Access refuses for want of its cookie: the settings test goes as a plain text POST, its token in the body.
    await evalIn(`(() => {
      window.__posts = [];
      const real = window.fetch;
      window.fetch = (url, init = {}) => {
        if (init.method === "POST") window.__posts.push({ url: String(url), headers: Object.keys(init.headers || {}), type: (init.headers || {})["Content-Type"], body: String(init.body || "") });
        return real(url, init);
      };
      const btn = [...document.querySelectorAll(".cfg-modal button")].find((b) => b.textContent.includes("Test connection"));
      btn?.click();
    })()`);
    await waitFor(() =>
      evalIn<boolean>(
        `Boolean(document.querySelector(".cfg-modal")?.textContent?.includes("Available") || document.querySelector(".cfg-modal")?.textContent?.includes("passed") || document.querySelector(".cfg-modal .cfg-banner"))`,
      ),
    );
    const posts = await evalIn<{ url: string; headers: string[]; type: string; body: string }[]>(`window.__posts`);
    assert.ok(
      posts.some((p) => p.url.includes("format=settings")),
      JSON.stringify(posts),
    );
    for (const p of posts) {
      assert.deepEqual([p.headers, p.type], [["Content-Type"], "text/plain;charset=UTF-8"], p.url);
      assert.ok(!/[?&]token=/.test(p.url), "no token in the address");
      assert.equal(typeof JSON.parse(p.body).pageToken, "string");
    }
    await evalIn(`document.querySelector(".cfg-close")?.click()`);
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".cfg-modal")`));
    assert.ok(
      await evalIn<boolean>(`document.activeElement?.matches("[data-open-settings]") === true`),
      "the focus goes back to the Settings button",
    );
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("page language differs from the browser language: server text in the data packet and settings modal follows the page language", async () => {
    assert.ok(cdp);
    // magpie's desktop webview sends the system's Accept-Language, which may differ from magpie's language.
    await cdp.send("Emulation.setUserAgentOverride", { userAgent, acceptLanguage: "zh-CN" }, pageSession);
    try {
      clearErrors();
      await goto(`http://127.0.0.1:${pluginPort}/?view=ai&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ptabs button.on"))`));

      // The packet is copied from a selected textarea; keep the text that was selected.
      await evalIn(`(() => {
        const select = HTMLTextAreaElement.prototype.select;
        HTMLTextAreaElement.prototype.select = function () {
          window.__copied = this.value;
          return select.call(this);
        };
      })()`);
      await evalIn(
        `[...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Data packet").click()`,
      );
      const copied = await waitFor(() => evalIn<string>(`window.__copied || ""`));
      assert.match(copied, /^Here is the aggregated stats summary \(JSON\) from the magpie gateway\./);

      await evalIn(`document.querySelector("[data-open-settings]")?.click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".cfg-modal"))`));
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".cfg-modal")?.textContent?.includes("Loading")`));
      await evalIn(
        `[...document.querySelectorAll(".cfg-modal button")].find((b) => b.textContent.includes("Test connection"))?.click()`,
      );
      // The test result line names its target, a text the server writes.
      await waitFor(() =>
        evalIn<boolean>(
          `/Gateway connected|Cannot connect to gateway|Test failed/.test(document.querySelector(".cfg-modal")?.textContent || "")`,
        ),
      );
      const modal = await evalIn<string>(`document.querySelector(".cfg-modal")?.textContent || ""`);
      assert.ok(modal.includes("Local (127.0.0.1"), `settings test target is not in the page's language: ${modal}`);
      await evalIn(`document.querySelector(".cfg-close")?.click()`);
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".cfg-modal")`));
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      await cdp.send("Emulation.setUserAgentOverride", { userAgent, acceptLanguage: "en-US" }, pageSession);
    }
  });

  test("English interface: the 7 views on desktop and mobile show no Chinese interface text, horizontal overflow or errors", async () => {
    for (const [width, height, mobile] of [
      [1280, 800, false],
      [390, 844, true],
    ] as const) {
      await setViewport(width, height, mobile);
      for (const view of ["overview", "usage", "analysis", "requests", "accounts", "anomalies", "ai"]) {
        clearErrors();
        await goto(`http://127.0.0.1:${pluginPort}/?view=${view}&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`);
        await waitFor(() =>
          evalIn<boolean>(`(() => {
            const stage = document.querySelector(".view-stage");
            return Boolean(document.querySelector(".ptabs button.on")) && Boolean(stage) && stage.offsetHeight > 120;
          })()`),
        );
        const page = await evalIn<{ lang: string; chinese: string[]; overflow: number }>(`(() => {
          return {
            lang: document.documentElement.lang,
            chinese: [...new Set(document.body.innerText.match(/\\S*[\\u4e00-\\u9fff]\\S*/g) || [])].slice(0, 10),
            overflow: document.documentElement.scrollWidth - window.innerWidth,
          };
        })()`);
        const where = `${view} at ${width}px`;
        assert.equal(page.lang, "en-US", where);
        assert.deepEqual(page.chinese, [], `Chinese interface text on ${where}`);
        assert.ok(page.overflow <= 1, `horizontal overflow on ${where}: ${page.overflow}px`);
        assert.deepEqual(pageErrors, [], where);
        assert.deepEqual(consoleErrors, [], where);
      }
    }
  });

  test("a request that gets no answer shows a message and changes nothing: no reload, and the next click fetches", async () => {
    assert.ok(cdp);
    const client = cdp;
    await setViewport(1280, 800, false);
    clearErrors();
    await goto(`http://127.0.0.1:${pluginPort}/?view=usage&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ptabs button.on"))`));

    // To the page, a service that is restarting looks like a refused request.
    let refusing = true;
    const navigations: string[] = [];
    client.on("Page.frameNavigated", (params, sid) => {
      const frame = params.frame as { url: string; parentId?: string };
      if (sid === pageSession && !frame.parentId) navigations.push(frame.url);
    });
    onFetchPaused = (requestId, sid) => {
      void client
        .send(
          refusing ? "Fetch.failRequest" : "Fetch.continueRequest",
          refusing ? { requestId, errorReason: "ConnectionRefused" } : { requestId },
          sid,
        )
        .catch(() => {});
    };
    await client.send(
      "Fetch.enable",
      { patterns: [{ urlPattern: "*format=json*", requestStage: "Request" }] },
      pageSession,
    );
    try {
      await evalIn(`window.__E2E_ALIVE = 1; document.querySelectorAll(".ptabs button")[2].click()`);
      await waitFor(() =>
        evalIn<boolean>(
          `/Could not reach the Insights service/.test(document.getElementById("toast")?.textContent || "")`,
        ),
      );
      assert.equal(
        await evalIn<boolean>(`document.querySelector("#tab-usage").classList.contains("on")`),
        true,
        "the failed switch left the current view",
      );
    } finally {
      refusing = false;
      await client.send("Fetch.disable", {}, pageSession);
    }
    await evalIn(`document.querySelectorAll(".ptabs button")[2].click()`);
    await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".ptabs button")[2].classList.contains("on")`));
    assert.equal(await evalIn<number>(`window.__E2E_ALIVE`), 1, "the page reloaded");
    assert.deepEqual(navigations, []);
    assert.doesNotMatch(await evalIn<string>(`location.search`), /nf=/);
    assert.deepEqual(pageErrors, []);
  });

  test("a slow load shows a skeleton for a view not loaded yet in the tab panel and at the height of the view it replaces, and dims and disables the shown view while it reloads", async () => {
    assert.ok(cdp);
    const client = cdp;
    await setViewport(1280, 800, false);
    clearErrors();
    await goto(`http://127.0.0.1:${pluginPort}/?view=usage&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ptabs button.on"))`));
    onFetchPaused = (requestId, sid) => {
      setTimeout(() => void client.send("Fetch.continueRequest", { requestId }, sid).catch(() => {}), 1200);
    };
    await client.send(
      "Fetch.enable",
      { patterns: [{ urlPattern: "*format=json*", requestStage: "Request" }] },
      pageSession,
    );
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const footTop = `Math.round(document.querySelector(".foot").getBoundingClientRect().top + scrollY)`;
    try {
      const footBefore = await evalIn<number>(footTop);
      await evalIn(
        `[...document.querySelectorAll(".ptabs button")].find((b) => b.textContent.includes("Accounts")).click()`,
      );
      await sleep(400);
      const switching = await evalIn<{
        tab: string;
        skeleton: string;
        stages: number;
        bar: string;
        barTop: number;
        foot: number;
        panel: string;
      }>(`({
        tab: document.querySelector(".ptabs button.on")?.textContent || "",
        skeleton: document.querySelector('.view-stage[aria-busy="true"] [data-skeleton]')?.dataset.skeleton || "",
        stages: document.querySelectorAll(".view-stage").length,
        bar: document.querySelector('.view-stage[aria-busy="true"] .view-bar')?.textContent || "",
        barTop: Math.round(document.querySelector(".view-bar")?.getBoundingClientRect().top || 0),
        foot: ${footTop},
        panel: (() => {
          const panel = document.getElementById(document.querySelector(".ptabs button.on").getAttribute("aria-controls"));
          return panel ? panel.getAttribute("role") + " " + document.getElementById(panel.getAttribute("aria-labelledby"))?.textContent + " " + Boolean(panel.querySelector("[data-skeleton]")) : "none";
        })(),
      })`);
      assert.match(switching.tab, /Accounts/);
      assert.equal(
        switching.panel,
        "tabpanel Accounts & limits true",
        "the skeleton is not the tab panel of the view it loads",
      );
      assert.equal(switching.foot, footBefore, "the content below moved when the skeleton replaced the view");
      assert.equal(switching.skeleton, "accounts", "no accounts-shaped skeleton while the view loads");
      assert.equal(switching.stages, 1, "the old view stayed visible next to the skeleton");
      assert.match(switching.bar, /7d.*Upstream account/, "the accounts filter bar is not kept while loading");
      await waitFor(() =>
        evalIn<boolean>(`!document.querySelector("[aria-busy]") && !document.querySelector(".skeleton")`),
      );
      const barTop = await evalIn<number>(
        `Math.round(document.querySelector(".view-bar").getBoundingClientRect().top)`,
      );
      assert.equal(barTop, switching.barTop, "the filter bar moved when the view arrived");

      await evalIn(
        `[...document.querySelectorAll(".view-stage button")].find((b) => b.textContent.trim() === "7d").click()`,
      );
      await sleep(400);
      const reloading = await evalIn<{ busy: boolean; opacity: string; pointer: string }>(`(() => {
        const stage = document.querySelector(".view-stage");
        return {
          busy: stage?.getAttribute("aria-busy") === "true" && stage.classList.contains("loading"),
          opacity: stage ? getComputedStyle(stage).opacity : "",
          pointer: stage ? getComputedStyle(stage).pointerEvents : "",
        };
      })()`);
      assert.deepEqual(reloading, { busy: true, opacity: "0.55", pointer: "none" });
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".view-stage.loading")`));
    } finally {
      onFetchPaused = (requestId, sid) => {
        void client.send("Fetch.continueRequest", { requestId }, sid).catch(() => {});
      };
      await client.send("Fetch.disable", {}, pageSession);
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("Chinese page: interface text comes from the dictionary the service inlines", async () => {
    clearErrors();
    await goto(`http://127.0.0.1:${pluginPort}/?view=usage&lang=zh&theme=dark`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ptabs button.on"))`));
    const page = await evalIn<{ lang: string; tab: string; title: string }>(`({
      lang: document.documentElement.lang,
      tab: document.querySelector(".ptabs button.on")?.textContent || "",
      title: document.title,
    })`);
    assert.equal(page.lang, "zh-CN");
    assert.equal(page.tab, ZH.Usage);
    assert.equal(page.title, ZH.Insights);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("light theme: correct background and no errors", async () => {
    clearErrors();
    await goto(`http://127.0.0.1:${pluginPort}/?view=usage&lang=en&theme=light`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ptabs button.on"))`));
    const bg = await evalIn<string>(`getComputedStyle(document.documentElement).backgroundColor`);
    assert.equal(bg, "rgb(244, 244, 246)");
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("light theme at 1000px: small labels reach 4.5:1, and the analysis table fits, sorts through the URL and keeps its names in view", async () => {
    await setViewport(1000, 900, false);
    clearErrors();
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=accounts&period=7d&lang=en&theme=light&row=${encodeURIComponent("a:anthropic/acct-alpha@example.com")}`,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".acct-panel .acct-k"))`));
    // Every text of the list and the open panel, their colours mixed from the theme's as the page draws them
    assert.deepEqual(await evalIn<string[]>(LOW_CONTRAST_TEXT), []);

    await goto(`http://127.0.0.1:${pluginPort}/?view=analysis&period=7d&rows=model&cols=callerKey&lang=en&theme=light`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage table .th-sort"))`));
    const layout = await evalIn<{ fits: boolean; first: string; sortable: number }>(`(() => {
      const t = document.querySelector(".view-stage table");
      return {
        fits: t.scrollWidth <= t.closest(".scroll").clientWidth + 1,
        first: getComputedStyle(t.querySelector("tbody td")).position,
        sortable: t.querySelectorAll("thead th[aria-sort], thead th .th-sort").length,
      };
    })()`);
    assert.ok(layout.fits, "analysis table wider than its card at 1000px");
    assert.equal(layout.first, "static", "the names stick only while the table is scrolled sideways");
    assert.ok(layout.sortable > 2);
    const totals = () =>
      evalIn<number[]>(
        `[...document.querySelector(".view-stage table").querySelectorAll("tbody tr:not(.aa-fold)")].map((tr) => Number(tr.querySelector("td.aa-total b")?.textContent.replace(/[$,]/g, "")))`,
      );
    // The ranking is by the total, highest first, so Total is lit descending and a click turns it ascending.
    assert.equal(
      await evalIn<string>(`document.querySelector(".view-stage table th[aria-sort=descending]")?.textContent || ""`),
      "Total",
    );
    await evalIn(
      `[...document.querySelectorAll(".view-stage table .th-sort")].find((b) => b.textContent === "Total").click()`,
    );
    await waitFor(() => evalIn<boolean>(`new URLSearchParams(location.search).get("sort") === "total"`));
    await waitFor(() =>
      evalIn<boolean>(`document.querySelector(".view-stage table th[aria-sort=ascending]")?.textContent === "Total"`),
    );
    const ascending = await totals();
    assert.ok(ascending.length >= 2);
    assert.deepEqual(
      ascending,
      [...ascending].sort((a, b) => a - b),
    );
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("accounts beside magpie's sidebar: arrows are icons, the account and key lists fit, filters beyond two join More at 820px, and small text passes", async () => {
    assert.ok(magpieStub);
    clearErrors();
    const pageUrl = (q: string, theme = "light") =>
      `http://127.0.0.1:${pluginPort}/?${q}&period=24h&lang=en&theme=${theme}&tk=${encodeURIComponent(theme === "light" ? LIGHT_TK : DARK_TK)}`;
    const overflowing = `[...document.querySelectorAll(".view-stage .scroll")]
      .filter((s) => s.offsetWidth && s.scrollWidth > s.clientWidth + 1)
      .map((s) => s.firstElementChild.className + ": " + s.scrollWidth + " > " + s.clientWidth)`;
    const textArrows = `[...document.querySelectorAll(".view-bar button, .view-stage button, .view-stage th")].map((e) => e.textContent).filter((x) => /[←→↓↑↗›]/.test(x))`;
    const ready = () =>
      waitFor(() =>
        evalIn<boolean>(
          `Boolean(document.querySelector(".view-bar .filter-btn") && document.querySelector(".view-stage .subscription-card"))`,
        ),
      );

    await setViewport(1000, 800, false);
    await goto(pageUrl("view=accounts&provider=anthropic"));
    await ready();
    assert.deepEqual(await evalIn<string[]>(textArrows), []);
    assert.deepEqual(await evalIn<string[]>(LOW_CONTRAST_TEXT), []);

    magpieStub.hasAdmin = true;
    try {
      // Views are cached by their query, so each query below is one no earlier build has seen.
      const listsFit = `[...document.querySelectorAll(".view-stage .acct-list")]
        .filter((l) => l.scrollWidth > l.clientWidth + 1)
        .map((l) => l.scrollWidth + " > " + l.clientWidth)`;
      await goto(pageUrl("view=accounts"));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .acct-row[data-row^='k:']"))`));
      assert.deepEqual(await evalIn<string[]>(overflowing), []);
      assert.deepEqual(await evalIn<string[]>(listsFit), []);

      await setViewport(820, 800, false);
      await goto(pageUrl("view=accounts"));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .acct-row[data-row^='k:']"))`));
      assert.deepEqual(await evalIn<string[]>(listsFit), []);
      const bar = await evalIn<{ rows: number; buttons: string[] }>(`(() => {
        const tops = [];
        for (const e of document.querySelector(".view-bar").children) {
          const y = e.getBoundingClientRect().top;
          if (e.offsetWidth && !tops.some((t) => Math.abs(t - y) < 8)) tops.push(y);
        }
        return { rows: tops.length, buttons: [...document.querySelectorAll(".view-bar .filter-btn")].map((b) => b.textContent) };
      })()`);
      assert.equal(bar.rows, 1, `filter bar on ${bar.rows} rows`);
      assert.ok(!bar.buttons.includes("Upstream account"), bar.buttons.join(" | "));
      assert.deepEqual(await evalIn<string[]>(overflowing), []);
      await evalIn(
        `[...document.querySelectorAll(".view-bar .filter-btn")].find((b) => b.textContent === "More").click()`,
      );
      await waitFor(() => evalIn<boolean>(`document.activeElement?.closest(".pop") != null`));
      assert.equal(await evalIn<string>(`document.querySelector(".pop li")?.textContent`), "Upstream account");
      await evalIn(
        `document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))`,
      );
      await waitFor(() => evalIn<boolean>(`document.activeElement?.closest(".filter-pop") != null`));
      await evalIn(
        `document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`,
      );

      await setViewport(1000, 800, false);
      for (const theme of ["light", "dark"]) {
        for (const q of ["view=accounts&callerKey=k1", "view=analysis&rows=model&cols=callerKey"]) {
          await goto(pageUrl(q, theme));
          await ready();
          assert.deepEqual(await evalIn<string[]>(LOW_CONTRAST_TEXT), [], `${theme} ${q}`);
        }
      }
    } finally {
      magpieStub.hasAdmin = false;
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  /** A real mouse click at the middle of the row's first later cell that holds no button or link. */
  const clickRowBlank = async (rowSel: string, sid = pageSession): Promise<void> => {
    assert.ok(cdp);
    const at = await evalIn<{ x: number; y: number } | null>(
      `(() => {
        const row = document.querySelector(${JSON.stringify(rowSel)});
        if (!row) return null;
        row.scrollIntoView({ block: "center" });
        const cell = [...row.cells].slice(1).find((c) => c.offsetWidth > 0 && !c.querySelector("button, a, [role=button]"));
        const r = cell.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`,
      sid,
    );
    assert.ok(at, `no row ${rowSel}`);
    for (const type of ["mousePressed", "mouseReleased"]) {
      await cdp.send("Input.dispatchMouseEvent", { type, x: at.x, y: at.y, button: "left", clickCount: 1 }, sid);
    }
  };

  test("a row that leads somewhere is clicked anywhere: accounts' key and account rows open in place, analysis rows and pivot names pick, and a button inside keeps its own click", async () => {
    clearErrors();
    await setViewport(1280, 900, false);
    const pageUrl = (q: string) => `http://127.0.0.1:${pluginPort}/?${q}&period=24h&lang=en&theme=light`;
    const search = () => evalIn<string>(`location.search`);
    const shown = (sel: string) =>
      waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(${JSON.stringify(sel)}))`));

    // A gateway key's and an account's row open their panels in place, wherever they are clicked; the panel's
    // buttons keep their own clicks. Views are cached by their query, so the admin key's lists come under a query not
    // used before.
    assert.ok(magpieStub);
    magpieStub.hasAdmin = true;
    try {
      const clickRow = async (sel: string) => {
        const at = await evalIn<{ x: number; y: number }>(`(() => {
          const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();
          return { x: r.right - 4, y: r.top + r.height / 2 };
        })()`);
        assert.ok(cdp);
        for (const type of ["mousePressed", "mouseReleased"]) {
          await cdp.send("Input.dispatchMouseEvent", { type, ...at, button: "left", clickCount: 1 }, pageSession);
        }
      };
      await goto(pageUrl("view=accounts&agent=claude"));
      for (const row of [".view-stage .acct-row[data-row^='k:']", ".view-stage .acct-row[data-row^='a:']"]) {
        await shown(row);
        await clickRow(row);
        await waitFor(() => evalIn<boolean>(`document.querySelector(${JSON.stringify(row)}).ariaExpanded === "true"`));
        assert.match(await search(), /view=accounts&.*row=/);
      }
      assert.equal(await evalIn<number>(`document.querySelectorAll(".view-stage [aria-expanded=true]").length`), 1);

      // Copy name in a key's panel copies and stays.
      await clickRow(".view-stage .acct-row[data-row^='k:']");
      await shown(".acct-panel .acct-links button:nth-child(2)");
      await evalIn(`document.querySelector(".acct-panel .acct-links button:nth-child(2)").click()`);
      await new Promise((r) => setTimeout(r, 400));
      assert.match(await search(), /view=accounts/);
      assert.equal(await evalIn<string>(`document.querySelector("#toast")?.textContent || ""`), "Copied Key name");
    } finally {
      magpieStub.hasAdmin = false;
    }

    // Analysis: a row of the table without a split picks itself, and so does the name cell of a pivot row.
    await goto(pageUrl("view=analysis&cols=none"));
    await shown(".view-stage .aa-table tbody tr[tabindex]");
    await clickRowBlank(".view-stage .aa-table tbody tr[tabindex]");
    await waitFor(async () => /cell=/.test(await search()));
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .aa-table tbody tr.picked"))`));

    await goto(pageUrl("view=analysis&cols=provider"));
    await shown(".view-stage .aa-table tbody td[role=button]:first-child");
    const at = await evalIn<{ x: number; y: number }>(
      `(() => {
        const td = document.querySelector(".view-stage .aa-table tbody td[role=button]:first-child");
        td.scrollIntoView({ block: "center" });
        const r = td.getBoundingClientRect();
        return { x: r.right - 3, y: r.bottom - 3 };
      })()`,
    );
    assert.ok(cdp);
    for (const type of ["mousePressed", "mouseReleased"]) {
      await cdp.send(
        "Input.dispatchMouseEvent",
        { type, x: at.x, y: at.y, button: "left", clickCount: 1 },
        pageSession,
      );
    }
    await waitFor(async () => /cell=/.test(await search()));
    assert.deepEqual(pageErrors, []);
  });

  /* ------------------------------ Accounts & limits with fourteen accounts ------------------------------ */

  /** Runs `fn` with the accounts fixture: its quotas, accounts, keys and cooldown, and its requests in the ledger. */
  const withAccounts = async (fn: (fx: AccountsFixture) => Promise<void>): Promise<void> => {
    assert.ok(magpieStub && ledger);
    const fx = makeAccountsFixture();
    magpieStub.fixture = fx;
    magpieStub.hasAdmin = true;
    magpieStub.lifted = fx.lifted;
    ledger.merge(fx.rows);
    try {
      await fn(fx);
    } finally {
      magpieStub.fixture = null;
      magpieStub.hasAdmin = false;
      magpieStub.lifted = {};
      ledger.drop(Date.now() - 2 * 86400_000, Date.now() + 1, routeIn(ROUTE_BASE, ROUTE_END));
    }
  };
  const accountsUrl = (q: string) =>
    `http://127.0.0.1:${pluginPort}/?view=accounts&${q}&lang=en&theme=light&tk=${encodeURIComponent(LIGHT_TK)}`;
  /** Every list row: its key, its top on screen and its height. */
  const listRows = () =>
    evalIn<{ y: number; keys: string[]; tops: number[]; heights: number[] }>(`(() => {
      const rows = [...document.querySelectorAll(".view-stage .acct-row[data-row]")];
      return {
        y: scrollY,
        keys: rows.map((r) => r.dataset.row),
        tops: rows.map((r) => r.getBoundingClientRect().top),
        heights: rows.map((r) => r.getBoundingClientRect().height),
      };
    })()`);
  /** A real click on a row, right of its name; a row off screen is scrolled into view first. */
  const clickListRow = async (key: string): Promise<void> => {
    assert.ok(cdp);
    const at = await evalIn<{ x: number; y: number }>(`(() => {
      const row = document.querySelector('[data-row="' + CSS.escape(${JSON.stringify(key)}) + '"]');
      if (row.getBoundingClientRect().bottom > innerHeight) row.scrollIntoView({ block: "center" });
      const r = row.getBoundingClientRect();
      return { x: r.right - 6, y: r.top + r.height / 2 };
    })()`);
    for (const type of ["mousePressed", "mouseReleased"]) {
      await cdp.send("Input.dispatchMouseEvent", { type, ...at, button: "left", clickCount: 1 }, pageSession);
    }
  };
  const expanded = (key: string) =>
    evalIn<boolean>(
      `document.querySelector('[data-row="' + CSS.escape(${JSON.stringify(key)}) + '"]')?.ariaExpanded === "true"`,
    );

  test("accounts: a row shows at most six items and the first screen every enabled account; a panel opens under its row, moving only the rows below it, one at a time", async () => {
    clearErrors();
    await setViewport(1316, 820, false);
    await withAccounts(async () => {
      await goto(accountsUrl("period=today"));
      await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".acct-row[data-row^='a:']").length === 12`));
      const items = await evalIn<{ accounts: number[]; keys: number[] }>(`(() => {
        const count = (sel) => [...document.querySelectorAll(sel)].map((r) => r.querySelectorAll(":scope > [data-slot]").length);
        return { accounts: count(".acct-row[data-row^='a:']"), keys: count(".acct-row[data-row^='k:']") };
      })()`);
      assert.ok(Math.max(...items.accounts) <= 6, `account row items ${items.accounts}`);
      assert.ok(items.keys.length > 0 && Math.max(...items.keys) <= 5, `key row items ${items.keys}`);
      // A title only where the text is cut short; an account with a balance alone shows it in its row.
      assert.deepEqual(
        await evalIn<string[]>(
          `[...document.querySelectorAll(".acct-list [title]")].filter((el) => el.scrollWidth <= el.clientWidth).map((el) => el.title)`,
        ),
        [],
      );
      assert.match(
        await evalIn<string>(`document.querySelector('[data-row="a:deepseek/ds@example.com"]').innerText`),
        /Balance\s+¥120\.50/,
      );
      // The first screen: every enabled account with its windows, time and status.
      assert.deepEqual(
        await evalIn<string[]>(
          `[...document.querySelectorAll(".acct-row[data-row^='a:']")].filter((r) => r.getBoundingClientRect().bottom > innerHeight).map((r) => r.dataset.row)`,
        ),
        [],
      );

      const before = await listRows();
      assert.ok(
        before.heights.every((h) => h >= 40),
        `rows ${before.heights}`,
      );
      await clickListRow(before.keys[2]);
      await waitFor(() => expanded(before.keys[2]));
      const opened = await listRows();
      const panel = await evalIn<number>(`document.querySelector(".acct-panel").getBoundingClientRect().height`);
      assert.ok(panel > 60, `panel ${panel}px`);
      assert.equal(opened.y, before.y);
      before.tops.forEach((top, i) => {
        const shift = i <= 2 ? 0 : panel;
        assert.ok(Math.abs(opened.tops[i] - top - shift) <= 1, `row ${i + 1}: ${top} → ${opened.tops[i]}`);
        assert.ok(Math.abs(opened.heights[i] - before.heights[i]) <= 0.5, `row ${i + 1} height`);
      });

      await clickListRow(before.keys[4]);
      await waitFor(() => expanded(before.keys[4]));
      assert.equal(await evalIn<number>(`document.querySelectorAll("[aria-expanded=true]").length`), 1);
      await evalIn(
        `document.querySelector('[data-row="' + CSS.escape(${JSON.stringify(before.keys[4])}) + '"]').dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`,
      );
      await waitFor(async () => !(await expanded(before.keys[4])));
      assert.equal(
        await evalIn<string>(`document.activeElement?.dataset.row || ""`),
        before.keys[4],
        "the focus goes back to the row",
      );
      const closed = await listRows();
      before.tops.forEach((top, i) => {
        assert.ok(Math.abs(closed.tops[i] + closed.y - top - before.y) <= 1, `row ${i + 1} back in place`);
      });
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    });
  });

  test("accounts: a refresh keeps the order, the open panel and the scroll position when new data ranks the rows otherwise, and the summary names the account that became urgent; a reload opens the same panel", async () => {
    clearErrors();
    await setViewport(1316, 700, false);
    await withAccounts(async (fx) => {
      assert.ok(ledger);
      const open = "a:gemini/g1@example.com";
      await goto(accountsUrl(`period=24h&row=${encodeURIComponent(open)}`));
      await waitFor(() => expanded(open));
      await evalIn(`window.scrollTo(0, 260)`);
      await new Promise((r) => setTimeout(r, 200));
      const before = await listRows();
      assert.equal(before.y, 260);
      // g2's 5-hour window now at 97% would put it among the urgent ones, and new requests change every cost.
      const g2 = fx.quotas.find((q) => q.user === "g2@example.com");
      assert.ok(g2?.windows?.[0]);
      g2.windows[0].used = 97;
      ledger.merge(
        fx.rows.slice(0, 6).map((r, i) => ({
          ...r,
          route_id: ROUTE_BASE + 900 + i,
          providerAccount: "g2@example.com",
          provider: "gemini",
          providerName: "Gemini",
          cost: 40,
        })),
      );
      await waitFor(
        () => evalIn<boolean>(`document.querySelector(".acct-summary").textContent.includes("g2@example.com")`),
        20_000,
      );
      const after = await listRows();
      assert.deepEqual(after.keys, before.keys);
      assert.equal(after.y, before.y);
      assert.ok(await expanded(open));

      // The browser restores nothing of its own, so only the page can bring the position back.
      await evalIn(`history.scrollRestoration = "manual"`);
      assert.ok(cdp);
      await cdp.send("Page.reload", {}, pageSession);
      await waitFor(() => expanded(open));
      await new Promise((r) => setTimeout(r, 300));
      assert.ok(Math.abs((await evalIn<number>("scrollY")) - before.y) <= 2, "the reload keeps the scroll position");
      assert.equal(await evalIn<string>("history.scrollRestoration"), "manual");
      assert.deepEqual(pageErrors, []);
    });
  });

  test("accounts: with no new data, a row reads its window's reset and its cooldown's end as they pass", async () => {
    clearErrors();
    await setViewport(1316, 820, false);
    await withAccounts(async (fx) => {
      assert.ok(magpieStub);
      const at = Date.now() + 6000;
      const g1 = fx.quotas.find((q) => q.user === "g1@example.com");
      assert.ok(g1?.windows?.[0]);
      g1.windows[0].resetsAt = new Date(at).toISOString();
      magpieStub.lifted = { "workbuddy@wb@example.com": new Date(at).toISOString() };
      await goto(accountsUrl("period=today"));
      const g1Text = `document.querySelector('[data-row="a:gemini/g1@example.com"]')?.textContent || ""`;
      const wbDot = `document.querySelector('[data-row="a:workbuddy/wb@example.com"] .acct-dot')?.className || ""`;
      await waitFor(async () => (await evalIn<string>(g1Text)).includes("5 hours"));
      assert.doesNotMatch(await evalIn<string>(g1Text), /awaiting reading/);
      assert.equal(await evalIn<string>(wbDot), "acct-dot warn");
      // Long before the page asks whether the data changed (every 15 s), and it has not.
      await new Promise((r) => setTimeout(r, Math.max(0, at - Date.now())));
      await waitFor(
        async () =>
          /awaiting reading/.test(await evalIn<string>(g1Text)) && (await evalIn<string>(wbDot)) === "acct-dot ok",
        1500,
      );
      assert.deepEqual(pageErrors, []);
    });
  });

  test("accounts: a run-out time that has passed reads as now in the row, the panel and the summary, in English and Chinese", async () => {
    clearErrors();
    await setViewport(1316, 820, false);
    await withAccounts(async (fx) => {
      // g1's 5-hour window rose 3 points every 5 minutes to 96% 10 minutes ago: at that pace it was full 3 minutes ago.
      const g1 = fx.quotas.find((q) => q.user === "g1@example.com");
      const five = g1?.windows?.[0];
      assert.ok(five?.resetsAt);
      five.used = 96;
      const reset = Date.parse(five.resetsAt);
      const last = Date.now() - 10 * 60_000;
      fx.history.push({
        provider: "gemini",
        user: "g1@example.com",
        lines: [
          {
            name: "5 hours",
            points: Array.from({ length: 11 }, (_, i) => ({
              at: new Date(last - (10 - i) * 5 * 60_000).toISOString(),
              left: 100 - (66 + 3 * i),
              start: new Date(reset - 5 * 3600_000).toISOString(),
              resetsAt: new Date(reset).toISOString(),
            })),
          },
        ],
      });
      const key = "a:gemini/g1@example.com";
      const texts = () =>
        evalIn<{ row: string; panel: string[]; summary: string[] }>(`(() => ({
          row: document.querySelector('[data-row="${key}"] [data-slot="when"]')?.textContent || "",
          panel: [...document.querySelectorAll(".acct-wline .wl-notes .warn-text")]
            .map((el) => el.textContent)
            .filter((x) => /Runs out|用尽/.test(x)),
          summary: [...document.querySelectorAll(".acct-summary > span")].map((el) => el.textContent),
        }))()`);
      for (const [lang, row, panel, summary] of [
        ["en", "Runs out now", /^Runs out now at the pace of the last \d+m$/, "Runs out now g1@example.com"],
        ["zh", "即将用尽", /^按最近 \d+ 分钟的速度，即将用尽$/, "即将用尽 g1@example.com"],
      ] as const) {
        await goto(accountsUrl(`period=today&row=${encodeURIComponent(key)}`).replace("lang=en", `lang=${lang}`));
        await waitFor(() => expanded(key));
        const got = await texts();
        assert.equal(got.row, row, lang);
        assert.equal(got.panel.length, 1, `${lang}: ${JSON.stringify(got.panel)}`);
        assert.match(got.panel[0], panel);
        assert.ok(got.summary.includes(summary), `${lang}: ${JSON.stringify(got.summary)}`);
      }
      assert.deepEqual(pageErrors, []);
    });
  });

  test("accounts: Back from a drill-down comes back to the same scroll position, the row still open and the focus on the link used", async () => {
    clearErrors();
    await setViewport(1316, 700, false);
    await withAccounts(async () => {
      await goto(accountsUrl("period=7d"));
      await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".acct-row[data-row^='a:']").length === 12`));
      const key = await evalIn<string>(`(() => {
        window.scrollTo(0, 600);
        const bar = document.querySelector("header.bar").getBoundingClientRect().bottom;
        return [...document.querySelectorAll(".acct-row[data-row^='a:']")].find((r) => r.getBoundingClientRect().top > bar).dataset.row;
      })()`);
      await clickListRow(key);
      await waitFor(() => expanded(key));
      await evalIn(`window.scrollTo(0, 600)`);
      await new Promise((r) => setTimeout(r, 150));
      const left = await evalIn<number>("scrollY");
      assert.equal(left, 600);
      await evalIn(`document.querySelector(".acct-panel [data-focus-key=usage]").click()`);
      await waitFor(() =>
        evalIn<boolean>(`location.search.includes("view=usage") && Boolean(document.querySelector(".kpi-card"))`),
      );
      await evalIn(`document.querySelectorAll(".head-steps button")[0].click()`);
      await waitFor(() => evalIn<boolean>(`location.search.includes("view=accounts")`));
      await waitFor(() => expanded(key));
      await new Promise((r) => setTimeout(r, 300));
      assert.ok(Math.abs((await evalIn<number>("scrollY")) - left) <= 2, `scrollY ${await evalIn<number>("scrollY")}`);
      assert.equal(await evalIn<string>(`document.activeElement?.dataset.focusKey || ""`), "usage");
      assert.deepEqual(pageErrors, []);
    });
  });

  test("Back to a step left at the page's end on a phone lands there, though the view takes its full height after it draws", async () => {
    assert.ok(ledger);
    clearErrors();
    await setViewport(390, 600, true);
    const now = Date.now();
    ledger.merge(manyKeys(46000, now));
    const shown: Record<string, string> = {
      analysis: `Boolean(document.querySelector(".view-stage .aa-table tbody tr"))`,
      usage: `Boolean(document.querySelector(".view-stage .kpi-card"))`,
    };
    const tab = async (label: string, view: string) => {
      await evalIn(
        `[...document.querySelectorAll(".ptabs button")].find((b) => b.textContent.includes(${JSON.stringify(label)})).click()`,
      );
      await waitFor(() => evalIn<boolean>(`location.search.includes("view=${view}") && ${shown[view]}`));
    };
    try {
      for (const [view, other, otherLabel] of [
        ["analysis", "usage", "Usage"],
        ["usage", "analysis", "Analysis"],
      ]) {
        await goto(
          `http://127.0.0.1:${pluginPort}/?view=${view}&period=7d&lang=en&theme=light&tk=${encodeURIComponent(LIGHT_TK)}`,
        );
        await waitFor(() => evalIn<boolean>(shown[view]));
        await new Promise((r) => setTimeout(r, 300));
        const left = await evalIn<number>(
          `(() => { scrollTo(0, document.documentElement.scrollHeight); return Math.round(scrollY); })()`,
        );
        assert.ok(left > 200, `${view}: scrollY ${left}`);
        await tab(otherLabel, other);
        // A phone's Back is in the header's menu.
        await evalIn(`document.querySelector(".head-more").click()`);
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".page-menu"))`));
        await evalIn(
          `[...document.querySelectorAll(".page-menu button")].find((b) => b.textContent === "Back").click()`,
        );
        await waitFor(() => evalIn<boolean>(`location.search.includes("view=${view}") && ${shown[view]}`));
        await new Promise((r) => setTimeout(r, 1200));
        const back = await evalIn<number>("Math.round(scrollY)");
        assert.ok(Math.abs(back - left) <= 1, `${view}: scrollY ${back} of ${left}`);
      }
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(now - 24 * 3600_000, now, routeIn(46000, 46016));
      await setViewport(1280, 800, false);
    }
  });

  test("accounts: Ask AI puts an editable prompt about the account in the dock and sends nothing", async () => {
    clearErrors();
    await setViewport(1316, 820, false);
    await withAccounts(async () => {
      assert.ok(magpieStub);
      const open = "a:codex/prolite@example.com";
      await goto(accountsUrl(`period=7d&row=${encodeURIComponent(open)}`));
      await waitFor(() => expanded(open));
      const sent = magpieStub.chatCalls;
      await evalIn(
        `[...document.querySelectorAll(".acct-panel .acct-links button")].find((b) => b.textContent === "Ask AI…").click()`,
      );
      const prompt = await waitFor(() => evalIn<string>(`document.querySelector("#coai-input")?.value || ""`));
      assert.match(prompt, /codex\/prolite@example\.com/);
      assert.doesNotMatch(prompt, /action card/i);
      await new Promise((r) => setTimeout(r, 500));
      assert.equal(magpieStub.chatCalls, sent, "the prompt was sent");
      assert.equal(await evalIn<string>(`document.querySelector("#coai-input").value`), prompt);
      await evalIn(
        `document.querySelector("#coai-input").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`,
      );
      assert.deepEqual(pageErrors, []);
    });
  });

  test("accounts on a phone: nothing wider than the screen, rows of 48px or more, finger-sized panel buttons, and each idle key listed once", async () => {
    clearErrors();
    await setViewport(390, 844, true);
    try {
      await withAccounts(async () => {
        const open = "a:claude/main@example.com";
        await goto(accountsUrl(`period=7d&row=${encodeURIComponent(open)}`));
        await waitFor(() => expanded(open));
        const phone = await evalIn<{ over: number; rows: number[]; buttons: number[] }>(`({
          over: document.documentElement.scrollWidth - innerWidth,
          rows: [...document.querySelectorAll(".acct-row")].map((r) => Math.round(r.getBoundingClientRect().height)),
          buttons: [...document.querySelectorAll(".acct-panel .acct-links button")].map((b) => Math.round(b.getBoundingClientRect().height)),
        })`);
        assert.ok(phone.over <= 1, `${phone.over}px wider than the screen`);
        assert.ok(
          phone.rows.every((h) => h >= 48),
          `rows ${phone.rows}`,
        );
        assert.ok(phone.buttons.length >= 5 && phone.buttons.every((h) => h >= 44), `buttons ${phone.buttons}`);
        // At any scroll position, a row's second line ends clear of the AI ball, and a window that reset says so in
        // short.
        const underBall = await evalIn<string[]>(`(async () => {
          const out = new Set();
          const ball = document.querySelector(".coai-fab").getBoundingClientRect();
          const max = document.documentElement.scrollHeight - innerHeight;
          for (let y = 0; y <= max + 20; y += 20) {
            scrollTo(0, y);
            await new Promise((r) => requestAnimationFrame(r));
            for (const el of document.querySelectorAll(".acct-row > [data-slot=win], .acct-row > [data-slot=when]")) {
              const range = document.createRange();
              range.selectNodeContents(el);
              for (const r of range.getClientRects()) {
                if (r.right > ball.left && r.left < ball.right && r.bottom > ball.top && r.top < ball.bottom) out.add(el.textContent);
              }
            }
          }
          scrollTo(0, 0);
          return [...out];
        })()`);
        assert.deepEqual(underBall, []);
        // A row's names, in short, its figures and the words saying a window reset keep their whole width: a title would
        // not help on a phone. The open panel names the windows in full.
        const meters = await evalIn<{ cut: string[]; names: string[]; panel: string[] }>(`(() => {
          const shown = (sel) => [...document.querySelectorAll(sel)].filter((el) => el.getClientRects().length && el.textContent.trim());
          const over = (el) => el.scrollWidth > el.clientWidth + 0.5 || el.getBoundingClientRect().right > el.closest(".win-meter, .acct-row").getBoundingClientRect().right + 0.5;
          return {
            cut: shown(".acct-row .wm-name, .acct-row .wm-n, .acct-row .wm-fig, .acct-row > [data-slot=concurrency]").filter(over).map((el) => el.innerText),
            names: [...new Set(shown(".acct-row[data-row^='a:'] .wm-name").map((el) => el.innerText))],
            panel: [...new Set(shown(".acct-panel .wl-name").map((el) => el.innerText))],
          };
        })()`);
        assert.deepEqual(meters.cut, []);
        assert.ok(
          ["5h", "7d", "Total"].every((n) => meters.names.includes(n)),
          `row names ${meters.names}`,
        );
        assert.ok(
          ["5 hours", "7 days"].every((n) => meters.panel.includes(n)),
          `panel names ${meters.panel}`,
        );
        const mainRow = await evalIn<string>(
          `document.querySelector('[data-row="a:claude/main@example.com"]').innerText`,
        );
        assert.match(mainRow, /Has reset/);
        assert.doesNotMatch(mainRow, /awaiting/);

        const listed: string[] = [];
        for (const tab of ["With limits", "No limit", "No requests"]) {
          await evalIn(
            `[...document.querySelectorAll(".section .segs button")].find((b) => b.textContent.startsWith(${JSON.stringify(tab)})).click()`,
          );
          await waitFor(() =>
            evalIn<boolean>(
              `[...document.querySelectorAll(".section .segs button.on")].some((b) => b.textContent.startsWith(${JSON.stringify(tab)}))`,
            ),
          );
          await new Promise((r) => setTimeout(r, 100));
          listed.push(
            ...(await evalIn<string[]>(
              `[...document.querySelectorAll(".acct-row[data-row^='k:']")].map((r) => r.dataset.row)`,
            )),
          );
          assert.ok((await evalIn<number>(`document.documentElement.scrollWidth - innerWidth`)) <= 1, tab);
        }
        for (const idle of ["k:kf-idle1", "k:kf-idle2", "k:kf-idle3"]) {
          assert.equal(listed.filter((k) => k === idle).length, 1, idle);
        }
        assert.deepEqual(pageErrors, []);
      });
    } finally {
      await setViewport(1280, 800, false);
    }
  });

  test("every view keeps the page's width, the tabs' place and one length for the header's and the bar's lines, scrolling or not", async () => {
    clearErrors();
    await setViewport(1600, 700, false);
    const measure = async (view: string) => {
      await goto(`http://127.0.0.1:${pluginPort}/?view=${view}&period=24h&lang=en&theme=light`);
      await waitFor(() =>
        evalIn<boolean>(`Boolean(document.querySelector("[role=tab]")) && !document.querySelector(".skeleton")`),
      );
      return evalIn<{ client: number; tab: number; head: string; bar: string; scrolls: boolean }>(`(() => {
        const line = (sels) => {
          for (const s of sels) {
            const e = document.querySelector(s);
            if (e && parseFloat(getComputedStyle(e).borderBottomWidth) > 0) {
              const b = e.getBoundingClientRect();
              return Math.round(b.left) + "-" + Math.round(b.right);
            }
          }
          return "none";
        };
        return {
          client: document.documentElement.clientWidth,
          tab: Math.round(document.querySelector("[role=tab]").getBoundingClientRect().left),
          head: line(["header.bar", "header.bar .page-head"]),
          bar: line([".view-bar", ".ai-subbar", ".ai-subbar-inner"]),
          scrolls: document.documentElement.scrollHeight > innerHeight,
        };
      })()`);
    };
    const usage = await measure("usage");
    const ai = await measure("ai");
    assert.equal(usage.scrolls, true, "Usage outgrows a 700px window");
    assert.equal(ai.scrolls, false);
    assert.equal(usage.head, usage.bar, "the header's line and the view bar's line");
    assert.deepEqual(
      { client: ai.client, tab: ai.tab, head: ai.head, bar: ai.bar },
      { client: usage.client, tab: usage.tab, head: usage.head, bar: usage.bar },
      "the AI view, which does not scroll, against Usage, which does",
    );
    assert.deepEqual(pageErrors, []);
  });

  test("a wheel over the AI window scrolls the window only: never the page under it, at the conversation's ends or over its title bar", async () => {
    assert.ok(cdp);
    clearErrors();
    await setViewport(1280, 700, false);
    await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=24h&lang=en&theme=light`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".coai-fab"))`));
    await evalIn(`document.querySelector(".coai-fab").click()`);
    // Until it has grown out of the ball, the window takes the pointer only inside the circle drawn so far.
    await waitFor(() =>
      evalIn<boolean>(
        `document.getElementById("coai-win")?.getAnimations().length === 0 && Boolean(document.querySelector(".coai-body"))`,
      ),
    );
    // a conversation longer than the window
    await evalIn(`(() => {
      const d = document.createElement("div");
      d.style.cssText = "height: 2000px; flex: none";
      document.querySelector(".coai-body").appendChild(d);
    })()`);
    const wheel = async (sel: string, dy: number, bodyTop: string) => {
      await evalIn(
        `(() => { const b = document.querySelector(".coai-body"); b.scrollTop = ${bodyTop}; window.scrollTo(0, 200); })()`,
      );
      const at = await evalIn<{ x: number; y: number }>(
        `(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + Math.min(r.height / 2, 16) }; })()`,
      );
      for (let i = 0; i < 4; i++) {
        await cdp?.send(
          "Input.dispatchMouseEvent",
          { type: "mouseWheel", x: at.x, y: at.y, deltaX: 0, deltaY: dy },
          pageSession,
        );
      }
      await new Promise((r) => setTimeout(r, 300));
      return evalIn<number>(`Math.round(scrollY)`);
    };
    assert.ok(
      (await evalIn<number>(`document.documentElement.scrollHeight - innerHeight`)) > 300,
      "the page can scroll",
    );
    assert.equal(await wheel(".coai-body", 200, "b.scrollHeight"), 200, "the conversation at its end");
    assert.equal(await wheel(".coai-body", -200, "0"), 200, "the conversation at its start");
    assert.equal(await wheel(".coai-head", 200, "0"), 200, "the title bar");
    assert.equal(await wheel(".coai-dock", 200, "0"), 200, "the input row");
    // The conversation itself still scrolls, and the page does outside the window.
    await wheel(".coai-body", 200, "0");
    assert.ok((await evalIn<number>(`document.querySelector(".coai-body").scrollTop`)) > 0);
    assert.ok((await wheel("header.bar .page-head .ptabs", 200, "0")) > 200, "the page outside the window");
    await evalIn(`document.querySelector(".coai-fab").click()`);
    assert.deepEqual(pageErrors, []);
  });

  test("the AI ball sits on the page's right edge; a click, Cmd+K and a coai=1 address all grow the window out of it, and a drag along the edge moves both and is kept", async () => {
    assert.ok(cdp);
    const session = pageSession;
    clearErrors();
    await setViewport(1280, 800, false);
    const url = `http://127.0.0.1:${pluginPort}/?view=usage&period=24h&lang=en&theme=light`;
    await goto(url);
    type Box = { top: number; right: number; bottom: number; left: number };
    const box = (sel: string) =>
      evalIn<Box | null>(`(() => {
        const e = document.querySelector(${JSON.stringify(sel)});
        if (!e) return null;
        const r = e.getBoundingClientRect();
        return { top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom), left: Math.round(r.left) };
      })()`);
    const mouse = (type: string, x: number, y: number) =>
      cdp?.send(
        "Input.dispatchMouseEvent",
        { type, x, y, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1 },
        session,
      );
    const click = async (b: Box) => {
      const x = (b.left + b.right) / 2;
      const y = (b.top + b.bottom) / 2;
      await mouse("mousePressed", x, y);
      await mouse("mouseReleased", x, y);
    };
    const drag = async (b: Box, toY: number) => {
      const x = (b.left + b.right) / 2;
      const y = (b.top + b.bottom) / 2;
      await mouse("mousePressed", x, y);
      for (let i = 1; i <= 6; i++) await mouse("mouseMoved", x, y + ((toY - y) * i) / 6);
      await mouse("mouseReleased", x, toY);
      // the ball eases back from the size it has while dragged
      await waitFor(() => evalIn<boolean>(`document.getElementById("coai-fab").getAnimations().length === 0`));
    };
    // the window has finished growing, or is gone once it has shrunk back
    const grown = () =>
      waitFor(() =>
        evalIn<boolean>(`(() => {
          const w = document.getElementById("coai-win");
          return Boolean(w) && !w.classList.contains("closing") && w.getAnimations().length === 0;
        })()`),
      );
    const gone = () =>
      waitFor(() =>
        evalIn<boolean>(
          `!document.getElementById("coai-win") && !document.getElementById("coai-fab").classList.contains("under")`,
        ),
      );

    await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("coai-fab"))`));
    assert.equal(await evalIn<boolean>(`Boolean(document.querySelector("header.bar #coai-fab"))`), false);
    // fixed boxes are placed inside the scroll bars
    const vw = await evalIn<number>(`document.documentElement.clientWidth`);
    const vh = await evalIn<number>(`document.documentElement.clientHeight`);
    const headerBottom = await evalIn<number>(
      `Math.round(document.querySelector("header.bar").getBoundingClientRect().bottom)`,
    );
    const low = await box("#coai-fab");
    assert.ok(low);
    assert.deepEqual([low.right, low.bottom, low.right - low.left], [vw - 16, vh - 16, 44], "at the bottom right");

    // Low on the page, the window grows up: its bottom right corner is the ball's, whichever way it opens.
    await click(low);
    await grown();
    const fromClick = await box("#coai-win");
    assert.ok(fromClick);
    assert.deepEqual([fromClick.right, fromClick.bottom], [low.right, low.bottom], "a click");
    assert.ok(fromClick.top >= headerBottom, `the window stays under the header: ${fromClick.top} < ${headerBottom}`);
    await evalIn(`document.querySelector(".coai-head button[aria-label='Collapse']").click()`);
    await gone();
    assert.equal(await evalIn<string>(`document.activeElement?.id`), "coai-fab", "focus goes back to the ball");

    const cmdK = () =>
      evalIn(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }))`);
    await cmdK();
    await grown();
    assert.deepEqual(await box("#coai-win"), fromClick, "Cmd+K");
    await cmdK();
    await gone();

    // Dragged up the edge, the ball opens nothing on release, keeps its edge, and the window then grows down from it.
    await drag(low, 260);
    const high = await box("#coai-fab");
    assert.ok(high);
    assert.equal(high.right, low.right);
    assert.ok(Math.abs(high.top + 22 - 260) <= 1, `the ball follows the pointer: ${high.top}`);
    assert.equal(await evalIn<boolean>(`Boolean(document.getElementById("coai-win"))`), false, "a drag opens nothing");
    await click(high);
    await grown();
    const down = await box("#coai-win");
    assert.ok(down);
    assert.deepEqual([down.right, down.top], [high.right, high.top], "grows down from a high ball");

    // The place is kept, and an address that opens the window places it the same way.
    await goto(`${url}&coai=1`);
    await grown();
    assert.deepEqual(await box("#coai-win"), down, "coai=1 after a reload");
    await evalIn(`document.querySelector(".coai-head button[aria-label='Collapse']").click()`);
    await gone();
    const kept = await box("#coai-fab");
    assert.ok(kept);
    await drag(kept, vh);
    assert.deepEqual(await box("#coai-fab"), low, "held at the bottom of its travel");
    assert.deepEqual(pageErrors, []);
  });

  test("an open row and its details are one block of one shade: no rule at their edge, and a table inside takes the shade", async () => {
    clearErrors();
    await setViewport(1280, 900, false);
    await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=24h&lang=en&theme=light`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#key-tbody tr[tabindex]"))`));
    await evalIn(`document.querySelector("#key-tbody tr[tabindex]").click()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#key-tbody tr.sub table td"))`));
    const look = await evalIn<{ row: string; sub: string; nested: string[]; ruled: string[] }>(`(() => {
      const row = document.querySelector("#key-tbody tr[aria-expanded=true]");
      const sub = row.nextElementSibling;
      const bg = (e) => getComputedStyle(e).backgroundColor;
      return {
        row: bg(row.cells[1]),
        sub: bg(sub.cells[0]),
        nested: [...new Set([...sub.querySelectorAll("th, td")].map(bg).filter((c) => c !== "rgba(0, 0, 0, 0)"))],
        ruled: [sub.cells[0], ...sub.cells[0].children].filter((e) => parseFloat(getComputedStyle(e).borderLeftWidth) > 0).map((e) => e.className),
      };
    })()`);
    assert.equal(look.sub, look.row, "the details take the open row's shade");
    assert.deepEqual(
      look.nested.filter((c) => c !== look.sub),
      [],
      "cells of the table inside are the same shade or clear",
    );
    assert.deepEqual(look.ruled, [], "no rule down the details' left edge");
    assert.deepEqual(pageErrors, []);
  });

  test("a table box never draws a sideways bar of its own, wide or not, and the bar under a wide table is the page's own scroll bar", async () => {
    clearErrors();
    await setViewport(480, 900, false);
    await goto(`http://127.0.0.1:${pluginPort}/?view=analysis&period=7d&cols=model&lang=en&theme=light`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .tbl.wide > .hscroll"))`));
    const bars = await evalIn<{ boxes: string[]; follower: string; page: string }>(`(() => {
      const bar = (e) => {
        const s = getComputedStyle(e, "::-webkit-scrollbar");
        const t = getComputedStyle(e, "::-webkit-scrollbar-thumb");
        return [s.height, t.borderTopWidth, t.borderTopLeftRadius].join(" ");
      };
      const f = document.querySelector(".view-stage .hscroll");
      return {
        // WebKit keeps the bar a box was given when it was laid out, before the table is known to be wide
        boxes: [...document.querySelectorAll(".view-stage :is(.scroll, .tbl-head-view)")].map((b) => getComputedStyle(b, "::-webkit-scrollbar").height),
        follower: bar(f) + " in a " + f.offsetHeight + "px box",
        page: bar(document.documentElement) + " in a " + getComputedStyle(document.documentElement, "::-webkit-scrollbar").height + " box",
      };
    })()`);
    assert.deepEqual([...new Set(bars.boxes)], ["0px"]);
    assert.equal(bars.follower, bars.page);
    assert.deepEqual(pageErrors, []);
  });

  test("Enter or Escape that the input method takes picks its candidate only: no search, no message sent, no window closed", async () => {
    assert.ok(cdp);
    clearErrors();
    await setViewport(1280, 900, false);
    // WebKit ends the composition before the key's keydown: isComposing is false, keyCode is 229
    const key = async (name: "Enter" | "Escape", ime: boolean) => {
      const code = ime ? 229 : { Enter: 13, Escape: 27 }[name];
      for (const type of ["keyDown", "keyUp"]) {
        await cdp?.send(
          "Input.dispatchKeyEvent",
          { type, key: name, code: name, windowsVirtualKeyCode: code },
          pageSession,
        );
      }
      await new Promise((r) => setTimeout(r, 300));
    };
    const typeInto = async (sel: string, text: string) => {
      await evalIn(`document.querySelector(${JSON.stringify(sel)}).focus()`);
      await cdp?.send("Input.insertText", { text }, pageSession);
    };
    const query = () => evalIn<string | null>(`new URLSearchParams(location.search).get("q")`);

    await goto(`http://127.0.0.1:${pluginPort}/?view=requests&period=24h&mode=records&lang=en&theme=light`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#req-search"))`));
    await typeInto("#req-search", "claude");
    await key("Enter", true);
    assert.equal(await query(), null, "the candidate's Enter searches nothing");
    await key("Enter", false);
    await waitFor(async () => (await query()) === "claude");
    // last: Chrome's own Escape empties a search field, which an input method's Escape never reaches
    await key("Escape", true);
    assert.equal(
      await evalIn<string>(`document.activeElement?.id`),
      "req-search",
      "the candidate's Escape keeps the field",
    );

    await evalIn(`document.querySelector(".coai-fab").click()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".coai-dock .ai-textarea"))`));
    await typeInto(".coai-dock .ai-textarea", "hello");
    await key("Enter", true);
    assert.deepEqual(
      await evalIn<{ draft: string; sent: number }>(
        `({ draft: document.querySelector(".coai-dock .ai-textarea").value, sent: document.querySelectorAll(".coai-body .ai-msg-user").length })`,
      ),
      { draft: "hello", sent: 0 },
      "the candidate's Enter sends nothing",
    );
    await key("Escape", true);
    assert.ok(
      await evalIn<boolean>(`Boolean(document.querySelector("#coai-win"))`),
      "the candidate's Escape keeps the window",
    );
    await evalIn(`document.querySelector(".coai-fab").click()`);
    // a key the browser takes for itself (a native key code is one) can open a tab over the page, which then
    // draws no frames and stalls the tests after this one
    assert.equal(await evalIn<string>(`document.visibilityState`), "visible");
    assert.deepEqual(pageErrors, []);
  });

  test("the cost tile's popover projects the month's spend to its end on one line, and says what the projection rests on", async () => {
    clearErrors();
    for (const [width, lang, words] of [
      [820, "en", /^Month-end ≈ \$[\d,.]+$/],
      [1280, "zh", /^预计月底 ≈ \$[\d,.]+$/],
    ] as const) {
      await setViewport(width, 900, false);
      await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=${lang}&theme=light`);
      await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".kpi-card").length === 5`));
      await evalIn(`document.querySelector(".kpi-card .kpi-open").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".kpi-pop .kpi-pop-note"))`));
      const pop = await evalIn<{ text: string; note: string; lines: number }>(`(() => {
        const pop = document.querySelector(".kpi-pop");
        const line = [...pop.querySelectorAll("li .kv")].find((x) => /≈/.test(x.textContent));
        // the line's label and figure are flex items, each one box however many lines it takes; their text's own
        // boxes give the lines
        const tops = new Set();
        const walk = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
        for (let n = walk.nextNode(); n; n = walk.nextNode()) {
          if (!n.textContent.trim()) continue;
          const text = document.createRange();
          text.selectNodeContents(n);
          for (const r of text.getClientRects()) tops.add(Math.round(r.top));
        }
        return { text: line.textContent, note: pop.querySelector(".kpi-pop-note").textContent, lines: tops.size };
      })()`);
      assert.match(pop.text, words, `${width}`);
      assert.match(pop.note, lang === "en" ? /so far this month.* days left at .* a day/ : /本月至今.*剩余.*日均/);
      assert.equal(pop.lines, 1, `${width}: ${JSON.stringify(pop)}`);
    }
    assert.deepEqual(pageErrors, []);
  });

  test("Back and Forward step through views, filters and drill-downs without a page load, with the browser's keys, and a refresh is not a step", async () => {
    clearErrors();
    await setViewport(1280, 900, false);
    await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=24h&lang=en&theme=light`);
    // Model and provider rows filter; a key row opens in place.
    const filterRow = ".view-stage tbody:not(#key-tbody) tr[tabindex]";
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(${JSON.stringify(filterRow)}))`));
    await evalIn(`window.__SAME_DOC = 1`);
    const steps = () =>
      evalIn<{ back: boolean; forward: boolean; search: string }>(
        `(() => {
          const [b, f] = document.querySelectorAll(".head-steps button");
          return { back: !b.disabled, forward: !f.disabled, search: location.search };
        })()`,
      );
    const press = (i: 0 | 1) => evalIn(`document.querySelectorAll(".head-steps button")[${i}].click()`);
    assert.deepEqual(
      { ...(await steps()), search: "" },
      { back: false, forward: false, search: "" },
      "a fresh page has no steps",
    );

    // Two steps: a filter from a row, then another view.
    await evalIn(`document.querySelector(${JSON.stringify(filterRow)}).click()`);
    await waitFor(async () => (await steps()).back);
    const filtered = (await steps()).search;
    await evalIn(
      `[...document.querySelectorAll(".ptabs button")].find((b) => b.textContent.includes("Requests")).click()`,
    );
    await waitFor(async () => /view=requests/.test((await steps()).search));

    // A refresh shows the same step again.
    await evalIn(`document.querySelector(".head-global [aria-label=Refresh]")?.click()`);
    await new Promise((r) => setTimeout(r, 400));

    await press(0);
    await waitFor(async () => (await steps()).search === filtered);
    assert.deepEqual(await steps(), { back: true, forward: true, search: filtered });
    await press(0);
    await waitFor(async () => !/model=/.test((await steps()).search));
    assert.deepEqual(await steps(), {
      back: false,
      forward: true,
      search: "?view=usage&period=24h&lang=en&theme=light",
    });

    // The browser's keys: ⌘] on a Mac, Alt+→ elsewhere.
    const mac = await evalIn<boolean>(`/Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)`);
    await evalIn(
      `document.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(mac ? "]" : "ArrowRight")}, metaKey: ${mac}, altKey: ${!mac}, bubbles: true }))`,
    );
    await waitFor(async () => (await steps()).search === filtered);

    // A new step drops the ones ahead of it.
    await evalIn(
      `[...document.querySelectorAll(".ptabs button")].find((b) => b.textContent.includes("Failures")).click()`,
    );
    await waitFor(async () => /view=anomalies/.test((await steps()).search));
    assert.equal((await steps()).forward, false);
    assert.equal(await evalIn<number>(`window.__SAME_DOC`), 1, "steps never load the page again");
    assert.deepEqual(pageErrors, []);
  });

  test("beside magpie's sidebar: at 1000px no table scrolls in its card, at 820px the KPI tiles keep one row and a scrolled table keeps its first column, fades the columns cut on its right and rules its first column while columns lie to its left", async () => {
    const tableFit = `[...document.querySelectorAll(".view-stage .scroll")]
      .filter((s) => s.offsetWidth && s.scrollWidth > s.clientWidth + 1)
      .map((s) => s.closest(".subscription-card")?.querySelector(".subscription-head b")?.textContent + ": " + s.scrollWidth + " > " + s.clientWidth)`;
    await setViewport(1000, 800, false);
    for (const q of [
      "view=usage&period=7d",
      "view=requests&mode=records",
      "view=requests&mode=sessions",
      "view=anomalies",
    ]) {
      await goto(`http://127.0.0.1:${pluginPort}/?${q}&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ptabs button.on"))`));
      assert.deepEqual(await evalIn<string[]>(tableFit), [], q);
    }

    await setViewport(820, 800, false);
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".kpis"))`));
    const tiles = await evalIn<number[]>(
      `[...new Set([...document.querySelectorAll(".kpis > *")].map((e) => Math.round(e.getBoundingClientRect().top)))]`,
    );
    assert.equal(tiles.length, 1, `KPI tiles on ${tiles.length} rows`);

    // Whatever the data, a table wider than its card: the cues follow the box's width alone.
    await evalIn(`document.querySelector(".view-stage .scroll table").style.minWidth = "1400px"`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .tbl.wide"))`));
    // The fade on the right: a band over the box's last 32px that ends in the card's own shade
    const cues = `(() => {
      const tbl = document.querySelector(".view-stage .tbl.wide");
      const box = tbl.querySelector(":scope > .scroll");
      const first = box.querySelector("tbody tr:not(.sub, .empty-row) > :first-child");
      const band = getComputedStyle(tbl, "::after");
      const card = getComputedStyle(tbl.closest(".subscription-card")).backgroundColor;
      return {
        left: tbl.classList.contains("more-left"),
        right: tbl.classList.contains("more-right"),
        fade: band.content !== "none" && band.width === "32px" && band.backgroundImage.endsWith(card + ")"),
        rule: getComputedStyle(first).boxShadow !== "none",
        sticky: getComputedStyle(first).position === "sticky",
      };
    })()`;
    assert.deepEqual(await evalIn(cues), { left: false, right: true, fade: true, rule: false, sticky: false });
    await evalIn(
      `(() => { const b = document.querySelector(".view-stage .tbl.wide > .scroll"); b.scrollLeft = b.scrollWidth; })()`,
    );
    await waitFor(() =>
      evalIn<boolean>(`document.querySelector(".view-stage .tbl.wide").classList.contains("more-left")`),
    );
    assert.deepEqual(await evalIn(cues), { left: true, right: false, fade: false, rule: true, sticky: true });
    assert.deepEqual(
      await evalIn<string[]>(
        `[...document.querySelectorAll(".view-stage .tbl:not(.wide)")].map((b) => b.className).filter((c) => /more-/.test(c))`,
      ),
      [],
      "a table that fits its card shows a cue",
    );
  });

  test("the analysis swaps its rows and columns in one click, and a sort by a column that is gone goes back to the ranking", async () => {
    clearErrors();
    await setViewport(1280, 800, false);
    await goto(`http://127.0.0.1:${pluginPort}/?view=analysis&period=7d&lang=en&theme=light&rows=model&cols=agent`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-swap"))`));
    const title = () =>
      evalIn<string>(
        `["rows", "cols"].map((k) => document.querySelector("[data-pick=" + k + "]")?.textContent || "").join(" × ")`,
      );
    const before = await title();
    // sort by the first column's cells, after the name, total, change and trend
    await evalIn(`(() => {
      const th = document.querySelector(".aa-table > .scroll thead th.aa-trend + th button");
      th?.click();
    })()`);
    await waitFor(async () => /sort=-?col%3A|sort=-?col:/.test(await evalIn<string>(`location.search`)));
    await evalIn(`document.querySelector(".aa-swap").click()`);
    await waitFor(async () => {
      const q = new URLSearchParams(await evalIn<string>(`location.search`));
      return q.get("rows") === "agent" && q.get("cols") === "model";
    });
    const q = new URLSearchParams(await evalIn<string>(`location.search`));
    assert.equal(q.get("sort"), null, "a sort by a column of the old split is dropped");
    await waitFor(async () => (await title()) !== before);
    const [a, b] = before.split(" × ");
    assert.equal(await title(), `${b} × ${a}`);

    // A split by project folder says how much of the cost has none, as magpie names folders only in its live trace.
    await goto(`http://127.0.0.1:${pluginPort}/?view=analysis&period=7d&lang=en&theme=light&rows=folder&cols=none`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .aa-table tbody tr"))`));
    await evalIn(`document.querySelector("[data-menu=card]").click()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-menu"))`));
    assert.ok(
      (
        await evalIn<string[]>(`[...document.querySelectorAll(".aa-menu .aa-menu-note")].map((n) => n.textContent)`)
      ).some((n) => /^[\d.]+% of the cost has no known project folder: /.test(n)),
    );
    assert.deepEqual(pageErrors, []);
  });

  /**
   * Rows for the analysis tests: 12 models of 24 requests each from two keys over the last day, the first costing
   * most, so each model has 1% of the cost or more and each cell 10 requests or more; route ids from `base`.
   */
  const analysisRows = (base: number, now = Date.now()): RawRequestRow[] =>
    Array.from({ length: 288 }, (_, i) => ({
      ...makeMockRows()[0],
      t: new Date(now - (5 + i * 4) * 60_000).toISOString(),
      route_id: base + i,
      model: `e2e-model-${String(Math.floor(i / 24) + 1).padStart(2, "0")}`,
      callerKeyId: i % 2 ? "k1" : "k2",
      callerKeyName: i % 2 ? "team-alpha" : "team-beta",
      cost: 2 - Math.floor(i / 24) * 0.1,
    }));
  /** Sixteen caller keys of a large share of the cost each, so the analysis's default rows, by key, need scrolling. */
  const manyKeys = (base: number, now = Date.now()): RawRequestRow[] =>
    Array.from({ length: 16 }, (_, i) => ({
      ...makeMockRows()[0],
      t: new Date(now - (5 + i) * 60_000).toISOString(),
      route_id: base + i,
      callerKeyId: `e2e-key-${String(i + 1).padStart(2, "0")}`,
      callerKeyName: `e2e-key-${String(i + 1).padStart(2, "0")}`,
      cost: 20,
    }));
  const analysisUrl = (q: string, theme = "light") =>
    `http://127.0.0.1:${pluginPort}/?view=analysis&period=7d&${q}&lang=en&theme=${theme}${theme === "dark" ? `&tk=${encodeURIComponent(DARK_TK)}` : ""}`;

  test("analysis shows one card, with or without a split and with a cell open, under the view bar and four presets", async () => {
    assert.ok(ledger);
    clearErrors();
    await setViewport(1316, 1000, false);
    const now = Date.now();
    ledger.merge(analysisRows(32000, now));
    try {
      const look = () =>
        evalIn<{ cards: number; presets: string[]; lit: string; rows: number; captions: number }>(`(() => ({
          cards: document.querySelectorAll(".view-stage .subscription-card").length,
          presets: [...document.querySelectorAll(".aa-presets button")].map((b) => b.textContent),
          lit: document.querySelector(".aa-presets button.on")?.textContent || "",
          rows: document.querySelectorAll(".aa-table > .scroll tbody tr:not(.aa-fold, .sub)").length,
          captions: document.querySelectorAll(".aa-caption").length,
        }))()`);
      await goto(analysisUrl(""));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-table tbody td.aa-cell"))`));
      assert.deepEqual(await look(), {
        cards: 1,
        presets: ["Key × model", "Model × date", "Agent × model", "Hour × weekday"],
        lit: "Key × model",
        rows: 2,
        captions: 1,
      });
      await goto(analysisUrl("rows=model&cols=callerKey&cell=e2e-model-03%1Fk1"));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-detail:not([aria-busy=true])"))`));
      const open = await look();
      assert.deepEqual([open.cards, open.lit, open.captions], [1, "", 1]);
      assert.ok(open.rows <= 15, `${open.rows} rows`);
      await goto(analysisUrl("rows=model&cols=none"));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-table tbody tr[tabindex]"))`));
      assert.equal((await look()).cards, 1);
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(now - 24 * 3600_000, now, routeIn(32000, 32288));
    }
  });

  /** The analysis page at `q` in `lang` and `theme`. */
  const analysisIn = (q: string, lang: "en" | "zh", theme = "light") =>
    analysisUrl(q, theme).replace("&lang=en&", `&lang=${lang}&`);
  const WIDE: [number, number, boolean] = [1316, 1000, false];
  const PHONE: [number, number, boolean] = [390, 844, true];
  /** The analysis table's body row named `name`, as an expression. */
  const aaRow = (name: string) =>
    `[...document.querySelectorAll(".aa-table > .scroll tbody tr")].find((tr) => tr.querySelector(".aa-name")?.textContent.trim() === ${JSON.stringify(name)})`;

  test("an open row breaks down by the first dimension that splits it, in English and Chinese, wide and on a phone", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    // One provider, agent and effort; a third of each model's requests from a second account.
    ledger.merge(
      analysisRows(60000, now).map((r, i) => ({
        ...r,
        providerAccount: i % 3 ? "acct-alpha@example.com" : "acct-beta@example.com",
      })),
    );
    try {
      const cases: ["en" | "zh", [number, number, boolean], string][] = [
        ["en", WIDE, "Upstream account"],
        ["zh", WIDE, "上游账号"],
        ["en", PHONE, "Upstream account"],
        ["zh", PHONE, "上游账号"],
      ];
      for (const [lang, size, dim] of cases) {
        await setViewport(...size);
        await goto(analysisIn("rows=model&cols=callerKey&cell=e2e-model-01", lang));
        await waitFor(() =>
          evalIn<boolean>(`Boolean(document.querySelector(".aa-detail:not([aria-busy=true]) [data-pick=parts]"))`),
        );
        const picked = await evalIn<{ dim: string; parts: number }>(`({
          dim: document.querySelector(".aa-detail [data-pick=parts]").textContent,
          parts: document.querySelectorAll(".aa-detail .aa-part").length,
        })`);
        assert.deepEqual(picked, { dim, parts: 2 }, `${lang} at ${size[0]}px`);
      }
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(now - 24 * 3600_000, now, routeIn(60000, 60288));
    }
  });

  test("a rise to ten times or more reads as the multiple, and a duration's change in the unit of its cells, in English and Chinese, wide and on a phone", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    // e2e-model-01 cost $48 in 24 requests of 4.2 s; the week before, $1 in one of 3.8 s.
    ledger.merge([
      ...analysisRows(61000, now),
      {
        ...makeMockRows()[0],
        t: new Date(now - 8 * 86400_000).toISOString(),
        route_id: 61300,
        model: "e2e-model-01",
        cost: 1,
        ms: 3800,
      },
    ]);
    try {
      const change = (wide: boolean) =>
        evalIn<{ text: string; over: boolean }>(`({
          text: ${aaRow("e2e-model-01")}?.querySelector(${JSON.stringify(wide ? "td.aa-delta" : ".aa-under")})?.textContent || "",
          over: [...document.querySelectorAll(".aa-table td.aa-delta, .aa-table .aa-under")].some((x) => x.textContent.includes(">999%")),
        })`);
      const cases: ["en" | "zh", [number, number, boolean], string, string][] = [
        ["en", WIDE, "×48", "+0.4s"],
        ["zh", WIDE, "48 倍", "+0.4 秒"],
        ["en", PHONE, "×48", "+0.4s"],
        ["zh", PHONE, "48 倍", "+0.4 秒"],
      ];
      for (const [lang, size, rise, slower] of cases) {
        const wide = !size[2];
        await setViewport(...size);
        await goto(analysisIn("rows=model&cols=callerKey", lang));
        await waitFor(async () => (await change(wide)).text);
        assert.deepEqual(await change(wide), { text: rise, over: false }, `${lang} at ${size[0]}px`);
        await goto(analysisIn("rows=model&cols=none&metric=avgMs", lang));
        await waitFor(async () => (await change(wide)).text);
        assert.equal((await change(wide)).text, slower, `${lang} at ${size[0]}px`);
      }
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(now - 9 * 86400_000, now, routeIn(61000, 61301));
    }
  });

  test("a ratio's total column and row are named Overall, a sum's Total, in English and Chinese, wide and on a phone", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    ledger.merge(analysisRows(62000, now));
    try {
      const names = () =>
        evalIn<string[]>(`[
          document.querySelector(".aa-table > .scroll thead th.aa-total")?.textContent || "",
          document.querySelector(".aa-table > .scroll tfoot td")?.textContent || "",
        ]`);
      const cases: ["en" | "zh", [number, number, boolean], string[], string[]][] = [
        ["en", WIDE, ["Overall", "Overall"], ["Total", "Column total"]],
        ["zh", WIDE, ["整体", "整体"], ["合计", "列合计"]],
        ["en", PHONE, ["Overall", "Overall"], ["Total", "Column total"]],
        ["zh", PHONE, ["整体", "整体"], ["合计", "列合计"]],
      ];
      for (const [lang, size, ratio, sum] of cases) {
        await setViewport(...size);
        await goto(analysisIn("rows=model&cols=callerKey&metric=hitRate", lang));
        await waitFor(async () => (await names()).every(Boolean));
        assert.deepEqual(await names(), ratio, `${lang} at ${size[0]}px`);
        await goto(analysisIn("rows=model&cols=callerKey&metric=cost", lang));
        await waitFor(async () => (await names()).every(Boolean));
        assert.deepEqual(await names(), sum, `${lang} at ${size[0]}px`);
      }
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(now - 24 * 3600_000, now, routeIn(62000, 62288));
    }
  });

  test("the footnote counts the rows shown, folded and merged into Other as the table holds them, and the fold says it holds Other, in English and Chinese, wide and on a phone", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    // The 12 models of analysisRows, the mock rows' models, and 35 under 1% of the cost: more than 40 rows.
    ledger.merge([
      ...analysisRows(62300, now),
      ...Array.from({ length: 35 }, (_, i) => ({
        ...makeMockRows()[0],
        t: new Date(now - (7 + i) * 60_000).toISOString(),
        route_id: 62600 + i,
        model: `e2e-tiny-${String(i + 1).padStart(2, "0")}`,
        cost: 0.001,
      })),
    ]);
    const patterns = {
      en: {
        caption: /^(\d+) rows by Estimated cost: (\d+) shown, (\d+) folded, (\d+) merged into Other$/,
        fold: /^(\d+) more rows and Other \((\d+) merged\) · \$[\d.,]+$/,
        other: /^Other \((\d+)\)$/,
      },
      zh: {
        caption: /^共 (\d+) 行，按估算费用排序：显示 (\d+) 行，折叠 (\d+) 行，(\d+) 行并入“其他”$/,
        fold: /^另外 (\d+) 行及“其他”（并入 (\d+) 行） · \$[\d.,]+$/,
        other: /^其他 (\d+) 项$/,
      },
    };
    try {
      const rowsShown = `document.querySelectorAll(".aa-table > .scroll tbody tr:not(.aa-fold, .sub)").length`;
      for (const [lang, size] of [
        ["en", WIDE],
        ["zh", PHONE],
        ["en", PHONE],
        ["zh", WIDE],
      ] as const) {
        const p = patterns[lang];
        await setViewport(...size);
        await goto(analysisIn("rows=model&cols=none", lang));
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-fold-btn"))`));
        const look = await evalIn<{ caption: string; fold: string; rows: number }>(`({
          caption: document.querySelector(".aa-caption > span").textContent,
          fold: document.querySelector(".aa-fold-btn").textContent,
          rows: ${rowsShown},
        })`);
        const c = p.caption.exec(look.caption);
        const f = p.fold.exec(look.fold);
        assert.ok(c && f, `${lang} at ${size[0]}px: ${JSON.stringify(look)}`);
        const [total, shown, folded, merged] = c.slice(1).map(Number);
        assert.equal(shown + folded + merged, total, look.caption);
        assert.equal(look.rows, shown, "the rows shown");
        assert.deepEqual(f.slice(1).map(Number), [folded, merged], look.fold);
        await evalIn(`document.querySelector(".aa-fold-btn").click()`);
        await waitFor(() => evalIn<boolean>(`${rowsShown} > ${shown}`));
        const open = await evalIn<{ rows: number; other: string }>(`({
          rows: ${rowsShown},
          other: [...document.querySelectorAll(".aa-table > .scroll tbody .aa-name")].at(-1).textContent.trim(),
        })`);
        assert.equal(open.rows, shown + folded + 1, "the folded rows and Other");
        assert.equal(Number(p.other.exec(open.other)?.[1]), merged, open.other);
      }
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(now - 24 * 3600_000, now, routeIn(62300, 62635));
    }
  });

  test("without a time axis each row has its trend after the change, with the bucket and value under the pointer, in both themes and languages, and none on a phone", async () => {
    assert.ok(ledger && cdp);
    clearErrors();
    const now = Date.now();
    const day = 86400_000;
    // Three models of two requests a day over the week, each day dearer: on the last, e2e-trend-3 costs $42.
    ledger.merge(
      Array.from({ length: 42 }, (_, i) => {
        const k = (i % 3) + 1;
        const d = Math.floor(i / 6);
        return {
          ...makeMockRows()[0],
          t: new Date(now - d * day - (10 + (i % 6)) * 60_000).toISOString(),
          route_id: 63000 + i,
          model: `e2e-trend-${k}`,
          cost: k * (7 - d),
        };
      }),
    );
    const today = new Date(now - 10 * 60_000).toLocaleDateString("sv-SE");
    try {
      const look = () =>
        evalIn<{ head: string; after: boolean; lines: number; stroke: string; s1: string; shown: string }>(`(() => {
          const head = [...document.querySelectorAll(".aa-table > .scroll thead th")];
          const at = head.findIndex((th) => th.classList.contains("aa-trend"));
          const probe = document.body.appendChild(document.createElement("i"));
          probe.style.color = "var(--s1)";
          const s1 = getComputedStyle(probe).color;
          probe.remove();
          const line = ${aaRow("e2e-trend-3")}?.querySelector(".aa-spark polyline");
          return {
            head: head[at]?.textContent || "",
            after: at > 0 && head[at - 1].classList.contains("aa-delta"),
            lines: document.querySelectorAll(".aa-table > .scroll tbody .aa-spark").length,
            stroke: line ? getComputedStyle(line).stroke : "",
            s1,
            shown: head[at] ? getComputedStyle(head[at]).display : "",
          };
        })()`);
      const hover = async () => {
        const at = await evalIn<{ x: number; y: number }>(`(() => {
          const r = ${aaRow("e2e-trend-3")}.querySelector(".aa-spark").getBoundingClientRect();
          return { x: r.right - 2, y: r.top + r.height / 2 };
        })()`);
        await cdp?.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x, y: at.y }, pageSession);
        const tip = await waitFor(() => evalIn<string>(`document.getElementById("tip")?.textContent || ""`));
        await cdp?.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 }, pageSession);
        return tip;
      };
      const cases: ["en" | "zh", string, string, string][] = [
        ["en", "light", "Trend", "Estimated cost"],
        ["en", "dark", "Trend", "Estimated cost"],
        ["zh", "light", "走势", "估算费用"],
        ["zh", "dark", "走势", "估算费用"],
      ];
      await setViewport(...WIDE);
      for (const [lang, theme, head, metric] of cases) {
        await goto(analysisIn("rows=model&cols=callerKey", lang, theme));
        await waitFor(async () => (await look()).lines >= 3);
        const x = await look();
        assert.deepEqual([x.head, x.after, x.shown], [head, true, "table-cell"], `${lang} ${theme}`);
        assert.equal(x.stroke, x.s1, `the line in the first series colour, ${lang} ${theme}`);
        const tip = await hover();
        assert.ok(tip.includes(today) && tip.includes(metric) && tip.includes("$42.00"), tip);
        await shot(`analysis-trend-${lang}-${theme}`);
      }
      // A flat table has it after the change too.
      await goto(analysisIn("rows=model&cols=none", "en"));
      await waitFor(async () => (await look()).lines >= 3);
      assert.equal((await look()).after, true);

      await setViewport(...PHONE);
      await goto(analysisIn("rows=model&cols=callerKey", "en"));
      await waitFor(async () => (await look()).lines >= 3);
      assert.equal((await look()).shown, "none", "hidden on a phone");
      await shot("analysis-trend-phone");

      // A time axis is a trend already.
      await setViewport(...WIDE);
      await goto(analysisIn("rows=model&cols=day", "en"));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-table tbody td.aa-cell"))`));
      assert.equal(await evalIn<number>(`document.querySelectorAll(".aa-trend").length`), 0);
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(now - 8 * day, now, routeIn(63000, 63042));
    }
  });

  test("a cell's details open in a row under it: nothing above moves, the row is as tall from the click until its figures arrive, a click adds no Back step, and Back from its requests brings the cell back where it was", async () => {
    assert.ok(ledger);
    clearErrors();
    await setViewport(1280, 600, false);
    const now = Date.now();
    ledger.merge(analysisRows(33000, now));
    try {
      await goto(analysisUrl("rows=model&cols=callerKey"));
      await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".aa-table tbody td.aa-cell").length >= 24`));
      // Answers come 600 ms late, so the details are seen before their figures arrive.
      await evalIn(`(() => {
        const fetch = (window.__fetch = window.fetch);
        window.fetch = (url, init) =>
          /format=json/.test(String(url)) ? new Promise((r) => setTimeout(r, 600)).then(() => fetch(url, init)) : fetch(url, init);
      })()`);
      const cell = `document.querySelectorAll(".aa-table > .scroll tbody tr")[5].querySelector("td.aa-cell")`;
      const look = () =>
        evalIn<{ y: number; top: number; h: number; busy: boolean; back: boolean; cell: string | null }>(`(() => {
          const row = ${cell}.parentElement;
          const detail = document.querySelector(".aa-detail");
          return {
            y: Math.round(scrollY),
            top: Math.round(row.getBoundingClientRect().top),
            h: detail ? Math.round(detail.getBoundingClientRect().height) : 0,
            busy: detail?.getAttribute("aria-busy") === "true",
            back: !document.querySelectorAll(".head-steps button")[0].disabled,
            cell: new URLSearchParams(location.search).get("cell"),
          };
        })()`);
      await evalIn(`window.scrollTo(0, 160)`);
      await new Promise((r) => setTimeout(r, 200));
      const before = await look();
      assert.ok(before.y > 100, `the page did not scroll: ${before.y}`);
      await evalIn(`${cell}.click()`);
      await new Promise((r) => setTimeout(r, 150));
      const pending = await look();
      assert.equal(pending.busy, true, "the details' figures arrived before they were looked at");
      await waitFor(async () => {
        const x = await look();
        return x.cell !== null && !x.busy;
      });
      const loaded = await look();
      for (const x of [pending, loaded]) {
        assert.ok(Math.abs(x.y - before.y) <= 1, `scrolled from ${before.y} to ${x.y}`);
        assert.ok(Math.abs(x.top - before.top) <= 1, `the row moved from ${before.top} to ${x.top}`);
      }
      assert.equal(pending.h, 220);
      assert.equal(loaded.h, pending.h);
      assert.equal(loaded.back, false, "a cell click added a Back step");

      await evalIn(`document.querySelector(".aa-detail .aa-close").click()`);
      await waitFor(async () => (await look()).h === 0);
      const closed = await look();
      assert.ok(Math.abs(closed.y - before.y) <= 1 && Math.abs(closed.top - before.top) <= 1, JSON.stringify(closed));
      await waitFor(async () => (await look()).cell === null);
      assert.equal((await look()).back, false, "closing added a Back step");

      await evalIn(`${cell}.click()`);
      await waitFor(async () => {
        const x = await look();
        return x.cell !== null && !x.busy;
      });
      const open = await look();
      await evalIn(`window.fetch = window.__fetch`);
      await evalIn(`document.querySelector(".aa-detail .aa-requests").click()`);
      await waitFor(() => evalIn<boolean>(`/view=requests/.test(location.search)`));
      await evalIn(`document.querySelectorAll(".head-steps button")[0].click()`);
      await waitFor(() =>
        evalIn<boolean>(
          `/view=analysis/.test(location.search) && Boolean(document.querySelector(".aa-detail:not([aria-busy=true])"))`,
        ),
      );
      await new Promise((r) => setTimeout(r, 300));
      const back = await look();
      assert.equal(back.cell, open.cell);
      assert.ok(Math.abs(back.y - open.y) <= 8, `Back came to ${back.y}, the cell was at ${open.y}`);
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(now - 24 * 3600_000, now, routeIn(33000, 33288));
    }
  });

  test("a refresh while a row's details are open keeps the rows in their order and the page in place", async () => {
    assert.ok(ledger);
    clearErrors();
    await setViewport(1280, 800, false);
    const now = Date.now();
    ledger.merge(analysisRows(34000, now));
    try {
      await goto(analysisUrl("rows=model&cols=none&cell=e2e-model-02"));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-detail:not([aria-busy=true])"))`));
      const order = () =>
        evalIn<string[]>(
          `[...document.querySelectorAll(".aa-table > .scroll tbody tr[tabindex]")].map((tr) => tr.querySelector(".aa-name").textContent)`,
        );
      const total = `document.querySelector(".aa-table > .scroll tfoot td.aa-total").textContent`;
      const before = await order();
      const shown = await evalIn<string>(total);
      await evalIn(
        `window.__shifts = 0; new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__shifts += e.value; }).observe({ type: "layout-shift" })`,
      );
      const y = await evalIn<number>(`scrollY`);
      // The last model now costs the most: a fresh ranking would put it first.
      ledger.merge(
        Array.from({ length: 6 }, (_, i) => ({
          ...makeMockRows()[0],
          t: new Date(now - (2 + i) * 60_000).toISOString(),
          route_id: 34300 + i,
          model: "e2e-model-12",
          cost: 20,
        })),
      );
      await waitFor(() => evalIn<boolean>(`${total} !== ${JSON.stringify(shown)}`), 20_000);
      assert.deepEqual(await order(), before);
      assert.equal(await evalIn<number>(`scrollY`), y);
      assert.equal(await evalIn<number>(`window.__shifts`), 0);
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(now - 24 * 3600_000, now, routeIn(34000, 34306));
    }
  });

  test("analysis keeps a sort by share of row lit after a reload, as its URL keeps the share", async () => {
    clearErrors();
    await setViewport(1280, 800, false);
    await goto(analysisUrl("rows=callerKey&cols=model&share=row&sort=-pct:claude-opus-5-5"));
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-table tbody td.aa-cell"))`));
    assert.equal(
      await evalIn<string>(`document.querySelector(".aa-table > .scroll th[aria-sort]")?.textContent || ""`),
      "claude-opus-5-5",
    );
    assert.match(await evalIn<string>(`document.querySelector(".aa-table tbody td.aa-cell").textContent`), /%$/);
    assert.deepEqual(pageErrors, []);
  });

  test("the hour × weekday preset lists all 24 hours in clock order by requests, on one screen at 1316×1000", async () => {
    assert.ok(ledger);
    clearErrors();
    await setViewport(1316, 1000, false);
    const now = Date.now();
    const start = new Date(now - 86400_000).setHours(0, 30, 0, 0);
    // Later hours carry more cost, so a ranking would list them first.
    ledger.merge(
      Array.from({ length: 24 }, (_, h) => ({
        ...makeMockRows()[0],
        t: new Date(start + h * 3600_000).toISOString(),
        route_id: 35000 + h,
        cost: h + 1,
      })),
    );
    try {
      await goto(analysisUrl(""));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-presets button"))`));
      await evalIn(
        `[...document.querySelectorAll(".aa-presets button")].find((b) => b.textContent === "Hour × weekday").click()`,
      );
      await waitFor(() =>
        evalIn<boolean>(
          `/rows=hourOfDay/.test(location.search) && document.querySelectorAll(".aa-table > .scroll tbody tr").length === 24`,
        ),
      );
      const q = new URLSearchParams(await evalIn<string>(`location.search`));
      assert.deepEqual([q.get("cols"), q.get("metric")], ["weekday", "calls"]);
      const rows = await evalIn<{ names: string[]; bottom: number; lit: string }>(`(() => {
        const trs = [...document.querySelectorAll(".aa-table > .scroll tbody tr")];
        return {
          names: trs.map((tr) => tr.querySelector(".aa-name").textContent),
          bottom: Math.round(trs.at(-1).getBoundingClientRect().bottom),
          lit: document.querySelector(".aa-presets button.on")?.textContent || "",
        };
      })()`);
      assert.deepEqual(
        rows.names,
        Array.from({ length: 24 }, (_, h) => `${String(h).padStart(2, "0")}:00`),
      );
      assert.ok(rows.bottom <= 1000, `the last hour ends at ${rows.bottom}`);
      assert.equal(rows.lit, "Hour × weekday");
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(start - 1, start + 24 * 3600_000, routeIn(35000, 35024));
    }
  });

  test("the metric picker is in the sentence with or without a split, by group, with values or shares only under a split", async () => {
    clearErrors();
    await setViewport(1280, 800, false);
    const picker = async (q: string) => {
      await goto(analysisUrl(q));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("[data-pick=metric]"))`));
      await evalIn(`document.querySelector("[data-pick=metric]").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".pop .opts"))`));
      return evalIn<{ groups: string[]; foot: string }>(`({
        groups: [...document.querySelectorAll(".pop .opts li.pop-group")].map((li) => li.textContent),
        foot: document.querySelector(".pop .pop-foot")?.innerText.replace(/\\s+/g, " ") || "",
      })`);
    };
    const flat = await picker("rows=model&cols=none");
    assert.deepEqual(flat, { groups: ["Cost & usage", "Cache", "Latency", "Reliability"], foot: "" });
    const split = await picker("rows=model&cols=callerKey");
    assert.equal(split.foot, "Show cells as Values % of row % of column");
    await evalIn(
      `[...document.querySelectorAll(".pop .pop-foot button")].find((b) => b.textContent === "% of row").click()`,
    );
    await waitFor(() => evalIn<boolean>(`new URLSearchParams(location.search).get("share") === "row"`));
    assert.deepEqual(pageErrors, []);
  });

  test("Back from a cell's requests on a slow load comes back to the cell, open, where it was, at the service's address and in magpie's frame", async () => {
    assert.ok(ledger);
    clearErrors();
    await setViewport(1280, 600, false);
    const now = Date.now();
    // 40 models of 20 requests each from two keys, the first dearest: 15 rows show and the rest fold.
    ledger.merge(
      Array.from({ length: 800 }, (_, i) => ({
        ...makeMockRows()[0],
        t: new Date(now - (5 + (i % 400)) * 60_000).toISOString(),
        route_id: 44000 + i,
        model: `e2e-back-${String(Math.floor(i / 20) + 1).padStart(2, "0")}`,
        callerKeyId: i % 2 ? "k1" : "k2",
        callerKeyName: i % 2 ? "team-alpha" : "team-beta",
        cost: 5 - Math.floor(i / 20) * 0.1,
      })),
    );
    const rowAt = `document.querySelectorAll(".aa-table > .scroll tbody tr:not(.aa-fold, .sub)")[29]`;
    /** Opens the fold and the 30th row's first cell, scrolls to 729, opens its requests on answers 1.8 s late and goes
     * Back; where the page comes to rest and what is open there. */
    const backFromRequests = async (sid?: string) => {
      const inPage = <T>(expr: string) => evalIn<T>(expr, sid);
      await waitFor(() => inPage<boolean>(`Boolean(document.querySelector(".aa-fold-btn"))`));
      await inPage(`document.querySelector(".aa-fold-btn").click()`);
      await waitFor(() => inPage<boolean>(`Boolean(${rowAt}?.querySelector("td.aa-cell"))`));
      await inPage(`${rowAt}.querySelector("td.aa-cell").click()`);
      await waitFor(() =>
        inPage<boolean>(`Boolean(document.querySelector(".aa-detail:not([aria-busy=true]) .aa-requests"))`),
      );
      const cell = await inPage<string>(`new URLSearchParams(location.search).get("cell")`);
      assert.equal(await inPage<number>(`scrollTo(0, 729), Math.round(scrollY)`), 729, "the page reaches 729");
      await new Promise((r) => setTimeout(r, 300));
      await inPage(`(() => {
        const fetch = (window.__fetch = window.fetch);
        window.fetch = (url, init) =>
          /format=json/.test(String(url)) ? new Promise((r) => setTimeout(r, 1800)).then(() => fetch(url, init)) : fetch(url, init);
      })()`);
      await inPage(`document.querySelector(".aa-detail .aa-requests").click()`);
      await waitFor(() => inPage<boolean>(`/view=requests/.test(location.search)`), 8000);
      await inPage(`document.querySelectorAll(".head-steps button")[0].click()`);
      await waitFor(
        () =>
          inPage<boolean>(
            `/view=analysis/.test(location.search) && Boolean(document.querySelector(".aa-detail:not([aria-busy=true])"))`,
          ),
        8000,
      );
      // At rest: the same position over half a second, or where it is after 4 s.
      let y = -1;
      await waitFor(async () => {
        const a = await inPage<number>("Math.round(scrollY)");
        await new Promise((r) => setTimeout(r, 500));
        y = await inPage<number>("Math.round(scrollY)");
        return a === y && Math.abs(y - 729) <= 2;
      }, 4000).catch(() => {});
      const open = await inPage<{ cell: string | null; detail: boolean }>(`({
        cell: new URLSearchParams(location.search).get("cell"),
        detail: ${rowAt}?.nextElementSibling?.classList.contains("aa-detail-row") ?? false,
      })`);
      await inPage(`window.fetch = window.__fetch`);
      return { y, shown: { at729: Math.abs(y - 729) <= 2, cell: open.cell === cell, detail: open.detail } };
    };
    try {
      await goto(analysisUrl("rows=model&cols=callerKey"));
      const own = await backFromRequests();
      await goto(`http://127.0.0.1:${proxyPort}/host?view=analysis&period=7d&rows=model&cols=callerKey`);
      const sid = await waitFor(
        () => frameWhere(`${tabOn("Analysis")} && Boolean(document.querySelector(".aa-fold-btn"))`),
        8000,
      );
      const framed = await backFromRequests(sid);
      assert.deepEqual(
        { own: own.shown, framed: framed.shown },
        {
          own: { at729: true, cell: true, detail: true },
          framed: { at729: true, cell: true, detail: true },
        },
        `landed at ${own.y} and, framed, at ${framed.y}`,
      );
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(now - 24 * 3600_000, now, routeIn(44000, 44800));
    }
  });

  test("Usage's cache hit tile opens each model's cache figures in Analysis, the lowest hit rate first", async () => {
    clearErrors();
    await setViewport(1280, 800, false);
    await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=light`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".kpi-link"))`));
    await evalIn(`document.querySelector(".kpi-link").click()`);
    await waitFor(() =>
      evalIn<boolean>(`/view=analysis/.test(location.search) && Boolean(document.querySelector(".aa-table tbody tr"))`),
    );
    const q = new URLSearchParams(await evalIn<string>(`location.search`));
    assert.deepEqual(
      ["rows", "cols", "metric", "sort", "period"].map((k) => q.get(k)),
      ["model", "none", "hitRate", "total", "7d"],
    );
    assert.deepEqual(
      await evalIn<string[]>(
        `[...document.querySelectorAll(".aa-table > .scroll thead th")].map((th) => th.textContent)`,
      ),
      ["Model", "Cache hit", "Change", "Trend", "Cache read", "Cache write", "Read/write", "Cost"],
    );
    assert.equal(
      await evalIn<string>(`document.querySelector(".aa-table > .scroll th[aria-sort=ascending]")?.textContent || ""`),
      "Cache hit",
    );
    assert.deepEqual(pageErrors, []);
  });

  test("a change of metric drops a sort its table has no column for and a change of column dimension a sort by a column, so the lit header names the order, as it does for an address kept from before", async () => {
    assert.ok(ledger);
    clearErrors();
    await setViewport(1316, 1000, false);
    const now = Date.now();
    ledger.merge(analysisRows(37000, now));
    const look = () =>
      evalIn<{
        lit: string;
        dir: string;
        totals: number[];
        caption: string;
        sort: string | null;
        metric: string | null;
      }>(`(() => {
        const th = document.querySelector(".aa-table > .scroll th[aria-sort]");
        const q = new URLSearchParams(location.search);
        return {
          lit: th?.textContent || "",
          dir: th?.getAttribute("aria-sort") || "",
          totals: [...document.querySelectorAll(".aa-table > .scroll tbody td.aa-total")].map((td) =>
            Number(td.textContent.replace(/[^\\d.]/g, "")),
          ),
          caption: document.querySelector(".aa-caption")?.textContent || "",
          sort: q.get("sort"),
          metric: q.get("metric"),
        };
      })()`);
    try {
      await goto(analysisUrl("rows=model&cols=none&metric=hitRate"));
      const cacheRead = `document.querySelector('.aa-table > .scroll th button[aria-label="Cache read tokens"]')`;
      await waitFor(() => evalIn<boolean>(`Boolean(${cacheRead})`));
      await evalIn(`${cacheRead}.click()`);
      await waitFor(async () => (await look()).lit === "Cache read");
      assert.equal((await look()).sort, "-eff:cacheRead");
      await evalIn(`document.querySelector("[data-pick=metric]").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".pop .opts li[role=option]"))`));
      await evalIn(
        `[...document.querySelectorAll(".pop .opts li[role=option]")].find((li) => li.textContent === "Estimated cost").click()`,
      );
      await waitFor(async () => {
        const x = await look();
        return x.metric === "cost" && x.lit === "Cost";
      });
      const cost = await look();
      assert.deepEqual([cost.sort, cost.dir], [null, "descending"]);
      assert.deepEqual(
        cost.totals,
        cost.totals.toSorted((a, b) => b - a),
      );
      assert.match(cost.caption, /^\d+ rows by Estimated cost/);

      // An address kept from before opens in the ranking, its column lit.
      await goto(analysisUrl("rows=model&cols=none&metric=cost&sort=-eff:cacheRead"));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-table > .scroll tbody tr[tabindex]"))`));
      const kept = await look();
      assert.deepEqual([kept.lit, kept.dir], ["Cost", "descending"]);
      assert.doesNotMatch(kept.caption, /order chosen/);

      // A sort by a column goes with the columns, and does not come back when they do.
      const pickCols = async (name: string) => {
        await evalIn(`document.querySelector("[data-pick=cols]").click()`);
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".pop .opts li[role=option]"))`));
        await evalIn(
          `[...document.querySelectorAll(".pop .opts li[role=option]")].find((li) => li.textContent === ${JSON.stringify(name)}).click()`,
        );
      };
      const cols = () => evalIn<string | null>(`new URLSearchParams(location.search).get("cols")`);
      await goto(analysisUrl("rows=model&cols=callerKey&sort=-col:k1"));
      await waitFor(async () => (await look()).lit === "team-alpha");
      await pickCols("Date");
      await waitFor(async () => (await cols()) === "day");
      assert.equal((await look()).sort, null);
      await pickCols("Gateway key");
      await waitFor(async () => (await cols()) === "callerKey" && (await look()).lit !== "");
      const back = await look();
      assert.deepEqual([back.sort, back.lit, back.dir], [null, "Total", "descending"]);
      assert.deepEqual(
        back.totals,
        back.totals.toSorted((a, b) => b - a),
      );
      assert.ok(back.totals.length >= 2 && back.totals.every((n) => n > 0), JSON.stringify(back.totals));
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(now - 24 * 3600_000, now, routeIn(37000, 37288));
    }
  });

  test("weeks of 30 days do not line up with the baseline: their change does not sort, and an address that sorts by it opens in time order", async () => {
    clearErrors();
    await setViewport(1316, 1000, false);
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=analysis&period=30d&rows=week&cols=none&sort=-delta&lang=en&theme=light`,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-table > .scroll th.aa-delta"))`));
    const weeks = await evalIn<{ button: boolean; lit: number; caption: string }>(`({
      button: Boolean(document.querySelector(".aa-table > .scroll th.aa-delta button")),
      lit: document.querySelectorAll(".aa-table > .scroll th[aria-sort]").length,
      caption: document.querySelector(".aa-caption")?.textContent || "",
    })`);
    assert.deepEqual([weeks.button, weeks.lit], [false, 0]);
    assert.match(weeks.caption, /in time order/);
    assert.deepEqual(pageErrors, []);
  });

  test("Escape closes a picker over an open cell and leaves the cell open; the next Escape closes the cell", async () => {
    assert.ok(cdp && ledger);
    clearErrors();
    await setViewport(1316, 1000, false);
    const now = Date.now();
    ledger.merge(analysisRows(38000, now));
    const pressEscape = async () => {
      for (const type of ["keyDown", "keyUp"]) {
        await cdp?.send(
          "Input.dispatchKeyEvent",
          { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
          pageSession,
        );
      }
      await new Promise((r) => setTimeout(r, 400));
    };
    const shown = () =>
      evalIn<{ pop: boolean; detail: boolean; cell: string | null }>(`({
        pop: Boolean(document.querySelector(".pop")),
        detail: Boolean(document.querySelector(".aa-detail")),
        cell: new URLSearchParams(location.search).get("cell"),
      })`);
    try {
      await goto(analysisUrl("rows=model&cols=callerKey&cell=e2e-model-03%1Fk1"));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-detail:not([aria-busy=true])"))`));
      for (const pick of ["metric", "parts"]) {
        await evalIn(`document.querySelector("[data-pick=${pick}]").click()`);
        await waitFor(async () => (await shown()).pop);
        await pressEscape();
        assert.deepEqual(await shown(), { pop: false, detail: true, cell: "e2e-model-03\u001fk1" }, pick);
      }
      await pressEscape();
      await waitFor(async () => !(await shown()).detail);
      assert.equal((await shown()).cell, null);
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(now - 24 * 3600_000, now, routeIn(38000, 38288));
    }
  });

  test("the card's sentence never ends a line on a dot, at a phone's width and at 600px, in Chinese and English", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    ledger.merge(analysisRows(39000, now));
    const dotsEndingLines = () =>
      evalIn<string[]>(`[...document.querySelectorAll(".aa-sentence .aa-dot")].flatMap((dot) => {
        const after = dot.nextElementSibling;
        const pick = after?.classList.contains("aa-pick") ? after : after?.querySelector(".aa-pick");
        if (!pick) return ["a dot without a pick after it"];
        const d = dot.getBoundingClientRect();
        const p = pick.getBoundingClientRect();
        return Math.abs(d.top + d.height / 2 - (p.top + p.height / 2)) < p.height / 2 ? [] : [pick.textContent];
      })`);
    try {
      for (const [w, lang] of [
        [390, "zh"],
        [390, "en"],
        [600, "en"],
      ] as const) {
        await setViewport(w, 844, w < 500);
        for (const q of ["rows=model&cols=callerKey", "rows=agent&cols=none"]) {
          await goto(analysisUrl(q).replace("lang=en", `lang=${lang}`));
          await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-sentence .aa-dot"))`));
          assert.deepEqual(await dotsEndingLines(), [], `${w} ${lang} ${q}`);
        }
      }
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(now - 24 * 3600_000, now, routeIn(39000, 39288));
    }
  });

  test("a warned figure in a cell's details keeps its label on its own line under it, as tall as the other figures", async () => {
    assert.ok(ledger);
    clearErrors();
    await setViewport(1316, 1000, false);
    const now = Date.now();
    // A model that reads nothing from the cache: its hit rate is under 78%, which its details mark.
    const cold = analysisRows(41000, now)
      .slice(0, 24)
      .map((r, i) => ({ ...r, route_id: 41300 + i, model: "e2e-cold", cache_read: 0 }));
    ledger.merge([...analysisRows(41000, now), ...cold]);
    try {
      await goto(analysisUrl("rows=model&cols=none&cell=e2e-cold"));
      await waitFor(() =>
        evalIn<boolean>(`Boolean(document.querySelector(".aa-detail:not([aria-busy=true]) .aa-fig b.aa-warn"))`),
      );
      const figs = await evalIn<{ h: number; label: number }[]>(
        `[...document.querySelectorAll(".aa-detail .aa-figs:not(.aa-figs-more) .aa-fig")].map((f) => {
          const b = f.querySelector("b").getBoundingClientRect();
          return { h: Math.round(f.getBoundingClientRect().height), label: Math.round(f.getBoundingClientRect().bottom - b.bottom) };
        })`,
      );
      assert.equal(new Set(figs.map((f) => f.h)).size, 1, JSON.stringify(figs));
      assert.ok(
        figs.every((f) => f.label >= 10),
        `every label sits on its own line under its value: ${JSON.stringify(figs)}`,
      );
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(now - 24 * 3600_000, now, routeIn(41000, 41324));
    }
  });

  test("a phone's details keep their height while their figures load, so nothing above moves, then are as tall as what they show", async () => {
    assert.ok(ledger);
    clearErrors();
    await setViewport(390, 844, true);
    const now = Date.now();
    ledger.merge(analysisRows(42000, now));
    try {
      await goto(analysisUrl("rows=model&cols=callerKey"));
      await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".aa-table tbody td.aa-cell").length >= 4`));
      await evalIn(`(() => {
        const fetch = (window.__fetch = window.fetch);
        window.fetch = (url, init) =>
          /format=json/.test(String(url)) ? new Promise((r) => setTimeout(r, 600)).then(() => fetch(url, init)) : fetch(url, init);
      })()`);
      const detail = () =>
        evalIn<{ busy: boolean; h: number; spare: number }>(`(() => {
          const el = document.querySelector(".aa-detail");
          if (!el) return { busy: false, h: 0, spare: 0 };
          const box = el.getBoundingClientRect();
          const last = Math.max(...[...el.querySelectorAll(".aa-figs, .aa-acts, .aa-chart, .aa-part")].map((x) => x.getBoundingClientRect().bottom));
          return { busy: el.getAttribute("aria-busy") === "true", h: Math.round(box.height), spare: Math.round(box.bottom - last) };
        })()`);
      await evalIn(`document.querySelectorAll(".aa-table > .scroll tbody tr")[1].querySelector("td.aa-cell").click()`);
      await new Promise((r) => setTimeout(r, 150));
      const pending = await detail();
      assert.deepEqual([pending.busy, pending.h], [true, 520]);
      await waitFor(async () => {
        const x = await detail();
        return x.h > 0 && !x.busy;
      });
      const loaded = await detail();
      assert.ok(
        loaded.h < 520 && loaded.spare <= 8,
        `the loaded details leave ${loaded.spare}px blank: ${JSON.stringify(loaded)}`,
      );
      await evalIn(`window.fetch = window.__fetch`);
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(now - 24 * 3600_000, now, routeIn(42000, 42288));
    }
  });

  test("an analysis by hour over a week says its rows are the top 40 of all its hours in time order, the rest in Other", async () => {
    assert.ok(ledger);
    clearErrors();
    await setViewport(1316, 1000, false);
    const now = Date.now();
    const start = now - 60 * 3600_000;
    ledger.merge(
      Array.from({ length: 60 }, (_, i) => ({
        ...makeMockRows()[0],
        t: new Date(start + i * 3600_000).toISOString(),
        route_id: 40000 + i,
        cost: 5 + i,
      })),
    );
    try {
      await goto(analysisUrl("rows=hour&cols=none"));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-caption"))`));
      const shown = await evalIn<{ caption: string; names: string[] }>(`({
        caption: document.querySelector(".aa-caption").textContent,
        names: [...document.querySelectorAll(".aa-table > .scroll tbody tr[tabindex] .aa-name")].map((td) => td.textContent),
      })`);
      const m = /^Hour: top 40 of (\d+) by Estimated cost, in time order; the rest in Other/.exec(shown.caption);
      assert.ok(m && Number(m[1]) >= 60, shown.caption);
      assert.equal(shown.names.length, 41);
      assert.match(shown.names.at(-1) ?? "", /^Other/);
      const hours = shown.names.slice(0, -1);
      assert.deepEqual(hours, hours.toSorted());
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(start - 1, now, routeIn(40000, 40060));
    }
  });

  test("every table keeps its header row in view the same way: a copy sticks under the page's header as rows scroll by, follows the columns sideways, takes the pointer, keeps its corner over the cells scrolling under it, and leaves with the table", async () => {
    assert.ok(cdp);
    clearErrors();
    const barBottom = `document.querySelector("header.bar").getBoundingClientRect().bottom`;
    // Rows tall enough that the table outgrows the window, then the table's top 60px under the page's header.
    const scrollPast = () =>
      evalIn(`(() => {
        const tbl = document.querySelector(".view-stage .tbl");
        const rows = tbl.querySelectorAll(":scope > .scroll > table > tbody > tr");
        rows.forEach((tr) => { tr.style.height = Math.ceil((innerHeight * 2) / rows.length) + "px"; });
        window.scrollBy(0, tbl.getBoundingClientRect().top - ${barBottom} + 60);
      })()`);
    const look = (n: number) =>
      evalIn<{
        bar: number;
        copyTop: number;
        tableTop: number;
        hit: boolean;
        widths: number[];
        lefts: number[];
        hidden: boolean;
        tabbable: number;
      }>(`(() => {
        const tbl = document.querySelector(".view-stage .tbl");
        const own = [...tbl.querySelectorAll(":scope > .scroll > table > thead > tr > th")].filter((th) => th.offsetWidth);
        const copy = [...tbl.querySelectorAll(":scope > .tbl-head th")].filter((th) => th.offsetWidth);
        const r = copy[${n}].getBoundingClientRect();
        return {
          bar: Math.round(${barBottom}),
          copyTop: Math.round(tbl.querySelector(".tbl-head").getBoundingClientRect().top),
          tableTop: Math.round(tbl.getBoundingClientRect().top),
          hit: copy[${n}].contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)),
          // the copy's cells sit where the table's own would: same widths, and lefts as far as the table scrolled
          widths: own.map((th, i) => Math.round(Math.abs(th.getBoundingClientRect().width - copy[i].getBoundingClientRect().width))),
          lefts: own.map((th, i) => Math.round(Math.abs(th.getBoundingClientRect().left - copy[i].getBoundingClientRect().left))),
          hidden: tbl.querySelector(".tbl-head").getAttribute("aria-hidden") === "true",
          tabbable: [...tbl.querySelectorAll(".tbl-head button")].filter((b) => b.tabIndex >= 0).length,
        };
      })()`);

    // The analysis table fits its card at 1280px.
    await setViewport(1280, 600, false);
    await goto(`http://127.0.0.1:${pluginPort}/?view=analysis&period=7d&lang=en&theme=light`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .tbl.aa-table > .tbl-head"))`));
    await scrollPast();
    const fits = await look(1);
    assert.ok(fits.tableTop < fits.bar - 30, `the table's top scrolled under the header: ${fits.tableTop}`);
    assert.equal(fits.copyTop, fits.bar, "the header row sits under the page's header");
    assert.ok(fits.hit, "nothing covers the header row");
    assert.deepEqual([...new Set([...fits.widths, ...fits.lefts])], [0], "the copy lines up with the table's columns");
    assert.deepEqual([fits.hidden, fits.tabbable], [true, 0], "assistive technology and Tab see the table's own row");

    // A press on the copy sorts, as the table's own header would.
    const at = await evalIn<{ x: number; y: number }>(`(() => {
      const r = document.querySelector(".view-stage .tbl-head th:nth-child(2) .th-sort").getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    const before = await evalIn<string>(`location.search`);
    for (const type of ["mousePressed", "mouseReleased"]) {
      await cdp.send(
        "Input.dispatchMouseEvent",
        { type, x: at.x, y: at.y, button: "left", clickCount: 1 },
        pageSession,
      );
    }
    await waitFor(async () => (await evalIn<string>(`location.search`)) !== before);
    assert.match(await evalIn<string>(`location.search`), /[?&]sort=/);

    // At the table's end the copy leaves with its last row.
    const end = await evalIn<{ copyBottom: number; tableBottom: number }>(`(() => {
      const tbl = document.querySelector(".view-stage .tbl");
      tbl.querySelectorAll(":scope > .scroll > table > tbody > tr").forEach((tr) => { tr.style.height = "120px"; });
      window.scrollBy(0, tbl.getBoundingClientRect().bottom - ${barBottom} - 20);
      return {
        copyBottom: Math.round(tbl.querySelector(".tbl-head").getBoundingClientRect().bottom),
        tableBottom: Math.round(tbl.querySelector(":scope > .scroll").getBoundingClientRect().bottom),
      };
    })()`);
    assert.ok(end.copyBottom <= end.tableBottom, `the copy stays within the table: ${JSON.stringify(end)}`);

    // The session table, wider than its card at 820px and scrolled sideways: the copy follows the columns, and its
    // corner cell stays over the header cells that scroll under it.
    await setViewport(820, 600, false);
    await goto(`http://127.0.0.1:${pluginPort}/?view=requests&period=7d&mode=sessions&lang=en&theme=light`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .tbl > .tbl-head"))`));
    await evalIn(`document.querySelector(".view-stage .tbl > .scroll > table").style.minWidth = "1400px"`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .tbl.wide"))`));
    await scrollPast();
    await evalIn(`document.querySelector(".view-stage .tbl > .scroll").scrollLeft = 200`);
    await waitFor(() =>
      evalIn<boolean>(
        `document.querySelector(".view-stage .tbl-head-view").scrollLeft === document.querySelector(".view-stage .tbl > .scroll").scrollLeft`,
      ),
    );
    const wide = await look(2);
    assert.ok(wide.tableTop < wide.bar - 30, `the table's top scrolled under the header: ${JSON.stringify(wide)}`);
    assert.equal(wide.copyTop, wide.bar, "the header row sits under the page's header");
    assert.ok(wide.hit, "nothing covers the header row");
    assert.deepEqual([...new Set([...wide.widths, ...wide.lefts])], [0], "the copy lines up with the scrolled columns");
    const corner = await evalIn<{ left: number; top: boolean; ruled: boolean; body: boolean }>(`(() => {
      const tbl = document.querySelector(".view-stage .tbl");
      const th = tbl.querySelector(".tbl-head th");
      const r = th.getBoundingClientRect();
      const td = tbl.querySelector(":scope > .scroll > table > tbody > tr:not(.sub, .empty-row) > td");
      const d = td.getBoundingClientRect();
      return {
        // from the table's left edge
        left: Math.round(r.left - tbl.getBoundingClientRect().left),
        // a point near the corner's right edge, where the second column's header scrolled under it, clear of the
        // name column's switch at its right end
        top: th.contains(document.elementFromPoint(r.right - 32, r.top + r.height / 2)),
        ruled: getComputedStyle(th).boxShadow !== "none",
        body: td.contains(document.elementFromPoint(d.right - 4, d.top + d.height / 2)),
      };
    })()`);
    assert.deepEqual(corner, { left: 0, top: true, ruled: true, body: true });
    assert.deepEqual(pageErrors, []);
  });

  test("beside magpie's sidebar with long names and flagged rows: headers keep one line and tables fit their cards at 820, 1000 and 1280px, model ids stay whole, flags show whole, and a table that still scrolls keeps a bar in view", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    // A key with failures, low cache reads and costly requests, so the efficiency table flags it.
    const extra: RawRequestRow[] = Array.from({ length: 12 }, (_, i) => ({
      ...makeMockRows()[0],
      t: new Date(now - (20 + i * 5) * 60_000).toISOString(),
      route_id: 9200 + i,
      callerKeyId: "k-long",
      callerKeyName: "ci-runner-nightly-builds-prod",
      providerAccount: "someone.with.a.long.name@example-company.com",
      session: "6f1c2a9e-4b7d-4e2a-9c1d-3f5e7a8b9c0d",
      cache_read: 1000,
      cost: 0.35,
      status: i % 4 ? 200 : 500,
      err: i % 4 ? undefined : "upstream overloaded",
    }));
    ledger.merge(extra);
    const tableFit = `[...document.querySelectorAll(".view-stage .scroll")]
      .filter((s) => s.offsetWidth && s.scrollWidth > s.clientWidth + 1)
      .map((s) => s.closest(".subscription-card")?.querySelector(".subscription-head b")?.textContent + ": " + s.scrollWidth + " > " + s.clientWidth)`;
    // magpie's table headers never wrap: a header row of one line is about 30px tall, 33px with Analysis' 32px sort
    // targets; two lines would be over 40px.
    const tallHeads = `[...document.querySelectorAll(".view-stage thead tr")]
      .filter((tr) => tr.offsetHeight > 36)
      .map((tr) => tr.closest(".subscription-card")?.querySelector(".subscription-head b")?.textContent + ": " + tr.offsetHeight + "px")`;
    const open = async (q: string) => {
      await goto(
        `http://127.0.0.1:${pluginPort}/?${q}&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}&bc=${encodeURIComponent(BC)}`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage table tbody tr"))`));
    };
    try {
      for (const width of [820, 1000, 1280]) {
        await setViewport(width, 800, false);
        for (const q of [
          "view=usage&period=7d",
          "view=analysis&period=7d",
          "view=analysis&period=7d&cols=none",
          "view=requests&period=7d&mode=sessions",
          "view=requests&period=7d&mode=records",
          "view=anomalies&period=7d&records=1",
        ]) {
          await open(q);
          assert.deepEqual(await evalIn<string[]>(tableFit), [], `${width} ${q}`);
          assert.deepEqual(await evalIn<string[]>(tallHeads), [], `${width} ${q}`);
        }
      }

      // Model ids as column names keep one line; one too long for its column ends in an ellipsis, whole in the title.
      await setViewport(1000, 800, false);
      await open("view=analysis&period=7d&rows=callerKey&cols=model");
      const names = await evalIn<{ text: string; lines: number; title: string }[]>(
        `[...document.querySelectorAll(".aa-table > .scroll thead th.mono")].map((th) => ({ text: th.querySelector(".th-name")?.textContent || "", lines: th.querySelector(".th-name")?.getClientRects().length || 0, title: th.title }))`,
      );
      assert.ok(names.length >= 2, JSON.stringify(names));
      for (const n of names) assert.deepEqual([n.lines, n.title], [1, n.text], JSON.stringify(n));

      // The session id and its time keep a line each.
      await open("view=requests&period=7d&mode=sessions");
      const lines = await evalIn<number[]>(`[...document.querySelectorAll("td.sess-cell")].map((td) =>
        [...td.querySelectorAll(":scope > span, :scope > div")].map((x) => x.getClientRects().length).reduce((a, b) => Math.max(a, b), 0))`);
      assert.ok(lines.length && lines.every((n) => n === 1), `session cell lines: ${lines}`);

      // The key's cost per request, cache hit rate and failure rate are each tinted, whole, in their metric's table.
      await setViewport(820, 800, false);
      for (const [metric, head] of [
        ["cost", "Cost/req"],
        ["hitRate", "Cache hit"],
        ["failureRate", "Failure rate"],
      ]) {
        await open(`view=analysis&period=7d&cols=none&metric=${metric}`);
        const flags = await evalIn<{ row: string; head: string; whole: boolean }[]>(
          `[...document.querySelectorAll(".aa-table > .scroll tbody .aa-warn")].map((w) => {
            const td = w.closest("td");
            const card = w.closest(".scroll").getBoundingClientRect();
            const r = w.getBoundingClientRect();
            return {
              row: td.parentElement.querySelector(".aa-name").textContent,
              head: td.closest("table").tHead.rows[0].cells[td.cellIndex].textContent,
              whole: w.scrollWidth <= w.clientWidth && r.right <= card.right,
            };
          })`,
        );
        assert.deepEqual(flags, [{ row: "ci-runner-nightly-builds-prod", head, whole: true }], metric);
      }

      // Narrower than its columns, the request log scrolls; its bar stays at the window's bottom and moves the table.
      await setViewport(600, 700, false);
      await open("view=requests&period=7d&mode=records");
      const bar = await evalIn<{ bottom: number; inner: number; table: number; moved: number }>(`(async () => {
        const bar = document.querySelector(".hscroll");
        const box = bar.parentElement.querySelector(":scope > .scroll");
        bar.scrollLeft = 60;
        await new Promise((r) => setTimeout(r, 100));
        return { bottom: Math.round(bar.getBoundingClientRect().bottom), inner: bar.firstElementChild.offsetWidth, table: box.scrollWidth, moved: box.scrollLeft };
      })()`);
      assert.deepEqual(bar, { bottom: 700, inner: bar.table, table: bar.table, moved: 60 });
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      ledger.drop(now - 3600_000, now, routeIn(9200, 9212));
    }
  });

  test("every view with very long key, account and session names fits the page and its cards at 820, 1000 and 1280px, any text cut short ends in an ellipsis and keeps itself whole in a title, live traffic rows keep each text on one line, the KPI tiles' comparisons are never cut, from 1000px the session table fits its card, and at 1280px the request log shows each gateway key up to its cap", async () => {
    assert.ok(ledger && magpieStub);
    clearErrors();
    const now = Date.now();
    const keyName = "ci-runner-nightly-builds-production-eu-west-1-canary-shadow-traffic";
    const session = "6f1c2a9e-4b7d-4e2a-9c1d-3f5e7a8b9c0d";
    const account =
      "someone.with.a.very.long.account.name.for.the.shared.platform.team.workspace@example-company-holdings-international.com";
    const extra: RawRequestRow[] = Array.from({ length: 12 }, (_, i) => ({
      ...makeMockRows()[0],
      t: new Date(now - (20 + i * 5) * 60_000).toISOString(),
      route_id: 9300 + i,
      callerKeyId: "k-very-long",
      callerKeyName: keyName,
      providerAccount: account,
      providerName: "Antigravity (local agy CLI) on the shared platform team's build hosts",
      req: "claude-sonnet-5-5-20261101-extended-context-preview",
      session,
      cost: 0.35,
      status: i % 4 ? 200 : 500,
      err: i % 4 ? undefined : "upstream overloaded",
    }));
    // The period before: thousands of dollars over more than a thousand requests, figures the KPI tiles compare with
    const before: RawRequestRow[] = Array.from({ length: 1200 }, (_, i) => ({
      ...makeMockRows()[0],
      t: new Date(now - 8 * 86400_000 - i * 60_000).toISOString(),
      route_id: 20000 + i,
      cost: 7.13,
    }));
    ledger.merge([...extra, ...before]);
    magpieStub.lifted = { [`anthropic@${account}`]: new Date(now + 3600_000).toISOString() };
    magpieStub.hasAdmin = true;
    magpieStub.routes = Array.from({ length: 3 }, (_, i) => ({
      id: 9400 + i,
      time: new Date(now - (3 - i) * 40_000).toISOString(),
      done: true,
      status: 200,
      ms: 1800,
      callerKey: "k-very-long",
      callerKeyName: keyName,
      agent: "claude-code/2.1.0 (headless; nightly refactor batch for the shared platform monorepo)",
      model: "claude-sonnet-5-5-20261101-extended-context-preview",
      provider: "anthropic",
      folder: "/Users/someone/projects/a-very-long-monorepo-name/packages/a-deeply-nested-package",
      session,
      order: [{ provider: "anthropic", who: account, used: 42 }],
      left: [{ provider: "anthropic", who: "backup@example.com", used: 90 }],
    }));
    // What reaches past the window, or past its card, and is not cut by a box of its own inside that card
    // (a table's scroller or a name's ellipsis): the outermost such element and by how much.
    const overflowing = `(() => {
      const W = document.documentElement.clientWidth;
      const out = [];
      for (const el of document.querySelectorAll("#app *")) {
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height || getComputedStyle(el).visibility === "hidden") continue;
        const card = el.parentElement?.closest(".subscription-card");
        const edge = card ? Math.min(W, card.getBoundingClientRect().right) : W;
        if (r.right <= edge + 1) continue;
        let clipped = false;
        for (let p = el.parentElement; p && p !== card && p !== document.body; p = p.parentElement) {
          if (getComputedStyle(p).overflowX !== "visible") clipped = true;
        }
        if (clipped || out.some((o) => o.el.contains(el))) continue;
        out.push({ el, by: Math.round(r.right - edge) });
      }
      const page = document.documentElement.scrollWidth - W;
      return (page > 1 ? ["page +" + page] : []).concat(
        out.map((o) => o.el.className + " '" + o.el.textContent.trim().slice(0, 30) + "' +" + o.by),
      );
    })()`;
    // Text cut short by an ellipsis whose whole is in no title on it or around it
    const untitled = `(() => {
      const bare = (s) => (s || "").replace(/\\s+/g, "");
      const out = [];
      for (const el of document.querySelectorAll("#app *")) {
        const cs = getComputedStyle(el);
        if (cs.textOverflow !== "ellipsis" || cs.overflowX === "visible" || el.scrollWidth <= el.clientWidth) continue;
        const text = bare(el.textContent);
        if (text && !bare(el.closest("[title]")?.title).includes(text)) out.push(el.className + " '" + el.textContent.trim().slice(0, 40) + "'");
      }
      return out;
    })()`;
    // Texts in the live traffic rows that take more than one line
    const wrapped = `(() => {
      const rows = [...document.querySelectorAll("tr.req-row")];
      const out = [];
      const walk = document.createTreeWalker(document.querySelector("#app"), NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      for (let n = walk.nextNode(); n; n = walk.nextNode()) {
        if (!n.textContent.trim() || !rows.some((r) => r.contains(n))) continue;
        range.selectNodeContents(n);
        const lines = new Set([...range.getClientRects()].map((r) => Math.round(r.top)));
        if (lines.size > 1) out.push("'" + n.textContent.trim().slice(0, 30) + "' " + lines.size);
      }
      return rows.length ? out : ["no live rows"];
    })()`;
    // KPI comparisons cut short: a narrow tile names only the value compared with, which must fit
    const cutComparisons = `[...document.querySelectorAll(".kpi-vs")]
      .filter((x) => x.scrollWidth > x.clientWidth + 1)
      .map((x) => x.textContent + " " + x.scrollWidth + ">" + x.clientWidth)`;
    // A tile's label and figure split over two lines although the pair could have started a line of its own:
    // its sub-lines wrap between pairs, and within one only when it is wider than the tile
    const splitPairs = `[...document.querySelectorAll(".kpi-sub .kv")]
      .filter((x) => {
        const range = document.createRange();
        range.selectNodeContents(x);
        const rects = [...range.getClientRects()];
        const lines = new Set(rects.map((r) => Math.round(r.top))).size;
        return lines > 1 && rects[0].left - x.parentElement.getBoundingClientRect().left > 1;
      })
      .map((x) => x.textContent)`;
    const sessionsScroll = `(() => {
      const box = document.querySelector(".view-stage .scroll");
      return box ? box.scrollWidth - box.clientWidth : -1;
    })()`;
    // A cut name that reaches past its cell's content edge, over the next column, and by how much
    const spilled = `[...document.querySelectorAll("td :is(.clip, .sess-id, .folder-tag, .brand-inline)")]
      .filter((el) => el.offsetWidth)
      .map((el) => {
        const td = el.closest("td");
        const edge = td.getBoundingClientRect().right - parseFloat(getComputedStyle(td).paddingRight);
        return { el, by: Math.round(el.getBoundingClientRect().right - edge) };
      })
      .filter((x) => x.by > 1)
      .map((x) => x.el.className + " '" + x.el.textContent.trim().slice(0, 20) + "' +" + x.by)`;
    // What in an open session panel reaches past the box its table is in, and is not cut by a box of its own inside
    // the panel, and by how much
    const panelPast = `(() => {
      const box = document.querySelector(".view-stage .scroll");
      const edge = box.getBoundingClientRect().left + box.clientLeft + box.clientWidth;
      const sp = document.querySelector(".sp");
      const out = [];
      for (const el of [sp, ...sp.querySelectorAll("*")]) {
        const r = el.getBoundingClientRect();
        if (!r.width || r.right <= edge + 1) continue;
        let clipped = false;
        for (let p = el.parentElement; p && p !== sp.parentElement; p = p.parentElement) {
          if (getComputedStyle(p).overflowX !== "visible") clipped = true;
        }
        if (clipped || out.some((o) => o.el.contains(el))) continue;
        out.push({ el, by: Math.round(r.right - edge) });
      }
      return out.map((o) => o.el.className + " '" + o.el.textContent.trim().slice(0, 20) + "' +" + o.by);
    })()`;
    const tableWidth = `document.querySelector(".view-stage .scroll table").getBoundingClientRect().width`;
    // Gateway keys in the request log cut narrower than their cap
    const keysBelowCap = `(() => {
      const cut = [...document.querySelectorAll("tr.req-row td.cell-name .clip")].filter((el) => el.scrollWidth > el.clientWidth);
      if (!cut.length) return ["no key is cut"];
      return cut
        .filter((el) => el.getBoundingClientRect().width < parseFloat(getComputedStyle(el).maxWidth) - 1)
        .map((el) => "'" + el.textContent.trim().slice(0, 20) + "' " + Math.round(el.getBoundingClientRect().width));
    })()`;
    try {
      for (const width of [820, 1000, 1280]) {
        await setViewport(width, 800, false);
        for (const q of [
          "view=usage&period=7d",
          "view=analysis&period=7d",
          "view=analysis&period=7d&cols=none",
          "view=analysis&period=7d&rows=callerKey&cols=model",
          "view=analysis&period=7d&vs=week",
          "view=requests&period=7d&mode=sessions",
          "view=requests&period=7d&mode=records",
          "view=requests&period=7d&mode=live",
          "view=accounts&period=7d",
          "view=anomalies&period=7d",
          "view=ai",
        ]) {
          await goto(
            `http://127.0.0.1:${pluginPort}/?${q}&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}&bc=${encodeURIComponent(BC)}`,
          );
          await waitFor(() =>
            evalIn<boolean>(
              `(() => { const s = document.querySelector(".view-stage"); return Boolean(s && s.offsetHeight > 120 && !document.querySelector("[aria-busy=true]")); })()`,
            ),
          );
          assert.deepEqual(await evalIn<string[]>(overflowing), [], `${width} ${q}`);
          assert.deepEqual(await evalIn<string[]>(spilled), [], `${width} ${q}`);
          assert.deepEqual(await evalIn<string[]>(untitled), [], `${width} ${q}`);
          if (q.endsWith("mode=live")) assert.deepEqual(await evalIn<string[]>(wrapped), [], `${width} ${q}`);
          if (q.startsWith("view=usage")) {
            assert.deepEqual(await evalIn<string[]>(cutComparisons), [], `${width}`);
            assert.deepEqual(await evalIn<string[]>(splitPairs), [], `${width}`);
          }
          if (q.endsWith("mode=sessions") && width >= 1000) {
            assert.ok((await evalIn<number>(sessionsScroll)) <= 1, `${width}: the session table scrolls`);
          }
          if (q.endsWith("mode=sessions")) {
            // The same with the long session's conversation open under its row, every fold open: the panel keeps to
            // the table's box and moves no column.
            const closedWidth = await evalIn<number>(tableWidth);
            await evalIn(`document.querySelector('[data-sess-row="${session}"]').click()`);
            await waitFor(() =>
              evalIn<boolean>(
                `Boolean(document.querySelector(".sp .sp-item")) && document.querySelector(".sp").getAttribute("aria-busy") === "false"`,
              ),
            );
            await evalIn(`document.querySelectorAll(".sp .sp-fold-line, .sp .sp-toggle").forEach((b) => b.click())`);
            await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".sp .sp-fold.open").length >= 2`));
            const open = `${width} ${q} with a panel open`;
            assert.deepEqual(await evalIn<string[]>(overflowing), [], open);
            assert.deepEqual(await evalIn<string[]>(spilled), [], open);
            assert.deepEqual(await evalIn<string[]>(untitled), [], open);
            assert.deepEqual(await evalIn<string[]>(panelPast), [], open);
            assert.ok(Math.abs((await evalIn<number>(tableWidth)) - closedWidth) <= 1, `${open}: the table's width`);
            if (width >= 1000) assert.ok((await evalIn<number>(sessionsScroll)) <= 1, `${open}: the table scrolls`);
          }
          if (q.endsWith("mode=records") && width === 1280) {
            assert.deepEqual(await evalIn<string[]>(keysBelowCap), [], `${width}: gateway keys below their cap`);
          }
        }
        await goto(
          `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=zh&theme=dark&tk=${encodeURIComponent(DARK_TK)}&bc=${encodeURIComponent(BC)}`,
        );
        await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".kpi-vs").length > 0`));
        assert.deepEqual(await evalIn<string[]>(cutComparisons), [], `${width} zh`);
        assert.deepEqual(await evalIn<string[]>(splitPairs), [], `${width} zh`);
      }

      // At 1000px the long key name in the trend ranking is cut; its cost and share stay in view.
      await setViewport(1000, 800, false);
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
      );
      const ranked = await waitFor(() =>
        evalIn<{ cut: boolean; title: string; figures: boolean } | null>(`(() => {
          const name = [...document.querySelectorAll("#trend-ranking .quota-name")].find((n) => n.textContent.includes("ci-runner"));
          if (!name) return null;
          const n = name.closest(".quota").querySelector(".quota-n").getBoundingClientRect();
          return { cut: name.scrollWidth > name.clientWidth, title: name.title, figures: n.right <= name.closest(".subscription-card").getBoundingClientRect().right };
        })()`),
      );
      assert.deepEqual(ranked, { cut: true, title: keyName, figures: true });

      // At 820px the cooling-down account's chip is cut to its card; its title names the account whole.
      await setViewport(820, 800, false);
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=requests&period=7d&mode=live&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
      );
      const badge = await waitFor(() =>
        evalIn<{ cut: boolean; title: string } | null>(`(() => {
          const b = document.querySelector(".acct-stats .cooldowns .acct-chip");
          const v = b?.querySelector(".v");
          return v && { cut: v.scrollWidth > v.clientWidth, title: b.title };
        })()`),
      );
      assert.equal(badge.cut, true);
      assert.ok(badge.title.startsWith(`anthropic@${account} · `), badge.title);
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      magpieStub.hasAdmin = false;
      magpieStub.lifted = {};
      magpieStub.routes = [];
      ledger.drop(now - 3 * 3600_000, now, routeIn(9300, 9312));
      ledger.drop(now - 10 * 86400_000, now - 7 * 86400_000, routeIn(20000, 21200));
    }
  });

  test("a row opened in any table leaves the table as it was, its columns' widths, its width and whether its box scrolls, from a phone to 1280px, with details far longer than the page is wide, which stay in the table's box", async () => {
    assert.ok(ledger && magpieStub);
    clearErrors();
    const now = Date.now();
    const longPath = `/private/tmp/workspaces/a-very-long-monorepo-name/packages/a-deeply-nested-package/src/generated/handlers/${"segment-".repeat(8)}routing-layer.test.ts`;
    const longModel = "claude-sonnet-5-5-20261101-extended-context-preview-with-a-much-longer-build-suffix";
    const account = `someone.with.a.very.long.account.name.${"x".repeat(40)}@example-company-holdings-international.com`;
    const unbroken = `upstream_overloaded:${"0123456789abcdef".repeat(12)}`;
    const extra: RawRequestRow[] = Array.from({ length: 12 }, (_, i) => ({
      ...makeMockRows()[0],
      t: new Date(now - (1 + i) * 60_000).toISOString(),
      route_id: 9800 + i,
      callerKeyId: "k-open-rows",
      callerKeyName: "open-rows-key",
      providerAccount: account,
      agent: `claude-code/2.1.0 (headless; ${"a nightly refactor batch for the shared platform monorepo; ".repeat(3)})`,
      model: `${longModel}-${i % 3}`,
      req: `${longModel}-requested`,
      session: `sess-${"9f8e7d6c5b4a".repeat(8)}`,
      cost: 2,
      status: i % 6 ? 529 : 200,
      err: i % 6 ? unbroken : undefined,
    }));
    ledger.merge(extra);
    magpieStub.routes = [
      {
        id: 9900,
        time: new Date(now - 30_000).toISOString(),
        done: true,
        status: 529,
        ms: 1800,
        callerKey: "k-open-rows",
        callerKeyName: "open-rows-key",
        agent: "claude-code/2.1.0",
        model: longModel,
        provider: "anthropic",
        folder: "/Users/someone/projects/a-very-long-monorepo-name/packages/a-deeply-nested-package",
        session: `sess-${"9f8e7d6c5b4a".repeat(8)}`,
        error: unbroken,
        order: [{ provider: "anthropic", who: account, used: 42 }],
        left: Array.from({ length: 3 }, (_, i) => ({ provider: "anthropic", who: `${i}.${account}`, used: 90 })),
        prompt: {
          tokens: 180_000,
          window: 1_000_000,
          turns: 12,
          parts: [
            {
              kind: "files",
              tokens: 120_000,
              items: Array.from({ length: 4 }, (_, i) => ({ name: `${longPath}.${i}`, tokens: 30_000 - i })),
            },
            { kind: "tools", tokens: 40_000, items: [{ name: `mcp__${"long_tool_name_".repeat(8)}`, tokens: 40_000 }] },
          ],
        },
      },
    ];
    const tables: [string, string, string][] = [
      ["view=requests&period=7d&mode=live", "tr.req-row", "open-rows-key"],
      ["view=requests&period=7d&mode=records", "tr.req-row", "open-rows-key"],
      ["view=usage&period=7d", "#key-tbody tr[aria-expanded]", "open-rows-key"],
    ];
    // The table holding the row: its header cells' widths, its width, and how far its box and the page scroll sideways
    const shape = (row: string) => `(() => {
      const table = ${row}.closest("table");
      const box = table.closest(".scroll");
      const w = (e) => Math.round(e.getBoundingClientRect().width);
      return {
        ths: [...table.tHead.rows[0].cells].map(w),
        table: w(table),
        box: box.scrollWidth - box.clientWidth,
        page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    })()`;
    // What in the open row's details reaches past the table's box and is not cut by a box of its own in them
    const pastBox = `(() => {
      const td = document.querySelector("tr.sub > td");
      const edge = td.closest(".scroll").getBoundingClientRect().right;
      const out = [];
      for (const el of td.querySelectorAll("*")) {
        const r = el.getBoundingClientRect();
        if (!r.width || r.right <= edge + 1) continue;
        let clipped = false;
        for (let p = el.parentElement; p && p !== td; p = p.parentElement) {
          if (getComputedStyle(p).overflowX !== "visible") clipped = true;
        }
        if (!clipped && !out.some((o) => o.contains(el))) out.push(el);
      }
      return out.map((el) => el.tagName + "." + el.className + " '" + el.textContent.trim().slice(0, 30) + "'");
    })()`;
    try {
      for (const width of [390, 600, 820, 1000, 1280]) {
        await setViewport(width, 800, width < 600);
        for (const [q, rowSel, mark] of tables) {
          const at = `${width} ${q}`;
          await goto(`http://127.0.0.1:${pluginPort}/?${q}&lang=en&theme=light`);
          const row = `[...document.querySelectorAll(${JSON.stringify(rowSel)})].find((r) => r.textContent.includes(${JSON.stringify(mark)}))`;
          await waitFor(() => evalIn<boolean>(`Boolean(${row}) && !document.querySelector("[aria-busy=true]")`));
          const before = await evalIn<{ ths: number[]; table: number; box: number; page: number }>(shape(row));
          await evalIn(`${row}.click()`);
          await waitFor(() =>
            evalIn<boolean>(
              `Boolean(document.querySelector("tr.sub > td > *")) && !document.querySelector("[aria-busy=true]")`,
            ),
          );
          await new Promise((r) => setTimeout(r, 100));
          const after = await evalIn<typeof before>(shape(row));
          assert.equal(after.ths.length, before.ths.length, at);
          assert.ok(
            after.ths.every((w, i) => Math.abs(w - before.ths[i]) <= 1) && Math.abs(after.table - before.table) <= 1,
            `${at}: columns ${JSON.stringify(before)} -> ${JSON.stringify(after)}`,
          );
          assert.deepEqual(await evalIn<string[]>(pastBox), [], at);
          assert.ok(
            after.box <= before.box + 1 && after.page <= 1,
            `${at}: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`,
          );
          if (after.box > 1) {
            // A wide table scrolled to its last column: the details stay in the box's view from its padding on the
            // left, clear of its fade on the right, and the bar under the table scrolls as far as the box, which
            // nothing in the rows makes wider than the table.
            const kept = await evalIn<{ left: number; right: number; range: number[] }>(`(async () => {
              const td = document.querySelector("tr.sub > td");
              const box = td.closest(".scroll");
              box.scrollLeft = box.scrollWidth;
              await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
              const b = box.getBoundingClientRect();
              const d = td.firstElementChild.getBoundingClientRect();
              const bar = box.parentElement.querySelector(":scope > .hscroll");
              return {
                left: Math.round(d.left - b.left - parseFloat(getComputedStyle(box).paddingLeft)),
                right: Math.round(b.right - d.right),
                range: [box.scrollWidth - box.clientWidth, bar.scrollWidth - bar.clientWidth],
              };
            })()`);
            assert.ok(
              Math.abs(kept.left) <= 1 && kept.right >= 31 && Math.abs(kept.range[0] - kept.range[1]) <= 1,
              `${at}: ${JSON.stringify(kept)}`,
            );
          }
        }
      }

      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      magpieStub.routes = [];
      ledger.drop(now - 3 * 3600_000, now, routeIn(9800, 9812));
    }
  });

  test("analysis of a range without requests: its table shows the centred empty state and no totals", async () => {
    await setViewport(1280, 800, false);
    const day = new Date(Date.now() - 30 * 86400_000).toLocaleDateString("sv");
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=analysis&period=custom&from=${day}&to=${day}&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage table"))`));
    const empty = await evalIn<{ text: string; align: string; foot: boolean }[]>(
      `[...document.querySelectorAll(".view-stage .scroll > table")].map((t) => {
        const cell = t.querySelector("tbody td");
        return { text: cell.matches(".empty-state") ? cell.innerText : "", align: getComputedStyle(cell).textAlign, foot: Boolean(t.tFoot) };
      })`,
    );
    assert.deepEqual(empty, [
      {
        text: "No requests in this time range\nPick a longer range or clear the filters.",
        align: "center",
        foot: false,
      },
    ]);
  });

  test("the view tabs are one Tab stop moved through with the arrow keys, control the view's tab panel, and icons are drawn, not text arrows", async () => {
    await setViewport(1280, 800, false);
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ptabs button.on"))`));
    const stops = await evalIn<string[]>(
      `[...document.querySelectorAll('.ptabs [role="tab"]')].filter((b) => b.tabIndex === 0).map((b) => b.textContent)`,
    );
    assert.deepEqual(stops, ["Usage"]);
    const key = (k: string) =>
      evalIn<string>(`(() => {
        document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(k)}, bubbles: true }));
        return document.activeElement.textContent;
      })()`);
    await evalIn(`document.querySelector(".ptabs button.on").focus()`);
    assert.equal(await key("ArrowRight"), "Analysis");
    assert.equal(await key("ArrowLeft"), "Usage");
    assert.equal(await key("ArrowLeft"), "Overview");
    assert.equal(await key("ArrowLeft"), "AI assistant");
    assert.equal(await key("Home"), "Overview");
    assert.equal(await key("End"), "AI assistant");
    assert.equal(await evalIn<string>(`document.querySelector(".ptabs button.on").textContent`), "Usage");
    const icons = await evalIn<{ gear: string; sort: boolean; arrows: string[] }>(`({
      gear: [...document.querySelectorAll("[data-open-settings] svg, [data-open-settings] svg g")].map((e) => (e.getAttribute("viewBox") || "") + (e.getAttribute("stroke-width") || "")).join(" "),
      sort: Boolean(document.querySelector("th[aria-sort] .th-sort svg")),
      arrows: [...document.querySelectorAll(".view-stage button, .view-stage th")].map((e) => e.textContent).filter((x) => /[→↓↑↗]/.test(x)),
    })`);
    assert.deepEqual(icons, { gear: "0 0 16 16 1.5", sort: true, arrows: [] });

    // Every tab names the one panel; the panel is labelled by the tab of the view it shows.
    const VIEW_ORDER = ["overview", "usage", "analysis", "requests", "accounts", "anomalies", "ai"];
    for (const view of ["analysis", "requests", "accounts", "anomalies", "ai", "overview"]) {
      await evalIn(`document.querySelectorAll(".ptabs button")[${VIEW_ORDER.indexOf(view)}].click()`);
      await waitFor(() =>
        evalIn<boolean>(
          `new URLSearchParams(location.search).get("view") === ${JSON.stringify(view)} && !document.querySelector("[aria-busy]")`,
        ),
      );
      const wiring = await evalIn<{ controls: string[]; role: string; label: string; selected: string }>(`(() => {
        const tabs = [...document.querySelectorAll('.ptabs [role="tab"]')];
        const panel = document.getElementById(tabs[0].getAttribute("aria-controls"));
        return {
          controls: [...new Set(tabs.map((b) => b.getAttribute("aria-controls")))],
          role: panel?.getAttribute("role") || "",
          label: panel?.getAttribute("aria-labelledby") || "",
          selected: document.querySelector('.ptabs [aria-selected="true"]').id,
        };
      })()`);
      assert.equal(wiring.controls.length, 1, `${view}: the tabs name different panels`);
      assert.equal(wiring.role, "tabpanel", `${view}: the tabs do not control a tab panel`);
      assert.ok(wiring.selected, `${view}: the selected tab has no id`);
      assert.equal(wiring.label, wiring.selected, `${view}: the panel is not labelled by the selected tab`);
    }
  });

  test("an address without a view or naming Overview opens the hub; one of the former Overview page opens Usage with every parameter kept and then reads view=usage; Back comes back to it, and the old page's remembered tab restores on Usage", async () => {
    clearErrors();
    await setViewport(1280, 800, false);
    const base = `http://127.0.0.1:${pluginPort}/?lang=en&theme=light&period=7d`;
    const usageShown = `document.querySelector('.ptabs [aria-selected="true"]')?.id === "tab-usage" && Boolean(document.querySelector(".view-stage .kpi-card"))`;
    const keyDetail = `[...document.querySelectorAll(".view-stage .subscription-card b")].some((b) => b.textContent === "Accounts used")`;
    for (const extra of ["", "&view=overview"]) {
      await goto(`${base}${extra}`);
      await waitFor(() =>
        evalIn<boolean>(
          `document.querySelector('.ptabs [aria-selected="true"]')?.id === "tab-overview" && ${hubShown}`,
        ),
      ).catch(() => assert.fail(`${extra || "no view"}: not the hub`));
    }
    for (const [extra, shown] of [
      ["open=k1", `Boolean(document.querySelector('#key-tbody tr[aria-expanded="true"]'))`],
      ["trend=agent", "true"],
      ["td=model", "true"],
      ["ks=calls:a", "true"],
      ["callerKey=k1", keyDetail],
      ["model=claude-opus-5-5", "true"],
    ]) {
      await goto(`${base}&view=overview&${extra}`);
      await waitFor(() => evalIn<boolean>(`${usageShown} && ${shown}`)).catch(() => assert.fail(`${extra}: not Usage`));
      const q = new URLSearchParams(await evalIn<string>("location.search"));
      assert.equal(q.get("view"), "usage", extra);
      const [k, v] = extra.split("=");
      assert.equal(q.get(k), v, `${extra}: ${q}`);
      assert.equal(q.get("period"), "7d", `${extra}: ${q}`);
    }

    // The key detail's address, left for Analysis and come back to
    await goto(`${base}&view=overview&callerKey=k1`);
    await waitFor(() => evalIn<boolean>(`${usageShown} && ${keyDetail}`));
    await evalIn(`document.querySelector("#tab-analysis").click()`);
    await waitFor(() => evalIn<boolean>(`new URLSearchParams(location.search).get("view") === "analysis"`));
    await evalIn(`document.querySelector('.head-steps [aria-label="Back"]').click()`);
    await waitFor(() => evalIn<boolean>(`${usageShown} && ${keyDetail}`));

    // Parameters the old page left in the tab memory
    await goto(`${base}&view=analysis&m=${encodeURIComponent(JSON.stringify({ overview: "td=model" }))}`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .aa-table"))`));
    await evalIn(`document.querySelector("#tab-usage").click()`);
    await waitFor(() => evalIn<boolean>(usageShown));
    const back = new URLSearchParams(await evalIn<string>("location.search"));
    assert.deepEqual([back.get("view"), back.get("td")], ["usage", "model"]);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("a page left open while the service comes to serve a new build says so on its next version poll without reloading by itself; a tab clicked while the AI composer holds a draft still fetches, and the next tab loads the new build as a page at the address it asked for", async () => {
    assert.ok(cdp);
    clearErrors();
    await setViewport(1280, 800, false);
    // The service names the build by the id its bundle carries: a new one there is a new build, as after an update.
    const bundle = new URL("../../dist/ui.js", import.meta.url);
    const built = fs.readFileSync(bundle, "utf8");
    const { atime, mtime } = fs.statSync(bundle);
    const id = built.match(/insights-build:([0-9a-f]{16})/)?.[1];
    assert.ok(id, "the bundle carries no build id");
    const newId = `${id[0] === "0" ? "1" : "0"}${id.slice(1)}`;
    // The page asks every 15 s whether its records changed; here every 300 ms.
    const { identifier } = (await cdp.send(
      "Page.addScriptToEvaluateOnNewDocument",
      {
        source: `(() => {
          const later = window.setTimeout;
          window.setTimeout = (fn, ms, ...args) => later(fn, ms === 15000 ? 300 : ms, ...args);
        })()`,
      },
      pageSession,
    )) as { identifier: string };
    const draft = (text: string) =>
      evalIn(`(() => {
        const box = document.getElementById("coai-input");
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, ${JSON.stringify(text)});
        box.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
    const shownBuild = `JSON.parse(document.getElementById("state").textContent).build`;
    try {
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=light&tk=${encodeURIComponent(LIGHT_TK)}`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .kpi-card"))`));
      assert.equal(await evalIn<string>(shownBuild), id);
      await evalIn("window.__alive = 1");
      await new Promise((r) => setTimeout(r, 700));
      assert.equal(
        await evalIn<boolean>(`Boolean(document.querySelector(".build-bar"))`),
        false,
        "a bar for this build",
      );

      fs.writeFileSync(bundle, built.replace(`insights-build:${id}`, `insights-build:${newId}`));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".build-bar"))`), 8000).catch(() =>
        assert.fail("no bar after the version poll"),
      );
      assert.deepEqual(
        await evalIn(`(() => {
          const bar = document.querySelector(".build-bar");
          return { role: bar.getAttribute("role"), text: bar.querySelector("span").textContent, button: bar.querySelector("button").textContent, alive: window.__alive };
        })()`),
        { role: "status", text: "A new version of Insights is loaded", button: "Reload", alive: 1 },
      );

      // A draft in the AI composer keeps the page: the tab fetches its view as before.
      await evalIn(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }))`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("coai-input"))`));
      await draft("keep this question");
      await evalIn(`document.querySelector("#tab-requests").click()`);
      await waitFor(() =>
        evalIn<boolean>(
          `new URLSearchParams(location.search).get("view") === "requests" && !document.querySelector("[aria-busy]")`,
        ),
      );
      assert.deepEqual(
        await evalIn(`[window.__alive, document.getElementById("coai-input").value]`),
        [1, "keep this question"],
        "the page was loaded again over a draft",
      );

      // Without one, the next tab loads the new build as a page at the address the step asked for.
      await draft("");
      await evalIn(`document.querySelector("#tab-analysis").click()`);
      await waitFor(
        () =>
          evalIn<boolean>(
            `window.__alive === undefined && document.readyState === "complete" && Boolean(document.querySelector(".view-stage .aa-table"))`,
          ),
        8000,
      ).catch(() => assert.fail("the tab did not load the page"));
      const q = new URLSearchParams(await evalIn<string>("location.search"));
      assert.deepEqual(
        ["view", "period", "lang", "theme", "coai"].map((k) => q.get(k)),
        ["analysis", "7d", "en", "light", "1"],
        String(q),
      );
      assert.equal(await evalIn<string>(shownBuild), newId);
      await new Promise((r) => setTimeout(r, 700));
      assert.equal(
        await evalIn<boolean>(`Boolean(document.querySelector(".build-bar"))`),
        false,
        "the new build's bar",
      );
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      fs.writeFileSync(bundle, built);
      fs.utimesSync(bundle, atime, mtime);
      await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier }, pageSession);
    }
  });

  test("hovering the trend ranking highlights its bars without re-rendering the rest of Usage", async () => {
    assert.ok(cdp);
    await setViewport(1280, 800, false);
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#trend-ranking .quota[data-series]"))`));
    // The view's request counts go through fmtCount, the one caller of toLocaleString with a locale alone; the
    // chart does not call it.
    await evalIn(`(() => {
      window.__counts = 0;
      const own = Number.prototype.toLocaleString;
      Number.prototype.toLocaleString = function (...args) {
        if (args.length === 1) window.__counts++;
        return own.apply(this, args);
      };
    })()`);
    const at = await evalIn<{ x: number; y: number }>(`(() => {
      const r = document.querySelector("#trend-ranking .quota[data-series]").getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x, y: at.y }, pageSession);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#trend.dimming rect.seg-bar.lit"))`));
    assert.equal(await evalIn<number>(`window.__counts`), 0, "Usage re-rendered on hover");
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5 }, pageSession);
    await waitFor(() => evalIn<boolean>(`!document.querySelector("#trend.dimming")`));
  });

  test("the trend splits by a dimension under More through the URL, and a quick dimension takes the split back without a reload", async () => {
    await setViewport(1280, 800, false);
    clearErrors();
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#trend-ranking .quota[data-series]"))`));
    await evalIn(`window.__ALIVE = 1`);
    const series = `[...document.querySelectorAll("#trend-ranking .quota[data-series]")].map((x) => x.dataset.series)`;
    const more = `document.querySelector(".trend-card .segs button[aria-haspopup]")`;
    await evalIn(`${more}.click()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".pop [role=option]"))`));
    await evalIn(
      `[...document.querySelectorAll(".pop [role=option]")].find((x) => x.textContent.includes("Reasoning effort")).click()`,
    );
    await waitFor(() =>
      evalIn<boolean>(`location.search.includes("trend=effort") && ${series}.join() === "high,medium"`),
    );
    assert.deepEqual(
      await evalIn(
        `({ label: ${more}.textContent, on: ${more}.classList.contains("on"), pressed: ${more}.parentElement.querySelectorAll(".on").length })`,
      ),
      { label: "Reasoning effort", on: true, pressed: 1 },
    );

    await evalIn(
      `[...document.querySelectorAll(".trend-card .segs button")].find((b) => b.textContent === "Model").click()`,
    );
    await waitFor(() =>
      evalIn<boolean>(
        `!location.search.includes("trend=") && location.search.includes("td=model") && ${series}.includes("claude-opus-5-5")`,
      ),
    );
    assert.equal(await evalIn(`${more}.textContent`), "More");
    assert.equal(await evalIn(`window.__ALIVE`), 1);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("a trend ranking value with a comma filters to that value alone", async () => {
    assert.ok(ledger);
    await setViewport(1280, 800, false);
    clearErrors();
    const t = Date.now() - 5 * 60_000;
    ledger.merge([{ ...makeMockRows()[0], t: new Date(t).toISOString(), route_id: 9100, stop: "tool_use,pause" }]);
    const series = `[...document.querySelectorAll("#trend-ranking .quota[data-series]")].map((x) => x.dataset.series)`;
    try {
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&trend=stop&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
      );
      await waitFor(() => evalIn<boolean>(`${series}.includes("tool_use,pause")`));
      await evalIn(`document.querySelector('#trend-ranking [data-series="tool_use,pause"]').click()`);
      await waitFor(() =>
        evalIn<boolean>(
          `new URLSearchParams(location.search).get("stop") === "tool_use\\\\,pause" && ${series}.join("|") === "tool_use,pause"`,
        ),
      );
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      const tb = ledger.rows;
      ledger.drop(t, t + 1, (i) => tb.routeId[i] === 9100);
    }
  });

  test("a streamed AI reply parses only itself: the finished messages before it are not parsed again per chunk", async () => {
    await setViewport(1280, 800, false);
    clearErrors();
    await goto(`http://127.0.0.1:${pluginPort}/?view=ai&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("ai-input"))`));
    const ask = (text: string) =>
      evalIn(`(() => {
        const box = document.getElementById("ai-input");
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, ${JSON.stringify(text)});
        box.dispatchEvent(new Event("input", { bubbles: true }));
        box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      })()`);
    const newChat = await evalIn<boolean>(`(() => {
      const btn = [...document.querySelectorAll(".ai-subbar button")].find((b) => b.textContent.includes("New chat"));
      btn?.click();
      return Boolean(btn);
    })()`);
    if (newChat) await waitFor(() => evalIn<boolean>(`!document.querySelector(".ai-stream .ai-msg-bot")`));
    await ask("hello");
    await waitFor(() =>
      evalIn<boolean>(`Boolean(document.querySelector(".ai-stream")?.textContent?.includes("test passed"))`),
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("[data-ai-send]"))`));
    // Counts the Markdown parses of the finished reply: each one splits its text into lines.
    await evalIn(`(() => {
      window.__parses = 0;
      const split = String.prototype.split;
      String.prototype.split = function (sep, ...rest) {
        if (sep === "\\n" && String(this).includes("simulated E2E streamed reply")) window.__parses++;
        return split.call(this, sep, ...rest);
      };
    })()`);
    await ask("answer in parts");
    await waitFor(() =>
      evalIn<boolean>(`Boolean(document.getElementById("ai-live-stream")?.textContent?.includes("Part two"))`),
    );
    await waitFor(
      () =>
        evalIn<boolean>(
          `Boolean(document.querySelector(".ai-stream")?.textContent?.includes("Part five.") && document.querySelector("[data-ai-send]"))`,
        ),
      8000,
    );
    assert.equal(await evalIn<number>(`window.__parses`), 0);
    assert.deepEqual(pageErrors, []);
  });

  test("a reply streamed into the dock on a data view does not render the page again per chunk", async () => {
    await setViewport(1280, 800, false);
    clearErrors();
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&coai=1&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
    );
    await waitFor(() =>
      evalIn<boolean>(`Boolean(document.getElementById("coai-input") && document.querySelector(".kpi-card"))`),
    );
    // Each render of the page counts the stored requests in its footer with fmtCount, the one caller of
    // toLocaleString with a locale alone; the dock does not call it.
    await evalIn(`(() => {
      window.__counts = 0;
      const own = Number.prototype.toLocaleString;
      Number.prototype.toLocaleString = function (...args) {
        if (args.length === 1) window.__counts++;
        return own.apply(this, args);
      };
      const box = document.getElementById("coai-input");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, "answer in a burst");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await evalIn(
      `document.getElementById("coai-input").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))`,
    );
    const body = `document.querySelector(".coai-body")?.textContent || ""`;
    await waitFor(() => evalIn<boolean>(`(${body}).includes("Burst 1.")`), 8000);
    await evalIn(`window.__counts = 0`);
    await waitFor(() => evalIn<boolean>(`(${body}).includes("Burst 40.")`), 8000);
    const during = await evalIn<number>(`window.__counts`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#coai-fab:not(.is-running)"))`), 8000);
    assert.equal(during, 0, "the page rendered again while the reply streamed");
    assert.match(await evalIn<string>(body), /Burst 1\. .*Burst 40\./);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("Usage KPI tiles follow magpie's Usage tiles, and a range without requests shows one message instead, on Overview too, with no notice of magpie's first record unless the range reaches into it", async () => {
    await setViewport(1280, 800, false);
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".kpi-card"))`));
    const tile = await evalIn<{ size: string; first: string }>(`(() => {
      const card = document.querySelector(".kpi-card");
      return { size: getComputedStyle(card.querySelector(".kpi-value")).fontSize, first: card.firstElementChild.className };
    })()`);
    assert.deepEqual(tile, { size: "20px", first: "kpi-value" });

    const day = new Date(Date.now() - 30 * 86400_000).toLocaleDateString("sv");
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=usage&period=custom&from=${day}&to=${day}&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".kpis"))`));
    const empty = await evalIn<{ tiles: number; text: string; cards: number }>(`({
      tiles: document.querySelectorAll(".kpi-card").length,
      text: document.querySelector(".kpis.empty")?.innerText || "",
      cards: document.querySelectorAll(".view-stage > .subscription-card, .view-stage .cols").length,
    })`);
    assert.deepEqual(empty, {
      tiles: 0,
      text: "No requests in this time range\nPick a longer range or clear the filters.",
      cards: 0,
    });
    // The stub's magpie has nothing before today: a range wholly before that has no part the notice could speak of.
    const noticeText = `document.querySelector(".notice")?.textContent || ""`;
    assert.equal(await evalIn<string>(noticeText), "");

    await goto(
      `http://127.0.0.1:${pluginPort}/?view=overview&period=custom&from=${day}&to=${day}&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".hub-usage .ai-vis-kpis"))`));
    const hub = await evalIn<{ empty: string; trend: boolean; notice: string }>(`({
      empty: document.querySelector(".hub-usage-empty")?.textContent || "",
      trend: Boolean(document.querySelector(".hub-usage .ai-vis-trend")),
      notice: ${noticeText},
    })`);
    assert.deepEqual(hub, { empty: "No requests in this time range", trend: false, notice: "" });

    // A range reaching from before magpie's first record into it is cut by magpie, not by retention.
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=usage&period=custom&from=${day}&to=${new Date().toLocaleDateString("sv")}&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".kpi-card"))`));
    assert.match(
      await evalIn<string>(noticeText),
      /^magpie has no request records before \d{4}-\d{2}-\d{2}, so this range only includes data from then on\.$/,
    );
  });

  test("the range picker's Tonight says when its window starts, in English and Chinese", async () => {
    await setViewport(1280, 800, false);
    const titles: string[] = [];
    for (const lang of ["en", "zh"]) {
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=usage&lang=${lang}&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-bar .segs .opt"))`));
      titles.push(await evalIn<string>(`document.querySelector(".view-bar .segs .opt").title`));
    }
    // The suite runs at midday, so the latest 18:00 was yesterday's.
    assert.deepEqual(titles, ["From 18:00 yesterday until now", "从昨天 18:00 到现在"]);
  });

  test("Usage KPI tiles keep one row height whatever period is picked, each ending in a one-line comparison or its empty line, so a period picked by keyboard that loads slowly moves nothing when it lands", async () => {
    assert.ok(cdp);
    const client = cdp;
    clearErrors();
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const pageUrl = (period: string) =>
      `http://127.0.0.1:${pluginPort}/?view=usage&period=${period}&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`;
    const ready = () =>
      waitFor(() =>
        evalIn<boolean>(
          `document.querySelectorAll(".kpi-card").length === 5 && !document.querySelector("[aria-busy=true], .view-stage.loading")`,
        ),
      );
    for (const width of [820, 1280]) {
      await setViewport(width, 900, false);
      const rows: string[] = [];
      for (const period of ["7d", "today", "24h", "all"]) {
        await goto(pageUrl(period));
        await ready();
        const got = await evalIn<{ row: number; feet: string[] }>(`({
          row: Math.round(document.querySelector(".kpis").getBoundingClientRect().height),
          feet: [...document.querySelectorAll(".kpi-card")].map((card) => {
            const foot = card.lastElementChild;
            if (!foot.classList.contains("kpi-foot")) return "no foot: " + foot.className;
            const vs = foot.querySelector(".kpi-vs");
            if (!vs) return foot.childElementCount ? "foot without text" : foot.getAttribute("aria-hidden");
            const full = vs.querySelector(".kpi-vs-full");
            // a flex item is one box however many lines its text takes; the text's own boxes give the lines
            const text = document.createRange();
            text.selectNodeContents(vs);
            const lines = new Set([...text.getClientRects()].map((r) => Math.round(r.top))).size;
            return full?.textContent === vs.title && lines === 1 ? "one line" : "wraps: " + vs.textContent;
          }),
        })`);
        const want = period === "all" ? "true" : "one line";
        assert.ok(
          got.feet.every((f) => f === want || f === "true"),
          `${width} ${period}: ${got.feet}`,
        );
        rows.push(`${period}:${got.row}`);
      }
      const first = rows[0].split(":")[1];
      assert.deepEqual(
        rows,
        rows.map((r) => `${r.split(":")[0]}:${first}`),
        `${width}px: the KPI row's height changes with the period`,
      );
    }

    await setViewport(1280, 900, false);
    await goto(pageUrl("7d"));
    await ready();
    onFetchPaused = (requestId, sid) => {
      setTimeout(() => void client.send("Fetch.continueRequest", { requestId }, sid).catch(() => {}), 800);
    };
    await client.send(
      "Fetch.enable",
      { patterns: [{ urlPattern: "*format=json*", requestStage: "Request" }] },
      pageSession,
    );
    try {
      await evalIn(
        `window.__shifts = []; new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__shifts.push({ t: e.startTime, v: e.value, input: e.hadRecentInput, moved: e.sources.map((s) => s.node?.className || "").join() }); }).observe({ type: "layout-shift" })`,
      );
      await evalIn(
        `[...document.querySelectorAll(".view-bar .segs .opt")].find((b) => b.textContent === "Today").focus()`,
      );
      const t0 = await evalIn<number>(`performance.now()`);
      for (const type of ["keyDown", "keyUp"]) {
        await client.send(
          "Input.dispatchKeyEvent",
          { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: type === "keyDown" ? "\r" : undefined },
          pageSession,
        );
      }
      await waitFor(() => evalIn<boolean>(`new URLSearchParams(location.search).get("period") === "today"`), 8000);
      await ready();
      await sleep(300);
      // Shifts later than 500ms after the key count against the page; the tiles' row and the trend card under it
      // must not be among them. Rows of tables further down change with the data and are not checked here.
      const late = await evalIn<{ t: number; v: number; moved: string }[]>(
        `window.__shifts.filter((s) => s.t > ${t0} + 500 && !s.input && /\\b(kpis|trend-card)\\b/.test(s.moved))`,
      );
      assert.deepEqual(late, []);
    } finally {
      onFetchPaused = (requestId, sid) => {
        void client.send("Fetch.continueRequest", { requestId }, sid).catch(() => {});
      };
      await client.send("Fetch.disable", {}, pageSession);
    }
    assert.deepEqual(pageErrors, []);
  });

  /** The sessions table at `width`, with the session panel of `id` open on its first page. */
  const openSessionPanel = async (width: number, theme = "dark", id = "sess-alpha-01"): Promise<string> => {
    await setViewport(width, 900, width < 600);
    const tk = theme === "dark" ? DARK_TK : LIGHT_TK;
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=requests&period=7d&mode=sessions&lang=en&theme=${theme}&tk=${encodeURIComponent(tk)}`,
    );
    const row = `document.querySelector('[data-sess-row="${id}"]')`;
    await waitFor(() => evalIn<boolean>(`Boolean(${row})`));
    await evalIn(`(${row}.scrollIntoView({ block: "center" }), ${row}.click())`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".sp .sp-item, .sp .sp-turn"))`));
    return row;
  };

  test("a session row opens its conversation in a panel under it: the question, the answer in Markdown, thinking folded, tool calls that open to their input and result, and a next page that moves nothing above it", async () => {
    clearErrors();
    const row = await openSessionPanel(1316);
    const shown = await evalIn<Record<string, unknown>>(`(() => {
      const tr = ${row};
      const sp = document.querySelector(".sp");
      return {
        expanded: tr.getAttribute("aria-expanded"),
        under: tr.nextElementSibling.classList.contains("sub") && tr.nextElementSibling.contains(sp),
        controls: tr.getAttribute("aria-controls") === sp.id,
        source: sp.querySelector(".sp-src")?.textContent,
        title: sp.querySelector(".sp-title")?.textContent,
        question: sp.querySelector(".sp-user .sp-plain")?.textContent,
        bold: sp.querySelector(".sp-answer strong")?.textContent,
        thinking: sp.querySelector(".sp-fold.think .sp-fold-line")?.textContent,
        thinkingOpen: Boolean(sp.querySelector(".sp-fold.think .sp-fold-body")),
        tool: sp.querySelector(".sp-fold.tool .sp-fold-line")?.textContent,
        model: sp.querySelector(".sp-model")?.textContent,
        earlier: [...sp.querySelectorAll("button")].some((b) => b.textContent === "Load earlier"),
        range: sp.querySelector(".sp-range")?.textContent,
      };
    })()`);
    assert.deepEqual(shown, {
      expanded: "true",
      under: true,
      controls: true,
      source: "From the local transcript",
      title: "Fixture session",
      question: "Question 0: what does step 0 change?",
      bold: "Answer 0.",
      thinking: "Thinking22 characters",
      thinkingOpen: false,
      tool: "Bashls step-0",
      model: "m-fixture",
      earlier: false,
      range: "Parts 1–100",
    });
    assert.deepEqual(
      sessionCli?.calls().at(-1)?.slice(0, 3),
      ["sessions", "show", "claude:sess-alpha-01"],
      "the CLI is asked for the ledger's agent and session",
    );

    await evalIn(`document.querySelector(".sp-fold.tool .sp-fold-line").click()`);
    const tool = await evalIn<{ expanded: string; pres: string[] }>(`(() => {
      const f = document.querySelector(".sp-fold.tool");
      return {
        expanded: f.querySelector(".sp-fold-line").getAttribute("aria-expanded"),
        pres: [...f.querySelectorAll(".sp-pre")].map((p) => p.textContent),
      };
    })()`);
    assert.equal(tool.expanded, "true");
    assert.ok(tool.pres[0].includes('"command": "ls step-0"'), tool.pres[0]);
    assert.equal(tool.pres[1], "step-0/a\nstep-0/b");

    const where = `({
      n: document.querySelectorAll(".sp-convo > .sp-item").length,
      row: Math.round(${row}.getBoundingClientRect().top),
      first: Math.round(document.querySelector(".sp-convo > .sp-item").getBoundingClientRect().top),
      range: document.querySelector(".sp-range").textContent,
      more: [...document.querySelectorAll(".sp button")].some((b) => b.textContent === "Load more"),
    })`;
    const before = await evalIn<{ n: number; row: number; first: number; range: string; more: boolean }>(where);
    assert.deepEqual([before.n, before.more], [80, true], "a page of 100 parts: 20 exchanges of 4 rows");
    await evalIn(`[...document.querySelectorAll(".sp button")].find((b) => b.textContent === "Load more").click()`);
    await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".sp-convo > .sp-item").length > ${before.n}`));
    const after = await evalIn<{ n: number; row: number; first: number; range: string; more: boolean }>(where);
    assert.deepEqual(after, { ...before, n: 160, range: "Parts 1–200", more: false });
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("one session panel is open at a time; Esc or Collapse closes it, gives its row the focus and moves nothing above it", async () => {
    assert.ok(ledger);
    clearErrors();
    // Costlier sessions listed above, so that the page has room to keep a row in place as a panel above it closes.
    const now = Date.now();
    ledger.merge(
      Array.from({ length: 12 }, (_, k) => ({
        ...makeMockRows()[0],
        t: new Date(now - (k + 1) * 60_000).toISOString(),
        route_id: 9700 + k,
        session: `sess-pad-${k}`,
        cost: 5 + k,
      })),
    );
    try {
      const alpha = await openSessionPanel(1316, "light");
      const beta = `document.querySelector('[data-sess-row="sess-beta-01"]')`;
      await evalIn(`${beta}.scrollIntoView({ block: "center" })`);
      const betaTop = await evalIn<number>(`Math.round(${beta}.getBoundingClientRect().top)`);
      await evalIn(`${beta}.click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".sp .sp-turn"))`));
      const one = await evalIn<Record<string, unknown>>(`({
      panels: document.querySelectorAll(".sp").length,
      alpha: ${alpha}.getAttribute("aria-expanded"),
      betaTop: Math.round(${beta}.getBoundingClientRect().top),
      source: document.querySelector(".sp .sp-src")?.textContent,
      note: document.querySelector(".sp .sp-note")?.textContent,
      turns: document.querySelectorAll(".sp .sp-turn").length,
    })`);
      assert.deepEqual(one, {
        panels: 1,
        alpha: "false",
        betaTop,
        source: "No text, only the request timeline",
        note: "magpie has no transcript of this session; short sessions often have none.",
        turns: 1,
      });

      const above = `({
      bar: Math.round(document.querySelector(".req-bar").getBoundingClientRect().top),
      head: Math.round(document.querySelector(".view-stage .tbl").getBoundingClientRect().top),
      row: Math.round(${beta}.getBoundingClientRect().top),
      y: Math.round(scrollY),
    })`;
      const was = await evalIn<Record<string, number>>(above);
      await evalIn(`document.querySelector(".sp .sp-head button").focus()`);
      await evalIn(
        `document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))`,
      );
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".sp")`));
      assert.deepEqual(await evalIn(above), was, "nothing above the panel moves");
      assert.equal(await evalIn<boolean>(`document.activeElement === ${beta}`), true, "Esc gives the row the focus");
      assert.equal(await evalIn<string>(`${beta}.getAttribute("aria-expanded")`), "false");

      // Enter opens it again from the row, and Collapse closes it.
      await evalIn(
        `document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".sp .sp-turn"))`));
      await evalIn(
        `[...document.querySelectorAll(".sp-head button")].find((b) => b.textContent === "Collapse").click()`,
      );
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".sp")`));
      assert.equal(
        await evalIn<boolean>(`document.activeElement === ${beta}`),
        true,
        "Collapse gives the row the focus",
      );
      assert.deepEqual(await evalIn(above), was);
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      ledger.drop(now - 13 * 60_000, now, routeIn(9700, 9712));
    }
  });

  test("at 390px a session panel with a tool call open fits the screen, and nothing on the page overflows", async () => {
    clearErrors();
    await openSessionPanel(390, "light");
    await evalIn(`document.querySelector(".sp-fold.tool .sp-fold-line").click()`);
    await evalIn(`document.querySelector(".sp-fold.think .sp-fold-line").click()`);
    const fit = await evalIn<{ page: number; inner: number; left: number; right: number; out: string[] }>(`(() => {
      const sp = document.querySelector(".sp");
      const r = sp.getBoundingClientRect();
      // Text in a box of its own may scroll inside it.
      const out = [...sp.querySelectorAll("*")]
        .filter((e) => !e.parentElement.closest(".sp-pre, .sp-fold-body > .sp-plain, .ai-output pre, .ai-output .scroll"))
        .filter((e) => { const b = e.getBoundingClientRect(); return b.width > 0 && (b.right > innerWidth + 0.5 || b.left < -0.5); })
        .map((e) => e.tagName + "." + e.className);
      return { page: document.documentElement.scrollWidth, inner: innerWidth, left: Math.round(r.left), right: Math.round(r.right), out };
    })()`);
    assert.equal(fit.page, fit.inner, "the page does not scroll sideways");
    assert.ok(fit.left >= 0 && fit.right <= fit.inner, `the panel spans ${fit.left}–${fit.right}`);
    assert.deepEqual(fit.out, []);
    assert.deepEqual(pageErrors, []);
  });

  test("a session panel's text reaches 4.5:1 in light and dark, with its folds open and as a timeline", async () => {
    const panelContrast = LOW_CONTRAST_TEXT.replace(
      `document.querySelectorAll("body *")`,
      `document.querySelectorAll(".sp *")`,
    );
    assert.notEqual(panelContrast, LOW_CONTRAST_TEXT);
    for (const theme of ["light", "dark"]) {
      await openSessionPanel(1316, theme);
      await evalIn(`document.querySelector(".sp-fold.tool .sp-fold-line").click()`);
      await evalIn(`document.querySelector(".sp-fold.think .sp-fold-line").click()`);
      assert.deepEqual(await evalIn<string[]>(panelContrast), [], `${theme} conversation`);
      await openSessionPanel(1316, theme, "sess-beta-01");
      assert.deepEqual(await evalIn<string[]>(panelContrast), [], `${theme} timeline`);
    }
  });

  test("Find in a session looks for a phrase in the messages and brings the first message found under the page's header, marked", async () => {
    clearErrors();
    await openSessionPanel(1316);
    const find = async (text: string) => {
      await evalIn(`(() => { const i = document.querySelector(".sp-find input"); i.select(); i.focus(); })()`);
      await cdp?.send("Input.insertText", { text }, pageSession);
      await evalIn(`[...document.querySelectorAll(".sp-find button")].find((b) => b.textContent === "Find").click()`);
      await waitFor(() => evalIn<boolean>(`document.querySelector(".sp").getAttribute("aria-busy") === "false"`));
    };
    assert.equal(
      await evalIn<string>(`document.querySelector(".sp-find input").placeholder`),
      "Find a phrase in the messages",
    );
    await find("What does STEP 12 change");
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".sp-item.hit"))`));
    await new Promise((r) => setTimeout(r, 150));
    const hit = await evalIn<Record<string, unknown>>(`(() => {
      const el = document.querySelector(".sp-item.hit");
      const header = document.querySelector("header.bar").getBoundingClientRect().bottom;
      return {
        hits: document.querySelectorAll(".sp-item.hit").length,
        text: el.querySelector(".sp-user .sp-plain")?.textContent,
        under: Math.round(el.getBoundingClientRect().top - header),
        first: document.querySelector(".sp-convo > .sp-item .sp-fold-line")?.textContent,
        range: document.querySelector(".sp-range")?.textContent,
        miss: Boolean(document.querySelector(".sp-miss")),
      };
    })()`);
    // The CLI starts the page two parts before the message it found, exchange 12's question, part 61.
    assert.deepEqual(hit, {
      hits: 1,
      text: "Question 12: what does step 12 change?",
      under: 12,
      first: "Bashls step-11",
      range: "Parts 59–158",
      miss: false,
    });
    assert.deepEqual(sessionCli?.calls().at(-1)?.slice(-2), ["--find", "What does STEP 12 change"]);

    // Words in a tool call, or apart in one message, are not found; the panel says what it searched.
    for (const words of ["ls step-12", "Question change"]) {
      await find(words);
      assert.equal(
        await evalIn<string>(`document.querySelector(".sp-miss")?.textContent || ""`),
        "No message has this exact phrase; thinking and tool calls are not searched.",
        words,
      );
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("Find marks the message whose rest, past where it is cut, holds the phrase, says so, and Show the rest shows it", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    ledger.merge([
      { ...makeMockRows()[0], t: new Date(now - 30 * 60_000).toISOString(), route_id: 9972, session: "sess-cut-01" },
    ]);
    try {
      await openSessionPanel(1316, "light", "sess-cut-01");
      await evalIn(`(() => { const i = document.querySelector(".sp-find input"); i.select(); i.focus(); })()`);
      await cdp?.send("Input.insertText", { text: "heron sleeps" }, pageSession);
      await evalIn(`[...document.querySelectorAll(".sp-find button")].find((b) => b.textContent === "Find").click()`);
      await waitFor(() =>
        evalIn<boolean>(
          `Boolean(document.querySelector(".sp-item.hit")) && document.querySelector(".sp").getAttribute("aria-busy") === "false"`,
        ),
      );
      const shown = () =>
        evalIn<{ note: string; words: boolean; hits: number }>(`({
          note: document.querySelector(".sp-find .sp-miss")?.textContent || "",
          words: document.querySelector(".sp-item.hit").textContent.includes("The heron sleeps"),
          hits: document.querySelectorAll(".sp-item.hit").length,
        })`);
      assert.deepEqual(await shown(), {
        note: "The phrase is in the marked message, past where it is cut short. Show the rest",
        words: false,
        hits: 1,
      });
      await evalIn(
        `[...document.querySelectorAll(".sp-find button")].find((b) => b.textContent === "Show the rest").click()`,
      );
      await waitFor(async () => (await shown()).words);
      assert.deepEqual(await shown(), { note: "", words: true, hits: 1 });
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      ledger.drop(now - 31 * 60_000, now, routeIn(9972, 9973));
    }
  });

  test("a session panel opened afresh reads its conversation again; Back to the step it was open on shows it as it was left", async () => {
    clearErrors();
    const row = await openSessionPanel(1316);
    const reads = () =>
      (sessionCli?.calls() || []).filter((c) => c[1] === "show" && c[2] === "claude:sess-alpha-01").length;
    const tab = (name: string) =>
      evalIn(
        `[...document.querySelectorAll(".ptabs button")].find((b) => b.textContent.includes(${JSON.stringify(name)})).click()`,
      );
    const shownView = (view: string) =>
      waitFor(() =>
        evalIn<boolean>(
          `new URLSearchParams(location.search).get("view") === ${JSON.stringify(view)} && !document.querySelector("[aria-busy=true]")`,
        ),
      );
    const items = () => evalIn<number>(`document.querySelectorAll(".sp-convo > .sp-item").length`);
    await evalIn(`document.querySelector(".sp-fold.tool .sp-fold-line").click()`);
    const before = reads();

    await tab("Usage");
    await shownView("usage");
    await evalIn(`document.querySelector('.head-steps [aria-label="Back"]').click()`);
    await shownView("requests");
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".sp .sp-item"))`));
    assert.deepEqual(
      [
        await items(),
        await evalIn<string>(`${row}.getAttribute("aria-expanded")`),
        await evalIn<string>(`document.querySelector(".sp-fold.tool .sp-fold-line").getAttribute("aria-expanded")`),
        reads(),
      ],
      [80, "true", "true", before],
      "Back gives the panel back with its fold open, without reading it again",
    );

    // A visit by the tabs is a new step: the row is closed, and opening it reads the conversation again.
    await tab("Usage");
    await shownView("usage");
    await tab("Requests");
    await shownView("requests");
    if (!(await evalIn<boolean>(`Boolean(${row})`)))
      await evalIn(
        `[...document.querySelectorAll(".req-bar .segs button")].find((b) => b.textContent.startsWith("High-cost sessions")).click()`,
      );
    await waitFor(() => evalIn<boolean>(`Boolean(${row})`));
    assert.equal(await evalIn<boolean>(`Boolean(document.querySelector(".sp"))`), false);
    await evalIn(`(${row}.scrollIntoView({ block: "center" }), ${row}.click())`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".sp .sp-item"))`));
    assert.equal(reads(), before + 1);
    assert.equal(
      await evalIn<string>(`document.querySelector(".sp-fold.tool .sp-fold-line").getAttribute("aria-expanded")`),
      "false",
    );
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("with conversation content turned off, Back to a step a panel was open on shows no text it had kept", async () => {
    clearErrors();
    const setConversation = async (on: boolean) => {
      await evalIn(`document.querySelector("[data-open-settings]").click()`);
      await waitFor(() =>
        evalIn<boolean>(`Boolean(document.querySelector(".cfg-modal #cfg-conversation:not(:disabled)"))`),
      );
      await evalIn(`(() => {
        const box = document.querySelector("#cfg-conversation");
        if (box.checked !== ${on}) box.click();
        document.querySelector(".cfg-modal button[type=submit]").click();
      })()`);
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".cfg-modal")`), 8000);
      await waitFor(() => evalIn<boolean>(`!document.querySelector("[aria-busy=true]")`));
    };
    await openSessionPanel(1316);
    assert.match(await evalIn<string>(`document.querySelector(".sp").textContent`), /Question 0/);
    await evalIn(
      `[...document.querySelectorAll(".sp button")].find((b) => b.textContent === "View all requests in this session").click()`,
    );
    await waitFor(() => evalIn<boolean>(`new URLSearchParams(location.search).get("mode") === "records"`));
    try {
      await setConversation(false);
      await evalIn(`document.querySelector('.head-steps [aria-label="Back"]').click()`);
      await waitFor(() => evalIn<boolean>(`new URLSearchParams(location.search).get("mode") === "sessions"`));
      await waitFor(() =>
        evalIn<boolean>(
          `Boolean(document.querySelector(".sp .sp-note")) && document.querySelector(".sp").getAttribute("aria-busy") === "false"`,
        ),
      );
      assert.deepEqual(
        await evalIn(`({
          text: /Question \\d/.test(document.querySelector(".sp").textContent),
          convo: Boolean(document.querySelector(".sp-convo")),
          note: document.querySelector(".sp .sp-note").textContent,
        })`),
        { text: false, convo: false, note: "Conversation content is turned off in the plugin settings." },
      );
    } finally {
      await setConversation(true);
    }
    assert.deepEqual(pageErrors, []);
  });

  /**
   * In the page `sid`, with the long fixture session's panel open: loads its other three pages, scrolls to 2400, views
   * the session's requests and comes Back. The range the panel showed, and what the page shows once back.
   */
  const backFromSessionRequests = async (sid: string) => {
    const count = () => evalIn<number>(`document.querySelectorAll(".sp-convo > .sp-item").length`, sid);
    const button = (text: string) =>
      `[...document.querySelectorAll(".sp button")].find((b) => b.textContent === ${JSON.stringify(text)})`;
    const idle = () => evalIn<boolean>(`document.querySelector(".sp")?.getAttribute("aria-busy") === "false"`, sid);
    await waitFor(idle);
    for (let page = 0; page < 3; page++) {
      const n = await count();
      await evalIn(`${button("Load more")}.click()`, sid);
      await waitFor(async () => (await count()) > n && (await idle()));
    }
    assert.equal(await count(), 240, "four pages of 15 exchanges, 4 rows each");
    assert.equal(await evalIn<boolean>(`Boolean(${button("Load more")})`, sid), false);
    await evalIn(`window.scrollTo(0, 2400)`, sid);
    await waitFor(() => evalIn<boolean>(`Math.round(scrollY) === 2400`, sid));
    const range = await evalIn<string>(`document.querySelector(".sp-range").textContent`, sid);

    await evalIn(`${button("View all requests in this session")}.click()`, sid);
    await waitFor(() =>
      evalIn<boolean>(
        `new URLSearchParams(location.search).get("mode") === "records" && !document.querySelector(".sp")`,
        sid,
      ),
    );
    await evalIn(`document.querySelector('.head-steps [aria-label="Back"]').click()`, sid);
    await waitFor(() =>
      evalIn<boolean>(
        `new URLSearchParams(location.search).get("mode") === "sessions" && Boolean(document.querySelector(".sp-convo"))`,
        sid,
      ),
    );
    await new Promise((r) => setTimeout(r, 400));
    const back = await evalIn<{ n: number; y: number; range: string; busy: string }>(
      `({
        n: document.querySelectorAll(".sp-convo > .sp-item").length,
        y: scrollY,
        range: document.querySelector(".sp-range").textContent,
        busy: document.querySelector(".sp").getAttribute("aria-busy"),
      })`,
      sid,
    );
    return { range, back };
  };

  test("a session panel's totals say they are the whole session's, and the sessions card says its rows are this range's", async () => {
    clearErrors();
    await openSessionPanel(1316, "light");
    const got = await evalIn<{ scope: string; facts: string; note: string }>(`(() => {
      const sp = document.querySelector(".sp");
      return {
        scope: sp.querySelector(".sp-facts .sp-scope")?.textContent || "",
        facts: sp.querySelector(".sp-facts")?.textContent || "",
        note: sp.closest(".subscription-card").querySelector(".subscription-head .plan")?.textContent || "",
      };
    })()`);
    assert.equal(got.scope, "Whole session");
    assert.match(got.facts, /Whole session \$[\d,.]+ · [^·]+ · [\d,]+ requests?$/);
    assert.equal(got.note, "In this range, by session; click a row to read its conversation");
    assert.deepEqual(pageErrors, []);
  });

  test("a session panel writes its counts with thousands separators, as the rest of the page does", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    ledger.merge(
      Array.from({ length: 1200 }, (_, i) => ({
        ...makeMockRows()[0],
        t: new Date(now - (i + 1) * 60_000).toISOString(),
        route_id: 74000 + i,
        session: "sess-many-01",
      })),
    );
    try {
      await openSessionPanel(1316, "light", "sess-many-01");
      const got = await evalIn<{ facts: string; range: string }>(`({
        facts: document.querySelector(".sp .sp-facts")?.textContent || "",
        range: document.querySelector(".sp .sp-range")?.textContent || "",
      })`);
      assert.match(got.facts, /· 1,200 requests$/);
      assert.match(got.range, / of 1,200$/);
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(now - 21 * 3600_000, now, routeIn(74000, 75200));
    }
  });

  test("Back from a session's requests shows its panel with every page it had loaded, where it was scrolled", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    ledger.merge([
      { ...makeMockRows()[0], t: new Date(now - 30 * 60_000).toISOString(), route_id: 9970, session: "sess-long-01" },
    ]);
    try {
      await openSessionPanel(1316, "dark", "sess-long-01");
      const { range, back } = await backFromSessionRequests(pageSession);
      assert.deepEqual([back.n, back.range, back.busy], [240, range, "false"]);
      assert.ok(Math.abs(back.y - 2400) <= 2, `scrolled to ${back.y}`);
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      ledger.drop(now - 31 * 60_000, now, routeIn(9970, 9971));
    }
  });

  test("a recorded session shows its main agent's conversation, a subagent in a fold where it began that opens its own conversation, and a request's further parts on demand", async () => {
    assert.ok(ledger);
    clearErrors();
    const { recordLine } = await import("../session-fixture.ts");
    const recordings = path.join(tmpDir, "gateway-conversations");
    const settingsFile = path.join(tmpDir, "magpie-settings.json");
    fs.writeFileSync(settingsFile, JSON.stringify({ gatewayConversations: true }));
    const base = Date.now() - 20 * 60_000;
    const sub = "agent-e2e-sub-01";
    const wide = Array.from({ length: 30 }, (_, k) => ({
      role: "assistant",
      kind: "text",
      text: `Part ${k} ${"汉".repeat(7900)}`,
    }));
    // The main agent calls a subagent, which reads a file; their requests interleave in the recording.
    const plan: [string, number, unknown[], unknown[]][] = [
      [
        "main",
        0,
        [{ role: "user", kind: "text", text: "Main question" }],
        [{ role: "assistant", kind: "text", text: "Main answer one" }],
      ],
      [
        "main",
        10,
        [],
        [{ role: "assistant", kind: "tool_use", name: "Task", text: '{"prompt":"inspect the fixture"}' }],
      ],
      [
        "sub",
        11,
        [{ role: "user", kind: "text", text: "Subagent task" }],
        [{ role: "assistant", kind: "tool_use", name: "Read", text: '{"file_path":"fixture.txt"}' }],
      ],
      [
        "sub",
        12,
        [{ role: "tool", kind: "tool_result", text: "fixture file body" }],
        [{ role: "assistant", kind: "text", text: "Subagent answer" }],
      ],
      [
        "main",
        20,
        [{ role: "tool", kind: "tool_result", text: "Task finished" }],
        [{ role: "assistant", kind: "text", text: "Main answer two" }, ...wide],
      ],
    ];
    const template = makeMockRows()[0];
    ledger.merge(
      plan.map(([who, sec], k) => ({
        ...template,
        t: new Date(base + sec * 1000 + 2).toISOString(),
        route_id: 9950 + k,
        session: "sess-rec-01",
        model: who === "main" ? "claude-opus-5-5" : "claude-haiku-5-5",
        req: who === "main" ? "claude-opus-5-5" : "claude-haiku-5-5",
        cost: 4,
        ...(who === "sub" ? { subagent: sub } : {}),
      })),
    );
    for (const [who, sec, input, output] of plan) {
      const time = base + sec * 1000;
      const file = path.join(recordings, new Date(time).toISOString().slice(0, 10), "e2e", "turns.jsonl");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const model = who === "main" ? "claude-opus-5-5" : "claude-haiku-5-5";
      fs.appendFileSync(
        file,
        recordLine({ session: "sess-rec-01", time, model, input, output } as Parameters<typeof recordLine>[0]),
      );
    }
    try {
      await openSessionPanel(1316, "dark", "sess-rec-01");
      const main = `[...document.querySelectorAll(".sp:not(.nested) > .sp-convo > .sp-item")]`;
      const items = () =>
        evalIn<string[]>(
          `${main}.map((li) => li.querySelector(".sp-fold-line, .sp-plain, .sp-answer")?.textContent || "")`,
        );
      assert.equal(
        await evalIn<string>(`document.querySelector(".sp .sp-src").textContent`),
        "From magpie's gateway recording",
      );
      const first = await items();
      assert.deepEqual(first.slice(0, 3), ["Main question", "Main answer one", "Taskinspect the fixture"]);
      assert.equal(first.length, 4);
      assert.match(
        first[3],
        new RegExp(
          `^Subagent ${sub.slice(0, 12)}2 requests · claude-haiku-5-5 · \\$8\\.00 · \\d\\d:\\d\\d:\\d\\d–\\d\\d:\\d\\d:\\d\\d$`,
        ),
      );

      // The subagent's own conversation, its tool call paired with its own result.
      await evalIn(`document.querySelector(".sp-fold.subagent .sp-fold-line").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".sp.nested .sp-item"))`));
      await evalIn(`document.querySelector(".sp.nested .sp-fold.tool .sp-fold-line").click()`);
      const nested = await evalIn<Record<string, unknown>>(`(() => {
        const n = document.querySelector(".sp.nested");
        return {
          label: n.getAttribute("aria-label"),
          head: Boolean(n.querySelector(".sp-head, .sp-find")),
          items: [...n.querySelectorAll(".sp-convo > .sp-item")].map((li) => (li.querySelector(".sp-fold-line, .sp-plain, .sp-answer")?.textContent || "").slice(0, 40)),
          result: n.querySelectorAll(".sp-fold.tool .sp-pre")[1]?.textContent,
        };
      })()`);
      assert.deepEqual(nested, {
        label: `Conversation of subagent ${sub.slice(0, 12)}`,
        head: false,
        items: ["Subagent task", "Readfixture.txt", "Subagent answer"],
        result: "fixture file body",
      });

      // The main agent's next request: its Task call gets its result, and the request's parts past the answer's size
      // come on demand.
      await evalIn(
        `[...document.querySelectorAll(".sp:not(.nested) > .sp-foot button")].find((b) => b.textContent === "Load more").click()`,
      );
      await waitFor(() =>
        evalIn<boolean>(
          `[...document.querySelectorAll(".sp button")].some((b) => /^Show \\d+ more parts$/.test(b.textContent))`,
        ),
      );
      await evalIn(
        `document.querySelector(".sp:not(.nested) > .sp-convo > .sp-item .sp-fold.tool .sp-fold-line").click()`,
      );
      assert.equal(
        await evalIn<string>(
          `document.querySelectorAll(".sp:not(.nested) > .sp-convo > .sp-item .sp-fold.tool .sp-pre")[1]?.textContent`,
        ),
        "Task finished",
      );
      const parts = () => evalIn<number>(`${main}.filter((li) => li.textContent.startsWith("Part ")).length`);
      const shown = await parts();
      const more = await evalIn<string>(
        `[...document.querySelectorAll(".sp button")].find((b) => /^Show \\d+ more parts$/.test(b.textContent)).textContent`,
      );
      assert.equal(more, `Show ${30 - shown} more parts`);
      await evalIn(
        `[...document.querySelectorAll(".sp button")].find((b) => /^Show \\d+ more parts$/.test(b.textContent)).click()`,
      );
      await waitFor(async () => (await parts()) > shown);
      const after = await parts();
      const left = await evalIn<string | null>(
        `[...document.querySelectorAll(".sp button")].find((b) => /^Show \\d+ more parts$/.test(b.textContent))?.textContent ?? null`,
      );
      assert.equal(left, after < 30 ? `Show ${30 - after} more parts` : null);
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      ledger.drop(base - 60_000, base + 60_000, routeIn(9950, 9960));
      fs.rmSync(recordings, { recursive: true, force: true });
      fs.rmSync(settingsFile, { force: true });
    }
  });

  test("light and dark with a chosen mid-blue accent: small text reaches 4.5:1 in the Usage, requests, failures and AI views", async () => {
    await setViewport(1000, 800, false);
    const today = new Date().toLocaleDateString("sv");
    const pages = [
      "view=usage",
      `view=usage&period=custom&from=${today}&to=${today}`,
      "view=requests&mode=records",
      "view=requests&mode=sessions",
      "view=anomalies",
      "view=ai",
    ];
    for (const [theme, tk] of [
      ["light", LIGHT_TK],
      ["dark", DARK_TK],
    ]) {
      for (const q of pages) {
        await goto(`http://127.0.0.1:${pluginPort}/?${q}&lang=en&theme=${theme}&tk=${encodeURIComponent(tk)}`);
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ptabs button.on"))`));
        assert.deepEqual(await evalIn<string[]>(LOW_CONTRAST_TEXT), [], `${theme} ${q}`);
      }
    }
  });

  test("accent-filled controls read at 4.5:1 when the host sends an accent without its ink, light and dark, and an ink the host sends is kept", async () => {
    await setViewport(1280, 800, false);
    clearErrors();
    const today = new Date().toLocaleDateString("sv");
    const pressEscape = () =>
      evalIn(
        `(document.activeElement || document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`,
      );
    // Each control's text or mark against its own fill.
    const inks = `(() => {
      ${COLOR_FNS}
      return [...document.querySelectorAll(".filter-pop .fp-apply, .range-menu .rm-day.end, .btn-primary")]
        .filter((el) => el.getClientRects().length)
        .map((el) => [el.className, ratio(parse(getComputedStyle(el).color), ground(el)), getComputedStyle(el).color]);
    })()`;
    const measure = async (theme: string, tk: string) => {
      const url = (q: string) =>
        `http://127.0.0.1:${pluginPort}/?${q}&lang=en&theme=${theme}&tk=${encodeURIComponent(tk)}`;
      const found: [string, number, string][] = [];
      await goto(url(`view=usage&period=custom&from=${today}&to=${today}`));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector('.view-bar [data-filter="model"]'))`));
      await evalIn(`document.querySelector('.view-bar [data-filter="model"]').click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".filter-pop .fp-apply"))`));
      found.push(...(await evalIn<[string, number, string][]>(inks)));
      await pressEscape();
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".filter-pop")`));
      await evalIn(`document.querySelector(".view-bar .range-opt").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".range-menu .rm-day.end"))`));
      found.push(...(await evalIn<[string, number, string][]>(inks)));
      await pressEscape();
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".range-menu")`));
      await goto(url("view=ai"));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-box .btn-primary"))`));
      found.push(...(await evalIn<[string, number, string][]>(inks)));
      return found;
    };
    for (const [theme, tk] of [
      ["light", LIGHT_TK],
      ["dark", DARK_TK],
      ["light", withTokens(LIGHT_TK, { accent: "#8b5cf6" })],
      ["dark", withTokens(DARK_TK, { accent: "#8b5cf6" })],
    ]) {
      const found = await measure(theme, tk);
      assert.deepEqual(
        found.map(([c]) => c.split(" ")[0]).sort(),
        ["btn-primary", "fp-apply", "rm-day"],
        JSON.stringify(found),
      );
      for (const [c, r] of found) assert.ok(r >= 4.5, `${theme} ${c}: ${r.toFixed(2)}`);
    }
    // magpie sends the ink with its accent; the page takes it as sent.
    const sent = await measure("light", withTokens(LIGHT_TK, { "accent-fg": "#fffffe" }));
    assert.deepEqual([...new Set(sent.map(([, , color]) => color))], ["rgb(255, 255, 254)"]);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("heat cells keep their text at 4.5:1 on the tint of any accent the host sends, light and dark", async () => {
    assert.ok(ledger);
    await setViewport(1280, 800, false);
    clearErrors();
    // Cells of 10 requests or more are shaded.
    const now = Date.now();
    ledger.merge(analysisRows(36000, now));
    const heatText = LOW_CONTRAST_TEXT.replace(
      `document.querySelectorAll("body *")`,
      `document.querySelectorAll("td.heat, td.heat *")`,
    );
    assert.notEqual(heatText, LOW_CONTRAST_TEXT);
    for (const [theme, base] of [
      ["light", LIGHT_TK],
      ["dark", DARK_TK],
    ]) {
      for (const accent of ["#f97316", "#facc15", "#3b82f6", "#8b5cf6", "#000000", "#ffffff"]) {
        const tk = withTokens(base, { accent });
        await goto(
          `http://127.0.0.1:${pluginPort}/?view=analysis&period=7d&rows=callerKey&cols=model&lang=en&theme=${theme}&tk=${encodeURIComponent(tk)}`,
        );
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("td.heat.aa-cell.aa-h5"))`));
        assert.deepEqual(await evalIn<string[]>(heatText), [], `${theme} ${accent}`);
      }
    }
    ledger.drop(now - 24 * 3600_000, now, routeIn(36000, 36288));
    assert.deepEqual(pageErrors, []);
  });

  test("the open view and a chosen option sit on magpie's grey thumb in its own accent's ink, and on the thumb and ink magpie derives from a chosen accent, light and dark", async () => {
    await setViewport(1280, 800, false);
    clearErrors();
    // Each switch's chosen thumb and ink, and whether they are the theme's grey thumb and its text colour.
    const marks = `(() => {
      ${COLOR_FNS}
      const probe = document.createElement("i");
      document.body.append(probe);
      probe.style.cssText = "background: var(--seg-thumb); color: var(--fg)";
      const grey = getComputedStyle(probe).backgroundColor;
      const fg = getComputedStyle(probe).color;
      probe.remove();
      return [".ptabs", ".segs"].map((sel) => {
        const box = [...document.querySelectorAll(sel)].find((b) => b.querySelector(":scope > .on") && b.getClientRects().length);
        const thumb = getComputedStyle(box.querySelector(":scope > .thumb")).backgroundColor;
        const ink = getComputedStyle(box.querySelector(":scope > .on")).color;
        const hex = (c) => "#" + parse(c).slice(0, 3).map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");
        return {
          sel,
          thumb: thumb === grey ? "grey" : hex(thumb),
          ink: ink === fg ? "fg" : hex(ink),
          ratio: ratio(parse(ink), over(parse(thumb), ground(box))),
        };
      });
    })()`;
    const read = async (theme: string, tk: string) => {
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=${theme}&tk=${encodeURIComponent(tk)}`,
      );
      await waitFor(() =>
        evalIn<boolean>(`Boolean(document.querySelector(".segs > .on") && document.querySelector(".ptabs > .on"))`),
      );
      return evalIn<{ sel: string; thumb: string; ink: string; ratio: number }[]>(marks);
    };
    const hex = (h: string) => [1, 3, 5].map((i) => Number.parseInt(h.slice(i, i + 2), 16));
    const near = (got: string, want: string, by: number) =>
      Math.max(...hex(got).map((v, i) => Math.abs(v - hex(want)[i]))) <= by;
    // With magpie's own accent the host sets no marks: grey thumbs and the theme's text.
    for (const [theme, tk, accent] of [
      ["light", LIGHT_TK, "#4f46e5"],
      ["dark", DARK_TK, "#a5b4fc"],
    ]) {
      const got = await read(theme, withTokens(tk, { accent }));
      assert.deepEqual(
        got.map(({ sel, thumb, ink }) => ({ sel, thumb, ink })),
        [
          { sel: ".ptabs", thumb: "grey", ink: "fg" },
          { sel: ".segs", thumb: "grey", ink: "fg" },
        ],
        theme,
      );
    }
    // Violet picked in magpie: the accent it sends a page, and the thumb and ink it draws (look-accents.json).
    for (const [theme, tk, accent, fill, mark] of [
      ["light", LIGHT_TK, "#7c3aed", "#efe7fd", "#7c3aed"],
      ["dark", DARK_TK, "#a171f2", "#544473", "#cbb0f8"],
    ]) {
      for (const got of await read(theme, withTokens(tk, { accent }))) {
        assert.ok(near(got.thumb, fill, 2) && near(got.ink, mark, 3), `${theme} ${JSON.stringify(got)}`);
        assert.ok(got.ratio >= 4.5, `${theme} ${JSON.stringify(got)}`);
      }
    }
    assert.deepEqual(pageErrors, []);
  });

  test("above a phone's width the view switch tightens in magpie's header steps, each only as far as the header needs, the last two with the short names, so every tab shows without scrolling down to 721px, in English and Chinese; the analysis view's icon is magpie's bar chart and Usage's a rising line", async () => {
    clearErrors();
    // Whether every tab shows its label, whether the switch fits without scrolling and shows no scroll bar, the room
    // left over in the header, the step the switch is drawn at, how a tab not open is drawn, the width the switch
    // would gain a step looser with that step's names, and whether any tab shows a name shorter than its label.
    const tabs = `new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => {
      const nav = document.querySelector(".ptabs");
      const buttons = [...nav.querySelectorAll(":scope > button")];
      const labels = buttons.map((b) => b.querySelector(":scope > span"));
      const labelled = buttons.find((b) => !b.classList.contains("on"));
      const steps = ${JSON.stringify(DESK_TAB_STEPS)};
      const step = steps.findLastIndex((s) => s.split(" ").every((c) => !c || nav.classList.contains(c)));
      let looser = 0;
      if (step > 0) {
        const was = nav.className;
        const texts = labels.map((x) => x.firstChild.nodeValue);
        const now = nav.scrollWidth;
        nav.className = "ptabs " + steps[step - 1];
        if (!steps[step - 1].includes("short")) labels.forEach((x, i) => { x.firstChild.nodeValue = buttons[i].getAttribute("aria-label"); });
        looser = nav.scrollWidth - now;
        nav.className = was;
        labels.forEach((x, i) => { x.firstChild.nodeValue = texts[i]; });
      }
      const ls = getComputedStyle(labelled);
      done({
        labels: labels.every((x) => x.getClientRects().length > 0),
        shortNames: buttons.some((b, i) => labels[i].textContent !== b.getAttribute("aria-label")),
        fits: nav.scrollWidth <= nav.clientWidth + 1,
        bar: nav.offsetHeight - nav.clientHeight,
        left: document.querySelector(".page-head > .grow").getBoundingClientRect().width,
        titled: buttons.every((b) => b.title === b.getAttribute("aria-label")),
        step,
        looks: [labelled.getBoundingClientRect().height, ls.paddingLeft, ls.fontSize].join(),
        looser,
      });
    })))`;
    type Tabs = {
      labels: boolean;
      shortNames: boolean;
      fits: boolean;
      bar: number;
      left: number;
      titled: boolean;
      step: number;
      looks: string;
      looser: number;
    };
    const stepLooks = [
      "24,12px,12.5px",
      "24,8px,12.5px",
      "24,6px,12px",
      "24,3px,11.5px",
      "24,8px,12.5px",
      "24,3px,11.5px",
    ];
    for (const [lang, view] of [
      ["en", "usage"],
      ["zh", "usage"],
      ["en", "anomalies"],
    ]) {
      await setViewport(1400, 800, false);
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=${view}&period=7d&lang=${lang}&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ptabs > .on"))`));
      let stepBefore = 0;
      const stepsSeen = new Set<number>();
      for (const width of [...Array.from({ length: 34 }, (_, i) => 1400 - 20 * i), 721]) {
        await setViewport(width, 800, false);
        const got = await evalIn<Tabs>(tabs);
        const at = `${lang} ${view} ${width}: ${JSON.stringify(got)}`;
        assert.ok(got.labels, at);
        assert.ok(got.fits, at);
        assert.equal(got.bar, 0, at);
        assert.ok(got.titled, at);
        assert.ok(got.step >= stepBefore, at);
        if (got.step > 0) assert.ok(got.left < got.looser, at);
        assert.equal(got.looks, stepLooks[got.step], at);
        if (lang === "en") assert.equal(got.shortNames, got.step >= 4, at);
        else assert.equal(got.shortNames, false, at);
        stepsSeen.add(got.step);
        stepBefore = got.step;
      }
      // English tightens through each step in turn down to a short one; Chinese keeps its full names.
      const most = Math.max(...stepsSeen);
      assert.ok(lang === "zh" ? most < 4 : most >= 4, `${lang} ${view}: ${[...stepsSeen]}`);
      for (let i = 0; i <= most; i++) assert.ok(stepsSeen.has(i), `${lang} ${view}: ${[...stepsSeen]}`);
    }
    assert.deepEqual(
      await evalIn<(string | null)[]>(
        `["#tab-analysis", "#tab-usage"].map((id) => document.querySelector(id + " svg path")?.getAttribute("d") ?? null)`,
      ),
      ["M4 15.5v-7M8 15.5v-11M12 15.5v-5M16 15.5V6.5", "M3.5 16.5h13M4.5 13l3.5-4 3 2.5 4.5-6"],
    );
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("a pivot whose rows outgrow the page's size limit says how many rows Other holds and that Copy CSV has them all", async () => {
    assert.ok(ledger);
    await setViewport(1280, 800, false);
    clearErrors();
    const now = Date.now();
    const bulk: RawRequestRow[] = Array.from({ length: 1005 }, (_, i) => ({
      ...makeMockRows()[0],
      t: new Date(now - 40 * 60_000 + i * 1000).toISOString(),
      route_id: 20000 + i,
      model: `bulk-model-${String(i).padStart(4, "0")}`,
    }));
    ledger.merge(bulk);
    const noteOf = async (q: string) => {
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=analysis&period=7d&${q}&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-table tbody tr"))`));
      await evalIn(`document.querySelector("[data-menu=card]").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-menu"))`));
      return evalIn<string>(
        `[...document.querySelectorAll(".aa-menu .aa-menu-note")].map((n) => n.textContent).find((n) => /merged into Other/.test(n)) || ""`,
      );
    };
    try {
      for (const q of ["rows=model&cols=none&all=1", "rows=model&cols=provider&all=1"]) {
        const note = await noteOf(q);
        const n = /^([\d,]+) more rows are merged into Other to keep this page small; Copy CSV has every row\.$/.exec(
          note,
        );
        assert.ok(n && Number(n[1].replace(/,/g, "")) > 0, `${q}: ${note}`);
      }
      assert.equal(await noteOf("rows=model&cols=none"), "");
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(now - 41 * 60_000, now, routeIn(20000, 21005));
    }
  });

  test("TTFT p95 shows beside its average: the Usage tile's sub-line, whole on one line, with the duration's p95 in the tile's popover, in the request and selected cell figures, and as a column of the analysis table", async () => {
    clearErrors();
    const url = (q: string) =>
      `http://127.0.0.1:${pluginPort}/?${q}&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`;
    // The text of each of `sel`'s figures, and the lines its text takes
    const figures = (sel: string) => `[...document.querySelectorAll(${JSON.stringify(sel)})].map((f) => {
      const tops = new Set();
      const walk = document.createTreeWalker(f, NodeFilter.SHOW_TEXT);
      for (let n = walk.nextNode(); n; n = walk.nextNode()) {
        if (!n.textContent.trim()) continue;
        const text = document.createRange();
        text.selectNodeContents(n);
        for (const r of text.getClientRects()) tops.add(Math.round(r.top));
      }
      return f.textContent + " " + tops.size;
    })`;
    for (const width of [820, 1000, 1280]) {
      await setViewport(width, 800, false);
      await goto(url("view=usage&period=7d"));
      await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".kpi-card").length === 5`));
      const sub = await evalIn<string[]>(figures(".kpi-card:nth-child(5) .kpi-sub .kv"));
      assert.equal(sub.length, 1, `${width}: ${sub}`);
      assert.match(sub[0], /^TTFT p95 \S.* 1$/, `${width}: the p95 figure is split`);
      await evalIn(`document.querySelectorAll(".kpi-open")[4].click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".kpi-pop li"))`));
      const pop = await evalIn<string[]>(figures(".kpi-pop li .kv"));
      for (const name of ["TTFT p95", "Duration p95"]) {
        assert.ok(
          pop.some((x) => x.startsWith(`${name} `) && x.endsWith(" 1")),
          `${width}: ${name} whole on one line in ${pop}`,
        );
      }
    }
    await setViewport(1280, 800, false);
    await goto(url("view=requests&period=7d&mode=records"));
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".acct-stats"))`));
    assert.match(
      await evalIn<string>(`document.querySelector(".acct-stats").innerText.replace(/\\s+/g, " ")`),
      /TTFT · p95 \d/,
    );
    await goto(url("view=analysis&period=7d&rows=model&cols=none&metric=avgTtft"));
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-table tbody tr"))`));
    const heads = await evalIn<string[]>(
      `[...document.querySelectorAll(".aa-table > .scroll thead th")].map((th) => th.textContent.trim() + "|" + th.title)`,
    );
    const at = heads.indexOf("TTFT p95|TTFT p95");
    assert.deepEqual(
      heads.slice(1, at + 1).map((h) => h.split("|")[0]),
      ["TTFT", "Change", "Trend", "TTFT p95"],
      "the p95 beside the average, after its change and trend",
    );
    // A selected cell's figures, as the request figures
    await goto(url("view=analysis&period=7d&rows=callerKey&cols=model"));
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("td.heat.aa-cell"))`));
    await evalIn(`document.querySelector("td.heat.aa-cell").click()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-detail .aa-more"))`));
    await evalIn(`document.querySelector(".aa-detail .aa-more").click()`);
    const cellStats = await waitFor(() =>
      evalIn<string>(`document.querySelector(".aa-detail .aa-figs-more")?.innerText.replace(/\\s+/g, " ") || ""`),
    );
    assert.match(cellStats, /p95 \d.* TTFT/);
    assert.deepEqual(pageErrors, []);
  });

  test("analysis compares with the baseline the reader picks, the same period last week or days from the calendar, and names it in its sentence and change column", async () => {
    await setViewport(1280, 800, false);
    clearErrors();
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=analysis&period=7d&rows=callerKey&cols=model&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("[data-pick=vs]"))`));
    type Shown = { vs: string | null; from: string | null; to: string | null; button: string; column: string };
    const shown = () =>
      evalIn<Shown>(`(() => {
        const q = new URLSearchParams(location.search);
        const column = document.querySelector(".aa-table > .scroll thead th.aa-delta")?.title.replace(/^Estimated cost /, "") || "";
        return { vs: q.get("vs"), from: q.get("vsFrom"), to: q.get("vsTo"), button: document.querySelector("[data-pick=vs]").textContent.trim(), column };
      })()`);
    const pick = async (name: string) => {
      const item = `[...document.querySelectorAll(".pop .opts li")].find((li) => li.textContent.startsWith(${JSON.stringify(name)}))`;
      await evalIn(`document.querySelector("[data-pick=vs]").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(${item})`));
      await evalIn(`${item}.click()`);
    };
    assert.deepEqual(await shown(), {
      vs: null,
      from: null,
      to: null,
      button: "Previous 7d",
      column: "vs Previous 7d",
    });

    await pick("Same period last week");
    await waitFor(async () => (await shown()).column === "vs Same period last week");
    assert.deepEqual(await shown(), {
      vs: "week",
      from: null,
      to: null,
      button: "Same period last week",
      column: "vs Same period last week",
    });

    // Custom days come from the range calendar, without its hours or times.
    await pick("Custom range");
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".range-menu"))`));
    assert.deepEqual(
      await evalIn<number[]>(
        `[document.querySelectorAll(".range-menu .rm-hours").length, document.querySelectorAll(".range-menu .rm-time").length]`,
      ),
      [0, 0],
    );
    await evalIn(
      `[...document.querySelectorAll(".range-menu .rm-quick button")].find((b) => b.textContent === "Last month").click()`,
    );
    await waitFor(async () => (await shown()).vs === "custom");
    const today = new Date();
    const custom = await shown();
    assert.deepEqual(
      [custom.from, custom.to],
      [
        new Date(today.getFullYear(), today.getMonth() - 1, 1, 12).toLocaleDateString("sv"),
        new Date(today.getFullYear(), today.getMonth(), 0, 12).toLocaleDateString("sv"),
      ],
    );
    assert.match(custom.button, / to /);
    assert.equal(custom.column, `vs ${custom.button}`);
    // The picked days stay marked when the calendar opens again.
    await pick("Custom range");
    await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".range-menu .rm-quick button.on").length === 1`));
    await evalIn(`document.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }))`);

    await pick("Previous period");
    await waitFor(async () => (await shown()).vs === null);
    assert.equal((await shown()).column, "vs Previous 7d");
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("live traffic fetches itself again every few seconds while shown, one fetch at a time and without dimming, and not while the page or magpie's window is hidden", async () => {
    assert.ok(magpieStub);
    await setViewport(1280, 800, false);
    clearErrors();
    const stub = magpieStub;
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const route = (id: number, ago: number) => ({
      id,
      time: new Date(Date.now() - ago).toISOString(),
      done: true,
      status: 200,
      ms: 900,
      callerKey: "k1",
      callerKeyName: "team-alpha",
      model: "claude-opus-5-5",
      provider: "anthropic",
      order: [{ provider: "anthropic", who: "acct-alpha@example.com", used: 40 }],
    });
    stub.routes = [route(9601, 60_000)];
    try {
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=requests&period=7d&mode=live&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
      );
      await waitFor(() => evalIn<boolean>(`document.querySelectorAll("tr.req-row").length === 1`));
      await evalIn(`(() => {
        window.__dimmed = [];
        const check = () => {
          if (document.body.classList.contains("busy")) window.__dimmed.push("busy");
          if (document.querySelector("[aria-busy=true], .skeleton")) window.__dimmed.push("skeleton");
        };
        new MutationObserver(check).observe(document.documentElement, { subtree: true, childList: true, attributes: true });
      })()`);
      // A fetch that outlasts the interval: the next one waits for it to end.
      stub.traceDelayMs = 6000;
      stub.traceMostAtOnce = 0;
      stub.routes = [route(9602, 1000), ...stub.routes];
      await waitFor(() => evalIn<boolean>(`document.querySelectorAll("tr.req-row").length === 2`), 14000);
      assert.equal(stub.traceMostAtOnce, 1);
      assert.deepEqual(await evalIn<string[]>("window.__dimmed"), []);
      stub.traceDelayMs = 0;

      await evalIn(
        `Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" }); document.dispatchEvent(new Event("visibilitychange"))`,
      );
      const hidden = stub.traceCalls;
      await sleep(5600);
      assert.equal(stub.traceCalls, hidden, "fetched while the page was hidden");

      await evalIn(`window.postMessage({ magpie: 1, event: "visibility", data: { visible: false } }, "*")`);
      await sleep(100);
      await evalIn(`delete document.visibilityState; document.dispatchEvent(new Event("visibilitychange"))`);
      const away = stub.traceCalls;
      await sleep(5600);
      assert.equal(stub.traceCalls, away, "fetched while magpie's window hid the page");

      await evalIn(`window.postMessage({ magpie: 1, event: "visibility", data: { visible: true } }, "*")`);
      await waitFor(async () => stub.traceCalls > away, 7000);
      assert.deepEqual(await evalIn<string[]>("window.__dimmed"), []);
      assert.deepEqual(pageErrors, []);
    } finally {
      stub.routes = [];
      stub.traceDelayMs = 0;
    }
  });

  test("a shown view loads again in place when the records it reads change or the startup read moves on, asking every 15 s, and a view switch sends back the filter lists' version so they are left out", async () => {
    assert.ok(ledger);
    const l = ledger;
    await setViewport(1280, 800, false);
    clearErrors();
    const progress = l.progress;
    const t = Date.now() - 60_000;
    const calls = `([...document.querySelectorAll(".kpi-value")][1]?.textContent || "")`;
    const notice = `[...document.querySelectorAll(".notice")].map((x) => x.textContent).join("|")`;
    try {
      l.progress = { done: 3, total: 10 };
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(${calls})`));
      assert.match(await evalIn<string>(notice), /Reading request records from magpie: 3 of 10 days/);
      const before = await evalIn<string>(calls);
      await evalIn(`(() => {
        window.__asks = [];
        window.__alive = 1;
        window.__dimmed = 0;
        const fetch = window.fetch;
        window.fetch = (url, init) =>
          fetch(url, init).then((res) => {
            const q = new URL(String(url), location.href).searchParams;
            res.clone().json().then(
              (body) => window.__asks.push({ format: q.get("format"), ls: q.get("ls"), lists: "lists" in body, changed: body.changed }),
              () => {},
            );
            return res;
          });
        new MutationObserver(() => {
          if (document.querySelector("[aria-busy=true], .skeleton")) window.__dimmed++;
        }).observe(document.body, { subtree: true, childList: true, attributes: true });
      })()`);
      l.progress = { done: 10, total: 10 };
      l.merge([{ ...makeMockRows()[0], t: new Date(t).toISOString(), route_id: 9700 }]);
      await waitFor(
        () => evalIn<boolean>(`${calls} !== ${JSON.stringify(before)} && !/Reading request/.test(${notice})`),
        20_000,
      );
      await waitFor(() => evalIn<boolean>(`window.__asks.length === 2`));
      const asks = await evalIn<{ format: string; changed?: boolean }[]>(`window.__asks`);
      assert.deepEqual(
        asks.map((a) => [a.format, a.changed ?? null]),
        [
          ["version", true],
          ["json", null],
        ],
      );
      assert.equal(await evalIn<number>(`window.__alive`), 1, "the page was loaded again");
      assert.equal(await evalIn<number>(`window.__dimmed`), 0, "the view dimmed or showed a skeleton");

      // The answer leaves the lists out only when the page sent back their current version.
      await evalIn(`window.__asks = []; document.getElementById("tab-analysis").click()`);
      await waitFor(() => evalIn<boolean>(`window.__asks.some((a) => a.format === "json")`));
      const switched = await evalIn<{ ls: string | null; lists: boolean }>(
        `window.__asks.find((a) => a.format === "json")`,
      );
      assert.ok(switched.ls, "no lists version sent");
      assert.equal(switched.lists, false);
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      l.progress = progress;
      const tb = l.rows;
      l.drop(t, t + 1, (i) => tb.routeId[i] === 9700);
    }
  });

  test("an account's cooldown counts down each second without drawing the accounts view again, and goes when it ends", async () => {
    assert.ok(cdp && magpieStub);
    await setViewport(1280, 800, false);
    clearErrors();
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const { identifier } = (await cdp.send(
      "Page.addScriptToEvaluateOnNewDocument",
      { source: RENDER_COUNTER },
      pageSession,
    )) as { identifier: string };
    magpieStub.lifted = { "anthropic@acct-alpha@example.com": new Date(Date.now() + 9000).toISOString() };
    const badge = `([...document.querySelectorAll(".view-stage .badge")].map((b) => b.textContent).find((x) => x.startsWith("Cooling down ·")) || "")`;
    try {
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=accounts&period=7d&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
      );
      const first = await waitFor(() => evalIn<string>(badge));
      assert.match(first, /^Cooling down · 0:0\d$/);
      const from = await evalIn<number>("window.__renders.length");
      await sleep(2300);
      assert.notEqual(await evalIn<string>(badge), first);
      // Each tick draws the badge alone: a few components, not the hundreds of the view.
      const renders = await evalIn<number[]>(`window.__renders.slice(${from})`);
      assert.ok(renders.length >= 2 && Math.max(...renders) <= 4, JSON.stringify(renders));
      // The badge goes once the cooldown ends, in place.
      await waitFor(() => evalIn<boolean>(`${badge} === ""`), 10000);
      assert.ok(await evalIn<boolean>(`Boolean(document.querySelector(".view-stage .acct-row[data-row^='a:']"))`));
      assert.deepEqual(pageErrors, []);
    } finally {
      magpieStub.lifted = {};
      await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier }, pageSession);
    }
  });

  test("beside magpie's sidebar (820-900px) live traffic keeps its table in its card with the duration in view, and an account cooling down is a chip with its address as written", async () => {
    assert.ok(magpieStub);
    clearErrors();
    const now = Date.now();
    const account = "Someone.With.A.Long.Account.Name@Example-Company.com";
    magpieStub.routes = Array.from({ length: 3 }, (_, i) => ({
      id: 9700 + i,
      time: new Date(now - (3 - i) * 40_000).toISOString(),
      done: true,
      status: 200,
      ms: 300_000,
      callerKey: "k-long-live",
      callerKeyName: "ci-runner-nightly-builds-production-eu-west-1-canary-shadow-traffic",
      agent: "claude-code/2.1.0 (headless; nightly refactor batch for the shared platform monorepo)",
      model: "claude-sonnet-5-5-20261101-extended-context-preview",
      provider: "anthropic",
      folder: "/Users/someone/projects/a-very-long-monorepo-name/packages/a-deeply-nested-package",
      order: [{ provider: "anthropic", who: account, used: 42 }],
    }));
    magpieStub.lifted = { [`anthropic@${account}`]: new Date(now + 3600_000).toISOString() };
    try {
      for (const width of [820, 860, 900]) {
        await setViewport(width, 800, false);
        await goto(
          `http://127.0.0.1:${pluginPort}/?view=requests&period=7d&mode=live&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
        );
        await waitFor(() => evalIn<boolean>(`document.querySelectorAll("tr.req-row").length === 3`));
        const fit = await evalIn<{ over: number; duration: number }>(`(() => {
          const box = document.querySelector("tr.req-row").closest(".scroll");
          const last = [...box.querySelectorAll("thead th")].pop();
          return { over: box.scrollWidth - box.clientWidth, duration: Math.round(last.getBoundingClientRect().right - box.getBoundingClientRect().right) };
        })()`);
        assert.ok(fit.over <= 1 && fit.duration <= 1, `${width}: ${JSON.stringify(fit)}`);
        const chip = await evalIn<{
          transform: string;
          name: string;
          title: string;
          height: number;
          past: number;
        }>(`(() => {
          const c = document.querySelector(".cooldowns .acct-chip");
          const card = c.closest(".subscription-card").getBoundingClientRect();
          return { transform: getComputedStyle(c).textTransform, name: c.querySelector(".v").textContent, title: c.title, height: c.getBoundingClientRect().height, past: Math.round(c.getBoundingClientRect().right - card.right) };
        })()`);
        assert.deepEqual([chip.transform, chip.name], ["none", `anthropic@${account}`], `${width}`);
        assert.ok(chip.title.startsWith(`anthropic@${account} · `), chip.title);
        assert.ok(chip.height <= 22 && chip.past <= 0, `${width}: ${JSON.stringify(chip)}`);
      }
      assert.deepEqual(pageErrors, []);
    } finally {
      magpieStub.routes = [];
      magpieStub.lifted = {};
    }
  });

  test("placeholders read at 4.5:1 in both themes, the view bar's pop-up buttons say they open a dialog and whether it is open, and the view switch is a named tab list", async () => {
    await setViewport(1280, 800, false);
    clearErrors();
    const pageUrl = (q: string, theme: string) =>
      `http://127.0.0.1:${pluginPort}/?${q}&lang=en&theme=${theme}&tk=${encodeURIComponent(theme === "dark" ? DARK_TK : LIGHT_TK)}`;
    const placeholders = `(() => { ${COLOR_FNS}
      return [...document.querySelectorAll("input[placeholder], textarea[placeholder]")].filter((el) => el.getClientRects().length).map((el) => {
        const g = ground(el);
        return [el.id || el.className || el.tagName, ratio(over(parse(getComputedStyle(el, "::placeholder").color), g), g)];
      });
    })()`;
    for (const theme of ["light", "dark"]) {
      const seen: [string, number][] = [];
      for (const q of ["view=usage&period=7d", "view=requests&period=7d&mode=records", "view=ai"]) {
        await goto(pageUrl(q, theme));
        await waitFor(() =>
          evalIn<boolean>(`Boolean(document.querySelector("#key-search, #req-search, .ai-textarea"))`),
        );
        seen.push(...(await evalIn<[string, number][]>(placeholders)));
      }
      await goto(pageUrl("view=usage&period=7d", theme));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector('.view-bar [data-filter="model"]'))`));
      await evalIn(`document.querySelector('.view-bar [data-filter="model"]').click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".filter-pop input"))`));
      seen.push(...(await evalIn<[string, number][]>(placeholders)));
      assert.ok(seen.length >= 5, JSON.stringify(seen));
      for (const [what, r] of seen) assert.ok(r >= 4.5, `${theme} ${what}: ${r.toFixed(2)}`);
    }

    await goto(pageUrl("view=usage&period=7d", "dark"));
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector('.view-bar [data-filter="model"]'))`));
    const popups = `[...document.querySelectorAll(".view-bar [aria-haspopup]")].map((b) => b.textContent.trim() + ":" + b.getAttribute("aria-haspopup") + ":" + b.getAttribute("aria-expanded"))`;
    const closed = await evalIn<string[]>(popups);
    assert.deepEqual(closed.map((x) => x.split(":").slice(0, 2).join(":")).sort(), [
      "Agent:dialog",
      "Custom:dialog",
      "Gateway key:dialog",
      "Model:dialog",
      "More:dialog",
      "Provider:dialog",
    ]);
    assert.ok(
      closed.every((x) => x.endsWith(":false")),
      JSON.stringify(closed),
    );
    const pressEscape = () =>
      evalIn(
        `(document.activeElement || document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`,
      );
    for (const [opener, name] of [
      [`document.querySelector('.view-bar [data-filter="model"]')`, "Model"],
      [
        `[...document.querySelectorAll(".view-bar [aria-haspopup]")].find((b) => b.textContent.trim() === "More")`,
        "More",
      ],
      [
        `[...document.querySelectorAll(".view-bar [aria-haspopup]")].find((b) => b.textContent.trim() === "Custom")`,
        "Custom",
      ],
    ]) {
      await evalIn(`${opener}.click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector('.pop[role="dialog"]'))`));
      assert.deepEqual(
        (await evalIn<string[]>(popups)).filter((x) => x.endsWith(":true")),
        [`${name}:dialog:true`],
      );
      assert.ok(await evalIn<string>(`document.querySelector('.pop[role="dialog"]').getAttribute("aria-label")`));
      await pressEscape();
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".pop")`));
      assert.equal(await evalIn<boolean>(`${opener}.getAttribute("aria-expanded") === "false"`), true, name);
    }
    assert.deepEqual(
      await evalIn<string[]>(
        `[...document.querySelectorAll('[role="tablist"]')].map((n) => n.getAttribute("aria-label"))`,
      ),
      ["Views"],
    );
    assert.deepEqual(pageErrors, []);
  });

  test("the view bar's pop-up buttons are drawn as magpie's session pickers, a filter in use as a set one, light and dark, and Custom is the periods' last option that opens the calendar and names the range it picks under the thumb", async () => {
    clearErrors();
    const pageUrl = (q: string, theme: string) =>
      `http://127.0.0.1:${pluginPort}/?${q}&lang=en&theme=${theme}&tk=${encodeURIComponent(theme === "dark" ? DARK_TK : LIGHT_TK)}`;
    const periods = `[...document.querySelectorAll(".view-bar .segs")].find((g) => [...g.children].some((b) => b.textContent === "7d"))`;
    for (const [theme, width] of [
      ["light", 1280],
      ["dark", 820],
    ] as const) {
      await setViewport(width, 800, false);
      await goto(pageUrl("view=usage&period=7d&model=claude-opus-5-5", theme));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector('.view-bar [data-filter="provider"]'))`));
      const looks = await evalIn<{
        pickers: string[];
        want: string;
        set: string;
        wantSet: string;
        actions: string[];
        bar: number[];
      }>(`(() => {
        const bar = document.querySelector(".view-bar");
        const probe = document.createElement("span");
        probe.style.cssText = "border: 1px solid var(--line); background: var(--card)";
        bar.append(probe);
        let p = getComputedStyle(probe);
        const want = ["26px", "1px", p.borderTopColor, p.backgroundColor].join();
        probe.style.cssText = "border: 1px solid var(--line-2); background: var(--pill); color: var(--fg)";
        p = getComputedStyle(probe);
        const wantSet = [p.borderTopColor, p.backgroundColor, p.color, p.backgroundColor].join();
        probe.remove();
        const on = bar.querySelector(".filter-btn.on");
        const os = getComputedStyle(on);
        const look = (b) => { const s = getComputedStyle(b); return [b.getBoundingClientRect().height + "px", s.borderTopWidth, s.borderTopColor, s.backgroundColor].join(); };
        return {
          pickers: [...bar.querySelectorAll(".filter-btn:not(.on, .is-action)")].map((b) => b.textContent.trim() + ":" + look(b)),
          want,
          set: [os.borderTopColor, os.backgroundColor, os.color, getComputedStyle(on.parentElement.querySelector(".filter-clear-x")).backgroundColor].join(),
          wantSet,
          actions: [...bar.querySelectorAll(".filter-btn.is-action")].map((b) => { const s = getComputedStyle(b); return s.borderTopColor + "/" + s.backgroundColor; }),
          bar: [bar.scrollWidth, bar.clientWidth, Math.max(...[...bar.querySelectorAll("button")].map((b) => b.getBoundingClientRect().right)), bar.getBoundingClientRect().right],
        };
      })()`);
      assert.ok(looks.pickers.length >= 3, JSON.stringify(looks));
      for (const picker of looks.pickers)
        assert.equal(picker.slice(picker.indexOf(":") + 1), looks.want, `${theme}: ${picker}`);
      assert.deepEqual(looks.actions, ["rgba(0, 0, 0, 0)/rgba(0, 0, 0, 0)"], `${theme}: Reset is drawn without a box`);
      assert.equal(looks.set, looks.wantSet, `${theme}: a filter in use is not marked as magpie marks a set picker`);
      assert.ok(
        looks.bar[0] <= looks.bar[1] && looks.bar[2] <= looks.bar[3] + 0.5,
        `${theme} ${width}px: ${looks.bar}`,
      );
    }

    await setViewport(1280, 800, false);
    await goto(pageUrl("view=usage&period=7d", "light"));
    await waitFor(() => evalIn<boolean>(`Boolean(${periods})`));
    const custom = `${periods}.lastElementChild`;
    assert.deepEqual(
      await evalIn<string[]>(
        `[${custom}.textContent, ${custom}.getAttribute("aria-pressed"), ${custom}.getAttribute("aria-haspopup")]`,
      ),
      ["Custom", "false", "dialog"],
    );
    await evalIn(`${custom}.click()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".range-menu .rm-quick"))`));
    assert.equal(await evalIn<string>(`${custom}.getAttribute("aria-expanded")`), "true");
    await evalIn(
      `[...document.querySelectorAll(".range-menu .rm-quick button")].find((b) => b.textContent === "Last month").click()`,
    );
    await waitFor(() => evalIn<boolean>(`new URLSearchParams(location.search).get("period") === "custom"`));
    await waitFor(() => evalIn<boolean>(`${custom}.classList.contains("on")`));
    const picked = await evalIn<string[]>(
      `[${custom}.textContent, ${custom}.getAttribute("aria-pressed"), String(${periods}.querySelectorAll(".on").length)]`,
    );
    assert.notEqual(picked[0], "Custom");
    assert.match(picked[0], /\d/);
    assert.deepEqual(picked.slice(1), ["true", "1"]);
    await waitFor(() =>
      evalIn<boolean>(`(() => {
        const t = ${periods}.querySelector(":scope > .thumb").getBoundingClientRect();
        const b = ${custom}.getBoundingClientRect();
        return Math.abs(t.left - b.left) < 1 && Math.abs(t.width - b.width) < 1;
      })()`),
    );
    assert.deepEqual(pageErrors, []);
  });

  test("colours magpie does not send are mixed from the theme's own, and an empty filter checkbox reaches 3:1 on its popup", async () => {
    await setViewport(1280, 800, false);
    const rgb = (s: string): number[] => {
      const srgb = s.match(/^color\(srgb ([^)]+)\)/);
      if (srgb)
        return srgb[1]
          .split(/[ /]+/)
          .slice(0, 3)
          .map((v) => Number(v) * 255);
      return (s.match(/[\d.]+/g) || []).slice(0, 3).map(Number);
    };
    const hex = (h: string) => [1, 3, 5].map((i) => Number.parseInt(h.slice(i, i + 2), 16));
    const mix = (a: string, p: number, b: string) => hex(a).map((v, i) => v * p + hex(b)[i] * (1 - p));
    const lum = (c: number[]) => {
      const f = (v: number) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
      return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
    };
    const ratio = (a: number[], b: number[]) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
    for (const [theme, tk] of [
      ["dark", DARK_TK],
      ["light", LIGHT_TK],
    ]) {
      const c = JSON.parse(Buffer.from(tk, "base64").toString()) as Record<string, string>;
      await goto(`http://127.0.0.1:${pluginPort}/?view=usage&lang=en&theme=${theme}&tk=${encodeURIComponent(tk)}`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-bar .filter-btn"))`));
      const got = await evalIn<Record<string, string>>(`(() => {
        const probe = document.createElement("div");
        document.body.append(probe);
        const out = {};
        for (const v of ["--pill", "--line-2", "--card-2", "--ctl-fg", "--pop-bg"]) {
          probe.style.backgroundColor = "var(" + v + ")";
          out[v] = getComputedStyle(probe).backgroundColor;
        }
        probe.remove();
        return out;
      })()`);
      const want: Record<string, number[]> = {
        "--pill": mix(c.fg, 0.06, c.card),
        "--line-2": mix(c.line, 0.6, c.card),
        "--card-2": mix(c.bg, 0.5, c.card),
        "--ctl-fg": mix(c.fg, 0.68, c.card),
        "--pop-bg": hex(c.card),
      };
      for (const [v, w] of Object.entries(want)) {
        const g = rgb(got[v]);
        assert.ok(
          g.every((x, i) => Math.abs(x - w[i]) <= 1.5),
          `${theme} ${v}: ${got[v]}, want ${w.map(Math.round)}`,
        );
      }
      assert.ok(ratio(rgb(got["--ctl-fg"]), rgb(got["--pill"])) >= 4.5, `${theme} control text on a pill`);

      await evalIn(
        `[...document.querySelectorAll(".view-bar .filter-btn")].find((b) => b.textContent.includes("Model")).click()`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".filter-pop li:not(.on) .fp-box"))`));
      const box = await evalIn<{ border: string; ground: string }>(`({
        border: getComputedStyle(document.querySelector(".filter-pop li:not(.on) .fp-box")).borderTopColor,
        ground: getComputedStyle(document.querySelector(".filter-pop")).backgroundColor,
      })`);
      assert.ok(ratio(rgb(box.border), rgb(box.ground)) >= 3, `${theme} empty checkbox: ${JSON.stringify(box)}`);
      await evalIn(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
    }
  });

  test("filter bar: a filter picker closed with Escape or Apply gives focus back to its button, and the clear control is a button of its own", async () => {
    await setViewport(1280, 800, false);
    clearErrors();
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
    );
    const btn = `document.querySelector('.view-bar [data-filter="model"]')`;
    const key = (k: string, ctrl = false) =>
      evalIn(
        `document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(k)}, ctrlKey: ${ctrl}, bubbles: true }))`,
      );
    await waitFor(() => evalIn<boolean>(`Boolean(${btn})`));
    await evalIn(`${btn}.click()`);
    await waitFor(() => evalIn<boolean>(`document.activeElement?.closest(".filter-pop") !== null`));
    await key("Escape");
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".filter-pop") && document.activeElement === ${btn}`));

    await evalIn(`${btn}.click()`);
    await waitFor(() => evalIn<boolean>(`document.activeElement?.closest(".filter-pop") !== null`));
    await key("Enter");
    await key("Enter", true);
    await waitFor(() =>
      evalIn<boolean>(`new URLSearchParams(location.search).has("model") && Boolean(${btn}.classList.contains("on"))`),
    );
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(await evalIn<boolean>(`document.activeElement === ${btn}`), true, "focus after Apply");
    const clear = await evalIn<{ tag: string; nested: boolean; tab: number; label: string }>(`(() => {
      const x = document.querySelector(".view-bar .filter-clear-x");
      return { tag: x.tagName, nested: Boolean(x.parentElement.closest("button")), tab: x.tabIndex, label: x.getAttribute("aria-label") };
    })()`);
    assert.deepEqual(clear, { tag: "BUTTON", nested: false, tab: 0, label: "Clear Model filter" });
    await evalIn(`document.querySelector(".view-bar .filter-clear-x").click()`);
    await waitFor(() => evalIn<boolean>(`!new URLSearchParams(location.search).has("model")`));
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("a range or filter being loaded shows as chosen at once and goes back if the load fails, and the stored-range notice is in place before the data, so nothing moves when it lands", async () => {
    assert.ok(cdp);
    const client = cdp;
    await setViewport(1280, 900, false);
    clearErrors();
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const pageUrl = (q: string) =>
      `http://127.0.0.1:${pluginPort}/?view=requests&mode=records&${q}&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`;
    await goto(pageUrl("period=all"));
    const oldest = await waitFor(() =>
      evalIn<string>(
        `document.querySelector(".view-stage .notice")?.textContent.match(/\\d{4}-\\d{2}-\\d{2}/)?.[0] || ""`,
      ),
    );
    // A range from the first stored day has no notice; one starting two days earlier has, and the same rows.
    const since = await evalIn<number>(`Math.floor((Date.now() - new Date("${oldest}T00:00:00").getTime()) / 3600000)`);
    assert.ok(since >= 2, `first stored day ${oldest}`);
    const longer = since + 47;
    await goto(pageUrl(`period=hours&hours=${since - 1}`));
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".req-bar"))`));
    assert.equal(await evalIn<boolean>(`Boolean(document.querySelector(".view-stage .notice"))`), false);

    let fail = false;
    onFetchPaused = (requestId, sid) => {
      setTimeout(() => {
        if (fail) void client.send("Fetch.failRequest", { requestId, errorReason: "Failed" }, sid).catch(() => {});
        else void client.send("Fetch.continueRequest", { requestId }, sid).catch(() => {});
      }, 1500);
    };
    await client.send(
      "Fetch.enable",
      { patterns: [{ urlPattern: "*format=json*", requestStage: "Request" }] },
      pageSession,
    );
    const shown = () =>
      evalIn<string>(
        `[...document.querySelectorAll(".view-bar .segs .opt:not(.range-opt)[aria-pressed=true]")].map((b) => b.textContent).join() + "|" + (document.querySelector(".view-bar .range-opt.on")?.textContent || "")`,
      );
    try {
      await evalIn(
        `window.__shifts = []; new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__shifts.push({ t: e.startTime, v: e.value }); }).observe({ type: "layout-shift" })`,
      );
      await evalIn(`document.querySelector(".view-bar .range-opt").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".range-menu .rm-hours input"))`));
      await evalIn(
        `(() => { const box = document.querySelector(".range-menu .rm-hours input"); box.focus(); box.select(); })()`,
      );
      await client.send("Input.insertText", { text: String(longer) }, pageSession);
      const t0 = await evalIn<number>(`performance.now()`);
      for (const type of ["keyDown", "keyUp"]) {
        await client.send(
          "Input.dispatchKeyEvent",
          { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: type === "keyDown" ? "\r" : undefined },
          pageSession,
        );
      }
      await sleep(400);
      assert.equal(
        await evalIn<boolean>(`Boolean(document.querySelector(".view-stage .notice"))`),
        true,
        "no notice while the range loads",
      );
      assert.match(await shown(), new RegExp(`^\\|.*${longer}`));
      await waitFor(
        () =>
          evalIn<boolean>(
            `new URLSearchParams(location.search).get("hours") === "${longer}" && !document.querySelector(".view-stage.loading")`,
          ),
        8000,
      );
      await sleep(300);
      const late = await evalIn<number>(
        `window.__shifts.filter((s) => s.t > ${t0} + 500).reduce((a, s) => a + s.v, 0)`,
      );
      assert.equal(late, 0, "the page moved when the data arrived");

      fail = true;
      await evalIn(
        `[...document.querySelectorAll(".view-bar .segs .opt")].find((b) => b.textContent === "30d").click()`,
      );
      await sleep(300);
      assert.equal(await shown(), "30d|", "the period asked for is not shown while it loads");
      await waitFor(async () => new RegExp(`^\\|.*${longer}`).test(await shown()), 6000);

      fail = false;
      const model = `document.querySelector('.view-bar [data-filter="model"]')`;
      await evalIn(`${model}.click()`);
      await waitFor(() => evalIn<boolean>(`document.activeElement?.closest(".filter-pop") != null`));
      for (const ctrlKey of [false, true]) {
        await evalIn(
          `document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: ${ctrlKey}, bubbles: true }))`,
        );
      }
      await sleep(300);
      // The URL takes the filter when its view arrives; until then the button already shows it.
      assert.deepEqual(
        await evalIn<[boolean, boolean]>(
          `[${model}.classList.contains("on"), new URLSearchParams(location.search).has("model")]`,
        ),
        [true, false],
        "the filter shows only once its view arrives",
      );
      await waitFor(
        () =>
          evalIn<boolean>(
            `new URLSearchParams(location.search).has("model") && !document.querySelector(".view-stage.loading")`,
          ),
        8000,
      );
    } finally {
      onFetchPaused = (requestId, sid) => {
        void client.send("Fetch.continueRequest", { requestId }, sid).catch(() => {});
      };
      await client.send("Fetch.disable", {}, pageSession);
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(
      consoleErrors.filter((e) => !e.includes("ERR_FAILED")),
      [],
    );
  });

  test("a range that takes a while to load shows magpie's sweeping bar on the header's lower edge as the view dims, and the bar moves nothing; with Reduce Motion the bar pulses instead", async () => {
    assert.ok(cdp);
    const client = cdp;
    await setViewport(1280, 900, false);
    clearErrors();
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .subscription-card"))`));
    onFetchPaused = (requestId, sid) => {
      setTimeout(() => void client.send("Fetch.continueRequest", { requestId }, sid).catch(() => {}), 1500);
    };
    await client.send(
      "Fetch.enable",
      { patterns: [{ urlPattern: "*format=json*", requestStage: "Request" }] },
      pageSession,
    );
    const bar = `(() => {
      const s = getComputedStyle(document.querySelector(".page-head"), "::after");
      return {
        dim: Boolean(document.querySelector(".view-stage.loading")),
        bar: s.content !== "none" && s.animationName.includes("busy-sweep"),
        at: [s.position, s.bottom, s.height].join(" "),
      };
    })()`;
    try {
      await evalIn(
        `window.__shifts = []; new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__shifts.push(e.value); }).observe({ type: "layout-shift" })`,
      );
      const before = await evalIn<{ dim: boolean; bar: boolean }>(`(() => {
        [...document.querySelectorAll(".view-bar .segs .opt")].find((b) => b.textContent === "30d").click();
        return ${bar};
      })()`);
      assert.deepEqual([before.dim, before.bar], [false, false], "a cue before the load has had time to finish");
      await sleep(300);
      assert.deepEqual(await evalIn(bar), { dim: true, bar: true, at: "absolute -1px 2px" });
      const shifted = await evalIn<number>(`window.__shifts.reduce((a, v) => a + v, 0)`);
      assert.equal(shifted, 0, "the page moved as the bar showed");
      await waitFor(
        () =>
          evalIn<boolean>(
            `new URLSearchParams(location.search).get("period") === "30d" && !document.querySelector(".view-stage.loading")`,
          ),
        8000,
      );
      assert.equal((await evalIn<{ bar: boolean }>(bar)).bar, false, "the bar stays after the view arrived");

      await setMotion("reduce");
      await evalIn(
        `[...document.querySelectorAll(".view-bar .segs .opt")].find((b) => b.textContent === "24h").click()`,
      );
      await sleep(300);
      assert.deepEqual(
        await evalIn(`(() => {
          const s = getComputedStyle(document.querySelector(".page-head"), "::after");
          return {
            dim: Boolean(document.querySelector(".view-stage.loading")),
            pulse: s.content !== "none" && s.animationName === "busy-pulse",
            at: [s.position, s.bottom, s.height].join(" "),
          };
        })()`),
        { dim: true, pulse: true, at: "absolute -1px 2px" },
        "with Reduce Motion the bar shows, pulsing in place of the sweep",
      );
      await waitFor(
        () =>
          evalIn<boolean>(
            `new URLSearchParams(location.search).get("period") === "24h" && !document.querySelector(".view-stage.loading")`,
          ),
        8000,
      );
    } finally {
      await setMotion("no-preference");
      onFetchPaused = (requestId, sid) => {
        void client.send("Fetch.continueRequest", { requestId }, sid).catch(() => {});
      };
      await client.send("Fetch.disable", {}, pageSession);
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("an open filter picker keeps Tab and Shift+Tab among its own controls", async () => {
    assert.ok(cdp);
    const client = cdp;
    await setViewport(1280, 800, false);
    clearErrors();
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
    );
    const btn = `document.querySelector('.view-bar [data-filter="model"]')`;
    await waitFor(() => evalIn<boolean>(`Boolean(${btn})`));
    await evalIn(`${btn}.click()`);
    await waitFor(() => evalIn<boolean>(`document.activeElement?.closest(".filter-pop") != null`));
    const tab = async (shift = false) => {
      for (const type of ["rawKeyDown", "keyUp"]) {
        await client.send(
          "Input.dispatchKeyEvent",
          { type, key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, modifiers: shift ? 8 : 0 },
          pageSession,
        );
      }
      return evalIn<string>(
        `(() => { const a = document.activeElement; return a.closest(".filter-pop") ? a.getAttribute("aria-label") || a.textContent : "outside: " + a.tagName; })()`,
      );
    };
    const forward: string[] = [];
    for (let i = 0; i < 5; i++) forward.push(await tab());
    assert.deepEqual(forward, ["Only selected", "All except selected", "Apply", "Search Model", "Only selected"]);
    assert.deepEqual([await tab(true), await tab(true)], ["Search Model", "Apply"]);
    assert.equal(await evalIn<boolean>(`Boolean(document.querySelector(".filter-pop"))`), true);
    await evalIn(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("text fields have borders of 3:1 or more against what is around them, focused or not, the calendar's weekday letters and time dash read at 4.5:1, and the custom range is drawn as the other periods, light and dark", async () => {
    await setViewport(1280, 800, false);
    clearErrors();
    const pageUrl = (q: string, theme: string) =>
      `http://127.0.0.1:${pluginPort}/?${q}&lang=en&theme=${theme}&tk=${encodeURIComponent(theme === "light" ? LIGHT_TK : DARK_TK)}`;
    const pressEscape = () =>
      evalIn(
        `(document.activeElement || document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`,
      );
    // A border composited over its field's fill, against the colour around the field, once its transition is over.
    const border = (sel: string) =>
      evalIn<number>(`(async () => {
        ${COLOR_FNS}
        await new Promise((r) => setTimeout(r, 250));
        const el = document.querySelector(${JSON.stringify(sel)});
        return ratio(over(parse(getComputedStyle(el).borderTopColor), ground(el)), ground(el.parentElement));
      })()`);
    const blur = () => evalIn(`document.activeElement?.blur()`);
    for (const theme of ["light", "dark"]) {
      const fields: [string, number][] = [];
      await goto(pageUrl("view=usage&period=7d", theme));
      await waitFor(() =>
        evalIn<boolean>(
          `Boolean(document.querySelector(".view-stage .subscription-card") && !document.querySelector("[aria-busy=true]"))`,
        ),
      );
      fields.push(["search box", await border(".view-stage .search-box")]);
      const look = (sel: string) =>
        evalIn<string>(
          `(() => { const s = getComputedStyle(document.querySelector(${JSON.stringify(sel)})); return [s.borderTopColor, s.backgroundColor, s.color].join(); })()`,
        );
      assert.equal(
        await look(".view-bar .range-opt"),
        await look(".view-bar .segs .opt:not(.on, .range-opt)"),
        `${theme}: the custom range is drawn apart from the other periods`,
      );

      await evalIn(`document.querySelector('.view-bar [data-filter="model"]').click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".filter-pop .search input"))`));
      await evalIn(`document.querySelector(".filter-pop .search input").focus()`);
      fields.push(["picker search, focused", await border(".filter-pop .search")]);
      await evalIn(`document.querySelector(".filter-pop .fp-apply").focus()`);
      fields.push(["picker search", await border(".filter-pop .search")]);
      await pressEscape();
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".filter-pop")`));

      await evalIn(`document.querySelector(".view-bar .range-opt").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".range-menu .rm-wd"))`));
      await blur();
      fields.push(["calendar time", await border(".range-menu .rm-times:not(.rm-hours) .rm-time")]);
      const small = await evalIn<[string, number][]>(`(() => {
        ${COLOR_FNS}
        return [...document.querySelectorAll(".range-menu .rm-wd, .range-menu .rm-dash")].map((el) => {
          const bg = ground(el);
          return [el.className + " '" + el.textContent + "'", ratio(over(parse(getComputedStyle(el).color), bg), bg)];
        });
      })()`);
      assert.ok(small.length >= 9, JSON.stringify(small));
      for (const [what, r] of small) assert.ok(r >= 4.5, `${theme} ${what}: ${r.toFixed(2)}`);
      await pressEscape();
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".range-menu")`));

      await evalIn(`document.querySelector("[data-open-settings]").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".cfg-modal .cfg-input"))`));
      await blur();
      fields.push(["settings field", await border(".cfg-modal .cfg-input")]);
      await evalIn(`document.querySelector(".cfg-close").click()`);
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".cfg-modal")`));

      await goto(pageUrl("view=ai", theme));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-stage .ai-box"))`));
      await blur();
      fields.push(["AI composer", await border(".ai-stage .ai-box")]);
      for (const [what, r] of fields) assert.ok(r >= 3, `${theme} ${what}: ${r.toFixed(2)}`);
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("quota meters fill with the theme's accent as magpie's do, whatever their pace, and amber once full", async () => {
    assert.ok(magpieStub);
    await setViewport(1280, 800, false);
    clearErrors();
    const pageUrl = (q: string, theme = "dark") =>
      `http://127.0.0.1:${pluginPort}/?${q}&lang=en&theme=${theme}&tk=${encodeURIComponent(theme === "light" ? LIGHT_TK : DARK_TK)}`;
    magpieStub.hasAdmin = true;
    try {
      await goto(pageUrl("view=accounts&period=7d"));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .quota-track > i"))`));
      const meters = await evalIn<{ accent: string; amber: string; fills: string[] }>(`(() => {
        const probe = document.createElement("i");
        document.body.append(probe);
        probe.style.color = "var(--accent)";
        const accent = getComputedStyle(probe).color;
        probe.style.color = "var(--amber)";
        const amber = getComputedStyle(probe).color;
        probe.remove();
        const fills = [...document.querySelectorAll(".view-stage .quota-track > i")]
          .filter((i) => !i.style.background)
          .map((i) => (i.parentElement.classList.contains("full") ? "full " : "") + getComputedStyle(i).backgroundColor);
        return { accent, amber, fills };
      })()`);
      assert.ok(meters.fills.length >= 2, JSON.stringify(meters));
      for (const f of meters.fills) {
        assert.equal(f, f.startsWith("full ") ? `full ${meters.amber}` : meters.accent, JSON.stringify(meters));
      }
    } finally {
      magpieStub.hasAdmin = false;
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("as in magpie: requests sort with its switch, popups are see-through over a blur, empty states lead with a bold line, and small icons come in its sizes and strokes", async () => {
    await setViewport(1280, 800, false);
    clearErrors();
    const pageUrl = (q: string, theme = "dark") =>
      `http://127.0.0.1:${pluginPort}/?${q}&lang=en&theme=${theme}&tk=${encodeURIComponent(theme === "light" ? LIGHT_TK : DARK_TK)}`;
    const ready = () =>
      waitFor(() =>
        evalIn<boolean>(
          `Boolean(document.querySelector(".view-stage .subscription-card") && !document.querySelector("[aria-busy=true]"))`,
        ),
      );
    await goto(pageUrl("view=requests&period=7d&mode=records"));
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".req-bar"))`));
    assert.deepEqual(
      await evalIn<string[]>(
        `[...document.querySelectorAll(".req-bar [role=group]")].map((g) => g.className + ":" + (g.getAttribute("aria-label") || ""))`,
      ),
      ["segs:", "segs sortby:Sort by"],
    );
    await evalIn(`document.querySelector('.view-bar [data-filter="model"]').click()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".filter-pop"))`));
    const pop = await evalIn<{ alpha: number; blur: string }>(
      `(() => { ${COLOR_FNS} const s = getComputedStyle(document.querySelector(".filter-pop")); return { alpha: parse(s.backgroundColor)[3], blur: s.backdropFilter }; })()`,
    );
    assert.deepEqual(pop, { alpha: 0.95, blur: "blur(24px)" });
    await evalIn(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);

    const day = new Date(Date.now() - 30 * 86400_000).toLocaleDateString("sv");
    await goto(pageUrl(`view=analysis&period=custom&from=${day}&to=${day}`));
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .empty-state"))`));
    const empties = await evalIn<string[]>(
      `[...document.querySelectorAll(".view-stage .empty-state")].map((e) => { const b = e.firstElementChild; return b ? b.tagName + " " + getComputedStyle(b).display : "none"; })`,
    );
    assert.ok(empties.length >= 1 && empties.every((x) => x === "B block"), empties.join());

    const sizes = new Set<number>();
    const strokes = new Set<number>();
    for (const q of [
      "view=usage&period=7d",
      "view=analysis&period=7d",
      "view=requests&period=7d&mode=sessions",
      "view=anomalies&period=7d",
      "view=accounts&period=7d",
    ]) {
      await goto(pageUrl(q));
      await ready();
      const shown = await evalIn<{ sizes: number[]; strokes: number[] }>(`(() => {
        const icons = [...document.querySelectorAll("svg[width]")].filter((s) => Number(s.getAttribute("width")) <= 20 && s.getClientRects().length);
        return {
          sizes: icons.map((s) => Math.round(s.getBoundingClientRect().width)),
          strokes: icons.flatMap((s) => [s, ...s.querySelectorAll("[stroke-width]")]).map((e) => Number(e.getAttribute("stroke-width"))).filter(Boolean),
        };
      })()`);
      for (const w of shown.sizes) sizes.add(w);
      for (const w of shown.strokes) strokes.add(w);
    }
    assert.deepEqual(
      [...sizes].filter((w) => ![10, 12, 14, 16].includes(w)),
      [],
      `icon sizes ${[...sizes].sort((a, b) => a - b)}`,
    );
    // magpie's icons are drawn at 1.6 or lighter
    assert.deepEqual(
      [...strokes].filter((w) => w > 1.6),
      [],
      `icon strokes ${[...strokes].sort((a, b) => a - b)}`,
    );

    // A sort header's arrow is as heavy on screen as the chevrons beside it in the view bar
    await goto(pageUrl("view=usage&period=7d"));
    await ready();
    const onScreen = (sel: string) =>
      evalIn<number>(`(() => {
        const svg = document.querySelector(${JSON.stringify(sel)});
        const w = Number(svg.querySelector("[stroke-width]")?.getAttribute("stroke-width") || svg.getAttribute("stroke-width"));
        return Math.round((w * svg.getBoundingClientRect().width * 100) / svg.viewBox.baseVal.width) / 100;
      })()`);
    assert.equal(await onScreen("th[aria-sort] .th-sort svg"), await onScreen(".view-bar .filter-btn svg"));
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("mobile 390×844: no horizontal overflow in the 6 views, and the bottom-sheet AI opens", async () => {
    await setViewport(390, 844, true);
    clearErrors();
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=usage&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}&bc=${encodeURIComponent(BC)}`,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ptabs button.on"))`));

    for (const label of [
      "Usage",
      "Analysis",
      "Requests & sessions",
      "Accounts & limits",
      "Failures & retries",
      "AI assistant",
    ]) {
      // A phone's tabs may show short names; each keeps its full name as its label.
      await evalIn(`(() => {
        const btn = [...document.querySelectorAll(".ptabs button")].find((b) => b.getAttribute("aria-label") === ${JSON.stringify(label)});
        btn?.click();
      })()`);
      await waitFor(() =>
        evalIn<boolean>(
          `document.querySelector(".ptabs button.on")?.getAttribute("aria-label") === ${JSON.stringify(label)}`,
        ),
      );
      const overflow = await evalIn<number>(`document.documentElement.scrollWidth - window.innerWidth`);
      assert.ok(overflow <= 1, `mobile horizontal overflow on "${label}": ${overflow}px`);
    }

    await evalIn(`(() => {
      const btn = [...document.querySelectorAll(".ptabs button")].find((b) => b.textContent.includes("Usage"));
      btn?.click();
    })()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".coai-fab"))`));
    await evalIn(`document.querySelector(".coai-fab")?.click()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".coai-win.narrow"))`));
    // the window spans the screen inside its margins and stays on it
    const win = await evalIn<{ left: number; right: number; top: number; bottom: number }>(
      `(() => { const r = document.querySelector(".coai-win").getBoundingClientRect(); const root = document.documentElement; return { left: r.left, right: root.clientWidth - r.right, top: r.top, bottom: root.clientHeight - r.bottom }; })()`,
    );
    assert.deepEqual([win.left, win.right], [10, 10]);
    assert.ok(win.top >= 0 && win.bottom >= 0, JSON.stringify(win));
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("on a phone every pop-up opens whole on the screen, a section's switch shows each option whole beside a one-line title, and an account panel's buttons are big enough for a finger", async () => {
    assert.ok(cdp);
    clearErrors();
    await setViewport(390, 844, true);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, pageSession);
    // What of an open pop-up lies off the screen, in px on each side
    const offScreen = `[...document.querySelectorAll(".pop")].map((p) => {
      const r = p.getBoundingClientRect();
      const W = document.documentElement.clientWidth;
      return p.className.split(" ").pop() + " " + Math.round(Math.max(0, -r.left)) + "/" + Math.round(Math.max(0, r.right - W));
    })`;
    const open = async (label: string, sel: string) => {
      await evalIn(
        `[...document.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === ${JSON.stringify(label)} || (b.getAttribute("aria-haspopup") && b.textContent.trim() === ${JSON.stringify(label)})).click()`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(${JSON.stringify(sel)}))`));
      const off = await evalIn<string[]>(offScreen);
      await evalIn(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
      await evalIn(
        `document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`,
      );
      return off;
    };
    try {
      await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=light`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".kpi-card"))`));
      for (const [label, sel] of [
        ["Custom", ".range-menu"],
        ["Model", ".pop"],
      ]) {
        const off = await open(label, sel);
        assert.ok(off.length > 0, label);
        assert.deepEqual(
          off.filter((x) => !x.endsWith(" 0/0")),
          [],
          `${label} opens off the screen`,
        );
      }

      await goto(
        `http://127.0.0.1:${pluginPort}/?view=accounts&period=7d&lang=en&theme=light&row=${encodeURIComponent("a:anthropic/acct-alpha@example.com")}`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".acct-panel .acct-links .text"))`));
      const head = await evalIn<{ hidden: string[]; titles: number[]; buttons: number[] }>(`(() => {
        const lines = (e) => { const r = document.createRange(); r.selectNodeContents(e); return new Set([...r.getClientRects()].map((x) => Math.round(x.top))).size; };
        return {
          hidden: [...document.querySelectorAll(".section > .segs")].filter((s) => s.scrollWidth > s.clientWidth + 1).map((s) => s.textContent),
          titles: [...document.querySelectorAll(".section > .label")].map(lines),
          buttons: [...new Set([...document.querySelectorAll(".acct-links .text")].map((b) => Math.round(b.getBoundingClientRect().height)))],
        };
      })()`);
      assert.deepEqual(head.hidden, [], "a section's switch hides an option");
      assert.ok(head.titles.length > 0 && head.titles.every((n) => n === 1), `title lines ${head.titles}`);
      assert.ok(head.buttons.length > 0 && head.buttons.every((h) => h >= 44), `panel buttons ${head.buttons}px tall`);
      assert.deepEqual(pageErrors, []);
    } finally {
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false }, pageSession);
    }
  });

  test("remote sandboxed iframe (Origin: null + SameSite=None): tab switches, an AI send and the settings modal run without reload or errors", async () => {
    await setViewport(1280, 800, false);
    blockCrossOriginFetch = false;
    clearErrors();
    await goto(`http://127.0.0.1:${proxyPort}/host`);

    const getIframeSession = async (): Promise<string | null> => {
      for (const sid of childSessions.keys()) {
        try {
          const ok = await evalIn<boolean>(`Boolean(document.querySelector(".ptabs button.on"))`, sid);
          if (ok) return sid;
        } catch {
          /* ignore */
        }
      }
      return null;
    };

    const frameSid = await waitFor(getIframeSession, 8000);
    const env = await evalIn<{ origin: string; bg: string }>(
      `({ origin: window.origin, bg: getComputedStyle(document.documentElement).backgroundColor })`,
      frameSid,
    );
    assert.equal(env.origin, "null");
    assert.equal(env.bg, "rgb(22, 22, 25)");

    await evalIn(`window.__SANDBOX_ALIVE = 1`, frameSid);

    for (const label of ["Analysis", "Accounts & limits", "AI assistant", "Usage"]) {
      await evalIn(
        `(() => {
          const btn = [...document.querySelectorAll(".ptabs button")].find((b) => b.textContent.includes(${JSON.stringify(label)}));
          btn?.click();
        })()`,
        frameSid,
      );
      await waitFor(
        () =>
          evalIn<boolean>(
            `Boolean(document.querySelector(".ptabs button.on")?.textContent?.includes(${JSON.stringify(label)}))`,
            frameSid,
          ),
        6000,
      );
      assert.equal(await evalIn<boolean>(`window.__SANDBOX_ALIVE === 1`, frameSid), true);
    }

    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".coai-fab"))`, frameSid));
    await evalIn(`document.querySelector(".coai-fab")?.click()`, frameSid);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".coai-suggest"))`, frameSid));
    await evalIn(`document.querySelector(".coai-suggest")?.click()`, frameSid);
    await waitFor(
      () =>
        evalIn<boolean>(
          `Boolean(document.querySelector(".coai-body")?.textContent?.includes("test passed"))`,
          frameSid,
        ),
      8000,
    );
    assert.equal(await evalIn<boolean>(`window.__SANDBOX_ALIVE === 1`, frameSid), true);

    // Delete the thread in sandboxed iframe and verify zero-reload clean deletion
    await evalIn(
      `(() => {
        const btn = [...document.querySelectorAll(".coai-head button")].find((b) => b.textContent.includes("History"));
        btn?.click();
      })()`,
      frameSid,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".pop .pop-del"))`, frameSid));
    await evalIn(`document.querySelector(".pop .pop-del")?.click()`, frameSid);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".coai-empty"))`, frameSid));
    assert.equal(await evalIn<boolean>(`window.__SANDBOX_ALIVE === 1`, frameSid), true);

    // Open & load Settings modal inside sandboxed iframe with credentials: include
    await evalIn(`document.querySelector("[data-open-settings]")?.click()`, frameSid);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".cfg-modal"))`, frameSid));
    await waitFor(() =>
      evalIn<boolean>(`!document.querySelector(".cfg-modal")?.textContent?.includes("Loading")`, frameSid),
    );
    await evalIn(`document.querySelector(".cfg-close")?.click()`, frameSid);
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".cfg-modal")`, frameSid));

    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  /** The proxied frame's session whose page passes `check` (a JS expression). */
  const frameWhere = async (check: string): Promise<string | null> => {
    for (const sid of childSessions.keys()) {
      try {
        if (await evalIn<boolean>(`document.readyState === "complete" && Boolean(${check})`, sid)) return sid;
      } catch {
        /* a detached or navigating frame */
      }
    }
    return null;
  };
  const clickTab = (label: string, sid: string) =>
    evalIn(
      `[...document.querySelectorAll(".ptabs button")].find((b) => b.textContent.includes(${JSON.stringify(label)})).click()`,
      sid,
    );
  const tabOn = (label: string) =>
    `document.querySelector(".ptabs button.on")?.textContent?.includes(${JSON.stringify(label)})`;

  test("inside magpie's sandboxed frames, by fetch and by page loads, Back, Forward and a reload come back to each step's scroll position", async () => {
    assert.ok(ledger);
    clearErrors();
    await setViewport(1280, 560, false);
    const now = Date.now();
    ledger.merge(manyKeys(47000, now));
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const usage = `${tabOn("Usage")} && Boolean(document.querySelector(".view-stage .kpi-card"))`;
    const analysis = `${tabOn("Analysis")} && Boolean(document.querySelector(".view-stage .aa-table tbody tr"))`;
    /** The frame's page once it shows `check`, and where it has come to rest, given up to 3 s to reach `y`. */
    const landing = async (check: string, y: number): Promise<{ sid: string; at: number }> => {
      const sid = await waitFor(() => frameWhere(check), 8000);
      let at = -1;
      await waitFor(async () => Math.abs((at = await evalIn<number>("Math.round(scrollY)", sid)) - y) <= 1, 3000).catch(
        () => {},
      );
      return { sid, at };
    };
    const landed: Record<string, number[]> = {};
    const expected: Record<string, number[]> = {};
    try {
      for (const [page, navigation] of [
        ["/host", false],
        ["/host", true],
        ["/desktop", false],
      ] as const) {
        const label = `${page} by ${navigation ? "page loads" : "fetch"}`;
        blockCrossOriginFetch = navigation;
        await goto(`http://127.0.0.1:${proxyPort}${page}?view=usage&period=7d`);
        let sid = await waitFor(() => frameWhere(usage), 8000);
        assert.equal(await evalIn<string>("window.origin", sid), "null", `${label}: an opaque origin`);
        const usageAt = await evalIn<number>("window.__FIRST = 1; scrollTo(0, 300); Math.round(scrollY)", sid);
        assert.equal(usageAt, 300, `${label}: Usage scrolls`);
        await sleep(400);
        await clickTab("Analysis", sid);
        sid = await waitFor(() => frameWhere(analysis), 8000);
        assert.equal(
          await evalIn<boolean>("window.__FIRST === 1", sid),
          !navigation,
          `${label}: the step is ${navigation ? "a page load" : "fetched"}`,
        );
        await sleep(300);
        // Somewhere short of its end, the position the browser would land at by itself.
        const analysisAt = await evalIn<number>(
          "scrollTo(0, Math.min(193, document.documentElement.scrollHeight - innerHeight - 40)); Math.round(scrollY)",
          sid,
        );
        assert.ok(analysisAt > 60, `${label}: the analysis scrolls to ${analysisAt}`);
        await sleep(400);
        await evalIn(`document.querySelectorAll(".head-steps button")[0].click()`, sid);
        const back = await landing(usage, 300);
        await evalIn(`document.querySelectorAll(".head-steps button")[1].click()`, back.sid);
        const forward = await landing(analysis, analysisAt);
        await evalIn("window.__BEFORE_RELOAD = 1; location.reload()", forward.sid);
        const reload = await landing(`${analysis} && window.__BEFORE_RELOAD === undefined`, analysisAt);
        landed[label] = [back.at, forward.at, reload.at];
        expected[label] = [300, analysisAt, analysisAt];
      }
      assert.deepEqual(landed, expected, "Back, Forward and a reload");
      assert.deepEqual(pageErrors, []);
    } finally {
      blockCrossOriginFetch = false;
      ledger.drop(now - 24 * 3600_000, now, routeIn(47000, 47016));
    }
  });

  test("inside magpie's frame, Back from a session's requests shows its panel with every page it had loaded, where it was scrolled", async () => {
    assert.ok(ledger);
    clearErrors();
    await setViewport(1316, 900, false);
    const now = Date.now();
    ledger.merge([
      { ...makeMockRows()[0], t: new Date(now - 30 * 60_000).toISOString(), route_id: 9971, session: "sess-long-01" },
    ]);
    try {
      await goto(`http://127.0.0.1:${proxyPort}/host?view=requests&period=7d&mode=sessions`);
      const row = `document.querySelector('[data-sess-row="sess-long-01"]')`;
      const sid = await waitFor(() => frameWhere(row), 8000);
      assert.equal(await evalIn<string>("window.origin", sid), "null", "an opaque origin");
      await evalIn(`(${row}.scrollIntoView({ block: "center" }), ${row}.click())`, sid);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".sp .sp-item"))`, sid));
      const { range, back } = await backFromSessionRequests(sid);
      assert.deepEqual([back.n, back.range, back.busy], [240, range, "false"]);
      assert.ok(Math.abs(back.y - 2400) <= 2, `scrolled to ${back.y}`);
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(now - 31 * 60_000, now, routeIn(9971, 9972));
    }
  });

  test("a choice that changes nothing adds no Back step, though the page opened at the scroll position its address names", async () => {
    clearErrors();
    await setViewport(1316, 700, false);
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const usage = `${tabOn("Usage")} && Boolean(document.querySelector(".view-stage .kpi-card"))`;
    const chooseShown = `[...document.querySelectorAll(".view-bar .segs .opt")].find((b) => b.textContent === "7d" && b.getAttribute("aria-pressed") === "true").click()`;
    const backOn = `!document.querySelectorAll(".head-steps button")[0].disabled`;
    const steps: Record<string, boolean> = {};
    try {
      // Reloaded inside magpie's frame, whose address then keeps the position as y.
      await goto(`http://127.0.0.1:${proxyPort}/host?view=usage&period=7d`);
      let sid = await waitFor(() => frameWhere(usage), 8000);
      await evalIn("scrollTo(0, 300)", sid);
      await sleep(500);
      await evalIn("window.__BEFORE_RELOAD = 1; location.reload()", sid);
      sid = await waitFor(() => frameWhere(`${usage} && window.__BEFORE_RELOAD === undefined`), 8000);
      await waitFor(() => evalIn<boolean>(`scrollY === 300 && location.search.includes("y=300")`, sid));
      await evalIn(chooseShown, sid);
      await sleep(600);
      steps.frame = await evalIn<boolean>(backOn, sid);

      // The service's own address, opened with a position.
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&y=200&lang=en&theme=light&tk=${encodeURIComponent(LIGHT_TK)}`,
      );
      await waitFor(() => evalIn<boolean>(`${usage} && scrollY === 200`));
      await evalIn(chooseShown);
      await sleep(600);
      steps.own = await evalIn<boolean>(backOn);
      assert.deepEqual(steps, { frame: false, own: false }, "a Back step after choosing the chosen range");
      assert.deepEqual(pageErrors, []);
    } finally {
      blockCrossOriginFetch = false;
    }
  });

  test("a scroll position the page no longer reaches leaves it at its end, and the page's own scroll then stays", async () => {
    clearErrors();
    await setViewport(1316, 450, false);
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const opened = Date.now();
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&y=3000&lang=en&theme=light&tk=${encodeURIComponent(LIGHT_TK)}`,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .kpi-card"))`));
    const end = await evalIn<number>("document.documentElement.scrollHeight - innerHeight");
    assert.ok(end > 200 && end < 3000, `the page's end ${end}`);
    await waitFor(() =>
      evalIn<boolean>(`Math.abs(scrollY - (document.documentElement.scrollHeight - innerHeight)) <= 1`),
    );
    // A second after the page opened it scrolls itself, as scrollIntoView or a focused part does.
    await sleep(Math.max(0, opened + 1000 - Date.now()));
    await evalIn("scrollTo(0, 50)");
    const seen: number[] = [];
    for (let i = 0; i < 6; i++) {
      await sleep(250);
      seen.push(await evalIn<number>("Math.round(scrollY)"));
    }
    assert.deepEqual(seen, [50, 50, 50, 50, 50, 50]);
    assert.deepEqual(pageErrors, []);
  });

  test("behind a sign-in proxy the settings are saved through magpie's window as the plugin's options, keeping the options the form does not edit, and a page that does not know magpie's origin sends nothing", async () => {
    clearErrors();
    blockCrossOriginFetch = true;
    try {
      const openSettings = async (sid: string) => {
        await evalIn(`document.querySelector(".cfg-btn").click()`, sid);
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".cfg-modal"))`, sid));
      };
      const typeInto = (sel: string, value: string, sid: string) =>
        evalIn(
          `(() => {
            const el = document.querySelector(${JSON.stringify(sel)});
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, ${JSON.stringify(value)});
            el.dispatchEvent(new Event("input", { bubbles: true }));
          })()`,
          sid,
        );
      const save = (sid: string) => evalIn(`document.querySelector(".cfg-modal button[type=submit]").click()`, sid);
      type Saved = Record<string, unknown>;
      const sets = () => evalIn<Saved[]>(`window.__sets`);

      await goto(`http://127.0.0.1:${proxyPort}/host?bridge=1&view=usage`);
      const sid = await waitFor(() => frameWhere(tabOn("Usage")), 8000);
      await openSettings(sid);
      const shown = await evalIn<{ test: boolean; banner: string; help: string; disabled: boolean }>(
        `({
          test: [...document.querySelectorAll(".cfg-modal button")].some((b) => b.textContent.includes("Test connection")),
          banner: document.querySelector(".cfg-modal .cfg-banner")?.textContent || "",
          help: document.querySelector(".cfg-modal").textContent,
          disabled: document.querySelector(".cfg-modal button[type=submit]").disabled,
        })`,
        sid,
      );
      assert.deepEqual(
        [shown.test, shown.banner, shown.disabled, /saved through magpie as the plugin's options/.test(shown.help)],
        [false, "", false, true],
        JSON.stringify(shown),
      );

      // A new key: every option the form edits, the save's time, and the key's own time; the rest kept.
      await evalIn(`window.__BEFORE_SAVE = 1`, sid);
      await typeInto("#cfg-key-input", "mstats-e2e-key-0001", sid);
      await save(sid);
      await waitFor(async () => (await sets()).length === 1);
      const [first] = await sets();
      assert.equal(typeof first.savedAt, "string");
      assert.deepEqual(first, {
        port: 4311,
        extra: "kept",
        url: "",
        key: "mstats-e2e-key-0001",
        aiModel: first.aiModel,
        showConversation: true,
        autoCompact: true,
        savedAt: first.savedAt,
        keySavedAt: first.savedAt,
      });
      assert.ok(first.aiModel, "the model in effect, written as it is");
      // magpie starts the plugin again; the page then loads again
      const again = await waitFor(() => frameWhere(`${tabOn("Usage")} && window.__BEFORE_SAVE === undefined`), 12000);

      // Nothing set: the key option stays, without a new time of its own.
      await openSettings(again);
      await save(again);
      await waitFor(async () => (await sets()).length === 2);
      const second = (await sets())[1];
      assert.equal(second.key, "mstats-e2e-key-0001");
      assert.equal(second.keySavedAt, first.keySavedAt);
      assert.notEqual(second.savedAt, first.savedAt);

      // Without magpie's origin in its address the page sends nothing and says where to change the settings.
      await goto(`http://127.0.0.1:${proxyPort}/host?view=usage`);
      const bare = await waitFor(() => frameWhere(tabOn("Usage")), 8000);
      await openSettings(bare);
      assert.deepEqual(
        await evalIn<[boolean, boolean]>(
          `[/magpie's Plugins page/.test(document.querySelector(".cfg-modal .cfg-banner")?.textContent || ""), document.querySelector(".cfg-modal button[type=submit]").disabled]`,
          bare,
        ),
        [true, true],
      );
      await evalIn(`document.querySelector(".cfg-close").click()`, bare);
    } finally {
      blockCrossOriginFetch = false;
    }
    assert.deepEqual(pageErrors, []);
  });

  test("sandboxed proxy frame across service restarts: the saved token keeps the page as is; a new token reloads it once, then it fetches", async () => {
    blockCrossOriginFetch = false;
    clearErrors();
    await goto(`http://127.0.0.1:${proxyPort}/host?view=usage`);
    const sid = await waitFor(() => frameWhere(tabOn("Usage")), 8000);
    await evalIn(`window.__RESTART_ALIVE = 1`, sid);
    const loadsBefore = frameDocLoads;

    // A restart that loads the saved token.
    await startPlugin("a".repeat(32));
    await clickTab("Analysis", sid);
    await waitFor(() => evalIn<boolean>(`Boolean(${tabOn("Analysis")})`, sid));
    assert.equal(await evalIn<number>(`window.__RESTART_ALIVE`, sid), 1, "the page reloaded");
    assert.equal(frameDocLoads, loadsBefore, "the page navigated");

    // A restart with another token: the next request is refused and the page loads once more.
    await startPlugin("b".repeat(32));
    await clickTab("Accounts", sid);
    const fresh = await waitFor(() => frameWhere(`window.__RESTART_ALIVE === undefined && ${tabOn("Analysis")}`), 8000);
    assert.equal(frameDocLoads, loadsBefore + 1, "expected exactly one reload");
    assert.doesNotMatch(await evalIn<string>(`location.search`, fresh), /nf=|token=/);
    await evalIn(`window.__RESTART_ALIVE = 2`, fresh);
    await clickTab("Accounts", fresh);
    await waitFor(() => evalIn<boolean>(`Boolean(${tabOn("Accounts")})`, fresh));
    assert.equal(await evalIn<number>(`window.__RESTART_ALIVE`, fresh), 2, "the reloaded page did not fetch");
    assert.equal(frameDocLoads, loadsBefore + 1);
    assert.deepEqual(pageErrors, []);
  });

  test("a view that fails to build shows the error card, whether the page fetches or loads documents", async () => {
    assert.ok(ledger);
    const l = ledger;
    const freshen = l.freshen;
    const failed = `[...document.querySelectorAll(".bad")].some((b) => b.textContent.includes("Failed to read usage from magpie")) && document.body.textContent.includes("connect ECONNREFUSED 127.0.0.1:3425")`;
    try {
      for (const navigation of [false, true]) {
        blockCrossOriginFetch = navigation;
        clearErrors();
        await goto(`http://127.0.0.1:${proxyPort}/host?view=usage`);
        const sid = await waitFor(() => frameWhere(tabOn("Usage")), 8000);
        await evalIn(`window.__BEFORE_FAILURE = 1`, sid);
        l.freshen = async () => {
          throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:3425"), { code: "ECONNREFUSED" });
        };
        await clickTab("Analysis", sid);
        const shown = await waitFor(() => frameWhere(`${tabOn("Analysis")} && ${failed}`), 8000);
        assert.equal(
          await evalIn<boolean>(`window.__BEFORE_FAILURE === 1`, shown),
          !navigation,
          navigation ? "the page loaded a new document" : "the page fetched",
        );
        l.freshen = freshen;
        assert.deepEqual(pageErrors, []);
      }
    } finally {
      l.freshen = freshen;
      blockCrossOriginFetch = false;
    }
  });

  test("remote sandbox fallback (cookie blocked): falls back to document navigation, and tab switches render without a blank screen", async () => {
    blockCrossOriginFetch = true;
    blockedFetchCount = 0;
    frameDocLoads = 0;
    clearErrors();
    await goto(`http://127.0.0.1:${proxyPort}/host?view=usage`);

    const getActiveFrame = async (expectedTab: string, requireFresh = false): Promise<string | null> => {
      for (const sid of childSessions.keys()) {
        try {
          const info = await evalIn<{ txt: string; ready: string; stale: boolean }>(
            `({
              txt: document.querySelector(".ptabs button.on")?.textContent || "",
              ready: document.readyState,
              stale: window.__BEFORE_FALLBACK === 1,
            })`,
            sid,
          );
          if (info.ready === "complete" && info.txt.includes(expectedTab) && (!requireFresh || !info.stale)) {
            return sid;
          }
        } catch {
          /* ignore */
        }
      }
      return null;
    };

    const frameSid1 = await waitFor(() => getActiveFrame("Usage"), 8000);
    await evalIn(`window.__BEFORE_FALLBACK = 1`, frameSid1);
    await evalIn(
      `(() => {
        const btn = [...document.querySelectorAll(".ptabs button")].find((b) => b.textContent.includes("Analysis"));
        btn?.click();
      })()`,
      frameSid1,
    );
    const frameSid2 = await waitFor(() => getActiveFrame("Analysis", true), 8000);
    const after = await evalIn<{ bg: string; stageH: number; search: string }>(
      `({
        bg: getComputedStyle(document.documentElement).backgroundColor,
        stageH: document.querySelector(".view-stage")?.offsetHeight || 0,
        search: window.location.search,
      })`,
      frameSid2,
    );
    assert.equal(after.bg, "rgb(22, 22, 25)");
    assert.ok(after.stageH > 120);
    assert.doesNotMatch(after.search, /nf=/);
    // Each page load asks once whether fetch works (the startup ping); clicks never fetch.
    await waitFor(async () => blockedFetchCount === frameDocLoads);
    assert.equal(blockedFetchCount, frameDocLoads);

    // The next tab switch is a page load too, with one more ping and no other fetch.
    await evalIn(`window.__BEFORE_FALLBACK = 1`, frameSid2);
    await evalIn(
      `(() => {
        const btn = [...document.querySelectorAll(".ptabs button")].find((b) => b.textContent.includes("Usage"));
        btn?.click();
      })()`,
      frameSid2,
    );
    const frameSid3 = await waitFor(() => getActiveFrame("Usage", true), 8000);
    await evalIn(`window.__ROW_EXPAND_ALIVE = 1`, frameSid3);
    const caretW = await evalIn<number>(
      `document.querySelector(".caret svg")?.getBoundingClientRect().width || 0`,
      frameSid3,
    );
    assert.ok(caretW >= 10 && caretW <= 12, `expected compact expand caret SVG 10-12px, got ${caretW}`);

    // Expanding a key row in navigation mode stays local: no reload, no fetch.
    await evalIn(`document.querySelector(".caret")?.closest("tr")?.click()`, frameSid3);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("tr.sub .sub-panel"))`, frameSid3));
    const subCheck = await evalIn<{ alive: boolean; barDisplay: string }>(
      `({
        alive: window.__ROW_EXPAND_ALIVE === 1,
        barDisplay: getComputedStyle(document.querySelector("tr.sub .sub-panel .acct-stats")).display,
      })`,
      frameSid3,
    );
    assert.equal(subCheck.alive, true, "expanding a key row must not trigger page reload");
    assert.equal(subCheck.barDisplay, "flex", "expanded key detail bar must use inline flex layout");

    await waitFor(async () => blockedFetchCount === frameDocLoads);

    // A question from the dock is a page load: the turn is started by navigation and its reply
    // arrives in the page the redirect loads.
    await evalIn(`window.__BEFORE_FALLBACK = 1`, frameSid3);
    await evalIn(`document.querySelector(".coai-fab")?.click()`, frameSid3);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".coai-suggest"))`, frameSid3));
    await evalIn(`document.querySelector(".coai-suggest")?.click()`, frameSid3);
    const frameSid4 = await waitFor(
      () =>
        frameWhere(
          `window.__BEFORE_FALLBACK === undefined && document.querySelector(".coai-body")?.textContent?.includes("test passed")`,
        ),
      8000,
    );
    assert.match(await evalIn<string>(`location.search`, frameSid4), /coai=1/);
    assert.doesNotMatch(await evalIn<string>(`location.search`, frameSid4), /run=|ask=|token=/);
    await waitFor(async () => blockedFetchCount === frameDocLoads);
    assert.equal(blockedFetchCount, frameDocLoads, "at most one blocked fetch per page load");
    assert.deepEqual(pageErrors, []);
  });

  test("Copy CSV copies the view's full table, every record and pivot row for the filters, by fetch or by a page load in navigation mode", async () => {
    assert.ok(ledger);
    await setViewport(1280, 800, false);
    blockCrossOriginFetch = false;
    clearErrors();
    // 60 records of one agent over 45 models: more than a page of records and than the pivot's top 40 rows.
    const now = Date.now();
    const extra: RawRequestRow[] = Array.from({ length: 60 }, (_, i) => ({
      ...makeMockRows()[0],
      t: new Date(now - (5 + i) * 60_000).toISOString(),
      route_id: 9400 + i,
      agent: "export-bot",
      agentName: "Export Bot",
      model: `m-export-${String(i % 45).padStart(2, "0")}`,
      session: `sess-export-${i}`,
    }));
    ledger.merge(extra);
    const records = "view=requests&mode=records&period=7d&agent=export-bot&lang=en&theme=dark";
    try {
      const copy = async (q: string) => {
        await goto(`http://127.0.0.1:${pluginPort}/?${q}&tk=${encodeURIComponent(DARK_TK)}`);
        await waitFor(() =>
          evalIn<boolean>(
            `Boolean(document.querySelector(".view-stage tbody tr") && document.querySelector("[data-export]"))`,
          ),
        );
        const shown = await evalIn<number>(`document.querySelectorAll(".view-stage tbody tr").length`);
        await evalIn(`(() => {
          window.__copied = null;
          document.execCommand = (cmd) => {
            if (cmd === "copy") window.__copied = [...document.querySelectorAll("textarea")].at(-1).value;
            return true;
          };
          document.querySelector("[data-export]").click();
        })()`);
        await waitFor(() => evalIn<boolean>(`window.__copied !== null`));
        return { shown, lines: (await evalIn<string>(`window.__copied`)).split("\n") };
      };
      const log = await copy(records);
      assert.ok(log.shown <= 50, `the request log shows ${log.shown} rows`);
      assert.equal(log.lines.length, 61);
      assert.match(log.lines[0], /^Time,Status,Gateway key,Model,/);
      assert.match(log.lines[1], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2},200,team-alpha,m-export-/);

      const pivot = await copy("view=analysis&period=7d&agent=export-bot&rows=model&cols=none&lang=en&theme=dark");
      assert.ok(pivot.shown <= 42, `the pivot shows ${pivot.shown} rows`);
      assert.equal(pivot.lines.length, 46);
      assert.ok(!pivot.lines.some((l) => l.startsWith("Other,")));
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);

      // Navigation mode: the export is a page load whose document carries the table, shown to copy by hand.
      blockCrossOriginFetch = true;
      await goto(`http://127.0.0.1:${proxyPort}/host?view=usage`);
      const usage = await waitFor(() => frameWhere(tabOn("Usage")), 8000);
      await evalIn(`window.__BEFORE_EXPORT = 1; location.search = ${JSON.stringify(`?${records}`)}`, usage);
      const log2 = await waitFor(
        () =>
          frameWhere(
            `window.__BEFORE_EXPORT === undefined && location.search.includes("agent=export-bot") && document.querySelector("[data-export]")`,
          ),
        8000,
      );
      await evalIn(`window.__BEFORE_EXPORT = 1; document.querySelector("[data-export]").click()`, log2);
      const shownCopy = await waitFor(
        () => frameWhere(`window.__BEFORE_EXPORT === undefined && document.querySelector(".pop textarea.export")`),
        8000,
      );
      const nav = await evalIn<{ lines: number; first: string; search: string; selected: boolean }>(
        `(() => {
          const box = document.querySelector(".pop textarea.export");
          return {
            lines: box.value.split("\\n").length,
            first: box.value.split("\\n")[0],
            search: location.search,
            selected: box.selectionStart === 0 && box.selectionEnd === box.value.length,
          };
        })()`,
        shownCopy,
      );
      assert.equal(nav.lines, 61);
      assert.match(nav.first, /^Time,Status,Gateway key,Model,/);
      assert.ok(nav.selected, "the table is not selected for copying");
      assert.doesNotMatch(nav.search, /export=/);
      assert.deepEqual(pageErrors, []);
    } finally {
      blockCrossOriginFetch = false;
      ledger.drop(now - 70 * 60_000, now, routeIn(9400, 9460));
    }
  });

  test("desktop window frame (ext=1): the sandboxed page loads its bundle from the service by a content name and fetches its views", async () => {
    blockCrossOriginFetch = false;
    clearErrors();
    await goto(`http://127.0.0.1:${proxyPort}/desktop?view=usage`);
    const sid = await waitFor(() => frameWhere(tabOn("Usage")), 8000);
    const page = await evalIn<{ origin: string; src: string; ran: string; inline: number }>(
      `({
        origin: window.origin,
        src: document.querySelector("script[src]")?.getAttribute("src") || "",
        ran: document.querySelector("script[src]")?.dataset.ran || "",
        inline: Math.max(...[...document.scripts].filter((x) => !x.src && !x.type).map((x) => x.text.length), 0),
      })`,
      sid,
    );
    assert.equal(page.origin, "null");
    assert.match(page.src, /^ui\.[0-9a-f]{16}\.js$/);
    assert.equal(page.ran, "1");
    assert.ok(page.inline < 1000, `a script of ${page.inline} characters is inline`);

    await evalIn(`window.__DESKTOP_ALIVE = 1`, sid);
    await clickTab("Analysis", sid);
    await waitFor(() => evalIn<boolean>(`Boolean(${tabOn("Analysis")})`, sid));
    assert.equal(await evalIn<number>(`window.__DESKTOP_ALIVE`, sid), 1, "the tab switch loaded the page again");
    assert.match(await evalIn<string>(`location.search`, sid), /(^|&|\?)ext=1(&|$)/);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("a chart is copied and saved as a PNG through magpie's desktop window, which names no origin: the chart as drawn, at twice its size, on the card's background, with its title and legend", async () => {
    assert.ok(cdp);
    blockCrossOriginFetch = false;
    clearErrors();
    await setViewport(1280, 900, false);
    await goto(`http://127.0.0.1:${proxyPort}/desktop?bridge=1&view=anomalies`);
    const sid = await waitFor(() => frameWhere(`Boolean(document.querySelector("#fail-trend svg"))`), 8000);
    const chart = await evalIn<{ w: number; h: number; bg: number[]; tools: number; hidden: boolean }>(
      `(() => {
        const box = document.querySelector("#fail-trend");
        const r = box.querySelector(":scope > svg").getBoundingClientRect();
        const bg = getComputedStyle(box.closest(".subscription-card")).backgroundColor.match(/\\d+/g).map(Number);
        return { w: Math.round(r.width), h: Math.round(r.height), bg, tools: box.querySelectorAll(".chart-tools button").length,
          hidden: getComputedStyle(box.querySelector(".chart-tools")).opacity === "0" };
      })()`,
      sid,
    );
    assert.deepEqual([chart.tools, chart.hidden], [2, true], "two buttons, out of sight until the chart is pointed at");

    for (const [i, label] of ["Copy as an image", "Save as an image"].entries()) {
      await evalIn(`document.querySelector('#fail-trend .chart-tools button[aria-label="${label}"]').click()`, sid);
      await waitFor(async () => (await evalIn<unknown[]>(`window.__images`)).length === i + 1);
    }
    const images =
      await evalIn<{ method: string; type: string; w: number; h: number; name: string; corner: number[] }[]>(
        `window.__images`,
      );
    const title = "Failure trend · ";
    for (const [i, method] of ["image.copy", "image.save"].entries()) {
      const img = images[i];
      assert.equal(img.method, method);
      assert.equal(img.type, "image/png");
      assert.equal(img.w, (chart.w + 32) * 2, "the chart's width and a 16px margin each side, at twice the scale");
      assert.ok(img.h >= (chart.h + 32 + 26) * 2, `room for the title and legend: ${img.h}`);
      assert.deepEqual(img.corner.slice(0, 3), chart.bg.slice(0, 3), "the card's background");
    }
    assert.ok(images[1].name.startsWith(title), images[1].name);
    await waitFor(() =>
      evalIn<boolean>(
        `/^Saved to \\/Users\\/someone\\/Downloads\\//.test(document.querySelector("#fail-trend .chart-tools-note").textContent)`,
        sid,
      ),
    );
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("a trend whose keys spill into Other is copied as an image too, though Other's id holds a character XML cannot", async () => {
    assert.ok(ledger && cdp);
    blockCrossOriginFetch = false;
    clearErrors();
    await setViewport(1280, 900, false);
    const now = Date.now();
    // 12 keys, more than the trend draws on their own, so the rest is drawn as one Other series.
    ledger.merge(
      Array.from({ length: 24 }, (_, i) => ({
        ...makeMockRows()[0],
        t: new Date(now - (5 + i) * 60_000).toISOString(),
        route_id: 77000 + i,
        callerKeyId: `k-oth-${i % 12}`,
        callerKeyName: `e2e-other-${i % 12}`,
        cost: 20 - (i % 12),
      })),
    );
    try {
      await goto(`http://127.0.0.1:${proxyPort}/desktop?bridge=1&view=usage&period=today`);
      const sid = await waitFor(
        () =>
          frameWhere(
            `[...document.querySelectorAll("#trend svg [data-series]")].some((x) => x.dataset.series.startsWith("\\u0000"))`,
          ),
        8000,
      );
      // Every text the note shows is kept, as an error's lasts only 6 s, and with the desktop window's record of what
      // it was asked, a run that times out says which step it stopped at.
      await evalIn(
        `(() => {
          const n = document.querySelector("#trend .chart-tools-note");
          const t0 = performance.now();
          window.__notes = [];
          new MutationObserver(() => window.__notes.push([Math.round(performance.now() - t0), n.textContent])).observe(n, {
            childList: true, characterData: true, subtree: true,
          });
        })()`,
        sid,
      );
      await evalIn(`document.querySelector('#trend .chart-tools button[aria-label="Copy as an image"]').click()`, sid);
      const tools = async () => ({
        frame: await evalIn<unknown>(
          `(() => { const n = document.querySelector("#trend .chart-tools-note"); return { doc: window.__notes ? "same" : "replaced", note: n ? n.textContent : null, notes: window.__notes, svg: Boolean(document.querySelector("#trend .chart-tools").parentElement.querySelector(":scope > svg, :scope svg[role=img]")) }; })()`,
          sid,
        ),
        asked: await evalIn<unknown>(`window.__asked || []`),
      });
      await waitFor(async () => (await evalIn<unknown[]>(`window.__images`)).length === 1).catch(async (e) => {
        throw new Error(`magpie was not asked to copy the image: ${e.message}; ${JSON.stringify(await tools())}`);
      });
      await waitFor(() => evalIn<string>(`document.querySelector("#trend .chart-tools-note").textContent`, sid)).catch(
        async (e) => {
          throw new Error(`no note after magpie was asked: ${e.message}; ${JSON.stringify(await tools())}`);
        },
      );
      const note = await evalIn<{ text: string; bad: boolean }>(
        `(() => { const n = document.querySelector("#trend .chart-tools-note"); return { text: n.textContent, bad: n.classList.contains("bad") }; })()`,
        sid,
      );
      assert.deepEqual(note, { text: "Copied as an image", bad: false });
      const images = await evalIn<{ method: string; type: string }[]>(`window.__images`);
      assert.deepEqual(
        images.map((x) => [x.method, x.type]),
        [["image.copy", "image/png"]],
      );
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      ledger.drop(now - 3600_000, now + 60_000, routeIn(77000, 77100));
    }
  });

  test("cookie proxy and a page with ext=1: the turned-away script loads the page once more with the bundle inline", async () => {
    blockCrossOriginFetch = true;
    blockedFetchCount = 0;
    blockedRequests.length = 0;
    frameDocLoads = 0;
    clearErrors();
    const start = Date.now();
    const seen = () =>
      `turned away:\n${blockedRequests.map((r) => `  +${r.at - start}ms ${r.dest} ${r.url}`).join("\n")}\npage documents: ${frameDocLoads}`;
    const kind = (r: { dest: string; url: string }) => {
      if (/\/ui\.[0-9a-f]{16}\.js$/.test(r.url)) return `${r.dest} bundle`;
      if (/[?&]format=ping(&|$)/.test(r.url)) return `${r.dest} ping`;
      return r.url;
    };
    await goto(`http://127.0.0.1:${proxyPort}/host?ext=1&view=usage`);
    const sid = await waitFor(() => frameWhere(`${tabOn("Usage")} && !document.querySelector("script[src]")`), 8000);
    assert.doesNotMatch(await evalIn<string>(`location.search`, sid), /ext=/);
    // The script request, then the inline page's startup ping. Chrome may ask for the turned-away script twice from
    // the one page that names it, so a bundle request counts once; the inline page pings once.
    await waitFor(async () => blockedRequests.some((r) => kind(r) === "empty ping")).catch((e: Error) => {
      throw new Error(`${e.message}\n${seen()}`);
    });
    const kinds = blockedRequests.map(kind);
    assert.deepEqual([...new Set(kinds)], ["script bundle", "empty ping"], seen());
    assert.equal(kinds.filter((k) => k === "empty ping").length, 1, seen());
    assert.equal(frameDocLoads, 2, `expected the page with ext=1 and one inline page\n${seen()}`);
    assert.deepEqual(pageErrors, []);
  });

  test("an AI dashboard lays its panels on 12, 6 or 1 columns by its own width, in the AI page and the dock: each panel a card inside the reply, the key figures across their row, nothing wider than its place", async () => {
    const theme = `lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`;
    await setViewport(1280, 900, false);
    clearErrors();
    await goto(`http://127.0.0.1:${pluginPort}/?view=ai&${theme}`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("ai-input"))`));
    const newChat = await evalIn<boolean>(`(() => {
      const btn = [...document.querySelectorAll(".ai-subbar button")].find((b) => b.textContent.includes("New chat"));
      btn?.click();
      return Boolean(btn);
    })()`);
    if (newChat) await waitFor(() => evalIn<boolean>(`!document.querySelector(".ai-stream .ai-msg-bot")`));
    await evalIn(`(() => {
      const box = document.getElementById("ai-input");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, "draw a dashboard of today");
      box.dispatchEvent(new Event("input", { bubbles: true }));
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    })()`);
    await waitFor(
      () =>
        evalIn<boolean>(
          `Boolean(document.querySelector(".ai-stream .ai-dash") && document.querySelector(".ai-stream").textContent.includes("The dashboard shows the day.") && document.querySelector("[data-ai-send]"))`,
        ),
      8000,
    );
    const thread = await waitFor(() => evalIn<string>(`new URLSearchParams(location.search).get("thread") || ""`));

    type Layout = {
      width: number;
      cols: number;
      gridWidth: number;
      panels: { title: string; left: number; right: number; top: number; width: number; over: string[] }[];
      outside: string[];
      pageOver: number;
      boxOver: number;
    };
    /** The dashboard as laid out in `scope`: its grid's columns, its panels' boxes, and what is wider than its place. */
    const layout = (scope: string) =>
      evalIn<Layout>(`(() => {
        const dash = document.querySelector(${JSON.stringify(`${scope} .ai-dash`)});
        const grid = dash.querySelector(".ai-dash-grid");
        const scroller = dash.closest(".ai-main, .coai-body");
        const reply = dash.parentElement.getBoundingClientRect();
        const view = scroller.getBoundingClientRect();
        const panels = [...grid.children].map((p) => {
          const r = p.getBoundingClientRect();
          return {
            title: p.querySelector(".subscription-head b").textContent,
            left: r.left,
            right: r.right,
            top: r.top,
            width: r.width,
            // what makes the panel wider than its box, if anything does
            over:
              p.scrollWidth > p.clientWidth
                ? [...p.querySelectorAll("*")]
                    .filter((e) => e.getBoundingClientRect().right > r.right + 0.5)
                    .map((e) => e.getAttribute("class") || e.tagName)
                : [],
          };
        });
        const root = document.documentElement;
        return {
          width: dash.clientWidth,
          cols: Number(grid.dataset.cols),
          gridWidth: grid.getBoundingClientRect().width,
          panels,
          outside: panels
            .filter((p) => p.left < Math.max(reply.left, view.left) - 0.5 || p.right > Math.min(reply.right, view.left + scroller.clientWidth) + 0.5)
            .map((p) => p.title),
          pageOver: root.scrollWidth - root.clientWidth,
          boxOver: scroller.scrollWidth - scroller.clientWidth,
        };
      })()`);
    const check = async (where: string, scope: string, cols?: number): Promise<Layout> => {
      await dashSettled(scope);
      // The trend measures its box once the layout settles.
      await new Promise((r) => setTimeout(r, 200));
      const l = await layout(scope);
      let expected = 12;
      if (l.width < 520) expected = 1;
      else if (l.width < 800) expected = 6;
      assert.equal(l.cols, expected, `${where}: columns for a dashboard ${l.width}px wide`);
      if (cols) assert.equal(l.cols, cols, `${where}: a dashboard ${l.width}px wide`);
      assert.equal(l.panels.length, E2E_DASHBOARD.panels.length, where);
      assert.deepEqual(l.outside, [], `${where}: panels outside the reply`);
      assert.deepEqual(
        l.panels.filter((p) => p.over.length).map((p) => `${p.title}: ${p.over.join(", ")}`),
        [],
        `${where}: panels with content wider than themselves`,
      );
      assert.equal(l.pageOver, 0, `${where}: the page scrolls sideways`);
      assert.equal(l.boxOver, 0, `${where}: the conversation scrolls sideways`);
      assert.ok(Math.abs(l.panels[0].width - l.gridWidth) < 1, `${where}: the key figures take their whole row`);
      return l;
    };

    // After a reload the thread comes back from the service with its dashboard.
    await goto(`http://127.0.0.1:${pluginPort}/?view=ai&thread=${thread}&${theme}`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-stream .ai-dash"))`));
    const wide = await check("AI page at 1280px", ".ai-stream", 12);
    const [, bar, trend, donut, progress, failures] = wide.panels;
    assert.ok(
      Math.abs(bar.width - wide.gridWidth) < 1,
      "the ranking widens to its row's end, as the trend after it fits no more",
    );
    assert.equal(donut.top, trend.top);
    assert.equal(failures.top, progress.top);
    assert.ok(failures.width > 2.9 * progress.width, "a ranking takes three of the four columns");

    await setViewport(820, 900, false);
    const middle = await check("AI page at 820px", ".ai-stream", 6);
    assert.equal(middle.panels[3].top, middle.panels[4].top, "the two narrow panels share a row");
    assert.ok(Math.abs(middle.panels[1].width - middle.gridWidth) < 1, "a wide panel takes both columns");

    await setViewport(390, 844, true);
    await check("AI page at 390px", ".ai-stream", 1);

    await setViewport(1280, 900, false);
    await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&coai=1&thread=${thread}&${theme}`);
    await waitFor(() =>
      evalIn<boolean>(
        `Boolean(document.querySelector(".coai-body .ai-dash")) && document.getElementById("coai-win").getAnimations().length === 0`,
      ),
    );
    await check("dock", ".coai-body");
    const cut = await evalIn<{ title: string; text: string; cut: boolean; ellipsis: string }>(`(() => {
      const k = document.querySelector(".coai-body .ai-dash-panel .ai-vis-bar-top .k");
      return { title: k.title, text: k.textContent, cut: k.scrollWidth > k.clientWidth, ellipsis: getComputedStyle(k).textOverflow };
    })()`);
    assert.deepEqual(cut, {
      title: E2E_DASHBOARD.panels[1].items[0].label,
      text: E2E_DASHBOARD.panels[1].items[0].label,
      cut: true,
      ellipsis: "ellipsis",
    });
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("the AI page and the dock show an executed action and the pending actions' bar in the same words", async () => {
    // A thread with an executed action and two pending ones, saved before the service starts again. A save the
    // running service has pending (300 ms after a change) lands first, so it does not replace this one.
    await new Promise((r) => setTimeout(r, 500));
    const file = path.join(tmpDir, "ai-threads.json");
    const saved = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { version: 1, threads: [] };
    const thread = "a5a5a5a5";
    const action = (actionId: string, status: string) => ({
      role: "action",
      actionId,
      title: `Set a daily limit (${actionId})`,
      commandPreview: `limit ${actionId}`,
      status,
    });
    const actions = [action("act-1", "done"), action("act-2", "pending"), action("act-3", "pending")];
    saved.threads.push({
      id: thread,
      title: "Daily limits",
      model: "claude-sonnet-5-5",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      running: false,
      error: "",
      messages: [],
      items: [
        { role: "user", text: "set daily limits" },
        {
          role: "assistant",
          text: "Three limits are planned.",
          model: "claude-sonnet-5-5",
          ms: 1234,
          usage: { prompt_tokens: 1200, completion_tokens: 80 },
        },
        ...actions,
      ],
      actions,
    });
    fs.writeFileSync(file, JSON.stringify(saved));
    await startPlugin("a".repeat(32));

    type Thread = { badges: string[]; bar: string; buttons: string[]; meta: string };
    const threadIn = (scope: string) =>
      evalIn<Thread>(`(() => {
        const root = document.querySelector(${JSON.stringify(scope)});
        const bar = root.querySelector(".ai-batch-bar");
        return {
          badges: [...root.querySelectorAll(".ai-action .badge")].map((b) => b.className + ": " + b.textContent),
          bar: bar ? bar.querySelector("span").textContent : "",
          buttons: bar ? [...bar.querySelectorAll("button")].map((b) => b.textContent) : [],
          meta: root.querySelector(".ai-msg-meta").textContent,
        };
      })()`);
    const theme = `lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`;
    await setViewport(1280, 900, false);
    clearErrors();
    await goto(`http://127.0.0.1:${pluginPort}/?view=ai&thread=${thread}&${theme}`);
    await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".ai-stream .ai-action").length === 3`));
    const page = await threadIn(".ai-stream");
    await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&coai=1&thread=${thread}&${theme}`);
    await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".coai-body .ai-action").length === 3`));
    const dock = await threadIn(".coai-body");

    const shown = {
      badges: ["badge ok: Executed", "badge warn: Pending confirmation", "badge warn: Pending confirmation"],
      bar: "Pending actions: 2",
      buttons: ["Confirm all", "Cancel all"],
    };
    assert.deepEqual({ ...page, meta: undefined }, { ...shown, meta: undefined }, "AI page");
    assert.deepEqual({ ...dock, meta: undefined }, { ...shown, meta: undefined }, "dock");
    // The reply's time as every other duration on the page; only the AI page names the counts as tokens.
    assert.match(page.meta, /^claude-sonnet-5-5 · 1\.2s · 1\.2K→80 tok/);
    assert.match(dock.meta, /^claude-sonnet-5-5 · 1\.2s · 1\.2K→80Copy$/);

    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("a view switch sends back the versions of the days and the AI meta the page has, the answer leaves them out, and the date picker still lists the days", async () => {
    await setViewport(1280, 800, false);
    clearErrors();
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-bar .range-opt"))`));
    await evalIn(`(() => {
      window.__asks = [];
      const fetch = window.fetch;
      window.fetch = (url, init) =>
        fetch(url, init).then((res) => {
          const q = new URL(String(url), location.href).searchParams;
          res.clone().json().then(
            (body) => window.__asks.push({ format: q.get("format"), view: q.get("view"), dv: q.get("dv"), av: q.get("av"), days: "days" in body, aiMeta: "aiMeta" in body }),
            () => {},
          );
          return res;
        });
    })()`);
    type Ask = { format: string; view: string; dv: string | null; av: string | null; days: boolean; aiMeta: boolean };
    // The tab is selected as soon as its view starts loading; the next click would cancel that request, so each view
    // is shown before the next one is asked for.
    for (const view of ["analysis", "requests", "usage"]) {
      await evalIn(`document.getElementById("tab-${view}").click()`);
      await waitFor(
        () =>
          evalIn<boolean>(
            `Boolean(document.querySelector('[role="tabpanel"][aria-labelledby="tab-${view}"]:not([aria-busy])'))`,
          ),
        10000,
      );
    }
    await waitFor(() => evalIn<boolean>(`window.__asks.filter((a) => a.format === "json").length >= 2`));
    const asks = (await evalIn<Ask[]>(`window.__asks`)).filter((a) => a.format === "json");
    for (const a of asks) {
      assert.ok(a.dv && a.av, `versions not sent: ${JSON.stringify(a)}`);
      assert.deepEqual([a.days, a.aiMeta], [false, false], a.view);
    }

    await evalIn(`document.querySelector(".view-bar .range-opt").click()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".range-menu"))`));
    const priced = await evalIn<number>(`document.querySelectorAll(".range-menu .rm-day[title]").length`);
    assert.ok(priced > 0, "the date picker shows no day's cost");
    await evalIn(
      `document.querySelector(".range-menu").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`,
    );
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".range-menu")`));
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("settings after the service restarted with another token: the dialog's request loads the page again instead of saying settings cannot be reached", async () => {
    await setViewport(1280, 800, false);
    clearErrors();
    await goto(`http://127.0.0.1:${pluginPort}/?view=usage&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("[data-open-settings]"))`));
    await evalIn(`(() => {
      window.__ALIVE = 1;
      sessionStorage.removeItem("cfgUnreachable");
      new MutationObserver(() => {
        if (document.querySelector(".cfg-modal")?.textContent?.includes("cannot be accessed")) sessionStorage.setItem("cfgUnreachable", "1");
      }).observe(document.body, { subtree: true, childList: true, characterData: true });
    })()`);
    try {
      await startPlugin("c".repeat(32));
      await evalIn(`document.querySelector("[data-open-settings]").click()`);
      await waitFor(
        () =>
          evalIn<boolean>(
            `window.__ALIVE === undefined && document.readyState === "complete" && Boolean(document.querySelector("[data-open-settings]"))`,
          ),
        8000,
      );
      assert.equal(await evalIn<string | null>(`sessionStorage.getItem("cfgUnreachable")`), null);
      assert.doesNotMatch(await evalIn<string>(`location.search`), /token=/);

      // The page loaded again has the new token: the dialog loads the settings.
      await evalIn(`document.querySelector("[data-open-settings]").click()`);
      await waitFor(() => evalIn<boolean>(`document.getElementById("cfg-model-picker")?.disabled === false`));
      assert.equal(await evalIn<boolean>(`Boolean(document.querySelector(".cfg-modal .cfg-banner"))`), false);
      await evalIn(`document.querySelector(".cfg-close").click()`);
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".cfg-modal")`));
    } finally {
      await startPlugin("a".repeat(32));
    }
    assert.deepEqual(pageErrors, []);
  });

  test("settings model picker: ArrowDown moves the active row from the current model and Enter picks the next one", async () => {
    await setViewport(1280, 800, false);
    clearErrors();
    await goto(`http://127.0.0.1:${pluginPort}/?view=usage&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("[data-open-settings]"))`));
    await evalIn(`document.querySelector("[data-open-settings]").click()`);
    // The picker opens once the dialog has loaded the settings.
    await waitFor(() => evalIn<boolean>(`document.getElementById("cfg-model-picker")?.disabled === false`));
    await evalIn(`document.getElementById("cfg-model-picker").click()`);
    await waitFor(() => evalIn<boolean>(`document.activeElement?.closest(".cfg-picker-menu") != null`));
    const rows = await evalIn<{ names: string[]; cur: number; sel: number }>(`(() => {
      const opts = [...document.querySelectorAll(".cfg-picker-menu .cfg-picker-opt")];
      return {
        names: opts.map((li) => li.textContent.trim()),
        cur: opts.findIndex((li) => li.classList.contains("cur")),
        sel: opts.findIndex((li) => li.classList.contains("sel")),
      };
    })()`);
    assert.ok(rows.cur >= 0 && rows.cur < rows.names.length - 1, JSON.stringify(rows));
    assert.equal(rows.sel, rows.cur, "the active row starts at the current model");
    const key = (k: string) =>
      evalIn(
        `document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(k)}, bubbles: true }))`,
      );
    await key("ArrowDown");
    await waitFor(() =>
      evalIn<boolean>(
        `document.querySelector(".cfg-picker-menu .cfg-picker-opt.sel")?.textContent.trim() === ${JSON.stringify(rows.names[rows.cur + 1])}`,
      ),
    );
    await key("Enter");
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".cfg-picker-menu")`));
    assert.equal(
      await evalIn<string>(`document.querySelector(".cfg-picker-val").textContent.trim()`),
      rows.names[rows.cur + 1],
    );
    assert.equal(
      await evalIn<string | undefined>(`document.activeElement?.id`),
      "cfg-model-picker",
      "the focus goes back to the picker button",
    );
    assert.ok(await evalIn<boolean>(`Boolean(document.querySelector(".cfg-modal"))`), "Enter closed the dialog");
    await evalIn(`document.querySelector(".cfg-close").click()`);
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".cfg-modal")`));
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("the dock on a data view: deleting the last thread leaves no thread in its history, though the page was loaded while the threads existed", async () => {
    await setViewport(1280, 800, false);
    clearErrors();
    const url = `http://127.0.0.1:${pluginPort}/?view=analysis&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`;
    await goto(url);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".coai-fab"))`));
    await evalIn(`document.querySelector(".coai-fab").click()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".coai-suggest"))`));
    await evalIn(`document.querySelector(".coai-suggest").click()`);
    await waitFor(
      () => evalIn<boolean>(`Boolean(document.querySelector(".coai-body")?.textContent?.includes("test passed"))`),
      8000,
    );

    // Loaded again, the page's AI meta lists the threads.
    await goto(url);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".coai-fab"))`));
    await evalIn(`document.querySelector(".coai-fab").click()`);
    const historyBtn = `[...document.querySelectorAll(".coai-head button")].find((b) => b.textContent.includes("History"))`;
    const historyCount = `Number(${historyBtn}?.textContent.match(/[0-9]+/)?.[0] || 0)`;
    let n = await waitFor(() => evalIn<number>(historyCount));
    while (n > 0) {
      await evalIn(`${historyBtn}.click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".pop .pop-del"))`));
      await evalIn(`document.querySelector(".pop .pop-del").click()`);
      const left = n - 1;
      await waitFor(() => evalIn<boolean>(`${historyCount} === ${left}`));
      n = left;
    }
    assert.equal(await evalIn<boolean>(`Boolean(${historyBtn})`), false);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  /** The AI page sidebar cases' conversations: ten, a minute apart, the newest first; the fourth has a card waiting. */
  const SIDE_IDS = Array.from({ length: 10 }, (_, k) => `5b5b5b0${k}`);
  const sideTitle = (k: number) => `Sidebar thread ${k}`;
  const SIDE_LOOKS = [
    ["en", "dark", DARK_TK],
    ["zh", "dark", DARK_TK],
    ["en", "light", LIGHT_TK],
    ["zh", "light", LIGHT_TK],
  ] as const;
  /** `text` as the page in `lang` shows it, with its placeholders filled in. */
  const said = (lang: string, text: string, vars: Record<string, string | number> = {}) =>
    (lang === "zh" ? ZH[text] : text).replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k]));

  /** Saves the sidebar cases' conversations in place of the file's threads and starts the service again, which loads them. */
  const seedSidebar = async (): Promise<void> => {
    // A save the running service has pending (300 ms after a change) lands first, so it does not replace this one.
    await new Promise((r) => setTimeout(r, 500));
    const now = Date.now();
    const threads = SIDE_IDS.map((id, k) => {
      const card = {
        role: "action",
        actionId: `sb-card-${k}`,
        title: "Set a daily limit",
        commandPreview: "limit",
        status: "pending",
      };
      const cards = k === 3 ? [card] : [];
      return {
        id,
        title: sideTitle(k),
        model: "claude-sonnet-5-5",
        createdAt: now - k * 60_000 - 1000,
        updatedAt: now - k * 60_000,
        running: false,
        error: "",
        messages: [],
        items: [
          { role: "user", text: `Question ${k}` },
          { role: "assistant", text: `Reply ${k}`, model: "claude-sonnet-5-5" },
          ...cards,
        ],
        actions: cards,
      };
    });
    fs.writeFileSync(path.join(tmpDir, "ai-threads.json"), JSON.stringify({ version: 1, threads }));
    await startPlugin("a".repeat(32));
  };

  /** The titles the AI page's conversation list shows, top to bottom. */
  const sideTitles = () =>
    evalIn<string[]>(`[...document.querySelectorAll(".ai-side-row .ai-side-title")].map((x) => x.textContent)`);
  /** The conversation list's row titled `title`, as a page expression. */
  const sideRow = (title: string) =>
    `[...document.querySelectorAll(".ai-side-row")].find((r) => r.querySelector(".ai-side-title").textContent === ${JSON.stringify(title)})`;
  const threadInUrl = () => evalIn<string>(`new URLSearchParams(location.search).get("thread") || ""`);
  type SideLayout = {
    row: number[];
    toggle: number[];
    title: number[];
    head: number[];
    newChat: number[];
    newIcon: boolean;
    side: number[] | null;
    first: number | null;
    label: string | null;
    tip: string | null;
    expanded: string | null;
    tipAbove: string;
    named: number;
    untitled: string[];
  };
  /**
   * Where the AI page's sub-bar row, its toggle, its New chat and title, and the conversation list sit (left, top,
   * right, bottom); what the toggle says; the title of the toggle's nearest ancestor that has one; how many elements
   * carry the page's name `name` as their title; and the icon buttons without a title of their own.
   */
  const sideLayout = (name: string) =>
    evalIn<SideLayout>(`(() => {
      const box = (el) => { const r = el.getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom]; };
      const toggle = document.querySelector(".ai-side-toggle");
      const side = document.querySelector("nav.ai-side");
      const newChat = document.querySelector(".ai-subbar-side .ai-side-new");
      return {
        row: box(document.querySelector(".ai-subbar-inner")),
        toggle: box(toggle),
        title: box(document.querySelector(".ai-subbar-title")),
        head: box(document.querySelector(".ai-subbar-side")),
        newChat: box(newChat),
        newIcon: newChat.classList.contains("is-icon"),
        side: side ? box(side) : null,
        first: side ? side.firstElementChild.getBoundingClientRect().top : null,
        label: toggle.getAttribute("aria-label"),
        tip: toggle.getAttribute("title"),
        expanded: toggle.getAttribute("aria-expanded"),
        tipAbove: toggle.parentElement.closest("[title]")?.getAttribute("title") || "",
        named: [...document.querySelectorAll("[title]")].filter((el) => el.getAttribute("title") === ${JSON.stringify(name)}).length,
        untitled: [...document.querySelectorAll(".ai-side-toggle, .ai-side-new.is-icon, .ai-side-del, .ai-side-close")]
          .filter((b) => !b.getAttribute("title")).map((b) => b.className),
      };
    })()`);
  /** Whether two boxes are within a pixel of each other on every side. */
  const sameBox = (a: number[], b: number[]) => a.every((v, i) => Math.abs(v - b[i]) <= 1);
  const sideKey = async (key: string, keyCode: number, text?: string): Promise<void> => {
    for (const type of ["keyDown", "keyUp"]) {
      await cdp?.send(
        "Input.dispatchKeyEvent",
        { type, key, code: key, windowsVirtualKeyCode: keyCode, ...(type === "keyDown" && text ? { text } : {}) },
        pageSession,
      );
    }
  };
  const tapAt = async (x: number, y: number): Promise<void> => {
    for (const type of ["mousePressed", "mouseReleased"]) {
      await cdp?.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 }, pageSession);
    }
  };
  /** The middle of the first element `sel` matches. */
  const middleOf = (sel: string) =>
    evalIn<{ x: number; y: number }>(`(() => {
      const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);

  test("at 1316px the AI page lists its conversations beside the chat, newest first with their time and a mark for one running or waiting, in Chinese and English, light and dark: a click or the keyboard switches, New chat starts one, search filters past eight, a delete takes a row away at once and Undo brings it back, a delete left to run out or left by a reload is gone after a reload, and the list folds away and stays folded after a reload and a tab switch", async () => {
    await setViewport(1316, 900, false);
    for (const [lang, theme, tk] of SIDE_LOOKS) {
      const look = `${lang} ${theme}`;
      await seedSidebar();
      clearErrors();
      const base = `http://127.0.0.1:${pluginPort}/?view=ai&lang=${lang}&theme=${theme}&tk=${encodeURIComponent(tk)}`;
      await goto(base);
      await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".ai-side-row").length === 10`));

      // Newest first, each with its time, the one waiting marked; the sub-bar has neither History nor New chat.
      assert.deepEqual(
        await sideTitles(),
        SIDE_IDS.map((_, k) => sideTitle(k)),
        look,
      );
      const shown = await evalIn<Record<string, unknown>>(`(() => {
        const row = (i) => document.querySelectorAll(".ai-side-row")[i];
        const sub = document.querySelector(".ai-subbar");
        return {
          label: document.querySelector("nav.ai-side").getAttribute("aria-label"),
          times: [0, 1, 2].map((i) => row(i).querySelector(".ai-side-ago").textContent),
          waiting: row(3).querySelector(".ai-side-mark.is-waiting")?.getAttribute("aria-label") || "",
          marks: document.querySelectorAll(".ai-side-mark").length,
          del: row(0).querySelector(".ai-side-del").getAttribute("aria-label"),
          search: document.querySelector(".ai-side-search input")?.getAttribute("aria-label") || "",
          subButtons: [...sub.querySelectorAll("button")].map((b) => b.textContent),
        };
      })()`);
      assert.deepEqual(
        shown,
        {
          label: said(lang, "Conversations"),
          times: [said(lang, "Just now"), said(lang, "{n}m ago", { n: 1 }), said(lang, "{n}m ago", { n: 2 })],
          waiting:
            lang === "zh"
              ? said(lang, "{n} {n:change waits|changes wait} for you", { n: 1 })
              : "1 change waits for you",
          marks: 1,
          del: said(lang, "Delete {title}", { title: sideTitle(0) }),
          search: said(lang, "Search chat history"),
          subButtons: ["", said(lang, "New chat"), said(lang, "Data packet")],
        },
        look,
      );

      // One row: the toggle at the sub-bar's left edge beside New chat, in a head as wide as the column, which
      // starts right below the row. The toggle has its own title, and nothing on the page carries the page's name.
      const pageName = said(lang, "Insights");
      const open = await sideLayout(pageName);
      const mid = (b: number[]) => (b[1] + b[3]) / 2;
      assert.ok(open.side, look);
      assert.deepEqual(
        {
          atRowStart: Math.abs(open.toggle[0] - open.row[0]) <= 6,
          inRow: open.toggle[1] >= open.row[1] && open.toggle[3] <= open.row[3],
          withTitle: Math.abs(mid(open.toggle) - mid(open.title)) <= 1,
          newChatBeside: open.newChat[0] > open.toggle[2] && !open.newIcon,
          headAsWide: Math.abs(open.head[0] - open.side[0]) <= 1 && Math.abs(open.head[2] - open.side[2]) <= 1,
          listBelowRow: Math.abs(open.side[1] - open.row[3]) <= 1 && (open.first ?? 0) - open.side[1] <= 12,
          label: open.label,
          tip: open.tip,
          expanded: open.expanded,
          tipAbove: open.tipAbove,
          named: open.named,
          untitled: open.untitled,
        },
        {
          atRowStart: true,
          inRow: true,
          withTitle: true,
          newChatBeside: true,
          headAsWide: true,
          listBelowRow: true,
          label: said(lang, "Hide the conversation list"),
          tip: said(lang, "Hide the conversation list"),
          expanded: "true",
          tipAbove: "",
          named: 0,
          untitled: [],
        },
        look,
      );

      // Search narrows the list by title; Escape in the box clears it.
      await evalIn(`document.querySelector(".ai-side-search input").focus()`);
      await cdp?.send("Input.insertText", { text: "thread 7" }, pageSession);
      await waitFor(async () => (await sideTitles()).join() === sideTitle(7));
      await sideKey("Escape", 27);
      await waitFor(async () => (await sideTitles()).length === 10);

      // A click switches: the row is marked as the current one and the chat shows its thread.
      await evalIn(`${sideRow(sideTitle(2))}.querySelector(".ai-side-pick").click()`);
      await waitFor(async () => (await threadInUrl()) === SIDE_IDS[2]);
      await waitFor(() =>
        evalIn<boolean>(`Boolean(document.querySelector(".ai-stream")?.textContent.includes("Reply 2"))`),
      );
      assert.deepEqual(
        await evalIn(`(() => ({
          on: [...document.querySelectorAll(".ai-side-row.on .ai-side-title")].map((x) => x.textContent),
          current: [...document.querySelectorAll(".ai-side-pick[aria-current=true] .ai-side-title")].map((x) => x.textContent),
          title: document.querySelector(".ai-subbar-title").textContent,
        }))()`),
        { on: [sideTitle(2)], current: [sideTitle(2)], title: sideTitle(2) },
        look,
      );

      // The pointer over a row shows its delete button in place of its time.
      const over = await middleOf(".ai-side-row:nth-child(2) .ai-side-pick");
      await cdp?.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: over.x, y: over.y }, pageSession);
      await new Promise((r) => setTimeout(r, 250));
      assert.deepEqual(
        await evalIn(`(() => {
          const row = document.querySelector(".ai-side-row:nth-child(2)");
          return [getComputedStyle(row.querySelector(".ai-side-del")).opacity, getComputedStyle(row.querySelector(".ai-side-ago")).visibility];
        })()`),
        ["1", "hidden"],
        look,
      );
      await cdp?.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 900, y: 500 }, pageSession);
      await evalIn(`document.activeElement?.blur()`);
      await new Promise((r) => setTimeout(r, 250));
      await shot(`ai-sidebar-row-1316-open-${theme}-${lang}`);
      const low = await evalIn<string[]>(LOW_CONTRAST_TEXT);
      assert.deepEqual(
        low.filter((x) => x.startsWith("ai-side")),
        [],
        look,
      );

      // The arrow keys move between rows, Tab reaches a row's delete button, and Enter deletes at once, leaving the
      // focus on the row that takes its place and a toast with Undo, which brings the row back.
      await evalIn(`${sideRow(sideTitle(2))}.querySelector(".ai-side-pick").focus()`);
      await sideKey("ArrowDown", 40);
      assert.equal(
        await evalIn<string>(
          `document.activeElement.closest(".ai-side-row")?.querySelector(".ai-side-title").textContent`,
        ),
        sideTitle(3),
        look,
      );
      await sideKey("Tab", 9);
      await new Promise((r) => setTimeout(r, 200));
      assert.deepEqual(
        await evalIn(`(() => {
          const a = document.activeElement;
          return { cls: a.className, label: a.getAttribute("aria-label"), opacity: getComputedStyle(a).opacity };
        })()`),
        { cls: "ai-side-del", label: said(lang, "Delete {title}", { title: sideTitle(3) }), opacity: "1" },
        look,
      );
      await sideKey("Enter", 13, "\r");
      await waitFor(async () => !(await sideTitles()).includes(sideTitle(3)));
      assert.deepEqual(
        await evalIn(`(() => ({
          toast: document.querySelector("#toast")?.firstChild?.textContent,
          undo: document.querySelector("#toast .toast-action")?.textContent,
          focus: document.activeElement.closest(".ai-side-row")?.querySelector(".ai-side-title").textContent,
        }))()`),
        { toast: said(lang, "Chat deleted"), undo: said(lang, "Undo"), focus: sideTitle(4) },
        look,
      );
      assert.equal(await threadInUrl(), SIDE_IDS[2], "a delete of another conversation leaves the shown one");
      assert.deepEqual(
        (await evalIn<string[]>(LOW_CONTRAST_TEXT)).filter((x) => x.includes("toast")),
        [],
        look,
      );
      await evalIn(`document.querySelector("#toast .toast-action").click()`);
      await waitFor(async () => (await sideTitles()).includes(sideTitle(3)));
      assert.equal(await evalIn<string>(`document.querySelector("#toast")?.textContent`), said(lang, "Chat restored"));

      // Deleting the conversation shown moves to a new chat; Undo brings it back and shows it again.
      await evalIn(`${sideRow(sideTitle(2))}.querySelector(".ai-side-del").click()`);
      await waitFor(async () => !(await sideTitles()).includes(sideTitle(2)) && !(await threadInUrl()));
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".ai-stream")`));
      assert.equal(
        await evalIn<string>(`document.querySelector(".ai-subbar-title").textContent`),
        said(lang, "New chat"),
      );
      await evalIn(`document.querySelector("#toast .toast-action").click()`);
      await waitFor(async () => (await sideTitles()).includes(sideTitle(2)) && (await threadInUrl()) === SIDE_IDS[2]);
      await waitFor(() =>
        evalIn<boolean>(`Boolean(document.querySelector(".ai-stream")?.textContent.includes("Reply 2"))`),
      );

      // The service deletes a conversation before it answers the delete, so a reload while its Undo is offered, once
      // that answer is on its way, no longer lists it: the page sends nothing on its way out.
      let answered = 0;
      onFetchPaused = (requestId, sid) => {
        answered++;
        void cdp?.send("Fetch.continueRequest", { requestId }, sid).catch(() => {});
      };
      await cdp?.send(
        "Fetch.enable",
        { patterns: [{ urlPattern: "*format=ai-delete*", requestStage: "Response" }] },
        pageSession,
      );
      try {
        await evalIn(`${sideRow(sideTitle(5))}.querySelector(".ai-side-del").click()`);
        await waitFor(async () => !(await sideTitles()).includes(sideTitle(5)));
        await waitFor(async () => answered > 0);
      } finally {
        await cdp?.send("Fetch.disable", {}, pageSession);
      }
      await goto(base);
      await waitFor(async () => (await sideTitles()).length > 0);
      assert.ok(!(await sideTitles()).includes(sideTitle(5)), `${look}: a delete left by a reload`);

      if (lang === "en" && theme === "dark") {
        // A delete whose Undo ran out stays done.
        await evalIn(`${sideRow(sideTitle(6))}.querySelector(".ai-side-del").click()`);
        await waitFor(async () => !(await sideTitles()).includes(sideTitle(6)));
        await waitFor(() => evalIn<boolean>(`!document.querySelector("#toast")`), 9000);
        await new Promise((r) => setTimeout(r, 300));
        await goto(base);
        await waitFor(async () => (await sideTitles()).length > 0);
        assert.ok(!(await sideTitles()).includes(sideTitle(6)), "a delete whose Undo ran out");

        // A reply running in a new chat is listed at the top at once, marked as running until it ends.
        const stub = magpieStub as MagpieStub;
        let letGo = () => {};
        stub.chatHold = new Promise<void>((r) => {
          letGo = r;
        });
        try {
          await evalIn(`(() => {
            const box = document.getElementById("ai-input");
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, "answer when let go");
            box.dispatchEvent(new Event("input", { bubbles: true }));
            box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
          })()`);
          await waitFor(
            async () =>
              (await evalIn<string>(
                `document.querySelector(".ai-side-row:first-child.on .ai-side-mark.is-running")?.getAttribute("aria-label") || ""`,
              )) === said(lang, "Replying"),
          );
        } finally {
          letGo();
          stub.chatHold = null;
        }
        await waitFor(() =>
          evalIn<boolean>(
            `!document.querySelector(".ai-side-mark.is-running") && Boolean(document.querySelector(".ai-stream")?.textContent.includes("Let go."))`,
          ),
        );
      }

      // New chat leaves the conversation shown for an empty one, with the focus in the composer.
      await evalIn(`document.querySelector(".ai-side-row .ai-side-pick").click()`);
      await waitFor(async () => Boolean(await threadInUrl()));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-stream"))`));
      await evalIn(`document.querySelector(".ai-side-new").click()`);
      await waitFor(async () => !(await threadInUrl()));
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".ai-stream")`));
      assert.equal(await evalIn<string>(`document.activeElement.id`), "ai-input", look);

      // The toggle folds the list away and keeps its place and the focus, the row its height; an icon New chat sits
      // beside it, then the title. The list stays folded after a reload and a tab switch; the toggle brings it back.
      const toggleAt = await middleOf(".ai-side-toggle");
      await tapAt(toggleAt.x, toggleAt.y);
      await waitFor(() =>
        evalIn<boolean>(
          `!document.querySelector(".ai-side") && document.activeElement?.classList.contains("ai-side-toggle")`,
        ),
      );
      assert.equal(await evalIn<string>(`new URLSearchParams(location.search).get("sb")`), "0");
      const folded = async (when: string) => {
        const now = await sideLayout(pageName);
        assert.deepEqual(
          {
            toggle: sameBox(now.toggle, open.toggle),
            rowHeight: Math.abs(now.row[3] - now.row[1] - (open.row[3] - open.row[1])) <= 0.5,
            rowTop: Math.abs(now.row[1] - open.row[1]) <= 0.5,
            newIcon: now.newIcon && now.newChat[0] > now.toggle[2] && now.newChat[2] < now.title[0],
            side: now.side,
            label: now.label,
            tip: now.tip,
            expanded: now.expanded,
            named: now.named,
            untitled: now.untitled,
          },
          {
            toggle: true,
            rowHeight: true,
            rowTop: true,
            newIcon: true,
            side: null,
            label: said(lang, "Show the conversation list"),
            tip: said(lang, "Show the conversation list"),
            expanded: "false",
            named: 0,
            untitled: [],
          },
          `${look}: ${when}`,
        );
      };
      await folded("folded");
      await goto(await evalIn<string>(`location.href`));
      await waitFor(() =>
        evalIn<boolean>(
          `Boolean(document.querySelector(".ai-side-toggle")) && Boolean(document.getElementById("ai-input"))`,
        ),
      );
      assert.equal(
        await evalIn<boolean>(`Boolean(document.querySelector(".ai-side"))`),
        false,
        `${look}: after a reload`,
      );
      await evalIn(`document.getElementById("tab-usage").click()`);
      await waitFor(() =>
        evalIn<boolean>(
          `new URLSearchParams(location.search).get("view") === "usage" && Boolean(document.querySelector(".view-bar"))`,
        ),
      );
      await evalIn(`document.getElementById("tab-ai").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("ai-input"))`));
      assert.equal(
        await evalIn<boolean>(`Boolean(document.querySelector(".ai-side"))`),
        false,
        `${look}: after a tab switch`,
      );
      // Folded with a conversation shown, its title and actions in the row
      await goto(`${base}&sb=0&thread=${SIDE_IDS[2]}`);
      await waitFor(() =>
        evalIn<boolean>(`Boolean(document.querySelector(".ai-stream")?.textContent.includes("Reply 2"))`),
      );
      await folded("folded with a conversation shown");
      await shot(`ai-sidebar-row-1316-folded-${theme}-${lang}`);
      await evalIn(`document.querySelector(".ai-side-toggle").focus()`);
      await sideKey("Enter", 13, "\r");
      await waitFor(() =>
        evalIn<boolean>(
          `Boolean(document.querySelector(".ai-side")) && document.activeElement?.classList.contains("ai-side-toggle")`,
        ),
      );
      assert.equal(await evalIn<string | null>(`new URLSearchParams(location.search).get("sb")`), null);
      assert.ok(sameBox((await sideLayout(pageName)).toggle, open.toggle), `${look}: the toggle unfolded`);

      assert.deepEqual(pageErrors, [], look);
      assert.deepEqual(consoleErrors, [], look);
    }
  });

  test("a delete or an Undo the service refuses says why in a toast: a refused delete puts the conversation back in its place, a refused Undo leaves it deleted, wide and in a phone's drawer", async () => {
    assert.ok(cdp);
    const client = cdp;
    const why = "The conversations could not be saved";
    const refuse = (requestId: string, sid?: string) =>
      void client
        .send(
          "Fetch.fulfillRequest",
          {
            requestId,
            responseCode: 500,
            responseHeaders: [{ name: "Content-Type", value: "application/json" }],
            body: Buffer.from(JSON.stringify({ error: why })).toString("base64"),
          },
          sid,
        )
        .catch(() => {});
    const toast = () => evalIn<string>(`document.querySelector("#toast")?.textContent || ""`);
    const toastSays = (want: string, width: number) =>
      waitFor(async () => (await toast()) === want).catch(async () => assert.fail(`${width}: toast ${await toast()}`));
    try {
      for (const [width, height, mobile] of [
        [1316, 900, false],
        [390, 844, true],
      ] as const) {
        await setViewport(width, height, mobile);
        await seedSidebar();
        const page = `http://127.0.0.1:${pluginPort}/?view=ai&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`;
        const openList = async () => {
          await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-side-toggle"))`));
          if (!mobile) return;
          const at = await middleOf(".ai-side-toggle");
          await tapAt(at.x, at.y);
        };
        await goto(page);
        await openList();
        await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".ai-side-row").length === 10`));
        const before = await sideTitles();

        // The delete is held back until the row is seen gone, then refused.
        const held: [string, string | undefined][] = [];
        onFetchPaused = (requestId, sid) => {
          held.push([requestId, sid]);
        };
        await client.send(
          "Fetch.enable",
          { patterns: [{ urlPattern: "*format=ai-delete*", requestStage: "Request" }] },
          pageSession,
        );
        await evalIn(`${sideRow(sideTitle(3))}.querySelector(".ai-side-del").click()`);
        await waitFor(async () => !(await sideTitles()).includes(sideTitle(3)));
        await waitFor(async () => held.length > 0);
        refuse(...held[0]);
        await toastSays(`Failed to delete: ${why}`, width);
        assert.deepEqual(await sideTitles(), before, `${width}: the refused conversation is back in its place`);
        await shot(`ai-delete-refused-${width}-dark-en`);

        // A delete the service does, whose Undo it refuses: the conversation stays deleted, after a reload too.
        let restores = 0;
        onFetchPaused = (requestId, sid) => {
          restores++;
          refuse(requestId, sid);
        };
        await client.send(
          "Fetch.enable",
          { patterns: [{ urlPattern: "*format=ai-restore*", requestStage: "Request" }] },
          pageSession,
        );
        await evalIn(`${sideRow(sideTitle(4))}.querySelector(".ai-side-del").click()`);
        await waitFor(async () => !(await sideTitles()).includes(sideTitle(4)));
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#toast .toast-action"))`));
        await evalIn(`document.querySelector("#toast .toast-action").click()`);
        await toastSays(`Failed to restore: ${why}`, width);
        assert.equal(restores, 1, `${width}: one restore asked for`);
        assert.ok(!(await sideTitles()).includes(sideTitle(4)), `${width}: a refused Undo leaves it deleted`);
        await shot(`ai-restore-refused-${width}-dark-en`);
        await client.send("Fetch.disable", {}, pageSession);
        await goto(page);
        await openList();
        await waitFor(async () => (await sideTitles()).length === 9);
        assert.ok(!(await sideTitles()).includes(sideTitle(4)), `${width}: still deleted after a reload`);
      }
    } finally {
      await client.send("Fetch.disable", {}, pageSession);
      await setViewport(1280, 800, false);
    }
  });

  test("on a phone the AI page's conversations open as a drawer over the chat from a 44px button in the sub-bar, in Chinese and English, light and dark: the drawer holds the focus, its targets are 44px, and it closes on a pick, on Escape or on a tap outside", async () => {
    await setViewport(390, 844, true);
    try {
      for (const [lang, theme, tk] of SIDE_LOOKS) {
        const look = `${lang} ${theme}`;
        await seedSidebar();
        clearErrors();
        await goto(`http://127.0.0.1:${pluginPort}/?view=ai&lang=${lang}&theme=${theme}&tk=${encodeURIComponent(tk)}`);
        await waitFor(() =>
          evalIn<boolean>(
            `Boolean(document.querySelector(".ai-side-toggle")) && Boolean(document.getElementById("ai-input"))`,
          ),
        );
        const button = await evalIn<Record<string, unknown>>(`(() => {
          const b = document.querySelector(".ai-side-toggle");
          const r = b.getBoundingClientRect();
          return {
            side: Boolean(document.querySelector(".ai-side")),
            w: r.width >= 44,
            h: r.height >= 44,
            hit: document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest(".ai-side-toggle") === b,
            label: b.getAttribute("aria-label"),
            tip: b.getAttribute("title"),
            expanded: b.getAttribute("aria-expanded"),
          };
        })()`);
        const showList = said(lang, "Show the conversation list");
        assert.deepEqual(
          button,
          { side: false, w: true, h: true, hit: true, label: showList, tip: showList, expanded: "false" },
          look,
        );

        const open = async () => {
          const at = await middleOf(".ai-side-toggle");
          await tapAt(at.x, at.y);
          await waitFor(() =>
            evalIn<boolean>(
              `Boolean(document.querySelector(".ai-side-sheet[role=dialog][aria-modal=true] .ai-side-row"))`,
            ),
          );
        };
        const closedTo = (what: string) =>
          waitFor(
            () =>
              evalIn<boolean>(
                `!document.querySelector(".ai-side") && document.activeElement?.classList.contains("ai-side-toggle")`,
              ),
            6000,
          ).catch(() => assert.fail(`${look}: ${what} did not close the drawer and give the focus back`));

        await open();
        await new Promise((r) => setTimeout(r, 300));
        const drawer = await evalIn<Record<string, unknown>>(`(() => {
          const sheet = document.querySelector(".ai-side-sheet");
          const r = sheet.getBoundingClientRect();
          const small = [...sheet.querySelectorAll("button, .ai-side-search")]
            .map((el) => [el.className, el.getBoundingClientRect()])
            .filter(([, b]) => b.width < 44 || b.height < 44)
            .map(([c, b]) => c + " " + Math.round(b.width) + "x" + Math.round(b.height));
          return {
            label: sheet.getAttribute("aria-label"),
            head: [...sheet.querySelectorAll(".ai-side-head button")].map((b) => b.getAttribute("title") || b.textContent),
            inside: r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight,
            focus: sheet.contains(document.activeElement),
            small,
            overflow: document.documentElement.scrollWidth > innerWidth,
            del: getComputedStyle(sheet.querySelector(".ai-side-del")).opacity,
          };
        })()`);
        assert.deepEqual(
          drawer,
          {
            label: said(lang, "Conversations"),
            head: [said(lang, "New chat"), said(lang, "Close")],
            inside: true,
            focus: true,
            small: [],
            overflow: false,
            del: "1",
          },
          look,
        );
        await shot(`ai-sidebar-row-390-drawer-${theme}-${lang}`);
        assert.deepEqual(
          (await evalIn<string[]>(LOW_CONTRAST_TEXT)).filter((x) => x.startsWith("ai-side")),
          [],
          look,
        );

        await sideKey("Escape", 27);
        await closedTo("Escape");
        await open();
        await tapAt(380, 420);
        await closedTo("a tap outside");
        await open();
        await evalIn(`document.querySelector(".ai-side-close").click()`);
        await closedTo("Close");
        await open();
        await evalIn(`${sideRow(sideTitle(4))}.querySelector(".ai-side-pick").click()`);
        await waitFor(
          async () =>
            !(await evalIn<boolean>(`Boolean(document.querySelector(".ai-side"))`)) &&
            (await threadInUrl()) === SIDE_IDS[4],
        );
        await waitFor(() =>
          evalIn<boolean>(`Boolean(document.querySelector(".ai-stream")?.textContent.includes("Reply 4"))`),
        );
        assert.equal(
          await evalIn<string>(`document.querySelector(".ai-subbar-title").textContent`),
          sideTitle(4),
          look,
        );

        assert.deepEqual(pageErrors, [], look);
        assert.deepEqual(consoleErrors, [], look);
      }
    } finally {
      await setViewport(1280, 800, false);
    }
  });

  test("the stylesheets keep their cascade in one bundle: a phone's AI page header, narrow dashboard panel head and popup rows, the header's settings dot, the tool calls' chevron and the cooldown list", async () => {
    assert.ok(cdp);
    clearErrors();
    const theme = `lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`;
    await setViewport(390, 844, true);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, pageSession);
    try {
      await goto(`http://127.0.0.1:${pluginPort}/?view=ai&${theme}`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("ai-input"))`));
      assert.equal(
        await evalIn<string>(
          `(() => { const s = getComputedStyle(document.querySelector("header.bar")); return s.paddingLeft + " " + s.paddingRight; })()`,
        ),
        "12px 12px",
        "the AI page's header on a phone",
      );
      assert.equal(
        await evalIn<string>(`(() => {
          const panel = document.createElement("section");
          panel.className = "subscription-card ai-dash-panel span-1";
          panel.style.width = "280px";
          panel.innerHTML = '<div class="subscription-head"><b>Spend</b><span class="plan">7 days</span></div>';
          document.body.append(panel);
          const head = getComputedStyle(panel.firstElementChild);
          const out = head.flexWrap + " " + head.rowGap;
          panel.remove();
          return out;
        })()`),
        "wrap 7px",
        "a narrow dashboard panel's head on a phone",
      );
      await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&${theme}`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".kpi-card"))`));
      await evalIn(
        `[...document.querySelectorAll("button[aria-haspopup]")].find((b) => b.textContent.trim() === "Model").click()`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".pop ul.opts li"))`));
      assert.deepEqual(
        await evalIn<number[]>(
          `[...new Set([...document.querySelectorAll(".pop ul.opts li")].map((li) => li.getBoundingClientRect().height))]`,
        ),
        [38],
        "a popup's rows on a phone",
      );
    } finally {
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false }, pageSession);
    }

    await setViewport(1280, 800, false);
    await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&${theme}`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".head-global .cfg-dot"))`));
    // A tool call's row and a cooldown list as the views draw them
    const looks = await evalIn<Record<string, unknown>>(`(() => {
      const box = document.createElement("div");
      box.innerHTML =
        '<details class="ai-tool"><summary><b>Read usage</b></summary><pre class="ai-tool-body">{}</pre></details>' +
        '<details class="ai-tool" open><summary><b>Read usage</b></summary><pre class="ai-tool-body">{}</pre></details>' +
        '<span class="cooldowns"><span class="acct-chip">a</span><span class="acct-chip">b</span></span>' +
        '<i style="background: var(--amber)"></i>';
      document.body.append(box);
      const turn = (tool) => {
        const m = new DOMMatrixReadOnly(getComputedStyle(tool.querySelector("summary"), "::before").transform);
        return Math.round((Math.atan2(m.b, m.a) * 180) / Math.PI);
      };
      const [closed, open] = box.querySelectorAll(".ai-tool");
      const dot = getComputedStyle(document.querySelector(".head-global .cfg-dot"));
      const cd = getComputedStyle(box.querySelector(".cooldowns"));
      const out = {
        dot: [dot.position, dot.width, dot.height, dot.borderRadius],
        amber: dot.backgroundColor === getComputedStyle(box.querySelector("i")).backgroundColor,
        chevron: [turn(closed), turn(open)],
        cooldowns: [cd.display, cd.flexWrap, cd.columnGap],
      };
      box.remove();
      return out;
    })()`);
    assert.deepEqual(looks, {
      dot: ["absolute", "5px", "5px", "999px"],
      amber: true,
      chevron: [-45, 45],
      cooldowns: ["flex", "wrap", "6px"],
    });
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("the stylesheets keep their cascade in one bundle: a phone's AI page header, narrow dashboard panel head and popup rows, the header's settings dot, the tool calls' chevron and the cooldown list", async () => {
    assert.ok(cdp);
    clearErrors();
    const theme = `lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`;
    await setViewport(390, 844, true);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, pageSession);
    try {
      await goto(`http://127.0.0.1:${pluginPort}/?view=ai&${theme}`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("ai-input"))`));
      assert.equal(
        await evalIn<string>(
          `(() => { const s = getComputedStyle(document.querySelector("header.bar")); return s.paddingLeft + " " + s.paddingRight; })()`,
        ),
        "12px 12px",
        "the AI page's header on a phone",
      );
      assert.equal(
        await evalIn<string>(`(() => {
          const panel = document.createElement("section");
          panel.className = "subscription-card ai-dash-panel span-1";
          panel.style.width = "280px";
          panel.innerHTML = '<div class="subscription-head"><b>Spend</b><span class="plan">7 days</span></div>';
          document.body.append(panel);
          const head = getComputedStyle(panel.firstElementChild);
          const out = head.flexWrap + " " + head.rowGap;
          panel.remove();
          return out;
        })()`),
        "wrap 7px",
        "a narrow dashboard panel's head on a phone",
      );
      await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&${theme}`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".kpi-card"))`));
      await evalIn(
        `[...document.querySelectorAll("button[aria-haspopup]")].find((b) => b.textContent.trim() === "Model").click()`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".pop ul.opts li"))`));
      assert.deepEqual(
        await evalIn<number[]>(
          `[...new Set([...document.querySelectorAll(".pop ul.opts li")].map((li) => li.getBoundingClientRect().height))]`,
        ),
        [38],
        "a popup's rows on a phone",
      );
    } finally {
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false }, pageSession);
    }

    await setViewport(1280, 800, false);
    await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&${theme}`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".head-global .cfg-dot"))`));
    // A tool call's row and a cooldown list as the views draw them
    const looks = await evalIn<Record<string, unknown>>(`(() => {
      const box = document.createElement("div");
      box.innerHTML =
        '<details class="ai-tool"><summary><b>Read usage</b></summary><pre class="ai-tool-body">{}</pre></details>' +
        '<details class="ai-tool" open><summary><b>Read usage</b></summary><pre class="ai-tool-body">{}</pre></details>' +
        '<span class="cooldowns"><span class="acct-chip">a</span><span class="acct-chip">b</span></span>' +
        '<i style="background: var(--amber)"></i>';
      document.body.append(box);
      const turn = (tool) => {
        const m = new DOMMatrixReadOnly(getComputedStyle(tool.querySelector("summary"), "::before").transform);
        return Math.round((Math.atan2(m.b, m.a) * 180) / Math.PI);
      };
      const [closed, open] = box.querySelectorAll(".ai-tool");
      const dot = getComputedStyle(document.querySelector(".head-global .cfg-dot"));
      const cd = getComputedStyle(box.querySelector(".cooldowns"));
      const out = {
        dot: [dot.position, dot.width, dot.height, dot.borderRadius],
        amber: dot.backgroundColor === getComputedStyle(box.querySelector("i")).backgroundColor,
        chevron: [turn(closed), turn(open)],
        cooldowns: [cd.display, cd.flexWrap, cd.columnGap],
      };
      box.remove();
      return out;
    })()`);
    assert.deepEqual(looks, {
      dot: ["absolute", "5px", "5px", "999px"],
      amber: true,
      chevron: [-45, 45],
      cooldowns: ["flex", "wrap", "6px"],
    });
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("a table's first column stays in the flow until the table scrolls sideways, then holds the box's left edge from the frame of that scroll on, its header copy's too", async () => {
    await setViewport(820, 800, false);
    clearErrors();
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=analysis&period=7d&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .tbl > .tbl-head"))`));
    // Whatever the data, a table wider than its card
    await evalIn(`document.querySelector(".view-stage .tbl > .scroll > table").style.minWidth = "1400px"`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .tbl.wide > .hscroll"))`));
    // The first cells of the rows and of the header copy: how they are placed, and how far from the box's left edge
    const firsts = `(() => {
      const tbl = document.querySelector(".view-stage .tbl.wide");
      const box = tbl.querySelector(":scope > .scroll");
      const cells = [
        ...box.querySelectorAll(":scope > table > * > tr:not(.sub, .empty-row) > :first-child"),
        tbl.querySelector(":scope > .tbl-head thead tr > :first-child"),
      ];
      const edge = box.getBoundingClientRect().left;
      return {
        moreLeft: tbl.classList.contains("more-left"),
        position: [...new Set(cells.map((c) => getComputedStyle(c).position))],
        offset: [...new Set(cells.map((c) => Math.round(c.getBoundingClientRect().left - edge)))],
      };
    })()`;
    const inFlow = { moreLeft: false, position: ["static"], offset: [0] };
    const held = { moreLeft: true, position: ["sticky"], offset: [0] };
    assert.deepEqual(await evalIn(firsts), inFlow);
    // Taken in the first frame after a scroll, before the page renders again. The scroll waits two frames for the
    // header copy and the bar to have followed the last one.
    const afterScroll = (scroller: string, x: number) =>
      evalIn(`new Promise((done) => {
        requestAnimationFrame(() => requestAnimationFrame(() => {
          document.querySelector(${JSON.stringify(scroller)}).scrollLeft = ${x};
          requestAnimationFrame(() => done(${firsts}));
        }));
      })`);
    assert.deepEqual(await afterScroll(".view-stage .tbl.wide > .scroll", 240), held, "scrolled in its box");
    assert.deepEqual(await afterScroll(".view-stage .tbl.wide > .scroll", 0), inFlow, "scrolled back");
    assert.deepEqual(await afterScroll(".view-stage .tbl.wide > .hscroll", 240), held, "scrolled by the window's bar");
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  const darkTheme = `lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`;

  /** Sends `text` in a new chat on the AI page at 1280px and waits for the reply to hold `done`; returns its thread. */
  const askAiPage = async (text: string, done: string): Promise<string> => {
    await setViewport(1280, 900, false);
    await goto(`http://127.0.0.1:${pluginPort}/?view=ai&${darkTheme}`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("ai-input"))`));
    const newChat = await evalIn<boolean>(`(() => {
      const btn = [...document.querySelectorAll(".ai-subbar button")].find((b) => b.textContent.includes("New chat"));
      btn?.click();
      return Boolean(btn);
    })()`);
    if (newChat) await waitFor(() => evalIn<boolean>(`!document.querySelector(".ai-stream .ai-msg-bot")`));
    await evalIn(`(() => {
      const box = document.getElementById("ai-input");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, ${JSON.stringify(text)});
      box.dispatchEvent(new Event("input", { bubbles: true }));
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    })()`);
    await waitFor(
      () =>
        evalIn<boolean>(
          `Boolean(document.querySelector(".ai-stream")?.textContent.includes(${JSON.stringify(done)}) && document.querySelector("[data-ai-send]"))`,
        ),
      8000,
    );
    return waitFor(() => evalIn<string>(`new URLSearchParams(location.search).get("thread") || ""`));
  };

  let spansThread = "";
  /** The thread whose reply is E2E_SPANS_DASHBOARD, made on first use. */
  const spansDashboard = async (): Promise<string> => {
    spansThread ||= await askAiPage("draw a dashboard of odd spans", "The dashboard shows the day.");
    return spansThread;
  };

  /** Opens the spans dashboard's thread on the AI page at `width`, or in the dock over Usage at 1280px. */
  const openSpans = async (where: "page" | "dock", width = 1280): Promise<string> => {
    const thread = await spansDashboard();
    await setViewport(width, 900, false);
    if (where === "page") {
      await goto(`http://127.0.0.1:${pluginPort}/?view=ai&thread=${thread}&${darkTheme}`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-stream .ai-dash .ai-vis-trend svg"))`));
    } else {
      await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&coai=1&thread=${thread}&${darkTheme}`);
      await waitFor(() =>
        evalIn<boolean>(
          `Boolean(document.querySelector(".coai-body .ai-dash .ai-vis-trend svg")) && document.getElementById("coai-win").getAnimations().length === 0`,
        ),
      );
    }
    const scope = where === "page" ? ".ai-stream" : ".coai-body";
    await dashSettled(scope);
    // The trend measures its box and its labels once the layout settles.
    await new Promise((r) => setTimeout(r, 200));
    return scope;
  };

  type AxisLabel = { text: string; left: number; right: number; top: number };
  /** The trend's axis labels in `scope` (y: right-aligned, x: centred), with their box and the trend's box. */
  const trendLabels = (scope: string) =>
    evalIn<{ box: { left: number; right: number }; y: AxisLabel[]; x: AxisLabel[] }>(`(() => {
      const trend = document.querySelector(${JSON.stringify(`${scope} .ai-dash .ai-vis-trend`)});
      const rectOf = (t) => {
        const r = t.getBoundingClientRect();
        return { text: t.textContent, left: r.left, right: r.right, top: r.top };
      };
      const texts = [...trend.querySelectorAll("svg text")];
      const b = trend.getBoundingClientRect();
      return {
        box: { left: b.left, right: b.right },
        y: texts.filter((t) => t.getAttribute("text-anchor") === "end").map(rectOf).sort((a, b) => a.top - b.top),
        x: texts.filter((t) => t.getAttribute("text-anchor") === "middle").map(rectOf).sort((a, b) => a.left - b.left),
      };
    })()`);

  test("a dashboard trend topping $1,121.80 shows its top axis label whole, in its own box, on the AI page and in the dock", async () => {
    clearErrors();
    for (const where of ["page", "dock"] as const) {
      const scope = await openSpans(where);
      const { box, y } = await trendLabels(scope);
      assert.equal(y.length, 3, where);
      for (const label of y) {
        assert.ok(
          label.left >= box.left - 0.5 && label.right <= box.right + 0.5,
          `${where}: ${label.text} at ${label.left}-${label.right} in a box at ${box.left}-${box.right}`,
        );
      }
      assert.equal(y[0].text, "$1.2K", `${where}: the top label is short`);
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("a dashboard trend's date labels never overlap in the dock, at any width, and keep the first and last date", async () => {
    clearErrors();
    const scope = await openSpans("dock");
    const dates = E2E_SPANS_DASHBOARD.panels[0].items.map((x) => x.label);
    for (const width of [0, 240, 280, 320, 360, 400, 440, 500]) {
      if (width) {
        await evalIn(`document.querySelector(${JSON.stringify(`${scope} .ai-dash`)}).style.width = "${width}px"`);
        await new Promise((r) => setTimeout(r, 150));
      }
      const { box, x } = await trendLabels(scope);
      const where = width ? `a dashboard ${width}px wide` : "the dock as it opens";
      assert.equal(x[0]?.text, dates[0], `${where}: the first date`);
      assert.equal(x.at(-1)?.text, dates.at(-1), `${where}: the last date`);
      for (let i = 1; i < x.length; i++) {
        assert.ok(x[i].left >= x[i - 1].right, `${where}: ${x[i - 1].text} and ${x[i].text} overlap`);
      }
      assert.ok(
        x[0].left >= box.left - 0.5 && x.at(-1)!.right <= box.right + 0.5,
        `${where}: a date outside the chart`,
      );
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("a bold run holding code shows the code as code, without its backticks, and model text in it stays text", async () => {
    clearErrors();
    await askAiPage("answer with code in bold", "first, then");
    const bold = await evalIn<{ text: string; code: string[]; tags: string[] }[]>(`(() => {
      const msg = [...document.querySelectorAll(".ai-stream .ai-msg-bot")].pop();
      return [...msg.querySelectorAll("strong")].map((s) => ({
        text: s.textContent,
        code: [...s.querySelectorAll("code")].map((c) => c.textContent),
        tags: [...s.querySelectorAll("*")].map((e) => e.tagName.toLowerCase()),
      }));
    })()`);
    assert.deepEqual(bold, [
      { text: "the npm run check script", code: ["npm run check"], tags: ["code"] },
      { text: "<b>x</b> and y", code: ["<b>x</b>", "y"], tags: ["code", "code"] },
    ]);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("a reply's tables on a phone, light and dark, in Chinese and English: long cells wrap so the table fits, figures keep one line, a table too wide fades where it scrolls, and text keeps its size on iOS", async () => {
    clearErrors();
    const thread = await askAiPage("answer with tables", "Tables end here.");
    for (const lang of ["zh", "en"]) {
      for (const theme of ["light", "dark"]) {
        const where = `${lang} ${theme}`;
        await setViewport(390, 844, true);
        const tk = encodeURIComponent(theme === "dark" ? DARK_TK : LIGHT_TK);
        await goto(`http://127.0.0.1:${pluginPort}/?view=ai&thread=${thread}&lang=${lang}&theme=${theme}&tk=${tk}`);
        await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".ai-stream .ai-output table").length === 2`));
        // A table scrolls in its own box or in the box around it; either is the box its reader sees.
        const read = () =>
          evalIn<{
            adjust: string;
            page: number;
            view: number;
            tables: {
              box: string;
              fits: boolean;
              fade: string;
              cells: { text: string; size: string; cut: boolean }[];
              code: string[];
              figures: { text: string; lines: number }[];
            }[];
          }>(`(() => {
            const root = getComputedStyle(document.documentElement);
            const lines = (el) => {
              const r = document.createRange();
              r.selectNodeContents(el);
              return new Set([...r.getClientRects()].map((x) => Math.round(x.top))).size;
            };
            return {
              adjust: root.webkitTextSizeAdjust ?? root.textSizeAdjust,
              page: document.documentElement.scrollWidth,
              view: innerWidth,
              tables: [...document.querySelectorAll(".ai-stream .ai-output table")].map((t) => {
                const box = t.parentElement;
                return {
                  box: box.className,
                  fits: t.scrollWidth <= t.clientWidth + 1 && box.scrollWidth <= box.clientWidth + 1,
                  fade: getComputedStyle(box).maskImage,
                  cells: [...t.querySelectorAll("td")].map((td) => ({
                    text: td.textContent,
                    size: getComputedStyle(td).fontSize,
                    cut: td.scrollWidth > td.clientWidth + 1,
                  })),
                  code: [...t.querySelectorAll("td code")].map((c) => getComputedStyle(c).fontSize),
                  figures: [...t.querySelectorAll("tbody td:nth-child(2), tbody td:nth-child(3)")].map((td) => ({
                    text: td.textContent,
                    lines: lines(td),
                  })),
                };
              }),
            };
          })()`);
        const m = await read();
        // iOS WebKit enlarges text in a block wider than the screen unless the page turns that off; Chrome never does.
        assert.equal(m.adjust, "100%", `${where}: the page's text size adjustment`);
        assert.ok(m.page <= m.view, `${where}: the page is ${m.page}px wide on a ${m.view}px screen`);
        const [causes, hours] = m.tables;
        assert.ok(causes.fits, `${where}: the causes table scrolls (${causes.box})`);
        assert.ok(!/more-/.test(causes.box), `${where}: the causes table fades though it fits (${causes.box})`);
        for (const table of m.tables) {
          for (const c of table.cells) {
            assert.equal(c.size, "12px", `${where}: ${c.text}`);
            assert.ok(!c.cut, `${where}: ${c.text} is cut`);
          }
          for (const size of table.code) assert.equal(size, "11.5px", `${where}: code in a cell`);
        }
        for (const f of causes.figures) assert.equal(f.lines, 1, `${where}: ${f.text} on ${f.lines} lines`);
        assert.ok(!hours.fits, `${where}: the table of ten columns fits a phone`);
        assert.match(hours.box, /\bmore-right\b/, `${where}: the wide table's right edge`);
        assert.notEqual(hours.fade, "none", `${where}: the wide table does not fade on its right`);
        await evalIn(`(() => {
          const box = document.querySelectorAll(".ai-stream .ai-output table")[1].parentElement;
          box.scrollLeft = box.scrollWidth;
        })()`);
        await waitFor(async () => {
          const box = (await read()).tables[1].box;
          return /\bmore-left\b/.test(box) && !/\bmore-right\b/.test(box);
        });
      }
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("dashboard panels keep their order and fill their rows: spans 3+3 and 3+2+1+2 widen each row's last panel, at 12 and at 6 columns", async () => {
    clearErrors();
    for (const [width, cols] of [
      [1280, 12],
      [820, 6],
    ] as const) {
      await openSpans("page", width);
      const l = await evalIn<{
        cols: number;
        grid: { left: number; right: number };
        panels: { title: string; left: number; right: number; top: number }[];
      }>(`(() => {
        const grid = document.querySelector(".ai-stream .ai-dash-grid");
        const g = grid.getBoundingClientRect();
        return {
          cols: Number(grid.dataset.cols),
          grid: { left: g.left, right: g.right },
          panels: [...grid.children].map((p) => {
            const r = p.getBoundingClientRect();
            return { title: p.querySelector(".subscription-head b").textContent, left: r.left, right: r.right, top: r.top };
          }),
        };
      })()`);
      assert.equal(l.cols, cols, `${width}px`);
      const rows: (typeof l.panels)[] = [];
      for (const p of l.panels) {
        const row = rows.at(-1);
        if (row && Math.abs(row[0].top - p.top) < 1) {
          assert.ok(p.left > row.at(-1)!.right, `${width}px: ${p.title} follows ${row.at(-1)!.title} in its row`);
          row.push(p);
        } else {
          if (row) assert.ok(p.top > row[0].top, `${width}px: ${p.title} comes after the row before it`);
          rows.push([p]);
        }
      }
      for (const row of rows) {
        const names = row.map((p) => p.title).join(" + ");
        assert.ok(Math.abs(row[0].left - l.grid.left) < 1, `${width}px: ${names} starts at the grid's left`);
        assert.ok(Math.abs(row.at(-1)!.right - l.grid.right) < 1, `${width}px: ${names} reaches the grid's right`);
      }
      if (cols === 12) {
        assert.deepEqual(
          rows.map((row) => row.map((p) => p.title)),
          [
            ["Daily spend"],
            ["Spend by gateway key"],
            ["Failures by account"],
            ["Spend by model", "Account quotas"],
            ["Key figures"],
          ],
        );
      }
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("live traffic's time column is as wide as records', with no blank space before the time, and names the key and agent as the records do", async () => {
    assert.ok(magpieStub);
    clearErrors();
    const now = Date.now();
    magpieStub.routes = Array.from({ length: 3 }, (_, i) => ({
      id: 9800 + i,
      time: new Date(now - (3 - i) * 40_000).toISOString(),
      done: true,
      status: 200,
      ms: 4200,
      agent: "claude",
      model: "claude-opus-5-5",
      provider: "anthropic",
      order: [{ provider: "anthropic", who: "acct-alpha@example.com", used: 12 }],
    }));
    try {
      await setViewport(1280, 900, false);
      /** The time column of the shown table: its width, the blank space before its caret, and its alignment. */
      const timeColumn = async (mode: string) => {
        await goto(`http://127.0.0.1:${pluginPort}/?view=requests&period=7d&mode=${mode}&${darkTheme}`);
        await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".view-stage tr.req-row").length >= 3`));
        return evalIn<{ width: number; blank: number; align: string; caret: number }>(`(() => {
          const table = document.querySelector(".view-stage tr.req-row").closest("table");
          const cell = table.querySelector("tr.req-row > td");
          const c = cell.getBoundingClientRect();
          const caret = cell.firstElementChild.getBoundingClientRect();
          return {
            width: Math.round(c.width),
            blank: Math.round(caret.left - c.left - parseFloat(getComputedStyle(cell).paddingLeft)),
            align: getComputedStyle(cell).textAlign,
            caret: Math.round(caret.left - table.getBoundingClientRect().left),
          };
        })()`);
      };
      const records = await timeColumn("records");
      const live = await timeColumn("live");
      assert.ok(live.blank <= 4, `live: ${JSON.stringify(live)}`);
      assert.ok(
        Math.abs(live.width - records.width) <= 1,
        `live ${JSON.stringify(live)}, records ${JSON.stringify(records)}`,
      );
      assert.equal(live.align, records.align);
      assert.equal(live.caret, records.caret);
      const names = await evalIn<string[][]>(
        `[...document.querySelectorAll(".view-stage tr.req-row")].map((tr) => [...tr.children[2].querySelectorAll("div")].map((d) => d.textContent))`,
      );
      assert.deepEqual(names, Array(3).fill(["(no gateway key)", "Claude Code"]));
      assert.deepEqual(pageErrors, []);
    } finally {
      magpieStub.routes = [];
    }
  });
  test("on a phone a stuck first column covers the box's padding beside it with its row's shade, and holds its place at rest", async () => {
    assert.ok(cdp);
    await setViewport(390, 844, true);
    clearErrors();
    await goto(`http://127.0.0.1:${pluginPort}/?view=requests&period=7d&mode=records&${darkTheme}`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .tbl > .tbl-head"))`));
    // Whatever the data, a table wider than its card
    await evalIn(`document.querySelector(".view-stage .tbl > .scroll > table").style.minWidth = "1400px"`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .tbl.wide > .hscroll"))`));
    await evalIn(
      `window.scrollTo(0, document.querySelector(".view-stage .tbl.wide").getBoundingClientRect().top + scrollY - 120)`,
    );
    // Each shown row's first cell, the header copy's too: how far from the box's left edge, what shows in the box's
    // padding beside it, and whether the shade there is the cell's
    const firsts = `(() => {
      const tbl = document.querySelector(".view-stage .tbl.wide");
      const box = tbl.querySelector(":scope > .scroll");
      const b = box.getBoundingClientRect();
      const pad = parseFloat(getComputedStyle(box).paddingLeft);
      const cells = [
        ...box.querySelectorAll(":scope > table > tbody > tr:not(.sub, .empty-row) > :first-child"),
        tbl.querySelector(":scope > .tbl-head thead tr > :first-child"),
      ].filter((c) => {
        const r = c.getBoundingClientRect();
        return r.top >= 0 && r.bottom <= innerHeight;
      });
      return {
        pad,
        moreLeft: tbl.classList.contains("more-left"),
        offset: [...new Set(cells.map((c) => Math.round(c.getBoundingClientRect().left - b.left)))],
        strip: [...new Set(cells.map((c) => {
          const r = c.getBoundingClientRect();
          const hit = document.elementFromPoint(b.left + pad / 2, r.top + r.height / 2);
          return c === hit || c.contains(hit) ? "its first cell" : (hit?.tagName || "") + "." + (hit?.className || "");
        }))],
        shade: [...new Set(cells.map((c) => getComputedStyle(c, "::before").backgroundColor === getComputedStyle(c).backgroundColor))],
      };
    })()`;
    const atRest = await evalIn<{ pad: number; moreLeft: boolean; offset: number[] }>(firsts);
    assert.equal(atRest.pad, 4, "the box's side padding on a phone");
    assert.deepEqual([atRest.moreLeft, atRest.offset], [false, [4]], "at rest");
    await evalIn(`document.querySelector(".view-stage .tbl.wide > .scroll").scrollLeft = 240`);
    await waitFor(() =>
      evalIn<boolean>(`document.querySelector(".view-stage .tbl.wide").classList.contains("more-left")`),
    );
    assert.deepEqual(await evalIn(firsts), {
      pad: 4,
      moreLeft: true,
      offset: [4],
      strip: ["its first cell"],
      shade: [true],
    });
    // A hovered row's shade and a picked row's reach the padding as well
    const shadeOf = (row: string) =>
      evalIn<{ strip: string; cell: string; plain: string }>(`(() => {
        const c = ${row}.firstElementChild;
        const rows = [...document.querySelectorAll(".view-stage .tbl.wide > .scroll tr.req-row")];
        return {
          strip: getComputedStyle(c, "::before").backgroundColor,
          cell: getComputedStyle(c).backgroundColor,
          plain: getComputedStyle(rows[2].firstElementChild).backgroundColor,
        };
      })()`);
    const second = `document.querySelectorAll(".view-stage .tbl.wide > .scroll tr.req-row")[1]`;
    const y = await evalIn<number>(
      `(() => { const r = ${second}.getBoundingClientRect(); return r.top + r.height / 2; })()`,
    );
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 200, y }, pageSession);
    const hovered = await shadeOf(second);
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 }, pageSession);
    await evalIn(`document.querySelector(".view-stage .tbl.wide > .scroll tr.req-row").click()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage tr.req-row.picked"))`));
    const picked = await shadeOf(`document.querySelector(".view-stage tr.req-row.picked")`);
    for (const [name, x] of [
      ["hovered", hovered],
      ["picked", picked],
    ] as const) {
      assert.equal(x.strip, x.cell, `a ${name} row's shade beside its first cell: ${JSON.stringify(x)}`);
      assert.notEqual(x.cell, x.plain, `a ${name} row has a shade of its own: ${JSON.stringify(x)}`);
    }
    await evalIn(`document.querySelector(".view-stage .tbl.wide > .scroll").scrollLeft = 0`);
    await waitFor(() =>
      evalIn<boolean>(`!document.querySelector(".view-stage .tbl.wide").classList.contains("more-left")`),
    );
    assert.deepEqual(
      await evalIn(`(() => {
        const c = document.querySelector(".view-stage .tbl.wide > .scroll tr.req-row > :first-child");
        return [getComputedStyle(c).position, getComputedStyle(c, "::before").content];
      })()`),
      ["static", "none"],
      "back at rest the column is in the flow again",
    );
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("on a phone the stacked bar charts of Usage and Failures keep their x labels inside the chart at every width", async () => {
    await setViewport(390, 844, true);
    clearErrors();
    for (const [view, chart] of [
      ["usage", "#trend"],
      ["anomalies", "#fail-trend"],
    ]) {
      // 21 hourly columns: at a phone's width the last one is labelled
      await goto(`http://127.0.0.1:${pluginPort}/?view=${view}&period=hours&hours=20&${darkTheme}`);
      await waitFor(() =>
        evalIn<boolean>(`Boolean(document.querySelector("${chart} > svg text[text-anchor=middle]"))`),
      );
      for (const width of [0, ...Array.from({ length: 26 }, (_, i) => 320 + i * 4)]) {
        if (width) {
          await evalIn(`document.querySelector("${chart}").style.width = "${width}px"`);
          await new Promise((r) => setTimeout(r, 60));
        }
        const out = await evalIn<string[]>(`(() => {
          const svg = document.querySelector("${chart} > svg");
          const s = svg.getBoundingClientRect();
          return [...svg.querySelectorAll("text[text-anchor=middle]")]
            .map((t) => ({ text: t.textContent, r: t.getBoundingClientRect() }))
            .filter(({ r }) => r.left < s.left - 0.5 || r.right > s.right + 0.5)
            .map(({ text, r }) => text + " at " + r.left.toFixed(1) + "-" + r.right.toFixed(1) + " in " + s.left.toFixed(1) + "-" + s.right.toFixed(1));
        })()`);
        assert.deepEqual(out, [], `${view}, a chart ${width || "as laid out"}${width ? "px wide" : ""}`);
      }
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("a key's total limit, which never resets, forecasts when it runs out without speaking of a reset", async () => {
    assert.ok(magpieStub);
    await setViewport(1280, 900, false);
    clearErrors();
    magpieStub.hasAdmin = true;
    magpieStub.totalLimit = true;
    try {
      // A key's forecasts, read in its open panel. A range no other test reads the accounts in: the service keeps a
      // view it built for a while, and the stub never says that its keys changed
      const forecastsOf = async (id: string): Promise<string[]> => {
        await goto(
          `http://127.0.0.1:${pluginPort}/?view=accounts&period=hours&hours=47&row=${encodeURIComponent(`k:${id}`)}&${darkTheme}`,
        );
        await waitFor(() =>
          evalIn<boolean>(`document.querySelectorAll(".view-stage .acct-panel .aa-forecast").length >= 2`),
        );
        return evalIn<string[]>(
          `[...document.querySelectorAll(".view-stage .acct-panel .aa-forecast")].map((f) => f.textContent)`,
        );
      };
      const beta = await forecastsOf("k2");
      assert.match(beta[0] || "", /^Runs out .+ at the pace so far$/, JSON.stringify(beta));
      assert.match(beta[1] || "", /^Tokens run out .+ at the pace so far$/, JSON.stringify(beta));
      const alpha = await forecastsOf("k1");
      assert.ok(
        alpha.every((x) => x.endsWith(", before it resets")),
        `a daily limit still runs out before its reset: ${JSON.stringify(alpha)}`,
      );
    } finally {
      magpieStub.hasAdmin = false;
      magpieStub.totalLimit = false;
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });
  test("a dashboard trend's axis tops at a round value with its middle tick on a round value, and its bars keep the ticks' scale", async () => {
    clearErrors();
    for (const where of ["page", "dock"] as const) {
      const scope = await openSpans(where);
      const axis = await evalIn<{ labels: string[]; grid: number[]; bars: { y: number; h: number }[] }>(`(() => {
        const svg = document.querySelector(${JSON.stringify(`${scope} .ai-dash .ai-vis-trend > svg`)});
        return {
          labels: [...svg.querySelectorAll("text[text-anchor=end]")].map((t) => t.textContent),
          grid: [...svg.querySelectorAll("line")].map((l) => Number(l.getAttribute("y1"))),
          bars: [...svg.querySelectorAll("rect")].map((r) => ({ y: Number(r.getAttribute("y")), h: Number(r.getAttribute("height")) })),
        };
      })()`);
      assert.deepEqual(axis.labels, ["$0", "$600", "$1.2K"], where);
      const [bottom, middle, top] = axis.grid;
      assert.ok(Math.abs(bottom - middle - (middle - top)) < 0.01, `${where}: ticks evenly apart: ${axis.grid}`);
      const values = E2E_SPANS_DASHBOARD.panels[0].items.map((x) => ("value" in x ? x.value : 0));
      assert.equal(axis.bars.length, values.length, where);
      values.forEach((v, i) => {
        const expected = (v / 1200) * (bottom - top);
        assert.ok(
          Math.abs(axis.bars[i].h - expected) < 0.1,
          `${where}: bar ${i} of ${v} is ${axis.bars[i].h} tall, not ${expected}`,
        );
        assert.ok(Math.abs(axis.bars[i].y + axis.bars[i].h - bottom) < 0.1, `${where}: bar ${i} stands on the axis`);
      });
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("a donut draws each slice as one open arc with the same gap between every two, one too small to see a pixel long, and each where it can be pointed at", async () => {
    assert.ok(cdp);
    clearErrors();
    const items = E2E_SPANS_DASHBOARD.panels[3].items.map((x) => ({
      label: x.label,
      value: "value" in x ? x.value : 0,
    }));
    const sum = items.reduce((s, x) => s + x.value, 0);
    const turn = 2 * Math.PI;
    // Angles of the gap between two slices and of the least a slice shows, on a ring of radius 48
    const gap = 1.5 / 48;
    const least = 1 / 48;
    const tiny = items.map((x) => (x.value / sum) * (turn - items.length * gap) < least);
    const big = items.reduce((s, x, i) => (tiny[i] ? s : s + x.value), 0);
    const room = turn - items.length * gap - tiny.filter(Boolean).length * least;
    assert.deepEqual(tiny, [false, false, true, true, true]);
    for (const where of ["page", "dock"] as const) {
      const scope = await openSpans(where);
      const ring = await evalIn<{ paths: string[]; dashed: number; legend: number; x: number; y: number }>(`(() => {
        const svg = document.querySelector(${JSON.stringify(`${scope} .ai-dash .ai-vis-donut > svg`)});
        svg.scrollIntoView({ block: "center" });
        const r = svg.getBoundingClientRect();
        return {
          paths: [...svg.querySelectorAll("path")].map((p) => p.getAttribute("d")),
          dashed: svg.querySelectorAll("[stroke-dasharray]").length,
          legend: svg.parentElement.querySelectorAll(".ai-vis-leg-row").length,
          x: r.left,
          y: r.top,
        };
      })()`);
      assert.equal(ring.dashed, 0, `${where}: no dashed ring`);
      assert.equal(ring.legend, items.length, `${where}: a legend row for each slice`);
      assert.equal(ring.paths.length, items.length, `${where}: ${JSON.stringify(ring.paths)}`);
      // Each path: one arc clockwise; its ends as angles clockwise from the top
      const angle = (x: number, y: number) => (Math.atan2(x - 64, 64 - y) + turn) % turn;
      const arcs = ring.paths.map((d) => {
        const m = d.match(/^M (\S+) (\S+) A 48 48 0 ([01]) 1 (\S+) (\S+)$/);
        assert.ok(m, `${where}: ${d} is one clockwise arc`);
        return { from: angle(Number(m[1]), Number(m[2])), to: angle(Number(m[4]), Number(m[5])), large: m[3] === "1" };
      });
      const gaps = arcs.map((a, i) => (arcs[(i + 1) % arcs.length].from - a.to + turn) % turn);
      for (const g of gaps) assert.ok(Math.abs(g - gap) < 0.002, `${where}: gaps ${gaps.map((x) => x.toFixed(4))}`);
      // The slices too small to see take the least; the others share what is left of the ring in proportion
      const sweeps = arcs.map((a) => (a.to - a.from + turn) % turn);
      sweeps.forEach((sweep, i) => {
        const expected = tiny[i] ? least : (items[i].value / big) * room;
        assert.ok(Math.abs(sweep - expected) < 0.002, `${where}: slice ${i} sweeps ${sweep}, not ${expected}`);
        assert.equal(arcs[i].large, sweep > Math.PI, `${where}: slice ${i}'s large-arc flag`);
      });
      // The pointer on the middle of a slice's arc hovers that slice, whose name and value the panel's head shows
      for (const [i, a] of arcs.entries()) {
        const mid = a.from + sweeps[i] / 2;
        const x = ring.x + 64 + 48 * Math.sin(mid);
        const y = ring.y + 64 - 48 * Math.cos(mid);
        await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, pageSession);
        await waitFor(
          () =>
            evalIn<boolean>(`(() => {
              const panel = document.querySelector(${JSON.stringify(`${scope} .ai-dash .ai-vis-donut`)}).closest(".ai-dash-panel");
              return panel.querySelector(".subscription-head .plan")?.textContent.startsWith(${JSON.stringify(`${items[i].label} · `)});
            })()`),
          2000,
        ).catch(() => assert.fail(`${where}: the pointer on slice ${i} (${items[i].label}) hovers it`));
      }
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 }, pageSession);
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("requests arriving today reach the date picker's today while the days' version stays the same: a poll's answer leaves the days out and carries today's entry", async () => {
    assert.ok(ledger);
    const l = ledger;
    await setViewport(1280, 800, false);
    clearErrors();
    const now = Date.now();
    const today = l.date(0, now);
    // Within today even just after midnight.
    const t = Math.max(now - 60_000, dayStart(today, l.clock));
    const row = (route_id: number) => ({ ...makeMockRows()[0], t: new Date(t).toISOString(), route_id });
    const todayOf = () => dayOptions(l).find((d) => d.date === today);
    const shown = (d: { cost: number; calls: number } | undefined) =>
      d ? `${fmtMoney(d.cost)} · ×${fmtCount(d.calls)}` : "";
    const cell = `(document.querySelector(".range-menu .rm-day.today")?.title || "")`;
    const openPicker = async () => {
      await evalIn(`document.querySelector(".view-bar .range-opt").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".range-menu .rm-day.today"))`));
    };
    try {
      // Today has an entry before the page loads, so the request added later changes only its figures.
      l.merge([row(9810)]);
      const before = todayOf();
      assert.ok(before);
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-bar .range-opt"))`));
      await openPicker();
      assert.equal(await evalIn<string>(cell), shown(before));
      await evalIn(
        `(document.activeElement || document).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`,
      );
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".range-menu")`));
      await evalIn(`(() => {
        window.__answers = [];
        const fetch = window.fetch;
        window.fetch = (url, init) =>
          fetch(url, init).then((res) => {
            const q = new URL(String(url), location.href).searchParams;
            if (q.get("format") === "json")
              res.clone().json().then(
                (body) => window.__answers.push({ dv: Boolean(q.get("dv")), days: "days" in body, today: body.today ?? null }),
                () => {},
              );
            return res;
          });
      })()`);

      l.merge([row(9811)]);
      const after = todayOf();
      assert.equal(after?.calls, before.calls + 1);
      await waitFor(() => evalIn<boolean>(`window.__answers.length > 0`), 20_000);
      assert.deepEqual(await evalIn(`window.__answers[0]`), { dv: true, days: false, today: after });
      await openPicker();
      await waitFor(() => evalIn<boolean>(`${cell} === ${JSON.stringify(shown(after))}`), 3000).catch(() =>
        assert.fail(`today's cell shows ${shown(after)}`),
      );
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      const tb = l.rows;
      l.drop(t, t + 1, (i) => tb.routeId[i] === 9810 || tb.routeId[i] === 9811);
    }
  });

  /** `promise`, or a failure naming `what` once `ms` pass without it settling. */
  const within = async <T>(promise: Promise<T>, ms: number, what: string): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what}: no answer in ${ms}ms`)), ms);
    });
    try {
      return await Promise.race([promise, late]);
    } finally {
      clearTimeout(timer);
    }
  };
  /** One touch event. Chrome answers it once the page has handled it, which a page that draws no frame never does. */
  const touch = (type: string, touchPoints: { x: number; y: number }[]) => {
    assert.ok(cdp);
    return within(
      cdp.send("Input.dispatchTouchEvent", { type, touchPoints }, pageSession),
      5000,
      `Input.dispatchTouchEvent ${type}`,
    );
  };
  /** A finger's tap at (x, y) with touch emulation on; `hold` keeps the finger down that long first, in ms. */
  const tap = async (x: number, y: number, hold = 0): Promise<void> => {
    await touch("touchStart", [{ x, y }]);
    if (hold) await new Promise((r) => setTimeout(r, hold));
    await touch("touchEnd", []);
  };
  /** A tap on the middle of the first element `sel` matches. */
  const tapOn = async (sel: string, hold = 0): Promise<void> => {
    const at = await evalIn<{ x: number; y: number }>(
      `(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
    );
    await tap(at.x, at.y, hold);
  };
  /** A finger drawn along the view tabs' strip from its right end to its left. */
  const swipeTabs = async (): Promise<void> => {
    const r = await evalIn<{ left: number; right: number; y: number }>(
      `(() => { const r = document.querySelector(".ptabs").getBoundingClientRect(); return { left: r.left, right: r.right, y: r.top + r.height / 2 }; })()`,
    );
    const steps = 8;
    const from = r.right - 10;
    const to = r.left + 10;
    await touch("touchStart", [{ x: from, y: r.y }]);
    for (let i = 1; i <= steps; i++) {
      await touch("touchMove", [{ x: from + ((to - from) * i) / steps, y: r.y }]);
    }
    await touch("touchEnd", []);
  };
  /** Resolves once the view tabs' strip has stopped scrolling. */
  const tabsSettled = async (): Promise<void> => {
    let last = Number.NaN;
    await waitFor(async () => {
      await new Promise((r) => setTimeout(r, 150));
      const now = await within(
        evalIn<number>(`document.querySelector(".ptabs").scrollLeft`),
        2000,
        "the strip's scroll position",
      );
      const still = now === last;
      last = now;
      return still;
    });
  };
  /** Where the view tabs' strip stands: its box, how far it scrolls, its fades, and its open tab and thumb. */
  type Strip = {
    left: number;
    right: number;
    scroll: number;
    max: number;
    fades: string[];
    on: { left: number; right: number; mid: number };
    thumb: { left: number; width: number };
    last: { left: number; right: number };
  };
  const stripNow = `(() => {
    const box = document.querySelector(".ptabs-box");
    const nav = box.querySelector(".ptabs");
    const r = nav.getBoundingClientRect();
    const rect = (el) => { const b = el.getBoundingClientRect(); return { left: b.left, right: b.right, mid: b.left + b.width / 2, width: b.width }; };
    return {
      left: r.left,
      right: r.right,
      scroll: nav.scrollLeft,
      max: nav.scrollWidth - nav.clientWidth,
      fades: [["::before", "left"], ["::after", "right"]]
        .filter(([pseudo]) => getComputedStyle(box, pseudo).content !== "none")
        .map(([, side]) => side),
      on: rect(nav.querySelector(":scope > .on")),
      thumb: rect(nav.querySelector(":scope > .thumb")),
      last: rect([...nav.querySelectorAll(":scope > button")].at(-1)),
    };
  })()`;
  const PHONE_FULL_NAMES = [
    "Overview",
    "Usage",
    "Analysis",
    "Requests & sessions",
    "Accounts & limits",
    "Failures & retries",
    "AI assistant",
  ];
  const PHONE_SHORT_KEYS = [
    "Overview@@short view name",
    "Usage@@short view name",
    "Analysis@@short view name",
    "Requests@@short view name",
    "Accounts@@short view name",
    "Failures@@short view name",
    "AI@@short view name",
  ];

  test("on a phone, at 360, 390 and 430px in English and Chinese, every view tab shows its name, the short one when the full names do not fit and its icon only when there is room, in a box at least 44px wide and 40px tall, with the full name as its label and title; Chinese fits without scrolling from 390px; the header's only button is the 40px menu button, which carries the settings dot", async () => {
    assert.ok(cdp);
    clearErrors();
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, pageSession);
    try {
      for (const lang of ["en", "zh"] as const) {
        const tr = (k: string) => (lang === "zh" ? ZH[k] : k.split("@@")[0]);
        const full = PHONE_FULL_NAMES.map(tr);
        const short = PHONE_SHORT_KEYS.map(tr);
        for (const width of [360, 390, 430]) {
          await setViewport(width, 844, true);
          await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=${lang}&theme=light`);
          await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".kpi-card"))`));
          const at = `${lang} ${width}`;
          const tabs = await evalIn<{
            shown: string[];
            named: string[];
            boxes: number[][];
            icons: boolean[];
            short: boolean;
            fullOverflows: boolean;
            iconsOverflow: boolean;
            buttons: Record<string, number[]>;
            dotInside: boolean;
            scrolls: boolean;
          }>(`(() => {
            const nav = document.querySelector(".ptabs");
            const tabs = [...nav.querySelectorAll(":scope > button")];
            const labels = tabs.map((b) => b.querySelector(":scope > span"));
            const shown = labels.map((s) => (s.getClientRects().length ? s.innerText.trim() : ""));
            const short = ${JSON.stringify(short)};
            const usesShort = shown.some((x, i) => x !== ${JSON.stringify(full)}[i]);
            // Whether the strip would scroll with the tabs drawn at \`step\` and named from \`names\`
            const overflowsAs = (step, names) => {
              const was = nav.className;
              const texts = labels.map((s) => s.firstChild.nodeValue);
              nav.className = "ptabs " + step;
              labels.forEach((s, i) => { s.firstChild.nodeValue = names[i]; });
              // Measured as the page measures it (tabsFit in Controls.tsx): the tabs' unrounded widths and the strip's
              // padding and gaps against its width, with half a pixel of slack. The strip's rounded scrollWidth would
              // call a strip over by a pixel one that fits, where the page rightly takes the next step.
              const ns = getComputedStyle(nav);
              const frame = parseFloat(ns.paddingLeft) + parseFloat(ns.paddingRight) + (parseFloat(ns.columnGap) || 0) * (tabs.length - 1);
              const need = frame + tabs.reduce((sum, b) => sum + b.getBoundingClientRect().width, 0);
              const over = need > nav.getBoundingClientRect().width + 0.5;
              nav.className = was;
              labels.forEach((s, i) => { s.firstChild.nodeValue = texts[i]; });
              return over;
            };
            const box = (sel) => { const el = document.querySelector(sel); const r = el.getBoundingClientRect(); return el.getClientRects().length ? [r.width, r.height] : []; };
            const more = document.querySelector(".head-more").getBoundingClientRect();
            const dot = document.querySelector(".head-more .cfg-dot").getBoundingClientRect();
            return {
              shown,
              named: tabs.map((b) => b.getAttribute("aria-label") + "|" + b.title),
              boxes: tabs.map((b) => { const r = b.getBoundingClientRect(); return [r.width, r.height]; }),
              icons: tabs.map((b) => b.querySelector("svg").getClientRects().length > 0),
              short: usesShort,
              fullOverflows: overflowsAs("plain", ${JSON.stringify(full)}),
              iconsOverflow: overflowsAs(usesShort ? "short" : "", usesShort ? short : ${JSON.stringify(full)}),
              buttons: {
                more: box(".head-more"),
                settings: box("[data-open-settings]"),
                back: box('.head-steps [aria-label="${tr("Back")}"]'),
                refresh: box('.head-actions [aria-label="${tr("Refresh")}"]'),
                copy: box(".head-actions [data-export]"),
              },
              dotInside: dot.width > 0 && dot.left >= more.left && dot.right <= more.right && dot.top >= more.top && dot.bottom <= more.bottom,
              scrolls: nav.scrollWidth > nav.clientWidth + 1,
            };
          })()`);
          assert.ok(
            tabs.shown.every((x, i) => x === full[i] || x === short[i]),
            `${at}: every tab shows its name: ${tabs.shown}`,
          );
          assert.deepEqual(
            tabs.named,
            full.map((x) => `${x}|${x}`),
            `${at}: label and title`,
          );
          for (const [i, [w, h]] of tabs.boxes.entries()) {
            assert.ok(w >= 44 && h >= 40, `${at}: ${full[i]} is ${w}x${h}px`);
          }
          if (tabs.short) assert.ok(tabs.fullOverflows, `${at}: short names although the full names fit`);
          if (!tabs.icons.some(Boolean)) assert.ok(tabs.iconsOverflow, `${at}: no icons although they fit`);
          assert.ok(
            tabs.icons.every((x) => x === tabs.icons[0]),
            `${at}: icons ${tabs.icons}`,
          );
          assert.deepEqual(
            tabs.buttons,
            { more: [40, 40], settings: [], back: [], refresh: [], copy: [] },
            `${at}: the header's buttons`,
          );
          assert.ok(tabs.dotInside, `${at}: the menu button carries the settings dot`);
          if (lang === "zh" && width >= 390) assert.equal(tabs.scrolls, false, `${at}: the tabs scroll`);
        }
      }
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false }, pageSession);
    }
  });

  test("on a phone the view tabs that do not fit are reached by swiping the strip, which fades the side with more tabs and keeps the thumb under the open tab; the open tab comes to the strip's middle on load and when the view changes, and a tap or a long press selects no text", async () => {
    assert.ok(cdp);
    clearErrors();
    await setViewport(360, 844, true);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, pageSession);
    try {
      // Chinese names fit a phone's strip; English ones are wider than what the header leaves the strip at 360px.
      for (const lang of ["en"]) {
        const at = (what: string, s: Strip) => `${lang} ${what}: ${JSON.stringify(s)}`;
        await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=${lang}&theme=light`);
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".kpi-card"))`));
        let s = await evalIn<Strip>(stripNow);
        assert.ok(s.max > 0 && s.scroll === 0 && s.last.right > s.right, at("loaded", s));
        assert.deepEqual(s.fades, ["right"], at("loaded", s));
        assert.equal(
          await evalIn<number>(
            `(() => { const n = document.querySelector(".ptabs"); return n.offsetHeight - n.clientHeight; })()`,
          ),
          0,
          "the strip shows a scroll bar",
        );

        for (let i = 0; i < 4 && s.scroll < s.max - 1; i++) {
          await swipeTabs();
          await tabsSettled();
          s = await evalIn<Strip>(stripNow);
        }
        assert.ok(s.scroll >= s.max - 1, at("swiped to the end", s));
        assert.ok(s.last.left >= s.left - 0.5 && s.last.right <= s.right + 0.5, at("swiped to the end", s));
        assert.deepEqual(s.fades, ["left"], at("swiped to the end", s));
        assert.ok(s.on.left < s.left, at("the open tab moved with the strip", s));
        assert.ok(
          Math.abs(s.thumb.left - s.on.left) < 1 && Math.abs(s.thumb.width - (s.on.right - s.on.left)) < 1,
          at("thumb", s),
        );

        await evalIn(`document.querySelector(".ptabs").scrollTo({ left: 0 })`);
        await tabsSettled();
        // The last view, opened by its shortcut while its tab is out of view
        await evalIn(
          `document.dispatchEvent(new KeyboardEvent("keydown", { key: String(document.querySelectorAll(".ptabs button").length), bubbles: true }))`,
        );
        await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("ai-input"))`));
        await tabsSettled();
        s = await evalIn<Strip>(stripNow);
        assert.ok(s.on.left >= s.left - 0.5 && s.on.right <= s.right + 0.5, at("the AI view opened", s));
        assert.ok(Math.abs(s.thumb.left - s.on.left) < 1, at("the AI view opened", s));

        // A view in the middle, loaded: its tab is centred unless the strip cannot scroll that far
        await goto(`http://127.0.0.1:${pluginPort}/?view=requests&period=7d&lang=${lang}&theme=light`);
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ptabs > .on"))`));
        await tabsSettled();
        s = await evalIn<Strip>(stripNow);
        const want = Math.min(s.max, Math.max(0, s.scroll + s.on.mid - (s.left + s.right) / 2));
        assert.ok(Math.abs(s.scroll - want) <= 1, at("requests loaded", s));
        if (want > 0 && want < s.max) assert.deepEqual(s.fades, ["left", "right"], at("requests loaded", s));

        await evalIn(`getSelection().removeAllRanges()`);
        await tapOn("#tab-analysis", 900);
        await tapOn("#tab-usage");
        await waitFor(() => evalIn<boolean>(`new URLSearchParams(location.search).get("view") === "usage"`));
        assert.equal(await evalIn<string>(`getSelection().toString()`), "", `${lang}: a tap selected text`);
      }
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false }, pageSession);
    }
  });

  test("on a phone Back, Forward, Refresh, Copy CSV and Settings, with its dot, are in the header's menu, which opens on a tap with its first item that can act focused, does its actions, gives way to another pop-up, and closes on Escape or a tap outside, giving the focus back to its button", async () => {
    assert.ok(cdp);
    clearErrors();
    await setViewport(390, 844, true);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, pageSession);
    const menu = `(() => {
      const m = document.querySelector(".page-menu");
      return m && {
        role: m.getAttribute("role"),
        items: [...m.querySelectorAll('[role="menuitem"]')].map((b) => b.textContent + (b.disabled ? " (off)" : "")),
        rows: [...new Set([...m.querySelectorAll("button")].map((b) => b.getBoundingClientRect().height >= 40))],
        focused: m.contains(document.activeElement) ? document.activeElement.textContent : "",
        onScreen: m.getBoundingClientRect().left >= 0 && m.getBoundingClientRect().right <= document.documentElement.clientWidth,
      };
    })()`;
    const focusOnButton = `document.activeElement === document.querySelector(".head-more") && document.querySelector(".head-more").getAttribute("aria-expanded") === "false"`;
    const openMenu = async () => {
      await tapOn(".head-more");
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".page-menu"))`));
    };
    const pick = async (name: string) => {
      const at = await evalIn<{ x: number; y: number }>(`(() => {
        const b = [...document.querySelectorAll(".page-menu button")].find((x) => x.textContent === ${JSON.stringify(name)});
        const r = b.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`);
      await tap(at.x, at.y);
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".page-menu")`));
    };
    try {
      await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=light`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".kpi-card"))`));
      await openMenu();
      assert.deepEqual(await evalIn(menu), {
        role: "menu",
        items: ["Back (off)", "Forward (off)", "Refresh", "Copy CSV", "Settings"],
        rows: [true],
        focused: "Refresh",
        onScreen: true,
      });
      assert.equal(await evalIn<string>(`document.querySelector(".head-more").getAttribute("aria-expanded")`), "true");

      for (const [type, extra] of [
        ["rawKeyDown", { windowsVirtualKeyCode: 27 }],
        ["keyUp", {}],
      ] as const) {
        await cdp.send("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", ...extra }, pageSession);
      }
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".page-menu")`));
      await waitFor(() => evalIn<boolean>(focusOnButton)).catch(() => assert.fail("Escape: the focus is not back"));

      await openMenu();
      // A tap on the page's margin, where nothing takes the focus
      await tap(4, 600);
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".page-menu")`));
      await waitFor(() => evalIn<boolean>(focusOnButton)).catch(() =>
        assert.fail("a tap outside: the focus is not back"),
      );

      await openMenu();
      await evalIn(
        `[...document.querySelectorAll("button[aria-haspopup]")].find((b) => b.textContent.trim() === "Model").click()`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".pop ul.opts li"))`));
      assert.equal(await evalIn<boolean>(`Boolean(document.querySelector(".page-menu"))`), false, "two pop-ups");
      await evalIn(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".pop")`));

      // Copy CSV is picked once Refresh's answer is shown (a later test opens the menu before it lands). The page shows
      // it in the microtasks after reading its body; the timer counts it after them.
      await evalIn(`(() => {
        window.__synced = 0;
        const fetch = window.fetch;
        window.fetch = (url, init) => {
          if (new URL(String(url), location.href).searchParams.get("sync") !== "1") return fetch(url, init);
          return fetch(url, init).then((res) => {
            const json = res.json.bind(res);
            res.json = () => json().then((body) => {
              setTimeout(() => window.__synced++);
              return body;
            });
            return res;
          });
        };
        window.__copied = null;
        document.execCommand = (cmd) => {
          if (cmd === "copy") window.__copied = [...document.querySelectorAll("textarea")].at(-1).value;
          return true;
        };
      })()`);
      await openMenu();
      await pick("Refresh");
      await waitFor(() => evalIn<boolean>(`window.__synced > 0`)).catch(() => assert.fail("Refresh showed nothing"));
      await openMenu();
      await pick("Copy CSV");
      await waitFor(() =>
        evalIn<boolean>(`typeof window.__copied === "string" && window.__copied.includes(",")`),
      ).catch(() => assert.fail("Copy CSV copied nothing"));

      await tapOn("#tab-analysis");
      await waitFor(() => evalIn<boolean>(`new URLSearchParams(location.search).get("view") === "analysis"`));
      await waitFor(() => evalIn<boolean>(`!document.querySelector("[aria-busy]")`));
      await openMenu();
      assert.deepEqual((await evalIn<{ items: string[] }>(menu)).items, [
        "Back",
        "Forward (off)",
        "Refresh",
        "Copy CSV",
        "Settings",
      ]);
      await pick("Back");
      await waitFor(() => evalIn<boolean>(`new URLSearchParams(location.search).get("view") === "usage"`));
      await openMenu();
      await pick("Forward");
      await waitFor(() => evalIn<boolean>(`new URLSearchParams(location.search).get("view") === "analysis"`));

      // The AI view has nothing to refresh or copy; its menu keeps Back, Forward and Settings
      await swipeTabs();
      await tabsSettled();
      await tapOn("#tab-ai");
      await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("ai-input"))`));
      await openMenu();
      assert.deepEqual((await evalIn<{ items: string[] }>(menu)).items, ["Back", "Forward (off)", "Settings"]);
      await evalIn(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".page-menu")`));

      // Opened afresh, the AI view has no step either way; Settings is the menu's one item that acts. Without an admin
      // key, the menu's button and its Settings item carry the settings dot. The dialog it opens gives the focus back
      // to the menu's button.
      await goto(`http://127.0.0.1:${pluginPort}/?view=ai&lang=en&theme=light`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("ai-input"))`));
      const dots = `[".head-more .cfg-dot", ".page-menu .cfg-dot"].map((sel) => document.querySelector(sel)?.getClientRects().length > 0)`;
      const noAdmin = await evalIn<boolean>(`Boolean(document.querySelector(".head-more .cfg-dot"))`);
      assert.equal(noAdmin, !magpieStub?.hasAdmin);
      assert.deepEqual(
        await evalIn(
          `(() => { const b = document.querySelector(".head-more"); const r = b.getBoundingClientRect(); return [b.disabled, b.title, r.width, r.height]; })()`,
        ),
        [false, "More actions", 40, 40],
      );
      await openMenu();
      const ai = await evalIn<{ items: string[]; focused: string }>(menu);
      assert.deepEqual([ai.items, ai.focused], [["Back (off)", "Forward (off)", "Settings"], "Settings"]);
      assert.deepEqual(await evalIn(dots), [noAdmin, noAdmin]);
      await pick("Settings");
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".cfg-modal"))`));
      await evalIn(`document.querySelector(".cfg-close").click()`);
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".cfg-modal")`));
      await waitFor(() => evalIn<boolean>(`document.activeElement === document.querySelector(".head-more")`)).catch(
        () => assert.fail("the focus is not back on the menu's button"),
      );
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false }, pageSession);
    }
  });

  test("at 1280px the header is drawn as before, in English and Chinese: every tab with its icon and full name at magpie's header sizes, Back, Forward and the actions as 26px icons, and no menu button; at 740px in English the tabs take their short names, the full ones as labels, and a switch that does not fit even then scrolls with its labels and a fade, never dropping to icons", async () => {
    clearErrors();
    const header = `(() => {
      const nav = document.querySelector(".ptabs");
      const tabs = [...nav.querySelectorAll(":scope > button")];
      const shown = (el) => el.getClientRects().length > 0;
      return {
        step: nav.className,
        box: document.querySelector(".ptabs-box").className,
        scrolls: nav.scrollWidth > nav.clientWidth,
        bar: nav.offsetHeight - nav.clientHeight,
        head: document.querySelector(".page-head").clientHeight,
        tabs: tabs.map((b) => {
          const s = getComputedStyle(b);
          const label = b.querySelector(":scope > span");
          const parts = s.paddingLeft + " " + s.columnGap + " " + s.fontSize + " " + b.getBoundingClientRect().height;
          return (shown(b.querySelector("svg")) ? "icon " : "") + (shown(label) ? label.textContent : "") + " | " + parts;
        }),
        buttons: [...document.querySelectorAll(".page-head button:not([role=tab])")].filter(shown).map((b) => {
          const r = b.getBoundingClientRect();
          return b.getAttribute("aria-label") + " " + r.width + "x" + r.height;
        }),
      };
    })()`;
    type Header = {
      step: string;
      box: string;
      scrolls: boolean;
      bar: number;
      head: number;
      tabs: string[];
      buttons: string[];
    };
    for (const lang of ["en", "zh"] as const) {
      const tr = (k: string) => (lang === "zh" ? ZH[k] : k);
      await setViewport(1280, 800, false);
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=${lang}&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".kpi-card"))`));
      assert.deepEqual(await evalIn<Header>(header), {
        step: "ptabs",
        box: "ptabs-box",
        scrolls: false,
        bar: 0,
        head: 44,
        tabs: PHONE_FULL_NAMES.map((x) => `icon ${tr(x)} | 12px 5px 12.5px 24`),
        buttons: ["Back", "Forward", "Refresh", "Copy CSV", "Settings"].map((x) => `${tr(x)} 26x26`),
      });
    }

    await setViewport(740, 800, false);
    await goto(`http://127.0.0.1:${pluginPort}/?view=ai&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("ai-input"))`));
    await tabsSettled();
    const short = PHONE_SHORT_KEYS.map((k) => k.split("@@")[0]);
    const named = `[...document.querySelectorAll(".ptabs > button")].map((b) => b.getAttribute("aria-label"))`;
    const narrow = await evalIn<Header>(header);
    assert.ok(/^ptabs (cramped|packed) short$/.test(narrow.step), JSON.stringify(narrow));
    assert.equal(narrow.scrolls, false, JSON.stringify(narrow));
    const pad = narrow.step.includes("cramped") ? "8px 5px 12.5px" : "3px 5px 11.5px";
    assert.deepEqual(
      narrow.tabs,
      short.map((x) => `icon ${x} | ${pad} 24`),
    );
    assert.deepEqual(await evalIn(named), PHONE_FULL_NAMES);

    // Tabs wider than even the short names at the tightest step leave the switch scrolling
    await evalIn(
      `document.head.insertAdjacentHTML("beforeend", "<style id=wide-tabs>.ptabs button > span { letter-spacing: 6px }</style>")`,
    );
    await waitFor(() => evalIn<boolean>(`document.querySelector(".ptabs").className === "ptabs packed short"`));
    await tabsSettled();
    const wide = await evalIn<Header>(header);
    const s = await evalIn<Strip>(stripNow);
    assert.ok(wide.scrolls, JSON.stringify(wide));
    assert.equal(wide.bar, 0, "the strip shows a scroll bar");
    assert.deepEqual(
      wide.tabs,
      short.map((x) => `icon ${x} | 3px 5px 11.5px 24`),
    );
    assert.ok(s.on.left >= s.left - 0.5 && s.on.right <= s.right + 0.5, JSON.stringify(s));
    assert.ok(s.fades.length > 0, JSON.stringify(s));
    await evalIn(`document.getElementById("wide-tabs").remove()`);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("when magpie's font changes, the view switch is measured again on a phone and above, taking the loosest step that fits, and the thumb keeps to the open tab's new size", async () => {
    clearErrors();
    const full = PHONE_FULL_NAMES;
    const short = PHONE_SHORT_KEYS.map((k) => k.split("@@")[0]);
    // The step the switch is drawn at and the first of its steps at which it fits, each measured with the step's
    // classes and names; the open tab's box and the thumb's.
    const fit = (phone: boolean) => `(() => {
      const nav = document.querySelector(".ptabs");
      const labels = [...nav.querySelectorAll(":scope > button > span")];
      const steps = ${JSON.stringify(["", "plain", "short", "short plain"])};
      const desk = ${JSON.stringify(DESK_TAB_STEPS)};
      const list = ${phone} ? steps : desk;
      const was = nav.className;
      const texts = labels.map((s) => s.firstChild.nodeValue);
      const fits = list.map((step) => {
        nav.className = step ? "ptabs " + step : "ptabs";
        const names = step.split(" ").includes("short") ? ${JSON.stringify(short)} : ${JSON.stringify(full)};
        labels.forEach((s, i) => { s.firstChild.nodeValue = names[i]; });
        return nav.scrollWidth <= nav.clientWidth + 1;
      });
      nav.className = was;
      labels.forEach((s, i) => { s.firstChild.nodeValue = texts[i]; });
      const loosest = fits.indexOf(true);
      const box = (el) => { const r = el.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.width)]; };
      return {
        step: list.indexOf(was.replace(/^ptabs ?/, "")),
        want: loosest < 0 ? list.length - 1 : loosest,
        on: box(nav.querySelector(":scope > .on")),
        thumb: box(nav.querySelector(":scope > .thumb")),
        font: getComputedStyle(nav.querySelector(":scope > button")).fontFamily,
      };
    })()`;
    type Fit = { step: number; want: number; on: number[]; thumb: number[]; font: string };
    for (const [width, phone, view] of [
      [430, true, "analysis"],
      [660, true, "usage"],
      [1000, false, "usage"],
    ] as const) {
      await setViewport(width, 844, phone);
      await goto(`http://127.0.0.1:${pluginPort}/?view=${view}&period=7d&lang=en&theme=light`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ptabs > .on"))`));
      const before = await evalIn<Fit>(fit(phone));
      await evalIn(
        `window.postMessage({ magpie: 1, event: "theme", data: { dark: false, tokens: { font: "Courier New, monospace" } } }, "*")`,
      );
      await waitFor(() => evalIn<boolean>(`${fit(phone)}.font.includes("Courier")`));
      let after: Fit | null = null;
      await waitFor(async () => {
        after = await evalIn<Fit>(fit(phone));
        return after.step === after.want && after.on.join() === after.thumb.join();
      }, 2000).catch(() => assert.fail(`${width}px: before ${JSON.stringify(before)}, after ${JSON.stringify(after)}`));
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("on a phone in navigation mode, the table copied by a page load opens under the header's menu button, not over the header", async () => {
    // Not a mobile viewport: it would lay the host's page, which names no viewport, out 980px wide, frame and all.
    await setViewport(390, 844, false);
    clearErrors();
    blockCrossOriginFetch = true;
    try {
      await goto(`http://127.0.0.1:${proxyPort}/host?view=usage`);
      const usage = await waitFor(() => frameWhere(tabOn("Usage")), 8000);
      const records = "?view=requests&mode=records&period=7d&lang=en&theme=light";
      await evalIn(`window.__BEFORE_EXPORT = 1; location.search = ${JSON.stringify(records)}`, usage);
      const log = await waitFor(
        () =>
          frameWhere(
            `window.__BEFORE_EXPORT === undefined && location.search.includes("mode=records") && document.querySelector(".head-more")`,
          ),
        8000,
      );
      await evalIn(`window.__BEFORE_EXPORT = 1; document.querySelector(".head-more").click()`, log);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".page-menu"))`, log));
      await evalIn(
        `[...document.querySelectorAll(".page-menu button")].find((b) => b.textContent === "Copy CSV").click()`,
        log,
      );
      const copied = await waitFor(
        () => frameWhere(`window.__BEFORE_EXPORT === undefined && document.querySelector(".pop textarea.export")`),
        8000,
      );
      const where = await evalIn<{ pop: number[]; header: number; more: number[]; width: number }>(
        `(() => {
          const p = document.querySelector(".pop").getBoundingClientRect();
          const m = document.querySelector(".head-more").getBoundingClientRect();
          return {
            pop: [p.left, p.right, p.top],
            header: document.querySelector("header.bar").getBoundingClientRect().bottom,
            more: [m.left, m.right, m.bottom],
            width: document.documentElement.clientWidth,
          };
        })()`,
        copied,
      );
      const at = JSON.stringify(where);
      assert.ok(where.pop[2] >= where.more[2] && where.pop[2] >= where.header - 1, `the copy covers the header: ${at}`);
      assert.ok(where.pop[0] >= 0 && where.pop[1] <= where.width, `the copy runs off the screen: ${at}`);
      assert.deepEqual(pageErrors, []);
    } finally {
      blockCrossOriginFetch = false;
    }
  });

  /* ------------------------------ Failures ------------------------------ */

  const ON_HOLD =
    "Your account is on hold and can't use Claude Code. View details or appeal: https://claude.ai/restricted";
  const HELD = "acct-held@example.com";
  /** Route ids of the failures view's rows, which each of its tests drops when it ends. */
  const FAIL_ROUTES: [number, number] = [61000, 62000];
  /** A Claude Code row of the failures view's tests, without a session unless `o` names one. */
  const ccRow = (t: number, o: Partial<RawRequestRow>): RawRequestRow => ({
    ...makeMockRows()[0],
    provider: "claude-code",
    providerName: "Claude Code",
    session: "",
    t: new Date(t).toISOString(),
    ...o,
  });
  /**
   * A request account Y answered after account X's try was refused 403 "on hold", as magpie logs it, 7 minutes ago;
   * then failures of other causes: dropped connections on account Y, which answers after them, one of them in a
   * session; an unknown model; a cancellation.
   */
  const failureRows = (now: number): RawRequestRow[] => {
    const at = now - 7 * 60_000;
    const rows: RawRequestRow[] = [
      ccRow(at, { route_id: 61000, providerAccount: "acct-y@example.com", tries: 2, session: "sess-ban-01" }),
      ccRow(at + 29, {
        route_id: 61000,
        providerAccount: HELD,
        status: 403,
        err: ON_HOLD,
        handed_on: true,
        in: 0,
        out: 0,
        cache_read: 0,
        cache_write: 0,
        cost: 0,
        session: "sess-ban-01",
      }),
    ];
    for (let k = 0; k < 6; k++) {
      rows.push(
        ccRow(now - (90 + k) * 60_000, {
          route_id: 61100 + k,
          providerAccount: "acct-y@example.com",
          status: 502,
          err: "API Error: Connection dropped (ECONNRESET). Check the proxy set in your settings.",
          session: k === 0 ? "sess-conn-01" : "",
        }),
      );
    }
    rows.push(
      ccRow(now - 100 * 60_000, {
        route_id: 61200,
        provider: "",
        providerName: "",
        providerAccount: "",
        rejected: true,
        status: 404,
        err: "unknown model",
        model: "",
        req: "no-such-model",
      }),
      ccRow(now - 110 * 60_000, {
        route_id: 61201,
        status: 499,
        err: "the agent canceled the request",
        canceled: true,
      }),
    );
    return rows;
  };
  const dropFailures = (now: number) => ledger?.drop(now - 12 * 3600_000, now + 60_000, routeIn(...FAIL_ROUTES));
  /** `text` in the page's language. */
  const say = (lang: string, text: string) => (lang === "zh" ? ZH[text] : text);
  const themes = [
    ["light", `theme=light&tk=${encodeURIComponent(LIGHT_TK)}`],
    ["dark", `theme=dark&tk=${encodeURIComponent(DARK_TK)}`],
  ] as const;
  /** Page expression: the open cause panel's cause, or null. */
  const openCause = `(document.querySelector(".fail-cause.open")?.dataset.cause ?? null)`;

  test("failures: an account on hold behind failover is the first thing on the page, wide and on a phone, light and dark, in Chinese and English, and Usage shows no alert line for it", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    try {
      ledger.merge(failureRows(now));
      for (const [width, height, mobile] of [
        [1316, 900, false],
        [390, 844, true],
      ] as const) {
        await setViewport(width, height, mobile);
        for (const [theme, tk] of themes) {
          for (const lang of ["zh", "en"]) {
            const at = `${width} ${theme} ${lang}`;
            await goto(`http://127.0.0.1:${pluginPort}/?view=anomalies&period=7d&lang=${lang}&${tk}`);
            await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".fail-item"))`));
            const first = await evalIn<{
              text: string;
              top: number;
              bottom: number;
              bar: number;
              buttons: string[];
              wide: boolean;
            }>(`(() => {
              const item = document.querySelector(".fail-item");
              const r = item.getBoundingClientRect();
              return {
                text: item.innerText,
                top: r.top,
                bottom: r.bottom,
                bar: document.querySelector("header.bar").getBoundingClientRect().bottom,
                buttons: [...item.querySelectorAll("button")]
                  .filter((b) => { const q = b.getBoundingClientRect(); return q.top >= 0 && q.bottom <= innerHeight; })
                  .map((b) => b.textContent),
                wide: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
              };
            })()`);
            for (const want of [say(lang, "Account suspended"), HELD, say(lang, "Still happening")]) {
              assert.ok(first.text.includes(want), `${at}: ${want} in ${first.text}`);
            }
            assert.ok(first.top >= first.bar - 1 && first.bottom <= height, `${at}: ${JSON.stringify(first)}`);
            assert.deepEqual(first.buttons, [say(lang, "Switch off in Accounts ›"), say(lang, "View requests ›")], at);
            assert.equal(first.wide, false, at);
          }
        }
      }

      await setViewport(1316, 900, false);
      await goto(`http://127.0.0.1:${pluginPort}/?view=usage&lang=zh&theme=light`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .kpi-card"))`));
      assert.equal(await evalIn<boolean>(`Boolean(document.querySelector(".alerts, .alert-item"))`), false);
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      dropFailures(now);
    }
  });

  test("failures: View requests opens the held account's records found by the message's first sentence, the held try first, and Switch off opens its row on Accounts", async () => {
    assert.ok(ledger);
    clearErrors();
    await setViewport(1316, 900, false);
    const now = Date.now();
    const button = (label: string) =>
      `[...document.querySelector(".fail-item").querySelectorAll("button")].find((b) => b.textContent === ${JSON.stringify(label)})`;
    try {
      ledger.merge(failureRows(now));
      await goto(`http://127.0.0.1:${pluginPort}/?view=anomalies&period=today&model=other&lang=en&theme=light`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".fail-item"))`));
      await evalIn(`${button("View requests ›")}.click()`);
      await waitFor(
        () =>
          evalIn<boolean>(
            `location.search.includes("view=requests") && document.querySelectorAll("tr.req-row").length > 0`,
          ),
        8000,
      );
      const q = new URLSearchParams(await evalIn<string>("location.search"));
      assert.deepEqual(
        ["mode", "sort", "period", "account", "q", "model"].map((k) => q.get(k)),
        ["records", "recent", "7d", `claude-code/${HELD}`, "Your account is on hold and can't use Claude Code.", null],
      );
      assert.match(await evalIn<string>(`document.querySelector("tr.req-row").textContent`), /Your account is on hold/);

      await goto(`http://127.0.0.1:${pluginPort}/?view=anomalies&period=7d&lang=en&theme=light`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".fail-item"))`));
      await evalIn(`${button("Switch off in Accounts ›")}.click()`);
      const row = `document.querySelector('[data-row="a:claude-code/${HELD}"]')`;
      await waitFor(() => evalIn<boolean>(`location.search.includes("view=accounts") && Boolean(${row})`), 8000);
      assert.equal(new URLSearchParams(await evalIn<string>("location.search")).get("row"), `a:claude-code/${HELD}`);
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      dropFailures(now);
    }
  });

  test("failures: on a quiet day the box says nothing needs the reader and nothing on the first screen is red, and a range without failures shows its figures on one line and no chart", async () => {
    clearErrors();
    for (const [width, height, mobile] of [
      [1316, 900, false],
      [390, 844, true],
    ] as const) {
      await setViewport(width, height, mobile);
      for (const [theme, tk] of themes) {
        for (const lang of ["zh", "en"]) {
          const at = `${width} ${theme} ${lang}`;
          await goto(`http://127.0.0.1:${pluginPort}/?view=anomalies&period=hours&hours=1&lang=${lang}&${tk}`);
          await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".fail-now.quiet"))`));
          const quiet = await evalIn<{
            text: string;
            red: string[];
            chart: boolean;
            health: string;
            lines: number;
          }>(`(() => {
            const probe = document.createElement("i");
            document.body.append(probe);
            const reds = new Set(["var(--red)", "var(--red-ink)", "var(--red-soft)"].map((c) => {
              probe.style.color = c;
              return getComputedStyle(probe).color;
            }));
            probe.remove();
            const red = [];
            for (const el of document.querySelectorAll(".view-stage *")) {
              const r = el.getBoundingClientRect();
              if (!r.width || !r.height || r.top >= innerHeight || r.bottom <= 0) continue;
              const s = getComputedStyle(el);
              if (s.visibility === "hidden" || s.display === "none") continue;
              for (const v of [s.color, s.backgroundColor, s.borderTopColor, s.fill, s.stroke]) {
                if (reds.has(v) && (v !== s.borderTopColor || parseFloat(s.borderTopWidth) > 0)) red.push(el.className + " " + v);
              }
            }
            const fig = document.querySelector(".fail-figures");
            const tops = new Set([...fig.children].map((c) => Math.round(c.getBoundingClientRect().top)));
            return {
              text: document.querySelector(".fail-now").innerText,
              red,
              chart: Boolean(document.querySelector("#fail-trend")),
              health: fig.innerText,
              lines: tops.size,
            };
          })()`);
          assert.ok(quiet.text.includes(say(lang, "Nothing needs you right now")), `${at}: ${quiet.text}`);
          assert.ok(
            quiet.text.includes(
              say(lang, "Accounts and gateway keys are fine; the failures below need nothing from you."),
            ),
            at,
          );
          assert.deepEqual(quiet.red, [], at);
          assert.equal(quiet.chart, false, at);
          assert.ok(quiet.health.includes(say(lang, "No failures")), `${at}: ${quiet.health}`);
          assert.equal(quiet.lines, 1, `${at}: ${quiet.health}`);
        }
      }
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("failures: a range with only a cancellation and a retry reads no failures and names yesterday's open item, which says when it began and last failed, and the log's title names its rows as they are, wide and on a phone, light and dark, in Chinese and English", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    const evening = new Date(now);
    evening.setDate(evening.getDate() - 1);
    const began = evening.setHours(20, 53, 0, 0);
    const day = `${String(evening.getMonth() + 1).padStart(2, "0")}-${String(evening.getDate()).padStart(2, "0")}`;
    const empty = { in: 0, out: 0, cache_read: 0, cache_write: 0, cost: 0 };
    const held = (t: number, route: number) =>
      ccRow(t, { route_id: route, providerAccount: HELD, status: 403, err: ON_HOLD, ...empty });
    const at = now - 5 * 60_000;
    const rows = [
      // Yesterday evening the held account failed two requests, and nothing has answered on it since.
      held(began, 61400),
      held(began + 23 * 60_000, 61401),
      // In the last hour: a request the caller cancelled, and one another account answered after two accounts'
      // tries hit a rate limit.
      ccRow(at, { route_id: 61402, status: 499, err: "the agent canceled the request", canceled: true }),
      ccRow(at + 1000, { route_id: 61403, providerAccount: "acct-y@example.com", tries: 3 }),
      ...["acct-z@example.com", "acct-w@example.com"].map((account, k) =>
        ccRow(at + 1010 + k * 10, {
          route_id: 61403,
          providerAccount: account,
          status: 429,
          err: "rate limit exceeded",
          handed_on: true,
          ...empty,
        }),
      ),
    ];
    try {
      ledger.merge(rows);
      for (const [width, height, mobile] of [
        [1316, 900, false],
        [390, 844, true],
      ] as const) {
        await setViewport(width, height, mobile);
        for (const [theme, tk] of themes) {
          for (const lang of ["zh", "en"]) {
            const where = `${width} ${theme} ${lang}`;
            await goto(
              `http://127.0.0.1:${pluginPort}/?view=anomalies&period=hours&hours=1&fo=limitHit&lang=${lang}&${tk}`,
            );
            await waitFor(() =>
              evalIn<boolean>(
                `Boolean(document.querySelector(".fail-item") && document.querySelector(".fail-cause.open .fc-n"))`,
              ),
            );
            const page = await evalIn<{
              item: string;
              health: string;
              log: string;
              counts: string;
              countsCut: boolean;
              message: string;
              view: string;
              wide: boolean;
            }>(`(() => {
              const counts = document.querySelector('.fail-cause[data-cause="limitHit"] .fc-counts');
              return {
                item: document.querySelector(".fail-item").innerText,
                health: document.querySelector(".fail-figures").innerText,
                log: document.querySelector(".fail-log .fail-fold").innerText,
                counts: counts.innerText,
                countsCut: counts.scrollWidth > counts.clientWidth + 1,
                message: document.querySelector(".fail-cause.open .fc-n").innerText,
                view: document.querySelector(".view-stage").innerText,
                wide: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
              };
            })()`);
            const span = lang === "zh" ? `${day} 20:53 至 21:16` : `From ${day} 20:53 to 21:16`;
            assert.ok(page.item.includes(span), `${where}: ${page.item}`);
            const retried = say(lang, "Succeeded on retry {n}").replace("{n}", "1");
            for (const want of [
              say(lang, "No failures"),
              lang === "zh"
                ? ZH["{n} open {n:issue|issues} from yesterday"].replace("{n}", "1")
                : "1 open issue from yesterday",
              retried,
            ]) {
              assert.ok(page.health.includes(want), `${where}: ${want} in ${page.health}`);
            }
            // The one request retried is 1 in request terms and its two tries other accounts finished are 2 wherever
            // tries are counted: the cause's row, its message and the log; no other count says retry.
            assert.match(page.log, new RegExp(`^${say(lang, "Full log")} \\d+ · `), where);
            const tries = say(lang, "{n} done on another account").replace("{n}", "2");
            for (const want of [say(lang, "{n} cancelled").replace("{n}", "1"), tries]) {
              assert.ok(page.log.includes(want), `${where}: ${want} in ${page.log}`);
            }
            assert.ok(page.counts.endsWith(tries), `${where}: ${page.counts}`);
            assert.equal(page.countsCut, false, `${where}: the cause's counts are cut: ${page.counts}`);
            assert.equal(page.message, tries, where);
            const retryWord = say(lang, "Succeeded on retry {n}").replace(" {n}", "").replace("{n}", "");
            assert.equal(page.view.split(retryWord).length - 1, 1, `${where}: ${retryWord} once in ${page.view}`);
            assert.equal(/fail/i.test(page.log) || page.log.includes("失败"), false, `${where}: ${page.log}`);
            assert.equal(page.wide, false, where);
            await shot(`failures-yesterday-${width}-${theme}-${lang}`);
          }
        }
      }
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      ledger.drop(began - 60_000, now + 60_000, routeIn(...FAIL_ROUTES));
    }
  });

  test("failures: the page uses none of the old internal words, in Chinese or English, with a cause panel, the calm causes, the resolved items and the log open", async () => {
    assert.ok(ledger);
    clearErrors();
    await setViewport(1316, 900, false);
    const now = Date.now();
    const banned = {
      zh: ["转交", "本地拦截", "类型", "上游失败"],
      en: [/\bkind\b/i, /handed on/i, /local rejection/i, /upstream failure/i],
    };
    try {
      ledger.merge(failureRows(now));
      for (const lang of ["zh", "en"] as const) {
        for (const fo of ["blocked", "connection", "clientSetup", "canceled"]) {
          await goto(
            `http://127.0.0.1:${pluginPort}/?view=anomalies&period=7d&records=1&fo=${fo}&fr=1&lang=${lang}&theme=light`,
          );
          await waitFor(() => evalIn<boolean>(`${openCause} === ${JSON.stringify(fo)}`));
          const text = await evalIn<string>(`(() => {
            const parts = [...document.querySelectorAll(".fail-now, .fail-health, .fail-causes, .fail-log")];
            const titles = parts.flatMap((p) => [...p.querySelectorAll("[title], [aria-label]")])
              .map((el) => (el.getAttribute("title") || "") + " " + (el.getAttribute("aria-label") || ""));
            return [...parts.map((p) => p.innerText), ...titles].join("\\n");
          })()`);
          assert.ok(text.includes(say(lang, "Full log")), `${lang} ${fo}`);
          for (const word of banned[lang]) {
            const hit = typeof word === "string" ? text.includes(word) : word.test(text);
            assert.equal(hit, false, `${lang} ${fo}: ${word}`);
          }
        }
      }
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      dropFailures(now);
    }
  });

  test("failures: an open cause panel and the open log stay through three polls that bring new failures, a log row opens its session, and Back comes back to the panel", async () => {
    assert.ok(cdp && ledger);
    const l = ledger;
    await setViewport(1280, 800, false);
    clearErrors();
    const now = Date.now();
    // The page asks every 15 s whether its records changed; here every 300 ms.
    const { identifier } = (await cdp.send(
      "Page.addScriptToEvaluateOnNewDocument",
      {
        source: `(() => {
          const later = window.setTimeout;
          window.setTimeout = (fn, ms, ...args) => later(fn, ms === 15000 ? 300 : ms, ...args);
        })()`,
      },
      pageSession,
    )) as { identifier: string };
    const total = `(document.querySelector("#records-card .fail-fold")?.textContent || "")`;
    const records = `document.querySelectorAll("#records-card tbody tr.fail-row")`;
    try {
      l.merge(failureRows(now));
      await goto(`http://127.0.0.1:${pluginPort}/?view=anomalies&period=7d&lang=en&theme=light`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector('.fail-cause[data-cause="connection"]'))`));
      await evalIn(`window.__alive = 1`);
      await evalIn(`document.querySelector('.fail-cause[data-cause="connection"] .fc-row').click()`);
      await waitFor(() =>
        evalIn<boolean>(`${openCause} === "connection" && location.search.includes("fo=connection")`),
      );
      await evalIn(`document.querySelector("#records-card .fail-fold").click()`);
      await waitFor(() => evalIn<boolean>(`${records}.length > 0`));
      for (let n = 1; n <= 3; n++) {
        const before = await evalIn<string>(total);
        l.merge([
          ccRow(now - n * 1000, {
            route_id: 61500 + n,
            providerAccount: "acct-y@example.com",
            status: 502,
            err: `API Error: Connection dropped (ECONNRESET) on poll ${n}`,
          }),
        ]);
        await waitFor(() => evalIn<boolean>(`${total} !== ${JSON.stringify(before)}`), 8000).catch(() =>
          assert.fail(`poll ${n} brought no new data`),
        );
        assert.equal(await evalIn(openCause), "connection", `poll ${n}: the panel closed`);
        assert.ok((await evalIn<number>(`${records}.length`)) > 0, `poll ${n}: the log folded`);
      }
      assert.equal(await evalIn<number>("window.__alive"), 1, "the page was loaded again");

      // Only a record with a session leads anywhere: to that session's requests.
      await evalIn(`[...${records}].find((tr) => tr.tabIndex === 0 && tr.textContent.includes("ECONNRESET")).click()`);
      await waitFor(
        () =>
          evalIn<boolean>(
            `new URLSearchParams(location.search).get("view") === "requests" && document.querySelectorAll("tr.req-row").length > 0`,
          ),
        8000,
      );
      const q = new URLSearchParams(await evalIn<string>("location.search"));
      assert.deepEqual([q.get("mode"), q.get("session")], ["records", "sess-conn-01"]);
      await evalIn(`document.querySelectorAll(".head-steps button")[0].click()`);
      await waitFor(
        () => evalIn<boolean>(`location.search.includes("view=anomalies") && ${openCause} === "connection"`),
        8000,
      );
      assert.ok((await evalIn<number>(`${records}.length`)) > 0);
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier }, pageSession);
      dropFailures(now);
    }
  });

  test("failures: a panel's View these requests narrows the log to that message and brings it into view in one click, and the log's cause select filters it", async () => {
    assert.ok(ledger);
    clearErrors();
    await setViewport(1280, 800, false);
    const now = Date.now();
    const records = `document.querySelectorAll("#records-card tbody tr.fail-row")`;
    const param = async (name: string) => new URLSearchParams(await evalIn<string>("location.search")).get(name);
    try {
      ledger.merge(failureRows(now));
      // The held account's message: its one try finished on another account, so nothing of it failed.
      await goto(`http://127.0.0.1:${pluginPort}/?view=anomalies&period=7d&fo=blocked&lang=en&theme=light`);
      const heldCount = await waitFor(() =>
        evalIn<string | null>(`document.querySelector(".fail-cause.open .fc-n")?.textContent ?? null`),
      );
      assert.equal(heldCount, "1 done on another account");

      await goto(`http://127.0.0.1:${pluginPort}/?view=anomalies&period=7d&fo=connection&lang=en&theme=light`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".fail-cause.open .fc-go"))`));
      assert.equal(await evalIn<string>(`document.querySelector(".fail-cause.open .fc-n").textContent`), "6");
      await evalIn(`document.querySelector(".fail-cause.open .fc-go").click()`);
      const inView = `(() => {
        const top = document.getElementById("records-card").getBoundingClientRect().top;
        return top >= document.querySelector("header.bar").getBoundingClientRect().bottom - 2 && top <= innerHeight - 80;
      })()`;
      await waitFor(() => evalIn<boolean>(`${records}.length === 6 && ${inView}`), 8000).catch(async () =>
        assert.fail(
          `one click did not bring the message's 6 records into view: ${await evalIn<string>(
            `JSON.stringify({ n: ${records}.length, top: document.getElementById("records-card").getBoundingClientRect().top, y: scrollY, h: document.documentElement.scrollHeight, q: location.search })`,
          )}`,
        ),
      );
      assert.equal(await param("records"), "1");
      assert.ok(await param("msg"));
      assert.equal(await evalIn(openCause), "connection");
      // Without the message the log lists every failure of the range again, the other causes' too.
      await evalIn(`document.querySelector("#records-card .chip .x").click()`);
      await waitFor(() => evalIn<boolean>(`${records}.length > 6`));
      assert.equal(await param("msg"), null);

      await evalIn(`(() => {
        const s = document.querySelector("#records-card select");
        s.value = "canceled";
        s.dispatchEvent(new Event("change", { bubbles: true }));
      })()`);
      await waitFor(() =>
        evalIn<boolean>(
          `${records}.length > 0 && [...${records}].every((tr) => tr.textContent.includes("Cancelled by the caller"))`,
        ),
      );
      assert.equal(await param("cause"), "canceled");
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      dropFailures(now);
    }
  });

  test("failures: an account that keeps failing marks the causes of its tries to be fixed and is named on their rows, wide and on a phone, in Chinese and English", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    const failing = "acct-g@example.com";
    const refused = Array.from({ length: 6 }, (_, k) =>
      ccRow(now - (30 - k) * 60_000, {
        route_id: 61300 + k,
        provider: "omlx",
        providerName: "oMLX",
        providerAccount: failing,
        status: 502,
        err: 'Post "http://127.0.0.1:8000/v1/chat/completions": dial tcp 127.0.0.1:8000: connect: connection refused',
        in: 0,
        out: 0,
        cache_read: 0,
        cache_write: 0,
        cost: 0,
      }),
    );
    try {
      ledger.merge([...failureRows(now), ...refused]);
      for (const [width, height, mobile] of [
        [1316, 900, false],
        [390, 844, true],
      ] as const) {
        await setViewport(width, height, mobile);
        for (const lang of ["zh", "en"]) {
          const at = `${width} ${lang}`;
          await goto(`http://127.0.0.1:${pluginPort}/?view=anomalies&period=7d&lang=${lang}&theme=light`);
          await waitFor(() =>
            evalIn<boolean>(`Boolean(document.querySelector('.fail-cause[data-cause="connection"]'))`),
          );
          const row = await evalIn<{
            items: string[];
            causes: string[];
            chip: string;
            who: string;
            whoShown: boolean;
            wide: boolean;
          }>(`(() => {
            const row = document.querySelector('.fail-cause[data-cause="connection"]');
            const who = row.querySelector(".fc-who");
            const r = who?.getBoundingClientRect();
            return {
              items: [...document.querySelectorAll(".fail-item")].map((i) => i.querySelector(".fi-label")?.textContent ?? ""),
              causes: [...document.querySelectorAll(".fail-cause")].map((c) => c.dataset.cause),
              chip: row.querySelector(".fc-chip").textContent,
              who: who?.textContent ?? "",
              whoShown: Boolean(r && r.width > 0 && r.height > 0 && r.right <= innerWidth),
              wide: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
            };
          })()`);
          assert.ok(row.items.includes(say(lang, "Account keeps failing")), `${at}: ${JSON.stringify(row)}`);
          assert.deepEqual(row.causes.slice(0, 2), ["blocked", "connection"], at);
          assert.equal(row.chip, say(lang, "Fix"), at);
          assert.equal(row.who, say(lang, "Account keeps failing: {who}").replace("{who}", `oMLX · ${failing}`), at);
          assert.ok(row.whoShown, `${at}: the account is named on the row: ${JSON.stringify(row)}`);
          assert.equal(row.wide, false, at);
        }
      }
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      dropFailures(now);
    }
  });

  test("failures inside magpie's frame, by fetch and by page loads: View these requests brings the narrowed log into view, Back from another view and a reload come back where the reader left the page, and Escape lifts the narrowing, then closes the cause panel", async () => {
    assert.ok(ledger);
    clearErrors();
    await setViewport(1280, 560, false);
    const now = Date.now();
    const records = `document.querySelectorAll("#records-card tbody tr.fail-row")`;
    const inView = `(() => {
      const top = document.getElementById("records-card").getBoundingClientRect().top;
      return top >= document.querySelector("header.bar").getBoundingClientRect().bottom - 2 && top <= innerHeight - 80;
    })()`;
    const param = async (name: string, sid: string) =>
      new URLSearchParams(await evalIn<string>("location.search", sid)).get(name);
    const pressEscape = (sid: string) =>
      evalIn(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`, sid);
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    /** The page comes to rest at `y` and stays there. */
    const restsAt = async (y: number, sid: string, at: string) => {
      await waitFor(async () => Math.abs((await evalIn<number>("Math.round(scrollY)", sid)) - y) <= 1, 3000).catch(
        () => {},
      );
      await sleep(800);
      const got = await evalIn<number>("Math.round(scrollY)", sid);
      assert.ok(Math.abs(got - y) <= 1, `${at}: the page is at ${got}, not where the reader left it at ${y}`);
    };
    try {
      ledger.merge(failureRows(now));
      for (const navigation of [false, true]) {
        const label = navigation ? "by page loads" : "by fetch";
        blockCrossOriginFetch = navigation;
        await goto(`http://127.0.0.1:${proxyPort}/host?view=anomalies&period=7d`);
        let sid = await waitFor(
          () => frameWhere(`document.querySelector('.fail-cause[data-cause="connection"]')`),
          8000,
        );
        await evalIn(
          `window.__FIRST = 1; document.querySelector('.fail-cause[data-cause="connection"] .fc-row').click()`,
          sid,
        );
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".fail-cause.open .fc-go"))`, sid));
        // Scrolled a little, as a reader on the way to the panel is: a page load carries the position along.
        await evalIn("scrollTo(0, 100)", sid);
        await sleep(300);
        assert.equal(await evalIn<boolean>(inView, sid), false, `${label}: the log starts below the screen`);

        await evalIn(`document.querySelector(".fail-cause.open .fc-go").click()`, sid);
        sid = await waitFor(() => frameWhere(`${records}.length === 6 && ${openCause} === "connection"`), 8000);
        assert.equal(
          await evalIn<boolean>("window.__FIRST === 1", sid),
          !navigation,
          `${label}: the step is ${navigation ? "a page load" : "fetched"}`,
        );
        await waitFor(() => evalIn<boolean>(inView, sid), 3000).catch(async () =>
          assert.fail(
            `${label}: the narrowed log is not in view: ${await evalIn<string>(
              `JSON.stringify({ top: document.getElementById("records-card").getBoundingClientRect().top, y: scrollY, q: location.search })`,
              sid,
            )}`,
          ),
        );
        assert.ok(await param("msg", sid), label);

        // Back up where they clicked, the reader leaves for another view and comes back, then reloads: the page opens
        // where they left it each time, not at the log the address names.
        await evalIn("scrollTo(0, 100)", sid);
        // Where the page has come to rest is where the reader leaves it.
        let kept = -1;
        await waitFor(async () => {
          const y = await evalIn<number>("Math.round(scrollY)", sid);
          const still = y === kept;
          kept = y;
          return still;
        }, 3000);
        await sleep(300);
        assert.equal(await evalIn<number>("Math.round(scrollY)", sid), kept, `${label}: the page keeps still`);
        assert.equal(await evalIn<boolean>(inView, sid), false, `${label}: the log is out of view at ${kept}`);
        await clickTab("Usage", sid);
        sid = await waitFor(
          () => frameWhere(`${tabOn("Usage")} && Boolean(document.querySelector(".view-stage .kpi-card"))`),
          8000,
        );
        await evalIn(`document.querySelectorAll(".head-steps button")[0].click()`, sid);
        sid = await waitFor(() => frameWhere(`${records}.length === 6 && ${openCause} === "connection"`), 8000);
        await restsAt(kept, sid, `${label}: Back`);
        await evalIn("window.__BEFORE_RELOAD = 1; location.reload()", sid);
        sid = await waitFor(
          () =>
            frameWhere(
              `window.__BEFORE_RELOAD === undefined && ${records}.length === 6 && ${openCause} === "connection"`,
            ),
          8000,
        );
        await restsAt(kept, sid, `${label}: a reload`);

        // Escape lifts the narrowing first; the panel it came from stays open.
        await evalIn("window.__SECOND = 1", sid);
        await pressEscape(sid);
        sid = await waitFor(
          () => frameWhere(`!new URLSearchParams(location.search).has("msg") && ${records}.length > 6`),
          8000,
        );
        assert.equal(await evalIn(openCause, sid), "connection", `${label}: the panel stays open`);
        assert.equal(await evalIn<boolean>("window.__SECOND === 1", sid), !navigation, label);

        // Then it closes the panel, which needs no load.
        await evalIn("window.__THIRD = 1", sid);
        await pressEscape(sid);
        await waitFor(() => evalIn<boolean>(`${openCause} === null`, sid));
        assert.equal(await param("fo", sid), null, label);
        assert.equal(await evalIn<boolean>("window.__THIRD === 1", sid), true, `${label}: the panel closed in place`);
        assert.ok((await evalIn<number>(`${records}.length`, sid)) > 6, `${label}: the log stays open`);
      }
      assert.deepEqual(pageErrors, []);
    } finally {
      blockCrossOriginFetch = false;
      dropFailures(now);
    }
  });

  test("failures on a phone: the needs-you items, the causes and the log fit the screen's width, every button and row is at least 44px tall, and the first item and its buttons are on the first screen, light and dark, Chinese and English", async () => {
    assert.ok(ledger);
    clearErrors();
    await setViewport(390, 844, true);
    const now = Date.now();
    try {
      ledger.merge(failureRows(now));
      for (const [theme, tk] of themes) {
        for (const lang of ["zh", "en"]) {
          const at = `${theme} ${lang}`;
          await goto(
            `http://127.0.0.1:${pluginPort}/?view=anomalies&period=7d&records=1&fo=connection&fr=1&lang=${lang}&${tk}`,
          );
          await waitFor(() => evalIn<boolean>(`document.querySelectorAll("#records-card tr.fail-row").length > 0`));
          const fit = await evalIn<{ wide: string[]; short: string[]; page: boolean; first: number }>(`(() => {
            const parts = [".fail-item", ".fc-row", ".fc-panel", "#records-card tr.fail-row", "#records-card .tbl"];
            const wide = parts.flatMap((sel) => [...document.querySelectorAll(sel)])
              .filter((el) => el.getBoundingClientRect().right > innerWidth + 1 || el.scrollWidth > el.clientWidth + 1)
              .map((el) => el.className + ": " + el.textContent.slice(0, 40));
            const taps = [...document.querySelectorAll(".fail-now button, .fail-causes button, .fc-row, #records-card button, #records-card select, #records-card tr.fail-row")]
              .filter((el) => el.getClientRects().length > 0);
            const short = taps.filter((el) => el.getBoundingClientRect().height < 44 - 0.5)
              .map((el) => el.tagName + "." + el.className + " " + Math.round(el.getBoundingClientRect().height) + ": " + el.textContent.slice(0, 30));
            const first = document.querySelector(".fail-item");
            const buttons = [...first.querySelectorAll("button")].map((b) => b.getBoundingClientRect().bottom);
            return {
              wide,
              short,
              page: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
              first: Math.max(first.getBoundingClientRect().bottom, ...buttons),
            };
          })()`);
          assert.deepEqual(fit.wide, [], at);
          assert.deepEqual(fit.short, [], at);
          assert.equal(fit.page, false, at);
          assert.ok(fit.first <= 844, `${at}: the first item ends at ${fit.first}`);
        }
      }
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      dropFailures(now);
    }
  });

  /** The stub's gateway keys as magpie's management API lists them, empty fields left out. */
  const adminKeys = (): Record<string, unknown>[] => [
    {
      id: "k1",
      name: "team-alpha",
      models: ["claude-opus-5-5", "claude-sonnet-5-5"],
      accounts: ["anthropic/acct-alpha@example.com"],
      maxConcurrency: 4,
    },
    { id: "k2", name: "team-beta" },
  ];

  /**
   * Gives the stub magpie the management API a confirmed change uses: reads of `keys`, which a test may change as
   * someone else would, and the calls, each noted in `calls` once it took `delayMs` and `gate` opened, which change
   * `keys` as magpie does. The returned function takes them away again.
   */
  const withAdmin = (
    calls: unknown[],
    delayMs = 0,
    {
      keys = adminKeys(),
      gate,
      reads = { delayMs: 0 },
    }: { keys?: Record<string, unknown>[]; gate?: Promise<void>; reads?: { delayMs: number } } = {},
  ): (() => void) => {
    assert.ok(magpieStub);
    const stub = magpieStub as unknown as Record<string, unknown>;
    magpieStub.hasAdmin = true;
    stub.adminRead = async (p: string) => {
      if (reads.delayMs) await new Promise((r) => setTimeout(r, reads.delayMs));
      if (p === "gateway-keys") return { keys: structuredClone(keys) };
      throw new Error(`The stub has no admin/${p}`);
    };
    stub.admin = async (call: string, body: Record<string, unknown>) => {
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      await gate;
      calls.push([call, body]);
      const k = keys.find((x) => x.id === body.key);
      if (k && call === "gateway-keys/concurrency-key") k.maxConcurrency = body.maxConcurrency;
      if (k && call === "gateway-keys/access-key") k.readOnly = body.readOnly;
    };
    return () => {
      if (magpieStub) magpieStub.hasAdmin = false;
      delete stub.adminRead;
      delete stub.admin;
    };
  };

  /** Saves what the page shows as `name`.png in the folder E2E_SHOTS names, when it names one, to look over by eye. */
  const shot = async (name: string): Promise<void> => {
    const dir = process.env.E2E_SHOTS;
    if (!dir || !cdp) return;
    const r = await cdp.send("Page.captureScreenshot", { format: "png" }, pageSession);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${name}.png`), Buffer.from(String(r.data), "base64"));
  };

  /** Asks the AI page in a new chat for a change, and waits for its cards and the turn waiting for the user. */
  const planChange = async (
    ask = "cap team-alpha at 2 concurrent requests",
  ): Promise<{ status: string; spinner: boolean; stop: boolean; send: boolean }> => {
    await setViewport(1280, 800, false);
    await goto(`http://127.0.0.1:${pluginPort}/?view=ai&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("ai-input"))`));
    const newChat = await evalIn<boolean>(`(() => {
      const btn = [...document.querySelectorAll(".ai-subbar button")].find((b) => b.textContent.includes("New chat"));
      btn?.click();
      return Boolean(btn);
    })()`);
    if (newChat) await waitFor(() => evalIn<boolean>(`!document.querySelector(".ai-stream .ai-msg-bot")`));
    await evalIn(`(() => {
      const box = document.getElementById("ai-input");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, ${JSON.stringify(ask)});
      box.dispatchEvent(new Event("input", { bubbles: true }));
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    })()`);
    return waitFor(() =>
      evalIn<{ status: string; spinner: boolean; stop: boolean; send: boolean } | null>(`(() => {
        const status = document.getElementById("ai-live-status")?.textContent || "";
        if (!document.querySelector(".ai-action.pending") || !status.includes("confirmation")) return null;
        return {
          status,
          spinner: Boolean(document.querySelector(".ai-status-bar .ai-spinner")),
          stop: Boolean(document.querySelector("[data-ai-stop]")),
          send: Boolean(document.querySelector("[data-ai-send]")),
        };
      })()`),
    );
  };

  test("a planned change waits for the user's confirmation, and once confirmed it runs and the reply goes on without another message", async () => {
    clearErrors();
    const adminCalls: unknown[] = [];
    const restore = withAdmin(adminCalls);
    try {
      assert.deepEqual(
        await planChange(),
        { status: "Waiting for your confirmation…", spinner: false, stop: true, send: true },
        "the turn waits for the user, who can stop it or answer instead",
      );
      assert.deepEqual(adminCalls, [], "nothing runs before the confirmation");

      await evalIn(`document.querySelector(".ai-action.pending .ai-action-btns .btn-primary").click()`);
      await waitFor(
        () =>
          evalIn<boolean>(`(() => {
            const text = document.querySelector(".ai-stream")?.textContent || "";
            return text.includes("Concurrency of team-alpha is now 2.") && !document.querySelector("[data-ai-stop]");
          })()`),
        8000,
      );
      assert.deepEqual(adminCalls, [["gateway-keys/concurrency-key", { key: "k1", maxConcurrency: 2 }]]);
      assert.equal(await evalIn<number>(`document.querySelectorAll(".ai-action.done").length`), 1);
      assert.equal(await evalIn<number>(`document.querySelectorAll(".ai-stream .ai-msg-user").length`), 1);
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      restore();
    }
  });

  test("Stop while a confirmed change executes keeps the turn running until its outcome is in, then ends it with the change shown as run", async () => {
    clearErrors();
    const adminCalls: unknown[] = [];
    const restore = withAdmin(adminCalls, 4500);
    try {
      await planChange();
      await evalIn(`document.querySelector(".ai-action.pending .ai-action-btns .btn-primary").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-action.running"))`));
      await evalIn(`document.querySelector("[data-ai-stop]").click()`);
      // Past the page's 3 s fallback for a stop the service does not answer.
      await new Promise((r) => setTimeout(r, 3600));
      assert.deepEqual(
        await evalIn(`({
          stop: Boolean(document.querySelector("[data-ai-stop]")),
          executing: Boolean(document.querySelector(".ai-action.running")),
        })`),
        { stop: true, executing: true },
        "the page keeps the turn while the change executes",
      );
      assert.deepEqual(adminCalls, []);
      await waitFor(
        () =>
          evalIn<boolean>(
            `Boolean(document.querySelector(".ai-action.done") && !document.querySelector("[data-ai-stop]"))`,
          ),
        8000,
      );
      assert.deepEqual(adminCalls, [["gateway-keys/concurrency-key", { key: "k1", maxConcurrency: 2 }]]);
      assert.ok(
        !(await evalIn<string>(`document.querySelector(".ai-stream").textContent`)).includes(
          "Concurrency of team-alpha",
        ),
        "a stopped turn does not ask the model again",
      );
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      restore();
    }
  });

  test("after a restart a thread with an open or interrupted card offers the card instead of Retry, and a Confirm the service already runs shows the card executing, not failed", async () => {
    clearErrors();
    const token = "a".repeat(32);
    const id = "c0ffee01";
    const actionId = "e2ecap01";
    const ask = "cap team-alpha at 2 concurrent requests";
    const call = { name: "set_key_concurrency", arguments: JSON.stringify({ keyId: "team-alpha", concurrency: "2" }) };
    /** A thread the service saved while its turn ran, with a card in `status` unless that is empty. */
    const savedThread = (threadId: string, cardId: string, status: string) => {
      const action = {
        actionId: cardId,
        tool: "set_key_concurrency",
        title: "Cap team-alpha at 2 concurrent requests",
        reason: "e2e",
        steps: [{ call: "gateway-keys/concurrency-key", body: { key: "k1", maxConcurrency: 2 } }],
        commandPreview: 'admin gateway-keys/concurrency-key {"key":"k1","maxConcurrency":2}',
        status,
        output: "",
        toolCallId: "tc-saved",
      };
      const { steps: _, ...card } = action;
      const head = [
        { role: "system", content: "sys" },
        { role: "user", content: ask },
      ];
      return {
        id: threadId,
        title: "Cap team-alpha",
        model: "claude-sonnet-5-5",
        running: true,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        messages: status
          ? [
              ...head,
              { role: "assistant", content: "", tool_calls: [{ id: "tc-saved", type: "function", function: call }] },
              { role: "tool", tool_call_id: "tc-saved", content: JSON.stringify({ status: "awaiting_confirmation" }) },
            ]
          : head,
        items: [{ role: "user", text: ask, at: "" }, ...(status ? [{ role: "action", ...card }] : [])],
        actions: status ? [action] : [],
      };
    };
    const threads = [
      // Saved while the turn waited for the card, while the card ran, and while the model answered
      savedThread(id, actionId, "pending"),
      savedThread("c0ffee02", "e2ecap02", "running"),
      savedThread("c0ffee03", "", ""),
    ];
    const open = async (threadId: string, ready: string) => {
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=ai&thread=${threadId}&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(${JSON.stringify(ready)}))`));
      return evalIn<{ banner: string; retry: boolean; check: boolean }>(`(() => {
        const row = document.querySelector(".ai-err-row");
        const buttons = [...document.querySelectorAll(".ai-stream button")].map((b) => b.textContent);
        return {
          banner: row?.textContent || "",
          retry: [...(row?.querySelectorAll("button") || [])].some((b) => b.textContent === "Retry"),
          check: buttons.includes("Ask AI to check"),
        };
      })()`);
    };
    const adminCalls: unknown[] = [];
    const restore = withAdmin(adminCalls, 1500);
    try {
      // Past the debounce of a save the service may still have pending
      await new Promise((r) => setTimeout(r, 400));
      const file = path.join(tmpDir, "ai-threads.json");
      const saved = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { version: 1, threads: [] };
      const ids = new Set(threads.map((x) => x.id));
      saved.threads = [...saved.threads.filter((x: { id?: string }) => !ids.has(x.id || "")), ...threads];
      fs.writeFileSync(file, JSON.stringify(saved));
      await startPlugin(token);
      await setViewport(1280, 800, false);

      const plain = await open("c0ffee03", ".ai-err-row");
      assert.deepEqual([plain.retry, plain.check], [true, false], "a reply cut off without a card can be asked again");
      const interrupted = await open("c0ffee02", ".ai-action.interrupted");
      assert.deepEqual(
        [interrupted.retry, interrupted.check],
        [false, true],
        "a card that may have run is checked, not asked for again",
      );
      const waiting = await open(id, ".ai-action.pending .btn-primary");
      assert.match(waiting.banner, /Confirm or cancel the open card to continue\./);
      assert.equal(waiting.retry, false, "an open card is decided, not asked for again");

      // Another tab confirms the card first; this page has not heard of it.
      const service = `http://127.0.0.1:${pluginPort}/`;
      const other = fetch(`${service}?format=ai-action`, {
        method: "POST",
        body: JSON.stringify({ thread: id, actionId, approve: "1", pageToken: token }),
      });
      await waitFor(async () => {
        const res = await fetch(`${service}?format=json&view=ai&thread=${id}&token=${token}`);
        const state = (await res.json()) as { data?: { activeThread?: { items: { status?: string }[] } } };
        return state.data?.activeThread?.items.some((x) => x.status === "running");
      });
      await evalIn(`document.querySelector(".ai-action.pending .btn-primary").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-action.running"))`));
      assert.equal(
        await evalIn<string>(`document.getElementById("toast")?.textContent || ""`),
        "This action is already being executed",
      );
      assert.equal((await other).status, 200);
      assert.deepEqual(adminCalls, [["gateway-keys/concurrency-key", { key: "k1", maxConcurrency: 2 }]], "it ran once");
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      restore();
    }
  });

  test("a message sent while a confirmed change executes and then stopped, or sent between two stops, stays unanswered", async () => {
    assert.ok(magpieStub);
    clearErrors();
    const adminCalls: unknown[] = [];
    const restore = withAdmin(adminCalls, 3000);
    const stub = magpieStub as unknown as Record<string, (...args: unknown[]) => unknown>;
    const chat = stub.chatStream;
    let modelCalls = 0;
    stub.chatStream = (...args: unknown[]) => {
      modelCalls++;
      return chat.apply(magpieStub, args);
    };
    const users = () => evalIn<number>(`document.querySelectorAll(".ai-stream .ai-msg-user").length`);
    const send = async (text: string) => {
      await evalIn(`(() => {
        const box = document.getElementById("ai-input");
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, ${JSON.stringify(text)});
        box.dispatchEvent(new Event("input", { bubbles: true }));
        box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      })()`);
      await waitFor(async () => (await users()) === 2);
    };
    const stop = async () => {
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("[data-ai-stop]"))`));
      await evalIn(`document.querySelector("[data-ai-stop]").click()`);
      await new Promise((r) => setTimeout(r, 200));
    };
    try {
      for (const order of [
        ["send", "stop"],
        ["stop", "send", "stop"],
      ]) {
        const at = order.join(", ");
        adminCalls.length = 0;
        await planChange();
        modelCalls = 0;
        await evalIn(`document.querySelector(".ai-action.pending .ai-action-btns .btn-primary").click()`);
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-action.running"))`));
        for (const step of order) await (step === "send" ? send("what is my spend today?") : stop());
        const ended = `Boolean(document.querySelector(".ai-action.done") && !document.querySelector("[data-ai-stop]"))`;
        await waitFor(() => evalIn<boolean>(ended), 10_000);
        await new Promise((r) => setTimeout(r, 800));
        assert.equal(modelCalls, 0, `${at}: no model call answers the message`);
        assert.equal(adminCalls.length, 1, `${at}: the confirmed change ran`);

        // As the service has the thread
        await goto(
          `http://127.0.0.1:${pluginPort}/?view=ai&thread=${await evalIn<string>(`new URLSearchParams(location.search).get("thread")`)}&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`,
        );
        await waitFor(() => evalIn<boolean>(ended));
        assert.deepEqual(
          await evalIn(
            `[...document.querySelectorAll(".ai-stream .ai-msg-user, .ai-stream .ai-msg-bot")].map((x) => x.className + ": " + x.textContent.slice(0, 40))`,
          ),
          ["ai-msg-user: cap team-alpha at 2 concurrent requests", "ai-msg-user: what is my spend today?"],
          `${at}: the message stays as sent, with no answer`,
        );
      }
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      stub.chatStream = chat;
      restore();
    }
  });

  /** Where a test looks at an action card: the AI page at a desktop's and a phone's width, and the dock. */
  const CARD_PLACES = [
    { name: "page-1316", width: 1316, height: 1900, mobile: false, dock: false },
    { name: "page-390", width: 390, height: 2600, mobile: true, dock: false },
    { name: "dock-1316", width: 1316, height: 900, mobile: false, dock: true },
  ] as const;

  /** The address that shows `thread` in `place`, in `lang` and `theme`. */
  const cardsAt = (thread: string, place: (typeof CARD_PLACES)[number], lang: string, theme: string): string => {
    const look = `lang=${lang}&theme=${theme}${theme === "dark" ? `&tk=${encodeURIComponent(DARK_TK)}` : ""}`;
    const view = place.dock ? "view=usage&period=7d&coai=1" : "view=ai";
    return `http://127.0.0.1:${pluginPort}/?${view}&thread=${thread}&${look}`;
  };

  /**
   * Opens `url` and waits for `count` of `selector` in the new document. The page of a running turn streams until the
   * turn ends, so it never finishes loading, as `goto` waits for.
   */
  const openStreaming = async (url: string, selector: string, count: number): Promise<void> => {
    assert.ok(cdp);
    await evalIn(`window.__left = true`);
    await cdp.send("Page.navigate", { url }, pageSession);
    await waitFor(() =>
      evalIn<boolean>(`!window.__left && document.querySelectorAll(${JSON.stringify(selector)}).length === ${count}`),
    );
    await new Promise((r) => setTimeout(r, 250));
  };

  type CardShown = {
    status: string;
    risk: string;
    folded: boolean;
    badges: string[];
    buttons: string[];
    undo: string;
    fits: boolean;
  };

  /** Each action card in `scope` as the user sees it, and whether it keeps within its place. */
  const cardsShown = (scope: string) =>
    evalIn<CardShown[]>(`[...document.querySelectorAll(${JSON.stringify(`${scope} .ac`)})].map((c) => {
      const box = c.getBoundingClientRect();
      const room = c.parentElement.getBoundingClientRect();
      return {
        status: ["pending", "queued", "running", "done", "failed", "canceled", "interrupted"].find((s) => c.classList.contains(s)),
        risk: ["low", "medium", "high"].find((s) => c.classList.contains(s)) || "",
        folded: c.classList.contains("folded"),
        badges: [...c.querySelectorAll(".badge")].map((b) => b.textContent),
        buttons: [...c.querySelectorAll("button:not(.ac-toggle)")].map((b) => b.textContent.trim()),
        undo: c.querySelector(".ac-undo")?.className || "",
        fits: box.left >= room.left - 0.5 && box.right <= room.right + 0.5 && c.scrollWidth <= c.clientWidth + 1,
      };
    })`);

  test("an action card in every status says what it changes, its risk and whether it can be undone, and a decided one folds to a line that opens on click: on the AI page at 1316 and 390px and in the dock, light and dark, in English and Chinese", async () => {
    type Plan = Awaited<ReturnType<typeof planWriteAction>>;
    const group = { id: "g1", name: "core", accounts: ["anthropic/acct-alpha@example.com"] };
    /** A thread of cards planned in `lang` as a turn plans them, then given the statuses they are shown in. */
    const threadIn = (id: string, lang: "en" | "zh") =>
      withLang(lang, async () => {
        let keys = adminKeys();
        const reader = {
          hasAdmin: true,
          remote: false,
          adminRead: async (p: string) => {
            if (p === "gateway-keys") return { keys: structuredClone(keys) };
            if (p === "account-groups") return { groups: [group] };
            throw new Error(`The stub has no admin/${p}`);
          },
        } as unknown as Magpie;
        // `undo`: planned as a card's Undo plans it, which may use the actions only undo cards have
        const plan = (tool: string, args: Record<string, unknown>, undo = false) =>
          planWriteAction(
            tool,
            { reason: "", ...args },
            { magpie: reader, cli: false, bin: "", ledger: ledger as Ledger, undo },
          );
        const allModels = await plan("set_key_models", { keyId: "team-alpha", models: ["all"] });
        const quotas = await plan("manage_gateway_key", { action: "quotas", keyId: "team-alpha", value: "on" });
        const limit = await plan("set_key_limit", { keyId: "team-beta", action: "add", period: "day", cost: 20 });
        const readOnly = await plan("manage_gateway_key", { action: "access", keyId: "team-beta", value: "read-only" });
        const beta = await plan("set_key_concurrency", { keyId: "team-beta", concurrency: "3" });
        const alpha = await plan("set_key_concurrency", { keyId: "team-alpha", concurrency: "2" });
        const sonnet = { keyId: "team-beta", models: ["claude-sonnet-5-5"] };
        const shown = await plan("set_key_models", sonnet);
        const remove = await plan("manage_account_group", { action: "remove", name: "core" });
        // allModels ran, and someone held team-beta to one model after `shown` was planned
        keys = adminKeys();
        delete keys[0].models;
        keys[1].models = ["claude-opus-5-5"];
        const stale = await plan("set_key_models", sonnet);
        const inverse = allModels.change?.undo;
        assert.ok(inverse);
        const undo = await plan(inverse.tool, inverse.args, true);
        // Undo cards of limit changes: one adding a removed limit back, with what it does to the counter and the order,
        // and one whose limit is gone, which cannot run
        keys[1].limit = { period: "week", cost: 50 };
        const since = "2026-12-05T01:20:41.585789+08:00";
        const back = { keyId: "team-beta", action: "restore", limit: { period: "day", cost: 20, since }, at: 0 };
        const restore = await plan("set_key_limit", back, true);
        const gone = await plan(
          "set_key_limit",
          {
            keyId: "team-beta",
            action: "drop",
            limit: { period: "month", cost: 100 },
          },
          true,
        );
        const card = (p: Plan, status: string, more: Record<string, unknown> = {}) => {
          const { steps: _steps, args: _args, basis: _basis, ...item } = p;
          const undoOf = (more.undoOf as { actionId?: string } | undefined)?.actionId;
          return {
            action: { ...p, status, output: "", ...more, ...(undoOf ? { undoOf } : {}) },
            item: { role: "action", ...item, status, output: "", ...more },
          };
        };
        const undoes = (title: string) => ({ undoOf: { actionId: "e2edone0", title } });
        const cards = [
          card(allModels, "done", { output: "OK", undoneBy: undo.actionId }),
          card(quotas, "done", { output: "OK" }),
          card(limit, "failed", { output: "magpie answered 503: the limits are being saved, try again" }),
          card(readOnly, "canceled"),
          card(beta, "interrupted"),
          card(alpha, "pending"),
          card(stale, "pending", {
            stale: [
              {
                label: shown.change?.rows[0].label,
                shown: shown.change?.rows[0].before,
                now: stale.change?.rows[0].before,
              },
            ],
          }),
          card(remove, "pending"),
          card(undo, "pending", { undoOf: { actionId: allModels.actionId, title: allModels.title } }),
          card(restore, "pending", undoes("Remove key team-beta's limit of $20 per day")),
          card(gone, "pending", undoes("Limit key team-beta to $100 per month")),
        ];
        return {
          id,
          title: "Tidy the keys",
          model: "claude-sonnet-5-5",
          createdAt: Date.now(),
          updatedAt: Date.now(),
          running: false,
          error: "",
          messages: [
            { role: "system", content: "sys" },
            { role: "user", content: "tidy the keys" },
          ],
          items: [
            { role: "user", text: "tidy the keys", at: "" },
            { role: "assistant", text: "Eleven changes are planned.", model: "claude-sonnet-5-5", ms: 1200 },
            ...cards.map((c) => c.item),
          ],
          actions: cards.map((c) => c.action),
        };
      });
    const threads = { en: "acacac01", zh: "acacac02" } as const;
    // Past the debounce of a save the service may still have pending
    await new Promise((r) => setTimeout(r, 400));
    const file = path.join(tmpDir, "ai-threads.json");
    const saved = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { version: 1, threads: [] };
    const ids = new Set<string>(Object.values(threads));
    saved.threads = [
      ...saved.threads.filter((x: { id?: string }) => !ids.has(x.id || "")),
      await threadIn(threads.en, "en"),
      await threadIn(threads.zh, "zh"),
    ];
    fs.writeFileSync(file, JSON.stringify(saved));
    await startPlugin("a".repeat(32));

    for (const lang of ["en", "zh"] as const) {
      const tr = (s: string) => (lang === "zh" ? ZH[s] : s);
      const expected: Omit<CardShown, "fits">[] = [
        { status: "done", risk: "medium", folded: true, badges: [tr("Executed")], buttons: [], undo: "" },
        { status: "done", risk: "low", folded: true, badges: [tr("Executed")], buttons: [tr("Undo")], undo: "" },
        { status: "failed", risk: "medium", folded: true, badges: [tr("Execution failed")], buttons: [], undo: "" },
        { status: "canceled", risk: "high", folded: true, badges: [tr("Cancelled")], buttons: [], undo: "" },
        {
          status: "interrupted",
          risk: "medium",
          folded: false,
          badges: [tr("Interrupted"), tr("Medium risk")],
          buttons: [tr("Ask AI to check")],
          undo: "",
        },
        {
          status: "pending",
          risk: "medium",
          folded: false,
          badges: [tr("Medium risk")],
          buttons: [tr("Confirm"), tr("Cancel")],
          undo: "ac-undo",
        },
        {
          status: "pending",
          risk: "high",
          folded: false,
          badges: [tr("magpie changed"), tr("High risk")],
          buttons: [tr("Confirm with current values"), tr("Cancel")],
          undo: "ac-undo",
        },
        {
          status: "pending",
          risk: "high",
          folded: false,
          badges: [tr("High risk")],
          buttons: [tr("Confirm"), tr("Cancel")],
          undo: "ac-undo no",
        },
        // undo cards say nothing of undoing them in turn
        {
          status: "pending",
          risk: "medium",
          folded: false,
          badges: [tr("Medium risk")],
          buttons: [tr("Confirm"), tr("Cancel")],
          undo: "",
        },
        {
          status: "pending",
          risk: "medium",
          folded: false,
          badges: [tr("Medium risk")],
          buttons: [tr("Confirm"), tr("Cancel")],
          undo: "",
        },
        { status: "pending", risk: "", folded: false, badges: [tr("Can't run")], buttons: [tr("Cancel")], undo: "" },
      ];
      for (const theme of ["dark", "light"]) {
        for (const place of CARD_PLACES) {
          const at = `${place.name} ${theme} ${lang}`;
          const scope = place.dock ? ".coai-body" : ".ai-stream";
          clearErrors();
          await setViewport(place.width, place.height, place.mobile);
          await goto(cardsAt(threads[lang], place, lang, theme));
          await waitFor(() =>
            evalIn<boolean>(`document.querySelectorAll(${JSON.stringify(`${scope} .ac`)}).length === 11`),
          );
          const cards = await cardsShown(scope);
          assert.deepEqual(
            cards.map(({ fits: _, ...c }) => c),
            expected,
            at,
          );
          assert.deepEqual(
            cards.map((c) => c.fits),
            cards.map(() => true),
            `${at}: every card keeps within its place`,
          );
          assert.ok(
            await evalIn<boolean>(`document.documentElement.scrollWidth <= window.innerWidth`),
            `${at}: no sideways scroll`,
          );
          assert.deepEqual(
            await evalIn(
              `[...document.querySelectorAll(${JSON.stringify(`${scope} .ai-batch-bar span:not(.grow)`)})].map((s) => s.textContent)`,
            ),
            [
              tr("Pending actions: {n}").replace("{n}", "5"),
              tr("{n} high-risk: confirm them one by one").replace("{n}", "2"),
            ],
            `${at}: the bar counts the cards that can be confirmed and the high-risk ones it leaves out`,
          );
          if (place.dock)
            await evalIn(`(() => { const b = document.querySelector(".coai-body"); b.scrollTop = b.scrollHeight; })()`);
          await shot(`cards-${place.name}-${theme}-${lang}`);
          assert.deepEqual(pageErrors, [], at);
          assert.deepEqual(consoleErrors, [], at);
        }
      }
    }

    // A folded card opens on click to show what it changed, and that an undo card is open below
    await setViewport(1316, 1900, false);
    await goto(cardsAt(threads.en, CARD_PLACES[0], "en", "dark"));
    await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".ai-stream .ac").length === 11`));
    assert.deepEqual(
      await evalIn(`[...document.querySelectorAll(".ai-stream .ac-undo")].map((x) => x.textContent)`),
      [
        "Can be undone from this card once it has run.",
        "Can be undone from this card once it has run.",
        "Can't be undone: A deleted group can't be restored from the card.",
      ],
      "an irreversible change says so before it is confirmed",
    );
    assert.deepEqual(
      await evalIn(`[...document.querySelectorAll(".ai-stream .ac.pending")].slice(-2).map((c) => ({
        notes: [...c.querySelectorAll(".ac-notes li")].map((x) => x.textContent),
        notice: c.querySelector(".ac-notice")?.textContent || "",
      }))`),
      [
        {
          notes: [
            // magpie's time with its own offset, shown in the reader's zone, which Chrome takes from this process
            `Its usage counts from the start of its period again, not from its reset at ${fmtClock("2026-12-05T01:20:41.585789+08:00")}.`,
            "magpie adds it after the key's other limits, as limit #2; it was #1.",
          ],
          notice: "",
        },
        { notes: [], notice: "Key team-beta no longer has its limit of $100 per month, so there is nothing to undo." },
      ],
      "an undo card says what it does beyond its rows, or why it cannot run",
    );
    await evalIn(`document.querySelector(".ai-stream .ac.folded .ac-toggle").click()`);
    assert.deepEqual(
      await evalIn(`(() => {
        const c = document.querySelector(".ai-stream .ac.folded");
        return {
          expanded: c.querySelector(".ac-toggle").getAttribute("aria-expanded"),
          rows: [...c.querySelectorAll(".ac-row")].map((r) => r.textContent),
          undone: c.querySelector(".ac-undone")?.textContent,
          output: c.querySelector(".ac-out")?.textContent,
        };
      })()`),
      {
        expanded: "true",
        rows: ["Allowed modelsBefore: claude-opus-5-5, claude-sonnet-5-5→After: All models"],
        undone: "An undo card is open below.",
        output: "OK",
      },
    );
    await shot("cards-opened-done-1316-dark-en");
    await evalIn(`document.querySelector(".ai-stream .ac.folded .ac-toggle").click()`);
    assert.equal(
      await evalIn(`document.querySelector(".ai-stream .ac.folded .ac-rows")`),
      null,
      "a second click folds it",
    );
  });

  test('"Confirm all" runs the open cards one after another, showing the one executing and the ones queued, and leaves a high-risk card for the user to decide on its own', async () => {
    const calls: unknown[] = [];
    let open = () => {};
    const gate = new Promise<void>((r) => {
      open = r;
    });
    const restore = withAdmin(calls, 0, { gate });
    try {
      clearErrors();
      await planChange("cap both teams");
      await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".ai-stream .ai-action.pending").length === 3`));
      const thread = await evalIn<string>(`new URLSearchParams(location.search).get("thread")`);
      assert.deepEqual(
        await evalIn(`[...document.querySelectorAll(".ai-stream .ac-title")].map((x) => x.textContent)`),
        [
          "Lower key team-alpha's cap on requests at once from 4 to 2",
          "Cap key team-beta's requests at once at 3",
          "Make key team-beta read-only",
        ],
      );
      await evalIn(`document.querySelector(".ai-batch-bar .btn-primary").click()`);
      const statuses = `[...document.querySelectorAll(".ai-stream .ac")].map((c) => [...c.classList].find((s) => ["pending", "queued", "running", "done", "canceled"].includes(s)))`;
      await waitFor(async () => (await evalIn<string[]>(statuses)).join() === "running,queued,pending");
      for (const lang of ["en", "zh"] as const) {
        const tr = (s: string) => (lang === "zh" ? ZH[s] : s);
        for (const theme of ["dark", "light"]) {
          for (const place of CARD_PLACES) {
            const at = `${place.name} ${theme} ${lang}`;
            const scope = place.dock ? ".coai-body" : ".ai-stream";
            await setViewport(place.width, place.dock ? place.height : 1100, place.mobile);
            // The page of a running turn streams until the turn ends, so it never finishes loading.
            await openStreaming(cardsAt(thread, place, lang, theme), `${scope} .ac`, 3);
            const cards = await cardsShown(scope);
            assert.deepEqual(
              cards.map((c) => [c.status, c.badges, c.buttons, c.fits]),
              [
                ["running", [tr("Executing…"), tr("Medium risk")], [], true],
                ["queued", [tr("Queued"), tr("Medium risk")], [], true],
                ["pending", [tr("High risk")], [tr("Confirm"), tr("Cancel")], true],
              ],
              at,
            );
            if (place.dock)
              await evalIn(
                `(() => { const b = document.querySelector(".coai-body"); b.scrollTop = b.scrollHeight; })()`,
              );
            await shot(`cards-running-${place.name}-${theme}-${lang}`);
          }
        }
      }
      assert.deepEqual(calls, [], "nothing ran while magpie took its time");
      await setViewport(1280, 900, false);
      await openStreaming(cardsAt(thread, CARD_PLACES[0], "en", "dark"), ".ai-stream .ac", 3);
      open();
      await waitFor(async () => (await evalIn<string[]>(statuses)).join() === "done,done,pending", 8000);
      assert.deepEqual(calls, [
        ["gateway-keys/concurrency-key", { key: "k1", maxConcurrency: 2 }],
        ["gateway-keys/concurrency-key", { key: "k2", maxConcurrency: 3 }],
      ]);
      await evalIn(`document.querySelector(".ai-stream .ac.pending .ac-btns .text.action").click()`);
      await waitFor(
        () =>
          evalIn<boolean>(
            `document.querySelector(".ai-stream").textContent.includes("The caps are set.") && !document.querySelector("[data-ai-stop]")`,
          ),
        8000,
      );
      assert.deepEqual(await evalIn<string[]>(statuses), ["done", "done", "canceled"]);
      assert.equal(calls.length, 2, "the high-risk card did not run");
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      open();
      restore();
    }
  });

  test("a card whose values magpie changed after it was planned runs nothing on Confirm, shows magpie's values now and runs once confirmed again; its Undo plans the inverse change as a card of its own, which puts the value back once confirmed", async () => {
    const calls: unknown[] = [];
    const keys = adminKeys();
    const reads = { delayMs: 0 };
    const restore = withAdmin(calls, 0, { keys, reads });
    const title = () =>
      evalIn<string[]>(
        `[...document.querySelectorAll(".ai-stream .ac-title, .ai-stream .ac-line-title")].map((x) => x.textContent)`,
      );
    try {
      clearErrors();
      await planChange();
      assert.deepEqual(await title(), ["Lower key team-alpha's cap on requests at once from 4 to 2"]);
      // The thread's own update can bring the stale card before the answer to Confirm, whose toast and button state
      // come with that answer. The page handles the answer in the microtasks after reading its body; the timer counts
      // it after them.
      await evalIn(`(() => {
        window.__confirmed = 0;
        const fetch = window.fetch;
        window.fetch = (url, init) => {
          if (new URL(String(url), location.href).searchParams.get("format") !== "ai-action") return fetch(url, init);
          return fetch(url, init).then((res) => {
            const json = res.json.bind(res);
            res.json = () => json().then((body) => {
              setTimeout(() => window.__confirmed++);
              return body;
            });
            return res;
          });
        };
      })()`);
      // Someone changes the cap before the user confirms
      keys[0].maxConcurrency = 3;
      await evalIn(`document.querySelector(".ai-action.pending .ai-action-btns .btn-primary").click()`);
      await waitFor(() => evalIn<boolean>(`window.__confirmed === 1`));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-stream .ac.pending .ac-notice"))`));
      assert.deepEqual(
        await evalIn(`(() => {
          const c = document.querySelector(".ai-stream .ac");
          return {
            badges: [...c.querySelectorAll(".badge")].map((b) => b.textContent),
            fields: [...c.querySelectorAll(".ac-stale li")].map((x) => x.textContent),
            rows: [...c.querySelectorAll(".ac-row")].map((r) => r.textContent),
            confirm: c.querySelector(".ac-btns .btn-primary").textContent,
            toast: document.getElementById("toast")?.textContent || "",
          };
        })()`),
        {
          badges: ["magpie changed", "Medium risk"],
          fields: ["Max concurrent requests: the card showed 4, magpie has 3"],
          rows: ["Max concurrent requestsBefore: 3→After: 2"],
          confirm: "Confirm with current values",
          toast: "magpie changed since this was planned, so nothing ran: check the new values and confirm again",
        },
      );
      assert.deepEqual(await title(), ["Lower key team-alpha's cap on requests at once from 3 to 2"]);
      assert.deepEqual(calls, [], "nothing ran");
      await shot("stale-page-1280-dark-en");

      await evalIn(`document.querySelector(".ai-action.pending .ai-action-btns .btn-primary").click()`);
      await waitFor(
        () =>
          evalIn<boolean>(
            `document.querySelector(".ai-stream").textContent.includes("Concurrency of team-alpha is now 2.") && !document.querySelector("[data-ai-stop]")`,
          ),
        8000,
      );
      assert.deepEqual(calls, [["gateway-keys/concurrency-key", { key: "k1", maxConcurrency: 2 }]]);
      assert.equal(keys[0].maxConcurrency, 2);

      // Undo, from the done card's line; while magpie is read for it, Undo cannot be asked for again
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-stream .ac.done .ac-line-undo"))`));
      reads.delayMs = 800;
      await evalIn(`document.querySelector(".ai-stream .ac.done .ac-line-undo").click()`);
      await waitFor(() =>
        evalIn<boolean>(`document.querySelector(".ai-stream .ac.done .ac-line-undo")?.disabled === true`),
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-stream .ac.pending .ac-undoes"))`));
      reads.delayMs = 0;
      assert.deepEqual(await title(), [
        "Lower key team-alpha's cap on requests at once from 3 to 2",
        "Raise key team-alpha's cap on requests at once from 2 to 3",
      ]);
      assert.deepEqual(
        await evalIn(`(() => {
          const c = document.querySelector(".ai-stream .ac.pending");
          return {
            undoes: c.querySelector(".ac-undoes").textContent,
            undoLine: c.querySelector(".ac-undo")?.textContent || "",
            rows: [...c.querySelectorAll(".ac-row")].map((r) => r.textContent),
            again: Boolean(document.querySelector(".ai-stream .ac.done .ac-line-undo")),
            toast: document.getElementById("toast")?.textContent || "",
          };
        })()`),
        {
          undoes: "Undoes: Lower key team-alpha's cap on requests at once from 3 to 2",
          undoLine: "",
          rows: ["Max concurrent requestsBefore: 2→After: 3"],
          again: false,
          toast: "An undo card was added: confirm it to undo the change",
        },
      );
      assert.equal(calls.length, 1, "the undo waits for its confirmation");
      await shot("undo-page-1280-dark-en");

      await evalIn(`document.querySelector(".ai-stream .ac.pending .ac-btns .btn-primary").click()`);
      await waitFor(
        () =>
          evalIn<boolean>(
            `document.querySelectorAll(".ai-stream .ac.done").length === 2 && !document.querySelector("[data-ai-stop]")`,
          ),
        8000,
      );
      assert.deepEqual(calls[1], ["gateway-keys/concurrency-key", { key: "k1", maxConcurrency: 3 }]);
      assert.equal(keys[0].maxConcurrency, 3, "the cap is back to what it was");
      await evalIn(`document.querySelector(".ai-stream .ac.done .ac-toggle").click()`);
      assert.equal(
        await evalIn(`document.querySelector(".ai-stream .ac.done .ac-undone")?.textContent`),
        "Undone by the card below.",
      );
      assert.equal(
        await evalIn(`document.querySelectorAll(".ai-stream .ac-line-undo").length`),
        0,
        "the change is undone, and an undo is not undone in turn",
      );
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      restore();
    }
  });

  /** Gives a file field of the page `paths`, as the file picker does. */
  const setFiles = async (selector: string, paths: string[], sid = pageSession): Promise<void> => {
    assert.ok(cdp);
    const doc = await cdp.send("DOM.getDocument", { depth: -1, pierce: true }, sid);
    const root = (doc.root as { nodeId: number }).nodeId;
    const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root, selector }, sid);
    assert.ok(nodeId, `no ${selector}`);
    await cdp.send("DOM.setFileInputFiles", { nodeId, files: paths }, sid);
  };
  /** Pastes `files` (fileExpr expressions) into the element `target` selects. */
  const pasteFiles = (target: string, files: string[], sid = pageSession) =>
    evalIn(
      `(() => {
        const dt = new DataTransfer();
        for (const f of [${files.join(",")}]) dt.items.add(f);
        document.querySelector(${JSON.stringify(target)}).dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
      })()`,
      sid,
    );
  /**
   * Drags `files` over the element `target` selects and drops them there; with `hover` it only drags them over, and
   * gives the drop hint's text after the next frame.
   */
  const dragFiles = (target: string, files: string[], hover = false) =>
    evalIn<string>(`(async () => {
      const dt = new DataTransfer();
      for (const f of [${files.join(",")}]) dt.items.add(f);
      const el = document.querySelector(${JSON.stringify(target)});
      el.dispatchEvent(new DragEvent("dragover", { dataTransfer: dt, bubbles: true, cancelable: true }));
      if (!${hover}) {
        el.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
        return "";
      }
      await new Promise((r) => requestAnimationFrame(() => setTimeout(r)));
      return document.querySelector(".ai-drop-hint")?.textContent || "";
    })()`);
  /** The composer's attached images by name, whether each has loaded, and what its note says. */
  const composer = (scope: string, sid = pageSession) =>
    evalIn<{ names: string[]; note: string; loaded: boolean }>(
      `(() => {
        const box = document.querySelector(${JSON.stringify(scope)});
        const items = [...box.querySelectorAll(".ai-attach-item")];
        return {
          names: items.map((li) => li.title.split(" · ")[0]),
          note: box.querySelector(".ai-attach-note-text")?.textContent || "",
          loaded: items.every((li) => li.querySelector("img").naturalWidth > 0),
        };
      })()`,
      sid,
    );
  /** Waits until the composer shows `n` attached images, each loaded. */
  const attached = (scope: string, n: number) =>
    waitFor(async () => {
      const c = await composer(scope);
      return c.names.length === n && c.loaded;
    });
  const typeAndSend = (box: string, text: string) =>
    evalIn(`(() => {
      const box = document.querySelector(${JSON.stringify(box)});
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, ${JSON.stringify(text)});
      box.dispatchEvent(new Event("input", { bubbles: true }));
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    })()`);
  const lastUserParts = (): { type: string; text?: string; image_url?: { url: string } }[] => {
    const user = magpieStub?.lastMessages.findLast((m) => m.role === "user");
    assert.ok(Array.isArray(user?.content), "the last user message has parts");
    return user.content;
  };

  test("the AI page takes images by its button, a paste and a drop, shows each as a thumbnail to remove, takes up to 4 PNG, JPEG, WebP or GIF images, shrinks a large one, and sends them as the gateway's image parts; after a reload the message shows them, larger on a click", async () => {
    await setViewport(1316, 900, false);
    clearErrors();
    const url = `http://127.0.0.1:${pluginPort}/?view=ai&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`;
    await goto(url);
    await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("ai-input"))`));
    const newChat = await evalIn<boolean>(`(() => {
      const btn = [...document.querySelectorAll(".ai-subbar button")].find((b) => b.textContent.includes("New chat"));
      btn?.click();
      return Boolean(btn);
    })()`);
    if (newChat) await waitFor(() => evalIn<boolean>(`!document.querySelector(".ai-stream")`));

    const red = solidPng(40, 30, [220, 30, 30]);
    const redPath = path.join(tmpDir, "red.png");
    fs.writeFileSync(redPath, red);
    assert.deepEqual(
      await evalIn(`(() => {
        const b = document.querySelector(".ai-dock [data-ai-attach]");
        return { disabled: b.disabled, aria: b.getAttribute("aria-disabled"), label: b.getAttribute("aria-label") };
      })()`),
      { disabled: false, aria: null, label: "Attach images" },
    );
    await setFiles(".ai-dock input[data-ai-file]", [redPath]);
    await attached(".ai-dock", 1);

    await pasteFiles("#ai-input", [fileExpr("blue.png", "image/png", solidPng(30, 30, [30, 60, 220]))]);
    await attached(".ai-dock", 2);

    // A drag over the conversation shows where to drop; the drop attaches.
    const green = fileExpr("green.png", "image/png", solidPng(30, 30, [30, 200, 60]));
    assert.equal(await dragFiles(".ai-main", [green], true), "Drop images to attach");
    await dragFiles(".ai-main", [green]);
    await attached(".ai-dock", 3);
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".ai-drop-hint")`));

    await evalIn(`document.querySelector('.ai-attach-x[aria-label="Remove blue.png"]').click()`);
    await waitFor(async () => (await composer(".ai-dock")).names.join() === "red.png,green.png");

    // A file of another type is not attached, and the composer says why.
    await dragFiles(".ai-box", [fileExpr("notes.txt", "text/plain", Buffer.from("hello"))]);
    await waitFor(async () => (await composer(".ai-dock")).note.includes("notes.txt was not attached"));
    assert.equal(
      (await composer(".ai-dock")).note,
      "notes.txt was not attached: only PNG, JPEG, WebP and GIF images can be sent",
    );

    // A large image is drawn smaller before it is sent; past 4 images the rest are left out, saying how many.
    await pasteFiles("#ai-input", [fileExpr("wide.png", "image/png", solidPng(3000, 1500, [250, 200, 0]))]);
    await attached(".ai-dock", 3);
    await pasteFiles("#ai-input", [
      fileExpr("four.png", "image/png", solidPng(20, 20, [0, 0, 0])),
      fileExpr("five.png", "image/png", solidPng(20, 20, [255, 255, 255])),
    ]);
    await attached(".ai-dock", 4);
    assert.deepEqual(await composer(".ai-dock"), {
      names: ["red.png", "green.png", "wide.png", "four.png"],
      note: "A message takes up to 4 images; 1 not attached",
      loaded: true,
    });
    await shot("ai-attach-1316-dark");

    await typeAndSend("#ai-input", "what do these show?");
    await waitFor(
      () =>
        evalIn<boolean>(
          `document.querySelector(".ai-stream")?.textContent.includes("I see 4 images.") && Boolean(document.querySelector("[data-ai-send]"))`,
        ),
      8000,
    );
    const parts = lastUserParts();
    assert.deepEqual(parts[0], { type: "text", text: "what do these show?" });
    assert.equal(parts.length, 5);
    assert.ok(
      parts.slice(1).every((p) => p.type === "image_url" && p.image_url?.url.startsWith("data:image/png;base64,")),
    );
    const sent = parts.slice(1).map((p) => Buffer.from(String(p.image_url?.url).split(",")[1], "base64"));
    assert.ok(sent[0].equals(red), "a small image is sent as it is");
    assert.deepEqual(pngSize(sent[2]), [2000, 1000], "a large image is drawn 2000 px wide");
    assert.deepEqual(await composer(".ai-dock"), { names: [], note: "", loaded: true });
    assert.equal(await evalIn(`document.querySelectorAll(".ai-msg-user .ai-msg-image img").length`), 4);

    // After a reload the message's images come from the service, one by one, and are not in the page's state.
    const thread = await waitFor(() => evalIn<string>(`new URLSearchParams(location.search).get("thread") || ""`));
    await goto(`${url}&thread=${thread}`);
    await waitFor(() =>
      evalIn<boolean>(
        `(() => { const imgs = [...document.querySelectorAll(".ai-msg-user .ai-msg-image img")]; return imgs.length === 4 && imgs.every((i) => i.complete && i.naturalWidth > 0); })()`,
      ),
    );
    const state = await evalIn<string>(`document.getElementById("state").textContent`);
    assert.ok(!state.includes(red.toString("base64")), "the page state carries no image bytes");
    assert.ok(state.includes('"images":[{"id"'), "the page state names the message's images");

    await evalIn(`document.querySelectorAll(".ai-msg-user .ai-msg-image")[2].click()`);
    await waitFor(() => evalIn<boolean>(`document.querySelector(".ai-viewer img")?.naturalWidth > 0`));
    assert.deepEqual(
      await evalIn(`({
        w: document.querySelector(".ai-viewer img").naturalWidth,
        name: document.querySelector(".ai-viewer-name").textContent,
        focus: document.activeElement?.className,
      })`),
      { w: 2000, name: "wide.png", focus: "ai-viewer-close" },
    );
    await shot("ai-image-viewer-1316-dark");
    await cdp?.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape" }, pageSession);
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".ai-viewer")`));
    assert.match(await evalIn<string>(`location.search`), /view=ai/);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("a file dropped beside the drop zones, on the AI page's header or on a data view outside the dock, leaves the page and the message being written as they were", async () => {
    await setViewport(1316, 900, false);
    clearErrors();
    const file = path.join(tmpDir, "dropped.png");
    fs.writeFileSync(file, solidPng(20, 20, [10, 120, 200]));
    const theme = `lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`;
    const cases = [
      { name: "AI page header", url: `?view=ai&${theme}`, input: "#ai-input", target: "header.bar", scope: ".ai-dock" },
      {
        name: "data view beside the dock",
        url: `?view=usage&${theme}&coai=1`,
        input: "#coai-input",
        target: ".view-stage",
        scope: "#coai-win",
      },
    ];
    for (const c of cases) {
      await goto(`http://127.0.0.1:${pluginPort}/${c.url}`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(${JSON.stringify(c.input)}))`));
      await evalIn(`(() => {
        const box = document.querySelector(${JSON.stringify(c.input)});
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, "a message being written");
        box.dispatchEvent(new Event("input", { bubbles: true }));
        window.__E2E_STAY = 1;
      })()`);
      // The browser opens a dropped file in place of the page unless its dragover and drop are canceled.
      assert.deepEqual(
        await evalIn(`(() => {
          const el = document.querySelector(${JSON.stringify(c.target)});
          const dt = new DataTransfer();
          dt.items.add(${fileExpr("dropped.png", "image/png", solidPng(4, 4, [10, 120, 200]))});
          const over = new DragEvent("dragover", { dataTransfer: dt, bubbles: true, cancelable: true });
          const canceled = { dragover: !el.dispatchEvent(over), effect: dt.dropEffect };
          const drop = new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true });
          return { ...canceled, drop: !el.dispatchEvent(drop) };
        })()`),
        { dragover: true, effect: "none", drop: true },
        c.name,
      );
      const at = await evalIn<{ x: number; y: number }>(`(() => {
        const r = document.querySelector(${JSON.stringify(c.target)}).getBoundingClientRect();
        return { x: r.left + 40, y: r.top + Math.min(r.height / 2, 60) };
      })()`);
      // Then a drop as the mouse makes it.
      const data = { items: [], files: [file], dragOperationsMask: 1 };
      for (const type of ["dragEnter", "dragOver", "drop"]) {
        await cdp?.send("Input.dispatchDragEvent", { type, x: at.x, y: at.y, data }, pageSession);
      }
      await new Promise((r) => setTimeout(r, 800));
      const after = await evalIn<{ stay: unknown; draft: string; path: string }>(`({
        stay: window.__E2E_STAY,
        draft: document.querySelector(${JSON.stringify(c.input)})?.value,
        path: location.pathname,
      })`);
      assert.deepEqual(after, { stay: 1, draft: "a message being written", path: "/" }, c.name);
      assert.deepEqual((await composer(c.scope)).names, [], `${c.name}: nothing is attached`);
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("with a model that does not read images the attach button says so and offers one that does, and an image already attached holds the send; a page that reaches the service by page loads only disables the button with the reason", async () => {
    await setViewport(1316, 900, false);
    clearErrors();
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=ai&lang=en&theme=light&tk=${encodeURIComponent(LIGHT_TK)}&am=claude-opus-5-5`,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("ai-input"))`));
    const button = () =>
      evalIn<{ disabled: boolean; aria: string | null; title: string }>(`(() => {
        const b = document.querySelector(".ai-dock [data-ai-attach]");
        return { disabled: b.disabled, aria: b.getAttribute("aria-disabled"), title: b.title };
      })()`);
    assert.deepEqual(await button(), {
      disabled: false,
      aria: "true",
      title: "claude-opus-5-5 can't read images",
    });
    const red = fileExpr("red.png", "image/png", solidPng(10, 10, [220, 30, 30]));
    await pasteFiles("#ai-input", [red]);
    await waitFor(async () => (await composer(".ai-dock")).note !== "");
    assert.deepEqual(await composer(".ai-dock"), {
      names: [],
      note: "claude-opus-5-5 can't read images",
      loaded: true,
    });
    assert.equal(
      await evalIn(`document.querySelector(".ai-attach-switch")?.textContent`),
      "Switch to claude-sonnet-5-5",
    );
    await shot("ai-attach-no-vision-1316-light");

    await evalIn(`document.querySelector(".ai-attach-switch").click()`);
    await waitFor(() =>
      evalIn<boolean>(`document.getElementById("ai-model-btn").textContent.includes("claude-sonnet-5-5")`),
    );
    assert.deepEqual(await button(), {
      disabled: false,
      aria: null,
      title: "Attach images, or paste or drop them here",
    });
    await pasteFiles("#ai-input", [red]);
    await attached(".ai-dock", 1);

    // Back on the model that cannot read it, the image stays, the composer says why, and Send waits.
    await evalIn(`document.getElementById("ai-model-btn").click()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".pop [role=option]"))`));
    await evalIn(
      `[...document.querySelectorAll(".pop [role=option]")].find((x) => x.textContent.includes("claude-opus-5-5")).click()`,
    );
    await waitFor(() =>
      evalIn<boolean>(`document.getElementById("ai-model-btn").textContent.includes("claude-opus-5-5")`),
    );
    assert.deepEqual(await composer(".ai-dock"), {
      names: ["red.png"],
      note: "claude-opus-5-5 can't read images",
      loaded: true,
    });
    assert.equal(
      await evalIn(`document.querySelector(".ai-attach-switch")?.textContent`),
      "Switch to claude-sonnet-5-5",
    );
    assert.equal(await evalIn(`document.querySelector("[data-ai-send]").disabled`), true);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);

    // Where fetch does not reach the service, nothing can be uploaded: the button is off and says why.
    blockCrossOriginFetch = true;
    try {
      await goto(`http://127.0.0.1:${proxyPort}/host`);
      const sid = await waitFor(() => frameWhere(`Boolean(document.querySelector(".coai-fab"))`), 8000);
      await evalIn(`document.querySelector(".coai-fab").click()`, sid);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#coai-win [data-ai-attach]"))`, sid));
      const reason = "Images can't be attached here: this page reaches the Insights service by page loads only";
      assert.deepEqual(
        await evalIn(
          `(() => {
          const b = document.querySelector("#coai-win [data-ai-attach]");
          return { disabled: b.disabled, title: b.title };
        })()`,
          sid,
        ),
        { disabled: true, title: reason },
      );
      await pasteFiles("#coai-input", [red], sid);
      await waitFor(async () => (await composer("#coai-win", sid)).note !== "");
      assert.deepEqual(await composer("#coai-win", sid), { names: [], note: reason, loaded: true });
    } finally {
      blockCrossOriginFetch = false;
    }
  });

  test("the AI model picker shows each model's window and whether it reasons, in English and Chinese, wide and on a phone", async () => {
    const cases = [
      { w: 1316, h: 900, mobile: false, lang: "en", reasoning: "reasoning" },
      { w: 390, h: 844, mobile: true, lang: "zh", reasoning: "\u63a8\u7406" },
      { w: 390, h: 844, mobile: true, lang: "en", reasoning: "reasoning" },
      { w: 1316, h: 900, mobile: false, lang: "zh", reasoning: "\u63a8\u7406" },
    ];
    for (const c of cases) {
      const at = `${c.w} ${c.lang}`;
      await setViewport(c.w, c.h, c.mobile);
      clearErrors();
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=ai&lang=${c.lang}&theme=light&tk=${encodeURIComponent(LIGHT_TK)}`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("ai-model-btn"))`));
      await evalIn(`document.getElementById("ai-model-btn").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".pop [role=option]"))`));
      const rows = await evalIn<{ name: string; sub: string; inside: boolean }[]>(`(() => {
        const pop = document.querySelector(".pop").getBoundingClientRect();
        return [...document.querySelectorAll(".pop [role=option]")].map((li) => {
          const sub = li.querySelector(".n");
          const r = sub?.getBoundingClientRect();
          return {
            name: li.querySelector(".name").textContent,
            sub: sub?.textContent || "",
            inside: !r || (r.left >= pop.left - 0.5 && r.right <= pop.right + 0.5),
          };
        });
      })()`);
      assert.deepEqual(
        rows,
        [
          { name: "claude-sonnet-5-5", sub: `1M \u00b7 ${c.reasoning}`, inside: true },
          { name: "claude-opus-5-5", sub: "200K", inside: true },
        ],
        at,
      );
      await shot(`ai-model-facts-${c.w}-${c.lang}`);
      assert.deepEqual(pageErrors, [], at);
      assert.deepEqual(consoleErrors, [], at);
    }
  });

  /** Opens a new AI chat in `lang` and asks two questions, each answered before the next. */
  const twoExchanges = async (lang: string, theme = "light"): Promise<void> => {
    const tk = theme === "light" ? LIGHT_TK : DARK_TK;
    await goto(`http://127.0.0.1:${pluginPort}/?view=ai&lang=${lang}&theme=${theme}&tk=${encodeURIComponent(tk)}`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("ai-input"))`));
    for (const [n, q] of ["What did key k-1 spend today?", "And yesterday?"].entries()) {
      await typeAndSend("#ai-input", q);
      await waitFor(
        () =>
          evalIn<boolean>(
            `document.querySelectorAll(".ai-stream .ai-msg-bot").length === ${n + 1} && Boolean(document.querySelector("[data-ai-send]"))`,
          ),
        8000,
      );
    }
  };

  /** The compaction lines the thread shows: their head, whether open, and their summary's text. */
  const compactedLines = () =>
    evalIn<
      { head: string; open: boolean; body: string }[]
    >(`[...document.querySelectorAll(".ai-stream .ai-compacted")].map((d) => ({
      head: d.querySelector("summary b").textContent,
      open: d.open,
      body: d.querySelector(".ai-compacted-body").textContent,
    }))`);

  test("Compact now in the AI page's menu on a phone replaces the earlier conversation with the model's summary, shown as a line that unfolds to it, in English and Chinese", async () => {
    await setViewport(390, 844, true);
    for (const [lang, head, item] of [
      ["en", "Earlier conversation compacted", "Compact now"],
      ["zh", "\u8f83\u65e9\u7684\u5bf9\u8bdd\u5df2\u538b\u7f29", "\u7acb\u5373\u538b\u7f29"],
    ]) {
      clearErrors();
      assert.ok(magpieStub);
      const before = magpieStub.summaries;
      await twoExchanges(lang);
      await evalIn(`document.querySelector(".head-more").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".page-menu"))`));
      const items = await evalIn<{ text: string; disabled: boolean }[]>(
        `[...document.querySelectorAll(".page-menu [role=menuitem]")].map((b) => ({ text: b.textContent, disabled: b.disabled }))`,
      );
      assert.deepEqual(
        items.find((x) => x.text === item),
        { text: item, disabled: false },
        `${lang}: the menu offers it`,
      );
      await evalIn(
        `[...document.querySelectorAll(".page-menu [role=menuitem]")].find((b) => b.textContent === ${JSON.stringify(item)}).click()`,
      );
      await waitFor(async () => (await compactedLines()).length === 1, 8000);
      assert.equal(magpieStub.summaries, before + 1, `${lang}: the model was asked once for a summary`);
      const [line] = await compactedLines();
      assert.deepEqual([line.head, line.open], [head, false], `${lang}: a folded line`);
      await evalIn(`document.querySelector(".ai-stream .ai-compacted summary").click()`);
      const open = (await compactedLines())[0];
      assert.equal(open.open, true);
      assert.match(open.body, /key k-1 spent \$12\.30/, `${lang}: it unfolds to the summary`);
      const fits = await evalIn<boolean>(`(() => {
        const r = document.querySelector(".ai-stream .ai-compacted").getBoundingClientRect();
        return r.right <= document.documentElement.clientWidth + 0.5 && document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1;
      })()`);
      assert.equal(fits, true, `${lang}: the line fits the phone`);
      await shot(`ai-compacted-390-${lang}`);
      // The next question goes on from the summary, the earlier exchange no longer sent as it was.
      await typeAndSend("#ai-input", "What is left?");
      await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".ai-stream .ai-msg-bot").length === 3`), 8000);
      const sent = magpieStub.lastMessages.map((m) => String(m.content));
      assert.ok(sent.some((c) => c.startsWith("[System notice] The conversation before this point was compacted")));
      assert.ok(!sent.includes("What did key k-1 spend today?"), `${lang}: the first exchange is summarised`);
      assert.deepEqual(pageErrors, [], lang);
      assert.deepEqual(consoleErrors, [], lang);
    }
  });

  test("the AI page offers the model's reasoning levels beside its picker and sends the one picked, keeps it with the chat, and hides it for a model without levels, in English and Chinese, wide and on a phone", async () => {
    const cases = [
      { w: 1316, h: 900, mobile: false, lang: "en", def: "Default effort", modelDefault: "Model's default" },
      {
        w: 390,
        h: 844,
        mobile: true,
        lang: "zh",
        def: "\u9ed8\u8ba4\u5f3a\u5ea6",
        modelDefault: "\u6a21\u578b\u9ed8\u8ba4",
      },
      { w: 390, h: 844, mobile: true, lang: "en", def: "Default effort", modelDefault: "Model's default" },
      {
        w: 1316,
        h: 900,
        mobile: false,
        lang: "zh",
        def: "\u9ed8\u8ba4\u5f3a\u5ea6",
        modelDefault: "\u6a21\u578b\u9ed8\u8ba4",
      },
    ];
    const effortText = () => evalIn<string | null>(`document.getElementById("ai-effort-btn")?.textContent ?? null`);
    for (const c of cases) {
      const at = `${c.w} ${c.lang}`;
      await setViewport(c.w, c.h, c.mobile);
      clearErrors();
      assert.ok(magpieStub);
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=ai&lang=${c.lang}&theme=dark&tk=${encodeURIComponent(DARK_TK)}&am=claude-sonnet-5-5`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("ai-effort-btn"))`));
      assert.equal(await effortText(), c.def, `${at}: the model's default at first`);
      await evalIn(`document.getElementById("ai-effort-btn").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".pop [role=option]"))`));
      assert.deepEqual(
        await evalIn<string[]>(`[...document.querySelectorAll(".pop [role=option] .name")].map((x) => x.textContent)`),
        [c.modelDefault, "low", "medium", "high"],
        at,
      );
      const inView = await evalIn<boolean>(`(() => {
        const r = document.querySelector(".pop").getBoundingClientRect();
        return r.left >= 0 && r.top >= 0 && r.right <= innerWidth + 0.5 && r.bottom <= innerHeight + 0.5;
      })()`);
      assert.equal(inView, true, `${at}: the picker is in view`);
      await evalIn(
        `[...document.querySelectorAll(".pop [role=option]")].find((x) => x.querySelector(".name").textContent === "high").click()`,
      );
      await waitFor(async () => (await effortText()) === "high");
      const overflow = await evalIn<boolean>(
        `document.documentElement.scrollWidth > document.documentElement.clientWidth + 1`,
      );
      assert.equal(overflow, false, `${at}: nothing spills out`);
      await shot(`ai-effort-${c.w}-${c.lang}`);
      await typeAndSend("#ai-input", "Think hard about key k-1.");
      await waitFor(
        () =>
          evalIn<boolean>(
            `Boolean(document.querySelector(".ai-stream .ai-msg-bot")) && Boolean(document.querySelector("[data-ai-send]"))`,
          ),
        8000,
      );
      assert.equal(magpieStub.lastEffort, "high", `${at}: sent with the message`);
      // The chat keeps it: opened again, it shows the effort its messages asked for.
      const thread = await evalIn<string>(`new URLSearchParams(location.search).get("thread")`);
      assert.ok(thread);
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=ai&lang=${c.lang}&theme=dark&tk=${encodeURIComponent(DARK_TK)}&am=claude-sonnet-5-5&thread=${thread}`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("ai-effort-btn"))`));
      assert.equal(await effortText(), "high", `${at}: kept with the chat`);
      // A model that lists no levels has no effort to pick.
      await evalIn(`document.getElementById("ai-model-btn").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".pop [role=option]"))`));
      await evalIn(
        `[...document.querySelectorAll(".pop [role=option]")].find((x) => x.textContent.includes("claude-opus-5-5")).click()`,
      );
      await waitFor(async () => (await effortText()) === null);
      assert.deepEqual(pageErrors, [], at);
      assert.deepEqual(consoleErrors, [], at);
    }
  });

  test("the composer's context meter shows the chat's tokens against its budget, says where it compacts, and its menu compacts it now, in English and Chinese, wide and on a phone, light and dark", async () => {
    const cases = [
      { w: 1316, h: 900, mobile: false, lang: "en", theme: "light", near: "Near 102K", item: "Compact now" },
      { w: 390, h: 844, mobile: true, lang: "zh", theme: "dark", near: "102K", item: "\u7acb\u5373\u538b\u7f29" },
      { w: 390, h: 844, mobile: true, lang: "en", theme: "light", near: "Near 102K", item: "Compact now" },
      { w: 1316, h: 900, mobile: false, lang: "zh", theme: "dark", near: "102K", item: "\u7acb\u5373\u538b\u7f29" },
    ];
    for (const c of cases) {
      const at = `${c.w} ${c.lang} ${c.theme}`;
      await setViewport(c.w, c.h, c.mobile);
      clearErrors();
      assert.ok(magpieStub);
      const tk = c.theme === "light" ? LIGHT_TK : DARK_TK;
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=ai&lang=${c.lang}&theme=${c.theme}&tk=${encodeURIComponent(tk)}`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("ai-input"))`));
      assert.equal(
        await evalIn(`Boolean(document.getElementById("ai-context"))`),
        false,
        `${at}: none before the chat`,
      );
      await twoExchanges(c.lang, c.theme);
      await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("ai-context"))`));
      const meter = await evalIn<{
        text: string;
        title: string;
        near: boolean;
        inside: boolean;
        overflow: boolean;
        sendAtRight: boolean;
      }>(`(() => {
        const b = document.getElementById("ai-context");
        const r = b.getBoundingClientRect();
        const box = document.querySelector(".ai-dock .ai-box").getBoundingClientRect();
        const bar = document.querySelector(".ai-dock .ai-box-bar").getBoundingClientRect();
        const send = document.querySelector("[data-ai-send]").getBoundingClientRect();
        return {
          text: b.querySelector(".ai-ctx-n").textContent,
          title: b.title,
          near: b.classList.contains("near"),
          inside: r.left >= box.left - 0.5 && r.right <= box.right + 0.5,
          overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
          sendAtRight: Math.abs(send.right - bar.right) <= 1 && Math.abs(send.top - r.top) <= 6,
        };
      })()`);
      // The stub counts far fewer prompt tokens than the rough ones sent, so the ratio is its least, 0.8, and the 160K
      // cap of rough tokens is 128K as counted.
      assert.match(meter.text, /^\d+(\.\d+)?K? \/ 128K$/, `${at}: counted tokens against the 1M model's capped budget`);
      assert.ok(meter.title.includes(c.near), `${at}: the tooltip says where it compacts: ${meter.title}`);
      assert.deepEqual(
        [meter.near, meter.inside, meter.overflow, meter.sendAtRight],
        [false, true, false, true],
        `${at}: quiet, inside the composer, beside Send at its right however the bar wraps`,
      );
      await shot(`ai-context-meter-${c.w}-${c.lang}-${c.theme}`);

      await evalIn(`document.getElementById("ai-context").click()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-ctx-menu"))`));
      const menu = await evalIn<{ note: string; item: string; disabled: boolean; inView: boolean }>(`(() => {
        const m = document.querySelector(".ai-ctx-menu");
        const r = m.getBoundingClientRect();
        const b = m.querySelector("[role=menuitem]");
        return {
          note: m.querySelector(".ai-ctx-note").textContent,
          item: b.textContent,
          disabled: b.disabled,
          inView: r.left >= 0 && r.top >= 0 && r.right <= innerWidth + 0.5 && r.bottom <= innerHeight + 0.5,
        };
      })()`);
      assert.equal(menu.note, meter.title, `${at}: the menu says what the tooltip says, for a phone`);
      assert.deepEqual([menu.item, menu.disabled, menu.inView], [c.item, false, true], at);
      await shot(`ai-context-menu-${c.w}-${c.lang}-${c.theme}`);
      const before = magpieStub.summaries;
      await evalIn(`document.querySelector(".ai-ctx-menu [role=menuitem]").click()`);
      await waitFor(async () => (await compactedLines()).length === 1, 8000);
      assert.equal(magpieStub.summaries, before + 1, `${at}: compacted from the meter's menu`);
      assert.deepEqual(pageErrors, [], at);
      assert.deepEqual(consoleErrors, [], at);
    }
  });

  test("the dock takes and sends images too, and a composer holding images and a note fits a 390px phone and a 1316px window, light and dark, its text at 4.5:1", async () => {
    const cases = [
      { w: 390, h: 844, mobile: true, theme: `theme=light&tk=${encodeURIComponent(LIGHT_TK)}`, name: "390-light" },
      { w: 1316, h: 900, mobile: false, theme: `theme=dark&tk=${encodeURIComponent(DARK_TK)}`, name: "1316-dark" },
      { w: 390, h: 844, mobile: true, theme: `theme=dark&tk=${encodeURIComponent(DARK_TK)}`, name: "390-dark" },
      { w: 1316, h: 900, mobile: false, theme: `theme=light&tk=${encodeURIComponent(LIGHT_TK)}`, name: "1316-light" },
    ];
    for (const c of cases) {
      await setViewport(c.w, c.h, c.mobile);
      clearErrors();
      await goto(`http://127.0.0.1:${pluginPort}/?view=usage&lang=en&${c.theme}&coai=1`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#coai-win #coai-input"))`));
      await pasteFiles("#coai-input", [
        fileExpr(
          "a-screenshot-with-a-rather-long-name-from-the-clipboard.png",
          "image/png",
          solidPng(400, 300, [90, 90, 200]),
        ),
        fileExpr("photo.png", "image/png", solidPng(300, 400, [200, 90, 90])),
        fileExpr("notes.txt", "text/plain", Buffer.from("x")),
      ]);
      await attached("#coai-win", 2);
      await waitFor(async () => (await composer("#coai-win")).note !== "");
      const fit = await evalIn<{ page: boolean; outside: string[] }>(`(() => {
        const win = document.getElementById("coai-win").getBoundingClientRect();
        const outside = [...document.querySelectorAll("#coai-win .ai-attach-note, #coai-win .ai-attach-note *, #coai-win .ai-attach-list, #coai-win .ai-attach-item")]
          .filter((el) => { const r = el.getBoundingClientRect(); return r.left < win.left - 0.5 || r.right > win.right + 0.5; })
          .map((el) => el.className);
        return { page: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1, outside };
      })()`);
      assert.deepEqual(fit, { page: false, outside: [] }, c.name);
      const inNote = LOW_CONTRAST_TEXT.replace(
        'document.querySelectorAll("body *")',
        'document.querySelectorAll("#coai-win .ai-attach-note *")',
      );
      assert.notEqual(inNote, LOW_CONTRAST_TEXT);
      assert.deepEqual(await evalIn<string[]>(inNote), [], c.name);
      await shot(`dock-attach-${c.name}`);
      await typeAndSend("#coai-input", "and these?");
      await waitFor(
        () => evalIn<boolean>(`document.querySelector(".coai-body")?.textContent.includes("I see 2 images.")`),
        8000,
      );
      assert.equal(lastUserParts().filter((p) => p.type === "image_url").length, 2, c.name);
      assert.equal(await evalIn(`document.querySelectorAll(".coai-body .ai-msg-user .ai-msg-image img").length`), 2);
      assert.deepEqual(pageErrors, [], c.name);
      assert.deepEqual(consoleErrors, [], c.name);
    }
  });

  /* ------------------------------ The hub (Overview) ------------------------------ */

  const hubShown = `Boolean(document.querySelector(".view-stage .hub .hub-panel .hub-body"))`;
  /**
   * Puts the accounts of failureRows in magpie's account list: an account signed in to that the list leaves out counts
   * as removed, its item as closed and its Accounts row as hidden.
   */
  const listFailing = (fx: AccountsFixture): void => {
    for (const user of [HELD, "acct-y@example.com"])
      fx.accounts.push({ provider: "claude-code", kind: "account", user, label: user, on: true } as AccountRecord);
  };
  const hubUrl = (q: string) => `http://127.0.0.1:${pluginPort}/?${q}`;
  /** The page state the hub's document was served with. */
  const servedState = <T>(): Promise<T> => evalIn<T>(`JSON.parse(document.getElementById("state").textContent)`);
  /** Page expression: the items the served hub lists, AI threads with cards waiting among them. */
  const needCount = `(() => {
    const s = JSON.parse(document.getElementById("state").textContent);
    return s.data.needs.length + (s.aiMeta?.threads || []).filter((x) => x.pending > 0).length;
  })()`;

  test("the hub opens by default and at view=overview, at 1316 and 390px in Chinese and English, light and dark: what needs you first, right now, then its six panels; no filters, Copy CSV or breakdown; one screen at 1316px, one column on a phone with every link a finger's size; text on the tinted strip readable", async () => {
    assert.ok(ledger && cdp);
    clearErrors();
    const now = Date.now();
    await withAccounts(async (fx) => {
      listFailing(fx);
      assert.ok(ledger);
      ledger.merge(failureRows(now));
      try {
        for (const [width, height, mobile] of [
          [1316, 900, false],
          [390, 844, true],
        ] as const) {
          await setViewport(width, height, mobile);
          for (const [theme, tk] of themes) {
            for (const lang of ["zh", "en"]) {
              const at = `${width} ${theme} ${lang}`;
              // The first opens without a view, the rest name the hub's.
              await goto(
                hubUrl(
                  `${width === 1316 && theme === "light" && lang === "zh" ? "" : "view=overview&"}lang=${lang}&${tk}`,
                ),
              );
              await waitFor(() => evalIn<boolean>(hubShown)).catch(() => assert.fail(`${at}: no hub`));
              const page = await evalIn<{
                tab: string;
                order: string[];
                panels: string[];
                filters: number;
                copy: boolean;
                breakdown: number;
                head: string;
                items: number;
                more: string;
                tint: string;
                height: number;
                lastBottom: number;
                overflow: number;
              }>(`(() => {
                const q = (s) => document.querySelector(s);
                const top = (el) => el.getBoundingClientRect().top;
                const parts = [".hub-needs", ".hub-now", ".hub-usage"].map(q);
                const panels = [...document.querySelectorAll(".hub .hub-panel")];
                const byTop = [...panels].sort((a, b) => top(a) - top(b) || a.getBoundingClientRect().left - b.getBoundingClientRect().left);
                return {
                  tab: q('.ptabs [aria-selected="true"]').id,
                  order: parts.map((el) => el.className.split(" ")[0] + "@" + Math.round(top(el))),
                  panels: byTop.map((p) => p.querySelector(".hub-head b").textContent),
                  filters: document.querySelectorAll(".view-stage .view-bar .filter-btn, .view-stage .view-bar .chip").length,
                  copy: Boolean(q("header.bar [data-export]")),
                  breakdown: document.querySelectorAll(".hub .segs, .hub table, .hub .ranking").length,
                  head: q(".hub-needs-head b")?.textContent || "",
                  items: document.querySelectorAll(".hub-need").length,
                  more: q(".hub-more")?.textContent || "",
                  tint: q(".hub-needs").className,
                  height: document.documentElement.scrollHeight,
                  lastBottom: Math.max(...panels.map((p) => p.getBoundingClientRect().bottom)),
                  overflow: document.documentElement.scrollWidth - innerWidth,
                };
              })()`);
              assert.equal(page.tab, "tab-overview", at);
              // The hub's answers carry no filter option lists; the page draws it from what it has.
              assert.equal(
                await evalIn<boolean>(`"lists" in JSON.parse(document.getElementById("state").textContent)`),
                false,
                at,
              );
              const tops = page.order.map((x) => Number(x.split("@")[1]));
              assert.ok(tops[0] < tops[1] && tops[1] < tops[2], `${at}: ${page.order}`);
              const names = ["Usage", "Accounts", "Failures & retries", "Sessions", "Gateway keys", "Recent events"];
              const want = names.map((x) => say(lang, x));
              // On a phone one column in the brief's order; wide, Usage then Recent events beside it, then two rows.
              assert.deepEqual(page.panels, mobile ? want : [want[0], want[5], want[1], want[2], want[3], want[4]], at);
              assert.equal(page.filters, 0, `${at}: filter controls`);
              assert.equal(page.copy, false, `${at}: Copy CSV`);
              assert.equal(page.breakdown, 0, `${at}: a switch, table or ranking`);
              const n = await evalIn<number>(needCount);
              assert.ok(n > 3, `${at}: ${n} items`);
              assert.equal(page.head, lang === "zh" ? `现在需要你处理 ${n} 件` : `${n} things need you now`, at);
              assert.equal(page.items, 3, at);
              assert.equal(page.more, lang === "zh" ? `另有 ${n - 3} 件 ▾` : `${n - 3} more ▾`, at);
              assert.match(page.tint, /\bdanger\b/, at);
              assert.ok(page.overflow <= 1, `${at}: ${page.overflow}px sideways`);
              if (!mobile) {
                assert.ok(page.lastBottom <= height, `${at}: the panels end at ${page.lastBottom}px`);
                const parts = await evalIn<string>(
                  `[...document.querySelectorAll("header.bar, .view-bar, .hub > *, .hub-grid > *, .hub-main > *, p.foot")].map((el) => el.className.split(" ")[0] + " " + Math.round(el.getBoundingClientRect().top) + "+" + Math.round(el.getBoundingClientRect().height)).join(", ")`,
                );
                assert.ok(page.height <= height, `${at}: the page is ${page.height}px tall: ${parts}`);
              } else {
                // Every button of the hub a finger's size, and the one a tap at its middle lands on.
                const small = await evalIn<string[]>(`(() => {
                  const out = [];
                  for (const b of document.querySelectorAll(".view-stage .hub button")) {
                    if (!b.getClientRects().length) continue;
                    b.scrollIntoView({ block: "center" });
                    const r = b.getBoundingClientRect();
                    const hit = b.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
                    if (r.height < 44 || !hit) out.push(b.className + " " + Math.round(r.height) + " " + hit);
                  }
                  scrollTo(0, 0);
                  return out;
                })()`);
                assert.deepEqual(small, [], at);
                await evalIn(`document.querySelector(".head-more").click()`);
                await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".page-menu button").length > 0`));
                const menu = await evalIn<string[]>(
                  `[...document.querySelectorAll(".page-menu button")].map((b) => b.textContent)`,
                );
                assert.ok(
                  menu.includes(say(lang, "Settings")) && !menu.includes(say(lang, "Copy CSV")),
                  `${at}: ${menu}`,
                );
                await evalIn(`document.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }))`);
              }
              assert.deepEqual(await evalIn<string[]>(LOW_CONTRAST_TEXT), [], at);
              await shot(`hub-${width}-${lang}-${theme}`);
            }
          }
        }

        // "n more" unfolds the rest in place and folds them again, and the address keeps it.
        await setViewport(1316, 900, false);
        await goto(hubUrl(`view=overview&lang=en&theme=light&tk=${encodeURIComponent(LIGHT_TK)}`));
        await waitFor(() => evalIn<boolean>(hubShown));
        const n = await evalIn<number>(needCount);
        await evalIn(`document.querySelector(".hub-more").click()`);
        await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".hub-need").length === ${n}`));
        assert.equal(await evalIn<string>(`new URLSearchParams(location.search).get("nm")`), "1");
        assert.equal(await evalIn<string>(`document.querySelector(".hub-more").textContent`), "Show fewer ▴");
        await evalIn(`document.querySelector(".hub-more").click()`);
        await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".hub-need").length === 3`));
        assert.equal(await evalIn<string | null>(`new URLSearchParams(location.search).get("nm")`), null);
      } finally {
        dropFailures(now);
      }
    });
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("the hub: each needs-you item and each event opens the page it names, which shows it: the Failures item marked, an Accounts row opened, the cause, Usage of a new model, the AI thread; an account item of a range that has ended opens Accounts for today; each panel head opens its view", async () => {
    assert.ok(ledger);
    clearErrors();
    await setViewport(1316, 900, false);
    const now = Date.now();
    const look = `lang=en&theme=light&tk=${encodeURIComponent(LIGHT_TK)}`;
    type Served = {
      data: { needs: NeedItem[]; events: HubEvent[]; keys: { bars: { id: string }[] } };
      aiMeta?: { threads: AiThreadSummary[] };
    };
    /** Clicks the `i`th of `sel` on the hub opened anew at `q`, and waits for the view it leads to. */
    const follow = async (q: string, sel: string, i: number): Promise<URLSearchParams> => {
      await goto(hubUrl(q));
      await waitFor(() => evalIn<boolean>(hubShown));
      await evalIn(`document.querySelectorAll(${JSON.stringify(sel)})[${i}].click()`);
      await waitFor(() =>
        evalIn<boolean>(
          `new URLSearchParams(location.search).get("view") !== "overview" && Boolean(document.querySelector(".view-stage:not([aria-busy])"))`,
        ),
      );
      return new URLSearchParams(await evalIn<string>("location.search"));
    };
    /** Page expression: whether the page shows what `link` names. */
    const shows = (link: Record<string, string>): string => {
      if (link.fi) return `document.querySelectorAll(".view-stage .is-focus").length === 1`;
      if (link.card) return `Boolean(document.querySelector(".ai-action.is-focus"))`;
      if (link.row)
        return `document.querySelector('[data-row="' + CSS.escape(${JSON.stringify(link.row)}) + '"]')?.ariaExpanded === "true"`;
      if (link.fo) return `document.querySelector(".fail-cause.open")?.dataset.cause === ${JSON.stringify(link.fo)}`;
      if (link.model) return `Boolean(document.querySelector('.view-stage [data-filter="model"].on'))`;
      if (link.thread) return `Boolean(document.getElementById("ai-input"))`;
      return "true";
    };
    /** Follows the `i`th of `sel` and checks the address and the page against `link`. */
    const check = async (q: string, sel: string, i: number, link: Record<string, string>, what: string) => {
      const got = await follow(q, sel, i);
      for (const [k, v] of Object.entries(link)) {
        const want = v && (FILTERS as readonly string[]).includes(k) ? filterValueOf(v) : v;
        assert.equal(got.get(k) ?? "", want, `${what}: ${k} in ${got}`);
      }
      await waitFor(() => evalIn<boolean>(shows(link)), 6000).catch(() =>
        assert.fail(`${what}: ${got} does not show it`),
      );
    };

    await withAccounts(async (fx) => {
      listFailing(fx);
      assert.ok(ledger);
      ledger.merge(failureRows(now));
      try {
        await goto(hubUrl(`view=overview&period=7d&nm=1&${look}`));
        await waitFor(() => evalIn<boolean>(hubShown));
        const served = await servedState<Served>();
        const needs = [...served.data.needs, ...threadNeeds(served.aiMeta?.threads)];
        const kinds = new Set(needs.map((x) => (x.kind === "cause" ? "cause" : x.scope.kind)));
        assert.ok(kinds.has("cause") && kinds.has("account") && kinds.has("key"), `items: ${[...kinds]}`);
        for (const [i, x] of needs.entries())
          await check(`view=overview&period=7d&nm=1&${look}`, ".hub-need", i, needLink(x), `item ${x.id}`);

        const events = served.data.events;
        assert.ok(events.length > 0, "no events");
        for (const [i, e] of events.entries())
          await check(`view=overview&period=7d&${look}`, ".hub-ev", i, eventLink(e), `event ${e.kind} ${e.scope.id}`);

        // Yesterday's errors are not now's: an account item opens Accounts for today.
        const i = needs.findIndex((x) => x.scope.kind === "account" && x.kind !== "cause");
        const yesterday = await follow(`view=overview&period=yesterday&nm=1&${look}`, ".hub-need", i);
        assert.deepEqual(
          [yesterday.get("view"), yesterday.get("row"), yesterday.get("period")],
          ["accounts", `a:${needs[i].scope.id}`, "today"],
        );

        // Each panel's head opens its view.
        const tightest = served.data.keys.bars[0]?.id;
        for (const [n, want] of [
          [0, { view: "usage" }],
          [1, { view: "accounts" }],
          [2, { view: "anomalies" }],
          [3, { view: "requests", mode: "sessions", sort: "cost" }],
          [4, { view: "accounts", row: `k:${tightest}` }],
        ] as const) {
          const got = await follow(`view=overview&period=7d&${look}`, "button.hub-head", n);
          for (const [k, v] of Object.entries(want)) assert.equal(got.get(k), v, `head ${n}: ${got}`);
          assert.equal(got.get("period"), "7d", `head ${n} keeps the range`);
        }
      } finally {
        dropFailures(now);
      }
    });

    // An AI thread with a change waiting is among the items, and opens the thread.
    const restore = withAdmin([]);
    try {
      await planChange();
      await setViewport(1316, 900, false);
      await goto(hubUrl(`view=overview&nm=1&${look}`));
      await waitFor(() => evalIn<boolean>(hubShown));
      const served = await servedState<Served>();
      const needs = [...served.data.needs, ...threadNeeds(served.aiMeta?.threads)];
      const i = needs.findIndex((x) => x.kind === "aiCards");
      assert.ok(i >= 0, "no AI item");
      await check(`view=overview&nm=1&${look}`, ".hub-need", i, needLink(needs[i]), "AI item");
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-action.pending"))`));
      await evalIn(`document.querySelector(".ai-action.pending .ai-action-btns .text.action").click()`);
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".ai-action.pending")`));
    } finally {
      restore();
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("a hub built while magpie's quotas, accounts and gateway keys are slow shows its ledger parts at once, Accounts and Keys as skeletons and the strip's Failures items with a note, asks again each second, and fills the panels within 2s of the reads landing without moving the strip or a panel", async () => {
    assert.ok(magpieStub && ledger);
    clearErrors();
    await setViewport(1316, 900, false);
    const now = Date.now();
    const boxes = `[document.querySelector(".hub-needs"), document.querySelector(".hub-now"), ...document.querySelectorAll(".hub .hub-panel")].map((el) => { const r = el.getBoundingClientRect(); return [Math.round(r.top), Math.round(r.height)]; })`;
    await withAccounts(async (fx) => {
      listFailing(fx);
      assert.ok(ledger);
      ledger.merge(failureRows(now));
      const stub = magpieStub as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      // The page names accounts from magpie's account list as last read (lookup.ts currentNames), which a slow read
      // of it leaves as it was; the stub keeps no answers, so it is given that list here.
      const kept = magpieStub as unknown as { latest?: (source: string) => unknown };
      kept.latest = (source) => (source === "accounts" ? { data: fx.accounts } : undefined);
      const slow = ["quotas", "accounts", "gatewayKeys"];
      const own = Object.fromEntries(slow.map((k) => [k, stub[k]]));
      let until = 0;
      let asked = 0;
      for (const k of slow)
        stub[k] = async (...args: unknown[]) => {
          if (k === "quotas") asked++;
          const wait = until - Date.now();
          if (wait > 0) await new Promise((r) => setTimeout(r, wait));
          return own[k].apply(magpieStub, args);
        };
      try {
        until = Date.now() + 3500;
        await goto(hubUrl(`view=overview&lang=en&theme=light&tk=${encodeURIComponent(LIGHT_TK)}`));
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".hub .hub-panel"))`));
        const first = await evalIn<{ busy: number; wait: string; items: number; usage: boolean; failures: boolean }>(`({
          busy: document.querySelectorAll(".hub-now-panel [aria-busy] .skeleton").length,
          wait: document.querySelector(".hub-needs-wait")?.textContent || "",
          items: document.querySelectorAll(".hub-need").length,
          usage: Boolean(document.querySelector(".hub-usage .ai-vis-kpis")),
          failures: Boolean(document.querySelector(".hub-panel:not(.hub-now-panel) .hub-big")),
        })`);
        assert.ok(Date.now() < until, "the hub waited for magpie");
        assert.ok(first.busy >= 8, `skeletons ${first.busy}`);
        assert.deepEqual(
          [first.wait, first.items > 0, first.usage, first.failures],
          ["Reading account states…", true, true, true],
        );
        const before = await evalIn<number[][]>(boxes);
        await waitFor(
          () =>
            evalIn<boolean>(
              `document.querySelectorAll(".hub-bar").length > 0 && !document.querySelector(".hub [aria-busy]")`,
            ),
          8000,
        );
        const late = Date.now() - until;
        assert.ok(late <= 2000, `filled ${late}ms after the reads landed`);
        assert.ok(asked >= 3, `the hub was asked for ${asked} times`);
        const after = await evalIn<number[][]>(boxes);
        assert.equal(after.length, before.length);
        for (const [i, [top]] of before.entries())
          assert.ok(Math.abs(after[i][0] - top) <= 2, `part ${i} moved: ${top} → ${after[i][0]}`);
        assert.equal(await evalIn<string>(`document.querySelector(".hub-needs-wait")?.textContent || ""`), "");
      } finally {
        Object.assign(stub, own);
        delete kept.latest;
        dropFailures(now);
      }
    });
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("seven view tabs: full names at 1316 and 1000px in both languages and at 820px in Chinese, short names at 820 and 721px in English with the full name as each label, none scrolling", async () => {
    clearErrors();
    const full = (lang: string) => PHONE_FULL_NAMES.map((x) => say(lang, x));
    const short = (lang: string) => PHONE_SHORT_KEYS.map((k) => (lang === "zh" ? ZH[k] : k.split("@@")[0]));
    for (const [width, lang, shortNames] of [
      [1316, "en", false],
      [1316, "zh", false],
      [1000, "en", false],
      [1000, "zh", false],
      [820, "zh", false],
      [820, "en", true],
      [721, "en", true],
    ] as const) {
      await setViewport(width, 800, false);
      await goto(hubUrl(`lang=${lang}&theme=light`));
      await waitFor(() => evalIn<boolean>(hubShown));
      await tabsSettled();
      const tabs = await evalIn<{ shown: string[]; labels: string[]; scrolls: boolean }>(`(() => {
        const nav = document.querySelector(".ptabs");
        const buttons = [...nav.querySelectorAll(":scope > button")];
        return {
          shown: buttons.map((b) => b.querySelector(":scope > span").innerText.trim()),
          labels: buttons.map((b) => b.getAttribute("aria-label") || b.textContent),
          scrolls: nav.scrollWidth > nav.clientWidth + 1,
        };
      })()`);
      const at = `${width} ${lang}`;
      assert.deepEqual(tabs.shown, shortNames ? short(lang) : full(lang), at);
      assert.deepEqual(tabs.labels, full(lang), at);
      assert.equal(tabs.scrolls, false, at);
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  /* ------------------------------ Phone rankings, whole names, touch targets and the header's menu ------------------------------ */

  /**
   * Forty requests over the last three hours on two models of one provider, whose ids share its prefix, from two keys,
   * one of them none, in six sessions; route ids from 70000 up.
   */
  const prefixedRows = (now: number): RawRequestRow[] =>
    Array.from({ length: 40 }, (_, i) => ({
      ...makeMockRows()[0],
      t: new Date(now - (5 + i * 4) * 60_000).toISOString(),
      route_id: 70000 + i,
      callerKeyId: i % 5 ? "" : "k-admin",
      callerKeyName: i % 5 ? "" : "Insights admin",
      model: i % 7 ? "claude/claude-opus-5-5" : "claude/claude-haiku-5-5",
      req: i % 7 ? "claude/claude-opus-5-5" : "claude/claude-haiku-5-5",
      session: `74128d1c-df07-4738-9c99-4f303ec9c0f${i % 6}`,
      cost: 1.5 + (i % 6),
      provider: "nomi",
      providerName: "Nomi",
    }));
  const dropPrefixed = (now: number) => ledger?.drop(now - 4 * 3600_000, now, routeIn(70000, 70050));

  /** Each shown ranking table: its header's shown names, its rows' counts of shown cells, those not whole in its box. */
  const rankTables = `[...document.querySelectorAll(".view-stage .tbl.phone-list")].filter((t) => t.offsetWidth).map((tbl) => {
    const box = tbl.querySelector(":scope > .scroll");
    const b = box.getBoundingClientRect();
    const shown = (c) => c.getClientRects().length > 0;
    const rows = [...box.querySelectorAll(":scope > table > tbody > tr:not(.sub, .empty-row)")];
    return {
      head: [...box.querySelectorAll(":scope > table > thead > tr > th")].filter(shown).map((th) => th.textContent.trim()),
      cells: [...new Set(rows.map((r) => [...r.cells].filter(shown).length))],
      out: rows.flatMap((r) => [...r.cells].filter(shown).filter((c) => {
        const x = c.getBoundingClientRect();
        return x.left < b.left - 1 || x.right > b.right + 1;
      }).map((c) => c.textContent.trim().slice(0, 24))),
      scrolls: box.scrollWidth > box.clientWidth + 1,
      // each shown column's widest cell, which tells a failure what widened the table
      widest: [...box.querySelectorAll(":scope > table > thead > tr > th")].filter(shown).map((th) => {
        const cells = rows.map((r) => r.cells[th.cellIndex]).filter(Boolean);
        const w = cells.reduce((a, c) => (c.offsetWidth > a.offsetWidth ? c : a), th);
        return w.offsetWidth + " " + w.textContent.trim().slice(0, 40);
      }),
    };
  })`;
  /** The names of the figures an open row lists on a phone, and those that reach past the table's box. */
  const phoneFigs = `(() => {
    const figs = document.querySelector(".view-stage tr.sub .phone-figs");
    if (!figs || !figs.getClientRects().length) return null;
    const edge = figs.closest(".scroll").getBoundingClientRect().right;
    return {
      names: [...figs.querySelectorAll("dt")].map((x) => x.textContent),
      past: [...figs.querySelectorAll("dd")].filter((x) => x.getBoundingClientRect().right > edge + 1).map((x) => x.textContent),
    };
  })()`;

  test("on a phone a ranking table's every row shows its name and the figure the table ranks by, whole on the screen, and an open row lists the other figures; above a phone every column shows; light and dark, in English and Chinese", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    // and a key with a long name, whose slow, costly requests head the log by every figure: the name meets its cap
    const long = prefixedRows(now)
      .slice(0, 3)
      .map((x, i) => ({
        ...x,
        route_id: 70040 + i,
        callerKeyId: "k-nightly",
        callerKeyName: "Nightly evaluation runner key",
        in: 300_000,
        cache_write: 90_000,
        ms: 9800,
        ttft_ms: 2400,
        cost: 9,
      }));
    ledger.merge([...prefixedRows(now), ...long]);
    const ready = (sel: string) =>
      waitFor(() =>
        evalIn<boolean>(
          `Boolean(document.querySelector(${JSON.stringify(sel)})) && !document.querySelector("[aria-busy=true]")`,
        ),
      );
    const openFirst = async (rowSel: string) => {
      await evalIn(`document.querySelector(${JSON.stringify(rowSel)}).click()`);
      return waitFor(() => evalIn<{ names: string[]; past: string[] } | null>(phoneFigs));
    };
    try {
      await setViewport(390, 844, true);
      for (const [theme, tk] of themes) {
        for (const lang of ["en", "zh"]) {
          const at = `${theme} ${lang}`;
          const say1 = (x: string) => say(lang, x);
          const url = (q: string) => `http://127.0.0.1:${pluginPort}/?${q}&period=7d&lang=${lang}&${tk}`;
          const expectTables = async (q: string, heads: string[][]) => {
            const tables =
              await evalIn<{ head: string[]; cells: number[]; out: string[]; scrolls: boolean; widest: string[] }[]>(
                rankTables,
              );
            assert.deepEqual(
              tables.map((x) => x.head),
              heads.map((h) => h.map(say1)),
              `${at} ${q}`,
            );
            for (const x of tables) {
              assert.deepEqual(
                [x.cells, x.out, x.scrolls],
                [[x.head.length], [], false],
                `${at} ${q} ${x.head}; widest cells ${x.widest.join(" | ")}`,
              );
            }
          };

          await goto(url("view=usage"));
          await ready("#key-tbody tr[aria-expanded]");
          await expectTables("usage", [["Gateway key", "Cost"]]);
          const keyFigs = await openFirst("#key-tbody tr[aria-expanded]");
          assert.deepEqual(
            keyFigs,
            {
              names: ["Share", "Per day", "Requests", "Cost/req", "Tokens", "Cache hit", "Failed", "Model"].map(say1),
              past: [],
            },
            at,
          );
          await ready("#key-tbody tr.sub .tbl");
          await expectTables("an open key", [["Gateway key", "Cost"]]);

          for (const [sort, col] of [
            ["cost", "Cost"],
            ["calls", "Turns"],
            ["maxContext", "Context"],
            ["recent", "Cost"],
          ]) {
            await goto(url(`view=requests&mode=sessions&sort=${sort}`));
            await ready(".view-stage tr.req-row");
            await expectTables(`sessions by ${sort}`, [["Session & folder", col]]);
          }
          const sessFigs = await openFirst(".view-stage tr.req-row");
          assert.deepEqual(
            sessFigs,
            {
              names: ["Key & agent", "Model", "Turns", "Cost/turn", "Context", "Cache hit", "Failed"].map(say1),
              past: [],
            },
            at,
          );

          for (const [sort, col] of [
            ["recent", "Cost"],
            ["cost", "Cost"],
            ["ms", "Duration"],
            ["ttft", "TTFT"],
            ["cw", "write"],
            ["in", "Input"],
          ]) {
            await goto(url(`view=requests&mode=records&sort=${sort}`));
            await ready(".view-stage tr.req-row");
            await expectTables(`requests by ${sort}`, [["Time", "Status", "Gateway key", col]]);
          }
          const reqFigs = await openFirst(".view-stage tr.req-row");
          assert.deepEqual(
            reqFigs,
            {
              names: ["Model", "Provider & account", "Tokens", "Cost", "TTFT / duration", "Ended"].map(say1),
              past: [],
            },
            at,
          );
          await shot(`phone-rank-requests-390-${theme}-${lang}`);

          // The analysis keeps each row's name and total at the left of its box, which scrolls the other columns
          await goto(url("view=analysis"));
          await ready(".view-stage .aa-table tbody tr");
          const pivot = await evalIn<string[]>(`(() => {
            const box = document.querySelector(".view-stage .aa-table > .scroll");
            const b = box.getBoundingClientRect();
            return [...box.querySelectorAll("tbody tr:not(.sub, .aa-fold, .empty-row)")].flatMap((r) =>
              [r.cells[0], r.cells[1]].filter((c) => c.getBoundingClientRect().right > b.right + 1).map((c) => c.textContent));
          })()`);
          assert.deepEqual(pivot, [], `${at} analysis`);
        }
      }
      await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=light`);
      await ready("#key-tbody tr[aria-expanded]");
      await shot("phone-rank-usage-390-light-en");

      // Above a phone's width the tables keep every column and the open row no list
      await setViewport(1316, 900, false);
      await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=light`);
      await ready("#key-tbody tr[aria-expanded]");
      assert.deepEqual(
        (await evalIn<{ head: string[] }[]>(rankTables)).map((x) => x.head.length),
        [10],
      );
      await evalIn(`document.querySelector("#key-tbody tr[aria-expanded]").click()`);
      await ready("#key-tbody tr.sub .phone-figs");
      assert.equal(
        await evalIn(`getComputedStyle(document.querySelector("#key-tbody tr.sub .phone-figs")).display`),
        "none",
      );
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      dropPrefixed(now);
    }
  });

  test("on a phone Usage's key ranking picks the column it ranks by in a group of its own, and that column's header reverses the order, in English and Chinese", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    ledger.merge(prefixedRows(now));
    type Ranking = {
      group: { label: string; names: string[]; on: string | null } | null;
      head: string[];
      order: string | null;
      values: number[];
    };
    const ranking = `(() => {
      const box = document.querySelector("#key-tbody").closest(".scroll");
      const shown = (c) => c.getClientRects().length > 0;
      const heads = [...box.querySelectorAll(":scope > table > thead > tr > th")].filter(shown);
      const kept = heads.at(-1);
      const segs = document.querySelector(".view-stage .segs.phone-sort");
      return {
        group: segs && shown(segs) ? {
          label: segs.getAttribute("aria-label"),
          names: [...segs.querySelectorAll("button")].map((b) => b.textContent),
          on: segs.querySelector("button[aria-pressed=true]")?.textContent ?? null,
        } : null,
        head: heads.map((th) => th.textContent.trim()),
        order: kept.getAttribute("aria-sort"),
        values: [...box.querySelectorAll(":scope > table > tbody > tr:not(.sub, .empty-row)")].map((r) =>
          Number(r.cells[kept.cellIndex].textContent.replace(/[^0-9.]/g, ""))),
      };
    })()`;
    const sorted = (xs: number[], desc: boolean) =>
      xs.every((x, i) => i === 0 || (desc ? xs[i - 1] >= x : xs[i - 1] <= x));
    try {
      for (const lang of ["en", "zh"]) {
        const say1 = (x: string) => say(lang, x);
        await setViewport(390, 844, true);
        await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=${lang}&theme=light`);
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#key-tbody tr[aria-expanded]"))`));
        const first = await evalIn<Ranking>(ranking);
        assert.deepEqual(
          [first.group, first.head, first.order],
          [
            {
              label: say1("Sort by"),
              names: ["Cost", "Share", "Requests", "Cost/req", "Tokens", "Cache hit", "Failed"].map(say1),
              on: say1("Cost"),
            },
            [say1("Gateway key"), say1("Cost")],
            "descending",
          ],
          lang,
        );
        await evalIn(
          `[...document.querySelectorAll(".view-stage .segs.phone-sort button")].find((b) => b.textContent === ${JSON.stringify(say1("Requests"))}).click()`,
        );
        await waitFor(() => evalIn<boolean>(`${ranking}.head[1] === ${JSON.stringify(say1("Requests"))}`));
        const byCalls = await evalIn<Ranking>(ranking);
        assert.deepEqual([byCalls.group?.on, byCalls.order], [say1("Requests"), "descending"], lang);
        assert.ok(byCalls.values.length > 1 && sorted(byCalls.values, true), `${lang}: ${byCalls.values}`);
        // The kept column's header, a button on a phone too, reverses the order
        await evalIn(
          `document.querySelector("#key-tbody").closest(".scroll").querySelector("thead th[aria-sort] button").click()`,
        );
        await waitFor(() => evalIn<boolean>(`${ranking}.order === "ascending"`));
        const back = await evalIn<Ranking>(ranking);
        assert.deepEqual([back.group?.on, back.head[1]], [say1("Requests"), say1("Requests")], lang);
        assert.ok(sorted(back.values, false), `${lang}: ${back.values}`);
        await evalIn(`document.querySelector("#key-tbody").closest(".subscription-card").scrollIntoView()`);
        await shot(`phone-key-sort-390-light-${lang}`);

        // Above a phone's width every header sorts the table, and the group is not drawn
        await setViewport(1316, 900, false);
        await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=${lang}&theme=light`);
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#key-tbody tr[aria-expanded]"))`));
        assert.equal((await evalIn<Ranking>(ranking)).group, null, lang);
      }
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      dropPrefixed(now);
    }
  });

  test("on a phone an open ranking row offers the controls its hidden cells hold: a session's breakdown by the AI and the log of a request's session", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    ledger.merge(prefixedRows(now));
    // The names of the controls in the cells a phone hides, each once
    const hidden = `[...new Set([...document.querySelectorAll(".view-stage .tbl.phone-list > .scroll > table > tbody > tr:not(.sub, .empty-row)")].flatMap((r) =>
      [...r.cells].filter((c) => !c.getClientRects().length).flatMap((c) =>
        [...c.querySelectorAll("button, a[href], input, select, textarea, [role=button], [tabindex]")].map((x) =>
          x.getAttribute("aria-label") || x.textContent.trim()))))]`;
    const acts = `[...document.querySelectorAll(".view-stage tr.sub .phone-acts button")].filter((b) => b.getClientRects().length).map((b) => b.textContent.trim())`;
    const url = (q: string) => `http://127.0.0.1:${pluginPort}/?${q}&period=7d&lang=en&theme=light`;
    try {
      await setViewport(390, 844, true);
      await goto(url("view=usage"));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#key-tbody tr[aria-expanded]"))`));
      assert.deepEqual(await evalIn(hidden), [], "the key ranking");

      await goto(url("view=requests&mode=sessions&callerKey=k-admin"));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage tr.req-row"))`));
      assert.deepEqual(await evalIn(hidden), ["Break down with AI"], "sessions");
      await evalIn(`document.querySelector(".view-stage tr.req-row").click()`);
      await waitFor(() => evalIn<boolean>(`${acts}.length > 0`));
      assert.deepEqual(await evalIn(acts), ["Break down with AI"], "an open session");
      await evalIn(`document.querySelector(".view-stage tr.sub").scrollIntoView({ block: "center" })`);
      await shot("phone-acts-sessions-390-light-en");
      const session = await evalIn<string>(`document.querySelector(".view-stage tr.req-row .sess-id").title`);
      await evalIn(`document.querySelector(".view-stage tr.sub .phone-acts button").click()`);
      await waitFor(
        () =>
          evalIn<boolean>(
            `(document.querySelector(".coai-body")?.textContent || "").includes(${JSON.stringify(`Help me break down high-cost session ${session}`)})`,
          ),
        8000,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#coai-fab:not(.is-running)"))`), 8000);
      await evalIn(`document.querySelector(".coai-head button[aria-label='Collapse']").click()`);
      await waitFor(() => evalIn<boolean>(`!document.querySelector("#coai-win")`));

      await goto(url("view=requests&mode=records&callerKey=k-admin"));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage tr.req-row"))`));
      const links = await evalIn<string[]>(hidden);
      assert.ok(links.length > 0 && links.every((x) => x.startsWith("74128d1c-")), `the log: ${links}`);
      await evalIn(`document.querySelector(".view-stage tr.req-row").click()`);
      await waitFor(() => evalIn<boolean>(`${acts}.length > 0`));
      assert.deepEqual(await evalIn(acts), ["View all requests in this session"], "an open request");
      await evalIn(`document.querySelector(".view-stage tr.sub").scrollIntoView({ block: "center" })`);
      await shot("phone-acts-records-390-light-en");
      const own = await evalIn<string>(`document.querySelector(".view-stage tr.req-row .sess-id").title`);
      await evalIn(`document.querySelector(".view-stage tr.sub .phone-acts button").click()`);
      await waitFor(() =>
        evalIn<boolean>(`new URLSearchParams(location.search).get("session") === ${JSON.stringify(own)}`),
      );
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      dropPrefixed(now);
    }
  });

  test("on a phone Usage's tables of models and a key's accounts scroll sideways with every column, the name held at the left and the cost whole beside it, in English and Chinese", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    ledger.merge(prefixedRows(now));
    type Sideways = { head: string[]; first: string; costCut: string[]; loose: string[] };
    // Each shown table but the key ranking: its shown headers, its first row's name cell, the rows whose cost runs
    // past the box at its start, and the rows whose name leaves the box's left edge once it is scrolled to its end.
    const sideways = `(async () => {
      const out = [];
      for (const tbl of document.querySelectorAll(".view-stage .tbl:not(.phone-list)")) {
        const box = tbl.querySelector(":scope > .scroll");
        if (!tbl.offsetWidth || !box) continue;
        const b = box.getBoundingClientRect();
        const rows = [...box.querySelectorAll(":scope > table > tbody > tr:not(.sub, .empty-row)")];
        const head = [...box.querySelectorAll(":scope > table > thead > tr > th")].filter((c) => c.getClientRects().length).map((th) => th.textContent.trim());
        const costCut = rows.filter((r) => r.cells[1].getBoundingClientRect().right > b.right + 1).map((r) => r.cells[0].textContent.trim());
        box.scrollLeft = box.scrollWidth;
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const loose = rows.filter((r) => Math.abs(r.cells[0].getBoundingClientRect().left - b.left) > 6).map((r) => r.cells[0].textContent.trim());
        box.scrollLeft = 0;
        out.push({ head, first: rows[0]?.cells[0].innerText ?? "", costCut, loose });
      }
      return out;
    })()`;
    const check = (tables: Sideways[], names: string[], at: string) => {
      const picked = tables.filter((x) => names.includes(x.head[0]));
      assert.deepEqual(
        picked.map((x) => x.head[0]),
        names,
        `${at}: ${JSON.stringify(tables.map((x) => x.head))}`,
      );
      for (const x of picked) {
        assert.ok(x.head.length > 2, `${at} ${x.head}: every column`);
        assert.deepEqual([x.costCut, x.loose], [[], []], `${at} ${x.head}`);
      }
      return picked;
    };
    try {
      await setViewport(390, 844, true);
      for (const lang of ["en", "zh"]) {
        const say1 = (x: string) => say(lang, x);
        const url = (q: string) => `http://127.0.0.1:${pluginPort}/?${q}&period=7d&lang=${lang}&theme=light`;
        await goto(url("view=usage"));
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#key-tbody tr[aria-expanded]"))`));
        for (const x of check(await evalIn<Sideways[]>(sideways), [say1("Model")], lang)) {
          assert.equal(x.head[1], say1("Cost"), `${lang} ${x.head}`);
        }
        await evalIn(
          `[...document.querySelectorAll(".view-stage .tbl:not(.phone-list) thead th:first-child")].find((th) => th.textContent.trim() === ${JSON.stringify(say1("Model"))}).closest(".subscription-card").scrollIntoView()`,
        );
        await shot(`usage-tables-390-light-${lang}`);
        await evalIn(`document.querySelector("#key-tbody tr[aria-expanded]").click()`);
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#key-tbody tr.sub .tbl tbody tr"))`));
        const open = check(await evalIn<Sideways[]>(sideways), [say1("Model"), say1("Model")], lang);
        assert.ok(
          open.every((x) => x.head[1] === say1("Cost")),
          `${lang}: an open key`,
        );

        await goto(url("view=usage&callerKey=k-admin"));
        await waitFor(() =>
          evalIn<boolean>(
            `[...document.querySelectorAll(".view-stage .tbl thead th:first-child")].some((th) => th.textContent.trim() === ${JSON.stringify(say1("Account"))})`,
          ),
        );
        const [accounts] = check(await evalIn<Sideways[]>(sideways), [say1("Account")], lang);
        assert.equal(accounts.head[1], say1("Cost"), `${lang} ${accounts.head}`);
        // a narrow card shows the account's provider under its name
        assert.ok(accounts.first.includes("Nomi"), `${lang}: ${accounts.first}`);
      }
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      dropPrefixed(now);
    }
  });

  test("at 1316px Usage's model ids show whole while their tables fit their cards, light and dark, in English and Chinese", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    ledger.merge(prefixedRows(now));
    try {
      await setViewport(1316, 900, false);
      for (const [theme, tk] of themes) {
        for (const lang of ["en", "zh"]) {
          await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=${lang}&${tk}`);
          await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#key-tbody .model-name"))`));
          const names = await evalIn<
            { text: string; cut: boolean }[]
          >(`[...document.querySelectorAll(".view-stage .model-name")]
            .filter((e) => e.textContent.includes("claude/"))
            .map((e) => { const t = e.matches(".brand-inline") ? e.querySelector(".mono") : e; return { text: t.textContent, cut: t.scrollWidth > t.clientWidth }; })`);
          assert.ok(names.length >= 4, JSON.stringify(names));
          assert.deepEqual(
            names.filter((x) => x.cut),
            [],
            `${theme} ${lang}`,
          );
          const over = await evalIn<string[]>(`[...document.querySelectorAll(".view-stage .scroll")]
            .filter((s) => s.offsetWidth && s.scrollWidth > s.clientWidth + 1).map((s) => s.scrollWidth + " > " + s.clientWidth)`);
          assert.deepEqual(over, [], `${theme} ${lang}`);
          if (theme === "light") {
            await evalIn(
              `document.querySelector(".view-stage .tbl:not(.phone-list) .model-name").closest(".subscription-card").scrollIntoView({ block: "end" })`,
            );
            await shot(`model-names-1316-light-${lang}`);
          }
        }
      }
      assert.deepEqual(pageErrors, []);
    } finally {
      dropPrefixed(now);
    }
  });

  test("accounts: by urgency the group header alone counts the accounts needing attention; by name the summary counts them", async () => {
    clearErrors();
    await setViewport(1316, 900, false);
    await withAccounts(async () => {
      const read = () =>
        evalIn<{ summary: string[]; heads: string[] }>(`({
          summary: [...document.querySelectorAll(".acct-summary > span")].map((el) => el.textContent),
          heads: [...document.querySelectorAll(".acct-group-head")].map((el) => el.textContent),
        })`);
      await goto(accountsUrl("period=7d"));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".acct-group-head"))`));
      const urgent = await read();
      const n = Number(/^Needs attention \((\d+)\)$/.exec(urgent.heads[0])?.[1]);
      assert.ok(n > 0, JSON.stringify(urgent.heads));
      assert.ok(!urgent.summary.some((x) => x.startsWith("Needs attention")), JSON.stringify(urgent.summary));
      await goto(accountsUrl("period=7d&asort=name"));
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .acct-row[data-row]"))`));
      const byName = await read();
      assert.deepEqual(byName.heads, []);
      assert.ok(byName.summary.includes(`Needs attention ${n}`), JSON.stringify(byName.summary));
      assert.deepEqual(pageErrors, []);
    });
  });

  test("accounts: a note says the rows show the state now and the range sets the In range figures, whole at 1316px and on a phone", async () => {
    clearErrors();
    await withAccounts(async () => {
      for (const [width, phone] of [
        [1316, false],
        [390, true],
      ] as const) {
        await setViewport(width, 844, phone);
        for (const lang of ["en", "zh"]) {
          await goto(accountsUrl("period=7d").replace("lang=en", `lang=${lang}`));
          await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .acct-row[data-row]"))`));
          const note = await evalIn<{ text: string; right: number } | null>(`(() => {
            const el = document.querySelector(".acct-summary .acct-scope");
            return el && { text: el.textContent, right: el.getBoundingClientRect().right };
          })()`);
          assert.equal(note?.text, say(lang, "Rows show the state now; the range sets the In range figures"));
          assert.ok(note.right <= width, `${lang} ${width}: ${note.right}`);
        }
      }
      assert.deepEqual(pageErrors, []);
    });
  });

  test("accounts: two upstream keys of one name read apart by the ends of their fingerprints; other rows keep their names", async () => {
    clearErrors();
    await setViewport(1316, 900, false);
    await withAccounts(async (fx) => {
      assert.ok(ledger);
      ledger.merge(
        ["fp7c41aa90", "fp2b51aa90"].map((fp, i) => ({
          ...fx.rows[0],
          route_id: ROUTE_BASE + 950 + i,
          provider: "anthropic",
          providerName: "Anthropic",
          providerAccount: "",
          providerKeyId: fp,
          providerKeyName: "Team key",
        })),
      );
      await goto(accountsUrl("period=7d&asort=name"));
      const names = `Object.fromEntries([...document.querySelectorAll(".view-stage .acct-row[data-row^='a:']")]
        .map((r) => [r.dataset.row, r.querySelector(".acct-name b").textContent]))`;
      await waitFor(async () => Object.keys(await evalIn<Record<string, string>>(names)).some((k) => k.includes("fp")));
      const got = await evalIn<Record<string, string>>(names);
      const twins = Object.entries(got).filter(([k]) => k.startsWith("a:anthropic/"));
      assert.deepEqual(twins.map(([, name]) => name).sort(), ["Team key · …41aa90", "Team key · …51aa90"]);
      assert.equal(got["a:gemini/g1@example.com"], "g1@example.com");
      assert.deepEqual(pageErrors, []);
    });
  });

  test("accounts: the filter bar keeps one row at 1316px and the list's states sit beside its sort, each whole on a phone, in English and Chinese", async () => {
    clearErrors();
    await withAccounts(async () => {
      const bar = `(() => {
        const tops = [];
        for (const e of document.querySelector(".view-bar").children) {
          const y = e.getBoundingClientRect().top;
          if (e.offsetWidth && !tops.some((t) => Math.abs(t - y) < 8)) tops.push(y);
        }
        return tops.length;
      })()`;
      const states = `(() => {
        const segs = document.querySelector(".view-stage .section > .segs.acct-states");
        return segs && {
          names: [...segs.querySelectorAll("button")].map((b) => b.getAttribute("aria-label") || b.textContent),
          shown: [...segs.querySelectorAll("button")].map((b) => b.innerText),
          hidden: segs.scrollWidth > segs.clientWidth + 1,
          onRow: Math.abs(segs.getBoundingClientRect().top - segs.parentElement.querySelector(".label").getBoundingClientRect().top) < 12,
          inBar: document.querySelectorAll(".view-bar .segs").length > 1,
        };
      })()`;
      const full = ["All accounts", "Warning or error", "Cooling down", "Disabled/removed"];
      for (const lang of ["en", "zh"]) {
        await setViewport(1316, 900, false);
        await goto(
          `http://127.0.0.1:${pluginPort}/?view=accounts&period=7d&lang=${lang}&theme=light&tk=${encodeURIComponent(LIGHT_TK)}`,
        );
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .acct-row[data-row]"))`));
        assert.equal(await evalIn<number>(bar), 1, `${lang}: the filter bar's rows`);
        const wide = await evalIn<{
          names: string[];
          shown: string[];
          hidden: boolean;
          onRow: boolean;
          inBar: boolean;
        }>(states);
        assert.deepEqual(wide, {
          names: full.map((x) => say(lang, x)),
          shown: full.map((x) => say(lang, x)),
          hidden: false,
          onRow: true,
          inBar: false,
        });
        await shot(`accounts-1316-light-${lang}`);
        const before = await evalIn<number>(
          `document.querySelectorAll(".view-stage .acct-row[data-row^='a:']").length`,
        );
        await evalIn(`document.querySelectorAll(".view-stage .acct-states button")[2].click()`);
        await waitFor(() =>
          evalIn<boolean>(
            `document.querySelectorAll(".view-stage .acct-states button")[2].getAttribute("aria-pressed") === "true"`,
          ),
        );
        const after = await evalIn<number>(`document.querySelectorAll(".view-stage .acct-row[data-row^='a:']").length`);
        assert.ok(after > 0 && after < before, `cooling down: ${after} of ${before}`);

        await setViewport(390, 844, true);
        await goto(
          `http://127.0.0.1:${pluginPort}/?view=accounts&period=7d&lang=${lang}&theme=light&tk=${encodeURIComponent(LIGHT_TK)}`,
        );
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .acct-row[data-row]"))`));
        const phone = await evalIn<{ names: string[]; shown: string[]; hidden: boolean }>(states);
        assert.deepEqual([phone.names, phone.hidden], [full.map((x) => say(lang, x)), false], lang);
        await shot(`accounts-390-light-${lang}`);
        // The short names, which say less than the full ones, so that the group fits a narrow phone's row whole
        const short = ["All", "Alerts", "Cooling", "Off"].map((x) =>
          lang === "en" ? x : ZH[`${x}@@short account state`],
        );
        for (const width of [360, 320]) {
          await setViewport(width, 844, true);
          await goto(
            `http://127.0.0.1:${pluginPort}/?view=accounts&period=7d&lang=${lang}&theme=light&tk=${encodeURIComponent(LIGHT_TK)}`,
          );
          await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .acct-row[data-row]"))`));
          const narrow = await evalIn<{ shown: string[]; hidden: boolean; right: number }>(
            `({ ...${states}, right: document.querySelector(".view-stage .acct-states").getBoundingClientRect().right })`,
          );
          assert.deepEqual([narrow.hidden, narrow.right <= width], [false, true], `${lang} ${width}: ${narrow.right}`);
          assert.deepEqual(narrow.shown, short, `${lang} ${width}`);
          await shot(`accounts-${width}-light-${lang}`);
        }
        assert.deepEqual(phone.shown, short, `${lang} 390`);
        assert.ok(
          short.every((x, i) => x.length < say(lang, full[i]).length),
          `${lang}: short names ${short}`,
        );
      }
    });
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("a dashboard trend's label with a note in brackets is drawn as its head, cut if long, and an asterisk, and the note under the chart names it, on the AI page and on a phone", async () => {
    clearErrors();
    const thread = await askAiPage("draw a dashboard of a partial day", "The dashboard shows the day.");
    const labels = `[...document.querySelectorAll(".ai-stream .ai-dash .ai-vis-trend")].map((trend) => {
      const svg = trend.querySelector(":scope > svg").getBoundingClientRect();
      const xs = [...trend.querySelectorAll(":scope > svg text[text-anchor=middle]")];
      return {
        last: xs.at(-1).textContent,
        outside: xs.filter((t) => { const r = t.getBoundingClientRect(); return r.left < svg.left - 0.5 || r.right > svg.right + 0.5; }).map((t) => t.textContent),
        foot: trend.querySelector(".ai-vis-foot")?.textContent ?? null,
      };
    })`;
    for (const [width, mobile] of [
      [1280, false],
      [390, true],
    ] as const) {
      await setViewport(width, 900, mobile);
      await goto(`http://127.0.0.1:${pluginPort}/?view=ai&thread=${thread}&${darkTheme}`);
      await waitFor(() =>
        evalIn<boolean>(
          `Boolean(document.querySelector(".ai-stream .ai-dash .ai-vis-trend svg text[text-anchor=middle]"))`,
        ),
      );
      await new Promise((r) => setTimeout(r, 200));
      // a long head is cut, and keeps the asterisk that leads to its note
      assert.deepEqual(
        await evalIn(labels),
        [
          { last: "12-05*", outside: [], foot: "* 12-05 (partial)" },
          { last: "2026-12-05…*", outside: [], foot: "* 2026-12-05 14:00 (partial)" },
        ],
        `${width}`,
      );
      await shot(`dashboard-partial-${width}-dark`);
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("a reply with a query-bound dashboard draws the ledger's figures, and its range and filter chips read them again in one request each; it fits a phone in both languages and themes", async () => {
    clearErrors();
    const thread = await askAiPage("draw a ledger dashboard", "The dashboard shows the day.");
    const src = { magpie: magpieStub as unknown as Magpie, ledger: ledger as Ledger };
    /** What the service reads for a panel of the ledger dashboard over `period`, with or without its key filter. */
    const figures = (title: string, period: string, keyFilter = true) => {
      const panel = E2E_LEDGER_DASHBOARD.panels.find((p) => p.title === title);
      assert.ok(panel?.query);
      const { kind, query } = parsePageQuery(panel);
      const filters = keyFilter && query.filters.callerKey ? { callerKey: "k1" } : {};
      return withLang("en", () => panelFigures(kind, { ...query, period, filters }, src));
    };
    const expected = (period: string, keyFilter = true) => ({
      bars: (figures("Cost by gateway key", period).items ?? []).map((x) => [x.label, fmtMoney(x.value)]),
      stat: (figures("Key figures", period).items ?? []).map((x) =>
        withLang("en", () => fmtMetric(x.metric ?? "", x.value)),
      ),
      table: (figures("Models of team-alpha", period, keyFilter).rows ?? []).map((r) => r.label),
    });
    const dash = `document.querySelector(".ai-stream .ai-dash")`;
    const read = () =>
      evalIn<{ range: string; chips: [string, boolean][]; bars: string[][]; stat: string[]; table: string[] }>(`(() => {
        const d = ${dash};
        const panel = (title) =>
          [...d.querySelectorAll(".ai-dash-panel")].find((p) => p.querySelector(".subscription-head b")?.textContent === title);
        return {
          range: d.querySelector(".ai-dash-range .opt.on")?.textContent ?? "",
          chips: [...d.querySelectorAll(".ai-dash-bar .chip")].map((c) => [c.firstChild.textContent, c.classList.contains("off")]),
          bars: [...panel("Cost by gateway key").querySelectorAll(".ai-vis-bar-top")].map((r) => [r.querySelector(".k").textContent, r.querySelector(".v").textContent]),
          stat: [...panel("Key figures").querySelectorAll(".ai-stat .v")].map((v) => v.textContent),
          table: [...panel("Models of team-alpha").querySelectorAll("tbody tr")].map((r) => r.cells[0].firstChild.textContent),
        };
      })()`);
    /** The `ai-dashboard` requests the page made since the counter was set: each one's periods and filters. */
    const asks = () =>
      evalIn<{ periods: string[]; filters: Record<string, string>[] }[]>(
        `window.__dashAsks.map((u) => JSON.parse(new URL(u, location.href).searchParams.get("panels"))).map((ps) => ({ periods: [...new Set(ps.map((p) => p.query.period))], filters: ps.map((p) => p.query.filters) }))`,
      );
    const settled = (range: string, n: number) =>
      waitFor(() =>
        evalIn<boolean>(
          `!${dash}.hasAttribute("aria-busy") && ${dash}.querySelector(".ai-dash-range .opt.on")?.textContent === ${JSON.stringify(range)} && window.__dashAsks.length === ${n}`,
        ),
      );

    await setViewport(1316, 1000, false);
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=ai&thread=${thread}&lang=en&theme=light&tk=${encodeURIComponent(LIGHT_TK)}`,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(${dash}?.querySelector(".ai-stats .ai-stat"))`));
    await evalIn(`(() => {
      window.__dashAsks = [];
      const f = window.fetch;
      window.fetch = (u, ...rest) => {
        if (String(u).includes("format=ai-dashboard")) window.__dashAsks.push(String(u));
        return f(u, ...rest);
      };
    })()`);
    const today = expected("today");
    assert.ok(today.bars.length > 0 && today.table.length > 0, "today has requests of team-alpha");
    assert.deepEqual(await read(), { range: "Today", chips: [["Gateway key: team-alpha", false]], ...today });

    // Another range reads every query again, in one request.
    await evalIn(
      `[...${dash}.querySelectorAll(".ai-dash-range .opt")].find((b) => b.textContent === "Yesterday").click()`,
    );
    await settled("Yesterday", 1);
    assert.deepEqual(await read(), {
      range: "Yesterday",
      chips: [["Gateway key: team-alpha", false]],
      ...expected("yesterday"),
    });
    const [first] = await asks();
    assert.deepEqual(first.periods, ["yesterday"]);
    assert.equal(first.filters.length, 7, "every query-bound panel, the note left out");
    assert.equal(
      await evalIn(`[...${dash}.querySelectorAll(".ai-dash-panel .plan")].some((n) => n.textContent === "Yesterday")`),
      true,
      "a query-bound panel names the range its figures cover",
    );

    // Back to the range drawn, the figures the reply came with show again without a request.
    await evalIn(`[...${dash}.querySelectorAll(".ai-dash-range .opt")].find((b) => b.textContent === "Today").click()`);
    await settled("Today", 1);
    assert.deepEqual(await read(), { range: "Today", chips: [["Gateway key: team-alpha", false]], ...today });

    // A filter's chip taken out reads the queries without it; put back, the reply's figures show again.
    await evalIn(`${dash}.querySelector(".ai-dash-bar .chip .x").click()`);
    await settled("Today", 2);
    const anyKey = expected("today", false);
    assert.ok(anyKey.table.length > today.table.length, "other keys' models come in");
    assert.deepEqual(await read(), { range: "Today", chips: [["Gateway key: team-alpha", true]], ...anyKey });
    assert.deepEqual(
      (await asks())[1].filters.filter((f) => Object.keys(f).length),
      [],
    );
    await evalIn(`${dash}.querySelector(".ai-dash-bar .chip.off").click()`);
    await settled("Today", 2);
    assert.deepEqual(await read(), { range: "Today", chips: [["Gateway key: team-alpha", false]], ...today });

    // Every kind, in both languages and themes: 12 columns on a wide page, one on a phone, where a wide table scrolls
    // sideways in its panel and nothing is wider than the reply.
    for (const width of [1316, 390]) {
      for (const lang of ["en", "zh"]) {
        for (const theme of ["light", "dark"]) {
          const phone = width === 390;
          await setViewport(width, phone ? 5600 : 2400, phone);
          await goto(
            `http://127.0.0.1:${pluginPort}/?view=ai&thread=${thread}&lang=${lang}&theme=${theme}&tk=${encodeURIComponent(theme === "light" ? LIGHT_TK : DARK_TK)}`,
          );
          await waitFor(() =>
            evalIn<boolean>(
              `document.querySelectorAll(".ai-stream .ai-dash").length === 2 && Boolean(document.querySelector(".ai-stream .ai-heat .ai-heat-cell"))`,
            ),
          );
          await dashSettled(".ai-stream");
          await new Promise((r) => setTimeout(r, 300));
          const where = `${width} ${lang} ${theme}`;
          const layout = await evalIn<{
            cols: number[];
            over: string[];
            pageWide: boolean;
            tableScrolls: boolean;
            range: string;
          }>(`(() => {
            const stream = document.querySelector(".ai-stream").getBoundingClientRect();
            const dashes = [...document.querySelectorAll(".ai-stream .ai-dash")];
            const table = dashes[0].querySelector(".ai-dash-table");
            return {
              cols: dashes.map((d) => Number(d.querySelector(".ai-dash-grid").dataset.cols)),
              over: [...document.querySelectorAll(".ai-stream .ai-dash-panel")]
                .filter((p) => { const r = p.getBoundingClientRect(); return r.left < stream.left - 0.5 || r.right > stream.right + 0.5; })
                .map((p) => p.querySelector(".subscription-head b")?.textContent || p.className),
              pageWide: document.documentElement.scrollWidth > innerWidth,
              tableScrolls: table.scrollWidth > table.clientWidth,
              range: dashes[0].querySelector(".ai-dash-range .opt.on")?.textContent ?? "",
            };
          })()`);
          assert.deepEqual(layout.cols, phone ? [1, 1] : [12, 12], where);
          assert.deepEqual(layout.over, [], where);
          assert.equal(layout.pageWide, false, where);
          if (phone) assert.equal(layout.tableScrolls, true, `${where}: the table scrolls sideways`);
          assert.equal(layout.range, lang === "zh" ? ZH.Today : "Today", where);
          await shot(`dashboard-queries-${width}-${lang}-${theme}`);
        }
      }
    }

    // An empty chat in the dock offers dashboards to draw.
    await setViewport(1316, 900, false);
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=usage&coai=1&lang=en&theme=light&tk=${encodeURIComponent(LIGHT_TK)}`,
    );
    await waitFor(() => evalIn<boolean>(`document.querySelectorAll("[data-dash-prompt]").length === 3`));
    assert.deepEqual(await evalIn(`[...document.querySelectorAll("[data-dash-prompt]")].map((b) => b.textContent)`), [
      "Dashboard of this week",
      "Where did spend go",
      "Failures by account",
    ]);
    await shot("dock-dashboard-prompts-en");
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("a dashboard names an account by its alias with its own name in the tooltip and a gateway key no list knows as an unknown key, and keeps its range when reading it again fails", async () => {
    assert.ok(ledger && magpieStub);
    const stub = magpieStub;
    clearErrors();
    const now = Date.now();
    const RAW = "e2e-dash-ann@example.com";
    const rows: RawRequestRow[] = Array.from({ length: 3 }, (_, i) => ({
      ...makeMockRows()[0],
      t: new Date(now - (10 + i * 10) * 60_000).toISOString(),
      route_id: 73000 + i,
      providerAccount: RAW,
      session: "",
      cost: 40,
    }));
    try {
      stub.accountList = [
        {
          provider: "anthropic",
          kind: "account",
          id: "dann1",
          pin: "anthropic/dann1",
          user: RAW,
          label: "Ann desk",
          on: true,
        },
      ];
      ledger.merge(rows);
      const thread = await askAiPage("draw an account dashboard", "The dashboard shows the day.");
      await setViewport(1316, 1000, false);
      await goto(
        `http://127.0.0.1:${pluginPort}/?view=ai&thread=${thread}&lang=en&theme=light&tk=${encodeURIComponent(LIGHT_TK)}`,
      );
      const dash = `document.querySelector(".ai-stream .ai-dash")`;
      const named = await waitFor(() =>
        evalIn<{ text: string; title: string }[] | null>(`(() => {
          const d = ${dash};
          const found = [...(d?.querySelectorAll(".ai-vis-bar-top .k, .ai-dash-table td.cell-name") ?? [])]
            .filter((el) => el.getAttribute("title")?.includes(${JSON.stringify(RAW)}))
            .map((el) => ({ text: el.textContent.trim(), title: el.getAttribute("title") }));
          return found.length === 2 && found.every((x) => x.text.startsWith("Ann desk")) ? found : null;
        })()`),
      );
      assert.deepEqual(named[0], { text: "Ann desk", title: `Ann desk · ${RAW}` }, "the bar");
      assert.ok(named[1].title.startsWith(`Ann desk · ${RAW} · `), `the table: ${named[1].title}`);
      assert.equal(await evalIn<boolean>(`${dash}.innerText.includes(${JSON.stringify(RAW)})`), false);
      const look = () =>
        evalIn<{ range: string; chips: string[]; failed: string; busy: boolean }>(`(() => {
          const d = ${dash};
          return {
            range: d.querySelector(".ai-dash-range .opt.on")?.textContent ?? "",
            chips: [...d.querySelectorAll(".ai-dash-bar .chip")].map((c) => c.firstChild.textContent),
            failed: d.querySelector(".ai-dash-failed")?.textContent ?? "",
            busy: d.hasAttribute("aria-busy"),
          };
        })()`);
      assert.deepEqual(await look(), { range: "Today", chips: ["Gateway key: Unknown key"], failed: "", busy: false });

      // A range whose figures cannot be read leaves the control on the range the panels show.
      await evalIn(`(() => {
        const f = window.fetch;
        window.fetch = (u, ...rest) =>
          String(u).includes("format=ai-dashboard")
            ? Promise.resolve(new Response(JSON.stringify({ error: "e2e: the ledger is away" }), { status: 500, headers: { "Content-Type": "application/json" } }))
            : f(u, ...rest);
      })()`);
      await evalIn(
        `[...${dash}.querySelectorAll(".ai-dash-range .opt")].find((b) => b.textContent === "Yesterday").click()`,
      );
      const after = await waitFor(async () => {
        const l = await look();
        return l.failed && !l.busy ? l : null;
      });
      assert.equal(after.range, "Today");
      assert.match(after.failed, /the ledger is away/);
      assert.equal(
        await evalIn<boolean>(
          `[...${dash}.querySelectorAll(".ai-dash-panel .plan")].some((n) => n.textContent === "Yesterday")`,
        ),
        false,
        "no panel claims the range it could not read",
      );
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      stub.accountList = null;
      ledger.drop(now - 3 * 3600_000, now + 60_000, routeIn(73000, 73100));
    }
  });

  test("a sectioned dashboard lays a tall trend beside two stacked panels on a wide page and one column on a phone, and a panel opens full width and gives the focus back when it closes", async () => {
    clearErrors();
    const thread = await askAiPage("draw a sectioned dashboard", "The dashboard shows the day.");
    const pageAt = (lang: string, theme: string) =>
      `http://127.0.0.1:${pluginPort}/?view=ai&thread=${thread}&lang=${lang}&theme=${theme}&tk=${encodeURIComponent(theme === "light" ? LIGHT_TK : DARK_TK)}`;
    type Box = { title: string; left: number; right: number; top: number; bottom: number; clipped: boolean };
    type Shape = {
      sections: string[];
      cols: number[];
      panels: Box[];
      stream: { left: number; right: number };
      pageWide: boolean;
      trendHeight: number;
      /** Space between the bottom of the trend's chart and its panel's. */
      trendGap: number;
    };
    /** Each section's heading and grid, and every panel's box in reading order, in `scope`. */
    const shape = (scope: string) =>
      evalIn<Shape>(`(() => {
        const dash = document.querySelector(${JSON.stringify(`${scope} .ai-dash`)});
        const stream = dash.parentElement.getBoundingClientRect();
        return {
          sections: [...dash.querySelectorAll(".ai-dash-section-head b")].map((b) => b.textContent),
          cols: [...dash.querySelectorAll(".ai-dash-grid")].map((g) => Number(g.dataset.cols)),
          panels: [...dash.querySelectorAll(".ai-dash-panel")].map((p) => {
            const r = p.getBoundingClientRect();
            return {
              title: p.querySelector(".subscription-head b")?.textContent || "note",
              left: r.left,
              right: r.right,
              top: r.top,
              bottom: r.bottom,
              clipped: p.scrollWidth > p.clientWidth + 1 || p.scrollHeight > p.clientHeight + 1,
            };
          }),
          stream: { left: stream.left, right: stream.right },
          pageWide: document.documentElement.scrollWidth > innerWidth,
          ...(() => {
            const panel = [...dash.querySelectorAll(".ai-dash-panel")].find(
              (p) => p.querySelector(".subscription-head b")?.textContent === "Daily spend",
            );
            const svg = panel.querySelector(".ai-vis-trend > svg").getBoundingClientRect();
            return { trendHeight: svg.height, trendGap: panel.getBoundingClientRect().bottom - svg.bottom };
          })(),
        };
      })()`);
    const byTitle = (l: Shape, title: string): Box => {
      const box = l.panels.find((p) => p.title === title);
      assert.ok(box, title);
      return box;
    };
    const near = (a: number, b: number, what: string) => assert.ok(Math.abs(a - b) < 1, `${what}: ${a} vs ${b}`);
    const fits = (l: Shape, where: string) => {
      assert.deepEqual(
        l.panels.filter((p) => p.clipped).map((p) => p.title),
        [],
        `${where}: panels that clip their content`,
      );
      assert.deepEqual(
        l.panels.filter((p) => p.left < l.stream.left - 0.5 || p.right > l.stream.right + 0.5).map((p) => p.title),
        [],
        `${where}: panels outside the reply`,
      );
      assert.equal(l.pageWide, false, `${where}: the page scrolls sideways`);
    };
    const settle = async (scope = ".ai-stream") => {
      await dashSettled(scope);
      await new Promise((r) => setTimeout(r, 300));
    };

    // Wide: 12 columns, the trend two rows tall with the key figures of today over the ranking beside it.
    await setViewport(1316, 1400, false);
    await goto(pageAt("en", "light"));
    await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".ai-stream .ai-dash-section").length === 3`));
    await settle();
    const wide = await shape(".ai-stream");
    assert.deepEqual(wide.sections, ["Spend", "Reliability", "Limits"]);
    assert.deepEqual(wide.cols, [12, 12, 12]);
    fits(wide, "1316px");
    const trend = byTitle(wide, "Daily spend");
    const today = byTitle(wide, "Today");
    const keys = byTitle(wide, "Spend by gateway key");
    near(today.top, trend.top, "today's figures start beside the trend");
    near(keys.left, today.left, "the ranking sits under today's figures");
    assert.ok(keys.top >= today.bottom, "the ranking comes after today's figures");
    near(keys.bottom, trend.bottom, "the trend is as tall as the two beside it");
    assert.ok(today.left > trend.right, "today's figures are right of the trend");
    assert.ok(wide.trendHeight > 180, `the tall trend's chart is taller than its own 160px (${wide.trendHeight}px)`);
    assert.ok(wide.trendGap < 20, `the tall trend's chart reaches its panel's bottom (${wide.trendGap}px short)`);
    const note = byTitle(wide, "note");
    assert.ok(note.top >= byTitle(wide, "Account quotas").bottom, "the note starts a row of its own");
    near(note.left, byTitle(wide, "Failures by account").left, "the note starts at the grid's left");
    assert.ok(
      note.bottom - note.top < 80,
      `a row of a note alone is as tall as its text (${note.bottom - note.top}px)`,
    );

    // Expand: the dialog takes the focus, Escape and Close give it back to the button that opened it.
    const expand = `[...document.querySelectorAll(".ai-stream .ai-dash-expand")].find((b) => b.getAttribute("aria-label") === "Show Daily spend full width")`;
    const dialogState = () =>
      evalIn<{ open: boolean; focus: string; width: number; chart: number }>(`(() => {
        const d = document.querySelector(".ai-dash-dialog");
        const a = document.activeElement;
        return {
          open: Boolean(d),
          focus: a?.getAttribute("aria-label") || a?.className || "",
          width: d ? d.getBoundingClientRect().width : 0,
          chart: d?.querySelector(".ai-vis-trend > svg")?.getBoundingClientRect().height ?? 0,
        };
      })()`);
    await evalIn(`(() => { const b = ${expand}; b.focus(); b.click(); })()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-dash-dialog .ai-vis-trend > svg"))`));
    await settle();
    const opened = await dialogState();
    assert.equal(opened.focus, "Close", "the dialog's Close button takes the focus");
    assert.ok(opened.width > trend.right - trend.left + 200, `the dialog is wider than the panel (${opened.width}px)`);
    assert.ok(opened.chart > wide.trendHeight, `the dialog's chart is taller (${opened.chart}px)`);
    await shot("dashboard-sections-dialog-1316-en-light");
    assert.ok(cdp);
    for (const type of ["rawKeyDown", "keyUp"] as const)
      await cdp.send(
        "Input.dispatchKeyEvent",
        { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
        pageSession,
      );
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".ai-dash-dialog")`));
    assert.equal((await dialogState()).focus, "Show Daily spend full width", "Escape gives the focus back");
    await evalIn(`(() => { const b = ${expand}; b.focus(); b.click(); })()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-dash-dialog"))`));
    await evalIn(`document.querySelector(".ai-dash-dialog-close").click()`);
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".ai-dash-dialog")`));
    assert.equal((await dialogState()).focus, "Show Daily spend full width", "Close gives the focus back");

    // Medium: 6 columns, panels up to half wide take half, wider ones the whole row, heights kept.
    await setViewport(820, 1400, false);
    await settle();
    const middle = await shape(".ai-stream");
    assert.deepEqual(middle.cols, [6, 6, 6]);
    fits(middle, "820px");
    near(byTitle(middle, "Failures by account").top, byTitle(middle, "Account quotas").top, "two halves share a row");

    // Phone: one column, the panels in reading order, nothing clipped, and touch targets a finger wide.
    for (const lang of ["en", "zh"]) {
      for (const theme of ["light", "dark"]) {
        const where = `390 ${lang} ${theme}`;
        await setViewport(390, 3200, true);
        await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, pageSession);
        try {
          await goto(pageAt(lang, theme));
          await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".ai-stream .ai-dash-section").length === 3`));
          await settle();
          const phone = await shape(".ai-stream");
          assert.deepEqual(phone.cols, [1, 1, 1], where);
          fits(phone, where);
          for (let i = 1; i < phone.panels.length; i++)
            assert.ok(phone.panels[i].top >= phone.panels[i - 1].bottom, `${where}: ${phone.panels[i].title} follows`);
          const targets = await evalIn<number[][]>(
            `[...document.querySelectorAll(".ai-stream .ai-dash-expand")].map((b) => { const r = b.getBoundingClientRect(); return [r.width, r.height]; })`,
          );
          assert.ok(
            targets.length && targets.every(([w, h]) => w >= 44 && h >= 44),
            `${where}: expand targets ${targets}`,
          );
          await shot(`dashboard-sections-390-${lang}-${theme}`);
          if (lang === "en" && theme === "light") {
            await evalIn(`document.querySelector(".ai-stream .ai-dash-expand").click()`);
            await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-dash-dialog"))`));
            const close = await evalIn<number[]>(`(() => {
              const r = document.querySelector(".ai-dash-dialog-close").getBoundingClientRect();
              const d = document.querySelector(".ai-dash-dialog").getBoundingClientRect();
              return [r.width, r.height, r.top - d.top, d.right - r.right];
            })()`);
            assert.ok(close[0] >= 44 && close[1] >= 44, `the dialog's Close is ${close[0]}×${close[1]}`);
            assert.ok(close[2] >= 4 && close[3] >= 4, `the dialog's Close keeps room for its focus ring: ${close}`);
            await shot("dashboard-sections-dialog-390-en-light");
            await evalIn(`document.querySelector(".ai-dash-dialog-close").click()`);
          }
        } finally {
          await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false }, pageSession);
        }
      }
    }

    // Wide and in the dock, in both languages and themes, for a look.
    for (const lang of ["en", "zh"]) {
      for (const theme of ["light", "dark"]) {
        await setViewport(1316, 1500, false);
        await goto(pageAt(lang, theme));
        await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".ai-stream .ai-dash-section").length === 3`));
        await settle();
        fits(await shape(".ai-stream"), `1316 ${lang} ${theme}`);
        await shot(`dashboard-sections-1316-${lang}-${theme}`);
        await setViewport(1316, 1000, false);
        await goto(
          `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&coai=1&thread=${thread}&lang=${lang}&theme=${theme}&tk=${encodeURIComponent(theme === "light" ? LIGHT_TK : DARK_TK)}`,
        );
        await waitFor(() =>
          evalIn<boolean>(
            `Boolean(document.querySelector(".coai-body .ai-dash-section")) && document.getElementById("coai-win").getAnimations().length === 0`,
          ),
        );
        await settle(".coai-body");
        // The dock as it opens holds a dashboard under the medium width: one column, as on a phone.
        const dock = await shape(".coai-body");
        assert.deepEqual(dock.cols, [1, 1, 1], `dock ${lang} ${theme}`);
        assert.deepEqual(
          dock.panels.filter((p) => p.clipped).map((p) => p.title),
          [],
          `dock ${lang} ${theme}`,
        );
        await shot(`dashboard-sections-dock-${lang}-${theme}`);
        // Widened, the dock holds a medium dashboard: 6 columns, halves side by side, the tall trend still tall.
        await evalIn(`document.getElementById("coai-win").style.width = "760px"`);
        await settle(".coai-body");
        const wideDock = await shape(".coai-body");
        assert.deepEqual(wideDock.cols, [6, 6, 6], `wide dock ${lang} ${theme}`);
        assert.deepEqual(
          wideDock.panels.filter((p) => p.clipped).map((p) => p.title),
          [],
          `wide dock ${lang} ${theme}`,
        );
        near(
          byTitle(wideDock, "Failures by account").top,
          byTitle(wideDock, "Account quotas").top,
          `wide dock ${lang} ${theme}: two halves share a row`,
        );
        assert.ok(
          wideDock.trendHeight > 160 && wideDock.trendGap < 20,
          `wide dock ${lang} ${theme}: the trend fills its two rows (${wideDock.trendHeight}px, ${wideDock.trendGap}px short)`,
        );
        await evalIn(`document.querySelector(".coai-body").scrollTop = 0`);
        await shot(`dashboard-sections-dock-760-${lang}-${theme}`);
      }
    }

    // In the dock, Escape closes the dialog and leaves the dock open.
    await evalIn(`document.querySelector(".coai-body .ai-dash-expand").click()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ai-dash-dialog"))`));
    for (const type of ["rawKeyDown", "keyUp"] as const)
      await cdp.send(
        "Input.dispatchKeyEvent",
        { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
        pageSession,
      );
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".ai-dash-dialog")`));
    await settle(".coai-body");
    assert.equal(await evalIn(`Boolean(document.querySelector(".coai-body .ai-dash"))`), true, "the dock stays open");
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  /** The AI ball: whether it stepped off the page's edge, and whether a press at its centre lands on it. */
  const ball = `(() => {
    const b = document.getElementById("coai-fab");
    const r = b.getBoundingClientRect();
    return { away: b.classList.contains("away"), hit: b.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)) };
  })()`;
  /** The reader's mouse wheel over the page, and the time the scroll it makes takes. */
  const wheel = async (deltaY: number) => {
    await cdp?.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: 200, y: 240, deltaX: 0, deltaY }, pageSession);
    await new Promise((r) => setTimeout(r, 250));
  };

  test("the AI ball steps off the page's edge while the reader scrolls down, so it covers nothing they read, and comes back on a scroll up and at the page's ends; the page's own scroll leaves it as it is", async () => {
    assert.ok(ledger && cdp);
    clearErrors();
    const now = Date.now();
    ledger.merge(prefixedRows(now));
    const atEnd = `scrollY + document.documentElement.clientHeight >= document.documentElement.scrollHeight - 2`;
    try {
      // A short window, so Usage scrolls far enough at either width
      for (const [width, mobile] of [
        [1316, false],
        [390, true],
      ] as const) {
        await setViewport(width, 480, mobile);
        await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=light`);
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#key-tbody tr"))`));
        assert.deepEqual(await evalIn(ball), { away: false, hit: true }, `${width} at the top`);
        await wheel(300);
        assert.ok((await evalIn<number>("scrollY")) > 0, "the wheel scrolled the page");
        assert.deepEqual(await evalIn(ball), { away: true, hit: false }, `${width} scrolling down`);
        await wheel(-120);
        assert.deepEqual(await evalIn(ball), { away: false, hit: true }, `${width} scrolling up`);
        // past the time a scroll after the reader's wheel counts as theirs
        await new Promise((r) => setTimeout(r, 1000));
        await evalIn("window.scrollBy(0, 150)");
        await new Promise((r) => setTimeout(r, 250));
        assert.deepEqual(await evalIn(ball), { away: false, hit: true }, `${width} the page's own scroll`);
        await wheel(120);
        assert.equal(await evalIn<boolean>(atEnd), false, `${width}: the page has more below`);
        assert.equal((await evalIn<{ away: boolean }>(ball)).away, true, `${width} scrolling down again`);
        await wheel(20000);
        assert.deepEqual(await evalIn(ball), { away: false, hit: true }, `${width} at the page's end`);
      }
      assert.deepEqual(pageErrors, []);
    } finally {
      dropPrefixed(now);
    }
  });

  test("at the page's end nothing is under the AI ball, the last row's last cell included, where it rests by default and where the reader dragged it", async () => {
    assert.ok(ledger && cdp);
    const client = cdp;
    clearErrors();
    const now = Date.now();
    ledger.merge(prefixedRows(now));
    // What lies under the ball, and whether the last table's last row's last cell meets it
    const under = `(() => {
      const b = document.getElementById("coai-fab");
      const r = b.getBoundingClientRect();
      const out = new Set();
      for (const fx of [0.1, 0.5, 0.9]) for (const fy of [0.1, 0.5, 0.9]) {
        for (const el of document.elementsFromPoint(r.left + r.width * fx, r.top + r.height * fy)) {
          if (b.contains(el) || el === document.body || el === document.documentElement || el.id === "app") continue;
          out.add(el.tagName + "." + String(el.className).split(" ")[0]);
        }
      }
      const cell = [...document.querySelectorAll(".view-stage tbody tr:last-child td:last-child")].at(-1).getBoundingClientRect();
      const meets = cell.right > r.left && cell.left < r.right && cell.bottom > r.top && cell.top < r.bottom;
      return { under: [...out], cellMeetsBall: meets };
    })()`;
    const dragBall = async (dy: number) => {
      const at = await evalIn<{ x: number; y: number }>(
        `(() => { const r = document.getElementById("coai-fab").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
      );
      await client.send(
        "Input.dispatchMouseEvent",
        { type: "mousePressed", ...at, button: "left", clickCount: 1 },
        pageSession,
      );
      for (let i = 1; i <= 5; i++) {
        const y = at.y + (dy * i) / 5;
        await client.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x, y, button: "left" }, pageSession);
      }
      await client.send(
        "Input.dispatchMouseEvent",
        { type: "mouseReleased", x: at.x, y: at.y + dy, button: "left", clickCount: 1 },
        pageSession,
      );
      await new Promise((r) => setTimeout(r, 250));
    };
    try {
      for (const [width, height, mobile] of [
        [1316, 480, false],
        [1316, 900, false],
        [390, 844, true],
      ] as const) {
        await setViewport(width, height, mobile);
        await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=light`);
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#key-tbody tr"))`));
        await wheel(20000);
        assert.deepEqual(await evalIn(under), { under: [], cellMeetsBall: false }, `${width}x${height}`);
        await dragBall(-120);
        await wheel(20000);
        assert.deepEqual(await evalIn(under), { under: [], cellMeetsBall: false }, `${width}x${height} dragged up`);
        await evalIn(`localStorage.removeItem("magpie_coai_geom_v3")`);
      }
      assert.deepEqual(pageErrors, []);
    } finally {
      await evalIn(`localStorage.removeItem("magpie_coai_geom_v3")`);
      dropPrefixed(now);
    }
  });

  test("the AI ball stays on the page's edge while a turn runs or its result is unread, and comes back whenever its window opens or closes", async () => {
    assert.ok(ledger && magpieStub);
    clearErrors();
    const now = Date.now();
    ledger.merge(prefixedRows(now));
    const stub = magpieStub;
    let letGo = () => {};
    stub.chatHold = new Promise<void>((r) => {
      letGo = r;
    });
    const cmdK = () =>
      evalIn(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }))`);
    const opened = async () => {
      await cmdK();
      await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("coai-input"))`));
    };
    const closed = async () => {
      await cmdK();
      await waitFor(() => evalIn<boolean>(`!document.querySelector("#coai-win")`));
      await new Promise((r) => setTimeout(r, 250));
    };
    try {
      await setViewport(1316, 480, false);
      await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=light`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#key-tbody tr"))`));
      // from the top, wherever the step the address names was left, so the wheel's turns below stay short of the end
      await evalIn("scrollTo(0, 0)");
      await waitFor(() => evalIn<boolean>("scrollY === 0"));
      await opened();
      await evalIn(`(() => {
        const box = document.getElementById("coai-input");
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, "answer when let go");
        box.dispatchEvent(new Event("input", { bubbles: true }));
        box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      })()`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#coai-fab.is-running"))`));
      await closed();
      await wheel(200);
      assert.ok((await evalIn<number>("scrollY")) > 0, "the wheel scrolled the page");
      assert.deepEqual(await evalIn(ball), { away: false, hit: true }, "a running turn");
      letGo();
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#coai-fab .coai-fab-unread"))`), 8000);
      await wheel(100);
      assert.deepEqual(await evalIn(ball), { away: false, hit: true }, "a result not read");
      // Once read, the ball steps aside again, and the window's opening or closing brings it back
      await opened();
      await closed();
      await wheel(100);
      assert.equal(
        (await evalIn<{ away: boolean }>(ball)).away,
        true,
        `scrolling down: ${await evalIn<string>(`JSON.stringify([scrollY, innerHeight, document.documentElement.scrollHeight, document.getElementById("coai-fab").className])`)}`,
      );
      await opened();
      assert.equal((await evalIn<{ away: boolean }>(ball)).away, false, "the window open");
      await closed();
      assert.deepEqual(await evalIn(ball), { away: false, hit: true }, "the window closed");
      assert.deepEqual(pageErrors, []);
    } finally {
      letGo();
      stub.chatHold = null;
      dropPrefixed(now);
    }
  });

  test("analysis: a column of rejected requests alone totals a dash, as its cells say, not a zero, but its rejections when they are the metric", async () => {
    assert.ok(ledger);
    clearErrors();
    const now = Date.now();
    ledger.merge(
      Array.from({ length: 3 }, (_, i) => ({
        ...makeMockRows()[0],
        t: new Date(now - (10 + i) * 60_000).toISOString(),
        route_id: 70100 + i,
        model: "blocked-model",
        req: "blocked-model",
        cost: 0,
        status: 403,
        rejected: true,
      })),
    );
    const column = `(() => {
      const table = document.querySelector(".view-stage .aa-table > .scroll > table");
      const at = [...table.tHead.rows[0].cells].findIndex((c) => c.textContent.includes("blocked-model"));
      return {
        cells: [...new Set([...table.tBodies[0].rows].filter((r) => r.cells.length > at).map((r) => r.cells[at].textContent))],
        total: table.tFoot.rows[0].cells[at].textContent,
      };
    })()`;
    try {
      await setViewport(1316, 900, false);
      for (const [metric, total] of [
        ["cost", "—"],
        ["rejected", "3"],
      ]) {
        await goto(
          `http://127.0.0.1:${pluginPort}/?view=analysis&period=7d&rows=callerKey&cols=model&metric=${metric}&lang=en&theme=light`,
        );
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".view-stage .aa-table tfoot td"))`));
        const col = await evalIn<{ cells: string[]; total: string }>(column);
        assert.ok(
          col.cells.every((x) => x === "—" || x.startsWith("Rejected")),
          JSON.stringify(col),
        );
        assert.equal(col.total, total, metric);
      }
      assert.deepEqual(pageErrors, []);
    } finally {
      ledger.drop(now - 3600_000, now, routeIn(70100, 70103));
    }
  });

  test("settings on a phone: each field's hint fits its field whole, in English and Chinese", async () => {
    clearErrors();
    await setViewport(390, 844, true);
    for (const lang of ["en", "zh"]) {
      await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=${lang}&theme=light`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("[data-open-settings]"))`));
      await evalIn(`document.querySelector("[data-open-settings]").click()`);
      await waitFor(() =>
        evalIn<boolean>(
          `Boolean(document.querySelector(".cfg-modal .cfg-input")) && !document.querySelector(".cfg-modal .cfg-input:disabled")`,
        ),
      );
      const cut = await evalIn<string[]>(`(() => {
        const ctx = document.createElement("canvas").getContext("2d");
        return [...document.querySelectorAll(".cfg-modal input[placeholder]")].filter((i) => i.offsetWidth && !i.value).flatMap((i) => {
          const ph = getComputedStyle(i, "::placeholder");
          ctx.font = ph.fontSize + " " + ph.fontFamily;
          const cs = getComputedStyle(i);
          const room = i.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
          const need = ctx.measureText(i.placeholder).width;
          return need > room ? [i.placeholder + ": " + Math.round(need) + " > " + Math.round(room)] : [];
        });
      })()`);
      assert.deepEqual(cut, [], lang);
      await shot(`settings-390-light-${lang}`);
      await evalIn(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".cfg-modal")`));
    }
    assert.deepEqual(pageErrors, []);
  });

  test("on a phone the header's menu opened while a refresh loads stays open as its answer lands, and its item then does its action; a filter's picker, which shows the old data, closes", async () => {
    assert.ok(cdp);
    clearErrors();
    await setViewport(390, 844, true);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, pageSession);
    try {
      await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=light`);
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".kpi-card"))`));
      // A refresh's answer is held until the test lets it go, and counted once the page has shown it.
      await evalIn(`(() => {
        window.__shown = 0;
        window.__held = [];
        window.__log = [];
        const fetch = window.fetch;
        window.fetch = (url, init) => {
          if (new URL(String(url), location.href).searchParams.get("sync") !== "1") return fetch(url, init);
          window.__log.push("held");
          return new Promise((go) => window.__held.push(go)).then(() => fetch(url, init)).then((res) => {
            window.__log.push("answered " + res.status);
            if (!res.ok) res.clone().text().then((x) => window.__log.push(x.slice(0, 300)));
            const json = res.json.bind(res);
            res.json = () => json().then((body) => {
              window.__log.push("read");
              setTimeout(() => window.__shown++);
              return body;
            });
            return res;
          }, (e) => {
            window.__log.push("failed " + e.name + " " + Boolean(init?.signal?.aborted));
            throw e;
          });
        };
        window.__copied = null;
        document.execCommand = (cmd) => {
          if (cmd === "copy") window.__copied = [...document.querySelectorAll("textarea")].at(-1).value;
          return true;
        };
      })()`);
      const openMenu = async () => {
        await tapOn(".head-more");
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".page-menu"))`));
      };
      const pick = async (name: string) => {
        const at = await evalIn<{ x: number; y: number }>(`(() => {
          const b = [...document.querySelectorAll(".page-menu button")].find((x) => x.textContent === ${JSON.stringify(name)});
          const r = b.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        })()`);
        await tap(at.x, at.y);
      };
      for (let round = 1; round <= 2; round++) {
        await openMenu();
        await pick("Refresh");
        await waitFor(() => evalIn<boolean>(`window.__held.length === 1 && !document.querySelector(".page-menu")`));
        await openMenu();
        await evalIn(`window.__held.shift()()`);
        await waitFor(() => evalIn<boolean>(`window.__shown === ${round}`)).catch(async () =>
          assert.fail(
            `the answer was not shown: ${await evalIn<string>("JSON.stringify([window.__log, window.__shown])")}`,
          ),
        );
        await new Promise((r) => setTimeout(r, 150));
        assert.deepEqual(
          await evalIn(
            `[Boolean(document.querySelector(".page-menu")), document.querySelector(".head-more").getAttribute("aria-expanded"), document.querySelector(".page-menu")?.contains(document.activeElement)]`,
          ),
          [true, "true", true],
          `round ${round}: the menu over the answer`,
        );
        if (round === 1) {
          await pick("Copy CSV");
          await waitFor(() =>
            evalIn<boolean>(`typeof window.__copied === "string" && window.__copied.includes(",")`),
          ).catch(() => assert.fail("Copy CSV copied nothing"));
        } else {
          await tap(4, 600);
          await waitFor(() => evalIn<boolean>(`!document.querySelector(".page-menu")`));
        }
      }

      // A filter's picker lists the data it was opened over, and closes when a refresh's answer replaces it
      await openMenu();
      await pick("Refresh");
      await waitFor(() => evalIn<boolean>(`window.__held.length === 1`));
      await evalIn(
        `[...document.querySelectorAll("button[aria-haspopup]")].find((b) => b.textContent.trim() === "Model").click()`,
      );
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".pop ul.opts li"))`));
      await evalIn(`window.__held.shift()()`);
      await waitFor(() => evalIn<boolean>(`window.__shown === 3`));
      await waitFor(() => evalIn<boolean>(`!document.querySelector(".pop")`)).catch(() =>
        assert.fail("the picker stayed open"),
      );
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false }, pageSession);
    }
  });

  /** A phone's touch screen, or a mouse again: touch events, and the pointer and hover media a finger matches. */
  const fingers = async (on: boolean): Promise<void> => {
    assert.ok(cdp);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: on, maxTouchPoints: 5 }, pageSession);
    // The suite's Mac without Reduce Motion stays pinned: the call sets every feature it emulates.
    const features = [{ name: "prefers-reduced-motion", value: "no-preference" }];
    if (on) features.push({ name: "pointer", value: "coarse" }, { name: "hover", value: "none" });
    await cdp.send("Emulation.setEmulatedMedia", { features }, pageSession);
  };

  test("on touch every control on every view is a target of at least 24px each way, and the page is laid out and drawn as with a mouse", async () => {
    assert.ok(ledger && cdp);
    clearErrors();
    const now = Date.now();
    ledger.merge(prefixedRows(now));
    // Each shown control under 24px either way, and where the page's parts are, to compare with a mouse
    const small = `[...document.querySelectorAll("a[href], button, [role=button], [tabindex='0'], input, select, summary")]
      .filter((e) => e.getClientRects().length && !e.closest("[inert], [aria-hidden=true]") && getComputedStyle(e).visibility !== "hidden")
      .map((e) => ({ e, r: e.getBoundingClientRect() }))
      .filter(({ r }) => r.width > 0 && (r.height < 23.5 || r.width < 23.5))
      .map(({ e, r }) => e.tagName + "." + String(e.className).split(" ")[0] + " '" + (e.textContent || e.getAttribute("aria-label") || "").trim().slice(0, 20) + "' " + Math.round(r.width) + "x" + Math.round(r.height))`;
    const layout = `[...document.querySelectorAll(".view-stage .kpi-card, .view-stage .subscription-card, .view-stage .section, .view-stage tr")]
      .filter((e) => e.getClientRects().length).slice(0, 60).map((e) => { const r = e.getBoundingClientRect(); return Math.round(r.top) + ":" + Math.round(r.height); }).join(" ")`;
    const views = [
      "view=usage",
      "view=analysis",
      "view=requests&mode=sessions",
      "view=requests&mode=records",
      "view=requests&mode=live",
      "view=accounts",
    ];
    try {
      await withAccounts(async () => {
        await setViewport(390, 844, true);
        for (const lang of ["en", "zh"]) {
          for (const q of [...views, "view=ai"]) {
            const url = `http://127.0.0.1:${pluginPort}/?${q}&period=7d&lang=${lang}&theme=light&tk=${encodeURIComponent(LIGHT_TK)}`;
            const ready = () =>
              waitFor(() =>
                evalIn<boolean>(
                  `Boolean(document.querySelector(".view-stage")) && !document.querySelector("[aria-busy=true]") && Boolean(document.querySelector(".view-stage table, .view-stage .acct-row, #ai-input"))`,
                ),
              );
            await goto(url);
            await ready();
            const mouse = await evalIn<string>(layout);
            await fingers(true);
            try {
              await goto(url);
              await ready();
              assert.deepEqual(await evalIn<string[]>(small), [], `${lang} ${q}`);
              assert.equal(await evalIn<string>(layout), mouse, `${lang} ${q}: laid out as with a mouse`);
            } finally {
              await fingers(false);
            }
          }
        }
        // With a mouse the controls keep their size: Usage's links and sort headers
        await setViewport(1316, 900, false);
        await goto(`http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=light`);
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("#key-tbody tr"))`));
        // the requests tile's Rejected link is in its popover
        await evalIn(`document.querySelectorAll(".kpi-open")[1].click()`);
        await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".kpi-pop .inline-link"))`));
        const sizes = await evalIn<number[]>(
          `[".kpi-pop .inline-link", ".kpi-head .kpi-link", ".view-stage thead .th-sort"].map((s) => Math.round(document.querySelector(s).getBoundingClientRect().height))`,
        );
        assert.ok(
          sizes.every((h) => h < 20),
          `with a mouse: ${sizes}`,
        );
      });
      assert.deepEqual(pageErrors, []);
    } finally {
      dropPrefixed(now);
    }
  });

  test("a Usage tile's chevron opens all its figures on a click, Enter or a tap, Escape closes them and gives the chevron its focus back, and the popover fits a 390px phone", async () => {
    assert.ok(cdp);
    const client = cdp;
    clearErrors();
    const press = async (name: "Enter" | "Escape") => {
      for (const type of ["keyDown", "keyUp"]) {
        const code = { Enter: 13, Escape: 27 }[name];
        // a key's text, which Enter has, is what presses a focused button
        const text = type === "keyDown" && name === "Enter" ? "\r" : undefined;
        await client.send(
          "Input.dispatchKeyEvent",
          { type, key: name, code: name, windowsVirtualKeyCode: code, text },
          pageSession,
        );
      }
    };
    const clickOn = async (sel: string) => {
      const at = await evalIn<{ x: number; y: number }>(
        `(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
      );
      for (const type of ["mousePressed", "mouseReleased"]) {
        await client.send("Input.dispatchMouseEvent", { type, ...at, button: "left", clickCount: 1 }, pageSession);
      }
    };
    const opener = ".kpi-card:nth-child(2) .kpi-open";
    const state = `(() => {
      const pop = document.querySelector(".kpi-pop");
      const opener = document.querySelector(${JSON.stringify(opener)});
      return {
        open: Boolean(pop),
        expanded: opener.getAttribute("aria-expanded"),
        focus: pop?.contains(document.activeElement) ? "popover" : document.activeElement === opener ? "chevron" : "elsewhere",
      };
    })()`;
    const isOpen = (open: boolean) =>
      waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".kpi-pop")) === ${open}`));
    const page = `http://127.0.0.1:${pluginPort}/?view=usage&period=7d&lang=en&theme=light`;

    await setViewport(1316, 900, false);
    await goto(page);
    await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".kpi-card").length === 5`));
    await clickOn(opener);
    await isOpen(true);
    assert.deepEqual(await evalIn(state), { open: true, expanded: "true", focus: "popover" });
    const text = await evalIn<string>(`document.querySelector(".kpi-pop").innerText`);
    for (const words of [/Active keys/, /Interrupted/, /Retry/, /Rejected\s+\d/]) assert.match(text, words);
    // Every line's value ends at the popover's right edge, the link to the failures view too.
    const rights = await evalIn<number[]>(
      `[...document.querySelectorAll(".kpi-pop-lines li")].map((li) => Math.round(li.lastElementChild.lastElementChild.getBoundingClientRect().right))`,
    );
    assert.ok(Math.max(...rights) - Math.min(...rights) <= 1, `values end at ${rights.join(", ")}`);
    await press("Escape");
    await isOpen(false);
    assert.deepEqual(await evalIn(state), { open: false, expanded: "false", focus: "chevron" });
    await press("Enter");
    await isOpen(true);
    assert.deepEqual(await evalIn(state), { open: true, expanded: "true", focus: "popover" });
    await press("Escape");
    await isOpen(false);
    assert.equal((await evalIn<{ focus: string }>(state)).focus, "chevron");
    // a click beside it closes it too
    await clickOn(opener);
    await isOpen(true);
    await clickOn(".kpi-card:nth-child(1) .kpi-label");
    await isOpen(false);

    // On a phone each tile's popover opens on a tap, lies wholly on the screen and shows each line whole
    await setViewport(390, 844, true);
    await fingers(true);
    try {
      await goto(page);
      await waitFor(() => evalIn<boolean>(`document.querySelectorAll(".kpi-card").length === 5`));
      for (let i = 1; i <= 5; i++) {
        const chevron = `.kpi-card:nth-child(${i}) .kpi-open`;
        await evalIn(`document.querySelector(${JSON.stringify(chevron)}).scrollIntoView({ block: "center" })`);
        // the scroll's event lands before the tap, as a scroll closes an open popover
        await new Promise((r) => setTimeout(r, 200));
        await tapOn(chevron);
        await isOpen(true);
        const fit = await evalIn<Record<string, boolean>>(`(() => {
          const pop = document.querySelector(".kpi-pop");
          const r = pop.getBoundingClientRect();
          return {
            onScreen: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight,
            cut: pop.scrollHeight > pop.clientHeight + 1 || [...pop.querySelectorAll("li")].some((li) => li.scrollWidth > li.clientWidth + 1),
          };
        })()`);
        assert.deepEqual(fit, { onScreen: true, cut: false }, `tile ${i}`);
        await tapOn(chevron);
        await isOpen(false);
      }
    } finally {
      await fingers(false);
    }
    await setViewport(1280, 800, false);
    assert.deepEqual(pageErrors, []);
  });

  /* ------------------------------ Account aliases ------------------------------ */

  test("an account with an alias shows by it on Requests, Analysis, Failures and Usage with its own name in the tooltip, at 1316 and 390px in English and Chinese, is picked as a filter by its alias, and the filter outlasts an alias change", async () => {
    assert.ok(ledger && magpieStub);
    const stub = magpieStub;
    clearErrors();
    const now = Date.now();
    const RAW = "e2e-ann@example.com";
    const ID = `anthropic/${RAW}`;
    const named = (label: string): AccountRecord[] => [
      { provider: "anthropic", kind: "account", id: "ann1", pin: "anthropic/ann1", user: RAW, label, on: true },
    ];
    const rows: RawRequestRow[] = Array.from({ length: 6 }, (_, i) => ({
      ...makeMockRows()[0],
      t: new Date(now - (15 + i * 10) * 60_000).toISOString(),
      route_id: 72000 + i,
      providerAccount: RAW,
      session: "",
      cost: 3,
    }));
    rows.push({
      ...makeMockRows()[0],
      t: new Date(now - 5 * 60_000).toISOString(),
      route_id: 72010,
      providerAccount: RAW,
      session: "",
      status: 401,
      err: "Failed to authenticate: OAuth token revoked. Please log in again or contact your administrator.",
      in: 0,
      out: 0,
      cache_read: 0,
      cache_write: 0,
      cost: 0,
    });
    /** Page expression: the visible elements showing `name` whole, with their tooltips. */
    const shownAs = (sel: string, name: string) =>
      evalIn<{ text: string; title: string }[]>(`[...document.querySelectorAll(${JSON.stringify(sel)})]
        .filter((el) => el.getClientRects().length && el.textContent.includes(${JSON.stringify(name)}))
        .map((el) => ({ text: el.textContent.trim(), title: el.getAttribute("title") || "" }))`);
    const rawOnScreen = () => evalIn<boolean>(`document.body.innerText.includes(${JSON.stringify(RAW)})`);
    const setValue = (sel: string, value: string) =>
      evalIn(`(() => {
        const el = document.querySelector(${JSON.stringify(sel)});
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, ${JSON.stringify(value)});
        el.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
    const options = () =>
      evalIn<{ name: string; title: string }[]>(
        `[...document.querySelectorAll(".filter-pop li[role=option] .name")].map((x) => ({ name: x.textContent, title: x.getAttribute("title") || "" }))`,
      );
    try {
      ledger.merge(rows);
      for (const [width, mobile] of [
        [1316, false],
        [390, true],
      ] as const) {
        await setViewport(width, 844, mobile);
        for (const lang of ["en", "zh"]) {
          stub.accountList = named("Ann desk");
          const at = `${width} ${lang}`;
          const page = (q: string) => `http://127.0.0.1:${pluginPort}/?${q}&period=today&lang=${lang}&theme=light`;
          const check = async (where: string, sel: string, name: string) => {
            const seen = await waitFor(async () => {
              const list = await shownAs(sel, name);
              return list.length ? list : null;
            });
            for (const x of seen) assert.ok(x.title.includes(RAW), `${at} ${where}: ${JSON.stringify(x)}`);
            assert.equal(await rawOnScreen(), false, `${at} ${where}: the email shows beside its alias`);
          };

          if (mobile) {
            // A phone leaves the account out of a record's row; the opened row gives it among the figures it hides.
            await goto(page(`view=requests&mode=records&account=${encodeURIComponent(ID)}`));
            await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".req-row"))`));
            await evalIn(`document.querySelector(".req-row").click()`);
            const fig = await waitFor(async () => {
              const list = await shownAs(".phone-figs dd", "Ann desk");
              return list.length ? list : null;
            });
            assert.deepEqual(
              fig.map((x) => x.text),
              ["Anthropic · Ann desk"],
              `${at} the opened record's figures`,
            );
            const tips = await shownAs(".phone-figs dd [title]", "Ann desk");
            assert.ok(tips.length && tips.every((x) => x.title.includes(RAW)), `${at} ${JSON.stringify(tips)}`);
          } else {
            await goto(page("view=requests&mode=records"));
            await check("records", ".req-row [title]", "Ann desk");
          }
          await goto(page("view=analysis&rows=account&cols=none"));
          await check("analysis rows", ".aa-name .aa-link", "Ann desk");
          await goto(page("view=anomalies"));
          await check("needs-you item", ".fail-item .fi-who, .fail-item .fi-who-narrow", "Anthropic · Ann desk");
          await goto(page("view=usage&td=account"));
          await check("trend ranking", ".ranking .quota-name", "Ann desk");

          // Picked from Analysis's filters by its alias, and found by its own name too.
          await goto(page("view=analysis&rows=account&cols=none"));
          await waitFor(() =>
            evalIn<boolean>(
              `Boolean(document.querySelector('.view-bar .filter-btn[aria-haspopup="dialog"]:not([data-filter])'))`,
            ),
          );
          await evalIn(
            `document.querySelector('.view-bar .filter-btn[aria-haspopup="dialog"]:not([data-filter])').click()`,
          );
          const dim = say(lang, "Upstream account");
          await waitFor(() =>
            evalIn<boolean>(
              `[...document.querySelectorAll(".pop li[role=option]")].some((li) => li.querySelector(".name")?.textContent === ${JSON.stringify(dim)})`,
            ),
          );
          await evalIn(
            `[...document.querySelectorAll(".pop li[role=option]")].find((li) => li.querySelector(".name")?.textContent === ${JSON.stringify(dim)}).click()`,
          );
          await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".filter-pop input"))`));
          const only = [{ name: "Ann desk", title: `Ann desk · ${RAW}` }];
          const listed = async (query: string) => {
            await setValue(".filter-pop input", query);
            return waitFor(async () => {
              const list = await options();
              return list.length === 1 ? list : null;
            });
          };
          assert.deepEqual(await listed("e2e-ann"), only, `${at} by its own name`);
          assert.deepEqual(await listed("ann d"), only, `${at} by its alias`);
          await evalIn(`document.querySelector(".filter-pop li[role=option]").click()`);
          await evalIn(`document.querySelector(".filter-pop .fp-apply").click()`);
          await waitFor(() =>
            evalIn<boolean>(`new URLSearchParams(location.search).get("account") === ${JSON.stringify(ID)}`),
          );
          await check("filter chip", ".view-bar .chip", "Ann desk");

          // A saved address of the filter, opened after the alias changed in magpie.
          stub.accountList = named("Ann laptop");
          await goto(await evalIn<string>("location.href"));
          await check("filter chip after the alias changed", ".view-bar .chip", "Ann laptop");
          const after = await evalIn<{ account: string | null; rows: string[] }>(`({
            account: new URLSearchParams(location.search).get("account"),
            rows: [...document.querySelectorAll(".aa-table tbody .aa-name")].map((td) => td.textContent.trim()),
          })`);
          assert.deepEqual(after, { account: ID, rows: ["Ann laptop Anthropic"] }, at);
        }
      }
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      stub.accountList = null;
      ledger.drop(now - 3 * 3600_000, now + 60_000, routeIn(72000, 72100));
    }
  });

  test("on a phone a table's name column narrows at a switch in its header row, shown once the table scrolls sideways and while narrowed, its header row's copy in step, for every table and after a reload, and widens again", async () => {
    assert.ok(ledger && cdp);
    clearErrors();
    const now = Date.now();
    ledger.merge([...prefixedRows(now), ...analysisRows(48000, now)]);
    const KEY = "magpie-insights.narrowNames";
    const page = (q: string, lang = "en", theme = "light") =>
      `http://127.0.0.1:${pluginPort}/?${q}&period=7d&lang=${lang}&theme=${theme}&tk=${encodeURIComponent(theme === "light" ? LIGHT_TK : DARK_TK)}`;
    const overview = (lang = "en", theme = "light") => page("view=usage", lang, theme);
    const analysis = (lang = "en", theme = "light") => page("view=analysis&rows=model&cols=callerKey", lang, theme);
    /** The shown table whose first header reads `label`. */
    const find = (label: string) =>
      `[...document.querySelectorAll(".view-stage .tbl")].find((x) => x.offsetWidth && x.querySelector(":scope > .scroll > table > thead th")?.textContent.trim() === ${JSON.stringify(label)})`;
    type Look = {
      cut: boolean;
      shown: boolean;
      expanded: string | null;
      label: string | null;
      size: number[];
      hits: (boolean | string)[];
      knobInHead: boolean;
      knobGap: number;
      name: number;
      copy: number;
      cells: number[];
      aligned: boolean;
    };
    const look = (label: string) =>
      evalIn<Look>(`(() => {
        const tbl = ${find(label)};
        const box = tbl.querySelector(":scope > .scroll");
        const btn = tbl.querySelector(":scope > .name-fold-bar > .name-fold");
        const b = btn.getBoundingClientRect();
        const knob = btn.firstElementChild.getBoundingClientRect();
        const head = tbl.querySelector(":scope > .tbl-head").getBoundingClientRect();
        const own = [...box.querySelectorAll(":scope > table > thead th")].filter((th) => th.offsetWidth).map((th) => th.getBoundingClientRect());
        const copy = [...tbl.querySelectorAll(":scope > .tbl-head th")].filter((th) => th.offsetWidth).map((th) => th.getBoundingClientRect());
        const cx = b.left + b.width / 2;
        const cy = b.top + b.height / 2;
        return {
          cut: tbl.classList.contains("names-cut"),
          shown: getComputedStyle(btn).visibility === "visible",
          expanded: btn.getAttribute("aria-expanded"),
          label: btn.getAttribute("aria-label"),
          size: [Math.round(b.width), Math.round(b.height)],
          // a finger 20px off the knob's centre either way still lands on the switch
          hits: [[0, 0], [-20, 0], [20, 0], [0, -20], [0, 20]].map(([dx, dy]) => {
            const hit = document.elementFromPoint(cx + dx, cy + dy);
            return btn.contains(hit) || \`\${hit?.tagName}.\${hit?.className}\`;
          }),
          knobInHead: knob.top >= head.top - 0.5 && knob.bottom <= head.bottom + 0.5,
          // the knob lies within the name column, short of its right edge
          knobGap: Math.round(own[0].right - knob.right),
          name: Math.round(own[0].width),
          copy: Math.round(copy[0].width),
          cells: [...new Set([...box.querySelectorAll(":scope > table > tbody > tr:not(.sub, .empty-row) > td:first-child")].map((td) => Math.round(td.getBoundingClientRect().width)))],
          aligned: own.length === copy.length && own.every((r, i) => Math.abs(r.width - copy[i].width) < 1 && Math.abs(r.left - copy[i].left) < 1),
        };
      })()`);
    /**
     * Brings the table's top 240px below the screen's, its header row clear of the page's header, and scrolls it
     * sideways to `left`.
     */
    const place = (label: string, left: number) =>
      evalIn(`(() => {
        const tbl = ${find(label)};
        window.scrollBy(0, tbl.getBoundingClientRect().top - 240);
        tbl.querySelector(":scope > .scroll").scrollLeft = ${left};
      })()`);
    /** As `place`, then waits for the table to mark whether columns lie to its left. */
    const scrollTo = async (label: string, left: number) => {
      await place(label, left);
      await waitFor(() => evalIn<boolean>(`${find(label)}.classList.contains("more-left") === ${left > 0}`));
      await new Promise((r) => setTimeout(r, 100));
    };
    const ready = (label: string) =>
      waitFor(() => evalIn<boolean>(`Boolean(${find(label)}?.querySelector(":scope > .tbl-head"))`));
    const tapSwitch = async (label: string) => {
      const at = await evalIn<{ x: number; y: number }>(`(() => {
        const r = ${find(label)}.querySelector(":scope > .name-fold-bar > .name-fold").getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`);
      await tap(at.x, at.y);
    };
    try {
      await setViewport(390, 844, true);
      await fingers(true);
      await goto(overview());
      await evalIn(`localStorage.removeItem(${JSON.stringify(KEY)})`);
      await goto(overview());
      await ready("Model");

      // At the left edge the switch hides; scrolled sideways it shows, and stays once the scroll is over.
      await scrollTo("Model", 0);
      const rest = await look("Model");
      assert.deepEqual([rest.cut, rest.shown], [false, false], JSON.stringify(rest));
      await scrollTo("Model", 60);
      await new Promise((r) => setTimeout(r, 400));
      const wide = await look("Model");
      assert.deepEqual(
        [wide.shown, wide.expanded, wide.label, wide.knobInHead, wide.knobGap],
        [true, "true", "Narrow the name column", true, 2],
        JSON.stringify(wide),
      );
      assert.ok(
        wide.size.every((x) => x >= 44),
        `a finger's target: ${wide.size}`,
      );
      assert.deepEqual(wide.hits, [true, true, true, true, true], "nothing covers the switch's target");
      assert.ok(wide.name > 100, `the names show whole first: ${wide.name}`);

      // A tap narrows the column: the table's cells, its header row and the header row's copy alike.
      await tapSwitch("Model");
      await waitFor(async () => (await look("Model")).expanded === "false");
      const cut = await look("Model");
      assert.deepEqual(
        [cut.cut, cut.shown, cut.label, cut.knobInHead, cut.knobGap, cut.aligned],
        [true, true, "Show names in full", true, 2, true],
        JSON.stringify(cut),
      );
      assert.deepEqual([wide.name > 100, cut.name], [true, 80], `narrowed from ${wide.name} to ${cut.name}`);
      assert.deepEqual([cut.copy, cut.cells], [cut.name, [cut.name]], JSON.stringify(cut));
      assert.equal(await evalIn<string | null>(`localStorage.getItem(${JSON.stringify(KEY)})`), "1");
      // narrowed, it shows at the left edge too
      await scrollTo("Model", 0);
      assert.equal((await look("Model")).shown, true);

      // After a reload the column stays narrow, with its switch shown at the left edge.
      await goto(overview());
      await ready("Model");
      await scrollTo("Model", 0);
      const kept = await look("Model");
      assert.deepEqual(
        [kept.cut, kept.shown, kept.expanded, kept.copy],
        [true, true, "false", kept.name],
        JSON.stringify(kept),
      );
      assert.equal(kept.name, 80, "kept narrow");

      // The analysis table narrows too, its total and change held beside the narrowed names.
      await goto(analysis());
      await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-table.names-cut > .tbl-head"))`));
      const aa = await evalIn<{ name: number; pin: number; copy: number }>(`(() => {
        const tbl = document.querySelector(".aa-table");
        const th = tbl.querySelector(":scope > .scroll > table > thead th");
        return {
          name: Math.round(th.getBoundingClientRect().width),
          pin: Math.round(parseFloat(tbl.style.getPropertyValue("--aa-pin1"))),
          copy: Math.round(tbl.querySelector(":scope > .tbl-head th").getBoundingClientRect().width),
        };
      })()`);
      assert.deepEqual([aa.name, aa.pin, aa.copy], [80, 80, 80], "analysis");

      // A tap widens it again, everywhere, and at the left edge the switch hides once more.
      await goto(overview());
      await ready("Model");
      await scrollTo("Model", 0);
      await tapSwitch("Model");
      await waitFor(async () => (await look("Model")).expanded === "true");
      const back = await look("Model");
      assert.deepEqual(
        [back.cut, back.shown, back.label],
        [false, false, "Narrow the name column"],
        JSON.stringify(back),
      );
      assert.equal(back.name, wide.name);
      assert.equal(await evalIn<string | null>(`localStorage.getItem(${JSON.stringify(KEY)})`), null);

      // For the eye: Overview's model table and the analysis, whole and narrowed, light and dark, in both languages.
      for (const lang of ["en", "zh"]) {
        const model = say(lang, "Model");
        for (const theme of ["light", "dark"]) {
          for (const narrow of [false, true]) {
            const state = narrow ? "narrow" : "whole";
            await evalIn(
              narrow
                ? `localStorage.setItem(${JSON.stringify(KEY)}, "1")`
                : `localStorage.removeItem(${JSON.stringify(KEY)})`,
            );
            await goto(overview(lang, theme));
            await ready(model);
            // a narrowed table may fit its box, with nothing to scroll
            await place(model, 80);
            await new Promise((r) => setTimeout(r, 150));
            assert.equal((await look(model)).aligned, true, `${lang} ${theme} ${state}`);
            await shot(`name-fold-overview-390-${theme}-${lang}-${state}`);
            await goto(analysis(lang, theme));
            await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".aa-table > .tbl-head"))`));
            await evalIn(`(() => {
              const tbl = document.querySelector(".aa-table");
              window.scrollBy(0, tbl.getBoundingClientRect().top - 240);
              tbl.querySelector(":scope > .scroll").scrollLeft = 80;
            })()`);
            await waitFor(() => evalIn<boolean>(`document.querySelector(".aa-table").classList.contains("more-left")`));
            await new Promise((r) => setTimeout(r, 100));
            await shot(`name-fold-analysis-390-${theme}-${lang}-${state}`);
          }
        }
      }
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      await evalIn(`localStorage.removeItem(${JSON.stringify(KEY)})`);
      await fingers(false);
      ledger.drop(now - 24 * 3600_000, now, routeIn(48000, 48288));
      dropPrefixed(now);
    }
  });

  test('Analysis keeps a "(none)" row closed until it is picked, then opens that row, and a cell of a "(none)" column, with their figures', async () => {
    assert.ok(ledger);
    clearErrors();
    await setViewport(1316, 900, false);
    const now = Date.now();
    ledger.merge(
      Array.from({ length: 12 }, (_, i) => ({
        ...makeMockRows()[0],
        t: new Date(now - (5 + i) * 60_000).toISOString(),
        route_id: 76000 + i,
        model: i < 4 ? "" : "e2e-none-m",
        callerKeyId: "k-none",
        callerKeyName: "e2e-none-key",
        cost: 1,
      })),
    );
    const page = (q: string) =>
      `http://127.0.0.1:${pluginPort}/?view=analysis&${q}&period=24h&lang=en&theme=light&tk=${encodeURIComponent(LIGHT_TK)}`;
    const loaded = `Boolean(document.querySelector(".aa-detail:not([aria-busy=true])"))`;
    const opened = () => evalIn<number>(`document.querySelectorAll(".aa-detail").length`);
    try {
      // A (none) row is no open row: it shows no details until it is picked.
      await goto(page("rows=model&cols=callerKey"));
      const noneRow = `[...document.querySelectorAll(".aa-table > .scroll tbody tr:not(.aa-fold, .sub)")].find((tr) => tr.querySelector(".aa-name")?.textContent.trim().startsWith("(none)"))`;
      await waitFor(() => evalIn<boolean>(`Boolean(${noneRow})`));
      assert.equal(await opened(), 0, "nothing is open before a pick");
      await evalIn(`${noneRow}.querySelector(".aa-name").click()`);
      await waitFor(() => evalIn<boolean>(loaded));
      assert.equal(await evalIn<string>(`new URLSearchParams(location.search).get("cell")`), "\u001e");
      await evalIn(`document.querySelector(".aa-detail .aa-close").click()`);
      await waitFor(async () => (await opened()) === 0);

      // A cell of a (none) column opens and loads.
      await goto(page("rows=callerKey&cols=model"));
      const noneCell = `[...document.querySelectorAll("td.aa-cell")].find((td) => td.getAttribute("aria-label")?.startsWith("e2e-none-key · (none)"))`;
      await waitFor(() => evalIn<boolean>(`Boolean(${noneCell})`));
      assert.equal(await opened(), 0, "nothing is open before a pick");
      await evalIn(`${noneCell}.click()`);
      await waitFor(() => evalIn<boolean>(loaded));
      assert.equal(await evalIn<boolean>(`${noneCell}.classList.contains("picked-cell")`), true);
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      ledger.drop(now - 3600_000, now + 60_000, routeIn(76000, 76100));
    }
  });
});
