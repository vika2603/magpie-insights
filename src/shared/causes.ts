// What a failure means for the reader: each failed, blocked or cancelled request, and each failed try magpie handed
// on to another account, is put under one cause, and each cause says whether the reader has to act. The service
// classifies rows (views/attention.ts); the page names and explains the causes.
import { type AccountNames, accountName } from "./accountNames.ts";
import { fmtClock, fmtCount } from "./format.ts";
import { currentLang, msg, t } from "./i18n.ts";

export const CAUSE_IDS = [
  "blocked",
  "signedOut",
  "noCredit",
  "toolOutdated",
  "failing",
  "keySetup",
  "clientSetup",
  "providerError",
  "connection",
  "limitHit",
  "modelMissing",
  "other",
  "refused",
  "badRequest",
  "yourLimits",
  "canceled",
] as const;
export type CauseId = (typeof CAUSE_IDS)[number];

/** Whether a cause asks the reader to fix something, to keep an eye on its rate, or nothing. */
export type Advice = "fix" | "watch" | "none";

export interface CauseText {
  advice: Advice;
  /** Marked with msg(); pass through t() where shown. */
  label: string;
  explain: string;
  /** The word an account's or key's row shows for an open item of this cause; "" for causes that open none. */
  short: string;
  /** What to do about an open item; "" for causes that open none. */
  action: string;
}

export const CAUSES: Record<CauseId, CauseText> = {
  blocked: {
    advice: "fix",
    label: msg("Account suspended"),
    explain: msg("The provider suspended this account; every request sent to it is refused."),
    short: msg("Suspended"),
    action: msg("Switch this account off or remove it; to appeal, use the address below."),
  },
  signedOut: {
    advice: "fix",
    label: msg("Signed out"),
    explain: msg("This account's sign-in expired or was revoked; it needs a new sign-in."),
    short: msg("Sign in again"),
    action: msg("Sign this account in again on magpie's Providers page."),
  },
  noCredit: {
    advice: "fix",
    label: msg("Out of credit"),
    explain: msg("The account has run out of credit; top it up to use it again."),
    short: msg("No credit"),
    action: msg("Top up with the provider, or switch the account off for now."),
  },
  toolOutdated: {
    advice: "fix",
    label: msg("Local tool out of date"),
    explain: msg("The command-line tool magpie runs on this computer is too old."),
    short: msg("Tool outdated"),
    action: msg("Update the tool on this computer as the error says."),
  },
  failing: {
    advice: "fix",
    label: msg("Account keeps failing"),
    explain: msg("This account's last {n} tries all failed, with no success in between."),
    short: msg("Failing"),
    action: msg("Check the account's service address and network, or switch it off for now."),
  },
  keySetup: {
    advice: "fix",
    label: msg("Blocked by key settings"),
    explain: msg("The caller asked for a model or account this gateway key doesn't allow."),
    short: msg("Key settings"),
    action: msg("Allow the model on this key on magpie's Gateway page, or have the caller use another model."),
  },
  clientSetup: {
    advice: "fix",
    label: msg("Unknown model or address"),
    explain: msg(
      "The caller asked for a model or address magpie doesn't have, usually a mistake in the caller's settings.",
    ),
    short: msg("Unknown model"),
    action: msg("Correct the model name or address in the caller's settings."),
  },
  providerError: {
    advice: "watch",
    label: msg("Provider error or overload"),
    explain: msg(
      "The provider had errors or was too busy. This usually clears by itself; act only if the rate keeps rising.",
    ),
    short: "",
    action: "",
  },
  connection: {
    advice: "watch",
    label: msg("Connection dropped"),
    explain: msg(
      "The connection to the provider dropped or couldn't be made. Now and then is normal; check the network or proxy if it clusters.",
    ),
    short: "",
    action: "",
  },
  limitHit: {
    advice: "watch",
    label: msg("Usage limit reached"),
    explain: msg("The account hit its usage or rate limit; it recovers at the reset time."),
    short: "",
    action: "",
  },
  modelMissing: {
    advice: "watch",
    label: msg("Model not on this account"),
    explain: msg("The request went to an account that doesn't offer this model."),
    short: "",
    action: "",
  },
  other: {
    advice: "watch",
    label: msg("Other errors"),
    explain: msg("Errors that fit no other group; open to read them."),
    short: "",
    action: "",
  },
  refused: {
    advice: "none",
    label: msg("Request refused for its content"),
    explain: msg(
      "The provider's safety filter refused the request for what it asked or what the reply would have said; the gateway and accounts are fine.",
    ),
    short: "",
    action: "",
  },
  badRequest: {
    advice: "none",
    label: msg("Request too large or malformed"),
    explain: msg(
      "The provider or the client could not take the request as sent: too long for the model's context, too large, an image it could not read, or parameters it does not accept. Nothing in it was refused for its content, and the gateway and accounts are fine.",
    ),
    short: "",
    action: "",
  },
  yourLimits: {
    advice: "none",
    label: msg("Stopped by your limits"),
    explain: msg("The accounts reached the limits you set, so magpie refused the request as configured."),
    short: "",
    action: "",
  },
  canceled: {
    advice: "none",
    label: msg("Cancelled by the caller"),
    explain: msg("The caller disconnected before the reply finished, usually a stop button or a client timeout."),
    short: "",
    action: "",
  },
};

