// The set_agent_model tool: the model, or one other field, of an agent's own settings on this computer. It runs the
// magpie CLI.
import { msg, t } from "../../../shared/i18n.ts";
import { cliRead, rowIf } from "../change.ts";
import { assertPositional, SAFE_AGENTS } from "../cli.ts";
import type { WriteToolSpec } from "../types.ts";
import { toolSchema } from "../types.ts";
import { single } from "./common.ts";

export const setAgentModel: WriteToolSpec = {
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
