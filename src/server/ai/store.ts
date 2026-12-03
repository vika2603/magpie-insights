// The AI assistant's agent loop and thread store. A turn runs in the background: the model may call
// read tools on its own, draw charts, and plan write actions, which only run after the user
// confirms them. Every step is pushed to the thread's listeners, which the SSE endpoint and the
// streamed HTML page both consume.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { localeTag, msg, t } from "../../shared/i18n.ts";
import type {
  AiActionItem,
  AiActionStatus,
  AiItem,
  AiQuickPrompt,
  AiToolItem,
  AiUsage,
  FilterState,
} from "../../shared/types.ts";
import type { Ledger } from "../ledger.ts";
import type { ChatMessage, ChatResult, Magpie, ToolDefinition } from "../magpie.ts";
import type { ChartRendered, PendingActionPlan, ToolArgs } from "../tools/index.ts";
import {
  buildChartView,
  executePendingAction,
  executeReadTool,
  findMagpieBin,
  getToolSchemas,
  planWriteAction,
  READ_TOOLS,
  summarizeToolResult,
  TOOL_LABELS,
  UI_TOOLS,
  WRITE_TOOLS,
} from "../tools/index.ts";
import { maskKeys, safeErrorMessage } from "../util.ts";
import type { ViewContext } from "../views/index.ts";
import { buildCopyPacket } from "../views/index.ts";
import { buildSystemPrompt, pickDefaultModel, quickPrompts } from "./prompt.ts";

/** Messages kept in a thread's model history; trimming always starts at a user message. */
const MAX_MESSAGES = 40;
/** Items kept per thread when saved to disk. */
const MAX_SAVED_ITEMS = 80;
/** Model calls per turn before a forced tool-free summary. */
const MAX_STEPS = 6;

/** A planned write action. `running` while its commands execute, so a second confirmation is a no-op. */
export type AiAction = Omit<PendingActionPlan, "status"> & { status: AiActionStatus | "running" };

export type AiEventName =
  | "thread"
  | "status"
  | "delta"
  | "assistant_done"
  | "tool"
  | "visual"
  | "action"
  | "error"
  | "done";
export type AiListener = (event: AiEventName, data: unknown) => void;

export interface AiThread {
  id: string;
  title: string;
  model: string;
  /** Page filters attached when the thread started; null when it covers everything. */
  scope: FilterState | null;
  scopeLabel: string;
  createdAt: number;
  updatedAt: number;
  running: boolean;
  statusText: string;
  streamingText: string;
  error: string;
  /** History sent to the model. */
  messages: ChatMessage[];
  /** Results of actions confirmed during a turn; added to `messages` once the turn ends. */
  pendingSystemNotes: string[];
  /** What the page shows. */
  items: AiItem[];
  actions: Map<string, AiAction>;
  /** Abort controller of the running turn; a turn whose controller was replaced stops writing. */
  ac: AbortController | null;
  listeners: Set<AiListener>;
}

/** A thread as sent to the page. */
export interface AiThreadView {
  id: string;
  title: string;
  model: string;
  scope: FilterState | null;
  scopeLabel: string;
  running: boolean;
  statusText: string;
  streamingText: string;
  error: string;
  items: AiItem[];
  updatedAt: string;
}

export interface AiThreadSummary {
  id: string;
  title: string;
  model: string;
  running: boolean;
  turns: number;
  at: string;
}

interface SavedThread {
  id?: string;
  title?: string;
  model?: string;
  scope?: FilterState | null;
  scopeLabel?: string;
  createdAt?: number;
  updatedAt?: number;
  running?: boolean;
  error?: string;
  messages?: ChatMessage[];
  items?: AiItem[];
  actions?: AiAction[];
}

const clock = (): string => new Date().toLocaleTimeString(localeTag(), { hour12: false });

// Kept in Chinese on the thread, which is saved and loaded at startup outside any request, and
// translated when the thread is sent to the page.
const NEW_TITLE = msg("新对话");
const INTERRUPTED = msg("服务曾重启，该轮回复已中断，可继续追问");
const shown = (text: string): string => (text === NEW_TITLE || text === INTERRUPTED ? t(text) : text);

/** Thread ids are 8 hex digits (see `AiStore.create`); anything else from a request is ignored. */
export function safeThreadId(v: unknown): string {
  const s = String(v ?? "").trim();
  return /^[0-9a-f]{8}$/.test(s) ? s : "";
}

/**
 * Trims history to `max` messages, keeping the leading system message and starting at a user
 * message so an assistant tool_calls message is never separated from its tool results.
 */
