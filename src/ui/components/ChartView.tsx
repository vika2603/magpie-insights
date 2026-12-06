import { useEffect, useRef, useState } from "react";
import { VISUAL_KINDS } from "../../shared/constants";
import { t } from "../../shared/i18n";
import type { DashboardPanel, VisualChart } from "../../shared/types";
import { axisScale, fmtAxisVal, fmtChartVal, VIS_COLORS } from "../format";
import { hideTip, showTip } from "../tooltip";
import { useSize } from "../useSize";
import { ChartImageTools, insideX, useTextWidths } from "./Charts";
import { PanelBody } from "./PanelBodies";

/** A chart, or a dashboard panel of any kind. */
type AnyChart = VisualChart | DashboardPanel;

const isChart = (chart: AnyChart): chart is VisualChart => (VISUAL_KINDS as readonly string[]).includes(chart.kind);

/** The chart's hovered item, and the note its head shows: the hovered item of a trend, else the subtitle. */
export function useChartHover(chart: AnyChart) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const item = hoverIdx !== null ? chart.items[hoverIdx] : null;
  const note =
    chart.kind === "trend" && item
      ? `${item.label} · ${fmtChartVal(item.value, chart.unit, item.valueText)}${item.sub ? ` (${item.sub})` : ""}`
      : chart.subtitle;
  return { hoverIdx, setHoverIdx, note };
}

/** Arc length kept clear between two slices of a donut, and the least a slice shows however small it is. */
const SLICE_GAP = 1.5;
const MIN_SLICE = 1;

/**
 * Lengths of a ring's slices for `vals` that fill `room` in proportion, none shorter than `least` but for an empty
 * one: what a short slice takes beyond its share comes out of the others', so no slice reaches over a gap or another.
 */
function sliceLengths(vals: number[], room: number, least: number): number[] {
  const floored = new Set<number>();
  for (;;) {
    const free = room - floored.size * least;
    const rest = vals.reduce((s, v, i) => (floored.has(i) ? s : s + v), 0);
    const out = vals.map((v, i) => (floored.has(i) ? least : (v / rest) * free));
    const short = vals.flatMap((v, i) => (v > 0 && !floored.has(i) && out[i] < least ? [i] : []));
    if (!short.length) return out;
    for (const i of short) floored.add(i);
  }
}

/**
 * A donut slice from `from` to `to`, fractions of a turn clockwise from the top, on a ring of radius `r` about
 * (c, c). It is an open arc: Chrome joins a dash along a closed circle to the circle's start when the dash reaches
 * it, which draws a notch into a slice that ends at the top.
 */
function slicePath(c: number, r: number, from: number, to: number): string {
  const point = (f: number) =>
    `${(c + r * Math.sin(f * 2 * Math.PI)).toFixed(2)} ${(c - r * Math.cos(f * 2 * Math.PI)).toFixed(2)}`;
  return `M ${point(from)} A ${r} ${r} 0 ${to - from > 0.5 ? 1 : 0} 1 ${point(to)}`;
}

interface ChartBodyProps {
  chart: VisualChart;
  hoverIdx: number | null;
  onHover: (idx: number | null) => void;
  /**
   * A trend or a stacked trend takes the height of its box instead of its own; the box's parent sets it, as a tall
   * dashboard panel or a panel's dialog does. Other charts ignore it.
   */
  fill?: boolean;
  /** A trend's height in px without `fill`; 160 by default. */
  height?: number;
}

/** A dashboard panel of a kind that is not a chart is drawn by PanelBody. */
type AnyChartBodyProps = Omit<ChartBodyProps, "chart"> & { chart: AnyChart };

/** Space kept between two x labels, and between an axis label and the columns. */
const LABEL_GAP = 6;

/**
 * The x labels to draw and where their middles go: the first and the last, and evenly spaced ones between that keep
 * LABEL_GAP from their neighbours. A label at an end moves inward as far as it must to stay inside the chart.
 */
function xLabels(centers: number[], widths: number[], W: number, band: number): { i: number; x: number }[] {
  const n = centers.length;
  if (!n) return [];
  const at = (i: number) => insideX(centers[i], widths[i], W);
  const left = (i: number) => at(i) - widths[i] / 2;
  const right = (i: number) => at(i) + widths[i] / 2;
  const step = Math.max(1, Math.ceil((Math.max(...widths) + LABEL_GAP) / band));
  const picked = [0];
  for (let i = step; i < n - 1 && right(i) + LABEL_GAP <= left(n - 1); i += step) {
    if (left(i) >= right(picked[picked.length - 1]) + LABEL_GAP) picked.push(i);
  }
  if (n > 1 && left(n - 1) >= right(picked[picked.length - 1]) + LABEL_GAP) picked.push(n - 1);
  return picked.map((i) => ({ i, x: at(i) }));
}

