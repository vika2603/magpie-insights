// A running turn's state, which each part of its loop (turn.ts) reads and changes, and the parts that call the model:
// one request with its usage counted, a step whose reply stopped at its length limit going on once, and the history's
// compaction into the model's summary as it nears its budget.
import { THINKING_CHARS } from "../../shared/constants.ts";
import { msg, t } from "../../shared/i18n.ts";
import { chatSession } from "../../shared/session.ts";
import type { AiAssistantItem, AiNoticeItem, AiUsage } from "../../shared/types.ts";
import type { ChatMessage, ChatResult, ToolDefinition } from "../magpie.ts";
import { isOverflow, NoAnswerError, TextError } from "../magpie.ts";
import { getToolSchemas } from "../tools/index.ts";
import { debugFallback } from "../util.ts";
import { COMPACT_AT, COMPACT_WORTH, compactionPlan, compactMessages, openCalls } from "./compact.ts";
import { cutAtLength, type ModelRoom, sizing, tokenRatio, toolTokens } from "./context.ts";
import { historyTokens, keptCall, MAX_MESSAGES, trimMessages } from "./history.ts";
import { hasImages } from "./images.ts";
import { clock } from "./messages.ts";
import { ANSWER_WITHIN, GO_ON_LENGTH } from "./notices.ts";
import type { AiThread } from "./store.ts";
import type { TurnContext } from "./turn.ts";

/** How long a request that magpie did not answer waits before it is sent again, as while magpie restarts. */
const RESEND_MS = 2000;
/** The share of a history that did not fit the model's window that is kept. */
const KEEP_AFTER_OVERFLOW = 0.6;
/** The share of its budget a history over it is cut to. */
const CUT_TO = 0.6;

/** What a model step gives the loop. */
export interface StepReply {
  /** The reply as the page shows it. */
  text: string;
  /** As the model wrote them; the history has those whose arguments do not parse without any (keptCall). */
  toolCalls: ChatResult["toolCalls"];
  /** It stopped at its length limit, so its last tool call may lack arguments. */
  cut: boolean;
}

const IDLE: StepReply = { text: "", toolCalls: [], cut: false };

/** A running turn: what it was started with, the model and room it runs in, and what it has counted so far. */
export interface TurnRun {
  th: AiThread;
  ctx: TurnContext;
  canWrite: boolean;
  autoCompact: boolean;
  /** Whether the turn offers and runs web_search and fetch_url (the webTools setting). */
  webTools: boolean;
  /** The turn's own controller: once the thread holds another, a newer turn owns it. */
  ac: AbortController;
  /** When the turn started, for the time its replies took. */
  t0: number;
  /** The tool schemas a step offers. */
  tools: ToolDefinition[];
  /** The model every request of the turn asks for, as its listing names it. */
  model: string;
  /**
   * The model the latest answer named, which the page shows under the reply. It is never asked for: a routing group
   * answers with the name of the member that served it, which the gateway may not offer.
   */
  answered: string;
  /** The window and reply limit of the model, as its listing names them; undefined when it is not listed. */
  room: ModelRoom | undefined;
  /** Rough tokens of the tool schemas a step offers. */
  schemas: number;
  /** Rough tokens of history a request carries at most (sizing). */
  budget: number;
  /** The most `budget` may be since a request did not fit the model's window; 0 while every one did. */
  cap: number;
  /** The reply limit a request asks for (sizing). */
  maxTokens: number;
  /** The reasoning effort a request asks for; empty for the model's default. */
  effort: string;
  /** The usage of the turn's requests so far, summed. */
  usage: { prompt_tokens: number; completion_tokens: number; cached_tokens: number };
  /** Requests sent to the model so far. */
  requests: number;
  /** Whether a reply of this turn that stopped at its length limit was already asked to go on. */
  continued: boolean;
  /** Whether a request of this turn that magpie did not answer was already sent again. */
  resent: boolean;
  /** The thread's images as data URLs, read once per turn. */
  imageUrls: Map<string, string | null>;
  /** Whether the model reads images, asked once per turn when the history holds any. */
  readable: Promise<boolean> | null;
}

/** A turn's state as it starts, sized for a model whose window is unknown until the turn reads its listing. */
export function newRun(th: AiThread, ctx: TurnContext, ac: AbortController): TurnRun {
  const { canWrite = false, autoCompact = true, webTools = false } = ctx;
  const tools = getToolSchemas(canWrite, webTools);
  const { budget, maxTokens } = sizing(undefined, 0);
  return {
    th,
    ctx,
    canWrite,
    autoCompact,
    webTools,
    ac,
    t0: Date.now(),
    tools,
    model: th.model,
    answered: "",
    room: undefined,
    schemas: toolTokens(tools),
    budget,
    cap: 0,
    maxTokens,
    effort: "",
    usage: { prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0 },
    requests: 0,
    continued: false,
    resent: false,
    imageUrls: new Map(),
    readable: null,
  };
}

