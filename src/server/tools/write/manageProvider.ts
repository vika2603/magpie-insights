// The manage_provider tool: a provider switched on or off, its model list fetched again or its exposed models chosen,
// its per-account routing and limits (spend caps, account caps, the pool, weights, requests at once, rate and
// conversation limits, first-token waits, patience, rests), its routing, Codex's and Claude Code's switch-only mode,
// and a test request. Every change runs the magpie CLI, whose `magpie provider … --help` is its contract; the
// management API's provider call has no body this plugin knows. A provider's keys, headers and proxy are never read
// or set here.
import { msg, t } from "../../../shared/i18n.ts";
import type { ActionChangeRow, ActionImpactLine, ActionRisk } from "../../../shared/types.ts";
import { TextError } from "../../magpie.ts";
import { inSentence, joinNames, listText, rowIf, usd } from "../change.ts";
import { assertPositional, runMagpieCli } from "../cli.ts";
import { type ProviderFacts, readProviders, SWITCHED_OFF } from "../providers.ts";
import { groupsWith, parseProviderShow } from "../readCatalog.ts";
import type { ChangeDraft, PlannedSteps, ToolArgs, WritePlanContext, WriteToolSpec } from "../types.ts";
import { toolSchema } from "../types.ts";
import { endsTurnIf, modelCutLine, providerCutLine, providerHoldLine, type SelfServing, selfServing } from "./self.ts";

const ACTIONS = [
  "on",
  "off",
  "refresh",
  "models",
  "spend-cap",
  "account-cap",
  "pool",
  "rpm",
  "sessions",
  "first-token",
  "patience",
  "rest-cap",
  "quota-rest",
  "account-weight",
  "account-concurrency",
  "routing",
  "switch-only",
  "test",
] as const;
type Action = (typeof ACTIONS)[number];

const ROUTINGS = ["smart", "order", "rotate", "usage", "pace", "weight", "free", "fast", "drain", "pace-drain"];
/** Providers whose agent `magpie accounts switch-only` takes, by the agent's name there. */
const SWITCH_ONLY: Record<string, string> = { codex: "codex", claude: "claude", "agy-cli": "agy-cli" };
const PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** A model id as `provider models` takes it, with + to add or - to take out; never an option such as -h. */
const MODEL_ARG = /^[+-]?[A-Za-z0-9][A-Za-z0-9._:/@-]*$/;
const MODEL_KEYWORDS = new Set(["all", "none", "best", "free"]);
/** How long a test may run: it sends a request through each endpoint or to each model named, and waits for each. */
const TEST_MS = 120_000;

/**
 * A read of the CLI: its lines as printed, without empty ones (a provider's view needs its indentation), or magpie's
 * reason it failed; null when the CLI cannot run here.
 */
type Read = { lines: string[] } | { err: string } | null;

async function read(ctx: WritePlanContext, args: string[]): Promise<Read> {
  if (!ctx.cli || !ctx.bin) return null;
  const r = await runMagpieCli(args, { bin: ctx.bin, timeoutMs: 8000 });
  if (!r.ok) return { err: (r.stderr || r.stdout).replace(/^magpie:\s*/, "") };
  return {
    lines: r.stdout.split("\n").filter((l) => l.trim()),
  };
}

const linesOf = (r: Read): string[] | null => (r && "lines" in r ? r.lines : null);

/** The text after the account or key a per-account line names: "a@x · weight 2" → "weight 2". */
const afterDot = (line: string): string => line.slice(line.indexOf(" · ") + 3).trim();

/** A setting's value as a card shows it. */
function valueText(v: string): string {
  if (v === "on") return t("On");
  if (v === "off") return t("Off");
  if (v === "default") return t("magpie's default");
  return v;
}

/** A setting that takes one value per provider, by `magpie provider <setting> <id> <value>` or `provider set`. */
interface ValueSetting {
  label: string;
  valid: RegExp;
  hint: string;
  /** Read from `provider show <id>` (patience, routing) instead of the setting's own read form. */
  fromShow?: boolean;
  cli(pid: string, v: string): string[];
  /** magpie's value now from the read's lines, as the setting takes it; null when they don't say it so. */
  parse(lines: string[]): string | null;
  shown(v: string): string;
  effect(v: string): string;
}

const providerCmd = (setting: string) => (pid: string, v: string) => ["provider", setting, pid, v];
const providerSet = (field: string) => (pid: string, v: string) => ["provider", "set", pid, `${field}=${v}`];
const DURATION = /^(\d+)\s*(minute|hour|day)s?\b/;
const durationOf = (text: string): string | null => {
  const m = DURATION.exec(text);
  return m ? `${m[1]}${m[2][0]}` : null;
};

/** The value of a label of `magpie provider show <id>`, or null when it shows none. */
function showField(lines: string[], label: string): string | null {
  const line = lines.map((l) => l.trim()).find((l) => l.startsWith(`${label} `));
  return line ? line.slice(label.length).trim().split(/\s+/)[0] || null : null;
}

