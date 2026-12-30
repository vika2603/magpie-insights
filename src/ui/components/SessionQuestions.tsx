// The questions of a session as a rail of lines beside its conversation, one a question: the longer, darker one is where
// the reader is, and those that took most of the cost have a color of their own. A line leads to its question by a click
// or the arrow keys, and tells its words, time and cost under the pointer. A rail of more lines than fit scrolls along
// with the conversation.
import type React from "react";
import { type RefObject, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { t } from "../../shared/i18n";
import { costliest, type SessionQuestion, type SessionQuestions } from "../../shared/session";
import { fmtCount } from "../format";
import { askedAt, spentOn, unheardText } from "./SessionParts";
import { SESSION_SCROLL, TOP_GAP } from "./useSession";

/**
 * The question whose part of the conversation is at the pane's top, or -1; the last one at the conversation's end.
 * `shown` changes with what the conversation holds, and what of it no question comes before is of question `last`. A
 * question gone to (`gone`) counts as there where the conversation ends too soon after it to reach the top.
 */
export function useQuestionInView(
  listRef: RefObject<HTMLElement | null>,
  shown: unknown,
  last: number,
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
      // A few pixels more, for a message scrolled there to count as there.
      const top = box.getBoundingClientRect().top + TOP_GAP + 8;
      const marks = [...list.querySelectorAll<HTMLElement>("[data-question]")];
      const over = marks.filter((el) => el.getBoundingClientRect().top <= top).at(-1);
      const ended = box.scrollTop + box.clientHeight >= box.scrollHeight - 1;
      if (!ended) goneRef.current = -1;
      if (goneRef.current >= 0) setHere(goneRef.current);
      else if (ended || !marks.length) setHere(last);
      else setHere(over ? Number(over.dataset.question) : Math.max(0, Number(marks[0].dataset.question) - 1));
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
  }, [listRef, shown, last]);
  return [
    here,
    (k) => {
      goneRef.current = k;
    },
  ];
}

const factsOf = (q: SessionQuestion, dated: boolean): string =>
  [q.t && askedAt(q, dated), q.requests > 0 && spentOn(q)].filter(Boolean).join(" · ");

/** The few questions that came to half of the session's cost; none where it took many. */
function dearOf({ questions, before }: SessionQuestions): Set<number> {
  const costs = questions.map((q) => q.cost);
  const total = costs.reduce((a, b) => a + b, before.cost);
  const n = costliest(costs, total)?.n ?? 0;
  const down = [...questions].sort((a, b) => b.cost - a.cost);
  return new Set(down.slice(0, n).map((q) => q.at));
}

/** Scrolls `box` to have its line `k` in the middle when it is out of view or about to be. */
function follow(box: HTMLElement, k: number, smooth: boolean): void {
  const line = box.children[k]?.getBoundingClientRect();
  if (!line) return;
  const top = line.top - box.getBoundingClientRect().top;
  const edge = 2 * line.height;
  if (top >= edge && top + line.height <= box.clientHeight - edge) return;
  const still = !smooth || matchMedia("(prefers-reduced-motion: reduce)").matches;
  box.scrollTo({
    top: box.scrollTop + top - (box.clientHeight - line.height) / 2,
    behavior: still ? "instant" : "smooth",
  });
}

interface QuestionRailProps {
  asked: SessionQuestions;
  /** The question in view, or -1. */
  here: number;
  /** The question whose page is being read, or -1. */
  going: number;
  /** The session ran on more than one day. */
  dated: boolean;
  onGo: (k: number) => void;
}