export const isCause = (v: string): v is CauseId => (CAUSE_IDS as readonly string[]).includes(v);

/** Causes that open a needs-you item on an account, and the order open items are listed in. */
export const ACCOUNT_CAUSES: readonly CauseId[] = ["blocked", "signedOut", "noCredit", "toolOutdated"];
export const KEY_CAUSES: readonly CauseId[] = ["keySetup", "clientSetup"];
export const ATTENTION_ORDER: readonly CauseId[] = [
  "blocked",
  "signedOut",
  "noCredit",
  "failing",
  "toolOutdated",
  "keySetup",
  "clientSetup",
];

// magpie's gateway words an unknown path in the reader's language; the escaped Chinese below reads "no such path".

/** Patterns of a local rejection's message, tried in order. */
export const REJECTED_PATTERNS: readonly [CauseId, RegExp][] = [
  ["yourLimits", /every account held|budget|concurren/i],
  ["keySetup", /not allowed for the gateway key|outside the key's accounts|outside the group's accounts/i],
  [
    "clientSetup",
    /unknown model|provider switched off|knows no model|\u6ca1\u6709\u8fd9\u4e2a\u8def\u5f84|no such (path|route)/i,
  ],
];

/**
 * Patterns of an upstream failure's message, tried in order. Providers word their errors themselves, magpie relays
 * a remote magpie's with its name in front, and some arrive in Chinese, so only the telling words are matched.
 */
export const FAILED_PATTERNS: readonly [CauseId, RegExp][] = [
  [
    "blocked",
    /on hold|has disabled this account|account (has been )?(suspended|banned|disabled)|claude\.ai\/restricted/i,
  ],
  [
    "signedOut",
    /could not authenticate|failed to authenticate|token revoked|log ?in again|run \/login|not logged in|login expired|time limit and cannot be renewed|credential validation failed|invalid (x-)?api.?key|authentication_error/i,
  ],
  ["noCredit", /credit balance is too low|insufficient (balance|credit|funds)|payment required/i],
  ["toolOutdated", /is older than .*update/i],
  ["keySetup", /gateway key .* may not use/i],
  ["clientSetup", /knows no model|\u6ca1\u6709\u8fd9\u4e2a\u8def\u5f84|no such (path|route)/i],
  // magpie writes a provider's safety refusal as "<model> refused this request (safety filter: <reason>) via
  // <provider>"; a vendor's own words for it are matched where they arrive unwrapped.
  ["refused", /refused this request|safety filter:|content_filter|content_policy_violation|considered high risk/i],
  [
    "badRequest",
    /prompt is too long|prompt too long|input is too long|context.?(length|window)|maximum context|could not parse image|invalid request parameters|defer_loading|larger than it takes|takes in one request/i,
  ],
  ["modelMissing", /unavailable to this .*account|issue with the selected model|entity was not found|is not served/i],
  ["limitHit", /rate.?limit|usage limit|hit your .*limit|quota reached|exhausted your capacity/i],
  ["providerError", /overloaded|unavailable|no capacity|active response|unfinished response|server error/i],
  [
    "connection",
    /econnreset|\beof\b|connection (refused|lost|dropped|reset|closed|force closed)|no such host|cut short|empty reply|ended without|socket/i,
  ],
];

