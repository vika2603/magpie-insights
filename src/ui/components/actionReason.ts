// Whether the model's reason for an action tells the user more than the card already does.

/** Words of Latin and other spaced scripts, and each Han character on its own, as Chinese has no spaces. */
const TOKENS = /\p{Script=Han}|(?:(?!\p{Script=Han})[\p{L}\p{N}])+/gu;

const tokens = (s: string): Set<string> => new Set(s.toLowerCase().match(TOKENS) || []);

/**
 * Whether `reason` says more than `shown`, the card's own text (its title, object, rows and effect): not when 70% or
 * more of its words appear there, which is a reason that restates the request.
 */
export function reasonAddsTo(reason: string | undefined, shown: string): boolean {
  const words = tokens(reason || "");
  if (!words.size) return false;
  const known = tokens(shown);
  let seen = 0;
  for (const w of words) if (known.has(w)) seen++;
  return seen / words.size < 0.7;
}
