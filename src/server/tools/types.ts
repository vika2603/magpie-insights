// Types of the AI assistant's tool registry. Every tool is one declarative spec; the registry in
// index.ts derives the OpenAI schemas, labels and dispatch from the specs.

import type { AiActionStatus, VisualPayload } from "../../shared/types.ts";
import type { Ledger } from "../ledger.ts";
import type { Magpie, ToolDefinition } from "../magpie.ts";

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

export type WritePlanContext = Pick<ToolContext, "magpie">;

export interface ActionExecContext {
  magpie: { clear?: () => void };
  bin?: string;
}

interface ToolSpecBase {
  name: string;
  /** Short Chinese label shown on the tool step in the page. */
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

export interface ChartToolSpec extends ToolSpecBase {
  kind: "chart";
  build(args: ToolArgs): VisualPayload;
  summarize(result: Pick<ChartRendered, "kind" | "title">): string;
}

/** magpie CLI invocations planned by a write tool, run in order after the user confirms. */
export interface PlannedCommands {
  title: string;
  commands: string[][];
}

export interface WriteToolSpec extends ToolSpecBase {
  kind: "write";
  /** Validates the arguments and builds the commands; throws with a readable message when invalid. */
  plan(args: ToolArgs, ctx: WritePlanContext): Promise<PlannedCommands>;
}

export type ToolSpec = ReadToolSpec | ChartToolSpec | WriteToolSpec;

/** A write action waiting for the user's confirmation; executed by `executePendingAction`. */
export interface PendingActionPlan {
  actionId: string;
  tool: string;
  title: string;
  reason: string;
  /** First command, kept for actions that predate `cliCommands`. */
  cliArgs: string[];
  cliCommands: string[][];
  commandPreview: string;
  status: AiActionStatus;
  output: string;
  error?: string;
}

export interface ActionExecResult {
  ok: boolean;
  output: string;
  error: string;
}

/** Result of one magpie CLI run; output is trimmed and not yet masked. */
export interface CliResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

/** OpenAI function-tool schema. */
export function toolSchema(name: string, description: string, parameters: Record<string, unknown>): ToolDefinition {
  return { type: "function", function: { name, description, parameters } };
}