/** The first cause whose pattern matches `text`, or "". */
export function causeOfText(patterns: readonly [CauseId, RegExp][], text: string): CauseId | "" {
  for (const [id, re] of patterns) if (re.test(text)) return id;
  return "";
}

/** A local rejection's cause when its message tells none. */
export function rejectedByStatus(status: number): CauseId {
  if (status === 404) return "clientSetup";
  if (status === 429) return "yourLimits";
  return "keySetup";
}

/** An upstream failure's cause when its message tells none. */
export function failedByStatus(status: number): CauseId {
  if (status === 401) return "signedOut";
  if (status === 402) return "noCredit";
  if (status === 429) return "limitHit";
  if (status >= 500) return "providerError";
  return "other";
}

/**
 * Who an item is about: an account with its provider, by its alias where it has one, or a gateway key with the model it
 * was asked for.
 */
export function attentionWho(
  a: { scope: { kind: "account" | "key"; id: string; name: string; provider: string }; model: string },
  names: AccountNames | null | undefined,
): string {
  if (a.scope.kind === "key")
    return [t("Gateway key {name}", { name: a.scope.name }), a.model].filter(Boolean).join(" · ");
  return [a.scope.provider, accountName(names, a.scope.id, a.scope.name, true)].filter(Boolean).join(" · ");
}

/** A cause row's note naming the open failing accounts whose failed tries it holds; "" without any. */
export function failingText(
  items: readonly Parameters<typeof attentionWho>[0][],
  names: AccountNames | null | undefined,
): string {
  if (!items.length) return "";
  const who = items.map((a) => attentionWho(a, names)).join(currentLang() === "en" ? ", " : "、");
  return t("Account keeps failing: {who}", { who });
}

/**
 * Tries handed on to another account, named as tries: one request may hand several on, and "Succeeded on retry"
 * counts the requests.
 */
export const triesText = (n: number): string =>
  n === 1 ? t("1 try finished on another account") : t("{n} tries finished on another account", { n: fmtCount(n) });

/** What an item did: the requests that failed and the tries another account finished, or the requests a key blocked. */
export function impactText(a: { scope: { kind: "account" | "key" }; failed: number; rescued: number }): string {
  if (a.scope.kind === "key") {
    const n = a.failed + a.rescued;
    return n === 1 ? t("1 request blocked") : t("{n} requests blocked", { n: fmtCount(n) });
  }
  if (a.failed && a.rescued) {
    const tries = triesText(a.rescued);
    return a.failed === 1
      ? t("1 request failed, {tries}", { tries })
      : t("{failed} requests failed, {tries}", { failed: fmtCount(a.failed), tries });
  }
  if (a.rescued) return triesText(a.rescued);
  return a.failed === 1 ? t("1 request failed") : t("{n} requests failed", { n: fmtCount(a.failed) });
}

/** How many requests the range had. */
export const requestsText = (n: number): string => (n === 1 ? t("1 request") : t("{n} requests", { n: fmtCount(n) }));

/** A key of the local day a time falls on. */
const localDay = (ms: number): string => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
};

/**
 * The Overall line's word on the open items when the range shows no failure: how many there are, and the day of
 * their last failure unless that is today or differs between them, as in "1 open issue from yesterday".
 */
export function openIssuesText(open: readonly { last: string }[], now = Date.now()): string {
  const n = open.length;
  if (!n) return "";
  const days = new Set(open.map((a) => localDay(Date.parse(a.last))));
  const [day] = days;
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (days.size > 1 || day === localDay(now)) return n === 1 ? t("1 open issue") : t("{n} open issues", { n });
  if (day === localDay(yesterday.getTime()))
    return n === 1 ? t("1 open issue from yesterday") : t("{n} open issues from yesterday", { n });
  const date = fmtClock(open[0].last).slice(0, 5);
  return n === 1 ? t("1 open issue from {date}", { date }) : t("{n} open issues from {date}", { n, date });
}

