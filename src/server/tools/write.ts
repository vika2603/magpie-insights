// Write tools of the AI assistant. A write tool never changes magpie directly: it validates the
// arguments into the steps of a pending action (steps.ts), which run only after the user confirms it
// on the page. With the plugin's admin key the steps call magpie's management API where it has a call
// for the change; without one, the local magpie CLI makes the same change. What the API has no call for
// (agents' models, magpie's settings, subscription sign-ins, provider fallback, a key's memory
// permission) always runs the CLI. Each tool also describes its change for the card (change.ts), with magpie's
// values before it read when it is planned.
import crypto from "node:crypto";
import { msg, t } from "../../shared/i18n.ts";
import type { ActionChange, ActionChangeRow, ActionNote, ActionRisk } from "../../shared/types.ts";
import { loadLookup, type ResolvedKey, resolveKey } from "../lookup.ts";
import type { GatewayKeyLimit } from "../magpie.ts";
import { maskKeys } from "../util.ts";
import {
  accountNames,
  accountRule,
  accountsText,
  amountText,
  capLabel,
  capText,
  cliRead,
  findGroup,
  freshGroups,
  inSentence,
  joinNames,
  type KeyFacts,
  keyFromRecords,
  knownLimit,
  limitPhrase,
  limitRows,
  maxRisk,
  modelsText,
  onOff,
  parseRoutingGroup,
  periodName,
  perPeriod,
  readKeys,
  rowIf,
  type StoredLimit,
  sameKind,
  sameLimit,
  sendableLimit,
  sentences,
  tokensText,
  UNKNOWN_KEY,
  usd,
} from "./change.ts";
import { assertPositional, SAFE_AGENTS, SAFE_SETTINGS } from "./cli.ts";
import { changeImpact } from "./impact.ts";
import { type ActionStep, runSteps, type StepContext, type StepsResult, stepPreview, usesCli } from "./steps.ts";
import type {
  ChangeDraft,
  PendingActionPlan,
  PlannedSteps,
  ToolArgs,
  WritePlanContext,
  WriteRoute,
  WriteToolSpec,
} from "./types.ts";
import { toolSchema } from "./types.ts";

/** Why a change whose limit names several models has no undo: one call adds a limit for one model. */
const NO_UNDO_CLI_LIMIT = msg(
  "Without an admin key, magpie's key list doesn't show a limit in full, so the card couldn't find this one again to remove it.",
);
const NO_UNDO_UNKNOWN_LIMIT = msg("This limit has settings the card doesn't know, so it can't put it back as it was.");

/** set_key_limit's actions that only a card's Undo plans. */
const UNDO_LIMIT_ACTIONS = new Set(["drop", "put", "restore"]);

const NEEDS_ADMIN_KEY =
  "This change goes through magpie's management API, which needs an admin key: ask the user to set one in Insights' settings. The magpie CLI would also do, but it cannot run here (magpie is on another computer, or not installed here).";

/** Positional list arguments; each element is checked like a single positional. */
function positionalList(v: unknown, label: string): string[] {
  return (Array.isArray(v) ? v : []).map((x: unknown) => assertPositional(x, label));
}

/** A gateway key a call names, and what is known of its settings now. */
interface KeyState extends ResolvedKey {
  facts: KeyFacts;
}

/**
 * The gateway key a call names, resolved to its id and name; the id is checked as a positional because it may
 * reach the CLI. Its settings are read now, through the API or the CLI; a key neither lists is looked up in the last
 * 7 days of usage records.
 */
async function keyOf(args: ToolArgs, ctx: WritePlanContext): Promise<KeyState> {
  const ref = String(args.keyId ?? "").trim();
  const keys = ref ? await readKeys(ctx) : null;
  const lower = ref.toLowerCase();
  const hit = keys?.find((k) => k.id === ref) || keys?.find((k) => k.name.toLowerCase() === lower);
  let k: ResolvedKey = hit ? { id: hit.id, name: hit.name } : await resolveKey(args.keyId, ctx.magpie);
  if (!hit && ctx.ledger && k.id === k.name) k = keyFromRecords(k.id, ctx.ledger, ctx.now ?? Date.now()) ?? k;
  assertPositional(k.id, "keyId");
  return { ...k, facts: hit?.facts ?? UNKNOWN_KEY };
}

const keySubject = (k: KeyState): ActionChange["subject"] => ({ kind: "key", name: k.name });

const single = (title: string, step: ActionStep, change: ChangeDraft): PlannedSteps => ({
  title,
  steps: [step],
  change,
});
const keyCall = (call: string, body: Record<string, unknown>): ActionStep => ({ call: `gateway-keys/${call}`, body });
const keyCli = (...args: string[]): ActionStep => ({ cli: ["gateway-key", ...args] });

/** A limit's period as magpie stores it: day, week or month, or a number of days or hours. */
function limitPeriod(period: string): Record<string, unknown> {
  const n = /^(\d+)([dh])$/.exec(period);
  if (!n) return { period };
  return n[2] === "d" ? { period: "days", days: Number(n[1]) } : { period: "hours", hours: Number(n[1]) };
}

/** A limit an undo card carries in its arguments, as magpie stored it, with no field magpie does not store. */
function limitArg(v: unknown): StoredLimit {
  const l = knownLimit(v);
  if (!l) throw new Error("limit must be a limit as magpie stores it, with only the fields magpie stores");
  return l;
}

/** A limit's caps, cache reads and models as `magpie gateway-key limit add` takes them. */
function cliCapArgs(l: StoredLimit): string[] {
  return [
    ...(l.cost ? ["--cost", String(l.cost)] : []),
    ...(l.tokens ? ["--tokens", String(l.tokens)] : []),
    ...(l.cacheReads ? ["--cache-reads"] : []),
    ...(l.models || []).flatMap((m) => ["--model", m]),
  ];
}

/**
 * What adding `l` back does to the usage it counts: magpie counts a limit it adds from the start of its period, or,
 * for a total, rolling or account window limit, from when it is added; the time it counted from before is lost.
 */
function restartNote(l: StoredLimit): ActionNote | null {
  if (l.period === "day" || l.period === "week" || l.period === "month")
    return l.since
      ? { text: t("Its usage counts from the start of its period again, not from its reset at {time}."), time: l.since }
      : { text: t("Its usage counts from the start of its period, including what the key used while it was removed.") };
  // A limit that only stops the key at a share of an account's window counts nothing of its own.
  if (l.period === "account" && !l.cost && !l.tokens) return null;
  return l.since
    ? {
        text: t(
          "It counts from zero again when it is added back: what the key used since {time} no longer counts toward it.",
        ),
        time: l.since,
      }
    : { text: t("It counts from zero again when it is added back.") };
}

/**
 * What magpie does once a limit is reached, by its kind: a period's and a rolling limit's reset, a total limit's,
 * which never resets, or an account window's. `account` is the account as the page names it.
 */
