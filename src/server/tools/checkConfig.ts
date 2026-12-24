// Looks through magpie's configuration for what points at something switched off or gone, and for what is no longer
// used. The checks are fixed ones over what magpie lists; none asks a provider or a model anything.
import { DAY } from "../../shared/constants.ts";
import { msg, t } from "../../shared/i18n.ts";
import type { LedgerReader, RowTable } from "../ledger.ts";
import { isFailed, isProbe, isRejected } from "../stats.ts";
import { safeErrorMessage } from "../util.ts";
import type { AgentRow } from "./agents.ts";
import { canRunCli, runMagpieCli } from "./cli.ts";
import { cliGatewayKeys, parseAgents, parseGroups } from "./configCli.ts";
import { type ProviderFacts, readProviders, SWITCHED_OFF } from "./providers.ts";
import { defineReadTool } from "./read.ts";
import { globRe } from "./readCatalog.ts";
import { type ToolContext, toolSchema } from "./types.ts";

export interface Member {
  model: string;
  /** Why magpie does not serve it, in its words. */
  notServed?: string;
}

export interface GroupFacts {
  id: string;
  members: Member[];
  /** magpie says that none of its members is ready. */
  notReady: boolean;
  usedBy?: string;
}

export interface KeyFacts {
  id: string;
  name: string;
  on: boolean;
  /** The models and patterns it may use; empty for all. */
  models: string[];
}

/** What the checks read; a part that could not be read is null, and its checks are left out. */
export interface ConfigFacts {
  providers: ProviderFacts[] | null;
  groups: GroupFacts[] | null;
  keys: KeyFacts[] | null;
  agents: AgentRow[] | null;
  /** The ids of the gateway's model list. */
  models: string[] | null;
}

export interface ConfigFinding {
  kind: "group" | "agent" | "key" | "provider";
  /** What it is about, as magpie's commands name it. */
  what: string;
  problem: string;
  /** Each part of it that points at something off or gone, with why. */
  broken?: string[];
  usedBy?: string;
  /** The last 7 days' requests that asked for it or were made with it. */
  requests7d: number;
  failed7d: number;
}

interface Count {
  n: number;
  failed: number;
}

/** The last days' requests by what they asked for, their key and their provider. */
export interface Traffic {
  /** By model id in lower case, over 7 days. */
  asked: Map<string, Count>;
  /** By id, over 7 days. */
  keys: Map<string, Count>;
  providers: Map<string, Count>;
  /** The keys and providers with a request in the last `days` days. */
  usedKeys: Set<string>;
  usedProviders: Set<string>;
  days: number;
}

/** Days without a request from which a key or a provider counts as unused, and the fewest that can tell. */
const UNUSED_DAYS = 30;
const LEAST_DAYS = 14;

function note(into: Map<string, Count>, id: string, n: number, failed: boolean): void {
  let c = into.get(id);
  if (!c) into.set(id, (c = { n: 0, failed: 0 }));
  c.n += n;
  if (failed) c.failed += n;
}

const askedId = (tb: RowTable, i: number): string =>
  (tb.req.at(i) || `${tb.provider.at(i)}/${tb.model.at(i)}`).toLowerCase();

/** Reads the traffic from the ledger; a request magpie refused counts as failed, as one of a group without members is. */
export function trafficOf(ledger: Pick<LedgerReader, "rowsFor" | "oldest">, now = Date.now()): Traffic {
  const out: Traffic = {
    asked: new Map(),
    keys: new Map(),
    providers: new Map(),
    usedKeys: new Set(),
    usedProviders: new Set(),
    days: Math.min(UNUSED_DAYS, Math.floor((now - Date.parse(ledger.oldest)) / DAY) || 0),
  };
  const start = now - UNUSED_DAYS * DAY;
  const tb = ledger.rowsFor([{ start, end: now }]);
  const week = now - 7 * DAY;
  for (let i = tb.lowerBound(start), to = tb.lowerBound(now); i < to; i++) {
    if (isProbe(tb, i)) continue;
    const key = tb.key.at(i);
    const provider = tb.provider.at(i);
    out.usedKeys.add(key);
    out.usedProviders.add(provider);
    // A try magpie handed on is of a request whose own row follows.
    if (tb.t[i] < week || tb.handedOn[i]) continue;
    const n = tb.weight(i);
    const failed = isFailed(tb, i) || isRejected(tb, i);
    note(out.asked, askedId(tb, i), n, failed);
    note(out.keys, key, n, failed);
    note(out.providers, provider, n, failed);
  }
  return out;
}

