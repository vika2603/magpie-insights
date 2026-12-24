// Read-only tools of the AI assistant: ledger statistics, costly sessions, magpie's live trace,
// magpie's configuration, its log and local agent sessions. Results are compact JSON for the model;
// magpie CLI output arrives with its keys masked (runMagpieCli).

import { accountForAi } from "../../shared/accountNames.ts";
import type { Metric } from "../../shared/constants.ts";
import { FILTERS, MESSAGE_CHARS, METRICS, OTHER, PERIODS, TIME_DIMS } from "../../shared/constants.ts";
import type { FilterSpec } from "../../shared/filters.ts";
import { formatFilterValue, onlyFilterValue, parseFilterValue } from "../../shared/filters.ts";
import { msg, t } from "../../shared/i18n.ts";
import type { FilterState } from "../../shared/types.ts";
import type { AccountLookup, AccountRefs, SeenAccount } from "../lookup.ts";
import { accountRefs, currentNames, loadLookup, resolveKey, traceAccount } from "../lookup.ts";
import type { Magpie } from "../magpie.ts";
import { DIMENSIONS, isDimension, windowOf } from "../stats.ts";
import {
  activeCooldowns,
  localDate,
  maskDeep,
  maskKeys,
  modelStamp,
  pctNum,
  round,
  safeErrorMessage,
} from "../util.ts";
import { attentionForAi, causeForAi } from "../views/attention.ts";
import { fetchAccounts, fetchTrace, traceNames } from "../views/common.ts";
import { filterOptions } from "../views/filter.ts";
import { failedLastHour, hubNeeds, needForAi } from "../views/hub.ts";
import type { QuotaPace, ViewContext } from "../views/index.ts";
import { accounts, analysis, anomalies, viewContext as queryContext, requestsView, usage } from "../views/index.ts";
import { findRecords } from "../views/requests.ts";
import { runMagpieCli } from "./cli.ts";
import {
  cliGatewayKeys,
  cliSettings,
  parseAccountGroups,
  parseAgents,
  parseGroups,
  parseProviders,
} from "./configCli.ts";
import { fitRecords, KIND_MEANINGS, recordKeep, requestRecord } from "./requestRecord.ts";
import type { CliResult, ReadToolSpec, ToolArgs, ToolContext, ToolError } from "./types.ts";
import { toolSchema } from "./types.ts";

/** Infers the result type of a spec from `execute` so `summarize` is checked against it. */
export const defineReadTool = <R>(spec: ReadToolSpec<R>): ReadToolSpec<R> => spec;

/** The page's limit of a last-N-hours range (views/filter.ts). */
const MAX_HOURS = 24 * 366;
const MAX_DAYS = 366;
const PERIOD_VALUES = `${PERIODS.map(([id]) => id).join(", ")}, <n>h (n up to ${MAX_HOURS}), <n>d (n up to ${MAX_DAYS}), or whole days from..to such as 2026-12-01..2026-12-03`;

/** n of an `<n>h` or `<n>d` period with that unit's cap, else null. */
function countOf(period: string, unit: "h" | "d", max: number): number | null {
  const m = period.match(unit === "h" ? /^(?:last:)?(\d{1,4})h$/ : /^(\d{1,4})d$/);
  const n = m ? Number(m[1]) : 0;
  return n >= 1 && n <= max ? n : null;
}

/**
 * Converts the tool's `period` (a preset, `<n>h` until now, or `from..to`) and filters to the page's
 * query string, so the views parse them exactly as they parse the page's filters. `<n>d`, which the
 * page's address has no parameter for, comes back as `days`. Unlike the page, which shows today for a
 * period it cannot read, it throws naming the accepted values.
 */
function makeQueryParams(args: ToolArgs): { q: URLSearchParams; days: number | null } {
  const q = new URLSearchParams();
  const period = String(args.period ?? "").trim() || "today";
  const hours = countOf(period, "h", MAX_HOURS);
  const days = countOf(period, "d", MAX_DAYS);
  let wholeDays: number | null = null;
  if (PERIODS.some(([id]) => id === period)) {
    q.set("period", period);
  } else if (period.includes("..")) {
    const [from, to] = period.split("..");
    q.set("period", "custom");
    q.set("from", from.trim());
    q.set("to", to.trim());
  } else if (hours !== null) {
    q.set("period", "hours");
    q.set("hours", String(hours));
  } else if (days !== null) {
    wholeDays = days;
  } else {
    throw new Error(t("Unknown period: {period}. Use one of: {values}", { period, values: PERIOD_VALUES }));
  }
  for (const k of FILTERS) {
    const spec = filterArg(args[k]);
    if (spec) q.set(k, formatFilterValue(spec.values, spec.exclude));
  }
  return { q, days: wholeDays };
}

/** A filter argument: the page's parameter syntax, or a list of values of which any matches. */
export function filterArg(v: unknown): FilterSpec | null {
  if (!Array.isArray(v)) return parseFilterValue(v);
  const values = v.filter((x) => typeof x === "string" || typeof x === "number").map(String);
  return parseFilterValue(formatFilterValue(values));
}

/** The `callerKey` filter of `args` with each gateway key given by name turned into its id; null without one. */
export async function keyFilterIds(args: ToolArgs, { magpie, ledger }: Pick<ToolContext, "magpie" | "ledger">) {
  const keys = filterArg(args.callerKey);
  if (!keys) return null;
  const ids = await Promise.all(keys.values.map(async (v) => (await resolveKey(v, magpie, ledger)).id));
  return formatFilterValue(ids, keys.exclude);
}

