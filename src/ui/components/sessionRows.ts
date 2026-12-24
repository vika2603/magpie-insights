// The parts of a session's conversation as the rows its panel draws: a tool call with its result, and the steps between
// two messages folded into one.
import type { SessionPart, SessionTurn } from "../../shared/session";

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
}

/**
 * The rows of a conversation; one whose content did not change keeps its object from `prev`, so it is not drawn again.
 * A row's key stays as parts are loaded whole or in place of a part of kind "more", so that a fold open stays open.
 */
export function buildRows(
  { parts, turns = new Map(), labels = false }: RowSource,
  prev: ReadonlyMap<string, Row> = new Map(),
): Row[] {
  const out: Row[] = [];
  const pending: number[] = [];
  let lastModel = "";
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

/** A row on its own, or the steps from one message to the next: tool calls and thinking. */
export type Item = { key: string; row: Row } | { key: string; steps: Row[] };

const STEPS = new Set(["tool_use", "tool_result", "thinking"]);

/** The rows with each run of steps as one item; a step alone stays a row. */
export function foldSteps(rows: readonly Row[]): Item[] {
  const out: Item[] = [];
  let run: Row[] = [];
  const end = (): void => {
    if (run.length > 1) out.push({ key: `steps:${run[0].key}`, steps: run });
    else if (run.length) out.push({ key: run[0].key, row: run[0] });
    run = [];
  };
  for (const row of rows) {
    if (STEPS.has(row.part.kind)) {
      run.push(row);
      continue;
    }
    end();
    out.push({ key: row.key, row });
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