/**
 * When an item happened: since its first failure while it goes on, else from its first failure to its last. A time
 * of today is written without its date unless `dateToday`, and a last failure on the first's day without a second
 * date: "From 12-04 20:53 to 21:16", "From 12-04 20:53 to 12-05 01:10", "From 00:53 to 01:10".
 */
export function itemWhenText(
  a: { ongoing: boolean; first: string; last: string },
  { now = Date.now(), dateToday = false }: { now?: number; dateToday?: boolean } = {},
): string {
  const firstFull = fmtClock(a.first);
  const lastFull = fmtClock(a.last);
  const today = fmtClock(new Date(now).toISOString()).slice(0, 6);
  const first = !dateToday && firstFull.startsWith(today) ? firstFull.slice(6) : firstFull;
  if (a.ongoing) return t("Since {time}", { time: first });
  if (lastFull === firstFull) return t("At {time}", { time: first });
  const last = lastFull.slice(0, 6) === firstFull.slice(0, 6) ? lastFull.slice(6) : lastFull;
  return t("From {first} to {last}", { first, last });
}

/**
 * How a resolved item closed. A quiet one names its last failure, `last` as the caller writes times: a later failure
 * of the same key or account that did not need the reader may have come since.
 */
export function closedText(a: { closed: string; scope: { kind: "account" | "key" } }, last: string): string {
  if (a.closed === "off") return t("Switched off");
  if (a.closed === "removed") return t("Removed");
  if (a.closed === "recovered") return t("Working again");
  return a.scope.kind === "key"
    ? t("No block for 24 h after {time}", { time: last })
    : t("No failure for 24 h after {time}", { time: last });
}

/** Tries another account finished, in the short form a list of counts takes beside "{n} blocked". */
export const doneElsewhereText = (n: number): string => t("{n} done on another account", { n: fmtCount(n) });

/**
 * A cause's counts in the range, those that are not zero: failed, blocked and cancelled requests, then the tries
 * another account finished.
 */
export function countsText(g: { failed: number; blocked: number; canceled: number; rescued: number }): string {
  return [
    g.failed ? t("{n} failed", { n: fmtCount(g.failed) }) : "",
    g.blocked ? t("{n} blocked", { n: fmtCount(g.blocked) }) : "",
    g.canceled ? t("{n} cancelled", { n: fmtCount(g.canceled) }) : "",
    g.rescued ? doneElsewhereText(g.rescued) : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

/** What the status chip of a cause says: act, watch, nothing now, or nothing at all. */
export function adviceText(advice: Advice, openItems: number): string {
  if (openItems > 0) return t("Fix");
  if (advice === "watch") return t("Watch");
  if (advice === "fix") return t("Not happening now");
  return t("No action");
}

/** Hosts whose address in a provider's message is where the account's owner appeals or reads why. */
const APPEAL_HOSTS = new Set(["claude.ai", "console.anthropic.com", "platform.openai.com", "support.google.com"]);

/** The first appeal address in a message, without its query; "" without one. */
export function appealOf(message: string): string {
  for (const m of message.matchAll(/https:\/\/[^\s"'<>)\]]+/g)) {
    try {
      const u = new URL(m[0].replace(/[.,;:]+$/, ""));
      if (APPEAL_HOSTS.has(u.hostname)) return `${u.origin}${u.pathname}`;
    } catch {
      /* not an address */
    }
  }
  return "";
}

/**
 * Words of a message to find its requests with the Requests search: its start, up to the first sentence end, digit
 * or address, at most 60 characters. Numbers and addresses differ between requests of the same cause.
 */
export function searchPhrase(message: string): string {
  let s = message.split(/https?:\/\//)[0];
  const digit = s.search(/\d/);
  if (digit >= 0) s = s.slice(0, digit);
  const end = s.search(/[.!?](\s|$)/);
  if (end >= 0) s = s.slice(0, end + 1);
  return s.trim().slice(0, 60).trim();
}
