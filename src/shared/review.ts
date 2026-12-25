// The AI's judgement of what goes wrong on magpie, made without being asked: whether it is a problem, what happened
// and what to do. The service makes them (src/server/review.ts); the page shows them and marks items resolved.
import { HOUR } from "./constants.ts";
import type { NeedItem } from "./hub.ts";

/** "act": the reader has to do something; "watch": it may become a problem; "ignore": normal, or over by itself. */
export const VERDICTS = ["act", "watch", "ignore"] as const;
export type Verdict = (typeof VERDICTS)[number];

export interface Judgement {
  verdict: Verdict;
  /** What happened, a sentence in the reader's language. */
  what: string;
  /** What to do about it; "" when there is nothing to do. */
  fix: string;
  at: string;
}

/** How the automatic review stands, on Overview. */
export interface ReviewState {
  on: boolean;
  /** When the AI last judged something; null before the first time. */
  at: string | null;
  /** Its requests and their tokens today. */
  calls: number;
  tokens: number;
  /** Why the last request failed; "" when it did not. */
  error: string;
  /** Today's requests are used up. */
  capped: boolean;
  /** Items the AI judged to need nothing, and those the reader marked resolved. */
  ignored: NeedItem[];
  resolved: NeedItem[];
}

type Signed = Pick<NeedItem, "kind" | "window" | "reset" | "at">;

/**
 * What tells one trouble of an item from the next one under the same id: the cycle of a quota or limit, to the hour as
 * its reset is read a little differently each time.
 */
export function signatureOf(x: Signed): string {
  const at = Date.parse(x.reset || x.at || "");
  return x.window || Number.isFinite(at) ? `${x.window || ""}|${Number.isFinite(at) ? Math.round(at / HOUR) : ""}` : "";
}

/** The id of the item that stands for a wording of failures, by the failures log's message id. */
export const errorsId = (msg: string): string => `errors|${msg}`;
