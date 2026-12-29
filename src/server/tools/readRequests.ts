// Read tools over the ledger's single requests: a search that lists them whole (find_requests) and a spend forecast to
// the end of the day, week or month (forecast_spend).

import { FILTERS, HOUR, RECORD_SORTS, SERVED_SAME, SERVED_UNKNOWN } from "../../shared/constants.ts";
import { formatFilterValue, onlyFilterValue } from "../../shared/filters.ts";
import { msg, t } from "../../shared/i18n.ts";
import type { TimeWindow } from "../../shared/types.ts";
import { currentNames } from "../lookup.ts";
import type { Filters } from "../stats.ts";
import { select, total } from "../stats.ts";
import { addDays, dayStart, localDate, localStamp, pctNum, round, weekdayOf } from "../util.ts";
import { accounts } from "../views/index.ts";
import { findRecords } from "../views/requests.ts";
import { viewLink } from "../views/viewLink.ts";
import {
  defineReadTool,
  FILTER_PROPERTIES,
  filterProp,
  filtersById,
  PERIOD_PROPERTY,
  scopeOf,
  viewContext,
} from "./read.ts";
import { CAUSE_MEANINGS, causeNamed, fitRecords, KIND_MEANINGS, recordKeep, requestRecord } from "./requestRecord.ts";
import type { ReadToolSpec, ToolError } from "./types.ts";
import { toolSchema } from "./types.ts";

/** Filters every request has besides those of the usage tools (FILTER_PROPERTIES). */
const MORE_FILTERS: Record<string, string> = {
  effort: "reasoning effort",
  access: "access method: subscription or api",
  endpoint: "endpoint, such as /v1/messages",
  stop: "stop reason",
  session: "session ID",
  folder: "project folder",
  requested: "the model or routing group the agent asked for, such as group/claude-opus-5-5",
  served: `the model that answered, where magpie says it was another than the one sent; ${SERVED_SAME} where it was the one sent, ${SERVED_UNKNOWN} in older rows that do not tell`,
  purpose: "what the agent made the call for when it is not a conversation turn (review, compact …)",
  subagent: "subagent ID",
  tier: "service tier the upstream served at",
  upstreamKey: "upstream API key (provider/fingerprint, as pivot_usage row=upstreamKey gives it)",
  errorType: "error type, such as rate_limit or overloaded",
  source: 'where the row came from: "" for the gateway, log for agent session files, reported, probe, mcp, search',
};

/** Every filter of the page, for tools that take them all. */
export const ALL_FILTER_PROPERTIES = {
  ...FILTER_PROPERTIES,
  ...Object.fromEntries(
    FILTERS.filter((k) => !(k in FILTER_PROPERTIES)).map((k) => [k, filterProp(MORE_FILTERS[k] || k)]),
  ),
};

/** The tool's sorts by the records view's (RECORD_SORTS), in words the model asks for. */
const SORTS: Record<string, string> = { context: "in", cacheWrite: "cw" };
const SORT_VALUES = ["recent", "cost", "ms", "ttft", "context", "cacheWrite"];

const MAX_LIMIT = 50;

interface FindRequestsResult {
  total: number;
  kinds: Record<string, number>;
  records: Record<string, unknown>[];
  [field: string]: unknown;
}

const intArg = (v: unknown, fallback: number, min: number, max: number): number => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

