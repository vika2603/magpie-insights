// What the assistant's web tools may send off this computer: a search query or an address the user asked about, never
// magpie's own data. A query or URL is refused when it holds an account's email, a gateway key or anything else shaped
// like a credential, or a passage of a session's conversation that a tool read in this service.

import { loadLookup } from "../lookup.ts";
import type { Magpie } from "../magpie.ts";
import { maskKeys } from "../util.ts";

/** Characters of session text kept to compare with; the oldest go first. */
const SESSION_CHARS_MAX = 4_000_000;
/**
 * Characters of a normalized window compared with session text. A query is looked at in windows this long, one after
 * another, so a passage of twice this length copied from a session is always found, and a shorter one may be.
 */
const WINDOW = 32;
/** Strings shorter than this, after normalizing, are not kept: names and ids rather than conversation. */
const SESSION_MIN = 40;

/** Session text the tools read, normalized, oldest first. */
const sessionTexts: string[] = [];
let sessionChars = 0;

/** Lowercase letters and digits of every script, each run of anything else one space. */
const normalize = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/** Keeps the conversation text in a tool's result (every string long enough), to refuse sending it out later. */
export function noteSessionText(value: unknown, depth = 0): void {
  if (typeof value === "string") {
    const n = normalize(value);
    if (n.length < SESSION_MIN || sessionTexts.includes(n)) return;
    sessionTexts.push(n);
    sessionChars += n.length;
    while (sessionChars > SESSION_CHARS_MAX && sessionTexts.length > 1)
      sessionChars -= sessionTexts.shift()?.length ?? 0;
    return;
  }
  if (!value || typeof value !== "object" || depth > 32) return;
  for (const x of Array.isArray(value) ? value : Object.values(value)) noteSessionText(x, depth + 1);
}

/** Forgets the session text kept; for tests. */
export function forgetSessionText(): void {
  sessionTexts.length = 0;
  sessionChars = 0;
}

function fromSession(text: string): boolean {
  const n = normalize(text);
  if (n.length < WINDOW || !sessionTexts.length) return false;
  const starts: number[] = [];
  for (let i = 0; i + WINDOW <= n.length; i += WINDOW) starts.push(i);
  if (starts.at(-1) !== n.length - WINDOW) starts.push(n.length - WINDOW);
  return starts.some((i) => {
    const w = n.slice(i, i + WINDOW);
    return sessionTexts.some((s) => s.includes(w));
  });
}

/** `text`, and its percent-decoded form when it is a URL that has escapes. */
function readings(text: string): string[] {
  if (!text.includes("%")) return [text];
  try {
    return [text, decodeURIComponent(text.replace(/\+/g, " "))];
  } catch {
    return [text];
  }
}

/**
 * Why `text`, a search query or an address the model wants to send off this computer, may not leave it; null when it
 * may. `what` names it in the answer ("query", "address").
 */
export async function privacyRefusal(text: string, what: string, magpie: Magpie): Promise<string | null> {
  const forms = readings(text);
  const lower = forms.map((f) => f.toLowerCase());
  const refuse = (holds: string) =>
    `Not sent: the ${what} holds ${holds}. Only what the user asked about may leave this computer, never magpie's own data: write it again in general words without that.`;
  if (forms.some((f) => maskKeys(f) !== f) || (magpie.key && lower.some((f) => f.includes(magpie.key.toLowerCase()))))
    return refuse("a key, token or other credential, or something shaped like one");
  const lookup = await loadLookup(magpie);
  const emails = new Set<string>();
  for (const info of [...lookup.byPin.values(), ...lookup.byUser.values()])
    if (info.email.includes("@")) emails.add(info.email.toLowerCase());
  if ([...emails].some((e) => lower.some((f) => f.includes(e)))) return refuse("the email of an account in magpie");
  if (forms.some(fromSession)) return refuse("a passage of a session's conversation");
  return null;
}
