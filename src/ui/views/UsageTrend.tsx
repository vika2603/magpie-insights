// Usage's trend: its metric over the range as stacked bars split by a dimension, over what is usual for each hour or day
// (server/views/usual.ts), with how the range compares in words and the split's values ranked beside it.
import type React from "react";
import { useMemo, useState, useSyncExternalStore } from "react";
import type { ApiDim, FilterKey } from "../../shared/constants";
import { OTHER } from "../../shared/constants";
import { filterValueOf, optionsOf } from "../../shared/filters";
import { t } from "../../shared/i18n";
import type { FilterState, LoadedPage } from "../../shared/types";
import { splitText, standingOf, type UsualReading, usualRangeText, usualReading } from "../../shared/usualText";
import type { SeriesBucket, SplitValue, TrendItem, UsageData, UsageUsual } from "../../shared/views";
import { accountLabel, dimName, dimTip } from "../accountNames";
import { type BarStackBucket, BarStackChart, TREND_METRIC_NAMES } from "../components/Charts";
import { SegGroup } from "../components/Controls";
import { ChevronIcon } from "../components/Icons";
import { Card, CardNote, type HideTipFn, pressable, type ShowTipFn } from "../components/Primitives";
import { DIM_NAMES, TREND_DIMS } from "../constants";
import { fmtCompact, fmtCount, fmtMetric, fmtMoney, fmtPct, fmtRangeName } from "../format";
import { type LocalUi, TREND_METRICS, type TrendMetric, type UrlChanges } from "../urlState";

/** Values the chart draws and the ranking lists apart; the rest is "Other". */
const SHOWN = 8;
/** Dimensions whose values say little without what they belong to, which then takes a line of its own. */
const WITH_PLACE: readonly FilterKey[] = ["session", "subagent"];

export interface UsageTrendProps {
  state: LoadedPage<"usage">;
  metric: TrendMetric;
  /** The dimension picked of the five always sent; "" splits by the one that fits the filters. */
  pickedDim: LocalUi["trendDim"];
  onChange: (next: { metric?: TrendMetric; dim?: ApiDim }) => void;
  onDrillTime: (time: string, hourly: boolean) => void;
  onGo: (changes: UrlChanges) => void;
  /** Opens the list of the other dimensions to split by (picker "trend"). */
  onOpenPicker: (name: string, btn: HTMLElement) => void;
  onShowTip: ShowTipFn;
  onHideTip: HideTipFn;
}

