// A thread's history as the model is sent it: how many tokens it takes, what is cut or dropped to keep it within a
// budget, who wrote which of its user messages, and that every tool call in it parses and has a result.
import { AI_HISTORY_TOKENS } from "../../shared/constants.ts";
import type { ChatMessage, ToolCall } from "../magpie.ts";
import { userContent } from "./images.ts";
import { SYSTEM_NOTICE, steered } from "./notices.ts";
import type { AiThread, HeldMessage } from "./store.ts";

/** Starts the system message that holds what the user had on screen. */
export const SNAPSHOT_MARK = "[User's current screen snapshot]";
/** Messages kept in a thread's model history at most; trimming always starts at a user message. */
export const MAX_MESSAGES = 400;
/**
 * Rough tokens of model history a request carries at most for a model whose window magpie does not name; with a named
 * window, the budget is sized to it (historyBudget in context.ts). Over it, long tool results are cut to their start,
 * oldest first, then the earliest turns are dropped (trimMessages).
 */
export const HISTORY_TOKENS = AI_HISTORY_TOKENS;
/**
 * The most rough tokens of history a request carries, however large the model's window: each step of a turn sends it
 * again. A thread is kept and saved within it, as the model of its next turn may have that much room.
 */
export const HISTORY_CAP = 160_000;
/** Characters an earlier turn's tool result keeps once the history is over its budget. */
const OLD_RESULT_KEEP = 800;
/** Starts a tool result cut by trimMessages, so it is cut only once. */
const CUT_MARK = "[An earlier result, cut";
/** What an image in a message counts for. */
const IMAGE_TOKENS = 1_500;
const CJK = /[\u1100-\u11ff\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/g;

/** Rough tokens of a text: a CJK character is about one token, other text about 3.5 characters a token. */
export function roughTokens(text: string): number {
  const cjk = text.match(CJK)?.length ?? 0;
  return cjk + Math.ceil((text.length - cjk) / 3.5);
}

type HistoryMessage = { role: string; content?: unknown; tool_calls?: unknown };

const tokensOf = new WeakMap<object, { content: unknown; tokens: number }>();

/** Rough tokens of a message: its text, its tool calls' arguments and its images. */
export function messageTokens(m: HistoryMessage): number {
  const known = tokensOf.get(m);
  if (known && known.content === m.content) return known.tokens;
  let n = 4;
  const c = m.content;
  if (typeof c === "string") n += roughTokens(c);
  else if (Array.isArray(c))
    for (const part of c) n += part?.type === "text" ? roughTokens(String(part.text ?? "")) : IMAGE_TOKENS;
  if (Array.isArray(m.tool_calls)) n += roughTokens(JSON.stringify(m.tool_calls));
  tokensOf.set(m, { content: m.content, tokens: n });
  return n;
}

/** Rough tokens of a history. */
export const historyTokens = (messages: readonly HistoryMessage[]): number =>
  messages.reduce((n, m) => n + messageTokens(m), 0);

/**
 * Whether a message starts a turn: one the user wrote, not a system notice the loop added as a user message, nor one
 * the user sent while a turn worked, which belongs to that turn.
 */
export function isUserMessage(m: HistoryMessage): boolean {
  if (m.role !== "user") return false;
  const text = Array.isArray(m.content) ? m.content[0]?.text : m.content;
  return !(typeof text === "string" && text.startsWith(SYSTEM_NOTICE));
}

/** Whether a message holds what the user had on screen. */
export const isSnapshot = (m: HistoryMessage | undefined): boolean =>
  m?.role === "system" && typeof m.content === "string" && m.content.startsWith(SNAPSHOT_MARK);

/** Whether a history starts with its system prompt, as a thread's does from its first turn on. */
export const hasPrompt = (messages: readonly HistoryMessage[]): boolean =>
  messages[0]?.role === "system" && !isSnapshot(messages[0]);

/** Where the turns of a history start, from message `from` on: at one the user wrote, or at the screen sent with it. */
export function turnStarts(messages: readonly HistoryMessage[], from = 0): number[] {
  const starts: number[] = [];
  for (let i = from; i < messages.length; i++)
    if (isUserMessage(messages[i])) starts.push(i > from && isSnapshot(messages[i - 1]) ? i - 1 : i);
  return starts;
}

/**
 * Trims history to `max` messages and about `budget` tokens, keeping the leading system message and starting at a
 * user message so an assistant tool_calls message is never separated from its tool results. Over the budget, tool
 * results are cut to their start, oldest first, the last turn's earlier steps included but never its newest step's,
 * so a long turn can go on; then the earliest turns are dropped. The last turn is never dropped.
 *
 * A history over its budget is cut to `downTo` tokens at once. Each cut changes the start of the next request, which
 * the provider then has to read anew instead of from its prompt cache, so a turn that goes on leaves itself room.
 */
export function trimMessages<T extends { role: string }>(
  messages: T[],
  max = MAX_MESSAGES,
  budget = HISTORY_TOKENS,
  downTo = budget,
): T[] {
  if (!Array.isArray(messages)) return [];
  const head = messages.slice(0, hasPrompt(messages) ? 1 : 0);
  let body = messages.slice(head.length);
  const keep = Math.max(1, max - head.length);
  const overCount = body.length > keep;
  if (overCount) {
    let idx = body.length - keep;
    while (idx < body.length && body[idx]?.role !== "user") idx++;
    if (idx >= body.length) {
      idx = body.length - keep;
      while (idx > 0 && body[idx]?.role !== "user") idx--;
    }
    body = body.slice(idx);
  }
  const all = head as HistoryMessage[];
  let total = historyTokens(all) + historyTokens(body as HistoryMessage[]);
  if (total <= budget) return overCount ? [...head, ...body] : messages;

  const starts = turnStarts(body);
  const lastTurn = starts.at(-1) ?? 0;
  // The newest step's results are kept whole: the model is still to read them.
  let newest = body.length - 1;
  while (newest > lastTurn && !(body[newest] as HistoryMessage).tool_calls) newest--;
  const keepFrom = Math.max(lastTurn, newest);
  body = [...body];
  for (let i = 0; i < keepFrom && total > downTo; i++) {
    const m = body[i] as HistoryMessage;
    if (m.role !== "tool" || typeof m.content !== "string" || m.content.length <= OLD_RESULT_KEEP) continue;
    if (m.content.startsWith(CUT_MARK)) continue;
    const cut = {
      ...m,
      content: `${CUT_MARK} from ${m.content.length} characters to keep the conversation within the model's window; call the tool again for all of it]\n${m.content.slice(0, OLD_RESULT_KEEP)}`,
    };
    total += messageTokens(cut) - messageTokens(m);
    body[i] = cut as unknown as T;
  }
  if (total <= budget) return [...head, ...body];
  let from = 0;
  for (const next of starts) {
    if (total <= downTo) break;
    total -= historyTokens(body.slice(from, next) as HistoryMessage[]);
    from = next;
  }
  return [...head, ...body.slice(from)];
}

/** A call's arguments, none when it was sent none; null when they are not a JSON object, as when a reply was cut off. */
export function callArgs(tc: ToolCall): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(tc.function.arguments?.trim() || "{}") ?? {};
    return typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** A call as the history keeps it: an upstream may refuse a history that holds arguments it cannot parse. */
export function keptCall(tc: ToolCall): ToolCall {
  const args = callArgs(tc);
  return args && Object.keys(args).length ? tc : { ...tc, function: { ...tc.function, arguments: "{}" } };
}

/**
 * Answers the last tool_calls message's unanswered calls in place. Upstream APIs reject a history with unanswered tool
 * calls with 400, which would break every follow-up question.
 */
export function ensurePairedMessages(messages: ChatMessage[]): void {
  const at = messages.findLastIndex((m) => m.role === "assistant" && m.tool_calls?.length);
  const asked = messages[at];
  if (asked?.role !== "assistant") return;
  // Only the results right after it are its own: some providers number the calls of every reply from the same id.
  let end = at + 1;
  const answered = new Set<string>();
  for (let m = messages[end]; m?.role === "tool"; m = messages[++end]) answered.add(m.tool_call_id);
  const missing = asked.tool_calls?.filter((tc) => tc?.id && !answered.has(tc.id)) ?? [];
  messages.splice(
    end,
    0,
    ...missing.map(
      (tc): ChatMessage => ({
        role: "tool",
        tool_call_id: tc.id,
        content: JSON.stringify({ error: "The turn ended before this call finished, so it has no result." }),
      }),
    ),
  );
}

/** Adds a user message and its images to the model's history, after the snapshot of the screen it was sent from. */
export function pushUserMessage(th: Pick<AiThread, "messages">, { text, images, viewport }: HeldMessage): void {
  if (viewport) th.messages.push({ role: "system", content: `${SNAPSHOT_MARK}\n${viewport}` });
  th.messages.push({ role: "user", content: userContent(text, images) });
}

/** Adds a message the user sent while the turn worked, as part of that turn. */
export const pushSteeredMessage = (th: Pick<AiThread, "messages">, message: HeldMessage): void =>
  pushUserMessage(th, { ...message, text: steered(message.text) });
