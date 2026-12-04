// The manage_account_group tool: magpie's named account groups, which gateway keys name as @group.
import { msg, t } from "../../../shared/i18n.ts";
import { loadLookup } from "../../lookup.ts";
import { accountNames, freshGroups, joinNames, readKeys, rowIf } from "../change.ts";
import { assertPositional } from "../cli.ts";
import { type ActionStep, findGroup } from "../steps.ts";
import type { WriteToolSpec } from "../types.ts";
import { toolSchema } from "../types.ts";
import { keyCli, positionalList, single } from "./common.ts";

export const manageAccountGroup: WriteToolSpec = {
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
