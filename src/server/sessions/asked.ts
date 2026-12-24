// When each question of a session was asked, and where in its conversation: read from the agent's own file, as magpie
// gives a conversation's parts without their times. Claude Code's and Codex's files are known, plain or packed as
// Codex packs its older ones; any other gives none. A file is read once, a chunk at a time, and again only when it
// changed.
import type { Stats } from "node:fs";
import fs from "node:fs";
import fsp from "node:fs/promises";
import type { Readable } from "node:stream";
import zlib from "node:zlib";
import { maskKeys } from "../util.ts";

/** A message of the user's in a session. */
export interface Asked {
  /** When it was sent, ms. */
  time: number;
  /** Its first words, keys masked. */
  text: string;
  /**
   * Its place among the conversation's parts as magpie counts them. The count here follows magpie's and may be a few
   * parts off, so the message is looked for around it (sessions.ts).
   */
  at: number;
}

/** Characters of a question kept. */
export const ASKED_CHARS = 200;
/** Files whose questions are kept, those read longest ago dropped first. */
const KEPT_FILES = 32;
/** Bytes of a line's start that name its kind in a Codex file. */
const HEAD_BYTES = 400;
/** The first bytes of a file packed with Zstandard. */
const ZSTD = 0xfd2fb528;

const NEWLINE = 10;
/** The marks Claude Code puts around pasted text, which magpie leaves out. */
const PASTED = /<\/?pasted_content[^>]*>/g;

type Json = Record<string, unknown>;
const record = (v: unknown): Json => (v && typeof v === "object" ? (v as Json) : {});
const list = (v: unknown): Json[] => (Array.isArray(v) ? v.map(record) : []);
const text = (v: unknown): string => (typeof v === "string" ? v : "");

/** Takes a file's lines in order, counting the conversation's parts and noting the questions among them. */
class Outline {
  readonly asked: Asked[] = [];
  private parts = 0;

  /** Counts one part, a question when `said` is the user's own words, sent at `time`. */
  part(sent = "", time = ""): void {
    const at = this.parts++;
    const t = Date.parse(time);
    const said = sent
      .slice(0, 4 * ASKED_CHARS)
      .replace(PASTED, "")
      .trim();
    if (!said || !Number.isFinite(t)) return;
    this.asked.push({
      time: t,
      text: maskKeys(said.slice(0, 2 * ASKED_CHARS))
        .trim()
        .slice(0, ASKED_CHARS),
      at,
    });
  }
}

/** Messages Claude Code writes in the user's place. */
const NOT_ASKED = /^\s*(?:<[a-z]+[-_][a-z_-]+>|\[Request interrupted)/;

function claudeLine(line: Buffer, out: Outline): void {
  const user = line.includes('"type":"user"');
  if (!user && !line.includes('"type":"assistant"')) return;
  const j = parse(line);
  if ((j.type !== "user" && j.type !== "assistant") || j.isMeta || j.isSidechain) return;
  const { content } = record(j.message);
  const mine = j.type === "user" && !j.isCompactSummary;
  for (const b of typeof content === "string" ? [{ type: "text", text: content }] : list(content)) {
    if (b.type === "text" || b.type === "thinking") {
      const said = text(b.type === "text" ? b.text : (b as Json).thinking);
      if (said.trim()) out.part(mine && !NOT_ASKED.test(said) ? said : "", text(j.timestamp));
    } else if (!onlyReferences(b)) out.part();
  }
}

/** A tool search's result, which names tools and has nothing magpie shows. */
const onlyReferences = (b: Json): boolean =>
  b.type === "tool_result" && Array.isArray(b.content) && list(b.content).every((x) => x.type === "tool_reference");

/** What Codex writes in the user's place: where it runs, the folder's instructions, and the marks around an image. */
const CODEX_CONTEXT = /^\s*(?:<[a-z_]+>|<\/?image[ >]|# AGENTS\.md)/;
const CODEX_ITEM = /"type":"response_item","payload":\{(?:"id":"[^"]*",)?"type":"([a-z_]+)"/;
const CODEX_ROLE = /^(?:,"(?:id|status|phase)":"[^"]*")*,"role":"([a-z]+)"/;

function codexLine(line: Buffer, out: Outline): void {
  const head = line.toString("latin1", 0, HEAD_BYTES);
  const m = CODEX_ITEM.exec(head);
  if (!m) return;
  const kind = m[1];
  const role = CODEX_ROLE.exec(head.slice(m.index + m[0].length))?.[1];
  if (kind === "message" && role === "user") {
    const j = parse(line);
    const said = list(record(j.payload).content)
      .map((b) => text(b.text))
      .filter((x) => x && !CODEX_CONTEXT.test(x))
      .join("\n");
    out.part(said, text(j.timestamp));
  } else if (kind === "reasoning") {
    if (!line.includes('"summary":[]')) out.part();
  } else if (kind.endsWith("_call") || kind.endsWith("_output") || (kind === "message" && role === "assistant"))
    out.part();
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

async function packed(file: string): Promise<boolean> {
  const fh = await fsp.open(file, "r");
  try {
    const b = Buffer.alloc(4);
    return (await fh.read(b, 0, 4, 0)).bytesRead === 4 && b.readUInt32LE(0) === ZSTD;
  } finally {
    await fh.close();
  }
}

async function readAsked(file: string, take: (line: Buffer, out: Outline) => void): Promise<Asked[]> {
  const out = new Outline();
  const raw = fs.createReadStream(file, { highWaterMark: 1 << 20 });
  const unpacked = (await packed(file)) ? zlib.createZstdDecompress() : null;
  // A stream's error ends the loop over what it feeds only when it is passed on.
  if (unpacked) raw.on("error", (e) => unpacked.destroy(e));
  const from: Readable = unpacked ? raw.pipe(unpacked) : raw;
  let rest: Buffer[] = [];
  try {
    for await (const chunk of from as AsyncIterable<Buffer>) {
      let i = 0;
      for (let nl = chunk.indexOf(NEWLINE); nl !== -1; nl = chunk.indexOf(NEWLINE, i)) {
        const end = chunk.subarray(i, nl);
        take(rest.length ? Buffer.concat([...rest, end]) : end, out);
        rest = [];
        i = nl + 1;
      }
      if (i < chunk.length) rest.push(chunk.subarray(i));
    }
    if (rest.length) take(Buffer.concat(rest), out);
  } finally {
    raw.destroy();
  }
  // A resumed session's file may begin with lines copied from the one before it.
  return out.asked.sort((a, b) => a.time - b.time || a.at - b.at);
}

/** Reads the questions of an agent's file; none where the agent's files are not known or the file cannot be read. */
export function createAskedReader(): (agent: string, file: string) => Promise<Asked[]> {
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
