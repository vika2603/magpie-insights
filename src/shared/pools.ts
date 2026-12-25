// The verdicts on a provider's accounts in words, for Accounts and what the assistant is told of it.
import { msg } from "./i18n.ts";
import type { PoolVerdict } from "./views.ts";

/** Marked with msg(); pass through t() where shown. */
export const POOL_SAYS: Record<PoolVerdict, string> = {
  fewer: msg("One account fewer would do"),
  tight: msg("Enough, with none to spare"),
  short: msg("Too few accounts"),
  enough: msg("Enough"),
  ample: msg("Enough, and most of it goes unused"),
  unknown: msg("No verdict yet"),
};
