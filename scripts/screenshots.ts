// Makes the README pictures in docs/screenshots from made-up data: a month of a busy team's gateway traffic, its
// accounts and keys, one session's conversation and an AI assistant conversation. It starts the plugin's service on
// that data as the browser suite does (tests/e2e/harness.ts), drives a headless Chrome over CDP, and frames the
// captures in pages of its own, rendered in the same Chrome. Run it after `pnpm run build`:
//   pnpm run screenshots
// CHROME_PATH names the Chrome or Chromium to use when it is not in a usual place. No real data is read.
import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { ConfigStore } from "../src/server/config.ts";
import { FingerprintChecks } from "../src/server/fingerprint/checks.ts";
import type { Detector } from "../src/server/fingerprint/detector.ts";
import { withLang } from "../src/server/lang.ts";
import { Ledger } from "../src/server/ledger.ts";
import type { Magpie, RawRequestRow } from "../src/server/magpie.ts";
import { createServer } from "../src/server/server.ts";
import {
  drawChart,
  executeReadTool,
  planWriteAction,
  summarizeToolResult,
  TOOL_LABELS,
} from "../src/server/tools/index.ts";
import { describeToolCall } from "../src/server/tools/plain.ts";
import { type Check, HABIT_BINS } from "../src/shared/fingerprint.ts";
import { localeTag, t } from "../src/shared/i18n.ts";
import { DARK_TK, makeStubMagpie } from "../tests/e2e/fixtures.ts";
import { type FixtureSession, writeFakeMagpie } from "../tests/session-fixture.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const OUT = path.join(ROOT, "docs", "screenshots");
const HOUR = 3600_000;
const DAY = 24 * HOUR;
/** Days of requests: two months, so a month compares with the one before it. */
const DAYS = 60;
const WIDTH = 1316;
const SCALE = 2;
const QUALITY = 85;
const LANGS = ["en", "zh"] as const;
type Lang = (typeof LANGS)[number];

/** An Etc/GMT zone in which it is now mid-afternoon, so today already shows a working day; Chrome inherits it. */
function afternoonZone(): string {
  const east = ((15 - new Date().getUTCHours() + 36) % 24) - 12;
  return east === 0 ? "Etc/GMT" : `Etc/GMT${east > 0 ? "-" : "+"}${Math.abs(east)}`;
}
process.env.TZ = afternoonZone();

/** A seeded generator, so each run draws the same month. */
function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = random(20261205);
/** Picks from `[weight, value]` pairs. */
const weighted = <T>(list: readonly (readonly [number, T])[]): T => {
  let x = rnd() * list.reduce((s, [w]) => s + w, 0);
  for (const [w, v] of list) if ((x -= w) < 0) return v;
  return list[list.length - 1][1];
};
const hex = (n: number): string => Array.from({ length: n }, () => Math.floor(rnd() * 16).toString(16)).join("");
const uuid = (): string => `${hex(8)}-${hex(4)}-4${hex(3)}-a${hex(3)}-${hex(12)}`;

/* ------------------------------ Accounts, keys and agents ------------------------------ */

interface Account {
  provider: string;
  name: string;
  user: string;
  alias?: string;
  plan?: string;
  balance?: string;
  access: string;
  models: string[];
}

const ALICE: Account = {
  provider: "claude",
  name: "Claude",
  user: "alice@example.com",
  alias: "team-max",
  plan: "max",
  access: "oauth",
  models: ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5"],
};
const BOB: Account = {
  provider: "claude",
  name: "Claude",
  user: "bob@example.com",
  alias: "backup",
  plan: "max",
  access: "oauth",
  models: ["claude-sonnet-5-5", "claude-opus-5-5"],
};
const CAROL: Account = {
  provider: "codex",
  name: "ChatGPT",
  user: "carol@example.com",
  plan: "pro",
  access: "oauth",
  models: ["gpt-6.2-sol", "gpt-6.2-mini"],
};
const DAN: Account = {
  provider: "gemini",
  name: "Gemini",
  user: "dan@example.com",
  plan: "ultra",
  access: "oauth",
  models: ["gemini-4-neon", "gemini-4-flash"],
};
const OPS: Account = {
  provider: "deepseek",
  name: "DeepSeek",
  user: "ops@example.com",
  balance: "$84.20",
  access: "api",
  models: ["deepseek-v4"],
};
const ACCOUNTS = [ALICE, BOB, CAROL, DAN, OPS];

const AGENTS = {
  claude: "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
  gemini: "Gemini CLI",
} as const;
type AgentId = keyof typeof AGENTS;

/** What a key's requests come from: an agent on an account, asking for one of the models it lists. */
interface Setup {
  agent: AgentId;
  account: Account;
  models: readonly (readonly [number, string])[];
}

interface Key {
  id: string;
  name: string;
  /** Share of the day's requests. */
  weight: number;
  setups: readonly (readonly [number, Setup])[];
  maxConcurrency?: number;
  /** The key's limit: its period and cost limit, or a token limit. */
  limit?: { period: "day" | "week" | "month"; costLimit?: number; tokenLimit?: number };
}

const SONNET_FIRST = [
  [70, "claude-sonnet-5-5"],
  [24, "claude-opus-5-5"],
  [6, "claude-haiku-5-5"],
] as const;

const KEYS: Key[] = [
  {
    id: "k-web",
    name: "web-app",
    weight: 34,
    maxConcurrency: 6,
    limit: { period: "day", costLimit: 400 },
    setups: [
      [86, { agent: "claude", account: ALICE, models: SONNET_FIRST }],
      [14, { agent: "cursor", account: BOB, models: SONNET_FIRST }],
    ],
  },
  {
    id: "k-ci",
    name: "ci-bot",
    weight: 18,
    maxConcurrency: 2,
    limit: { period: "month", tokenLimit: 3_000_000_000 },
    setups: [
      [
        100,
        {
          agent: "claude",
          account: ALICE,
          models: [
            [75, "claude-sonnet-5-5"],
            [25, "claude-haiku-5-5"],
          ],
        },
      ],
    ],
  },
  {
    id: "k-data",
    name: "data-team",
    weight: 22,
    limit: { period: "month", costLimit: 6000 },
    setups: [
      [
        60,
        {
          agent: "codex",
          account: CAROL,
          models: [
            [80, "gpt-6.2-sol"],
            [20, "gpt-6.2-mini"],
          ],
        },
      ],
      [
        40,
        {
          agent: "gemini",
          account: DAN,
          models: [
            [70, "gemini-4-neon"],
            [30, "gemini-4-flash"],
          ],
        },
      ],
    ],
  },
  {
    id: "k-mobile",
    name: "mobile",
    weight: 14,
    setups: [
      [55, { agent: "cursor", account: BOB, models: SONNET_FIRST }],
      [45, { agent: "codex", account: CAROL, models: [[100, "gpt-6.2-sol"]] }],
    ],
  },
  {
    id: "k-eval",
    name: "eval-suite",
    weight: 8,
    limit: { period: "week", costLimit: 900 },
    setups: [
      [60, { agent: "claude", account: BOB, models: [[100, "claude-opus-5-5"]] }],
      [40, { agent: "codex", account: OPS, models: [[100, "deepseek-v4"]] }],
    ],
  },
  {
    id: "k-docs",
    name: "docs-site",
    weight: 4,
    setups: [[100, { agent: "cursor", account: DAN, models: [[100, "gemini-4-flash"]] }]],
  },
];

