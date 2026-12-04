// The set_magpie_setting tool: magpie's settings on the safe list, and a sync of its model catalog. It runs the
// magpie CLI.
import { msg, t } from "../../../shared/i18n.ts";
import { cliRead, rowIf } from "../change.ts";
import { assertPositional, SAFE_SETTINGS } from "../cli.ts";
import type { WriteToolSpec } from "../types.ts";
import { toolSchema } from "../types.ts";
import { single } from "./common.ts";

export const setMagpieSetting: WriteToolSpec = {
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
