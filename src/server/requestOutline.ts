// The body of a request by what it is made of: its system prompt, its tools, its messages and the rest of its fields, in
// the shapes of Anthropic's Messages, OpenAI's Responses and Chat Completions, and Gemini.

import { type Json, record, records, text } from "../shared/json.ts";
import type { RequestOutline, SentMessage } from "../shared/requestContent.ts";
import { type SessionPart, SUMMARY_NAME } from "../shared/session.ts";
import type { Said } from "./sessions/exchange.ts";
import { blocks, imageOf, laidOut, responsesItem, result } from "./sessions/exchangeFormats.ts";
import { FULL_CHARS, partOf } from "./sessions/parts.ts";
import { maskKeys } from "./util.ts";

/** Characters of text of an outline; the last messages have it first, as a request is mostly read from its end. */
const OUTLINE_CHARS = 400_000;
/** Characters of a text shown once those are used up. */
const LEAD_CHARS = 300;
const PARAM_CHARS = 2000;
const TOOL_CHARS = 6000;

const APART = new Set([
  "system",
  "instructions",
  "systemInstruction",
  "system_instruction",
  "tools",
  "messages",
  "input",
  "contents",
]);

const call = (name: unknown, args: unknown, id: unknown = ""): Said => ({
  role: "assistant",
  kind: "tool_use",
  name: text(name),
  ...(text(id) ? { call: text(id) } : {}),
  text: typeof args === "string" ? laidOut(args) : JSON.stringify(args ?? {}, null, 2),
});

/** A message of Chat Completions or Anthropic's. */
export function messageParts(m: Json): Said[] {
  const role = text(m.role);
  if (role === "tool") return [result(m.content, m.tool_call_id)];
  const calls = records(m.tool_calls).map((x) => call(record(x.function).name, record(x.function).arguments, x.id));
  const thought = text(m.reasoning_content);
  return [...(thought ? [{ role, kind: "thinking", text: thought }] : []), ...blocks(role, m.content), ...calls];
}

/** A turn of Gemini's. */
export const turnParts = (role: string, parts: unknown): Said[] =>
  records(parts).map((p): Said => {
    if (p.functionCall) return call(record(p.functionCall).name, record(p.functionCall).args);
    if (p.functionResponse) {
      const { name, response } = record(p.functionResponse);
      return { role: "tool", kind: "tool_result", name: text(name), text: JSON.stringify(response, null, 2) };
    }
    if (p.inlineData) return { role, kind: "image", text: text(record(p.inlineData).mimeType), images: imageOf(p) };
    return { role, kind: p.thought === true ? "thinking" : "text", text: text(p.text) };
  });

export interface Message {
  role: string;
  parts: Said[];
}

function shapedMessages(body: Json): Message[] {
  if (Array.isArray(body.messages))
    return records(body.messages).map((m) => ({ role: text(m.role), parts: messageParts(m) }));
  if (Array.isArray(body.contents))
    return records(body.contents).map((m) => ({ role: text(m.role), parts: turnParts(text(m.role), m.parts) }));
  if (typeof body.input === "string") return [{ role: "user", parts: blocks("user", body.input) }];
  return records(body.input).map((p) => {
    const step = responsesItem(p);
    const parts = step?.said ?? step?.given;
    const role = text(p.role) || parts?.[0]?.role || text(p.type);
    return { role, parts: parts ?? [{ role, kind: "context", name: text(p.type), text: JSON.stringify(p, null, 2) }] };
  });
}

/** Lines DeepSeek Harness puts before a summary of the conversation, which stands between tags, and before another agent's message. */
const SUMMARY_LINE = /^\s*This is an automatically generated checkpoint[^\n]*\s*(?:<compacted-summary>\s*)?$/;
const SUMMARY_END = /^\s*<\/compacted-summary>\s*$/;
const SENT_BY = /^\s*Agent (\S{1,80}) sent a message:\s*([\s\S]*)$/;
/** What it says of a subagent that is done, before the last message of that. */
const DONE_BY = /^\s*Background subagent (\S{1,80}) finished\b/;
const CLOSING = /^\s*Its closing message:\s*([\s\S]*)$/;
/** A summary that is one text: Claude Code's, and that of the harness since it sends both as one. */
const SUMMARY =
  /^\s*(?:This session is being continued from a previous conversation|This is an automatically generated checkpoint)/;
