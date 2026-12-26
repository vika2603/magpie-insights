// What the assistant may do with a command of the local magpie CLI: run_magpie runs at once those that only read, and
// change_magpie plans any other as a card, which nothing but the user's confirmation runs. The lists were read from the
// source of magpie 0.1.5959; a command a later version adds is on none of them, so it is planned as a card too.
import type { ActionAsk } from "../../shared/types.ts";
import { readableSetting } from "./cli.ts";

/*
 * One form a line, as it is typed after `magpie`:
 *   list|add    either word; one that ends in `=` or `.` stands for every word that starts with it
 *   <id>        a value, checked when VALUES has its name
 *   [<id>]      may be left out; only at the end
 *   a=|b=…      one or more of these; only at the end
 *   …           whatever follows, options too, one word at least
 */

const READS = `
version|help|licenses|healthcheck|autostart|ls|agents|profiles|data|status|lan|mtls|providers|groups
claude launcher
claude-desktop launcher [claude-dir]
claude-code [runs]
log -n <lines>
update check|auto|channel
accounts discovery
accounts alias claude|codex <account>
accounts switch-only claude|codex|agy-cli
accounts auto-switch agy-cli
accounts access-only codex <account>
tools [<name>]
models [<agent>]
visible [<agent>]
provider fallback|budget|pool|queue|rpm|sessions|first-token|at-once|quota-rest|rest-cap|refresh-every|auto-include <id>
provider account-models|account-cap|account-concurrency|account-weight|key-rate|key-balance|spend-cap <id> [<account>]
provider endpoint-rate <id> [<api>]
model names|prices|wires|aliases|disabled|specs|ids|suffix|context-cap
model apis [<provider>]
model name|efforts|price|context|output|wire|id|api|tier|alias|spec <model>
model compact [claude|codex|grok]
model compact-pct claude|codex|grok|qwen
model window <agent>
group show|rule <id>
group template
group auto [skip|one]
search count
settings get <setting>
gateway-key list|oidc|groups
gateway-key limit|models|aliases|mcp|accounts|quotas|kinds|concurrency|sessions|tier|routing|redact|access|admin|memory|issuer <id>
quota history [<provider>]
quota auto-reset [lead|days|wait]
quota credits|alert
plugin autoupdate <name>
plugin builtin|registry
`;

/** Commands whose output may hold a key, a password or an address with one: it goes to the user alone. */
const SECRETS = `
gateway-key add|rotate|issue …
provider keys <id>
settings
settings list
settings get|list …
plugin dump
plugin options <name>
library mcp show <server>
agent config …
<agent> env
daemon web
mtls issue …
accounts export …
webdav|s3|github|azure
`;

/** Commands that read a key or a passphrase from stdin, which the user types on the card. */
const KEY_ON_STDIN = `
provider add <preset> -
provider key <id> -
provider keys <id> add -
gateway-key add|rotate <name> --key -
`;
const PASSPHRASE_ON_STDIN = `
backup
backup …
restore …
`;
/** One that takes the key as a word alone. */
const KEY_AS_WORD = `
search add <api> -
`;

/** Where a command takes a key, for the model to write `-` in its place. */
export const KEY_PLACES =
  "provider add <preset> -, provider key <id> -, provider keys <id> add -, key=- in provider add|set, gateway-key add|rotate <name> --key -, search add <api> -";

/** The changes another tool plans, with the values before and after in plain words on its card. */
const PLANNED_BY: Record<string, string> = {
  set_key_limit: "gateway-key limit <id> …",
  set_key_models: "gateway-key models <id> …",
  set_key_accounts: "gateway-key accounts <id> …",
  set_key_concurrency: "gateway-key concurrency|sessions <id> …",
  manage_gateway_key: "gateway-key access|quotas|memory <id> …\ngateway-key issue …\ngateway-key add <name>",
  manage_account_group: "gateway-key groups …",
  manage_routing_group: "group add|pick|copy|restore|rm …",
  set_provider_fallback: "provider fallback <id> …",
  manage_provider:
    "provider on|off|refresh|test <id>\nprovider models|spend-cap|account-cap|pool|rpm|sessions|first-token|rest-cap|quota-rest|account-weight|account-concurrency <id> …\naccounts switch-only <agent> on|off",
  manage_model: "model price|context|output|spec|efforts|name|alias|disable|enable …",
  manage_account: "accounts alias|switch|checkin|refresh …\naccounts checkin|refresh",
  manage_quota: "quota reset\nquota reset|auto-reset|credits|alert …",
  manage_magpie: "update\nupdate auto|channel …\nplugin update\nplugin on|off <name>",
  set_magpie_setting: "sync",
};

/** Checks on the values some placeholders stand for. */
const VALUES: Readonly<Record<string, (v: string) => boolean>> = {
  setting: readableSetting,
  lines: (v) => /^\d{1,4}$/.test(v),
};

interface Token {
  takes: (v: string) => boolean;
  optional: boolean;
  /** It takes every word left, one at least. */
  many: boolean;
}

/** A value on the command line; one that starts with "-" could be read as an option. */
const isValue = (v: string): boolean => v !== "" && !v.startsWith("-");

