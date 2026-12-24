// Small helpers shared by the service modules. No imports from other service modules, so every
// module can depend on this one without creating a cycle.

// magpie's day clock lives in shared/days.ts, which the page uses too.
import type { DayClock } from "../shared/days.ts";
import { localStamp } from "../shared/days.ts";

export type { ClockEra, DayClock } from "../shared/days.ts";
export {
  addDays,
  dayStart,
  daysBefore,
  dayTime,
  hourKey,
  hourStart,
  LOCAL_CLOCK,
  localDate,
  localStamp,
  minutesOf,
  offsetAt,
  pad2,
  pageClock,
  rowHourKey,
  sameClock,
  wallDate,
  wallHour,
  wallTime,
  weekdayOf,
} from "../shared/days.ts";

/**
 * A time as the AI assistant is given it: "YYYY-MM-DD HH:MM:SS ±HH:MM", the wall clock of `c`, which
 * the views use. A model reads this more reliably than an ISO time or one in UTC.
 */
export function modelStamp(ms: number, c: DayClock): string {
  const s = localStamp(ms, c);
  return `${s.slice(0, 10)} ${s.slice(11, 19)} ${s.slice(19)}`;
}

/* ------------------------------ Masking ------------------------------ */

const HIDDEN = "***";

/**
 * Text without any of these is returned as it is: most error messages and most prose, which then cost one scan.
 * Every rule below needs one of them.
 */
const MASK_HINT =
  /sk-|mstats-|key|gh[pousr]_|github_pat_|glpat-|npm_|A[KS]IA|AIza|xox[abposr]-|hooks\.slack|k_(?:live|test)_|eyJ|bearer|authoriz|pass|pwd|secret|token|credential|auth|sig|:\/\/[^\s/@]*@/i;

/** Tokens that a service issues in a shape of its own, in one pass. */
const TOKEN_SHAPES = new RegExp(
  [
    String.raw`\b(gh[pousr]_)[A-Za-z0-9]{20,}`,
    String.raw`\b(github_pat_)[A-Za-z0-9_]{20,}`,
    String.raw`\b(glpat-)[A-Za-z0-9_-]{16,}`,
    String.raw`\b(npm_)[A-Za-z0-9]{30,}`,
    String.raw`\b(AKIA|ASIA)[A-Z0-9]{16}\b`,
    String.raw`\b(AIza)[0-9A-Za-z_-]{30,}`,
    String.raw`\b(xox[abposr]-)[A-Za-z0-9-]{8,}`,
    String.raw`\b(hooks\.slack\.com/services/)[A-Za-z0-9/_-]+`,
    String.raw`\b([rsp]k_(?:live|test)_)[A-Za-z0-9]{8,}`,
    String.raw`\b(eyJ)[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]*`,
  ].join("|"),
  "g",
);

/** magpie's and OpenAI-style keys; `key-` only where what follows is long or has digits, not `key-value-store`. */
const PREFIX_KEY = /\b(sk|mstats|key)-([A-Za-z0-9_\-…]{6,})/g;