/**
 * The accounts the tools may name (lookup.ts accountRefs): magpie's list, the ledger's accounts of the last days and
 * `seen`, and as an id as it is, `provider/user` of any account the ledger has.
 */
export async function toolAccountRefs(
  { magpie, ledger }: Pick<ToolContext, "magpie" | "ledger">,
  seen: readonly SeenAccount[] = [],
): Promise<AccountRefs> {
  // The row table keeps every day's strings, a rolled-up day's too, while the lists hold the last days' accounts.
  const tb = ledger.rowsFor([]);
  const inLedger = (v: string): boolean => {
    const at = v.indexOf("/");
    const own = v.slice(at + 1);
    return at > 0 && tb.provider.has(v.slice(0, at)) && (tb.account.has(own) || tb.upKey.has(own));
  };
  return accountRefs(await fetchAccounts(magpie), [...filterOptions(ledger).account, ...seen], inLedger);
}

/**
 * The `account` filter of `args` with each account the tools name by alias or reference (accountForAi) turned into the
 * id the ledger's rows and the page's filters take; null without one. Throws, naming the candidates, for a name of no
 * account or of several.
 */
export async function accountFilterIds(args: ToolArgs, src: Pick<ToolContext, "magpie" | "ledger">) {
  const accounts = filterArg(args.account);
  if (!accounts) return null;
  const refs = await toolAccountRefs(src);
  return formatFilterValue(
    accounts.values.map((v) => refs.resolve(v)),
    accounts.exclude,
  );
}

/** The filters of `args` as the views take them: gateway keys and accounts by id, the others as given. */
export async function filtersById<T extends ToolArgs>(
  args: T,
  src: Pick<ToolContext, "magpie" | "ledger">,
): Promise<T> {
  const [keys, accounts] = await Promise.all([keyFilterIds(args, src), accountFilterIds(args, src)]);
  return {
    ...args,
    ...(keys === null ? {} : { callerKey: keys }),
    ...(accounts === null ? {} : { account: accounts }),
  };
}

/**
 * View context for a period and filters as the usage tools take them, gateway keys by id; throws naming the accepted
 * values when the period is not one.
 */
export function periodContext(
  args: ToolArgs,
  magpie: ToolContext["magpie"],
  ledger: ToolContext["ledger"],
  now = Date.now(),
): ViewContext {
  const { q, days } = makeQueryParams(args);
  const ctx = queryContext(magpie, ledger, q, now);
  if (days !== null) {
    const ui: FilterState = { ...ctx.ui, range: "days", days };
    return { ...ctx, ui, win: windowOf(ui, ctx.clock, now) };
  }
  if (q.get("period") === "custom" && ctx.ui.range !== "custom")
    throw new Error(
      t(
        "Invalid date range: {period}. Give dates as YYYY-MM-DD, the first not after the last, and the last not after today ({today})",
        { period: String(args.period), today: localDate(0, now, ctx.clock) },
      ),
    );
  return ctx;
}

/** View context for the tool's filters; gateway keys may be given by name, accounts by alias or reference. */
export async function viewContext(args: ToolArgs, toolCtx: ToolContext): Promise<ViewContext> {
  return periodContext(await filtersById(args, toolCtx), toolCtx.magpie, toolCtx.ledger);
}

/** The range and filters a tool's answer covers, with the window's start and end. */
export function scopeOf({ ui, win, clock }: ViewContext): Record<string, unknown> {
  // Tonight's start is the window's.
  const { start: _start, split, ...rest } = ui;
  return {
    ...rest,
    ...(split ? { split: modelStamp(split, clock) } : {}),
    window: { start: win.start > 0 ? modelStamp(win.start, clock) : null, end: modelStamp(win.end, clock) },
  };
}

/** Parses JSON output of the magpie CLI; falls back to truncated text. */
/** The CLI's JSON answer, or its text when it gave none. */
function cliJson(r: CliResult): { data: unknown } | { text: string } {
  return r.data !== undefined ? { data: r.data } : { text: r.stdout.slice(0, 12000) };
}

export const filterProp = (what: string) => ({
  type: "string",
  description: `Optional filter by ${what}: one value, several separated by commas (any of them), or ! before them to leave them out ("!a,b" is everything but a and b)`,
});

/** Filters of the usage tools. */
export const FILTER_PROPERTIES = {
  callerKey: filterProp("gateway key ID or name"),
  model: filterProp("model name"),
  provider: filterProp("provider ID"),
  account: filterProp(
    "upstream account: its id as pivot_usage gives it (provider/user), or as the tools name it: its alias, provider/alias, or the reference in parentheses after its name",
  ),
  agent: filterProp("agent ID"),
  status: filterProp("HTTP status code"),
};

export const PERIOD_PROPERTY = {
  type: "string",
  description: `Time range, default today: today, yesterday, tonight (since the latest 18:00), 24h, 7d or 30d (from midnight 6 or 29 days ago until now), all; <n>h for the last n hours until now (up to ${MAX_HOURS}), such as 36h; <n>d for n whole days ending today so far, from midnight as 7d and 30d (up to ${MAX_DAYS}), such as 14d; or whole days from..to such as 2026-12-01..2026-12-03`,
};

/** Time range and filters of the usage tools. */
const USAGE_FILTER_PROPERTIES = {
  period: PERIOD_PROPERTY,
  ...FILTER_PROPERTIES,
};

