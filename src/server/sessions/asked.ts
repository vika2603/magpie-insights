// When each question of a session was asked, and where in its conversation: read from the agent's own file, as magpie
// gives a conversation's parts without their times. The parts are counted by the rules magpie makes them by (its
// internal/sessions/content.go). Claude Code's and Codex's files are known, plain or packed as Codex packs its older
// ones; any other gives none. A file is read once, a chunk at a time, and again only when it changed.
import type { Stats } from "node:fs";
import fs from "node:fs";
import fsp from "node:fs/promises";
import zlib from "node:zlib";
import { maskKeys } from "../util.ts";

/** A message of the user's in a session. */
export interface Asked {
  /** When it was sent, ms. */
  time: number;
  /** Its first words, keys masked. */
  text: string;
  /**
   * Its place among the conversation's parts as magpie counts them; a few parts off where magpie counts by other rules,
   * or joins a branch to the session it left, so its words are looked for around it (sessions.ts).
   */
  at: number;
  /**
   * The whole of a message sent while the model worked, which magpie gives no part of the conversation: it came before
   * the part at `at`.
   */
  midTurn?: string;
}

/**
 * Tells which question each request of a session was made for, given oldest first: the last one asked before it, and for
 * a subagent's, which may run on while the user asks something else, the one its first request was made for. -1 for one
 * before the first question.
 */
export function questionFinder(asked: readonly Asked[]): (time: number, subagent: string) => number {
  const started = new Map<string, number>();
  return (time, subagent) => {
    const known = subagent ? started.get(subagent) : undefined;
    const at = known ?? asked.findLastIndex((q) => q.time <= time);
    if (subagent) started.set(subagent, at);
    return at;
  };
}

/** Characters of a question kept. */
export const ASKED_CHARS = 200;
/** Files whose questions are kept, those read longest ago dropped first: more than the sessions of any list. */
const KEPT_FILES = 10_000;
/** The first bytes of a file packed with Zstandard. */
const ZSTD = 0xfd2fb528;

const NEWLINE = 10;

type Json = Record<string, unknown>;
const record = (v: unknown): Json => (v && typeof v === "object" ? (v as Json) : {});
const list = (v: unknown): Json[] => (Array.isArray(v) ? v.map(record) : []);
const text = (v: unknown): string => (typeof v === "string" ? v : "");
const texts = (v: unknown): string =>
  list(v)
    .map((b) => text(b.text))
    .join("\n");

/** The marks Claude Code puts around pasted text, and Codex around an image. */
const MARKS = /<\/?(?:pasted_content|image)\b[^>]*>/g;
/** A command of the user's that Claude Code put a prompt in place of: its name and arguments. */
const COMMAND =
  /^\s*<command-message>[^<]*<\/command-message>\s*<command-name>([^<]*)<\/command-name>(?:\s*<command-args>([^<]*))?/;

/** What the user wrote in a message, without the marks the agent put in it. */
export function ownWords(said: string): string {
  const command = COMMAND.exec(said);
  return (command ? `${command[1]} ${command[2] ?? ""}` : said.replace(MARKS, "")).trim();
}

/** Takes a file's lines in order, counting the conversation's parts and noting the questions among them. */
class Outline {
  private readonly noted: Asked[] = [];
  private parts = 0;

  /** Counts the part that says `said`, when it says anything; a question when `mine`, the user's words in it, are any. */
  part(said: string, mine = "", time: unknown = ""): void {
    if (/\S/.test(said)) this.note(mine, time, this.parts++);
  }

  /** Notes a message sent while the model worked. */
  midTurn(said: string, time: unknown): void {
    this.note(said, time, this.parts, { midTurn: ownWords(said) });
  }

  private note(mine: string, time: unknown, at: number, more: Pick<Asked, "midTurn"> = {}): void {
    const words = ownWords(mine);
    const t = Date.parse(text(time));
    if (!words || !Number.isFinite(t)) return;
    const start = maskKeys(words.slice(0, 2 * ASKED_CHARS))
      .trim()
      .slice(0, ASKED_CHARS);
    this.noted.push({ time: t, text: start, at, ...more });
  }

  /** The questions, oldest first; one sent while the model worked, once a part follows it. */
  asked(): Asked[] {
    // A resumed session's file may begin with lines copied from the one before it.
    return this.noted.filter((q) => q.at < this.parts).sort((a, b) => a.time - b.time || a.at - b.at);
  }
}

