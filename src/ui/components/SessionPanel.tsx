// An open session, in the pane beside the sessions list (views/SessionsBrowser.tsx): its title row and its head, and
// scrolling under them the conversation, which opens at its newest part and reads back or on as an end is neared, with a
// rail of its questions beside it. Its subagents and its requests have lists of their own beside the conversation, and a
// subagent's conversation takes the pane until the reader goes back.
import { type ReactNode, type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { t } from "../../shared/i18n";
import type { NoTextReason, SessionAgentCost, SessionPage } from "../../shared/session";
import { fmtMoney } from "../format";
import { SegGroup } from "./Controls";
import { ArrowLeftIcon } from "./Icons";
import { imeKey } from "./Primitives";
import { AgentsList, agentFacts, agentName, useAgents } from "./SessionAgents";
import { Awaited, goesOn, NewestButton, SessionFoot, SessionLead } from "./SessionFoot";
import {
  FindButton,
  FindRow,
  SessionAbout,
  type SessionActions,
  type SessionFind,
  type SessionNamed,
  SessionTop,
  sessionName,
} from "./SessionHead";
import { SessionOverview } from "./SessionOverview";
import { PanelCtx, PartRow, RunRow, TurnRow } from "./SessionParts";
import { QuestionRail, useQuestionInView } from "./SessionQuestions";
import { SessionRequests } from "./SessionRequests";
import { buildRows, foldRuns, lastSaid, type Row } from "./sessionRows";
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
    case "dropped":
      return t("magpie's request archive has no copy of this conversation any more; its requests are listed.");
    case "none":
      return t("magpie has no transcript of this session: its agent kept none, or has deleted it.");
    case "unkept":
      return t(
        'magpie has no transcript of this session: its agent kept none, or has deleted it. To keep conversations from now on, turn on "Record gateway conversations" in magpie\'s Sessions.',
      );
  }
}

/** What a session shows of itself: its conversation, what it came to, its agents or its requests. */
type Shows = "said" | "overview" | "agents" | "requests";

// Kept among the panel's open folds, for Back to give the session as it was left.
const KEPT = ["overview", "agents"] as const;
const showsOpen = (what: Shows): string => `shows:${what}`;
const agentOpen = (subagent: string): string => `agent:${subagent}`;

interface SessionPanelProps {
  id: string;
  /** A subagent of the session: the panel then shows its recorded requests alone, in its session's panel. */
  agent?: string;
  place?: SessionPlace;
  /** The session's first page, when the page came with it. */
  given?: SessionPage;
  /** What the list tells of the session, and what can be done with it; absent for a subagent. */
  named?: SessionNamed;
  actions?: SessionActions;
  /** What the conversation scrolls in, for a session of its own. */
  paneRef?: RefObject<HTMLDivElement | null>;
  /** What stands over a subagent's conversation, with what finds words in it where that can be done. */
  bar?: (find: SessionFind | null) => ReactNode;
}

