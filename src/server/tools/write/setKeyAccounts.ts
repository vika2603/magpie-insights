// The set_key_accounts tool: the upstream accounts and account groups a gateway key may use.
import { msg, t } from "../../../shared/i18n.ts";
import { loadLookup } from "../../lookup.ts";
import { accountRule, accountsText, freshGroups, joinNames, rowIf } from "../change.ts";
import type { WriteToolSpec } from "../types.ts";
import { toolSchema } from "../types.ts";
import { keyCall, keyCli, keyOf, keySubject, positionalList, single } from "./common.ts";

export const setKeyAccounts: WriteToolSpec = {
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
