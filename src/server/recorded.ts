// One request of magpie's recordings of the gateway's conversations, as src/server/sessions.ts reads it: a JSON line
// with the request's session, time, model, status and stop reason, and the parts of its input and output. A line up to
// PARSE_BYTES is parsed whole. A longer one is read a chunk at a time and keeps at most `keepChars` characters of
// each text and `keepBytes` of texts in all, so that no line, however long, decides the service's memory; the parts
// past those are counted and left for later reads. magpie writes a request's input before its output.
import type fsp from "node:fs/promises";
import { isRecord } from "./util.ts";

/** A longer line is read a chunk at a time. */
export const PARSE_BYTES = 4 << 20;
const CHUNK_BYTES = 1 << 20;

/** A part of a recorded request as read. */
export interface RawPart {
  /** Its place among the request's parts: the input's, then the output's. */
  index: number;
  /** Whether it has a kind and a text, as a part must. */
  ok: boolean;
  /** Whether it is of the output, the model's. */
  output: boolean;
  role: string;
  kind: string;
  name: string;
  model: string;
  text: string;
  /** Characters of the text the reader left out. */
  left: number;
  /** Characters the recorder never kept (the part's `cut`). */
  gone: number;
}

/** A part's kind and size, for every part, read or not. */
export interface PartShape {
  kind: string;
  chars: number;
  output: boolean;
  /** For a context of a long line: its length and a hash of all of its text. */
  sig?: string;
}

export interface RawRecord {
  session: string;
  time: string;
  model: string;
  status: number;
  /** What magpie takes a request the agent made for itself for, such as a title; "" for one of the conversation. */
  kind: string;
  /** The stop reason, when the line notes one; "" when it does not. */
  stop: string;
  /** Whether the recorder cut the request (its `cut`). */
  cut: boolean;
  /** Parts besides the system's that stand before the request's own question, where it was cut; 0 where not told. */
  history: number;
  /** The parts read: all of them, or those of a long line asked for that fit. */
  parts: RawPart[];
  shape: PartShape[];
  /** Parts of a long line after `parts` left unread for their size: from part `index` on. */
  unread: { index: number; count: number; role: string } | null;
  /** Whether the line was read a chunk at a time. */
  streamed: boolean;
}

export interface ReadOptions {
  /** The first part to keep; those before it are only counted. */
  from?: number;
  /** The one part to keep. */
  only?: number;
  /** Characters of each text kept. */
  keepChars: number;
  /** Bytes of texts kept in all, past which parts are only counted. */
  keepBytes: number;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** A request parsed whole: all its parts with their texts whole. */
export function recordOf(v: unknown): RawRecord | null {
  if (!isRecord(v)) return null;
  const input = Array.isArray(v.input) ? v.input.filter(isRecord) : [];
  const output = Array.isArray(v.output) ? v.output.filter(isRecord) : [];
  const parts = [...input, ...output].map(
    (p, index): RawPart => ({
      index,
      ok: typeof p.text === "string" && typeof p.kind === "string",
      output: index >= input.length,
      role: str(p.role),
      kind: str(p.kind),
      name: str(p.name),
      model: str(p.model),
      text: str(p.text),
      left: 0,
      gone: typeof p.cut === "number" && Number.isFinite(p.cut) ? p.cut : 0,
    }),
  );
  return {
    session: str(v.session),
    time: str(v.time),
    model: str(v.model),
    status: typeof v.status === "number" ? v.status : 0,
    kind: str(v.kind),
    stop: str(v.stop),
    cut: v.cut === true,
    history: typeof v.history === "number" ? v.history : 0,
    parts,
    shape: parts.map((p) => ({ kind: p.kind, chars: p.text.length, output: p.output })),
    unread: null,
    streamed: false,
  };
}

/** The JSON object of bytes [start, end) of `fh`, parsed whole; null when it is not one. */
async function parseLine(fh: fsp.FileHandle, start: number, end: number): Promise<RawRecord | null> {
  const buf = Buffer.alloc(end - start);
  const { bytesRead } = await fh.read(buf, 0, buf.length, start);
  try {
    return recordOf(JSON.parse(buf.subarray(0, bytesRead).toString("utf8")));
  } catch {
    return null;
  }
}

/** The request on bytes [start, end) of `fh`: parsed whole when short enough, else read a chunk at a time. */
export function readRecord(fh: fsp.FileHandle, start: number, end: number, o: ReadOptions): Promise<RawRecord | null> {
  return end - start <= PARSE_BYTES ? parseLine(fh, start, end) : streamRecord(fh, start, end, o);
}

/** Bytes at each end of a line in which its stop reason is looked for. */
const STOP_BYTES = 4096;
/** A field `stop` outside any string: one inside a text has its quotes escaped. */
const STOP_FIELD = /"stop":"((?:[^"\\]|\\.){0,200})"/;

