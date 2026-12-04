// The running AI turn's text has its own store, so streamed chunks re-render only the dock and the AI
// view that show it, at most once per animation frame, not the page and its data views.
import { useSyncExternalStore } from "react";

export interface LiveText {
  /** The reply streamed so far. */
  text: string;
  /** What the turn is doing before its reply starts. */
  status: string;
}

export interface LiveStream {
  get(): LiveText;
  subscribe(listener: () => void): () => void;
  /** Queues a chunk of the reply, which ends the status line. */
  append(chunk: string): void;
  /** Queues a status line. */
  status(text: string): void;
  /** Sets the text or the status at once, after the queued changes. */
  set(patch: Partial<LiveText>): void;
}

export function createLiveStream(initial: LiveText): LiveStream {
  let shown = initial;
  let queued: LiveText | null = null;
  let frame = 0;
  const listeners = new Set<() => void>();

  const publish = (next: LiveText) => {
    if (next.text === shown.text && next.status === shown.status) return;
    shown = next;
    for (const listener of listeners) listener();
  };
  const flush = () => {
    frame = 0;
    const next = queued;
    queued = null;
    if (next) publish(next);
  };
  const queue = (next: LiveText) => {
    queued = next;
    if (!frame) frame = requestAnimationFrame(flush);
  };

  return {
    get: () => shown,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    append(chunk) {
      queue({ text: (queued || shown).text + chunk, status: "" });
    },
    status(text) {
      queue({ ...(queued || shown), status: text });
    },
    set(patch) {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      const next = { ...(queued || shown), ...patch };
      queued = null;
      publish(next);
    },
  };
}

export const useLiveText = (live: LiveStream): LiveText => useSyncExternalStore(live.subscribe, live.get);
