// Shared extractor of the whole-page "in view" snapshot (no DOM dependency):
// - the page's floating AI dock shows it live as the "In view" preview and sends it with POST ai-chat;
// - the server calls it directly on the sandboxed-iframe navigation fallback (coai=1&run=1) or when the
//   client sent no snapshot, so every access path (desktop, web proxy, Cloudflare Access) gets the full context.
import {
  flatColumns,
  fmtChangeOf,
  listedRows,
  rowChange,
  rowsMatched,
  shareMode,
  shownCell,
  unmatchedReason,
} from "./analysisTable.ts";
import { DIM_NAMES, FILTERS, METRIC_NAMES, type Metric, RATIO_METRICS, VIEWS, type ViewId } from "./constants.ts";
import { filterCondition, filterText, filterValueName } from "./filters.ts";
import {
  fmtClock,
  fmtCompact,
  fmtCount,
  fmtMetric,
  fmtMoney,
  fmtMs,
  fmtPct,
  fmtRangeName,
  fmtUntil,
} from "./format.ts";
import { msg, t } from "./i18n.ts";
import type { FilterState } from "./types.ts";
import type {
  AccountsData,
  AnalysisData,
  AnalysisRow,
  AnomaliesData,
  FilterOptions,
  KeyLimitForecast,
  OverviewData,
  RequestsData,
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
  data?: ViewData;
  /** How the analysis page shows its cells: values, or shares of their row or column (its page-only `share` key). */
  share?: string | null;
}

export interface ViewportContext {
  view: string;
  viewName: string;
  label: string;
  pills: string[];
  summary: string;
  suggestions: ViewportSuggestion[];
}

const VIEW_NAMES: Record<string, string> = Object.fromEntries(VIEWS);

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