const queryUsage = defineReadTool({
  name: "query_usage",
  kind: "read",
  label: msg("Query usage and failure stats"),
  schema: toolSchema(
    "query_usage",
    "Query magpie's usage summary for any time range and filters: change versus the previous period, top gateway keys, top models, providers, failures by cause, the accounts and keys that need the user now whatever the range, and the requests that failed in the last hour under the filters.",
    { type: "object", properties: USAGE_FILTER_PROPERTIES },
  ),
  async execute(args, toolCtx) {
    const ctx = await viewContext(args, toolCtx);
    const [ov, an, needs, names] = await Promise.all([
      usage(ctx),
      anomalies(ctx),
      hubNeeds(ctx),
      currentNames(toolCtx.magpie),
    ]);
    const k = ov.kpi;
    return {
      scope: scopeOf(ctx),
      kpi: {
        costUsd: round(k.cost, 2),
        requests: k.calls,
        failedRequests: k.errors,
        failureRatePct: pctNum(k.failureRate),
        handedOnTries: k.handedOn,
        canceled: k.canceled,
        // Named apart from magpie's own `retried`, which counts only the answered ones.
        retriedRequests: k.retried,
        retriedAndAnswered: k.retriedOk,
        rejected: k.rejected,
        hitRatePct: pctNum(k.hitRate),
        avgCostUsd: round(k.avgCost, 4),
        avgTtftMs: round(k.avgTtft, 0),
        p50TtftMs: round(k.p50Ttft, 0),
        p95TtftMs: round(k.p95Ttft, 0),
        avgDurationMs: round(k.avgMs, 0),
        p50DurationMs: round(k.p50Ms, 0),
        p95DurationMs: round(k.p95Ms, 0),
        tps: round(k.tps, 1),
        promptOverheadPct: pctNum(k.overheadShare),
      },
      compare: ov.compare
        ? {
            label: ov.compare.label,
            prevCostUsd: round(ov.compare.kpi.cost, 2),
            prevCalls: ov.compare.kpi.calls,
            prevHitRatePct: pctNum(ov.compare.kpi.hitRate),
          }
        : null,
      // What needs the user now, whatever the range and filters, as the hub lists it.
      needs: needs.map((x) => needForAi(x, names)),
      failedRequestsLastHour: failedLastHour(ctx),
      bigCacheWrite: ov.bigWrite,
      topKeys: ov.keys.slice(0, 12).map((x) => ({
        id: x.id,
        name: x.name,
        costUsd: round(x.cost, 2),
        prevCostUsd: round(x.prevCost, 2),
        calls: x.calls,
        avgCostUsd: round(x.avgCost, 4),
        hitRatePct: pctNum(x.hitRate),
        failedRequests: x.errors,
        rejected: x.rejected,
        topModel: x.topModel?.model || null,
      })),
      topModels: ov.models
        .filter((x) => x.calls > 0)
        .slice(0, 12)
        .map((x) => ({
          model: x.name,
          costUsd: round(x.cost, 2),
          prevCostUsd: round(x.prevCost, 2),
          calls: x.calls,
          avgCostUsd: round(x.avgCost, 4),
          hitRatePct: pctNum(x.hitRate),
          failedRequests: x.errors,
        })),
      // What needs the user now, whatever the range and filters, then the range's failures by cause.
      needsYou: an.now.open.map((a) => attentionForAi(a, names)),
      failureCauses: an.causes.slice(0, 12).map((g) => causeForAi(g, an.now.open, names)),
    };
  },
  summarize: (res) =>
    t("{cost} · {requests} {requests:request|requests} · {errors} final {errors:failure|failures}", {
      cost: `$${res.kpi?.costUsd ?? 0}`,
      requests: res.kpi?.requests ?? 0,
      errors: res.kpi?.failedRequests ?? 0,
    }),
});

export const PIVOT_DIMS: readonly string[] = [...FILTERS, ...TIME_DIMS];
export const METRIC_UNITS: Partial<Record<Metric, string>> = {
  cost: "USD",
  avgCost: "USD per priced request",
  costPerMTok: "USD per 1M tokens",
  hitRate: "percent",
  failureRate: "percent",
  avgContext: "prompt tokens per request",
  avgQueue: "ms",
  avgTtft: "ms",
  p50Ttft: "ms",
  p95Ttft: "ms",
  avgMs: "ms",
  p50Ms: "ms",
  p95Ms: "ms",
  tps: "output tokens per second",
  readWrite: "cache read tokens per cache write token",
  avgOutput: "output tokens per request",
};

const METRIC_DIGITS: Partial<Record<Metric, number>> = { cost: 4, avgCost: 4, costPerMTok: 4, tps: 1, readWrite: 1 };

/** A metric value for the model: rates as percentages, money to 4 decimals, the rest rounded. */
export function metricOut(m: Metric, v: unknown): number | null {
  if (m === "hitRate" || m === "failureRate") return typeof v === "number" ? pctNum(v) : null;
  return round(v, METRIC_DIGITS[m] ?? 0);
}

