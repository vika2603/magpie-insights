import { useCallback, useRef, useState } from "react";
import type { PopAnchor } from "./components/pop";

export interface CopyFallback {
  text: string;
  rect: DOMRect;
}

/** The page's one popover, named by its anchor, and the box that shows text the browser would not copy. */
export function usePopovers() {
  const [popAnchor, setPopAnchor] = useState<PopAnchor | null>(null);
  const [copyFallback, setCopyFallback] = useState<CopyFallback | null>(null);

  /** The control that opened the shown popover, which gets focus back when the popover closes itself. */
  const popOpenerRef = useRef<{ el: HTMLElement; name: string } | null>(null);
  const openPickerAt = useCallback((name: string, btn: HTMLElement) => {
    popOpenerRef.current = { el: btn, name };
    setCopyFallback(null);
    setPopAnchor((prev) => (prev && prev.name === name ? null : { name, rect: btn.getBoundingClientRect() }));
  }, []);
  const closePop = useCallback(() => {
    setPopAnchor(null);
    const opener = popOpenerRef.current;
    // Once the popover is gone its focus has fallen to the body; a filter button drawn anew is found by its filter.
    setTimeout(() => {
      if (!opener || (document.activeElement && document.activeElement !== document.body)) return;
      const el = opener.el.isConnected
        ? opener.el
        : document.querySelector<HTMLElement>(`[data-filter="${opener.name}"]`);
      el?.focus({ preventScroll: true });
    }, 0);
  }, []);

  return { popAnchor, setPopAnchor, copyFallback, setCopyFallback, openPickerAt, closePop };
}
