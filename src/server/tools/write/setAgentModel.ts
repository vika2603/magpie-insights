// The set_agent_model tool: the model, or one other field, of an agent's own settings on this computer. It runs the
// magpie CLI. `magpie <agent> <word>` sets the model to any word that is not a field, and to some that are (Claude
// Code's opus), so what a field is now is read from `magpie ls` alone.
import { msg, t } from "../../../shared/i18n.ts";
import type { ActionImpactLine } from "../../../shared/types.ts";
import { findAgent, settingOf } from "../agents.ts";
import { cliRead, rowIf } from "../change.ts";
import { assertPositional } from "../cli.ts";
import { parseAgents } from "../configCli.ts";
import type { WriteToolSpec } from "../types.ts";
import { toolSchema } from "../types.ts";
import { single } from "./common.ts";

/** What magpie takes to put a field back to the agent's own. */
const UNSET = "default";

/** The fields `magpie <agent> --help` names; empty when it can't be read. */
const fieldsOf = (help: string | null): string[] => /^fields: (.+)$/m.exec(help ?? "")?.[1].split(/,\s*/) ?? [];

export const setAgentModel: WriteToolSpec = {
  name: "set_agent_model",
  kind: "write",
  label: msg("Update local agent model configuration"),
  schema: toolSchema(
    "set_agent_model",
    "Change the model or a single field (such as effort) of an agent on this computer: any that list_magpie_config(section='agents') lists. After submission, it waits for the user to confirm before running.",
    {
      type: "object",
      properties: {
        agent: { type: "string", description: "The agent's id or name, such as claude, codex or vscode" },
        model: { type: "string", description: "Target model (provider/model or group/id); give either this or field" },
        field: { type: "string", description: "Field name (such as effort or haiku); requires value" },
        value: { type: "string", description: "Field value (such as medium, high or default)" },
        reason: { type: "string", description: "Reason for the change" },
      },
      required: ["agent", "reason"],
    },
  ),
  async plan(args, { bin }) {
    const asked = String(args.agent ?? "").trim();
    const agents = parseAgents((await cliRead(bin, ["ls"])) ?? "");
    if (!agents.length) throw new Error("The agents on this computer couldn't be read with the magpie CLI.");
    const agent = findAgent(agents, asked);
    if (!agent)
      throw new Error(
        `magpie finds no agent "${asked}" on this computer; it lists ${agents.map((a) => a.id).join(", ")}`,
      );
    const isModel = args.field === undefined || args.value === undefined;
    if (isModel && !args.model) throw new Error("Provide model, or field + value");
    const field = isModel ? "model" : assertPositional(args.field, "field").toLowerCase();
    const value = isModel ? assertPositional(args.model, "model") : assertPositional(args.value, "value");
    const fields = fieldsOf(await cliRead(bin, [agent.id, "--help"]));
    const now = settingOf(agent, field);
    if (now === null && fields.length && !fields.includes(field))
      throw new Error(`${agent.agent} has no field "${field}"; its fields are ${fields.join(", ")}`);
    const before = now === "" ? UNSET : now;
    const names = { agent: agent.agent, field, from: before ?? "", to: value, model: value, value };
    // A model id of magpie's has its provider before it; the agent's own have none.
    const leaves = isModel && value !== UNSET && !value.includes("/") && Boolean(before?.includes("/"));
    const impact: ActionImpactLine[] = leaves
      ? [
          {
            tone: "warn",
            text: t(
              "{model} is not one of magpie's models: {agent} stops going through magpie and uses the address it had before.",
              names,
            ),
          },
        ]
      : [];
    const change = {
      subject: { kind: "agent" as const, name: agent.agent },
      rows: rowIf(isModel ? t("Model") : field, before, value),
      effect: isModel
        ? t("magpie sets the model in the agent's own settings on this computer.")
        : t("magpie changes this field of the agent's own settings on this computer."),
      impact,
      risk: isModel ? ("high" as const) : ("medium" as const),
      basis: before,
      ...(before
        ? {
            undo: {
              tool: "set_agent_model",
              args: isModel ? { agent: agent.id, model: before } : { agent: agent.id, field, value: before },
            },
          }
        : {}),
    };
    const changes = before && before !== value;
    let title: string;
    if (isModel)
      title = changes ? t("Switch {agent} from {from} to {to}", names) : t("Switch {agent} model to {model}", names);
    else
      title = changes
        ? t("Change {agent}'s {field} from {from} to {to}", names)
        : t("Set {agent}'s {field} to {value}", names);
    return single(title, { cli: [agent.id, field, value] }, change);
  },
};