const pivotUsage = defineReadTool({
  name: "pivot_usage",
  kind: "read",
  label: msg("Pivot usage by dimensions"),
  schema: toolSchema(
    "pivot_usage",
    "Group usage by a row dimension and, optionally, a column dimension (a pivot table) for any time range and filters, with each row's value in the previous period of the same length (null when the row had no requests then). Shows the top 40 rows and top 8 columns by the metric (by cost for ratio metrics); the rest are merged into a row or column with other: true. Time columns are never merged; more than 60 hour or day columns switch to the next coarser one (columnsFrom names the dimension asked for). A retried request counts once in requests and failures; a failed try handed on to the next try adds only its tokens and cost.",
    {
      type: "object",
      properties: {
        row: { type: "string", enum: PIVOT_DIMS, description: "Row dimension, default callerKey" },
        col: { type: "string", enum: PIVOT_DIMS, description: "Column dimension (optional; omit for rows only)" },
        metric: { type: "string", enum: METRICS, description: "Metric of the cells, default cost" },
        sort: {
          type: "string",
          description:
            "Order of all rows before the top 40 are kept, - first for descending: name, total (the metric), delta (change from the previous period), eff:<metric>, col:<column id> (that column's cell). Omit for the top rows by the metric",
        },
        ...USAGE_FILTER_PROPERTIES,
      },
    },
  ),
  async execute(args, toolCtx) {
    const row = String(args.row || "callerKey");
    const col = args.col ? String(args.col) : "";
    const metric = String(args.metric || "cost");
    for (const d of [row, col]) {
      if (d && !isDimension(d)) return { error: t("Unknown dimension: {name}", { name: d }) };
    }
    if (!(METRICS as readonly string[]).includes(metric))
      return { error: t("Unknown metric: {name}", { name: metric }) };
    if (col === row) return { error: t("Rows and columns need different dimensions") };
    const ctx = await viewContext(args, toolCtx);
    const names = await currentNames(toolCtx.magpie);
    const d = analysis(ctx, { row, col, metric, sort: typeof args.sort === "string" ? args.sort : "", names });
    const m = d.metric;
    // An account is named by its alias, with a reference the other tools take; `id` is what filters take.
    const head = (dim: string) => (x: { id: string; name: string; extra: string }) =>
      x.id === OTHER
        ? { other: true, name: "Other" }
        : {
            id: x.id,
            name: dim === "account" ? accountForAi(names, x.id, x.name) : x.name,
            ...(x.extra ? { extra: x.extra } : {}),
          };
    return {
      scope: scopeOf(ctx),
      row: d.rowDim,
      col: d.colDim || null,
      columnsFrom: d.colFrom || null,
      metric: m,
      sort: d.sort || null,
      unit: METRIC_UNITS[m] || "",
      total: metricOut(m, d.total[m]),
      previous: d.compare ? { label: d.compare.label, total: metricOut(m, d.compare.total) } : null,
      columns: d.columns.map((c) => ({ ...head(d.colDim)(c), value: metricOut(m, c.stat[m]) })),
      // `values` follow `columns`; null marks a cell without requests or without a value.
      rows: d.rows.map((r) => ({
        ...head(d.rowDim)(r),
        value: metricOut(m, r.stat[m]),
        requests: r.stat.calls,
        previous: d.compare ? metricOut(m, d.compare.rows[r.id]) : null,
        ...(d.colDim ? { values: d.columns.map((c) => metricOut(m, r.cells[c.id]?.[m])) } : {}),
      })),
    };
  },
  summarize: (res) =>
    t("{n} {n:row|rows} by {dims}", {
      n: res.rows?.length ?? 0,
      dims: [res.row, res.col]
        .filter((x) => x && isDimension(x))
        .map((x) => t(DIMENSIONS[x as keyof typeof DIMENSIONS].label))
        .join(" × "),
    }),
});

const inspectSessions = defineReadTool({
  name: "inspect_sessions",
  kind: "read",
  label: msg("Inspect sessions and request records"),
  schema: toolSchema(
    "inspect_sessions",
    `List the costliest sessions, or, given a session ID, the individual requests of that conversation, newest first: time, routeId, kind, cause (as find_requests names it), status, errorType, error, gateway key, agent, requested and served model, account, source, tokens, cost, duration (ms), time to first token (ttftMs), queue wait (queuedMs), output speed (tps) and tries. ${KIND_MEANINGS}. Rows with fromSessionFile come from an agent's session files: status 0 and no account are normal for them. Page with offset (nextOffset); kind or status narrow a session's requests, such as kind=error,rejected for its failures. find_requests searches requests across sessions.`,
    {
      type: "object",
      properties: {
        period: PERIOD_PROPERTY,
        session: {
          type: "string",
          description:
            "One session ID returns that session's individual requests; several separated by commas, or ! before them to leave them out, rank the sessions that match; leave empty for the costliest-sessions ranking",
        },
        ...FILTER_PROPERTIES,
        kind: {
          type: "string",
          description:
            "With one session: only its requests of these kinds (ok, error, retried, canceled, rejected), several separated by commas or ! before them to leave them out",
        },
        sort: {
          type: "string",
          enum: ["cost", "calls", "maxContext", "recent"],
          description: "Sort order of the sessions ranking, default cost",
        },
        limit: { type: "integer", description: "Maximum number of entries returned (default 10, at most 25)" },
        offset: { type: "integer", description: "With one session: requests to skip, for the next page (nextOffset)" },
      },
    },
  ),
  async execute(args, toolCtx) {
    const ctx = await viewContext(args, toolCtx);
    const lim = Math.min(25, Math.max(1, Number(args.limit) || 10));
    const session = onlyFilterValue(ctx.ui.session);
    if (session) {
      const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
      const keep = recordKeep(args);
      const names = await currentNames(toolCtx.magpie);
      const found = findRecords(ctx, { sort: "recent", offset, limit: lim, keep, names });
      // The session's figures whatever `kind` keeps of its requests.
      const k =
        keep || ctx.ui.status ? findRecords({ ...ctx, ui: { ...ctx.ui, status: "" } }, { limit: 0 }).kpi : found.kpi;
      const rest = {
        session,
        kpi: {
          costUsd: round(k.cost, 2),
          calls: k.calls,
          failed: k.errors,
          hitRatePct: pctNum(k.hitRate),
          promptOverheadPct: pctNum(k.overheadShare),
          avgTtftMs: round(k.avgTtft, 0),
          avgDurationMs: round(k.avgMs, 0),
        },
        total: found.total,
        kinds: found.kinds,
        offset,
      };
      const fitted = fitRecords(
        found.rows.map((r) => {
          const { session: _session, ...record } = requestRecord(r.tb, r.i, names, MESSAGE_CHARS);
          return record;
        }),
        rest,
        { offset, total: found.total },
      );
      if (!found.total)
        fitted.notes.push(
          `No request of session ${session} matches in this period; give a longer period (such as 7d or 30d) before concluding it has none.`,
        );
      return {
        ...rest,
        records: fitted.records,
        nextOffset: fitted.nextOffset,
        ...(fitted.notes.length ? { notes: fitted.notes } : {}),
      };
    }
    const s = await requestsView(ctx, { mode: "sessions", sort: String(args.sort || "cost") });
    // By recent activity the list goes on into the sessions before the period.
    const sessions = s.mode === "sessions" ? s.sessions.filter((x) => !x.earlier) : [];
    return {
      totalSessions: s.sessionCount,
      noSessionCalls: s.mode === "sessions" ? s.noSessionCalls : 0,
      sessions: sessions.slice(0, lim).map((x) => ({
        id: x.id,
        key: x.keyName,
        agent: x.agent,
        model: x.topModel,
        calls: x.calls,
        costUsd: round(x.cost, 2),
        avgCostUsd: round(x.avgCost, 4),
        maxContext: x.maxContext,
        hitRatePct: pctNum(x.hitRate),
        errors: x.errors,
        last: x.last,
      })),
    };
  },
  summarize: (res) =>
    "session" in res
      ? t("Session {id} · {n} {n:record|records}", { id: res.session.slice(0, 8), n: res.records.length })
      : t("{n} {n:session|sessions}", { n: res.totalSessions ?? 0 }),
});

