// The AI assistant's agent loop. A turn runs in the background: the model may call read tools on its
// own, draw charts, and plan write actions, which only run after the user confirms them (actions.ts).
// Every step is pushed to the thread's listeners.
import { localeTag, t } from "../../shared/i18n.ts";
import type { AiActionItem, AiToolItem, AiUsage, FilterState } from "../../shared/types.ts";
import type { Ledger } from "../ledger.ts";
import type { ChatMessage, ChatResult, Magpie, ToolDefinition } from "../magpie.ts";
import type { ChartRendered, DashboardRendered, ToolArgs } from "../tools/index.ts";
import {
  drawChart,
  executeReadTool,
  getToolSchemas,
  planWriteAction,
  READ_TOOLS,
  summarizeToolResult,
  TOOL_LABELS,
  UI_TOOLS,
  WRITE_TOOLS,
} from "../tools/index.ts";
import { maskKeys, safeErrorMessage } from "../util.ts";
import { buildSystemPrompt, pickDefaultModel } from "./prompt.ts";
import type { AiStore, AiThread } from "./store.ts";
import { trimMessages } from "./store.ts";

/** Model calls per turn before a forced tool-free summary. */
const MAX_STEPS = 6;

const clock = (): string => new Date().toLocaleTimeString(localeTag(), { hour12: false });

/**
 * Answers the trailing assistant message's unanswered tool_calls in place. Upstream APIs reject a
 * history with unanswered tool calls with 400, which would break every follow-up question.
 */
export function ensurePairedMessages(messages: ChatMessage[]): void {
  if (!Array.isArray(messages) || !messages.length) return;
  const answered = new Set(messages.flatMap((m) => (m.role === "tool" && m.tool_call_id ? [m.tool_call_id] : [])));
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "assistant" || !Array.isArray(m.tool_calls) || !m.tool_calls.length) continue;
    const missing = m.tool_calls.filter((tc) => tc?.id && !answered.has(tc.id));
    if (missing.length) {
      messages.splice(
        i + 1,
        0,
        ...missing.map(
          (tc): ChatMessage => ({
            role: "tool",
            tool_call_id: tc.id,
            content: JSON.stringify({ error: "This turn was aborted" }),
          }),
        ),
      );
    }
    return;
  }
}

function formatToolDetail(res: unknown): string {
  try {
    const text = JSON.stringify(res, null, 2) ?? "";
    return text.length > 2400 ? `${text.slice(0, 2400)}\n${t("… (truncated)")}` : text;
  } catch {
    return "";
  }
}

