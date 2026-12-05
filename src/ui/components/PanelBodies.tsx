// The bodies of the dashboard panel kinds that are not charts: key figures with sparklines, a table of several
// metrics, a stacked trend, a heatmap and a note. ChartBody draws the chart kinds and hands these the others.
import type React from "react";
import { useState } from "react";
import type { Metric } from "../../shared/constants";
import { DIM_NAMES, OTHER } from "../../shared/constants";
import { t } from "../../shared/i18n";
import type { DashboardPanel, VisualDataPoint } from "../../shared/types";
import { fmtChange, fmtChartVal, fmtMetric } from "../format";
import { hideTip, showTip } from "../tooltip";
import { useSize } from "../useSize";
import { type BarStackBucket, BarStackChart } from "./Charts";
import { EdgeScroll } from "./MarkdownView";

/** A row's tooltip: its name, as an account's alias with its own name, and its second part. */
const titleOf = (x: { label: string; tip?: string; extra?: string }): string => {
  const name = x.tip || x.label;
  return x.extra ? `${name} · ${x.extra}` : name;
};

/** Metrics whose rise is bad news, and those whose rise is good; a change of any other is neither. */
const UP_IS_BAD: ReadonlySet<string> = new Set([
  "cost",
  "avgCost",
  "costPerMTok",
  "errors",
  "rejected",
  "failureRate",
  "avgQueue",
  "avgTtft",
  "p50Ttft",
  "p95Ttft",
  "avgMs",
  "p50Ms",
  "p95Ms",
]);
const UP_IS_GOOD: ReadonlySet<string> = new Set(["hitRate", "tps", "readWrite"]);
/** A change smaller than this share reads as no change in its colour. */
const STEADY = 0.05;

/** A figure as the page writes it: by its metric when the ledger gave it, else in the panel's unit. */
export function figureText(x: VisualDataPoint, unit: string): string {
  return x.metric ? fmtMetric(x.metric, x.value) : fmtChartVal(x.value, unit, x.valueText);
}

/** A figure's change against the previous period, and whether it is good news; null without both figures. */
function changeOf(x: VisualDataPoint): { text: string; tone: string } | null {
  const now = x.value;
  const prev = x.prev;
  if (now === null || prev === null || prev === undefined) return null;
  if (!prev) return now ? { text: t("New"), tone: "neutral" } : null;
  const ratio = (now - prev) / Math.abs(prev);
  // Whether a change is good news is known only of the ledger's metrics; a copied figure's tone is the figure's own.
  let tone = "neutral";
  if (x.metric && Math.abs(ratio) >= STEADY) {
    if (UP_IS_BAD.has(x.metric)) tone = ratio > 0 ? "bad" : "good";
    else if (UP_IS_GOOD.has(x.metric)) tone = ratio > 0 ? "good" : "bad";
  }
  return { text: fmtChange(ratio), tone };
}

/** A figure's course over its range as a line under it; nothing for fewer than two points. */
function Sparkline({ values }: { values: (number | null)[] }) {
  const pts = values.map((v) => (v === null || !Number.isFinite(v) ? null : v));
  const known = pts.filter((v): v is number => v !== null);
  if (pts.length < 2 || !known.length) return null;
  const lo = Math.min(0, ...known);
  const hi = Math.max(...known);
  const span = hi - lo || 1;
  const step = 100 / (pts.length - 1);
  const xy = pts.map((v, i) =>
    v === null ? null : `${(i * step).toFixed(2)},${(26 - ((v - lo) / span) * 24).toFixed(2)}`,
  );
  const drawn = xy.filter((p): p is string => p !== null);
  const line = drawn.join(" ");
  const first = drawn[0].split(",")[0];
  const last = drawn[drawn.length - 1].split(",")[0];
  return (
    <svg className="ai-spark" viewBox="0 0 100 28" preserveAspectRatio="none" aria-hidden="true">
      <polygon points={`${first},28 ${line} ${last},28`} />
      <polyline points={line} />
    </svg>
  );
}

