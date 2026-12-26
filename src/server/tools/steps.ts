// The changes a confirmed write action makes, as data a thread keeps until the user confirms: calls of magpie's
// management API (/v1/magpie/admin/), which needs the plugin's admin key and also reaches a remote magpie, and,
// for what that API has no call for or when the plugin has no admin key, runs of the local magpie CLI. A step
// that has to know magpie's state when it runs (a key's limits, a group's members) reads it then, not when the
// action was planned.
import os from "node:os";
import { t } from "../../shared/i18n.ts";
import type {
  AccountGroupsResponse,
  GatewayKeyRecord,
  GatewayKeyStoredLimit,
  GatewayKeysResponse,
  Magpie,
} from "../magpie.ts";
import { fmtCmd, runMagpieCli } from "./cli.ts";
import { cliGatewayKeys } from "./configCli.ts";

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
  /** A lasting gateway key, made without limits: the steps after it set them, naming it NEW_KEY. */
  | { newKey: { name: string; readOnly?: boolean; route: "api" | "cli" } }
  /**
   * A run of the local magpie CLI; `timeoutMs` for a command that runs longer than reading or saving a setting. `asks`:
   * the user types a secret on the card, sent on stdin or in place of the `-` in its words. `answer`: to the question
   * the command asks. `secret`: what it prints goes to the user alone. `live`: it waits for the user to do something
   * elsewhere, so the card shows what it prints as it comes, and a stop of the turn ends it.
   */
  | {
      cli: string[];
      timeoutMs?: number;
      asks?: "stdin" | "word";
      answer?: string;
      secret?: boolean;
      live?: boolean;
    };

/** Stands for the id of the key a plan's newKey step makes, in the steps after it. */
export const NEW_KEY = "<new-id>";

export interface StepContext {
  magpie: Pick<Magpie, "admin" | "adminRead" | "issueKey" | "clear"> & Partial<Pick<Magpie, "unrest">>;
  bin: string;
  /** Takes the key a step issued, whole: the output of the steps is shown and told to the model with keys masked. */
  onKey?: (key: string) => void;
  /** What the user typed on the card, for a step that asks for it. */
  typed?: string;
  /** Takes what a `live` step has printed so far. */
  onLive?: (soFar: string) => void;
  /** Ends a `live` step when it aborts. */
  signal?: AbortSignal;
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
  if ("newKey" in s) {
    const { name, readOnly, route } = s.newKey;
    return route === "cli"
      ? fmtCmd(["gateway-key", "add", name, ...(readOnly ? ["--read-only"] : [])])
      : `admin gateway-keys/add-key ${json({ name, ...(readOnly ? { readOnly } : {}) })}`;
  }
  return fmtCmd(s.cli);
}

/** Whether a step runs the local CLI rather than calling magpie's API. */
export const usesCli = (s: ActionStep): boolean => "cli" in s || ("newKey" in s && s.newKey.route === "cli");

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

interface MadeKey {
  id: string;
  key: string;
}

/** The ids and names of the gateway keys magpie has. */
async function keysNow(route: "api" | "cli", ctx: StepContext): Promise<{ id: string; name?: string }[]> {
  if (route === "api") return (await ctx.magpie.adminRead<GatewayKeysResponse>("gateway-keys")).keys ?? [];
  const listed = await cliGatewayKeys(ctx.bin);
  if (!listed.keys) throw new Error(listed.text || t("Execution failed"));
  return listed.keys.map((k) => ({ id: k.id, name: k.name }));
}

/** Makes a gateway key. magpie answers with its secret alone, so its id is the one that was not there before. */
async function makeKey(
  { name, readOnly, route }: { name: string; readOnly?: boolean; route: "api" | "cli" },
  ctx: StepContext,
): Promise<MadeKey> {
  const before = new Set((await keysNow(route, ctx)).map((k) => k.id));
  let key = "";
  if (route === "api") {
    const out = await ctx.magpie.admin<{ secret?: string }>("gateway-keys/add-key", {
      name,
      ...(readOnly ? { readOnly } : {}),
    });
    key = String(out?.secret ?? "");
  } else {
    const args = ["gateway-key", "add", name, ...(readOnly ? ["--read-only"] : [])];
    const res = await runMagpieCli(args, { bin: ctx.bin, raw: true });
    if (!res.ok) throw new Error(res.stderr);
    key = res.stdout.split("\n").at(-1) ?? "";
  }
  const added = (await keysNow(route, ctx)).filter((k) => !before.has(k.id) && k.name === name);
  if (added.length !== 1 || !key)
    throw new Error(
      t("magpie made key {name}, but Insights can't tell it from the others, so it has no limits yet.", { name }),
    );
  return { id: added[0].id, key };
}

