// The end of what is loaded of a session: it reads on as the reader nears it, and what is not read yet has lines in its
// place, so that a reader faster than the pages come sees that more is coming and never a blank pane.
import type React from "react";
import { useEffect, useRef } from "react";
import { t } from "../../shared/i18n";
import { ArrowIcon } from "./Icons";
import { SESSION_SCROLL, type SessionRead } from "./useSession";

/** How far before the conversation's end the next page is read: panes, as most of a page's parts fold into few lines. */
const READ_AHEAD = "0px 0px 250% 0px";

/** Widths of the lines that stand for a message, its steps and the answer. */
const AWAITED = ["38%", "94%", "86%", "57%"];
/** Messages that fill the room under a conversation. */
const AWAITED_MESSAGES = 16;

/** What stands where a conversation is still being read. */
export function Awaited() {
  return (
    <div className="sp-awaited" aria-hidden="true">
      {Array.from({ length: AWAITED_MESSAGES * AWAITED.length }, (_, i) => (
        <span key={i} className="skeleton" style={{ width: AWAITED[i % AWAITED.length] }} />
      ))}
    </div>
  );
}

/** Whether more follows what is loaded and can be read. */
export const goesOn = ({ view, nav }: SessionRead): boolean => view !== null && view.next !== null && !nav;

export function SessionFoot({ s, children }: { s: SessionRead; children?: React.ReactNode }) {
  const { view, busy, error, more } = s;
  const footRef = useRef<HTMLDivElement | null>(null);
  const on = goesOn(s);
  // After a failure it reads on only when asked to.
  const reads = on && !error && busy === "";
  const moreRef = useRef(more);
  useEffect(() => {
    moreRef.current = more;
  });
  // An end still near after a page is seen again only by a new observer.
  useEffect(() => {
    const foot = footRef.current;
    if (!reads || !foot) return;
    const near = new IntersectionObserver((seen) => seen.some((x) => x.isIntersecting) && moreRef.current(), {
      root: foot.closest(`.${SESSION_SCROLL}`),
      rootMargin: READ_AHEAD,
    });
    near.observe(foot);
    return () => near.disconnect();
  }, [reads, view]);

  if (!view) return null;
  return (
    <div className={`sp-foot${on ? " more" : ""}`} ref={footRef}>
      {on && (
        <div className="sp-next">
          {error ? (
            <>
              <span className="sp-note bad" role="alert">
                {error}
              </span>
              <button type="button" className="text action sp-page" onClick={more}>
                {t("Load more")}
              </button>
            </>
          ) : (
            // The same between two pages as while one is read: pages may come several a second.
            <span className="sp-reading">{t("Reading on…")}</span>
          )}
        </div>
      )}
      {on && !error && <Awaited />}
      {view.next === null && children}
      {s.atWork && (
        <span className="sp-src sp-live">
          <i className="live-pulse" aria-hidden="true" />
          {t("At work: what comes next shows here")}
        </span>
      )}
    </div>
  );
}

/** The way to what came while the reader was further up, over the pane's lower edge. */
export function NewerButton({ s }: { s: SessionRead }) {
  if (!s.newer) return null;
  return (
    <div className="sp-newer">
      <button type="button" onClick={s.toEnd}>
        {t("New below")}
        <ArrowIcon dir="down" />
      </button>
    </div>
  );
}

export function EarlierButton({ s }: { s: SessionRead }) {
  if (!s.view || s.view.start <= 0 || s.nav) return null;
  return (
    <button type="button" className="text sp-page" disabled={s.busy !== ""} onClick={s.earlier}>
      {s.busy === "earlier" ? t("Loading…") : t("Load earlier")}
    </button>
  );
}
