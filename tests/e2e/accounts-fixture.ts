// Fourteen upstream accounts and sixteen gateway keys for the accounts view, in the shapes magpie's endpoints send:
// one that runs out in about 16 hours, one failing whose 5-hour window reset since it was read, one cooling down,
// one near its limit, quiet ones, a balance, a disabled and a removed account, and keys with and without limits and
// without requests. Request rows carry route ids from ROUTE_BASE up, so a test can take them out again.
import type { AccountRecord, QuotaEntry, QuotaHistoryEntry, RawRequestRow } from "../../src/server/magpie.ts";

export const ROUTE_BASE = 50_000;
export const ROUTE_END = 51_000;

const HOUR = 3600_000;
const DAY = 24 * HOUR;

export interface AccountsFixture {
  quotas: QuotaEntry[];
  history: QuotaHistoryEntry[];
  accounts: AccountRecord[];
  keys: Record<string, unknown>[];
  rows: RawRequestRow[];
  /** Accounts cooling down in the live trace, keyed `provider@user`. */
  lifted: Record<string, string>;
}

export function makeAccountsFixture(now = Date.now()): AccountsFixture {
  const iso = (ms: number) => new Date(ms).toISOString();
  const weekStart = now - 2 * DAY;
  const weekReset = now + 5 * DAY;
  const fiveReset = now + 2 * HOUR;
  const week = (used: number, o: Record<string, unknown> = {}) => ({
    name: "7 days",
    used,
    resetsAt: iso(weekReset),
    holds: { since: iso(weekStart) },
    ...o,
  });
  const five = (used: number, o: Record<string, unknown> = {}) => ({
    name: "5 hours",
    used,
    resetsAt: iso(fiveReset),
    holds: { since: iso(fiveReset - 5 * HOUR) },
    ...o,
  });
  interface Spec {
    provider: string;
    name: string;
    user: string;
    alias?: string;
    plan?: string;
    windows?: Record<string, unknown>[];
    balance?: string;
    on?: boolean;
    listed?: boolean;
    remote?: string;
  }
  const specs: Spec[] = [
    { provider: "codex", name: "ChatGPT", user: "prolite@example.com", plan: "prolite", windows: [five(88), week(41)] },
    {
      provider: "claude",
      name: "Claude",
      user: "main@example.com",
      alias: "main",
      plan: "ultra",
      // Read before its reset an hour ago.
      windows: [five(38, { resetsAt: iso(now - HOUR) }), week(7)],
    },
    {
      provider: "workbuddy",
      name: "WorkBuddy",
      user: "wb@example.com",
      plan: "pro",
      windows: [
        { name: "Total credits", used: 24, amount: 120, limit: 500, unit: "credits", resetsAt: iso(now + 5 * DAY) },
      ],
    },
    {
      provider: "claude",
      name: "Claude",
      user: "backup@example.com",
      alias: "backup",
      plan: "max",
      windows: [five(92), week(63)],
    },
    {
      provider: "codex",
      name: "ChatGPT",
      user: "ci@example.com",
      alias: "ci",
      plan: "plus",
      windows: [five(5), week(71)],
    },
    { provider: "gemini", name: "Gemini", user: "g1@example.com", plan: "ultra", windows: [five(12), week(30)] },
    { provider: "gemini", name: "Gemini", user: "g2@example.com", plan: "pro", windows: [five(3), week(18)] },
    {
      provider: "claude",
      name: "Claude",
      user: "team@example.com",
      alias: "team",
      plan: "max",
      windows: [five(20), week(44), { name: "7 days Opus", used: 61, resetsAt: iso(weekReset) }],
    },
    {
      provider: "kimi",
      name: "Kimi",
      user: "kimi@example.com",
      plan: "andante",
      windows: [{ name: "Window", used: 50, resetsAt: iso(now + 3 * HOUR) }],
    },
    { provider: "deepseek", name: "DeepSeek", user: "ds@example.com", balance: "¥120.50" },
    {
      provider: "codex",
      name: "ChatGPT",
      user: "far@example.com",
      plan: "pro",
      remote: "studio",
      windows: [five(9), week(22)],
    },
    {
      provider: "glm",
      name: "GLM",
      user: "glm@example.com",
      plan: "coding pro",
      windows: [five(33), { name: "Month", used: 12, resetsAt: iso(now + 20 * DAY) }],
    },
    {
      provider: "claude",
      name: "Claude",
      user: "old@example.com",
      plan: "pro",
      on: false,
      windows: [five(0), week(2)],
    },
    { provider: "codex", name: "ChatGPT", user: "gone@example.com", plan: "plus", listed: false, windows: [week(0)] },
  ];
  const quotas: QuotaEntry[] = specs.map((s) => ({
    provider: s.provider,
    kind: "subscription",
    user: s.user,
    name: s.name,
    alias: s.alias,
    plan: s.plan,
    balance: s.balance,
    from: s.remote,
    readAt: iso(now - 4 * 60_000),
    until: s.provider === "claude" ? iso(now + 26 * DAY) : undefined,
    renew: s.provider === "claude" ? "auto" : undefined,
    windows: (s.windows || []) as QuotaEntry["windows"],
  }));
  const accounts: AccountRecord[] = specs
    .filter((s) => s.listed !== false && !s.remote)
    .map((s) => ({
      provider: s.provider,
      kind: "account",
      user: s.user,
      label: s.alias || s.user,
      on: s.on !== false,
    }));

  // ChatGPT prolite's week burns 3.6% an hour, so it runs out in about 16 hours; six weekly cycles before it.
  const pastWeeks = Array.from({ length: 6 }, (_, i) => {
    const end = weekStart - (5 - i) * 7 * DAY;
    return { at: iso(end - DAY), left: 100 - (60 + i * 6), start: iso(end - 7 * DAY), resetsAt: iso(end) };
  });
  const history: QuotaHistoryEntry[] = [
    {
      provider: "codex",
      user: "prolite@example.com",
      lines: [
        {
          name: "7 days",
          points: [
            ...pastWeeks,
            { at: iso(now - 6 * HOUR), left: 80, start: iso(weekStart), resetsAt: iso(weekReset) },
            { at: iso(now - 3 * HOUR), left: 70, start: iso(weekStart), resetsAt: iso(weekReset) },
            { at: iso(now - 10 * 60_000), left: 59, start: iso(weekStart), resetsAt: iso(weekReset) },
          ],
        },
      ],
    },
  ];

  const limit = (period: string, cost: number, costLimit: number | null, o: Record<string, unknown> = {}) => ({
    period,
    start: iso(period === "day" ? now - 10 * HOUR : now - 3 * DAY),
    reset: iso(period === "day" ? now + 14 * HOUR : now + 27 * DAY),
    cost,
    costLimit,
    ...o,
  });
  const keys: Record<string, unknown>[] = [
    { id: "kf-cc", name: "cc-main", maxConcurrency: 4, usedAll: [limit("day", 46, 50)] },
    {
      id: "kf-ci",
      name: "ci-bot",
      maxConcurrency: 2,
      usedAll: [limit("month", 0, null, { tokens: 1_200_000, tokenLimit: 3_000_000 })],
    },
    { id: "kf-codex", name: "codex", usedAll: [limit("day", 12, 40), limit("month", 210, 600)] },
    { id: "kf-review", name: "review", usedAll: [limit("week", 3, 25)] },
    { id: "kf-night", name: "nightly", maxConcurrency: 1, usedAll: [limit("month", 95, 100, { spent: false })] },
    { id: "kf-docs", name: "docs", off: true, usedAll: [limit("day", 1, 10)] },
    ...["alpha", "beta", "gamma", "delta", "eps", "zeta", "eta"].map((n, i) => ({
      id: `kf-u${i}`,
      name: `free-${n}`,
      maxConcurrency: i % 3 ? null : 8,
      usedAll: [],
    })),
    { id: "kf-idle1", name: "old-laptop", usedAll: [] },
    { id: "kf-idle2", name: "staging", off: true, usedAll: [] },
    { id: "kf-idle3", name: "budgeted-idle", usedAll: [limit("month", 0, 20)] },
  ].map((k, i) => ({
    masked: `mk-****${2000 + i}`,
    spend: { today: { cost: 3 + i }, month: { cost: 40 + 7 * i }, total: { cost: 300 + 21 * i } },
    accounts: i % 4 === 0 ? ["claude/main@example.com", "codex/prolite@example.com"] : [],
    ...k,
  }));

  // Requests in the last hours by the keys with requests, spread over the accounts in use.
  const used = specs.filter((s) => s.on !== false && s.listed !== false && !s.balance);
  const callers = keys.filter((k) => !String(k.id).startsWith("kf-idle"));
  const rows: RawRequestRow[] = [];
  let route = ROUTE_BASE;
  for (let i = 0; i < 90; i++) {
    const s = used[i % used.length];
    const k = callers[i % callers.length];
    rows.push({
      t: iso(now - (5 + i * 3) * 60_000),
      route_id: route++,
      agent: i % 3 ? "claude-code" : "codex",
      agentName: i % 3 ? "Claude Code" : "Codex",
      provider: s.provider,
      providerName: s.name,
      providerAccount: s.user,
      access: "oauth",
      callerKeyId: String(k.id),
      callerKeyName: String(k.name),
      model: i % 2 ? "claude-opus-5-5" : "gpt-6.2-sol",
      req: i % 2 ? "claude-opus-5-5" : "gpt-6.2-sol",
      ep: "/v1/messages",
      in: 4000,
      out: 600,
      cache_read: 20000,
      cache_write: 1000,
      // Costs that would rank the accounts differently from their urgency.
      cost: 0.2 + ((i * 37) % 11) / 10,
      priced: true,
      status: 200,
      ms: 1800,
      ttft_ms: 400,
    });
  }
  // The main Claude account fails five times in the last hour, twice at its limit this week.
  for (let i = 0; i < 5; i++) {
    rows.push({
      ...rows[0],
      t: iso(now - (2 + i * 7) * 60_000),
      route_id: route++,
      provider: "claude",
      providerName: "Claude",
      providerAccount: "main@example.com",
      cost: 0,
      status: i < 2 ? 429 : 500,
      err: i < 2 ? "rate_limit_error: 5-hour limit reached" : "upstream overloaded",
    });
  }
  return {
    quotas,
    history,
    accounts,
    keys,
    rows,
    lifted: { "workbuddy@wb@example.com": iso(now + 4 * 60_000) },
  };
}