/** The header of a PEM or OpenSSH private key, and its END line. */
const KEY_BEGIN = /-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?)-----/g;
const KEY_END = /-----END ((?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?)-----/g;
/** Characters between a key's header and its END line at most. */
const MAX_KEY_CHARS = 20_000;
/** Lines of an encrypted PEM key's header. */
const PEM_HEADERS = /(?:Proc-Type|DEK-Info): [^\r\n\\]{1,200}/g;
/**
 * A key's body after its header, when the text ends before its END line: lines of base64 as long as a key's lines
 * (16 characters or more), each after a line break, written or escaped, or a space.
 */
const KEY_LINES =
  /(?:(?:\s|\\[rnt])+(?:[A-Za-z0-9+/=]{16,}(?![A-Za-z0-9+/=])|(?:Proc-Type|DEK-Info): [^\r\n\\]{1,200}))+/y;

/** Whether `text` holds only a key's body: base64 lines of a key's length, the last of any length, and its headers. */
function keyBody(text: string): boolean {
  const lines = text
    .replace(PEM_HEADERS, " ")
    .split(/\s+|\\[rnt]/)
    .filter(Boolean);
  return (
    lines.length > 0 && lines.every((x, k) => /^[A-Za-z0-9+/=]+$/.test(x) && (x.length >= 16 || k === lines.length - 1))
  );
}

/**
 * Masks the body of each private key: up to its END line when what lies before it is a key's body, else the lines
 * after its header that look like one. A header in prose, with no body after it, is left as it is. Linear in the
 * text's length however many headers it has: the END lines are found in one pass, and a body is checked only up to
 * the next header, which no key's body holds.
 */
function maskPrivateKeys(s: string): string {
  const ends = new Map<string, { at: number[]; next: number }>();
  for (const m of s.matchAll(KEY_END)) {
    const e = ends.get(m[1]);
    if (e) e.at.push(m.index);
    else ends.set(m[1], { at: [m.index], next: 0 });
  }
  const heads = [...s.matchAll(KEY_BEGIN)];
  let out = "";
  let last = 0;
  heads.forEach((m, k) => {
    if (m.index < last) return;
    const label = m[1];
    const from = m.index + m[0].length;
    const endLine = `-----END ${label}-----`;
    const e = ends.get(label);
    while (e && e.next < e.at.length && e.at[e.next] < from) e.next++;
    const end = e && e.next < e.at.length ? e.at[e.next] : -1;
    const nextHead = k + 1 < heads.length ? heads[k + 1].index : s.length;
    let stop = -1;
    let whole = false;
    if (end !== -1 && end - from <= MAX_KEY_CHARS && end <= nextHead && keyBody(s.slice(from, end))) {
      stop = end + endLine.length;
      whole = true;
    } else {
      KEY_LINES.lastIndex = from;
      if (KEY_LINES.exec(s)) stop = KEY_LINES.lastIndex;
    }
    if (stop === -1) return;
    out += `${s.slice(last, m.index)}-----BEGIN ${label}----- ${HIDDEN}${whole ? ` ${endLine}` : ""}`;
    last = stop;
  });
  return last ? out + s.slice(last) : s;
}

/** A user and password in a URL: `scheme://user:password@host`; the user is kept. */
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]{1,20}:\/\/)([^\s/:@"'\\<>]*):([^\s/@"'\\<>]+)@/gi;

/** An Authorization header, its scheme kept, and a long Bearer token anywhere. */
const AUTH_HEADER =
  /\b((?:proxy-)?authorization)(["']?\s*[:=]\s*["']?)(?:(bearer|basic|token|digest|negotiate|apikey)\s+)?([^\s"'\\,;]{4,})/gi;
const BEARER = /\b(bearer\s+)([A-Za-z0-9._~+/=-]{16,})/gi;

/** A name followed by `=` or `:` (quoted as in JSON or not); secretName() decides, and the value is read after it. */
const ASSIGNMENT = /(?<![\w.-])(["']?)([A-Za-z][\w.-]{0,60})\1(\s*)([:=])(\s*)/g;

const SECRET_WORDS = new Set([
  "password",
  "passwd",
  "passphrase",
  "pwd",
  "secret",
  "token",
  "apikey",
  "credential",
  "credentials",
  "auth",
  "signature",
  "sig",
]);
const SECRET_PAIRS = new Set([
  "api key",
  "access key",
  "private key",
  "secret key",
  "auth key",
  "session key",
  "master key",
  "signing key",
  "encryption key",
]);
const PASSWORD_WORDS = new Set(["password", "passwd", "passphrase", "pwd"]);
/** Values that name a type or stand in for a value, as code and examples write them. */
const NOT_VALUES = new Set([
  "string",
  "number",
  "boolean",
  "bool",
  "str",
  "int",
  "bytes",
  "buffer",
  "any",
  "unknown",
  "never",
  "object",
  "optional",
  "null",
  "none",
  "nil",
  "undefined",
  "void",
  "true",
  "false",
  "redacted",
]);
const PLACEHOLDER = /^(?:\*+$|x{3,}$|\.{3}$|…$|[$<{%[])/i;
const PROPERTY_PATH = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/;
/** Characters a value without quotes ends before. */
const VALUE_END = /[\s"'&;,()<>{}[\]\\]/g;
/** Characters of a credential at most, quoted or not. */
const MAX_VALUE_CHARS = 400;
/** Characters at most of a password in quotes that holds spaces, a passphrase. */
const MAX_PHRASE_CHARS = 100;
/**
 * Words that start an expression in code where a value would stand: `password = await readPassword()`,
 * `token = new Token()`. Lower case.
 */
const CODE_WORDS = new Set([
  "await",
  "new",
  "function",
  "async",
  "typeof",
  "this",
  "self",
  "yield",
  "lambda",
  "require",
  "import",
  "not",
  "fn",
  "func",
]);

/** The words of a name in snake, kebab or camel case, lower case. */
const nameWords = (name: string): string[] =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[\s_.-]+/)
    .filter(Boolean);

/** Whether a name says that its value is secret: `DB_PASSWORD`, `apiKey`, `x-api-key`, not `max_tokens`. */
function secretName(name: string): boolean {
  const words = nameWords(name);
  return SECRET_WORDS.has(words[words.length - 1] || "") || SECRET_PAIRS.has(words.slice(-2).join(" "));
}

/**
 * Whether an Authorization header's value is a credential rather than prose ("Authorization: required"): Basic takes
 * base64, any other scheme a long or digit-bearing token, and no scheme an issued-looking one.
 */
function credentialValue(scheme: string | undefined, value: string): boolean {
  if (PLACEHOLDER.test(value)) return false;
  if (!scheme) return value.length >= 16 && /\d/.test(value);
  if (scheme.toLowerCase() === "basic")
    return value.length >= 8 && (/[\d+/=]/.test(value) || (/[a-z]/.test(value) && /[A-Z]/.test(value)));
  return value.length >= 16 || /\d/.test(value);
}

const DIGIT = /\d/g;
/** Whether `value` is one of `words` (lower case), as short as they are. */
const isWord = (words: Set<string>, value: string): boolean => value.length <= 12 && words.has(value.toLowerCase());
const passwordName = (name: string): boolean => PASSWORD_WORDS.has(nameWords(name).pop() || "");

/**
 * Whether `value`, in quotes after the secret name `name`, is a credential: one token, or for a password a phrase of
 * words on one line. A quote that prose or a tool's output leaves open, as in "I'll", must not take the text up to the
 * next one, so a value with a line break or an escape is none, and nor is one with a space unless it is a password's.
 */
function quotedSecret(name: string, value: string): boolean {
  if (!value || value.length > MAX_VALUE_CHARS || PLACEHOLDER.test(value) || isWord(NOT_VALUES, value)) return false;
  if (/[\r\n\\]/.test(value)) return false;
  if (!/\s/.test(value)) return true;
  return passwordName(name) && value.length <= MAX_PHRASE_CHARS;
}

/** Masks the values of secret names: `.env` lines, query strings, headers, JSON and assignments in code. */
function maskAssignments(s: string): string {
  let out = "";
  let last = 0;
  // Where the next character that ends a value without quotes is, and the next digit, from the last value read on:
  // values overlap where a name sits in another's value (`token:token:…`), and each character is looked at once.
  let valueEnd = -1;
  let digitAt = -1;
  const digitIn = (from: number, to: number): boolean => {
    if (digitAt < from) {
      DIGIT.lastIndex = from;
      digitAt = DIGIT.exec(s)?.index ?? s.length;
    }
    return digitAt < to;
  };
  ASSIGNMENT.lastIndex = 0;
  for (let m = ASSIGNMENT.exec(s); m; m = ASSIGNMENT.exec(s)) {
    const [whole, , name, before, sep, after] = m;
    if (!secretName(name)) continue;
    let start = m.index + whole.length;
    let end: number;
    const quote = s[start];
    const quoted = quote === '"' || quote === "'";
    if (quoted) {
      // Up to the closing quote on the same line (quotedSecret). The stretches read do not overlap: one holds no quote,
      // where the next value in quotes would start.
      start++;
      end = start;
      while (end < s.length && end - start <= MAX_VALUE_CHARS && s[end] !== quote && s[end] !== "\n") end++;
      if (s[end] !== quote || !quotedSecret(name, s.slice(start, end))) continue;
    } else {
      if (valueEnd < start) {
        VALUE_END.lastIndex = start;
        valueEnd = VALUE_END.exec(s)?.index ?? s.length;
      }
      end = Math.min(valueEnd, start + MAX_VALUE_CHARS);
    }
    const value = s.slice(start, end);
    if (!value || PLACEHOLDER.test(value) || isWord(NOT_VALUES, value)) continue;
    let hide: boolean;
    if (quoted || /[?&#]/.test(s[m.index - 1] || "")) hide = true;
    // Code passes a variable or a property, calls something or starts an expression: `token=token`,
    // `password = getPassword()`, `password = await readPassword()`.
    else if (
      PROPERTY_PATH.test(value) ||
      s[end] === "(" ||
      isWord(CODE_WORDS, value) ||
      (/^[A-Za-z_]\w*$/.test(value) && secretName(value))
    )
      hide = false;
    else if (/^x-/i.test(name) || (sep === "=" && !before && !after)) hide = true;
    // Else a password, or a value generated as a key is: long, with letters and digits.
    else hide = passwordName(name) || (value.length >= 12 && digitIn(start, end) && /[A-Za-z]/.test(value));
    if (!hide) continue;
    out += s.slice(last, start) + HIDDEN;
    last = end;
    ASSIGNMENT.lastIndex = end;
  }
  return last ? out + s.slice(last) : s;
}

/**
 * Masks what looks like a credential: magpie's and upstream API keys, tokens of GitHub, GitLab, npm, AWS, Google,
 * Slack and Stripe, JWTs, Authorization headers, private keys, passwords in URLs, and the values of secret names in
 * `.env` lines, query strings, headers, JSON and code. Text without any hint of one is returned unchanged at once.
 * JSON is masked field by field (maskDeep), never as its serialized text, where a masked value could take quotes and
 * escapes with it.
 */
export function maskKeys(s: unknown): string {
  let text = String(s || "");
  if (!MASK_HINT.test(text)) return text;
  if (text.includes("PRIVATE KEY")) text = maskPrivateKeys(text);
  if (text.includes("://")) text = text.replace(URL_CREDENTIALS, `$1$2:${HIDDEN}@`);
  text = text
    .replace(AUTH_HEADER, (m, name: string, sep: string, scheme: string | undefined, value: string) =>
      credentialValue(scheme, value) ? `${name}${sep}${scheme ? `${scheme} ` : ""}${HIDDEN}` : m,
    )
    .replace(BEARER, (m, lead: string, token: string) =>
      /\d/.test(token) || token.length >= 32 ? `${lead}${HIDDEN}` : m,
    )
    .replace(TOKEN_SHAPES, (_m, ...groups: unknown[]) => {
      const prefix = groups.slice(0, 10).find((g) => typeof g === "string") as string | undefined;
      return `${prefix ?? ""}${HIDDEN}`;
    })
    .replace(PREFIX_KEY, (m, prefix: string, token: string) =>
      prefix !== "key" || token.length >= 20 || /\d/.test(token) ? `${prefix}-${HIDDEN}` : m,
    );
  return maskAssignments(text);
}

/**
 * `v` with each string in it masked (maskKeys), its keys and other values as they are; undefined left out, as JSON
 * does. A field named as a secret is masked as `"name": value` would be in text: a string as a value in quotes, a
 * number when the name is a password's.
 */
export function maskDeep<T>(v: T, depth = 0): T {
  if (typeof v === "string") return maskKeys(v) as T;
  if (!v || typeof v !== "object" || depth > 64) return v;
  if (Array.isArray(v)) return v.map((x) => maskDeep(x, depth + 1)) as T;
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) {
    if (x === undefined) continue;
    const secret =
      secretName(k) && (typeof x === "string" ? quotedSecret(k, x) : typeof x === "number" && passwordName(k));
    out[k] = secret ? HIDDEN : maskDeep(x, depth + 1);
  }
  return out as T;
}

/** Whether a value read from outside is an object with fields, not a list or null. */
export const isRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);

/** Rounds to `digits` decimals; null for null, undefined and non-finite input. */
export function round(v: unknown, digits = 2): number | null {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return null;
  return Number(Number(v).toFixed(digits));
}

/**
 * A 0..1 ratio as a percentage with two decimals, as the failures view shows a failure rate, and below
 * 0.1% with two significant digits, so a small rate keeps its size; null stays null.
 */
export function pctNum(v: number | null | undefined): number | null {
  if (v === null || v === undefined || !Number.isFinite(v)) return null;
  const pct = v * 100;
  return Math.abs(pct) >= 0.1 || pct === 0 ? round(pct, 2) : Number(pct.toPrecision(2));
}

/** Message of a caught value, which is not necessarily an Error. */
export function safeErrorMessage(e: unknown, fallback = ""): string {
  if (e instanceof Error) return e.message || fallback;
  if (e && typeof e === "object" && "message" in e && typeof e.message === "string") return e.message || fallback;
  return e === undefined || e === null ? fallback : String(e) || fallback;
}

/** Whether the service writes debug lines: MAGPIE_INSIGHTS_DEBUG is set to anything but empty, 0, false or off. */
function debugging(): boolean {
  const v = (process.env.MAGPIE_INSIGHTS_DEBUG || "").trim().toLowerCase();
  return v !== "" && v !== "0" && v !== "false" && v !== "off";
}

/**
 * Writes a debug line to the service's stderr, which magpie's log keeps, while debugging is on: what happened and, with
 * `e`, the error's message, its keys masked. Callers name what they did, never conversation text.
 */
export function debugLog(what: string, e?: unknown): void {
  if (!debugging()) return;
  const why = e === undefined ? "" : `: ${maskKeys(safeErrorMessage(e, "unknown error"))}`;
  console.error(`[magpie-insights] debug: ${what}${why}`);
}

/**
 * A rejection handler for a read the service can do without: it writes a debug line saying `what` failed and why, and
 * gives `fallback` as the read's answer.
 */
export function debugFallback<T = undefined>(what: string, fallback?: T): (e: unknown) => T {
  return (e) => {
    debugLog(`${what} failed`, e);
    return fallback as T;
  };
}

/** `code` of a Node system error such as ENOENT; empty when absent. */
export function errorCode(e: unknown): string {
  return e && typeof e === "object" && "code" in e && typeof e.code === "string" ? e.code : "";
}

/** Cooldowns from magpie's trace (`lifted`: account → ISO time) that have not expired yet. */
export function activeCooldowns(
  lifted: Record<string, string> | null | undefined,
  now = Date.now(),
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, until] of Object.entries(lifted || {})) {
    const ms = Date.parse(until || "");
    if (Number.isFinite(ms) && ms > now) out[k] = until;
  }
  return out;
}
