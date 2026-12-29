// Shared extractor of the whole-page "in view" snapshot (no DOM dependency):
// - the page's floating AI dock shows it live as the "In view" preview and sends it with POST ai-chat;
// - the server calls it directly on the sandboxed-iframe navigation fallback (coai=1&run=1) or when the
//   client sent no snapshot, so every access path (desktop, web proxy, Cloudflare Access) gets the full context.
import { type AccountNames, accountForAi, listedForAi } from "./accountNames.ts";
import {
  flatColumns,
  fmtCausePart,
  fmtChangeOf,
  listedRows,
  ownIdOf,
  rowChange,
  rowDimOf,
  rowsMatched,
  rowsTo,
  shareMode,
  shownCell,
  unmatchedReason,
} from "./analysisTable.ts";
import {
  adviceText,
  attentionWho,
  CAUSES,
  closedText,
  countsText,
  failingText,
  impactText,
  itemWhenText,
  openIssuesText,
  requestsText,
} from "./causes.ts";
import {
  DEFAULT_VIEW,
  DIM_NAMES,
  type DimensionId,
  FILTERS,
  type FilterKey,
  METRIC_NAMES,
  type Metric,
  RATIO_METRICS,
  VIEW_NAMES,
  type ViewId,
} from "./constants.ts";
import { filterCondition, filterText, filterValueName } from "./filters.ts";
import { type ChecksAnswer, VERDICT_NAMES } from "./fingerprint.ts";
import {
  fmtChange,
  fmtClock,
  fmtCompact,
  fmtCount,
  fmtMetric,
  fmtMoney,
  fmtMs,
  fmtPct,
  fmtRangeName,
  fmtTtft,
  fmtUntil,
} from "./format.ts";
import { type HubData, type HubScope, type NeedItem, SPEND_DIMS } from "./hub.ts";
import { answeredByOtherText, eventText, needLink, needText } from "./hubText.ts";
import { t } from "./i18n.ts";
import { asksReader, threadNeeds } from "./needs.ts";
import { POOL_SAYS } from "./pools.ts";
import type { AiThreadSummary, FilterState } from "./types.ts";
import { splitText, usualRangeText, usualReading } from "./usualText.ts";
import type {
  AccountsData,
  AnalysisCauses,
  AnalysisData,
  AnalysisRow,
  FailuresData,
  FilterOptions,
  KeyLimitForecast,
  MonthProjection,
  RequestsData,
  UsageData,
  ViewData,
  ViewDataMap,
} from "./views.ts";

export interface ViewportSuggestion {
  title: string;
  prompt: string;
}

/** The parts of a page state the snapshot reads; the service passes a view it built, the page its state. */
export interface ViewportInput {
  view: string;
  filter?: FilterState;
  lists?: FilterOptions;
  /** Names of magpie's accounts, which name accounts by their alias. */
  names?: AccountNames;
  /** Names of the sessions and subagents the filters hold, by id. */
  named?: Record<string, string>;
  data?: ViewData;
  /** How the analysis page shows its cells: values, or shares of their row or column (its page-only `share` key). */
  share?: string | null;
  /** The AI threads, whose cards waiting for the user the hub lists among what needs them. */
  threads?: readonly AiThreadSummary[];
}

export interface ViewportContext {
  view: string;
  viewName: string;
  label: string;
  pills: string[];
  summary: string;
  suggestions: ViewportSuggestion[];
}

/** The data of `view` when the input shows that view. */
function dataOf<V extends ViewId>(state: ViewportInput, view: V): ViewDataMap[V] | undefined {
  // The data a page state or a built view carries is always that of the view it names.
  return state.view === view ? (state.data as ViewDataMap[V] | undefined) : undefined;
}

/** An average time with its 95th percentile when the view has it. */
function msWithP95(avg: number | null, p95: number | null | undefined): string {
  return p95 == null ? fmtMs(avg) : t("{avg} (p95 {p95})", { avg: fmtMs(avg), p95: fmtMs(p95) });
}

function dimLabel(d: AnalysisData, id: keyof AnalysisData["dims"] | ""): string {
  return id ? d.dims[id] : t("None");
}

/** A gateway key limit's cost and token use against the limit, with the forecast when it runs out before the reset. */
function limitText(l: KeyLimitForecast): string[] {
  const out: string[] = [];
  const pct = (used: number, limit: number) => `${Math.round((used / limit) * 100)}%`;
  const runsOut = (at: string | null) =>
    at ? t(", runs out {until} at this cycle's pace", { until: fmtUntil(at) }) : "";
  const spent = l.spent ? ` [${t("used up")}]` : "";
  if (l.costLimit) {
    out.push(
      `${l.period}: ${fmtMoney(l.cost)}/${fmtMoney(l.costLimit)} (${pct(l.cost, l.costLimit)})${spent}${runsOut(l.runsOutAt)}`,
    );
  }
  if (l.tokenLimit) {
    out.push(
      `${t("{limit} (tokens)", { limit: l.period })}: ${fmtCompact(l.tokens)}/${fmtCompact(l.tokenLimit)} (${pct(l.tokens, l.tokenLimit)})${spent}${runsOut(l.tokensRunOutAt)}`,
    );
  }
  return out;
}

/** "name $cost (requests: N)", the item format of breakdown lists. */
function costAndCalls(x: { name: string; cost: number; calls: number }): string {
  return t("{name} {cost} (requests: {calls})", {
    name: x.name,
    cost: fmtMoney(x.cost),
    calls: fmtCount(x.calls),
  });
}

/** Breakdown items of accounts, each named by its alias and a reference the AI can act on. */
const accountItems = <T extends { id: string; name: string }>(
  list: readonly T[],
  names: AccountNames | undefined,
): T[] => list.map((x) => ({ ...x, name: accountForAi(names, x.id, x.name) }));

function headOf(state: ViewportInput) {
  const view = state.view || DEFAULT_VIEW;
  const viewName = t(VIEW_NAMES[view] || VIEW_NAMES[DEFAULT_VIEW]);
  const f = state.filter;
  const rangeText = fmtRangeName(f);
  const pills: string[] = [viewName];
  if (dataOf(state, "requests")?.mode !== "live") {
    pills.push(rangeText);
  }
  const activeFilters: string[] = [];
  for (const k of FILTERS) {
    const value = f?.[k];
    if (!value) continue;
    const nameOf = filterValueName(state.lists, k, state.names, state.named);
    // The AI acts on an account by a reference, and on a session by its id, which their names alone do not give.
    const ownName = filterValueName(state.lists, k, null);
    let condition = nameOf;
    if (k === "account") condition = (id) => accountForAi(state.names, id, ownName(id));
    else if (state.named) condition = (id) => (state.named?.[id] ? `${nameOf(id)} (${id})` : nameOf(id));
    activeFilters.push(filterCondition(t(DIM_NAMES[k]), value, condition));
    if (pills.length < 5) pills.push(filterText(value, nameOf));
  }
  return { view, viewName, rangeText, pills, activeFilters };
}

/** Only the view's name and label, without the summary; enough while the AI dock is closed. */
export function viewportLabel(state: ViewportInput): ViewportContext {
  const { view, viewName, pills } = headOf(state);
  return { view, viewName, label: pills.join(" · "), pills, summary: "", suggestions: [] };
}

