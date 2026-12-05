// The AI assistant's agent loop. A turn runs in the background: the model may call read tools on its
// own, draw charts, and plan write actions, which only run after the user confirms them (actions.ts).
// A write call shows its card and waits, outside any model request, until the user decides; its result
// then carries the outcome and the turn goes on. Every step is pushed to the thread's listeners.
import { localeTag, t } from "../../shared/i18n.ts";
import type {
  AiActionItem,
  AiImageRef,
  AiNoticeItem,
  AiToolItem,
  AiUsage,
  AiUserItem,
  FilterState,
} from "../../shared/types.ts";
import type { Ledger } from "../ledger.ts";
import type { ChatMessage, ChatResult, Magpie, ToolDefinition } from "../magpie.ts";
import type { SessionReader } from "../sessions.ts";
import { jsonWithin } from "../tools/fit.ts";
import type { ChartRendered, DashboardRendered, ToolArgs } from "../tools/index.ts";
import {
  describeToolCall,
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
import { cancelWaitingCards, declineOpenCards } from "./actions.ts";
import { COMPACT_AT, COMPACT_WORTH, compactionPlan, compactMessages, openCalls } from "./compact.ts";
import { historyBudget, modelEntry, replyTokens, toolTokens } from "./context.ts";
import { hasImages, userContent } from "./images.ts";
import { buildSystemPrompt, pickDefaultModel } from "./prompt.ts";
import type { ActionOutcome, AiAction, AiStore, AiThread, CardWait, HeldMessage } from "./store.ts";
import { HISTORY_CAP, historyTokens, IMAGE_TITLE, MAX_MESSAGES, trimMessages, waitsForUser } from "./store.ts";

/**
 * Model calls with tools per turn: a guard against a model that keeps calling tools without end, high enough for a
 * long investigation, as the history cuts its earlier steps' results to make room. A turn that uses them all, or whose
 * history fills even so (its budget, historyBudget), gets one more call without tools that answers from the results
 * and says what is left, so the user can ask it to go on.
 */
export const MAX_STEPS = 50;

/** A reply at most this long, after a turn's tools, may be a progress note rather than an answer. */
const NOTE_CHARS = 240;
/**
 * Words that announce work still to come, as a progress note closes. The Chinese ones are written as code points, as
 * the source holds no Chinese text: "in the middle of", "now", "next", "below", "at once", "later", "a moment", "then",
 * "about to" or "I (again, will, shall, come to, first, right away)", within 30 characters of "put together", "sum up",
 * "analyse", "produce", "look up", "check", "verify", "work out", "write", "list", "give", "output", "prepare" or "draw".
 */
const STILL_TO_COME = [
  /(\u6b63\u5728|\u73b0\u5728|\u63a5\u4e0b\u6765|\u4e0b\u9762|\u9a6c\u4e0a|\u7a0d\u540e|\u7a0d\u7b49|\u968f\u540e|\u7136\u540e|\u5373\u5c06|\u6211(?:\u518d|\u5c06|\u4f1a|\u6765|\u5148|\u8fd9\u5c31))[^\u3002\uff01\uff1f\n]{0,30}(\u6574\u7406|\u6c47\u603b|\u5206\u6790|\u751f\u6210|\u67e5|\u68c0\u67e5|\u6838\u5bf9|\u8ba1\u7b97|\u64b0\u5199|\u5217\u51fa|\u7ed9\u51fa|\u8f93\u51fa|\u51c6\u5907|\u753b|\u7ed8\u5236)/,
  /\b(now|next|then|let me|i'll|i will|i'm going to|going to)\b[^.!?\n]{0,40}\b(compile|summari[sz]e|put together|organi[sz]e|check|look|analy[sz]e|write|draft|prepare|list|draw|chart)/i,
];

/**
 * Whether a reply that ends a turn after its tools reads as a progress note, "now I'll put the list together",
 * rather than the answer: a short one whose last sentence announces work still to come.
 */
export function readsAsProgressNote(text: string): boolean {
  const reply = text.trim();
  if (!reply || reply.length > NOTE_CHARS) return false;
  const last =
    reply
      .split(/(?<=[\u3002\uff01\uff1f.!?])\s*/)
      .filter(Boolean)
      .at(-1) || reply;
  return STILL_TO_COME.some((re) => re.test(last));
}

/**
 * How long a turn waits without a decision on its cards before it ends, so a thread nobody answers does not stay
 * running: until then it is never evicted, data views pick it, and a page that streams it never finishes loading.
 * The cards stay open, and a later decision continues the thread as one no turn waited for.
 */
export const CONFIRM_WAIT_MS = 10 * 60_000;

const clock = (): string => new Date().toLocaleTimeString(localeTag(), { hour12: false });

/** Whether a reply stopped at its length limit rather than where the model ended it. */
export const cutAtLength = (res: Pick<ChatResult, "finishReason">): boolean =>
  res.finishReason === "length" || res.finishReason === "max_tokens";

const GO_ON =
  "[System notice] Your reply stopped at the length limit of one reply. Continue it from exactly where it stopped: do not repeat what you wrote or say that you are continuing.";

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

/** A write tool's result while its card waits for the user; kept when the turn ends before the user decides. */
function openResult(action: AiAction): Record<string, unknown> {
  return {
    status: "awaiting_confirmation",
    title: action.title,
    command: action.commandPreview,
    note: "The action card is still open: the user has neither confirmed nor canceled it, and nothing has changed. The card shows the user the values before and after, the effect, the risk and whether it can be undone; do not repeat them. Do not create it again; you will be told the outcome if the user decides later.",
  };
}

/**
 * Whether a card that ran restarted magpie or Insights, or cut off this assistant's own model, which end the turn
 * (ActionChange.endsTurn), by what its command printed: an update that found nothing newer restarted nothing.
 */
export function restartedBy(action: Pick<AiAction, "change">, outcome: ActionOutcome | undefined): boolean {
  const ends = action.change?.endsTurn;
  if (!ends || outcome?.status !== "done") return false;
  const matches = (pattern: string | undefined): boolean =>
    Boolean(pattern) && new RegExp(pattern as string, "i").test(outcome.output);
  return (!ends.when || matches(ends.when)) && !matches(ends.unless);
}

/** What a write tool's result tells the model about a card that ran. */
function decidedNote(action: AiAction, outcome: ActionOutcome): string {
  if (!restartedBy(action, outcome))
    return "The user confirmed this action and it ran. Verify the change where that is cheap, then go on with the rest of the task.";
  if (action.change?.endsTurn?.cutOff)
    return "The user confirmed this action and it ran; it stopped what served the model this assistant's requests go through, so this turn ended without another answer. When the user writes again, check the change with the read tools before saying what changed.";
  return "The user confirmed this action and it ran; magpie or Insights restarts with it, so this turn ended without another answer. When the user writes again, check magpie's state (get_magpie_status) before saying what changed.";
}

/** A write tool's result once the user decided on its card. */
function decidedResult(action: AiAction, outcome: ActionOutcome): Record<string, unknown> {
  switch (outcome.status) {
    case "done":
      return {
        status: "succeeded",
        command: action.commandPreview,
        output: outcome.output,
        note: decidedNote(action, outcome),
      };
    case "failed":
      return {
        status: "failed",
        command: action.commandPreview,
        output: outcome.output,
        note: "The user confirmed this action, but it failed. Tell the user what went wrong.",
      };
    case "declined":
      return outcome.message === undefined
        ? {
            status: "declined",
            note: "The user declined this action; nothing was changed. Do not propose the same change again unless the user asks for it.",
          }
        : {
            status: "declined",
            userMessage: outcome.message,
            note: "The user declined this action by sending a message instead, userMessage, which follows; nothing was changed. Answer that message, and do not propose the same change again unless the user asks for it.",
          };
    case "stopped":
      return {
        status: "canceled",
        note: "The user stopped the turn before deciding on this action; nothing was changed.",
      };
  }
}

export interface AgentTurnOptions {
  magpie: Magpie;
  ledger: Ledger;
  store: AiStore;
  threadId?: string;
  userText: unknown;
  /** Images the message carries, already kept for the thread (AiStore.putImages). */
  images?: AiImageRef[];
  model?: string;
  /** The reasoning effort picked on the page, kept by the thread; empty for the model's default, absent to keep. */
  effort?: string;
  scope?: FilterState | null;
  scopeLabel?: string;
  canWrite?: boolean;
  /** magpie CLI executable; empty when magpie is not installed on this machine. */
  bin: string;
  /** The session panel's reader, for the recorded conversations read_session_content reads. */
  sessions?: SessionReader;
  /** Text snapshot of what the user sees right now; sent to the model only, never shown as a chat item. */
  viewport?: string;
  /** Whether the history is compacted on its own as it nears its budget (the setting); on unless turned off. */
  autoCompact?: boolean;
}

type TurnContext = Pick<
  AgentTurnOptions,
  "magpie" | "ledger" | "store" | "canWrite" | "bin" | "sessions" | "autoCompact"
>;

/** Adds a user message and its images to the model's history, after the snapshot of the screen it was sent from. */
function pushUserMessage(th: AiThread, { text, images, viewport }: HeldMessage): void {
  if (viewport) th.messages.push({ role: "system", content: `[User's current screen snapshot]\n${viewport}` });
  th.messages.push({ role: "user", content: userContent(text, images) });
}

/** A user item of the thread, with its images when it has any. */
const userItem = (text: string, images: AiImageRef[]): AiUserItem => ({
  role: "user",
  text,
  at: clock(),
  ...(images.length ? { images } : {}),
});

/**
 * Starts a turn in the background and returns its thread at once. A new turn on a running thread
 * aborts the old one; the old turn then stops touching the thread (see `isCurrent`). A message sent
 * while the running turn waits for the user's decisions on its cards goes to that turn instead: once
 * no card executes, it declines the cards still undecided, and the same turn goes on with it.
 */
export function startAgentTurn({
  magpie,
  ledger,
  store,
  threadId = "",
  userText,
  images = [],
  model = "",
  effort,
  scope = null,
  scopeLabel = "",
  canWrite = false,
  bin,
  sessions,
  viewport = "",
  autoCompact,
}: AgentTurnOptions): AiThread {
  const text = String(userText || "")
    .trim()
    .slice(0, 12000);
  let thread = threadId ? store.get(threadId) : null;
  if (!text && !images.length) return thread || store.create({ model, scope, scopeLabel });
  if (!thread) thread = store.create({ model, scope, scopeLabel });
  const message: HeldMessage = {
    text,
    viewport: viewport ? maskKeys(String(viewport)).trim().slice(0, 8000) : "",
    ...(images.length ? { images } : {}),
  };
  const wait = waitsForUser(thread) ? thread.wait : null;
  if (wait) {
    const item = userItem(text, images);
    thread.items.push(item);
    // Another page following the turn shows the message where it was sent, before any answer.
    store.emit(thread, "user", item);
    thread.updatedAt = Date.now();
    wait.messages.push(message);
    wait.wake();
    store.save();
    return thread;
  }
  if (thread.running) thread.ac?.abort();
  const th = thread;

  if (model) th.model = model;
  if (effort !== undefined) th.effort = effort;
  if (th.items.length === 0) th.title = text ? text.slice(0, 24) + (text.length > 24 ? "…" : "") : IMAGE_TITLE;
  th.items.push(userItem(text, images));

  if (th.messages.length === 0) {
    th.messages.push({ role: "system", content: buildSystemPrompt(canWrite, th.scopeLabel) });
  }
  ensurePairedMessages(th.messages);
  declineOpenCards(store, th);
  pushUserMessage(th, message);
  runTurn(th, { magpie, ledger, store, canWrite, bin, sessions, autoCompact });
  return th;
}

/**
 * Stops the thread's running turn. Everything it has not started is canceled: the cards still undecided, those
 * "Confirm all" queued, and the messages held while a card executed, which stay in the thread unanswered. A card
 * already executing finishes first; only messages sent after this stop are answered once it has.
 */
export function stopTurn(thread: AiThread): void {
  if (!thread.running) return;
  const wait = thread.wait;
  if (wait) {
    wait.dropped.push(...wait.messages.splice(0));
    wait.wake();
  }
  thread.ac?.abort();
}

export type ContinueOptions = TurnContext & { threadId: string };

/**
 * Lets the model answer the outcome notes of cards no turn waited for, without a new user message, once the user
 * has decided every card the model planned; an undo card, which the user asked for, does not hold it back. Returns
 * the thread when a turn started.
 */
export function continueAfterActions({ threadId, ...ctx }: ContinueOptions): AiThread | null {
  const th = ctx.store.get(threadId);
  if (!th) return null;
  if (th.running) {
    // Compact now answers it once the summary is in, as no other turn reads the note meanwhile.
    if (th.compacting) th.compacting.owed = true;
    return null;
  }
  const undecided = new Set(["pending", "queued", "running"]);
  for (const a of th.actions.values()) if (undecided.has(a.status) && !a.undoOf) return null;
  ensurePairedMessages(th.messages);
  runTurn(th, ctx);
  return th;
}

/**
 * Compacts the thread's history now, keeping its last turn, as the page's "Compact now" asks: in the background, as a
 * turn that calls no tool and ends once the summary is in. An error when the thread runs or has nothing to compact.
 */
export function compactNow({ threadId, ...ctx }: ContinueOptions): { thread: AiThread } | { error: string } {
  const th = ctx.store.get(threadId);
  if (!th) return { error: t("This conversation has expired. Please start a new one.") };
  if (th.running) return { error: t("Wait for the reply to finish, or stop it, before compacting the conversation.") };
  ensurePairedMessages(th.messages);
  if (!compactionPlan(th.messages, Number.POSITIVE_INFINITY, { keep: 1, open: openCalls(th) }))
    return { error: t("Nothing to compact yet: the conversation holds only its last exchange.") };
  runTurn(th, ctx, true);
  return { thread: th };
}

/**
 * Runs the model on the thread's history in the background until it answers without tools; with `compactOnly`, only
 * compacts the history, keeping its last turn.
 */
function runTurn(th: AiThread, ctx: TurnContext, compactOnly = false): void {
  const { magpie, ledger, store, canWrite = false, bin, sessions, autoCompact = true } = ctx;
  th.running = true;
  th.error = "";
  th.streamingText = "";
  th.statusText = compactOnly ? t("Compacting the conversation…") : t("Starting…");
  th.compacting = compactOnly ? { owed: false } : undefined;
  th.updatedAt = Date.now();
  // Within the largest budget until the model's own is known.
  th.messages = trimMessages(th.messages, MAX_MESSAGES, HISTORY_CAP);

  const ac = new AbortController();
  th.ac = ac;
  const tools = getToolSchemas(canWrite);
  store.save();

  void (async () => {
    const t0 = Date.now();
    const totalUsage = { prompt_tokens: 0, completion_tokens: 0 };
    let usedModel = th.model;
    let lastHadToolCalls = false;
    // Whether the last step called a tool whose result the model is still to read: anything but a chart.
    let lastReadsResults = false;
    let lastHadText = false;
    // Why the turn stopped calling tools before the model was done: its steps ran out, or its history filled.
    let cutOff: "steps" | "room" | null = null;
    // Whether the turn has called a tool, and whether it was already asked once to go on past a progress note.
    let usedTools = false;
    let nudged = false;
    let lastWaited = false;
    let expired = false;
    /** A confirmed card restarted magpie, which serves this turn's own requests: no model step follows it. */
    let restarted = false;
    /** Messages sent after a stop while a confirmed card still ran; the next turn answers them. */
    let carried: HeldMessage[] = [];
    const isCurrent = (): boolean => th.ac === ac;
    const stopped = (): boolean => !isCurrent() || ac.signal.aborted;
    const idle: Pick<ChatResult, "text" | "toolCalls"> = { text: "", toolCalls: [] };
    /** The thread's images as data URLs, read once per turn. */
    const imageUrls = new Map<string, string | null>();
    let readable: Promise<boolean> | null = null;
    try {
      if (!usedModel) {
        const list = typeof magpie.models === "function" ? await magpie.models().catch((): string[] => []) : [];
        usedModel = pickDefaultModel(list);
        if (isCurrent()) th.model = usedModel;
      }
      if (!usedModel)
        throw new Error(t("No models are available in magpie. Enable at least one provider or model in magpie first."));
      // An answer may name the model otherwise, as a dated id; the listing names the one asked for.
      const asked = usedModel;
      const listed = await modelEntry(magpie, asked);
      const schemas = toolTokens(tools);
      const budget = historyBudget(listed, schemas);
      const maxTokens = replyTokens(listed, schemas);
      // An effort the model does not list, as after a switch of model, leaves it at its default.
      const effort = listed?.levels.includes(th.effort) ? th.effort : "";
      const trimmed = (): ChatMessage[] => trimMessages(th.messages, MAX_MESSAGES, budget);
      /** Whether a reply of this turn that stopped at its length limit was already asked to go on. */
      let continued = false;

      /**
       * Replaces the earlier conversation with the model's summary of it: the last turn or two are kept, or the last
       * only when the user asked. One that fails leaves the history as it was, and the page says so either way.
       */
      const compact = async (byUser: boolean): Promise<void> => {
        const plan = compactionPlan(th.messages, budget, {
          keep: byUser ? 1 : 2,
          open: openCalls(th),
          least: byUser ? 0 : budget * COMPACT_WORTH,
        });
        if (!plan || stopped()) return;
        th.statusText = t("Compacting the conversation…");
        store.emit(th, "status", { text: th.statusText, model: usedModel });
        const { messages, notice } = await compactMessages({
          magpie,
          model: usedModel,
          messages: th.messages,
          plan,
          budget,
          maxTokens,
          signal: ac.signal,
          at: clock(),
        });
        if (stopped()) return;
        if (messages) th.messages = messages;
        th.items.push(notice);
        store.emit(th, "notice", notice);
        store.save();
      };
      const nearFull = (): boolean => autoCompact && historyTokens(th.messages) > COMPACT_AT * budget;

      if (compactOnly) {
        await compact(true);
        return;
      }
      if (nearFull()) await compact(false);
      /** Whether the turn compacted its history once on its way, which it does at most once. */
      let compactedOnWay = false;

      /** The history as the request sends it: with the images in it when the model reads them. */
      const requestMessages = async (): Promise<ChatMessage[]> => {
        if (!hasImages(th.messages)) return th.messages;
        readable ??= (typeof magpie.imageModels === "function" ? magpie.imageModels() : Promise.resolve([]))
          .then((list) => list.includes(asked))
          .catch(() => false);
        return store.images.inline(th.id, th.messages, await readable, imageUrls);
      };

      /** One request of the model on the history as it is, its usage counted; null once the turn stopped. */
      const ask = async (stepTools: ToolDefinition[] | null): Promise<ChatResult | null> => {
        const messages = await requestMessages();
        if (stopped()) return null;
        const res = await magpie.chatStream({
          model: usedModel,
          messages,
          tools: stepTools,
          maxTokens,
          effort,
          signal: ac.signal,
          onDelta: (delta) => {
            if (!isCurrent()) return;
            th.statusText = "";
            th.streamingText += delta;
            store.emit(th, "delta", { text: delta });
          },
        });
        if (stopped()) return null;
        if (res.model) usedModel = res.model;
        if (res.usage) {
          totalUsage.prompt_tokens += res.usage.prompt_tokens || 0;
          totalUsage.completion_tokens += res.usage.completion_tokens || 0;
        }
        return res;
      };

      /** Shows a finished reply on the page. */
      const showReply = (text: string): void => {
        if (!text || !isCurrent()) return;
        const usage: AiUsage | null = totalUsage.prompt_tokens ? { ...totalUsage } : null;
        th.items.push({ role: "assistant", text, model: usedModel, ms: Date.now() - t0, usage, at: clock() });
        th.streamingText = "";
        store.emit(th, "assistant_done", { text });
      };

      /** Says on the page that the reply shown stopped at its length limit. */
      const showCut = (): void => {
        if (!isCurrent()) return;
        const notice: AiNoticeItem = { role: "notice", kind: "cut", at: clock() };
        th.items.push(notice);
        store.emit(th, "notice", notice);
      };

      const runModelStep = async (
        stepTools: ToolDefinition[] | null,
        statusLabel: string,
      ): Promise<Pick<ChatResult, "text" | "toolCalls">> => {
        if (stopped()) return idle;
        th.statusText = statusLabel;
        th.streamingText = "";
        store.emit(th, "status", { text: th.statusText, model: usedModel });
        th.messages = trimmed();
        let res = await ask(stepTools);
        if (!res) return idle;
        let shown = res.text || "";
        // A reply that stopped at its length limit is asked once a turn to go on where it stopped; the page shows the
        // two parts as one reply, streamed on as they come.
        if (cutAtLength(res) && !res.toolCalls?.length && !continued) {
          continued = true;
          const goOn: ChatMessage = { role: "user", content: GO_ON };
          th.messages.push({ role: "assistant", content: shown }, goOn);
          let more: ChatResult | null = null;
          try {
            more = await ask(stepTools);
          } catch {
            // A continuation that fails, or that a stop cuts off, leaves the reply at its first part.
          }
          if (!more) {
            // The history ends on the first part, the notice asking to go on taken out again.
            const at = th.messages.lastIndexOf(goOn);
            if (at >= 0) th.messages.splice(at, 1);
            showReply(shown);
            if (stopped()) return idle;
            showCut();
            return { ...res, text: shown };
          }
          res = more;
          shown += more.text || "";
        }
        th.messages.push(
          res.toolCalls?.length
            ? { role: "assistant", content: res.text || "", tool_calls: res.toolCalls }
            : { role: "assistant", content: res.text || "" },
        );
        showReply(shown);
        if (cutAtLength(res) && !res.toolCalls?.length) showCut();
        // The turn judges the whole reply, as the page shows it, not the part that went on.
        return { ...res, text: shown };
      };

      /**
       * Waits until the user has decided every card of `wait`, calling `answer` as decisions come in. A stop cancels
       * the cards still undecided at once; a message does so once no card executes or waits its turn under "Confirm
       * all". True when CONFIRM_WAIT_MS passed without a decision and no card executes, which leaves the undecided
       * cards open.
       */
      const awaitDecisions = async (wait: CardWait, answer: () => void): Promise<boolean> => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let timedOut = false;
        let decided = -1;
        const onAbort = (): void => wait.wake();
        ac.signal.addEventListener("abort", onAbort);
        try {
          for (;;) {
            const executing = wait.ids.some((id) => {
              const status = th.actions.get(id)?.status;
              return status === "running" || status === "queued";
            });
            if (stopped()) cancelWaitingCards(store, th, wait, { status: "stopped" });
            else if (!executing && wait.messages.length) {
              const message = wait.messages.map((m) => m.text || "(images only)").join("\n\n");
              cancelWaitingCards(store, th, wait, { status: "declined", message });
            }
            answer();
            if (wait.ids.every((id) => wait.outcomes.has(id))) return false;
            if (wait.outcomes.size !== decided) {
              decided = wait.outcomes.size;
              store.save();
              timedOut = false;
              clearTimeout(timer);
              timer = setTimeout(() => {
                timedOut = true;
                wait.wake();
              }, CONFIRM_WAIT_MS);
              timer.unref?.();
            }
            if (timedOut && !executing) return true;
            if (!executing && !stopped()) {
              th.statusText = t("Waiting for your confirmation…");
              store.emit(th, "status", { text: th.statusText, waiting: true });
            }
            await new Promise<void>((resolve) => {
              wait.wake = resolve;
            });
          }
        } finally {
          clearTimeout(timer);
          ac.signal.removeEventListener("abort", onAbort);
        }
      };

      for (let step = 0; step < MAX_STEPS; step++) {
        if (stopped()) break;
        if (step > 0 && !compactedOnWay && nearFull()) {
          compactedOnWay = true;
          await compact(false);
          if (stopped()) break;
        }
        if (step > 0 && historyTokens(trimmed()) > budget) {
          cutOff = "room";
          break;
        }
        const label =
          step === 0
            ? t("Waiting for {model} to respond…", { model: usedModel })
            : t("Analyzing tool results (step {step})…", { step: step + 1 });
        const res = await runModelStep(tools, label);
        if (stopped()) break;
        lastHadToolCalls = Boolean(res.toolCalls?.length);
        lastReadsResults = (res.toolCalls || []).some((tc) => !UI_TOOLS.has(tc.function.name));
        lastHadText = Boolean(res.text);
        if (lastHadToolCalls && step === MAX_STEPS - 1) cutOff = "steps";
        lastWaited = false;
        if (!lastHadToolCalls) {
          // A model sometimes closes on what it is about to do and stops; once a turn, it is asked to go on.
          if (usedTools && !nudged && step < MAX_STEPS - 1 && readsAsProgressNote(res.text || "")) {
            nudged = true;
            th.messages.push({
              role: "user",
              content:
                "[System notice] Your reply ended the turn but says what you are about to do. Do it now: call the tools you need, or give the whole answer.",
            });
            continue;
          }
          break;
        }
        usedTools = true;

        // Each write call's result says its card is open until the user decides, so the history stays paired
        // whenever it is saved; each decision replaces it as it comes in.
        const cards = new Map<string, { action: AiAction; reply: ChatMessage }>();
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
              result = await executeReadTool(fnName, fnArgs, { magpie, ledger, bin, sessions });
            } catch (e) {
              result = { error: safeErrorMessage(e) };
            }
            if (!isCurrent()) break;
            const item: AiToolItem = {
              role: "tool",
              name: fnName,
              label: tLabel,
              plain: describeToolCall(fnName, fnArgs, tLabel),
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
              content: jsonWithin(result),
            });
          } else if (UI_TOOLS.has(fnName)) {
            let toolResp: ChartRendered | DashboardRendered | { error: string };
            try {
              const { item, shown, reply } = await drawChart(fnName, fnArgs, { magpie, ledger, bin });
              if (!isCurrent()) break;
              th.items.push(item);
              store.emit(th, "visual", shown);
              toolResp = reply;
            } catch (e) {
              toolResp = { error: safeErrorMessage(e) };
            }
            th.messages.push({ role: "tool", tool_call_id: tc.id, content: JSON.stringify(toolResp) });
          } else if (WRITE_TOOLS.has(fnName)) {
            try {
              if (!canWrite) throw new Error("This connection cannot modify the magpie configuration directly");
              const planned = await planWriteAction(fnName, fnArgs, {
                magpie,
                cli: !magpie.remote && Boolean(bin),
                bin,
                ledger,
                model: usedModel,
              });
              if (!isCurrent()) break;
              const action: AiAction = { ...planned, toolCallId: tc.id };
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
                change: action.change,
              };
              th.items.push(cardItem);
              store.emit(th, "action", cardItem);
              const reply: ChatMessage = {
                role: "tool",
                tool_call_id: tc.id,
                content: JSON.stringify(openResult(action)),
              };
              th.messages.push(reply);
              cards.set(action.actionId, { action, reply });
              th.wait ??= { ids: [], outcomes: new Map(), messages: [], dropped: [], wake: () => {} };
              th.wait.ids.push(action.actionId);
            } catch (e) {
              th.messages.push({
                role: "tool",
                tool_call_id: tc.id,
                content: JSON.stringify({ error: safeErrorMessage(e) }),
              });
            }
          } else {
            th.messages.push({
              role: "tool",
              tool_call_id: tc.id,
              content: JSON.stringify({ error: `Unknown tool: ${fnName}` }),
            });
          }
        }
        if (!isCurrent()) break;

        const wait = th.wait;
        if (!wait) continue;
        expired = await awaitDecisions(wait, () => {
          for (const [id, { action, reply }] of cards) {
            const outcome = wait.outcomes.get(id);
            if (outcome) reply.content = JSON.stringify(decidedResult(action, outcome));
          }
        });
        th.wait = null;
        store.save();
        if (!isCurrent()) break;
        if (ac.signal.aborted) {
          if (wait.dropped.length) {
            for (const m of wait.dropped) th.messages.push({ role: "user", content: userContent(m.text, m.images) });
            const what = wait.dropped.length > 1 ? "messages above were" : "message above was";
            th.messages.push({
              role: "user",
              content: `[System notice] The user stopped the turn before the ${what} answered; answer only if the user asks again.`,
            });
          }
          carried = wait.messages;
          break;
        }
        for (const m of wait.messages) pushUserMessage(th, m);
        restarted = [...cards.values()].some(({ action }) => restartedBy(action, wait.outcomes.get(action.actionId)));
        if (expired || restarted) break;
        lastWaited = true;
      }

      // The last step called tools whose results the model has not read (text beside the calls is no conclusion), or
      // that drew without a word, or it waited for the user's decisions on its cards: ask once more without tools, so
      // the results, the outcome and any message sent meanwhile are answered. A turn cut off says so first.
      if (
        !stopped() &&
        !expired &&
        !restarted &&
        lastHadToolCalls &&
        (cutOff || lastReadsResults || !lastHadText || lastWaited)
      ) {
        if (cutOff)
          th.messages.push({
            role: "user",
            content: `[System notice] This turn ${cutOff === "steps" ? `has used its ${MAX_STEPS} steps` : "has filled the room the model's window leaves for tool results"}: no tool can be called now. Answer from the results above, say plainly what is still unchecked, and say the user can ask you to continue.`,
          });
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
        const owed = Boolean(th.compacting?.owed);
        th.compacting = undefined;
        ensurePairedMessages(th.messages);
        for (const note of th.pendingSystemNotes) th.messages.push({ role: "user", content: note });
        th.pendingSystemNotes = [];
        th.wait = null;
        th.running = false;
        th.statusText = "";
        th.streamingText = "";
        th.updatedAt = Date.now();
        th.ac = null;
        if (carried.length) {
          // The stopped turn has settled; the messages sent since are a new request, answered without a break in
          // the thread's stream.
          declineOpenCards(store, th);
          for (const m of carried) pushUserMessage(th, m);
          runTurn(th, ctx);
        } else if (!(owed && continueAfterActions({ ...ctx, threadId: th.id }))) {
          // Outcomes noted during Compact now are answered by a turn that goes on in the thread's stream instead.
          store.save(true);
          store.emit(th, "done", { thread: store.serialize(th), threads: store.list() });
        }
      }
    }
  })();
}