const NONE: Count = { n: 0, failed: 0 };
const met = (c: Count = NONE): Pick<ConfigFinding, "requests7d" | "failed7d"> => ({
  requests7d: c.n,
  failed7d: c.failed,
});

/** Why a group's member is not served, by the provider it names; "" when nothing says so. */
function whyNot({ model, notServed }: Member, facts: ConfigFacts): string {
  const slash = model.indexOf("/");
  const pid = model.slice(0, slash);
  if (pid === "group")
    return facts.groups?.some((g) => `group/${g.id}` === model) === false ? "there is no such group" : notServed || "";
  const p = facts.providers?.find((x) => x.id === pid);
  if (facts.providers && slash > 0 && !p) return `there is no provider ${pid}`;
  if (p && !p.on) return `${p.name} is ${p.state}`;
  if (notServed) return notServed;
  return p?.models && !p.models.includes(model) ? `${p.name} does not offer it: hidden there, or no longer listed` : "";
}

function groupFindings(facts: ConfigFacts, traffic: Traffic): ConfigFinding[] {
  return (facts.groups ?? []).flatMap((g) => {
    const broken = g.members.flatMap((m) => {
      const why = whyNot(m, facts);
      return why ? [`${m.model}: ${why}`] : [];
    });
    if (!broken.length && !g.notReady) return [];
    const left = g.members.length - broken.length;
    let problem = `members that get no request: ${broken.length} of ${g.members.length}; the others serve it`;
    if (!broken.length) problem = "magpie says none of its members is ready now, as while their accounts rest";
    else if (!left) problem = "none of its members can serve a request";
    return [
      {
        kind: "group" as const,
        what: `group/${g.id}`,
        problem,
        ...(broken.length ? { broken } : {}),
        ...(g.usedBy ? { usedBy: g.usedBy } : {}),
        ...met(traffic.asked.get(`group/${g.id}`.toLowerCase())),
      },
    ];
  });
}

/** Whether a model or pattern a key names is any of `ids`; null for one that cannot be read. */
function namesAny(entry: string, ids: readonly string[]): boolean | null {
  try {
    const re = entry.startsWith("re:") ? new RegExp(entry.slice(3), "i") : globRe(entry);
    return ids.some((id) => re.test(id));
  } catch {
    return null;
  }
}

function keyFindings({ keys, models }: ConfigFacts, traffic: Traffic): ConfigFinding[] {
  if (!models) return [];
  return (keys ?? []).flatMap((k) => {
    const gone = k.on ? k.models.filter((m) => namesAny(m, models) === false) : [];
    if (!gone.length) return [];
    return [
      {
        kind: "key" as const,
        what: `${k.name} (${k.id})`,
        problem:
          gone.length === k.models.length
            ? "the gateway lists none of the models it may use"
            : `the gateway lists nothing for ${gone.length} of the ${k.models.length} models or patterns it may use`,
        broken: gone,
        ...met(traffic.keys.get(k.id)),
      },
    ];
  });
}

/** The model ids of magpie's an agent's setting names: one with no provider before it is the agent's own. */
function agentModels(a: AgentRow, providers: ReadonlySet<string>): string[] {
  const ids = a.settings.flatMap((s) => {
    const value = s.slice(s.lastIndexOf(" ") + 1).replace(/\[\w+\]$/, "");
    if (value.startsWith("magpie/")) return [value.slice("magpie/".length)];
    return value.includes("/") && providers.has(value.slice(0, value.indexOf("/"))) ? [value] : [];
  });
  return [...new Set(ids)];
}