/** The lines a view adds to the snapshot after its head, and the prompts offered with it. */
interface ViewSnapshot {
  lines: string[];
  suggestions: ViewportSuggestion[];
}

/** The range the month's projection is worth, after the line that states it; "" without one. */
const monthRangeText = ({ range }: MonthProjection): string =>
  range
    ? t(" ({range}, where half of the projections made so for as many days ahead came true)", {
        range: usualRangeText("cost", range),
      })
    : "";

function usageSnapshot(d: UsageData, { names, filter }: ViewportInput): ViewSnapshot {
  const lines: string[] = [];
  const k = d.kpi;
  const unpriced = k.unpriced ? t(", {n} unpriced {n:request|requests} not included", { n: fmtCount(k.unpriced) }) : "";
  const overhead =
    k.overheadShare !== null && k.overheadShare !== undefined
      ? t(", system + tools share {share}", {
          share: fmtPct(k.overheadShare, 0),
        })
      : "";
  const bigWrite = d.bigWrite
    ? t(", largest single cache write {n}", {
        n: fmtCompact(d.bigWrite.tokens),
      })
    : "";
  lines.push(
    `\n${t("[Key KPIs]")}`,
    `- ${t("Estimated cost: {cost} (avg per request {avgCost}{unpriced})", { cost: fmtMoney(k.cost), avgCost: fmtMoney(k.avgCost), unpriced })}`,
    `- ${t(
      "Valid requests: {calls} (failed {errors}, interrupted {canceled}, retried {retried}, rejected locally {rejected}, active keys {keys})",
      {
        calls: fmtCount(k.calls),
        errors: fmtCount(k.errors),
        canceled: fmtCount(k.canceled),
        retried: fmtCount(k.retried),
        rejected: fmtCount(k.rejected),
        // Without an admin key the number of keys is unknown (null).
        keys:
          typeof d.totalKeys === "number"
            ? `${fmtCount(d.activeKeys)}/${fmtCount(d.totalKeys)}`
            : fmtCount(d.activeKeys),
      },
    )}`,
    `- ${t(
      "Total tokens: {tokens} (in {input} / out {output} / cache read {cacheRead} / cache write {cacheWrite}{overhead}{bigWrite})",
      {
        tokens: fmtCompact(k.tokens),
        input: fmtCompact(k.input),
        output: fmtCompact(k.output),
        cacheRead: fmtCompact(k.cacheRead),
        cacheWrite: fmtCompact(k.cacheWrite),
        overhead,
        bigWrite,
      },
    )}`,
    `- ${t("Cache hit rate: {hitRate} · TTFT: {ttft} (avg duration {avgMs}, output {tps})", {
      hitRate: fmtPct(k.hitRate),
      ttft: msWithP95(k.avgTtft, k.p95Ttft),
      avgMs: msWithP95(k.avgMs, k.p95Ms),
      tps: fmtMetric("tps", k.tps),
    })}`,
  );
  if (d.compare?.kpi) {
    lines.push(
      `- ${t("vs {label}: cost {cost}, requests {calls}, tokens {tokens}, hit rate {hitRate}, TTFT {ttft}", {
        label: d.compare.label,
        cost: fmtMoney(d.compare.kpi.cost),
        calls: fmtCount(d.compare.kpi.calls),
        tokens: fmtCompact(d.compare.kpi.tokens),
        hitRate: fmtPct(d.compare.kpi.hitRate),
        ttft: msWithP95(d.compare.kpi.avgTtft, d.compare.kpi.p95Ttft),
      })}`,
    );
  }
  if (d.month) {
    const p = d.month;
    lines.push(
      `- ${t(
        "This month ({month}): {spent} so far; at {rate} a day over the last {days} {days:day|days}, about {projected} by its end",
        {
          month: p.month,
          spent: fmtMoney(p.spent),
          rate: fmtMoney(p.dailyRate),
          days: p.rateDays.toFixed(1),
          projected: fmtMoney(p.projected),
        },
      )}${monthRangeText(p)}`,
    );
  }
  const models = d.models.map(({ id, name, cost }) => ({ id, name, value: cost }));
  const reading = usualReading(d, filter?.range, "cost", "model", models);
  if (reading) lines.push(`- ${t("Cost against the usual")}: ${[reading.main, ...reading.more].join(" ")}`);
  const split = splitText(d);
  if (split) lines.push(`- ${split}`);
  if (d.buckets.length) {
    const nonZero = d.buckets.filter((b) => (b.cost || 0) > 0 || (b.calls || 0) > 0);
    const peak = [...nonZero].sort((a, b) => (b.cost || 0) - (a.cost || 0)).slice(0, 5);
    if (peak.length) {
      lines.push(
        `\n${
          d.bucket === "hour"
            ? t("[Trend peaks (hourly; buckets with traffic: {n})]", {
                n: nonZero.length,
              })
            : t("[Trend peaks (daily; buckets with traffic: {n})]", {
                n: nonZero.length,
              })
        }`,
        ...peak.map(
          (b) =>
            `- ${t("{time}: {cost} · requests {calls} · {tokens} tok", {
              time: b.time,
              cost: fmtMoney(b.cost),
              calls: fmtCount(b.calls),
              tokens: fmtCompact(b.tokens),
            })}`,
        ),
      );
    }
  }
  if (d.keys.length) {
    lines.push(`\n${t("[Gateway key usage ranking ({n} total, top 15 listed)]", { n: d.keys.length })}`);
    for (const x of d.keys.slice(0, 15)) {
      const share = k.cost > 0 ? fmtPct(x.cost / k.cost) : "—";
      const delta =
        x.prevCost !== undefined && x.prevCost !== null
          ? t(", previous period {cost}", { cost: fmtMoney(x.prevCost) })
          : "";
      const topM = x.topModel
        ? t(", main model {model}({share})", {
            model: x.topModel.model,
            share: fmtPct(x.topModel.share, 0),
          })
        : "";
      const rejected = x.rejected ? t(" · rejected {n}", { n: fmtCount(x.rejected) }) : "";
      lines.push(
        `- ${t(
          "{name}: {cost} ({share} of total{delta}) · requests {calls} · avg {avgCost} · hit {hitRate} · failed {errors}{rejected}{mainModel}",
          {
            name: x.name,
            cost: fmtMoney(x.cost),
            share,
            delta,
            calls: fmtCount(x.calls),
            avgCost: fmtMoney(x.avgCost),
            hitRate: fmtPct(x.hitRate),
            errors: fmtCount(x.errors),
            rejected,
            mainModel: topM,
          },
        )}`,
      );
    }
  }
  const open = d.open;
  if (open?.id) {
    const name = d.keys.find((x) => x.id === open.id)?.name || open.id;
    lines.push(`\n${t("[Expanded key details: {name}]", { name })}`);
    if (open.models.length) {
      lines.push(
        `- ${t("Model breakdown: {items}", { items: open.models.slice(0, 6).map(costAndCalls).join(t("; ")) })}`,
      );
    }
    if (open.accounts.length) {
      lines.push(
        `- ${t("Accounts used: {items}", {
          items: accountItems(open.accounts.slice(0, 6), names).map(costAndCalls).join(t("; ")),
        })}`,
      );
    }
  }
  if (d.models.length) {
    lines.push(`\n${t("[Top 8 models by cost]")}`);
    lines.push(
      d.models
        .slice(0, 8)
        .map((m) => `${m.name} ${fmtMoney(m.cost)}`)
        .join(" · "),
    );
  }
  if (d.providers.length) {
    lines.push(
      t("[Cost by provider] {items}", {
        items: d.providers
          .slice(0, 8)
          .map((p) => `${p.name} ${fmtMoney(p.cost)}`)
          .join(" · "),
      }),
    );
  }
  const suggestions: ViewportSuggestion[] = [
    {
      title: t("Explain cost and fluctuations"),
      prompt: t(
        "Based on the usage data on screen, what is driving most of the cost, and why did it fluctuate vs. the previous period?",
      ),
    },
    {
      title: t("Spot inefficiencies"),
      prompt: t(
        "Look at the cache hit rate, failures, and local rejections on screen. What are the obvious areas to optimize?",
      ),
    },
    {
      title: t("Suggest limits for high-usage keys"),
      prompt: t("Based on the usage of the top gateway keys, help me evaluate a budget and limit plan."),
    },
  ];
  return { lines, suggestions };
}

