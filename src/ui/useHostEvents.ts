import { type RefObject, useEffect, useLayoutEffect } from "react";
import { filterValueOf } from "../shared/filters";
import { currentLang, resolveLang } from "../shared/i18n";
import type { PopAnchor } from "./components/Popovers";
import { setHostShown } from "./poll";
import { applyTheme } from "./theme";
import { hideTip } from "./tooltip";
import type { usePageNav } from "./usePageNav";
import type { CopyFallback } from "./usePopovers";

type Nav = ReturnType<typeof usePageNav>;

interface HostEventDeps extends Pick<Nav, "queryRef" | "stateRef" | "syncIfStale"> {
  view: string;
  goRef: RefObject<Nav["go"]>;
  setPopAnchor(anchor: PopAnchor | null): void;
  setCopyFallback(fallback: CopyFallback | null): void;
}

/**
 * Follows magpie's window, whose messages set the theme and language, say whether the page shows, and open a provider
 * or agent; closes the page's popovers on a click or a change of width; and keeps the body's classes and the header's
 * height in step with the page.
 */
export function useHostEvents({
  view,
  queryRef,
  stateRef,
  syncIfStale,
  goRef,
  setPopAnchor,
  setCopyFallback,
}: HostEventDeps) {
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.source !== window.parent) return;
      const m = e.data;
      if (m?.magpie !== 1) return;
      if (m.event === "theme" && m.data) {
        // The server renders the page in one language; a change in magpie's language reloads it.
        if (m.data.lang && resolveLang(m.data.lang) !== currentLang()) {
          const next = new URLSearchParams(queryRef.current);
          next.set("lang", m.data.lang);
          window.location.replace(`?${next}`);
          return;
        }
        applyTheme(Boolean(m.data.dark), m.data.tokens);
        queryRef.current.set("theme", m.data.dark ? "dark" : "light");
        try {
          queryRef.current.set("tk", btoa(unescape(encodeURIComponent(JSON.stringify(m.data.tokens || {})))));
        } catch {
          /* ignore */
        }
      }
      if (m.event === "visibility") {
        setHostShown(Boolean(m.data?.visible));
        if (m.data?.visible) syncIfStale();
      }
      if (m.event === "action" && m.data) {
        if (m.data.provider?.id) {
          void goRef.current({ view: "usage", provider: filterValueOf(m.data.provider.id), agent: null });
        } else if (m.data.agent?.id) {
          void goRef.current({ view: "usage", agent: filterValueOf(m.data.agent.id), provider: null });
        }
      }
    };
    const onMouseDown = () => {
      setPopAnchor(null);
      setCopyFallback(null);
    };
    let lastResizeW = window.innerWidth;
    const onResize = () => {
      const w = window.innerWidth;
      if (w === lastResizeW) return;
      lastResizeW = w;
      setPopAnchor(null);
      setCopyFallback(null);
    };

    window.addEventListener("message", onMessage);
    window.addEventListener("scroll", hideTip, { passive: true });
    document.addEventListener("mousedown", onMouseDown);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("message", onMessage);
      window.removeEventListener("scroll", hideTip);
      document.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("resize", onResize);
    };
  }, [queryRef, stateRef, syncIfStale]);

  useLayoutEffect(() => {
    document.body.classList.toggle("is-ai", view === "ai");
  }, [view]);

  // Tables' header rows stick under the page's sticky header (--bar-h in tables.css), whose height its content sets.
  useLayoutEffect(() => {
    const bar = document.querySelector<HTMLElement>("header.bar");
    if (!bar || typeof ResizeObserver === "undefined") return;
    const root = document.documentElement;
    const ro = new ResizeObserver(() => root.style.setProperty("--bar-h", `${bar.offsetHeight}px`));
    ro.observe(bar);
    return () => ro.disconnect();
  }, []);
}
