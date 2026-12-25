// What the reader does with the automatic review: marking an item resolved, taking that back, asking for a look now.
import { call, failureMessage, mode, pageToken } from "./transport";
import type { UrlChanges } from "./urlState";

export interface ReviewCalls {
  /** `sig` tells the item's trouble from the next one under its id (signatureOf). */
  mark(id: string, sig: string, resolved: boolean): Promise<void>;
  look(): Promise<void>;
}

/** Each call shows its outcome with `refresh`; a page that reaches the service only by loading again goes there. */
export function reviewCalls(
  onGo: (changes: UrlChanges) => void,
  refresh: () => Promise<void> | void,
  onError: (message: string) => void,
): ReviewCalls {
  const run = async (format: string, body: Record<string, unknown>, nav: UrlChanges): Promise<void> => {
    if ((await mode()) === "navigate") {
      onGo({ ...nav, token: pageToken() });
      return;
    }
    try {
      await call(format, {}, { body });
      await refresh();
    } catch (e) {
      const message = failureMessage(e);
      if (message) onError(message);
    }
  };
  return {
    mark: (id, sig, resolved) =>
      run(
        "resolve",
        { id, sig, ...(resolved ? {} : { undo: "1" }) },
        { resolve: id, sig, ...(resolved ? {} : { undo: "1" }) },
      ),
    look: () => run("review", {}, { review: "now" }),
  };
}
