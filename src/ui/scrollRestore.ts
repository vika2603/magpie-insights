// Bringing a page back to a scroll position once it is drawn. A view's charts and lists may take their full height a
// few frames after it first draws, so the position is applied again on each frame until the page is tall enough, or
// until the page, short of it, has stopped growing. Only the reader stops it early, by scrolling, a key or a press: the
// browser also moves the page by itself while content above the position grows (scroll anchoring), which is no reason
// to stop.

/** How long a restore keeps at it: well past a slow view's content, short enough not to hold the page for long. */
const RESTORE_CAP_MS = 8000;
/**
 * Frames a page too short for the position keeps its height before a restore leaves it at its end, so a position from
 * a longer page does not hold the page there and its own scrolls take effect.
 */
const SETTLE_FRAMES = 12;
const READER_INPUT = ["wheel", "touchstart", "keydown", "pointerdown"] as const;

let stopCurrent: (() => void) | null = null;

/** Ends a restore under way, for a scroll of the page's own that takes over (the focused part of a drill-down). */
export function stopRestore(): void {
  stopCurrent?.();
}

/**
 * Scrolls to `y` now, and again on each frame until the page reaches it and keeps its height, or keeps its height at
 * its end, short of it, for SETTLE_FRAMES frames; for at most RESTORE_CAP_MS.
 */
export function restoreScroll(y: number): void {
  stopRestore();
  const end = performance.now() + RESTORE_CAP_MS;
  let frame = 0;
  let height = -1;
  let steady = 0;
  const stop = () => {
    cancelAnimationFrame(frame);
    for (const type of READER_INPUT) window.removeEventListener(type, stop, true);
    if (stopCurrent === stop) stopCurrent = null;
  };
  stopCurrent = stop;
  for (const type of READER_INPUT) window.addEventListener(type, stop, { capture: true, passive: true });
  const step = () => {
    window.scrollTo(0, y);
    const now = document.documentElement.scrollHeight;
    steady = now === height ? steady + 1 : 0;
    height = now;
    const reached = Math.abs(window.scrollY - y) <= 1;
    const settled = steady >= (reached ? 1 : SETTLE_FRAMES);
    if (settled || performance.now() > end) stop();
    else frame = requestAnimationFrame(step);
  };
  step();
}
