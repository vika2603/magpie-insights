import React, { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { ApiDim, FilterKey } from "../../shared/constants";
import { OTHER } from "../../shared/constants";
import { filterValueOf, optionsOf } from "../../shared/filters";
import { t } from "../../shared/i18n";
import type { FilterState, LoadedPage } from "../../shared/types";
import type { KeyBreakdownBrief, KeyDetail, NamedStat, SeriesBucket, SplitValue } from "../../shared/views";
import { accountLabel, dimName, dimTip, scopeTip } from "../accountNames";
import { AccountName } from "../components/AccountName";
import { type BarStackBucket, BarStackChart, TREND_METRIC_NAMES } from "../components/Charts";
import { SegGroup } from "../components/Controls";
import { ArrowIcon, ChevronIcon, ExpandCaret, SearchIcon } from "../components/Icons";
import { LimitWindow } from "../components/Meters";
import {
  Badge,
  BrandDot,
  Card,
  CardNote,
  CostDelta,
  ErrCount,
  type HideTipFn,
  HitRate,
  KindBadge,
  pressable,
  type ShowTipFn,
} from "../components/Primitives";
import { EmptyRow, PhoneFigs, SortTh, TableScroll, Th } from "../components/Table";
import { DIM_NAMES, TREND_DIMS } from "../constants";
import {
  fmtChange,
  fmtClock,
  fmtCompact,
  fmtCount,
  fmtMetric,
  fmtModelList,
  fmtMoney,
  fmtMs,
  fmtPct,
  fmtRangeName,
} from "../format";
import { type KeySort, type LocalUi, TREND_METRICS, type TrendMetric, type UrlChanges } from "../urlState";

/** A row of a ranking the trend can split by. */
type SplitRow = NamedStat & { extra?: string };

export interface OverviewViewProps {
  state: LoadedPage<"overview">;
  trendMetric: TrendMetric;
  trendDim: LocalUi["trendDim"];
  keySort: LocalUi["keySort"];
  onChangeTrend: (next: { metric?: TrendMetric; dim?: ApiDim }) => void;
  onChangeKeySort: (by: KeySort) => void;
  onDrillTime: (time: string, hourly: boolean) => void;
  onGo: (changes: UrlChanges) => void;
  /** Opens the list of the other dimensions to split the trend by (picker "trend"). */
  onOpenPicker: (name: string, btn: HTMLElement) => void;
  onOpenSettings: () => void;
  onShowTip: ShowTipFn;
  onHideTip: HideTipFn;
}

/** Days to one decimal: the month's days left and the projection's rate days are fractions of a day. */
const fmtDays = (n: number): string => String(Math.round(n * 10) / 10);

/** The values of one split in a series bucket; empty when the bucket has none. */
function splitOf(b: SeriesBucket, dim: string): Record<string, SplitValue> {
  const v = b[dim];
  return typeof v === "object" ? v : {};
}

function autoTrendDim(f: FilterState | undefined): ApiDim {
  if (f?.callerKey && !f.model) return "model";
  if (f?.model && !f.callerKey) return "callerKey";
  if (f?.provider && !f.account) return "account";
  if (f?.account && !f.callerKey) return "callerKey";
  if (f?.agent && !f.model) return "model";
  return "callerKey";
}

/** The trend ranking's hovered series. It has a store of its own, as the tooltip has (tooltip.tsx), so a hover
 *  re-renders only the chart and not the whole view. */
function seriesHoverStore() {
  let current: string | null = null;
  const listeners = new Set<() => void>();
  return {
    get: () => current,
    set(next: string | null) {
      if (next === current) return;
      current = next;
      for (const fn of listeners) fn();
    },
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
  };
}

function TrendChart({
  hover,
  ...props
}: { hover: ReturnType<typeof seriesHoverStore> } & React.ComponentProps<typeof BarStackChart>) {
  const highlight = useSyncExternalStore(hover.subscribe, hover.get);
  return <BarStackChart {...props} highlightSeries={highlight} />;
}

/** A label and its figure on one line: a tile's sub-line wraps between pairs, never inside one. */
function Kv({ label, bad, children }: { label: string; bad?: boolean; children: React.ReactNode }) {
  return (
    <span className="kv">
      {label} <strong className={bad ? "bad" : undefined}>{children}</strong>
    </span>
  );
}

function deltaText(now: number, prev: number, points = false): string {
  if (points) {
    return t("{delta} pp", { delta: `${now >= prev ? "+" : "−"}${(Math.abs(now - prev) * 100).toFixed(1)}` });
  }
  if (!prev) return now ? t("new") : "";
  return fmtChange((now - prev) / prev, 1);
}

export function OverviewView({
  state,
  trendMetric,
  trendDim,
  keySort,
  onChangeTrend,
  onChangeKeySort,
  onDrillTime,
  onGo,
  onOpenPicker,
  onOpenSettings,
  onShowTip,
  onHideTip,
}: OverviewViewProps) {
  const [keySearch, setKeySearch] = useState("");
  const [hover] = useState(seriesHoverStore);

  const d = state.data;
  const k = d.kpi;
  const c = d.compare;
  const commonDim = trendDim || autoTrendDim(state.filter);
  const curDim: FilterKey = d.trend?.dim || commonDim;

  const groupsOf = (dim: ApiDim): SplitRow[] =>
    ({
      callerKey: d.keys,
      model: d.models,
      provider: d.providers,
      account: d.accounts,
      agent: d.agents,
    })[dim];

  const { top, rest, slotOf, stacks, labelOf } = useMemo(() => {
    const baseOrder: string[] = d.trend ? [] : d.order[commonDim] || [];
    const list = d.trend?.items || groupsOf(commonDim);
    const ranked = list.filter((x) => x[trendMetric] > 0).sort((a, b) => b[trendMetric] - a[trendMetric]);
    const topItems = ranked.slice(0, 8);
    const slotMap = new Map<string, number>();
    const used = new Set<number>();
    for (const x of topItems) {
      const idx = baseOrder.indexOf(x.id);
      if (idx >= 0 && idx < 8 && !used.has(idx)) {
        slotMap.set(x.id, idx);
        used.add(idx);
      }
    }
    let nextSlot = 0;
    for (const x of topItems) {
      if (slotMap.has(x.id)) continue;
      while (used.has(nextSlot)) nextSlot++;
      slotMap.set(x.id, nextSlot);
      used.add(nextSlot);
    }

    const nameMap = new Map<string, string>(list.map((x) => [x.id, x.name]));
    for (const x of optionsOf(state.lists, curDim)) {
      if (!nameMap.has(x.id)) nameMap.set(x.id, x.name);
    }
    const labelFn = (id: string) => {
      if (id === OTHER) return t("Other");
      const name = nameMap.get(id) || id.slice(0, 8);
      return curDim === "account" ? accountLabel(id, name) : name;
    };

    const stackBuckets: BarStackBucket[] = d.buckets.map((b) => {
      const parts: { id: string; slot: number; v: number }[] = [];
      const split = splitOf(b, curDim);
      let sum = 0;
      for (const x of topItems) {
        const v = split[x.id]?.[trendMetric] || 0;
        if (v > 0) {
          parts.push({ id: x.id, slot: slotMap.get(x.id) ?? 0, v });
          sum += v;
        }
      }
      const other = Math.max(0, (b[trendMetric] || 0) - sum);
      if (other > (b[trendMetric] || 0) * 1e-6 && other > 0) {
        parts.push({ id: OTHER, slot: -1, v: other });
      }
      return { time: b.time, total: b[trendMetric] || 0, parts };
    });

    return {
      top: topItems,
      rest: ranked.slice(8),
      slotOf: slotMap,
      stacks: stackBuckets,
      labelOf: labelFn,
    };
  }, [d, commonDim, curDim, trendMetric, state.lists]);

  const totalTrendVal = d.kpi[trendMetric] || 0;
  const restTrendVal = rest.reduce((s, x) => s + x[trendMetric], d.trend?.rest[trendMetric] || 0);
  const restCount = rest.length + (d.trend?.rest.count || 0);
  const trendEmpty = !stacks.some((s) => s.total > 0);

  const vsPill = (
    now: number,
    prev: number | null | undefined,
    fmtPrev: string,
    opts: { points?: boolean; higherIsBetter?: boolean; neutral?: boolean; short?: string } = {},
  ) => {
    if (!c || prev === null || prev === undefined) return null;
    const text = deltaText(now, prev, Boolean(opts.points));
    if (!text) return null;
    const up = now > prev;
    let tone = "neutral";
    if (!opts.neutral && !(Math.abs(now - prev) < 1e-9)) {
      tone = up === Boolean(opts.higherIsBetter) ? "good" : "warn";
    }
    const vs = t("vs {label} ({prev})", { label: c.label, prev: fmtPrev });
    return (
      <div className="kpi-foot">
        <span className={`delta-pill ${tone}`}>{text}</span>
        <span className="kpi-vs" title={vs}>
          <span className="kpi-vs-full">{vs}</span>
          <span className="kpi-vs-short">{t("vs {prev}", { prev: opts.short || fmtPrev })}</span>
        </span>
      </div>
    );
  };
  // Every tile keeps its foot's line, compared or not, so the tiles' row is as tall whatever period is picked.
  const noFoot = <div className="kpi-foot" aria-hidden="true" />;

  // Gateway key table: sorting, search and row expansion are local so clicking a row does not reload and flash the whole page.
  const [openKeyId, setOpenKeyId] = useState<string>(() => d.open?.id || "");
  useEffect(() => {
    setOpenKeyId(d.open?.id || "");
  }, [d.open?.id, d.keys]);
  const days = d.days ?? 0;
  const hasExtraCol = Boolean(d.split) || days > 1.5;
  const keyColCount = hasExtraCol ? 10 : 9;
  const filteredKeys = useMemo(() => {
    const total = d.kpi.cost || 0;
    const q = keySearch.trim().toLowerCase();
    const rows = d.keys
      .filter((x) => !q || x.name.toLowerCase().includes(q))
      .map((x) => ({ ...x, share: total ? x.cost / total : 0 }));
    rows.sort((a, b) => {
      const va = a[keySort.by] ?? -1;
      const vb = b[keySort.by] ?? -1;
      return keySort.desc ? vb - va : va - vb;
    });
    return rows;
  }, [d.keys, d.kpi.cost, keySearch, keySort]);

  const eveningCost = (id: string) => {
    if (!d.split) return 0;
    const split = d.buckets.findIndex((b) => b.time.slice(11, 13) === "00");
    return d.buckets
      .slice(0, split < 0 ? d.buckets.length : split)
      .reduce((s, b) => s + (splitOf(b, "callerKey")[id]?.cost || 0), 0);
  };

  /** Column id, heading, and whether the table sorts by it. */
  /** Id, header, sort, and the full name where the header is a short one. */
  const keyCols: [string, string, KeySort | null, string?][] = [
    ["name", t("Gateway key"), null],
    ["cost", t("Cost"), "cost", t("Estimated cost")],
    ["share", t("Share"), "share"],
    ...(hasExtraCol
      ? ([
          d.split ? ["extra", t("Evening / late night"), null] : ["extra", t("Per day"), null, t("Avg daily cost")],
        ] as [string, string, null, string?][])
      : []),
    ["calls", t("Requests"), "calls"],
    ["avgCost", t("Cost/req"), "avgCost", t("Avg cost per request")],
    ["tokens", t("Tokens"), "tokens", t("Total tokens")],
    ["hitRate", t("Cache hit"), "hitRate"],
    ["errors", t("Failed"), "errors", t("Failed requests")],
    ["top", t("Model"), null, t("Primary model")],
  ];

  let costSub: React.ReactNode;
  if (d.split) {
    costSub = (
      <>
        <Kv label={t("Evening")}>{fmtMoney(d.split.evening)}</Kv> ·{" "}
        <Kv label={t("After midnight")}>{fmtMoney(d.split.night)}</Kv>
      </>
    );
  } else if (days > 1.5) {
    costSub = <Kv label={t("Daily avg")}>{fmtMoney(k.cost / days)}</Kv>;
  } else {
    costSub = <Kv label={t("Avg cost per request")}>{fmtMoney(k.avgCost)}</Kv>;
  }

  const alerts = d.alerts.length > 0 && (
    <div className="alerts">
      {d.alerts.map((a, idx) => (
        <button key={idx} type="button" className={`alert-item ${a.level}`} onClick={() => onGo({ ...a.to })}>
          {a.text}
          <ArrowIcon dir="right" />
        </button>
      ))}
    </div>
  );

  // A range without requests shows one message; the trend and tables would only repeat it.
  if (!k.calls && !k.rejected) {
    return (
      <>
        {alerts}
        <div className="kpis empty">
          <div className="empty-state">
            <b>{t("No requests in this time range")}</b>
            {t("Pick a longer range or clear the filters.")}
          </div>
        </div>
        {d.key && <KeyDetailSection keyDetail={d.key} onGo={onGo} onOpenSettings={onOpenSettings} />}
      </>
    );
  }

  const modelsShown = d.models.filter((x) => x.calls).slice(0, 20);
  const providersShown = d.providers.filter((x) => x.calls);

  return (
    <>
      {alerts}

      <div className="kpis">
        <Card className="kpi-card">
          <div className="kpi-value">{fmtMoney(k.cost)}</div>
          <div className="kpi-head">
            <span className="kpi-label">{t("Estimated cost")}</span>
            {d.month.projected > 0 && (
              <span
                className="faint"
                style={{ fontSize: 10.5 }}
                title={t(
                  "{spent} so far this month; the {left} days left at {rate} a day, the average of the last {days} days",
                  {
                    spent: fmtMoney(d.month.spent),
                    left: fmtDays(d.month.daysLeft),
                    rate: fmtMoney(d.month.dailyRate),
                    days: fmtDays(d.month.rateDays),
                  },
                )}
              >
                {t("Month-end ≈ {cost}", { cost: fmtMoney(d.month.projected) })}
              </span>
            )}
          </div>
          <div className="kpi-sub">{costSub}</div>
          {k.unpriced > 0 && (
            <div className="kpi-sub" style={{ marginTop: 3 }}>
              <span className="warn-text">{t("{n} unpriced excluded", { n: fmtCount(k.unpriced) })}</span>
            </div>
          )}
          {(c &&
            vsPill(k.cost, c.kpi.cost, fmtMoney(c.kpi.cost), {
              higherIsBetter: false,
              short: c.kpi.cost >= 1000 ? `$${fmtCompact(c.kpi.cost)}` : undefined,
            })) ||
            noFoot}
        </Card>

        <Card className="kpi-card">
          <div className="kpi-value">{fmtCount(k.calls)}</div>
          <div className="kpi-head">
            <span className="kpi-label">{t("Valid requests")}</span>
            <span className="faint" style={{ fontSize: 10.5 }}>
              {t("Active keys: {n}", {
                n: `${fmtCount(d.activeKeys)}${d.totalKeys ? `/${fmtCount(d.totalKeys)}` : ""}`,
              })}
            </span>
          </div>
          <div className="kpi-sub">
            <Kv label={t("Failed")} bad={k.errors > 0}>
              {fmtCount(k.errors)}
            </Kv>{" "}
            · <Kv label={t("Interrupted")}>{fmtCount(k.canceled)}</Kv> ·{" "}
            <Kv label={t("Retry")}>{fmtCount(k.retried)}</Kv>
            {k.retried > 0 && (
              <>
                {" · "}
                <span className="kv">{t("{n} answered", { n: fmtCount(k.retriedOk) })}</span>
              </>
            )}
            {" · "}
            <button
              type="button"
              className={`inline-link${k.rejected ? " warn-text" : ""}`}
              onClick={() => onGo({ view: "anomalies" })}
            >
              {t("Rejected: {n}", { n: fmtCount(k.rejected) })}
            </button>
          </div>
          {(c &&
            vsPill(k.calls, c.kpi.calls, fmtCount(c.kpi.calls), {
              neutral: true,
              short: c.kpi.calls >= 1000 ? fmtCompact(c.kpi.calls) : undefined,
            })) ||
            noFoot}
        </Card>

        <Card className="kpi-card">
          <div className="kpi-value">{fmtCompact(k.tokens)}</div>
          <div className="kpi-head">
            <span className="kpi-label">{t("Total tokens")}</span>
            {k.overheadShare !== null && (
              <span className="faint" style={{ fontSize: 10.5 }}>
                {t("System + tools {pct}", { pct: fmtPct(k.overheadShare, 0) })}
              </span>
            )}
          </div>
          <div className="kpi-sub">
            <Kv label={t("in")}>{fmtCompact(k.input)}</Kv> · <Kv label={t("out")}>{fmtCompact(k.output)}</Kv> ·{" "}
            <Kv label={t("Cache read")}>{fmtCompact(k.cacheRead)}</Kv> ·{" "}
            <Kv label={t("write")}>{fmtCompact(k.cacheWrite)}</Kv>
          </div>
          {d.bigWrite && (
            <div className="kpi-sub" style={{ marginTop: 3 }}>
              <Kv label={t("Peak cache write")}>{fmtCompact(d.bigWrite.tokens)}</Kv>
            </div>
          )}
          {(c && vsPill(k.tokens, c.kpi.tokens, fmtCompact(c.kpi.tokens), { neutral: true })) || noFoot}
        </Card>

        <Card className="kpi-card">
          <div className="kpi-value">
            <HitRate value={k.hitRate} />
          </div>
          <div className="kpi-head">
            <span className="kpi-label">{t("Cache hit rate")}</span>
            <button
              type="button"
              className="text kpi-link"
              title={t("Each model's cache hit rate, the lowest first")}
              onClick={() =>
                onGo({ view: "analysis", rows: "model", cols: "none", metric: "hitRate", sort: "total", cell: null })
              }
            >
              {t("By model")}
              <ArrowIcon dir="right" />
            </button>
          </div>
          <div className="kpi-sub">
            <span className="kv">{t("Cache read ÷ total input")}</span> ·{" "}
            <Kv label={t("Avg cost per request")}>{fmtMoney(k.avgCost)}</Kv>
          </div>
          {(c &&
            k.hitRate !== null &&
            c.kpi.hitRate !== null &&
            vsPill(k.hitRate, c.kpi.hitRate, fmtPct(c.kpi.hitRate), {
              points: true,
              higherIsBetter: true,
            })) ||
            noFoot}
        </Card>

        <Card className="kpi-card">
          <div className="kpi-value">{fmtMs(k.avgTtft)}</div>
          <div className="kpi-head">
            <span className="kpi-label">{t("TTFT")}</span>
            <span className="faint" style={{ fontSize: 10.5 }}>
              {t("Successful requests only")}
            </span>
          </div>
          <div className="kpi-sub">
            <Kv label={t("Avg duration")}>{fmtMs(k.avgMs)}</Kv> · <Kv label={t("Output")}>{fmtMetric("tps", k.tps)}</Kv>
          </div>
          <div className="kpi-sub" style={{ marginTop: 3 }}>
            <Kv label={t("TTFT p95")}>{fmtMs(k.p95Ttft)}</Kv> · <Kv label={t("Duration p95")}>{fmtMs(k.p95Ms)}</Kv>
          </div>
          {(c &&
            k.avgTtft !== null &&
            c.kpi.avgTtft !== null &&
            vsPill(k.avgTtft, c.kpi.avgTtft, fmtMs(c.kpi.avgTtft), { higherIsBetter: false })) ||
            noFoot}
        </Card>
      </div>

      <Card
        className="trend-card"
        head={
          <>
            <b>{t("Usage trend & breakdown")}</b>
            <CardNote
              text={t(
                "Click a bar to drill into that period; hover an item on the right to highlight its bar segments",
              )}
            />
            <span className="grow head-break" />
            <SegGroup
              items={TREND_METRICS.map((id) => [id, t(TREND_METRIC_NAMES[id])] as const)}
              current={trendMetric}
              onSelect={(v) => onChangeTrend({ metric: v })}
            />
            <SegGroup
              items={TREND_DIMS.map(([id, name]) => [id, t(name)] as const)}
              current={curDim}
              onSelect={(v) => onChangeTrend({ dim: v })}
            >
              <button
                type="button"
                className={`opt${d.trend ? " on" : ""}`}
                aria-pressed={Boolean(d.trend)}
                aria-haspopup="listbox"
                title={t("Break down by another dimension")}
                onMouseDown={(e) => e.stopPropagation()}
                onClick={(e) => onOpenPicker("trend", e.currentTarget)}
              >
                {d.trend ? t(DIM_NAMES[d.trend.dim]) : t("More")}
                <ChevronIcon />
              </button>
            </SegGroup>
          </>
        }
      >
        <div className={trendEmpty ? undefined : "trend-split"}>
          <div>
            <TrendChart
              id="trend"
              height={300}
              stacks={stacks}
              metric={trendMetric}
              hourly={d.bucket === "hour"}
              label={labelOf}
              drillable={d.buckets.length > 1}
              hover={hover}
              empty={k.calls ? t("No data") : t("No requests in this time range")}
              imageTitle={`${t("Usage trend & breakdown")} · ${fmtRangeName(state.filter)}`}
              onDrill={onDrillTime}
              onShowTip={onShowTip}
              onHideTip={onHideTip}
            />
          </div>
          {!trendEmpty && (
            <div className="ranking" id="trend-ranking" onMouseLeave={() => hover.set(null)}>
              {top.length === 0 ? (
                <span className="faint">{t("No data")}</span>
              ) : (
                <>
                  {top.map((x) => {
                    const slot = slotOf.get(x.id) ?? 0;
                    const val = x[trendMetric] || 0;
                    const share = totalTrendVal ? val / totalTrendVal : 0;
                    const seriesCol = `var(--s${slot + 1})`;
                    return (
                      <div
                        key={x.id}
                        className="quota"
                        data-series={x.id}
                        onMouseEnter={() => hover.set(x.id)}
                        onFocus={() => hover.set(x.id)}
                        onBlur={() => hover.set(null)}
                        {...pressable(() => onGo({ [curDim]: filterValueOf(x.id) }))}
                      >
                        <div
                          className="quota-labels"
                          title={`${fmtMoney(x.cost)} · ${t("{n} req", { n: fmtCount(x.calls) })} · ${fmtCompact(x.tokens)} ${t("Tokens")}${x.errors ? ` · ${t("Failed requests: {n}", { n: fmtCount(x.errors) })}` : ""}`}
                        >
                          <span
                            className="quota-name"
                            title={x.extra ? `${dimTip(curDim, x, true)} ${x.extra}` : dimTip(curDim, x)}
                          >
                            <i className="dot" style={{ background: seriesCol }} />
                            <span style={{ color: "var(--fg)", fontWeight: 500 }}>
                              {dimName(curDim, x, Boolean(x.extra))}
                            </span>
                            {x.extra && (
                              <>
                                {" "}
                                <span className="faint">{x.extra}</span>
                              </>
                            )}
                          </span>
                          <span className="quota-n">
                            {fmtMetric(trendMetric, val)} <span className="faint">{fmtPct(share, 0)}</span>
                          </span>
                        </div>
                        <div className="quota-track">
                          <i style={{ width: `${share * 100}%`, background: seriesCol }} />
                        </div>
                      </div>
                    );
                  })}
                  {restCount > 0 && restTrendVal > 0 && (
                    <div className="quota other" data-series={OTHER} onMouseEnter={() => hover.set(OTHER)}>
                      <div className="quota-labels">
                        <span className="quota-name">
                          <i className="dot" style={{ background: "var(--other)" }} />
                          {t("Other ({n})", { n: restCount })}
                        </span>
                        <span className="quota-n">
                          {fmtMetric(trendMetric, restTrendVal)}{" "}
                          <span className="faint">{fmtPct(totalTrendVal ? restTrendVal / totalTrendVal : 0, 0)}</span>
                        </span>
                      </div>
                      <div className="quota-track">
                        <i
                          style={{
                            width: `${(totalTrendVal ? restTrendVal / totalTrendVal : 0) * 100}%`,
                            background: "var(--other)",
                          }}
                        />
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </Card>

      {d.key ? (
        <KeyDetailSection keyDetail={d.key} onGo={onGo} onOpenSettings={onOpenSettings} />
      ) : (
        <Card
          head={
            <>
              <b>{t("Gateway key usage ranking")}</b>
              <CardNote
                id="key-count"
                text={t("{shown} / {total} · Click a row to expand details", {
                  shown: fmtCount(filteredKeys.length),
                  total: fmtCount(d.keys.length),
                })}
              />
              <span className="grow" />
              <label className="search-box">
                <SearchIcon />
                <input
                  type="search"
                  id="key-search"
                  placeholder={t("Search key name")}
                  value={keySearch}
                  onChange={(e) => setKeySearch(e.target.value)}
                />
              </label>
              {/* A phone shows the sorted column's header alone, which reverses the order; this picks the column. */}
              <SegGroup
                className="sortby phone-sort"
                label={t("Sort by")}
                items={keyCols.flatMap(([, name, sortBy]) => (sortBy ? [[sortBy, name] as const] : []))}
                current={keySort.by}
                onSelect={(by) => {
                  if (by !== keySort.by) onChangeKeySort(by);
                }}
              />
            </>
          }
        >
          <TableScroll className="phone-list">
            <table>
              <thead>
                <tr>
                  {keyCols.map(([id, name, sortBy, full]) => {
                    let cls: string | undefined = id === "name" || id === "top" ? undefined : "n";
                    if (id === "extra") cls = "n opt-col";
                    else if (id === "avgCost" || id === "tokens") cls = "n opt-col-sm";
                    if (id === keySort.by) cls = `${cls} phone-keep`;
                    return sortBy ? (
                      <SortTh
                        key={id}
                        className={cls}
                        label={name}
                        full={full}
                        active={keySort.by === sortBy}
                        desc={keySort.desc}
                        onSort={() => onChangeKeySort(sortBy)}
                      />
                    ) : (
                      <Th key={id} className={cls} label={name} full={full} />
                    );
                  })}
                </tr>
              </thead>
              <tbody id="key-tbody">
                {filteredKeys.length === 0 ? (
                  <EmptyRow cols={keyColCount}>{t("No matching gateway keys")}</EmptyRow>
                ) : (
                  filteredKeys.map((x) => {
                    const breakdown = d.keyBreakdowns?.[x.id] || (d.open?.id === x.id ? d.open : null);
                    const open = openKeyId === x.id && Boolean(breakdown);
                    const ev = eveningCost(x.id);
                    const extra = d.split ? `${fmtMoney(ev)} / ${fmtMoney(x.cost - ev)}` : fmtMoney(x.cost / days);
                    const keep = (id: KeySort) => (id === keySort.by ? " phone-keep" : "");
                    const figs: Record<string, React.ReactNode> = {
                      cost: fmtMoney(x.cost),
                      share: fmtPct(x.share),
                      extra,
                      calls: fmtCount(x.calls),
                      avgCost: fmtMoney(x.avgCost),
                      tokens: fmtCompact(x.tokens),
                      hitRate: <HitRate value={x.hitRate} />,
                      errors: <ErrCount n={x.errors} />,
                      top: x.topModel ? `${x.topModel.model} ${fmtPct(x.topModel.share, 0)}` : "—",
                    };
                    return (
                      <React.Fragment key={x.id}>
                        <tr
                          className={open ? "picked" : ""}
                          aria-expanded={open}
                          {...pressable(() => {
                            if (d.keyBreakdowns?.[x.id]) {
                              setOpenKeyId(open ? "" : x.id);
                            } else {
                              onGo({ open: open ? null : x.id });
                            }
                          })}
                        >
                          <td>
                            <span className="cell-name" title={x.name}>
                              <ExpandCaret open={open} />
                              {x.name}
                            </span>{" "}
                            {x.deleted && <Badge kind="off">{t("Deleted")}</Badge>}
                            {x.rejected > 0 && (
                              <>
                                {" "}
                                <Badge kind="off">{t("Rejected: {n}", { n: fmtCount(x.rejected) })}</Badge>
                              </>
                            )}
                          </td>
                          <td className={`n cost-strong${keep("cost")}`}>
                            {fmtMoney(x.cost)}
                            <CostDelta now={x.cost} prev={x.prevCost} />
                          </td>
                          <td className={`n share-cell${keep("share")}`}>
                            <div className="quota-track">
                              <i style={{ width: `${x.share * 100}%` }} />
                            </div>
                            {fmtPct(x.share)}
                          </td>
                          {hasExtraCol && <td className="n opt-col">{extra}</td>}
                          <td className={`n${keep("calls")}`}>{fmtCount(x.calls)}</td>
                          <td className={`n opt-col-sm${keep("avgCost")}`}>{fmtMoney(x.avgCost)}</td>
                          <td className={`n opt-col-sm${keep("tokens")}`}>{fmtCompact(x.tokens)}</td>
                          <td className={`n${keep("hitRate")}`}>
                            <HitRate value={x.hitRate} />
                          </td>
                          <td className={`n${keep("errors")}`}>
                            <ErrCount n={x.errors} />
                          </td>
                          <td>
                            {x.topModel ? (
                              <span className="cut">
                                <span
                                  className="brand-inline model-name"
                                  title={`${x.topModel.model} ${fmtPct(x.topModel.share, 0)}`}
                                >
                                  <BrandDot name={x.topModel.model} />
                                  <span className="mono">{x.topModel.model}</span>
                                  <span className="faint">{fmtPct(x.topModel.share, 0)}</span>
                                </span>
                              </span>
                            ) : (
                              <span className="zero-muted">—</span>
                            )}
                          </td>
                        </tr>
                        {open && breakdown && (
                          <tr className="sub">
                            <td colSpan={keyColCount}>
                              <KeyBreakdownPanel
                                breakdown={breakdown}
                                figs={
                                  <PhoneFigs
                                    items={keyCols
                                      .filter(([id]) => id !== "name" && id !== keySort.by)
                                      .map(([id, name]) => [name, figs[id], id === "top"])}
                                  />
                                }
                                onGo={onGo}
                              />
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })
                )}
              </tbody>
            </table>
          </TableScroll>
        </Card>
      )}

      <div className="cols">
        <Card
          head={
            <>
              <b>{t("Model")}</b>
              <CardNote text={t("Top 20 by cost; click a row to show only that model")} />
              <span className="grow" />
              <button
                type="button"
                className="text"
                onClick={() => onGo({ view: "requests", mode: "records", sort: "cost" })}
              >
                {t("View costliest requests")}
                <ArrowIcon dir="right" />
              </button>
            </>
          }
        >
          <TableScroll>
            <table>
              <thead>
                <tr>
                  <th>{t("Model")}</th>
                  <Th className="n" label={t("Cost")} full={t("Estimated cost")} />
                  <th className="n">{t("Requests")}</th>
                  <Th className="n opt-col-sm" label={t("Cost/req")} full={t("Avg cost per request")} />
                  <th className="n">{t("Tokens")}</th>
                  <th className="n">{t("Cache hit")}</th>
                  <Th className="n" label={t("Failed")} full={t("Failed requests")} />
                </tr>
              </thead>
              <tbody>
                {modelsShown.length === 0 ? (
                  <EmptyRow cols={7} hint={t("Pick a longer range or clear the filters.")}>
                    {t("No requests in this time range")}
                  </EmptyRow>
                ) : (
                  modelsShown.map((x) => (
                    <tr key={x.id} {...pressable(() => onGo({ model: filterValueOf(x.id) }))}>
                      <td className="mono cell-name">
                        <span className="cut">
                          <span className="clip model-name" title={x.name}>
                            {x.name}
                          </span>
                        </span>
                      </td>
                      <td className="n">
                        {fmtMoney(x.cost)}
                        <CostDelta now={x.cost} prev={x.prevCost} />
                      </td>
                      <td className="n">{fmtCount(x.calls)}</td>
                      <td className="n opt-col-sm">{fmtMoney(x.avgCost)}</td>
                      <td className="n">{fmtCompact(x.tokens)}</td>
                      <td className="n">{fmtPct(x.hitRate)}</td>
                      <td className="n">
                        <ErrCount n={x.errors} />
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </TableScroll>
        </Card>

        <Card
          head={
            <>
              <b>{t("Provider")}</b>
              <CardNote text={t("Click a row to show only that provider")} />
              <span className="grow" />
              <button type="button" className="text" onClick={() => onGo({ view: "requests", mode: "sessions" })}>
                {t("View high-cost sessions")}
                <ArrowIcon dir="right" />
              </button>
            </>
          }
        >
          <TableScroll>
            <table>
              <thead>
                <tr>
                  <th>{t("Provider")}</th>
                  <Th className="n" label={t("Cost")} full={t("Estimated cost")} />
                  <th className="n">{t("Requests")}</th>
                  <th className="n">{t("Tokens")}</th>
                  <Th className="n" label={t("Failed")} full={t("Failed requests")} />
                </tr>
              </thead>
              <tbody>
                {providersShown.length === 0 ? (
                  <EmptyRow cols={5} hint={t("Pick a longer range or clear the filters.")}>
                    {t("No requests in this time range")}
                  </EmptyRow>
                ) : (
                  providersShown.map((x) => (
                    <tr key={x.id} {...pressable(() => onGo({ provider: filterValueOf(x.id) }))}>
                      <td className="cell-name" title={x.name}>
                        {x.name}
                      </td>
                      <td className="n">{fmtMoney(x.cost)}</td>
                      <td className="n">{fmtCount(x.calls)}</td>
                      <td className="n">{fmtCompact(x.tokens)}</td>
                      <td className="n">
                        <ErrCount n={x.errors} />
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </TableScroll>
        </Card>
      </div>
    </>
  );
}

/** A key's first and last request in the reader's zone, as the page shows other times; dates alone over days. */
export function activeSpan(b: Pick<KeyBreakdownBrief, "bucket" | "first" | "last">): string {
  if (!b.first) return "—";
  const from = fmtClock(b.first);
  const to = fmtClock(b.last || b.first);
  if (b.bucket === "hour") {
    return t("{from}–{to}", { from, to: to.slice(0, 5) === from.slice(0, 5) ? to.slice(6) : to });
  }
  return t("{from} to {to}", { from: from.slice(0, 5), to: to.slice(0, 5) });
}

/** An open key's details: its row's other figures on a phone (`figs`), where it spent, and its models. */
function KeyBreakdownPanel({
  breakdown: b,
  figs,
  onGo,
}: {
  breakdown: KeyBreakdownBrief;
  figs: React.ReactNode;
  onGo: (changes: UrlChanges) => void;
}) {
  return (
    <div className="sub-panel">
      {figs}
      <div className="acct-stats first inline">
        <span>{t("Active hours: {span}", { span: activeSpan(b) })}</span>
        {b.providers.map((p) => (
          <span key={p.name} className="chip">
            {p.name} {fmtMoney(p.cost)} · {t("×{n}", { n: fmtCount(p.calls) })}
          </span>
        ))}
        {b.agents.length > 0 && (
          <span>
            {t("Agent: {list}", {
              list: b.agents
                .slice(0, 3)
                .map((p) => `${p.name} ${fmtPct(p.share, 0)}`)
                .join(t(", ")),
            })}
          </span>
        )}
        <span className="grow" />
        <button
          type="button"
          className="text"
          onClick={() => onGo({ view: "requests", callerKey: filterValueOf(b.id), open: null, mode: "sessions" })}
        >
          {t("View session details")}
        </button>
        <button
          type="button"
          className="text action"
          onClick={() => onGo({ callerKey: filterValueOf(b.id), open: null })}
        >
          {t("Filter by this key only")}
        </button>
      </div>
      <TableScroll>
        <table>
          <thead>
            <tr>
              <th>{t("Model")}</th>
              <Th className="n" label={t("Cost")} full={t("Estimated cost")} />
              <Th className="n" label={t("Share")} full={t("Share of this key")} />
              <th className="n">{t("Requests")}</th>
              <th className="n">{t("Tokens")}</th>
              <th className="n">{t("Cache hit")}</th>
              <Th className="n" label={t("Failed")} full={t("Failed requests")} />
            </tr>
          </thead>
          <tbody>
            {b.models.length ? (
              b.models.map((m) => (
                <tr
                  key={m.id}
                  {...pressable(() => onGo({ callerKey: filterValueOf(b.id), model: filterValueOf(m.id), open: null }))}
                >
                  <td className="mono cell-name">
                    <span className="cut">
                      <span className="clip model-name" title={m.name || m.id}>
                        {m.name || m.id}
                      </span>
                    </span>
                  </td>
                  <td className="n">{fmtMoney(m.cost)}</td>
                  <td className="n">{fmtPct(m.share)}</td>
                  <td className="n">{fmtCount(m.calls)}</td>
                  <td className="n">{fmtCompact(m.tokens)}</td>
                  <td className="n">{fmtPct(m.hitRate)}</td>
                  <td className="n">
                    <ErrCount n={m.errors} />
                  </td>
                </tr>
              ))
            ) : (
              <EmptyRow cols={7}>{t("No model breakdown")}</EmptyRow>
            )}
          </tbody>
        </table>
      </TableScroll>
    </div>
  );
}

function KeyDetailSection({
  keyDetail: k,
  onGo,
  onOpenSettings,
}: {
  keyDetail: KeyDetail;
  onGo: (changes: UrlChanges) => void;
  onOpenSettings: () => void;
}) {
  const cfg = k.config;
  const costLimits = cfg ? cfg.limits.filter((l) => l.costLimit) : [];

  let settingsBody: React.ReactNode;
  if (!k.hasAdmin) {
    settingsBody = (
      <div className="quota-reset">
        <span>
          {t("Configure an admin key to view limits and settings for this key.")}{" "}
          <button type="button" className="text action" onClick={onOpenSettings}>
            {t("Go to Settings")}
            <ArrowIcon dir="right" />
          </button>
        </span>
      </div>
    );
  } else if (k.configError) {
    settingsBody = <div className="bad">{t("Failed to read gateway keys: {error}", { error: k.configError })}</div>;
  } else if (!cfg) {
    settingsBody = (
      <div className="quota-reset">
        <span>{t("This key no longer exists in magpie (deleted); only historical usage remains.")}</span>
      </div>
    );
  } else {
    settingsBody = (
      <>
        <div className="subscription-account">
          <span className="user mono">{cfg.masked}</span>
          {cfg.off && <Badge kind="off">{t("Disabled")}</Badge>}
          {cfg.admin && <Badge kind="ctx">{t("Manageable")}</Badge>}
        </div>
        {costLimits.length > 0 ? (
          <div className="quota-windows">
            {costLimits.map((l, i) => (
              <LimitWindow key={i} limit={l} />
            ))}
          </div>
        ) : (
          <div className="quota-reset">
            <span>{t("No cost limit")}</span>
          </div>
        )}
        <div className="acct-stats">
          <span>
            <b>{fmtMoney(cfg.spend.today?.cost)}</b>
            {t("Today")}
          </span>
          <span>
            <b>{fmtMoney(cfg.spend.month?.cost)}</b>
            {t("This month")}
          </span>
          <span>
            <b>{fmtMoney(cfg.spend.total?.cost)}</b>
            {t("Cumulative")}
          </span>
          <span>
            <b>{cfg.maxConcurrency ?? "—"}</b>
            {t("Max concurrency")}
          </span>
        </div>
        <div className="quota-reset">
          <span title={scopeTip(cfg)}>
            {t("Available accounts: {list}", { list: cfg.accounts.length ? cfg.accounts.join(t(", ")) : t("All") })}
          </span>
        </div>
        <div className="quota-reset">
          <span>{t("Available models: {list}", { list: fmtModelList(cfg.models, t("All")) })}</span>
        </div>
      </>
    );
  }

  return (
    <>
      <div className="cols">
        <Card
          head={
            <>
              <b>{t("Accounts used")}</b>
              <CardNote text={t("Share reflects this key's cost on an account out of that account's total cost")} />
              <span className="grow" />
              <button type="button" className="text" onClick={() => onGo({ view: "requests", mode: "sessions" })}>
                {t("View sessions")}
                <ArrowIcon dir="right" />
              </button>
            </>
          }
        >
          <TableScroll>
            <table>
              <thead>
                <tr>
                  <th>{t("Account")}</th>
                  <th className="opt-col">{t("Provider")}</th>
                  <Th className="n" label={t("Cost")} full={t("Estimated cost")} />
                  <th className="n">{t("Share")}</th>
                  <th className="n">{t("Requests")}</th>
                  <Th className="n" label={t("Failed")} full={t("Failed requests")} />
                </tr>
              </thead>
              <tbody>
                {k.accounts.length ? (
                  k.accounts.map((a) => (
                    <tr
                      key={a.id}
                      {...pressable(() => onGo({ view: "accounts", account: filterValueOf(a.id), callerKey: null }))}
                    >
                      <td className="cell-name">
                        <AccountName id={a.id} raw={a.account} beside className="clip" />
                        <div className="narrow-only faint">{a.providerName}</div>
                      </td>
                      <td className="opt-col">{a.providerName}</td>
                      <td className="n">{fmtMoney(a.cost)}</td>
                      <td className="n share-cell">
                        <div className="quota-track">
                          <i
                            style={{
                              width: `${a.accountCost ? (a.cost / a.accountCost) * 100 : 0}%`,
                            }}
                          />
                        </div>
                        {fmtPct(a.accountCost ? a.cost / a.accountCost : 0)}
                      </td>
                      <td className="n">{fmtCount(a.calls)}</td>
                      <td className="n">
                        <ErrCount n={a.errors} />
                      </td>
                    </tr>
                  ))
                ) : (
                  <EmptyRow cols={6} hint={t("Pick a longer range or clear the filters.")}>
                    {t("No upstream accounts used in this time range")}
                  </EmptyRow>
                )}
              </tbody>
            </table>
          </TableScroll>
        </Card>

        <Card head={<b>{t("Settings & limits")}</b>}>{settingsBody}</Card>
      </div>

      {k.failedTotal > 0 && (
        <Card
          head={
            <>
              <b>{t("Recent failures")}</b>
              <CardNote text={t("{n} total", { n: fmtCount(k.failedTotal) })} />
              <span className="grow" />
              <button type="button" className="text" onClick={() => onGo({ view: "anomalies" })}>
                {t("View all")}
              </button>
            </>
          }
        >
          <TableScroll>
            <table>
              <tbody>
                {k.failed.map((e, idx) => (
                  <tr key={idx}>
                    <td className="n faint">{fmtClock(e.t)}</td>
                    <td>
                      <KindBadge kind={e.kind} />
                    </td>
                    <td className="n">{e.status || "—"}</td>
                    <td className="mono">
                      <span className="clip" title={e.model}>
                        {e.model}
                      </span>
                    </td>
                    <td>
                      <div className="msg">{e.message || <span className="faint">—</span>}</div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScroll>
        </Card>
      )}
    </>
  );
}