const findRequests = defineReadTool({
  name: "find_requests",
  kind: "read",
  label: msg("Find individual requests"),
  schema: toolSchema(
    "find_requests",
    `Search the individual requests (rows) of the usage ledger, with or without a session, and list them whole: time, routeId, kind, cause, status, errorType, error message (up to 1,200 characters), gateway key, agent, requested model, the model sent, answeredBy (only when another model answered), provider, account, upstream key, effort, tier, source, tokens, cost, duration (ms), time to first token (ttftMs), queue wait (queuedMs), output speed (tps), tries, stop reason, session and folder. Use it to find why a request failed or was slow, an account's or key's failures, requests without a session, and every try of one request (routeId); read_request_content reads what a request carried by its routeId. ${KIND_MEANINGS}. ${CAUSE_MEANINGS}. Rows with fromSessionFile were read from an agent's session files: status 0 and no account are normal for them, not failures. Pages through matches with offset; total says how many match, kinds counts them by kind, and summary gives their totals.`,
    {
      type: "object",
      properties: {
        period: {
          ...PERIOD_PROPERTY,
          description: `${PERIOD_PROPERTY.description}. With routeId and no period, 7d`,
        },
        ...ALL_FILTER_PROPERTIES,
        text: {
          type: "string",
          description:
            "Optional words to find in the model, key, account, provider, agent, session, stop reason or error message (case-insensitive), or digits of a route id",
        },
        kind: {
          type: "string",
          description:
            'Optional: ok, error, retried, canceled or rejected; several separated by commas, or ! before them to leave them out ("!ok" lists every request that did not simply succeed)',
        },
        cause: {
          type: "string",
          description:
            "Optional: only requests that did not simply succeed, by their cause (such as refused or badRequest); several separated by commas, or ! before them to leave them out",
        },
        minMs: { type: "integer", description: "Only requests that took at least this many ms" },
        minTtftMs: { type: "integer", description: "Only requests whose first token took at least this many ms" },
        routeId: {
          type: "integer",
          description:
            "Every row of one request: its tries handed on and its outcome. Route ids are those find_requests, get_live_trace and get_concurrency give",
        },
        sort: {
          type: "string",
          enum: SORT_VALUES,
          description:
            "recent (newest first, default), cost, ms (duration), ttft, context (prompt tokens) or cacheWrite; the others highest first",
        },
        limit: { type: "integer", description: `Records returned, default 20, at most ${MAX_LIMIT}` },
        offset: { type: "integer", description: "Matches to skip, for the next page (nextOffset)" },
      },
    },
  ),
  async execute(args, toolCtx): Promise<FindRequestsResult | ToolError> {
    const routeId = Number(args.routeId) > 0 ? Number(args.routeId) : null;
    const period = String(args.period ?? "").trim() || (routeId ? "7d" : "today");
    const ctx = await viewContext({ ...args, period }, toolCtx);
    const keep = recordKeep(args);
    const limit = intArg(args.limit, 20, 1, MAX_LIMIT);
    const offset = intArg(args.offset, 0, 0, Number.MAX_SAFE_INTEGER);
    const askedSort = String(args.sort || "recent");
    const sort = SORTS[askedSort] || askedSort;
    if (!(RECORD_SORTS as readonly string[]).includes(sort))
      return { error: t("Unknown sort: {sort}. Use {values}", { sort: askedSort, values: SORT_VALUES.join(", ") }) };
    const names = await currentNames(toolCtx.magpie);
    const found = findRecords(ctx, {
      sort,
      offset,
      limit,
      q: typeof args.text === "string" ? args.text : "",
      keep,
      names,
    });
    const k = found.kpi;
    const rest = {
      scope: scopeOf(ctx),
      sort: askedSort,
      total: found.total,
      offset,
      kinds: found.kinds,
      summary: {
        requests: k.calls,
        failed: k.errors,
        canceled: k.canceled,
        rejected: k.rejected,
        costUsd: round(k.cost, 4),
        unpricedRequests: k.unpriced || undefined,
        avgTtftMs: round(k.avgTtft, 0),
        p95TtftMs: round(k.p95Ttft, 0),
        avgDurationMs: round(k.avgMs, 0),
        p95DurationMs: round(k.p95Ms, 0),
        avgQueueMs: round(k.avgQueue, 0),
      },
    };
    const fitted = fitRecords(
      found.rows.map((r) => requestRecord(r.tb, r.i, names)),
      rest,
      { offset, total: found.total },
    );
    const notes = fitted.notes;
    if (routeId && !found.total)
      notes.push(
        `No row has routeId ${routeId} in ${period}. Give the period the request was in (a request older than 7 days needs a longer period, such as 30d or all).`,
      );
    if (!found.total && !routeId)
      notes.push("No request matches. Widen the period or drop a filter before concluding there were none.");
    return {
      ...rest,
      records: fitted.records,
      nextOffset: fitted.nextOffset,
      ...(notes.length ? { notes } : {}),
    };
  },
  summarize: (res) =>
    t("{n} of {total} {total:request|requests}", { n: res.records.length, total: res.total }) +
    (res.kinds.error ? ` · ${t("{n} failed", { n: res.kinds.error })}` : ""),
  async shownIn(args, toolCtx) {
    const routeId = Number(args.routeId) > 0 ? String(Number(args.routeId)) : "";
    const text = typeof args.text === "string" ? args.text.trim() : "";
    // The page lists requests by one cause under Failures & retries, and by neither their kind nor a least duration.
    if (args.kind || args.minMs || args.minTtftMs || (args.cause && (routeId || text))) return null;
    const ctx = await viewContext({ ...args, period: args.period || (routeId ? "7d" : "today") }, toolCtx);
    if (args.cause) {
      const cause = causeNamed(args.cause);
      return cause && viewLink(ctx, { view: "anomalies", cause, records: "1" });
    }
    const sort = String(args.sort || "recent");
    const q = routeId || text;
    return viewLink(ctx, { view: "requests", mode: "records", sort: SORTS[sort] || sort, ...(q ? { q } : {}) });
  },
});

/* ------------------------------ Spend forecast ------------------------------ */