export function trimMessages<T extends { role: string }>(messages: T[], max = MAX_MESSAGES): T[] {
  if (!Array.isArray(messages)) return [];
  if (messages.length <= max) return messages;
  const hasSys = messages[0]?.role === "system";
  const head = hasSys ? [messages[0]] : [];
  const body = hasSys ? messages.slice(1) : messages;
  const keep = Math.max(1, max - head.length);
  if (body.length <= keep) return [...head, ...body];
  let idx = body.length - keep;
  while (idx < body.length && body[idx]?.role !== "user") idx++;
  if (idx >= body.length) {
    idx = body.length - keep;
    while (idx > 0 && body[idx]?.role !== "user") idx--;
  }
  return [...head, ...body.slice(idx)];
}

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
            content: JSON.stringify({ error: "本轮已中止" }),
          }),
        ),
      );
    }
    return;
  }
}

/** Threads in memory, at most `max`, least recently updated evicted first; optionally saved to a 0600 file. */
export class AiStore {
  max: number;
  filePath: string | null;
  threads = new Map<string, AiThread>();
  private saveTimer: NodeJS.Timeout | null = null;

  constructor(max = 20, filePath: string | null = null) {
    this.max = max;
    this.filePath = filePath;
    if (filePath) this.load();
  }

  load(): void {
    try {
      if (!this.filePath || !fs.existsSync(this.filePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as { threads?: unknown };
      if (!Array.isArray(raw?.threads)) return;
      for (const s of raw.threads.slice(-this.max) as SavedThread[]) {
        if (!s?.id) continue;
        const actions = new Map<string, AiAction>();
        for (const a of s.actions || []) if (a?.actionId) actions.set(a.actionId, a);
        this.threads.set(s.id, {
          id: s.id,
          title: s.title || NEW_TITLE,
          model: s.model || "",
          scope: s.scope || null,
          scopeLabel: s.scopeLabel || "",
          createdAt: Number(s.createdAt) || Date.now(),
          updatedAt: Number(s.updatedAt) || Date.now(),
          running: false,
          statusText: "",
          streamingText: "",
          // A thread saved while running was cut off by a restart.
          error: s.running ? s.error || INTERRUPTED : s.error || "",
          messages: trimMessages(Array.isArray(s.messages) ? s.messages : []),
          pendingSystemNotes: [],
          items: Array.isArray(s.items) ? s.items : [],
          actions,
          ac: null,
          listeners: new Set(),
        });
      }
    } catch {
      /* a corrupt file starts over with no threads */
    }
  }

  /** Writes the threads to disk, debounced by 300 ms unless `immediate`. */
  save(immediate = false): void {
    if (!this.filePath) return;
    const file = this.filePath;
    const writeNow = (): void => {
      this.saveTimer = null;
      try {
        const list = [...this.threads.values()]
          .filter((t) => t.items.length > 0 || t.running)
          .sort((a, b) => a.updatedAt - b.updatedAt)
          .slice(-this.max)
          .map(
            (t): SavedThread => ({
              id: t.id,
              title: t.title,
              model: t.model,
              scope: t.scope,
              scopeLabel: t.scopeLabel,
              createdAt: t.createdAt,
              updatedAt: t.updatedAt,
              running: t.running,
              error: t.error,
              messages: trimMessages(t.messages),
              items: t.items.slice(-MAX_SAVED_ITEMS),
              actions: [...t.actions.values()],
            }),
          );
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({ version: 1, threads: list }), { mode: 0o600 });
        fs.renameSync(tmp, file);
      } catch {
        /* the threads stay usable in memory */
      }
    };
    if (immediate) {
      if (this.saveTimer) clearTimeout(this.saveTimer);
      writeNow();
      return;
    }
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(writeNow, 300);
    this.saveTimer.unref?.();
  }

  get(id: unknown): AiThread | null {
    return this.threads.get(safeThreadId(id)) || null;
  }

  remove(id: unknown): boolean {
    const t = this.get(id);
    if (!t) return false;
    if (t.running) t.ac?.abort();
    this.threads.delete(t.id);
    this.save(true);
    return true;
  }

  create({
    model = "",
    scope = null,
    scopeLabel = "",
  }: {
    model?: string;
    scope?: FilterState | null;
    scopeLabel?: string;
  } = {}): AiThread {
    const id = crypto.randomBytes(4).toString("hex");
    const t: AiThread = {
      id,
      title: NEW_TITLE,
      model,
      scope,
      scopeLabel,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      running: false,
      statusText: "",
      streamingText: "",
      error: "",
      messages: [],
      pendingSystemNotes: [],
      items: [],
      actions: new Map(),
      ac: null,
      listeners: new Set(),
    };
    this.threads.set(id, t);
    while (this.threads.size > this.max) {
      let victim: AiThread | null = null;
      for (const cand of this.threads.values()) {
        if (cand.id === id || cand.running) continue;
        if (!victim || cand.updatedAt < victim.updatedAt) victim = cand;
      }
      if (!victim) break;
      this.threads.delete(victim.id);
    }
    return t;
  }

  emit(thread: AiThread, event: AiEventName, data: unknown): void {
    for (const fn of thread.listeners) {
      try {
        fn(event, data);
      } catch {
        /* one closed subscriber must not affect the others */
      }
    }
  }

  serialize(t: AiThread | null | undefined): AiThreadView | null {
    if (!t) return null;
    return {
      id: t.id,
      title: shown(t.title),
      model: t.model,
      scope: t.scope,
      scopeLabel: t.scopeLabel,
      running: t.running,
      statusText: t.statusText,
      streamingText: t.streamingText,
      error: shown(t.error),
      items: t.items,
      updatedAt: new Date(t.updatedAt).toLocaleTimeString(localeTag(), { hour12: false }),
    };
  }

  list(limit = 15): AiThreadSummary[] {
    return [...this.threads.values()]
      .filter((t) => t.items.length > 0 || t.running)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit)
      .map((t) => ({
        id: t.id,
        title: shown(t.title),
        model: t.model,
        running: t.running,
        turns: t.items.filter((x) => x.role === "user").length,
        at: new Date(t.updatedAt).toLocaleTimeString(localeTag(), { hour12: false }),
      }));
  }
}

