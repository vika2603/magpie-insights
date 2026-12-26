// The report card's pictures as a deck: the shown one in the middle, coming in part by part the first time, its
// neighbours at its sides. It turns by a drag, a swipe on a trackpad or a click; parts of the shown one answer to a
// pointer.
import type React from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReportCard } from "../../shared/reportCard";
import { burst } from "../cardBurst";
import { penIsReady, penReady } from "../cardPen";
import { CARD_H, CARD_W } from "../cardSkins";
import type { Spot, SpotAct } from "../cardSpots";
import type { PageId, Words } from "../cardWords";
import { drawPage, type Look, REVEAL_MS } from "../reportCardImage";

/** When the title lands on its picture (reportCardImage.ts). */
const LANDS_MS = 760;
/** A drag past this share of a picture, or faster than this in pixels per ms, turns the deck. */
const TURN_SHARE = 0.18;
const TURN_SPEED = 0.4;
const WHEEL_PAUSE_MS = 500;

export const motionReduced = (): boolean => matchMedia("(prefers-reduced-motion: reduce)").matches;

/** How a picture looks `d` places from the middle; a drag gives parts of a place. */
function styleAt(d: number): React.CSSProperties {
  const far = Math.abs(d);
  return {
    // Which picture is in front follows from its depth, so that two that change places pass through each other. An
    // order of their own would change at once and show a covered edge before the turn has begun.
    transform: `translate(-50%, -50%) translateX(${d * 88}%) translateZ(${far * -180}px) scale(${1 - 0.08 * Math.min(far, 2)}) rotateY(${d * -24}deg)`,
    opacity: String(Math.min(1, Math.max(0, 2 - far))),
    // Darker rather than clearer, as what lies under a picture must not show through it.
    "--rcard-dim": String(0.55 * Math.min(far, 1)),
  } as React.CSSProperties;
}

function place(el: HTMLElement, d: number): void {
  for (const [name, value] of Object.entries(styleAt(d))) el.style.setProperty(name, value);
}

/** A change of what a picture shows fades over this long. */
const FADE_MS = 500;

function copyOf(canvas: HTMLCanvasElement): HTMLCanvasElement {
  const copy = document.createElement("canvas");
  copy.width = canvas.width;
  copy.height = canvas.height;
  copy.getContext("2d")?.drawImage(canvas, 0, 0);
  return copy;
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
  /** Its words: others fade in where the tale is the same. */
  told: string;
  /** What of each picture answers to a pointer. */
  spots: Map<PageId, Spot[]>;
  /** When each tale began to come in, and under its name with LANDED after it, that its title landed. */
  begun: Map<string, number>;
  /** The picture comes in for the first time, or its title lands. */
  onMoment: (moment: "start" | "land") => void;
}
const LANDED = "|landed";

function Picture({
  page,
  offset,
  card,
  said,
  look,
  tale,
  told,
  spots,
  begun,
  onMoment,
  label,
}: SlideProps & { label: string }) {
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const drawn = useRef<(Look & { tale: string; told: string }) | null>(null);
  const fade = useRef<{ from: HTMLCanvasElement; at: number } | null>(null);
  const live = useRef({ onMoment, offset });
  live.current = { onMoment, offset };
  const on = offset === 0;
  const { money, skin, owner, names } = look;
  // Before the browser paints, so that a picture put in the middle at once is never seen empty.
  useLayoutEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const words = JSON.parse(said) as Words;
    const still = motionReduced();
    let frame = 0;
    let gone = false;
    // The time a picture has been coming in for is kept apart from this effect: a new ground or a turn of the deck on
    // the way goes on from there.
    const draw = () => {
      const now = performance.now();
      const began = begun.get(tale);
      const time = began === undefined ? 0 : now - began;
      const whole = still || time >= REVEAL_MS;
      const moment = { time: whole ? Number.POSITIVE_INFINITY : time, signed: false };
      spots.set(page, drawPage(el, page, card, words, { money, skin, owner, names }, moment));
      const ctx = el.getContext("2d");
      const left = fade.current ? 1 - (now - fade.current.at) / FADE_MS : 0;
      if (fade.current && ctx && left > 0) {
        ctx.globalAlpha = left;
        ctx.drawImage(fade.current.from, 0, 0);
        ctx.globalAlpha = 1;
      } else fade.current = null;
      if (on && page === "card" && !whole && time >= LANDS_MS && !begun.has(tale + LANDED)) {
        begun.set(tale + LANDED, now);
        live.current.onMoment("land");
      }
      if (fade.current || (began !== undefined && !whole)) frame = requestAnimationFrame(draw);
    };
    const start = () => {
      if (gone) return;
      const now = performance.now();
      const last = drawn.current;
      drawn.current = { money, skin, owner, names, tale, told };
      const other =
        last &&
        (last.money !== money ||
          last.skin !== skin ||
          last.owner !== owner ||
          last.names !== names ||
          last.tale !== tale ||
          last.told !== told);
      // A colour that is being dragged is followed as it is.
      const dragged = last?.skin.id === "hue" && skin.id === "hue";
      if (other && !dragged && !still && Math.abs(live.current.offset) <= 1)
        fade.current = { from: copyOf(el), at: now };
      if (on && !begun.has(tale)) {
        begun.set(tale, now);
        if (!still) live.current.onMoment("start");
      }
      draw();
    };
    if (penIsReady()) start();
    else void penReady().then(start);
    return () => {
      gone = true;
      cancelAnimationFrame(frame);
    };
  }, [page, on, card, said, money, skin, owner, names, tale, told, spots, begun]);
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

