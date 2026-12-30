// The edge between a list and the conversation beside it: dragged, it makes the list wider or narrower, and past its
// least width puts it away. How wide it was left is kept in this browser.
import { type RefObject, useCallback, useEffect, useState } from "react";
import { t } from "../../shared/i18n";

const STORAGE_KEY = "insights:list-width";
const LEAST = 240;
const MOST = 520;
const USUAL = 320;
/** Dragged narrower than this, the list goes. */
const SHUT_AT = 150;
const STEP = 16;

interface Kept {
  width: number;
  shut: boolean;
}

const within = (width: number): number => Math.round(Math.min(MOST, Math.max(LEAST, width)));

/** As it was left in this page, which has no storage where it is sandboxed. */
let left: Kept | null = null;

function readKept(): Kept {
  if (left) return left;
  try {
    const { width, shut } = JSON.parse(window.localStorage.getItem(STORAGE_KEY) || "{}");
    return { width: typeof width === "number" ? within(width) : USUAL, shut: shut === true };
  } catch {
    return { width: USUAL, shut: false };
  }
}

export interface ListWidth extends Kept {
  set: (to: Partial<Kept>) => void;
}

/** How wide the list beside a conversation is, and whether it is put away. */
export function useListWidth(): ListWidth {
  const [kept, setKept] = useState(readKept);
  const set = useCallback((to: Partial<Kept>) => setKept((was) => ({ ...was, ...to })), []);
  useEffect(() => {
    left = kept;
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(kept));
    } catch {
      // The width then lasts as long as the page.
    }
  }, [kept]);
  return { ...kept, set };
}

export function ListSplit({ list, size }: { list: RefObject<HTMLDivElement | null>; size: ListWidth }) {
  const [held, setHeld] = useState(false);
  const { width, set } = size;

  const drag = (e: React.PointerEvent<HTMLDivElement>) => {
    const el = list.current;
    if (e.button !== 0 || !el) return;
    const bar = e.currentTarget;
    bar.setPointerCapture(e.pointerId);
    const from = el.getBoundingClientRect().left;
    const pressedAt = e.clientX;
    let to = width;
    setHeld(true);
    const move = (m: PointerEvent) => {
      to = width + m.clientX - pressedAt;
      // Drawn at once, and kept when it is let go.
      el.style.width = `${within(to)}px`;
      el.style.opacity = m.clientX - from < SHUT_AT ? "0.4" : "";
    };
    const end = (m: PointerEvent) => {
      bar.removeEventListener("pointermove", move);
      bar.removeEventListener("pointerup", end);
      bar.removeEventListener("pointercancel", end);
      setHeld(false);
      el.style.opacity = "";
      if (m.clientX - from < SHUT_AT) {
        el.style.width = `${width}px`;
        set({ shut: true });
      } else set({ width: within(to) });
    };
    bar.addEventListener("pointermove", move);
    bar.addEventListener("pointerup", end);
    bar.addEventListener("pointercancel", end);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    const step = { ArrowLeft: -STEP, ArrowRight: STEP }[e.key];
    if (!step) return;
    e.preventDefault();
    set(width + step < LEAST ? { shut: true } : { width: within(width + step) });
  };

  return (
    <div
      role="separator"
      className={`sess-split${held ? " held" : ""}`}
      aria-orientation="vertical"
      aria-label={t("Width of the list")}
      aria-valuenow={width}
      aria-valuemin={LEAST}
      aria-valuemax={MOST}
      tabIndex={0}
      title={t("Drag to resize, double-click for the usual width")}
      onPointerDown={drag}
      onDoubleClick={() => set({ width: USUAL })}
      onKeyDown={onKeyDown}
    />
  );
}