/** Price per million tokens: input, output, cache read, cache write. */
const PRICES: Record<string, [number, number, number, number]> = {
  "claude-opus-5-5": [5, 25, 0.5, 6.25],
  "claude-sonnet-5-5": [3, 15, 0.3, 3.75],
  "claude-haiku-5-5": [1, 5, 0.1, 1.25],
  "gpt-6.2-sol": [1.75, 14, 0.175, 0],
  "gpt-6.2-mini": [0.25, 2, 0.025, 0],
  "gemini-4-neon": [2, 12, 0.2, 0],
  "gemini-4-flash": [0.3, 2.5, 0.03, 0],
  "deepseek-v4": [0.3, 1.2, 0.03, 0],
};

const ENDPOINTS: Record<string, string> = {
  claude: "/v1/messages",
  codex: "/v1/responses",
  gemini: "/v1beta/models",
  deepseek: "/v1/chat/completions",
};

/* ------------------------------ The month of requests ------------------------------ */

/** A request row as magpie's usage API sends it (RawRequestRow in src/server/magpie.ts). */
type Row = Record<string, unknown> & { t: string; route_id: number };

/** Requests per hour of a working day, in local hours; ci-bot's nightly run adds its own. */
const HOURLY = [2, 1, 1, 1, 1, 2, 4, 9, 22, 46, 64, 70, 52, 58, 68, 72, 66, 54, 34, 22, 16, 11, 7, 4];
const FAILURES = {
  limit: [429, "rate_limit_error: 5-hour usage limit reached for this account"],
  overload: [529, "overloaded_error: the provider is overloaded, try again shortly"],
  dropped: [502, "upstream connection reset before the response finished"],
  refused: [400, "content_filter: the provider refused this request"],
} as const;

const NOW = Date.now();
const midnight = (back: number): number => {
  const d = new Date(NOW - back * DAY);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};
/** The session the Requests picture opens: today's work on the web app, read through the fake CLI. */
const FEATURED = { id: uuid(), title: "Add retries with backoff to the billing webhook", cwd: "/work/acme-web" };

/** What the other sessions of the last days were about, and where. */
const TOPICS: readonly (readonly [string, string])[] = [
  ["Fix the flaky checkout test", "/work/acme-web"],
  ["Move the search index to its own worker", "/work/search-api"],
  ["Why does the nightly export time out", "/work/data-jobs"],
  ["Add dark mode to the settings page", "/work/acme-web"],
  ["Review the login rate limiter", "/work/gateway"],
  ["Upgrade the payments SDK", "/work/acme-web"],
  ["Write the release notes for 4.2", "/work/docs"],
  ["Trace the memory growth in the importer", "/work/data-jobs"],
  ["Split the orders table by month", "/work/data-jobs"],
  ["Make the invoice PDF print on one page", "/work/acme-web"],
  ["Rename the staging clusters", "/work/infra"],
  ["Cache avatars at the edge", "/work/gateway"],
];

/** Those sessions as magpie's CLI lists them. */
function otherSessions(rows: readonly Row[]): Record<string, FixtureSession> {
  const last = new Map<string, Row>();
  for (const r of rows)
    if (r.session && r.session !== FEATURED.id && Date.parse(r.t) > NOW - 3 * DAY) last.set(r.session, r);
  return Object.fromEntries(
    [...last.values()].map((r, k) => {
      const [title, cwd] = TOPICS[k % TOPICS.length];
      const parts = [{ role: "user", kind: "text", text: title }];
      return [`${r.agent}:${r.session}`, { title, cwd, parts, last: Date.parse(r.t) }];
    }),
  );
}

function makeRows(): Row[] {
  const rows: Row[] = [];
  const open = new Map<string, { id: string; last: number }>();
  let route = 1;
  const push = (t: number, key: Key, s: Setup, model: string, fail = "", session = ""): void => {
    const lane = `${key.id}/${s.agent}/${s.account.user}`;
    let sess = open.get(lane);
    if (!session && (!sess || t - sess.last > 40 * 60_000 || rnd() < 0.02)) {
      sess = { id: uuid(), last: t };
      open.set(lane, sess);
    }
    if (sess && !session) sess.last = t;
    const [pi, po, pr, pw] = PRICES[model];
    const failed = fail ? FAILURES[fail as keyof typeof FAILURES] : null;
    const input = failed ? Math.round(2000 + rnd() * 6000) : Math.round(10 ** (3.2 + rnd() * 1.1));
    const out = failed ? 0 : Math.round(10 ** (2.4 + rnd() * 1.2));
    const cached = s.account.provider !== "deepseek" || rnd() < 0.5;
    const cr = failed || !cached ? 0 : Math.round(10 ** (4.3 + rnd() * 0.9));
    const cw = failed || pw === 0 || rnd() < 0.6 ? 0 : Math.round(10 ** (2.8 + rnd() * 0.9));
    const reasoning = failed || !/opus|sol|neon/.test(model) ? 0 : Math.round(out * (0.2 + rnd() * 0.5));
    const cost = failed ? 0 : (input * pi + (out + reasoning) * po + cr * pr + cw * pw) / 1e6;
    const ms = failed ? Math.round(200 + rnd() * 900) : Math.round(10 ** (3.3 + rnd() * 0.9) + out * 8);
    rows.push({
      t: new Date(t).toISOString(),
      route_id: route++,
      agent: s.agent,
      agentName: AGENTS[s.agent],
      provider: s.account.provider,
      providerName: s.account.name,
      providerAccount: s.account.user,
      access: s.account.access,
      callerKeyId: key.id,
      callerKeyName: key.name,
      model,
      req: model,
      ep: ENDPOINTS[s.account.provider],
      session: session || sess?.id || "",
      stop: failed
        ? "error"
        : weighted([
            [55, "tool_use"],
            [45, "end_turn"],
          ] as const),
      in: input,
      out,
      cache_read: cr,
      cache_write: cw,
      reasoning,
      cost: Math.round(cost * 1e6) / 1e6,
      priced: true,
      status: failed ? failed[0] : 200,
      ...(failed ? { err: failed[1] } : {}),
      ms,
      ttft_ms: failed ? 0 : Math.round(300 + rnd() * 1400 + (/opus/.test(model) ? 600 : 0)),
    });
  };
  const draw = (t: number, key: Key, back: number): void => {
    const s = weighted(key.setups);
    const model = weighted(s.models);
    const hour = new Date(t).getHours();
    // Yesterday afternoon the shared Claude account ran into its 5-hour limit; nine days ago ChatGPT was overloaded
    // for an hour.
    const limited = back === 1 && s.account === ALICE && hour >= 13 && hour < 17;
    const overloaded = back === 9 && s.account === CAROL && hour === 10;
    let fail = "";
    const r = rnd();
    if (limited && r < 0.38) fail = "limit";
    else if (overloaded && r < 0.3) fail = "overload";
    // Every day has a few dropped connections, overloads and refusals, and a subscription now and then reaches its
    // limit at the busy hours.
    else if (r < 0.0022) fail = "dropped";
    else if (r < 0.0032) fail = "overload";
    else if (r < 0.0036) fail = "refused";
    else if (s.account.plan && hour >= 10 && hour < 17 && r < 0.005) fail = "limit";
    push(t, key, s, model, fail);
  };
  for (let back = DAYS - 1; back >= 0; back--) {
    const start = midnight(back);
    // Today and yesterday are working days whenever this runs, so the story of yesterday's failures holds.
    const weekday = new Date(start).getDay();
    const weekend = back >= 2 && (weekday === 0 || weekday === 6);
    const growth = 0.55 + 0.65 * ((DAYS - 1 - back) / (DAYS - 1));
    const scale = (weekend ? 0.28 : 1) * growth * (0.88 + rnd() * 0.24) * 2.1;
    for (let h = 0; h < 24; h++) {
      const n = Math.round(HOURLY[h] * scale * (0.85 + rnd() * 0.3));
      for (let j = 0; j < n; j++) {
        const t = start + h * HOUR + Math.floor(rnd() * HOUR);
        if (t < NOW - 60_000) draw(t, weighted(KEYS.map((k) => [k.weight, k] as const)), back);
      }
      // ci-bot's nightly run, and an evaluation batch on two days.
      const nightly = h >= 2 && h < 4 ? 9 : 0;
      const batch = (back === 17 || back === 6) && h >= 15 && h < 18 ? 90 : 0;
      for (let j = 0; j < nightly + batch; j++) {
        const t = start + h * HOUR + Math.floor(rnd() * HOUR);
        if (t < NOW - 60_000) draw(t, nightly ? KEYS[1] : KEYS[4], back);
      }
    }
  }
  // The featured session: two and a half hours of work on the web app, ending twenty minutes ago, with Opus for a
  // third of its turns, which makes it today's costliest session and the first row of the ranking.
  for (let j = 0; j < 50; j++) {
    const t = NOW - 150 * 60_000 + j * 2.6 * 60_000 + Math.floor(rnd() * 60_000);
    push(t, KEYS[0], KEYS[0].setups[0][1], j % 3 === 2 ? "claude-opus-5-5" : "claude-sonnet-5-5", "", FEATURED.id);
  }
  return rows.sort((a, b) => Date.parse(a.t) - Date.parse(b.t));
}