/** Who an item or event of the hub is about, as the AI reads it: an account with a reference it can act on. */
const hubWhoForAi =
  (names: AccountNames | undefined) =>
  (scope: HubScope, model: string): string => {
    if (scope.kind === "account")
      return [scope.provider, accountForAi(names, scope.id, scope.name)].filter(Boolean).join(" · ");
    if (scope.kind === "key") return [t("Gateway key {name}", { name: scope.name }), model].filter(Boolean).join(" · ");
    return scope.name;
  };

const dimName = (dim: DimensionId): string => t(DIM_NAMES[dim]);

/** What made up a metric's change, each slice with the names of its dimensions and values. */
function causesText(
  metric: Metric,
  causes: AnalysisCauses,
  label: (dim: FilterKey) => string,
  name: (dim: string, x: { id: string; name: string }) => string,
): string {
  const items = causes.list.map((x) => {
    const slice = x.parts.map((p) => `${label(p.dim)} ${name(p.dim, p)}`).join(" · ");
    return `${slice} ${fmtCausePart(metric, causes, x.change)} (${fmtMetric(metric, x.before)} → ${fmtMetric(metric, x.now)})`;
  });
  return t("What made up the change of {change}: {items}", {
    change: fmtCausePart(metric, causes, causes.change),
    items: items.join(t("; ")),
  });
}

/** A change against the previous period, or "" without one. */
const changeOf = (now: number, prev: number | null | undefined): string => (prev ? fmtChange(now / prev - 1) : "");

