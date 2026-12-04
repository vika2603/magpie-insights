// The changes a confirmed write action makes, as data a thread keeps until the user confirms: calls of magpie's
// management API (/v1/magpie/admin/), which needs the plugin's admin key and also reaches a remote magpie, and,
// for what that API has no call for or when the plugin has no admin key, runs of the local magpie CLI. A step
// that has to know magpie's state when it runs (a key's limits, a group's members) reads it then, not when the
// action was planned.
import { t } from "../../shared/i18n.ts";
import type { AccountGroupsResponse, GatewayKeyRecord, GatewayKeysResponse, Magpie } from "../magpie.ts";
import { fmtCmd, runMagpieCli } from "./cli.ts";

export type ActionStep =
  /** POST /v1/magpie/admin/<call> with `body`. */
  | { call: string; body: Record<string, unknown> }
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
  /** A run of the local magpie CLI. */
  | { cli: string[] };

export interface StepContext {
  magpie: Pick<Magpie, "admin" | "adminRead" | "issueKey" | "clear">;
  bin: string;
}

const json = (v: unknown): string => JSON.stringify(v);

/** What a step does, shown on the action's card and told to the model. */
export function stepPreview(s: ActionStep): string {
  if ("call" in s) return `admin ${s.call} ${json(s.body)}`;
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
  return fmtCmd(s.cli);
}

/** Whether a step runs the local CLI rather than calling magpie's API. */
export const usesCli = (s: ActionStep): boolean => "cli" in s;

/** Limits that cap something: magpie counts only those, and numbers a new one after them. */
function limitCount(k: GatewayKeyRecord): number {
  const caps = (l: { tokens?: number; cost?: number; usedPct?: number } | null | undefined) =>
    Boolean(l && ((l.tokens ?? 0) > 0 || (l.cost ?? 0) > 0 || (l.usedPct ?? 0) > 0));
  return (caps(k.limit) ? 1 : 0) + (k.moreLimits || []).filter(caps).length;
}

async function findGroup(ctx: StepContext, ref: string) {
  const { groups = [] } = await ctx.magpie.adminRead<AccountGroupsResponse>("account-groups");
  const lower = ref.toLowerCase();
  return groups.find((g) => g.id === ref) || groups.find((g) => g.name.toLowerCase() === lower) || null;
}

/** Runs one step; its output for the card, or an Error with magpie's message. */
async function runStep(s: ActionStep, ctx: StepContext): Promise<string> {
  if ("call" in s) {
    await ctx.magpie.admin(s.call, s.body);
    return "";
  }
  if ("addLimit" in s) {
    const { keys = [] } = await ctx.magpie.adminRead<GatewayKeysResponse>("gateway-keys");
    const k = keys.find((x) => x.id === s.addLimit.key);
    if (!k) throw new Error(t("Gateway key {id} not found", { id: s.addLimit.key }));
    await ctx.magpie.admin("gateway-keys/limit-key", { key: k.id, limit: s.addLimit.limit, index: limitCount(k) });
    return "";
  }
  if ("accountGroup" in s) {
    const { action, ref, name, accounts } = s.accountGroup;
    const g = await findGroup(ctx, ref);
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
    // executePendingAction masks the issued key, so the card shows it only masked
    return [out.name, out.key, out.expires ? t("expires {time}", { time: String(out.expires) }) : ""]
      .filter(Boolean)
      .join(" · ");
  }
  const res = await runMagpieCli(s.cli, { bin: ctx.bin });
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
