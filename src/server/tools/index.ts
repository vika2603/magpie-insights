// The AI assistant's tool registry. Schemas, labels, tool sets and dispatch are all derived from the specs in
// read.ts, readExplain.ts, readRequests.ts, readLive.ts, requestContent.ts, sessionContent.ts, readSystem.ts, readCatalog.ts,
// checkConfig.ts, readSql.ts, readCli.ts, guides.ts, readWeb.ts, chart.ts and write/, so a tool is defined in exactly one place.
import type { AccountNames } from "../../shared/accountNames.ts";
import { msg, t } from "../../shared/i18n.ts";
import type { AiDashboardItem, ViewLink, VisualPayload } from "../../shared/types.ts";
import { currentNames } from "../lookup.ts";
import type { ChatMessage, ToolDefinition } from "../magpie.ts";
import type { DayClock } from "../util.ts";
import { debugFallback, modelStamp } from "../util.ts";
import { noteSessionText } from "../web/privacy.ts";
import { CHART_TOOL, DASHBOARD_TOOL } from "./chart.ts";
import { CHECK_CONFIG_TOOL } from "./checkConfig.ts";
import { fitResult } from "./fit.ts";
import { READ_GUIDE_TOOL } from "./guides.ts";
import { bindQueries, showDashboard } from "./panels.ts";
import { READ_TOOL_SPECS } from "./read.ts";
import { CATALOG_READ_TOOL_SPECS } from "./readCatalog.ts";
import { MODEL_CHECKS_TOOL } from "./readChecks.ts";
import { RUN_MAGPIE_TOOL } from "./readCli.ts";
import { EXPLAIN_TOOL } from "./readExplain.ts";
import { LIVE_TOOL_SPECS } from "./readLive.ts";
import { REQUEST_TOOL_SPECS } from "./readRequests.ts";
import { SQL_TOOL } from "./readSql.ts";
import { SYSTEM_TOOL_SPECS } from "./readSystem.ts";
import { WEB_TOOL_SPECS } from "./readWeb.ts";
import { REQUEST_CONTENT_TOOL } from "./requestContent.ts";
import { SESSION_CONTENT_TOOL } from "./sessionContent.ts";
import type { ChartRendered, DashboardRendered, DrawToolSpec, ToolArgs, ToolContext, ToolSpec } from "./types.ts";
import { WRITE_TOOL_SPECS } from "./write/index.ts";

export { buildChartView, buildDashboardView, MAX_PANELS } from "./chart.ts";
export { findMagpieBin } from "./cli.ts";
export { trafficSince } from "./outcome.ts";
export type { PanelSource } from "./panels.ts";
export { panelFigures, parsePageQuery, showDashboard } from "./panels.ts";
export { describeToolCall } from "./plain.ts";
export type * from "./types.ts";
export { executePendingAction, planWriteAction } from "./write/index.ts";

/** Read tools and the chart tools first, then write tools; the model sees them in this order. */
export const TOOL_REGISTRY: readonly ToolSpec[] = [
  ...READ_TOOL_SPECS,
  EXPLAIN_TOOL,
  ...REQUEST_TOOL_SPECS,
  ...LIVE_TOOL_SPECS,
  REQUEST_CONTENT_TOOL,
  SESSION_CONTENT_TOOL,
  ...SYSTEM_TOOL_SPECS,
  ...CATALOG_READ_TOOL_SPECS,
  CHECK_CONFIG_TOOL,
  MODEL_CHECKS_TOOL,
  SQL_TOOL,
  RUN_MAGPIE_TOOL,
  READ_GUIDE_TOOL,
  ...WEB_TOOL_SPECS,
  CHART_TOOL,
  DASHBOARD_TOOL,
  ...WRITE_TOOL_SPECS,
];

const BY_NAME: ReadonlyMap<string, ToolSpec> = new Map(TOOL_REGISTRY.map((s) => [s.name, s]));

type Drawn = VisualPayload | AiDashboardItem;
type DrawnReply = ChartRendered | DashboardRendered;

// `rendered` is declared as a method, so each spec can be stored here with the wider item type, as
// in SUMMARIZERS below; drawChart hands it only the item its own `build` made.
const DRAW_TOOLS: ReadonlyMap<string, DrawToolSpec<Drawn, DrawnReply>> = new Map(
  TOOL_REGISTRY.flatMap((s) => (s.kind === "chart" ? [[s.name, s] as const] : [])),
);

// `summarize` is declared as a method, so each spec's typed summarizer can be stored here with an
// unknown parameter. Results reach it straight from the same spec, so its own result type holds.
const SUMMARIZERS: ReadonlyMap<string, { summarize(result: unknown): string }> = new Map(
  TOOL_REGISTRY.flatMap((s) => (s.kind === "write" ? [] : [[s.name, s] as const])),
);

export const TOOL_LABELS: Readonly<Record<string, string>> = Object.fromEntries(
  TOOL_REGISTRY.map((s) => [s.name, s.label]),
);

const namesOf = (kind: ToolSpec["kind"]): ReadonlySet<string> =>
  new Set(TOOL_REGISTRY.filter((s) => s.kind === kind).map((s) => s.name));

export const READ_TOOLS = namesOf("read");
export const UI_TOOLS = namesOf("chart");
export const WRITE_TOOLS = namesOf("write");
/** The read tools that send what the model writes off this computer, offered only with the webTools setting on. */
export const WEB_TOOLS: ReadonlySet<string> = new Set(WEB_TOOL_SPECS.map((s) => s.name));