function limitEffect(l: StoredLimit, account: string): string {
  const window = String(l.accountWindow || "");
  if (l.period === "account")
    return l.usedPct
      ? t("When the {window} window of account {account} reaches {pct}%, magpie stops the key.", {
          window,
          account,
          pct: l.usedPct,
        })
      : t("The limit follows the {window} window of account {account}.", { window, account });
  const models = l.models?.length ? l.models.join(", ") : "";
  if (l.period === "total")
    return models
      ? t(
          "Only requests to {models} count toward this limit. Once it is used up, magpie answers the key's requests with an error; the limit does not start over by itself.",
          { models },
        )
      : t(
          "Once the key has used this much in all, magpie answers its requests with an error; the limit does not start over by itself.",
        );
  return models
    ? t(
        "Only requests to {models} count toward this limit. Once it is used up in a period, magpie answers the key's requests with an error that says when it resets.",
        { models },
      )
    : t(
        "Once the key has used this much in a period, magpie answers its requests with an error that says when the limit resets.",
      );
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
 * A routing group as magpie's management API lists it; empty fields are left out. `members` also lists the models
 * its patterns (`match`) matched when it was read, which are in `matched`.
 */
interface RoutingGroupRecord {
  id: string;
  name: string;
  members?: string[];
  match?: string[];
  matched?: string[];
  routing?: string;
  affinity?: string;
  compact?: number;
  note?: string;
}

/** magpie's routing groups and its model catalog (GET admin/routing-groups). */
interface RoutingGroupsAnswer {
  groups?: RoutingGroupRecord[];
  models?: { id: string }[];
}

/**
 * Model ids as a routing group's members: each the catalog's own id ("<provider>/<model>"), or the one id ending in
 * "/<model>"; a pattern such as claude/* goes to `match`, which magpie fills each time it reads the group.
 */
function groupModels(state: RoutingGroupsAnswer | null, list: string[]): { members: string[]; match: string[] } {
  if (!state) throw new Error(NEEDS_ADMIN_KEY);
  const ids = (state.models || []).map((m) => m.id);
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
  async plan(args, ctx, route) {
    const act = args.action;
    if (UNDO_LIMIT_ACTIONS.has(String(act)) && !ctx.undo)
      throw new Error(`Unknown limit action: ${act}. Use one of: add, account, off, reset, remove`);
    const k = await keyOf(args, ctx);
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
    const limits = k.facts.limits;
    /** The change of a key's limits to `after`, for the card. */
    const draft = (
      after: StoredLimit[] | null,
      rest: Omit<ChangeDraft, "subject" | "rows" | "basis">,
    ): ChangeDraft => ({
      subject: keySubject(k),
      rows: after ? limitRows(limits, after) : [],
      basis: limits,
      ...rest,
    });
    /**
     * A new limit, or a change of the key's limit of the same kind, which magpie keeps one of: through the API it is
     * set at that limit's place; the CLI cannot change one, so it adds as asked.
     */
    const setLimit = (
      limit: StoredLimit,
      newTitle: string,
      rest: Omit<ChangeDraft, "subject" | "rows" | "basis" | "undo" | "noUndo">,
    ): PlannedSteps => {
      const at = limits ? limits.findIndex((l) => sameKind(l, limit)) : -1;
      if (at < 0) {
        // Undo removes the limit found by what it is, not by its place, which other changes may move.
        const undo = dropUndo(limit);
        return single(
          newTitle,
          route === "cli"
            ? limitCli("add", ...cliLimitArgs(limit), ...capOptions)
            : { addLimit: { key: k.id, limit: { ...limit } } },
          draft(limits ? [...limits, limit] : [limit], { ...rest, ...undo }),
        );
      }
      const old = (limits as StoredLimit[])[at];
      const merged = { ...old, ...limit };
      return single(
        changeTitle(k.name, old, merged),
        route === "cli"
          ? limitCli("add", ...cliLimitArgs(limit), ...capOptions)
          : keyCall("limit-key", { key: k.id, limit: sendableLimit(merged), index: at }),
        draft(
          (limits as StoredLimit[]).map((l, i) => (i === at ? merged : l)),
          // Undo puts back the whole limit it had, so a field the change added goes again.
          { ...rest, ...putUndo(old, merged) },
        ),
      );
    };
    /** Arguments of this tool that undo a change of the key's limits; `action` is one only undo cards plan. */
    function undoLimit(action: "drop" | "put" | "restore", more: Record<string, unknown>) {
      return { tool: "set_key_limit", args: { keyId: k.id, action, ...more } };
    }
    /**
     * Undo of adding `l`: removing it, found again by what it is. That needs the key's limits read in full, which
     * only the management API gives; the CLI's list rounds costs and leaves out whether cache reads count.
     */
    function dropUndo(l: StoredLimit): Pick<ChangeDraft, "undo" | "noUndo"> {
      if (route === "cli") return { noUndo: t(NO_UNDO_CLI_LIMIT) };
      return limits ? { undo: undoLimit("drop", { limit: sendableLimit(l) }) } : {};
    }
    /** Undo of replacing `old`, read from magpie, with `next`: putting `old` back whole, when the card knows it all. */
    function putUndo(old: StoredLimit, next: StoredLimit): Pick<ChangeDraft, "undo" | "noUndo"> {
      if (!knownLimit(old)) return { noUndo: t(NO_UNDO_UNKNOWN_LIMIT) };
      return { undo: undoLimit("put", { limit: old, from: next }) };
    }
    /** Undo of removing `l`, read from magpie: adding it back, when the card knows it all. */
    function restoreUndo(l: StoredLimit, at: number): Pick<ChangeDraft, "undo" | "noUndo"> {
      if (!knownLimit(l)) return { noUndo: t(NO_UNDO_UNKNOWN_LIMIT) };
      return { undo: undoLimit("restore", { limit: l, at }) };
    }
    /** A card that cannot make its change as planned: it says why and offers only Cancel. */
    const blocked = (title: string, why: string): PlannedSteps => ({
      title,
      steps: [],
      change: { subject: keySubject(k), rows: [], effect: "", risk: "low", basis: limits, blocked: why },
    });
    // Limits of an undo card, which the card that planned it read in full.
    if (act === "drop" || act === "put") {
      const target = limitArg(args.limit);
      const from = act === "put" ? limitArg(args.from) : target;
      const at = limits ? limits.findIndex((l) => sameKind(l, from)) : -1;
      const now = limits?.[at];
      const title =
        act === "drop"
          ? t("Remove key {name}'s limit of {limit}", { name: k.name, limit: limitPhrase(target) })
          : changeTitle(k.name, now ?? from, target);
      if (!limits)
        return blocked(title, t("The key's limits couldn't be read, so the card can't tell which to change."));
      if (!now)
        return blocked(
          title,
          t("Key {name} no longer has its limit of {limit}, so there is nothing to undo.", {
            name: k.name,
            limit: limitPhrase(from),
          }),
        );
      if (!sameLimit(now, from))
        return blocked(
          title,
          t("Key {name}'s limit was changed since: it is now {limit}. The card leaves it as it is.", {
            name: k.name,
            limit: limitPhrase(now),
          }),
        );
      if (act === "drop")
        return single(
          title,
          route === "cli" ? limitCli("remove", String(at + 1)) : keyCall("limit-key", { key: k.id, index: at }),
          draft(
            limits.filter((_, i) => i !== at),
            {
              effect: t("This limit no longer applies; the key's other limits stay."),
              risk: "medium",
              ...restoreUndo(now, at),
            },
          ),
        );
      if (route === "cli")
        return blocked(
          title,
          t("Only magpie's management API can put this limit back as it was: add an admin key in the settings."),
        );
      return single(
        title,
        keyCall("limit-key", { key: k.id, limit: sendableLimit(target), index: at }),
        draft(
          limits.map((l, i) => (i === at ? target : l)),
          {
            effect: t("The limit is as it was before; what the key used toward it still counts."),
            risk: "medium",
            ...putUndo(now, target),
          },
        ),
      );
    }
    if (act === "restore") {
      const l = limitArg(args.limit);
      const was = Number(args.at);
      const title = t("Add back key {name}'s limit of {limit}", { name: k.name, limit: limitPhrase(l) });
      const there = limits?.find((x) => sameKind(x, l));
      if (there)
        return blocked(
          title,
          sameLimit(there, l)
            ? t("Key {name} has this limit again already.", { name: k.name })
            : t("Key {name} has a limit of this kind again ({limit}), and magpie keeps one of each kind.", {
                name: k.name,
                limit: limitPhrase(there),
              }),
        );
      // A limit cannot be put at a place in the list, only after the others.
      const notes: ActionNote[] = [];
      const restart = restartNote(l);
      if (restart) notes.push(restart);
      if (limits && Number.isInteger(was) && was < limits.length)
        notes.push({
          text: t("magpie adds it after the key's other limits, as limit #{n}; it was #{was}.", {
            n: limits.length + 1,
            was: was + 1,
          }),
        });
      const sent = sendableLimit(l);
      return single(
        title,
        route === "cli"
          ? limitCli("add", ...cliLimitArgs(l), ...cliCapArgs(l))
          : { addLimit: { key: k.id, limit: { ...sent } } },
        draft(limits ? [...limits, sent] : [sent], {
          effect: limitEffect(l, l.account ? (await loadLookup(ctx.magpie)).formatRef(l.account) : ""),
          risk: "medium",
          ...(notes.length ? { notes } : {}),
          ...dropUndo(sent),
          // A total limit counts from when it was added, and an account window's from the account: the records of the
          // last days measure neither.
          ...(l.period !== "account" && l.period !== "total"
            ? {
                query: {
                  kind: "limit" as const,
                  key: k.id,
                  period: periodName(l),
                  ...(l.cost ? { cost: l.cost } : {}),
                  ...(l.tokens ? { tokens: l.tokens } : {}),
                  ...(l.models?.length ? { models: l.models } : {}),
                },
              }
            : {}),
        }),
      );
    }
    if (act === "add") {
      const period = String(args.period || "").trim();
      if (!/^(day|week|month|\d+[dh])$/.test(period)) throw new Error(`Unsupported limit period: ${period}`);
      if (!caps.cost && !caps.tokens) throw new Error("At least one of cost or tokens must be a positive number");
      const limit: StoredLimit = { ...limitPeriod(period), ...caps, ...models };
      const phrase = t("{amount} {per}", { amount: amountText(caps.cost, caps.tokens), per: perPeriod(period) });
      return setLimit(
        limit,
        model
          ? t("Limit key {name}'s requests to {models} to {limit}", { name: k.name, models: model, limit: phrase })
          : t("Limit key {name} to {limit}", { name: k.name, limit: phrase }),
        {
          effect: limitEffect(limit, ""),
          risk: "medium",
          query: { kind: "limit", key: k.id, period, ...caps, ...(model ? { models: [model] } : {}) },
        },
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
      const lookup = await loadLookup(ctx.magpie);
      const account = lookup.formatRef(acc);
      const limit: StoredLimit = {
        period: "account",
        account: acc,
        accountWindow: window,
        ...(stop !== undefined ? { usedPct: stop } : {}),
        ...caps,
        ...models,
      };
      return setLimit(
        limit,
        stop !== undefined
          ? t("Stop key {name} when account {account}'s {window} window reaches {pct}%", {
              name: k.name,
              account,
              window,
              pct: stop,
            })
          : t("Limit key {name} by account {account}'s {window} window", { name: k.name, account, window }),
        {
          effect: limitEffect(limit, account),
          risk: "medium",
        },
      );
    }
    if (act === "off") {
      // One call adds one limit back, so only a single limit can be undone.
      let undo: Pick<ChangeDraft, "undo" | "noUndo"> = {};
      if (limits?.length === 1) undo = restoreUndo(limits[0], 0);
      else if (limits && limits.length > 1)
        undo = { noUndo: t("Its {n} limits can't be added back in one step.", { n: limits.length }) };
      return single(
        t("Turn off all of key {name}'s limits", { name: k.name }),
        route === "cli" ? limitCli("off") : keyCall("limit-key", { key: k.id }),
        {
          ...draft(limits ? [] : null, {
            effect: t("The key's own limits are turned off; magpie no longer caps its spend or tokens."),
            risk: limits && limits.length > 1 ? "high" : "medium",
            ...undo,
          }),
          ...(limits ? {} : { rows: [{ label: t("Limits"), before: null, after: t("None") }] }),
        },
      );
    }
    // The CLI numbers limits from 1, as the model does; the API from 0.
    if (act === "reset") {
      const index = limitIndex(args.index, false);
      const used = k.facts.used;
      const usedText = (l: GatewayKeyLimit, zero = false) =>
        joinNames(
          [
            l.costLimit ? `${usd(zero ? 0 : l.cost || 0)} / ${usd(l.costLimit)}` : "",
            l.tokenLimit ? `${tokensText(zero ? 0 : l.tokens || 0)} / ${tokensText(l.tokenLimit)}` : "",
          ].filter(Boolean),
        );
      let counted = used;
      if (used && index !== undefined) counted = used[index] ? [used[index]] : [];
      const label = index !== undefined ? t("Used toward limit #{n}", { n: index + 1 }) : t("Used toward its limits");
      return single(
        index !== undefined
          ? t("Reset key {name}'s usage of limit #{n} to zero", { name: k.name, n: index + 1 })
          : t("Reset key {name}'s limit usage to zero", { name: k.name }),
        route === "cli"
          ? limitCli("reset", ...(index !== undefined ? [String(index + 1)] : []))
          : keyCall("reset-limit-key", { key: k.id, ...(index !== undefined ? { index } : {}) }),
        {
          subject: keySubject(k),
          rows: counted?.length
            ? rowIf(label, joinNames(counted.map((l) => usedText(l))), joinNames(counted.map((l) => usedText(l, true))))
            : [{ label, before: null, after: usd(0) }],
          effect:
            index !== undefined
              ? t("What the key has used toward this limit counts from zero again.")
              : t("What the key has used toward its limits counts from zero again."),
          risk: "medium",
          noUndo: t("What the key had used can't be put back."),
          // What the key uses grows with its traffic; only its limits tell whether the reset still fits.
          basis: limits,
        },
      );
    }
    if (act === "remove") {
      const index = limitIndex(args.index, true);
      const removed = limits?.[index];
      return single(
        removed
          ? t("Remove key {name}'s limit of {limit}", { name: k.name, limit: limitPhrase(removed) })
          : t("Remove limit #{n} of key {name}", { name: k.name, n: index + 1 }),
        route === "cli" ? limitCli("remove", String(index + 1)) : keyCall("limit-key", { key: k.id, index }),
        {
          ...draft(removed && limits ? limits.filter((_, i) => i !== index) : null, {
            effect: t("This limit no longer applies; the key's other limits stay."),
            risk: "medium",
            ...(removed ? restoreUndo(removed, index) : {}),
          }),
          ...(removed
            ? {}
            : { rows: [{ label: t("Limit #{n}", { n: index + 1 }), before: null, after: t("Removed") }] }),
        },
      );
    }
    throw new Error(`Unknown limit action: ${act}`);
  },
};

/** The period of a limit, and an account window's options, as `magpie gateway-key limit add` takes them. */
function cliLimitArgs(l: StoredLimit): string[] {
  if (l.period !== "account") return [periodName(l)];
  return [
    "account",
    "--account",
    String(l.account),
    "--window",
    String(l.accountWindow),
    ...(l.usedPct ? ["--stop-at", String(l.usedPct)] : []),
  ];
}

/** The title of a change of a key's limit: "Raise key a's daily spend limit from $20 to $50". */
function changeTitle(name: string, old: StoredLimit, next: StoredLimit): string {
  const metrics = (["cost", "tokens"] as const).filter((m) => (next[m] ?? 0) !== (old[m] ?? 0));
  if (metrics.length === 1 && old.period !== "account") {
    const m = metrics[0];
    const fmt = m === "cost" ? usd : tokensText;
    const params = {
      name,
      limit: inSentence(capLabel(periodName(old), m)),
      from: fmt(old[m] ?? 0),
      to: fmt(next[m] ?? 0),
    };
    // A cap the limit gains or loses is added or removed, not raised from or lowered to zero.
    if (!old[m]) return t("Add a {limit} of {to} to key {name}", params);
    if (!next[m]) return t("Remove key {name}'s {limit} of {from}", params);
    return (next[m] ?? 0) > (old[m] ?? 0)
      ? t("Raise key {name}'s {limit} from {from} to {to}", params)
      : t("Lower key {name}'s {limit} from {from} to {to}", params);
  }
  return t("Change key {name}'s limit from {from} to {to}", { name, from: limitPhrase(old), to: limitPhrase(next) });
}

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
  async plan(args, ctx, route) {
    const [k, lookup, groups] = await Promise.all([keyOf(args, ctx), loadLookup(ctx.magpie), freshGroups(ctx)]);
    const list = positionalList(args.accounts, "accounts");
    if (!list.length) throw new Error("accounts must not be empty");
    const accounts = joinNames(list.map((x) => lookup.formatRef(x)));
    const all = list.includes("all");
    const groupNames = groups && new Map(groups.map((g) => [g.id, g.name]));
    const before = k.facts.accounts;
    const rule = all ? null : accountRule(list, lookup, groups);
    return single(
      all
        ? t("Let key {name} use every account", { name: k.name })
        : t("Limit key {name} to accounts {accounts}", { name: k.name, accounts }),
      route === "cli"
        ? keyCli("accounts", k.id, ...list)
        : keyCall("accounts-key", { key: k.id, accounts: all ? [] : list }),
      {
        subject: keySubject(k),
        rows: rowIf(
          t("Allowed accounts"),
          before && accountsText(before, lookup, groupNames),
          accountsText(all ? [] : list, lookup, groupNames),
        ),
        effect: all
          ? t("The key may use every account.")
          : t("The key's requests are served only by the accounts this list allows."),
        // Every account, as a narrower list, can let the key spend where it could not.
        risk: "medium",
        basis: before,
        ...(before
          ? { undo: { tool: "set_key_accounts", args: { keyId: k.id, accounts: before.length ? before : ["all"] } } }
          : {}),
        ...(rule ? { query: { kind: "accounts", keys: [k.id], ...rule } } : {}),
      },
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
  async plan(args, ctx, route) {
    const k = await keyOf(args, ctx);
    const list = positionalList(args.models, "models");
    if (!list.length) throw new Error("models must not be empty");
    let models = list;
    if (list.includes("all")) models = [];
    // magpie's mark for no model at all
    else if (list.includes("none")) models = ["-"];
    const before = k.facts.models;
    let title = t("Limit key {name} to models {models}", { name: k.name, models: joinNames(list) });
    let effect = t("Requests for any other model are refused with an error that names the models the key may use.");
    let risk: ActionRisk = "medium";
    if (!models.length) {
      // Every model can let the key spend on models it could not use; medium as a narrower list is.
      title = t("Let key {name} use every model", { name: k.name });
      effect = t("The key may use every model.");
    } else if (models[0] === "-") {
      title = t("Stop key {name} from using any model", { name: k.name });
      effect = t("The key may use no model, only MCP servers.");
      risk = "high";
    }
    let undoModels = before;
    if (before && !before.length) undoModels = ["all"];
    else if (before?.[0] === "-") undoModels = ["none"];
    return single(
      title,
      route === "cli" ? keyCli("models", k.id, ...list) : keyCall("models-key", { key: k.id, models }),
      {
        subject: keySubject(k),
        rows: rowIf(t("Allowed models"), before && modelsText(before), modelsText(models)),
        effect,
        risk,
        basis: before,
        ...(undoModels ? { undo: { tool: "set_key_models", args: { keyId: k.id, models: undoModels } } } : {}),
        ...(models.length ? { query: { kind: "models", key: k.id, allow: models[0] === "-" ? [] : models } } : {}),
      },
    );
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
  async plan(args, ctx, route) {
    const k = await keyOf(args, ctx);
    const c = args.concurrency !== undefined && args.concurrency !== "" ? String(args.concurrency).trim() : "";
    const s = args.sessions !== undefined && args.sessions !== "" ? String(args.sessions).trim() : "";
    if (!c && !s) throw new Error("At least one of concurrency or sessions must be provided");
    const steps: ActionStep[] = [];
    const { maxConcurrency: beforeC, maxSessions: beforeS } = k.facts;
    const rows: ActionChangeRow[] = [];
    const effects: string[] = [];
    const risks: ActionRisk[] = ["low"];
    const undo: Record<string, unknown> = { keyId: k.id };
    let undoable = true;
    /** Raising a cap, or leaving it as it is, blocks nothing; setting, lowering or removing one is medium. */
    const capRisk = (before: number | null, after: number): ActionRisk =>
      before === after || (before !== null && before > 0 && after > before) ? "low" : "medium";
    const titles: string[] = [];
    let query: ChangeDraft["query"];
    if (c) {
      const maxConcurrency = capOf(c, "concurrency");
      steps.push(
        route === "cli"
          ? keyCli("concurrency", k.id, maxConcurrency ? String(maxConcurrency) : "off")
          : keyCall("concurrency-key", { key: k.id, maxConcurrency }),
      );
      rows.push(
        ...rowIf(t("Max concurrent requests"), beforeC === null ? null : capText(beforeC), capText(maxConcurrency)),
      );
      effects.push(
        maxConcurrency
          ? t("At most {n} of the key's requests run at once; the rest wait their turn.", { n: maxConcurrency })
          : t("The key's requests at once are no longer capped."),
      );
      risks.push(capRisk(beforeC, maxConcurrency));
      titles.push(capTitle(k.name, t("requests at once"), beforeC, maxConcurrency));
      if (beforeC === null) undoable = false;
      else undo.concurrency = beforeC ? String(beforeC) : "off";
      if (maxConcurrency) query = { kind: "concurrency", key: k.id, cap: maxConcurrency };
    }
    if (s) {
      const maxSessions = capOf(s, "session count");
      steps.push(
        route === "cli"
          ? keyCli("sessions", k.id, maxSessions ? String(maxSessions) : "off")
          : keyCall("sessions-key", { key: k.id, maxSessions }),
      );
      rows.push(
        ...rowIf(t("Max concurrent conversations"), beforeS === null ? null : capText(beforeS), capText(maxSessions)),
      );
      effects.push(
        maxSessions
          ? t(
              "At most {n} of the key's conversations run at once; a new one past them is turned away until one has been idle 30 minutes.",
              { n: maxSessions },
            )
          : t("The key's conversations at once are no longer capped."),
      );
      risks.push(capRisk(beforeS, maxSessions));
      titles.push(capTitle(k.name, t("conversations at once"), beforeS, maxSessions));
      if (beforeS === null) undoable = false;
      else undo.sessions = beforeS ? String(beforeS) : "off";
    }
    const title =
      c && s
        ? t("Set key {name}'s caps to {requests} requests and {sessions} conversations at once", {
            name: k.name,
            requests: capText(capOf(c, "concurrency")),
            sessions: capText(capOf(s, "session count")),
          })
        : titles[0];
    return {
      title,
      steps,
      change: {
        subject: keySubject(k),
        rows,
        effect: sentences(effects),
        risk: maxRisk(...risks),
        basis: { maxConcurrency: beforeC, maxSessions: beforeS },
        ...(undoable ? { undo: { tool: "set_key_concurrency", args: undo } } : {}),
        ...(query ? { query } : {}),
      },
    };
  },
};

/** The title of a change of one of a key's caps on `what` ("requests at once"), from `before` (null: unread) to `after`. */
function capTitle(name: string, what: string, before: number | null, after: number): string {
  if (!after) return t("Remove key {name}'s cap on {what}", { name, what });
  if (before && before !== after)
    return after > before
      ? t("Raise key {name}'s cap on {what} from {from} to {to}", { name, what, from: before, to: after })
      : t("Lower key {name}'s cap on {what} from {from} to {to}", { name, what, from: before, to: after });
  return t("Cap key {name}'s {what} at {n}", { name, what, n: after });
}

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
  async plan(args, ctx, route) {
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
      const rows: ActionChangeRow[] = [{ label: t("Valid for"), before: "", after: ttl }];
      if (issue.models) rows.push({ label: t("Allowed models"), before: "", after: joinNames(listOf(args.models)) });
      if (issue.accounts)
        rows.push({ label: t("Allowed accounts"), before: "", after: joinNames(listOf(args.accounts)) });
      if (issue.cost) rows.push({ label: t("Spend limit"), before: "", after: usd(Number(issue.cost)) });
      if (issue.readOnly) rows.push({ label: t("Access"), before: "", after: t("Read-only") });
      return single(
        args.name
          ? t("Issue key {name}, which stops working after {ttl}", { ttl, name: String(issue.name) })
          : t("Issue a short-lived key that stops working after {ttl}", { ttl }),
        { issue },
        {
          subject: { kind: "key", name: args.name ? String(issue.name) : t("New short-lived key") },
          rows,
          effect: t("magpie makes a new key that stops working by itself after {ttl}.", { ttl }),
          // A key that can call models can spend money until it expires.
          risk: issue.readOnly ? "low" : "medium",
          noUndo: t(
            "The key's secret is shown once, and the card can't take the key back; it stops working by itself after {ttl}.",
            { ttl },
          ),
        },
      );
    }
    if (act === "access" || act === "quotas" || act === "memory") {
      const k = await keyOf(args, ctx);
      const val = String(args.value || "").trim();
      const ok = act === "access" ? ["read-only", "full"].includes(val) : ["on", "off"].includes(val);
      if (!ok) throw new Error(`Invalid value for ${act}: ${val}`);
      const on = val === "on" || val === "read-only";
      const was = { access: k.facts.readOnly, quotas: k.facts.quotas, memory: k.facts.memory }[act];
      const change = (
        rows: ActionChangeRow[],
        effect: string,
        risk: ActionRisk,
        query?: ChangeDraft["query"],
      ): ChangeDraft => ({
        subject: keySubject(k),
        rows,
        effect,
        risk,
        basis: was,
        ...(was !== null
          ? { undo: { tool: "manage_gateway_key", args: { action: act, keyId: k.id, value: undoValue(act, was) } } }
          : {}),
        ...(query ? { query } : {}),
      });
      if (act === "access") {
        const access = (readOnly: boolean) => (readOnly ? t("Read-only") : t("Full access"));
        const draft = change(
          rowIf(t("Access"), was === null ? null : access(was), access(on)),
          on
            ? t("The key can only read quotas and usage; it can no longer use any model, MCP server or write.")
            : t("The key gets full access: models, MCP servers and writes."),
          on ? "high" : "medium",
          on ? { kind: "key", key: k.id } : undefined,
        );
        return single(
          on ? t("Make key {name} read-only", { name: k.name }) : t("Give key {name} full access", { name: k.name }),
          route === "cli" ? keyCli(act, k.id, val) : keyCall("access-key", { key: k.id, readOnly: on }),
          draft,
        );
      }
      if (act === "quotas") {
        const draft = change(
          rowIf(t("Told its quotas"), was === null ? null : onOff(was), onOff(on)),
          on
            ? t("A key held to a budget, models or accounts is told the quotas of what it may use.")
            : t("The key is no longer told the quotas of what it may use."),
          "low",
        );
        return single(
          on
            ? t("Tell key {name} the quotas of what it may use", { name: k.name })
            : t("Stop telling key {name} its quotas", { name: k.name }),
          route === "cli" ? keyCli(act, k.id, val) : keyCall("quotas-key", { key: k.id, quotas: on }),
          draft,
        );
      }
      // magpie keeps a key's memory permission out of its management API
      return single(
        on
          ? t("Let key {name}'s agents on other computers use Magpie Memory", { name: k.name })
          : t("Stop key {name}'s agents on other computers using Magpie Memory", { name: k.name }),
        keyCli(act, k.id, val),
        change(
          rowIf(t("Magpie Memory"), was === null ? null : onOff(was), onOff(on)),
          on
            ? t("The key's agents on other computers may read and save Magpie Memory.")
            : t("The key's agents on other computers can no longer read or save Magpie Memory."),
          "medium",
        ),
      );
    }
    throw new Error(`Unknown gateway key action: ${act}`);
  },
};

/** The value of manage_gateway_key that sets a switch back to `on`. */
function undoValue(act: "access" | "quotas" | "memory", on: boolean): string {
  if (act === "access") return on ? "read-only" : "full";
  return on ? "on" : "off";
}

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
  async plan(args, ctx, route) {
    const act = args.action;
    const gName = assertPositional(args.name, "name");
    const [groups, keys, lookup] = await Promise.all([freshGroups(ctx), readKeys(ctx), loadLookup(ctx.magpie)]);
    const g = groups && findGroup(groups, gName);
    const name = g?.name || gName;
    const subject = { kind: "accountGroup", name } as const;
    const members = (refs: readonly string[]) => joinNames(refs.map((r) => lookup.formatRef(r)));
    /** The keys whose accounts name the group, which follow its members; null when they cannot be read. */
    const users =
      g && keys
        ? keys.filter((k) => (k.facts.accounts || []).some((a) => a === `@${g.id}` || a === `@${g.name}`))
        : null;
    if (act === "add" || act === "set") {
      const list = positionalList(args.accounts, "accounts");
      if (!list.length) throw new Error("Account group members must not be empty");
      const step: ActionStep =
        route === "cli"
          ? keyCli("groups", act, gName, ...list)
          : { accountGroup: { action: act, ref: gName, accounts: list } };
      if (act === "add")
        return single(t("Create account group {name}", { name: gName }), step, {
          subject,
          rows: [{ label: t("Members"), before: "", after: members(list) }],
          effect: t("A new group; gateway keys can name it as @{name} in their accounts.", { name: gName }),
          risk: "low",
          basis: groups && Boolean(g),
          ...(groups && !g ? { undo: { tool: "manage_account_group", args: { action: "remove", name: gName } } } : {}),
        });
      const before = g ? (g.accounts ?? []) : null;
      const removed = before?.filter((a) => !list.includes(a)) ?? [];
      const added = before ? list.filter((a) => !before.includes(a)) : [];
      let title = t("Change account group {name}'s members", { name });
      if (before && removed.length && !added.length)
        title = t("Take {accounts} out of account group {name}", { name, accounts: members(removed) });
      else if (before && added.length && !removed.length)
        title = t("Add {accounts} to account group {name}", { name, accounts: members(added) });
      const deny = removed.flatMap((a) => accountNames(a, lookup));
      return single(title, step, {
        subject,
        rows: rowIf(t("Members"), before && members(before), members(list)),
        effect: t("Gateway keys that name @{name} in their accounts follow its new members.", { name }),
        risk: "medium",
        basis: before,
        ...(before
          ? { undo: { tool: "manage_account_group", args: { action: "set", name: g?.name, accounts: before } } }
          : {}),
        ...(users?.length && deny.length
          ? { query: { kind: "accounts", keys: users.map((k) => k.id), allow: null, deny } }
          : {}),
      });
    }
    if (act === "rename") {
      const nn = assertPositional(args.newName, "newName");
      return single(
        t("Rename account group {name} to {newName}", { name, newName: nn }),
        route === "cli"
          ? keyCli("groups", "rename", gName, nn)
          : { accountGroup: { action: "rename", ref: gName, name: nn } },
        {
          subject,
          rows: [{ label: t("Name"), before: g ? g.name : null, after: nn }],
          effect: t("Only the name changes; its members stay the same."),
          risk: "low",
          basis: g?.name ?? null,
          ...(g
            ? { undo: { tool: "manage_account_group", args: { action: "rename", name: nn, newName: g.name } } }
            : {}),
        },
      );
    }
    if (act === "remove")
      return single(
        t("Delete account group {name}", { name }),
        route === "cli" ? keyCli("groups", "remove", gName) : { accountGroup: { action: "remove", ref: gName } },
        {
          subject,
          rows: [{ label: t("Members"), before: g ? members(g.accounts ?? []) : null, after: t("Deleted") }],
          effect: t("The group is deleted. magpie refuses while a gateway key still names it."),
          risk: "high",
          basis: g?.accounts ?? null,
          noUndo: t("A deleted group can't be restored from the card."),
          ...(users?.length
            ? {
                impact: [
                  {
                    tone: "warn",
                    text: t("Still named by gateway keys {keys}: take it off them first", {
                      keys: joinNames(users.map((k) => k.name)),
                    }),
                  },
                ],
              }
            : {}),
        },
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
  async plan(args, ctx, route) {
    const { magpie } = ctx;
    const act = args.action;
    const id = assertPositional(args.idOrName, "idOrName");
    let state: RoutingGroupsAnswer | null = null;
    let readError: unknown = null;
    if (magpie.hasAdmin) {
      try {
        state = await magpie.adminRead<RoutingGroupsAnswer>("routing-groups");
      } catch (e) {
        readError = e;
      }
    }
    const groups = state?.groups || [];
    const lower = id.toLowerCase();
    let g = groups.find((x) => x.id === id) || groups.find((x) => x.name?.toLowerCase() === lower) || null;
    // Without an admin key, the CLI shows a group it knows; compact and note are not in what it shows.
    let shownByCli = false;
    if (!magpie.hasAdmin && ctx.cli && ctx.bin && act !== "add") {
      const out = await cliRead(ctx.bin, ["group", id]);
      const shown = out === null ? null : parseRoutingGroup(out);
      if (shown) {
        g = {
          id: shown.id,
          name: shown.name,
          members: shown.models,
          match: shown.patterns,
          routing: shown.routing,
          affinity: shown.stays,
        };
        shownByCli = true;
      }
    }
    // magpie's calls take the group's id; the user may have named it.
    const gid = g?.id || id;
    const subject = { kind: "routingGroup", name: g?.name || id } as const;
    const listText = (list: readonly string[]) => (list.length ? joinNames(list) : t("None"));
    // A pattern's matches stay out: the group keeps the pattern, which matches models magpie adds later too.
    const ownMembers = (r: RoutingGroupRecord) => (r.members || []).filter((x) => !r.matched?.includes(x));
    const membersOf = (r: RoutingGroupRecord) => [...ownMembers(r), ...(r.match || [])];
    const compactText = (n: number | undefined): string => {
      if (!n) return t("Default");
      return n % 1000 ? String(n) : `${n / 1000}k`;
    };
    // magpie stores smart routing and auto stickiness as empty; the CLI names them.
    const routingOf = (r: RoutingGroupRecord) => r.routing || "smart";
    const staysOf = (r: RoutingGroupRecord) => r.affinity || "auto";
    if (act === "rm")
      return single(
        t("Delete routing group {id}", { id: g?.name || id }),
        route === "cli" ? { cli: ["group", "rm", gid] } : { call: "routing-groups/delete", body: { id: gid } },
        {
          subject,
          rows: [{ label: t("Models"), before: g ? listText(membersOf(g)) : null, after: t("Deleted") }],
          effect: t("The group is removed; a group magpie found by itself is hidden instead."),
          risk: "high",
          basis: g,
          noUndo: t("A deleted group can't be restored from the card: its rules and other settings would be lost."),
          query: { kind: "asked", model: `group/${g?.id || id}` },
        },
      );
    if (act !== "add" && act !== "set") throw new Error(`Unknown routing group action: ${act}`);
    const m = args.models ? String(args.models).trim() : "";
    const delta = m.startsWith("+=") || m.startsWith("-=") ? m.slice(0, 2) : "";
    const named = listOf(delta ? m.slice(2) : m);
    const fields: Record<string, unknown> = {};
    const steps: ActionStep[] = [];
    let after: string[] = named;
    if (route === "cli") {
      steps.push({ cli: groupCli(act, act === "set" ? gid : id, args) });
      if (g && delta) {
        const before = ownMembers(g);
        after = [
          ...(delta === "+="
            ? [...before, ...named.filter((x) => !before.includes(x))]
            : before.filter((x) => !named.includes(x))),
          ...(g.match || []),
        ];
      }
    } else if (m) {
      if (!state && readError) throw readError;
      const { members, match } = groupModels(state, named);
      if (delta) {
        if (act === "add") throw new Error("A new routing group takes its whole model list, without += or -=");
        if (match.length)
          throw new Error("Patterns such as claude/* replace the whole model list; give it without += or -=");
        steps.push({
          groupMembers: { id: gid, add: delta === "+=" ? members : [], remove: delta === "-=" ? members : [] },
        });
        const before = g ? ownMembers(g) : [];
        after = [
          ...(delta === "+="
            ? [...before, ...members.filter((x) => !before.includes(x))]
            : before.filter((x) => !members.includes(x))),
          ...(g?.match || []),
        ];
      } else {
        fields.members = members;
        fields.match = match;
        after = [...members, ...match];
      }
    }
    const routing = args.routing ? String(args.routing).trim().toLowerCase() : "";
    const stays = args.stays ? String(args.stays).trim().toLowerCase() : "";
    const note = args.note !== undefined ? String(args.note).replace(/[\0\r\n]/g, " ") : undefined;
    const compactArg = args.compact ? String(args.compact).trim() : "";
    // The CLI checks its own value; the API takes a number.
    const compact = compactArg && route === "api" ? compactOf(compactArg) : undefined;
    if (route === "api") {
      if (routing) {
        if (!(routing in ROUTINGS)) throw new Error(`Unknown routing strategy: ${routing}`);
        fields.routing = ROUTINGS[routing];
      }
      if (stays) {
        if (!(stays in STAYS)) throw new Error(`Unknown stays value: ${stays}`);
        fields.affinity = STAYS[stays];
      }
      if (compact !== undefined) fields.compact = compact;
      if (note !== undefined) fields.note = note;
      if (!steps.length && !Object.keys(fields).length)
        throw new Error("At least one property to change must be given (models/routing/stays/compact/note)");
      if (act === "add" && !fields.members && !fields.match) throw new Error("A new routing group needs its models");
    }
    // A group of the name given replaces the one there; the rows show what it had.
    const known = act === "add" ? Boolean(state) : Boolean(g);
    const was = (v: string): string | null => {
      if (g) return v;
      return known ? "" : null;
    };
    const rows: ActionChangeRow[] = [];
    if (m) {
      // Without the group's members read, a change by += or -= shows only what it adds or drops.
      let afterText = listText(after);
      if (!g && delta === "+=") afterText = t("Adds {models}", { models: joinNames(named) });
      else if (!g && delta === "-=") afterText = t("Drops {models}", { models: joinNames(named) });
      rows.push(...rowIf(t("Models"), was(g ? listText(membersOf(g)) : ""), afterText));
    }
    if (routing) rows.push(...rowIf(t("Routing"), was(g ? routingOf(g) : ""), routing));
    if (stays) rows.push(...rowIf(t("Stays"), was(g ? staysOf(g) : ""), stays));
    const unshown = (v: string): string | null => (shownByCli ? null : was(v));
    if (compactArg)
      rows.push(
        ...rowIf(
          t("Compact at"),
          unshown(compactText(g?.compact)),
          compact !== undefined ? compactText(compact) : compactArg,
        ),
      );
    if (note !== undefined) rows.push(...rowIf(t("Note"), unshown(g?.note || t("None")), note || t("None")));
    const name = g?.name || id;
    let title = t("Change routing group {id}: {fields}", {
      id: name,
      fields: joinNames(rows.map((r) => inSentence(r.label))),
    });
    const given = [
      m ? "models" : "",
      routing ? "routing" : "",
      stays ? "stays" : "",
      compactArg ? "compact" : "",
      note !== undefined ? "note" : "",
    ].filter(Boolean);
    const only = (field: string) => given.length === 1 && given[0] === field;
    if (act === "add")
      title = g ? t("Replace routing group {id}", { id: name }) : t("Create routing group {id}", { id });
    else if (only("models") && delta === "+=")
      title = t("Add {models} to routing group {id}", { id: name, models: joinNames(named) });
    else if (only("models") && delta === "-=")
      title = t("Take {models} out of routing group {id}", { id: name, models: joinNames(named) });
    else if (only("routing"))
      title = g
        ? t("Switch routing group {id} from {from} to {to} routing", { id: name, from: routingOf(g), to: routing })
        : t("Switch routing group {id} to {to} routing", { id: name, to: routing });
    let risk: ActionRisk = "medium";
    // Replacing a group loses its rules; a new one blocks nothing, unless magpie's groups could not be read to tell.
    if (act === "add" && g) risk = "high";
    else if (act === "add") risk = state ? "low" : "medium";
    else if (!m && !routing && !stays && !compactArg) risk = "low";
    const undo: Record<string, unknown> = { action: "set", idOrName: g?.id };
    if (g) {
      if (m) undo.models = membersOf(g).join(",");
      if (routing) undo.routing = routingOf(g);
      if (stays) undo.stays = staysOf(g);
      if (compactArg) undo.compact = String(g.compact || 0);
      if (note !== undefined) undo.note = g.note || "";
    }
    let undoable: Pick<ChangeDraft, "undo" | "noUndo"> = {};
    if (act === "add" && g) undoable = { noUndo: t("The group it replaces can't be restored from the card.") };
    else if (act === "add" && state)
      undoable = { undo: { tool: "manage_routing_group", args: { action: "rm", idOrName: id } } };
    else if (act === "set" && g && !shownByCli && (!m || membersOf(g).length))
      undoable = { undo: { tool: "manage_routing_group", args: undo } };
    const change: ChangeDraft = {
      subject,
      rows,
      effect:
        act === "add"
          ? t("Agents pick the group as group/<id>, the id made from its name; a group of the same name is replaced.")
          : t("Requests to this group follow its new settings."),
      risk,
      basis: g,
      ...undoable,
    };
    if (route === "cli" || act === "set") {
      if (route === "api" && Object.keys(fields).length)
        steps.unshift({ call: "routing-groups/update", body: { id: gid, ...fields } });
      return { title, steps, change };
    }
    return single(title, { call: "routing-groups/create", body: { name: id, ...fields } }, change);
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
  async plan(args, { magpie }) {
    const act = args.action;
    const oneOff = t("It runs once; there is no setting to put back.");
    if (act === "checkin")
      return single(
        t("Run WorkBuddy account check-in"),
        { cli: ["accounts", act] },
        {
          subject: { kind: "account", name: t("WorkBuddy accounts") },
          rows: [],
          effect: t("WorkBuddy's daily check-in runs now for each WorkBuddy account."),
          risk: "low",
          noUndo: oneOff,
        },
      );
    if (act === "refresh")
      return single(
        t("Refresh subscription account credentials"),
        { cli: ["accounts", act] },
        {
          subject: { kind: "account", name: t("ChatGPT and Claude sign-ins") },
          rows: [],
          effect: t("The saved ChatGPT and Claude sign-ins are renewed now; the gateway also does it every 8 days."),
          risk: "low",
          noUndo: oneOff,
        },
      );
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
      const lookup = await loadLookup(magpie);
      const info = lookup.byUser.get(`${ag}/${em}`.toLowerCase()) || lookup.byUser.get(em.toLowerCase());
      const before = info ? info.alias : null;
      return single(
        title,
        { cli: ["accounts", "alias", ag, em, al] },
        {
          subject: { kind: "account", name: info?.email || em },
          rows: rowIf(t("Alias"), before === null ? null : before || t("None"), al === "--clear" ? t("None") : al),
          effect: t("Only the name shown for the account changes: on its card, in the menu bar and in magpie quota."),
          risk: "low",
          basis: before,
          ...(info
            ? {
                undo: {
                  tool: "manage_account",
                  args: { action: "alias", agent: ag, email: info.email || em, alias: before || "--clear" },
                },
              }
            : {}),
        },
      );
    }
    if (act === "switch") {
      const ag = assertPositional(args.agent, "agent");
      const em = assertPositional(args.email, "email");
      return single(
        t("Switch {agent} to account {email}", { agent: ag, email: em }),
        { cli: ["accounts", "switch", ag, em] },
        {
          subject: { kind: "agent", name: ag },
          rows: [
            {
              label: t("Signed-in account"),
              before: null,
              after: em === "next" ? t("The next account in order with room") : em,
            },
          ],
          effect:
            em === "next"
              ? t("The agent is signed in to the next account in order with room, or the one with the most left.")
              : t("The agent is signed in to this account."),
          risk: "medium",
          noUndo: t("The account the agent is on now isn't read, so the card can't switch back."),
        },
      );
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
  async plan(args, { magpie }) {
    const pid = assertPositional(args.providerId, "providerId");
    const list = positionalList(args.fallbacks, "fallbacks");
    if (!list.length) throw new Error("providerId and fallbacks must not be empty");
    let provider: { id: string; name?: string; fallback?: string[] } | null = null;
    if (magpie.hasAdmin) {
      try {
        const { providers = [] } = await magpie.adminRead<{
          providers?: { id: string; name?: string; fallback?: string[] }[];
        }>("providers");
        provider = providers.find((p) => p.id === pid) ?? null;
      } catch {
        provider = null;
      }
    }
    const before = provider ? (provider.fallback ?? []) : null;
    const clears = list.length === 1 && list[0] === "none";
    const text = (l: readonly string[]) => (l.length ? joinNames(l) : t("None"));
    const name = provider?.name || pid;
    return single(
      clears
        ? t("Remove provider {provider}'s fallback", { provider: name })
        : t("Send provider {provider}'s requests to {fallbacks} when it is out of quota or down", {
            provider: name,
            fallbacks: joinNames(list),
          }),
      { cli: ["provider", "fallback", pid, ...list] },
      {
        subject: { kind: "provider", name },
        rows: rowIf(t("Fallback models"), before && text(before), text(clears ? [] : list)),
        effect: clears
          ? t("The provider gets no fallback.")
          : t("When the provider is out of quota or down, its requests go to these models."),
        risk: "medium",
        basis: before,
        ...(before
          ? {
              undo: {
                tool: "set_provider_fallback",
                args: { providerId: pid, fallbacks: before.length ? before : ["none"] },
              },
            }
          : {}),
      },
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
  async plan(args, { bin }) {
    const ag = String(args.agent || "")
      .trim()
      .toLowerCase();
    if (!SAFE_AGENTS.has(ag)) throw new Error(`Unsupported agent: ${ag}`);
    const subject = { kind: "agent", name: ag } as const;
    /** A field of the agent's settings as `magpie <agent> <field>` shows it: "<agent> <field> <value>". */
    const current = async (field: string): Promise<string | null> => {
      const out = await cliRead(bin, [ag, field]);
      const at = out ? out.lastIndexOf(` ${field} `) : -1;
      return out && at >= 0 ? out.slice(at + field.length + 2).trim() || null : null;
    };
    if (args.field && args.value !== undefined) {
      const field = assertPositional(args.field, "field");
      const value = assertPositional(args.value, "value");
      const before = await current(field);
      return single(
        before && before !== value
          ? t("Change {agent}'s {field} from {from} to {to}", { agent: ag, field, from: before, to: value })
          : t("Set {agent}'s {field} to {value}", { agent: ag, field, value }),
        { cli: [ag, field, value] },
        {
          subject,
          rows: rowIf(field, before, value),
          effect: t("magpie changes this field of the agent's own settings on this computer."),
          risk: "medium",
          basis: before,
          ...(before ? { undo: { tool: "set_agent_model", args: { agent: ag, field, value: before } } } : {}),
        },
      );
    }
    if (args.model) {
      const model = assertPositional(args.model, "model");
      const before = await current("model");
      return single(
        before && before !== model
          ? t("Switch {agent} from {from} to {to}", { agent: ag, from: before, to: model })
          : t("Switch {agent} model to {model}", { agent: ag, model }),
        { cli: [ag, model] },
        {
          subject,
          rows: rowIf(t("Model"), before, model),
          effect: t("magpie sets the model in the agent's own settings on this computer."),
          risk: "high",
          basis: before,
          ...(before ? { undo: { tool: "set_agent_model", args: { agent: ag, model: before } } } : {}),
        },
      );
    }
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
  async plan(args, { bin }) {
    if (args.action === "sync")
      return single(
        t("Refresh magpie model catalog (sync)"),
        { cli: ["sync"] },
        {
          subject: { kind: "setting", name: t("Model catalog") },
          rows: [],
          effect: t("magpie refreshes the model catalog and the vendors' model lists."),
          risk: "low",
          noUndo: t("It runs once; there is no setting to put back."),
        },
      );
    if (args.action === "set") {
      const k = String(args.key || "").trim();
      if (!SAFE_SETTINGS.has(k)) throw new Error(`Setting "${k}" is not in the safe allowlist`);
      if (args.value === undefined || args.value === "") throw new Error("Missing setting value (value)");
      const value = assertPositional(args.value, "value");
      const out = await cliRead(bin, ["settings", "get", k, "--json"]);
      let before: string | null = null;
      try {
        const v: unknown = out === null ? null : JSON.parse(out);
        if (v !== null && typeof v !== "object") before = String(v);
        else if (Array.isArray(v)) before = v.join(",");
      } catch {
        before = null;
      }
      return single(
        before !== null && before !== value
          ? t("Change magpie's {key} from {from} to {to}", { key: k, from: before || t("None"), to: value })
          : t("Set magpie's {key} to {value}", { key: k, value }),
        { cli: ["settings", "set", k, value] },
        {
          subject: { kind: "setting", name: k },
          rows: rowIf(k, before, value),
          effect: t("magpie saves the setting as its Settings window does."),
          risk: COUNTING_SETTINGS.has(k) ? "medium" : "low",
          basis: before,
          ...(before !== null && before !== "" && !before.startsWith("-")
            ? { undo: { tool: "set_magpie_setting", args: { action: "set", key: k, value: before } } }
            : {}),
        },
      );
    }
    throw new Error(`Unknown setting action: ${args.action}`);
  },
};

/**
 * Settings that change how magpie counts usage (where its day starts, how input is counted); the others only change
 * what it shows and when it alerts.
 */
const COUNTING_SETTINGS: ReadonlySet<string> = new Set(["dayStart", "inUncached"]);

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
  const { title, steps, change } = await spec.plan(args, ctx, route);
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
    change: finishChange(change, steps, ctx, route),
    args: { ...args },
    basis: JSON.stringify(change.basis ?? null),
  };
}

/**
 * The card's change: its route by the steps it runs, the impact on recent traffic when the usage records are at
 * hand, and its risk raised to high by an impact line of tone danger. A change that sets nothing new says so. A
 * blocked change runs nothing, so it has none of these.
 */
function finishChange(
  draft: ChangeDraft,
  steps: readonly ActionStep[],
  ctx: WritePlanContext,
  route: WriteRoute,
): ActionChange {
  const { query, basis, impact: known = [], ...rest } = draft;
  if (rest.blocked) return { ...rest, impact: [], route };
  const impact = [...known, ...(query && ctx.ledger ? changeImpact(query, ctx.ledger, ctx.now ?? Date.now()) : [])];
  // Rows are left out for fields that stay the same, so none with magpie's values read means nothing changes.
  if (!rest.rows.length && basis !== undefined && basis !== null)
    impact.unshift({ tone: "ok", text: t("magpie already has these values; confirming changes nothing") });
  const risk: ActionRisk = impact.some((l) => l.tone === "danger") ? "high" : rest.risk;
  const noUndo =
    rest.undo || rest.noUndo ? rest.noUndo : t("magpie's current value couldn't be read, so the card can't undo this.");
  return { ...rest, ...(noUndo ? { noUndo } : {}), impact, risk, route: steps.every(usesCli) ? "cli" : "api" };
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
