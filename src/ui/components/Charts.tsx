// Charts: the stacked bar chart and the buttons that hand a chart to magpie as a picture.
import type React from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { msg, t } from "../../shared/i18n";
import { standingOf } from "../../shared/usualText";
import type { UsualBand } from "../../shared/views";
import { chartPng, type LegendItem, shareChart } from "../chartImage";
import { fmtClock, fmtCompact, fmtMetric, niceStep } from "../format";
import type { TrendMetric } from "../urlState";
import { CopyIcon, DownloadIcon } from "./Icons";
import { type HideTipFn, pressable, type ShowTipFn } from "./Primitives";

/**
 * Copy and Save buttons that hand the chart beside them to magpie as a PNG (see chartImage.ts). They sit in the
 * chart's top right corner and show while the pointer or the focus is on the chart.
 */
export function ChartImageTools({ title, legend }: { title: string; legend?: () => LegendItem[] }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const timer = useRef(0);
  const [note, setNote] = useState<{ text: string; bad: boolean } | null>(null);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const run = async (save: boolean) => {
    const svg = ref.current?.parentElement?.querySelector<SVGSVGElement>(":scope > svg, :scope svg[role=img]");
    if (!svg) return;
    window.clearTimeout(timer.current);
    let next: { text: string; bad: boolean };
    try {
      const png = await chartPng(svg, { title, legend: legend?.() || [] });
      const path = await shareChart(png, save, title);
      let text = t("Copied as an image");
      if (save) text = path ? t("Saved to {path}", { path }) : t("Saved as an image");
      next = { text, bad: false };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      next = {
        text: save
          ? t("Failed to save the image: {message}", { message })
          : t("Failed to copy the image: {message}", { message }),
        bad: true,
      };
    }
    setNote(next);
    // an error stays long enough to read
    timer.current = window.setTimeout(() => setNote(null), next.bad ? 6000 : 2500);
  };
  return (
    <div className={`chart-tools${note ? " shown" : ""}`} ref={ref}>
      <span className={`chart-tools-note${note?.bad ? " bad" : ""}`} role="status">
        {note?.text || ""}
      </span>
      <button
        type="button"
        className="text icon-btn"
        title={t("Copy as an image")}
        aria-label={t("Copy as an image")}
        onClick={() => void run(false)}
      >
        <CopyIcon />
      </button>
      <button
        type="button"
        className="text icon-btn"
        title={t("Save as an image")}
        aria-label={t("Save as an image")}
        onClick={() => void run(true)}
      >
        <DownloadIcon />
      </button>
    </div>
  );
}

/** Widths of texts as `svg` draws its own text: each is set in a scratch <text>, which is taken out again at once. */
function textWidths(svg: SVGSVGElement, texts: string[]): number[] {
  const el = document.createElementNS("http://www.w3.org/2000/svg", "text");
  svg.append(el);
  const out = texts.map((s) => {
    el.textContent = s;
    return el.getComputedTextLength();
  });
  el.remove();
  return out;
}

/**
 * The width of each of `texts` as `svg` draws it, measured once the chart is laid out and again when the texts
 * change; until then about the width of a digit per character.
 */
export function useTextWidths(svg: SVGSVGElement | null, texts: string[]): (i: number) => number {
  const key = texts.join("\n");
  const [sizes, setSizes] = useState<{ key: string; widths: number[] } | null>(null);
  useLayoutEffect(() => {
    // A chart not shown yet has no width, and its text none either.
    if (svg && sizes?.key !== key && svg.getBoundingClientRect().width) {
      setSizes({ key, widths: textWidths(svg, texts) });
    }
  });
  return (i) => (sizes?.key === key && sizes.widths[i]) || texts[i].length * 6.5;
}

/** Where a label `width` wide centred near `x` goes to stay inside a chart `W` wide. */
export const insideX = (x: number, width: number, W: number): number => Math.min(Math.max(x, width / 2), W - width / 2);