export function QuestionRail({ asked, here, going, dated, onGo }: QuestionRailProps) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  /** The question under the pointer, and where the pointer is. */
  const [over, setOver] = useState(-1);
  const yRef = useRef(0);
  const [keys, setKeys] = useState(false);
  /** Whether lines are left out of view above, and below. */
  const [cut, setCut] = useState("");
  const { questions } = asked;
  const dear = useMemo(() => dearOf(asked), [asked]);
  const last = questions.length - 1;
  const now = going >= 0 ? going : Math.max(here, 0);
  // Of the question under the pointer, the one gone to, or the one the keys are at.
  const picked = going >= 0 || keys ? now : -1;
  const told = over >= 0 ? over : picked;
  const q = told < 0 ? undefined : questions[told];

  const look = useCallback(() => {
    const box = boxRef.current;
    if (!box) return;
    const left = box.scrollHeight - box.clientHeight - box.scrollTop;
    setCut([box.scrollTop > 1 && "cut-top", left > 1 && "cut-end"].filter(Boolean).join(" "));
  }, []);
  useLayoutEffect(look, [look, questions.length]);
  const placedRef = useRef(false);
  const known = here >= 0 || going >= 0;
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box || !known) return;
    if (!placedRef.current) {
      follow(box, now, false);
      look();
      placedRef.current = true;
      return;
    }
    // Not under the reader's hand.
    if (box.matches(":hover")) return;
    // As the page of a question gone to lands, `now` is the question left for one render. Smooth scrolls there and back
    // within a frame can stop part way, so only the place that holds by the next frame is scrolled to.
    const frame = requestAnimationFrame(() => follow(box, now, true));
    return () => cancelAnimationFrame(frame);
  }, [now, known, look]);
  useLayoutEffect(() => {
    const line = boxRef.current?.children[told]?.getBoundingClientRect();
    const card = cardRef.current;
    const room = card?.parentElement?.getBoundingClientRect();
    if (line && card && room) card.style.setProperty("--at", `${line.top + line.height / 2 - room.top}px`);
  });

  // The lines are of one height, so the one at a place is told from the place alone.
  const under = (y: number): number => {
    const lines = boxRef.current?.children;
    if (!lines?.length) return 0;
    const { top } = lines[0].getBoundingClientRect();
    const height = lines[last].getBoundingClientRect().bottom - top;
    return Math.max(0, Math.min(last, Math.floor(((y - top) / height) * questions.length)));
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    const to = { ArrowUp: now - 1, ArrowDown: now + 1, Home: 0, End: last }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    if (to >= 0 && to <= last) onGo(to);
  };

  const nth = (k: number) => `${fmtCount(k + 1)}/${fmtCount(questions.length)}`;
  const lineOf = (x: SessionQuestion) =>
    [nth(x.at), factsOf(x, dated), x.text.replace(/\s+/g, " ") || unheardText()].filter(Boolean).join(" · ");
  return (
    <>
      <div
        ref={boxRef}
        className={`sp-rail ${cut}`.trim()}
        role="slider"
        tabIndex={0}
        aria-orientation="vertical"
        aria-label={t("Your messages")}
        aria-valuemin={1}
        aria-valuemax={questions.length}
        aria-valuenow={now + 1}
        aria-valuetext={lineOf(questions[now])}
        onPointerMove={(e) => {
          yRef.current = e.clientY;
          setOver(under(e.clientY));
        }}
        onPointerLeave={() => setOver(-1)}
        onFocus={(e) => setKeys(e.currentTarget.matches(":focus-visible"))}
        onBlur={() => setKeys(false)}
        onScroll={() => {
          look();
          if (over >= 0) setOver(under(yRef.current));
        }}
        onClick={(e) => onGo(under(e.clientY))}
        onKeyDown={onKeyDown}
      >
        {questions.map((x) => (
          <i
            key={x.at}
            className={
              [
                dear.has(x.at) && "dear",
                x.at === over && "over",
                x.at === here && going < 0 && "here",
                x.at === going && "going",
              ]
                .filter(Boolean)
                .join(" ") || undefined
            }
          >
            <b />
          </i>
        ))}
      </div>
      {q && (
        <div className="sp-card" ref={cardRef} role={going >= 0 ? "status" : undefined}>
          <p className={q.text ? undefined : "bare"}>{q.text || unheardText()}</p>
          <span>
            {going >= 0 && over < 0
              ? t("Opening question {n}…", { n: going + 1 })
              : [nth(q.at), factsOf(q, dated)].filter(Boolean).join(" · ")}
          </span>
        </div>
      )}
    </>
  );
}
