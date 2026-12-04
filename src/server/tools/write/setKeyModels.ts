// The set_key_models tool: the models a gateway key may call.
import { msg, t } from "../../../shared/i18n.ts";
import type { ActionRisk } from "../../../shared/types.ts";
import { joinNames, modelsText, rowIf } from "../change.ts";
import type { WriteToolSpec } from "../types.ts";
import { toolSchema } from "../types.ts";
import { keyCall, keyCli, keyOf, keySubject, positionalList, single } from "./common.ts";

export const setKeyModels: WriteToolSpec = {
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