function hubSnapshot(d: HubData, { filter, names, threads }: ViewportInput): ViewSnapshot {
  const lines: string[] = [];
  const range = fmtRangeName(filter);
  const who = hubWhoForAi(names);
  const now = Date.now();

  const health: string[] = [];
  if (!d.health.magpie.ok)
    health.push(
      t("Can't reach magpie: {error}. The figures below are from {time}.", {
        error: d.health.magpie.error,
        time: fmtClock(d.health.magpie.since),
      }),
    );
  if (health.length) lines.push(`\n${t("[Health]")} ${health.join(" · ")}`);

  const needs = [...d.needs, ...threadNeeds(threads)];
  const asking = needs.filter(asksReader);
  const rest = needs.filter((x) => !asksReader(x));
  const say = (x: NeedItem) => {
    const view = String(needLink(x).view);
    lines.push(`- ${needText(x, { names, now, who })} → ${t(VIEW_NAMES[view])}`);
  };
  lines.push(
    `\n${asking.length ? t("[Needs you now: {n}]", { n: asking.length }) : `[${t("Now")}] ${t("Nothing needs you right now")}`}`,
  );
  asking.forEach(say);
  if (rest.length) lines.push(t("[Not urgent: {n}]", { n: rest.length }));
  rest.forEach(say);
  if (d.needsLoad === "loading") lines.push(`- ${t("Reading account states…")}`);

  const n = d.now;
  const live =
    n.inFlight === 0 && n.lastAt
      ? t("Nothing in flight · last request {ago}", { ago: fmtClock(n.lastAt) })
      : [
          n.inFlight !== null && t("{n} {n:request|requests} in flight", { n: fmtCount(n.inFlight) }),
          t("{s} active {s:session|sessions} · ≈ {r} requests/min", { s: fmtCount(n.activeSessions), r: n.perMin }),
        ]
          .filter(Boolean)
          .join(" · ");
  lines.push(`${t("[Right now]")} ${live}`);

  const u = d.usage;
  const p = u.prev;
  lines.push(
    `${t("[Usage · {range}]", { range })} ${t(
      "cost {cost} · requests {calls} · tokens {tokens} · cache hit {hitRate}",
      {
        cost: fmtMoney(u.kpi.cost),
        calls: fmtCount(u.kpi.calls),
        tokens: fmtCompact(u.kpi.tokens),
        hitRate: fmtPct(u.kpi.hitRate),
      },
    )}`,
  );
  if (p)
    lines.push(
      `- ${t(
        "vs {label} ({cost}, {calls} {calls:request|requests}, {tokens} {tokens:token|tokens}): cost {costChange}, requests {callsChange}, tokens {tokensChange}",
        {
          label: p.label,
          cost: fmtMoney(p.cost),
          calls: fmtCount(p.calls),
          tokens: fmtCompact(p.tokens),
          costChange: changeOf(u.kpi.cost, p.cost) || "—",
          callsChange: changeOf(u.kpi.calls, p.calls) || "—",
          tokensChange: changeOf(u.kpi.tokens, p.tokens) || "—",
        },
      )}`,
    );
  lines.push(
    `- ${t(
      "This month ({month}): {spent} so far; at {rate} a day over the last {days} {days:day|days}, about {projected} by its end",
      {
        month: u.month.month,
        spent: fmtMoney(u.month.spent),
        rate: fmtMoney(u.month.dailyRate),
        days: u.month.rateDays.toFixed(1),
        projected: fmtMoney(u.month.projected),
      },
    )}${monthRangeText(u.month)}`,
  );
  if (u.kpi.unpriced)
    lines.push(`- ${t("{n} unpriced {n:request|requests} not counted", { n: fmtCount(u.kpi.unpriced) })}`);
  const peaks = u.trend
    .filter((b) => b.cost > 0)
    .sort((a, b) => b.cost - a.cost)
    .slice(0, 3)
    .map((b) => `${fmtClock(b.time)} ${fmtMoney(b.cost)}`);
  if (peaks.length) {
    const items = peaks.join(" · ");
    lines.push(
      `- ${u.bucket === "hour" ? t("Costliest hours: {items}", { items }) : t("Costliest days: {items}", { items })}`,
    );
  }

  if (d.causes?.list.length)
    lines.push(
      `- ${causesText("cost", d.causes, dimName, (dim, x) => (dim === "account" ? accountForAi(names, x.id, x.name) : x.name))}`,
    );
  for (const dim of SPEND_DIMS) {
    const { top, more, none } = d.spend[dim];
    if (!top.length) continue;
    const items = top.map((x) => `${x.name} ${fmtMoney(x.cost)}`);
    if (more) items.push(t("{n} more", { n: fmtCount(more) }));
    if (none) items.push(`${t("(none)")} ${fmtMoney(none)}`);
    lines.push(`- ${dimName(dim)}: ${items.join(" · ")}`);
  }

  const a = d.accounts;
  let accountsLine: string;
  if (a.load === "loading") accountsLine = t("Reading account states…");
  else if (a.load === "unavailable") accountsLine = `${t("Can't read magpie's account data")} ${a.error || ""}`.trim();
  else
    accountsLine = t("{on} on, {off} off, {cooling} cooling down, {n} {n:needs|need} attention", {
      on: a.on,
      off: a.off,
      cooling: a.cooling,
      n: a.attention,
    });
  lines.push(`${t("[Accounts · now]")} ${accountsLine}`);
  for (const b of a.bars) {
    const reset = b.resetsAt
      ? t(" (resets {time} · {until})", { time: fmtClock(b.resetsAt), until: fmtUntil(b.resetsAt) })
      : "";
    const name = who({ kind: "account", id: b.id, name: b.name, provider: b.provider }, "");
    lines.push(`- ${name}: ${t("{name} {used}% used{reset}", { name: b.window, used: b.used, reset })}`);
  }

  const f = d.failures;
  const figures = [requestsText(f.requests)];
  if (f.failed) figures.push(t("Failed {n} ({rate})", { n: fmtCount(f.failed), rate: fmtPct(f.rate, 2) }));
  if (f.blocked) figures.push(t("Blocked by magpie {n}", { n: fmtCount(f.blocked) }));
  if (!f.failed && !f.blocked) figures.push(t("No failures"));
  if (f.retriedOk) figures.push(t("Succeeded on retry {n}", { n: fmtCount(f.retriedOk) }));
  if (f.canceled) figures.push(t("Cancelled by the caller {n}", { n: fmtCount(f.canceled) }));
  if (f.prev) figures.push(t("failure rate {rate} in {label}", { rate: fmtPct(f.prev.rate, 2), label: f.prev.label }));
  lines.push(`${t("[Failures & retries · {range}]", { range })} ${figures.join(" · ")}`);
  if (f.topCause)
    lines.push(
      `- ${t("Most: {cause} · {counts}", {
        cause: t(CAUSES[f.topCause.cause].label),
        counts: countsText({ ...f.topCause, canceled: 0, rescued: 0 }),
      })}`,
    );
  if (f.answeredByOther) lines.push(`- ${answeredByOtherText(f.answeredByOther)}`);

  const se = d.sessions;
  const sessionParts = [t("{n} {n:session|sessions}", { n: fmtCount(se.count) })];
  const [costliest] = se.top;
  if (costliest)
    sessionParts.push(
      t("costliest {name} {cost} ({n} {n:request|requests})", {
        name: costliest.title || costliest.folder || costliest.agent || costliest.id.slice(0, 8),
        cost: fmtMoney(costliest.cost),
        n: fmtCount(costliest.calls),
      }),
    );
  if (se.noSession.calls)
    sessionParts.push(
      t("{n} {n:request|requests} without a session ID ({cost})", {
        n: fmtCount(se.noSession.calls),
        cost: fmtMoney(se.noSession.cost),
      }),
    );
  lines.push(`${t("[Sessions · {range}]", { range })} ${sessionParts.join(" · ")}`);

  const k = d.keys;
  let keysLine: string;
  if (k.load === "noAdmin") keysLine = t("Admin key not configured");
  else if (k.load === "loading") keysLine = t("Reading gateway keys…");
  else if (k.load === "unavailable") keysLine = t("Failed to read gateway keys: {error}", { error: k.error || "" });
  else {
    keysLine = t("{n} {n:key|keys} · {m} with limits", { n: k.total, m: k.limited });
    if (k.limited) keysLine += ` · ${k.near ? t("{n} near their limit", { n: k.near }) : t("none near its limit")}`;
  }
  lines.push(`${t("[Gateway keys · now]")} ${keysLine}`);
  for (const b of k.bars) {
    const amount = b.amount
      ? `${b.amount.tokens ? fmtCompact(b.amount.used) : fmtMoney(b.amount.used)}/${b.amount.tokens ? fmtCompact(b.amount.limit) : fmtMoney(b.amount.limit)} `
      : "";
    const runsOut = b.runsOutAt ? t(", runs out {until} at this cycle's pace", { until: fmtUntil(b.runsOutAt) }) : "";
    lines.push(`- ${b.name} ${b.window}: ${amount}(${Math.round(b.used)}%)${runsOut}`);
  }

  if (d.events.length) {
    lines.push(t("[Recent events]"));
    for (const e of d.events) lines.push(`- ${fmtClock(e.at)} ${eventText(e, { names, who })}`);
  }

  const suggestions: ViewportSuggestion[] = [
    {
      title: t("What should I handle first?"),
      prompt: t("From the items that need me now on screen, which should I handle first, and how?"),
    },
    {
      title: t("What changed recently?"),
      prompt: t("Explain the recent events on screen and whether any of them need action."),
    },
    {
      title: t("Accounts before they run out"),
      prompt: t("Which accounts or keys run out before they reset, and what can I do about it?"),
    },
  ];
  return { lines, suggestions };
}

/** What the listed rows of an analysis are, for the heading of their list. */
function listedNote(d: AnalysisData, list: ReturnType<typeof listedRows>): string {
  const n = d.rows.length;
  const k = list.rows.length;
  const metric = t(METRIC_NAMES[RATIO_METRICS.includes(d.metric) ? "cost" : d.metric]);
  if (list.kind === "all") return t("rows: {n}, all listed in time order", { n });
  if (list.kind === "top") return t("rows: {n}, top {k} by {metric} listed in time order", { n, k, metric });
  if (d.sort) return t("rows: {n}, first {k} in the order chosen listed", { n, k });
  return t("rows: {n}, top {k} by {metric} listed", { n, k, metric });
}

/** Rows under opened rows the snapshot of the analysis lists at most. */
const LEVEL_LINES = 60;

