// What the model answered, from a reply's body as magpie's request archive keeps it: one JSON document or the events of
// a stream, in the shapes of Anthropic's Messages, OpenAI's Responses and Chat Completions, and Gemini.

import { type Json, record, records, text } from "../shared/json.ts";
import { messageParts, turnParts } from "./requestOutline.ts";
import type { Said } from "./sessions/exchange.ts";
import { blocks, laidOut, responsesItem } from "./sessions/exchangeFormats.ts";

function jsonOf(body: string): Json | null {
  try {
    return record(JSON.parse(body));
  } catch {
    return null;
  }
}

/** The parts of a reply that is one JSON document. */
function wholeAnswer(body: Json): Said[] {
  if (Array.isArray(body.output)) return records(body.output).flatMap((p) => responsesItem(p)?.said ?? []);
  if (Array.isArray(body.content)) return blocks("assistant", body.content);
  const [choice] = records(body.choices);
  if (choice) return messageParts({ ...record(choice.message), role: "assistant" });
  return turnParts("assistant", record(records(body.candidates)[0]?.content).parts);
}

/** Puts the pieces of a stream together, each part in the place it began. */
class Pieces {
  private readonly parts = new Map<string, Said>();

  add(place: string, kind: string, words: unknown, name: unknown = ""): void {
    const part = this.parts.get(place) ?? { role: "assistant", kind, text: "" };
    if (text(name)) part.name = text(name);
    part.text += text(words);
    this.parts.set(place, part);
  }

  all(): Said[] {
    return [...this.parts.values()]
      .filter((p) => p.name || /\S/.test(p.text))
      .map((p) => (p.kind === "tool_use" ? { ...p, text: laidOut(p.text) } : p));
  }
}

const BLOCK_KINDS: Record<string, string> = { thinking: "thinking", tool_use: "tool_use", server_tool_use: "tool_use" };

function streamedAnswer(body: string): Said[] {
  const pieces = new Pieces();
  const items: Said[] = [];
  for (const line of body.split("\n")) {
    const ev = line.startsWith("data:") ? jsonOf(line.slice(5)) : null;
    if (!ev) continue;
    const type = text(ev.type);
    const delta = record(ev.delta);
    const place = String(ev.index ?? ev.output_index ?? 0);
    if (type === "response.output_item.done") items.push(...(responsesItem(record(ev.item))?.said ?? []));
    else if (type.endsWith("output_text.delta")) pieces.add(`${place}:text`, "text", ev.delta);
    else if (type === "content_block_start") {
      const b = record(ev.content_block);
      const kind = BLOCK_KINDS[text(b.type)] ?? "text";
      pieces.add(place, kind, kind === "thinking" ? b.thinking : b.text, b.name);
    } else if (type === "content_block_delta") {
      let kind = "text";
      if (delta.partial_json !== undefined) kind = "tool_use";
      else if (delta.thinking !== undefined) kind = "thinking";
      pieces.add(place, kind, delta.partial_json ?? delta.thinking ?? delta.text);
    }
    const said = record(records(ev.choices)[0]?.delta);
    pieces.add("thinking", "thinking", said.reasoning_content ?? said.reasoning);
    pieces.add("text", "text", said.content);
    for (const c of records(said.tool_calls))
      pieces.add(`call:${c.index ?? 0}`, "tool_use", record(c.function).arguments, record(c.function).name);
    for (const [k, p] of turnParts("assistant", record(records(ev.candidates)[0]?.content).parts).entries())
      pieces.add(p.kind === "tool_use" ? `${p.name}:${k}:${p.text}` : p.kind, p.kind, p.text, p.name);
  }
  return items.length ? items : pieces.all();
}

/** The parts of the model's answer; none of an error's body or a shape not known. */
export function answerOf(body: string): Said[] {
  const whole = jsonOf(body);
  return whole ? wholeAnswer(whole) : streamedAnswer(body);
}

/** The words of an answer, its thinking and tool calls left out. */
export const wordsOf = (answer: readonly Said[]): string =>
  answer
    .filter((p) => p.kind === "text")
    .map((p) => p.text)
    .join("");
