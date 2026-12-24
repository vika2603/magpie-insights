// The questions of a session as a strip of bars, each as high as what the question cost: the reader sees at once which
// of them the money went to, and goes to one with a click or the arrow keys.
import type React from "react";
import { type RefObject, useLayoutEffect, useRef, useState } from "react";
import { t } from "../../shared/i18n";
import type { SessionQuestion, SessionQuestions } from "../../shared/session";
import { fmtCount, fmtPct } from "../format";
import { askedAt, spentOn } from "./SessionParts";
import { type Loaded, SESSION_SCROLL, SESSION_STICKY, topOf } from "./useSession";

/**
 * The question whose part of the conversation is at the pane's top, or -1; `shown` changes with what the conversation
 * holds. A question gone to (`gone`) counts as there where the conversation ends too soon after it to reach the top.
 */
export function useQuestionInView(
  listRef: RefObject<HTMLElement | null>,
  shown: unknown,
): [here: number, gone: (k: number) => void] {
  const [here, setHere] = useState(-1);
  const goneRef = useRef(-1);
  useLayoutEffect(() => {
    const list = listRef.current;
    const box = list?.closest<HTMLElement>(`.${SESSION_SCROLL}`);
    if (!list || !box) return;
    let frame = 0;
    const look = () => {
      frame = 0;
      const pane = box.getBoundingClientRect();
      // A few pixels more, for a message scrolled there to count as there.
      const top = pane.top + topOf(box) + 8;
      let at = -1;
      for (const el of list.querySelectorAll<HTMLElement>("[data-question]")) {
        const k = Number(el.dataset.question);
        const y = el.getBoundingClientRect().top;
        if (y > top) {
          if (at < 0) at = y < pane.bottom ? k : k - 1;
          break;
        }
        at = k;
      }
      const ended = box.scrollTop + box.clientHeight >= box.scrollHeight - 1;
      if (!ended) goneRef.current = -1;
      setHere(Math.max(at, goneRef.current));
    };
    const onScroll = () => {
      frame ||= requestAnimationFrame(look);
    };
    look();
    box.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      box.removeEventListener("scroll", onScroll);
    };
  }, [listRef, shown]);
  return [
    here,
    (k) => {
      goneRef.current = k;
    },
  ];
}

/** The fewest questions that came to half of the cost, with their share of it; null where that is most of them. */
export function costliest(asked: SessionQuestions): { n: number; share: number } | null {
  const costs = asked.questions.map((q) => q.cost).sort((a, b) => b - a);
  const total = costs.reduce((a, b) => a + b, asked.before.cost);
  let n = 0;
  let sum = 0;
  while (n < costs.length && sum < total / 2) sum += costs[n++];
  return total > 0 && n <= costs.length / 2 ? { n, share: sum / total } : null;
}

const lineOf = (q: SessionQuestion, dated: boolean): string =>
  [t("Question {n}", { n: q.at + 1 }), askedAt(q, dated), spentOn(q), q.text.replace(/\s+/g, " ")].join(" · ");

/** How many questions there are, and where the cost went when few of them make up much of it. */
function summaryOf(asked: SessionQuestions): string {
  const n = fmtCount(asked.questions.length);
  const top = costliest(asked);
  if (!top) return t("{n} {n:question|questions}", { n });
  return t("{n} questions, {top} of them {share} of the cost", {
    n,
    top: fmtCount(top.n),
    share: fmtPct(top.share, 0),
  });
}

/**
 * Whether there is a strip: of more than one question, with requests to tell apart. Until the questions are known
 * (`asked` null) it keeps its room where the page read tells of several, so that it moves nothing as they come.
 */
export function hasStrip(view: Loaded, asked: SessionQuestions | null): boolean {
  if (asked) return asked.questions.length > 1 && asked.questions.some((q) => q.requests > 0);
  const marked = view.parts.filter((p) => p.question !== undefined).length;
  return Boolean(view.head.calls) && marked + Number(view.start > 0 || view.next !== null) > 1 && marked > 0;
}

interface QuestionStripProps {
  asked: SessionQuestions;
  /** The question in view, or -1. */
  here: number;
  /** The session ran on more than one day. */
  dated: boolean;
  onGo: (k: number) => void;
}

/** The strip's room, while the questions are read. */
export const EmptyStrip = () => (
  <div className={`sp-asked ${SESSION_STICKY}`} aria-hidden="true">
    <div className="sp-bars" />
    <p className="sp-asked-line" />
  </div>
);

export function QuestionStrip({ asked, here, dated, onGo }: QuestionStripProps) {
  const barsRef = useRef<HTMLDivElement | null>(null);
  /** The question under the pointer. */
  const [over, setOver] = useState(-1);
  const { questions } = asked;
  const last = questions.length - 1;
  const most = Math.max(...questions.map((q) => q.cost)) || 1;
  const now = Math.max(here, 0);

  // The bars are of one width, so the nearest one is told from the place alone, however thin they are.
  const under = (e: React.MouseEvent): number => {
    const bars = barsRef.current?.children;
    if (!bars?.length) return 0;
    const left = bars[0].getBoundingClientRect().left;
    const width = bars[last].getBoundingClientRect().right - left;
    return Math.max(0, Math.min(last, Math.floor(((e.clientX - left) / width) * questions.length)));
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    const to = { ArrowLeft: now - 1, ArrowRight: now + 1, Home: 0, End: last }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    if (to >= 0 && to <= last) onGo(to);
  };

  return (
    <div className={`sp-asked ${SESSION_STICKY}`}>
      <div
        ref={barsRef}
        className="sp-bars"
        role="slider"
        tabIndex={0}
        aria-label={t("The session's questions, by what each cost")}
        aria-valuemin={1}
        aria-valuemax={questions.length}
        aria-valuenow={now + 1}
        aria-valuetext={lineOf(questions[now], dated)}
        onPointerMove={(e) => setOver(under(e))}
        onPointerLeave={() => setOver(-1)}
        onClick={(e) => onGo(under(e))}
        onKeyDown={onKeyDown}
      >
        {questions.map((q) => (
          <i
            key={q.at}
            className={[q.at === here && "here", q.at === over && "over"].filter(Boolean).join(" ") || undefined}
          >
            <b style={{ height: `${(q.cost / most) * 100}%` }} />
          </i>
        ))}
      </div>
      <p className="sp-asked-line">{over >= 0 ? lineOf(questions[over], dated) : summaryOf(asked)}</p>
    </div>
  );
}
