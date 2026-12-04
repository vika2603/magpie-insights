// Types of the AI assistant's tool registry. Every tool is one declarative spec; the registry in
// index.ts derives the OpenAI schemas, labels and dispatch from the specs.

import type { AiActionStatus, AiDashboardItem, VisualPayload } from "../../shared/types.ts";
import type { Ledger } from "../ledger.ts";
import type { Magpie, ToolDefinition } from "../magpie.ts";
import type { ActionStep } from "./steps.ts";

/** Arguments of a tool call, parsed from the model's JSON. Every field is untrusted. */
export type ToolArgs = Record<string, unknown>;

/** Returned to the model instead of throwing when a read tool cannot answer. */
export interface ToolError {
  error: string;
}

export interface ToolContext {
  magpie: Magpie;
  ledger: Ledger;
  /** magpie CLI executable; empty when magpie is not installed on this machine. */
  bin: string;
}

export interface WritePlanContext {
  magpie: ToolContext["magpie"];
  /**
   * Whether the local magpie CLI can run: for the steps magpie's management API has no call for, and for every
   * change when the plugin has no admin key.
   */
  cli: boolean;
}

/** How a planned change reaches magpie: its management API with the admin key, or the local magpie CLI. */
export type WriteRoute = "api" | "cli";

interface ToolSpecBase {
  name: string;
  /** Name of the tool step on the page: an English msg() key, passed through t() where it is shown. */
  label: string;
  schema: ToolDefinition;
}

// `execute` and `summarize` use method syntax on purpose: method parameters are bivariant, so a
// spec with a concrete result type can be stored in the registry as ReadToolSpec<unknown>.
export interface ReadToolSpec<R = unknown> extends ToolSpecBase {
  kind: "read";
  execute(args: ToolArgs, ctx: ToolContext): Promise<R | ToolError>;
  /** One-line summary of a successful result for the tool step. */
  summarize(result: R): string;
}

/** What the model receives after a chart is rendered. */
export interface ChartRendered {
  status: "rendered";
  kind: VisualPayload["kind"];
  title: string;
  note: string;
}

/** What the model receives after a dashboard is rendered. */
export interface DashboardRendered {
  status: "rendered";
  title: string;
  panels: number;
  note: string;
}

/** A tool that draws its arguments in the reply as the thread item `I` and tells the model `R` about it. */
export interface DrawToolSpec<I, R> extends ToolSpecBase {
  kind: "chart";
  /** Validates and normalizes the arguments; throws with a readable message when invalid. */
  build(args: ToolArgs): I;
  rendered(item: I): R;
  summarize(result: R): string;
}

export type ChartToolSpec = DrawToolSpec<VisualPayload, ChartRendered>;
export type DashboardToolSpec = DrawToolSpec<AiDashboardItem, DashboardRendered>;

/** The steps a write tool plans, run in order after the user confirms. */
export interface PlannedSteps {
  title: string;
  steps: ActionStep[];
}

export interface WriteToolSpec extends ToolSpecBase {
  kind: "write";
  /**
   * Validates the arguments and builds the steps that make the change by `route`; throws with a readable message
   * when invalid. A change the management API has no call for is planned as CLI steps by either route.
   */
  plan(args: ToolArgs, ctx: WritePlanContext, route: WriteRoute): Promise<PlannedSteps>;
}

export type ToolSpec = ReadToolSpec | ChartToolSpec | DashboardToolSpec | WriteToolSpec;

/** A write action waiting for the user's confirmation; executed by `executePendingAction`. */
export interface PendingActionPlan {
  actionId: string;
  tool: string;
  title: string;
  reason: string;
  steps: ActionStep[];
  commandPreview: string;
  status: AiActionStatus;
  output: string;
  error?: string;
}

/** Result of one magpie CLI run; output is trimmed and its keys are masked. */
export interface CliResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

/** OpenAI function-tool schema. */
export function toolSchema(name: string, description: string, parameters: Record<string, unknown>): ToolDefinition {
  return { type: "function", function: { name, description, parameters } };
}
