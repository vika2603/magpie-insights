// Views the page has shown or prefetched, keyed like the service's view cache (`viewDataKey`).
// A fresh entry shows at once with no request; an older one shows at once and is refreshed.
import { viewDataKey } from "../shared/params";
import type { PageState } from "../shared/types";

const MAX_ENTRIES = 16;
export const FRESH_MS = 15000;

export interface CachedView {
  at: number;
  state: PageState;
}

export function viewKey(search: string): string {
  return viewDataKey(new URLSearchParams(search.startsWith("?") ? search.slice(1) : search));
}

export class ViewCache {
  private readonly entries = new Map<string, CachedView>();
  private readonly inflight = new Map<string, Promise<PageState | null>>();

  get(key: string): CachedView | undefined {
    return this.entries.get(key);
  }

  isFresh(key: string): boolean {
    const hit = this.entries.get(key);
    return Boolean(hit && Date.now() - hit.at < FRESH_MS);
  }

  /** States that change by themselves (AI, live requests), failed or were built before magpie answered are not kept. */
  put(key: string, state: PageState): void {
    if (!key || state.error || state.partial || state.view === "ai") return;
    if (state.view === "requests" && state.data?.mode === "live") return;
    this.entries.delete(key);
    this.entries.set(key, { at: Date.now(), state });
    if (this.entries.size > MAX_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
  }

  clear(): void {
    this.entries.clear();
  }

  pending(key: string): Promise<PageState | null> | undefined {
    return this.inflight.get(key);
  }

  /** Remembers a prefetch until it settles, so a click on the same view waits for it instead of asking again. */
  track(key: string, request: Promise<PageState | null>): void {
    this.inflight.set(key, request);
    void request.finally(() => {
      if (this.inflight.get(key) === request) this.inflight.delete(key);
    });
  }
}
