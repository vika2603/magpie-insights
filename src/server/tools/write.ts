// Write tools of the AI assistant. A write tool never changes magpie directly: it validates the
// arguments into the steps of a pending action (steps.ts), which run only after the user confirms it
// on the page. With the plugin's admin key the steps call magpie's management API where it has a call
// for the change; without one, the local magpie CLI makes the same change. What the API has no call for
// (agents' models, magpie's settings, subscription sign-ins, provider fallback, a key's memory
// permission) always runs the CLI.
import crypto from "node:crypto";
import { currentLang, msg, t } from "../../shared/i18n.ts";
import { loadLookup, type ResolvedKey, resolveKey } from "../lookup.ts";
import { maskKeys } from "../util.ts";
import { assertPositional, SAFE_AGENTS, SAFE_SETTINGS } from "./cli.ts";
import { type ActionStep, runSteps, type StepContext, type StepsResult, stepPreview, usesCli } from "./steps.ts";
import type {
  PendingActionPlan,
  PlannedSteps,
  ToolArgs,
  WritePlanContext,
  WriteRoute,
  WriteToolSpec,
} from "./types.ts";
import { toolSchema } from "./types.ts";

const NEEDS_ADMIN_KEY =
  "This change goes through magpie's management API, which needs an admin key: ask the user to set one in Insights' settings. The magpie CLI would also do, but it cannot run here (magpie is on another computer, or not installed here).";

/** Positional list arguments; each element is checked like a single positional. */
function positionalList(v: unknown, label: string): string[] {
  return (Array.isArray(v) ? v : []).map((x: unknown) => assertPositional(x, label));
}

/**
 * The gateway key a call names, resolved to its id and name; the id is checked as a positional because it may
 * reach the CLI.
 */
async function keyOf(args: ToolArgs, magpie: WritePlanContext["magpie"]): Promise<ResolvedKey> {
  const k = await resolveKey(args.keyId, magpie);
  assertPositional(k.id, "keyId");
  return k;
}

const single = (title: string, step: ActionStep): PlannedSteps => ({ title, steps: [step] });
const keyCall = (call: string, body: Record<string, unknown>): ActionStep => ({ call: `gateway-keys/${call}`, body });
const keyCli = (...args: string[]): ActionStep => ({ cli: ["gateway-key", ...args] });

/** A limit's period as magpie stores it: day, week or month, or a number of days or hours. */
function limitPeriod(period: string): Record<string, unknown> {
  const n = /^(\d+)([dh])$/.exec(period);
  if (!n) return { period };
  return n[2] === "d" ? { period: "days", days: Number(n[1]) } : { period: "hours", hours: Number(n[1]) };
}

/** A 1-based limit number from the model as magpie's 0-based index. */
function limitIndex(v: unknown, required: true): number;
function limitIndex(v: unknown, required: boolean): number | undefined;
function limitIndex(v: unknown, required: boolean): number | undefined {
  if (!required && (v === undefined || v === "")) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new Error("index must be an integer starting from 1");
  return n - 1;
}

/** Up to 1000 at once, or off (0). */
function capOf(v: string, label: string): number {
  if (v === "off") return 0;
  if (!/^\d+$/.test(v) || Number(v) > 1000) throw new Error(`Invalid ${label}: ${v} (1 to 1000, or off)`);
  return Number(v);
}

/** A short-lived key's life in seconds, from 1m to 30 days as magpie allows. */
function ttlSeconds(ttl: string): number {
  const m = /^(\d+)([mhd])$/.exec(ttl);
  const secs = m ? Number(m[1]) * { m: 60, h: 3600, d: 86400 }[m[2] as "m" | "h" | "d"] : 0;
  if (secs < 60 || secs > 30 * 86400) throw new Error(`Invalid ttl (1m to 30d, e.g. 1h, 24h, 7d): ${ttl}`);
  return secs;
}

