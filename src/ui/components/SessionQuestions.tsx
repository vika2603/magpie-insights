// The questions of a session as a strip of bars, the higher the more the question cost: the reader sees at once which of
// them the money went to, and goes to one with a click or the arrow keys. Heights go by the square root of the cost, so
// that beside one question of $50 those of $0.10 and $1 still differ. A strip with more questions than fit scrolls
// sideways, along with the conversation, and marks the costliest on its scrollbar.
import type React from "react";
import { type RefObject, useLayoutEffect, useRef, useState } from "react";
import { t } from "../../shared/i18n";
import { costliest, type SessionQuestion, type SessionQuestions } from "../../shared/session";
import { fmtCount, fmtPct } from "../format";
import { useSize } from "../useSize";
import { askedAt, spentOn } from "./SessionParts";
import { type Loaded, SESSION_SCROLL, SESSION_STRIP, topOf } from "./useSession";

/** Questions marked on the scrollbar of a strip that scrolls. */
const DEAREST = 10;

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

const lineOf = (q: SessionQuestion, dated: boolean): string =>
  [t("Question {n}", { n: q.at + 1 }), askedAt(q, dated), spentOn(q), q.text.replace(/\s+/g, " ")].join(" · ");

/** How many questions there are, and where the cost went when few of them make up much of it. */
function summaryOf(asked: SessionQuestions): string {
  const n = fmtCount(asked.questions.length);
  const costs = asked.questions.map((q) => q.cost);
  const top = costliest(
    costs,
    costs.reduce((a, b) => a + b, asked.before.cost),
  );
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
  /** The question whose page is being read, or -1. */
  going: number;
  /** The session ran on more than one day. */
  dated: boolean;
  onGo: (k: number) => void;
}

/** The strip's room, while the questions are read. */
export const EmptyStrip = () => (
  <div className={SESSION_STRIP} aria-hidden="true">
    <div className="sp-bars" />
    <p className="sp-asked-line" />
  </div>
);

/** Scrolls `box` to have its bar `k` in the middle when it is out of view or about to be. */
function follow(box: HTMLElement, k: number, smooth: boolean): void {
  const bar = box.children[k]?.getBoundingClientRect();
  if (!bar) return;
  const left = bar.left - box.getBoundingClientRect().left;
  const edge = 2 * bar.width;
  if (left >= edge && left + bar.width <= box.clientWidth - edge) return;
  const still = !smooth || matchMedia("(prefers-reduced-motion: reduce)").matches;
  box.scrollTo({
    left: box.scrollLeft + left - (box.clientWidth - bar.width) / 2,
    behavior: still ? "instant" : "smooth",
  });
}

export function QuestionStrip({ asked, here, going, dated, onGo }: QuestionStripProps) {
  const [box, setBox] = useState<HTMLDivElement | null>(null);
  /** The question under the pointer, and where the pointer is. */
  const [over, setOver] = useState(-1);
  const xRef = useRef(0);
  const { questions } = asked;
  const last = questions.length - 1;
  const most = Math.max(...questions.map((q) => q.cost)) || 1;
  const now = going >= 0 ? going : Math.max(here, 0);

  const { w } = useSize(box, false);
  const scrolls = box !== null && w > 0 && box.scrollWidth > w;
  const dearest = scrolls
    ? [...questions]
        .filter((q) => q.cost > 0)
        .sort((a, b) => b.cost - a.cost)
        .slice(0, DEAREST)
    : [];
  const placedRef = useRef(false);
  useLayoutEffect(() => {
    if (!box || !scrolls) return;
    if (!placedRef.current) {
      follow(box, now, false);
      placedRef.current = true;
      return;
    }
    // As the page of a question gone to lands, `now` is the question left for one render. Smooth scrolls there and back
    // within a frame can stop part way, so only the place that holds by the next frame is scrolled to.
    const frame = requestAnimationFrame(() => follow(box, now, true));
    return () => cancelAnimationFrame(frame);
  }, [box, scrolls, now]);

  // The bars are of one width, so the one at a place is told from the place alone.
  const under = (x: number): number => {
    const bars = box?.children;
    if (!bars?.length) return 0;
    const left = bars[0].getBoundingClientRect().left;
    const width = bars[last].getBoundingClientRect().right - left;
    return Math.max(0, Math.min(last, Math.floor(((x - left) / width) * questions.length)));
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    const to = { ArrowLeft: now - 1, ArrowRight: now + 1, Home: 0, End: last }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    if (to >= 0 && to <= last) onGo(to);
  };

  let line = over >= 0 ? lineOf(questions[over], dated) : summaryOf(asked);
  if (going >= 0) line = t("Opening question {n}…", { n: going + 1 });
  return (
    <div className={SESSION_STRIP}>
      <div
        ref={setBox}
        className="sp-bars"
        role="slider"
        tabIndex={0}
        aria-label={t("The session's questions, by what each cost")}
        aria-valuemin={1}
        aria-valuemax={questions.length}
        aria-valuenow={now + 1}
        aria-valuetext={lineOf(questions[now], dated)}
        onPointerMove={(e) => {
          xRef.current = e.clientX;
          setOver(under(e.clientX));
        }}
        onPointerLeave={() => setOver(-1)}
        onScroll={() => over >= 0 && setOver(under(xRef.current))}
        onClick={(e) => onGo(under(e.clientX))}
        onKeyDown={onKeyDown}
      >
        {questions.map((q) => (
          <i
            key={q.at}
            className={
              [q.at === here && going < 0 && "here", q.at === going && "going", q.at === over && "over"]
                .filter(Boolean)
                .join(" ") || undefined
            }
          >
            <b style={{ height: `${Math.sqrt(q.cost / most) * 100}%` }} />
          </i>
        ))}
      </div>
      {scrolls && (
        <div className="sp-dearest" aria-hidden="true">
          {dearest.map((q) => (
            <i key={q.at} style={{ left: `${((q.at + 0.5) / questions.length) * 100}%` }} />
          ))}
        </div>
      )}
      <p className="sp-asked-line" role={going >= 0 ? "status" : undefined}>
        {line}
      </p>
    </div>
  );
}
