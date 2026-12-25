// The body of a request by what it is made of: its system prompt, its tools, its messages and the rest of its fields, in
// the shapes of Anthropic's Messages, OpenAI's Responses and Chat Completions, and Gemini.
import type { RequestOutline, SentMessage } from "../shared/requestContent.ts";
import type { SessionPart } from "../shared/session.ts";
import type { Said } from "./sessions/exchange.ts";
import { answered, blocks, type Json, laidOut, list, record, responsesItem, text } from "./sessions/exchangeFormats.ts";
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

const call = (name: unknown, args: unknown): Said => ({
  role: "assistant",
  kind: "tool_use",
  name: text(name),
  text: typeof args === "string" ? laidOut(args) : JSON.stringify(args ?? {}, null, 2),
});

/** A message of Chat Completions or Anthropic's. */
function messageParts(m: Json): Said[] {
  const role = text(m.role);
  if (role === "tool") return [{ role, kind: "tool_result", text: answered(m.content) }];
  const calls = list(m.tool_calls).map((x) => call(record(x.function).name, record(x.function).arguments));
  return [...blocks(role, m.content), ...calls];
}

/** A turn of Gemini's. */
const geminiParts = (role: string, parts: unknown): Said[] =>
  list(parts).map((p): Said => {
    if (p.functionCall) return call(record(p.functionCall).name, record(p.functionCall).args);
    if (p.functionResponse)
      return { role: "tool", kind: "tool_result", text: JSON.stringify(record(p.functionResponse).response, null, 2) };
    if (p.inlineData) return { role, kind: "image", text: text(record(p.inlineData).mimeType) };
    return { role, kind: p.thought === true ? "thinking" : "text", text: text(p.text) };
  });

function messagesOf(body: Json): { role: string; parts: Said[] }[] {
  if (Array.isArray(body.messages))
    return list(body.messages).map((m) => ({ role: text(m.role), parts: messageParts(m) }));
  if (Array.isArray(body.contents))
    return list(body.contents).map((m) => ({ role: text(m.role), parts: geminiParts(text(m.role), m.parts) }));
  if (typeof body.input === "string") return [{ role: "user", parts: blocks("user", body.input) }];
  return list(body.input).map((p) => {
    const step = responsesItem(p);
    const parts = step?.said ?? step?.given;
    const role = text(p.role) || parts?.[0]?.role || text(p.type);
    return { role, parts: parts ?? [{ role, kind: "context", name: text(p.type), text: JSON.stringify(p, null, 2) }] };
  });
}

function systemOf(body: Json): Said[] {
  const gemini = record(body.systemInstruction ?? body.system_instruction);
  if (gemini.parts) return geminiParts("system", gemini.parts);
  return blocks("system", body.system ?? body.instructions ?? "");
}

const lengthOf = (parts: readonly Said[]): number => parts.reduce((n, p) => n + p.text.length, 0);

/** The outline of a request's body; null of one in none of the shapes known. With `only`, that message alone, whole. */
export function outlineOf(raw: unknown, only?: number): RequestOutline | null {
  const body = record(raw);
  const all = messagesOf(body);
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
  const system = cutTo(systemOf(body));
  const messages: SentMessage[] = [];
  for (let at = all.length - 1; at >= 0; at--) messages.unshift(messageAt(at));
  return {
    params: Object.entries(body)
      .filter(([k]) => !APART.has(k))
      .map(([k, v]) => [k, maskKeys(typeof v === "string" ? v : JSON.stringify(v)).slice(0, PARAM_CHARS)]),
    system,
    tools: list(body.tools).flatMap((x) => {
      const declared = list(x.functionDeclarations ?? x.function_declarations);
      return (declared.length ? declared : [x]).map((tool) => {
        const json = JSON.stringify(tool, null, 2);
        return {
          name: text(tool.name) || text(record(tool.function).name) || text(tool.type),
          chars: JSON.stringify(tool).length,
          text: maskKeys(json.slice(0, TOOL_CHARS)),
          ...(json.length > TOOL_CHARS ? { cut: true as const } : {}),
        };
      });
    }),
    messages,
  };
}
