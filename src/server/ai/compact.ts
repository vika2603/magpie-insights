// Compaction of a thread's model history: once it nears its budget, the model summarises the earlier conversation,
// and the summary takes its place as one message. Whole turns go, the last ones are kept as they are, and so is any
// turn whose action card is still undecided, so no tool call loses its result.
import { AI_COMPACT_AT } from "../../shared/constants.ts";
import { t } from "../../shared/i18n.ts";
import type { AiNoticeItem } from "../../shared/types.ts";
import type { ChatMessage, ChatResult, Magpie } from "../magpie.ts";
import { safeErrorMessage } from "../util.ts";
import { cutAtLength } from "./context.ts";
import { hasPrompt, historyTokens, isSnapshot, roughTokens, SNAPSHOT_MARK, turnStarts } from "./history.ts";
import { SYSTEM_NOTICE } from "./notices.ts";
import type { AiThread } from "./store.ts";

/** The share of its budget a history reaches before it is compacted on its own. */
export const COMPACT_AT = AI_COMPACT_AT;
/** The share of the budget the earlier conversation must take for an automatic compaction to be worth a request. */
export const COMPACT_WORTH = 0.1;
/** The reply limit of a summary. */
const SUMMARY_TOKENS = 8_192;
/** Characters a tool result, a screen snapshot or a message keeps in the transcript the summary is written from. */
const RESULT_CHARS = 2_000;
const SNAPSHOT_CHARS = 1_200;
const MESSAGE_CHARS = 12_000;

/** Starts the message that holds a summary in a thread's history. */
export const SUMMARY_MARK = `${SYSTEM_NOTICE} The conversation before this point was compacted`;

const SUMMARY_SYSTEM =
  "You summarise a conversation between a user and Insights' AI assistant, which reads a magpie gateway's usage, quotas, accounts, routing and configuration, and proposes changes that run only once the user confirms them. Your summary replaces the conversation in the assistant's history, so it must let the assistant go on as if it had read all of it. Do not call tools.";

const SUMMARY_ASK = `Summarise the conversation above. Write in the language the user writes in, as short notes under these four headings:
1. Asked: what the user asked for, in order, and any preference or constraint they stated.
2. Found: what was found, with figures, names, ids, models, providers, accounts, keys, time ranges and error messages exactly as they appear, and which tool gave them.
3. Decided or changed: the actions proposed, confirmed, canceled or run, with their outcomes, and any action card still waiting for the user.
4. Open: what is still unanswered or unchecked, and what was about to be done next.
Leave out greetings and anything the conversation does not say.`;

/** Asks again for a summary that reached its reply limit, which cuts off its end: what was changed and what is open. */
const SUMMARY_SHORTER = "Write at most 600 words, or 1,000 Chinese characters.";

type Message = ChatMessage;

/** The part of a history a compaction summarises: messages `start` up to `end`, which starts the kept turns. */
export interface CompactionPlan {
  start: number;
  end: number;
}

export interface PlanOptions {
  /** Turns kept as they are, the last first; fewer when they take more than half the budget, never fewer than one. */
  keep?: number;
  /** Tool call ids of write calls whose cards are undecided: their turns are kept as they are. */
  open?: ReadonlySet<string>;
  /** Rough tokens the summarised part must reach; less is not worth a request. */
  least?: number;
}

/**
 * What a compaction of `messages` summarises: whole turns after the leading system prompt, up to the last `keep`, and
 * up to the turn of the first undecided card. Null when there is none, or when it is under `least` tokens.
 */
export function compactionPlan(
  messages: readonly Message[],
  budget: number,
  { keep = 2, open = new Set(), least = 0 }: PlanOptions = {},
): CompactionPlan | null {
  const start = hasPrompt(messages) ? 1 : 0;
  const turns = turnStarts(messages, start);
  if (turns.length < 2) return null;
  let kept = Math.max(1, Math.min(keep, turns.length - 1));
  while (kept > 1 && historyTokens(messages.slice(turns[turns.length - kept])) > budget / 2) kept--;
  let end = turns[turns.length - kept];
  const held = messages.findIndex(
    (m, i) => i >= start && i < end && m.role === "tool" && Boolean(m.tool_call_id) && open.has(m.tool_call_id),
  );
  if (held >= 0) end = turns.filter((x) => x <= held).at(-1) ?? start;
  if (end <= start) return null;
  if (historyTokens(messages.slice(start, end)) < least) return null;
  return { start, end };
}

/** The tool call ids of the thread's write calls whose cards the user has not decided. */
export function openCalls(thread: Pick<AiThread, "actions">): Set<string> {
  const open = new Set<string>();
  for (const a of thread.actions.values())
    if (a.toolCallId && (a.status === "pending" || a.status === "queued" || a.status === "running"))
      open.add(a.toolCallId);
  return open;
}