function agentFindings({ agents, models, providers }: ConfigFacts, traffic: Traffic): ConfigFinding[] {
  if (!models) return [];
  const known = new Set(["group", ...(providers ?? []).map((p) => p.id)]);
  const listed = (id: string): boolean => models.some((m) => m === id || (!id.includes("/") && m.endsWith(`/${id}`)));
  return (agents ?? []).flatMap((a) => {
    const gone = a.hidden ? [] : agentModels(a, known).filter((id) => !listed(id));
    const counts = gone.map((id) => traffic.asked.get(id.toLowerCase()) ?? NONE);
    if (!gone.length) return [];
    return [
      {
        kind: "agent" as const,
        what: a.agent,
        problem: "it is set to a model the gateway does not list",
        broken: gone,
        requests7d: counts.reduce((n, c) => n + c.n, 0),
        failed7d: counts.reduce((n, c) => n + c.failed, 0),
      },
    ];
  });
}

/** Providers that are meant to serve and cannot: one the user switched off, or keeps to its agent, is as they want it. */
function providerFindings({ providers, models }: ConfigFacts, traffic: Traffic): ConfigFinding[] {
  return (providers ?? []).flatMap((p) => {
    const cannot = !p.on && p.state !== SWITCHED_OFF && !p.state.startsWith("kept to ") ? p.state : "";
    const gone = p.on && models ? (p.fallback ?? []).filter((m) => m.includes("/") && !models.includes(m)) : [];
    if (!cannot && !gone.length) return [];
    return [
      {
        kind: "provider" as const,
        what: p.id,
        problem: cannot || "its fallback names models the gateway does not list",
        ...(gone.length ? { broken: gone } : {}),
        ...met(traffic.providers.get(p.id)),
      },
    ];
  });
}

/** What is wrong, first what the most requests failed of; and the enabled keys and providers that no request used for `traffic.days` days. */
export function checkConfig(
  facts: ConfigFacts,
  traffic: Traffic,
): { findings: ConfigFinding[]; unused?: { days: number; keys: string[]; providers: string[] } } {
  const findings = [
    ...groupFindings(facts, traffic),
    ...agentFindings(facts, traffic),
    ...keyFindings(facts, traffic),
    ...providerFindings(facts, traffic),
  ].sort((a, b) => b.failed7d - a.failed7d || b.requests7d - a.requests7d);
  if (traffic.days < LEAST_DAYS) return { findings };
  const keys = (facts.keys ?? []).filter((k) => k.on && !traffic.usedKeys.has(k.id)).map((k) => `${k.name} (${k.id})`);
  const providers = (facts.providers ?? []).filter((p) => p.on && !traffic.usedProviders.has(p.id)).map((p) => p.id);
  return { findings, unused: { days: traffic.days, keys, providers } };
}

/* ------------------------------ Reading ------------------------------ */

interface AdminGroup {
  id: string;
  members?: string[];
  ready?: boolean;
}

