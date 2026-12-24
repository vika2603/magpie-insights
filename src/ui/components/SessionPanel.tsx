// An open session, in the pane beside the sessions list (views/SessionsBrowser.tsx): its title row, and scrolling under
// it its head, a strip of its questions by cost, and the conversation, which reads on as its end is neared. Each subagent
// of a recorded session opens its own conversation in a fold where it began.
import { type RefObject, useEffect, useMemo, useRef } from "react";
import { t } from "../../shared/i18n";
import type { NoTextReason, SessionPage } from "../../shared/session";
import { SessionAbout, type SessionActions, type SessionNamed, SessionTop, sessionName } from "./SessionHead";
import { PanelCtx, PartRow, StepsRow, TurnRow } from "./SessionParts";
import { EmptyStrip, hasStrip, QuestionStrip, useQuestionInView } from "./SessionQuestions";
import { buildRows, foldSteps, type Row } from "./sessionRows";
import { SESSION_SCROLL, type SessionPlace, useSession } from "./useSession";
import "../styles/session.css";

/** Pixels before the conversation's end at which the next page is read. */
const NEAR_END = 900;

const SOURCE_LABELS: Record<SessionPage["source"], () => string> = {
  cli: () => t("From the local transcript"),
  recording: () => t("From magpie's gateway recording"),
  timeline: () => t("No text, only the request timeline"),
};

function whyText(why: NoTextReason): string {
  switch (why) {
    case "off":
      return t("Conversation content is turned off in the plugin settings.");
    case "remote":
      return t("This magpie runs on another machine, where Insights cannot read its sessions' conversations.");
    case "subagent":
      return t("This is a subagent's session; magpie keeps its conversation within its parent session.");
    case "denied":
      return t("magpie is not allowed to read this agent's sessions (magpie Settings › Sessions).");
    case "unread":
      return t("The conversation could not be read.");
    case "none":
      return t("magpie has no transcript of this session: its agent kept none, or has deleted it.");
    case "unkept":
      return t(
        'magpie has no transcript of this session: its agent kept none, or has deleted it. To keep conversations from now on, turn on "Record gateway conversations" in magpie\'s Sessions.',
      );
  }
}

type SessionPanelProps = {
  id: string;
  /** A subagent of the session: the panel then shows its recorded requests alone, in its parent's panel. */
  agent?: string;
  place?: SessionPlace;
  /** The session's first page, when the page came with it. */
  given?: SessionPage;
  /** What the list tells of the session, and what can be done with it; absent for a subagent. */
  named?: SessionNamed;
  actions?: SessionActions;
  /** What the conversation scrolls in, for a session of its own. */
  paneRef?: RefObject<HTMLDivElement | null>;
};

