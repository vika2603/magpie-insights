// The requests of an open session one by one, beside its conversation: each under the question it was made for, and
// opening in place to its figures and what it carried.
import { Fragment, useContext } from "react";
import { t } from "../../shared/i18n";
import type { SessionQuestion, SessionTurn } from "../../shared/session";
import { Awaited, NewestButton, SessionFoot, SessionLead } from "./SessionFoot";
import { askedAt, PanelCtx, spentOn, TurnRow, wordsOf } from "./SessionParts";
import { useSession } from "./useSession";

/** The question each request was made for: the last one asked before it, where that is not the one of the row before. */
function questionsOver(
  turns: readonly SessionTurn[],
  questions: readonly SessionQuestion[],
): Map<number, SessionQuestion> {
  const over = new Map<number, SessionQuestion>();
  const times = questions.map((q) => Date.parse(q.t));
  let last = -1;
  for (const x of turns) {
    const at = Date.parse(x.t);
    let k = last;
    while (k + 1 < times.length && times[k + 1] <= at) k++;
    if (k !== last) over.set(x.at, questions[k]);
    last = k;
  }
  return over;
}

export function SessionRequests({ id, at }: { id: string; at: string }) {
  const { questions, dated } = useContext(PanelCtx);
  const s = useSession({ id, agent: "", src: "timeline", place: at ? { time: at } : undefined });
  const { view, failed } = s;
  const over = view ? questionsOver(view.timeline, questions) : null;
  return (
    <div className="sp sp-requests" role="region" aria-label={t("Requests of the session")} aria-busy={s.busy !== ""}>
      <SessionLead s={s} />
      {!view && !failed && <Awaited />}
      {view && (
        <ol className="sp-timeline" ref={s.listRef}>
          {view.timeline.map((x) => {
            const q = over?.get(x.at);
            return (
              <Fragment key={x.at}>
                {q && (
                  <li className="sp-for" title={q.text || wordsOf(q)}>
                    <b>{t("Question {n}", { n: q.at + 1 })}</b>
                    <span className={`sp-for-text${q.text ? "" : " bare"}`}>{wordsOf(q)}</span>
                    <span>{[askedAt(q, dated), spentOn(q)].join(" · ")}</span>
                  </li>
                )}
                <TurnRow x={x} />
              </Fragment>
            );
          })}
        </ol>
      )}
      {failed && !view && (
        <p className="sp-note bad" role="alert">
          {failed.why}{" "}
          <button type="button" className="text" onClick={s.first}>
            {t("Try again")}
          </button>
        </p>
      )}
      <SessionFoot s={s} />
      <NewestButton s={s} />
    </div>
  );
}
