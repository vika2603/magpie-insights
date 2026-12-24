// magpie's providers in one shape for the tools that read them: from its management API with an admin key, and from the
// CLI where it can run. The API lists every model a vendor has, by its name there, with a mark on those magpie offers;
// the CLI counts them. Neither's keys are passed on.
import type { Magpie } from "../magpie.ts";
import { maskDeep, safeErrorMessage } from "../util.ts";
import { type CliContext, canRunCli, runMagpieCli } from "./cli.ts";
import { cellsOf, linesOf } from "./configCli.ts";

export interface ProviderFacts {
  id: string;
  name: string;
  host?: string;
  preset?: string;
  /** Whether magpie sends it requests. */
  on: boolean;
  /** "on", or why it gets no request: SWITCHED_OFF, or in magpie's words. */
  state: string;
  routing?: string;
  fallback?: string[];
  maxConcurrency?: number;
  patience?: string;
  /** Models agents are offered, of those its vendor lists. */
  exposedModels?: number;
  listedModels?: number;
  /** When its model list was fetched. */
  fetched?: string;
  usedBy?: string;
  /** The models agents are offered, by the ids they ask for; only the management API names them all. */
  models?: string[];
}

export const SWITCHED_OFF = "switched off";

/**
 * The providers that switch-only stops serving requests, and the agent whose own sign-in their accounts are then for.
 * Codex's switch-only is another matter: it only keeps magpie from failing Codex over between accounts.
 */
const SWITCH_ONLY_AGENT: Readonly<Record<string, string>> = { claude: "Claude Code", "agy-cli": "agy" };

const KEPT = /^kept to /;
const keptTo = (agent: string): Pick<ProviderFacts, "on" | "state"> => ({
  on: false,
  state: `kept to ${agent}'s own sign-in (switch-only)`,
});

/** What the states of `providers` leave to say. */
export const stateNotes = (providers: readonly Pick<ProviderFacts, "state">[]): string[] =>
  providers.some((p) => KEPT.test(p.state))
    ? [
        "kept to an agent's own sign-in (switch-only): magpie only moves that agent's sign-in between the accounts and refuses every request for the provider's models, though it is not switched off. manage_provider action=switch-only value=off has magpie serve them again.",
      ]
    : [];

/** `magpie providers`, without the cell that names a provider's key or sign-in. */
export function parseProviders(text: string): ProviderFacts[] {
  return linesOf(text).flatMap((l): ProviderFacts[] => {
    const [name, id, host, state = "", models = "", ...after] = cellsOf(l);
    if (!host || !/^[●○]/.test(state)) return [];
    const on = state.startsWith("●");
    const counts = /^(\d+)(?: of (\d+))? models?(?: · fetched (.+))?$/.exec(models);
    // A switched-off provider's "magpie provider on <id>" comes before the agents that use it.
    const usedBy = after.find((c) => c.startsWith("←"));
    return [
      {
        id,
        name,
        host,
        on,
        state: on ? "on" : state.slice(1).trim() || "off",
        ...(counts ? { exposedModels: Number(counts[1]) } : {}),
        ...(counts?.[2] ? { listedModels: Number(counts[2]) } : {}),
        ...(counts?.[3] ? { fetched: counts[3].trim() } : {}),
        ...(usedBy ? { usedBy: usedBy.slice(1).trim() } : {}),
      },
    ];
  });
}

/** A provider as the management API gives it, in the fields read here; the rest may hold its keys. */
interface AdminProvider {
  id: string;
  name?: string;
  preset?: string;
  off?: boolean;
  ready?: boolean;
  /** The agent whose own sign-in alone its accounts are kept to. */
  keptTo?: string;
  routing?: string;
  fallback?: string[];
  maxConcurrency?: number;
  patience?: unknown;
  models?: (string | { id?: string; on?: boolean })[];
}

