// The manage_gateway_key tool: a new gateway key with its models, accounts and limit, lasting or short-lived, and a
// key's read-only access, quota visibility and memory permission.
import { msg, t } from "../../../shared/i18n.ts";
import type { ActionChangeRow, ActionRisk } from "../../../shared/types.ts";
import { loadLookup } from "../../lookup.ts";
import {
  accountsText,
  freshGroups,
  joinNames,
  limitPhrase,
  limitRows,
  modelsText,
  onOff,
  readKeys,
  rowIf,
  type StoredLimit,
  usd,
} from "../change.ts";
import { assertPositional } from "../cli.ts";
import { shownSwitch } from "../cliKey.ts";
import { type ActionStep, NEW_KEY } from "../steps.ts";
import type { ChangeDraft, PlannedSteps, ToolArgs, WritePlanContext, WriteToolSpec } from "../types.ts";
import { toolSchema } from "../types.ts";
import { keyCall, keyCli, keyOf, keySubject, listOf, positionalList, single } from "./common.ts";
import { writeRoute } from "./route.ts";
import { cliCapArgs, cliLimitArgs, limitPeriod } from "./setKeyLimit.ts";

/** A short-lived key's life in seconds, from 1m to 30 days as magpie allows. */
function ttlSeconds(ttl: string): number {
  const m = /^(\d+)([mhd])$/.exec(ttl);
  const secs = m ? Number(m[1]) * { m: 60, h: 3600, d: 86400 }[m[2] as "m" | "h" | "d"] : 0;
  if (secs < 60 || secs > 30 * 86400) throw new Error(`Invalid ttl (1m to 30d, e.g. 1h, 24h, 7d): ${ttl}`);
  return secs;
}

/** A lasting key: made and set up by one card, so it never works without the limits the card shows. */
async function planCreate(args: ToolArgs, ctx: WritePlanContext): Promise<PlannedSteps> {
  const name = assertPositional(args.name, "name").replace(/\s+/g, " ");
  if ([...name].length > 120) throw new Error("name has at most 120 characters");
  const [keys, lookup, groups] = await Promise.all([readKeys(ctx), loadLookup(ctx.magpie), freshGroups(ctx)]);
  const there = keys?.find((k) => k.name.toLowerCase() === name.toLowerCase());
  if (there)
    throw new Error(`There is already a gateway key named ${there.name}: change that one, or use another name.`);

  const given = (v: unknown, label: string) => positionalList(listOf(v), label).filter((x) => x !== "all");
  const models = given(args.models, "models");
  const accounts = given(args.accounts, "accounts");
  const none = models.includes("none");
  const cost = Math.max(0, Number(args.cost) || 0);
  const tokens = Math.max(0, Math.round(Number(args.tokens) || 0));
  const period = String(args.period ?? "").trim();
  if (Boolean(period) !== Boolean(cost || tokens))
    throw new Error("A limit takes a period (day, week, month, 7d, 24h) together with cost or tokens");
  const limit: StoredLimit | null = period
    ? { ...limitPeriod(period), ...(cost ? { cost } : {}), ...(tokens ? { tokens } : {}) }
    : null;
  const readOnly = Boolean(args.readOnly);

  const route = writeRoute(ctx);
  const cli = route === "cli";
  const steps: ActionStep[] = [{ newKey: { name, ...(readOnly ? { readOnly } : {}), route } }];
  if (models.length)
    steps.push(
      cli
        ? keyCli("models", NEW_KEY, ...models)
        : keyCall("models-key", { key: NEW_KEY, models: none ? ["-"] : models }),
    );
  if (accounts.length)
    steps.push(cli ? keyCli("accounts", NEW_KEY, ...accounts) : keyCall("accounts-key", { key: NEW_KEY, accounts }));
  if (limit)
    steps.push(
      cli
        ? keyCli("limit", NEW_KEY, "add", ...cliLimitArgs(limit), ...cliCapArgs(limit))
        : keyCall("limit-key", { key: NEW_KEY, limit: { ...limit } }),
    );

  const groupNames = groups && new Map(groups.map((g) => [g.id, g.name]));
  const row = (label: string, after: string): ActionChangeRow => ({ label, before: "", after });
  return {
    title: limit
      ? t("Create key {name}, limited to {limit}", { name, limit: limitPhrase(limit) })
      : t("Create key {name}", { name }),
    steps,
    change: {
      subject: { kind: "key", name },
      rows: [
        row(t("Allowed models"), modelsText(none ? ["-"] : models)),
        row(t("Allowed accounts"), accountsText(accounts, lookup, groupNames)),
        ...(limit ? limitRows([], [limit]).map((x) => ({ ...x, before: "" })) : []),
        ...(readOnly ? [row(t("Access"), t("Read-only"))] : []),
      ],
      effect: t("magpie makes a new key that works until it is turned off or deleted."),
      risk: "medium",
      noUndo: t("The card can't take the key back; ask the assistant to delete it."),
      notes: [
        ...(limit || readOnly || none
          ? []
          : [{ text: t("The key has no spend limit: whoever holds it can spend without end.") }]),
        {
          text: t(
            "Once it is made, copy the key from this card within 10 minutes, or later from magpie's app. The AI never sees it.",
          ),
        },
      ],
    },
  };
}