/** The routing groups: from the CLI, which says why a member is not served, else from the management API. */
async function readGroups({ magpie, bin }: ToolContext, cli: boolean): Promise<GroupFacts[] | null> {
  if (cli) {
    const r = await runMagpieCli(["groups"], { bin });
    if (r.ok)
      return parseGroups(r.stdout).groups.map(({ id, members, note: said = "", usedBy }) => ({
        id,
        members,
        notReady: /\bno member ready\b/.test(said),
        usedBy,
      }));
  }
  if (!magpie.hasAdmin) return null;
  const { groups = [] } = await magpie.adminRead<{ groups?: AdminGroup[] }>("routing-groups");
  return groups.map((g) => ({
    id: g.id.replace(/^group\//, ""),
    members: (g.members ?? []).map((model) => ({ model })),
    notReady: g.ready === false,
  }));
}

async function readKeys({ magpie, bin }: ToolContext, cli: boolean): Promise<KeyFacts[] | null> {
  if (magpie.hasAdmin) {
    const { keys = [] } = await magpie.gatewayKeys();
    return keys.map((k) => ({ id: k.id, name: k.name || k.id, on: !k.off, models: k.models ?? [] }));
  }
  const listed = cli ? await cliGatewayKeys(bin) : null;
  if (!listed?.keys) return null;
  return listed.keys.map(({ id, name = id, state = "", models = "all" }) => ({
    id,
    name,
    on: !/^(disabled|expired)\b/.test(state),
    models: models === "all" || models === "none" ? [] : models.split(","),
  }));
}

async function readAgents(bin: string): Promise<AgentRow[] | null> {
  const r = await runMagpieCli(["ls"], { bin });
  return r.ok ? parseAgents(r.stdout) : null;
}

interface CheckResult {
  findings: ConfigFinding[];
  unused?: { days: number; keys: string[]; providers: string[] };
  checked: string;
  notes?: string[];
}

const PARTS: Readonly<Record<keyof ConfigFacts, string>> = {
  providers: "providers",
  groups: "routing groups",
  keys: "gateway keys",
  agents: "agents",
  models: "the gateway's model list",
};

export const CHECK_CONFIG_TOOL = defineReadTool({
  name: "check_config",
  kind: "read",
  label: msg("Check the configuration for what is broken or unused"),
  schema: toolSchema(
    "check_config",
    "Check magpie's configuration as it is now, by fixed checks: routing group members whose provider is off, gone or does not offer them; agents, gateway keys and provider fallbacks set to models the gateway does not list; providers that cannot serve (signed out, no key); and enabled keys and providers no request used lately. Each finding has the last 7 days' requests that met it and how many failed, those with failures first. Use it for a checkup, for leftovers after a model or provider changed, or when the user asks what is wrong with or can be tidied in the configuration. No findings means these checks found nothing, not that every request succeeds.",
    { type: "object", properties: {} },
  ),
  async execute(_args, ctx): Promise<CheckResult> {
    const { magpie, bin, ledger } = ctx;
    const cli = canRunCli(ctx);
    const notes: string[] = [];
    const part = <T>(name: keyof ConfigFacts, read: Promise<T | null>): Promise<T | null> =>
      read.catch((e: unknown) => {
        notes.push(`${PARTS[name]} could not be read: ${safeErrorMessage(e)}`);
        return null;
      });
    const [providers, groups, keys, agents, models] = await Promise.all([
      part(
        "providers",
        readProviders(ctx).then((r) => {
          if (r.error) throw new Error(r.error);
          return r.providers;
        }),
      ),
      part("groups", readGroups(ctx, cli)),
      part("keys", readKeys(ctx, cli)),
      part("agents", cli ? readAgents(bin) : Promise.resolve(null)),
      part(
        "models",
        magpie.models().then((ids) => (ids.length ? ids : null)),
      ),
    ]);
    const facts: ConfigFacts = { providers, groups, keys, agents, models };
    const names = Object.keys(PARTS) as (keyof ConfigFacts)[];
    const left = names.filter((k) => facts[k] === null).map((k) => PARTS[k]);
    if (left.length)
      notes.push(
        `Not checked: ${left.join(", ")}. Without an admin key in Insights' settings, what the magpie CLI of this computer does not tell cannot be read.`,
      );
    return {
      ...checkConfig(facts, trafficOf(ledger)),
      checked: names
        .filter((k) => facts[k] !== null)
        .map((k) => `${PARTS[k]} (${facts[k]?.length})`)
        .join(", "),
      ...(notes.length ? { notes } : {}),
    };
  },
  summarize: ({ findings }) =>
    findings.length ? t("{n} {n:thing|things} to look at", { n: findings.length }) : t("Nothing broken found"),
});