export function SessionPanel({ id, agent = "", place, given, named, actions, paneRef }: SessionPanelProps) {
  const nested = agent !== "";
  const s = useSession({ id, agent, place, given });
  const { view, busy, error, nav, listRef } = s;
  const footRef = useRef<HTMLDivElement | null>(null);
  const prevRows = useRef(new Map<string, Row>());

  const items = useMemo(() => {
    if (!view) return [];
    const { parts, turns } = view;
    const rows = buildRows({ parts, turns, labels: view.head.models.length > 1 }, prevRows.current);
    prevRows.current = new Map(rows.map((x) => [x.key, x]));
    return foldSteps(rows);
  }, [view]);

  const head = view?.head ?? null;
  const dated = head !== null && head.first.slice(0, 10) !== head.last.slice(0, 10);
  const questions = s.asked?.questions;
  const ctx = useMemo(
    () => ({ id, nested, open: s.open, found: s.found, questions: questions ?? [], dated }),
    [id, nested, s.open, s.found, questions, dated],
  );
  const [here, gone] = useQuestionInView(listRef, items);

  // Read on as the end is neared; after a failure only when asked to.
  const reads = view !== null && view.next !== null && !nav && !error && busy === "";
  useEffect(() => {
    const foot = footRef.current;
    if (!reads || !foot) return;
    const near = new IntersectionObserver((seen) => seen.some((x) => x.isIntersecting) && s.more(), {
      root: foot.closest(`.${SESSION_SCROLL}`),
      rootMargin: `${NEAR_END}px 0px`,
    });
    near.observe(foot);
    return () => near.disconnect();
  }, [reads, view]);

  const name = sessionName(named ?? { id, title: head?.title ?? "", agent: head?.agent ?? "", folder: "" });

  const conversation = (
    <div
      className={`sp${nested ? " nested" : ""}`}
      role="region"
      aria-label={
        nested
          ? t("Conversation of subagent {id}", { id: agent.slice(0, 12) })
          : t("Conversation of {session}", { session: name })
      }
      aria-busy={busy !== ""}
      tabIndex={-1}
    >
      {named && actions && <SessionAbout named={named} head={head} nav={nav} onRecords={actions.onRecords} />}

      {view?.why && <p className="sp-note">{whyText(view.why)}</p>}

      {view &&
        !nested &&
        !nav &&
        hasStrip(view, s.asked) &&
        (s.asked ? (
          <QuestionStrip
            asked={s.asked}
            here={here}
            dated={dated}
            onGo={(k) => {
              gone(k);
              s.goTo(k);
            }}
          />
        ) : (
          <EmptyStrip />
        ))}

      {view && view.start > 0 && !nav && (
        <button type="button" className="text sp-page" disabled={busy !== ""} onClick={s.earlier}>
          {busy === "earlier" ? t("Loading…") : t("Load earlier")}
        </button>
      )}

      {busy === "first" && !view && <p className="sp-note">{t("Loading the conversation…")}</p>}

      {view && view.source !== "timeline" && (
        <ol className="sp-convo" ref={listRef} key={s.seq}>
          {items.map((x) =>
            "steps" in x ? (
              <StepsRow key={x.key} steps={x.steps} onLoad={s.loadPart} />
            ) : (
              <PartRow key={x.key} row={x.row} onLoad={s.loadPart} />
            ),
          )}
        </ol>
      )}
      {view?.source === "timeline" && (
        <ol className="sp-timeline" ref={listRef}>
          {view.timeline.map((x) => (
            <TurnRow key={x.at} x={x} />
          ))}
        </ol>
      )}
      {view && !items.length && !view.timeline.length && (
        <p className="sp-note">{t("Nothing to show on this page.")}</p>
      )}

      {error && (
        <p className="sp-note bad" role="alert">
          {error}{" "}
          {!view && (
            <button type="button" className="text" onClick={s.first}>
              {t("Try again")}
            </button>
          )}
        </p>
      )}

      {nav && view?.next !== null && (
        <p className="sp-note">
          {t(
            "Here the page reaches Insights only by loading again, so it reads no further than the start of a conversation; open Insights in magpie's desktop window to read the rest.",
          )}
        </p>
      )}

      {view && (
        <div className={`sp-foot${view.next !== null && !nested && !nav ? " more" : ""}`} ref={footRef}>
          {view.next !== null && !nav && (
            <button type="button" className="text action sp-page" disabled={busy !== ""} onClick={s.more}>
              {busy === "more" ? t("Loading…") : t("Load more")}
            </button>
          )}
          {view.next === null && !nested && <span className="sp-src">{SOURCE_LABELS[view.source]()}</span>}
        </div>
      )}
    </div>
  );

  return (
    <PanelCtx.Provider value={ctx}>
      {named && actions ? (
        <>
          <SessionTop named={named} head={head} find={view?.canFind && !nav ? s.find : null} {...actions} />
          <div className={SESSION_SCROLL} ref={paneRef} tabIndex={-1}>
            {conversation}
          </div>
        </>
      ) : (
        conversation
      )}
    </PanelCtx.Provider>
  );
}