export function SessionPanel({ id, agent = "", place, given, named, actions, paneRef, bar }: SessionPanelProps) {
  const nested = agent !== "";
  const within = nested ? undefined : place?.agent;
  const s = useSession({ id, agent, place: within ? undefined : place, given });
  const { view, busy, failed, nav, listRef } = s;
  const [shows, setShows] = useState<Shows>(() => KEPT.find((x) => s.open.has(showsOpen(x))) ?? "said");
  /** Whether the overview has been shown, and so stays drawn. */
  const [summed, setSummed] = useState(shows === "overview");
  /** The subagent whose conversation takes the pane, "" for none. */
  const [sub, setSub] = useState(
    () => [...s.open].find((x) => x.startsWith(agentOpen("")))?.slice(6) ?? (s.view ? "" : (within ?? "")),
  );
  /** The time the list of requests starts at, "" for the session's start; null until it is first shown. */
  const [requestsAt, setRequestsAt] = useState<string | null>(null);
  const prevRows = useRef(new Map<string, Row>());

  const items = useMemo(() => {
    if (!view) return [];
    const { parts, turns, head, start } = view;
    const rows = buildRows({ parts, turns, labels: head.models.length > 1, goesBack: start > 0 }, prevRows.current);
    prevRows.current = new Map(rows.map((x) => [x.key, x]));
    return foldRuns(rows);
  }, [view]);
  const goesOnBelow = view?.next !== null || s.atWork;
  const ends = useMemo(() => lastSaid(items, goesOnBelow), [items, goesOnBelow]);

  const head = view?.head ?? null;
  const dated = head !== null && head.first.slice(0, 10) !== head.last.slice(0, 10);
  const questions = s.asked?.questions;
  const [here, gone] = useQuestionInView(listRef, items, view?.next === null ? (questions?.length ?? 0) - 1 : -1);
  const goTo = (k: number) => {
    gone(k);
    s.goTo(k);
  };

  // The requests of a session whose conversation is not to be had stand in its place.
  const requests = nested || nav || !view || view.source === "timeline" ? 0 : (view.head.calls ?? 0);
  const agents = nested || nav || !head ? 0 : (head.subagents?.n ?? 0) + (head.launched?.n ?? 0);
  const overview = !nested && !nav && (head?.calls ?? 0) > 0;
  const agentsRead = useAgents(id, agents, shows === "agents" && !sub);
  const show = (to: Shows) => {
    for (const x of KEPT) s.open.delete(showsOpen(x));
    if (to === "overview" || to === "agents") s.open.add(showsOpen(to));
    if (to === "overview") setSummed(true);
    openAgent("");
    setShows(to);
  };
  const openAgent = (to: string) => {
    s.open.delete(agentOpen(sub));
    if (to) s.open.add(agentOpen(to));
    setSub(to);
  };
  // A page that can only load documents says so over the conversation.
  const find = view && view.source !== "timeline" && !nav ? s.find : null;
  const showRequests = (at: string) => {
    setRequestsAt(at);
    show("requests");
  };
  const showQuestion = (k: number) => {
    // A place is found in a pane that is drawn.
    flushSync(() => show("said"));
    if (k >= 0) goTo(k);
  };
  const showSaid = (time: string) => {
    const at = Date.parse(time);
    showQuestion((questions ?? []).filter((q) => Date.parse(q.t) <= at).length - 1);
  };
  const linksRef = useRef({ showRequests, showSaid, openAgent });
  linksRef.current = { showRequests, showSaid, openAgent };
  const tasks = useMemo(() => new Map(agentsRead.got?.agents.map((x) => [x.id, x.task ?? ""])), [agentsRead.got]);
  const ctx = useMemo(
    () => ({
      id,
      source: view?.source ?? ("" as const),
      nested,
      open: s.open,
      found: s.found,
      questions: questions ?? [],
      dated,
      taskOf: (to: string) => tasks.get(to) ?? "",
      ...(nav ? {} : { openAgent: (to: string) => linksRef.current.openAgent(to) }),
      ...(requests > 0
        ? {
            showRequests: (at: string) => linksRef.current.showRequests(at),
            showSaid: (time: string) => linksRef.current.showSaid(time),
          }
        : {}),
    }),
    [id, view?.source, nested, nav, s.open, s.found, questions, dated, requests, tasks],
  );

  // The keys go with what takes the pane, and back to where it was opened from.
  const wasSub = useRef(sub);
  useEffect(() => {
    if (wasSub.current && !sub) paneRef?.current?.focus({ preventScroll: true });
    wasSub.current = sub;
  }, [sub, paneRef]);

  const name = sessionName(named ?? { id, title: head?.title ?? "", agent: head?.agent ?? "", folder: "" });

  const conversation = (
    <div
      className="sp"
      role="region"
      aria-label={
        nested
          ? t("Conversation of subagent {id}", { id: agent.slice(0, 12) })
          : t("Conversation of {session}", { session: name })
      }
      aria-busy={busy !== ""}
      tabIndex={-1}
    >
      {view?.why && <p className="sp-note">{nested ? t("Its conversation was not recorded.") : whyText(view.why)}</p>}

      {nav && view && (view.start > 0 || view.next !== null) && (
        <p className="sp-note">
          {t(
            "Here the page reaches Insights only by loading again, so it shows one part of a conversation; open Insights in magpie's desktop window to read the rest.",
          )}
        </p>
      )}

      <SessionLead s={s} />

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
            "run" in x ? (
              <RunRow key={x.key} run={x.run} rows={x.rows} onLoad={s.loadPart} />
            ) : (
              <PartRow key={x.key} row={x.row} ended={ends.has(x.key)} onLoad={s.loadPart} />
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

      {failed && failed.what !== "earlier" && !goesOn(s) && (
        <p className="sp-note bad" role="alert">
          {failed.why}{" "}
          {!view && (
            <button type="button" className="text" onClick={s.first}>
              {t("Try again")}
            </button>
          )}
        </p>
      )}

      <SessionFoot s={s}>
        {!nested && view && !s.atWork && <span className="sp-src">{SOURCE_LABELS[view.source]()}</span>}
      </SessionFoot>
      <NewestButton s={s} />
    </div>
  );

  // What the pane shows takes the keys; the rest stays drawn, each scrolled as it was left.
  const pane = (of: Shows) => {
    const on = !sub && shows === of;
    return { className: SESSION_SCROLL, ref: on ? paneRef : undefined, tabIndex: -1, hidden: !on };
  };

  return (
    <PanelCtx.Provider value={ctx}>
      {named && actions ? (
        <>
          <SessionTop
            named={named}
            head={head}
            find={
              find && !sub
                ? {
                    ...find,
                    open: () => {
                      if (shows !== "said") flushSync(() => show("said"));
                      find.open();
                    },
                  }
                : null
            }
            {...actions}
          >
            {(requests > 0 || agents > 0 || overview) && (
              <SegGroup
                className="sp-shows"
                label={t("What to show of the session")}
                items={[
                  ["said", view?.source === "timeline" ? t("Requests") : t("Conversation")] as const,
                  ...(overview ? [["overview", t("At a glance")] as const] : []),
                  ...(agents > 0 ? [["agents", t("Subagents")] as const] : []),
                  ...(requests > 0 ? [["requests", t("Requests")] as const] : []),
                ]}
                current={shows}
                onSelect={(to) => (to === "requests" ? showRequests(requestsAt ?? "") : show(to))}
              />
            )}
          </SessionTop>
          {!sub && <SessionAbout named={named} head={head} onSession={actions.onSession} onKey={actions.onKey} />}
          <div className="sp-said" hidden={shows !== "said" || sub !== ""}>
            {s.asked && s.asked.questions.length > 1 && !nav && (
              <QuestionRail asked={s.asked} here={here} going={s.going} dated={dated} onGo={goTo} />
            )}
            <div {...pane("said")}>{conversation}</div>
          </div>
          {head && overview && summed && (
            <div {...pane("overview")}>
              <SessionOverview
                id={id}
                shown={shows === "overview" && !sub}
                head={head}
                asked={s.asked}
                dated={dated}
                onQuestion={showQuestion}
                onTime={showSaid}
              />
            </div>
          )}
          {head && agents > 0 && (
            <div {...pane("agents")}>
              <AgentsList read={agentsRead} head={head} onAgent={openAgent} onSession={actions.onSession} />
            </div>
          )}
          {requestsAt !== null && (
            <div {...pane("requests")}>
              <SessionRequests key={requestsAt} id={id} at={requestsAt} />
            </div>
          )}
          {sub && head && (
            <SubagentPane
              key={sub}
              id={id}
              agent={agentsRead.got?.agents.find((x) => x.id === sub) ?? null}
              subagent={sub}
              dated={dated}
              place={sub === within ? place : undefined}
              paneRef={paneRef}
              onBack={() => openAgent("")}
              onRecords={() => actions.onRecords(head, sub)}
            />
          )}
        </>
      ) : (
        <>
          {bar?.(find)}
          <div className={SESSION_SCROLL} ref={paneRef} tabIndex={-1}>
            {conversation}
          </div>
        </>
      )}
    </PanelCtx.Provider>
  );
}

interface SubagentPaneProps {
  id: string;
  subagent: string;
  /** What it came to; null until that is read. */
  agent: SessionAgentCost | null;
  dated: boolean;
  place?: SessionPlace;
  paneRef?: RefObject<HTMLDivElement | null>;
  onBack: () => void;
  onRecords: () => void;
}

/** A subagent's conversation in its session's pane, under a line that names it and leads back. */
function SubagentPane({ id, subagent, agent, dated, place, paneRef, onBack, onRecords }: SubagentPaneProps) {
  const name = agentName(agent ?? { id: subagent });
  useEffect(() => paneRef?.current?.focus({ preventScroll: true }), [paneRef]);
  const bar = (find: SessionFind | null) =>
    find && find.words !== null ? (
      <FindRow find={find} />
    ) : (
      <div className="sp-sub-top">
        <button type="button" className="text" title={t("Back to the session (Esc)")} onClick={onBack}>
          <ArrowLeftIcon />
          {t("Back to the session")}
        </button>
        <b title={name}>{name}</b>
        {agent && (
          <span>
            {fmtMoney(agent.cost)} · {agentFacts(agent, dated)}
          </span>
        )}
        <div className="sp-sub-acts">
          {find && <FindButton find={find} />}
          <button type="button" className="text" onClick={onRecords}>
            {t("View requests")}
          </button>
        </div>
      </div>
    );
  return (
    // Esc goes back from wherever in the pane the reader is.
    <div
      className="sp-sub"
      onKeyDown={(e) => {
        if (e.key !== "Escape" || e.defaultPrevented || imeKey(e.nativeEvent)) return;
        e.preventDefault();
        onBack();
      }}
    >
      <SessionPanel id={id} agent={subagent} place={place} paneRef={paneRef} bar={bar} />
    </div>
  );
}
