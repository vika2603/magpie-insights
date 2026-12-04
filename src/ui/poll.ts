// Polling for parts of a page that show live data, only while the page is in view.
import { useEffect, useRef } from "react";

// magpie tells the page when its window shows or hides it (the bridge's `visibility` event), which the
// frame's document visibility alone may not follow.
let hostShown = true;
const listeners = new Set<() => void>();

export function setHostShown(shown: boolean): void {
  if (shown === hostShown) return;
  hostShown = shown;
  for (const fn of listeners) fn();
}

const pageShown = (): boolean => hostShown && document.visibilityState === "visible";

/**
 * Runs `run` every `ms` while `on` and the page is in view. The next run is timed from the end of the
 * last one, so runs never overlap, and nothing runs while the page is hidden.
 */
export function usePoll(on: boolean, ms: number, run: () => Promise<void>): void {
  const runRef = useRef(run);
  runRef.current = run;

  useEffect(() => {
    if (!on) return;
    let timer = 0;
    let running = false;
    let stopped = false;
    const schedule = () => {
      window.clearTimeout(timer);
      if (!stopped && !running && pageShown()) timer = window.setTimeout(tick, ms);
    };
    const tick = async () => {
      running = true;
      try {
        await runRef.current();
      } catch {
        /* the next run tries again */
      } finally {
        running = false;
        schedule();
      }
    };
    listeners.add(schedule);
    document.addEventListener("visibilitychange", schedule);
    schedule();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      listeners.delete(schedule);
      document.removeEventListener("visibilitychange", schedule);
    };
  }, [on, ms]);
}
