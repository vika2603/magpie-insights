import { useState } from "react";
import { t } from "../../shared/i18n";
import { fmtChartVal, VIS_COLORS } from "../format";
import type { AiVisualItem } from "../types";

interface ChartViewProps {
  visual: AiVisualItem;
}

export function ChartView({ visual }: ChartViewProps) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const items = visual.items || [];

  const hoveredItem = hoverIdx !== null ? items[hoverIdx] : null;
  const hoverHint =
    (visual.kind === "trend" || visual.kind === "donut") && hoveredItem
      ? `${hoveredItem.label} · ${fmtChartVal(hoveredItem.value, visual.unit, hoveredItem.valueText)}${hoveredItem.sub ? ` (${hoveredItem.sub})` : ""}`
      : "";

  return (
    <div className="ai-vis">
      <div className="ai-vis-head">
        <b>{visual.title}</b>
        <span>{hoverHint || visual.subtitle || ""}</span>
      </div>

      {visual.kind === "kpis" && (
        <div className="ai-vis-kpis">
          {items.map((x, i) => (
            <div key={i} className={`ai-vis-kpi ${x.tone || "default"}`}>
              <div className="k">{x.label}</div>
              <div className="v">{fmtChartVal(x.value, visual.unit, x.valueText)}</div>
              {x.sub && <div className="s">{x.sub}</div>}
            </div>
          ))}
        </div>
      )}

      {visual.kind === "bar" &&
        (() => {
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
                      <span className="k">{x.label}</span>
                      {x.sub && <span className="s">{x.sub}</span>}
                      <span className="v">{fmtChartVal(x.value, visual.unit, x.valueText)}</span>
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
        })()}

      {visual.kind === "progress" && (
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
                  <span className="k">{x.label}</span>
                  {x.sub && <span className="s">{x.sub}</span>}
                  <span className="v">{x.valueText || `${Math.round(p * 10) / 10}%`}</span>
                </div>
                <div className={`ai-vis-track ${autoTone}${hasTick ? " has-tick" : ""}`}>
                  <i style={{ width: `${p.toFixed(1)}%` }} />
                  {hasTick && (
                    <span
                      className="q-elapsed"
                      style={{ ["--e" as string]: (x.elapsedPct as number).toFixed(1) }}
                      title={t("时间进度 {pct}%", { pct: Math.round(x.elapsedPct as number) })}
                    />
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {visual.kind === "donut" &&
        (() => {
          const vals = items.map((x) => Math.max(0, Number(x.value) || 0));
          const sum = vals.reduce((a, b) => a + b, 0) || 1;
          const R = 48;
          const C = 2 * Math.PI * R;
          let offset = 0;
          const centerPrimary =
            hoverIdx !== null && items[hoverIdx]
              ? `${Math.round((vals[hoverIdx] / sum) * 100)}%`
              : fmtChartVal(sum, visual.unit, "");

          return (
            <div className="ai-vis-donut">
              <svg viewBox="0 0 128 128" width="128" height="128" role="img" aria-label={visual.title}>
                <circle cx="64" cy="64" r={R} fill="none" stroke="var(--pill)" strokeWidth="18" />
                {items.map((_x, i) => {
                  const ratio = vals[i] / sum;
                  const len = ratio * C;
                  const col = VIS_COLORS[i % VIS_COLORS.length];
                  const curOffset = offset;
                  offset += len;
                  const dimmed = hoverIdx !== null && hoverIdx !== i;
                  return (
                    <circle
                      key={i}
                      cx="64"
                      cy="64"
                      r={R}
                      fill="none"
                      stroke={col}
                      strokeWidth={hoverIdx === i ? 20 : 18}
                      strokeDasharray={`${len.toFixed(2)} ${(C - len).toFixed(2)}`}
                      strokeDashoffset={(-curOffset).toFixed(2)}
                      transform="rotate(-90 64 64)"
                      style={{
                        opacity: dimmed ? 0.35 : 1,
                        transition: "opacity .15s, stroke-width .15s",
                        cursor: "pointer",
                      }}
                      onMouseEnter={() => setHoverIdx(i)}
                      onMouseLeave={() => setHoverIdx(null)}
                    />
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
                      onMouseEnter={() => setHoverIdx(i)}
                      onMouseLeave={() => setHoverIdx(null)}
                    >
                      <i className="dot" style={{ background: VIS_COLORS[i % VIS_COLORS.length] }} />
                      <span className="k">{x.label}</span>
                      {x.sub && <span className="s">{x.sub}</span>}
                      <span className="v">
                        {fmtChartVal(x.value, visual.unit, x.valueText)} <span className="faint">{share}%</span>
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })()}

      {visual.kind === "trend" &&
        (() => {
          const W = 760;
          const H = 160;
          const m = { t: 16, r: 10, b: 24, l: 48 };
          const iw = W - m.l - m.r;
          const ih = H - m.t - m.b;
          const vals = items.map((x) => Math.max(0, Number(x.value) || 0));
          const max = Math.max(1e-9, ...vals);
          const band = iw / Math.max(1, items.length);
          const bw = Math.max(4, Math.min(36, band * 0.65));
          const every = Math.max(1, Math.ceil(items.length / 10));

          return (
            <div className="ai-vis-trend">
              <svg viewBox={`0 0 ${W} ${H}`} height={H} role="img" aria-label={visual.title}>
                {[0, 1, 2].map((i) => {
                  const y = m.t + ih - (ih * i) / 2;
                  return (
                    <g key={i}>
                      <line x1={m.l} y1={y} x2={W - m.r} y2={y} />
                      <text x={m.l - 6} y={y + 3} textAnchor="end">
                        {fmtChartVal((max * i) / 2, visual.unit, "")}
                      </text>
                    </g>
                  );
                })}
                {items.map((x, i) => {
                  const h = (vals[i] / max) * ih;
                  const cx = m.l + band * i + band / 2;
                  let col = "var(--s1)";
                  if (x.tone === "danger") col = "var(--red)";
                  else if (x.tone === "warn") col = "var(--amber)";
                  else if (x.tone === "ok") col = "var(--green)";
                  const dimmed = hoverIdx !== null && hoverIdx !== i;
                  return (
                    <g key={i}>
                      <rect
                        x={Number((cx - bw / 2).toFixed(1))}
                        y={Number((m.t + ih - h).toFixed(1))}
                        width={Number(bw.toFixed(1))}
                        height={Number(Math.max(1, h).toFixed(1))}
                        rx="2.5"
                        fill={col}
                        style={{ opacity: dimmed ? 0.35 : 1, transition: "opacity .15s", cursor: "pointer" }}
                        onMouseEnter={() => setHoverIdx(i)}
                        onMouseLeave={() => setHoverIdx(null)}
                      />
                      {(i % every === 0 || i === items.length - 1) && (
                        <text x={Number(cx.toFixed(1))} y={H - 6} textAnchor="middle">
                          {x.label.slice(0, 10)}
                        </text>
                      )}
                    </g>
                  );
                })}
              </svg>
            </div>
          );
        })()}
    </div>
  );
}