/** The values of one split in a series bucket; empty when the bucket has none. */
export function splitOf(b: SeriesBucket, dim: string): Record<string, SplitValue> {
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

/** The ranking's hovered series. It has a store of its own, as the tooltip has (tooltip.tsx), so a hover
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

/** How the range compares with what is usual for it, what its split comes to, and the key to the band behind the bars. */
function TrendNote({ d, reading }: { d: UsageData; reading: UsualReading | null }) {
  const split = splitText(d);
  const { usual } = d;
  if (!usual && !split) return null;
  return (
    <p className="usual-note">
      <span className="usual-text">
        {reading && <b className={reading.standing === "above" ? "warn" : undefined}>{reading.main} </b>}
        {[...(reading?.more ?? []), split].filter(Boolean).join(" ")}
      </span>
      {usual && (
        <span
          className="usual-key"
          title={
            d.bucket === "hour"
              ? t(
                  "Grey: the middle half of the {days} days before, in the same hour; dashes: their middle. A mark stands over a bar above four in five of them.",
                  {
                    days: usual.days,
                  },
                )
              : t(
                  "Grey: the middle half of the {days} days before each day; dashes: their middle. A mark stands over a bar above four in five of them.",
                  {
                    days: usual.days,
                  },
                )
          }
        >
          <i aria-hidden="true" />
          {t("Usual range")}
        </span>
      )}
    </p>
  );
}

/** What is usual for each of a split's values: null for one not used in the days before; one used on too few is absent. */
type SplitUsual = NonNullable<NonNullable<UsageUsual["items"]>[FilterKey]>;

/** A value's mark in the ranking: above or below its usual by this time, or not used in the days before. */
function UsualMark({ usual, value, metric }: { usual: SplitUsual[string]; value: number; metric: TrendMetric }) {
  if (!usual)
    return (
      <span className="usual-mark new" title={t("Not used in the days before")}>
        {t("new")}
      </span>
    );
  const standing = standingOf(value, usual[metric]);
  if (standing === "within") return null;
  const text = t("Usually {range} by this time", { range: usualRangeText(metric, usual[metric]) });
  return (
    <span className={`usual-mark ${standing}`} role="img" aria-label={text} title={text}>
      {standing === "above" ? "↑" : "↓"}
    </span>
  );
}

export function UsageTrend({
  state,
  metric: picked,
  pickedDim,
  onChange,
  onDrillTime,
  onGo,
  onOpenPicker,
  onShowTip,
  onHideTip,
}: UsageTrendProps) {
  const [hover] = useState(seriesHoverStore);
  const d = state.data;
  // Local models and failed requests cost nothing: a figure the range has none of draws nothing to look at.
  const offered = TREND_METRICS.filter((m) => m === "calls" || d.kpi[m] > 0);
  const metric = offered.includes(picked) ? picked : "calls";
  const commonDim = pickedDim || autoTrendDim(state.filter);
  const dim: FilterKey = d.trend?.dim || commonDim;

  const { top, rest, slotOf, stacks, labelOf } = useMemo(() => {
    const own: Record<ApiDim, TrendItem[]> = {
      callerKey: d.keys,
      model: d.models,
      provider: d.providers,
      account: d.accounts,
      agent: d.agents,
    };
    const baseOrder: string[] = d.trend ? [] : d.order[commonDim] || [];
    const list = d.trend?.items || own[commonDim];
    const ranked = list.filter((x) => x[metric] > 0).sort((a, b) => b[metric] - a[metric]);
    const topItems = ranked.slice(0, SHOWN);
    const slotMap = new Map<string, number>();
    const used = new Set<number>();
    for (const x of topItems) {
      const idx = baseOrder.indexOf(x.id);
      if (idx >= 0 && idx < SHOWN && !used.has(idx)) {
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
    for (const x of optionsOf(state.lists, dim)) {
      if (!nameMap.has(x.id)) nameMap.set(x.id, x.name);
    }
    const labelFn = (id: string) => {
      if (id === OTHER) return t("Other");
      const name = nameMap.get(id) || id.slice(0, 8);
      return dim === "account" ? accountLabel(id, name) : name;
    };

    const stackBuckets: BarStackBucket[] = d.buckets.map((b) => {
      const parts: { id: string; slot: number; v: number }[] = [];
      const split = splitOf(b, dim);
      let sum = 0;
      for (const x of topItems) {
        const v = split[x.id]?.[metric] || 0;
        if (v > 0) {
          parts.push({ id: x.id, slot: slotMap.get(x.id) ?? 0, v });
          sum += v;
        }
      }
      const other = Math.max(0, (b[metric] || 0) - sum);
      if (other > (b[metric] || 0) * 1e-6 && other > 0) {
        parts.push({ id: OTHER, slot: -1, v: other });
      }
      return { time: b.time, total: b[metric] || 0, parts };
    });

    return {
      top: topItems,
      rest: ranked.slice(SHOWN),
      slotOf: slotMap,
      stacks: stackBuckets,
      labelOf: labelFn,
    };
  }, [d, commonDim, dim, metric, state.lists]);

  const total = d.kpi[metric] || 0;
  const restValue = rest.reduce((s, x) => s + x[metric], d.trend?.rest[metric] || 0);
  const restCount = rest.length + (d.trend?.rest.count || 0);
  const empty = !stacks.some((s) => s.total > 0);
  const { usual } = d;
  const placed = WITH_PLACE.includes(dim);
  const ranges = usual?.items?.[dim];
  const reading = usualReading(
    d,
    state.filter?.range,
    metric,
    dim,
    top.map((x) => ({ id: x.id, name: dimName(dim, x), value: x[metric] })),
  );

  const placeOf = (x: TrendItem) => {
    if (!x.extra) return null;
    const { session } = x;
    if (!session)
      return (
        <span className="quota-place" title={x.extra}>
          {x.extra}
        </span>
      );
    return (
      <button
        type="button"
        className="quota-place text"
        title={t("Open the session: {name}", { name: x.extra })}
        onClick={() => onGo({ view: "requests", mode: "sessions", sid: session, st: null })}
      >
        {x.extra}
      </button>
    );
  };

  return (
    <Card
      className="trend-card"
      head={
        <>
          <b>{t("Usage trend & breakdown")}</b>
          <CardNote
            text={t("Click a bar to drill into that period; hover an item on the right to highlight its bar segments")}
          />
          <span className="grow head-break" />
          {offered.length > 1 && (
            <SegGroup
              items={offered.map((id) => [id, t(TREND_METRIC_NAMES[id])] as const)}
              current={metric}
              onSelect={(v) => onChange({ metric: v })}
            />
          )}
          <SegGroup
            items={TREND_DIMS.map(([id, name]) => [id, t(name)] as const)}
            current={dim}
            onSelect={(v) => onChange({ dim: v })}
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
      {!empty && <TrendNote d={d} reading={reading} />}
      <div className={empty ? undefined : "trend-split"}>
        <div>
          <TrendChart
            id="trend"
            height={placed ? 400 : 300}
            stacks={stacks}
            metric={metric}
            hourly={d.bucket === "hour"}
            label={labelOf}
            drillable={d.buckets.length > 1}
            usual={usual?.buckets[metric]}
            ahead={usual?.ahead}
            hover={hover}
            empty={d.kpi.calls ? t("No data") : t("No requests in this time range")}
            imageTitle={`${t("Usage trend & breakdown")} · ${fmtRangeName(state.filter)}`}
            onDrill={onDrillTime}
            onShowTip={onShowTip}
            onHideTip={onHideTip}
          />
        </div>
        {!empty && (
          <div className="ranking" id="trend-ranking" onMouseLeave={() => hover.set(null)}>
            {top.length === 0 ? (
              <span className="faint">{t("No data")}</span>
            ) : (
              <>
                {top.map((x) => {
                  const slot = slotOf.get(x.id) ?? 0;
                  const val = x[metric] || 0;
                  const share = total ? val / total : 0;
                  const seriesCol = `var(--s${slot + 1})`;
                  const own = ranges?.[x.id];
                  return (
                    <div
                      key={x.id}
                      className="quota"
                      data-series={x.id}
                      onMouseEnter={() => hover.set(x.id)}
                      onFocus={() => hover.set(x.id)}
                      onBlur={() => hover.set(null)}
                      {...pressable(() => onGo({ [dim]: filterValueOf(x.id) }))}
                    >
                      <div
                        className="quota-labels"
                        title={`${fmtMoney(x.cost)} · ${t("{n} req", { n: fmtCount(x.calls) })} · ${fmtCompact(x.tokens)} ${t("Tokens")}${x.errors ? ` · ${t("Failed requests: {n}", { n: fmtCount(x.errors) })}` : ""}`}
                      >
                        <span
                          className="quota-name"
                          title={x.extra && !placed ? `${dimTip(dim, x, true)} ${x.extra}` : dimTip(dim, x)}
                        >
                          <i className="dot" style={{ background: seriesCol }} />
                          <span style={{ color: "var(--fg)", fontWeight: 500 }}>
                            {dimName(dim, x, Boolean(x.extra))}
                          </span>
                          {x.extra && !placed && (
                            <>
                              {" "}
                              <span className="faint">{x.extra}</span>
                            </>
                          )}
                        </span>
                        <span className="quota-n">
                          {own !== undefined && <UsualMark usual={own} value={val} metric={metric} />}{" "}
                          {fmtMetric(metric, val)} <span className="faint">{fmtPct(share, 0)}</span>
                        </span>
                      </div>
                      {placed && placeOf(x)}
                      <div className="quota-track">
                        <i style={{ width: `${share * 100}%`, background: seriesCol }} />
                      </div>
                    </div>
                  );
                })}
                {restCount > 0 && restValue > 0 && (
                  <div className="quota other" data-series={OTHER} onMouseEnter={() => hover.set(OTHER)}>
                    <div className="quota-labels">
                      <span className="quota-name">
                        <i className="dot" style={{ background: "var(--other)" }} />
                        {t("Other ({n})", { n: restCount })}
                      </span>
                      <span className="quota-n">
                        {fmtMetric(metric, restValue)}{" "}
                        <span className="faint">{fmtPct(total ? restValue / total : 0, 0)}</span>
                      </span>
                    </div>
                    <div className="quota-track">
                      <i style={{ width: `${(total ? restValue / total : 0) * 100}%`, background: "var(--other)" }} />
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </Card>
  );
}
