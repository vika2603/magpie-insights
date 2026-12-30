// The files agents keep of their sessions, a line at a time, as the steps of a conversation (exchange.ts). The parts are
// told apart as magpie tells them in a transcript (its internal/sessions, one reader an agent).
import { isRecord } from "../util.ts";
import type { Format, Said, Step } from "./exchange.ts";

export type Json = Record<string, unknown>;
export const record = (v: unknown): Json => (isRecord(v) ? v : {});
export const list = (v: unknown): Json[] => (Array.isArray(v) ? v.map(record) : []);
export const text = (v: unknown): string => (typeof v === "string" ? v : "");
/** A value as it is read: a text as it is, anything else as JSON. */
export const shown = (v: unknown): string => (typeof v === "string" ? v : (JSON.stringify(v, null, 2) ?? ""));
const timeOf = (v: unknown): number => (typeof v === "number" ? v : Date.parse(text(v)) || 0);

export function parse(json: string): Json {
  try {
    return record(JSON.parse(json));
  } catch {
    // The last line of a session still going may not be whole.
    return {};
  }
}

/** The picture of a block, in Anthropic's names, OpenAI's or Gemini's; none for one only named by its address. */
export function imageOf(b: Json): string[] {
  const { url } = record(b.image_url);
  const image =
    text(record(b.source).data) || text(b.image_url) || text(url) || text(record(b.inlineData).data) || text(b.data);
  return image && !/^https?:/.test(image) ? [image] : [];
}

const spoken = (x: Said): boolean => x.kind === "image" || /\S/.test(x.text);
const said = (kind: string, words: string, name = "", call: unknown = ""): Said => ({
  role: "assistant",
  kind,
  ...(name ? { name } : {}),
  ...(text(call) ? { call: text(call) } : {}),
  text: words,
});
/** What a tool answered, with the pictures among it. */
export function result(content: unknown, call: unknown, name = ""): Said {
  const images = list(content).flatMap(imageOf);
  return {
    role: "tool",
    kind: "tool_result",
    ...(name ? { name } : {}),
    ...(text(call) ? { call: text(call) } : {}),
    text: answered(content),
    ...(images.length ? { images } : {}),
  };
}
export const saying = (at: number, ...parts: Said[]): Step => ({ at, said: parts.filter(spoken) });
export const giving = (at: number, ...parts: Said[]): Step => ({ at, given: parts.filter(spoken) });