/** What Claude Code writes in the user's place. */
const CLAUDE_WROTE = /^\s*(?:<(?!command-message>)[a-z]+[-_][a-z_-]+>|\[Request interrupted)/;

/** The types of the lines read, as they are written. */
const CLAUDE_LINES = ["user", "assistant", "queued_command"].map((x) => `"type":"${x}"`);

function claudeLine(line: Buffer, out: Outline): void {
  if (!CLAUDE_LINES.some((x) => line.includes(x))) return;
  const j = parse(line);
  if (j.type === "attachment") {
    const said = claudeQueued(j);
    if (said) out.midTurn(said, j.timestamp);
    return;
  }
  if (j.type !== "assistant" && (j.type !== "user" || j.isMeta)) return;
  const { content } = record(j.message);
  const mine = j.type === "user" && !j.isCompactSummary && !j.isSidechain;
  for (const b of typeof content === "string" ? [{ type: "text", text: content }] : list(content)) {
    const said = claudeSaid(b);
    out.part(said, mine && b.type === "text" && !CLAUDE_WROTE.test(said) ? said : "", j.timestamp);
  }
}

/** What the user sent while the model worked, which it was given between two steps; "" for what the agent sent itself. */
function claudeQueued({ attachment, isSidechain }: Json): string {
  const a = record(attachment);
  if (a.type !== "queued_command" || a.commandMode !== "prompt" || a.isMeta || isSidechain) return "";
  const said = typeof a.prompt === "string" ? a.prompt : texts(a.prompt);
  const { kind = "human" } = record(a.origin);
  return kind === "human" && !CLAUDE_WROTE.test(said) ? said : "";
}

/** What a block says; one of a kind magpie does not show says nothing. */
function claudeSaid(b: Json): string {
  switch (b.type) {
    case "text":
      return text(b.text);
    case "thinking":
      return text(b.thinking);
    case "tool_use":
      return "input" in b ? "{}" : "";
    case "tool_result":
      // A tool search's result names tools, and has neither.
      return Array.isArray(b.content) ? list(b.content).map(claudeSaid).join("\n") : text(b.content);
    case "image":
      return "[image]";
    default:
      return "";
  }
}

/** What Codex writes in the user's place: where it runs, the folder's instructions, a turn's end. */
const CODEX_WROTE = /^\s*(?:<[a-z_]+>|# AGENTS\.md)/;

function codexLine(line: Buffer, out: Outline): void {
  if (!line.includes('"type":"response_item"')) return;
  const j = parse(line);
  const p = record(j.payload);
  const mine = p.type === "message" && p.role === "user";
  const own = mine ? list(p.content).filter((b) => !CODEX_WROTE.test(text(b.text))) : [];
  out.part(codexSaid(p), texts(own), j.timestamp);
}

function codexSaid(p: Json): string {
  switch (p.type) {
    case "message":
      return p.role === "user" || p.role === "assistant" ? texts(p.content) : "";
    case "reasoning":
    case "magpie_reasoning":
      return texts(p.summary);
    case "function_call":
      return text(p.arguments);
    case "custom_tool_call":
      return text(p.input);
    case "local_shell_call":
      return String(record(p.action).command ?? "");
    case "function_call_output":
    case "custom_tool_call_output":
      return typeof p.output === "object" && p.output ? "{}" : text(p.output);
    default:
      return "";
  }
}

function parse(line: Buffer): Json {
  try {
    return record(JSON.parse(line.toString("utf8")));
  } catch {
    // The last line of a session still going may not be whole.
    return {};
  }
}

const LINES: Record<string, (line: Buffer, out: Outline) => void> = {
  claude: claudeLine,
  "claude-desktop": claudeLine,
  codex: codexLine,
};

/** Bytes of a file read at once. */
const CHUNK = 1 << 20;

/**
 * The bytes of a file, unpacked where it is packed, a chunk at a time. A plain file's chunks share one buffer, as Bun
 * is slow to give back the memory of many: a chunk is valid until the next is asked for.
 */
async function* chunksOf(file: string): AsyncGenerator<Buffer> {
  const fh = await fsp.open(file, "r");
  try {
    const buf = Buffer.allocUnsafe(CHUNK);
    let { bytesRead } = await fh.read(buf, 0, CHUNK, 0);
    if (bytesRead >= 4 && buf.readUInt32LE(0) === ZSTD) {
      const raw = fs.createReadStream(file, { highWaterMark: CHUNK });
      const unpacked = zlib.createZstdDecompress();
      // A stream's error ends the loop over what it feeds only when it is passed on.
      raw.on("error", (e) => unpacked.destroy(e));
      try {
        yield* raw.pipe(unpacked) as AsyncIterable<Buffer>;
      } finally {
        raw.destroy();
      }
      return;
    }
    for (let at = 0; bytesRead > 0; { bytesRead } = await fh.read(buf, 0, CHUNK, at)) {
      at += bytesRead;
      yield buf.subarray(0, bytesRead);
    }
  } finally {
    await fh.close();
  }
}

async function readAsked(file: string, take: (line: Buffer, out: Outline) => void): Promise<Asked[]> {
  const out = new Outline();
  let rest: Buffer[] = [];
  for await (const chunk of chunksOf(file)) {
    let i = 0;
    for (let nl = chunk.indexOf(NEWLINE); nl !== -1; nl = chunk.indexOf(NEWLINE, i)) {
      const end = chunk.subarray(i, nl);
      take(rest.length ? Buffer.concat([...rest, end]) : end, out);
      rest = [];
      i = nl + 1;
    }
    if (i < chunk.length) rest.push(Buffer.from(chunk.subarray(i)));
  }
  if (rest.length) take(Buffer.concat(rest), out);
  return out.asked();
}

/** Reads the questions of an agent's file; none where the agent's files are not known or the file cannot be read. */
export type AskedReader = (agent: string, file: string) => Promise<Asked[]>;

export function createAskedReader(): AskedReader {
  const kept = new Map<string, { size: number; mtimeMs: number; asked: Promise<Asked[]> }>();
  return async (agent, file) => {
    const take = LINES[agent];
    if (!take || !file) return [];
    let st: Stats;
    try {
      st = await fsp.stat(file);
    } catch {
      return [];
    }
    let known = kept.get(file);
    if (known?.size !== st.size || known.mtimeMs !== st.mtimeMs)
      known = { size: st.size, mtimeMs: st.mtimeMs, asked: readAsked(file, take).catch(() => []) };
    kept.delete(file);
    kept.set(file, known);
    if (kept.size > KEPT_FILES) for (const old of [...kept.keys()].slice(0, kept.size - KEPT_FILES)) kept.delete(old);
    return known.asked;
  };
}
