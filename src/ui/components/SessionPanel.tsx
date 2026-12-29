// An open session, in the pane beside the sessions list (views/SessionsBrowser.tsx): its title row, and scrolling under
// it its head, a strip of its questions by cost, and the conversation, which reads on as its end is neared. Each subagent
// of a recorded session opens its own conversation in a fold where it began.
import { type RefObject, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { t } from "../../shared/i18n";
import type { NoTextReason, SessionPage } from "../../shared/session";
import { fmtCount } from "../format";
import { SegGroup } from "./Controls";
import { Awaited, EarlierButton, goesOn, NewerButton, SessionFoot } from "./SessionFoot";
import { SessionAbout, type SessionActions, type SessionNamed, SessionTop, sessionName } from "./SessionHead";
import { PanelCtx, PartRow, StepsRow, TurnRow } from "./SessionParts";
import { EmptyStrip, hasStrip, QuestionStrip, useQuestionInView } from "./SessionQuestions";
import { SessionRequests } from "./SessionRequests";
import { buildRows, foldSteps, type Row } from "./sessionRows";
import { SESSION_SCROLL, type SessionPlace, useSession } from "./useSession";
import "../styles/session.css";

const SOURCE_LABELS: Record<SessionPage["source"], () => string> = {
  cli: () => t("From the local transcript"),
  recording: () => t("From magpie's gateway recording"),
  archive: () => t("From magpie's request archive"),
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
  const [shows, setShows] = useState<"said" | "requests">("said");
  /** The time the list of requests starts at, "" for the session's start; null until it is first shown. */
  const [requestsAt, setRequestsAt] = useState<string | null>(null);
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
  const [here, gone] = useQuestionInView(listRef, items);
  const goTo = (k: number) => {
    gone(k);
    s.goTo(k);
  };

  // The requests of a session whose conversation is not to be had stand in its place.
  const requests = nested || nav || !view || view.source === "timeline" ? 0 : (view.head.calls ?? 0);
  const showRequests = (at: string) => {
    setRequestsAt(at);
    setShows("requests");
  };
  const showSaid = (time: string) => {
    const at = Date.parse(time);
    const k = (questions ?? []).filter((q) => Date.parse(q.t) <= at).length - 1;
    // A place is found in a pane that is drawn.
    flushSync(() => setShows("said"));
    if (k >= 0) goTo(k);
  };
  const linksRef = useRef({ showRequests, showSaid });
  linksRef.current = { showRequests, showSaid };
  const ctx = useMemo(
    () => ({
      id,
      nested,
      open: s.open,
      found: s.found,
      questions: questions ?? [],
      dated,
      ...(requests > 0
        ? {
            showRequests: (at: string) => linksRef.current.showRequests(at),
            showSaid: (time: string) => linksRef.current.showSaid(time),
          }
        : {}),
    }),
    [id, nested, s.open, s.found, questions, dated, requests],
  );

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
          <QuestionStrip asked={s.asked} here={here} going={s.going} dated={dated} onGo={goTo} />
        ) : (
          <EmptyStrip />
        ))}

      <EarlierButton s={s} />

      {busy === "first" && !view && (
        <div className="sp-first">
          <p className="sp-note" role="status">
            {t("Loading the conversation…")}
          </p>
          <Awaited />
        </div>
      )}

      {view && view.source !== "timeline" && (
        <ol className={`sp-convo${busy === "place" ? " leaving" : ""}`} ref={listRef} key={s.seq}>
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

      {error && !goesOn(s) && (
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

      <SessionFoot s={s} nested={nested}>
        {!nested && view && <span className="sp-src">{SOURCE_LABELS[view.source]()}</span>}
      </SessionFoot>
      <NewerButton s={s} />
    </div>
  );

  return (
    <PanelCtx.Provider value={ctx}>
      {named && actions ? (
        <>
          <SessionTop
            named={named}
            head={head}
            find={view?.canFind && !nav && shows === "said" ? s.find : null}
            {...actions}
          >
            {requests > 0 && (
              <SegGroup
                className="sp-shows"
                label={t("What to show of the session")}
                items={[
                  ["said", t("Conversation")],
                  ["requests", t("Requests {n}", { n: fmtCount(requests) })],
                ]}
                current={shows}
                onSelect={(to) => (to === "said" ? setShows(to) : showRequests(requestsAt ?? ""))}
              />
            )}
          </SessionTop>
          <div
            className={SESSION_SCROLL}
            ref={shows === "said" ? paneRef : undefined}
            tabIndex={-1}
            hidden={shows !== "said"}
          >
            {conversation}
          </div>
          {requestsAt !== null && (
            <div
              className={SESSION_SCROLL}
              ref={shows === "requests" ? paneRef : undefined}
              tabIndex={-1}
              hidden={shows !== "requests"}
            >
              <SessionRequests key={requestsAt} id={id} at={requestsAt} />
            </div>
          )}
        </>
      ) : (
        conversation
      )}
    </PanelCtx.Provider>
  );
}
