// What the assistant knows of the model it runs on, from magpie's /v1/models: its window, its reply limit and the
// reasoning efforts it takes; and the room a request leaves for the conversation within that window.
import type { AiModelFacts } from "../../shared/types.ts";
import type { ChatResult, Magpie, ModelEntry, ToolDefinition } from "../magpie.ts";
import { getToolSchemas } from "../tools/index.ts";
import { debugFallback } from "../util.ts";
import { HISTORY_CAP, HISTORY_TOKENS, roughTokens } from "./history.ts";

/**
 * The share of a window a request fills at most. Counts are rough (roughTokens), and run below a tokenizer's on JSON
 * full of short keys and figures, which tool results are.
 */
const WINDOW_SHARE = 0.85;
/** The reply limit asked for at most: a longer reply is continued (turn.ts), and a step's room is not spent on it. */
export const REPLY_CAP = 32_768;
/** The reply limit asked for when the listing names none: one most models take. */
export const DEFAULT_REPLY = 8_192;
/** The least room left for the conversation, however small the window. */
const MIN_HISTORY = 8_000;

/** What a request is sized from: the model's window and reply limit, 0 where the listing names none. */
export type ModelRoom = Pick<ModelEntry, "window" | "maxOutput">;

/** The offered models' entries; none when magpie cannot be read or a stub lists none. */
export async function modelEntries(magpie: Pick<Magpie, "modelEntries">): Promise<ModelEntry[]> {
  return typeof magpie.modelEntries === "function"
    ? magpie.modelEntries().catch(debugFallback<ModelEntry[]>("read magpie's model entries", []))
    : [];
}

/** The offered model `id`, as its listing describes it; undefined when it is not listed. */
export async function modelEntry(magpie: Pick<Magpie, "modelEntries">, id: string): Promise<ModelEntry | undefined> {
  return (await modelEntries(magpie)).find((m) => m.id === id);
}

/** Whether a reply stopped at its length limit rather than where the model ended it. */
export const cutAtLength = (res: Pick<ChatResult, "finishReason">): boolean =>
  res.finishReason === "length" || res.finishReason === "max_tokens";

/** The least reply limit asked for, however small the window. */
const MIN_REPLY = 1_024;

/**
 * The reply limit a request asks for: the model's own up to REPLY_CAP, else DEFAULT_REPLY; never more than a quarter
 * of its window, nor than what its share of the window leaves once the tool schemas (`tools` tokens) and MIN_HISTORY
 * have room; and MIN_REPLY at least.
 */
export function replyTokens(model: Partial<ModelRoom> | undefined, tools = 0): number {
  let n = Math.min(model?.maxOutput || DEFAULT_REPLY, REPLY_CAP);
  if (model?.window) {
    const left = Math.floor(model.window * WINDOW_SHARE) - tools - MIN_HISTORY;
    n = Math.min(n, Math.floor(model.window / 4), left);
  }
  return Math.max(MIN_REPLY, n);
}

/** Rough tokens of the tool schemas a request carries. */
export const toolTokens = (tools: readonly ToolDefinition[] | null | undefined): number =>
  tools?.length ? roughTokens(JSON.stringify(tools)) : 0;

/**
 * Rough tokens of conversation, the system prompt included, a request carries at most: WINDOW_SHARE of the model's
 * window less the tool schemas (`tools` tokens) and the reply, within MIN_HISTORY and HISTORY_CAP. HISTORY_TOKENS when
 * the window is unknown.
 */
export function historyBudget(model: Partial<ModelRoom> | undefined, tools: number): number {
  if (!model?.window) return HISTORY_TOKENS;
  const room = Math.floor(model.window * WINDOW_SHARE) - tools - replyTokens(model, tools);
  return Math.min(HISTORY_CAP, Math.max(MIN_HISTORY, room));
}

/**
 * The least and the most a request's ratio of counted to rough tokens is taken as, so one whose count is far off, as
 * with large images, moves a thread's sizes no further.
 */
export const RATIO_MIN = 0.8;
export const RATIO_MAX = 2;

/**
 * The prompt tokens the gateway counted for a request against the rough tokens of what it sent, its history and tool
 * schemas, within RATIO_MIN and RATIO_MAX; null when either is unknown.
 */
export function tokenRatio(counted: number | undefined, rough: number): number | null {
  if (!counted || counted <= 0 || !(rough > 0)) return null;
  return Math.min(RATIO_MAX, Math.max(RATIO_MIN, counted / rough));
}

/** What a turn's requests are sized to. */
export interface Sizing {
  /** Rough tokens of history a request carries at most, which trimming, compaction and the cut-off measure. */
  budget: number;
  /** That budget in tokens as the gateway counts them, for the page's meter. */
  counted: number;
  /** The reply limit a request asks for. */
  maxTokens: number;
}

/**
 * The sizes of a request to `model` once the gateway counts `ratio` tokens for each rough one: its tool schemas
 * (`tools` rough tokens) take that many more of the window, and the history's budget, sized in counted tokens as
 * historyBudget does, is that many fewer rough tokens, within HISTORY_CAP. A ratio of 1 leaves them as they are.
 */
export function sizing(model: Partial<ModelRoom> | undefined, tools: number, ratio = 1): Sizing {
  const schemas = Math.round(tools * ratio);
  const budget = Math.min(HISTORY_CAP, Math.floor(historyBudget(model, schemas) / ratio));
  return { budget, counted: Math.round(budget * ratio), maxTokens: replyTokens(model, schemas) };
}

const schemaTokens = new Map<boolean, number>();

/** Rough tokens of the tool schemas a turn offers, with the write tools or without. */
export function offeredToolTokens(canWrite: boolean): number {
  let n = schemaTokens.get(canWrite);
  if (n === undefined) schemaTokens.set(canWrite, (n = toolTokens(getToolSchemas(canWrite))));
  return n;
}

/** What the page is told of each offered model, by id, with the budget of a turn that offers the tools `canWrite` does. */
export function factsOf(entries: readonly ModelEntry[], canWrite: boolean): Record<string, AiModelFacts> {
  const tools = offeredToolTokens(canWrite);
  return Object.fromEntries(
    entries.map((m) => [
      m.id,
      {
        window: m.window,
        maxOutput: m.maxOutput,
        reasoning: m.reasoning,
        levels: m.levels,
        budget: historyBudget(m, tools),
      },
    ]),
  );
}