function tokenOf(raw: string): Token {
  if (raw === "…") return { takes: () => true, optional: false, many: true };
  const many = raw.endsWith("…");
  const optional = raw.startsWith("[");
  const body = raw.replace(/^\[|\]$|…$/g, "");
  const name = /^<(.+)>$/.exec(body)?.[1];
  if (name === undefined) {
    const words = body.split("|");
    return { takes: (v) => words.some((w) => (/[=.]$/.test(w) ? v.startsWith(w) : v === w)), optional, many };
  }
  const known = VALUES[name];
  return { takes: (v) => isValue(v) && (!known || known(v)), optional, many };
}

type Form = readonly Token[];
const formsOf = (text: string): Form[] =>
  text
    .trim()
    .split("\n")
    .map((line) => line.split(" ").map(tokenOf));

const READ_FORMS = formsOf(READS);
const SECRET_FORMS = formsOf(SECRETS);
const KEY_FORMS = formsOf(KEY_ON_STDIN);
const PASSPHRASE_FORMS = formsOf(PASSPHRASE_ON_STDIN);
const WORD_FORMS = formsOf(KEY_AS_WORD);
const TOOL_FORMS = Object.entries(PLANNED_BY).map(([tool, text]) => ({ tool, forms: formsOf(text) }));

function matches(form: Form, words: readonly string[]): boolean {
  for (const [i, token] of form.entries()) {
    if (i === words.length) return token.optional;
    if (token.many) return words.slice(i).every(token.takes);
    if (!token.takes(words[i])) return false;
  }
  return form.length === words.length;
}

const oneOf = (forms: readonly Form[], words: readonly string[]): boolean => forms.some((f) => matches(f, words));

/** Whether a command only reads: it changes nothing, prints no key and ends by itself. */
export const onlyReads = (words: readonly string[]): boolean => oneOf(READ_FORMS, words);

/** First words of commands that serve, draw a window or a terminal page, or talk to a program over stdin. */
const SERVES = /^(app|gui|panel|tray|tui|web|serve|mcp|fast-tools|codex-relay|-Embedding|[a-z-]+-helper)$/;

/** Whether a command runs until it is stopped, or starts an agent in a terminal: nobody could end or answer it here. */
export const neverEnds = (words: readonly string[]): boolean =>
  SERVES.test(words[0]) ||
  words[1] === "run" ||
  (words[0] === "log" && words.some((w) => w === "-f" || w === "--follow"));

/** Whether what a command prints is for the user alone. */
export const printsSecret = (words: readonly string[]): boolean =>
  oneOf(SECRET_FORMS, words) || (words[0] === "settings" && words[1] === "get" && !onlyReads(words));

/** What the user types on the card of a command, in the order magpie reads it, and how; null when it takes nothing. */
export function asksFor(words: readonly string[]): { fields: ActionAsk[]; as: "stdin" | "word" } | null {
  if (oneOf(KEY_FORMS, words)) return { fields: ["key"], as: "stdin" };
  if (oneOf(PASSPHRASE_FORMS, words)) return { fields: ["passphrase"], as: "stdin" };
  if (oneOf(WORD_FORMS, words)) return { fields: ["key"], as: "word" };
  if (words[0] === "provider" && /^(add|set)$/.test(words[1]) && words.filter((w) => w === "key=-").length === 1)
    return { fields: ["key"], as: "word" };
  if (!/^(webdav|s3|github|azure|drive)$/.test(words[0]) || !/^(on|set)$/.test(words[1])) return null;
  // Whether magpie asks for one depends on what it has saved, unless its word is there: only then is the order known.
  const fields: ActionAsk[] = [];
  if (words.some((w) => /^(password|secret|token)=$/.test(w))) fields.push("password");
  if (words.includes("passphrase=")) fields.push("passphrase");
  return fields.length ? { fields, as: "stdin" } : null;
}

/** Whether a command waits for the user to sign in on a vendor's page, whose address or code it prints meanwhile. */
export const waitsForSignIn = (words: readonly string[]): boolean =>
  /^(accounts add |plugin login |drive on\b|drive set .*\bsign-in=)/.test(words.join(" "));

/** The vendor whose sign-in magpie asks to confirm, as it may suspend an account used from another agent. */
export function riskySignIn(words: readonly string[]): string {
  if (words[0] !== "accounts" || words[1] !== "add") return "";
  if (words[2] === "claude") return "Anthropic";
  if (words[2] === "antigravity" || words[2] === "agy-cli") return "Google";
  return /^workbuddy(-ai)?$/.test(words[2] ?? "") ? "Tencent" : "";
}

/** Whether a command may restart magpie or stop it, and with it Insights and the assistant's own requests. */
export const mayRestart = (words: readonly string[]): boolean =>
  /^(uninstall|restore|update$|update --|data move|lan (on|off)|https (on|off|import|remove)|mtls (on|off)|daemon (install|uninstall|stop|restart|web)|plugin (add|rm|move|migrate|on|off|update))\b/.test(
    words.join(" "),
  );

/** The tool that plans a command's change on a card of its own; empty when none does. */
export const plannedBy = (words: readonly string[]): string =>
  onlyReads(words) ? "" : (TOOL_FORMS.find(({ forms }) => oneOf(forms, words))?.tool ?? "");

/** Whether a command is planned as it is, on a card of change_magpie. */
export const mayPlan = (words: readonly string[]): boolean =>
  !onlyReads(words) && !plannedBy(words) && !neverEnds(words);
