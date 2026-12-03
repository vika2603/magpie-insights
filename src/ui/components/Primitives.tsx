import type React from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { t } from "../../shared/i18n";
import { KINDS } from "../constants";
import { fmtClock, fmtCompact, fmtCount, fmtMoney, fmtPct, fmtUntil, niceStep, periodName } from "../format";

/* ------------------------------ 品牌与语义色映射 ------------------------------ */

export interface BrandPalette {
  color: string;
  soft: string;
}

export function brandOf(name: string | null | undefined): BrandPalette {
  const s = String(name || "").toLowerCase();
  if (/claude|anthropic/.test(s)) {
    return { color: "var(--brand-claude)", soft: "var(--brand-claude-soft)" };
  }
  if (/openai|chatgpt|gpt-|codex|\bo[134]-/.test(s)) {
    return { color: "var(--brand-openai)", soft: "var(--brand-openai-soft)" };
  }
  if (/gemini|antigravity|google|vertex/.test(s)) {
    return { color: "var(--brand-gemini)", soft: "var(--brand-gemini-soft)" };
  }
  if (/deepseek|qwen|kimi|moonshot|minimax/.test(s)) {
    return { color: "var(--brand-cyan)", soft: "var(--brand-cyan-soft)" };
  }
  if (/workbuddy|stepfun|glm|zhipu|cursor/.test(s)) {
    return { color: "var(--brand-purple)", soft: "var(--brand-purple-soft)" };
  }
  return { color: "var(--brand-rose)", soft: "var(--brand-rose-soft)" };
}

export function BrandDot({ name }: { name: string | null | undefined }) {
  const { color } = brandOf(name);
  return <i className="brand-dot" style={{ background: color }} aria-hidden="true" />;
}

export function HitRate({ value }: { value: number | null | undefined }) {
  if (value === null || value === undefined) return <span className="zero-muted">—</span>;
  let cls = "hit-mid";
  if (value >= 0.9) cls = "hit-good";
  else if (value < 0.75) cls = "hit-low";
  return <span className={cls}>{fmtPct(value)}</span>;
}

/* ------------------------------ 图标 ------------------------------ */