/**
 * The stop reason of the request on bytes [start, end) of `fh`, looked for in the line's first and last STOP_BYTES
 * only, where a request's own fields are written, before its parts or after them; "" when neither holds one.
 */
export async function readStop(fh: fsp.FileHandle, start: number, end: number): Promise<string> {
  const ends =
    end - start <= 2 * STOP_BYTES
      ? [[start, end]]
      : [
          [start, start + STOP_BYTES],
          [end - STOP_BYTES, end],
        ];
  for (const [a, b] of ends) {
    const buf = Buffer.alloc(b - a);
    const { bytesRead } = await fh.read(buf, 0, buf.length, a);
    const m = STOP_FIELD.exec(buf.subarray(0, bytesRead).toString("utf8"));
    if (m) return decode(Buffer.from(m[1]));
  }
  return "";
}

/** A JSON string's raw bytes as text; "" when they are not whole. */
function decode(bytes: Buffer): string {
  try {
    const v: unknown = JSON.parse(`"${bytes.toString("utf8")}"`);
    return typeof v === "string" ? v : "";
  } catch {
    return "";
  }
}

interface Frame {
  array: boolean;
  role: "top" | "parts" | "part" | "other";
  key: string;
  expectKey: boolean;
  input: boolean;
}

interface StreamPart {
  index: number;
  input: boolean;
  keep: boolean;
  role: string;
  kind: string;
  name: string;
  model: string;
  gone: number;
  textStart: number;
  textKeepEnd: number;
  chars: number;
  hash: number;
  hasText: boolean;
}

const SMALL_KEYS = new Set(["role", "kind", "name", "model", "session", "time", "stop"]);
/** Bytes of a short field's value kept; a longer one is cut there. */
const SMALL_BYTES = 512;

/**
 * Reads the request a chunk at a time, keeping its top-level fields and each part's role, kind, name and model as it
 * goes, and only the place of each text; the texts of the parts kept are read after, up to `keepChars` each. Every
 * text is counted and hashed whole.
 */