/** A label that ends in a note in brackets, as "12-05 (partial)", or in full-width ones: its head, and the note. */
const NOTED_LABEL = /^(.*\S)\s*[(\uFF08]([^()\uFF08\uFF09]+)[)\uFF09]$/;
/** The most characters an x label shows; a longer one ends in an ellipsis, whole in the head's note on hover. */
const X_LABEL_CHARS = 12;

/**
 * An x label as the axis draws it: a noted label as its head and an asterisk, which the foot under the chart spells
 * out, so the label never runs past its column.
 */
function axisText(label: string): string {
  const m = NOTED_LABEL.exec(label);
  const head = m ? m[1] : label;
  const room = m ? X_LABEL_CHARS - 1 : X_LABEL_CHARS;
  const cut = head.length > room ? `${head.slice(0, room - 1)}…` : head;
  return m ? `${cut}*` : cut;
}

/** The height of a noted trend's foot under its columns, in px (.ai-vis-foot in ai.css). */
const FOOT_HEIGHT = 18;

/**
 * The trend's columns, drawn at the width they are given so its text keeps its size in a narrow box, and 160px tall,
 * or as tall as its box with `fill`.
 */
function TrendBody({ chart, hoverIdx, onHover, fill = false, height = 160 }: ChartBodyProps) {
  const [box, setBox] = useState<HTMLDivElement | null>(null);
  const [svg, setSvg] = useState<SVGSVGElement | null>(null);
  const size = useSize(box, fill);
  const measured = size.w;
  const items = chart.items;
  const noted = items.filter((x) => NOTED_LABEL.test(x.label)).map((x) => x.label);
  const W = measured ? Math.max(240, measured) : 760;
  const H = fill && size.h ? Math.max(100, Math.floor(size.h) - (noted.length ? FOOT_HEIGHT : 0) - 1) : height;
  const vals = items.map((x) => Math.max(0, Number(x.value) || 0));
  const { top, step } = axisScale(Math.max(0, ...vals), chart.unit);
  const yTexts = [0, 1, 2].map((i) => fmtAxisVal((top * i) / 2, chart.unit, step));
  const xTexts = items.map((x) => axisText(x.label));
  const widthOf = useTextWidths(svg, [...yTexts, ...xTexts]);
  const m = { t: 16, r: 10, b: 24, l: Math.ceil(Math.max(...yTexts.map((_, i) => widthOf(i)))) + LABEL_GAP + 2 };
  const iw = W - m.l - m.r;
  const ih = H - m.t - m.b;
  const band = iw / Math.max(1, items.length);
  const bw = Math.max(4, Math.min(36, band * 0.65));
  const centers = items.map((_, i) => m.l + band * i + band / 2);
  const labels = xLabels(
    centers,
    xTexts.map((_, i) => widthOf(yTexts.length + i)),
    W,
    band,
  );

  return (
    <div className="ai-vis-trend" ref={setBox}>
      <ChartImageTools title={chart.title} />
      <svg ref={setSvg} viewBox={`0 0 ${W} ${H}`} height={H} role="img" aria-label={chart.title}>
        {yTexts.map((text, i) => {
          const y = m.t + ih - (ih * i) / 2;
          return (
            <g key={i}>
              <line x1={m.l} y1={y} x2={W - m.r} y2={y} />
              <text x={m.l - LABEL_GAP} y={y + 3} textAnchor="end">
                {text}
              </text>
            </g>
          );
        })}
        {items.map((x, i) => {
          const h = (vals[i] / top) * ih;
          let col = "var(--s1)";
          if (x.tone === "danger") col = "var(--red)";
          else if (x.tone === "warn") col = "var(--amber)";
          else if (x.tone === "ok") col = "var(--green)";
          const dimmed = hoverIdx !== null && hoverIdx !== i;
          return (
            <rect
              key={i}
              x={Number((centers[i] - bw / 2).toFixed(1))}
              y={Number((m.t + ih - h).toFixed(1))}
              width={Number(bw.toFixed(1))}
              height={Number(Math.max(1, h).toFixed(1))}
              rx="2.5"
              fill={col}
              style={{ opacity: dimmed ? 0.35 : 1, transition: "opacity .15s", cursor: "pointer" }}
              onMouseEnter={() => onHover(i)}
              onMouseLeave={() => onHover(null)}
            />
          );
        })}
        {labels.map(({ i, x }) => (
          <text key={`x${i}`} x={Number(x.toFixed(1))} y={H - 6} textAnchor="middle">
            {xTexts[i]}
          </text>
        ))}
      </svg>
      {noted.length > 0 && <div className="ai-vis-foot">* {noted.join(" · ")}</div>}
    </div>
  );
}