/** Schemas offered to the model; write tools only when this connection may change magpie, web tools only when on. */
export function getToolSchemas(canWrite: boolean, webTools = false): ToolDefinition[] {
  return TOOL_REGISTRY.filter((s) => (canWrite || s.kind !== "write") && (webTools || !WEB_TOOLS.has(s.name))).map(
    (s) => s.schema,
  );
}

/** The Settings checkbox that turns the web tools on, as the user sees it. */
export const WEB_TOOLS_SETTING = msg("Let the AI assistant search the web and read web pages");

/** What a web tool answers while the webTools setting is off, as from a conversation that started with it on. */
const webToolsOff = (): string =>
  `Web search and reading web pages are turned off in Insights' settings, so nothing was searched or read. Tell the user that they can turn on "${t(WEB_TOOLS_SETTING)}" in Settings, and answer from what the other tools read without guessing what the web would say.`;

function errorOf(result: unknown): string {
  if (!result || typeof result !== "object" || !("error" in result) || !result.error) return "";
  return String(result.error);
}

/** One-line summary of a tool result for the tool step on the page. */
export function summarizeToolResult(name: string, result: unknown): string {
  const err = errorOf(result);
  if (err) return err;
  const spec = SUMMARIZERS.get(name);
  if (!spec || !result || typeof result !== "object") return t("Done");
  return spec.summarize(result);
}

/** Where the page shows what a call read; null when it failed or no view does. */
export async function viewOfCall(
  name: string,
  args: ToolArgs,
  result: unknown,
  ctx: ToolContext,
): Promise<ViewLink | null> {
  const spec = BY_NAME.get(name);
  if (spec?.kind !== "read" || !spec.shownIn || errorOf(result)) return null;
  return spec.shownIn(args, ctx).catch(debugFallback(`link ${name} to a view`, null));
}

/**
 * Builds the thread item a chart tool draws, the item as the page is sent it, and what the model is told about it;
 * throws with a readable message when the arguments are invalid. A dashboard's query-bound panels keep their queries in
 * the item, with gateway keys by id, and are sent and told with their figures read now.
 */
export async function drawChart(
  name: string,
  args: ToolArgs,
  ctx: ToolContext,
): Promise<{ item: Drawn; shown: Drawn; reply: DrawnReply }> {
  const spec = DRAW_TOOLS.get(name);
  if (!spec) throw new Error(`Unknown chart tool: ${name}`);
  let item = spec.build(args);
  let shown = item;
  let names: AccountNames | null = null;
  if (item.role === "dashboard" && item.panels.some((p) => p.query)) {
    item = await bindQueries(item, ctx);
    shown = showDashboard(item, ctx);
    names = await currentNames(ctx.magpie);
  }
  return { item, shown, reply: spec.rendered(shown, names) };
}

/** A time with its zone, as magpie and the views write times. */
const ZONED_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** `v` with every zoned time in it written by modelStamp(); copies, as results may hold magpie's cached answers. */
function withModelTimes(v: unknown, clock: DayClock): unknown {
  if (typeof v === "string") {
    const ms = ZONED_TIME.test(v) ? Date.parse(v) : Number.NaN;
    return Number.isFinite(ms) ? modelStamp(ms, clock) : v;
  }
  if (Array.isArray(v)) return v.map((x) => withModelTimes(x, clock));
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = withModelTimes(x, clock);
    return out;
  }
  return v;
}

/** Tools whose answers hold sessions' conversation, which the web tools must not send out (web/privacy.ts). */
const SESSION_TEXT_TOOLS: ReadonlySet<string> = new Set([
  "read_request_content",
  "read_session_content",
  "inspect_agent_sessions",
]);

/**
 * Has the web tools' guard know the session text a conversation already holds: it keeps what the tools read in memory
 * only, and a chat goes on after a restart.
 */
export function noteSessionHistory(messages: readonly ChatMessage[]): void {
  const calls = new Set<string>();
  for (const m of messages) {
    if (m.role === "assistant") {
      for (const tc of m.tool_calls ?? []) if (SESSION_TEXT_TOOLS.has(tc.function.name)) calls.add(tc.id);
    } else if (m.role === "tool" && calls.has(m.tool_call_id)) {
      let result: unknown;
      try {
        result = JSON.parse(m.content);
      } catch {
        // A result cut to its start (trimMessages) parses no more; its escaped line breaks would join words.
        result = m.content.replace(/\\[nrt]/g, " ");
      }
      noteSessionText(result);
    }
  }
}

/**
 * Runs a read tool and returns compact JSON for the model, or `{ error }`. Times are wall-clock times
 * of magpie's day clock with their offset, and `now` says when the answer was built. An answer longer than
 * RESULT_CHARS, or the tool's own fit.max, is shrunk and says what it left out (fit.ts).
 */
export async function executeReadTool(name: string, args: ToolArgs = {}, ctx: ToolContext): Promise<unknown> {
  const spec = BY_NAME.get(name);
  if (spec?.kind !== "read") throw new Error(t("Unknown read-only tool: {name}", { name }));
  if (WEB_TOOLS.has(name) && !ctx.webTools) return { error: webToolsOff() };
  const { clock } = ctx.ledger;
  const result = withModelTimes(await spec.execute(args, ctx), clock);
  if (SESSION_TEXT_TOOLS.has(name)) noteSessionText(result);
  if (!result || typeof result !== "object" || Array.isArray(result) || errorOf(result)) return result;
  return fitResult({ now: modelStamp(Date.now(), clock), ...result }, spec.fit);
}