/* ------------------------------ What the stub magpie reports ------------------------------ */

const iso = (t: number): string => new Date(t).toISOString();
/** A time of day as the AI store writes it on a message, in the language of the thread being made. */
const clockAt = (t: number): string => new Date(t).toLocaleTimeString(localeTag(), { hour12: false });
const pad = (n: number): string => String(n).padStart(2, "0");
const localDay = (t: number): string => {
  const d = new Date(t);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
/** A round limit that `used` fills to about `share` of. */
const limitFor = (used: number, share: number): number => {
  const raw = used / share;
  const step = 10 ** Math.floor(Math.log10(raw)) / 2;
  return Math.ceil(raw / step) * step;
};

/** magpie's accounts, their quotas and the gateway keys with their limits, in the shapes its endpoints send. */
function makeAccountsFixture(rows: Row[]) {
  const window = (name: string, used: number, resetIn: number, length: number) => ({
    name,
    used,
    resetsAt: iso(NOW + resetIn),
    holds: { since: iso(NOW + resetIn - length) },
  });
  const quotaWindows: Record<string, unknown[]> = {
    [ALICE.user]: [window("5 hours", 64, 2.2 * HOUR, 5 * HOUR), window("7 days", 58, 3.4 * DAY, 7 * DAY)],
    [BOB.user]: [window("5 hours", 14, 4.1 * HOUR, 5 * HOUR), window("7 days", 31, 5.2 * DAY, 7 * DAY)],
    [CAROL.user]: [window("5 hours", 38, 1.6 * HOUR, 5 * HOUR), window("7 days", 46, 2.5 * DAY, 7 * DAY)],
    [DAN.user]: [window("5 hours", 7, 3.3 * HOUR, 5 * HOUR), window("7 days", 19, 6.1 * DAY, 7 * DAY)],
  };
  const quotas = ACCOUNTS.map((a) => ({
    provider: a.provider,
    kind: a.balance ? "balance" : "subscription",
    user: a.user,
    name: a.name,
    alias: a.alias,
    plan: a.plan,
    balance: a.balance,
    readAt: iso(NOW - 3 * 60_000),
    until: a.provider === "claude" ? iso(NOW + 19 * DAY) : undefined,
    renew: a.provider === "claude" ? "auto" : undefined,
    windows: quotaWindows[a.user] || [],
  }));
  const accounts = ACCOUNTS.map((a) => ({
    provider: a.provider,
    kind: "account",
    user: a.user,
    label: a.alias || a.user,
    on: true,
  }));
  const monthStart = new Date(NOW);
  monthStart.setDate(1);
  monthStart.setHours(0, 0, 0, 0);
  const periods = {
    day: [midnight(0), midnight(-1)],
    week: [midnight(4), midnight(-3)],
    month: [monthStart.getTime(), new Date(monthStart).setMonth(monthStart.getMonth() + 1)],
  };
  const keys = KEYS.map((k, i) => {
    const mine = rows.filter((r) => r.callerKeyId === k.id);
    const since = (from: number) => mine.filter((r) => Date.parse(r.t) >= from);
    const cost = (list: Row[]) => Math.round(list.reduce((s, r) => s + Number(r.cost), 0) * 100) / 100;
    const tokens = (list: Row[]) => list.reduce((s, r) => s + Number(r.in) + Number(r.out) + Number(r.cache_read), 0);
    const usedAll = [];
    if (k.limit) {
      const [start, reset] = periods[k.limit.period];
      const inPeriod = since(start);
      const share = { "k-web": 0.57, "k-ci": 0.56, "k-data": 0.38, "k-eval": 0.6 }[k.id] || 0.5;
      usedAll.push({
        period: k.limit.period,
        start: iso(start),
        reset: iso(reset),
        cost: cost(inPeriod),
        costLimit: k.limit.costLimit ? limitFor(cost(inPeriod), share) : null,
        tokens: tokens(inPeriod),
        ...(k.limit.tokenLimit ? { tokenLimit: limitFor(tokens(inPeriod), share) } : {}),
      });
    }
    const accountsOf = [...new Set(k.setups.map(([, s]) => `${s.account.provider}/${s.account.user}`))];
    return {
      id: k.id,
      name: k.name,
      masked: `mk-****${4100 + i * 37}`,
      maxConcurrency: k.maxConcurrency ?? null,
      accounts: accountsOf,
      models: [...new Set(k.setups.flatMap(([, s]) => s.models.map(([, m]) => m)))],
      spend: {
        today: { cost: cost(since(midnight(0))) },
        month: { cost: cost(since(periods.month[0])) },
        total: { cost: cost(mine) },
      },
      usedAll,
    };
  });
  return { quotas, history: [], accounts, keys, rows, lifted: {} };
}

/** magpie's usage API over the rows: a day range or a rolling window, newest first, by pages. */
function pageOf(rows: Row[]) {
  const newest = [...rows].reverse();
  const days = new Map<string, Row[]>();
  const first = localDay(Date.parse(rows[0].t));
  return async (period: string, offset: number, limit = 500) => {
    let list = newest;
    const range = /^(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})$/.exec(period);
    const last = /^last:(\d+)s$/.exec(period);
    if (range) {
      list =
        days.get(period) ??
        newest.filter((r) => {
          const d = localDay(Date.parse(r.t));
          return d >= range[1] && d <= range[2];
        });
      days.set(period, list);
    } else if (last) {
      list = newest.filter((r) => Date.parse(r.t) >= Date.now() - Number(last[1]) * 1000);
    }
    const page = { rows: list.slice(offset, offset + limit) };
    return period === "all" ? { ...page, series: [{ time: `${first}T00:00:00Z` }] } : page;
  };
}

