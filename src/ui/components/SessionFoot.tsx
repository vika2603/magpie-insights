// The two ends of what is loaded of a session: it reads on, or back, as the reader nears one, and what is not read yet
// has lines in its place, so that a reader faster than the pages come sees that more is coming and never a blank pane.
import type React from "react";
import { type RefObject, useEffect, useRef } from "react";
import { t } from "../../shared/i18n";
import { ArrowIcon } from "./Icons";
import { type Failed, SESSION_SCROLL, type SessionRead } from "./useSession";

/** How far before an end the page past it is read: panes, as most of a page's parts fold into few lines. */
const READ_AHEAD = { back: "250% 0px 0px 0px", on: "0px 0px 250% 0px" };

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

/** Has `read` run once the end of what is loaded that `ref` stands at is near, unless a page is being read or failed. */
function useNear(ref: RefObject<HTMLElement | null>, on: boolean, s: SessionRead, way: keyof typeof READ_AHEAD): void {
  const read = way === "on" ? s.more : s.earlier;
  const readRef = useRef(read);
  useEffect(() => {
    readRef.current = read;
  });
  const reads = on && !s.failed && s.busy === "";
  // An end still near after a page is seen again only by a new observer.
  useEffect(() => {
    const end = ref.current;
    if (!reads || !end) return;
    const near = new IntersectionObserver((seen) => seen.some((x) => x.isIntersecting) && readRef.current(), {
      root: end.closest(`.${SESSION_SCROLL}`),
      rootMargin: READ_AHEAD[way],
    });
    near.observe(end);
    return () => near.disconnect();
  }, [reads, s.view, ref, way]);
}

/** What stands for a page not read yet: that it is being read, the same from page to page, or why it was not. */
function Unread({
  failed,
  reading,
  again,
  onAgain,
}: {
  failed: Failed | null;
  reading: string;
  again: string;
  onAgain: () => void;
}) {
  return (
    <>
      <div className="sp-next">
        {failed ? (
          <>
            <span className="sp-note bad" role="alert">
              {failed.why}
            </span>
            <button type="button" className="text action sp-page" onClick={onAgain}>
              {again}
            </button>
          </>
        ) : (
          <span className="sp-reading">{reading}</span>
        )}
      </div>
      {!failed && <Awaited />}
    </>
  );
}

/** What stands over the first of what is loaded while more comes before it. */
export function SessionLead({ s }: { s: SessionRead }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const on = s.view !== null && s.view.start > 0 && !s.nav;
  useNear(ref, on, s, "back");
  if (!on) return null;
  return (
    <div className="sp-lead" ref={ref}>
      <Unread
        failed={s.failed?.what === "earlier" ? s.failed : null}
        reading={t("Reading back…")}
        again={t("Load earlier")}
        onAgain={s.earlier}
      />
    </div>
  );
}

export function SessionFoot({ s, children }: { s: SessionRead; children?: React.ReactNode }) {
  const { view, failed } = s;
  const footRef = useRef<HTMLDivElement | null>(null);
  const on = goesOn(s);
  useNear(footRef, on, s, "on");

  if (!view) return null;
  return (
    <div className={`sp-foot${on ? " more" : ""}`} ref={footRef}>
      {on && (
        <Unread
          failed={failed?.what === "earlier" ? null : failed}
          reading={t("Reading on…")}
          again={t("Load more")}
          onAgain={s.more}
        />
      )}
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

/** The way back to the newest part, over the pane's lower edge; it says so when something came meanwhile. */
export function NewestButton({ s }: { s: SessionRead }) {
  if (!s.newer && !s.away) return null;
  return (
    <div className="sp-newer">
      <button type="button" className={s.newer ? undefined : "bare"} title={t("To the newest")} onClick={s.toEnd}>
        {s.newer && t("New below")}
        <ArrowIcon dir="down" size={15} />
      </button>
    </div>
  );
}
