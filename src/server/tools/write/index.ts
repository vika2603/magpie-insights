// Write tools of the AI assistant, one module each. A write tool never changes magpie directly: it validates the
// arguments into the steps of a pending action (steps.ts), which run only after the user confirms it on the page.
// Whether the steps go through magpie's management API or the local magpie CLI is chosen in route.ts. Each tool also
// describes its change for the card (change.ts), with magpie's values before it read when it is planned.
import crypto from "node:crypto";
import { t } from "../../../shared/i18n.ts";
import type { ActionChange, ActionRisk } from "../../../shared/types.ts";
import { maskKeys } from "../../util.ts";
import { changeImpact } from "../impact.ts";
import { type ActionStep, runSteps, type StepContext, type StepsResult, stepPreview, usesCli } from "../steps.ts";
import type {
  ChangeDraft,
  PendingActionPlan,
  ToolArgs,
  WritePlanContext,
  WriteRoute,
  WriteToolSpec,
} from "../types.ts";
import { changeMagpie } from "./changeMagpie.ts";
import { manageAccount } from "./manageAccount.ts";
import { manageAccountGroup } from "./manageAccountGroup.ts";
import { manageGatewayKey } from "./manageGatewayKey.ts";
import { manageMagpie } from "./manageMagpie.ts";
import { manageModel } from "./manageModel.ts";
import { manageProvider } from "./manageProvider.ts";
import { manageQuota } from "./manageQuota.ts";
import { manageRoutingGroup } from "./manageRoutingGroup.ts";
import { assertRunnable, writeRoute } from "./route.ts";
import { setAgentModel } from "./setAgentModel.ts";
import { setKeyAccounts } from "./setKeyAccounts.ts";
import { setKeyConcurrency } from "./setKeyConcurrency.ts";
import { setKeyLimit } from "./setKeyLimit.ts";
import { setKeyModels } from "./setKeyModels.ts";
import { setMagpieSetting } from "./setMagpieSetting.ts";
import { setProviderFallback } from "./setProviderFallback.ts";

/** In the order of the schemas sent to the model. */
export const WRITE_TOOL_SPECS: readonly WriteToolSpec[] = [
  setKeyLimit,
  setKeyAccounts,
  setKeyModels,
  setKeyConcurrency,
  manageGatewayKey,
  manageAccountGroup,
  manageRoutingGroup,
  manageAccount,
  setProviderFallback,
  manageProvider,
  manageModel,
  setAgentModel,
  setMagpieSetting,
  manageMagpie,
  manageQuota,
  changeMagpie,
];

const WRITE_BY_NAME = new Map(WRITE_TOOL_SPECS.map((s) => [s.name, s]));

/** Validates a write tool call into a pending action for the user to confirm; nothing runs yet. */
export async function planWriteAction(
  name: string,
  args: ToolArgs = {},
  ctx: WritePlanContext,
): Promise<PendingActionPlan> {
  const spec = WRITE_BY_NAME.get(name);
  if (!spec) throw new Error(`Unknown write tool: ${name}`);
  const route = writeRoute(ctx);
  const { title, steps, change } = await spec.plan(args, ctx, route);
  assertRunnable(steps, ctx);
  return {
    actionId: crypto.randomBytes(4).toString("hex"),
    tool: name,
    title: title || t(spec.label),
    reason: String(args.reason || "").trim(),
    steps,
    commandPreview: steps.map(stepPreview).join(" && "),
    status: "pending",
    output: "",
    change: finishChange(change, steps, ctx, route),
    args: { ...args },
    basis: JSON.stringify(change.basis ?? null),
    ...(change.query ? { query: change.query } : {}),
  };
}

/**
 * The card's change: its route by the steps it runs, the impact on recent traffic when the usage records are at
 * hand, and its risk raised to high by an impact line of tone danger. A change that sets nothing new says so. A
 * blocked change runs nothing, so it has none of these.
 */
function finishChange(
  draft: ChangeDraft,
  steps: readonly ActionStep[],
  ctx: WritePlanContext,
  route: WriteRoute,
): ActionChange {
  const { query, basis, impact: known = [], ...rest } = draft;
  if (rest.blocked) return { ...rest, impact: [], route };
  const impact = [...known, ...(query && ctx.ledger ? changeImpact(query, ctx.ledger, ctx.now ?? Date.now()) : [])];
  // Rows are left out for fields that stay the same, so none with magpie's values read means nothing changes.
  if (!rest.rows.length && basis !== undefined && basis !== null)
    impact.unshift({ tone: "ok", text: t("magpie already has these values; confirming changes nothing") });
  const risk: ActionRisk = impact.some((l) => l.tone === "danger") ? "high" : rest.risk;
  const noUndo =
    rest.undo || rest.noUndo ? rest.noUndo : t("magpie's current value couldn't be read, so the card can't undo this.");
  return { ...rest, ...(noUndo ? { noUndo } : {}), impact, risk, route: steps.every(usesCli) ? "cli" : "api" };
}

/**
 * Runs a confirmed action's steps in order, stopping at the first failure; magpie's cache is cleared after a
 * change so the page shows it. Output is masked before it reaches the page.
 */
export async function executePendingAction(
  action: Pick<PendingActionPlan, "steps">,
  ctx: StepContext,
): Promise<StepsResult> {
  const res = await runSteps(action.steps, ctx);
  return {
    ok: res.ok,
    output: maskKeys(res.output) || (res.ok ? t("Applied") : ""),
    error: res.ok ? "" : maskKeys(res.error) || t("Execution failed"),
  };
}