const VALUE_SETTINGS: Partial<Record<Action, ValueSetting>> = {
  rpm: {
    label: msg("Requests a minute per account or key"),
    valid: /^(\d+|off)$/,
    hint: "a whole number, or off",
    cli: providerCmd("rpm"),
    parse: (l) =>
      /no limit on requests a minute/.test(l[0] || "")
        ? "off"
        : (/at most (\d+) requests/.exec(l[0] || "")?.[1] ?? null),
    shown: (v) => (v === "off" ? t("No limit") : t("{n} {n:request|requests} a minute", { n: v })),
    effect: (v) =>
      v === "off"
        ? t("Each account or key sends the vendor as many requests a minute as it is asked.")
        : t(
            "Each account or key sends the vendor at most {n} {n:request|requests} in any minute; one more waits for room up to 2 minutes, then is turned away with a 429.",
            { n: v },
          ),
  },
  sessions: {
    label: msg("Conversations at once per account or key"),
    valid: /^(\d+|off)$/,
    hint: "a whole number, or off",
    cli: providerCmd("sessions"),
    parse: (l) =>
      /no limit on conversations at once/.test(l[0] || "")
        ? "off"
        : (/at most (\d+) conversations/.exec(l[0] || "")?.[1] ?? null),
    shown: (v) => (v === "off" ? t("No limit") : t("{n} {n:conversation|conversations} at once", { n: v })),
    effect: (v) =>
      v === "off"
        ? t("Each account or key serves any number of conversations at once.")
        : t(
            "Each account or key serves at most {n} {n:conversation|conversations} at once; a new one past them goes to the next account or key, and one idle for 30 minutes frees its place.",
            { n: v },
          ),
  },
  "first-token": {
    label: msg("First-token wait"),
    valid: /^(\d+|off)$/,
    hint: "a whole number of seconds, or off",
    cli: providerCmd("first-token"),
    parse: (l) =>
      /no first-token wait/.test(l[0] || "") ? "off" : (/asked after (\d+)s/.exec(l[0] || "")?.[1] ?? null),
    shown: (v) => (v === "off" ? t("None of its own") : t("{n} {n:second|seconds}", { n: v })),
    effect: (v) =>
      v === "off"
        ? t("A streamed reply is waited for as long as it takes to begin, unless a routing group sets a wait.")
        : t(
            "When a streamed reply hasn't begun after {n} {n:second|seconds}, the next account or key is asked; the last one is waited for.",
            { n: v },
          ),
  },
  patience: {
    label: msg("Patience"),
    valid: /^(\d+[sm]|off|default)$/,
    hint: "a duration such as 2m (at most 4m), off or default",
    fromShow: true,
    cli: providerSet("patience"),
    parse: (l) => showField(l, "patience"),
    shown: valueText,
    effect: (v) => {
      if (v === "off") return t("A request to it alone gets its error at once while it is busy or rate limited.");
      if (v === "default")
        return t(
          "A request to it alone (not through a routing group) waits up to a minute while it is busy or briefly rate limited.",
        );
      return t(
        "A request to it alone (not through a routing group) waits up to {v} while it is busy or briefly rate limited, asking again after a pause.",
        { v },
      );
    },
  },
  "rest-cap": {
    label: msg("Longest rest after failures"),
    valid: /^(\d+[mhd]|off|default)$/,
    hint: "a duration such as 30m, 6h or 1d, off or default",
    cli: providerCmd("rest-cap"),
    parse: (l) =>
      /\(magpie's own\)/.test(l[0] || "") ? "default" : durationOf(/at most (.*)$/.exec(l[0] || "")?.[1] || ""),
    shown: valueText,
    effect: (v) => {
      if (v === "default")
        return t(
          "A key or account that keeps failing sits out at most 10 minutes, 30 when rate limited, its rest doubling each time from a minute.",
        );
      if (v === "off")
        return t(
          "A key or account that fails without saying why doesn't rest; one out of quota, refused or rate limited still does.",
        );
      return t(
        "A key or account that keeps failing or being rate limited sits out at most {v}, its rest doubling each time from a minute.",
        {
          v,
        },
      );
    },
  },
  "quota-rest": {
    label: msg("Rest when out of allowance"),
    valid: /^(\d+[mhd]|default)$/,
    hint: "a duration such as 30m, 6h or 7d, or default",
    cli: providerCmd("quota-rest"),
    parse: (l) =>
      /\(magpie's own\)/.test(l[0] || "") ? "default" : durationOf(/sits out (.*)$/.exec(l[0] || "")?.[1] || ""),
    shown: valueText,
    effect: (v) =>
      v === "default"
        ? t("A key out of its allowance, with no word of when it is back, sits out 15 minutes.")
        : t("A key out of its allowance, with no word of when it is back, sits out {v}.", { v }),
  },
  routing: {
    label: msg("Routing"),
    valid: new RegExp(`^(${ROUTINGS.join("|")})$`),
    hint: ROUTINGS.join(", "),
    fromShow: true,
    cli: providerSet("routing"),
    // A provider shows its routing only when it is not the default, smart.
    parse: (l) => showField(l, "routing") ?? "smart",
    shown: (v) => v,
    effect: (v) => t("Requests spread over its keys or accounts by {routing} routing.", { routing: v }),
  },
};

/** The providers magpie lists; null when they cannot be read here. */
async function listed(ctx: WritePlanContext): Promise<ProviderFacts[] | null> {
  const { providers, error } = await readProviders(ctx);
  return error ? null : providers;
}

interface Target {
  pid: string;
  name: string;
  provider: ProviderFacts | null;
  self: SelfServing | null;
}

const traffic = (p: Target) => ({ kind: "provider" as const, provider: p.pid, name: p.name });

/** Lines of a change's impact, the empty ones left out. */
const lines = (...l: (ActionImpactLine | null)[]): ActionImpactLine[] =>
  l.filter((x): x is ActionImpactLine => Boolean(x));

const undoOf = (pid: string, args: Record<string, unknown>) => ({
  undo: { tool: "manage_provider", args: { provider: pid, ...args } },
});

/** An account or key a per-account setting names: a positional the CLI takes as it is. */
function who(args: ToolArgs, field: "account" | "key", action: string): string {
  if (args[field] === undefined || args[field] === "") throw new Error(`${field} is required for action=${action}`);
  return assertPositional(args[field], field);
}

function value(args: ToolArgs, valid: RegExp, hint: string, action: string): string {
  const v = String(args.value ?? "")
    .trim()
    .toLowerCase();
  if (!valid.test(v)) throw new Error(`value for action=${action} must be ${hint}, not "${String(args.value ?? "")}"`);
  return v;
}

function planValue(act: Action, s: ValueSetting, args: ToolArgs, p: Target, before: string | null): PlannedSteps {
  const v = value(args, s.valid, s.hint, act);
  return {
    title: t("Set provider {provider}'s {setting} to {value}", {
      provider: p.name,
      setting: inSentence(t(s.label)),
      value: s.shown(v),
    }),
    steps: [{ cli: s.cli(p.pid, v) }],
    change: {
      subject: { kind: "provider", name: p.name },
      rows: rowIf(t(s.label), before === null ? null : s.shown(before), s.shown(v)),
      effect: s.effect(v),
      impact: lines(providerHoldLine(p.self, p.pid, p.name)),
      risk: "medium",
      basis: before,
      ...(before !== null
        ? undoOf(p.pid, { action: act, value: before })
        : { noUndo: t("magpie's current value couldn't be read in a form the card can set back.") }),
      query: traffic(p),
    },
  };
}

async function planOnOff(act: "on" | "off", p: Target, ctx: WritePlanContext): Promise<PlannedSteps> {
  let before: string | null = null;
  if (p.provider) before = p.provider.state === SWITCHED_OFF ? "off" : "on";
  const stateText = (s: string) => (s === "on" ? t("On") : t("Switched off"));
  const groups = act === "off" ? linesOf(await read(ctx, ["groups"])) : null;
  const inGroups = groups ? groupsWith(groups.join("\n"), p.pid).map((g) => g.group) : [];
  const selfLine = act === "off" ? providerCutLine(p.self, p.pid, p.name) : null;
  return {
    title:
      act === "off"
        ? t("Switch off provider {provider}", { provider: p.name })
        : t("Switch on provider {provider}", { provider: p.name }),
    steps: [{ cli: ["provider", act, p.pid] }],
    change: {
      subject: { kind: "provider", name: p.name },
      rows: rowIf(t("State"), before && stateText(before), stateText(act)),
      effect:
        act === "off"
          ? t(
              "magpie keeps the provider but no agent or request uses it: its models leave the model lists, routing groups skip them, and requests that name them fail or go to their fallbacks. Its settings and models stay for when it is switched on again.",
            )
          : t(
              "Agents and requests can use the provider again: its exposed models are back in the model lists and routing groups.",
            ),
      impact: lines(
        selfLine,
        inGroups.length
          ? {
              tone: "warn",
              text: t(
                "Routing groups with its models: {groups}; each goes on with its other members that are on, if it has any.",
                {
                  groups: joinNames(inGroups),
                },
              ),
            }
          : null,
      ),
      risk: act === "off" ? "high" : "medium",
      basis: before,
      ...(before ? undoOf(p.pid, { action: before }) : {}),
      ...(act === "off" ? { query: traffic(p) } : {}),
      ...endsTurnIf(selfLine),
    },
  };
}

async function planModels(args: ToolArgs, p: Target, ctx: WritePlanContext): Promise<PlannedSteps> {
  const list = (Array.isArray(args.models) ? args.models : String(args.models ?? "").split(","))
    .map((x: unknown) => String(x).trim())
    .filter(Boolean);
  if (!list.length)
    throw new Error("models is required for action=models: ids, +id, -id, or one of all, none, best, free");
  const keyword = list.length === 1 && MODEL_KEYWORDS.has(list[0].toLowerCase()) ? list[0].toLowerCase() : "";
  if (!keyword)
    for (const m of list)
      if (!MODEL_ARG.test(m) || /^-(h|help)$/i.test(m) || MODEL_KEYWORDS.has(m.toLowerCase()))
        throw new Error(`Invalid model for action=models: ${m}`);
  const delta = !keyword && list.every((m) => /^[+-]/.test(m));
  if (!keyword && !delta && list.some((m) => /^[+-]/.test(m)))
    throw new Error("Give either whole model ids (the new list) or +id and -id changes, not both");
  // `provider models` takes the vendor's ids, as the provider's view lists those it hides; the card names them in full.
  const vendorId = (m: string) => {
    const id = m.replace(/^[+-]/, "");
    return id.startsWith(`${p.pid}/`) ? id.slice(p.pid.length + 1) : id;
  };
  const full = (m: string) => `${p.pid}/${vendorId(m)}`;
  const shown = linesOf(await read(ctx, ["provider", "show", p.pid]));
  const view = shown ? parseProviderShow(shown.join("\n")) : null;
  const summary = view?.summary;
  const beforeText = summary
    ? t("{exposed} of {listed} {listed:model|models}", { exposed: summary.exposed, listed: summary.listed })
    : null;
  const adds = delta ? list.filter((m) => m.startsWith("+")).map(full) : [];
  const drops = delta ? list.filter((m) => m.startsWith("-")).map(full) : [];
  let after: string;
  if (keyword === "all") after = t("Every model it lists");
  else if (keyword === "none") after = t("None (its balance and usage still shown)");
  else if (keyword === "best") after = t("The newest of each family it lists");
  else if (keyword === "free") after = t("Only those it lists free");
  else if (delta)
    after = [
      adds.length ? t("Adds {models}", { models: joinNames(adds) }) : "",
      drops.length ? t("Drops {models}", { models: joinNames(drops) }) : "",
    ]
      .filter(Boolean)
      .join("; ");
  else after = listText(list.map(full));
  const cut = (id: string): boolean => {
    if (!id.startsWith(`${p.pid}/`)) return false;
    if (keyword === "none") return true;
    if (keyword === "all") return false;
    if (keyword) return true;
    return delta ? drops.includes(id) : !list.map(full).includes(id);
  };
  const selfLine = modelCutLine(p.self, cut);
  let risk: ActionRisk = "medium";
  if (keyword === "none") risk = "high";
  else if (delta && !drops.length) risk = "low";
  // Taking models out is undone by putting them back, and the reverse; a whole new list only when all were exposed.
  let undo: Pick<ChangeDraft, "undo" | "noUndo">;
  if (delta)
    undo = undoOf(p.pid, {
      action: "models",
      models: [...adds.map((m) => `-${vendorId(m)}`), ...drops.map((m) => `+${vendorId(m)}`)],
    });
  else if (summary && summary.exposed === summary.listed) undo = undoOf(p.pid, { action: "models", models: ["all"] });
  else
    undo = {
      noUndo: t("The card can't name every model the provider exposed before, so it can't put that list back."),
    };
  return {
    title: t("Change which models provider {provider} exposes", { provider: p.name }),
    steps: [
      {
        cli: [
          "provider",
          "models",
          p.pid,
          ...(keyword ? [keyword] : list.map((m) => (delta ? m[0] + vendorId(m) : vendorId(m)))),
        ],
      },
    ],
    change: {
      subject: { kind: "provider", name: p.name },
      rows: [{ label: t("Exposed models"), before: beforeText, after }],
      effect: t(
        "Agents, gateway keys and routing groups see only the exposed models. A model taken out is not removed: it stays in the provider's list and can be exposed again.",
      ),
      impact: lines(selfLine),
      risk,
      basis: summary ? { exposed: summary.exposed, listed: summary.listed } : null,
      ...undo,
      ...endsTurnIf(selfLine),
    },
  };
}

async function planSpendCap(args: ToolArgs, p: Target, ctx: WritePlanContext): Promise<PlannedSteps> {
  const key = who(args, "key", "spend-cap");
  const v = value(args, /^(\d+(\.\d+)?|off)$/, "an amount in USD, or off", "spend-cap");
  if (v !== "off" && !(Number(v) > 0)) throw new Error("value for action=spend-cap must be above 0, or off");
  const period =
    v === "off"
      ? ""
      : String(args.period ?? "day")
          .trim()
          .toLowerCase();
  if (v !== "off" && !["day", "month", "total"].includes(period)) throw new Error("period must be day, month or total");
  const r = await read(ctx, ["provider", "spend-cap", p.pid, key]);
  if (r && "err" in r) throw new Error(r.err);
  const now = linesOf(r)?.[0];
  const said = now ? afterDot(now) : null;
  // magpie's own words for a cap it has; one it doesn't say so plainly is shown as it says it, and not undone.
  const cap = said ? /\$(\d+(?:\.\d+)?)\s*(?:a |per |each )?(day|month)|\$(\d+(?:\.\d+)?)\s*in all/.exec(said) : null;
  let before: { v: string; period?: string } | null = null;
  if (said && /no spend cap/.test(said)) before = { v: "off" };
  else if (cap) before = cap[3] ? { v: cap[3], period: "total" } : { v: cap[1], period: cap[2] };
  const capText = (x: string, per: string) => {
    if (x === "off") return t("No cap");
    const amount = usd(Number(x));
    if (per === "total") return t("{amount} in all from now", { amount });
    return per === "month" ? t("{amount} a month", { amount }) : t("{amount} a day", { amount });
  };
  return {
    title:
      v === "off"
        ? t("Remove the spend cap of key {key} of provider {provider}", { key, provider: p.name })
        : t("Cap key {key} of provider {provider} at {cap}", { key, provider: p.name, cap: capText(v, period) }),
    steps: [{ cli: ["provider", "spend-cap", p.pid, key, ...(v === "off" ? ["off"] : [v, period])] }],
    change: {
      subject: { kind: "provider", name: p.name },
      rows: rowIf(
        t("Spend cap of key {key}", { key }),
        before ? capText(before.v, before.period || "") : said,
        capText(v, period),
      ),
      effect:
        v === "off"
          ? t("magpie no longer stops the key at an amount; the vendor's own balance or limits still apply.")
          : t(
              "magpie counts the key's spend as its Usage page prices the calls. Once it reaches the cap, routing takes the key for used up and goes on to the provider's other keys and the fallbacks; with none of them left, requests are refused.",
            ),
      impact: lines(providerHoldLine(p.self, p.pid, p.name)),
      risk: "medium",
      basis: said,
      ...(before
        ? undoOf(p.pid, {
            action: "spend-cap",
            key,
            value: before.v,
            ...(before.period ? { period: before.period } : {}),
          })
        : { noUndo: t("magpie's current cap couldn't be read in a form the card can set back.") }),
      query: traffic(p),
    },
  };
}

async function planAccountCap(args: ToolArgs, p: Target, ctx: WritePlanContext): Promise<PlannedSteps> {
  const account = who(args, "account", "account-cap");
  const window = args.window === undefined || args.window === "" ? "" : assertPositional(args.window, "window");
  const v = value(
    args,
    window ? /^(\d+|none|default)$/ : /^(\d+|off)$/,
    window ? "a percent, none or default" : "a percent, or off",
    "account-cap",
  );
  if (/^\d+$/.test(v) && (Number(v) < 1 || Number(v) > 100))
    throw new Error("value for action=account-cap must be a percent from 1 to 100");
  const r = await read(ctx, ["provider", "account-cap", p.pid, account]);
  if (r && "err" in r) throw new Error(r.err);
  const said = linesOf(r)?.[0] ? afterDot((linesOf(r) as string[])[0]) : null;
  let before: string | null = null;
  // The account's whole cap reads plainly; a window's own is shown as magpie says it and not undone.
  if (!window && said) before = /no cap/.test(said) ? "off" : (/capped at (\d+)%/.exec(said)?.[1] ?? null);
  const capText = (x: string) => {
    if (x === "off" || x === "none") return t("No cap");
    if (x === "default") return t("The account's cap");
    return t("{pct}% of each usage window", { pct: x });
  };
  // A window's own cap is not read: the account's line says the cap of every window.
  let beforeText: string | null = null;
  if (before !== null) beforeText = capText(before);
  else if (!window) beforeText = said;
  const label = window
    ? t("Cap of account {account}'s {window} window", { account, window })
    : t("Cap of account {account}", { account });
  return {
    title: t("Set account {account}'s cap at provider {provider} to {cap}", {
      account,
      provider: p.name,
      cap: capText(v),
    }),
    steps: [{ cli: ["provider", "account-cap", p.pid, account, ...(window ? ["--window", window] : []), v] }],
    change: {
      subject: { kind: "provider", name: p.name },
      rows: rowIf(label, beforeText, capText(v)),
      effect:
        v === "off" || v === "none"
          ? t("Routing uses the account up to the vendor's own limit.")
          : t(
              "Routing uses the account up to its cap of each usage window; at it, the account counts as used up until the window renews.",
            ),
      impact: lines(providerHoldLine(p.self, p.pid, p.name)),
      risk: "medium",
      basis: said,
      ...(before !== null
        ? undoOf(p.pid, { action: "account-cap", account, value: before })
        : { noUndo: t("magpie's current cap couldn't be read in a form the card can set back.") }),
      query: traffic(p),
    },
  };
}

/** An account in use in a pool: its name, which may hold spaces and dots itself, then when it is back and its cap. */
const IN_USE = /^\d+\.\s+on\s+(.+?)(?: · back \w+ \d+ [\d:]+)? · (?:no cap: |capped (?:at|on) ).*$/;

/** The pool as `magpie provider pool <id>` shows it: the accounts in use in order, and its two switches. */
export function parsePool(text: string): { accounts: string[]; stop: string | null; careful: string | null } {
  const ls = text.split("\n").map((l) => l.trim());
  const accounts = ls.flatMap((l) => {
    const m = IN_USE.exec(l);
    return m ? [m[1]] : [];
  });
  const sw = (lead: string) => /·\s*(on|off)\b/.exec(ls.find((l) => l.startsWith(lead)) || "")?.[1] ?? null;
  return { accounts, stop: sw("stop at caps"), careful: sw("check usage near the cap") };
}

/** The accounts in use without one of them; magpie refuses a pool with none, and splits the names at commas. */
function without(account: string, inUse: readonly string[] | undefined, p: Target): string[] {
  if (!inUse) throw new Error(`The accounts in use at ${p.pid} couldn't be read, so none can be taken out.`);
  const rest = inUse.filter((a) => a.toLowerCase() !== account.toLowerCase());
  if (rest.length === inUse.length) throw new TextError(msg("{account} is not in use."), { account }, 409);
  if (!rest.length)
    throw new TextError(msg("{account} is the only account in use, so it can't be paused."), { account }, 409);
  if (rest.some((a) => a.includes(","))) throw new Error("An account in use has a comma in its name.");
  return rest;
}

async function planPool(args: ToolArgs, p: Target, ctx: WritePlanContext): Promise<PlannedSteps> {
  const leaveOut =
    args.leaveOut === undefined || args.leaveOut === "" ? "" : assertPositional(args.leaveOut, "leaveOut");
  let accounts = Array.isArray(args.accounts) ? args.accounts.map((a: unknown) => assertPositional(a, "accounts")) : [];
  if (leaveOut && accounts.length) throw new Error("Give either accounts or leaveOut, not both");
  const onOffArg = (f: "stop" | "careful") => {
    if (args[f] === undefined || args[f] === "") return "";
    const v = String(args[f]).toLowerCase();
    if (v !== "on" && v !== "off") throw new Error(`${f} must be on or off`);
    return v;
  };
  const stop = onOffArg("stop");
  const careful = onOffArg("careful");
  const cap =
    args.cap === undefined || args.cap === ""
      ? ""
      : value({ value: args.cap }, /^(\d+|off)$/, "a percent, or off", "pool --cap");
  const poolFor =
    args.poolFor === undefined || args.poolFor === ""
      ? ""
      : value({ value: args.poolFor }, /^\d+[hd]$/, "a duration such as 12h or 7d", "pool --for");
  if (poolFor && !accounts.length && !leaveOut)
    throw new Error("poolFor takes accounts: the accounts left out are used again after it");
  if (!accounts.length && !leaveOut && !stop && !careful && !cap)
    throw new Error("Give accounts, leaveOut, cap, stop or careful for action=pool");
  const r = await read(ctx, ["provider", "pool", p.pid]);
  if (r && "err" in r) throw new Error(r.err);
  const now = linesOf(r) ? parsePool((linesOf(r) as string[]).join("\n")) : null;
  if (leaveOut) accounts = without(leaveOut, now?.accounts, p);
  const cli = [
    "provider",
    "pool",
    p.pid,
    ...(accounts.length ? ["--accounts", accounts.join(","), ...(poolFor ? ["--for", poolFor] : [])] : []),
    ...(cap ? ["--cap", cap] : []),
    ...(stop ? ["--stop", stop] : []),
    ...(careful ? ["--careful", careful] : []),
  ];
  const rows: ActionChangeRow[] = [
    ...(accounts.length
      ? rowIf(t("Accounts in use, in order"), now ? listText(now.accounts) : null, listText(accounts))
      : []),
    ...(cap
      ? [
          {
            label: t("Cap of each account"),
            before: null,
            after: cap === "off" ? t("No cap") : t("{pct}% of each usage window", { pct: cap }),
          },
        ]
      : []),
    ...(stop ? rowIf(t("Stop at the caps"), now?.stop ? valueText(now.stop) : null, valueText(stop)) : []),
    ...(careful
      ? rowIf(t("Check usage near a cap"), now?.careful ? valueText(now.careful) : null, valueText(careful))
      : []),
  ];
  let inUse = "";
  if (leaveOut && !poolFor)
    inUse = t("magpie sends this account no more requests. It stays signed in, and the others take over.");
  else if (accounts.length && poolFor)
    inUse = t("Only these accounts take requests, in this order, for {for}; then the others are used again.", {
      for: poolFor,
    });
  else if (accounts.length)
    inUse = t("Only these accounts take requests, in this order; the others are kept but not used.");
  const effects = [
    inUse,
    cap ? t("Each account in use is used up to the cap of each usage window.") : "",
    stop === "on" ? t("At the caps magpie answers 429 instead of going on to the fallbacks.") : "",
    stop === "off" ? t("At the caps a request goes on to the fallbacks.") : "",
    careful === "on" ? t("Near a cap magpie reads the account's usage again, holding a request while it can't.") : "",
    careful === "off" ? t("Routing goes by the last usage reading, read again each minute.") : "",
  ].filter(Boolean);
  // Undo sets back what it read: the accounts in use and the two switches. A cap per account is not read back.
  const undoArgs: Record<string, unknown> = { action: "pool" };
  let undoable = Boolean(now) && !cap && !poolFor;
  if (accounts.length && now?.accounts.length) undoArgs.accounts = now.accounts;
  else if (accounts.length) undoable = false;
  if (stop && now?.stop) undoArgs.stop = now.stop;
  else if (stop) undoable = false;
  if (careful && now?.careful) undoArgs.careful = now.careful;
  else if (careful) undoable = false;
  return {
    title: leaveOut
      ? t("Pause account {account} at provider {provider}", { account: leaveOut, provider: p.name })
      : t("Change provider {provider}'s account pool", { provider: p.name }),
    steps: [{ cli }],
    change: {
      subject: { kind: "provider", name: p.name },
      rows,
      effect: effects.join(" "),
      impact: lines(providerHoldLine(p.self, p.pid, p.name)),
      risk: "medium",
      basis: now,
      ...(undoable
        ? undoOf(p.pid, undoArgs)
        : { noUndo: t("The card can set back only the accounts in use and the two switches, as magpie showed them.") }),
      query: traffic(p),
    },
  };
}

async function planPerAccount(
  act: "account-weight" | "account-concurrency",
  args: ToolArgs,
  p: Target,
  ctx: WritePlanContext,
): Promise<PlannedSteps> {
  const target = args.account !== undefined && args.account !== "" ? who(args, "account", act) : who(args, "key", act);
  const weight = act === "account-weight";
  const v = value(
    args,
    weight ? /^(\d+|default)$/ : /^(\d+|off|default)$/,
    weight ? "a whole number, or default" : "a whole number, off or default",
    act,
  );
  const r = await read(ctx, ["provider", act, p.pid, target]);
  if (r && "err" in r) throw new Error(r.err);
  const said = linesOf(r)?.[0] ? afterDot((linesOf(r) as string[])[0]) : null;
  let before: string | null = null;
  if (said && weight) before = /weight (\d+)/.exec(said)?.[1] ?? null;
  else if (said) {
    if (/\(its own\)/.test(said)) before = /at most (\d+)/.exec(said)?.[1] ?? (/no limit/.test(said) ? "off" : null);
    else before = "default";
  }
  const shown = (x: string) => {
    if (x === "default") return weight ? t("1, the default") : t("The provider's");
    if (x === "off") return t("No limit");
    return weight ? x : t("{n} at once", { n: x });
  };
  const label = weight ? t("Weight of {who}", { who: target }) : t("Requests at once of {who}", { who: target });
  return {
    title: weight
      ? t("Weigh {who} at provider {provider} as {value}", { who: target, provider: p.name, value: shown(v) })
      : t("Set the requests at once of {who} at provider {provider} to {value}", {
          who: target,
          provider: p.name,
          value: shown(v),
        }),
    steps: [{ cli: ["provider", act, p.pid, target, v] }],
    change: {
      subject: { kind: "provider", name: p.name },
      rows: rowIf(label, before !== null ? shown(before) : said, shown(v)),
      effect: weight
        ? t(
            "With routing=weight, an account weighing 3 takes three requests for each one an account weighing 1 takes; other routings ignore weights.",
          )
        : t(
            "At most this many of its requests are out at once over every model, routing group and agent; the rest wait their turn.",
          ),
      impact: lines(providerHoldLine(p.self, p.pid, p.name)),
      risk: "medium",
      basis: said,
      ...(before !== null
        ? undoOf(p.pid, { action: act, ...(args.account ? { account: target } : { key: target }), value: before })
        : { noUndo: t("magpie's current value couldn't be read in a form the card can set back.") }),
      query: traffic(p),
    },
  };
}

async function planSwitchOnly(args: ToolArgs, p: Target, ctx: WritePlanContext): Promise<PlannedSteps> {
  const agent = SWITCH_ONLY[p.pid];
  if (!agent) throw new Error(`switch-only is for the providers ${Object.keys(SWITCH_ONLY).join(", ")}, not ${p.pid}`);
  const v = value(args, /^(on|off)$/, "on or off", "switch-only");
  const now = linesOf(await read(ctx, ["accounts", "switch-only", agent]))?.[0]?.trim() ?? "";
  const before = /^(on|off)\b/.exec(now)?.[1] ?? null;
  const selfLine = v === "on" ? providerCutLine(p.self, p.pid, p.name) : null;
  return {
    title:
      v === "on"
        ? t("Have magpie only switch {provider}'s sign-in, serving none of its requests", { provider: p.name })
        : t("Have magpie serve {provider}'s requests again", { provider: p.name }),
    steps: [{ cli: ["accounts", "switch-only", agent, v] }],
    change: {
      subject: { kind: "provider", name: p.name },
      rows: rowIf(t("Switch only"), before && valueText(before), valueText(v)),
      effect:
        v === "on"
          ? t(
              "magpie serves no requests on these accounts: it only switches the agent's own sign-in to an account with room, and the agent's requests go straight to the vendor. magpie's routing, caps and usage records no longer see them.",
            )
          : t("magpie serves requests on these accounts again, failing over between them."),
      impact: lines(selfLine),
      risk: v === "on" ? "high" : "medium",
      basis: before,
      ...(before ? undoOf(p.pid, { action: "switch-only", value: before }) : {}),
      ...(v === "on" ? { query: traffic(p) } : {}),
      ...endsTurnIf(selfLine),
    },
  };
}

async function planTest(args: ToolArgs, p: Target, ctx: WritePlanContext): Promise<PlannedSteps> {
  const models = (Array.isArray(args.models) ? args.models : []).map((m: unknown) => {
    const id = assertPositional(m, "models");
    if (!MODEL_ARG.test(id) || /^[+-]/.test(id)) throw new Error(`Invalid model to test: ${id}`);
    return id;
  });
  const as = args.as === undefined || args.as === "" ? "" : String(args.as);
  if (as && as !== "codex" && as !== "claude-code") throw new Error("as must be codex or claude-code");
  const shown = models.length ? null : linesOf(await read(ctx, ["provider", "show", p.pid]));
  const endpoints = shown
    ? (parseProviderShow(shown.join("\n"))?.fields ?? []).filter(([l]) => /^(chat|responses|anthropic|gemini)$/.test(l))
        .length
    : 0;
  const count = models.length || endpoints;
  return {
    title: t("Test provider {provider} with real requests", { provider: p.name }),
    steps: [{ cli: ["provider", "test", p.pid, ...(as ? ["--as", as] : []), ...models], timeoutMs: TEST_MS }],
    change: {
      subject: { kind: "provider", name: p.name },
      rows: [
        {
          label: t("Test requests"),
          before: "",
          after: models.length
            ? t("One to each of {models}", { models: joinNames(models) })
            : t("One through each endpoint"),
        },
      ],
      effect: t("magpie sends a tiny request and says whether each answered; nothing in its settings changes."),
      impact: [
        {
          tone: "warn",
          text: count
            ? t("This spends {n} real {n:request|requests}, billed or counted against the quota as any request is.", {
                n: count,
              })
            : t("This spends real requests, billed or counted against the quota as any request is."),
        },
      ],
      risk: "medium",
      noUndo: t("A test changes no setting; the requests it sends are spent."),
    },
  };
}

export const manageProvider: WriteToolSpec = {
  name: "manage_provider",
  kind: "write",
  label: msg("Manage a provider's state, models and routing limits"),
  schema: toolSchema(
    "manage_provider",
    "Change a magpie provider (read it first with inspect_provider): switch it on or off (off keeps it but no request uses it), fetch its model list again (refresh), choose its exposed models, and its per-account routing and limits: spend-cap (an API key's USD cap per day, month or in all: the way to cap traffic that uses no gateway key), account-cap (a subscription account's share of each usage window), pool (which accounts are used and in what order), rpm, sessions, first-token, patience, rest-cap, quota-rest, account-weight, account-concurrency, routing; switch-only (Codex's or Claude Code's requests go straight to the vendor, never through magpie); test (sends real requests, which cost). Keys, headers and proxies are not changed here. After submission, it waits for the user to confirm before running.",
    {
      type: "object",
      properties: {
        provider: { type: "string", description: "Provider id, such as codex or relay-1" },
        action: { type: "string", enum: [...ACTIONS] },
        value: {
          type: "string",
          description:
            "The new value: spend-cap USD amount or off; account-cap percent or off (with window: percent, none or default); rpm, sessions n or off; first-token seconds or off; patience 2m, off or default; rest-cap 30m/6h/1d, off or default; quota-rest 30m/6h/7d or default; account-weight n or default; account-concurrency n, off or default; routing smart/order/rotate/usage/pace/weight/free/fast/drain/pace-drain; switch-only on or off",
        },
        key: {
          type: "string",
          description: "The API key's id as inspect_provider shows it, for spend-cap or account-concurrency",
        },
        account: {
          type: "string",
          description: "A subscription account, for account-cap, account-weight or account-concurrency",
        },
        period: {
          type: "string",
          enum: ["day", "month", "total"],
          description: "For spend-cap: per day (default), per month, or in all from now",
        },
        window: { type: "string", description: "For account-cap: one usage window by name, such as '5 hours'" },
        models: {
          type: "array",
          items: { type: "string" },
          description:
            "For models: the whole new list of model ids, or +id to add and -id to take out, or one of all, none, best, free. For test: the models to send a request to (default: one through each endpoint)",
        },
        accounts: { type: "array", items: { type: "string" }, description: "For pool: the accounts to use, in order" },
        leaveOut: {
          type: "string",
          description: "For pool, instead of accounts: the one account to stop using; the others stay as they are",
        },
        poolFor: {
          type: "string",
          description:
            "For pool with accounts or leaveOut: how long, such as 12h or 7d, before the others are used again",
        },
        cap: { type: "string", description: "For pool: each account's cap, a percent of each window, or off" },
        stop: {
          type: "string",
          enum: ["on", "off"],
          description: "For pool: answer 429 at the caps instead of going on to the fallbacks",
        },
        careful: { type: "string", enum: ["on", "off"], description: "For pool: read usage again near a cap" },
        as: { type: "string", enum: ["codex", "claude-code"], description: "For test: ask as that agent does" },
        reason: { type: "string", description: "Brief explanation of why this change is needed" },
      },
      required: ["provider", "action", "reason"],
    },
  ),
  async plan(args, ctx) {
    const act = String(args.action ?? "") as Action;
    if (!ACTIONS.includes(act))
      throw new Error(`Unknown provider action: ${args.action}. Use one of: ${ACTIONS.join(", ")}`);
    const pid = assertPositional(args.provider, "provider");
    if (!PROVIDER_ID.test(pid)) throw new Error(`Invalid provider id: ${pid}`);
    const [all, self] = await Promise.all([listed(ctx), selfServing(ctx)]);
    const provider = all?.find((x) => x.id === pid) ?? null;
    if (all && !provider) throw new Error(`No provider "${pid}". inspect_provider lists them.`);
    const p: Target = {
      pid,
      name: provider?.name && provider.name !== pid ? `${provider.name} (${pid})` : pid,
      provider,
      self,
    };
    if (act === "on" || act === "off") return planOnOff(act, p, ctx);
    if (act === "models") return planModels(args, p, ctx);
    if (act === "spend-cap") return planSpendCap(args, p, ctx);
    if (act === "account-cap") return planAccountCap(args, p, ctx);
    if (act === "pool") return planPool(args, p, ctx);
    if (act === "account-weight" || act === "account-concurrency") return planPerAccount(act, args, p, ctx);
    if (act === "switch-only") return planSwitchOnly(args, p, ctx);
    if (act === "test") return planTest(args, p, ctx);
    if (act === "refresh")
      return {
        title: t("Fetch provider {provider}'s model list again", { provider: p.name }),
        steps: [{ cli: ["provider", "refresh", pid] }],
        change: {
          subject: { kind: "provider", name: p.name },
          rows: [
            {
              label: t("Model list"),
              before: provider?.fetched ? t("Fetched {when}", { when: provider.fetched }) : null,
              after: t("Fetched again"),
            },
          ],
          effect: t(
            "magpie asks the vendor for its model list again; a model it newly lists is exposed as the provider's picks say.",
          ),
          risk: "low",
          noUndo: t("Nothing to undo: which models it exposes stays as set."),
        },
      };
    const setting = VALUE_SETTINGS[act] as ValueSetting;
    const r = await read(ctx, setting.fromShow ? ["provider", "show", pid] : ["provider", act, pid]);
    if (r && "err" in r) throw new Error(r.err);
    const got = linesOf(r);
    const before = got
      ? setting.parse(setting.fromShow ? got.slice(1) : got.map((l) => l.trim().replace(/^.*? · /, "")))
      : null;
    return planValue(act, setting, args, p, before);
  },
};