/* ------------------------------ The session and the AI conversation ------------------------------ */

/** The featured session as magpie's CLI reads its transcript (tests/session-fixture.ts). */
function featuredParts() {
  const model = "claude-sonnet-5-5";
  const tool = (name: string, input: Record<string, unknown>, result: string) => [
    { role: "assistant", kind: "tool_use", name, text: JSON.stringify(input), model },
    { role: "tool", kind: "tool_result", text: result },
  ];
  return [
    {
      role: "user",
      kind: "text",
      text: "The billing webhook sometimes drops events when the payment provider times out. Add retries with exponential backoff, and make sure a retried event is not applied twice.",
    },
    { role: "assistant", kind: "thinking", text: "Find the webhook handler and how events are stored first.", model },
    ...tool(
      "Grep",
      { pattern: "handleBillingEvent", path: "src" },
      "src/billing/webhook.ts:42\nsrc/billing/events.ts:17",
    ),
    ...tool(
      "Read",
      { file_path: "/work/acme-web/src/billing/webhook.ts" },
      "export async function handleBillingEvent(evt) {\n  await applyEvent(evt);\n}",
    ),
    {
      role: "assistant",
      kind: "text",
      text: "The handler applies each event once and gives up on the first timeout. I'll change three things:\n\n1. **Retry with backoff**: up to 5 tries, waiting 0.5 s, 1 s, 2 s, 4 s and 8 s, with jitter.\n2. **Idempotency**: record each event's `id` in `processed_events` and skip ids already there.\n3. **Dead letters**: an event that still fails goes to `billing_dead_letters` for a person to look at.",
      model,
    },
    ...tool("Edit", { file_path: "/work/acme-web/src/billing/webhook.ts" }, "The file was updated."),
    ...tool(
      "Bash",
      { command: "pnpm test billing", description: "Run the billing tests" },
      "✓ billing/webhook.test.ts (12 tests)\n✓ billing/events.test.ts (7 tests)\n\nTests 19 passed",
    ),
    { role: "user", kind: "text", text: "Nice. Does the backoff respect the provider's Retry-After header?" },
    { role: "assistant", kind: "thinking", text: "Check whether the client exposes response headers.", model },
    {
      role: "assistant",
      kind: "text",
      text: "It does now: when the response carries `Retry-After`, the next try waits that long instead of the computed delay, capped at 30 s so one slow event can't hold the queue. I added a test for both the seconds and the HTTP-date forms.",
      model,
    },
    ...tool(
      "Bash",
      { command: "pnpm test billing", description: "Run the billing tests" },
      "✓ billing/webhook.test.ts (14 tests)\n✓ billing/events.test.ts (7 tests)\n\nTests 21 passed",
    ),
  ];
}

const AI_MODEL = "claude-sonnet-5-5";
/** Thread ids are eight hex digits, as the store makes them. */
const DEMO_THREAD = "d0d0d0d0";
const QUESTION = "Why did failures jump yesterday, and which key should I move off the busy account?";
const fmtInt = (n: number): string => n.toLocaleString("en-US");

/** The answer's figures, read from the rows so they agree with every view. */
function answerText(rows: Row[]): string {
  const y0 = midnight(1);
  const y1 = midnight(0);
  const yesterday = rows.filter((r) => Date.parse(r.t) >= y0 && Date.parse(r.t) < y1);
  const failed = yesterday.filter((r) => Number(r.status) >= 400);
  const limited = failed.filter((r) => r.status === 429 && r.providerAccount === ALICE.user);
  const week = rows.filter((r) => Date.parse(r.t) >= midnight(6) && r.providerAccount === ALICE.user);
  const byKey = (id: string) => week.filter((r) => r.callerKeyId === id).length;
  const web = byKey("k-web");
  const ci = byKey("k-ci");
  const share = (n: number) => `${Math.round((n / (web + ci)) * 100)}%`;
  return [
    `Failures rose yesterday because **team-max** (alice@example.com) reached its 5-hour limit between 13:00 and 17:00: ${fmtInt(limited.length)} of yesterday's ${fmtInt(failed.length)} failures were rate limits on that account. Overloads and dropped connections stayed at their usual level.`,
    "",
    "Two keys share team-max:",
    "",
    "| Key | Requests, last 7 days | Share |",
    "| --- | ---: | ---: |",
    `| web-app | ${fmtInt(web)} | ${share(web)} |`,
    `| ci-bot | ${fmtInt(ci)} | ${share(ci)} |`,
    "",
    "Move **ci-bot**: its builds and nightly runs don't need the web team's account, and **backup** has used only 14% of its 5-hour window. I've planned the change below; nothing runs until you confirm it.",
  ].join("\n");
}

/** The dashboard the assistant drew: its panels read the ledger each time the reply is shown. */
const DASHBOARD = {
  title: "Yesterday's failures",
  subtitle: "Failed requests by hour and account, and the keys on team-max",
  panels: [
    {
      kind: "stat",
      title: "Yesterday",
      query: { metrics: ["calls", "errors", "failureRate"], period: "yesterday" },
      w: 12,
    },
    {
      kind: "stack",
      title: "Failures by hour",
      query: { row: "hour", col: "account", metric: "errors", period: "yesterday" },
      w: 8,
    },
    {
      kind: "bar",
      title: "Requests on team-max by key",
      query: { row: "callerKey", metric: "calls", period: "7d", account: `claude/${ALICE.user}` },
      w: 4,
    },
  ],
};

const OTHER_THREADS = [
  ["Weekly spend by team", "Spend by gateway key over the last 7 days", 26],
  ["Cache hit rate on data-team", "How well does data-team's traffic hit the cache?", 51],
  ["Daily limit for eval-suite", "Should eval-suite get a daily limit?", 140],
  ["Which models does mobile use?", "Which models did the mobile key call this month?", 1460],
  ["Slow first tokens on Gemini", "Why is time to first token higher on Gemini this week?", 2900],
] as const;

interface Ctx {
  magpie: Magpie;
  ledger: Ledger;
}

