// Small shared pieces of every view: brand colours, keyboard access, cards, badges, and the tooltip and toast
// layers. Icons, tables, charts, meters and segmented controls have modules of their own.
import type React from "react";
import { useLayoutEffect, useRef, useState } from "react";
import { KIND_LABELS, type RecordKind } from "../../shared/constants";
import { t } from "../../shared/i18n";
import { fmtChange, fmtCount, fmtMoney, fmtPct } from "../format";

/* ------------------------------ Brand and semantic color mapping ------------------------------ */

interface BrandPalette {
  /** Text in the brand's hue, readable on `soft`. */
  color: string;
  soft: string;
  /** The brand's own colour, for dots. */
  dot: string;
}

function brandSlot(s: string): string {
  if (/claude|anthropic/.test(s)) return "claude";
  if (/openai|chatgpt|gpt-|codex|\bo[134]-/.test(s)) return "openai";
  if (/gemini|antigravity|google|vertex/.test(s)) return "gemini";
  if (/deepseek|qwen|kimi|moonshot|minimax/.test(s)) return "cyan";
  if (/workbuddy|stepfun|glm|zhipu|cursor/.test(s)) return "purple";
  return "rose";
}

function brandOf(name: string | null | undefined): BrandPalette {
  const slot = brandSlot(String(name || "").toLowerCase());
  return { color: `var(--brand-${slot}-ink)`, soft: `var(--brand-${slot}-soft)`, dot: `var(--brand-${slot})` };
}

export function BrandDot({ name }: { name: string | null | undefined }) {
  return <i className="brand-dot" style={{ background: brandOf(name).dot }} aria-hidden="true" />;
}

/** The model that cost most, and how many others there were; `all` names each of them. */
export function ModelsCell({ topModel, modelsCount, all }: { topModel: string; modelsCount: number; all?: string[] }) {
  const others = modelsCount > 1 ? `+${modelsCount - 1}` : "";
  return (
    <span className="brand-inline" title={all?.join("\n") ?? [topModel, others].filter(Boolean).join(" ")}>
      {topModel && <BrandDot name={topModel} />}
      <span className="mono">{topModel || "—"}</span>
      {others && <span className="faint">{others}</span>}
    </span>
  );
}

export function HitRate({ value }: { value: number | null | undefined }) {
  if (value === null || value === undefined) return <span className="zero-muted">—</span>;
  let cls = "hit-mid";
  // None at all is a model or provider without a cache rather than one used badly.
  if (value === 0) cls = "zero-muted";
  else if (value >= 0.9) cls = "hit-good";
  else if (value < 0.75) cls = "hit-low";
  return <span className={cls}>{fmtPct(value)}</span>;
}

/* ------------------------------ Keyboard access ------------------------------ */

/**
 * A key the input method takes: Enter that picks a candidate, Escape that drops one. WebKit, magpie's window,
 * ends the composition before that key's keydown, so isComposing is false there and only keyCode 229 tells.
 */
export function imeKey(e: KeyboardEvent): boolean {
  return e.isComposing || e.keyCode === 229;
}

/** Whether a finger is the main pointer, as on a phone, whose keyboard comes up over the page and has no Shift+Enter. */
export const isTouch = (): boolean => Boolean(window.matchMedia?.("(pointer: coarse)").matches);

/**
 * Props that make a clickable row or block reachable with Tab and usable with Enter or Space, as a button is.
 * A button, link or field inside it keeps its own clicks.
 */
export function pressable(onPress: () => void) {
  return {
    tabIndex: 0,
    onClick: (e: React.MouseEvent) => {
      const inner = (e.target as Element).closest("button, a[href], input, select, textarea, [role=button]");
      if (inner && inner !== e.currentTarget && e.currentTarget.contains(inner)) return;
      onPress();
    },
    onKeyDown: (e: React.KeyboardEvent) => {
      // A button or link inside the row handles its own keys
      if (e.target !== e.currentTarget) return;
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        onPress();
      }
    },
  };
}

/* ------------------------------ Cards and badges ------------------------------ */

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

/** A card head's subtitle: it is cut to one line, so its tooltip holds the whole text. */
export function CardNote({ text, id }: { text: string; id?: string }) {
  return (
    <span className="plan" id={id} title={text}>
      {text}
    </span>
  );
}

export function Badge({ children, kind = "", title }: { children: React.ReactNode; kind?: string; title?: string }) {
  return (
    <span className={`badge${kind ? ` ${kind}` : ""}`} title={title}>
      {children}
    </span>
  );
}

/** The model that answered a request in place of the one it was sent to; nothing where that one did. */
export function AnsweredBy({ served }: { served?: string }) {
  if (!served) return null;
  const text = t("Answered by {model}", { model: served });
  return (
    <div className="clip answered-by" title={text}>
      {text}
    </div>
  );
}

/** A record kind's name; a kind the page does not know is shown as sent. */
export function kindLabel(kind: string): string {
  const label: string | undefined = KIND_LABELS[kind as RecordKind];
  return label ? t(label) : kind;
}

export function KindBadge({ kind }: { kind: string }) {
  return <Badge kind={kind === "error" || kind === "rejected" ? "danger" : "off"}>{kindLabel(kind)}</Badge>;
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
  if (prev < 0.01) return <div className="delta up">{t("New")}</div>;
  const ratio = diff / prev;
  const cls = diff > 0 ? "up" : "down";
  const sign = diff > 0 ? "+" : "−";
  return (
    <div
      className={`delta ${cls}`}
      title={t("Previous period: {prev}, change: {diff}", {
        prev: fmtMoney(prev),
        diff: `${sign}${fmtMoney(Math.abs(diff))}`,
      })}
    >
      {sign}
      {fmtMoney(Math.abs(diff))} ({fmtChange(ratio)})
    </div>
  );
}

/* ------------------------------ Global hover tooltip and toast ------------------------------ */

export interface TooltipState {
  x: number;
  y: number;
  content: React.ReactNode;
}

export type ShowTipFn = (content: React.ReactNode, e: React.MouseEvent) => void;
export type HideTipFn = () => void;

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

/** A button a toast offers while it shows, such as Undo. */
export interface ToastAction {
  label: string;
  run: () => void;
}

export function ToastLayer({ text, action }: { text: string; action?: ToastAction }) {
  if (!text) return null;
  return (
    <div id="toast" className={`heat-tip toast${action ? " has-action" : ""}`} role="status">
      {text}
      {action && (
        <button type="button" className="toast-action" onClick={action.run}>
          {action.label}
        </button>
      )}
    </div>
  );
}