/**
 * Whether the turn still owns its thread. A stop ends it at once, while a request or a tool it waits for may go on in
 * the background: what that brings back must change nothing.
 */
export const isCurrent = (run: TurnRun): boolean => run.th.ac === run.ac;
/** Whether the turn was stopped or has ended. */
export const stopped = (run: TurnRun): boolean => !isCurrent(run) || run.ac.signal.aborted;

/** Says on the page what the turn is doing. */
function showStatus(run: TurnRun, text: string): void {
  run.th.statusText = text;
  run.th.thinkingText = "";
  run.ctx.store.emit(run.th, "status", { text, model: run.model });
}

/** Adds a line about the conversation to the thread. */
export function showNotice(run: TurnRun, notice: Pick<AiNoticeItem, "kind"> & Partial<AiNoticeItem>): void {
  const item: AiNoticeItem = { role: "notice", at: clock(), ...notice };
  run.th.items.push(item);
  run.ctx.store.emit(run.th, "notice", item);
}

/**
 * Sizes the turn's requests to its model's listing and the thread's ratio of counted to rough tokens for that model, 1
 * until the gateway counted a request; `measured` is the ratio of a request just counted, which the thread keeps.
 */
export function sizeRequests(run: TurnRun, measured?: number): void {
  const { th, model } = run;
  const ratio = measured ?? th.fit[model]?.ratio;
  const sized = sizing(run.room, run.schemas, ratio ?? 1);
  run.budget = run.cap ? Math.min(sized.budget, run.cap) : sized.budget;
  run.maxTokens = sized.maxTokens;
  if (ratio !== undefined) th.fit[model] = { ratio, budget: sized.counted };
}

/** The history within the turn's budget, with room for some more steps when it had to be cut. */
export const trimmed = (run: TurnRun): ChatMessage[] =>
  trimMessages(run.th.messages, MAX_MESSAGES, run.budget, run.budget * CUT_TO);

/** The messages as the request sends them: with the images in them when the model reads them. */
async function withImages(run: TurnRun, messages: ChatMessage[]): Promise<ChatMessage[]> {
  const { th, ctx } = run;
  if (!hasImages(messages)) return messages;
  run.readable ??= (typeof ctx.magpie.imageModels === "function" ? ctx.magpie.imageModels() : Promise.resolve([]))
    .then((list) => list.includes(run.model))
    .catch(debugFallback("read magpie's image models", false));
  return ctx.store.images.inline(th.id, messages, await run.readable, run.imageUrls);
}

/**
 * One request of the model on the history as it is, with `more` after it, its usage counted; null once the turn
 * stopped. Only a request magpie never answered is sent again, once a turn: whatever it did answer, it has already
 * retried itself.
 */
export async function askModel(
  run: TurnRun,
  stepTools: ToolDefinition[] | null,
  more: ChatMessage[] = [],
): Promise<ChatResult | null> {
  const { th, ctx } = run;
  const messages = await withImages(run, [...th.messages, ...more]);
  if (stopped(run)) return null;
  const rough = historyTokens(messages) + toolTokens(stepTools);
  // The answer's parts may arrive in another request's language context.
  const thinking = t("Thinking…");
  const ask = (): Promise<ChatResult> => {
    run.requests++;
    return ctx.magpie.chatStream({
      model: run.model,
      messages,
      tools: stepTools,
      maxTokens: run.maxTokens,
      effort: run.effort,
      session: chatSession(th.id),
      signal: run.ac.signal,
      onDelta: (delta) => {
        if (!isCurrent(run)) return;
        th.statusText = "";
        th.thinkingText = "";
        th.streamingText += delta;
        ctx.store.emit(th, "delta", { text: delta });
      },
      onThinking: (part) => {
        if (!isCurrent(run)) return;
        if (!th.thinkingText) showStatus(run, thinking);
        th.thinkingText = (th.thinkingText + part).slice(-THINKING_CHARS);
        ctx.store.emit(th, "thinking", { text: part });
      },
    });
  };
  let res: ChatResult;
  try {
    res = await ask();
  } catch (e) {
    if (!(e instanceof NoAnswerError) || run.resent || stopped(run)) throw e;
    run.resent = true;
    showStatus(run, t("magpie did not answer; trying again…"));
    await new Promise((r) => setTimeout(r, RESEND_MS));
    if (stopped(run)) return null;
    res = await ask();
  }
  if (stopped(run)) return null;
  th.thinkingText = "";
  if (res.model) run.answered = res.model;
  if (res.usage) {
    run.usage.prompt_tokens += res.usage.prompt_tokens || 0;
    run.usage.completion_tokens += res.usage.completion_tokens || 0;
    run.usage.cached_tokens += res.usage.prompt_tokens_details?.cached_tokens || 0;
    const ratio = tokenRatio(res.usage.prompt_tokens, rough);
    if (ratio !== null) sizeRequests(run, ratio);
  }
  return res;
}

