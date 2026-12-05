// Read tools for magpie's providers and models: a provider's state, endpoints, models and per-account routing settings
// (inspect_provider), and the model catalog, an agent's view of it, each model's settings and prices (inspect_models).
// Each result stays under RESULT_CHARS and names what it left out. No credential reaches the model: a provider's lines
// are taken by an allow list of labels, URLs lose their user information and query, and CLI output is masked
// (runMagpieCli).
import { msg, t } from "../../shared/i18n.ts";
import { currentNames } from "../lookup.ts";
import type { Magpie } from "../magpie.ts";
import { activeCooldowns, maskDeep, maskKeys, pctNum, round, safeErrorMessage } from "../util.ts";
import { causeForAi } from "../views/attention.ts";
import { fetchTrace } from "../views/common.ts";
import { anomalies, usage } from "../views/index.ts";
import { runMagpieCli } from "./cli.ts";
import { type CliGroupMember, parseGroups, parseProviders } from "./configCli.ts";
import { RESULT_CHARS } from "./fit.ts";
import { viewContext } from "./read.ts";
import type { ReadToolSpec, ToolContext, ToolError } from "./types.ts";
import { toolSchema } from "./types.ts";

const defineReadTool = <R>(spec: ReadToolSpec<R>): ReadToolSpec<R> => spec;

const PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const AGENT_ID = /^[a-z0-9][a-z0-9-]*$/;
/**
 * Agents with compaction of their own (magpie's settings.CompactAgents): `magpie model compact <x>` reads it only for
 * these and takes any other x as a value to set.
 */
const COMPACT_AGENTS = new Set(["codex", "claude", "grok"]);
/** Agents `magpie model compact-pct` takes (settings.CompactPctAgents); it refuses any other. */
const COMPACT_PCT_AGENTS = new Set(["codex", "claude", "grok", "qwen"]);
/** A model id, a provider's `*`, a group or a glob, as magpie's model commands take them. */
const MODEL_REF = /^[A-Za-z0-9*?][A-Za-z0-9._:/*?@+-]*$/;

/** The per-provider routing and limit settings, each read by `magpie provider <setting> <id>`. */
export const PROVIDER_SETTINGS = [
  "account-cap",
  "pool",
  "account-weight",
  "account-concurrency",
  "rpm",
  "sessions",
  "queue",
  "first-token",
  "at-once",
  "quota-rest",
  "rest-cap",
  "spend-cap",
  "key-rate",
  "endpoint-rate",
  "key-balance",
  "account-models",
  "refresh-every",
  "auto-include",
] as const;

/** Labels of `magpie provider show <id>` whose values are addresses. */
const ENDPOINT_LABELS = new Set(["chat", "responses", "anthropic", "gemini", "decide", "media"]);
/**
 * Labels of `magpie provider show <id>` passed on. Anything else (its key, keys, headers, proxy, access keys, balance
 * tokens, addresses it resolves) is named in `leftOut` without its value.
 */
const INFO_LABELS = new Set([
  "billing",
  "account",
  "accounts",
  "catalog",
  "refresh",
  "used by",
  "routing",
  "fallback",
  "patience",
  "socket",
  "errors",
  "stream",
  "listed",
  "family",
  "free",
  "flex",
  "compaction",
  "context",
  "unmasked",
  "search",
  "website",
  "this-device",
  "fallback-for-others",
]);

const canCli = ({ magpie, bin }: Pick<ToolContext, "magpie" | "bin">): boolean => !magpie.remote && Boolean(bin);

/** A CLI read's lines, or null when it fails; `err` gets magpie's reason. */
async function cliLines(bin: string, args: string[]): Promise<{ lines: string[] } | { err: string }> {
  const r = await runMagpieCli(args, { bin, timeoutMs: 10000 });
  if (!r.ok) return { err: (r.stderr || r.stdout).replace(/^magpie:\s*/, "").slice(0, 240) };
  return { lines: r.stdout.split("\n").filter((l) => l.trim()) };
}

const textOf = (r: { lines: string[] } | { err: string }): string => ("lines" in r ? r.lines.join("\n") : "");

/** An address without its user information, query or fragment, which may hold credentials. */
export function safeUrl(v: string): string {
  try {
    const u = new URL(v.trim());
    return `${u.protocol}//${u.host}${u.pathname === "/" ? "" : u.pathname}`;
  } catch {
    return maskKeys(v);
  }
}

/** Runs `tasks` with at most `n` at a time, in order. */
async function limited<T>(tasks: (() => Promise<T>)[], n: number): Promise<T[]> {
  const out: T[] = new Array(tasks.length);
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const i = next++;
      out[i] = await tasks[i]();
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, tasks.length) }, worker));
  return out;
}

