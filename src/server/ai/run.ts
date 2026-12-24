// A running turn's state, which each part of its loop (turn.ts) reads and changes, and the parts that call the model:
// one request with its usage counted, a step whose reply stopped at its length limit going on once, and the history's
// compaction into the model's summary as it nears its budget.
import { localeTag, t } from "../../shared/i18n.ts";
import type { AiImageRef, AiNoticeItem, AiUsage, AiUserItem } from "../../shared/types.ts";
import type { ChatMessage, ChatResult, ToolDefinition } from "../magpie.ts";
import { getToolSchemas } from "../tools/index.ts";
import { debugFallback } from "../util.ts";
import { COMPACT_AT, COMPACT_WORTH, compactionPlan, compactMessages, openCalls } from "./compact.ts";
import { type ModelRoom, sizing, tokenRatio, toolTokens } from "./context.ts";
import { hasImages, userContent } from "./images.ts";
import type { AiThread, HeldMessage } from "./store.ts";
import { historyTokens, MAX_MESSAGES, trimMessages } from "./store.ts";
import type { TurnContext } from "./turn.ts";

export const clock = (): string => new Date().toLocaleTimeString(localeTag(), { hour12: false });

/** Whether a reply stopped at its length limit rather than where the model ended it. */
export const cutAtLength = (res: Pick<ChatResult, "finishReason">): boolean =>
  res.finishReason === "length" || res.finishReason === "max_tokens";

const GO_ON =
  "[System notice] Your reply stopped at the length limit of one reply. Continue it from exactly where it stopped: do not repeat what you wrote or say that you are continuing.";

/** What a model step gives the loop: the reply as the page shows it, and its tool calls. */
export type StepReply = Pick<ChatResult, "text" | "toolCalls">;

const IDLE: StepReply = { text: "", toolCalls: [] };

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
  /** The reply limit a request asks for (sizing). */
  maxTokens: number;
  /** The reasoning effort a request asks for; empty for the model's default. */
  effort: string;
  /** The usage of the turn's requests so far, summed. */
  usage: { prompt_tokens: number; completion_tokens: number };
  /** Whether a reply of this turn that stopped at its length limit was already asked to go on. */
  continued: boolean;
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
    maxTokens,
    effort: "",
    usage: { prompt_tokens: 0, completion_tokens: 0 },
    continued: false,
    imageUrls: new Map(),
    readable: null,
  };
}

/** Whether the turn still owns its thread. */
export const isCurrent = (run: TurnRun): boolean => run.th.ac === run.ac;
/** Whether the turn was stopped, or a newer one owns its thread. */
export const stopped = (run: TurnRun): boolean => !isCurrent(run) || run.ac.signal.aborted;

/** Adds a user message and its images to the model's history, after the snapshot of the screen it was sent from. */
export function pushUserMessage(th: AiThread, { text, images, viewport }: HeldMessage): void {
  if (viewport) th.messages.push({ role: "system", content: `[User's current screen snapshot]\n${viewport}` });
  th.messages.push({ role: "user", content: userContent(text, images) });
}

/** A user item of the thread, with its images when it has any. */
export const userItem = (text: string, images: AiImageRef[]): AiUserItem => ({
  role: "user",
  text,
  at: clock(),
  ...(images.length ? { images } : {}),
});

/**
 * Sizes the turn's requests to its model's listing and the thread's ratio of counted to rough tokens for that model, 1
 * until the gateway counted a request; `measured` is the ratio of a request just counted, which the thread keeps.
 */
export function sizeRequests(run: TurnRun, measured?: number): void {
  const { th, model } = run;
  const ratio = measured ?? th.fit[model]?.ratio;
  const sized = sizing(run.room, run.schemas, ratio ?? 1);
  run.budget = sized.budget;
  run.maxTokens = sized.maxTokens;
  if (ratio !== undefined) th.fit[model] = { ratio, budget: sized.counted };
}

/** The history cut to the turn's budget. */
export const trimmed = (run: TurnRun): ChatMessage[] => trimMessages(run.th.messages, MAX_MESSAGES, run.budget);

/** The history as the request sends it: with the images in it when the model reads them. */
async function requestMessages(run: TurnRun): Promise<ChatMessage[]> {
  const { th, ctx } = run;
  if (!hasImages(th.messages)) return th.messages;
  run.readable ??= (typeof ctx.magpie.imageModels === "function" ? ctx.magpie.imageModels() : Promise.resolve([]))
    .then((list) => list.includes(run.model))
    .catch(debugFallback("read magpie's image models", false));
  return ctx.store.images.inline(th.id, th.messages, await run.readable, run.imageUrls);
}