export function SparkleIcon() {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
      <path
        d="M8 1.8 9.6 6.4 14.2 8 9.6 9.6 8 14.2 6.4 9.6 1.8 8 6.4 6.4Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function RefreshIcon() {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
      <path
        d="M13 8a5 5 0 1 1-1.35-3.4M13 2.8v2.7h-2.7"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function SettingsIcon() {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
      <circle cx="8" cy="8" r="2.2" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path
        d="M8 2.2v1.3M8 12.5v1.3M2.2 8h1.3M12.5 8h1.3M3.9 3.9l.95.95M11.15 11.15l.95.95M12.1 3.9l-.95.95M4.85 11.15l-.95.95"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function ChevronIcon() {
  return (
    <svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true">
      <path
        d="m5.5 6.8 2.5 2.5 2.5-2.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function ExpandCaret({ open = false }: { open?: boolean }) {
  return (
    <span className={`caret${open ? " open" : ""}`} aria-hidden="true">
      <svg viewBox="0 0 12 12" width="10" height="10" fill="none">
        <path
          d="M4.5 3 7.5 6 4.5 9"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </span>
  );
}

export function CheckIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path
        d="m3.5 8.5 3 3 6-7"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function SearchIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <circle cx="7" cy="7" r="4.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path d="m10.5 10.5 3 3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

export function ArrowLeftIcon() {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
      <path
        d="M10 4 6 8l4 4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function ArrowRightIcon() {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
      <path
        d="m6 4 4 4-4 4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function ClockIcon() {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
      <path
        d="M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM8 5v3.2l2 1.3"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/* ------------------------------ 分段与标签（带滑块动画） ------------------------------ */

function useThumbPosition(ref: React.RefObject<HTMLElement | null>, depKey: string) {
  const placedRef = useRef(false);

  useLayoutEffect(() => {
    const box = ref.current;
    if (!box) return;
    const place = (instant: boolean) => {
      const thumb = box.querySelector<HTMLElement>(":scope > .thumb");
      const on = box.querySelector<HTMLElement>(":scope > .on");
      if (!thumb) return;
      if (instant) thumb.style.transition = "none";
      thumb.style.opacity = on ? "1" : "0";
      if (on) {
        thumb.style.transform = `translateX(${on.offsetLeft}px)`;
        thumb.style.width = `${on.offsetWidth}px`;
      }
      if (instant) {
        void thumb.offsetWidth;
        thumb.style.transition = "";
      }
    };
    place(!placedRef.current);
    placedRef.current = true;
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => place(true)) : null;
    ro?.observe(box);
    return () => ro?.disconnect();
  }, [ref, depKey]);
}

export function SegGroup({
  items,
  current,
  onSelect,
}: {
  items: readonly [string, string][];
  current: string;
  onSelect: (id: string) => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const dep = `${current}|${items.map((x) => x[1]).join(",")}`;
  useThumbPosition(ref, dep);

  useEffect(() => {
    const on = ref.current?.querySelector<HTMLButtonElement>("button.on");
    if (!on) return;
    try {
      on.scrollIntoView({ block: "nearest", inline: "nearest" });
    } catch {
      /* ignore */
    }
  }, [current]);

  return (
    <div className="segs" role="group" ref={ref}>
      <i className="thumb" />
      {items.map(([id, name]) => (
        <button
          key={id}
          type="button"
          className={`opt${id === current ? " on" : ""}`}
          aria-pressed={id === current}
          onClick={() => onSelect(id)}
        >
          {name}
        </button>
      ))}
    </div>
  );
}

function TabIcon({ id }: { id: string }) {
  const props = {
    viewBox: "0 0 16 16",
    width: 13.5,
    height: 13.5,
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.45,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
  };
  if (id === "overview") {
    return (
      <svg {...props}>
        <rect x="2.2" y="2.2" width="4.8" height="4.8" rx="1.2" />
        <rect x="9" y="2.2" width="4.8" height="4.8" rx="1.2" />
        <rect x="2.2" y="9" width="4.8" height="4.8" rx="1.2" />
        <rect x="9" y="9" width="4.8" height="4.8" rx="1.2" />
      </svg>
    );
  }
  if (id === "analysis") {
    return (
      <svg {...props}>
        <rect x="2.2" y="2.5" width="11.6" height="11" rx="1.8" />
        <path d="M2.2 6.4h11.6M6.4 6.4v7.1" />
      </svg>
    );
  }
  if (id === "requests") {
    return (
      <svg {...props}>
        <path d="M2 8.2h2.4l1.5-3.8 2.4 7.2 1.7-3.4H14" />
      </svg>
    );
  }
  if (id === "accounts") {
    return (
      <svg {...props}>
        <path d="M8 2.4 13.6 5.4 8 8.4 2.4 5.4 8 2.4Z" />
        <path d="M2.4 8.2 8 11.2l5.6-3" />
        <path d="M2.4 10.9 8 13.9l5.6-3" />
      </svg>
    );
  }
  if (id === "anomalies") {
    return (
      <svg {...props}>
        <path d="M7.22 2.9a.9.9 0 0 1 1.56 0l5.05 8.85a.9.9 0 0 1-.78 1.35H2.95a.9.9 0 0 1-.78-1.35L7.22 2.9Z" />
        <path d="M8 6.2v2.9" />
        <circle cx="8" cy="11.1" r="0.65" fill="currentColor" stroke="none" />
      </svg>
    );
  }
  return (
    <svg {...props}>
      <path d="M3 4.3A1.8 1.8 0 0 1 4.8 2.5h6.4A1.8 1.8 0 0 1 13 4.3v5.1a1.8 1.8 0 0 1-1.8 1.8H7.4L4.7 13.4a.45.45 0 0 1-.73-.35V11.2H4.8A1.8 1.8 0 0 1 3 9.4V4.3Z" />
      <circle cx="6.4" cy="6.9" r="0.75" fill="currentColor" stroke="none" />
      <circle cx="9.6" cy="6.9" r="0.75" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function NavTabs({
  items,
  current,
  onSelect,
  onPrefetch,
}: {
  items: readonly [string, string][];
  current: string;
  onSelect: (id: string) => void;
  onPrefetch?: (id: string) => void;
}) {
  const navRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const active = navRef.current?.querySelector<HTMLButtonElement>("button.on");
    if (!active) return;
    try {
      active.scrollIntoView({ block: "nearest", inline: "nearest" });
    } catch {
      /* ignore */
    }
  }, [current]);

  return (
    <nav ref={navRef} className="ptabs" role="tablist">
      {items.map(([id, name]) => (
        <button
          key={id}
          type="button"
          role="tab"
          className={id === current ? "on" : ""}
          aria-selected={id === current}
          onMouseEnter={id !== current && onPrefetch ? () => onPrefetch(id) : undefined}
          onFocus={id !== current && onPrefetch ? () => onPrefetch(id) : undefined}
          onClick={() => onSelect(id)}
        >
          <TabIcon id={id} />
          <span>{name}</span>
        </button>
      ))}
    </nav>
  );
}

/* ------------------------------ 卡片与徽章 ------------------------------ */

export function Card({
  head,
  children,
  className = "",
  style,
  id,
}: {
  head?: React.ReactNode;
  children?: React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
  id?: string;
}) {
  return (
    <section className={`subscription-card${className ? ` ${className}` : ""}`} style={style} id={id}>
      {head && <div className="subscription-head">{head}</div>}
      {children}
    </section>
  );
}

export function Badge({ children, kind = "", title }: { children: React.ReactNode; kind?: string; title?: string }) {
  return (
    <span className={`badge${kind ? ` ${kind}` : ""}`} title={title}>
      {children}
    </span>
  );
}

export function KindBadge({ kind }: { kind: string }) {
  return (
    <Badge kind={kind === "error" || kind === "rejected" ? "danger" : "off"}>
      {KINDS[kind] ? t(KINDS[kind]) : kind}
    </Badge>
  );
}

export function ErrCount({ n }: { n: number | null | undefined }) {
  if (n === null || n === undefined) return <span className="zero-muted">—</span>;
  if (n > 0)
    return (
      <span className="bad" style={{ fontWeight: 600 }}>
        {fmtCount(n)}
      </span>
    );
  return <span className="zero-muted">0</span>;
}

export function CostDelta({ now, prev }: { now: number; prev: number | null | undefined }) {
  if (prev === null || prev === undefined) return null;
  const diff = now - prev;
  if (Math.abs(diff) < 0.01) return null;
  if (prev < 0.01) return <div className="delta up">{t("新增")}</div>;
  const ratio = diff / prev;
  const cls = diff > 0 ? "up" : "down";
  const sign = diff > 0 ? "+" : "−";
  const pctStr = Math.abs(ratio) >= 10 ? ">999%" : `${Math.round(Math.abs(ratio) * 100)}%`;
  return (
    <div
      className={`delta ${cls}`}
      title={t("上周期 {prev}，变化 {diff}", { prev: fmtMoney(prev), diff: `${sign}${fmtMoney(Math.abs(diff))}` })}
    >
      {sign}
      {fmtMoney(Math.abs(diff))} ({sign}
      {pctStr})
    </div>
  );
}

/* ------------------------------ 额度条与迷你曲线 ------------------------------ */

export function QuotaWindow({
  name,
  usedPct,
  figure,
  elapsed,
  reset,
  tone,
}: {
  name: string;
  usedPct: number;
  figure?: string;
  elapsed?: number | null;
  reset?: React.ReactNode;
  tone?: "ok" | "warn" | "danger" | "default";
}) {
  const used = Math.min(100, Math.max(0, usedPct));
  const hasElapsed = elapsed !== null && elapsed !== undefined;
  let level = "";
  if (tone) {
    if (tone !== "default") level = tone;
  } else if (used >= 85) level = "danger";
  else if (used >= 65) level = "warn";
  else if (used > 0) level = "ok";
  return (
    <div className="quota">
      <div className="quota-labels">
        <span className="quota-name">{name}</span>
        <span className={`quota-n${level ? ` ${level}` : ""}`}>{figure || t("已用 {pct}%", { pct: used })}</span>
      </div>
      <div className={`quota-track${hasElapsed ? " elapsed" : ""}${level ? ` ${level}` : ""}`}>
        <i style={{ width: `${used}%` }} />
        {hasElapsed && (
          <span className="q-elapsed" style={{ ["--e" as string]: ((elapsed as number) * 100).toFixed(1) }} />
        )}
      </div>
      {reset && <div className="quota-reset">{reset}</div>}
    </div>
  );
}

export function LimitWindow({ limit }: { limit: any }) {
  const pctUsed = Math.round((limit.cost / limit.costLimit) * 1000) / 10;
  let reset: React.ReactNode = null;
  if (limit.spent) {
    reset = <span className="quota-pace over">{t("已用完")}</span>;
  } else if (limit.reset && !String(limit.reset).startsWith("21")) {
    reset = <span>{t("{time} 重置 · {left}", { time: fmtClock(limit.reset), left: fmtUntil(limit.reset) })}</span>;
  }
  return (
    <QuotaWindow
      name={periodName(limit.period)}
      usedPct={pctUsed}
      figure={`${fmtMoney(limit.cost)} / ${fmtMoney(limit.costLimit)}`}
      reset={reset}
    />
  );
}

export function BurnSpark({ curve, status }: { curve?: number[]; status?: string }) {
  if (!curve || curve.length < 2) return null;
  const W = 96;
  const H = 20;
  const d = curve
    .map((v, i) => {
      const x = (i / (curve.length - 1)) * (W - 2) + 1;
      const y = H - 2 - (Math.max(0, Math.min(100, v)) / 100) * (H - 4);
      return `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join("");
  return (
    <svg className={`burn-spark ${status || ""}`} viewBox={`0 0 ${W} ${H}`} width={W} height={H} aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

export function MiniSpark({ values, color }: { values: number[]; color: string }) {
  const W = 120;
  const H = 22;
  const n = values.length || 1;
  const max = Math.max(1, ...values);
  const bw = W / n;
  return (
    <svg className="spark" viewBox={`0 0 ${W} ${H}`} width={W} height={H} aria-hidden="true">
      {values.map((v, i) => {
        if (!v) return null;
        const h = Math.max(2, (v / max) * (H - 1));
        return (
          <rect
            key={i}
            x={Number((i * bw).toFixed(2))}
            y={Number((H - 1 - h).toFixed(2))}
            width={Number(Math.max(1, bw - (bw > 3 ? 1 : 0)).toFixed(2))}
            height={Number(h.toFixed(2))}
            fill={color}
          />
        );
      })}
      <line x1="0" x2={W} y1={H - 0.5} y2={H - 0.5} />
    </svg>
  );
}

/* ------------------------------ 堆叠柱状图（响应式 React SVG） ------------------------------ */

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

export interface TooltipState {
  x: number;
  y: number;
  content: React.ReactNode;
}

export type ShowTipFn = (content: React.ReactNode, e: React.MouseEvent) => void;
export type HideTipFn = () => void;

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
  onDrill?: (time: string, hourly: boolean) => void;
  onShowTip?: ShowTipFn;
  onHideTip?: HideTipFn;
}) {
  const boxRef = useRef<HTMLDivElement | null>(null);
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

  const fmt = (v: number) => {
    if (metric === "cost") return fmtMoney(v);
    if (metric === "tokens") return fmtCompact(v);
    return fmtCount(v);
  };
  const color = (slot: number) => (slot < 0 ? "var(--other)" : `var(--s${slot + 1})`);

  const W = Math.max(320, width);
  const H = height;
  const m = { l: 52, r: 4, t: 8, b: 24 };
  const iw = W - m.l - m.r;
  const ih = H - m.t - m.b;
  const max = Math.max(...stacks.map((s) => s.total), 0);
  const step = niceStep(max / 4);
  const top = Math.max(step * Math.ceil(max / step), step);
  const y = (v: number) => m.t + ih - (v / top) * ih;
  const n = stacks.length || 1;
  const band = iw / n;
  const bw = Math.max(2, Math.min(36, band * 0.62));
  const every = Math.ceil(n / Math.max(1, Math.floor(iw / 56)));

  const ticks: number[] = [];
  for (let v = 0; v <= top + 1e-9; v += step) ticks.push(v);

  return (
    <div className={`chart${highlightSeries ? " dimming" : ""}`} id={id} ref={boxRef} onMouseLeave={onHideTip}>
      <svg viewBox={`0 0 ${W} ${H}`} height={H} role="img">
        {ticks.map((v, ti) => (
          <g key={ti}>
            <line x1={m.l} x2={W - m.r} y1={y(v)} y2={y(v)} className={v === 0 ? "axis" : "grid"} strokeWidth="1" />
            <text x={m.l - 8} y={y(v) + 4} textAnchor="end">
              {metric === "cost" ? `$${fmtCompact(v)}` : fmtCompact(v)}
            </text>
          </g>
        ))}
        {stacks.map((s, i) => {
          const x = m.l + band * i + (band - bw) / 2;
          let base = 0;
          const dim = focus && s.time.slice(0, 10) !== focus ? 0.3 : undefined;
          const time = s.time || "";
          const lab = hourly ? t("{hour}时", { hour: time.slice(11, 13) }) : time.slice(5, 10);

          const renderTip = () => {
            const topParts = [...s.parts].sort((a, b) => b.v - a.v).slice(0, 10);
            return (
              <>
                <b>{hourly ? fmtClock(time) : time.slice(0, 10)}</b>
                <div>
                  <span>{t("合计")}</span> {fmt(s.total)}
                </div>
                {s.parts.length > 1 &&
                  topParts.map((p) => (
                    <div key={p.id}>
                      <i className="dot" style={{ background: color(p.slot) }} />
                      {label(p.id)} <span>{fmt(p.v)}</span>
                    </div>
                  ))}
                {drillable && (
                  <div>
                    <span>{hourly ? t("点击查看这一小时") : t("点击查看这一天")}</span>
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
              {i % every === 0 && (
                <text x={m.l + band * i + band / 2} y={H - 6} textAnchor="middle">
                  {lab}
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
                onClick={drillable && onDrill ? () => onDrill(time, hourly) : undefined}
              />
            </g>
          );
        })}
      </svg>
    </div>
  );
}

/* ------------------------------ 全局悬浮提示与 Toast ------------------------------ */

export function TooltipLayer({ tip }: { tip: TooltipState | null }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 8, top: 8 });

  useLayoutEffect(() => {
    if (!tip || !ref.current) return;
    const w = ref.current.offsetWidth;
    const h = ref.current.offsetHeight;
    let x = tip.x + 14;
    let y = tip.y + 14;
    if (x + w > window.innerWidth - 8) x = tip.x - w - 14;
    if (y + h > window.innerHeight - 8) y = tip.y - h - 14;
    setPos({ left: Math.max(8, x), top: Math.max(8, y) });
  }, [tip]);

  if (!tip) return null;
  return (
    <div id="tip" className="heat-tip" ref={ref} style={{ left: pos.left, top: pos.top }}>
      {tip.content}
    </div>
  );
}

export function ToastLayer({ text }: { text: string }) {
  if (!text) return null;
  return (
    <div id="toast" className="heat-tip toast">
      {text}
    </div>
  );
}