/* ------------------------------ Stacked bar chart (responsive React SVG) ------------------------------ */

/** The names of the metrics a trend chart is switched between. */
export const TREND_METRIC_NAMES: Record<TrendMetric, string> = {
  cost: msg("Cost"),
  calls: msg("Requests"),
  tokens: msg("Tokens"),
};

export interface BarStackPart {
  id: string;
  slot: number;
  v: number;
}

export interface BarStackBucket {
  time: string;
  total: number;
  parts: BarStackPart[];
}

/** Metrics that count whole things, so their axis ticks never fall between two of them. */
const COUNT_METRICS = new Set([
  "calls",
  "tokens",
  "input",
  "output",
  "cacheRead",
  "cacheWrite",
  "reasoning",
  "errors",
  "rejected",
]);

/** How many times the highest bar what is usual may take the axis to. */
const BAND_OVER = 3;

/** A small triangle standing on (x, y), over a bar that is above its usual range. */
const overMark = (x: number, y: number): string => `M${x - 3.5} ${y}h7l-3.5 -5z`;

/** Fewest decimals that write a tick step such as 0.5 or 0.025 exactly. */
function decimalsOf(step: number): number {
  let d = 0;
  while (d < 6 && Math.abs(Math.round(step * 10 ** d) - step * 10 ** d) > 1e-9) d++;
  return d;
}

/** A tooltip for an element reached by the keyboard opens where the pointer would be over its middle. */
function tipPointOf(el: Element): React.MouseEvent {
  const r = el.getBoundingClientRect();
  return { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 } as unknown as React.MouseEvent;
}

