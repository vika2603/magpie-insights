import type React from "react";
import { useState } from "react";
import type { Metric } from "../../shared/constants";
import { METRIC_NAMES } from "../../shared/constants";
import { t } from "../../shared/i18n";
import type { AnalysisTrend } from "../../shared/views";
import type { HideTipFn, ShowTipFn } from "../components/Primitives";
import { fmtClock, fmtMetric } from "../format";

/** A trend's bucket as its tooltip names it: an hour or a date, or the first and last of several. */
function bucketName(b: AnalysisTrend["buckets"][number], hourly: boolean): string {
  if (b.from === b.to) return hourly ? fmtClock(b.from) : b.from;
  if (!hourly) return t("{from} to {to}", { from: b.from, to: b.to });
  const end = `${String((Number(b.to.slice(11, 13)) + 1) % 24).padStart(2, "0")}:00`;
  return t("{from} to {to}", { from: fmtClock(b.from), to: end });
}

/** Size of a row's trend line, in px. */
const SPARK_W = 80;
const SPARK_H = 22;

/**
 * A row's trend as a line in its cell, broken where a ratio has too few requests; the pointer over it marks the
 * bucket under it and shows its time and value.
 */
export function TrendLine({
  trend,
  values,
  metric,
  label,
  onShowTip,
  onHideTip,
}: {
  trend: AnalysisTrend;
  values: (number | null)[];
  metric: Metric;
  label: string;
  onShowTip: ShowTipFn;
  onHideTip: HideTipFn;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const known = values.filter((v): v is number => v !== null);
  if (!known.length) return null;
  const n = values.length;
  const lo = Math.min(0, ...known);
  const span = Math.max(...known) - lo || 1;
  const x = (i: number) => (n > 1 ? 2 + (i * (SPARK_W - 4)) / (n - 1) : SPARK_W / 2);
  const y = (v: number) => SPARK_H - 3 - ((v - lo) / span) * (SPARK_H - 6);
  // Runs of points between the buckets without a value; a run of one is a dot.
  const runs: [number, number][][] = [[]];
  values.forEach((v, i) => {
    if (v === null) runs.push([]);
    else runs[runs.length - 1].push([x(i), y(v)]);
  });
  const hourly = trend.bucket === "hour";
  const tip = (i: number) => {
    const v = values[i];
    return (
      <>
        <b>{bucketName(trend.buckets[i], hourly)}</b>
        <div>
          <span>{t(METRIC_NAMES[metric])}</span> {v === null ? t("Fewer than 10 requests") : fmtMetric(metric, v)}
        </div>
      </>
    );
  };
  const move = (e: React.MouseEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const i = n > 1 ? Math.round(((e.clientX - r.left - 2) / (r.width - 4)) * (n - 1)) : 0;
    const at = Math.min(n - 1, Math.max(0, i));
    setHover(at);
    onShowTip(tip(at), e);
  };
  const on = hover === null ? null : values[hover];
  return (
    <svg
      className="aa-spark"
      width={SPARK_W}
      height={SPARK_H}
      viewBox={`0 0 ${SPARK_W} ${SPARK_H}`}
      role="img"
      aria-label={label}
      onMouseMove={move}
      onMouseLeave={() => {
        setHover(null);
        onHideTip();
      }}
    >
      {runs
        .filter((run) => run.length)
        .map((run, k) =>
          run.length > 1 ? (
            <polyline key={k} points={run.map(([a, b]) => `${a.toFixed(1)},${b.toFixed(1)}`).join(" ")} />
          ) : (
            <circle key={k} cx={run[0][0]} cy={run[0][1]} r="1.5" />
          ),
        )}
      {hover !== null && <line className="aa-spark-at" x1={x(hover)} x2={x(hover)} y1="1" y2={SPARK_H - 1} />}
      {hover !== null && on !== null && <circle className="aa-spark-dot" cx={x(hover)} cy={y(on)} r="2.5" />}
    </svg>
  );
}