/** A chart's figure without its head, for a chart on its own in a reply or a dashboard's panel of any kind. */
export function ChartBody({ chart, hoverIdx, onHover, fill, height }: AnyChartBodyProps) {
  if (!isChart(chart)) return <PanelBody panel={chart} fill={fill} />;
  const items = chart.items || [];

  if (chart.kind === "kpis") {
    return (
      <div className="ai-vis-kpis">
        {items.map((x, i) => {
          const value = fmtChartVal(x.value, chart.unit, x.valueText);
          return (
            <div key={i} className={`ai-vis-kpi ${x.tone || "default"}`}>
              <div className="k" title={x.label}>
                {x.label}
              </div>
              <div className="v" title={value}>
                {value}
              </div>
              {x.sub && <div className="s">{x.sub}</div>}
            </div>
          );
        })}
      </div>
    );
  }

  if (chart.kind === "bar") {
    const max = Math.max(1e-9, ...items.map((x) => Math.max(0, Number(x.value) || 0)));
    return (
      <div className="ai-vis-bars">
        {items.map((x, i) => {
          const val = Math.max(0, Number(x.value) || 0);
          const w = Math.max(1, (val / max) * 100);
          const hasTone = Boolean(x.tone && x.tone !== "default");
          return (
            <div key={i} className="ai-vis-bar-row">
              <div className="ai-vis-bar-top">
                <span className="k" title={x.tip || x.label}>
                  {x.label}
                </span>
                {x.sub && (
                  <span className="s" title={x.sub}>
                    {x.sub}
                  </span>
                )}
                <span className="v">{fmtChartVal(x.value, chart.unit, x.valueText)}</span>
              </div>
              <div className={`ai-vis-track${hasTone ? ` ${x.tone}` : ""}`}>
                <i
                  style={{
                    width: `${w.toFixed(1)}%`,
                    ...(hasTone ? {} : { background: VIS_COLORS[i % VIS_COLORS.length] }),
                  }}
                />
              </div>
            </div>
          );
        })}
      </div>
    );
  }

  if (chart.kind === "progress") {
    return (
      <div className="ai-vis-bars">
        {items.map((x, i) => {
          const p = x.pct !== null && x.pct !== undefined ? x.pct : Math.max(0, Math.min(100, Number(x.value) || 0));
          let autoTone = "default";
          if (x.tone && x.tone !== "default") autoTone = x.tone;
          else if (p >= 85) autoTone = "danger";
          else if (p >= 70) autoTone = "warn";
          const hasTick = x.elapsedPct !== null && x.elapsedPct !== undefined;
          return (
            <div key={i} className="ai-vis-bar-row">
              <div className="ai-vis-bar-top">
                <span className="k" title={x.tip || x.label}>
                  {x.label}
                </span>
                {x.sub && (
                  <span className="s" title={x.sub}>
                    {x.sub}
                  </span>
                )}
                <span className="v">{x.valueText || `${Math.round(p * 10) / 10}%`}</span>
              </div>
              <div className={`ai-vis-track ${autoTone}${hasTick ? " has-tick" : ""}`}>
                <i style={{ width: `${p.toFixed(1)}%` }} />
                {hasTick && (
                  <span
                    className="q-elapsed"
                    style={{ ["--e" as string]: (x.elapsedPct as number).toFixed(1) }}
                    title={t("Time elapsed {pct}%", { pct: Math.round(x.elapsedPct as number) })}
                  />
                )}
              </div>
            </div>
          );
        })}
      </div>
    );
  }

  if (chart.kind === "donut") return <DonutBody chart={chart} />;

  if (chart.kind === "trend")
    return <TrendBody chart={chart} hoverIdx={hoverIdx} onHover={onHover} fill={fill} height={height} />;
  return null;
}

