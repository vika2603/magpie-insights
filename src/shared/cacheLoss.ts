// What was paid to send context again that a cache had held (format=cache-loss), by why it was not read from there.

/**
 * Why a session's context was not read from the cache its request before had left:
 * - lapsed5m, lapsed1h: the session paused for longer than its cache is kept;
 * - model: the session went on with another model, which has a cache of its own;
 * - moved: it went to another account, though the last one still served others;
 * - gone: it went to another account after the last one failed or stopped serving;
 * - unread: with the account and model as they were.
 */
export type LossCause = "lapsed5m" | "lapsed1h" | "model" | "moved" | "gone" | "unread";

export interface LossSession {
  id: string;
  name: string;
  agent: string;
  /** The gateway key it came with; "" without one. */
  key: string;
  /** Dollars. */
  lost: number;
  requests: number;
}

export interface CauseLoss {
  cause: LossCause;
  /** Dollars. */
  lost: number;
  requests: number;
  sessions: number;
  /** The sessions that lost the most. */
  top: LossSession[];
}

export interface CacheLoss {
  /** Dollars paid over what reading the same tokens from the cache costs. */
  lost: number;
  requests: number;
  /** The costliest cause first. */
  causes: CauseLoss[];
  /** What was lost on each of magpie's days with requests in the range, oldest first. */
  days: { day: string; lost: number }[];
  /**
   * For the agents whose cache is kept 5 minutes: what keeping it an hour would have saved in context sent again, and
   * the dollars more its writes would have cost. The largest saving first.
   */
  hour: { agent: string; saved: number; extra: number }[];
}
