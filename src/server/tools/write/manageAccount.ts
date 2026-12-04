// The manage_account tool: subscription accounts' aliases, the account an agent is signed in with, WorkBuddy's
// check-in and the renewal of sign-ins. Each runs the magpie CLI.
import { msg, t } from "../../../shared/i18n.ts";
import { loadLookup } from "../../lookup.ts";
import { rowIf } from "../change.ts";
import { assertPositional } from "../cli.ts";
import type { WriteToolSpec } from "../types.ts";
import { toolSchema } from "../types.ts";
import { single } from "./common.ts";

export const manageAccount: WriteToolSpec = {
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
