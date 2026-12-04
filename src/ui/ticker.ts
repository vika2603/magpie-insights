// A clock that ticks once a second while something on the page reads it. A reader draws again only
// when what it reads changes, so a countdown updates without the view around it.
import { useSyncExternalStore } from "react";

let now = Date.now();
let timer = 0;
const listeners = new Set<() => void>();

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  if (listeners.size === 1) {
    now = Date.now();
    timer = window.setInterval(() => {
      now = Date.now();
      for (const l of listeners) l();
    }, 1000);
  }
  return () => {
    listeners.delete(fn);
    if (!listeners.size) window.clearInterval(timer);
  };
}

/** `read` of the current time, kept current once a second. */
export function useTicking<T>(read: (now: number) => T): T {
  return useSyncExternalStore(subscribe, () => read(listeners.size ? now : Date.now()));
}