async function streamRecord(fh: fsp.FileHandle, start: number, end: number, o: ReadOptions): Promise<RawRecord | null> {
  const from = o.from ?? 0;
  const stack: Frame[] = [];
  const parts: StreamPart[] = [];
  const top: Record<string, string | number | boolean> = {};
  let part: StreamPart | null = null;
  let keptBytes = 0;
  let closed = false;
  // A string being read: a key, a short value kept whole, a text counted, or anything else skipped.
  let inString = false;
  let target: "key" | "small" | "text" | "skip" = "skip";
  let escaping = 0;
  let small: number[] = [];
  let scalar = "";
  const buf = Buffer.allocUnsafe(CHUNK_BYTES);

  const valueDone = (value: string | number | boolean) => {
    const f = stack[stack.length - 1];
    if (!f || f.array) return;
    if (f.role === "top") top[f.key] = value;
    else if (f.role === "part" && part) {
      if (f.key === "cut" && typeof value === "number") part.gone = value;
      else if (
        typeof value === "string" &&
        (f.key === "role" || f.key === "kind" || f.key === "name" || f.key === "model")
      )
        part[f.key] = value;
    }
  };
  const scalarDone = () => {
    if (!scalar) return;
    if (scalar === "true" || scalar === "false") valueDone(scalar === "true");
    else if (scalar !== "null") {
      const n = Number(scalar);
      if (Number.isFinite(n)) valueDone(n);
    }
    scalar = "";
  };

  for (let pos = start; pos < end && !closed; ) {
    const { bytesRead } = await fh.read(buf, 0, Math.min(CHUNK_BYTES, end - pos), pos);
    if (!bytesRead) break;
    for (let i = 0; i < bytesRead; i++) {
      if (inString && target === "text" && escaping === 0 && part) {
        // Most of a long line is text: its plain bytes are counted up to the next quote or backslash in one pass, and
        // hashed only for a context (or a part whose kind is not known yet).
        const p = part;
        const hash = p.kind === "" || p.kind === "context";
        let j = i;
        for (; j < bytesRead; j++) {
          const c = buf[j];
          if (c === 0x22 || c === 0x5c) break;
          if ((c & 0xc0) !== 0x80) {
            if (p.keep && p.textKeepEnd < 0 && p.chars >= o.keepChars) p.textKeepEnd = pos + j;
            p.chars += c >= 0xf0 ? 2 : 1;
          }
          if (hash) p.hash = Math.imul(p.hash ^ c, 16777619) >>> 0;
        }
        if (j === bytesRead) break;
        i = j;
      }
      const b = buf[i];
      const at = pos + i;
      if (inString) {
        if (escaping > 0) {
          escaping = escaping === 1 && b === 0x75 ? 5 : escaping - 1;
          if (escaping === 1) escaping = 0;
        } else if (b === 0x22) {
          inString = false;
          if (target === "key") {
            const f = stack[stack.length - 1];
            if (f) f.key = Buffer.from(small).toString("utf8");
          } else if (target === "small") valueDone(decode(Buffer.from(small)));
          else if (target === "text" && part) {
            part.hasText = true;
            if (part.textKeepEnd < 0) part.textKeepEnd = at;
          }
          continue;
        } else if (b < 0x80 || b >= 0xc0) {
          // A character starts here: one UTF-16 unit, or two for a 4-byte sequence, as a string's length counts.
          if (target === "text" && part) {
            if (part.keep && part.textKeepEnd < 0 && part.chars >= o.keepChars) part.textKeepEnd = at;
            part.chars += b >= 0xf0 ? 2 : 1;
          }
          if (b === 0x5c) escaping = 1;
        }
        if (target === "text" && part) part.hash = Math.imul(part.hash ^ b, 16777619) >>> 0;
        else if ((target === "key" || target === "small") && small.length < SMALL_BYTES) small.push(b);
        continue;
      }
      if (b === 0x20 || b === 0x0a || b === 0x0d || b === 0x09) {
        scalarDone();
        continue;
      }
      const f = stack[stack.length - 1];
      if (b === 0x22) {
        inString = true;
        small = [];
        if (f && !f.array && f.expectKey) target = "key";
        else if (f?.role === "part" && f.key === "text" && part) {
          target = "text";
          part.textStart = at + 1;
          part.textKeepEnd = -1;
          part.chars = 0;
          part.hash = 2166136261;
        } else if ((f?.role === "top" || f?.role === "part") && SMALL_KEYS.has(f.key)) target = "small";
        else target = "skip";
      } else if (b === 0x7b || b === 0x5b) {
        scalarDone();
        const array = b === 0x5b;
        let role: Frame["role"] = "other";
        let input = false;
        if (!f) role = array ? "other" : "top";
        else if (array && f.role === "top" && (f.key === "input" || f.key === "output")) {
          role = "parts";
          input = f.key === "input";
        } else if (!array && f.role === "parts") {
          role = "part";
          const index = parts.length;
          const keep = o.only !== undefined ? index === o.only : index >= from && keptBytes < o.keepBytes;
          part = {
            index,
            input: f.input,
            keep,
            role: "",
            kind: "",
            name: "",
            model: "",
            gone: 0,
            textStart: -1,
            textKeepEnd: -1,
            chars: 0,
            hash: 2166136261,
            hasText: false,
          };
          parts.push(part);
        }
        stack.push({ array, role, key: "", expectKey: !array, input });
      } else if (b === 0x7d || b === 0x5d) {
        scalarDone();
        const done = stack.pop();
        if (done?.role === "part" && part) {
          if (part.keep && part.hasText) keptBytes += part.textKeepEnd - part.textStart;
          part = null;
        }
        if (done?.role === "top") closed = true;
      } else if (b === 0x3a) {
        if (f) f.expectKey = false;
      } else if (b === 0x2c) {
        scalarDone();
        if (f && !f.array) f.expectKey = true;
      } else if (scalar.length < 40) scalar += String.fromCharCode(b);
    }
    pos += bytesRead;
  }
  if (!closed) return null;

  const read: RawPart[] = [];
  let unread: RawRecord["unread"] = null;
  for (const p of parts) {
    const wanted = o.only !== undefined ? p.index === o.only : p.index >= from;
    if (!wanted) continue;
    if (!p.keep) {
      if (o.only === undefined) {
        unread ??= { index: p.index, count: 0, role: p.role };
        unread.count++;
      }
      continue;
    }
    let text = "";
    if (p.hasText && p.textKeepEnd > p.textStart) {
      const bytes = Buffer.alloc(p.textKeepEnd - p.textStart);
      await fh.read(bytes, 0, bytes.length, p.textStart);
      text = decode(bytes);
    }
    read.push({
      index: p.index,
      ok: p.hasText && Boolean(p.kind),
      output: !p.input,
      role: p.role,
      kind: p.kind,
      name: p.name,
      model: p.model,
      text,
      left: Math.max(0, p.chars - text.length),
      gone: p.gone,
    });
  }
  return {
    session: typeof top.session === "string" ? top.session : "",
    time: typeof top.time === "string" ? top.time : "",
    model: typeof top.model === "string" ? top.model : "",
    status: typeof top.status === "number" ? top.status : 0,
    kind: typeof top.kind === "string" ? top.kind : "",
    stop: typeof top.stop === "string" ? top.stop : "",
    cut: top.cut === true,
    history: typeof top.history === "number" ? top.history : 0,
    parts: read,
    shape: parts.map((p) => ({
      kind: p.kind,
      chars: p.chars,
      output: !p.input,
      ...(p.kind === "context" ? { sig: `${p.chars}:${p.hash.toString(36)}` } : {}),
    })),
    unread,
    streamed: true,
  };
}
