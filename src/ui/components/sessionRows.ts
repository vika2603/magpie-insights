// The parts of a session's conversation as the rows its panel draws: a tool call with its result, and what lies between
// two messages folded into one: the steps, what the agent put before a message, and the subagents started together.
import { t } from "../../shared/i18n.ts";
import { isRecord, text } from "../../shared/json.ts";
import {
  AGENT_ASK,
  FILES_HEAD,
  handedOn,
  INSTRUCTIONS,
  type SessionPart,
  type SessionTurn,
  SUMMARY_NAME,
  textInput,
} from "../../shared/session.ts";

/** Text past this length shows its start until opened. */
export const LONG_CHARS = 1500;

/** A part as the panel shows it: a tool call carries its result, and some parts carry their request's figures. */
export interface Row {
  key: string;
  part: SessionPart;
  result?: SessionPart;
  /** How many pictures of a user's message are parts of their own. */
  images?: number;
  /** The names of pictures that are parts of their own: those of the message, or of what the tool answered. */
  pictures?: string[];
  /** The model, over the first answer and wherever it changes, in a session of more than one. */
  label?: string;
  /** The request a recorded part ended, after its last part. */
  meta?: SessionTurn;
}

interface RowSource {
  parts: readonly SessionPart[];
  /** The requests recorded parts belong to, by their position. */
  turns?: ReadonlyMap<number, SessionTurn>;
  /** The session ran on more than one model, so its answers name theirs. */
  labels?: boolean;
  /** More comes before the parts: the first answer's model may not be a change, which only that tells. */
  goesBack?: boolean;
}

/** What the model told the user between its steps, by the thinking it came as (toldBetween). */
const told = new WeakMap<SessionPart, SessionPart>();

/**
 * The part as what the model said, where it is that: some upstreams send the words before a call as a second block of
 * thinking after the first.
 */
function toldBetween(p: SessionPart, before: SessionPart | undefined, after: SessionPart | undefined): SessionPart {
  const isTold =
    p.kind === "thinking" &&
    before?.kind === "thinking" &&
    p.at - before.at <= 1 &&
    after?.kind === "tool_use" &&
    after.at - p.at <= 1 &&
    /\S/.test(p.text);
  if (!isTold) return p;
  const as = told.get(p) ?? { ...p, kind: "text" };
  told.set(p, as);
  return as;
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
  const images = imagesOf(parts);
  const placed = new Set([...images.values()].flat());
  let lastModel = (goesBack && parts.find((p) => p.role === "assistant" && p.kind === "text" && p.model)?.model) || "";
  let lastAt = -1;
  let k = 0;
  for (const [i, sent] of parts.entries()) {
    const p = toldBetween(sent, parts[i - 1], parts[i + 1]);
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
    if (placed.has(p)) continue;
    const its = images.get(sent);
    const pictures = its?.flatMap((x) => x.pictures ?? []);
    if (p.role === "assistant" && p.kind === "text" && !p.cut && p.text && !answerText(p.text).trim()) continue;
    if (p.kind === "tool_result" && pending.length) {
      const j = pending.shift() as number;
      out[j] = { ...out[j], result: p, ...(pictures ? { pictures } : {}) };
      continue;
    }
    if (p.role === "user" && p.kind === "text") pending.length = 0;
    const row: Row = { key: `${p.at}.${k}`, part: p, ...(p.result ? { result: p.result } : {}) };
    if (its) {
      row.images = its.length;
      row.pictures = pictures;
    }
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
    if (p.kind === "tool_use" && !p.result) pending.push(out.length - 1);
  }
  for (let j = 0; j < out.length; j++) {
    const turn = out[j].part.turn;
    if (turn !== undefined && out[j + 1]?.part.turn !== turn && turns.has(turn))
      out[j] = { ...out[j], meta: turns.get(turn) };
  }
  return out.map((r) => {
    const old = prev.get(r.key);
    const same =
      (["part", "result", "label", "meta", "images"] as const).every((x) => old?.[x] === r[x]) &&
      old?.pictures?.join() === r.pictures?.join();
    return old && same ? old : r;
  });
}

