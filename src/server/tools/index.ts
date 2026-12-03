// The AI assistant's tool registry. Schemas, labels, tool sets and dispatch are all derived from
// the specs in read.ts, chart.ts and write.ts, so a tool is defined in exactly one place.
import { t } from "../../shared/i18n.ts";
import type { ToolDefinition } from "../magpie.ts";
import { CHART_TOOL } from "./chart.ts";
import { findMagpieBin } from "./cli.ts";
import { READ_TOOL_SPECS } from "./read.ts";
import type { ToolArgs, ToolContext, ToolSpec } from "./types.ts";
import { WRITE_TOOL_SPECS } from "./write.ts";

export { buildChartView } from "./chart.ts";
export { findMagpieBin, fmtCmd, runMagpieCli } from "./cli.ts";
export type * from "./types.ts";
export { executePendingAction, planWriteAction } from "./write.ts";

/** Read tools and the chart tool first, then write tools; the model sees them in this order. */
export const TOOL_REGISTRY: readonly ToolSpec[] = [...READ_TOOL_SPECS, CHART_TOOL, ...WRITE_TOOL_SPECS];

const BY_NAME: ReadonlyMap<string, ToolSpec> = new Map(TOOL_REGISTRY.map((s) => [s.name, s]));

// `summarize` is declared as a method, so each spec's typed summarizer can be stored here with an
// unknown parameter. Results reach it straight from the same spec, so its own result type holds.
const SUMMARIZERS: ReadonlyMap<string, { summarize(result: unknown): string }> = new Map(
  TOOL_REGISTRY.flatMap((s) => (s.kind === "write" ? [] : [[s.name, s] as const])),
);

export const TOOL_SCHEMAS: readonly ToolDefinition[] = TOOL_REGISTRY.map((s) => s.schema);

export const TOOL_LABELS: Readonly<Record<string, string>> = Object.fromEntries(
  TOOL_REGISTRY.map((s) => [s.name, s.label]),
);

const namesOf = (kind: ToolSpec["kind"]): ReadonlySet<string> =>
  new Set(TOOL_REGISTRY.filter((s) => s.kind === kind).map((s) => s.name));

export const READ_TOOLS = namesOf("read");
export const UI_TOOLS = namesOf("chart");
export const WRITE_TOOLS = namesOf("write");

/** Schemas offered to the model; write tools only when this connection may change magpie. */
export function getToolSchemas(canWrite: boolean): ToolDefinition[] {
  return TOOL_REGISTRY.filter((s) => canWrite || s.kind !== "write").map((s) => s.schema);
}

function errorOf(result: unknown): string {
  if (!result || typeof result !== "object" || !("error" in result) || !result.error) return "";
  return String(result.error);
}

/** One-line summary of a tool result for the tool step on the page. */
export function summarizeToolResult(name: string, result: unknown): string {
  const err = errorOf(result);
  if (err) return err;
  const spec = SUMMARIZERS.get(name);
  if (!spec || !result || typeof result !== "object") return t("完成");
  return spec.summarize(result);
}

/** Runs a read tool and returns compact JSON for the model, or `{ error }`. */
export async function executeReadTool(
  name: string,
  args: ToolArgs = {},
  { magpie, ledger, bin = findMagpieBin() }: Omit<ToolContext, "bin"> & { bin?: string },
): Promise<unknown> {
  const spec = BY_NAME.get(name);
  if (spec?.kind !== "read") throw new Error(t("未知只读工具：{name}", { name }));
  return spec.execute(args, { magpie, ledger, bin });
}
