// The manage_gateway_key tool: a gateway key's read-only access, quota visibility and memory permission, and
// short-lived keys.
import { msg, t } from "../../../shared/i18n.ts";
import type { ActionChangeRow, ActionRisk } from "../../../shared/types.ts";
import { joinNames, onOff, rowIf, usd } from "../change.ts";
import { assertPositional } from "../cli.ts";
import { shownSwitch } from "../cliKey.ts";
import type { ChangeDraft, WriteToolSpec } from "../types.ts";
import { toolSchema } from "../types.ts";
import { keyCall, keyCli, keyOf, keySubject, listOf, single } from "./common.ts";

/** A short-lived key's life in seconds, from 1m to 30 days as magpie allows. */
function ttlSeconds(ttl: string): number {
  const m = /^(\d+)([mhd])$/.exec(ttl);
  const secs = m ? Number(m[1]) * { m: 60, h: 3600, d: 86400 }[m[2] as "m" | "h" | "d"] : 0;
  if (secs < 60 || secs > 30 * 86400) throw new Error(`Invalid ttl (1m to 30d, e.g. 1h, 24h, 7d): ${ttl}`);
  return secs;
}

export const manageGatewayKey: WriteToolSpec = {
  name: "manage_gateway_key",
  kind: "write",
  label: msg("Manage gateway key permissions / temporary keys"),
  schema: toolSchema(
    "manage_gateway_key",
    "Change an existing gateway key's read-only permission (access), quota visibility (quotas) or memory permission (memory), or issue a short-lived temporary key with an expiry time (issue), which the user copies from the card and you never see. After submission, it waits for the user to confirm before running.",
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
  async plan(args, ctx) {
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