/** A glob of magpie's (`*` any run, `?` one character) as a case-insensitive regular expression. */
export function globRe(glob: string): RegExp {
  const body = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${body}$`, "i");
}

/**
 * Whether a disabled-list entry turns `id` off: an entry with a provider matches the whole id; a bare one matches the
 * model's id at any provider, with or without the vendor before it.
 */
export function disabledBy(entry: string, id: string): boolean {
  const re = globRe(entry);
  if (re.test(id)) return true;
  const rest = id.slice(id.indexOf("/") + 1);
  return re.test(rest) || re.test(id.slice(id.lastIndexOf("/") + 1));
}

/**
 * The entries of `magpie model disabled`: the first word of each line that reads as a model id or a glob (a "/", a
 * wildcard or a digit in it); none when it says no model is disabled. Only the empty list's form has been seen, so
 * a line of prose is left out by its first word.
 */
export function parseDisabled(text: string): string[] {
  if (/^no model is disabled/i.test(text.trim())) return [];
  return text
    .split("\n")
    .map((l) => l.trim().split(/\s+/)[0] || "")
    .filter((w) => MODEL_REF.test(w) && /[/*?]|\d/.test(w) && !w.endsWith(":"));
}

/* ------------------------------ inspect_provider ------------------------------ */

/** A provider as `magpie providers` lists it, with its models cell as counts. */
export interface ListedProvider {
  id: string;
  name: string;
  host: string;
  on: boolean;
  /** "on", or why it is not, as magpie words it: "switched off", "needs a project or an API key". */
  state: string;
  exposedModels?: number;
  listedModels?: number;
  fetched?: string;
  usedBy?: string;
}

/** The providers `magpie providers` lists (parseProviders), its "3 of 5 models · fetched 2m ago" read as counts. */
export function listedProviders(text: string): ListedProvider[] {
  return parseProviders(text).map(({ models, state, ...p }) => {
    const m = models ? /^(\d+)(?: of (\d+))? models?(?: · fetched (.+))?$/.exec(models) : null;
    return {
      ...p,
      state: p.on ? "on" : state || "off",
      ...(m
        ? {
            exposedModels: Number(m[1]),
            ...(m[2] ? { listedModels: Number(m[2]) } : {}),
            ...(m[3] ? { fetched: m[3].trim() } : {}),
          }
        : {}),
    };
  });
}

/** One provider as `magpie provider show <id>` shows it. */
export interface ShownProvider {
  id: string;
  name: string;
  /** Each label's lines in order; a label of several lines appears once per line. */
  fields: [string, string][];
  /** The exposed models the view names; it names the first dozen or so. */
  models: { id: string; name?: string }[];
  /** Exposed models the view leaves unnamed ("… 42 more"). */
  moreModels: number;
  summary?: { exposed: number; listed: number; from?: string; fetched?: string };
  /** Models the vendor lists that are not exposed, as far as the view names them, and why. */
  hidden?: { models: string[]; more: number; why: string[] };
}

/** Reads `magpie provider show <id>`; null when its first line is not a provider's name and id. */
export function parseProviderShow(text: string): ShownProvider | null {
  const lines = text.split("\n").filter((l) => l.trim());
  const head = /^\s*(.*?)\s{2,}(\S+)\s*$/.exec(lines[0] || "");
  if (!head || !PROVIDER_ID.test(head[2])) return null;
  const out: ShownProvider = { id: head[2], name: head[1], fields: [], models: [], moreModels: 0 };
  let label = "";
  for (const line of lines.slice(1)) {
    // A label starts two spaces in, words split by single spaces; a continuation line is indented further.
    const lab = /^ {2}(\S(?:\S| (?! ))*)(?: {2,}(.*))?$/.exec(line);
    if (lab) label = lab[1];
    const value = (lab ? lab[2] || "" : line).trim();
    if (!value) continue;
    const model = /^(\S+\/\S+)(?:\s{2,}(.*))?$/.exec(value);
    const more = /^… (\d+) more$/.exec(value);
    if (!lab && model) out.models.push(model[2] ? { id: model[1], name: model[2] } : { id: model[1] });
    else if (!lab && more) out.moreModels = Number(more[1]);
    else if (label === "models" && lab) {
      const s = /(\d+) exposed of (\d+)(?: from (\S+))?(?: · fetched (.+))?/.exec(value);
      if (s)
        out.summary = {
          exposed: Number(s[1]),
          listed: Number(s[2]),
          ...(s[3] ? { from: s[3] } : {}),
          ...(s[4] ? { fetched: s[4].trim() } : {}),
        };
      else out.fields.push([label, value]);
    } else if (label === "not shown" && lab) {
      const [names = "", ...why] = value.split(" · ");
      const m = /^(.*?)(?:\s*… (\d+) more)?$/.exec(names.trim());
      out.hidden = {
        models: (m?.[1] || "")
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean),
        more: Number(m?.[2] || 0),
        why: why.map((x) => x.trim()).filter(Boolean),
      };
    } else out.fields.push([label, value]);
  }
  return out;
}

/** A setting's lines without the provider's name before each, which every line of a provider-wide setting repeats. */
export function settingLines(lines: readonly string[], name: string): string[] {
  const lead = `${name} · `;
  return lines.map((l) => l.trim()).map((l) => (l.startsWith(lead) ? l.slice(lead.length) : l));
}

/** The routing groups `magpie groups` lists (parseGroups) that have models of `pid`, with those members. */
export function groupsWith(text: string, pid: string): { group: string; routing: string; members: CliGroupMember[] }[] {
  return parseGroups(text).groups.flatMap((g) => {
    const members = g.members.filter((m) => m.model.startsWith(`${pid}/`));
    return members.length ? [{ group: `group/${g.id}`, routing: g.routing, members }] : [];
  });
}

/** The fields of a provider in magpie's management API that are passed on; the rest may hold its keys. */
interface AdminProvider {
  id: string;
  name?: string;
  preset?: string;
  off?: boolean;
  ready?: boolean;
  routing?: string;
  fallback?: string[];
  maxConcurrency?: number;
  patience?: unknown;
  models?: (string | { id?: string })[];
}

function adminFacts(p: AdminProvider) {
  const models = (p.models || []).flatMap((m) => {
    const id = typeof m === "string" ? m : m?.id;
    return id ? [{ id }] : [];
  });
  return maskDeep({
    id: p.id,
    name: p.name || p.id,
    ...(p.preset ? { preset: p.preset } : {}),
    on: !p.off,
    ...(typeof p.ready === "boolean" ? { ready: p.ready } : {}),
    routing: p.routing || "smart",
    fallback: p.fallback?.length ? p.fallback : [],
    ...(p.maxConcurrency ? { maxConcurrency: p.maxConcurrency } : {}),
    ...(typeof p.patience === "string" && p.patience ? { patience: p.patience } : {}),
    models,
  });
}

async function adminProviders(magpie: Magpie): Promise<AdminProvider[] | { error: string }> {
  try {
    const { providers = [] } = await magpie.adminRead<{ providers?: AdminProvider[] }>("providers");
    return providers;
  } catch (e) {
    return { error: safeErrorMessage(e) };
  }
}

/**
 * Shortens `res` by the reducers in order until its JSON fits RESULT_CHARS; each that changes it notes what it left
 * out in `res.leftOut`.
 */
function fit<R extends { leftOut?: string[] }>(res: R, reducers: ((r: R) => string | null)[]): R {
  for (const reduce of reducers) {
    if (JSON.stringify(res).length <= RESULT_CHARS) break;
    const note = reduce(res);
    if (note) res.leftOut = [...(res.leftOut || []), note];
  }
  return res;
}

const SERVED_NOTE =
  "inGatewayList: the model is in the gateway's /v1/models list now. A model missing from it is not removed: its provider may be switched off or the model disabled (why says so), or magpie offers it only to some agents (inspect_models what=visibility) or through routing groups. A model the vendor no longer lists is in neither models.list nor models.hidden.";
const SETTINGS_NOTE =
  "routingSettings are magpie's own words per setting: account-cap and pool decide whether a subscription account takes part in routing and up to what share of its windows; spend-cap caps an API key's spend (the way to cap traffic that uses no gateway key); rpm, sessions, queue, first-token, at-once and account-concurrency hold or move requests; quota-rest and rest-cap say how long a failing or used-up account sits out. notApplicable says which settings this kind of provider has not.";

interface ProviderListResult {
  providers: unknown[];
  source: string;
  note: string;
  error?: string;
  leftOut?: string[];
}

interface ProviderDetailResult {
  provider: Record<string, unknown>;
  endpoints?: Record<string, string>;
  info?: Record<string, string | string[]>;
  models?: Record<string, unknown>;
  inGroups?: { group: string; routing: string; members: CliGroupMember[] }[];
  routingSettings?: Record<string, string[]>;
  notApplicable?: Record<string, string>;
  recentHour?: Record<string, unknown>;
  coolingAccounts?: Record<string, string>;
  notes: string[];
  leftOut?: string[];
}

type ProviderResult = ProviderListResult | ProviderDetailResult;

async function providerList(ctx: ToolContext): Promise<ProviderListResult> {
  const { magpie, bin } = ctx;
  const admin = magpie.hasAdmin ? await adminProviders(magpie) : null;
  const listed = canCli(ctx) ? listedProviders(textOf(await cliLines(bin, ["providers"]))) : [];
  const fromAdmin = Array.isArray(admin) ? admin : [];
  const ids = [...new Set([...listed.map((p) => p.id), ...fromAdmin.map((p) => p.id)])];
  const providers = ids.map((id) => {
    const cli = listed.find((p) => p.id === id);
    const api = fromAdmin.find((p) => p.id === id);
    const facts = api ? adminFacts(api) : null;
    return {
      ...(cli ?? { id, name: facts?.name || id, on: facts?.on ?? true, state: facts?.on === false ? "off" : "on" }),
      ...(facts
        ? {
            ...(facts.ready !== undefined ? { ready: facts.ready } : {}),
            routing: facts.routing,
            ...(facts.fallback.length ? { fallback: facts.fallback } : {}),
            ...(cli ? {} : { exposedModels: facts.models.length }),
          }
        : {}),
    };
  });
  const source = [listed.length ? "magpie providers (CLI)" : "", fromAdmin.length ? "management API" : ""]
    .filter(Boolean)
    .join(" + ");
  const res: ProviderListResult = {
    providers,
    source: source || "none",
    note: "Give `provider` for one provider's endpoints, models and whether each is in the gateway's model list, the routing groups it is in, its per-account routing settings and its last hour of traffic. state is on, or why requests don't use it (switched off: kept, but no agent or request uses it).",
  };
  if (!providers.length)
    res.error =
      admin && !Array.isArray(admin)
        ? admin.error
        : "Providers can't be read here: the plugin has no admin key and the magpie CLI cannot run here.";
  return fit(res, [
    (r) => {
      const n = r.providers.length - 30;
      if (n <= 0) return null;
      r.providers = r.providers.slice(0, 30);
      return `${n} more providers`;
    },
  ]);
}

async function providerDetail(
  pid: string,
  ctx: ToolContext,
  allModels: boolean,
): Promise<ProviderDetailResult | ToolError> {
  const { magpie, bin, ledger } = ctx;
  const cli = canCli(ctx);
  const [admin, show, groups, disabled, served] = await Promise.all([
    magpie.hasAdmin ? adminProviders(magpie) : Promise.resolve(null),
    cli ? cliLines(bin, ["provider", "show", pid]) : Promise.resolve(null),
    cli ? cliLines(bin, ["groups"]) : Promise.resolve(null),
    cli ? cliLines(bin, ["model", "disabled"]) : Promise.resolve(null),
    magpie.models().then(
      (ids) => new Set(ids),
      () => null,
    ),
  ]);
  const api = Array.isArray(admin) ? admin.find((p) => p.id === pid) : undefined;
  const shown = show && "lines" in show ? parseProviderShow(show.lines.join("\n")) : null;
  if (!api && !shown) {
    if (show && "err" in show) return { error: show.err };
    if (admin && !Array.isArray(admin)) return { error: admin.error };
    if (!cli && !magpie.hasAdmin)
      return {
        error:
          "Providers can't be read here: the plugin has no admin key and the magpie CLI cannot run here. Ask the user to add an admin key in Insights' settings.",
      };
    return { error: `No provider "${pid}". Call inspect_provider without provider to list them.` };
  }
  const facts = api ? adminFacts(api) : null;
  const name = shown?.name || facts?.name || pid;
  const listed = cli ? listedProviders(textOf(await cliLines(bin, ["providers"]))).find((p) => p.id === pid) : null;
  const on = listed ? listed.on : (facts?.on ?? true);
  const res: ProviderDetailResult = {
    provider: {
      id: pid,
      name,
      on,
      state: listed?.state ?? (on ? "on" : "off"),
      ...(facts
        ? {
            ...(facts.ready !== undefined ? { ready: facts.ready } : {}),
            routing: facts.routing,
            fallback: facts.fallback,
            ...(facts.maxConcurrency ? { maxConcurrency: facts.maxConcurrency } : {}),
            ...(facts.patience ? { patience: facts.patience } : {}),
          }
        : {}),
    },
    notes: [SERVED_NOTE],
  };
  const leftOut = new Set<string>();
  if (shown) {
    const endpoints: Record<string, string> = {};
    const info: Record<string, string | string[]> = {};
    for (const [label, value] of shown.fields) {
      if (ENDPOINT_LABELS.has(label)) endpoints[label] = safeUrl(value);
      else if (INFO_LABELS.has(label)) {
        const v = maskKeys(value);
        const had = info[label];
        info[label] = had === undefined ? v : [...(Array.isArray(had) ? had : [had]), v];
      } else leftOut.add(label);
    }
    if (Object.keys(endpoints).length) res.endpoints = endpoints;
    if (Object.keys(info).length) res.info = info;
  }
  // Exposed models: the CLI view names its first dozen with their names; the management API lists every id.
  const disabledList = disabled && "lines" in disabled ? parseDisabled(disabled.lines.join("\n")) : [];
  const exposed: { id: string; name?: string }[] = shown?.models.length
    ? [...shown.models]
    : (facts?.models || []).map((m) => ({ id: m.id }));
  if (shown && served) {
    // The gateway's list names every exposed model of a provider that is on, so it fills in those the view cut.
    for (const id of served) if (id.startsWith(`${pid}/`) && !exposed.some((m) => m.id === id)) exposed.push({ id });
  }
  const whyNot = (id: string): string | undefined => {
    const entry = disabledList.find((d) => disabledBy(d, id));
    if (entry) return `disabled in magpie (matches "${entry}")`;
    return on ? undefined : `provider ${listed?.state || "switched off"}`;
  };
  const cap = allModels ? 150 : 25;
  const modelRows = exposed.map((m) => {
    const inList = served ? served.has(m.id) : null;
    const why = inList === false ? whyNot(m.id) : undefined;
    return { ...m, ...(inList !== null ? { inGatewayList: inList } : {}), ...(why ? { why } : {}) };
  });
  const totalExposed = Math.max(shown?.summary?.exposed ?? 0, exposed.length);
  res.models = {
    exposed: totalExposed,
    ...(shown?.summary ? { listedByVendor: shown.summary.listed } : {}),
    ...(shown?.summary?.from ? { from: shown.summary.from } : {}),
    ...(shown?.summary?.fetched ? { fetched: shown.summary.fetched } : {}),
    ...(served ? { inGatewayList: modelRows.filter((m) => m.inGatewayList).length } : {}),
    list: modelRows.slice(0, cap),
    ...(totalExposed > Math.min(modelRows.length, cap)
      ? { unlisted: totalExposed - Math.min(modelRows.length, cap) }
      : {}),
    ...(shown?.hidden ? { hidden: shown.hidden } : {}),
  };
  if (totalExposed > cap && !allModels) res.notes.push("Call again with models: true for up to 150 exposed models.");
  if (groups && "lines" in groups) {
    const inGroups = groupsWith(groups.lines.join("\n"), pid);
    if (inGroups.length) res.inGroups = inGroups;
  }
  if (cli && shown) {
    const reads = await limited(
      PROVIDER_SETTINGS.map((s) => () => cliLines(bin, ["provider", s, pid])),
      6,
    );
    const settings: Record<string, string[]> = {};
    const notApplicable: Record<string, string> = {};
    PROVIDER_SETTINGS.forEach((s, i) => {
      const r = reads[i];
      if ("err" in r) notApplicable[s] = r.err;
      else {
        const lines = settingLines(r.lines, name).map((l) => maskKeys(l));
        settings[s] = lines.length > 12 ? [...lines.slice(0, 12), `… ${lines.length - 12} more lines`] : lines;
      }
    });
    res.routingSettings = settings;
    if (Object.keys(notApplicable).length) res.notApplicable = notApplicable;
    res.notes.push(SETTINGS_NOTE);
  } else
    res.notes.push(
      "Per-account routing settings (account-cap, pool, spend-cap, weights, rpm, sessions, first-token, rests), endpoints and fetch times come from the local magpie CLI, which cannot run here.",
    );
  try {
    const vctx = await viewContext({ period: "1h", provider: pid }, ctx);
    const [ov, an, names] = await Promise.all([usage(vctx), anomalies(vctx), currentNames(magpie)]);
    res.recentHour = {
      requests: ov.kpi.calls,
      failedRequests: ov.kpi.errors,
      failureRatePct: pctNum(ov.kpi.failureRate),
      costUsd: round(ov.kpi.cost, 2),
      failureCauses: an.causes.slice(0, 3).map((g) => causeForAi(g, an.now.open, names)),
    };
  } catch {
    leftOut.add("recent traffic (the usage records couldn't be read)");
  }
  const tr = await fetchTrace(magpie, ledger).catch(() => null);
  if (tr) {
    const cooling: Record<string, string> = {};
    for (const [k, until] of Object.entries(activeCooldowns(tr.lifted)))
      if (k.startsWith(`${pid}@`)) cooling[k.slice(pid.length + 1)] = until;
    if (Object.keys(cooling).length) res.coolingAccounts = cooling;
  }
  if (leftOut.size) res.leftOut = [...leftOut].map((l) => (l.includes(" ") && l.includes("(") ? l : `field ${l}`));
  const list = () => (res.models?.list as unknown[] | undefined) ?? [];
  return fit(res, [
    (r) => {
      const keep = 20;
      if (list().length <= keep || !r.models) return null;
      const cut = list().length - keep;
      r.models.list = list().slice(0, keep);
      return `${cut} exposed models (call with models: true and nothing else needed)`;
    },
    (r) => {
      if (!r.recentHour?.failureCauses) return null;
      r.recentHour.failureCauses = (r.recentHour.failureCauses as unknown[]).slice(0, 1);
      return "failure causes after the first";
    },
    (r) => {
      if (!r.routingSettings) return null;
      for (const k of Object.keys(r.routingSettings)) r.routingSettings[k] = r.routingSettings[k].slice(0, 4);
      return "routing setting lines after the fourth of each";
    },
    (r) => {
      if (!r.models) return null;
      r.models.list = list().slice(0, 8);
      return "exposed models after the eighth";
    },
  ]);
}

export const inspectProvider = defineReadTool({
  name: "inspect_provider",
  kind: "read",
  label: msg("Read a provider's state, models and routing settings"),
  schema: toolSchema(
    "inspect_provider",
    "Read magpie's providers. Without provider: every provider with on/off state, signed-in account, exposed model count and fetch time. With provider: whether it is on or switched off (switched off means kept but unused, not down), its endpoints (no keys), its exposed models with whether each is in the gateway's model list and why not when known, the models it hides and why, when its list was fetched, the routing groups it is in, every per-account routing and limit setting (account-cap, pool, spend-cap, account-weight, account-concurrency, rpm, sessions, queue, first-token, at-once, quota-rest, rest-cap, key-rate, key-balance, account-models, refresh), its accounts cooling down, and its last hour of requests and failure causes. Use it to tell a provider that is down from one that is off, whether a model is really gone, and whether an account takes part in routing.",
    {
      type: "object",
      properties: {
        provider: { type: "string", description: "Provider id, such as codex or nomi-1; omit to list every provider" },
        models: {
          type: "boolean",
          description: "With provider: list up to 150 exposed models instead of 25 (default false)",
        },
      },
    },
  ),
  async execute(args, ctx): Promise<ProviderResult | ToolError> {
    const pid = String(args.provider ?? "").trim();
    if (!pid) return providerList(ctx);
    if (!PROVIDER_ID.test(pid)) return { error: `Invalid provider id: ${pid}` };
    return providerDetail(pid, ctx, args.models === true);
  },
  summarize: (res) => {
    if ("providers" in res) return t("{n} {n:provider|providers}", { n: res.providers.length });
    const p = res.provider;
    return t("{provider} · {state}", {
      provider: String(p.name ?? p.id),
      state: p.on ? t("On") : t("Off"),
    });
  },
});

/* ------------------------------ inspect_models ------------------------------ */

/** A model of the gateway's /v1/models, in the fields the assistant is given; prices in USD per 1M tokens. */
export interface CatalogModel {
  id: string;
  name?: string;
  context?: number;
  maxOutput?: number;
  vision?: boolean;
  levels?: string;
  /** Input, output, cache read, cache write. */
  price?: (number | null)[];
}

const perMillion = (v: unknown): number | null => {
  const n = Number(v);
  return v === undefined || v === null || v === "" || !Number.isFinite(n) ? null : round(n * 1e6, 4);
};

/** A /v1/models entry as a CatalogModel; null without an id. */
export function catalogModel(m: unknown): CatalogModel | null {
  if (!m || typeof m !== "object") return null;
  const r = m as Record<string, unknown>;
  if (typeof r.id !== "string" || !r.id) return null;
  const num = (v: unknown) => (typeof v === "number" && v > 0 ? v : undefined);
  const modalities = r.modalities as { input?: unknown } | undefined;
  const pricing = r.pricing as Record<string, unknown> | undefined;
  const levels = Array.isArray(r.reasoning_levels) ? r.reasoning_levels.filter((x) => typeof x === "string") : [];
  const name = typeof r.display_name === "string" ? r.display_name : undefined;
  const price = pricing
    ? [pricing.prompt, pricing.completion, pricing.input_cache_read, pricing.input_cache_write].map(perMillion)
    : null;
  return {
    id: r.id,
    ...(name && name !== r.id ? { name } : {}),
    ...(num(r.context_length) ? { context: num(r.context_length) } : {}),
    ...(num(r.max_output_tokens) ? { maxOutput: num(r.max_output_tokens) } : {}),
    ...(Array.isArray(modalities?.input) ? { vision: modalities.input.includes("image") } : {}),
    ...(levels.length ? { levels: levels.join(",") } : {}),
    ...(price?.some((p) => p !== null) ? { price } : {}),
  };
}

/** The gateway's /v1/models with what each model takes, as an agent is told; sent with the key as views send it. */
async function readCatalog(magpie: Magpie): Promise<CatalogModel[]> {
  const headers: Record<string, string> = { Accept: "application/json" };
  // The key goes only to a remote magpie, as Magpie's own reads of /v1/models send it.
  if (magpie.remote && magpie.key) headers.Authorization = `Bearer ${magpie.key}`;
  const { status, text } = await magpie.httpGet(`${magpie.base}/v1/models`, headers, 15000);
  if (status !== 200) throw new Error(`/v1/models answered HTTP ${status}`);
  const body = JSON.parse(text) as { data?: unknown[] };
  return (body.data || []).flatMap((m) => {
    const c = catalogModel(m);
    return c ? [c] : [];
  });
}

/**
 * The catalog ids `ref` names: itself, each id that ends in "/<ref>", else each id with `ref` in it; a ref with a
 * provider that the catalog lacks is kept as given, as magpie's commands take it.
 */
export function resolveModel(ref: string, ids: readonly string[]): string[] {
  if (ids.includes(ref)) return [ref];
  const hits = ids.filter((id) => id.endsWith(`/${ref}`));
  if (hits.length) return hits;
  if (ref.includes("/")) return [ref];
  const lower = ref.toLowerCase();
  return ids.filter((id) => id.toLowerCase().includes(lower));
}

/** `magpie models <agent>`: the model ids it is shown, and its lines saying why others are not. */
export function parseAgentModels(text: string): { shown: string[]; why: string[] } {
  const shown: string[] = [];
  const why: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || /^https?:\/\//.test(line)) continue;
    const first = line.split(/\s+/)[0];
    if (first.includes("/") && /^\S+\s{2,}/.test(line)) shown.push(first);
    else if (/\s/.test(line) && !/^[A-Z][\w.() -]*$/.test(line)) why.push(line);
    else if (/\b(shown|taken out|picked|narrow)/.test(line)) why.push(line);
  }
  return { shown, why };
}

const CONTEXT_NOTE =
  "A context window is how long a request agents are told a model takes: magpie model spec/context (a model, or provider/* for all of a provider's), a group's context, an agent's model window, and model context-cap over them. Compaction is where an agent compacts a long conversation: a group's compact, model compact (Long conversations) and an agent's compact-pct. They are separate settings: changing compaction does not change the window.";
const PRICE_NOTE =
  "Prices are USD per 1M tokens [input, output, cache read, cache write]. magpie prices each request by the model id it was made under: a price you set for the model, else one set for every model of its provider (provider/*), else one for the model from any provider (*/model), else the vendor's list or models.dev; a remote magpie provider counts what that magpie counts. A provider's key-rate or endpoint-rate (inspect_provider) multiplies it, a 1-hour cache write costs more than a 5-minute one, and a price tier applies to the whole request above its size. So one session can show different costs in the provider's bill, magpie's usage and a client's own estimate.";

interface ModelsResult {
  what: string;
  models?: CatalogModel[];
  total?: number;
  agent?: string;
  shown?: string[];
  why?: string[];
  model?: Record<string, unknown>;
  settings?: Record<string, unknown>;
  lists?: Record<string, string[]>;
  disabled?: string[];
  priceUnit?: string;
  notes: string[];
  leftOut?: string[];
  error?: string;
}

const WHATS = ["catalog", "visibility", "settings", "prices", "disabled"] as const;

/** Lines of one model's own reads, by what each says. */
async function modelReads(bin: string, id: string, kinds: readonly string[]): Promise<Record<string, string[]>> {
  const bare = id.slice(id.lastIndexOf("/") + 1);
  const argsOf: Record<string, string[]> = {
    spec: ["model", "spec", id],
    price: ["model", "price", id],
    context: ["model", "context", id],
    output: ["model", "output", id],
    efforts: ["model", "efforts", id],
    name: ["model", "name", id],
    alias: ["model", "alias", bare],
  };
  const reads = await limited(
    kinds.map((k) => () => cliLines(bin, argsOf[k])),
    6,
  );
  const out: Record<string, string[]> = {};
  kinds.forEach((k, i) => {
    const r = reads[i];
    out[k] = "lines" in r ? r.lines.map((l) => maskKeys(l.trim())) : [`not readable: ${r.err}`];
  });
  return out;
}

async function inspectModels(args: Record<string, unknown>, ctx: ToolContext): Promise<ModelsResult | ToolError> {
  const { magpie, bin } = ctx;
  const ref = String(args.model ?? "").trim();
  const agent = String(args.agent ?? "")
    .trim()
    .toLowerCase();
  if (ref && (!MODEL_REF.test(ref) || ref.length > 200)) return { error: `Invalid model: ${ref}` };
  if (agent && !AGENT_ID.test(agent)) return { error: `Invalid agent: ${agent}` };
  const asked = String(args.what ?? "").trim();
  if (asked && !(WHATS as readonly string[]).includes(asked))
    return { error: `Unknown what: ${asked}. Use one of: ${WHATS.join(", ")}` };
  let what = asked || "catalog";
  if (!asked && agent) what = "visibility";
  else if (!asked && ref) what = "settings";
  const cli = canCli(ctx);
  const needsCli =
    "This part is read with the local magpie CLI, which cannot run here (magpie is on another computer).";
  let catalog: CatalogModel[] | null = null;
  let catalogError = "";
  try {
    catalog = await readCatalog(magpie);
  } catch (e) {
    catalogError = safeErrorMessage(e);
  }
  const ids = catalog?.map((m) => m.id) ?? [];
  const res: ModelsResult = { what, notes: [] };
  if (what === "catalog") {
    if (!catalog) return { error: catalogError || "The gateway's model list couldn't be read" };
    const lower = ref.toLowerCase();
    const picked = ref
      ? catalog.filter((m) =>
          ref.includes("*")
            ? globRe(ref).test(m.id)
            : m.id.toLowerCase().includes(lower) || m.name?.toLowerCase().includes(lower),
        )
      : catalog;
    res.total = picked.length;
    res.priceUnit = "USD per 1M tokens: [input, output, cache read, cache write]";
    res.models = [];
    let size = 0;
    for (const m of picked) {
      size += JSON.stringify(m).length + 1;
      if (size > RESULT_CHARS - 3000) break;
      res.models.push(m);
    }
    if (res.models.length < picked.length)
      res.leftOut = [`${picked.length - res.models.length} models: give model (a part of the id, or a glob) to narrow`];
    res.notes.push(
      "The gateway's model list: what agents and gateway keys can ask for now (a provider switched off, a model not exposed or disabled is not in it). context is the window agents are told.",
      CONTEXT_NOTE,
    );
    return res;
  }
  if (what === "disabled") {
    if (!cli) return { error: needsCli };
    const r = await cliLines(bin, ["model", "disabled"]);
    if ("err" in r) return { error: r.err };
    res.disabled = parseDisabled(r.lines.join("\n"));
    res.lists = { "model disabled": r.lines.slice(0, 40) };
    res.notes.push(
      "A disabled model leaves every list and routing group, and the gateway refuses it on every route (403).",
    );
    return res;
  }
  if (what === "visibility") {
    if (!cli) return { error: needsCli };
    if (!agent) {
      const r = await cliLines(bin, ["visible"]);
      if ("err" in r) return { error: r.err };
      res.lists = { visible: r.lines.slice(0, 60) };
      res.notes.push("Give agent for the models one agent is shown and why the others are not.");
      return res;
    }
    const [r, vis, disabled, providers] = await Promise.all([
      cliLines(bin, ["models", agent]),
      cliLines(bin, ["visible"]),
      cliLines(bin, ["model", "disabled"]),
      cliLines(bin, ["providers"]),
    ]);
    if ("err" in r) return { error: r.err };
    const { shown, why } = parseAgentModels(r.lines.join("\n"));
    res.agent = agent;
    res.why = why.map((l) => maskKeys(l));
    const visLine = "lines" in vis ? vis.lines.filter((l) => l.trim().split(/\s+/)[0] === agent) : [];
    if (visLine.length) res.why.push(...visLine.map((l) => l.trim()));
    if (ref) {
      const targets = resolveModel(ref, [...new Set([...ids, ...shown])]);
      const disabledList = "lines" in disabled ? parseDisabled(disabled.lines.join("\n")) : [];
      const listed = listedProviders(textOf(providers));
      res.model = {
        asked: ref,
        matches: targets.slice(0, 6).map((id) => {
          const provider = listed.find((p) => id.startsWith(`${p.id}/`));
          const entry = disabledList.find((d) => disabledBy(d, id));
          return {
            id,
            shownToAgent: shown.includes(id),
            inGatewayList: catalog ? ids.includes(id) : null,
            ...(provider ? { provider: provider.id, providerState: provider.state } : {}),
            ...(entry ? { disabledBy: entry } : {}),
          };
        }),
      };
      if (!targets.length) res.notes.push(`No model id in the gateway's list or the agent's list has "${ref}" in it.`);
    }
    res.shown = shown.length > 120 ? shown.slice(0, 120) : shown;
    if (shown.length > 120) res.leftOut = [`${shown.length - 120} models the agent is shown`];
    res.notes.push(
      "why: magpie's own lines on what the agent is shown and how it is narrowed. A model kept from an agent's list still answers when the agent asks for it by name; a model not in the gateway's list is off for everyone (provider switched off, not exposed, or disabled).",
    );
    return res;
  }
  // settings and prices
  if (!cli) {
    if (what === "prices" && catalog) {
      res.models = ref
        ? catalog.filter((m) => resolveModel(ref, ids).includes(m.id))
        : catalog.filter((m) => m.price).slice(0, 40);
      res.priceUnit = "USD per 1M tokens: [input, output, cache read, cache write]";
      res.notes.push(PRICE_NOTE, `Prices you set are listed with the local magpie CLI. ${needsCli}`);
      return res;
    }
    return { error: needsCli };
  }
  const targets = ref ? resolveModel(ref, ids).slice(0, 3) : [];
  if (ref && !targets.length)
    res.notes.push(
      `No model in the gateway's list has "${ref}" in its id; give it as provider/model to read its settings.`,
    );
  if (what === "prices") {
    const [own, perModel] = await Promise.all([
      cliLines(bin, ["model", "prices"]),
      // A group's price is its members'; the catalog shows the one agents are told.
      Promise.all(targets.map((id) => (id.startsWith("group/") ? { price: [] } : modelReads(bin, id, ["price"])))),
    ]);
    res.lists = { "model prices": "lines" in own ? own.lines.slice(0, 40) : [own.err] };
    if (targets.length)
      res.settings = Object.fromEntries(
        targets.map((id, i) => [
          id,
          {
            ...(perModel[i].price.length ? { magpie: perModel[i].price } : {}),
            catalogPrice: catalog?.find((m) => m.id === id)?.price ?? null,
          },
        ]),
      );
    res.priceUnit = "USD per 1M tokens: [input, output, cache read, cache write]";
    res.notes.push(PRICE_NOTE);
    return res;
  }
  if (!targets.length) {
    const kinds = ["specs", "prices", "aliases", "names", "ids", "wires", "apis", "compact", "context-cap", "suffix"];
    const reads = await limited(
      kinds.map((k) => () => cliLines(bin, ["model", k])),
      5,
    );
    res.lists = Object.fromEntries(
      kinds.map((k, i) => {
        const r = reads[i];
        return [`model ${k}`, "lines" in r ? r.lines.slice(0, 20).map((l) => maskKeys(l)) : [`not readable: ${r.err}`]];
      }),
    );
    res.notes.push(
      "Give model for one model's spec, price, context, output, reasoning levels, name and alias.",
      CONTEXT_NOTE,
    );
    return res;
  }
  const settings: Record<string, unknown> = {};
  for (const id of targets) {
    if (id.startsWith("group/")) {
      const g = await cliLines(bin, ["group", "show", id.slice("group/".length)]);
      settings[id] = {
        group: "lines" in g ? g.lines.slice(0, 30).map((l) => l.trim()) : [`not readable: ${g.err}`],
        catalog: catalog?.find((m) => m.id === id) ?? null,
      };
      continue;
    }
    settings[id] = {
      ...(await modelReads(bin, id, ["spec", "context", "output", "efforts", "price", "name", "alias"])),
      catalog: catalog?.find((m) => m.id === id) ?? null,
    };
  }
  const globalReads: string[][] = [
    ["model", "compact"],
    ["model", "context-cap"],
  ];
  if (agent) {
    globalReads.push(["model", "window", agent]);
    if (COMPACT_PCT_AGENTS.has(agent)) globalReads.push(["model", "compact-pct", agent]);
    if (COMPACT_AGENTS.has(agent)) globalReads.push(["model", "compact", agent]);
  }
  const globals = await Promise.all(globalReads.map((a) => cliLines(bin, a)));
  res.lists = Object.fromEntries(
    globalReads.map((a, i) => {
      const n = a.join(" ");
      const r = globals[i];
      return [n, "lines" in r ? r.lines.slice(0, 10) : [`not readable: ${r.err}`]];
    }),
  );
  res.settings = settings;
  res.notes.push(
    "Each setting says where its value comes from: yours for this model, yours for every model of its provider, or the vendor's list / models.dev.",
    CONTEXT_NOTE,
  );
  return fit(res, [
    (r) => {
      if (!r.lists) return null;
      r.lists = Object.fromEntries(Object.entries(r.lists).map(([k, v]) => [k, v.slice(0, 3)]));
      return "lines of the global settings after the third";
    },
  ]);
}