function analysisSnapshot(d: AnalysisData, { share, names }: ViewportInput): ViewSnapshot {
  const lines: string[] = [];
  const named = (dim: string, x: { id: string; name: string }): string =>
    dim === "account" ? accountForAi(names, x.id, x.name) : x.name;
  const metric = d.metric || "cost";
  const rowLabel = [d.rowDim, ...d.levels].map((x) => dimLabel(d, x)).join(" › ");
  const colLabel = dimLabel(d, d.colDim);
  const metricName = METRIC_NAMES[metric] ? t(METRIC_NAMES[metric]) : metric;
  // A ratio's row and column figures are its value over all their requests, not a sum.
  const ratio = RATIO_METRICS.includes(metric);
  const rowId = d.rowDim || "-";
  const rowName = (r: AnalysisRow) => named(rowDimOf(d, r), { id: ownIdOf(r), name: r.name });
  /** A line for each of `list` and, further in, for the rows opened under it, up to LEVEL_LINES of those in all. */
  let levelLines = LEVEL_LINES;
  const linesOf = (list: readonly AnalysisRow[], line: (r: AnalysisRow) => string, depth = 0): void => {
    for (const r of list) {
      if (depth && levelLines-- <= 0) return;
      lines.push(`${"  ".repeat(depth)}- ${line(r)}`);
      linesOf(d.children?.[r.id] ?? [], line, depth + 1);
    }
  };
  lines.push(
    `\n${t("[Pivot settings]")}`,
    `- ${
      d.colDim
        ? t("Row dimension: {row} ({rowId}) · column dimension: {col} ({colId}) · metric: {metric} ({metricId})", {
            row: rowLabel,
            rowId,
            col: colLabel,
            colId: d.colDim,
            metric: metricName,
            metricId: metric,
          })
        : t("Row dimension: {row} ({rowId}) · column dimension: {col} · metric: {metric} ({metricId})", {
            row: rowLabel,
            rowId,
            col: colLabel,
            metric: metricName,
            metricId: metric,
          })
    }`,
  );
  if (d.compare) {
    lines.push(
      `- ${t("Baseline for changes: {label} (overall {metric} then: {value})", {
        label: d.compare.label,
        metric: metricName,
        value: fmtMetric(metric, d.compare.total),
      })}`,
    );
    const note = unmatchedReason(d);
    if (note) lines.push(`- ${note}`);
  }
  if (d.causes?.list.length) {
    lines.push(`- ${causesText(metric, d.causes, (dim) => dimLabel(d, dim), named)}`);
  }
  const cols = d.columns;
  const rows = d.rows;
  if (d.total) {
    lines.push(
      `- ${t("Matrix total: cost {cost} · requests {calls} · tokens {tokens} · hit {hitRate} · TTFT {ttft}", {
        cost: fmtMoney(d.total.cost),
        calls: fmtCount(d.total.calls),
        tokens: fmtCompact(d.total.tokens),
        hitRate: fmtPct(d.total.hitRate),
        ttft: msWithP95(d.total.avgTtft, d.total.p95Ttft),
      })}`,
    );
  }
  // The rows and columns the table shows (analysisTable.ts), each row with its change as the table writes it.
  // Rows that do not line up with the baseline have no change: the note above says why, once.
  const changeText = (r: AnalysisRow) =>
    rowsMatched(d) ? t(", change {change}", { change: fmtChangeOf(metric, rowChange(d, r)) }) : "";
  if (cols.length && rows.length) {
    const mode = shareMode(d, share);
    const list = listedRows(d, 16);
    lines.push(
      `\n${t("[Pivot matrix (columns: {columns}; {rows})]", {
        columns: cols.map((c) => named(d.colDim, c)).join(" | "),
        rows: listedNote(d, list),
      })}`,
    );
    if (mode !== "value") {
      lines.push(
        `- ${
          mode === "row"
            ? t("Cells show their share of the row's {metric}", { metric: metricName })
            : t("Cells show their share of the column's {metric}", { metric: metricName })
        }`,
      );
    }
    linesOf(list.rows, (r) => {
      const cellPairs: string[] = [];
      for (const c of cols) {
        const st = r.cells[c.id];
        if (!st || (!st.calls && !st.cost && !st.rejected)) continue;
        const v = shownCell(d, r, c, mode);
        const val = mode === "value" ? fmtMetric(metric, v) : fmtPct(v);
        const extra =
          metric === "cost" && mode === "value" && st.calls ? t(" (requests: {n})", { n: fmtCount(st.calls) }) : "";
        cellPairs.push(`${named(d.colDim, c)}=${val}${extra}`);
      }
      const figures = {
        name: rowName(r),
        total: fmtMetric(metric, r.stat[metric]),
        change: changeText(r),
        cells: cellPairs.slice(0, 8).join(", ") || t("no requests"),
      };
      return ratio
        ? t("{name} [overall {total}{change}]: {cells}", figures)
        : t("{name} [total {total}{change}]: {cells}", figures);
    });
    const colTotals = cols
      .filter((c) => c.stat.cost || c.stat.calls)
      .map((c) => `${named(d.colDim, c)}=${fmtMetric(metric, c.stat[metric])}`);
    if (colTotals.length) {
      const items = colTotals.join(" · ");
      lines.push(`- ${ratio ? t("Overall by column: {items}", { items }) : t("Column totals: {items}", { items })}`);
    }
  } else if (rows.length) {
    const [first, ...rest] = flatColumns(d);
    const list = listedRows(d, 20);
    const fig = (r: AnalysisRow, k: Metric) => `${t(METRIC_NAMES[k])} ${fmtMetric(k, r.stat[k])}`;
    lines.push(`\n${t("[Rows by {dim} ({rows})]", { dim: rowLabel, rows: listedNote(d, list) })}`);
    linesOf(list.rows, (r) =>
      t("{name}: {first}{change} · {rest}", {
        name: rowName(r),
        first: fig(r, first),
        change: changeText(r),
        rest: rest.map((k) => fig(r, k)).join(" · "),
      }),
    );
  }
  if (d.cell) {
    const c = d.cell;
    const at = rowsTo(d, c.row).map(rowName).join(" › ") || c.rowName;
    const colName = c.colName ? named(d.colDim, { id: c.col ?? "", name: c.colName }) : "";
    lines.push(
      `\n${t("[Selected pivot cell: {cell}]", { cell: `${at}${colName ? ` × ${colName}` : ""}` })}`,
      `- ${t("Cost {cost} · requests {calls} · tokens {tokens} · hit {hitRate} · TTFT {ttft} · failed {errors}", {
        cost: fmtMoney(c.cost),
        calls: fmtCount(c.calls),
        tokens: fmtCompact(c.tokens),
        hitRate: fmtPct(c.hitRate),
        ttft: msWithP95(c.avgTtft, c.p95Ttft),
        errors: fmtCount(c.errors),
      })}`,
    );
    const accountParts = c.parts.account;
    if (accountParts?.length) {
      lines.push(
        `- ${t("Accounts involved: {items}", {
          items: accountItems(accountParts.slice(0, 6), names).map(costAndCalls).join(t("; ")),
        })}`,
      );
    }
  }
  const suggestions: ViewportSuggestion[] = [
    {
      title: t("Interpret current pivot distribution"),
      prompt: t(
        "Help me interpret this multidimensional pivot table on screen. Which combinations cost the most or look most anomalous?",
      ),
    },
    {
      title: t("Compare model cost efficiency"),
      prompt: t(
        "Based on each model's avg cost per request, cache hit rate, and latency in the current time range, suggest model selection optimizations.",
      ),
    },
    {
      title: t("Drill into most anomalous cell"),
      prompt: t(
        "Find the most notable anomalous combinations in the current pivot table and explain the causes with data.",
      ),
    },
  ];
  return { lines, suggestions };
}

/**
 * How many rows a paged table of the requests view holds on this page and in all, its page size, and how many of this
 * page's rows the snapshot lists. Every page before the last is full, so the page size follows from any page.
 */
/**
 * A title or a question, cut to the length of a name: what is longer the web tools' guard takes for conversation
 * (web/privacy.ts).
 */
const asName = (text: string): string => text.replace(/\s+/g, " ").slice(0, 39);