/** Words in the user's place, or what the agent put there: a reminder, a folder's instructions. */
export function words(role: string, spokenWords: string, context = false): Said {
  const own = role !== "user" || !(context || /^\s*(?:<|# AGENTS\.md)/.test(spokenWords));
  return { role, kind: own ? "text" : "context", text: spokenWords };
}

/** JSON written on one line, laid out to be read. */
export function laidOut(json: string): string {
  try {
    return JSON.stringify(JSON.parse(json), null, 2);
  } catch {
    return json;
  }
}

/** What a tool answered: words, or blocks of them. */
export function answered(v: unknown): string {
  if (isRecord(v) && typeof v.text === "string") return v.text;
  if (!Array.isArray(v)) return shown(v);
  return list(v)
    .map((b) => {
      if (b.type === "image" || b.type === "input_image") return "[image]";
      return text(b.text) || text(record(b.content).text) || shown(b);
    })
    .join("\n");
}

/** A block of a message, in Anthropic's names or those of the agents that took them over. */
function block(role: string, b: Json, context: boolean): Said {
  switch (b.type) {
    case "text":
    case "input_text":
    case "output_text":
      return words(role, text(b.text), context);
    case "thinking":
      return { role, kind: "thinking", text: text(b.thinking) };
    case "tool_use":
    case "server_tool_use":
      return said("tool_use", shown(b.input), text(b.name), b.id);
    case "toolCall":
      return said("tool_use", shown(b.arguments), text(b.name), b.id);
    case "tool_result":
      return result(b.content, b.tool_use_id);
    case "image":
    case "input_image":
    case "image_url":
      return { role, kind: "image", text: text(record(b.source).media_type), images: imageOf(b) };
    default:
      return { role, kind: "context", name: text(b.type), text: shown(b) };
  }
}

/** The parts of a message, whose content is words or blocks. */
export function blocks(role: string, content: unknown, context = false): Said[] {
  if (typeof content === "string") return [words(role, content, context)].filter(spoken);
  return list(content)
    .map((b) => block(role, b, context))
    .filter(spoken);
}

const CLAUDE_LINES = ["user", "assistant", "attachment"].map((x) => `"type":"${x}"`);

/** Claude Code's, whose lines each hold a message or, of an answer, one of its blocks under the answer's id. */
const claude: Format = {
  ids: true,
  read(line) {
    if (!CLAUDE_LINES.some((x) => line.includes(x))) return null;
    const j = parse(line.toString("utf8"));
    const m = record(j.message);
    const at = timeOf(j.timestamp);
    if (j.type === "assistant") return { ...saying(at, ...blocks("assistant", m.content)), id: text(m.id) };
    if (j.type === "user") return giving(at, ...blocks("user", m.content, j.isMeta === true));
    if (j.type !== "attachment") return null;
    const a = record(j.attachment);
    // What the user sent while the model worked.
    if (a.type === "queued_command") return giving(at, ...blocks("user", a.prompt));
    return giving(at, { role: "user", kind: "context", name: text(a.type), text: shown(a.content ?? a.prompt ?? a) });
  },
};

/** An item of OpenAI's Responses API, which Codex's lines hold. */
export function responsesItem(p: Json, at = 0): Step | null {
  switch (p.type ?? (p.role ? "message" : "")) {
    case "message": {
      const role = text(p.role);
      if (role === "assistant") return saying(at, ...blocks(role, p.content));
      return giving(at, ...blocks("user", p.content, role !== "user"));
    }
    case "reasoning":
    case "magpie_reasoning":
      return saying(
        at,
        said(
          "thinking",
          list(p.summary)
            .map((x) => text(x.text))
            .join("\n\n"),
        ),
      );
    case "function_call":
      return saying(at, said("tool_use", laidOut(text(p.arguments)), text(p.name), p.call_id ?? p.callId));
    case "custom_tool_call":
      return saying(at, said("tool_use", text(p.input), text(p.name), p.call_id));
    case "local_shell_call":
      return saying(at, said("tool_use", shown(record(p.action).command), "shell", p.call_id));
    case "function_call_output":
    case "custom_tool_call_output":
      return giving(at, result(p.output, p.call_id));
    default:
      return null;
  }
}

/** Codex's, whose items follow one another, and whose record of an answer's tokens names it once it is whole. */
const codex: Format = {
  ids: true,
  read(line) {
    const tokens = line.includes('"type":"token_usage_record"');
    if (!tokens && !line.includes('"type":"response_item"')) return null;
    const j = parse(line.toString("utf8"));
    const p = record(j.payload);
    const id = text(p.response_id);
    if (tokens) return id ? { id, ends: true } : null;
    return responsesItem(p, timeOf(j.timestamp));
  },
};

/** Pi's and those built on it: a message a line, an answer with the id its provider gave it, where Pi kept one. */
const pi: Format = {
  ids: false,
  read(line) {
    const j = parse(line.toString("utf8"));
    const at = timeOf(j.timestamp);
    if (j.type === "compaction" || j.type === "branch_summary")
      return giving(at, { role: "user", kind: "context", name: j.type, text: text(j.summary) });
    if (j.type !== "message") return null;
    const m = record(j.message);
    if (m.role === "assistant")
      return { ...saying(at, ...blocks("assistant", m.content)), id: text(m.responseId), ends: true };
    if (m.role === "toolResult") return giving(at, result(m.content, m.toolCallId, text(m.toolName)));
    return m.role === "user" ? giving(at, ...blocks("user", m.content)) : null;
  },
};

/** Kimi Code's, whose events of a step are what it said and what its tools answered. */
const kimi: Format = {
  ids: false,
  read(line) {
    const j = parse(line.toString("utf8"));
    const at = timeOf(j.time);
    if (j.type === "turn.prompt" || j.type === "turn.steer") {
      const context = record(j.origin).kind !== "user";
      return giving(at, ...blocks("user", j.input, context));
    }
    if (j.type !== "context.append_loop_event") return null;
    const e = record(j.event);
    const part = record(e.part);
    if (e.type === "tool.call") return saying(at, said("tool_use", shown(e.args), text(e.name), e.toolCallId));
    if (e.type === "tool.result") return giving(at, result(record(e.result).output, e.toolCallId));
    if (e.type !== "content.part") return null;
    return part.type === "think"
      ? saying(at, said("thinking", text(part.think)))
      : saying(at, ...blocks("assistant", [part]));
  },
};

/** Grok Build's, which has words in pieces and times in whole seconds. */
const grok: Format = {
  ids: false,
  pieces: true,
  read(line) {
    const j = parse(line.toString("utf8"));
    const u = record(record(j.params).update);
    const meta = record(u._meta);
    if (meta.hidden === true) return null;
    const at = timeOf(j.timestamp) * 1000;
    const piece = text(record(u.content).text);
    switch (u.sessionUpdate) {
      case "user_message_chunk":
        return { at, given: [words("user", piece, Boolean(meta.hostTurn || meta.synthetic || meta.isSynthetic))] };
      case "agent_message_chunk":
        return { at, said: [said("text", piece)] };
      case "agent_thought_chunk":
        return { at, said: [said("thinking", piece)] };
      case "tool_call":
        return saying(
          at,
          said(
            "tool_use",
            shown(u.rawInput),
            text(record(meta["x.ai/tool"]).name) || text(u.title) || text(u.kind),
            u.toolCallId,
          ),
        );
      case "tool_call_update":
        return u.status === "completed" || u.status === "failed" ? giving(at, result(u.content, u.toolCallId)) : null;
      default:
        return null;
    }
  },
};

/** WorkBuddy's and CodeBuddy's: Codex's items by other names, the last of an answer with its usage. */
const workbuddy: Format = {
  ids: false,
  read(line) {
    const j = parse(line.toString("utf8"));
    const at = timeOf(j.timestamp);
    if (j.type === "function_call_result") return giving(at, result(j.output, j.callId, text(j.name)));
    const step = responsesItem(j, at);
    const of = record(j.providerData);
    return step?.said && (of.usage || of.rawUsage) ? { ...step, ends: true } : step;
  },
};

/** The formats known, by the agent as magpie names it. */
export const FORMATS: Readonly<Record<string, Format>> = {
  claude,
  "claude-desktop": claude,
  qoder: claude,
  "qoder-cn": claude,
  codex,
  pi,
  omp: pi,
  raft: pi,
  stepcode: pi,
  kimi,
  grok,
  workbuddy,
  "workbuddy-ai": workbuddy,
  codebuddy: workbuddy,
};