const getLiveTrace = defineReadTool({
  name: "get_live_trace",
  kind: "read",
  label: msg("Read live traffic, routing, and prompt breakdown"),
  schema: toolSchema(
    "get_live_trace",
    "Read magpie's live /v1/magpie/trace: currently running requests, active cooling-down accounts, routing decisions of recent requests (the chosen account and why others were skipped), the project folder (folder), and the per-item prompt token breakdown (system/tools/skills/memory/files/results/chat).",
    {
      type: "object",
      properties: {
        includePrompts: {
          type: "boolean",
          description: "Whether to include the prompt composition breakdown of recent large requests (default true)",
        },
      },
    },
  ),
  async execute(args, { magpie, ledger }) {
    const [tr, lookup, aliases] = await Promise.all([
      fetchTrace(magpie, ledger),
      loadLookup(magpie),
      currentNames(magpie),
    ]);
    if (!tr) return { error: t("Unable to read /v1/magpie/trace") };
    const routes = tr.routes || [];
    const names = traceNames(ledger);
    const accountOf = (provider: string | undefined, ref: string | undefined, written = ref || ""): string => {
      const { account, accountId } = traceAccount(lookup, provider || "", ref || "", written);
      return accountForAi(aliases, accountId, account);
    };
    const inFlight = routes
      .filter((r) => r.done === false)
      .map((r) => ({
        id: r.id,
        time: r.time,
        key: names.keyName(r),
        agent: names.agent(r),
        model: r.model,
        folder: r.folder || "",
        account: accountOf(r.provider, r.tries?.[r.tries.length - 1]?.id || r.order?.[0]?.who || r.order?.[0]?.id),
        estTok: r.estTok || 0,
      }));
    const recentRoutes = routes
      .slice(-12)
      .reverse()
      .map((r) => {
        const top = r.order?.[0];
        return {
          time: r.time,
          key: names.keyName(r),
          model: r.model,
          folder: r.folder || "",
          done: r.done,
          group: r.group?.name || null,
          picked: top
            ? {
                account: accountOf(top.provider || r.provider, top.who || top.id),
                usedPct: top.used,
                pace: round(top.pace, 2),
                renews: top.usedRenews,
              }
            : null,
          skipped: (r.left || []).slice(0, 4).map((l) => ({
            account: accountOf(l.provider || r.provider, l.who || l.id),
            usedPct: l.used,
            pace: round(l.pace, 2),
            heldBy: l.heldBy || null,
          })),
          tries: (r.tries || []).length,
        };
      });
    const promptBreakdowns =
      args.includePrompts === false
        ? []
        : routes
            .filter((r) => r.prompt?.parts?.length)
            .slice(-6)
            .reverse()
            .map((r) => ({
              key: names.keyName(r),
              model: r.model,
              folder: r.folder || "",
              session: r.session ? r.session.slice(0, 10) : "",
              totalTokens: r.prompt?.tokens,
              window: r.prompt?.window,
              turns: r.prompt?.turns,
              parts: (r.prompt?.parts || []).map((p) => ({
                kind: p.kind,
                tokens: p.tokens,
                // Copy before sorting: the trace items belong to magpie's cached response.
                topItems: (p.items || [])
                  .slice()
                  .sort((a, b) => (b.tokens || 0) - (a.tokens || 0))
                  .slice(0, 5)
                  .map((it) => ({ name: it.name, tokens: it.tokens })),
              })),
            }));
    const cooldowns: Record<string, string> = {};
    for (const [k, until] of Object.entries(activeCooldowns(tr.lifted))) {
      // magpie names a cooling account provider@user.
      const at = k.indexOf("@");
      cooldowns[at > 0 ? accountOf(k.slice(0, at), k.slice(at + 1), k) : k] = until;
    }
    return {
      now: tr.now,
      cooldownAccounts: cooldowns,
      inFlightCount: inFlight.length,
      inFlight,
      recentRoutes,
      promptBreakdowns,
    };
  },
  summarize: (res) =>
    t("{inFlight} in progress · {cooling} cooling down · {samples} prompt {samples:sample|samples}", {
      inFlight: res.inFlightCount ?? 0,
      cooling: Object.keys(res.cooldownAccounts || {}).length,
      samples: res.promptBreakdowns?.length || 0,
    }),
});