const SCOPES = ["all", "key", "account", "provider", "model"] as const;
const HORIZONS = ["day", "week", "month"] as const;
type Horizon = (typeof HORIZONS)[number];

/** Hours over which the burn rate is measured, back from now. */
const RATE_HOURS = [1, 6, 24, 168] as const;

/** Start and end of the current day, week (from Monday) or month of magpie's day clock, and the one before. */
function periodOf(horizon: Horizon, now: number, clock: Parameters<typeof dayStart>[1]) {
  const day = localDate(0, now, clock);
  let first = day;
  let next = addDays(day, 1);
  let prev = addDays(day, -1);
  if (horizon === "week") {
    first = addDays(day, -weekdayOf(day));
    next = addDays(first, 7);
    prev = addDays(first, -7);
  } else if (horizon === "month") {
    first = `${day.slice(0, 7)}-01`;
    next = `${addDays(first, 32).slice(0, 7)}-01`;
    prev = `${addDays(first, -1).slice(0, 7)}-01`;
  }
  return { start: dayStart(first, clock), end: dayStart(next, clock), prevStart: dayStart(prev, clock) };
}

/** The step's summary by horizon; marked with msg(). */
const FORECAST_SUMMARIES: Record<Horizon, string> = {
  day: msg("{spent} so far · about {projected} by the end of today"),
  week: msg("{spent} so far · about {projected} by the end of this week"),
  month: msg("{spent} so far · about {projected} by the end of this month"),
};

interface ForecastResult {
  horizon: Horizon;
  spentUsd: number | null;
  projection: { totalUsd: number | null; lowUsd: number | null; highUsd: number | null; basis: string };
  [field: string]: unknown;
}