/**
 * The pictures that are parts of their own, by what they go with: the user's words before or after them, else what a
 * tool answered before them. Only other pictures and what the agent put in the user's place may lie between.
 */
function imagesOf(parts: readonly SessionPart[]): Map<SessionPart, SessionPart[]> {
  const out = new Map<SessionPart, SessionPart[]>();
  const between = (p: SessionPart | undefined) =>
    p?.kind === "image" ||
    p?.kind === "context" ||
    (p?.role === "user" && p.kind === "text" && IMAGE_MARK.test(p.text));
  for (const [i, p] of parts.entries()) {
    if (p.role !== "user" || p.kind !== "image") continue;
    let before = i - 1;
    let after = i + 1;
    while (between(parts[before])) before--;
    while (between(parts[after])) after++;
    const words = [parts[before], parts[after]].find((x) => x?.role === "user" && x.kind === "text");
    const home = words ?? (parts[before]?.kind === "tool_result" && p.pictures ? parts[before] : undefined);
    if (home) out.set(home, [...(out.get(home) ?? []), p]);
  }
  return out;
}

/** A message's words without the marks that stand for its pictures, for one shown with all of them. */
export const withoutMarks = (text: string, shown: number): string => {
  const marks = marksIn(text);
  return marks && marks <= shown ? text.replace(PICTURE_MARK, "").trim() : text;
};
const PICTURE_MARK = /\[Image #\d+\][^\S\n]*/g;
export const marksIn = (text: string): number => text.match(PICTURE_MARK)?.length ?? 0;

/** A message's words where its pictures do not show, on one line; of one with pictures alone, that it is one. */
export const askedWords = (text: string): string =>
  text.replace(PICTURE_MARK, "").replace(/\s+/g, " ").trim() || (text.trim() && t("Image"));

/** The tags Claude Code has its summary of a conversation put in. */
const SUMMARY_TAG = /^\s*<summary>|<\/summary>\s*$/g;

/** A mark Codex's own app draws something in place of, such as a source or a chart. */
const CODEX_MARK = /\uE200[^\uE201]*\uE201/g;

/** A line of Codex's to its own app, which draws or does something for it. */
const CODEX_LINE = /^::[\w-]+\{[^\n]*\}[^\S\n]*$/gm;

/** An answer as it is read, without what its agent's own app takes out of it too. */
export const answerText = (text: string): string =>
  text.replace(CODEX_MARK, "").replace(CODEX_LINE, "").replace(SUMMARY_TAG, "");

/** A place in the conversation: the part at `at`, the one of them with `ref`, or the question where one is named. */
export interface Place {
  at: number;
  question?: number;
  ref?: string;
}

/** Whether the row shows what is at the place, as its own part or as its call's result. */
export function showsPlace({ part, result }: Row, { at, question, ref }: Place): boolean {
  if (question !== undefined) return part.question === question;
  if (ref !== undefined) return part.ref === ref || result?.ref === ref;
  return !part.midTurn && (part.at === at || result?.at === at);
}

/** The row at a place, and the place as that row has it: without a `ref` that none of them has any more. */
export function rowAt(rows: readonly Row[], { ref, ...place }: Place): { row: Row; place: Place } | null {
  for (const to of ref === undefined ? [place] : [{ ...place, ref }, place]) {
    const row = rows.find((x) => showsPlace(x, to));
    if (row) return { row, place: to };
  }
  return null;
}

/** What the user answered to questions Codex put to them, as it sends the answers on. */
const REPLY = /^\s*<send_user_message_question_reply>\s*(\[[\s\S]*\])\s*<\/send_user_message_question_reply>\s*$/;

/** The questions with what was answered, each pair a paragraph; "" of any other text. */
function repliesIn(text: string): string {
  const json = REPLY.exec(text)?.[1];
  if (!json) return "";
  try {
    const list: unknown = JSON.parse(json);
    if (!Array.isArray(list)) return "";
    return list
      .map((x) => [x?.question, x?.answer].filter((s) => typeof s === "string" && s))
      .filter((pair) => pair.length)
      .map((pair) => pair.join("\n→ "))
      .join("\n\n");
  } catch {
    return "";
  }
}

/** A file of the list Codex's app puts before a message: its name and path. */
const FILE_LINE = /^## (.+?): (\/.+|[A-Z]:\\.+)$/gm;

interface Message {
  own: string;
  put: string;
  /** The files that came with it. */
  files: { name: string; path: string }[];
}

/** A user's message as they wrote it, and what the agent put around it. */
export function splitMessage(message: string): Message {
  const text = handedOn(message);
  const replies = repliesIn(text);
  if (replies) return { own: replies, put: "", files: [] };
  const head = FILES_HEAD.exec(text)?.[0] ?? "";
  const files = [...head.matchAll(FILE_LINE)].map(([, name, path]) => ({ name, path }));
  const said = text.slice(head.length);
  const put = [...said.matchAll(INSTRUCTIONS)].map((m) => m[0]);
  return { own: put.length ? said.replace(INSTRUCTIONS, "").trim() : said, put: put.join("\n\n"), files };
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

/** The keys of the last thing the model said to each of the user's messages; `goesOn` where more may follow the items. */
export function lastSaid(items: readonly Item[], goesOn: boolean): Set<string> {
  const out = new Set<string>();
  let said = goesOn;
  for (const x of items.toReversed()) {
    if (!("row" in x) || x.row.part.kind !== "text" || isContext(x.row.part)) continue;
    const users = x.row.part.role === "user";
    if (!users && !said) out.add(x.key);
    said = !users;
  }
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

/** JSON in a fence of its own, as a model may give what it was asked to give plain. */
const FENCED = /^\s*```(?:json)?\s*\n([\s\S]*?)\n?\s*```\s*$/;
/** Whether JSON has a number of more digits than one read from it keeps. */
const hasLongNumber = (json: string): boolean =>
  /[:,[\s]-?\d{16,}/.test(json.replace(/"[^"\\]*(?:\\[\s\S][^"\\]*)*"/g, '""'));

/** The object or list a text is, as JSON and nothing else; null for any other text, and for one with nothing in it. */
export function jsonOf(text: string): object | null {
  const body = FENCED.exec(text)?.[1] ?? text;
  if (!/^\s*[[{]/.test(body) || hasLongNumber(body)) return null;
  try {
    const v: object = JSON.parse(body);
    return Object.keys(v).length ? v : null;
  } catch {
    return null;
  }
}

/** Whether a text cut short looks like the start of JSON. */
export const startsJson = (text: string): boolean => /^\s*(?:```(?:json)?\s*)?[[{]\s*["{[]/.test(text);

/** The object or list that JSON is, one cut short up to where it ends; null for any other text. */
function readJson(json: string): object | null {
  if (!/^\s*[[{]/.test(json) || hasLongNumber(json)) return null;
  // A text is mostly cut within its last value, maybe within an escape of it.
  const open = json.replace(/(?<!\\)((?:\\\\)*)\\(?:u[\da-f]{0,3})?$/i, "$1");
  for (const end of ["", '"}', "}"])
    try {
      return JSON.parse(end ? open + end : json);
    } catch {}
  return null;
}

/** A value to be read: a text as it is, and JSON with texts of several lines in it as its values under their names. */
function laid(value: unknown): string {
  if (typeof value === "string") return value;
  const json = JSON.stringify(value, null, 2);
  if (typeof value !== "object" || value === null || !json.includes("\\n")) return json;
  return Array.isArray(value) ? value.map(laid).join("\n\n") : laidFields(value);
}

function laidFields(of: object): string {
  const shown = Object.entries(of).map(([name, v]) => {
    const value = laid(v);
    const ownLines = value.includes("\n") && (typeof v === "string" || JSON.stringify(v).includes("\\n"));
    return ownLines ? `${name}:\n${value.trimEnd()}\n` : `${name}: ${value}`;
  });
  return shown.join("\n").trimEnd();
}

/** A tool's input to be read: each value as it is under its name, with its own lines, and one alone without. */
export function laidInput(input: string): string {
  const text = textInput(input);
  const given = readJson(text);
  if (!given || Array.isArray(given)) return text;
  const values: unknown[] = Object.values(given);
  if (values.length === 1 && typeof values[0] === "string") return values[0].trimEnd();
  return laidFields(given) || text;
}

/** Where the object or list that a text begins with ends; the text's end for one cut short. */
function jsonEnd(text: string): number {
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === "{" || c === "[") depth++;
    else if ((c === "}" || c === "]") && --depth === 0) return i + 1;
  }
  return text.length;
}

/** What Codex puts before the output of a script. */
const SCRIPT_HEAD = /^Script [^\n]*\n(?:[^\n]*\n){0,3}?Output:\s*/;

/** A tool's answer to be read: the JSON in it laid out, also where a script gave one after another. */
export function laidResult(answer: string): string {
  const head = SCRIPT_HEAD.exec(answer)?.[0] ?? "";
  const shown = [head.trimEnd()];
  let rest = answer.slice(head.length);
  const whole = jsonOf(rest);
  if (whole) return [...shown, laid(whole)].filter(Boolean).join("\n");
  let split = false;
  while (/^\s*[[{]/.test(rest)) {
    rest = rest.trimStart();
    const json = rest.slice(0, jsonEnd(rest));
    const value = readJson(json);
    if (!value) break;
    const lines = json.includes("\\n");
    split ||= lines;
    shown.push(lines ? laid(value) : json);
    rest = rest.slice(json.length);
  }
  return split ? [...shown, rest.trim()].filter(Boolean).join("\n") : answer;
}

/** A text in a script, after what tells a command and the name of something the script keeps from other texts. */
const SCRIPT_TEXT =
  /(?:\b(?<kept>load|store)\(\s*|"?\b(?<cmd>cmd)"?\s*:\s*)?(?:String\.raw)?(?<quoted>"[^"\\]*(?:\\[\s\S][^"\\]*)*"|'[^'\\]*(?:\\[\s\S][^'\\]*)*'|`[^`\\]*(?:\\[\s\S][^`\\]*)*`)/g;

/** What a script of Codex's gives its tools: the commands, or else its other texts; "" for any other text. */
function scriptGives(code: string): string {
  if (!/\btools\.\w+\(|\beval\(load\(/.test(code)) return "";
  const texts = [...code.matchAll(SCRIPT_TEXT)].flatMap(({ groups }) => (groups && !groups.kept ? [groups] : []));
  const cmds = texts.filter((x) => x.cmd);
  return (cmds.length ? cmds : texts)
    .map(({ quoted }) => {
      const text = quoted.slice(1, -1).replace(/\\[nrt]/g, " ");
      return text.replace(/\\([\s\S])/g, "$1").trim();
    })
    .filter(Boolean)
    .join(" · ");
}

function shortLine(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 140 ? `${line.slice(0, 139)}…` : line;
}

/** A tool call's input in a line: its first telling value, or the input itself, shortened. */
export function toolSummary(input: string): string {
  const given = textInput(input);
  let line = scriptGives(given);
  if (line) return shortLine(line);
  try {
    const v: unknown = JSON.parse(given);
    if (isRecord(v)) {
      const key = TOOL_KEYS.find((x) => text(v[x]));
      line = key ? String(v[key]) : JSON.stringify(v);
    } else line = typeof v === "string" ? v : JSON.stringify(v);
  } catch {
    // A cut input is not whole JSON; its first telling value may still be there.
    const m = new RegExp(`"(?:${TOOL_KEYS.join("|")})"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`).exec(given);
    line = m ? m[1].replace(/\\n/g, " ").replace(/\\(.)/g, "$1") : given;
  }
  return shortLine(line);
}