export function BarStackChart({
  id,
  height = 220,
  stacks,
  metric,
  hourly,
  label,
  focus = "",
  drillable = false,
  highlightSeries = null,
  usual,
  ahead = [],
  empty,
  imageTitle,
  onDrill,
  onShowTip,
  onHideTip,
}: {
  id?: string;
  height?: number;
  stacks: BarStackBucket[];
  metric: "cost" | "calls" | "tokens" | string;
  hourly: boolean;
  label: (id: string) => string;
  focus?: string;
  drillable?: boolean;
  highlightSeries?: string | null;
  /** The usual range of each bar, drawn as a band behind them, then of each of `ahead`. */
  usual?: readonly (UsualBand | null)[];
  /** Times still to come, which have a place after the bars and no bar. */
  ahead?: readonly string[];
  /** Shown instead of an empty grid when no bar has a value. */
  empty?: string;
  /** With a title, the chart can be copied or saved as an image under it, its series named in a legend. */
  imageTitle?: string;
  onDrill?: (time: string, hourly: boolean) => void;
  onShowTip?: ShowTipFn;
  onHideTip?: HideTipFn;
}) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [svg, setSvg] = useState<SVGSVGElement | null>(null);
  const [width, setWidth] = useState(640);

  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const update = () => {
      const w = el.clientWidth;
      if (w > 0) setWidth(Math.max(320, w));
    };
    update();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    ro?.observe(el);
    return () => ro?.disconnect();
  }, []);

  const fmt = (v: number) => fmtMetric(metric, v);
  const color = (slot: number) => (slot < 0 ? "var(--other)" : `var(--s${slot + 1})`);

  const W = Math.max(320, width);
  const H = height;
  const m = { l: 52, r: 4, t: 8, b: 24 };
  const iw = W - m.l - m.r;
  const ih = H - m.t - m.b;
  const barMax = Math.max(...stacks.map((s) => s.total), 0);
  // What is usual may lie far over the bars: the axis takes its middle half in up to where it would flatten them.
  const usualMax = Math.max(...(usual ?? []).map((u) => u?.to ?? 0), 0);
  const max = Math.max(barMax, Math.min(BAND_OVER * barMax, usualMax));
  const step = COUNT_METRICS.has(metric) ? Math.max(1, niceStep(max / 4)) : niceStep(max / 4);
  const tickDigits = step < 1 ? decimalsOf(step) : 0;
  const tickLabel = (v: number) => {
    const s = tickDigits ? v.toFixed(tickDigits) : fmtCompact(v);
    return metric === "cost" ? `$${s}` : s;
  };
  const top = Math.max(step * Math.ceil(max / step), step);
  const y = (v: number) => m.t + ih - (v / top) * ih;
  const n = stacks.length + ahead.length || 1;
  const band = iw / n;
  const bw = Math.max(2, Math.min(36, band * 0.62));
  const every = Math.ceil(n / Math.max(1, Math.floor(iw / 56)));
  const labels = [...stacks.map((s) => s.time || ""), ...ahead].map((time) =>
    hourly ? t("{hour}:00", { hour: time.slice(11, 13) }) : time.slice(5, 10),
  );
  const labelWidth = useTextWidths(svg, labels);

  const ticks: number[] = [];
  for (let v = 0; v <= top + 1e-9; v += step) ticks.push(v);

  if (empty && barMax <= 0) {
    return (
      <div className="chart chart-empty empty-state" id={id} ref={boxRef} style={{ height: H }}>
        {empty}
      </div>
    );
  }

  // The series by their total, named as the tooltips name them; a chart of one series needs no legend.
  const legend = (): LegendItem[] => {
    const sums = new Map<string, { slot: number; v: number }>();
    for (const s of stacks) {
      for (const p of s.parts) {
        const x = sums.get(p.id);
        if (x) x.v += p.v;
        else sums.set(p.id, { slot: p.slot, v: p.v });
      }
    }
    const named = [...sums]
      .map(([id, x]) => ({ name: label(id), color: color(x.slot), v: x.v }))
      .filter((x) => x.name)
      .sort((a, b) => b.v - a.v);
    const series = named.length > 1 ? named.map(({ name, color }) => ({ name, color })) : [];
    return usual ? [...series, { name: t("Usually (middle half)"), color: "var(--usual)" }] : series;
  };

  /** The usual range of the bar or coming time at `i` in the tooltip's words, and whether `v` is out of it. */
  const usualTip = (i: number, v?: number) => {
    const u = usual?.[i];
    if (!u) return null;
    const over = v !== undefined && standingOf(v, u) === "above";
    return (
      <div>
        <span>{t("Usually")}</span> {fmt(u.lo)}–{fmt(u.hi)} <span>{t("middle {value}", { value: fmt(u.mid) })}</span>
        {over && <b className="warn"> {t("above usual")}</b>}
      </div>
    );
  };
  // Each step as wide as its bar's place, so that the steps join; what is over the axis is cut off.
  const usualBand = (i: number, u: UsualBand) => {
    const x = m.l + band * i;
    const up = y(Math.min(u.to, top));
    return (
      <g key={`usual${i}`} className="usual-band">
        <rect x={x} y={up} width={band} height={Math.max(0, y(Math.min(u.from, top)) - up)} fill="var(--usual)" />
        {u.mid <= top && <line x1={x} x2={x + band} y1={y(u.mid)} y2={y(u.mid)} />}
      </g>
    );
  };

  return (
    <div className={`chart${highlightSeries ? " dimming" : ""}`} id={id} ref={boxRef} onMouseLeave={onHideTip}>
      {imageTitle && <ChartImageTools title={imageTitle} legend={legend} />}
      <svg ref={setSvg} viewBox={`0 0 ${W} ${H}`} height={H} role="img">
        {ticks.map((v, ti) => (
          <g key={ti}>
            <line x1={m.l} x2={W - m.r} y1={y(v)} y2={y(v)} className={v === 0 ? "axis" : "grid"} strokeWidth="1" />
            <text x={m.l - 8} y={y(v) + 4} textAnchor="end">
              {tickLabel(v)}
            </text>
          </g>
        ))}
        {usual?.map((u, i) => u && usualBand(i, u))}
        {stacks.map((s, i) => {
          const x = m.l + band * i + (band - bw) / 2;
          let base = 0;
          const dim = focus && s.time.slice(0, 10) !== focus ? 0.3 : undefined;
          const time = s.time || "";

          const renderTip = () => {
            const topParts = [...s.parts].sort((a, b) => b.v - a.v).slice(0, 10);
            return (
              <>
                <b>{hourly ? fmtClock(time) : time.slice(0, 10)}</b>
                <div>
                  <span>{t("Total")}</span> {fmt(s.total)}
                </div>
                {usualTip(i, s.total)}
                {s.parts.length > 1 &&
                  topParts.map((p) => (
                    <div key={p.id}>
                      <i className="dot" style={{ background: color(p.slot) }} />
                      {label(p.id)} <span>{fmt(p.v)}</span>
                    </div>
                  ))}
                {drillable && (
                  <div>
                    <span>{hourly ? t("Click to view this hour") : t("Click to view this day")}</span>
                  </div>
                )}
              </>
            );
          };

          return (
            <g key={time || i}>
              {s.parts.map((p, j) => {
                const y0 = y(base);
                const y1 = y(base + p.v);
                base += p.v;
                const h = Math.max(0, y0 - y1 - (y0 - y1 > 3 ? 2 : 0));
                if (h <= 0) return null;
                return (
                  <rect
                    key={p.id}
                    className={`seg-bar${highlightSeries === p.id ? " lit" : ""}`}
                    data-series={p.id}
                    x={x}
                    y={y1}
                    width={bw}
                    height={h}
                    rx={j === s.parts.length - 1 ? Math.min(3, bw / 2) : 0}
                    fill={color(p.slot)}
                    opacity={dim}
                  />
                );
              })}
              {standingOf(s.total, usual?.[i]) === "above" && (
                <path className="over-usual" d={overMark(m.l + band * i + band / 2, y(s.total) - 4)} />
              )}
              {i % every === 0 && (
                <text x={insideX(m.l + band * i + band / 2, labelWidth(i), W)} y={H - 6} textAnchor="middle">
                  {labels[i]}
                </text>
              )}
              <rect
                className={drillable ? "bar-hit" : ""}
                x={m.l + band * i}
                y={m.t}
                width={band}
                height={ih}
                fill="transparent"
                onMouseMove={(e) => onShowTip?.(renderTip(), e)}
                onMouseLeave={onHideTip}
                {...(drillable && onDrill
                  ? {
                      ...pressable(() => onDrill(time, hourly)),
                      role: "button",
                      "aria-label": `${hourly ? fmtClock(time) : time.slice(0, 10)}: ${fmt(s.total)}`,
                      onFocus: (e: React.FocusEvent<SVGRectElement>) =>
                        onShowTip?.(renderTip(), tipPointOf(e.currentTarget)),
                      onBlur: onHideTip,
                    }
                  : {})}
              />
            </g>
          );
        })}
        {ahead.map((time, k) => {
          const i = stacks.length + k;
          const tip = usualTip(i);
          return (
            <g key={time}>
              {i % every === 0 && (
                <text
                  className="ahead"
                  x={insideX(m.l + band * i + band / 2, labelWidth(i), W)}
                  y={H - 6}
                  textAnchor="middle"
                >
                  {labels[i]}
                </text>
              )}
              {tip && (
                <rect
                  x={m.l + band * i}
                  y={m.t}
                  width={band}
                  height={ih}
                  fill="transparent"
                  onMouseMove={(e) =>
                    onShowTip?.(
                      <>
                        <b>{hourly ? fmtClock(time) : time.slice(0, 10)}</b>
                        {tip}
                      </>,
                      e,
                    )
                  }
                  onMouseLeave={onHideTip}
                />
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
}