const forecastSpend = defineReadTool({
  name: "forecast_spend",
  kind: "read",
  label: msg("Forecast spend"),
  schema: toolSchema(
    "forecast_spend",
    "Forecast estimated cost to the end of the current day, week (from Monday) or month on magpie's day clock, for all traffic or one gateway key, account, provider or model: spend so far, burn rates over the last 1h, 6h, 24h and 7 days, a projection (spent so far plus the 24h rate over the hours left, with a range from the slowest to the fastest of the 6h, 24h and 7-day rates), the previous whole period for comparison, and on the way the key limits (cost caps) and account quota windows expected to run out. Costs are magpie's estimates; requests without a known price add nothing. State the basis when you quote the projection.",
    {
      type: "object",
      properties: {
        scope: { type: "string", enum: SCOPES, description: "What to forecast, default all" },
        id: {
          type: "string",
          description:
            "With a scope other than all: the gateway key ID or name, the account (provider/email, or provider/alias as list_magpie_config's cliRef), the provider ID, or the model name",
        },
        horizon: { type: "string", enum: HORIZONS, description: "Period to project to the end of, default month" },
      },
    },
  ),
  async execute(args, toolCtx): Promise<ForecastResult | ToolError> {
    const { ledger } = toolCtx;
    const scope = String(args.scope || "all");
    const horizon = String(args.horizon || "month");
    if (!(SCOPES as readonly string[]).includes(scope))
      return { error: t("Unknown scope: {scope}. Use {values}", { scope, values: SCOPES.join(", ") }) };
    if (!(HORIZONS as readonly string[]).includes(horizon))
      return { error: t("Unknown horizon: {horizon}. Use {values}", { horizon, values: HORIZONS.join(", ") }) };
    const h = horizon as Horizon;
    const id = String(args.id ?? "").trim();
    if (scope !== "all" && !id) return { error: t("A forecast for one {scope} needs its id", { scope }) };
    // A key or an account is read as the other tools' filters read it: a key by name, an account by alias or reference.
    const filters: Record<string, string> = {};
    let named = id;
    if (scope !== "all") {
      const field = scope === "key" ? "callerKey" : scope;
      const byId = await filtersById({ [field]: formatFilterValue([id]) }, toolCtx);
      filters[field] = String(byId[field]);
      const resolved = onlyFilterValue(filters[field]);
      if (resolved && resolved !== id) named = `${id} (${resolved})`;
    }

    const now = Date.now();
    const { clock } = ledger;
    const p = periodOf(h, now, clock);
    const rateWins = RATE_HOURS.map((hours) => ({ start: now - hours * HOUR, end: now }));
    const sofar: TimeWindow = { start: p.start, end: now };
    const prev: TimeWindow = { start: p.prevStart, end: p.start };
    const tb = ledger.rowsFor([sofar, prev, ...rateWins]);
    const costOf = (w: TimeWindow) => total(select(tb, w, filters as Filters));
    const spent = costOf(sofar);
    const byRate = rateWins.map(costOf);
    const rates = Object.fromEntries(
      RATE_HOURS.map((hours, k) => [
        hours === 168 ? "last7d" : `last${hours}h`,
        { costUsd: round(byRate[k].cost, 4), perHourUsd: round(byRate[k].cost / hours, 4), requests: byRate[k].calls },
      ]),
    );
    const hoursLeft = Math.max(0, (p.end - now) / HOUR);
    const [, r6, r24, r7d] = RATE_HOURS.map((hours, k) => byRate[k].cost / hours);
    const projected = spent.cost + r24 * hoursLeft;
    const prevTotal = costOf(prev);
    const notes: string[] = [];
    if (ledger.oldest && ledger.oldest > localDate(0, p.prevStart, clock))
      notes.push(
        `The ledger's history starts ${ledger.oldest}, after the previous period began: rates and the previous period may be low.`,
      );
    if (spent.unpriced)
      notes.push(`${spent.unpriced} requests this period have no known price; their cost is not counted.`);
    if (r24 === 0 && spent.cost === 0)
      notes.push("No priced spend in the last 24 hours or this period for this scope; check the id with pivot_usage.");

    const out: ForecastResult = {
      scope,
      ...(scope === "all" ? {} : { id: named }),
      horizon: h,
      period: { start: localStamp(p.start, clock), end: localStamp(p.end, clock), hoursLeft: round(hoursLeft, 1) },
      spentUsd: round(spent.cost, 2),
      requests: spent.calls,
      burnRates: rates,
      projection: {
        totalUsd: round(projected, 2),
        lowUsd: round(spent.cost + Math.min(r6, r24, r7d) * hoursLeft, 2),
        highUsd: round(spent.cost + Math.max(r6, r24, r7d) * hoursLeft, 2),
        basis: `spent so far plus the last 24 hours' average of $${round(r24, 4)} per hour over the ${round(hoursLeft, 1)} hours left; low and high use the slowest and fastest of the 6h, 24h and 7-day averages. It assumes traffic goes on as it did.`,
      },
      previousPeriod: {
        start: localStamp(p.prevStart, clock),
        costUsd: round(prevTotal.cost, 2),
        changeVsProjectionPct: prevTotal.cost > 0 ? pctNum(projected / prevTotal.cost - 1) : null,
      },
    };

    // Caps on the way: key limits (with the admin key) and account quota windows, from the accounts view.
    if (scope === "all" || scope === "key" || scope === "account") {
      const ctx = await viewContext({ period: "today" }, toolCtx);
      const ac = await accounts(ctx);
      if (scope !== "account") {
        if (ac.keys) {
          const keyId = scope === "key" ? onlyFilterValue(filters.callerKey) : "";
          out.keyLimits = ac.keys
            .filter((k) => (keyId ? k.id === keyId : k.limits.some((l) => l.runsOutAt || l.spent)))
            .flatMap((k) =>
              k.limits
                .filter((l) => l.costLimit || l.tokenLimit)
                .map((l) => ({
                  key: k.name,
                  keyId: k.id,
                  period: l.period,
                  costUsd: round(l.cost, 2),
                  costLimitUsd: l.costLimit,
                  tokens: l.tokens,
                  tokenLimit: l.tokenLimit,
                  spent: l.spent || undefined,
                  resets: l.reset,
                  costPerHourUsd: round(l.costPerHour, 4),
                  runsOutAt: l.runsOutAt,
                  tokensRunOutAt: l.tokensRunOutAt,
                })),
            )
            .slice(0, 20);
        } else
          notes.push(
            "Gateway key limits were not read: that needs the plugin's admin key. Traffic without a gateway key has no key limit at all.",
          );
      }
      if (scope !== "key") {
        const acc = onlyFilterValue(filters.account).toLowerCase();
        out.quotaWindows = ac.accounts
          .filter((a) => (acc ? a.id.toLowerCase() === acc : a.windows.some((w) => w.etaAt)))
          .flatMap((a) =>
            a.windows
              .filter((w) => !w.textOnly && !w.unlimited && (acc || w.etaAt))
              .map((w) => ({
                account: a.alias || a.account,
                provider: a.provider,
                window: w.name,
                usedPct: w.used,
                resetsAt: w.resetsAt,
                limitHitAt: w.etaAt || null,
                stopsAccount: w.stops || undefined,
              })),
          )
          .slice(0, 20);
      }
    }
    if (notes.length) out.notes = notes;
    return out;
  },
  summarize: (res) =>
    t(FORECAST_SUMMARIES[res.horizon], {
      spent: `$${res.spentUsd ?? 0}`,
      projected: `$${res.projection.totalUsd ?? 0}`,
    }),
});

/** In the order of the schemas sent to the model, after READ_TOOL_SPECS. */
export const REQUEST_TOOL_SPECS: readonly ReadToolSpec[] = [findRequests, forecastSpend];