const listOf = (v: unknown): string[] =>
  String(v ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

/** Routing strategies by the names the CLI takes, as magpie stores them ("" is smart). */
const ROUTINGS: Record<string, string> = {
  smart: "",
  order: "order",
  rotate: "rotate",
  usage: "usage",
  pace: "pace",
  weight: "weight",
  free: "free",
  fast: "fast",
  cheap: "cheap",
  drain: "drain",
  expiring: "expiring",
  fit: "fit",
};
/** Session stickiness ("stays") as magpie stores it (`affinity`; "" is auto). */
const STAYS: Record<string, string> = { auto: "", session: "session", turn: "turn", off: "off", strict: "strict" };

function compactOf(v: string): number {
  const m = /^(\d+(?:\.\d+)?)([km]?)$/i.exec(v.trim());
  if (!m) throw new Error(`Invalid compact threshold: ${v} (e.g. 200k)`);
  return Math.round(Number(m[1]) * ({ "": 1, k: 1e3, m: 1e6 }[m[2].toLowerCase() as "" | "k" | "m"] ?? 1));
}

/**
 * Model ids as a routing group's members: each the catalog's own id ("<provider>/<model>"), or the one id ending in
 * "/<model>"; a pattern such as claude/* goes to `match`, which magpie fills each time it reads the group.
 */
async function groupModels(
  magpie: WritePlanContext["magpie"],
  list: string[],
): Promise<{ members: string[]; match: string[] }> {
  if (!magpie.hasAdmin) throw new Error(NEEDS_ADMIN_KEY);
  const { models = [] } = await magpie.adminRead<{ models?: { id: string }[] }>("routing-groups");
  const ids = models.map((m) => m.id);
  const members: string[] = [];
  const match: string[] = [];
  for (const m of list) {
    if (m.includes("*")) {
      match.push(m);
      continue;
    }
    const hits = ids.includes(m) ? [m] : ids.filter((id) => id.endsWith(`/${m}`));
    if (hits.length !== 1)
      throw new Error(
        hits.length
          ? `Model "${m}" is offered by several providers; name one of: ${hits.join(", ")}`
          : `Model "${m}" is not in magpie's catalog`,
      );
    if (!members.includes(hits[0])) members.push(hits[0]);
  }
  return { members, match };
}

/** Joins names listed in a card title. */
const joinNames = (names: readonly string[]): string => names.join(currentLang() === "en" ? ", " : "、");

const setKeyLimit: WriteToolSpec = {
  name: "set_key_limit",
  kind: "write",
  label: msg("Set gateway key budget limits"),
  schema: toolSchema(
    "set_key_limit",
    "Add a budget/token limit to a gateway key, bind the key to a subscription account's quota window limit (action=account; the key is disabled automatically when the account reaches the --stop-at percentage), or disable, reset or delete limits. After submission, it waits for the user to click confirm before running.",
    {
      type: "object",
      properties: {
        keyId: { type: "string", description: "Gateway key ID or exact name" },
        action: {
          type: "string",
          enum: ["add", "account", "off", "reset", "remove"],
          description:
            "add: add a periodic limit; account: bind to a subscription account window; off: disable all limits; reset: reset usage counters; remove: delete limit number index",
        },
        period: {
          type: "string",
          description: "Period for action=add: day, week, month, or a duration such as 7d or 24h",
        },
        cost: { type: "number", description: "Cost cap in USD (optional)" },
        tokens: { type: "integer", description: "Token cap (optional)" },
        model: { type: "string", description: "Count only the given model, or a wildcard such as claude/* (optional)" },
        account: {
          type: "string",
          description: "Subscription account for action=account, in the form provider/account",
        },
        window: {
          type: "string",
          description: "Quota window name for action=account (e.g. '7 days', '5 hours'; optional)",
        },
        stopAt: {
          type: "integer",
          description:
            "Stop percentage for action=account, 1-100 (e.g. 80 disables the key when the account reaches 80% usage)",
        },
        index: { type: "integer", description: "Limit number for action=remove/reset (1-based; optional)" },
        reason: { type: "string", description: "Brief explanation of why this change is needed" },
      },
      required: ["keyId", "action", "reason"],
    },
  ),
  async plan(args, { magpie }, route) {
    const k = await keyOf(args, magpie);
    const act = args.action;
    const model = args.model ? assertPositional(args.model, "model") : "";
    const models = model ? { models: [model] } : {};
    const caps = {
      ...(Number(args.cost) > 0 ? { cost: Number(args.cost) } : {}),
      ...(Number(args.tokens) > 0 ? { tokens: Math.round(Number(args.tokens)) } : {}),
    };
    const capOptions = [
      ...(caps.cost ? ["--cost", String(caps.cost)] : []),
      ...(caps.tokens ? ["--tokens", String(caps.tokens)] : []),
      ...(model ? ["--model", model] : []),
    ];
    const limitCli = (...rest: string[]): ActionStep => keyCli("limit", k.id, ...rest);
    if (act === "add") {
      const period = String(args.period || "").trim();
      if (!/^(day|week|month|\d+[dh])$/.test(period)) throw new Error(`Unsupported limit period: ${period}`);
      if (!caps.cost && !caps.tokens) throw new Error("At least one of cost or tokens must be a positive number");
      const amount = `${caps.cost ? ` $${caps.cost}` : ""}${caps.tokens ? ` ${caps.tokens} tokens` : ""}`;
      return single(
        t('Add {period} limit{amount} for key "{name}"', { name: k.name, period, amount }),
        route === "cli"
          ? limitCli("add", period, ...capOptions)
          : { addLimit: { key: k.id, limit: { ...limitPeriod(period), ...caps, ...models } } },
      );
    }
    if (act === "account") {
      const acc = assertPositional(args.account, "account");
      if (!acc.includes("/")) throw new Error("account is required, in the form provider/account");
      const window = assertPositional(args.window, "window");
      let stop: number | undefined;
      if (args.stopAt !== undefined && args.stopAt !== "") {
        stop = Number(args.stopAt);
        if (!Number.isInteger(stop) || stop < 1 || stop > 100)
          throw new Error("stopAt must be an integer from 1 to 100");
      }
      if (stop === undefined && !caps.cost && !caps.tokens)
        throw new Error("Give stopAt, or a cost or tokens cap, for the account window limit");
      const lookup = await loadLookup(magpie);
      const account = lookup.formatRef(acc);
      const limit = {
        period: "account",
        account: acc,
        accountWindow: window,
        ...(stop !== undefined ? { usedPct: stop } : {}),
        ...caps,
        ...models,
      };
      const stopOption = stop !== undefined ? ["--stop-at", String(stop)] : [];
      return single(
        stop !== undefined
          ? t('Bind key "{name}" to account {account} quota window limit (stop at {stopAt}%)', {
              name: k.name,
              account,
              stopAt: String(stop),
            })
          : t('Bind key "{name}" to account {account} quota window limit', { name: k.name, account }),
        route === "cli"
          ? limitCli("add", "account", "--account", acc, "--window", window, ...stopOption, ...capOptions)
          : { addLimit: { key: k.id, limit } },
      );
    }
    if (act === "off")
      return single(
        t('Disable all limits for key "{name}"', { name: k.name }),
        route === "cli" ? limitCli("off") : keyCall("limit-key", { key: k.id }),
      );
    // The CLI numbers limits from 1, as the model does; the API from 0.
    if (act === "reset") {
      const index = limitIndex(args.index, false);
      return single(
        t('Reset limit usage counter for key "{name}"', { name: k.name }),
        route === "cli"
          ? limitCli("reset", ...(index !== undefined ? [String(index + 1)] : []))
          : keyCall("reset-limit-key", { key: k.id, ...(index !== undefined ? { index } : {}) }),
      );
    }
    if (act === "remove") {
      const index = limitIndex(args.index, true);
      return single(
        t('Delete limit #{index} for key "{name}"', { name: k.name, index: String(args.index) }),
        route === "cli" ? limitCli("remove", String(index + 1)) : keyCall("limit-key", { key: k.id, index }),
      );
    }
    throw new Error(`Unknown limit action: ${act}`);
  },
};

const setKeyAccounts: WriteToolSpec = {
  name: "set_key_accounts",
  kind: "write",
  label: msg("Update allowed accounts for gateway key"),
  schema: toolSchema(
    "set_key_accounts",
    "Change the list of upstream accounts or account groups a gateway key may use (e.g. ['all'] or ['@shared-light', 'claude/6 · 12-30']). After submission, it waits for the user to confirm before running.",
    {
      type: "object",
      properties: {
        keyId: { type: "string", description: "Gateway key ID or exact name" },
        accounts: {
          type: "array",
          items: { type: "string" },
          description: "List of accounts/account groups; pass ['all'] for no restriction",
        },
        reason: { type: "string", description: "Reason for the change" },
      },
      required: ["keyId", "accounts", "reason"],
    },
  ),
  async plan(args, { magpie }, route) {
    const [k, lookup] = await Promise.all([keyOf(args, magpie), loadLookup(magpie)]);
    const list = positionalList(args.accounts, "accounts");
    if (!list.length) throw new Error("accounts must not be empty");
    const accounts = joinNames(list.map((x) => lookup.formatRef(x)));
    return single(
      t('Update allowed accounts for key "{name}": {accounts}', { name: k.name, accounts }),
      route === "cli"
        ? keyCli("accounts", k.id, ...list)
        : keyCall("accounts-key", { key: k.id, accounts: list.includes("all") ? [] : list }),
    );
  },
};

const setKeyModels: WriteToolSpec = {
  name: "set_key_models",
  kind: "write",
  label: msg("Update allowed models for gateway key"),
  schema: toolSchema(
    "set_key_models",
    "Change the list of models a gateway key may call (e.g. ['all'], ['none'] or ['claude/claude-sonnet-5-5', 'claude/claude-haiku-5-5']). After submission, it waits for the user to confirm before running.",
    {
      type: "object",
      properties: {
        keyId: { type: "string", description: "Gateway key ID or exact name" },
        models: { type: "array", items: { type: "string" }, description: "List of models" },
        reason: { type: "string", description: "Reason for the change" },
      },
      required: ["keyId", "models", "reason"],
    },
  ),
  async plan(args, { magpie }, route) {
    const k = await keyOf(args, magpie);
    const list = positionalList(args.models, "models");
    if (!list.length) throw new Error("models must not be empty");
    const title = t('Update allowed models for key "{name}": {models}', { name: k.name, models: list.join(", ") });
    if (route === "cli") return single(title, keyCli("models", k.id, ...list));
    let models = list;
    if (list.includes("all")) models = [];
    // magpie's mark for no model at all
    else if (list.includes("none")) models = ["-"];
    return single(title, keyCall("models-key", { key: k.id, models }));
  },
};

const setKeyConcurrency: WriteToolSpec = {
  name: "set_key_concurrency",
  kind: "write",
  label: msg("Update gateway key concurrency limits"),
  schema: toolSchema(
    "set_key_concurrency",
    "Change a gateway key's maximum concurrent requests or maximum concurrent sessions (both can be set at once). After submission, it waits for the user to confirm before running.",
    {
      type: "object",
      properties: {
        keyId: { type: "string", description: "Gateway key ID or exact name" },
        concurrency: {
          type: "string",
          description: "Maximum concurrent requests (positive integer) or 'off' (optional)",
        },
        sessions: { type: "string", description: "Maximum concurrent sessions (positive integer) or 'off' (optional)" },
        reason: { type: "string", description: "Reason for the change" },
      },
      required: ["keyId", "reason"],
    },
  ),
  async plan(args, { magpie }, route) {
    const k = await keyOf(args, magpie);
    const c = args.concurrency !== undefined && args.concurrency !== "" ? String(args.concurrency).trim() : "";
    const s = args.sessions !== undefined && args.sessions !== "" ? String(args.sessions).trim() : "";
    if (!c && !s) throw new Error("At least one of concurrency or sessions must be provided");
    const steps: ActionStep[] = [];
    if (c) {
      const maxConcurrency = capOf(c, "concurrency");
      steps.push(
        route === "cli"
          ? keyCli("concurrency", k.id, maxConcurrency ? String(maxConcurrency) : "off")
          : keyCall("concurrency-key", { key: k.id, maxConcurrency }),
      );
    }
    if (s) {
      const maxSessions = capOf(s, "session count");
      steps.push(
        route === "cli"
          ? keyCli("sessions", k.id, maxSessions ? String(maxSessions) : "off")
          : keyCall("sessions-key", { key: k.id, maxSessions }),
      );
    }
    let title = t('Set key "{name}" max concurrent sessions to {sessions}', { name: k.name, sessions: s });
    if (c && s)
      title = t('Set key "{name}" max concurrency to {concurrency}, max concurrent sessions to {sessions}', {
        name: k.name,
        concurrency: c,
        sessions: s,
      });
    else if (c) title = t('Set key "{name}" max concurrency to {concurrency}', { name: k.name, concurrency: c });
    return { title, steps };
  },
};

const manageGatewayKey: WriteToolSpec = {
  name: "manage_gateway_key",
  kind: "write",
  label: msg("Manage gateway key permissions / temporary keys"),
  schema: toolSchema(
    "manage_gateway_key",
    "Change an existing gateway key's read-only permission (access), quota visibility (quotas) or memory permission (memory), or issue a short-lived temporary key with an expiry time (issue). After submission, it waits for the user to confirm before running.",
    {
      type: "object",
      properties: {
        action: { type: "string", enum: ["access", "quotas", "memory", "issue"], description: "Action type" },
        keyId: { type: "string", description: "Existing gateway key ID or name (required for access/quotas/memory)" },
        value: { type: "string", description: "For access: read-only|full; for quotas/memory: on|off" },
        ttl: { type: "string", description: "Validity period for action=issue (e.g. 1h, 24h, 7d)" },
        name: { type: "string", description: "Name for action=issue (optional)" },
        models: { type: "string", description: "Comma-separated model scope for action=issue (optional)" },
        accounts: { type: "string", description: "Comma-separated account scope for action=issue (optional)" },
        cost: { type: "number", description: "Budget cap in USD for action=issue (optional)" },
        readOnly: { type: "boolean", description: "Whether the issued key is read-only, for action=issue (optional)" },
        reason: { type: "string", description: "Reason for the action" },
      },
      required: ["action", "reason"],
    },
  ),
  async plan(args, { magpie }, route) {
    const act = args.action;
    // A local magpie issues a short-lived key without an admin key, so this step takes either route.
    if (act === "issue") {
      const ttl = String(args.ttl || "").trim();
      const issue: Record<string, unknown> = { ttl: ttlSeconds(ttl) };
      if (args.name) issue.name = assertPositional(args.name, "name");
      if (listOf(args.models).length) issue.models = listOf(args.models);
      if (listOf(args.accounts).length) issue.accounts = listOf(args.accounts);
      if (Number(args.cost) > 0) issue.cost = Number(args.cost);
      if (args.readOnly) issue.readOnly = true;
      return single(
        args.name
          ? t("Issue short-lived gateway key (valid for {ttl} · {name})", { ttl, name: String(args.name) })
          : t("Issue short-lived gateway key (valid for {ttl})", { ttl }),
        { issue },
      );
    }
    if (act === "access" || act === "quotas" || act === "memory") {
      const k = await keyOf(args, magpie);
      const val = String(args.value || "").trim();
      const ok = act === "access" ? ["read-only", "full"].includes(val) : ["on", "off"].includes(val);
      if (!ok) throw new Error(`Invalid value for ${act}: ${val}`);
      const title = t('Set {setting} = {value} for key "{name}"', { name: k.name, setting: act, value: val });
      // magpie keeps a key's memory permission out of its management API
      if (route === "cli" || act === "memory") return single(title, keyCli(act, k.id, val));
      if (act === "access") return single(title, keyCall("access-key", { key: k.id, readOnly: val === "read-only" }));
      return single(title, keyCall("quotas-key", { key: k.id, quotas: val === "on" }));
    }
    throw new Error(`Unknown gateway key action: ${act}`);
  },
};

const manageAccountGroup: WriteToolSpec = {
  name: "manage_account_group",
  kind: "write",
  label: msg("Manage account groups"),
  schema: toolSchema(
    "manage_account_group",
    "Add, update, rename or delete a named magpie account group (gateway keys reference it as @group-name). After submission, it waits for the user to confirm before running.",
    {
      type: "object",
      properties: {
        action: { type: "string", enum: ["add", "set", "rename", "remove"] },
        name: { type: "string", description: "Account group name or ID" },
        newName: { type: "string", description: "New name for action=rename" },
        accounts: {
          type: "array",
          items: { type: "string" },
          description: "Member accounts for action=add/set (e.g. provider/account)",
        },
        reason: { type: "string", description: "Reason for the change" },
      },
      required: ["action", "name", "reason"],
    },
  ),
  async plan(args, _ctx, route) {
    const act = args.action;
    const gName = assertPositional(args.name, "name");
    if (act === "add" || act === "set") {
      const list = positionalList(args.accounts, "accounts");
      if (!list.length) throw new Error("Account group members must not be empty");
      const title =
        act === "add"
          ? t('Add account group "{name}"', { name: gName })
          : t('Update account group "{name}"', { name: gName });
      return single(
        title,
        route === "cli"
          ? keyCli("groups", act, gName, ...list)
          : { accountGroup: { action: act, ref: gName, accounts: list } },
      );
    }
    if (act === "rename") {
      const nn = assertPositional(args.newName, "newName");
      return single(
        t('Rename account group "{name}" → "{newName}"', { name: gName, newName: nn }),
        route === "cli"
          ? keyCli("groups", "rename", gName, nn)
          : { accountGroup: { action: "rename", ref: gName, name: nn } },
      );
    }
    if (act === "remove")
      return single(
        t('Delete account group "{name}"', { name: gName }),
        route === "cli" ? keyCli("groups", "remove", gName) : { accountGroup: { action: "remove", ref: gName } },
      );
    throw new Error(`Unknown account group action: ${act}`);
  },
};

/**
 * A routing group's change as `magpie group add|set` takes it. Properties go as key=value, so a value from the
 * model cannot become an option; the CLI checks the values itself.
 */
function groupCli(act: "add" | "set", id: string, args: ToolArgs): string[] {
  const cli = ["group", act, id];
  if (args.models) {
    const m = String(args.models).trim();
    cli.push(m.startsWith("+=") || m.startsWith("-=") ? `models${m}` : `models=${m}`);
  }
  if (args.routing) cli.push(`routing=${assertPositional(args.routing, "routing")}`);
  if (args.stays) cli.push(`stays=${assertPositional(args.stays, "stays")}`);
  if (args.compact) cli.push(`compact=${assertPositional(args.compact, "compact")}`);
  if (args.note !== undefined) cli.push(`note=${String(args.note).replace(/[\0\r\n]/g, " ")}`);
  if (cli.length <= 3)
    throw new Error("At least one property to change must be given (models/routing/stays/compact/note)");
  return cli;
}

const manageRoutingGroup: WriteToolSpec = {
  name: "manage_routing_group",
  kind: "write",
  label: msg("Manage routing groups"),
  schema: toolSchema(
    "manage_routing_group",
    "Add, update or delete a magpie routing group (models, routing strategy such as smart/order/rotate/usage/pace/fast/cheap/drain, stays stickiness such as auto/session/turn/off/strict, compact threshold, and so on). After submission, it waits for the user to confirm before running.",
    {
      type: "object",
      properties: {
        action: { type: "string", enum: ["add", "set", "rm"] },
        idOrName: { type: "string", description: "Routing group ID (set/rm) or name (add)" },
        models: { type: "string", description: "Comma-separated model list; for set, a += or -= prefix may be used" },
        routing: {
          type: "string",
          description: "Routing strategy: smart/order/rotate/usage/pace/weight/free/fast/cheap/drain/expiring/fit",
        },
        stays: { type: "string", description: "Session stickiness: auto/session/turn/off/strict" },
        compact: { type: "string", description: "Compaction threshold such as 200k (optional)" },
        note: { type: "string", description: "Note (optional)" },
        reason: { type: "string", description: "Reason for the change" },
      },
      required: ["action", "idOrName", "reason"],
    },
  ),
  async plan(args, { magpie }, route) {
    const act = args.action;
    const id = assertPositional(args.idOrName, "idOrName");
    if (act === "rm")
      return single(
        t('Delete routing group "{id}"', { id }),
        route === "cli" ? { cli: ["group", "rm", id] } : { call: "routing-groups/delete", body: { id } },
      );
    if (act !== "add" && act !== "set") throw new Error(`Unknown routing group action: ${act}`);
    const title = act === "add" ? t('Create routing group "{id}"', { id }) : t('Update routing group "{id}"', { id });
    if (route === "cli") return single(title, { cli: groupCli(act, id, args) });
    const fields: Record<string, unknown> = {};
    const steps: ActionStep[] = [];
    if (args.models) {
      const m = String(args.models).trim();
      const delta = m.startsWith("+=") || m.startsWith("-=") ? m.slice(0, 2) : "";
      const { members, match } = await groupModels(magpie, listOf(delta ? m.slice(2) : m));
      if (delta) {
        if (act === "add") throw new Error("A new routing group takes its whole model list, without += or -=");
        if (match.length)
          throw new Error("Patterns such as claude/* replace the whole model list; give it without += or -=");
        steps.push({ groupMembers: { id, add: delta === "+=" ? members : [], remove: delta === "-=" ? members : [] } });
      } else {
        fields.members = members;
        fields.match = match;
      }
    }
    if (args.routing) {
      const r = String(args.routing).trim().toLowerCase();
      if (!(r in ROUTINGS)) throw new Error(`Unknown routing strategy: ${r}`);
      fields.routing = ROUTINGS[r];
    }
    if (args.stays) {
      const v = String(args.stays).trim().toLowerCase();
      if (!(v in STAYS)) throw new Error(`Unknown stays value: ${v}`);
      fields.affinity = STAYS[v];
    }
    if (args.compact) fields.compact = compactOf(String(args.compact));
    if (args.note !== undefined) fields.note = String(args.note).replace(/[\0\r\n]/g, " ");
    if (!steps.length && !Object.keys(fields).length)
      throw new Error("At least one property to change must be given (models/routing/stays/compact/note)");
    if (act === "add") {
      if (!fields.members && !fields.match) throw new Error("A new routing group needs its models");
      return single(title, { call: "routing-groups/create", body: { name: id, ...fields } });
    }
    if (Object.keys(fields).length) steps.unshift({ call: "routing-groups/update", body: { id, ...fields } });
    return { title, steps };
  },
};

const manageAccount: WriteToolSpec = {
  name: "manage_account",
  kind: "write",
  label: msg("Manage subscription accounts"),
  schema: toolSchema(
    "manage_account",
    "Act on subscription accounts: set an alias (alias), switch the account an agent is currently signed in with (switch), run the WorkBuddy check-in (checkin), or refresh subscription credentials (refresh). After submission, it waits for the user to confirm before running.",
    {
      type: "object",
      properties: {
        action: { type: "string", enum: ["alias", "switch", "checkin", "refresh"] },
        agent: { type: "string", description: "Channel for alias/switch, such as claude, codex or agy-cli" },
        email: { type: "string", description: "Account email or alias; for switch, 'next' is also accepted" },
        alias: { type: "string", description: "New alias for action=alias; pass '--clear' to clear the alias" },
        reason: { type: "string", description: "Reason for the action" },
      },
      required: ["action", "reason"],
    },
  ),
  async plan(args) {
    const act = args.action;
    if (act === "checkin" || act === "refresh") {
      return single(
        act === "checkin" ? t("Run WorkBuddy account check-in") : t("Refresh subscription account credentials"),
        { cli: ["accounts", act] },
      );
    }
    if (act === "alias") {
      const ag = assertPositional(args.agent, "agent");
      const em = assertPositional(args.email, "email");
      const alRaw = String(args.alias || "").trim();
      // "--clear" is the only option value accepted here.
      const al = alRaw === "--clear" ? "--clear" : assertPositional(alRaw, "alias");
      const title =
        al === "--clear"
          ? t("Clear alias for account {email}", { email: em })
          : t('Set alias for account {email} to "{alias}"', { email: em, alias: al });
      return single(title, { cli: ["accounts", "alias", ag, em, al] });
    }
    if (act === "switch") {
      const ag = assertPositional(args.agent, "agent");
      const em = assertPositional(args.email, "email");
      return single(t("Switch {agent} to account {email}", { agent: ag, email: em }), {
        cli: ["accounts", "switch", ag, em],
      });
    }
    throw new Error(`Unknown account action: ${act}`);
  },
};

const setProviderFallback: WriteToolSpec = {
  name: "set_provider_fallback",
  kind: "write",
  label: msg("Configure provider fallback"),
  schema: toolSchema(
    "set_provider_fallback",
    "Configure a provider's fallback model list, used when its quota is exhausted or it fails (magpie provider fallback <id> <provider/model>...). After submission, it waits for the user to confirm before running.",
    {
      type: "object",
      properties: {
        providerId: {
          type: "string",
          description: "Provider ID (verify it first with list_magpie_config(section='providers'))",
        },
        fallbacks: {
          type: "array",
          items: { type: "string" },
          description:
            "Fallback model list, e.g. ['openrouter/anthropic/claude-sonnet-4']; the meaning of ['none'] or an empty list follows the magpie CLI rules",
        },
        reason: { type: "string", description: "Reason for the change" },
      },
      required: ["providerId", "fallbacks", "reason"],
    },
  ),
  async plan(args) {
    const pid = assertPositional(args.providerId, "providerId");
    const list = positionalList(args.fallbacks, "fallbacks");
    if (!list.length) throw new Error("providerId and fallbacks must not be empty");
    return single(
      t('Set fallback for provider "{provider}" to {fallbacks}', { provider: pid, fallbacks: joinNames(list) }),
      { cli: ["provider", "fallback", pid, ...list] },
    );
  },
};

const setAgentModel: WriteToolSpec = {
  name: "set_agent_model",
  kind: "write",
  label: msg("Update local agent model configuration"),
  schema: toolSchema(
    "set_agent_model",
    "Change the model or a single field (such as effort) of an agent connected on this machine (claude, codex, opencode, pi, etc.). After submission, it waits for the user to confirm before running.",
    {
      type: "object",
      properties: {
        agent: { type: "string", description: "Agent name, such as claude or codex" },
        model: { type: "string", description: "Target model (provider/model or group/id); give either this or field" },
        field: { type: "string", description: "Field name (such as effort or haiku); requires value" },
        value: { type: "string", description: "Field value (such as medium, high or default)" },
        reason: { type: "string", description: "Reason for the change" },
      },
      required: ["agent", "reason"],
    },
  ),
  async plan(args) {
    const ag = String(args.agent || "")
      .trim()
      .toLowerCase();
    if (!SAFE_AGENTS.has(ag)) throw new Error(`Unsupported agent: ${ag}`);
    if (args.field && args.value !== undefined) {
      return single(
        t("Set {field} = {value} for {agent}", { agent: ag, field: String(args.field), value: String(args.value) }),
        { cli: [ag, assertPositional(args.field, "field"), assertPositional(args.value, "value")] },
      );
    }
    if (args.model)
      return single(t("Switch {agent} model to {model}", { agent: ag, model: String(args.model) }), {
        cli: [ag, assertPositional(args.model, "model")],
      });
    throw new Error("Provide model, or field + value");
  },
};

const setMagpieSetting: WriteToolSpec = {
  name: "set_magpie_setting",
  kind: "write",
  label: msg("Update magpie settings / sync catalog"),
  schema: toolSchema(
    "set_magpie_setting",
    "Change a general, non-sensitive magpie setting (such as usageAlert, balanceAlert, resetReminder, currency, dayStart, theme, lang), or run sync to refresh the model catalog. After submission, it waits for the user to confirm before running.",
    {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["set", "sync"],
          description: "set: change a setting; sync: refresh the model catalog",
        },
        key: { type: "string", description: "Setting name (required for action=set)" },
        value: { type: "string", description: "Setting value (required for action=set)" },
        reason: { type: "string", description: "Reason for the change" },
      },
      required: ["action", "reason"],
    },
  ),
  async plan(args) {
    if (args.action === "sync") return single(t("Refresh magpie model catalog (sync)"), { cli: ["sync"] });
    if (args.action === "set") {
      const k = String(args.key || "").trim();
      if (!SAFE_SETTINGS.has(k)) throw new Error(`Setting "${k}" is not in the safe allowlist`);
      if (args.value === undefined || args.value === "") throw new Error("Missing setting value (value)");
      return single(t("Update magpie setting {key} = {value}", { key: k, value: String(args.value) }), {
        cli: ["settings", "set", k, assertPositional(args.value, "value")],
      });
    }
    throw new Error(`Unknown setting action: ${args.action}`);
  },
};

