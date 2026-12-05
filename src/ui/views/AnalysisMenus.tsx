// The Analysis card's head, a sentence of pickers, and its menus and icons.
import type React from "react";
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { t } from "../../shared/i18n";
import type { AnalysisData } from "../../shared/views";
import { around } from "../analysisCells";
import { ChevronIcon, MoreIcon } from "../components/Icons";
import { keepTabInside, popStyle } from "../components/Popovers";

export function CloseIcon() {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
      <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

export function InfoIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <g fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
        <circle cx="8" cy="8" r="6" />
        <path d="M8 7.2v3.6" />
      </g>
      <circle cx="8" cy="5" r="0.9" fill="currentColor" />
    </svg>
  );
}

/**
 * A popover menu at `anchor`, drawn over the page so no table box clips it. A press outside, Escape or a resize
 * closes it; Escape goes no further, so it does not also close the details under it.
 */
export function MenuPop({
  anchor,
  label,
  width = 280,
  onClose,
  children,
}: {
  anchor: HTMLElement;
  label: string;
  width?: number;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const close = (refocus: boolean) => {
      closeRef.current();
      if (refocus) anchor.focus({ preventScroll: true });
    };
    const down = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node) && !anchor.contains(e.target as Node)) close(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopImmediatePropagation();
      close(true);
    };
    const resize = () => close(false);
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key, true);
    window.addEventListener("resize", resize);
    ref.current?.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key, true);
      window.removeEventListener("resize", resize);
    };
  }, [anchor]);
  return createPortal(
    <div
      ref={ref}
      className="pop aa-menu"
      role="menu"
      aria-label={label}
      style={popStyle(anchor.getBoundingClientRect(), width)}
      onKeyDown={(e) => keepTabInside(e.currentTarget, e)}
    >
      <div className="aa-menu-body">{children}</div>
    </div>,
    document.body,
  );
}

export function MenuItem({
  onClick,
  title,
  children,
}: {
  onClick: () => void;
  title?: string;
  children: React.ReactNode;
}) {
  return (
    <button type="button" role="menuitem" className="aa-menu-item" title={title} onClick={onClick}>
      {children}
    </button>
  );
}

/** A picker in the card's sentence: its value and a chevron, opening the searchable list `name`. */
export function SentencePick({
  name,
  value,
  onOpenPicker,
  label,
}: {
  name: string;
  value: string;
  label: string;
  onOpenPicker: (name: string, btn: HTMLElement) => void;
}) {
  return (
    <button
      type="button"
      className="aa-pick"
      data-pick={name}
      aria-haspopup="dialog"
      aria-label={`${label}: ${value}`}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => onOpenPicker(name, e.currentTarget)}
    >
      {value}
      <ChevronIcon />
    </button>
  );
}

interface AnalysisSentenceProps {
  d: AnalysisData;
  mName: string;
  /** The card's ⋯ menu shows. */
  menuOpen: boolean;
  onOpenPicker: (name: string, btn: HTMLElement) => void;
  onSwap(): void;
  onOpenMenu(e: React.MouseEvent<HTMLElement>): void;
}

/** The card's head: one sentence of pickers, and the card's ⋯ menu. */
export function AnalysisSentence({ d, mName, menuOpen, onOpenPicker, onSwap, onOpenMenu }: AnalysisSentenceProps) {
  const split = Boolean(d.colDim);
  const cmp = d.compare;
  const [rowsBefore, rowsAfter] = around(t("rows by {dim}"), "{dim}");
  const [colsBefore, colsAfter] = around(t("columns by {dim}"), "{dim}");
  const [vsBefore, vsAfter] = around(t("vs {period}"), "{period}");
  return (
    <div className="aa-sentence">
      <SentencePick name="metric" label={t("Metric")} value={mName} onOpenPicker={onOpenPicker} />
      <span className="aa-clause">
        <span className="aa-dot" aria-hidden="true" />
        {rowsBefore}
        <SentencePick name="rows" label={t("Row")} value={d.dims[d.rowDim]} onOpenPicker={onOpenPicker} />
        {rowsAfter}
      </span>
      <span className="aa-clause">
        <span className="aa-dot" aria-hidden="true" />
        {split && colsBefore}
        <SentencePick
          name="cols"
          label={t("Column")}
          value={d.colDim ? d.dims[d.colDim] : t("No split")}
          onOpenPicker={onOpenPicker}
        />
        {split && colsAfter}
        {split && (
          <button
            type="button"
            className="aa-icon aa-swap"
            title={t("Swap rows and columns")}
            aria-label={t("Swap rows and columns")}
            onClick={onSwap}
          >
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
              <path
                d="M2.5 5.5h10M10 3l2.5 2.5L10 8M13.5 10.5h-10M6 8l-2.5 2.5L6 13"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        )}
      </span>
      <span className="aa-clause">
        <span className="aa-dot" aria-hidden="true" />
        {vsBefore}
        <SentencePick
          name="vs"
          label={t("Compare with")}
          value={cmp ? cmp.label : t("None")}
          onOpenPicker={onOpenPicker}
        />
        {vsAfter}
      </span>
      <span className="grow" />
      <button
        type="button"
        className="aa-icon"
        aria-label={t("More actions")}
        title={t("More actions")}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        data-menu="card"
        onMouseDown={(e) => e.stopPropagation()}
        onClick={onOpenMenu}
      >
        <MoreIcon />
      </button>
    </div>
  );
}
