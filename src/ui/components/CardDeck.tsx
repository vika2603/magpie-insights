// The report card's pictures as a deck: the shown one in the middle, coming in part by part the first time, its
// neighbours at its sides. It turns by a drag, a swipe on a trackpad or a click.
import type React from "react";
import { useEffect, useLayoutEffect, useRef } from "react";
import type { ReportCard } from "../../shared/reportCard";
import { burst } from "../cardBurst";
import { penReady } from "../cardPen";
import { CARD_H, CARD_W } from "../cardSkins";
import type { PageId, Words } from "../cardWords";
import { drawPage, type Look, REVEAL_MS } from "../reportCardImage";

/** When the title lands on its picture (reportCardImage.ts). */
const LANDS_MS = 760;
/** A drag past this share of a picture, or faster than this in pixels per ms, turns the deck. */
const TURN_SHARE = 0.18;
const TURN_SPEED = 0.4;
const WHEEL_PAUSE_MS = 500;

export const motionReduced = (): boolean => matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Puts a picture `d` places from the middle; a drag gives parts of a place. */
function place(el: HTMLElement, d: number): void {
  const far = Math.abs(d);
  el.style.transform = `translate(-50%, -50%) translateX(${d * 80}%) scale(${1 - 0.16 * Math.min(far, 2)}) rotateY(${d * -24}deg)`;
  // Darker rather than clearer, as what lies under a picture must not show through it.
  el.style.setProperty("--rcard-dim", String(0.55 * Math.min(far, 1)));
  el.style.opacity = String(Math.min(1, Math.max(0, 2 - far)));
  el.style.zIndex = String(10 - Math.round(far * 2));
}

interface SlideProps {
  page: PageId;
  offset: number;
  card: ReportCard;
  /** The words as JSON, which changes only when they do. */
  said: string;
  look: Look;
  /** What the picture shows apart from its look: it comes in again when this changes. */
  tale: string;
  seen: Set<string>;
  /** The picture comes in for the first time, or its title lands. */
  onMoment: (moment: "start" | "land") => void;
}

function Picture({ page, offset, card, said, look, tale, seen, onMoment, label }: SlideProps & { label: string }) {
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const tell = useRef(onMoment);
  tell.current = onMoment;
  const on = offset === 0;
  const { money, skin, owner } = look;
  useEffect(() => {
    const words = JSON.parse(said) as Words;
    const draw = (time = Number.POSITIVE_INFINITY) => {
      if (canvas.current) drawPage(canvas.current, page, card, words, { money, skin, owner }, { time, signed: false });
    };
    let frame = 0;
    let gone = false;
    void penReady().then(() => {
      if (gone) return;
      if (seen.has(tale) || motionReduced()) return draw();
      if (!on) return draw(0);
      seen.add(tale);
      tell.current("start");
      let began = 0;
      let landed = page !== "card";
      const tick = (now: number) => {
        began ||= now;
        const ms = now - began;
        draw(ms < REVEAL_MS ? ms : undefined);
        if (!landed && ms >= LANDS_MS) {
          landed = true;
          tell.current("land");
        }
        if (ms < REVEAL_MS) frame = requestAnimationFrame(tick);
      };
      frame = requestAnimationFrame(tick);
    });
    return () => {
      gone = true;
      cancelAnimationFrame(frame);
    };
  }, [page, on, card, said, money, skin, owner, tale, seen]);
  return (
    <canvas
      ref={canvas}
      className="rcard-picture"
      width={CARD_W}
      height={CARD_H}
      role="img"
      aria-label={label}
      aria-hidden={!on}
    />
  );
}