function stateOf({ off, ready, keptTo: agent }: AdminProvider): Pick<ProviderFacts, "on" | "state"> {
  if (off) return { on: false, state: SWITCHED_OFF };
  if (agent) return keptTo(agent);
  return ready === false ? { on: false, state: "not ready: no key or sign-in to use" } : { on: true, state: "on" };
}

function factsOf(p: AdminProvider): ProviderFacts {
  const listed = (p.models ?? []).map((m) => (typeof m === "string" ? { id: m, on: true } : m)).filter((m) => m?.id);
  const models = listed.filter((m) => m.on !== false).map((m) => `${p.id}/${m.id}`);
  return maskDeep({
    id: p.id,
    name: p.name || p.id,
    ...(p.preset ? { preset: p.preset } : {}),
    ...stateOf(p),
    routing: p.routing || "smart",
    fallback: p.fallback ?? [],
    ...(p.maxConcurrency ? { maxConcurrency: p.maxConcurrency } : {}),
    ...(typeof p.patience === "string" && p.patience ? { patience: p.patience } : {}),
    exposedModels: models.length,
    listedModels: listed.length,
    models,
  });
}

async function fromApi(magpie: Magpie): Promise<ProviderFacts[] | { error: string }> {
  try {
    const { providers = [] } = await magpie.adminRead<{ providers?: AdminProvider[] }>("providers");
    return providers.map(factsOf);
  } catch (e) {
    return { error: safeErrorMessage(e) };
  }
}

/** The CLI's list; it says "on" of a provider kept to its agent's sign-in, so `accounts switch-only` is asked. */
async function fromCli(bin: string): Promise<ProviderFacts[] | { error: string }> {
  const r = await runMagpieCli(["providers"], { bin });
  const listed = r.ok ? parseProviders(r.stdout) : [];
  if (!listed.length) return { error: (r.ok ? r.stdout : r.stderr).slice(0, 500) };
  return Promise.all(
    listed.map(async (p) => {
      const agent = p.on && SWITCH_ONLY_AGENT[p.id];
      if (!agent) return p;
      const said = await runMagpieCli(["accounts", "switch-only", p.id], { bin });
      return said.ok && /^on\b/.test(said.stdout) ? { ...p, ...keptTo(agent) } : p;
    }),
  );
}

export interface ProvidersRead {
  providers: ProviderFacts[];
  /** The routes that gave them. */
  source: string;
  /** Why none gave them. */
  error?: string;
}

/** The providers by every route there is: what only one of them says of a provider is kept, its state from both. */
export async function readProviders({ magpie, bin = "" }: CliContext): Promise<ProvidersRead> {
  const [api, cli] = await Promise.all([
    magpie.hasAdmin ? fromApi(magpie) : null,
    canRunCli({ magpie, bin }) ? fromCli(bin) : null,
  ]);
  const given = Array.isArray(api) ? api : [];
  const listed = Array.isArray(cli) ? cli : [];
  if (!Array.isArray(api) && !Array.isArray(cli))
    return {
      providers: [],
      source: "none",
      error:
        api?.error ??
        cli?.error ??
        "Providers can't be read here: the plugin has no admin key and the magpie CLI cannot run here. Ask the user to add an admin key in Insights' settings.",
    };
  const ids = new Set([...listed, ...given].map((p) => p.id));
  const providers = [...ids].map((id): ProviderFacts => {
    const a = given.find((p) => p.id === id);
    const c = listed.find((p) => p.id === id);
    if (!a || !c) return (a ?? c) as ProviderFacts;
    // Why a provider is not in use the CLI says more closely: signed out, or what it lacks.
    const { on, state } = c.on ? a : c;
    return { ...c, ...a, on, state };
  });
  const source = [
    ...(Array.isArray(cli) ? ["magpie providers (CLI)"] : []),
    ...(Array.isArray(api) ? ["management API"] : []),
  ];
  return { providers, source: source.join(" + ") };
}