export const inspectModelsTool = defineReadTool({
  name: "inspect_models",
  kind: "read",
  label: msg("Read models, prices and context windows"),
  schema: toolSchema(
    "inspect_models",
    "Read magpie's models. what=catalog (default without model or agent): the gateway's model list with each model's context window, max output, vision, reasoning levels and price. what=visibility: the models an agent is shown and magpie's reasons the others are not; with model, whether that model is shown, in the gateway's list, its provider's state and whether it is disabled. what=settings (default with model): a model's spec, context, output, reasoning levels, price, name and usage alias, each with where its value comes from, plus the compaction and context-cap switches (and with agent, its window and compact-pct); a group/<id> shows the group. what=prices: the prices you set, one model's price, and why cost figures can differ. what=disabled: the disabled list. Context window and compaction are separate settings.",
    {
      type: "object",
      properties: {
        what: { type: "string", enum: [...WHATS] },
        model: {
          type: "string",
          description:
            "A model as provider/model, a bare model id (every provider's), group/<id>, or for catalog a part of the id or a glob such as *opus*",
        },
        agent: { type: "string", description: "An agent id such as claude or codex, for visibility or its window" },
      },
    },
  ),
  execute: inspectModels,
  summarize: (res) => {
    if (res.what === "catalog") return t("{n} {n:model|models}", { n: res.total ?? res.models?.length ?? 0 });
    if (res.what === "visibility" && res.agent)
      return t("{agent} is shown {n} {n:model|models}", { agent: res.agent, n: res.shown?.length ?? 0 });
    if (res.what === "disabled") return t("{n} disabled model {n:rule|rules}", { n: res.disabled?.length ?? 0 });
    return t("Model settings read");
  },
});

/** In the order of the schemas sent to the model, after READ_TOOL_SPECS. */
export const CATALOG_READ_TOOL_SPECS: readonly ReadToolSpec[] = [inspectProvider, inspectModelsTool];