const clip = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max)} [… ${text.length - max} more characters]` : text;

const textOf = (content: Message["content"]): string =>
  typeof content === "string"
    ? content
    : content.map((p) => (p.type === "text" ? p.text : "[an image the user attached]")).join("\n");

/**
 * The conversation as plain text for the summary request: each tool call with its arguments, each result and screen
 * snapshot cut to its start, within `tokens` rough tokens, the earliest text going first when it is over.
 */
export function transcriptOf(messages: readonly Message[], tokens: number): string {
  const names = new Map<string, string>();
  const lines: string[] = [];
  for (const m of messages) {
    if (m.role === "assistant") {
      if (m.content) lines.push(`[Assistant] ${clip(m.content, MESSAGE_CHARS)}`);
      for (const call of m.tool_calls || []) {
        names.set(call.id, call.function.name);
        lines.push(`[Assistant called ${call.function.name}] ${clip(call.function.arguments || "{}", RESULT_CHARS)}`);
      }
    } else if (m.role === "tool") {
      lines.push(`[Result of ${names.get(m.tool_call_id) || "a tool"}] ${clip(m.content, RESULT_CHARS)}`);
    } else if (isSnapshot(m)) {
      lines.push(
        `[Screen the user shared] ${clip(textOf(m.content).slice(SNAPSHOT_MARK.length).trim(), SNAPSHOT_CHARS)}`,
      );
    } else if (m.role === "user") {
      const text = textOf(m.content);
      // An earlier summary goes in whole: it already stands for the turns before it, within SUMMARY_TOKENS.
      if (text.startsWith(SUMMARY_MARK)) lines.push(text);
      else
        lines.push(text.startsWith(SYSTEM_NOTICE) ? clip(text, MESSAGE_CHARS) : `[User] ${clip(text, MESSAGE_CHARS)}`);
    }
  }
  const text = lines.join("\n\n");
  return roughTokens(text) > tokens ? newestWithin(lines, tokens) : text;
}

const LEFT_OUT = "[The start of the conversation is left out]";

/**
 * The newest of `lines` within `tokens` rough tokens, after a note that the start is left out: whole lines, and the
 * end of the one that crosses the limit. Counted as roughTokens counts them, so text of one token a character, as
 * Chinese is, keeps fewer characters.
 */
function newestWithin(lines: readonly string[], tokens: number): string {
  let room = tokens - roughTokens(LEFT_OUT) - 1;
  const kept: string[] = [];
  for (let i = lines.length - 1; i >= 0 && room > 0; i--) {
    const n = roughTokens(lines[i]) + 1;
    if (n <= room) {
      kept.unshift(lines[i]);
      room -= n;
      continue;
    }
    let lo = 0;
    let hi = lines[i].length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (roughTokens(lines[i].slice(-mid)) < room) lo = mid;
      else hi = mid - 1;
    }
    if (lo) kept.unshift(lines[i].slice(-lo));
    break;
  }
  return [LEFT_OUT, ...kept].join("\n\n");
}

/** What a compaction did: the history to keep, and the line the page shows. */
export interface Compaction {
  messages: Message[] | null;
  notice: AiNoticeItem;
}

export interface CompactOptions {
  magpie: Pick<Magpie, "chatStream">;
  model: string;
  /** The chat's session (chatSession), so that its summaries count as its own. */
  session?: string;
  messages: Message[];
  plan: CompactionPlan;
  /** The history's budget, which the summary request stays within. */
  budget: number;
  /** The model's reply limit; a summary asks for no more than SUMMARY_TOKENS of it. */
  maxTokens: number;
  signal: AbortSignal;
  at: string;
}

/**
 * Asks the model, without tools, to summarise the planned part of `messages`, and gives the history with the summary
 * in its place. A request that fails, or whose answer is empty or stops at its length limit when asked twice, gives no
 * history and a notice that says why.
 */
export async function compactMessages({
  magpie,
  model,
  session,
  messages,
  plan,
  budget,
  maxTokens,
  signal,
  at,
}: CompactOptions): Promise<Compaction> {
  const before = historyTokens(messages);
  const part = messages.slice(plan.start, plan.end);
  const summarise = (ask: string): Promise<ChatResult> =>
    magpie.chatStream({
      model,
      messages: [
        { role: "system", content: SUMMARY_SYSTEM },
        { role: "user", content: `${transcriptOf(part, budget - roughTokens(ask))}\n\n---\n\n${ask}` },
      ],
      tools: null,
      maxTokens: Math.min(maxTokens, SUMMARY_TOKENS),
      session,
      signal,
    });
  let summary = "";
  try {
    let res = await summarise(SUMMARY_ASK);
    if (cutAtLength(res)) res = await summarise(`${SUMMARY_ASK}\n${SUMMARY_SHORTER}`);
    if (cutAtLength(res)) throw new Error(t("The summary did not fit the length limit of one reply."));
    summary = (res.text || "").trim();
    if (!summary) throw new Error(t("The model answered with no summary."));
  } catch (e) {
    return { messages: null, notice: { role: "notice", kind: "compact_failed", error: safeErrorMessage(e), at } };
  }
  const held: Message = {
    role: "user",
    content: `${SUMMARY_MARK} to keep within the model's window. This summary takes its place; call the tools again for anything it does not hold exactly.\n\n${summary}`,
  };
  const next = [...messages.slice(0, plan.start), held, ...messages.slice(plan.end)];
  const after = historyTokens(next);
  return { messages: next, notice: { role: "notice", kind: "compacted", summary, before, after, at } };
}
