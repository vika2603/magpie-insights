// The commands of the local magpie CLI the assistant may use beyond the ones its own tools run: those that only read,
// which run_magpie runs at once, and those that change a setting, which change_magpie plans as a card. Both lists were
// read from the source of magpie 0.1.5959. Any other command is left to the user: one that prints a key or a link with a
// key in it, runs code or moves an address a key is sent to, waits for a terminal or a browser, never ends, or reaches
// past magpie's settings; and one a later version adds, until it is read too.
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

const CHANGES = `
save|use|rm <profile>
rename <profile> <name>
claude-desktop launcher claude-dir on|off
claude-code runs <count>
accounts discovery on|off
accounts auto-switch agy-cli on|off
accounts project <agent> <account> <project>
visible <agent> …
provider set <id> name=|models=|catalog=|list=|codex=|image-files=|flex=|upstream-providers=|prompt=|additional-tools=|socket=|patience=|errors=|stream=|user-agent=|search=|compaction=|max-images=|max-images.|fallback-for-others=|free=|billing=|context=|context.|family=|routing=…
provider listed|this-device|budget|queue|at-once|refresh-every|auto-include|account-models|key-rate|endpoint-rate|key-balance <id> …
provider rm <id>
model wire|id|api|tier <model> …
model suffix|compact|compact-pct|window|context-cap …
group set <group> …
group template <kind> [<name>]
group auto …
group rule add|rm|mv|classifier <group> …
search on|off|rm <api>
search move <api> <place>
search mix|count <value>
settings set <setting> <value>
settings reset <setting>
gateway-key remove <id>
gateway-key aliases|mcp|kinds|tier|routing|redact|move <id> …
gateway-key admin|issuer <id> off
library sync
library instructions agents <agents>
library rtk on|off <agent>
library mcp on|off|rm <server>
library mcp agents|local|router …
library skill agents|router|router-name|off-here|on-here|hand-over|hand-back|keep-own|use-library|how|where|auto-update|update …
library plugin on|off|update|rm <plugin>
library plugin agents <plugin> …
plugin autoupdate <name> on|off|default
plugin use <name> <provider>
plugin builtin on|off <id>
plugin preset essentials|all
`;

/** The changes another tool plans, with the values before and after in plain words on its card. */
const PLANNED_BY: Record<string, string> = {
  set_key_limit: "gateway-key limit <id> …",
  set_key_models: "gateway-key models <id> …",
  set_key_accounts: "gateway-key accounts <id> …",
  set_key_concurrency: "gateway-key concurrency|sessions <id> …",
  manage_gateway_key: "gateway-key access|quotas|memory <id> …\ngateway-key issue …",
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
const CHANGE_FORMS = formsOf(CHANGES);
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

/** Whether a command makes a change the user may confirm on a card of change_magpie. */
export const mayPlan = (words: readonly string[]): boolean => !onlyReads(words) && oneOf(CHANGE_FORMS, words);

/** The tool that plans a command's change on a card of its own; empty when none does. */
export const plannedBy = (words: readonly string[]): string =>
  onlyReads(words) ? "" : (TOOL_FORMS.find(({ forms }) => oneOf(forms, words))?.tool ?? "");
