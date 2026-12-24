// The message being written to the assistant. The AI page's composer and the dock's share it, so it stays when the
// reader goes from one to the other or to another view. It has its own store, as the running turn's text has
// (aiLive.ts), so that typing draws only the composer again.
import { useSyncExternalStore } from "react";
import type { PendingImage } from "./aiImages";

export interface Draft {
  text: string;
  images: PendingImage[];
}

export interface DraftStore {
  get(): Draft;
  subscribe(listener: () => void): () => void;
  set(patch: Partial<Draft>): void;
  /** Puts a ready-made prompt after what is written; one put there already is not put again. */
  add(prompt: string): void;
  /** Whether it holds text or images not sent yet. */
  held(): boolean;
}

export function createDraft(): DraftStore {
  let draft: Draft = { text: "", images: [] };
  const listeners = new Set<() => void>();
  const set = (patch: Partial<Draft>) => {
    draft = { ...draft, ...patch };
    for (const listener of listeners) listener();
  };
  return {
    get: () => draft,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set,
    add(prompt) {
      const written = draft.text.trimEnd();
      if (!written.endsWith(prompt)) set({ text: [written, prompt].filter(Boolean).join("\n\n") });
    },
    held: () => Boolean(draft.text.trim()) || draft.images.length > 0,
  };
}

export const useDraft = (store: DraftStore): Draft => useSyncExternalStore(store.subscribe, store.get);
