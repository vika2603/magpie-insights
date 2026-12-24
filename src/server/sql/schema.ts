// The tables and views of query_sql's SQLite copy of the ledger, and how they are explained to the model. The ledger's
// items (rows and rollup entries, ledger/rollup.ts) form one table of numbers and dates; every other string is an id
// into a small name table, which keeps the copy far smaller than with the strings in every row. Views give the names
// back.

import { CANCELED, FAILED, HANDED_ON, PROBE, REJECTED, UNPRICED } from "../ledger/table.ts";

/** Columns of `items`, in the order of the snapshot's arrays (snapshot.ts). */
export const ITEM_COLUMNS = [
  "t",
  "day",
  "hour",
  "weekday",
  "n",
  "rolled",
  "key_id",
  "model_id",
  "requested_id",
  "served_id",
  "provider_id",
  "account_id",
  "agent_id",
  "session_id",
  "subagent_id",
  "effort_id",
  "endpoint_id",
  "purpose_id",
  "tier_id",
  "source_id",
  "stop_id",
  "access_id",
  "error_type_id",
  "error_id",
  "status",
  "flags",
  "tries",
  "route_id",
  "input",
  "output",
  "cache_read",
  "cache_write",
  "reasoning",
  "cost",
  "ms",
  "ttft",
  "queued",
  "ms_n",
  "ttft_n",
  "context_n",
  "max_ms",
  "max_ttft",
  "max_context",
] as const;

export type ItemColumn = (typeof ITEM_COLUMNS)[number];

/** The name tables, each keyed by `id`, with their other columns in snapshot order. */
export const NAME_TABLES = {
  keys: ["key", "name"],
  providers: ["provider", "name"],
  accounts: ["account", "provider", "name"],
  agents: ["agent", "name"],
  sessions: ["session", "folder"],
  labels: ["text"],
} as const;

export type NameTable = keyof typeof NAME_TABLES;

/** Item columns whose id is into `labels`, with the view column each gives. */
const LABEL_COLUMNS: readonly [ItemColumn, string][] = [
  ["model_id", "model"],
  ["requested_id", "requested"],
  ["served_id", "served"],
  ["subagent_id", "subagent"],
  ["effort_id", "effort"],
  ["endpoint_id", "endpoint"],
  ["purpose_id", "purpose"],
  ["tier_id", "tier"],
  ["source_id", "source"],
  ["stop_id", "stop"],
  ["access_id", "access"],
  ["error_type_id", "error_type"],
  ["error_id", "error"],
];

const REAL_COLUMNS: ReadonlySet<string> = new Set(["cost"]);
const TEXT_COLUMNS: ReadonlySet<string> = new Set([
  "day",
  "key",
  "name",
  "provider",
  "account",
  "agent",
  "session",
  "folder",
  "text",
]);

function typeOf(c: string): string {
  if (REAL_COLUMNS.has(c)) return "REAL";
  return TEXT_COLUMNS.has(c) ? "TEXT" : "INTEGER";
}

/** Statements that create the tables, before any row is inserted. */
export function createStatements(): string[] {
  return [
    `CREATE TABLE items (${ITEM_COLUMNS.map((c) => `${c} ${typeOf(c)}`).join(", ")})`,
    ...Object.entries(NAME_TABLES).map(
      ([name, cols]) =>
        `CREATE TABLE ${name} (id INTEGER PRIMARY KEY, ${cols.map((c) => `${c} ${typeOf(c)}`).join(", ")})`,
    ),
  ];
}

/**
 * Statements run once the rows are in: indexes and the views. `shift` is the hour magpie's days start at: an hour
 * before it belongs to the date before, so its hour bucket is on the next calendar date (shared/days.ts rowHourKey).
 */