export const manageGatewayKey: WriteToolSpec = {
  name: "manage_gateway_key",
  kind: "write",
  label: msg("Create a gateway key or change its permissions"),
  schema: toolSchema(
    "manage_gateway_key",
    "Create a gateway key that lasts (create), with its models, accounts and a limit on the same card, or one that expires by itself (issue); or change an existing key's read-only permission (access), quota visibility (quotas) or memory permission (memory). The user copies a new key from the card; you never see it. After submission, it waits for the user to confirm before running.",
    {
      type: "object",
      properties: {
        action: { type: "string", enum: ["create", "issue", "access", "quotas", "memory"], description: "Action type" },
        keyId: { type: "string", description: "Existing gateway key ID or name (required for access/quotas/memory)" },
        value: { type: "string", description: "For access: read-only|full; for quotas/memory: on|off" },
        ttl: { type: "string", description: "Validity period for action=issue (e.g. 1h, 24h, 7d)" },
        name: { type: "string", description: "Name of the new key: required for create, optional for issue" },
        models: {
          type: "string",
          description:
            "For create/issue: the models it may use, comma-separated, such as group/claude-opus-latest,claude/*; left out, every model",
        },
        accounts: {
          type: "string",
          description: "For create/issue: the accounts or @groups it may use, comma-separated; left out, every account",
        },
        period: {
          type: "string",
          description: "For create, with cost or tokens: how often its limit starts over: day, week, month, 7d or 24h",
        },
        cost: {
          type: "number",
          description: "Cap in USD: for create, in each period; for issue, over the key's whole life (optional)",
        },
        tokens: { type: "integer", description: "For create: token cap in each period (optional)" },
        readOnly: { type: "boolean", description: "For create/issue: the key only reads quotas and usage (optional)" },
        reason: { type: "string", description: "Reason for the action" },
      },
      required: ["action", "reason"],
    },
  ),
  async plan(args, ctx) {
    const act = args.action;
    if (act === "create") return planCreate(args, ctx);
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
          noUndo: t("The card can't take the key back; it stops working by itself after {ttl}.", { ttl }),
          notes: [
            { text: t("Once it is issued, copy the key from this card within 10 minutes. The AI never sees it.") },
          ],
        },
      );
    }
    if (act === "access" || act === "quotas" || act === "memory") {
      const k = await keyOf(args, ctx);
      const val = String(args.value || "").trim();
      const ok = act === "access" ? ["read-only", "full"].includes(val) : ["on", "off"].includes(val);
      if (!ok) throw new Error(`Invalid value for ${act}: ${val}`);
      const on = val === "on" || val === "read-only";
      const { readOnly, quotas, memory } = k.facts;
      let was = { access: readOnly, quotas, memory }[act];
      if (was === null && act !== "access" && ctx.cli) was = await shownSwitch(ctx.bin, act, k.id);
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
          k.route === "cli" ? keyCli(act, k.id, val) : keyCall("access-key", { key: k.id, readOnly: on }),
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
          k.route === "cli" ? keyCli(act, k.id, val) : keyCall("quotas-key", { key: k.id, quotas: on }),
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
