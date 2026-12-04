// The set_provider_fallback tool: the models a provider's requests go to when it is out of quota or down. It runs
// the magpie CLI.
import { msg, t } from "../../../shared/i18n.ts";
import { joinNames, listText, rowIf } from "../change.ts";
import { assertPositional } from "../cli.ts";
import type { WriteToolSpec } from "../types.ts";
import { toolSchema } from "../types.ts";
import { positionalList, single } from "./common.ts";

export const setProviderFallback: WriteToolSpec = {
  name: "set_provider_fallback",
  kind: "write",
  label: msg("Configure provider fallback"),
  schema: toolSchema(
    "set_provider_fallback",
    "Configure a provider's fallback model list, used when its quota is exhausted or it fails (magpie provider fallback <id> <provider/model>...). After submission, it waits for the user to confirm before running.",
    {
      type: "object",
      properties: {
        providerId: {
          type: "string",
          description: "Provider ID (verify it first with list_magpie_config(section='providers'))",
        },
        fallbacks: {
          type: "array",
          items: { type: "string" },
          description:
            "Fallback model list, e.g. ['openrouter/anthropic/claude-sonnet-4']; the meaning of ['none'] or an empty list follows the magpie CLI rules",
        },
        reason: { type: "string", description: "Reason for the change" },
      },
      required: ["providerId", "fallbacks", "reason"],
    },
  ),
  async plan(args, { magpie }) {
    const pid = assertPositional(args.providerId, "providerId");
    const list = positionalList(args.fallbacks, "fallbacks");
    if (!list.length) throw new Error("providerId and fallbacks must not be empty");
    let provider: { id: string; name?: string; fallback?: string[] } | null = null;
    if (magpie.hasAdmin) {
      try {
        const { providers = [] } = await magpie.adminRead<{
          providers?: { id: string; name?: string; fallback?: string[] }[];
        }>("providers");
        provider = providers.find((p) => p.id === pid) ?? null;
      } catch {
        provider = null;
      }
    }
    const before = provider ? (provider.fallback ?? []) : null;
    const clears = list.length === 1 && list[0] === "none";
    const name = provider?.name || pid;
    return single(
      clears
        ? t("Remove provider {provider}'s fallback", { provider: name })
        : t("Send provider {provider}'s requests to {fallbacks} when it is out of quota or down", {
            provider: name,
            fallbacks: joinNames(list),
          }),
      { cli: ["provider", "fallback", pid, ...list] },
      {
        subject: { kind: "provider", name },
        rows: rowIf(t("Fallback models"), before && listText(before), listText(clears ? [] : list)),
        effect: clears
          ? t("The provider gets no fallback.")
          : t("When the provider is out of quota or down, its requests go to these models."),
        risk: "medium",
        basis: before,
        ...(before
          ? {
              undo: {
                tool: "set_provider_fallback",
                args: { providerId: pid, fallbacks: before.length ? before : ["none"] },
              },
            }
          : {}),
      },
    );
  },
};