export function CardDeck({
  pages,
  shown,
  card,
  words,
  look,
  scope,
  run,
  busy,
  copied,
  labelOf,
  onMoment,
  onStep,
}: {
  pages: readonly PageId[];
  shown: PageId;
  card: ReportCard;
  words: Words;
  look: Look;
  /** What the card is of; its pictures come in anew for another. */
  scope: string;
  /** Counts the times the reader had the pictures played again. */
  run: number;
  /** The AI is at work on the words or the ground. */
  busy: boolean;
  /** Counts the pictures copied or saved, each of which flashes the shown one. */
  copied: number;
  labelOf: (page: PageId) => string;
  onMoment: (page: PageId, moment: "start" | "land") => void;
  onStep: (by: number) => void;
}) {
  const deck = useRef<HTMLDivElement | null>(null);
  const confetti = useRef<HTMLCanvasElement | null>(null);
  const slides = useRef(new Map<PageId, HTMLDivElement>());
  const seen = useRef(new Set<string>());
  const drag = useRef<{ x: number; y: number; at: number; width: number; moved: boolean } | null>(null);
  const dragged = useRef(false);
  const wheeled = useRef(0);
  const stopBurst = useRef(() => {});
  useEffect(() => () => stopBurst.current(), []);

  const n = pages.length;
  const at = pages.indexOf(shown);
  /** Places from the shown picture, the shorter way round. */
  const offsetOf = (page: PageId): number => {
    const d = (pages.indexOf(page) - at + n) % n;
    return d > n / 2 ? d - n : d;
  };
  const placeAll = (by = 0) => {
    for (const [page, el] of slides.current) place(el, offsetOf(page) + by);
  };
  useLayoutEffect(() => placeAll());

  const talesOf = (page: PageId): string => {
    let told = "";
    if (page === "card") told = words.name + words.why;
    else if (page !== "cover" && page !== "wall") told = words.lines[page];
    return [run, scope, page, told].join("|");
  };

  const level = () => {
    deck.current?.style.setProperty("--rcard-rx", "0deg");
    deck.current?.style.setProperty("--rcard-ry", "0deg");
  };
  /** Leans the shown picture towards a mouse over it. */
  const lean = (e: React.PointerEvent) => {
    const box = slides.current.get(shown)?.getBoundingClientRect();
    if (!box || !deck.current || e.pointerType !== "mouse" || motionReduced()) return;
    const x = (e.clientX - box.left) / box.width;
    const y = (e.clientY - box.top) / box.height;
    if (x < 0 || x > 1 || y < 0 || y > 1) return level();
    const { style } = deck.current;
    style.setProperty("--rcard-rx", `${(0.5 - y) * 5}deg`);
    style.setProperty("--rcard-ry", `${(x - 0.5) * 6}deg`);
  };

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button || !e.isPrimary) return;
    const width = slides.current.get(shown)?.offsetWidth || 1;
    drag.current = { x: e.clientX, y: e.clientY, at: e.timeStamp, width, moved: false };
    dragged.current = false;
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return lean(e);
    const dx = e.clientX - d.x;
    if (!d.moved) {
      if (Math.abs(dx) < 6 || Math.abs(dx) < Math.abs(e.clientY - d.y)) return;
      d.moved = true;
      dragged.current = true;
      level();
      deck.current?.setPointerCapture(e.pointerId);
      deck.current?.classList.add("dragging");
    }
    placeAll(dx / d.width);
  };
  const onPointerEnd = (e: React.PointerEvent) => {
    const d = drag.current;
    drag.current = null;
    if (!d?.moved) return;
    deck.current?.classList.remove("dragging");
    const dx = e.clientX - d.x;
    const fast = Math.abs(dx) / Math.max(1, e.timeStamp - d.at) > TURN_SPEED;
    if (e.type === "pointerup" && (fast || Math.abs(dx) > d.width * TURN_SHARE)) onStep(dx < 0 ? 1 : -1);
    else placeAll();
  };
  const onClick = (e: React.MouseEvent) => {
    // The click a drag ends with is none.
    if (dragged.current) {
      dragged.current = false;
      return;
    }
    const slide = (e.target as Element).closest<HTMLElement>("[data-offset]");
    if (slide) onStep(Number(slide.dataset.offset) || 1);
  };
  const onWheel = (e: React.WheelEvent) => {
    if (Math.abs(e.deltaX) < 24 || Math.abs(e.deltaX) < Math.abs(e.deltaY)) return;
    if (e.timeStamp - wheeled.current < WHEEL_PAUSE_MS) return;
    wheeled.current = e.timeStamp;
    onStep(e.deltaX > 0 ? 1 : -1);
  };

  return (
    <div
      ref={deck}
      className="rcard-deck"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      onPointerLeave={level}
      onClick={onClick}
      onWheel={onWheel}
    >
      {pages.map((page) => {
        const offset = offsetOf(page);
        // One more at each side than shows, so that none appears or goes at once.
        if (Math.abs(offset) > 2) return null;
        return (
          <div
            key={page}
            className={`rcard-slide${offset === 0 ? " on" : ""}`}
            data-offset={offset}
            ref={(el) => {
              if (el) slides.current.set(page, el);
              else slides.current.delete(page);
            }}
          >
            <div className="rcard-lean">
              <Picture
                page={page}
                offset={offset}
                card={card}
                said={JSON.stringify(words)}
                look={look}
                tale={talesOf(page)}
                seen={seen.current}
                label={labelOf(page)}
                onMoment={(moment) => {
                  onMoment(page, moment);
                  if (moment === "start") return;
                  stopBurst.current();
                  if (confetti.current) stopBurst.current = burst(confetti.current, look.skin.accent);
                }}
              />
              {offset === 0 && busy && <i className="rcard-sweep" />}
              <i className="rcard-dim" />
              {offset === 0 && copied > 0 && <i key={copied} className="rcard-flash" />}
            </div>
          </div>
        );
      })}
      <canvas ref={confetti} className="rcard-confetti" />
    </div>
  );
}