/** The fields of a provider in magpie's management API that the assistant is given. */
interface AdminProvider {
  id: string;
  name: string;
  preset?: string;
  off?: boolean;
  ready?: boolean;
  routing?: string;
  fallback?: string[];
  maxConcurrency?: number;
  models?: (string | { id: string })[];
}

interface AdminRoutingGroup {
  id: string;
  name: string;
  members?: string[];
  patterns?: string[];
  routing?: string;
  affinity?: string;
  compact?: number;
  note?: string;
  ready?: boolean;
}

interface MagpieConfigResult {
  /** null when no route could read them; see notes. */
  keys?: unknown[] | null;
  keysSource?: string;
  /** null when no route could read them; see notes. */
  accountGroups?: unknown[] | null;
  accounts?: unknown[];
  /** The management API's providers and routing groups, or without an admin key the CLI's listing. */
  providers?: unknown;
  routingGroups?: unknown;
  routingGroupNotes?: string[];
  agents?: unknown;
  settings?: unknown;
  notes?: string[];
}

/** A quota window as the model reads it: no sparkline, and only the fields that are set. */
function windowForAi(w: QuotaPace): Record<string, unknown> {
  return {
    name: w.name,
    usedPct: w.textOnly || w.unlimited ? undefined : w.used,
    resetsAt: w.resetsAt || undefined,
    status: w.status || undefined,
    note: w.note || undefined,
    pool: w.group || undefined,
    aside: w.aside || undefined,
    unlimited: w.unlimited || undefined,
    stopsAccount: w.stops || undefined,
    figure: w.figure || undefined,
    runsOutAt: w.runsOutAt || undefined,
    runsOut: w.runsOut || undefined,
    limitHitAt: w.etaAt || undefined,
    limitHitBasisHours: w.etaAt ? (w.etaBasis ?? undefined) : undefined,
  };
}

/** Why magpie's management API gave no list: its error, or no admin key to ask with. */
const apiFault = (error?: string): string =>
  error
    ? `magpie's management API did not give them (${maskKeys(error)})`
    : "the plugin has no admin key, which magpie's management API needs for them";

/** Why the CLI gave no list: `answer`, what it printed instead, or that it cannot run. */
function cliFault(magpie: Magpie, answer?: string): string {
  if (answer !== undefined) return `the magpie CLI could not list them (${answer || "no answer"})`;
  return magpie.remote ? "the magpie CLI reads only this computer's magpie" : "no local magpie CLI was found";
}

/**
 * The account groups with their members named, from magpie's management API or else its CLI; null with a note that says
 * why when neither gives them, as an empty list would read as "no groups".
 */
async function accountGroupsForAi(
  { magpie, bin }: ToolContext,
  lookup: AccountLookup,
): Promise<{ groups: unknown[] | null; note?: string }> {
  let error: string | undefined;
  if (magpie.hasAdmin) {
    try {
      const { groups = [] } = await magpie.accountGroups();
      return {
        groups: groups.map((g) => ({
          id: g.id,
          name: g.name,
          accounts: (Array.isArray(g.accounts) ? g.accounts : []).map((raw) => {
            const info = lookup.byPin.get(String(raw).toLowerCase()) || lookup.byUser.get(String(raw).toLowerCase());
            return info
              ? {
                  cliRef: info.cliName,
                  alias: info.alias || undefined,
                  email: info.email || undefined,
                  pin: info.pin || raw,
                }
              : { cliRef: lookup.cliRef(raw), pin: raw };
          }),
        })),
      };
    } catch (e) {
      error = safeErrorMessage(e);
    }
  }
  const listed = !magpie.remote && bin ? await runMagpieCli(["gateway-key", "groups"], { bin }) : null;
  const groups = listed?.ok ? parseAccountGroups(listed.stdout) : null;
  if (groups) return { groups };
  const answer = listed ? (listed.stderr || listed.stdout).slice(0, 500) : undefined;
  return {
    groups: null,
    note: `Account groups could not be read: ${apiFault(error)}, and ${cliFault(magpie, answer)}. This does not mean there are none.`,
  };
}

