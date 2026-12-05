// How a write action reaches magpie; every planned change takes its route from here. With the plugin's admin key the
// steps call magpie's management API where it has a call for the change; without one, the local magpie CLI makes the
// same change. What the API has no call for (agents' models, magpie's settings, subscription sign-ins, provider
// fallback, a key's memory permission) always runs the CLI. Both routes stay, so a local magpie can be changed without
// giving the plugin its admin key.
import { type ActionStep, usesCli } from "../steps.ts";
import type { WritePlanContext, WriteRoute } from "../types.ts";

export const NEEDS_ADMIN_KEY =
  "This change goes through magpie's management API, which needs an admin key: ask the user to set one in Insights' settings. The magpie CLI would also do, but it cannot run here (magpie is on another computer, or not installed here).";

/**
 * The route a change is planned by: magpie's management API with the admin key; without one, the CLI when it can run
 * here, else the API, which assertRunnable then refuses. The values before a change are read by the same route
 * (readsCli in change.ts).
 */
export function writeRoute(ctx: { magpie: { hasAdmin: boolean }; cli: boolean }): WriteRoute {
  return !ctx.magpie.hasAdmin && ctx.cli ? "cli" : "api";
}

/**
 * Throws when the planned steps cannot run here: a CLI step where the CLI cannot run, or a call of the management API
 * without an admin key, except a short-lived key or a lifted rest, which a local magpie takes without one.
 */
export function assertRunnable(steps: readonly ActionStep[], ctx: WritePlanContext): void {
  if (steps.some(usesCli) && !ctx.cli)
    throw new Error(
      "magpie's management API has no call for this change, and the magpie CLI cannot run here (magpie is on another computer, or not installed here). Give the user the magpie command to run instead.",
    );
  if (
    steps.some((x) => !usesCli(x)) &&
    !ctx.magpie.hasAdmin &&
    !(steps.every((x) => "issue" in x || "unrest" in x) && !ctx.magpie.remote)
  )
    throw new Error(NEEDS_ADMIN_KEY);
}