function pageRowsLine(d: RequestsData, onPage: number, listed: number): string {
  const total = d.shownTotal ?? onPage;
  const pages = d.pages || 1;
  const page = d.page || 1;
  if (pages <= 1)
    return `- ${t("Rows on this page: {rows}, all of them (one page); listed below: {listed}", { rows: onPage, listed })}`;
  const size = page < pages ? onPage : Math.round((total - onPage) / (pages - 1));
  return `- ${t(
    "Rows on this page: {rows} of {total} (page {page} of {pages}, {size} per page); listed below: {listed}",
    {
      rows: onPage,
      total,
      page,
      pages,
      size,
      listed,
    },
  )}`;
}

function requestsSnapshot(d: RequestsData, { names }: ViewportInput): ViewSnapshot {
  const lines: string[] = [];
  const account = (x: { account: string; accountId: string } | null | undefined): string =>
    x?.account ? accountForAi(names, x.accountId, x.account) : "";
  let suggestions: ViewportSuggestion[];
  const mode = d.mode;
  let modeLabel: string;
  switch (mode) {
    case "live":
      modeLabel = t("Live traffic");
      break;
    case "records":
      modeLabel = t("Request log");
      break;
    default:
      modeLabel = t("Sessions list");
  }
  lines.push(t("Current subview: {mode}", { mode: modeLabel }));
  if (d.search) lines.push(t("Search: {text}", { text: d.search }));
  if (d.kpi) {
    lines.push(
      `- ${t("Summary: cost {cost} · requests {calls} · sessions {sessions} · hit {hitRate} · TTFT {ttft}", {
        cost: fmtMoney(d.kpi.cost),
        calls: fmtCount(d.totalRecords ?? d.kpi.calls),
        sessions: fmtCount(d.sessionCount),
        hitRate: fmtPct(d.kpi.hitRate),
        ttft: msWithP95(d.kpi.avgTtft, d.kpi.p95Ttft),
      })}`,
    );
  }
  if (d.mode === "live") {
    const inF = d.live.inFlight;
    const cds = d.live.cooldowns;
    const routes = d.live.routes;
    lines.push(
      `\n${t(
        "[Live status] in flight: {inFlight} · accounts cooling down: {cooldowns} · recent routing samples: {routes}",
        {
          inFlight: inF.length,
          cooldowns: cds.length,
          routes: routes.length,
        },
      )}`,
    );
    if (inF.length) {
      lines.push(`- ${t("In-flight requests:")}`);
      for (const r of inF.slice(0, 10)) {
        lines.push(
          `  · ${r.keyName || "-"} · ${r.model || "-"} · ${r.provider || ""}/${account(r.picked)} · ${r.folder || ""} · ${t("elapsed {time}", { time: fmtMs(r.ms) })}`,
        );
      }
    }
    if (cds.length) {
      const items = cds
        .map((c) =>
          t("{account} (until {time} · {until})", {
            account: account(c),
            time: fmtClock(c.until),
            until: fmtUntil(c.until),
          }),
        )
        .join(t("; "));
      lines.push(`- ${t("Accounts cooling down: {items}", { items })}`);
    }
    if (routes.length) {
      lines.push(`- ${t("Recent routing samples (first 10):")}`);
      for (const r of routes.slice(0, 10)) {
        lines.push(
          `  · ${fmtClock(r.time)} ${r.keyName || "-"} · ${r.model || "-"} → ${account(r.picked) || "-"} · status=${r.status || "-"} · prompt=${fmtCompact(r.prompt?.tokens)} ${r.folder ? `(${r.folder})` : ""}`,
        );
      }
    }
    suggestions = [
      {
        title: t("Diagnose live routing"),
        prompt: t(
          "Look at the live traffic and account selection decisions on screen. Is there any routing skew, frequent queuing, or prompt bloat?",
        ),
      },
      {
        title: t("Check accounts cooling down"),
        prompt: t(
          "Explain why these accounts are currently cooling down. Should I adjust account groups or rate limits?",
        ),
      },
      {
        title: t("Inspect largest prompt breakdown"),
        prompt: t(
          "Use get_live_trace to break down the tools/memory/files share of the largest prompt and suggest ways to compress it.",
        ),
      },
    ];
  } else if (d.mode === "sessions") {
    lines.push(
      `\n${t("[Sessions on this page (page {page}/{pages}, {total} total)]", {
        page: d.page || 1,
        pages: d.pages || 1,
        total: d.shownTotal ?? d.sessions.length,
      })}`,
      pageRowsLine(d, d.sessions.length, Math.min(18, d.sessions.length)),
    );
    for (const s of d.sessions.slice(0, 18)) {
      const title = s.title ? ` | ${asName(s.title)}` : "";
      const folder = s.folder ? t(" | folder={folder}", { folder: s.folder }) : "";
      const stats = s.estimated
        ? t("not through the gateway · estimated from the transcript: {cost} · tokens {tokens}", {
            cost: fmtMoney(s.cost),
            tokens: fmtCompact(s.tokens),
          })
        : t("{cost} · turns {turns} · peak context {context} · tokens {tokens} · hit {hitRate}", {
            cost: fmtMoney(s.cost),
            turns: fmtCount(s.calls),
            context: fmtCompact(s.maxContext),
            tokens: fmtCompact(s.tokens),
            hitRate: fmtPct(s.hitRate),
          });
      const earlier = s.earlier ? t(" · before this range, last active {time}", { time: fmtClock(s.last) }) : "";
      const errors = s.errors ? t(" · failed {n}", { n: s.errors }) : "";
      lines.push(
        `- ${String(s.id).slice(0, 12)}${title} | Key=${s.keyName || "-"} | ${s.topModel}${s.agent ? `/${s.agent}` : ""}${folder} | ${stats}${errors}${earlier}`,
      );
    }
    suggestions = [
      {
        title: t("Break down top 3 high-cost sessions"),
        prompt: t(
          "Analyze why the top 3 high-cost sessions on screen cost so much. Can their context and cache usage be optimized?",
        ),
      },
      {
        title: t("Locate oversized context sources"),
        prompt: t(
          "Look at the sessions in the current list with oversized peak context. Should I compress context or switch models?",
        ),
      },
      {
        title: t("View usage by project folder"),
        prompt: t("Based on the project folders linked to sessions, summarize which projects consume the most quota."),
      },
    ];
  } else if (d.mode === "questions") {
    lines.push(
      `\n${t("[Questions on this page (page {page}/{pages}, {total} total)]", {
        page: d.page,
        pages: d.pages,
        total: d.shownTotal,
      })}`,
      pageRowsLine(d, d.questions.length, Math.min(18, d.questions.length)),
    );
    for (const q of d.questions.slice(0, 18)) {
      const folder = q.folder ? t(" | folder={folder}", { folder: q.folder }) : "";
      const figures = t("{cost} · {n} {n:request|requests} · peak context {context} · hit {hitRate} · {minutes} min", {
        cost: fmtMoney(q.cost),
        n: fmtCount(q.calls),
        context: fmtCompact(q.maxContext),
        hitRate: fmtPct(q.hitRate),
        minutes: Math.round(q.ms / 60_000),
      });
      lines.push(
        `- ${fmtClock(q.t)} | ${asName(q.text)} | session=${q.session}${q.title ? ` ${asName(q.title)}` : ""} | ${q.topModel}/${q.agent}${folder} | ${figures}`,
      );
    }
    suggestions = [
      {
        title: t("Explain the costliest questions"),
        prompt: t(
          "Why did the three costliest questions on screen cost so much: the number of requests, the size of the context, or cache misses? How could each have been asked for less?",
        ),
      },
      {
        title: t("Find questions a cheaper model could do"),
        prompt: t("Which of the questions on screen could a cheaper model have answered? Say why for each."),
      },
    ];
  } else {
    lines.push(
      `\n${t("[Request records on this page (page {page}/{pages}, {total} total)]", {
        page: d.page || 1,
        pages: d.pages || 1,
        total: d.shownTotal ?? d.records.length,
      })}`,
      pageRowsLine(d, d.records.length, Math.min(18, d.records.length)),
    );
    for (const r of d.records.slice(0, 18)) {
      const usage = t(
        "in {input}/out {output}/read {cacheRead}/write {cacheWrite} · TTFT {ttft}/total {ms} · status {status}",
        {
          input: fmtCompact(r.in),
          output: fmtCompact(r.out),
          cacheRead: fmtCompact(r.cr),
          cacheWrite: fmtCompact(r.cw),
          ttft: fmtTtft(r.ttft),
          ms: fmtMs(r.ms),
          status: r.status || "-",
        },
      );
      lines.push(
        `- ${fmtClock(r.t)} | Key=${r.keyName} | ${r.model} | ${r.provider}${r.account ? `/${account(r)}` : ""} | ${r.unpriced ? t("no price known") : fmtMoney(r.cost)} · ${usage}${r.message ? ` (${String(r.message).slice(0, 60)})` : ""}`,
      );
    }
    suggestions = [
      {
        title: t("Analyze filtered requests"),
        prompt: t(
          "Based on the individual request records currently filtered, find common patterns among slow, high-cost, or failed requests.",
        ),
      },
      {
        title: t("Check cache write anomalies"),
        prompt: t("Why is cache write high or the cache hit rate low across these requests?"),
      },
      {
        title: t("Summarize request patterns"),
        prompt: t(
          "Summarize the usage patterns of these requests under the current conditions and suggest optimizations.",
        ),
      },
    ];
  }
  return { lines, suggestions };
}

