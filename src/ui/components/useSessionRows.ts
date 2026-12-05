// The sessions list's open row, and each panel's state kept for Back and Forward to return to (stepMemory.ts).
import type React from "react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { forgetFor, keepFor, restoredFor } from "../stepMemory";
import { imeKey } from "./Primitives";
import type { Loaded } from "./SessionPanel";

const rowEl = (key: string) => document.querySelector<HTMLElement>(`[data-sess-row="${CSS.escape(key)}"]`);
export const sessionPanelId = (key: string): string => `sess-panel-${key.replace(/[^\w-]/g, "_")}`;
export const headerBottom = (): number =>
  document.querySelector<HTMLElement>("header.bar")?.getBoundingClientRect().bottom || 0;

/* ------------------------------ Kept panels ------------------------------ */

/** What a panel shows, kept for Back and Forward to return to (stepMemory.ts). */
export interface Kept {
  view: Loaded;
  find: string;
  hit?: number;
  hitCut?: boolean;
  /** Keys of the folds and long texts open. */
  open: Set<string>;
}

const ROW_KEY = "session-row";
export const panelKey = (id: string, agent: string) => `session-panel\n${id}\n${agent}`;

/** Drops what the panels of session `id` kept, when its row is closed. */
const forgetPanels = (id: string): void => forgetFor(panelKey(id, ""));

/**
 * Which session row is open, and the props of a row: a click, Enter or Space toggles it, Esc on it closes it. The
 * row toggled keeps its place on screen while the panels around it open and close; one closed from far below comes
 * back just under the page's header.
 */
export function useSessionRows() {
  const [open, setOpen] = useState(() => restoredFor<string>(ROW_KEY) ?? "");
  const openRef = useRef(open);
  openRef.current = open;
  const anchorRef = useRef<{ key: string; top: number; focus: boolean } | null>(null);

  const remember = (key: string, focus: boolean) => {
    const el = rowEl(key);
    anchorRef.current = el ? { key, top: el.getBoundingClientRect().top, focus } : null;
  };
  const toggle = useCallback((key: string) => {
    remember(key, false);
    if (openRef.current) forgetPanels(openRef.current);
    setOpen(openRef.current === key ? "" : key);
  }, []);
  const close = useCallback((key: string) => {
    remember(key, true);
    forgetPanels(key);
    setOpen("");
  }, []);

  useEffect(() => {
    if (open) keepFor(ROW_KEY, open);
    else forgetFor(ROW_KEY);
  }, [open]);

  useLayoutEffect(() => {
    const a = anchorRef.current;
    anchorRef.current = null;
    const el = a && rowEl(a.key);
    if (!a || !el) return;
    const top = headerBottom();
    const want = a.top < top ? top + 8 : a.top;
    const moved = el.getBoundingClientRect().top - want;
    if (Math.abs(moved) > 0.5) window.scrollBy(0, moved);
    if (a.focus) el.focus({ preventScroll: true });
  }, [open]);

  const rowProps = (key: string) => {
    const isOpen = open === key;
    return {
      tabIndex: 0,
      "data-sess-row": key,
      "aria-expanded": isOpen,
      "aria-controls": isOpen ? sessionPanelId(key) : undefined,
      onClick: (e: React.MouseEvent) => {
        const inner = (e.target as Element).closest("button, a[href], input, select, textarea, [role=button]");
        if (inner && inner !== e.currentTarget && e.currentTarget.contains(inner)) return;
        toggle(key);
      },
      onKeyDown: (e: React.KeyboardEvent) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          toggle(key);
        } else if (isOpen && e.key === "Escape" && !imeKey(e.nativeEvent)) {
          e.preventDefault();
          e.stopPropagation();
          close(key);
        }
      },
    };
  };
  return { open, close, rowProps };
}
