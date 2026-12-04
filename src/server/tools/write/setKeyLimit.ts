// The set_key_limit tool: a gateway key's budget and token limits, its account window limit, and the changes only a
// card's Undo plans (drop, put and restore).
import { msg, t } from "../../../shared/i18n.ts";
import type { ActionNote } from "../../../shared/types.ts";
import { loadLookup } from "../../lookup.ts";
import type { GatewayKeyLimit } from "../../magpie.ts";
import {
  amountText,
  capLabel,
  inSentence,
  joinNames,
  knownLimit,
  limitPhrase,
  limitRows,
  periodName,
  perPeriod,
  rowIf,
  type StoredLimit,
  sameKind,
  sameLimit,
  sendableLimit,
  tokensText,
  usd,
} from "../change.ts";
import { assertPositional } from "../cli.ts";
import type { ActionStep } from "../steps.ts";
import type { ChangeDraft, PlannedSteps, WriteToolSpec } from "../types.ts";
import { toolSchema } from "../types.ts";
import { keyCall, keyCli, keyOf, keySubject, single } from "./common.ts";

/** Why a change whose limit names several models has no undo: one call adds a limit for one model. */
const NO_UNDO_CLI_LIMIT = msg(
  "Without an admin key, magpie's key list doesn't show a limit in full, so the card couldn't find this one again to remove it.",
);
const NO_UNDO_UNKNOWN_LIMIT = msg("This limit has settings the card doesn't know, so it can't put it back as it was.");

/** set_key_limit's actions that only a card's Undo plans. */
const UNDO_LIMIT_ACTIONS = new Set(["drop", "put", "restore"]);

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

export const setKeyLimit: WriteToolSpec = {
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
