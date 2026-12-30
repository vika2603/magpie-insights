// Where a pop-up goes, and the keyboard inside one.
import type React from "react";

export interface PopAnchor {
  name: string;
  rect: DOMRect;
  width?: number;
  preferAbove?: boolean;
}

/** The least room between a pop-up and the window's edge. */
const EDGE = 8;

/**
 * Under `rect`, or over it where there is more room. A pop-up is `width` wide; one sized by its content (`fit`) takes
 * that at most, and fitPop keeps it on the screen.
 */
export function popStyle(
  rect: DOMRect,
  width: number,
  { above: preferAbove = false, fit = false } = {},
): React.CSSProperties {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const w = Math.min(width, Math.max(220, vw - 2 * EDGE));
  const left = Math.max(EDGE, Math.min(rect.left, vw - w - EDGE));
  const below = Math.max(0, vh - rect.bottom - 16);
  const above = Math.max(0, rect.top - 16);
  const box = {
    ...(fit ? { width: "max-content", maxWidth: w } : { width: w }),
    left,
    ["--ox" as string]: `${rect.left + rect.width / 2 - left}px`,
  };
  if (preferAbove || (below < 220 && above > below))
    return {
      ...box,
      bottom: Math.max(EDGE, vh - rect.top + 6),
      maxHeight: Math.max(140, Math.min(340, above)),
    };
  return { ...box, top: Math.max(EDGE, rect.bottom + 6), maxHeight: Math.max(140, Math.min(360, below)) };
}

/** Puts a pop-up sized by its content at `rect`, and keeps the width it has now, so that searching does not narrow it. */
export function fitPop(box: HTMLElement | null, rect: DOMRect): void {
  if (!box) return;
  box.style.minWidth = "";
  const width = Math.ceil(box.getBoundingClientRect().width);
  box.style.minWidth = `${width}px`;
  box.style.left = `${Math.max(EDGE, Math.min(rect.left, window.innerWidth - width - EDGE))}px`;
}

/**
 * Tab and Shift+Tab go round the controls of an open dialog or picker, so focus never sits behind it on the
 * page. From anywhere else, Tab goes to its first control and Shift+Tab to its last.
 */
export function keepTabInside(box: HTMLElement, e: { key: string; shiftKey: boolean; preventDefault(): void }): void {
  if (e.key !== "Tab") return;
  const stops = [...box.querySelectorAll<HTMLElement>("button, input, select, textarea, a[href], [tabindex]")].filter(
    (x) => x.tabIndex >= 0 && !x.matches(":disabled") && x.getClientRects().length > 0,
  );
  if (!stops.length) return;
  const at = stops.indexOf(document.activeElement as HTMLElement);
  if (e.shiftKey ? at <= 0 : at === -1 || at === stops.length - 1) {
    e.preventDefault();
    stops[e.shiftKey ? stops.length - 1 : 0].focus();
  }
}