/** What Codex and the harness ask for a summary of the conversation with. */
const SUMMARY_ASK = /^\s*You are performing a CONTEXT CHECKPOINT COMPACTION\b/;
export const asksForSummary = (text: string): boolean => SUMMARY_ASK.test(text);
/** What the harness and magpie's masking put in the user's place, and Codex over a subagent's message, each a text of its own. */
const PUT_THERE =
  /^\s*(?:Your final answer is delivered automatically|Values written like \{\{|Image "[^"\n]*" \(sha256:|background job \S+ \([\s\S]* finished \[status|Background subagent \S+ (?:finished|failed)\b|It left no closing message\.\s*$|Current runtime context\. This snapshot|Time sampled while preparing turn \d|\[model changed: |Message Type: [A-Z_]+\n)/;

/** Whether a text in the user's place was put there by the agent's harness. */
export const isPutThere = (text: string): boolean => PUT_THERE.test(text) || asksForSummary(text);

/** The parts of a message in the user's place, with what the user did not write told apart: summaries, other agents. */
function notTheUsers(parts: readonly Said[]): Said[] {
  let next: Partial<Said> = {};
  let done = "";
  return parts.flatMap((p, k) => {
    if (p.role === "user" && SUMMARY_END.test(p.text)) return [];
    if (p.role !== "user" || p.kind !== "text") return [p];
    done = DONE_BY.exec(p.text)?.[1] ?? done;
    const closing = done ? CLOSING.exec(p.text) : null;
    const [by, message] = closing ? [done, closing[1]] : (SENT_BY.exec(p.text)?.slice(1) ?? []);
    const said = { ...p, ...next, ...(message ? { by, text: message } : {}) };
    next = {};
    if (parts[k + 1]?.kind === "text") {
      if (by && !message) next = { by };
      else if (SUMMARY_LINE.test(p.text)) next = { kind: "context", name: SUMMARY_NAME };
      if (next.by || next.name) return [];
    }
    if (SUMMARY.test(p.text)) return [{ ...p, kind: "context", name: SUMMARY_NAME }];
    return [isPutThere(p.text) ? { ...p, kind: "context" } : said];
  });
}

/**
 * The messages of a request's body, whole and not masked, each tool's result under the name of the tool; none of a body
 * in none of the shapes known.
 */
export function messagesOf(raw: unknown): Message[] {
  const messages = shapedMessages(record(raw)).map((m) => ({ ...m, parts: notTheUsers(m.parts) }));
  const tools = new Map<string, string>();
  for (const p of messages.flatMap((m) => m.parts)) {
    if (p.kind === "tool_use" && p.call && p.name) tools.set(p.call, p.name);
    const name = p.kind === "tool_result" && !p.name && p.call && tools.get(p.call);
    if (name) p.name = name;
  }
  return messages;
}

/** Its system prompt, where it stands apart from the messages. */
export function systemOf(raw: unknown): Said[] {
  const body = record(raw);
  const gemini = record(body.systemInstruction ?? body.system_instruction);
  if (gemini.parts) return turnParts("system", gemini.parts);
  return blocks("system", body.system ?? body.instructions ?? "");
}

/** The model's own turn, as each shape names it. */
const isAnswer = (m: Message): boolean => m.role === "assistant" || m.role === "model";

export const hasAnswer = (messages: readonly Message[]): boolean => messages.some(isAnswer);

/** What the request added to its conversation: what follows the model's last answer among its messages. */
export function addedTo(messages: readonly Message[]): Said[] {
  return messages.slice(messages.findLastIndex(isAnswer) + 1).flatMap((m) => m.parts);
}

export interface Tool {
  name: string;
  /** Its definition as JSON, laid out, and its length as it was sent. */
  json: string;
  chars: number;
}

export const toolsOf = (raw: unknown): Tool[] =>
  records(record(raw).tools).flatMap((x) => {
    const declared = records(x.functionDeclarations ?? x.function_declarations);
    return (declared.length ? declared : [x]).map((tool) => ({
      name: text(tool.name) || text(record(tool.function).name) || text(tool.type),
      json: JSON.stringify(tool, null, 2),
      chars: JSON.stringify(tool).length,
    }));
  });

/** Every field of a body but its system prompt, tools and messages, masked. */
export const paramsOf = (raw: unknown): [name: string, value: string][] =>
  Object.entries(record(raw))
    .filter(([k]) => !APART.has(k))
    .map(([k, v]) => [k, maskKeys(typeof v === "string" ? v : JSON.stringify(v)).slice(0, PARAM_CHARS)]);

export const lengthOf = (parts: readonly Said[]): number => parts.reduce((n, p) => n + p.text.length, 0);

/** The outline of a request's body; null of one in none of the shapes known. With `only`, that message alone, whole. */
export function outlineOf(raw: unknown, only?: number): RequestOutline | null {
  const all = messagesOf(raw);
  if (!all.length) return null;
  let left = OUTLINE_CHARS;
  const cutTo = (parts: readonly Said[]): SessionPart[] =>
    parts.flatMap((p, at) => {
      const part = partOf(p, at, left > 0 ? Math.min(FULL_CHARS, Math.max(LEAD_CHARS, left)) : LEAD_CHARS);
      left -= part?.text.length ?? 0;
      return part ? [part] : [];
    });
  const messageAt = (at: number): SentMessage => ({
    at,
    role: all[at].role,
    chars: lengthOf(all[at].parts),
    parts: cutTo(all[at].parts),
  });
  if (only !== undefined) return { params: [], system: [], tools: [], messages: all[only] ? [messageAt(only)] : [] };
  const system = cutTo(systemOf(raw));
  const messages: SentMessage[] = [];
  for (let at = all.length - 1; at >= 0; at--) messages.unshift(messageAt(at));
  return {
    params: paramsOf(raw),
    system,
    tools: toolsOf(raw).map(({ name, json, chars }) => ({
      name,
      chars,
      text: maskKeys(json.slice(0, TOOL_CHARS)),
      ...(json.length > TOOL_CHARS ? { cut: true as const } : {}),
    })),
    messages,
  };
}