export function finishStatements(shift: number): string[] {
  const day = shift > 0 ? `CASE WHEN i.hour < ${shift} THEN date(i.day, '+1 day') ELSE i.day END` : "i.day";
  const flag = (bit: number) => `(i.flags & ${bit}) <> 0`;
  // Names as scalar subqueries, which a query computes only for the columns it reads: SQLite leaves out an unused
  // LEFT JOIN in a plain query but not in an aggregate one, which would then look up every name of every row.
  const name = (table: NameTable, column: string, id: ItemColumn, as = column) =>
    `(SELECT ${column} FROM ${table} WHERE id = i.${id}) AS ${as}`;
  const labels = Object.fromEntries(LABEL_COLUMNS.map(([id, as]) => [as, name("labels", "text", id, as)]));
  const columns = [
    "i.t",
    "i.day",
    "i.hour",
    "i.weekday",
    "date(i.day, '-' || (i.weekday - 1) || ' days') AS week",
    `${day} || 'T' || substr('0' || i.hour, -2) || ':00' AS hour_start`,
    "i.n",
    "i.rolled",
    name("keys", "key", "key_id"),
    name("keys", "name", "key_id", "key_name"),
    labels.model,
    labels.requested,
    labels.served,
    name("providers", "provider", "provider_id"),
    name("providers", "name", "provider_id", "provider_name"),
    name("accounts", "account", "account_id"),
    name("accounts", "name", "account_id", "account_name"),
    name("agents", "agent", "agent_id"),
    name("agents", "name", "agent_id", "agent_name"),
    name("sessions", "session", "session_id"),
    name("sessions", "folder", "session_id"),
    ...["subagent", "effort", "endpoint", "purpose", "tier", "source", "stop", "access"].map((k) => labels[k]),
    "i.status",
    labels.error_type,
    labels.error,
    `${flag(FAILED)} AS failed`,
    `${flag(CANCELED)} AS canceled`,
    `${flag(REJECTED)} AS rejected`,
    `${flag(HANDED_ON)} AS handed_on`,
    `${flag(PROBE)} AS probe`,
    `${flag(UNPRICED)} AS unpriced`,
    `(i.flags & ${PROBE | REJECTED | HANDED_ON}) = 0 AS is_request`,
    `(i.flags & ${PROBE | REJECTED | HANDED_ON | FAILED | CANCELED}) = 0 AS answered`,
    "i.tries > 1 AS retried",
    "i.tries",
    "i.route_id",
    "i.input",
    "i.output",
    "i.cache_read",
    "i.cache_write",
    "i.reasoning",
    "i.input + i.cache_read + i.cache_write AS context",
    "i.cost",
    "i.ms",
    "i.ttft",
    "i.queued",
    "i.ms_n",
    "i.ttft_n",
    "i.context_n",
    "i.max_ms",
    "i.max_ttft",
    "i.max_context",
  ];
  return [
    "CREATE INDEX items_day ON items (day)",
    "CREATE INDEX items_t ON items (t)",
    `CREATE VIEW usage AS SELECT ${columns.join(", ")} FROM items i`,
    "CREATE VIEW requests AS SELECT * FROM usage WHERE is_request",
  ];
}

/** The rule every count and average over the copy follows, as the tool's description and its schema state it. */
const ROLLUP_RULE =
  "An item is one request row (rolled=0, n=1) or, on days older than about a week, a rolled-up entry (rolled=1) for n alike answered requests of one local hour; an entry's input, output, cache_read, cache_write, reasoning, context, cost, ms, ttft and queued are sums over its requests, ms_n/ttft_n/context_n count those of them with a value, max_* is the largest. So count requests with sum(n), never count(*); average TTFT as sum(ttft)*1.0/sum(ttft_n) over answered requests (likewise ms), context as sum(context)*1.0/sum(context_n), cost per request as sum(cost)/sum(n). A per-request condition (context > 100000, ms > 5000) is exact only on rolled=0 items: older days keep each day's 50 largest by cost, ms, ttft, cache write and context as rows, and an entry whose max_* passes holds an unknown share of such requests; say so when it matters. Failed, canceled, rejected, retried and handed-on requests, and cache writes of 100k tokens or more, are never rolled up.";