/** The AI threads file: the demo question answered with real tool steps on the ledger, and a few older chats. */
async function threadsFile(lang: Lang, ctx: Ctx, rows: Row[]): Promise<string> {
  return withLang(lang, async () => {
    const items: unknown[] = [{ role: "user", text: QUESTION, at: clockAt(NOW - 4 * 60_000) }];
    const steps: [string, Record<string, unknown>][] = [
      ["query_usage", { period: "yesterday" }],
      ["pivot_usage", { period: "yesterday", row: "account", metric: "errors" }],
      ["pivot_usage", { period: "7d", row: "callerKey", metric: "calls", account: `claude/${ALICE.user}` }],
    ];
    for (const [name, args] of steps) {
      const result = await executeReadTool(name, args, { ...ctx, bin: "" });
      const label = TOOL_LABELS[name] ? t(TOOL_LABELS[name]) : name;
      items.push({
        role: "tool",
        name,
        label,
        plain: describeToolCall(name, args, label),
        args,
        ms: 140 + Math.round(rnd() * 500),
        summary: summarizeToolResult(name, result),
        detail: JSON.stringify(result, null, 2).slice(0, 2400),
      });
    }
    items.push((await drawChart("render_dashboard", DASHBOARD, { ...ctx, bin: "" })).item);
    items.push({
      role: "assistant",
      text: answerText(rows),
      model: AI_MODEL,
      ms: 21_400,
      at: clockAt(NOW - 3 * 60_000),
      usage: { prompt_tokens: 23_800, completion_tokens: 610 },
    });
    // Planning reads the key from magpie's management API, which the stub answers from the fixture.
    const stub = ctx.magpie as unknown as Record<string, unknown> & { fixture: { keys: unknown[] } };
    stub.hasAdmin = true;
    stub.adminRead = async (p: string) => {
      if (p === "gateway-keys") return { keys: structuredClone(stub.fixture.keys) };
      throw new Error(`The demo has no admin/${p}`);
    };
    const plan = await planWriteAction(
      "set_key_accounts",
      {
        keyId: "ci-bot",
        accounts: [`claude/${BOB.user}`],
        reason: "Move ci-bot off team-max, which hit its 5-hour limit yesterday",
      },
      { magpie: ctx.magpie, cli: false, ledger: ctx.ledger, model: AI_MODEL },
    );
    const { steps: _steps, args: _args, basis: _basis, ...card } = plan;
    items.push({ role: "action", ...card, status: "pending" });
    const demo = {
      id: DEMO_THREAD,
      title: "Why did failures jump yesterday?",
      model: AI_MODEL,
      createdAt: NOW - 4 * 60_000,
      updatedAt: NOW - 3 * 60_000,
      running: false,
      error: "",
      messages: [],
      items,
      actions: [{ ...plan, toolCallId: "call-demo-1" }],
    };
    const others = OTHER_THREADS.map(([title, ask, minutes], i) => ({
      id: `d0d0d0e${i}`,
      title,
      model: AI_MODEL,
      createdAt: NOW - minutes * 60_000 - 60_000,
      updatedAt: NOW - minutes * 60_000,
      running: false,
      error: "",
      messages: [],
      items: [
        { role: "user", text: ask },
        { role: "assistant", text: "Here is what the ledger shows.", model: AI_MODEL },
      ],
      actions: [],
    }));
    return JSON.stringify({ version: 1, threads: [...others.reverse(), demo] });
  });
}

/* ------------------------------ Model checks ------------------------------ */

/** As the page spells them. */
const CHECKED = "claude-opus-5.5";
const INSTEAD = "claude-haiku-5.5";

/** The numbers a model likes to name, as shares by bin: a floor with peaks at `at`. */
const habitsLike = (at: readonly number[]): number[] =>
  Array.from({ length: HABIT_BINS }, (_, i) => 0.25 + at.reduce((n, x) => n + Math.exp(-((i - x) ** 2) / 5), 0));
const HABITS: Record<string, number[]> = {
  [CHECKED]: habitsLike([5, 14, 27, 40, 52, 64]),
  [INSTEAD]: habitsLike([9, 21, 33, 46, 59]),
};

const DETECTOR: Detector = {
  id: "dubias",
  name: "Dubias",
  url: "",
  needsReference: false,
  requests: 3,
  clients: true,
  library: async () => ({ builtAt: "2026-12-20T00:00:00Z", models: [] }),
  download: async () => {},
  knownAs: async (model) => model,
  habitsOf: async () => HABITS,
  questions: () => [],
  read: async () => ({ verdict: "unusable", candidates: [], distance: null, fit: null, used: 0 }),
  verdict: async () => "unusable",
};

/** Two relays that also sell the model checked, beside an account that has it. */
const SELLERS = [
  { id: ALICE.provider, name: ALICE.name, own: ALICE.user, shown: ALICE.alias ?? ALICE.user, fit: 0.98 },
  { id: "relay-east", name: "Relay", own: "relay-east", shown: "relay-east", fit: 0.96 },
  { id: "relay-west", name: "Relay", own: "relay-west", shown: "relay-west", fit: 0.02 },
];

function madeCheck({ id, name, own, shown, fit }: (typeof SELLERS)[number], i: number): Check {
  const fits = fit > 0.5;
  const like = fits ? CHECKED : INSTEAD;
  const reading = {
    verdict: fits ? ("match" as const) : ("differs" as const),
    candidates: [
      { model: like, name: like, confidence: fits ? fit : 0.95 },
      { model: "claude-sonnet-5.5", name: "claude-sonnet-5.5", confidence: fits ? 1 - fit : 0.03 },
    ],
    distance: null,
    fit,
    used: 3,
  };
  const round = { state: "done" as const, ended: 3, requests: 3, tokens: 2400, reading };
  return {
    id: `c${i}`,
    run: "demo",
    at: new Date(NOW - 4 * 60_000).toISOString(),
    detector: DETECTOR.id,
    model: CHECKED,
    asked: `${id}/${CHECKED}`,
    account: `${id}/${own}`,
    owner: { id: `${id}/${own}`, name: shown, provider: name },
    effort: "",
    via: "api",
    plan: 0,
    state: "done",
    rounds: Array(fits ? 1 : 3).fill(round),
    reading,
    habits: HABITS[like].map((n) => Math.round(n * (30 + rnd() * 14))),
  };
}

/** The checks of `CHECKED` at each seller, all of which fit but the last one's. */
function makeChecks(tmp: string, magpie: Magpie): FingerprintChecks {
  const file = path.join(tmp, "model-checks.json");
  fs.writeFileSync(file, JSON.stringify({ checks: SELLERS.map(madeCheck), references: [], clients: {} }));
  const offered = [
    ...SELLERS.map((x) => ({ ...x, models: [CHECKED, "claude-sonnet-5-5"] })),
    ...[CAROL, DAN].map((a) => ({ id: a.provider, name: a.name, own: a.user, shown: a.user, models: a.models })),
  ];
  magpie.accountModels = async () =>
    offered.map(({ id, name, own, shown, models }) => ({
      pin: `${id}/${own}`,
      provider: name,
      asks: id,
      account: `${id}/${own}`,
      name: shown,
      on: true,
      served: true,
      models: models.map((model) => ({ id: model, levels: ["low", "medium", "high", "max"] })),
    }));
  magpie.latest = () => null;
  return new FingerprintChecks({ file, magpie, detectors: [DETECTOR] });
}