/** One request of the model on the history as it is, its usage counted; null once the turn stopped. */
export async function askModel(run: TurnRun, stepTools: ToolDefinition[] | null): Promise<ChatResult | null> {
  const { th, ctx } = run;
  const messages = await requestMessages(run);
  if (stopped(run)) return null;
  const rough = historyTokens(messages) + toolTokens(stepTools);
  const res = await ctx.magpie.chatStream({
    model: run.model,
    messages,
    tools: stepTools,
    maxTokens: run.maxTokens,
    effort: run.effort,
    signal: run.ac.signal,
    onDelta: (delta) => {
      if (!isCurrent(run)) return;
      th.statusText = "";
      th.streamingText += delta;
      ctx.store.emit(th, "delta", { text: delta });
    },
  });
  if (stopped(run)) return null;
  if (res.model) run.answered = res.model;
  if (res.usage) {
    run.usage.prompt_tokens += res.usage.prompt_tokens || 0;
    run.usage.completion_tokens += res.usage.completion_tokens || 0;
    const ratio = tokenRatio(res.usage.prompt_tokens, rough);
    if (ratio !== null) sizeRequests(run, ratio);
  }
  return res;
}

/** Shows a finished reply on the page. */
function showReply(run: TurnRun, text: string): void {
  const { th, ctx } = run;
  if (!text || !isCurrent(run)) return;
  const usage: AiUsage | null = run.usage.prompt_tokens ? { ...run.usage } : null;
  const model = run.answered || run.model;
  th.items.push({ role: "assistant", text, model, ms: Date.now() - run.t0, usage, at: clock() });
  th.streamingText = "";
  ctx.store.emit(th, "assistant_done", { text });
}

/** Says on the page that the reply shown stopped at its length limit. */
function showCut(run: TurnRun): void {
  if (!isCurrent(run)) return;
  const notice: AiNoticeItem = { role: "notice", kind: "cut", at: clock() };
  run.th.items.push(notice);
  run.ctx.store.emit(run.th, "notice", notice);
}

/**
 * One model step on the history cut to the budget: its reply added to the history and shown. A reply that stopped at
 * its length limit is asked once a turn to go on where it stopped, and the page shows the two parts as one reply.
 */
export async function modelStep(
  run: TurnRun,
  stepTools: ToolDefinition[] | null,
  statusLabel: string,
): Promise<StepReply> {
  const { th, ctx } = run;
  if (stopped(run)) return IDLE;
  th.statusText = statusLabel;
  th.streamingText = "";
  ctx.store.emit(th, "status", { text: th.statusText, model: run.model });
  th.messages = trimmed(run);
  let res = await askModel(run, stepTools);
  if (!res) return IDLE;
  let shown = res.text || "";
  if (cutAtLength(res) && !res.toolCalls?.length && !run.continued) {
    run.continued = true;
    const goOn: ChatMessage = { role: "user", content: GO_ON };
    th.messages.push({ role: "assistant", content: shown }, goOn);
    let more: ChatResult | null = null;
    try {
      more = await askModel(run, stepTools);
    } catch {
      // A continuation that fails, or that a stop cuts off, leaves the reply at its first part.
    }
    if (!more) {
      // The history ends on the first part, the notice asking to go on taken out again.
      const at = th.messages.lastIndexOf(goOn);
      if (at >= 0) th.messages.splice(at, 1);
      showReply(run, shown);
      if (stopped(run)) return IDLE;
      showCut(run);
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
  showReply(run, shown);
  if (cutAtLength(res) && !res.toolCalls?.length) showCut(run);
  // The turn judges the whole reply, as the page shows it, not the part that went on.
  return { ...res, text: shown };
}

/** Whether the history is near enough its budget to be compacted on its own. */
export const nearFull = (run: TurnRun): boolean =>
  run.autoCompact && historyTokens(run.th.messages) > COMPACT_AT * run.budget;

/**
 * Replaces the earlier conversation with the model's summary of it: the last turn or two are kept, or the last only
 * when the user asked. One that fails leaves the history as it was, and the page says so either way.
 */
export async function compactHistory(run: TurnRun, byUser: boolean): Promise<void> {
  const { th, ctx, budget } = run;
  const plan = compactionPlan(th.messages, budget, {
    keep: byUser ? 1 : 2,
    open: openCalls(th),
    least: byUser ? 0 : budget * COMPACT_WORTH,
  });
  if (!plan || stopped(run)) return;
  th.statusText = t("Compacting the conversation…");
  ctx.store.emit(th, "status", { text: th.statusText, model: run.model });
  const { messages, notice } = await compactMessages({
    magpie: ctx.magpie,
    model: run.model,
    messages: th.messages,
    plan,
    budget,
    maxTokens: run.maxTokens,
    signal: run.ac.signal,
    at: clock(),
  });
  if (stopped(run)) return;
  if (messages) th.messages = messages;
  th.items.push(notice);
  ctx.store.emit(th, "notice", notice);
  ctx.store.save();
}