const listMagpieConfig = defineReadTool({
  name: "list_magpie_config",
  kind: "read",
  label: msg("Read current magpie configuration"),
  schema: toolSchema(
    "list_magpie_config",
    "Read magpie's current configuration: gateway keys (ID, limits, account scope, model scope, concurrency), account groups, upstream accounts with quota windows and limit-hit forecasts, providers and fallbacks, routing groups, local agent configuration, and the settings that hold no secret (display, alert and operational ones). section=all is a summary (providers without their model ids); ask one section for its detail. When a section cannot be read (keys need the plugin's admin key, or the local magpie CLI), it is null and notes say why: never take that as nothing being configured.",
    {
      type: "object",
      properties: {
        section: {
          type: "string",
          enum: ["all", "keys", "accounts", "providers", "groups", "agents", "settings"],
          description:
            "Configuration section to read, default all. keys and accounts also list the account groups; groups is the routing groups",
        },
      },
    },
  ),
  async execute(args, toolCtx): Promise<MagpieConfigResult> {
    const { magpie, bin } = toolCtx;
    const sec = String(args.section || "all");
    const all = sec === "all";
    const cli = !magpie.remote && Boolean(bin);
    const out: MagpieConfigResult = {};
    const notes: string[] = [];
    if (all || sec === "keys" || sec === "accounts") {
      const ctx = await viewContext({ period: "today" }, toolCtx);
      const [ac, lookup] = await Promise.all([accounts(ctx), loadLookup(magpie)]);
      if ((all || sec === "keys") && ac.keys) {
        out.keys = ac.keys.map((k) => ({
          id: k.id,
          name: k.name,
          off: k.off,
          admin: k.admin,
          todayCostUsd: round(k.spend?.today?.cost, 2),
          monthCostUsd: round(k.spend?.month?.cost, 2),
          limits: k.limits,
          accounts: k.accounts.map((name, i) => {
            const ref = k.accountRefs[i];
            return ref && ref !== name ? `${name} (${ref})` : name;
          }),
          models: k.models,
          maxConcurrency: k.maxConcurrency,
        }));
      } else if (all || sec === "keys") {
        // Without the management API's list, the CLI's: an empty list here would read as "no keys".
        const why = apiFault(ac.keysError);
        const listed = cli ? await cliGatewayKeys(bin) : null;
        if (listed?.keys) {
          out.keys = listed.keys;
          out.keysSource = "magpie CLI: gateway-key list";
          notes.push(
            `Gateway keys come from the local magpie CLI because ${why}: limits are its summary, without spend or forecasts.`,
          );
          if (listed.unparsed)
            notes.push(`${listed.unparsed} lines of the CLI's key list could not be read; there may be more keys.`);
        } else {
          out.keys = null;
          notes.push(
            `Gateway keys could not be read: ${why}, and ${cliFault(magpie, listed?.text)}. This does not mean there are no keys; say what is missing (an admin key in the plugin's settings).`,
          );
        }
      }
      const { groups, note } = await accountGroupsForAi(toolCtx, lookup);
      out.accountGroups = groups;
      if (note) notes.push(note);
      if (all || sec === "accounts") {
        out.accounts = ac.accounts.map((a) => {
          const info = lookup.byUser.get(a.id.toLowerCase()) || (a.pin ? lookup.byPin.get(a.pin.toLowerCase()) : null);
          return {
            displayName: info?.name || a.alias || a.account,
            cliRef: info?.cliName || `${a.provider}/${a.alias || a.account}`,
            alias: a.alias || undefined,
            email: a.account,
            pin: a.pin || undefined,
            provider: a.providerName,
            plan: a.plan,
            state: a.state,
            cooldownUntil: a.cooldownUntil || null,
            recentErrors1h: a.recentErrors,
            todayCostUsd: round(a.cost, 2),
            hitRatePct: pctNum(a.hitRate),
            headlineWindow: a.quota?.name || undefined,
            windows: a.windows.map(windowForAi),
          };
        });
      }
    }
    // Providers and routing groups come from magpie's management API, the fields an assistant needs only:
    // a provider's answer also holds its keys.
    if (magpie.hasAdmin && (all || sec === "providers")) {
      out.providers = await magpie
        .adminRead<{ providers?: AdminProvider[] }>("providers")
        .then(({ providers = [] }) =>
          maskDeep(
            providers.map((p) => {
              const models = (p.models || []).map((m) => (typeof m === "string" ? m : m.id));
              return {
                id: p.id,
                name: p.name,
                preset: p.preset || undefined,
                off: p.off || undefined,
                ready: p.ready,
                routing: p.routing || undefined,
                fallback: p.fallback?.length ? p.fallback : undefined,
                maxConcurrency: p.maxConcurrency || undefined,
                ...(all ? { modelCount: models.length } : { models: models.slice(0, 40) }),
                ...(!all && models.length > 40 ? { moreModels: models.length - 40 } : {}),
              };
            }),
          ),
        )
        .catch((e: unknown) => ({ error: safeErrorMessage(e) }));
    }
    if (magpie.hasAdmin && (all || sec === "groups")) {
      out.routingGroups = await magpie
        .adminRead<{ groups?: AdminRoutingGroup[] }>("routing-groups")
        .then(({ groups = [] }) =>
          groups.map((g) => ({
            id: g.id,
            name: g.name,
            members: g.members,
            match: g.patterns?.length ? g.patterns : undefined,
            routing: g.routing || undefined,
            stays: g.affinity || undefined,
            compact: g.compact || undefined,
            note: g.note || undefined,
            ready: g.ready,
          })),
        )
        .catch((e: unknown) => ({ error: safeErrorMessage(e) }));
    }
    if (cli) {
      const cliText = async (cmd: string[]): Promise<{ ok: boolean; text: string }> => {
        const r = await runMagpieCli(cmd, { bin });
        return { ok: r.ok, text: r.ok ? r.stdout : r.stderr };
      };
      // A listing the parser finds nothing in is given as its text, cut.
      const parsed = <T>(r: { ok: boolean; text: string }, list: T[]): T[] | { text: string } =>
        r.ok && list.length ? list : { text: r.text.slice(0, 3000) };
      if (!magpie.hasAdmin && (all || sec === "providers")) {
        const r = await cliText(["providers"]);
        out.providers = parsed(r, parseProviders(r.text));
      }
      if (!magpie.hasAdmin && (all || sec === "groups")) {
        const r = await cliText(["groups"]);
        const { groups, notes: groupNotes } = parseGroups(r.text);
        out.routingGroups = parsed(r, groups);
        if (groups.length && groupNotes.length) out.routingGroupNotes = groupNotes;
        if (groups.length)
          notes.push(
            "A routing group member marked notServed still belongs to the group: its provider is off or does not offer the model now. It is not removed.",
          );
      }
      if (all || sec === "agents") {
        const r = await cliText(["ls"]);
        out.agents = parsed(r, parseAgents(r.text));
      }
      if (sec === "settings") out.settings = await cliSettings(bin);
    } else if (
      sec === "settings" ||
      sec === "agents" ||
      (!magpie.hasAdmin && ["all", "providers", "groups"].includes(sec))
    )
      notes.push(
        magpie.remote
          ? "Agents, settings and, without an admin key, providers and routing groups are read with the magpie CLI, which reads only this computer's magpie, not the remote one the plugin is set to."
          : "Agents, settings and, without an admin key, providers and routing groups are read with the magpie CLI, which was not found on this computer.",
      );
    if (notes.length) out.notes = notes;
    return out;
  },
  summarize: (res) =>
    t("Keys {keys} · Accounts {accounts}", { keys: res.keys?.length ?? "—", accounts: res.accounts?.length ?? "—" }),
});