/* ------------------------------ The service, Chrome and CDP ------------------------------ */

/** The plugin's service on the demo data, as the browser suite starts it; `serve` restarts it with a threads file. */
async function startService(tmp: string) {
  const rows = makeRows();
  const ledger = new Ledger({ source: "demo", page: pageOf(rows) });
  await ledger.initial();
  const magpie = makeStubMagpie(rows as RawRequestRow[]);
  (magpie as unknown as { fixture: unknown }).fixture = makeAccountsFixture(rows);
  const cli = writeFakeMagpie(path.join(tmp, "magpie-cli"), {
    ...otherSessions(rows),
    [`claude:${FEATURED.id}`]: { title: FEATURED.title, cwd: FEATURED.cwd, parts: featuredParts() },
  });
  const checks = makeChecks(tmp, magpie);
  const configStore = new ConfigStore({ file: path.join(tmp, "config.json"), defaults: { aiModel: AI_MODEL } });
  const aiFile = path.join(tmp, "ai-threads.json");
  const probe = http.createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((r) => probe.close(() => r()));
  let srv: http.Server | null = null;
  const stop = async () => {
    if (!srv) return;
    const old = srv;
    srv = null;
    old.closeAllConnections();
    await new Promise<void>((r) => old.close(() => r()));
  };
  const serve = async (lang: Lang) => {
    await stop();
    fs.writeFileSync(aiFile, await threadsFile(lang, { magpie, ledger }, rows));
    srv = createServer({
      magpie,
      ledger,
      port,
      source: "demo",
      aiModel: AI_MODEL,
      configStore,
      checks,
      aiFile,
      apiToken: "d".repeat(32),
      sessions: {
        bin: cli.bin,
        recordings: path.join(tmp, "gateway-conversations"),
        settingsFile: path.join(tmp, "magpie-settings.json"),
      },
    });
    await new Promise<void>((r) => srv?.listen(port, "127.0.0.1", r));
  };
  const close = async () => {
    await stop();
    ledger.stop();
  };
  return { port, serve, stop: close };
}

function findChrome(): string {
  const candidates = [
    process.env.CHROME_PATH,
    process.env.CHROME_BIN,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
  ];
  const found = candidates.find((p) => p && fs.existsSync(p));
  if (!found) throw new Error("Chrome or Chromium not found; set CHROME_PATH");
  return found;
}

/** Headless Chrome with its own profile, and the DevTools address it offers. */
async function launchChrome(profile: string): Promise<{ proc: ChildProcess; wsUrl: string }> {
  const proc = spawn(
    findChrome(),
    [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--hide-scrollbars",
      "--font-render-hinting=none",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4",
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  const portFile = path.join(profile, "DevToolsActivePort");
  const until = Date.now() + 60_000;
  while (Date.now() < until) {
    const [port, wsPath] = fs.existsSync(portFile) ? fs.readFileSync(portFile, "utf8").split("\n") : [];
    if (/^\d+$/.test(port || "") && /^\/devtools\/browser\/[\da-f-]{36}$/.test(wsPath || "")) {
      return { proc, wsUrl: `ws://127.0.0.1:${port}${wsPath}` };
    }
    await sleep(100);
  }
  proc.kill("SIGKILL");
  throw new Error("Chrome offered no DevTools address within 60s");
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A CDP connection to one page target. */
async function connect(wsUrl: string) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", () => reject(new Error("could not open the CDP WebSocket")), { once: true });
  });
  let seq = 0;
  const pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(String(ev.data));
    const entry = msg.id !== undefined && pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (msg.error) entry.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
    else entry.resolve(msg.result ?? {});
  });
  const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  const page = (method: string, params: Record<string, unknown> = {}) => send(method, params, String(sessionId));
  await page("Page.enable");
  await page("Runtime.enable");
  return { page, close: () => ws.close() };
}
type Page = Awaited<ReturnType<typeof connect>>["page"];

/* ------------------------------ Captures ------------------------------ */

async function evaluate<T>(page: Page, expression: string): Promise<T> {
  const r = await page("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  const ex = r.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
  if (ex) throw new Error(ex.exception?.description || ex.text || "Runtime.evaluate failed");
  return (r.result as { value?: T } | undefined)?.value as T;
}

async function waitFor(page: Page, expression: string, what: string, timeoutMs = 20_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await evaluate<boolean>(page, expression).catch(() => false)) return;
    await sleep(100);
  }
  const shown = await evaluate<string>(
    page,
    `[".skeleton", ".sk-rows", ".ai-spinner", "#app *"].map((s) => s + ": " + document.querySelectorAll(s).length).join(", ") + "\\n" + (document.body?.innerText.slice(0, 300) || "")`,
  ).catch(() => "");
  throw new Error(`timed out waiting for ${what}; the page shows:\n${shown}`);
}

/** Carets, spinners and transitions stand still, so a capture shows a settled page. */
const FREEZE = `(() => {
  const s = document.createElement("style");
  s.textContent = "*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }";
  document.head.appendChild(s);
  document.activeElement?.blur?.();
})()`;

/** No skeletons or spinners are left, and the page has drawn its data. */
const SETTLED = `!document.querySelector(".skeleton, .sk-rows, .ai-spinner") && document.querySelectorAll("#app *").length > 80`;

interface Shot {
  name: string;
  /** The page address after `view=`, without language and theme. */
  query: string;
  height: number;
  width?: number;
  mobile?: boolean;
  dark?: boolean;
  /** What to wait for, and what to do before the capture. */
  ready?: string;
  prepare?: string;
  /** A page expression giving the part of the page to capture, in CSS pixels of the document; the viewport without it. */
  clip?: string;
}

/** Loads a view at the shot's size and returns its capture as PNG. */
async function capture(page: Page, port: number, lang: Lang, shot: Shot): Promise<Buffer> {
  const width = shot.width ?? WIDTH;
  await page("Emulation.setDeviceMetricsOverride", {
    width,
    height: shot.height,
    deviceScaleFactor: SCALE,
    mobile: Boolean(shot.mobile),
  });
  await page("Emulation.setTouchEmulationEnabled", { enabled: Boolean(shot.mobile) });
  await page("Emulation.setEmulatedMedia", {
    features: [
      { name: "prefers-reduced-motion", value: "reduce" },
      { name: "prefers-color-scheme", value: shot.dark ? "dark" : "light" },
    ],
  });
  const theme = shot.dark ? `theme=dark&tk=${encodeURIComponent(DARK_TK)}` : "theme=light";
  await page("Page.navigate", { url: `http://127.0.0.1:${port}/?view=${shot.query}&lang=${lang}&${theme}` });
  await waitFor(page, `document.readyState === "complete"`, `${shot.name} to load`);
  await waitFor(page, SETTLED, `${shot.name} to show its data`);
  if (shot.ready) await waitFor(page, shot.ready, `${shot.name} to be ready`);
  if (shot.prepare) {
    await evaluate(page, shot.prepare);
    await sleep(400);
    await waitFor(page, SETTLED, `${shot.name} to settle`);
  }
  await evaluate(page, FREEZE);
  await evaluate(page, "document.fonts.ready.then(() => true)");
  await sleep(600);
  const clip = shot.clip ? { ...(await evaluate<Record<string, number>>(page, shot.clip)), scale: 1 } : undefined;
  const { data } = await page("Page.captureScreenshot", { format: "png", ...(clip ? { clip } : {}) });
  return Buffer.from(String(data), "base64");
}

