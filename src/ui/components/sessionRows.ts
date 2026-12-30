// The parts of a session's conversation as the rows its panel draws: a tool call with its result, and what lies between
// two messages folded into one: the steps, what the agent put before a message, and the subagents started together.
import { AGENT_ASK, FILES_HEAD, type SessionPart, type SessionTurn, SUMMARY_NAME } from "../../shared/session.ts";

/** Text past this length shows its start until opened. */
export const LONG_CHARS = 1500;

/** A part as the panel shows it: a tool call carries its result, and some parts carry their request's figures. */
export interface Row {
  key: string;
  part: SessionPart;
  result?: SessionPart;
  /** The model, over the first answer and wherever it changes, in a session of more than one. */
  label?: string;
  /** The request a recorded part ended, after its last part. */
  meta?: SessionTurn;
}

export interface RowSource {
  parts: readonly SessionPart[];
  /** The requests recorded parts belong to, by their position. */
  turns?: ReadonlyMap<number, SessionTurn>;
  /** The session ran on more than one model, so its answers name theirs. */
  labels?: boolean;
  /** More comes before the parts: the first answer's model may not be a change, which only that tells. */
  goesBack?: boolean;
}

/**
 * The rows of a conversation; one whose content did not change keeps its object from `prev`, so it is not drawn again.
 * A row's key stays as parts are loaded whole or in place of a part of kind "more", so that a fold open stays open.
 */
export function buildRows(
  { parts, turns = new Map(), labels = false, goesBack = false }: RowSource,
  prev: ReadonlyMap<string, Row> = new Map(),
): Row[] {
  const out: Row[] = [];
  const pending: number[] = [];
  let lastModel = (goesBack && parts.find((p) => p.role === "assistant" && p.kind === "text" && p.model)?.model) || "";
  let lastAt = -1;
  let k = 0;
  for (const p of parts) {
    if (p.kind === "subagent" && p.sub) {
      out.push({ key: `sub:${p.sub.id}`, part: p });
      continue;
    }
    if (p.midTurn) {
      // It takes no part's place, and a call before it may have its result after it.
      out.push({ key: `mid:${p.question}`, part: p });
      continue;
    }
    k = p.at === lastAt ? k + 1 : 0;
    lastAt = p.at;
    if (p.role === "user" && p.kind === "text" && IMAGE_MARK.test(p.text)) continue;
    if (p.kind === "tool_result" && pending.length) {
      const j = pending.shift() as number;
      out[j] = { ...out[j], result: p };
      continue;
    }
    if (p.role === "user" && p.kind === "text") pending.length = 0;
    const row: Row = { key: `${p.at}.${k}`, part: p };
    if (
      labels &&
      p.role === "assistant" &&
      p.kind === "text" &&
      p.model &&
      p.turn === undefined &&
      p.model !== lastModel
    ) {
      row.label = p.model;
      lastModel = p.model;
    }
    out.push(row);
    if (p.kind === "tool_use") pending.push(out.length - 1);
  }
  for (let j = 0; j < out.length; j++) {
    const turn = out[j].part.turn;
    if (turn !== undefined && out[j + 1]?.part.turn !== turn && turns.has(turn))
      out[j] = { ...out[j], meta: turns.get(turn) };
  }
  return out.map((r) => {
    const old = prev.get(r.key);
    return old && old.part === r.part && old.result === r.result && old.label === r.label && old.meta === r.meta
      ? old
      : r;
  });
}

/** A place in the conversation: the part at `at`, or the question where one is named. */
export interface Place {
  at: number;
  question?: number;
}

/** Whether the row shows what is at the place, as its own part or as its call's result. */
export function showsPlace({ part, result }: Row, { at, question }: Place): boolean {
  if (question !== undefined) return part.question === question;
  return !part.midTurn && (part.at === at || result?.at === at);
}

