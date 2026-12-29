// Types of the AI assistant's tool registry. Every tool is one declarative spec; the registry in
// index.ts derives the OpenAI schemas, labels and dispatch from the specs.

import type { AccountNames } from "../../shared/accountNames.ts";
import type {
  ActionChange,
  ActionImpactLine,
  AiActionStatus,
  AiDashboardItem,
  ViewLink,
  VisualPayload,
} from "../../shared/types.ts";
import type { ArchiveSource } from "../archive.ts";
import type { FingerprintChecks } from "../fingerprint/checks.ts";
import type { Ledger, LedgerReader } from "../ledger.ts";
import type { Magpie, ToolDefinition } from "../magpie.ts";
import type { SessionReader } from "../sessions.ts";
import type { FetchOptions } from "../web/fetch.ts";
import type { FitOptions } from "./fit.ts";
import type { ImpactQuery } from "./impact.ts";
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
  /** The session panel's reader, whose recordings and setting the session tools use; absent, no conversation is read. */
  sessions?: SessionReader;
  /** magpie's request archive; absent, no request's content is read. */
  archive?: ArchiveSource;
  /** The checks of which model an account answers with. */
  checks?: Pick<FingerprintChecks, "answer">;
  /** How fetch_url reaches the web; tests resolve names and allow addresses with it. */
  web?: FetchOptions;
  /** Whether web_search and fetch_url may run (the webTools setting); they refuse unless it is true. */
  webTools?: boolean;
  /** Aborts once the user stops the turn: what a tool still asks of the web then ends too. */
  signal?: AbortSignal;
}

export interface WritePlanContext {
  magpie: ToolContext["magpie"];
  /**
   * Whether the local magpie CLI can run: for the steps magpie's management API has no call for, and for every
   * change when the plugin has no admin key.
   */
  cli: boolean;
  /** The magpie CLI executable, for reading the current values of changes only the CLI makes. */
  bin?: string;
  /** The usage records, for the change's impact on recent traffic. */
  ledger?: Pick<LedgerReader, "rowsFor">;
  /** Clock of the impact's windows, ms; Date.now by default. */
  now?: number;
  /**
   * Planned for a card's Undo, which may use the actions only undo cards plan (set_key_limit's drop, put and restore);
   * a tool call from the model may not.
   */
  undo?: boolean;
  /** The model this assistant's own requests ask for in the thread the change is planned in; its card says when the
   * change can stop them (write/self.ts). */
  model?: string;
}

/** How a planned change reaches magpie: its management API with the admin key, or the local magpie CLI. */
export type WriteRoute = ActionChange["route"];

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
  /**
   * How the answer is shrunk when it is longer than the model reads well (fit.ts); `max` for a tool that budgets its
   * own answers past RESULT_CHARS.
   */
  fit?: FitOptions;
  /** One-line summary of a successful result for the tool step. */
  summarize(result: R): string;
  /** The view of the page that shows what a call with these arguments reads; null for a call that none shows. */
  shownIn?(args: ToolArgs, ctx: ToolContext): Promise<ViewLink | null>;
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
  /** Sections the panels fall in, when there are any. */
  sections?: number;
  /** What each query-bound panel shows, in brief (panels.ts panelDigest). */
  queries?: Record<string, unknown>[];
  note: string;
}

/** A tool that draws its arguments in the reply as the thread item `I` and tells the model `R` about it. */
export interface DrawToolSpec<I, R> extends ToolSpecBase {
  kind: "chart";
  /** Validates and normalizes the arguments; throws with a readable message when invalid. */
  build(args: ToolArgs): I;
  /** `names` names the accounts of a dashboard's query-bound panels; null without such panels. */
  rendered(item: I, names: AccountNames | null): R;
  summarize(result: R): string;
}

export type ChartToolSpec = DrawToolSpec<VisualPayload, ChartRendered>;
export type DashboardToolSpec = DrawToolSpec<AiDashboardItem, DashboardRendered>;

/**
 * A change as a write tool describes it. The planner adds the route and the impact on recent traffic, which may
 * raise the risk.
 */
export interface ChangeDraft extends Omit<ActionChange, "route" | "impact"> {
  /** Lines known when planning, before those from the usage records. */
  impact?: ActionImpactLine[];
  /** What to measure in the usage records. */
  query?: ImpactQuery;
  /** magpie's values the change was planned from; a later plan with other values means magpie changed meanwhile. */
  basis?: unknown;
}

/** The steps a write tool plans, run in order after the user confirms. */
export interface PlannedSteps {
  title: string;
  steps: ActionStep[];
  change: ChangeDraft;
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
  change?: ActionChange;
  /** The tool's arguments, to plan the action again with magpie's values at that time. */
  args?: ToolArgs;
  /** JSON of the change's basis (ChangeDraft.basis). */
  basis?: string;
  /** The traffic the change is about (ChangeDraft.query), to compare what it came to before and after. */
  query?: ImpactQuery;
}

/** Result of one magpie CLI run; output is trimmed and its keys are masked. */
export interface CliResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  /** With `json`: stdout parsed, every string in it masked; absent when it is not JSON. */
  data?: unknown;
}

/** OpenAI function-tool schema. */
export function toolSchema(name: string, description: string, parameters: Record<string, unknown>): ToolDefinition {
  return { type: "function", function: { name, description, parameters } };
}