function accountsSnapshot(d: AccountsData, { names }: ViewportInput): ViewSnapshot {
  const lines: string[] = [];
  const accs = d.accounts;
  const tight = accs.filter((a) => (a.quota?.used ?? 0) >= 65 || a.cooldownUntil || a.recentErrors >= 3);
  lines.push(
    `\n${t("[Upstream accounts ({n} total, {tight} under pressure, warned or erroring)]", {
      n: accs.length,
      tight: tight.length,
    })}`,
  );
  for (const a of accs) {
    let stateTag = "";
    if (a.state === "removed") stateTag = `[${t("Removed")}]`;
    else if (a.state === "disabled") stateTag = `[${t("Disabled")}]`;
    let qStr: string;
    if (a.quota) {
      qStr = t("{name} {used}% used{reset}", {
        name: a.quota.name,
        used: a.quota.used,
        reset: a.quota.resetsAt
          ? t(" (resets {time} · {until})", { time: fmtClock(a.quota.resetsAt), until: fmtUntil(a.quota.resetsAt) })
          : "",
      });
    } else if (a.balance) {
      qStr = t("Balance: {balance}", { balance: a.balance });
    } else {
      qStr = t("No quota window");
    }
    const cdStr = a.cooldownUntil
      ? t(" · cooling down until {time} · {until}", {
          time: fmtClock(a.cooldownUntil),
          until: fmtUntil(a.cooldownUntil),
        })
      : "";
    const errStr = a.recentErrors ? t(" · errors in the last 1h: {n}", { n: a.recentErrors }) : "";
    const shares = a.byKey.length
      ? t(" · key attribution: {items}", {
          items: a.byKey
            .slice(0, 4)
            .map((k) => `${k.name}(${fmtPct(k.share, 0)})`)
            .join(","),
        })
      : "";
    const name = `${listedForAi(names, a)} [${a.providerName}${a.plan ? `/${a.plan}` : ""}]${stateTag}`;
    lines.push(
      `- ${t(
        "{account}: cost {cost} · requests {calls} · hit {hitRate} · failed {errors} · {quota}{cooldown}{recentErrors}{keyShares}",
        {
          account: name,
          cost:
            a.prevCost === null || a.prevCost === undefined
              ? fmtMoney(a.cost)
              : fmtMoney(a.cost) + t(", previous period {cost}", { cost: fmtMoney(a.prevCost) }),
          calls: fmtCount(a.calls),
          hitRate: fmtPct(a.hitRate),
          errors: fmtCount(a.errors),
          quota: qStr,
          cooldown: cdStr,
          recentErrors: errStr,
          keyShares: shares,
        },
      )}`,
    );
  }
  if (d.pools.length) {
    lines.push(`\n${t("[Whether each provider's accounts fit their load, at list price]")}`);
    for (const p of d.pools)
      lines.push(
        `- ${t(
          "{provider}, {n} {n:account|accounts}: {verdict} · over the last {days} days {used} a day used, {left} a day lapsed unused, all used up at once for {hours} h",
          {
            provider: p.name,
            n: p.accounts,
            verdict: t(POOL_SAYS[p.verdict]),
            days: Math.round(p.days),
            used: fmtMoney(p.used),
            left: fmtMoney(p.left),
            hours: p.outHours.toFixed(1),
          },
        )}`,
      );
  }
  const keys = d.keys || [];
  if (keys.length) {
    lines.push(`\n${t("[Gateway key limits and usage ({n} total)]", { n: keys.length })}`);
    for (const k of keys.slice(0, 15)) {
      const lims = k.limits.flatMap(limitText);
      lines.push(
        `- ${t("{name}: this period {cost}, requests {calls} · {limits}", {
          name: `${k.name}${k.off ? `[${t("Disabled")}]` : ""}`,
          cost: fmtMoney(k.periodCost),
          calls: fmtCount(k.periodCalls),
          limits: lims.length ? lims.join(t("; ")) : t("No limit"),
        })}`,
      );
    }
  }
  const idle = d.idle;
  if (idle.length) {
    lines.push(
      `\n${t("[Keys with no requests in this period ({n})] {items}", {
        n: idle.length,
        items: idle
          .slice(0, 15)
          .map((x) => `${x.name}${x.off ? `[${t("Disabled")}]` : ""}`)
          .join(t(", ")),
      })}`,
    );
  }
  const suggestions: ViewportSuggestion[] = [
    {
      title: t("Plan traffic split for near-limit accounts"),
      prompt: t(
        "Look at the quota levels and key attribution for the accounts on screen, and design a traffic-splitting or window limit plan for accounts nearing their limits.",
      ),
    },
    {
      title: t("Troubleshoot error/cooldown accounts"),
      prompt: t("Analyze accounts with errors in the last 1h or currently cooling down. How should I handle them?"),
    },
    {
      title: t("Check limits and idle keys"),
      prompt: t("Also check for gateway keys with tight limits or zero requests in this period."),
    },
  ];
  return { lines, suggestions };
}