function headOf(state: ViewportInput) {
  const view = state.view || "overview";
  const viewName = t(VIEW_NAMES[view] || msg("Overview"));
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
    const nameOf = filterValueName(state.lists, k);
    activeFilters.push(filterCondition(t(DIM_NAMES[k]), value, nameOf));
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

function overviewSnapshot(d: OverviewData): ViewSnapshot {
  const lines: string[] = [];
  const k = d.kpi;
  const unpriced = k.unpriced ? t(", {n} unpriced requests not included", { n: fmtCount(k.unpriced) }) : "";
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
        "This month ({month}): {spent} so far; at {rate} a day over the last {days} days, about {projected} by its end",
        {
          month: p.month,
          spent: fmtMoney(p.spent),
          rate: fmtMoney(p.dailyRate),
          days: p.rateDays.toFixed(1),
          projected: fmtMoney(p.projected),
        },
      )}`,
    );
  }
  if (d.alerts.length) {
    lines.push(`\n${t("[Alerts at the top of the page]")}`);
    for (const a of d.alerts) lines.push(`- [${a.level}] ${a.text}`);
  }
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
        `- ${t("Accounts used: {items}", { items: open.accounts.slice(0, 6).map(costAndCalls).join(t("; ")) })}`,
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
        "Based on the overview data on screen, what is driving most of the cost, and why did it fluctuate vs. the previous period?",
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

function analysisSnapshot(d: AnalysisData, share?: string | null): ViewSnapshot {
  const lines: string[] = [];
  const metric = d.metric || "cost";
  const rowLabel = dimLabel(d, d.rowDim);
  const colLabel = dimLabel(d, d.colDim);
  const metricName = METRIC_NAMES[metric] ? t(METRIC_NAMES[metric]) : metric;
  const rowId = d.rowDim || "-";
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
        columns: cols.map((c) => c.name).join(" | "),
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
    for (const r of list.rows) {
      const cellPairs: string[] = [];
      for (const c of cols) {
        const st = r.cells[c.id];
        if (!st || (!st.calls && !st.cost && !st.rejected)) continue;
        const v = shownCell(d, r, c, mode);
        const val = mode === "value" ? fmtMetric(metric, v) : fmtPct(v);
        const extra =
          metric === "cost" && mode === "value" && st.calls ? t(" (requests: {n})", { n: fmtCount(st.calls) }) : "";
        cellPairs.push(`${c.name}=${val}${extra}`);
      }
      lines.push(
        `- ${t("{name} [total {total}{change}]: {cells}", {
          name: r.name,
          total: fmtMetric(metric, r.stat[metric]),
          change: changeText(r),
          cells: cellPairs.slice(0, 8).join(", ") || t("no requests"),
        })}`,
      );
    }
    const colTotals = cols
      .filter((c) => c.stat.cost || c.stat.calls)
      .map((c) => `${c.name}=${fmtMetric(metric, c.stat[metric])}`);
    if (colTotals.length) {
      lines.push(`- ${t("Column totals: {items}", { items: colTotals.join(" · ") })}`);
    }
  } else if (rows.length) {
    const [first, ...rest] = flatColumns(d);
    const list = listedRows(d, 20);
    const fig = (r: AnalysisRow, k: Metric) => `${t(METRIC_NAMES[k])} ${fmtMetric(k, r.stat[k])}`;
    lines.push(`\n${t("[Rows by {dim} ({rows})]", { dim: rowLabel, rows: listedNote(d, list) })}`);
    for (const r of list.rows) {
      lines.push(
        `- ${t("{name}: {first}{change} · {rest}", {
          name: r.name,
          first: fig(r, first),
          change: changeText(r),
          rest: rest.map((k) => fig(r, k)).join(" · "),
        })}`,
      );
    }
  }
  if (d.cell) {
    const c = d.cell;
    lines.push(
      `\n${t("[Selected pivot cell: {cell}]", { cell: `${c.rowName || c.row}${c.colName ? ` × ${c.colName}` : ""}` })}`,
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
        `- ${t("Accounts involved: {items}", { items: accountParts.slice(0, 6).map(costAndCalls).join(t("; ")) })}`,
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

function requestsSnapshot(d: RequestsData): ViewSnapshot {
  const lines: string[] = [];
  let suggestions: ViewportSuggestion[];
  const mode = d.mode;
  let modeLabel: string;
  switch (mode) {
    case "live":
      modeLabel = t("Live traffic & routing inspector");
      break;
    case "records":
      modeLabel = t("Request log");
      break;
    default:
      modeLabel = t("High-cost session ranking");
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
          `  · ${r.keyName || "-"} · ${r.model || "-"} · ${r.provider || ""}/${r.picked?.account || ""} · ${r.folder || ""} · ${t("elapsed {time}", { time: fmtMs(r.ms) })}`,
        );
      }
    }
    if (cds.length) {
      const items = cds
        .map((c) =>
          t("{account} (until {time} · {until})", {
            account: c.account,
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
          `  · ${fmtClock(r.time)} ${r.keyName || "-"} · ${r.model || "-"} → ${r.picked?.account || "-"} · status=${r.status || "-"} · prompt=${fmtCompact(r.prompt?.tokens)} ${r.folder ? `(${r.folder})` : ""}`,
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
      `\n${t("[High-cost sessions on this page (page {page}/{pages}, {total} total)]", {
        page: d.page || 1,
        pages: d.pages || 1,
        total: d.shownTotal ?? d.sessions.length,
      })}`,
    );
    for (const s of d.sessions.slice(0, 18)) {
      const folder = s.folder ? t(" | folder={folder}", { folder: s.folder }) : "";
      const stats = t("{cost} · turns {turns} · peak context {context} · tokens {tokens} · hit {hitRate}", {
        cost: fmtMoney(s.cost),
        turns: fmtCount(s.calls),
        context: fmtCompact(s.maxContext),
        tokens: fmtCompact(s.tokens),
        hitRate: fmtPct(s.hitRate),
      });
      const errors = s.errors ? t(" · failed {n}", { n: s.errors }) : "";
      lines.push(
        `- ${String(s.id).slice(0, 12)} | Key=${s.keyName} | ${s.topModel}${s.agent ? `/${s.agent}` : ""}${folder} | ${stats}${errors}`,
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
  } else {
    lines.push(
      `\n${t("[Request records on this page (page {page}/{pages}, {total} total)]", {
        page: d.page || 1,
        pages: d.pages || 1,
        total: d.shownTotal ?? d.records.length,
      })}`,
    );
    for (const r of d.records.slice(0, 18)) {
      const usage = t(
        "in {input}/out {output}/read {cacheRead}/write {cacheWrite} · TTFT {ttft}/total {ms} · status {status}",
        {
          input: fmtCompact(r.in),
          output: fmtCompact(r.out),
          cacheRead: fmtCompact(r.cr),
          cacheWrite: fmtCompact(r.cw),
          ttft: fmtMs(r.ttft),
          ms: fmtMs(r.ms),
          status: r.status || "-",
        },
      );
      lines.push(
        `- ${fmtClock(r.t)} | Key=${r.keyName} | ${r.model} | ${r.provider}${r.account ? `/${r.account}` : ""} | ${r.unpriced ? t("no price known") : fmtMoney(r.cost)} · ${usage}${r.message ? ` (${String(r.message).slice(0, 60)})` : ""}`,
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

function accountsSnapshot(d: AccountsData): ViewSnapshot {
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
    const name = `${a.alias || a.account}${a.alias && a.account && a.alias !== a.account ? `(${a.account})` : ""} [${a.providerName}${a.plan ? `/${a.plan}` : ""}]${stateTag}`;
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

function anomaliesSnapshot(d: AnomaliesData): ViewSnapshot {
  const lines: string[] = [];
  const cnt = d.counts;
  lines.push(
    `\n${t("[Failures and retries summary (current category: {kind})]", { kind: d.kind || "problems" })}`,
    `- ${t(
      "Needs attention {problems} (upstream failures {error}, rejected locally {rejected}), client cancellations {canceled}, retried {retried} (recovered {retriedOk})",
      {
        problems: fmtCount(cnt.problems),
        error: fmtCount(cnt.error),
        rejected: fmtCount(cnt.rejected),
        canceled: fmtCount(cnt.canceled),
        retried: fmtCount(cnt.retried),
        retriedOk: fmtCount(cnt.retriedOk),
      },
    )}`,
    `- ${t("Requests {requests} · tries sent upstream {tries} · failure rate {rate}", {
      requests: fmtCount(d.requests),
      tries: fmtCount(d.tries),
      rate: fmtPct(d.failureRate),
    })}`,
  );
  const groups = d.groups.slice(0, 15);
  if (groups.length) {
    lines.push(
      `\n${t("[Issue groups ({total} total, top {n} listed)]", { total: d.groupTotal || groups.length, n: groups.length })}`,
    );
    for (const g of groups) {
      const accs = g.accounts.top.map((a) => `${a.name}(${a.count})`).join(",");
      const keys = g.keys.top.map((k) => `${k.name}(${k.count})`).join(",");
      lines.push(
        `- [${g.kind}/${g.status || "-"}${g.active ? t("/active in the last 1h") : ""}] ${g.provider || "-"} · ${t("count {n}", { n: fmtCount(g.count) })} · ${String(g.message || "").slice(0, 100)}${accs ? t(" · accounts: {items}", { items: accs }) : ""}${keys ? ` · Key:${keys}` : ""}`,
      );
    }
  }
  if (d.group) {
    const sel = d.group;
    lines.push(
      `\n${t("[Expanded failure group details]")}`,
      `- [${sel.kind}/${sel.status || "-"}] ${sel.provider || "-"} · ${t("count {n}", { n: fmtCount(sel.count) })} · ${String(sel.message || "").slice(0, 160)}`,
    );
    if (sel.samples.length) {
      lines.push(
        `- ${t("Latest samples:")}\n` +
          sel.samples
            .slice(0, 3)
            .map(
              (s) =>
                `  · ${fmtClock(s.t)} Key=${s.keyName} ${s.model} ${s.provider}/${s.account} (${s.status}) ${String(s.message || "").slice(0, 100)}`,
            )
            .join("\n"),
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
      lines.push(
        `- ${fmtClock(ev.t)} [${ev.kind}/${ev.status || "-"}] Key=${ev.keyName} · ${ev.model} · ${ev.provider}${ev.account ? `/${ev.account}` : ""} · ${String(ev.message || "").slice(0, 90)}`,
      );
    }
  }
  const suggestions: ViewportSuggestion[] = [
    {
      title: t("Diagnose top errors on screen"),
      prompt: t(
        "Help me pinpoint the root causes of the active failures on screen first, distinguishing ignorable retries from real failures.",
      ),
    },
    {
      title: t("Propose immediate fix"),
      prompt: t(
        "For the highest-impact errors or local rejections right now, provide ready-to-apply configuration fix cards.",
      ),
    },
    {
      title: t("Check accounts/keys with most failures"),
      prompt: t("Which accounts or keys have most of these failures? Should I disable them or adjust fallback?"),
    },
  ];
  return { lines, suggestions };
}

/** The prompts offered on a view without data of its own, such as the AI view. */
function defaultSuggestions(): ViewportSuggestion[] {
  return [
    {
      title: t("Today's full checkup"),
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
const SNAPSHOTS: { [V in Exclude<ViewId, "ai">]: (d: ViewDataMap[V], share?: string | null) => ViewSnapshot } = {
  overview: overviewSnapshot,
  analysis: analysisSnapshot,
  requests: requestsSnapshot,
  accounts: accountsSnapshot,
  anomalies: anomaliesSnapshot,
};

/** The body of the view the input shows; null without its data or a writer for it. */
function snapshotOf(state: ViewportInput): ViewSnapshot | null {
  if (!state.data || !Object.hasOwn(SNAPSHOTS, state.view)) return null;
  // The data a page state or a built view carries is always that of the view it names.
  const write = SNAPSHOTS[state.view as keyof typeof SNAPSHOTS] as (d: ViewData, share?: string | null) => ViewSnapshot;
  return write(state.data, state.share);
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
