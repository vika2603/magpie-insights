// The running AI turn's text has its own store, so streamed chunks re-render only the dock and the AI
// view that show it, at most once per animation frame, not the page and its data views.
import { useSyncExternalStore } from "react";
import { THINKING_CHARS } from "../shared/constants.ts";
import type { AiThreadView } from "../shared/types";

export interface LiveText {
  /** The reply streamed so far. */
  text: string;
  /** What the turn is doing before its reply starts. */
  status: string;
  /** What the model thinks meanwhile, the end of it when it is long. */
  thinking: string;
}

/** The live text of a thread as the service has it. */
export const liveOf = (thread: AiThreadView | null | undefined): LiveText => ({
  text: thread?.streamingText || "",
  status: thread?.statusText || "",
  thinking: thread?.thinkingText || "",
});

export interface LiveStream {
  get(): LiveText;
  subscribe(listener: () => void): () => void;
  /** Queues a chunk of the reply, which ends the status line and the thinking. */
  append(chunk: string): void;
  /** Queues a chunk of the thinking. */
  think(chunk: string): void;
  /** Queues a status line, which ends the thinking of the step before. */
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
    if (next.text === shown.text && next.status === shown.status && next.thinking === shown.thinking) return;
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
      queue({ text: (queued || shown).text + chunk, status: "", thinking: "" });
    },
    think(chunk) {
      const now = queued || shown;
      queue({ ...now, thinking: (now.thinking + chunk).slice(-THINKING_CHARS) });
    },
    status(text) {
      queue({ ...(queued || shown), status: text, thinking: "" });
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