/** Key figures, each with its change against the previous period and its course over the range. */
function StatBody({ panel }: { panel: DashboardPanel }) {
  return (
    <div className="ai-stats">
      {panel.items.map((x, i) => {
        const value = figureText(x, panel.unit);
        const change = changeOf(x);
        const prev =
          x.prev === null || x.prev === undefined ? "" : figureText({ ...x, value: x.prev, valueText: "" }, panel.unit);
        return (
          <div key={i} className={`ai-stat ${x.tone || "default"}`}>
            <div className="k" title={x.label}>
              {x.label}
            </div>
            <div className="v" title={value}>
              {value}
            </div>
            <div className="ai-stat-foot">
              {change && (
                <span
                  className={`delta-pill ${change.tone}`}
                  title={prev && panel.compare ? `${panel.compare}: ${prev}` : prev}
                >
                  {change.text}
                </span>
              )}
              {(x.sub || panel.compare) && (
                <span className="s">{x.sub || t("vs {period}", { period: panel.compare || "" })}</span>
              )}
            </div>
            {x.spark && <Sparkline values={x.spark} />}
          </div>
        );
      })}
    </div>
  );
}

/** Rows by several metrics; a cell copied by the model shows as given. */
function TableBody({ panel }: { panel: DashboardPanel }) {
  const columns = panel.columns || [];
  const rows = panel.rows || [];
  const row = panel.query?.row;
  return (
    <EdgeScroll className="ai-dash-table">
      <table>
        <thead>
          <tr>
            <th>{row ? t(DIM_NAMES[row]) : ""}</th>
            {columns.map((c, i) => (
              <th key={i} className="n">
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, ri) => (
            <tr key={r.id ?? ri} className={r.tone && r.tone !== "default" ? `tone-${r.tone}` : undefined}>
              <td className="cell-name" title={titleOf(r)}>
                <span className={r.id === OTHER ? "faint" : undefined}>{r.label}</span>
                {r.extra && <span className="faint"> {r.extra}</span>}
              </td>
              {columns.map((c, ci) => {
                const v = r.cells[ci];
                let text = v ?? "—";
                if (typeof v === "number") text = c.metric ? fmtMetric(c.metric, v) : String(v);
                return (
                  <td key={ci} className="n">
                    {text}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </EdgeScroll>
  );
}

const seriesColor = (slot: number): string => (slot < 0 ? "var(--other)" : `var(--s${slot + 1})`);

/** A stacked trend's height of its own, and the space its legend keeps from it, in px (.ai-stack-legend in ai.css). */
const STACK_HEIGHT = 180;
const LEGEND_GAP = 6;

/**
 * A trend whose columns are stacked by the series of a second dimension, with the series named under it; as tall as
 * its box with `fill`.
 */
function StackBody({ panel, fill = false }: { panel: DashboardPanel; fill?: boolean }) {
  const [box, setBox] = useState<HTMLDivElement | null>(null);
  const [legendBox, setLegendBox] = useState<HTMLDivElement | null>(null);
  const boxHeight = useSize(box, fill).h;
  const legendHeight = useSize(legendBox, fill).h;
  const stack = panel.stack;
  if (!stack) return null;
  const height =
    fill && boxHeight
      ? Math.max(100, Math.floor(boxHeight - (legendBox ? legendHeight + LEGEND_GAP : 0)) - 1)
      : STACK_HEIGHT;
  const metric = panel.query?.metric ?? "cost";
  const slotOf = (id: string, i: number) => (id === OTHER ? -1 : i);
  const stacks: BarStackBucket[] = stack.x.map((time, xi) => {
    const parts = stack.series
      .map((s, si) => ({ id: s.id, slot: slotOf(s.id, si), v: s.values[xi] || 0 }))
      .filter((p) => p.v > 0);
    return { time, total: parts.reduce((a, p) => a + p.v, 0), parts };
  });
  const names = new Map(stack.series.map((s) => [s.id, s.label]));
  return (
    <div className="ai-stack" ref={setBox}>
      <BarStackChart
        height={height}
        stacks={stacks}
        metric={metric}
        hourly={stack.hourly}
        label={(id) => names.get(id) ?? id}
        empty={t("No requests in this time range")}
        imageTitle={panel.title}
        onShowTip={showTip}
        onHideTip={hideTip}
      />
      {stack.series.length > 1 && (
        <div className="ai-stack-legend" ref={setLegendBox}>
          {stack.series.map((s, si) => (
            <span key={s.id} title={titleOf(s)}>
              <i className="dot" style={{ background: seriesColor(slotOf(s.id, si)) }} />
              {s.label}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

/** One metric over two dimensions: each cell's tint grows with its value, the highest the deepest. */
function HeatBody({ panel }: { panel: DashboardPanel }) {
  const heat = panel.heat;
  if (!heat) return null;
  const metric: Metric = panel.query?.metric ?? "calls";
  const max = Math.max(0, ...heat.cells.flat().map((v) => v ?? 0));
  // Many columns name every third, and every sixth in a narrow panel (ai.css).
  const every = heat.cols.length > 12 ? 3 : 1;
  const colClass = (i: number) => {
    if (every === 1) return "ai-heat-col";
    if (i % 6 === 0) return "ai-heat-col";
    return i % 3 === 0 ? "ai-heat-col m3" : "ai-heat-col skip";
  };
  const tip = (r: number, c: number, v: number | null) => (
    <>
      <b>
        {heat.rows[r].label} · {heat.cols[c].label}
      </b>
      <div>{fmtMetric(metric, v)}</div>
    </>
  );
  const grid = { gridTemplateColumns: `max-content repeat(${heat.cols.length}, minmax(0, 1fr))` };
  return (
    <div className="ai-heat-wrap">
      <div className={every > 1 ? "ai-heat sparse" : "ai-heat"} style={grid} role="img" aria-label={panel.title}>
        <span />
        {heat.cols.map((c, i) => (
          <span key={c.id} className={colClass(i)} title={titleOf(c)}>
            {c.label}
          </span>
        ))}
        {heat.rows.map((r, ri) => [
          <span key={`r${r.id}`} className="ai-heat-row" title={titleOf(r)}>
            {r.label}
          </span>,
          ...heat.cols.map((c, ci) => {
            const v = heat.cells[ri][ci];
            const share = v && max > 0 ? Math.max(0.08, v / max) : 0;
            const style = share ? ({ "--a": `${Math.round(share * 100)}%` } as React.CSSProperties) : undefined;
            return (
              <i
                key={`${r.id}-${c.id}`}
                className={share ? "ai-heat-cell v" : "ai-heat-cell"}
                style={style}
                onMouseMove={(e) => showTip(tip(ri, ci, v), e)}
                onMouseLeave={hideTip}
              />
            );
          }),
        ])}
      </div>
      <div className="ai-heat-scale">
        <span>{fmtMetric(metric, 0)}</span>
        <i />
        <span>{fmtMetric(metric, max)}</span>
      </div>
    </div>
  );
}

/** Why a query-bound panel has no figures this time. */
export function PanelError({ text }: { text: string }) {
  return (
    <div className="ai-dash-error" role="status">
      {text}
    </div>
  );
}

/** The body of a panel of a kind ChartBody does not draw itself; null for a chart's kind. */
export function PanelBody({ panel, fill = false }: { panel: DashboardPanel; fill?: boolean }) {
  if (panel.error) return <PanelError text={panel.error} />;
  const empty = <div className="empty-state ai-dash-empty">{t("No requests in this time range")}</div>;
  switch (panel.kind) {
    case "stat":
      return panel.items.length ? <StatBody panel={panel} /> : empty;
    case "table":
      return panel.rows?.length ? <TableBody panel={panel} /> : empty;
    case "stack":
      return <StackBody panel={panel} fill={fill} />;
    case "heatmap":
      return panel.heat?.rows.length && panel.heat.cols.length ? <HeatBody panel={panel} /> : empty;
    case "note":
      return <p className="ai-note-text">{panel.text}</p>;
    default:
      return null;
  }
}