/** Lights up what the pointer is on and says what it stands for. */
function SpotNote({ spot }: { spot: Spot }) {
  const under = spot.top < CARD_H * 0.2;
  const left = Math.min(74, Math.max(26, (spot.x / CARD_W) * 100));
  const edge = under
    ? { top: `${(spot.bottom / CARD_H) * 100}%` }
    : { bottom: `${(1 - Math.max(0, spot.top) / CARD_H) * 100}%` };
  return (
    <>
      <svg className="rcard-spot" viewBox={`0 0 ${CARD_W} ${CARD_H}`} aria-hidden="true">
        <path d={spot.shape} />
      </svg>
      <div className="rcard-tip" role="tooltip" style={{ left: `${left}%`, ...edge }}>
        {spot.title && <b>{spot.title}</b>}
        {spot.text && <span>{spot.text}</span>}
        {spot.hint && <em>{spot.hint}</em>}
      </div>
    </>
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
  onPoint,
  onAct,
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
  /** The pointer came to a part that answers, or left it. */
  onPoint: (spot: Spot | null) => void;
  /** A part was clicked that does something. */
  onAct: (act: SpotAct) => void;
  onStep: (by: number) => void;
}) {
  const deck = useRef<HTMLDivElement | null>(null);
  const confetti = useRef<HTMLCanvasElement | null>(null);
  const slides = useRef(new Map<PageId, HTMLDivElement>());
  const begun = useRef(new Map<string, number>());
  const drag = useRef<{ x: number; y: number; at: number; width: number; moved: boolean } | null>(null);
  const dragged = useRef(false);
  /** Whether the last press was no mouse's: it cannot point without pressing. */
  const finger = useRef(false);
  /** Places the deck is dragged by; anything may have it render meanwhile. */
  const pulled = useRef(0);
  const spots = useRef(new Map<PageId, Spot[]>());
  const [pointed, setPointed] = useState<Spot | null>(null);
  const wheeled = useRef(0);
  const stopBurst = useRef(() => {});
  useEffect(() => () => stopBurst.current(), []);

  const shownRef = useRef(shown);
  shownRef.current = shown;
  useEffect(() => {
    const flash = slides.current.get(shownRef.current)?.querySelector(".rcard-flash");
    if (copied && !motionReduced())
      flash?.animate([{ opacity: 0.8 }, { opacity: 0 }], { duration: 500, easing: "ease-out" });
  }, [copied]);

  const n = pages.length;
  const at = pages.indexOf(shown);
  /** Places from the shown picture, the shorter way round. */
  const offsetOf = (page: PageId): number => {
    const d = (pages.indexOf(page) - at + n) % n;
    return d > n / 2 ? d - n : d;
  };
  const placeAll = () => {
    for (const [page, el] of slides.current) place(el, offsetOf(page) + pulled.current);
  };
  useLayoutEffect(() => placeAll());

  const said = JSON.stringify(words);
  const told = (page: PageId): string => {
    if (page === "card") return words.name + words.why;
    return page === "cover" || page === "wall" ? "" : words.lines[page];
  };
  /** A new title lands, and what the AI wrote comes in; another line of this page's own takes the place of the last. */
  const taleOf = (page: PageId): string => {
    let fresh = page === "card" ? words.name : "";
    if (words.byAi.includes(page)) fresh = told(page);
    return [run, scope, page, fresh].join("|");
  };

  const tellPoint = useRef(onPoint);
  tellPoint.current = onPoint;
  useEffect(() => tellPoint.current(pointed), [pointed]);
  /** Where the pointer last was, in the shown picture's own pixels. */
  const lastAt = useRef<{ x: number; y: number } | null>(null);
  const spotOn = (at: { x: number; y: number } | null): Spot | null =>
    (at && spots.current.get(shown)?.find((s) => s.hit(at.x, at.y))) ?? null;
  const spotOnRef = useRef(spotOn);
  spotOnRef.current = spotOn;
  useEffect(() => {
    lastAt.current = null;
    setPointed(null);
  }, [shown, card, run]);
  // The words under a mouse that rests change with a click, which the next click then is for.
  useEffect(() => setPointed((spot) => spot && spotOnRef.current(lastAt.current)), [said, look.money, look.names]);
  const spotAt = (e: React.MouseEvent): Spot | null => {
    const canvas = e.target;
    if (!(canvas instanceof HTMLCanvasElement) || !slides.current.get(shown)?.contains(canvas)) return null;
    // An offset within the canvas holds however the picture leans.
    const scale = CARD_W / canvas.clientWidth;
    const { offsetX, offsetY } = e.nativeEvent;
    lastAt.current = { x: offsetX * scale, y: offsetY * scale };
    return spotOn(lastAt.current);
  };
  const point = (spot: Spot | null) => {
    if (spot?.shape !== pointed?.shape) setPointed(spot);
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
    finger.current = e.pointerType !== "mouse";
    if (e.button || !e.isPrimary) return;
    const width = slides.current.get(shown)?.offsetWidth || 1;
    drag.current = { x: e.clientX, y: e.clientY, at: e.timeStamp, width, moved: false };
    dragged.current = false;
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) {
      if (e.pointerType === "mouse") point(spotAt(e));
      return lean(e);
    }
    const dx = e.clientX - d.x;
    if (!d.moved) {
      if (Math.abs(dx) < 6 || Math.abs(dx) < Math.abs(e.clientY - d.y)) return;
      d.moved = true;
      dragged.current = true;
      level();
      point(null);
      deck.current?.setPointerCapture(e.pointerId);
      deck.current?.classList.add("dragging");
    }
    pulled.current = dx / d.width;
    placeAll();
  };
  const onPointerEnd = (e: React.PointerEvent) => {
    const d = drag.current;
    drag.current = null;
    if (!d?.moved) return;
    deck.current?.classList.remove("dragging");
    pulled.current = 0;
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
    // By where it was and not by what it hit: while the deck turns, the picture that leaves is still in the middle, and
    // both are smaller than the one at rest.
    const box = e.currentTarget.getBoundingClientRect();
    const [dx, dy] = [e.clientX - (box.left + box.width / 2), e.clientY - (box.top + box.height / 2)];
    const { offsetWidth: w = 0, offsetHeight: h = 0 } = slides.current.get(shown) ?? {};
    const middle = Math.abs(dx) <= w / 2 && Math.abs(dy) <= h / 2;
    if (!middle && !(e.target as Element).closest(".rcard-slide")) return;
    const spot = spotAt(e);
    const known = spot && spot.shape === pointed?.shape;
    if (known && spot.act) return onAct(spot.act);
    // A finger points with its first tap, and puts the note away with the next.
    if (spot && finger.current) return point(known ? null : spot);
    onStep(middle ? 1 : Math.sign(dx));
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
      data-pointed={pointed?.act ? "acts" : undefined}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      onPointerLeave={(e) => {
        level();
        if (e.pointerType === "mouse") point(null);
      }}
      onClick={onClick}
      onWheel={onWheel}
    >
      <div className="rcard-ring">
        {pages.map((page) => {
          const offset = offsetOf(page);
          // One more at each side than shows, so that none appears or goes at once.
          if (Math.abs(offset) > 2) return null;
          return (
            <div
              key={page}
              className={`rcard-slide${offset === 0 ? " on" : ""}`}
              data-offset={offset}
              style={styleAt(offset)}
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
                  said={said}
                  look={look}
                  tale={taleOf(page)}
                  told={told(page)}
                  spots={spots.current}
                  begun={begun.current}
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
                {offset === 0 && pointed && <SpotNote spot={pointed} />}
                <i className="rcard-flash" />
              </div>
            </div>
          );
        })}
      </div>
      <canvas ref={confetti} className="rcard-confetti" />
    </div>
  );
}