function DonutBody({ chart }: { chart: VisualChart }) {
  const { items } = chart;
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const ownsTip = useRef(false);
  useEffect(
    () => () => {
      if (ownsTip.current) hideTip();
    },
    [],
  );
  const hoverProps = (i: number) => ({
    onMouseEnter: () => setHoverIdx(i),
    onMouseMove: (e: React.MouseEvent) => {
      const item = items[i];
      ownsTip.current = true;
      showTip(
        <span className="ai-slice-tip">
          {item.tip || item.label} · {fmtChartVal(item.value, chart.unit, item.valueText)}
          {item.sub && ` (${item.sub})`}
        </span>,
        e,
      );
    },
    onMouseLeave: () => {
      setHoverIdx(null);
      ownsTip.current = false;
      hideTip();
    },
  });
  const vals = items.map((x) => Math.max(0, Number(x.value) || 0));
  const sum = vals.reduce((a, b) => a + b, 0) || 1;
  const R = 48;
  const C = 2 * Math.PI * R;
  const shown = vals.filter((v) => v > 0).length;
  // From half a gap past the top, each slice then a gap, so the last ends half a gap short of the top
  let at = SLICE_GAP / 2;
  const slices = sliceLengths(vals, C - shown * SLICE_GAP, MIN_SLICE).map((len) => {
    if (!(len > 0) || shown < 2) return "";
    const from = at;
    at += len + SLICE_GAP;
    return slicePath(64, R, from / C, (from + len) / C);
  });
  const centerPrimary =
    hoverIdx !== null && items[hoverIdx]
      ? `${Math.round((vals[hoverIdx] / sum) * 100)}%`
      : fmtChartVal(sum, chart.unit, "");

  return (
    <div className="ai-vis-donut">
      <ChartImageTools
        title={chart.title}
        legend={() =>
          items.map((x, i) => ({
            name: `${x.label} ${fmtChartVal(x.value, chart.unit, x.valueText)}`,
            color: VIS_COLORS[i % VIS_COLORS.length],
          }))
        }
      />
      <svg viewBox="0 0 128 128" width="128" height="128" role="img" aria-label={chart.title}>
        {!shown && <circle cx="64" cy="64" r={R} fill="none" stroke="var(--pill)" strokeWidth="18" />}
        {items.map((_x, i) => {
          if (!(vals[i] > 0)) return null;
          const dimmed = hoverIdx !== null && hoverIdx !== i;
          const look = {
            fill: "none",
            stroke: VIS_COLORS[i % VIS_COLORS.length],
            strokeWidth: hoverIdx === i ? 20 : 18,
            style: { opacity: dimmed ? 0.35 : 1, transition: "opacity .15s, stroke-width .15s", cursor: "pointer" },
            ...hoverProps(i),
          };
          // A slice alone is the whole ring
          return slices[i] ? (
            <path key={i} d={slices[i]} {...look} />
          ) : (
            <circle key={i} cx="64" cy="64" r={R} {...look} />
          );
        })}
        <text
          x="64"
          y="68"
          textAnchor="middle"
          style={{ fontSize: 12, fontWeight: 600, fill: "var(--fg)", fontVariantNumeric: "tabular-nums" }}
        >
          {centerPrimary}
        </text>
      </svg>
      <div className="ai-vis-legend">
        {items.map((x, i) => {
          const share = Math.round((vals[i] / sum) * 100);
          const dimmed = hoverIdx !== null && hoverIdx !== i;
          return (
            <div
              key={i}
              className="ai-vis-leg-row"
              style={{ opacity: dimmed ? 0.45 : 1, transition: "opacity .15s", cursor: "pointer" }}
              {...hoverProps(i)}
            >
              <i className="dot" style={{ background: VIS_COLORS[i % VIS_COLORS.length] }} />
              <span className="k">{x.label}</span>
              {x.sub && (
                <span className="s" title={x.sub}>
                  {x.sub}
                </span>
              )}
              <span className="v">
                {fmtChartVal(x.value, chart.unit, x.valueText)} <span className="faint">{share}%</span>
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** A chart drawn on its own in a reply: flat, between thin dividers. */
export function ChartView({ visual }: { visual: VisualChart }) {
  const { hoverIdx, setHoverIdx, note } = useChartHover(visual);
  return (
    <div className="ai-vis">
      <div className="ai-vis-head">
        <b>{visual.title}</b>
        <span>{note || ""}</span>
      </div>
      <ChartBody chart={visual} hoverIdx={hoverIdx} onHover={setHoverIdx} />
    </div>
  );
}