/** In the order of the schemas sent to the model. */
export const WRITE_TOOL_SPECS: readonly WriteToolSpec[] = [
  setKeyLimit,
  setKeyAccounts,
  setKeyModels,
  setKeyConcurrency,
  manageGatewayKey,
  manageAccountGroup,
  manageRoutingGroup,
  manageAccount,
  setProviderFallback,
  setAgentModel,
  setMagpieSetting,
];

const WRITE_BY_NAME = new Map(WRITE_TOOL_SPECS.map((s) => [s.name, s]));

/** Validates a write tool call into a pending action for the user to confirm; nothing runs yet. */
export async function planWriteAction(
  name: string,
  args: ToolArgs = {},
  ctx: WritePlanContext,
): Promise<PendingActionPlan> {
  const spec = WRITE_BY_NAME.get(name);
  if (!spec) throw new Error(`Unknown write tool: ${name}`);
  const route: WriteRoute = !ctx.magpie.hasAdmin && ctx.cli ? "cli" : "api";
  const { title, steps } = await spec.plan(args, ctx, route);
  if (steps.some(usesCli) && !ctx.cli)
    throw new Error(
      "magpie's management API has no call for this change, and the magpie CLI cannot run here (magpie is on another computer, or not installed here). Give the user the magpie command to run instead.",
    );
  if (
    steps.some((x) => !usesCli(x)) &&
    !ctx.magpie.hasAdmin &&
    !(steps.every((x) => "issue" in x) && !ctx.magpie.remote)
  )
    throw new Error(NEEDS_ADMIN_KEY);
  return {
    actionId: crypto.randomBytes(4).toString("hex"),
    tool: name,
    title: title || t(spec.label),
    reason: String(args.reason || "").trim(),
    steps,
    commandPreview: steps.map(stepPreview).join(" && "),
    status: "pending",
    output: "",
  };
}

/**
 * Runs a confirmed action's steps in order, stopping at the first failure; magpie's cache is cleared after a
 * change so the page shows it. Output is masked before it reaches the page.
 */
export async function executePendingAction(
  action: Pick<PendingActionPlan, "steps">,
  ctx: StepContext,
): Promise<StepsResult> {
  const res = await runSteps(action.steps, ctx);
  return {
    ok: res.ok,
    output: maskKeys(res.output) || (res.ok ? t("Applied") : ""),
    error: res.ok ? "" : maskKeys(res.error) || t("Execution failed"),
  };
}