/**
 * Asks the model for a step. A history that does not fit its window, as when magpie does not list the window, is
 * compacted and cut, and the step asked for again, once a turn.
 */
async function askInWindow(run: TurnRun, stepTools: ToolDefinition[] | null): Promise<ChatResult | null> {
  const { th } = run;
  try {
    return await askModel(run, stepTools);
  } catch (e) {
    if (!isOverflow(e) || run.cap || th.streamingText || stopped(run)) throw e;
  }
  run.cap = Math.floor(KEEP_AFTER_OVERFLOW * Math.min(run.budget, historyTokens(th.messages)));
  run.budget = run.cap;
  if (run.autoCompact) await compactHistory(run, 1);
  if (stopped(run)) return null;
  th.messages = trimmed(run);
  return askModel(run, stepTools);
}

/** Shows a reply on the page, as far as it came. */
export function showReply(run: TurnRun, text: string): void {
  const { th, ctx } = run;
  const usage: AiUsage | null = run.usage.prompt_tokens ? { ...run.usage } : null;
  const model = run.answered || run.model;
  const item: AiAssistantItem = { role: "assistant", text, model, ms: Date.now() - run.t0, usage, at: clock() };
  th.items.push(item);
  th.streamingText = "";
  ctx.store.emit(th, "assistant_done", item);
}

/**
 * One model step on the history cut to the budget: its reply added to the history and shown, but for an empty one, which
 * some providers refuse in a history. A reply that stopped at its length limit is asked once a turn to go on where it
 * stopped, and the two parts are one reply; one whose reasoning took all of that length is asked for again. Throws when
 * the provider's content filter ended the reply.
 */
export async function modelStep(
  run: TurnRun,
  stepTools: ToolDefinition[] | null,
  statusLabel: string,
): Promise<StepReply> {
  const { th } = run;
  if (stopped(run)) return IDLE;
  showStatus(run, statusLabel);
  th.streamingText = "";
  th.messages = trimmed(run);
  let res = await askInWindow(run, stepTools);
  if (!res) return IDLE;
  let text = res.text || "";
  if (cutAtLength(res) && !res.toolCalls?.length && !run.continued) {
    run.continued = true;
    const goOn: ChatMessage[] = text.trim()
      ? [
          { role: "assistant", content: text },
          { role: "user", content: GO_ON_LENGTH },
        ]
      : [{ role: "user", content: ANSWER_WITHIN }];
    // One that fails leaves the reply at what the page has shown of it.
    const more = await askModel(run, stepTools, goOn).catch(() => null);
    if (stopped(run)) return IDLE;
    if (more?.text || more?.toolCalls?.length) res = more;
    text = more ? text + (more.text || "") : th.streamingText || text;
  }
  if (res.finishReason === "content_filter")
    throw new TextError(msg("The model's provider ended this reply with its content filter"));
  const toolCalls = res.toolCalls || [];
  const reply: StepReply = { text, toolCalls, cut: cutAtLength(res) };
  th.streamingText = "";
  if (!text.trim() && !toolCalls.length) return reply;
  th.messages.push({
    role: "assistant",
    content: text,
    ...(toolCalls.length ? { tool_calls: toolCalls.map(keptCall) } : {}),
  });
  if (text.trim()) showReply(run, text);
  if (reply.cut && !toolCalls.length) showNotice(run, { kind: "cut" });
  return reply;
}

/** Whether the history is near enough its budget to be compacted on its own. */
export const nearFull = (run: TurnRun): boolean =>
  run.autoCompact && historyTokens(run.th.messages) > COMPACT_AT * run.budget;

/**
 * Replaces the earlier conversation with the model's summary of it and keeps the last `keep` turns: two when the history
 * nears its budget, if that is worth a request, and one when the user asked or a request did not fit the window. One
 * that fails leaves the history as it was, and the page says so either way.
 */
export async function compactHistory(run: TurnRun, keep: 1 | 2): Promise<void> {
  const { th, ctx, budget } = run;
  const plan = compactionPlan(th.messages, budget, {
    keep,
    open: openCalls(th),
    least: keep === 1 ? 0 : budget * COMPACT_WORTH,
  });
  if (!plan || stopped(run)) return;
  showStatus(run, t("Compacting the conversation…"));
  const { messages, notice } = await compactMessages({
    magpie: ctx.magpie,
    model: run.model,
    session: chatSession(th.id),
    messages: th.messages,
    plan,
    budget,
    maxTokens: run.maxTokens,
    signal: run.ac.signal,
    at: clock(),
  });
  if (stopped(run)) return;
  if (messages) th.messages = messages;
  showNotice(run, notice);
  ctx.store.save();
}
