import zlib from "node:zlib";
import type { AccountRecord, Magpie, RawRequestRow } from "../../src/server/magpie.ts";
import type { AccountsFixture } from "./accounts-fixture.ts";

export function makeMockRows(): RawRequestRow[] {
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
export const E2E_DASHBOARD = {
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
export const E2E_SPANS_DASHBOARD = {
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
export function solidPng(w: number, h: number, rgb: [number, number, number]): Buffer {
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
export const pngSize = (png: Buffer): [number, number] => [png.readUInt32BE(16), png.readUInt32BE(20)];

/** Page expression: a File of `bytes`, as a paste or a drop brings one. */
export const fileExpr = (name: string, type: string, bytes: Buffer): string =>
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
export const E2E_LEDGER_DASHBOARD = {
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
  panels: [
    {
      section: "Spend",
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
      section: "Spend",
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
      section: "Spend",
      kind: "kpis",
      title: "Today",
      w: 4,
      items: [
        { label: "Spend", valueText: "$41.20" },
        { label: "Requests", valueText: "1,204" },
      ],
    },
    {
      section: "Spend",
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
    {
      section: "Reliability",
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
      section: "Reliability",
      kind: "progress",
      title: "Account quotas",
      w: 6,
      items: [
        { label: "Alpha main · 5h window", pct: 84, elapsedPct: 48, tone: "danger" },
        { label: "Beta backup · 7 days", pct: 35, elapsedPct: 70 },
      ],
    },
    {
      section: "Reliability",
      kind: "note",
      text: "acct-alpha failed 31 requests on rate limits.",
      tone: "warning",
      w: 6,
      newRow: true,
    },
    {
      section: "Limits",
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

/** More models of the account a relay serves, so that the model checks list more than have a chip. */
const RELAYED = [
  "glm-5.3",
  "glm-5.4",
  "gpt-6-luna",
  "gpt-6.2-sol",
  "grok-4.7",
  "kimi-k3.1-pro",
  "minimax-m4",
  "qwen4-max",
];

export function makeStubMagpie(rows: RawRequestRow[]): Magpie {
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
    /** Another signed-in account, in use, which answers for a model with another. */
    swapped: false,
    /** Requests sent to the AI model so far, and of them the summaries a compaction asked for. */
    chatCalls: 0,
    /** What the last picture was asked for with. */
    lastPainted: "",
    summaries: 0,
    /** The reasoning effort the last chat request asked for; "" for the model's default. */
    lastEffort: "",
    /** Reads of the live trace so far, the most at once, and how long each takes. */
    traceCalls: 0,
    traceMostAtOnce: 0,
    traceDelayMs: 0,
    /** What a question that asks to be answered when let go waits for, and one that asks to pause halfway. */
    chatHold: null as Promise<void> | null,
    /** magpie's records as a page of them has them, whatever the period asked for. */
    records: [] as RawRequestRow[],
    async page(period: string) {
      return { period, rows: stub.records };
    },
    /** As a magpie that tells only a session's latest route; a test has it tell a request's. */
    async tellsRoutes() {
      return false;
    },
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
    async accountModels() {
      const relay = {
        provider: "Relay",
        asks: "relay",
        account: "relay/1f2e3d4c",
        name: "main",
        on: true,
        served: true,
      };
      const own = {
        provider: "Claude",
        asks: "claude",
        account: "claude/acct-alpha@example.com",
        on: false,
        served: true,
      };
      return [
        {
          ...relay,
          pin: "relay/1f2e3d4c",
          models: ["claude/claude-opus-5-5", ...RELAYED].map((id) => ({
            id,
            levels: ["low", "high"],
            fast: id.includes("gpt"),
          })),
        },
        {
          ...own,
          name: "acct-alpha@example.com",
          pin: "claude/alpha",
          models: [{ id: "claude-opus-5-5", levels: ["low", "high"] }],
        },
        ...(stub.swapped
          ? [
              {
                provider: "ChatGPT",
                asks: "codex",
                account: "codex/b@example.com",
                name: "b@example.com",
                pin: "codex/b",
                subscription: true as const,
                on: true,
                served: true,
                models: [{ id: "swapped-1", levels: [] }],
              },
            ]
          : []),
      ];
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
    async drawers() {
      return ["fixture/image-1"];
    },
    async draw(prompt: string) {
      stub.lastPainted = prompt;
      const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
      return { image: `data:image/png;base64,${pixel}`, model: "fixture/image-1" };
    },
    async chatStream({
      messages,
      onDelta,
      onThinking,
      effort = "",
    }: {
      messages?: { role?: string; content?: unknown; tool_call_id?: string }[];
      onDelta?: (chunk: string) => void;
      onThinking?: (chunk: string) => void;
      effort?: string;
    }) {
      stub.chatCalls++;
      stub.lastEffort = effort;
      // A model check's question (DETECTOR in harness.ts): numbers that come a few at a time.
      if (messages?.[0]?.content === "Name some numbers") {
        for (const said of ["12, 47, ", "203, ", "88"]) {
          onDelta?.(said);
          await new Promise((r) => setTimeout(r, 500));
        }
        return { text: "12, 47, 203, 88", toolCalls: [], usage: { prompt_tokens: 20, completion_tokens: 10 } };
      }
      // A compaction asks for a summary of the earlier conversation; it is not the thread's next step.
      if (String(messages?.[0]?.content || "").startsWith("You summarise")) {
        stub.summaries++;
        return { text: E2E_SUMMARY, toolCalls: [], usage: { prompt_tokens: 300, completion_tokens: 40 } };
      }
      // The automatic review: its first item needs the reader, the second is to watch, the rest need nothing.
      if (String(messages?.[0]?.content || "").startsWith("You review")) {
        const text = String(messages?.[1]?.content || "");
        const n = text.slice(text.indexOf("Items:")).match(/^\d+\. /gm)?.length ?? 0;
        const items = Array.from({ length: n }, (_, i) => ({
          n: i + 1,
          verdict: ["act", "watch"][i] ?? "ignore",
          what: `What happened with ${i + 1}, told in a sentence.`,
          fix: i < 2 ? `Do step ${i + 1} on the Providers page.` : "",
        }));
        return {
          text: JSON.stringify({ items }),
          toolCalls: [],
          usage: { prompt_tokens: 2000, completion_tokens: 300 },
        };
      }
      // The words of a report card, one of them with a figure it was not told.
      if (String(messages?.[0]?.content || "").startsWith("You write the words")) {
        const lines = { night: "Moonlight on tap.", day: "Ahead of 99% of users.", words: "Shelves are filling up." };
        return {
          text: JSON.stringify({ name: "Queue Whisperer", why: "The queue listens.", badge: "rocket", lines }),
          toolCalls: [],
          usage: { prompt_tokens: 800, completion_tokens: 120 },
        };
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
      if (last?.role === "tool" && last.tool_call_id === "tc-issue") {
        const text = "The key for ci is issued.";
        onDelta?.(text);
        return { text, toolCalls: [], usage: { prompt_tokens: 30, completion_tokens: 7 } };
      }
      if (last?.role === "tool" && last.tool_call_id === "tc-plan") {
        onDelta?.("All set.");
        return { text: "All set.", toolCalls: [], usage: { prompt_tokens: 30, completion_tokens: 3 } };
      }
      const planned = /^plan (\w+) (\{.*\})$/.exec(String(last?.role === "user" ? last.content : ""));
      if (planned) {
        const call = { name: planned[1], arguments: planned[2] };
        return { text: "", toolCalls: [{ id: "tc-plan", type: "function", function: call }] };
      }
      if (String(last?.content || "").includes("issue a key for ci")) {
        const args = { action: "issue", name: "ci", ttl: "1h", cost: 5, reason: "e2e" };
        const call = { name: "manage_gateway_key", arguments: JSON.stringify(args) };
        return { text: "", toolCalls: [{ id: "tc-issue", type: "function", function: call }] };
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
      if (String(messages?.at(-1)?.content || "").includes("think it over")) {
        for (let k = 1; k <= 40; k++) onThinking?.(`Thought ${k}: which key spent the most?\n`);
        await stub.chatHold;
        const text = "Thought over.";
        onDelta?.(text);
        return { text, toolCalls: [], usage: { prompt_tokens: 20, completion_tokens: 3 } };
      }
      if (String(messages?.at(-1)?.content || "").includes("pause halfway")) {
        onDelta?.("The first half. ");
        await stub.chatHold;
        onDelta?.("The second half.");
        const usage = { prompt_tokens: 20, completion_tokens: 8 };
        return { text: "The first half. The second half.", toolCalls: [], usage };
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

const BASE_CSS = `:where(html) { background: var(--magpie-bg, Canvas); color: var(--magpie-fg, CanvasText); font: 13px/1.45 -apple-system, BlinkMacSystemFont, system-ui, sans-serif; }\n:where(body) { margin: 0; padding: 20px 24px; }`;
export const DARK_TK = Buffer.from(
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
export const BC = Buffer.from(BASE_CSS).toString("base64");
/** magpie's light theme with a chosen mid-blue accent and no accent-soft, as a host may send it. */
export const LIGHT_TK = Buffer.from(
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
export const RENDER_COUNTER = `(() => {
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
export const withTokens = (base: string, extra: Record<string, string>) =>
  Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(base, "base64").toString()), ...extra })).toString("base64");

/** Colour helpers for page scripts: a computed colour as RGBA, layering, contrast, and the colour behind an element. */
export const COLOR_FNS = `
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
export const LOW_CONTRAST_TEXT = `(() => {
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
    // What shows under the pointer alone is not there to be read yet.
    if (!alpha) continue;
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
export const DESK_TAB_STEPS = [
  "",
  "cramped",
  "crowded",
  "packed",
  "cramped short",
  "packed short",
  "packed short plain",
];