/** What an agent puts in the user's place around what they said: its instructions and where it runs. */
const INSTRUCTIONS =
  /(?:# AGENTS\.md instructions[^\n]*\s*)?<(system-reminder|tools-used-before-summary|environment_context|user_instructions|skills_instructions|INSTRUCTIONS)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/g;

/** A user's message as they wrote it, and what the agent put around it. */
export function splitMessage(text: string): { own: string; put: string } {
  const files = FILES_HEAD.exec(text)?.[0] ?? "";
  const said = text.slice(files.length);
  const put = [files.trim(), ...[...said.matchAll(INSTRUCTIONS)].map((m) => m[0])].filter(Boolean);
  return put.length ? { own: said.replace(INSTRUCTIONS, "").trim(), put: put.join("\n\n") } : { own: text, put: "" };
}

/** Whether a message in the user's place has none of their words. */
function sentAlone(text: string): boolean {
  const { own } = splitMessage(text);
  return text !== "" && (own === "" || AGENT_ASK.test(own));
}

/** Whether a part is what the agent sends of its own: its prompt, its tools, its instructions and asides. */
export const isContext = (p: SessionPart): boolean =>
  (p.kind === "context" && p.name !== SUMMARY_NAME) ||
  p.role === "system" ||
  (p.role === "user" && p.kind === "text" && sentAlone(p.text));

/** What Codex puts before and after an image, each a text of its own. */
const IMAGE_MARK = /^\s*<\/?image\b[^>]*>\s*$/;

export type Run = "steps" | "contexts" | "subagents";
/** A row on its own, or a run of rows of a kind: tool calls and thinking, contexts, or subagents. */
export type Item = { key: string; row: Row } | { key: string; run: Run; rows: Row[] };

const STEPS = new Set(["tool_use", "tool_result", "thinking"]);

function runOf(p: SessionPart): Run | null {
  if (STEPS.has(p.kind)) return "steps";
  if (p.kind === "subagent") return "subagents";
  return isContext(p) ? "contexts" : null;
}

/** The rows with each run of a kind as one item; one alone stays a row, and a context among steps goes with them. */
export function foldRuns(rows: readonly Row[]): Item[] {
  const out: Item[] = [];
  let run: Run | null = null;
  let held: Row[] = [];
  const end = (): void => {
    if (run && held.length > 1) out.push({ key: `${run}:${held[0].key}`, run, rows: held });
    else if (held.length) out.push({ key: held[0].key, row: held[0] });
    held = [];
  };
  for (const row of rows) {
    const kind = runOf(row.part);
    const of: Run | null = kind === "contexts" && run === "steps" ? run : kind;
    if (!of || of !== run) end();
    run = of;
    if (of) held.push(row);
    else out.push({ key: row.key, row });
  }
  end();
  return out;
}

/** A tool's name as it is read: that of a tool an MCP server gives comes without the server's. */
const toolName = (name: string): string => name.split("__").pop() || name;

/** The tools of `steps` with how often each ran, those that ran most first. */
export function toolsOf(steps: readonly Row[]): { name: string; n: number }[] {
  const counts = new Map<string, number>();
  for (const { part } of steps) {
    if (part.kind !== "tool_use" || !part.name) continue;
    const name = toolName(part.name);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts].map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n);
}

const TOOL_KEYS = ["command", "cmd", "file_path", "path", "pattern", "query", "url", "description", "prompt", "skill"];

/** A tool call's input in a line: its first telling value, or the input itself, shortened. */
export function toolSummary(text: string): string {
  let line = "";
  try {
    const v: unknown = JSON.parse(text);
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const o = v as Record<string, unknown>;
      const key = TOOL_KEYS.find((x) => typeof o[x] === "string" && o[x]);
      line = key ? String(o[key]) : JSON.stringify(v);
    } else line = typeof v === "string" ? v : JSON.stringify(v);
  } catch {
    // A cut input is not whole JSON; its first telling value may still be there.
    const m = new RegExp(`"(?:${TOOL_KEYS.join("|")})"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`).exec(text);
    line = m ? m[1].replace(/\\n/g, " ").replace(/\\(.)/g, "$1") : text;
  }
  line = line.replace(/\s+/g, " ").trim();
  return line.length > 140 ? `${line.slice(0, 139)}…` : line;
}