function parseArgs(raw: string | undefined): ToolArgs {
  try {
    const v: unknown = JSON.parse(raw || "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? (v as ToolArgs) : {};
  } catch {
    return {};
  }
}

export interface AgentTurnOptions {
  magpie: Magpie;
  ledger: Ledger;
  store: AiStore;
  threadId?: string;
  userText: unknown;
  model?: string;
  scope?: FilterState | null;
  scopeLabel?: string;
  canWrite?: boolean;
  /** magpie CLI executable; empty when magpie is not installed on this machine. */
  bin: string;
  /** Text snapshot of what the user sees right now; sent to the model only, never shown as a chat item. */
  viewport?: string;
}

/**
 * Starts a turn in the background and returns its thread at once. A new turn on a running thread
 * aborts the old one; the old turn then stops touching the thread (see `isCurrent`).
 */
export function startAgentTurn({
  magpie,
  ledger,
  store,
  threadId = "",
  userText,
  model = "",
  scope = null,
  scopeLabel = "",
  canWrite = false,
  bin,
  viewport = "",
}: AgentTurnOptions): AiThread {
  const text = String(userText || "")
    .trim()
    .slice(0, 12000);
  let thread = threadId ? store.get(threadId) : null;
  if (!text) return thread || store.create({ model, scope, scopeLabel });
  if (!thread) thread = store.create({ model, scope, scopeLabel });
  if (thread.running) thread.ac?.abort();
  const th = thread;

  if (model) th.model = model;
  if (th.items.length === 0) th.title = text.slice(0, 24) + (text.length > 24 ? "…" : "");

  th.running = true;
  th.error = "";
  th.streamingText = "";
  th.statusText = t("Starting…");
  th.updatedAt = Date.now();
  th.items.push({ role: "user", text, at: clock() });

  if (th.messages.length === 0) {
    th.messages.push({ role: "system", content: buildSystemPrompt(canWrite, th.scopeLabel) });
  }
  ensurePairedMessages(th.messages);
  const cleanViewport = viewport ? maskKeys(String(viewport)).trim().slice(0, 8000) : "";
  if (cleanViewport)
    th.messages.push({ role: "system", content: `[User's current screen snapshot]\n${cleanViewport}` });
  th.messages.push({ role: "user", content: text });
  th.messages = trimMessages(th.messages);

  const ac = new AbortController();
  th.ac = ac;
  const tools = getToolSchemas(canWrite);
  store.save();

  void (async () => {
    const t0 = Date.now();
    const totalUsage = { prompt_tokens: 0, completion_tokens: 0 };
    let usedModel = th.model;
    let lastHadToolCalls = false;
    let lastHadText = false;
    const isCurrent = (): boolean => th.ac === ac;
    const stopped = (): boolean => !isCurrent() || ac.signal.aborted;
    const idle: Pick<ChatResult, "text" | "toolCalls"> = { text: "", toolCalls: [] };
    try {
      if (!usedModel) {
        const list = typeof magpie.models === "function" ? await magpie.models().catch((): string[] => []) : [];
        usedModel = pickDefaultModel(list);
        if (isCurrent()) th.model = usedModel;
      }
      if (!usedModel)
        throw new Error(t("No models are available in magpie. Enable at least one provider or model in magpie first."));

      const runModelStep = async (
        stepTools: ToolDefinition[] | null,
        statusLabel: string,
      ): Promise<Pick<ChatResult, "text" | "toolCalls">> => {
        if (stopped()) return idle;
        th.statusText = statusLabel;
        th.streamingText = "";
        store.emit(th, "status", { text: th.statusText, model: usedModel });
        th.messages = trimMessages(th.messages);
        const res = await magpie.chatStream({
          model: usedModel,
          messages: th.messages,
          tools: stepTools,
          signal: ac.signal,
          onDelta: (delta) => {
            if (!isCurrent()) return;
            th.statusText = "";
            th.streamingText += delta;
            store.emit(th, "delta", { text: delta });
          },
        });
        if (stopped()) return idle;
        if (res.model) usedModel = res.model;
        if (res.usage) {
          totalUsage.prompt_tokens += res.usage.prompt_tokens || 0;
          totalUsage.completion_tokens += res.usage.completion_tokens || 0;
        }
        th.messages.push(
          res.toolCalls?.length
            ? { role: "assistant", content: res.text || "", tool_calls: res.toolCalls }
            : { role: "assistant", content: res.text || "" },
        );
        if (res.text) {
          const usage: AiUsage | null = totalUsage.prompt_tokens ? { ...totalUsage } : null;
          th.items.push({
            role: "assistant",
            text: res.text,
            model: usedModel,
            ms: Date.now() - t0,
            usage,
            at: clock(),
          });
          th.streamingText = "";
          store.emit(th, "assistant_done", { text: res.text });
        }
        return res;
      };

      for (let step = 0; step < MAX_STEPS; step++) {
        if (stopped()) break;
        const label =
          step === 0
            ? t("Waiting for {model} to respond…", { model: usedModel })
            : t("Analyzing tool results (step {step})…", { step: step + 1 });
        const res = await runModelStep(tools, label);
        if (stopped()) break;
        lastHadToolCalls = Boolean(res.toolCalls?.length);
        lastHadText = Boolean(res.text);
        if (!lastHadToolCalls) break;

        for (const tc of res.toolCalls) {
          if (!isCurrent()) break;
          if (ac.signal.aborted) {
            // Still answered so the assistant message's tool_calls stay paired.
            th.messages.push({
              role: "tool",
              tool_call_id: tc.id,
              content: JSON.stringify({ error: "The user aborted this turn" }),
            });
            continue;
          }
          const fnName = tc.function.name;
          const fnArgs = parseArgs(tc.function.arguments);
          const tLabel = TOOL_LABELS[fnName] ? t(TOOL_LABELS[fnName]) : fnName;
          const st0 = Date.now();

          if (READ_TOOLS.has(fnName)) {
            th.statusText = t("Running: {label}…", { label: tLabel });
            store.emit(th, "status", { text: th.statusText });
            let result: unknown;
            try {
              result = await executeReadTool(fnName, fnArgs, { magpie, ledger, bin });
            } catch (e) {
              result = { error: safeErrorMessage(e) };
            }
            if (!isCurrent()) break;
            const item: AiToolItem = {
              role: "tool",
              name: fnName,
              label: tLabel,
              args: fnArgs,
              ms: Date.now() - st0,
              summary: summarizeToolResult(fnName, result),
              detail: formatToolDetail(result),
            };
            th.items.push(item);
            store.emit(th, "tool", item);
            th.messages.push({
              role: "tool",
              tool_call_id: tc.id,
              content: (JSON.stringify(result) ?? "").slice(0, 24000),
            });
          } else if (UI_TOOLS.has(fnName)) {
            let toolResp: ChartRendered | DashboardRendered | { error: string };
            try {
              const { item, reply } = drawChart(fnName, fnArgs);
              th.items.push(item);
              store.emit(th, "visual", item);
              toolResp = reply;
            } catch (e) {
              toolResp = { error: safeErrorMessage(e) };
            }
            th.messages.push({ role: "tool", tool_call_id: tc.id, content: JSON.stringify(toolResp) });
          } else if (WRITE_TOOLS.has(fnName)) {
            let toolResp: Record<string, unknown>;
            try {
              if (!canWrite) throw new Error("This connection cannot modify the magpie configuration directly");
              const action = await planWriteAction(fnName, fnArgs, { magpie, cli: !magpie.remote && Boolean(bin) });
              if (!isCurrent()) break;
              th.actions.set(action.actionId, action);
              const cardItem: AiActionItem = {
                role: "action",
                actionId: action.actionId,
                tool: action.tool,
                title: action.title,
                reason: action.reason,
                commandPreview: action.commandPreview,
                status: "pending",
                output: "",
              };
              th.items.push(cardItem);
              store.emit(th, "action", cardItem);
              toolResp = {
                status: "pending_user_confirmation",
                actionId: action.actionId,
                command: action.commandPreview,
                note: "The action card has been shown to the user. Briefly tell the user that confirming it will execute it; do not repeat long commands.",
              };
            } catch (e) {
              toolResp = { error: safeErrorMessage(e) };
            }
            th.messages.push({ role: "tool", tool_call_id: tc.id, content: JSON.stringify(toolResp) });
          } else {
            th.messages.push({
              role: "tool",
              tool_call_id: tc.id,
              content: JSON.stringify({ error: `Unknown tool: ${fnName}` }),
            });
          }
        }
      }

      // The last step only called tools without concluding; ask once more without tools.
      if (!stopped() && lastHadToolCalls && !lastHadText) {
        await runModelStep(null, t("Preparing final summary…"));
      }
    } catch (e) {
      if (!stopped()) {
        th.error = safeErrorMessage(e, t("AI processing failed"));
        store.emit(th, "error", { message: th.error });
      }
    } finally {
      // A newer turn owns the thread now; leave it alone.
      if (isCurrent()) {
        ensurePairedMessages(th.messages);
        for (const note of th.pendingSystemNotes) th.messages.push({ role: "user", content: note });
        th.pendingSystemNotes = [];
        th.running = false;
        th.statusText = "";
        th.streamingText = "";
        th.updatedAt = Date.now();
        th.ac = null;
        store.save(true);
        store.emit(th, "done", { thread: store.serialize(th), threads: store.list() });
      }
    }
  })();

  return th;
}