const readMagpieLog = defineReadTool({
  name: "read_magpie_log",
  kind: "read",
  label: msg("Read recent magpie logs"),
  schema: toolSchema(
    "read_magpie_log",
    "Read the recent runtime log of the local magpie (keys are masked automatically) to investigate gateway errors, upstream connection problems or plugin issues.",
    {
      type: "object",
      properties: {
        lines: { type: "integer", description: "Number of trailing lines to read (default 80, range 10~200)" },
        filter: { type: "string", description: "Optional keyword filter (case-insensitive)" },
      },
    },
  ),
  async execute(args, { magpie, bin }): Promise<{ lineCount: number; lines: string } | ToolError> {
    if (magpie.remote || !bin) return { error: t("Reading logs is only supported for a local magpie") };
    const n = Math.min(200, Math.max(10, Number(args.lines) || 80));
    const r = await runMagpieCli(["log", "-n", String(n)], { bin });
    if (!r.ok) return { error: r.stderr || t("Failed to read logs") };
    let lines = r.stdout.split("\n");
    const flt = String(args.filter || "")
      .trim()
      .toLowerCase();
    if (flt) lines = lines.filter((l) => l.toLowerCase().includes(flt));
    return { lineCount: lines.length, lines: lines.slice(-120).join("\n").slice(0, 12000) };
  },
  summarize: (res) => t("{n} log {n:line|lines}", { n: res.lineCount ?? 0 }),
  fit: { tail: ["lines"] },
});

type AgentSessionsResult = ({ sessionRef: string } | { days: string }) & ({ data: unknown } | { text: string });

const inspectAgentSessions = defineReadTool({
  name: "inspect_agent_sessions",
  kind: "read",
  label: msg("Check local agent session folders and contents"),
  schema: toolSchema(
    "inspect_agent_sessions",
    'Use the local `magpie sessions` to list local agent sessions with their spend by project folder, or show the conversation digest of one session (agent:id) to find out why it consumed many tokens. A conversation is read only while the plugin setting "Show conversation content" is on.',
    {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: ["list", "show"],
          description: "list: list sessions and spend by project folder; show: view the content of one session",
        },
        days: {
          type: "string",
          description: "Number of days for mode=list, such as '1', '7', 'today' (default today)",
        },
        folder: { type: "string", description: "For mode=list, filter by project folder keyword (optional)" },
        model: { type: "string", description: "For mode=list, filter by model (optional)" },
        sessionRef: { type: "string", description: "Session reference for mode=show, format <agent>:<id>" },
        find: { type: "string", description: "For mode=show, locate the passages containing this keyword (optional)" },
      },
      required: ["mode"],
    },
  ),
  async execute(args, { magpie, bin, sessions }): Promise<AgentSessionsResult | ToolError> {
    if (magpie.remote || !bin) return { error: t("Reading local agent sessions is only supported for a local magpie") };
    const mode = args.mode || "list";
    if (mode === "show") {
      if (!sessions?.showsText()) return { error: t("Conversation content is turned off in the plugin settings.") };
      const ref = String(args.sessionRef || "").trim();
      if (!ref || !/^[a-z0-9_-]+:[A-Za-z0-9_.:-]+$/.test(ref))
        return { error: t("sessionRef must be in the format <agent>:<id>") };
      const cli = ["sessions", "show", ref, "--max-chars", "1500", "--json"];
      if (args.find) cli.push("--find", String(args.find).trim());
      const r = await runMagpieCli(cli, { bin, timeoutMs: 25000, json: true });
      if (!r.ok) return { error: r.stderr || t("Failed to read the session") };
      return { sessionRef: ref, ...cliJson(r) };
    }
    const days = String(args.days || "today").trim();
    if (!/^(today|all|\d+)$/.test(days)) return { error: t("Invalid days parameter: {days}", { days }) };
    const cli = ["sessions", "--days", days, "--json"];
    if (args.folder) cli.push("--folder", String(args.folder).trim());
    if (args.model) cli.push("--model", String(args.model).trim());
    const r = await runMagpieCli(cli, { bin, timeoutMs: 25000, json: true });
    if (!r.ok) return { error: r.stderr || t("Failed to read the session list") };
    return { days, ...cliJson(r) };
  },
  summarize: (res) =>
    "sessionRef" in res
      ? t("Session {id}", { id: res.sessionRef })
      : t("Folder sessions ({days})", { days: res.days || "today" }),
});

/** In the order of the schemas sent to the model. */
export const READ_TOOL_SPECS: readonly ReadToolSpec[] = [
  queryUsage,
  pivotUsage,
  inspectSessions,
  getLiveTrace,
  listMagpieConfig,
  readMagpieLog,
  inspectAgentSessions,
];