function anomaliesSnapshot(d: FailuresData, { filter, names }: ViewportInput): ViewSnapshot {
  const lines: string[] = [];
  // An account with a reference the AI can act on.
  const who = (a: FailuresData["now"]["open"][number]): string =>
    a.scope.kind === "account"
      ? [a.scope.provider, accountForAi(names, a.scope.id, a.scope.name)].filter(Boolean).join(" · ")
      : attentionWho(a, names);
  const { open, resolved } = d.now;
  const n = open.length;
  let head = t("Nothing needs you right now");
  if (n) head = t("{n} {n:thing needs|things need} you", { n });
  lines.push(`\n[${t("Now")}] ${head}`);
  for (const a of open) {
    lines.push(
      `- ${who(a)} · ${t(CAUSES[a.cause].label)} · ${itemWhenText(a, { dateToday: true })} · ${impactText(a)}${
        a.ongoing ? ` · ${t("Still happening")}` : ""
      } · ${t(CAUSES[a.cause].action)}`,
    );
  }
  if (resolved.length) {
    lines.push(`- ${t("Resolved recently: {n}", { n: resolved.length })}`);
    for (const a of resolved)
      lines.push(`  · ${who(a)} ${t(CAUSES[a.cause].label)} · ${closedText(a, fmtClock(a.last))}`);
  }
  const h = d.health;
  const figures = [requestsText(h.requests)];
  if (h.failed) figures.push(t("Failed {n} ({rate})", { n: fmtCount(h.failed), rate: fmtPct(h.failureRate, 2) }));
  if (h.blocked) figures.push(t("Blocked by magpie {n}", { n: fmtCount(h.blocked) }));
  if (!h.failed && !h.blocked) figures.push(t("No failures"), ...(open.length ? [openIssuesText(open)] : []));
  if (h.retriedOk) figures.push(t("Succeeded on retry {n}", { n: fmtCount(h.retriedOk) }));
  if (h.canceled) figures.push(t("Cancelled by the caller {n}", { n: fmtCount(h.canceled) }));
  lines.push(`\n[${t("Overall · {range}", { range: fmtRangeName(filter) })}]`, `- ${figures.join(" · ")}`);
  if (d.causes.length) {
    lines.push(`\n[${t("By cause")}]`);
    for (const g of d.causes) {
      const top = g.messages[0]?.message || "";
      const failing = failingText(
        open.filter((a) => g.failing.includes(a.id)),
        names,
      );
      lines.push(
        `- ${t(CAUSES[g.cause].label)} [${adviceText(g.advice, g.openItems)}]${failing ? ` · ${failing}` : ""} · ${countsText(g)} · ${fmtClock(g.last)}${
          top ? ` · ${top.slice(0, 100)}` : ""
        }`,
      );
    }
  }
  if (d.events.length) {
    lines.push(
      `\n${
        d.records
          ? t("[Recent failure events on this page (first 8)]")
          : t("[Newest failure events (first 8), not on screen while the page's records are folded]")
      }`,
    );
    for (const ev of d.events.slice(0, 8)) {
      const cause = ev.cause ? t(CAUSES[ev.cause].label) : "";
      lines.push(
        `- ${fmtClock(ev.t)} [${cause}/${ev.status || "-"}] Key=${ev.keyName} · ${ev.model} · ${ev.provider}${ev.account ? `/${accountForAi(names, ev.accountId, ev.account)}` : ""} · ${String(ev.message || "").slice(0, 90)}`,
      );
    }
  }
  const suggestions: ViewportSuggestion[] = [
    {
      title: t("Diagnose top errors on screen"),
      prompt: t(
        "Help me pinpoint the root causes of the failures on screen, starting with what needs me now, and tell me which of them need no action.",
      ),
    },
    {
      title: t("Propose immediate fix"),
      prompt: t("For the accounts and keys that need me now, provide ready-to-apply configuration fix cards."),
    },
    {
      title: t("Check accounts/keys with most failures"),
      prompt: t("Which accounts or keys have most of these failures? Should I disable them or adjust fallback?"),
    },
  ];
  return { lines, suggestions };
}

/** The newest checks, an account a line. */
function checksSnapshot(d: ChecksAnswer, { names }: ViewportInput): ViewSnapshot {
  const lines = d.checks.slice(0, 20).map((c) => {
    const a = d.accounts.find((x) => x.pin === c.account);
    const account = a ? `${a.provider} · ${accountForAi(names, a.account, a.name)}` : c.account;
    const told = (c.reading?.candidates ?? [])
      .slice(0, 3)
      .map((x) => `${x.name} ${fmtPct(x.confidence, 0)}`)
      .join(", ");
    const outcome = c.reading ? t(VERDICT_NAMES[c.reading.verdict]) : c.error || c.state;
    return `- ${fmtClock(c.at)} · ${c.model} · ${account} · ${c.detector}: ${outcome}${told ? ` (${told})` : ""}`;
  });
  return { lines: [`[${t("Model checks")}]`, ...(lines.length ? lines : [`- ${t("None")}`])], suggestions: [] };
}

/** The prompts offered on a view without data of its own, such as the AI view. */
function defaultSuggestions(): ViewportSuggestion[] {
  return [
    {
      title: t("What needs attention today?"),
      prompt: t("Run a full check for today: cost anomalies, accounts nearing their limits, and active failures."),
    },
    {
      title: t("Check live routing status"),
      prompt: t("Check in-flight live requests, accounts cooling down, and recent routing decisions."),
    },
    {
      title: t("Evaluate limits for high-usage keys"),
      prompt: t("Check today's highest-usage gateway keys that have no limits set, and suggest limits for them."),
    },
  ];
}

/** Writers of the snapshot body by view; the AI view has none. */
const SNAPSHOTS: { [V in Exclude<ViewId, "ai">]: (d: ViewDataMap[V], input: ViewportInput) => ViewSnapshot } = {
  overview: hubSnapshot,
  usage: usageSnapshot,
  analysis: analysisSnapshot,
  requests: requestsSnapshot,
  accounts: accountsSnapshot,
  anomalies: anomaliesSnapshot,
  checks: checksSnapshot,
};

/** The body of the view the input shows; null without its data or a writer for it. */
function snapshotOf(state: ViewportInput): ViewSnapshot | null {
  if (!state.data || !Object.hasOwn(SNAPSHOTS, state.view)) return null;
  // The data a page state or a built view carries is always that of the view it names.
  const write = SNAPSHOTS[state.view as keyof typeof SNAPSHOTS] as (d: ViewData, input: ViewportInput) => ViewSnapshot;
  return write(state.data, state);
}

export function buildViewportContext(state: ViewportInput): ViewportContext {
  const { view, viewName, rangeText, pills, activeFilters } = headOf(state);
  const lines: string[] = [
    t("Current page: {name} (view={view})", { name: viewName, view }),
    t("Time range: {range}", { range: rangeText }),
    activeFilters.length
      ? t("Active filters: {filters}", { filters: activeFilters.join(t(", ")) })
      : t("Active filters: none (global scope)"),
  ];
  const body = snapshotOf(state);
  if (body) lines.push(...body.lines);
  return {
    view,
    viewName,
    label: pills.join(" · "),
    pills,
    summary: lines.join("\n").slice(0, 7500),
    suggestions: body ? body.suggestions : defaultSuggestions(),
  };
}
