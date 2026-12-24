// The changes a confirmed write action makes, as data a thread keeps until the user confirms: calls of magpie's
// management API (/v1/magpie/admin/), which needs the plugin's admin key and also reaches a remote magpie, and,
// for what that API has no call for or when the plugin has no admin key, runs of the local magpie CLI. A step
// that has to know magpie's state when it runs (a key's limits, a group's members) reads it then, not when the
// action was planned.
import { t } from "../../shared/i18n.ts";
import type {
  AccountGroupsResponse,
  GatewayKeyRecord,
  GatewayKeyStoredLimit,
  GatewayKeysResponse,
  Magpie,
} from "../magpie.ts";
import { fmtCmd, runMagpieCli } from "./cli.ts";

export type ActionStep =
  /** POST /v1/magpie/admin/<call> with `body`. */
  | { call: string; body: Record<string, unknown> }
  /** GET /v1/magpie/admin/<show> after a change, its answer the step's output: what magpie has now. */
  | { show: string }
  /** A key's limit added after its present ones: a limit sent without an index replaces them all. */
  | { addLimit: { key: string; limit: Record<string, unknown> } }
  /** An account group, by its name or id: created, its members set, renamed or removed. */
  | {
      accountGroup: {
        action: "add" | "set" | "rename" | "remove";
        ref: string;
        name?: string;
        accounts?: string[];
      };
    }
  /** A routing group's members with some added and some taken out. */
  | { groupMembers: { id: string; add: string[]; remove: string[] } }
  /** A short-lived key (POST /v1/magpie/keys). */
  | { issue: Record<string, unknown> }
  /** An account's rest lifted (POST /v1/magpie/unrest), by magpie's name of the rest, provider@user. */
  | { unrest: { key: string } }
  /** A run of the local magpie CLI; `timeoutMs` for a command that runs longer than reading or saving a setting. */
  | { cli: string[]; timeoutMs?: number };

export interface StepContext {
  magpie: Pick<Magpie, "admin" | "adminRead" | "issueKey" | "clear"> & Partial<Pick<Magpie, "unrest">>;
  bin: string;
  /** Takes the key a step issued, whole: the output of the steps is shown and told to the model with keys masked. */
  onKey?: (key: string) => void;
}

const json = (v: unknown): string => JSON.stringify(v);

/** What a step does, shown on the action's card and told to the model. */
export function stepPreview(s: ActionStep): string {
  if ("call" in s) return `admin ${s.call} ${json(s.body)}`;
  if ("show" in s) return `admin GET ${s.show}`;
  if ("addLimit" in s) return `admin gateway-keys/limit-key ${json({ key: s.addLimit.key, limit: s.addLimit.limit })}`;
  if ("accountGroup" in s) {
    const { action, ref, name, accounts } = s.accountGroup;
    if (action === "remove") return `admin account-groups/remove ${json({ group: ref })}`;
    return `admin account-groups/save ${json({ group: ref, ...(name ? { name } : {}), ...(accounts ? { accounts } : {}) })}`;
  }
  if ("groupMembers" in s) {
    const { id, add, remove } = s.groupMembers;
    return `admin routing-groups/update ${json({ id, ...(add.length ? { add } : {}), ...(remove.length ? { remove } : {}) })}`;
  }
  if ("issue" in s) return `keys ${json(s.issue)}`;
  if ("unrest" in s) return `unrest ${json(s.unrest)}`;
  return fmtCmd(s.cli);
}

/** Whether a step runs the local CLI rather than calling magpie's API. */
export const usesCli = (s: ActionStep): boolean => "cli" in s;

/**
 * Whether a key's limit caps something: magpie counts only those, and numbers a new one after them. The card numbers a
 * key's limits by it too (keyLimits in change.ts), so its numbers are the ones the steps use.
 */
export function capsSomething<L extends GatewayKeyStoredLimit>(l: L | null | undefined): l is L {
  return Boolean(l && ((l.tokens ?? 0) > 0 || (l.cost ?? 0) > 0 || (l.usedPct ?? 0) > 0));
}

/** The number of a key's limits, after which magpie numbers a new one. */
function limitCount(k: GatewayKeyRecord): number {
  return (capsSomething(k.limit) ? 1 : 0) + (k.moreLimits || []).filter(capsSomething).length;
}

