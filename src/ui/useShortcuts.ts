import { useEffect, useRef } from "react";
import { VIEWS } from "../shared/constants";
import { IS_MAC } from "./components/PageChrome";
import { imeKey } from "./components/Primitives";
import type { LocalUi, UrlChanges } from "./urlState";

const isTextField = (el: Element | null): boolean =>
  el instanceof HTMLElement &&
  (el.isContentEditable || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.tagName === "INPUT");

/** What the page's keyboard shortcuts act on, as the page is at the key press. */
export interface ShortcutTargets {
  view: () => string;
  query: () => URLSearchParams;
  /** A dialog holds the keyboard. */
  modal: boolean;
  /** A popover is open, which Escape closes first. */
  popOpen: boolean;
  closePops: () => void;
  dockOpen: boolean;
  openDock: () => void;
  closeDock: () => void;
  go: (changes: UrlChanges, opts?: { replace?: boolean }) => Promise<void>;
  stepBy: (delta: -1 | 1) => Promise<void>;
  /** Changes controls that only show data the page has, such as the failures view's open cause panel. */
  setUi: (patch: Partial<LocalUi>) => void;
}

/**
 * The page's shortcuts: Cmd+K/Ctrl+K opens or closes the screen-sharing AI, Back and Forward as a browser binds
 * them, the number keys open the views in tab order, / searches, r refreshes, and Escape closes what is open,
 * innermost first.
 */
export function useShortcuts(targets: ShortcutTargets): void {
  const targetsRef = useRef(targets);
  targetsRef.current = targets;
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const k = targetsRef.current;
      if ((e.metaKey || e.ctrlKey) && !e.altKey && (e.key === "k" || e.key === "K")) {
        if (k.view() !== "ai" && !k.modal) {
          e.preventDefault();
          if (k.dockOpen) k.closeDock();
          else k.openDock();
        }
        return;
      }
      // Back and Forward as a browser binds them: ⌘[ ⌘] on a Mac, Alt+← Alt+→ elsewhere
      const stepKey =
        (IS_MAC && e.metaKey && !e.altKey && !e.ctrlKey && (e.key === "[" || e.key === "]")) ||
        (!IS_MAC && e.altKey && !e.metaKey && !e.ctrlKey && (e.key === "ArrowLeft" || e.key === "ArrowRight"));
      if (stepKey && !k.modal && !isTextField(document.activeElement)) {
        e.preventDefault();
        void k.stepBy(e.key === "[" || e.key === "ArrowLeft" ? -1 : 1);
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (k.modal) return;
      // A popover that closed itself on this Escape marks it handled; what lies under it stays open.
      if (e.key === "Escape" && e.defaultPrevented) return;
      const tag = document.activeElement?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
        if (e.key === "Escape" && !imeKey(e)) (document.activeElement as HTMLElement).blur();
        return;
      }
      if (e.key === "Escape") {
        if (k.popOpen) {
          k.closePops();
          return;
        }
        if (k.dockOpen) {
          k.closeDock();
          return;
        }
        const Q = k.query();
        if (Q.get("sid")) {
          void k.go({ sid: null, st: null });
          return;
        }
        if (Q.get("open")) {
          void k.go({ open: null });
          return;
        }
        if (Q.get("cell")) {
          void k.go({ cell: null }, { replace: true });
          return;
        }
        // The failures log narrowed to one message from a cause panel, then that panel.
        if (Q.get("msg")) {
          void k.go({ msg: null, page: null });
          return;
        }
        if (Q.get("fo")) {
          k.setUi({ failOpen: "" });
          return;
        }
        return;
      }
      if (e.key === "/") {
        const box =
          document.getElementById("key-search") ||
          document.getElementById("req-search") ||
          document.getElementById("ai-input");
        if (box) {
          e.preventDefault();
          box.focus();
        }
        return;
      }
      if (e.key === "r" || e.key === "R") {
        e.preventDefault();
        void k.go({ sync: 1, page: k.query().get("page") });
        return;
      }
      if (/^[1-9]$/.test(e.key)) {
        const target = VIEWS[Number(e.key) - 1]?.[0];
        if (target && target !== k.view()) {
          e.preventDefault();
          void k.go({ view: target, tab: 1 });
        }
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);
}
