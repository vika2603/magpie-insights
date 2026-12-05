// What a change does to this assistant's own requests, which go through magpie: the model the turn asks for, the
// providers that serve it, and the card's line when a change can stop or hold them.
import { t } from "../../../shared/i18n.ts";
import type { ActionImpactLine } from "../../../shared/types.ts";
import { cliRead, parseRoutingGroup } from "../change.ts";
import { parseProviders } from "../configCli.ts";
import type { ChangeDraft, WritePlanContext } from "../types.ts";

/** The model this assistant's requests ask for, and the models and providers that serve it; null when unknown. */
export interface SelfServing {
  model: string;
  /** The model itself, or a routing group's own members; null when the group couldn't be read. */
  members: string[] | null;
  providers: string[] | null;
}

/** The provider of a model id ("provider/model", a group member with :effort or #account after it). */
export const providerOf = (id: string): string => id.slice(0, Math.max(0, id.indexOf("/"))) || id;

/** What serves the turn's model (WritePlanContext.model); null when the change is not planned in a turn. */
export async function selfServing(ctx: WritePlanContext): Promise<SelfServing | null> {
  const model = String(ctx.model ?? "").trim();
  if (!model) return null;
  if (!model.startsWith("group/")) return { model, members: [model], providers: [providerOf(model)] };
  const id = model.slice("group/".length);
  let members: string[] | null = null;
  if (ctx.cli && ctx.bin) {
    const out = await cliRead(ctx.bin, ["group", "show", id]);
    members = (out === null ? null : parseRoutingGroup(out))?.models ?? null;
  }
  if (!members && ctx.magpie.hasAdmin) {
    try {
      const g = await ctx.magpie.adminRead<{ members?: string[] }>(`routing-groups/${encodeURIComponent(id)}`);
      members = Array.isArray(g.members) ? g.members : null;
    } catch {
      members = null;
    }
  }
  if (!members) return { model, members, providers: null };
  // A member whose provider is switched off serves nothing, so it doesn't carry the turn's requests.
  const off = new Set(
    ctx.cli && ctx.bin
      ? parseProviders((await cliRead(ctx.bin, ["providers"])) ?? "")
          .filter((p) => !p.on)
          .map((p) => p.id)
      : [],
  );
  return { model, members, providers: [...new Set(members.map(providerOf))].filter((x) => !off.has(x)) };
}

/**
 * Ends the turn once the change has run when its line on this assistant's own requests (providerCutLine, modelCutLine)
 * says it stops them outright, tone danger: the turn's next request would fail.
 */
export function endsTurnIf(selfLine: ActionImpactLine | null): Pick<ChangeDraft, "endsTurn"> {
  return selfLine?.tone === "danger" ? { endsTurn: { cutOff: true } } : {};
}

/** The card's line for a change that stops `provider` (shown as `name`) serving anything. */
export function providerCutLine(self: SelfServing | null, provider: string, name: string): ActionImpactLine | null {
  if (!self) return null;
  const params = { model: self.model, provider: name };
  if (!self.providers)
    return {
      tone: "warn",
      text: t(
        "This assistant answers through {model}; if {provider} serves it, this reply may stop once this runs.",
        params,
      ),
    };
  if (!self.providers.includes(provider)) return null;
  if (self.providers.length === 1)
    return {
      tone: "danger",
      text: t(
        "This assistant answers through {model}, which only {provider} serves: once this runs, this reply may stop.",
        params,
      ),
    };
  return {
    tone: "warn",
    text: t(
      "This assistant answers through {model}, which {provider} serves among others: its requests go to the others, and this reply may stop if they can't take them.",
      params,
    ),
  };
}

/** The card's line for a limit, a cap or routing of `provider` that this assistant's own requests meet too. */
export function providerHoldLine(self: SelfServing | null, provider: string, name: string): ActionImpactLine | null {
  if (!self?.providers?.includes(provider)) return null;
  return {
    tone: "warn",
    text: t(
      "This assistant's own requests go through {provider} too: this change holds or moves them as well, and if it leaves them nowhere to go, this reply may stop.",
      { provider: name },
    ),
  };
}

/**
 * The card's line for a change after which the models `cut` matches are no longer served: the reply stops when it cuts
 * the turn's model or every member of its group, and may stop when it cuts some of them.
 */
export function modelCutLine(self: SelfServing | null, cut: (id: string) => boolean): ActionImpactLine | null {
  if (!self) return null;
  const hit = self.members?.filter(cut) ?? [];
  const params = { model: self.model };
  if (cut(self.model) || (self.members?.length && hit.length === self.members.length))
    return {
      tone: "danger",
      text: t(
        "This assistant answers through {model}, which this change stops: once this runs, this reply may stop.",
        params,
      ),
    };
  if (hit.length)
    return {
      tone: "warn",
      text: t(
        "This assistant answers through {model}; this change stops {models} of it, so its requests go to the rest, and this reply may stop if they can't take them.",
        { ...params, models: hit.join(", ") },
      ),
    };
  return null;
}