function formatToolDetail(res: unknown): string {
  try {
    const text = JSON.stringify(res, null, 2) ?? "";
    return text.length > 2400 ? `${text.slice(0, 2400)}\n${t("…（已截断）")}` : text;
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
  bin?: string;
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
  bin = findMagpieBin(),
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
  th.statusText = t("正在启动…");
  th.updatedAt = Date.now();
  th.items.push({ role: "user", text, at: clock() });

  if (th.messages.length === 0) {
    th.messages.push({ role: "system", content: buildSystemPrompt(canWrite, th.scopeLabel) });
  }
  ensurePairedMessages(th.messages);
  const cleanViewport = viewport ? maskKeys(String(viewport)).trim().slice(0, 8000) : "";
  if (cleanViewport) th.messages.push({ role: "system", content: `[当前用户屏幕共视快照]\n${cleanViewport}` });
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
      if (!usedModel) throw new Error(t("magpie 没有可用的模型，请先在 magpie 中启用至少一个供应商或模型"));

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
            ? t("正在等待 {model} 响应…", { model: usedModel })
            : t("正在根据工具结果继续分析（第 {step} 步）…", { step: step + 1 });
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
              content: JSON.stringify({ error: "用户已中止本轮对话" }),
            });
            continue;
          }
          const fnName = tc.function.name;
          const fnArgs = parseArgs(tc.function.arguments);
          const tLabel = TOOL_LABELS[fnName] ? t(TOOL_LABELS[fnName]) : fnName;
          const st0 = Date.now();

          if (READ_TOOLS.has(fnName)) {
            th.statusText = t("正在{label}…", { label: tLabel });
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
            let toolResp: ChartRendered | { error: string };
            try {
              const visual = buildChartView(fnArgs);
              th.items.push(visual);
              store.emit(th, "visual", visual);
              toolResp = {
                status: "rendered",
                kind: visual.kind,
                title: visual.title,
                note: "数据图表已绘制到界面，正文聚焦简短结论与动作建议，不要重复罗列图表中的明细数字。",
              };
            } catch (e) {
              toolResp = { error: safeErrorMessage(e) };
            }
            th.messages.push({ role: "tool", tool_call_id: tc.id, content: JSON.stringify(toolResp) });
          } else if (WRITE_TOOLS.has(fnName)) {
            let toolResp: Record<string, unknown>;
            try {
              if (!canWrite) throw new Error("当前连接不支持直接修改 magpie 配置");
              const action = await planWriteAction(fnName, fnArgs, { magpie });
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
                note: "操作卡片已展示给用户，请简洁告知用户确认即可执行，不要重复输出大段命令。",
              };
            } catch (e) {
              toolResp = { error: safeErrorMessage(e) };
            }
            th.messages.push({ role: "tool", tool_call_id: tc.id, content: JSON.stringify(toolResp) });
          } else {
            th.messages.push({
              role: "tool",
              tool_call_id: tc.id,
              content: JSON.stringify({ error: `未知工具：${fnName}` }),
            });
          }
        }
      }

      // The last step only called tools without concluding; ask once more without tools.
      if (!stopped() && lastHadToolCalls && !lastHadText) {
        await runModelStep(null, t("正在整理最终结论…"));
      }
    } catch (e) {
      if (!stopped()) {
        th.error = safeErrorMessage(e, t("AI 处理失败"));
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

export interface ResolveActionOptions {
  magpie: Pick<Magpie, "clear">;
  store: AiStore;
  threadId: string;
  actionId: string;
  approve: boolean;
  bin?: string;
}

export interface ResolveActionResult {
  thread: AiThreadView | null;
  item: AiActionItem | undefined;
}

/** The user confirmed or canceled a pending action card. */
export async function resolveAction({
  magpie,
  store,
  threadId,
  actionId,
  approve,
  bin = findMagpieBin(),
}: ResolveActionOptions): Promise<ResolveActionResult> {
  const thread = store.get(threadId);
  if (!thread) throw new Error(t("对话已过期，请重新发起"));
  const action = thread.actions.get(actionId);
  if (!action) throw new Error(t("未找到对应的操作"));
  const item = thread.items.find((x): x is AiActionItem => x.role === "action" && x.actionId === actionId);
  if (action.status !== "pending") return { thread: store.serialize(thread), item };

  // During a turn the model's history is being written; the note waits until the turn ends.
  const recordNote = (note: string): void => {
    if (thread.running) thread.pendingSystemNotes.push(note);
    else thread.messages.push({ role: "user", content: note });
  };

  if (!approve) {
    action.status = "canceled";
    if (item) {
      item.status = "canceled";
      item.output = t("已取消");
    }
    recordNote(`[系统通知] 用户取消了操作：${action.title}`);
    thread.updatedAt = Date.now();
    store.save(true);
    return { thread: store.serialize(thread), item };
  }

  // Set before the first await so concurrent confirmations (double clicks, batch plus single) see it.
  action.status = "running";
  const res = await executePendingAction(action, { magpie, bin });
  const status = res.ok ? "done" : "failed";
  action.status = status;
  // CLI output can contain keys (gateway-key issue prints the new key); never pass them on.
  const outText = maskKeys(res.ok ? res.output || t("已执行并生效") : res.error || t("执行失败"));
  if (item) {
    item.status = status;
    item.output = outText;
  }
  recordNote(
    `[系统通知] 用户确认执行了「${action.title}」（${action.commandPreview}），结果：${res.ok ? "成功" : "失败"} — ${outText}`,
  );
  thread.updatedAt = Date.now();
  store.save(true);
  return { thread: store.serialize(thread), item };
}

export interface ResolveBatchResult {
  thread: AiThreadView | null;
  count: number;
  ok: number;
  failed: number;
}

/** Confirms or cancels every pending action card of a thread, one after another. */
export async function resolveBatchActions({
  magpie,
  store,
  threadId,
  approve,
  bin = findMagpieBin(),
}: Omit<ResolveActionOptions, "actionId">): Promise<ResolveBatchResult> {
  const thread = store.get(threadId);
  if (!thread) throw new Error(t("对话已过期，请重新发起"));
  const pending = [...thread.actions.values()].filter((a) => a.status === "pending");
  let ok = 0;
  let failed = 0;
  for (const a of pending) {
    const r = await resolveAction({ magpie, store, threadId, actionId: a.actionId, approve, bin });
    if (r.item?.status === "failed") failed++;
    else ok++;
  }
  return { thread: store.serialize(thread), count: pending.length, ok, failed };
}

export interface AiViewOptions {
  threadId?: string;
  /** Model picked on the page. */
  model?: string;
  /** Model from the settings. */
  configuredModel?: string;
  /** Whether this connection may run write actions. */
  canWrite?: boolean;
  includePacket?: boolean;
}

export interface AiViewData {
  models: string[];
  modelsError: string;
  model: string;
  canWrite: boolean;
  remote: boolean;
  quickPrompts: readonly AiQuickPrompt[];
  activeThread: AiThreadView | null;
  threads: AiThreadSummary[];
  packetText: string;
}

/** Data of the AI view; calls no model. */
export async function aiView(
  ctx: ViewContext,
  store: AiStore | null,
  { threadId = "", model = "", configuredModel = "", canWrite = false, includePacket = false }: AiViewOptions = {},
): Promise<AiViewData> {
  let models: string[] = [];
  let modelsError = "";
  try {
    models = typeof ctx.magpie.models === "function" ? await ctx.magpie.models() : [];
  } catch (e) {
    modelsError = safeErrorMessage(e);
  }
  const active = threadId && store ? store.get(threadId) : null;
  return {
    models,
    modelsError,
    model: active?.model || pickDefaultModel(models, model || configuredModel),
    canWrite,
    remote: Boolean(ctx.magpie.remote),
    quickPrompts: quickPrompts(),
    activeThread: store ? store.serialize(active) : null,
    threads: store ? store.list() : [],
    packetText: includePacket ? await buildCopyPacket(ctx) : "",
  };
}