/** The tool's description: the views, units, the rollup rule, local time and the page's filters, compactly. */
export const SQL_DESCRIPTION = [
  "Run one read-only SQLite SELECT (or WITH) over the usage ledger, for what query_usage, pivot_usage, find_requests and the other tools can't express: custom filters, per-request thresholds, ratios, weekday or hour patterns. At most 200 rows come back (aggregate in SQL), and a query is stopped after 5 s. describe=true gives every table and column, the clock and the data's span.",
  "View requests (what the views count as requests) and view usage (every item, magpie's own probes, local rejections and tries handed on included) have: t (UTC epoch ms), day (magpie's date YYYY-MM-DD), hour (wall-clock hour 0-23), weekday (1=Monday … 7=Sunday), week (its Monday), hour_start (YYYY-MM-DDTHH:00), n, rolled, key, key_name, model, requested, served, provider, provider_name, account, account_name, agent, agent_name, session, folder, subagent, effort, endpoint, purpose, tier, source, stop, access, status, error_type, error, failed, canceled, rejected, handed_on, probe, unpriced, is_request, answered, retried (0/1), tries, route_id, input, output, cache_read, cache_write, reasoning, context (= input+cache_read+cache_write; tokens), cost (USD), ms, ttft, queued (ms), ms_n, ttft_n, context_n, max_ms, max_ttft, max_context.",
  ROLLUP_RULE,
  "day, hour, weekday and hour_start follow magpie's day clock (its time zone, days starting at its day start hour), as the page buckets them; each answer gives today and nowMs.",
  "The page's filters are columns: callerKey is key ('none' for requests without a gateway key), account is account (provider/user, or provider/fingerprint for an upstream API key; account_name is its alias as the other tools write it), errorType is error_type, upstreamKey is account where the account is an upstream key; model, provider, agent, effort, access, status, endpoint, stop, session, folder, requested, purpose, subagent, tier and source by the same name. served is the other model that answered in place of model, '' where model itself did and '?' in older items that do not tell.",
].join("\n");

/** What describe=true returns besides the clock and the data's span: every table and view with its columns. */
export const SQL_SCHEMA = {
  views: {
    usage:
      "every item with its names: the columns the description lists; booleans are 0/1. is_request: not a probe, local rejection or try handed on. answered: a request that neither failed nor was canceled (the base of latency averages).",
    requests: "usage where is_request: the requests the page and the other tools count.",
  },
  tables: {
    items:
      "one row per item, every string but day as an id into a name table: t, day, hour, weekday, n, rolled, key_id → keys, provider_id → providers, account_id → accounts, agent_id → agents, session_id → sessions; model_id, requested_id, served_id, subagent_id, effort_id, endpoint_id, purpose_id, tier_id, source_id, stop_id, access_id, error_type_id, error_id → labels; status, flags (bits: 1 probe, 2 rejected, 4 failed, 8 handed on, 16 canceled, 32 unpriced), tries, route_id (0 on entries and session-file rows), input, output, cache_read, cache_write, reasoning (tokens), cost (USD), ms, ttft, queued (ms), ms_n, ttft_n, context_n, max_ms, max_ttft, max_context. Indexed on day and t.",
    keys: "id, key (gateway key id, 'none' without one), name (its name, else the start of its id)",
    providers: "id, provider (id), name",
    accounts:
      "id, account (provider/user, or provider/fingerprint for an upstream API key; '' for none), provider, name (its alias and a reference the other tools take where magpie has an alias, else its own name)",
    agents: "id, agent (id), name",
    sessions: "id, session, folder (its project folder where magpie's trace named one, else '')",
    labels:
      "id, text: the strings of model, requested, served, subagent, effort, endpoint, purpose, tier, source, stop, access, error_type and error; id 0 is ''",
  },
  units:
    "tokens for input, output, cache_read, cache_write, reasoning and context; USD for cost; milliseconds for t (UTC epoch), ms, ttft and queued",
  rollup: ROLLUP_RULE,
  source:
    "source '' is the gateway's own request; 'log' rows were read from agents' session files (status 0 and no account are normal for them); 'reported', 'probe', 'mcp' and 'search' as in the other tools. queued counts only for source ''.",
};