const SESSION_ROW = `document.querySelector('[data-sess-row="${FEATURED.id}"]')`;

const CHECKS_READY = `Boolean(document.querySelector(".ck-models .pick-chip.on"))`;
/** Leaves only the model that was checked picked. */
const PICK_CHECKED = `(async () => {
    const chips = () => [...document.querySelectorAll(".ck-models .pick-chip:not(.menu)")];
    const settle = () => new Promise((r) => setTimeout(r, 200));
    chips().find((c) => c.textContent === "${CHECKED}" && !c.classList.contains("on"))?.click();
    await settle();
    for (const c of chips()) if (c.classList.contains("on") && c.textContent !== "${CHECKED}") c.click(), await settle();
  })()`;

const SHOTS: Shot[] = [
  { name: "overview", query: "overview", height: 830 },
  { name: "usage", query: "usage&period=30d", height: 1000 },
  {
    name: "checks",
    query: "checks",
    height: 560,
    ready: CHECKS_READY,
    prepare: PICK_CHECKED,
  },
  { name: "analysis", query: "analysis&period=30d&rows=hourOfDay&cols=weekday&metric=calls", height: 1000 },
  { name: "accounts", query: "accounts&period=7d", height: 710 },
  {
    name: "requests",
    query: "requests&period=today&mode=sessions&sort=cost",
    height: 1100,
    ready: `Boolean(${SESSION_ROW})`,
    prepare: `(async () => {
      ${SESSION_ROW}.click();
      for (let i = 0; i < 100 && !document.querySelector(".sp .sp-item, .sp .sp-turn"); i++) await new Promise((r) => setTimeout(r, 100));
      // Scrolled only as far as the open conversation needs, so the view's own controls stay in sight.
      const bottom = document.querySelector(".sp").getBoundingClientRect().bottom + scrollY;
      scrollTo(0, Math.max(0, bottom + 24 - innerHeight));
    })()`,
  },
  {
    name: "ai",
    query: `ai&thread=${DEMO_THREAD}`,
    height: 1480,
    ready: `Boolean(document.querySelector(".ai-stream"))`,
  },
  { name: "overview-dark", query: "overview", height: 830, dark: true },
  { name: "phone", query: "overview", height: 844, width: 390, mobile: true },
  // For the hero only: what the checks came to.
  {
    name: "checks-card",
    query: "checks",
    height: 900,
    ready: CHECKS_READY,
    prepare: PICK_CHECKED,
    clip: `(() => {
      const r = document.querySelector(".ck-results").getBoundingClientRect();
      return { x: r.left + scrollX, y: r.top + scrollY, width: r.width, height: r.height };
    })()`,
  },
];

/* ------------------------------ Main ------------------------------ */

async function main(): Promise<void> {
  if (!["index.html", "ui.js"].every((f) => fs.existsSync(path.join(ROOT, "dist", f)))) {
    throw new Error("run pnpm run build first");
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-insights-shots-"));
  let service: Awaited<ReturnType<typeof startService>> | null = null;
  let chrome: Awaited<ReturnType<typeof launchChrome>> | null = null;
  let cdp: Awaited<ReturnType<typeof connect>> | null = null;
  const cleanup = async () => {
    cdp?.close();
    chrome?.proc.kill("SIGKILL");
    await service?.stop();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };
  const interrupted = () => void cleanup().finally(() => process.exit(130));
  process.once("SIGINT", interrupted);
  process.once("SIGTERM", interrupted);
  try {
    service = await startService(tmp);
    chrome = await launchChrome(path.join(tmp, "chrome"));
    cdp = await connect(chrome.wsUrl);
    fs.mkdirSync(OUT, { recursive: true });
    // KEEP_RAW=<dir> keeps the unframed captures as PNG, to look at while the pictures are tuned.
    const raw = process.env.KEEP_RAW || "";
    if (raw) fs.mkdirSync(raw, { recursive: true });
    const shots = new Map<string, Buffer>();
    // ONLY=<name,…> captures just those views, to look at while the pictures are tuned.
    const only = process.env.ONLY?.split(",");
    for (const lang of LANGS) {
      await service.serve(lang);
      for (const shot of SHOTS.filter((s) => !only || only.includes(s.name))) {
        const png = await capture(cdp.page, service.port, lang, shot);
        shots.set(`${shot.name}-${lang}`, png);
        if (raw) fs.writeFileSync(path.join(raw, `${shot.name}-${lang}.png`), png);
        process.stdout.write(`captured ${shot.name}-${lang}\n`);
      }
    }
    await writePictures(cdp.page, shots);
  } finally {
    process.off("SIGINT", interrupted);
    process.off("SIGTERM", interrupted);
    await cleanup();
  }
}

/* ------------------------------ Frames and the hero ------------------------------ */

const MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).magpie;
const FONT = `-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC", system-ui, sans-serif`;
/** A capture's size in CSS pixels. */
const cssSize = (png: Buffer): [number, number] => [png.readUInt32BE(16) / SCALE, png.readUInt32BE(20) / SCALE];
const dataUrl = (png: Buffer): string => `data:image/png;base64,${png.toString("base64")}`;
const escapeHtml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
/** The page's name in a language, as magpie's window titles it. */
const titleIn = (lang: Lang): string => (lang === "en" ? MANIFEST.page.title : MANIFEST.page.titles[lang]);

/** A desktop window around a capture: a title bar with its three lights and the page's name. */
function windowHtml(png: Buffer, lang: Lang, dark: boolean, width = cssSize(png)[0]): string {
  const bar = dark
    ? "background:#202026;border-bottom:1px solid #2d2d35;color:#a1a1aa"
    : "background:#fbfbfd;border-bottom:1px solid #ebebf0;color:#71717a";
  const lights = ["#ff5f57", "#febc2e", "#28c840"]
    .map((c) => `<i style="width:11px;height:11px;border-radius:50%;background:${c}"></i>`)
    .join("");
  return `<div class="win${dark ? " dark" : ""}" style="width:${width}px">
    <div class="bar" style="${bar}"><span class="lights">${lights}</span><span class="name">${escapeHtml(titleIn(lang))}</span></div>
    <img src="${dataUrl(png)}" style="display:block;width:${width}px">
  </div>`;
}