/**
 * An account group by its id or name. The card of a change finds the group this way too (change.ts), so it describes
 * the group the step changes.
 */
export function findGroup<G extends { id: string; name: string }>(groups: readonly G[], ref: string): G | null {
  const lower = ref.toLowerCase();
  return groups.find((g) => g.id === ref) || groups.find((g) => g.name.toLowerCase() === lower) || null;
}

/** Runs one step; its output for the card, or an Error with magpie's message. */
async function runStep(s: ActionStep, ctx: StepContext): Promise<string> {
  if ("call" in s) {
    await ctx.magpie.admin(s.call, s.body);
    return "";
  }
  if ("show" in s) return JSON.stringify(await ctx.magpie.adminRead(s.show));
  if ("addLimit" in s) {
    const { keys = [] } = await ctx.magpie.adminRead<GatewayKeysResponse>("gateway-keys");
    const k = keys.find((x) => x.id === s.addLimit.key);
    if (!k) throw new Error(t("Gateway key {id} not found", { id: s.addLimit.key }));
    await ctx.magpie.admin("gateway-keys/limit-key", { key: k.id, limit: s.addLimit.limit, index: limitCount(k) });
    return "";
  }
  if ("accountGroup" in s) {
    const { action, ref, name, accounts } = s.accountGroup;
    const { groups = [] } = await ctx.magpie.adminRead<AccountGroupsResponse>("account-groups");
    const g = findGroup(groups, ref);
    if (action === "add") {
      if (g) throw new Error(t('Account group "{name}" already exists', { name: g.name }));
      await ctx.magpie.admin("account-groups/save", { name: ref, accounts: accounts || [] });
      return "";
    }
    if (!g) throw new Error(t('Account group "{name}" not found', { name: ref }));
    if (action === "remove") await ctx.magpie.admin("account-groups/remove", { id: g.id });
    // the group is saved whole: a field left out would be emptied
    else
      await ctx.magpie.admin("account-groups/save", {
        id: g.id,
        name: action === "rename" ? name : g.name,
        accounts: action === "set" ? accounts || [] : g.accounts || [],
      });
    return "";
  }
  if ("groupMembers" in s) {
    const { id, add, remove } = s.groupMembers;
    const g = await ctx.magpie.adminRead<{ members?: string[]; matched?: string[] }>(
      `routing-groups/${encodeURIComponent(id)}`,
    );
    // `members` also lists what the group's patterns matched; sending those would fix them as members of its own.
    const members = (g.members || []).filter((m) => !remove.includes(m) && !g.matched?.includes(m));
    for (const m of add) if (!members.includes(m)) members.push(m);
    await ctx.magpie.admin("routing-groups/update", { id, members });
    return "";
  }
  if ("issue" in s) {
    const out = await ctx.magpie.issueKey(s.issue);
    if (typeof out.key === "string") ctx.onKey?.(out.key);
    return [out.name, out.key, out.expires ? t("expires {time}", { time: String(out.expires) }) : ""]
      .filter(Boolean)
      .join(" · ");
  }
  if ("unrest" in s) {
    if (!ctx.magpie.unrest) throw new Error(t("Execution failed"));
    await ctx.magpie.unrest(s.unrest);
    return "";
  }
  const res = await runMagpieCli(s.cli, { bin: ctx.bin, ...(s.timeoutMs ? { timeoutMs: s.timeoutMs } : {}) });
  if (!res.ok) throw new Error(res.stderr || t("Execution failed"));
  return res.stdout;
}

export interface StepsResult {
  ok: boolean;
  output: string;
  error: string;
}

/** Runs the steps in order, stopping at the first that fails; clears magpie's cache when anything changed. */
export async function runSteps(steps: readonly ActionStep[], ctx: StepContext): Promise<StepsResult> {
  const outputs: string[] = [];
  let done = 0;
  try {
    for (const s of steps) {
      const out = await runStep(s, ctx);
      done++;
      if (out) outputs.push(out);
    }
  } catch (e) {
    if (done) ctx.magpie.clear();
    return { ok: false, output: outputs.join("\n"), error: e instanceof Error ? e.message : String(e) };
  }
  ctx.magpie.clear();
  return { ok: true, output: outputs.join("\n"), error: "" };
}