async function removeKey(id: string, route: "api" | "cli", ctx: StepContext): Promise<void> {
  if (route === "api") await ctx.magpie.admin("gateway-keys/remove-key", { key: id });
  else {
    const res = await runMagpieCli(["gateway-key", "remove", id], { bin: ctx.bin });
    if (!res.ok) throw new Error(res.stderr);
  }
}

/** A step after newKey, with the new key's id in place of NEW_KEY. */
function forKey(s: ActionStep, id: string): ActionStep {
  if ("cli" in s) return { ...s, cli: s.cli.map((w) => (w === NEW_KEY ? id : w)) };
  if ("call" in s && s.body.key === NEW_KEY) return { ...s, body: { ...s.body, key: id } };
  return s;
}

async function runCommand(s: Extract<ActionStep, { cli: string[] }>, ctx: StepContext): Promise<string> {
  const typed = s.asks ? (ctx.typed ?? "") : "";
  if (s.asks && !typed) throw new Error(t("Type it on the card first."));
  const input = s.asks === "stdin" ? typed : s.answer;
  const res = await runMagpieCli(
    s.asks === "word" ? s.cli.map((w) => w.replace(/^(key=)?-$/, (_, field = "") => field + typed)) : s.cli,
    {
      bin: ctx.bin,
      raw: s.secret,
      // As in a new terminal, so a file named without its folder lands where the user finds it.
      cwd: os.homedir(),
      ...(input ? { input: `${input}\n` } : {}),
      ...(s.live ? { onOutput: ctx.onLive, signal: ctx.signal } : {}),
      ...(s.timeoutMs ? { timeoutMs: s.timeoutMs } : {}),
    },
  );
  // The command that shows the outcome could print it too.
  const shown = (text: string) =>
    (ctx.typed ?? "").split("\n").reduce((said, secret) => (secret ? said.replaceAll(secret, "***") : said), text);
  if (!res.ok) {
    // What it printed before it failed can hold the reason, or the address of a sign-in nobody finished.
    const said = [res.stderr, s.secret ? "" : res.stdout].filter(Boolean).join("\n");
    throw new Error(shown(said) || t("Execution failed"));
  }
  if (!s.secret || !res.stdout) return shown(res.stdout || res.stderr);
  ctx.onKey?.(res.stdout);
  return t("What it printed is for you alone: copy it from this card within 10 minutes.");
}

/** Runs one step; its output for the card, or an Error with magpie's message. */
async function runStep(s: Exclude<ActionStep, { newKey: unknown }>, ctx: StepContext): Promise<string> {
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
  return runCommand(s, ctx);
}

export interface StepsResult {
  ok: boolean;
  output: string;
  error: string;
}

/** What became of a key whose limits could not be set: without them it would let its holder do more than the card said. */
async function dropKey(made: MadeKey, { name, route }: { name: string; route: "api" | "cli" }, ctx: StepContext) {
  return removeKey(made.id, route, ctx).then(
    () => t("The new key was deleted again, so nothing changed."),
    () => t("The new key {name} is still there, without the settings on this card: delete it in magpie.", { name }),
  );
}

/**
 * Runs the steps in order, stopping at the first that fails; clears magpie's cache when anything changed. A new key is
 * handed to the user only once the steps after it have run, and is deleted again when one of them fails.
 */
export async function runSteps(steps: readonly ActionStep[], ctx: StepContext): Promise<StepsResult> {
  const outputs: string[] = [];
  let done = 0;
  let made: (MadeKey & { step: { name: string; route: "api" | "cli" } }) | null = null;
  try {
    for (const s of steps) {
      if ("newKey" in s) {
        made = { ...(await makeKey(s.newKey, ctx)), step: s.newKey };
        outputs.push(`${s.newKey.name} · ${made.id}`);
      } else {
        const out = await runStep(made ? (forKey(s, made.id) as typeof s) : s, ctx);
        if (out) outputs.push(out);
      }
      done++;
    }
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    const left = made ? `\n${await dropKey(made, made.step, ctx)}` : "";
    // A new key may be there even where making it failed.
    if (done || steps.some((s) => "newKey" in s)) ctx.magpie.clear();
    return { ok: false, output: outputs.join("\n"), error: `${error}${left}` };
  }
  if (made) ctx.onKey?.(made.key);
  ctx.magpie.clear();
  return { ok: true, output: outputs.join("\n"), error: "" };
}