const BASE_CSS = `
  html, body { margin: 0; }
  body { font-family: ${FONT}; -webkit-font-smoothing: antialiased; }
  .win { border-radius: 12px; overflow: hidden; background: #fff; border: 1px solid rgba(24, 24, 60, 0.1);
    box-shadow: 0 1px 2px rgba(24, 24, 60, 0.06), 0 18px 40px -12px rgba(30, 30, 90, 0.22); }
  .win.dark { background: #161619; border-color: rgba(255, 255, 255, 0.08); box-shadow: 0 18px 44px -12px rgba(0, 0, 0, 0.6); }
  .bar { height: 30px; box-sizing: border-box; position: relative; display: flex; align-items: center; padding: 0 12px; }
  .lights { display: flex; gap: 7px; }
  .name { position: absolute; left: 0; right: 0; text-align: center; font-size: 12.5px; font-weight: 600; pointer-events: none; }
  .phone { border-radius: 46px; padding: 11px; background: #1b1b20; box-shadow: 0 2px 4px rgba(0, 0, 0, 0.12), 0 22px 50px -14px rgba(20, 20, 70, 0.45); }
  .phone img { display: block; border-radius: 36px; }
`;

/** Renders `body` in a page of its own at width × height and returns it as WebP. */
async function render(page: Page, body: string, width: number, height: number): Promise<Buffer> {
  await page("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: SCALE, mobile: false });
  await page("Emulation.setTouchEmulationEnabled", { enabled: false });
  await page("Page.navigate", { url: "about:blank" });
  await waitFor(page, `document.readyState === "complete"`, "a blank page");
  const { frameTree } = (await page("Page.getFrameTree")) as { frameTree: { frame: { id: string } } };
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>${BASE_CSS}</style></head><body>${body}</body></html>`;
  await page("Page.setDocumentContent", { frameId: frameTree.frame.id, html });
  await waitFor(page, `[...document.images].every((i) => i.complete && i.naturalWidth > 0)`, "the pictures of a frame");
  await evaluate(page, "document.fonts.ready.then(() => true)");
  await sleep(200);
  const { data } = await page("Page.captureScreenshot", { format: "webp", quality: QUALITY });
  return Buffer.from(String(data), "base64");
}

const LIGHT_GROUND = "background:linear-gradient(160deg,#f7f7fc 0%,#eef0f8 100%)";
const DARK_GROUND = "background:linear-gradient(160deg,#202028 0%,#121217 100%)";

/** A gallery picture: the capture in a window, or in a phone, on a quiet ground. */
async function framed(page: Page, png: Buffer, lang: Lang, kind: "window" | "dark" | "phone"): Promise<Buffer> {
  const [w, h] = cssSize(png);
  if (kind === "phone") {
    const pad = 44;
    const inner = `<div class="phone"><img src="${dataUrl(png)}" style="width:${w}px"></div>`;
    return render(
      page,
      `<div style="${LIGHT_GROUND};padding:${pad}px">${inner}</div>`,
      w + 22 + 2 * pad,
      h + 22 + 2 * pad,
    );
  }
  const [px, py] = [40, 36];
  const ground = kind === "dark" ? DARK_GROUND : LIGHT_GROUND;
  return render(
    page,
    `<div style="${ground};padding:${py}px ${px}px ${py + 6}px">${windowHtml(png, lang, kind === "dark")}</div>`,
    w + 2 + 2 * px,
    h + 32 + 2 * py + 6,
  );
}

/** The first sentence of the plugin's summary in a language, which says what it does in its own words. */
const taglineIn = (lang: Lang): string => {
  const text: string = MANIFEST.summary[lang];
  const end = lang === "en" ? text.indexOf(". ") : text.indexOf("。");
  return end > 0 ? text.slice(0, end + 1) : text;
};

/**
 * The hero: the plugin's icon, name and what it does over a gradient in the icon's colours, and Overview in a window
 * with what the model checks came to and the phone layout in front of it.
 */
async function hero(page: Page, shots: Map<string, Buffer>, lang: Lang): Promise<Buffer> {
  const [W, H] = [1600, 900];
  const overview = shots.get(`overview-${lang}`) as Buffer;
  const card = shots.get(`checks-card-${lang}`) as Buffer;
  const phone = shots.get(`phone-${lang}`) as Buffer;
  const title = lang === "en" ? `${MANIFEST.page.title} for magpie` : `magpie ${titleIn(lang)}`;
  const scaled = (png: Buffer, width: number) => {
    const [w, h] = cssSize(png);
    return { width, height: Math.round((h * width) / w) };
  };
  const ov = scaled(overview, 960);
  const front = scaled(card, 860);
  const ph = scaled(phone, 228);
  const ground = [
    "radial-gradient(900px 520px at 82% 6%, rgba(165,180,252,0.55), rgba(165,180,252,0) 70%)",
    "radial-gradient(700px 500px at 0% 100%, rgba(46,42,143,0.55), rgba(46,42,143,0) 70%)",
    "linear-gradient(140deg, #5b5cf0 0%, #3f3cc4 48%, #2e2a8f 100%)",
  ].join(",");
  const body = `<div style="position:relative;width:${W}px;height:${H}px;overflow:hidden;background:${ground}">
    <div style="position:absolute;top:58px;left:0;right:0;display:flex;flex-direction:column;align-items:center;color:#fff">
      <div style="display:flex;align-items:center;gap:18px">
        <img src="${MANIFEST.icon}" style="width:60px;height:60px;border-radius:14px;box-shadow:0 6px 18px rgba(20,16,90,0.35)">
        <span style="font-size:52px;font-weight:700;letter-spacing:-0.02em">${escapeHtml(title)}</span>
      </div>
      <p style="margin:20px 0 0;max-width:1080px;text-align:center;text-wrap:balance;font-size:21px;line-height:1.5;color:rgba(255,255,255,0.86)">${escapeHtml(taglineIn(lang))}</p>
    </div>
    <div style="position:absolute;left:${(W - ov.width) / 2}px;top:236px">${windowHtml(overview, lang, false, ov.width)}</div>
    <div style="position:absolute;left:84px;top:${H - front.height - 32 - 52}px">${windowHtml(card, lang, false, front.width)}</div>
    <div class="phone" style="position:absolute;right:112px;top:${H - ph.height - 22 - 58}px;border-radius:34px;padding:8px">
      <img src="${dataUrl(phone)}" style="width:${ph.width}px;border-radius:27px">
    </div>
  </div>`;
  return render(page, body, W, H);
}

/** Writes the hero and the framed gallery pictures of each language to docs/screenshots. */
async function writePictures(page: Page, shots: Map<string, Buffer>): Promise<void> {
  const write = (name: string, webp: Buffer) => {
    fs.writeFileSync(path.join(OUT, `${name}.webp`), webp);
    process.stdout.write(`wrote docs/screenshots/${name}.webp (${Math.round(webp.length / 1024)} KB)\n`);
  };
  for (const lang of LANGS) {
    if (["overview", "checks-card", "phone"].every((n) => shots.has(`${n}-${lang}`)))
      write(`hero-${lang}`, await hero(page, shots, lang));
    for (const [key, png] of shots) {
      const [name, at] = [key.slice(0, key.lastIndexOf("-")), key.slice(key.lastIndexOf("-") + 1)];
      if (at !== lang || name === "checks-card") continue;
      let kind: "window" | "dark" | "phone" = "window";
      if (name === "phone") kind = "phone";
      else if (name.endsWith("-dark")) kind = "dark";
      write(key, await framed(page, png, lang, kind));
    }
  }
}

await main();
