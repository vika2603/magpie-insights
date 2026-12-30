// Which lines of magpie's recordings of the gateway's conversations hold a session's requests, and whether magpie
// records them. magpie writes them as `<UTC day>/<folder>/turns.jsonl` beside its settings (sessions.ts).
import type { Stats } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { utcDay } from "../shared/days.ts";
import { readRecord } from "./recorded.ts";

/** One recorded request: its line in a file of a day folder. */
export interface LineRef {
  file: string;
  start: number;
  end: number;
  time: number;
  /** The model the request named, as the line's start has it; "" when it does not. */
  model: string;
}

/** The lines of a file, in their order, each with its session. */
export interface RecordedFile {
  file: string;
  lines: (LineRef & { session: string })[];
}

interface FileIndex {
  size: number;
  mtimeMs: number;
  /** Bytes indexed: the end of the last whole line. */
  end: number;
  /** Session → start, end, time and model (RecordingIndex.models) of each of its lines, flat. */
  sessions: Map<string, number[]>;
  lines: number;
}

/** Bytes of a line's start in which its session and time are looked for. */
const HEAD_BYTES = 4096;
const CHUNK_BYTES = 1 << 20;
const SESSION_FIELD = /"session":"((?:[^"\\]|\\.)*)"/;
const TIME_FIELD = /"time":"([^"\\]*)"/;
const MODEL_FIELD = /"model":"((?:[^"\\]|\\.)*)"/;
/** Numbers the index holds per line. */
const FIELDS = 4;
/** Models the index names; a line of any further one is indexed without its model. */
const MAX_MODELS = 10_000;

const jsonString = (v: string | undefined): string | undefined => {
  if (v === undefined) return undefined;
  try {
    return JSON.parse(`"${v}"`);
  } catch {
    return undefined;
  }
};

/** Days whose files are kept as last looked at (RecordingIndex.filesOf). */
const DAYS_KEPT = 4;

/** Day folders are named by UTC date. */
const DAY = /^\d{4}-\d\d-\d\d$/;

/**
 * Which lines of magpie's recordings are whose. Each file is read once, a chunk at a time, for the session and time
 * at the start of each line; a file that grows (today's) is read on from where the last read ended. The index holds
 * four numbers per line, for `maxLines` lines at most, the files used longest ago dropped first. One file is indexed
 * by one caller at a time: a caller that comes while it is read waits, then finds it read.
 */
export class RecordingIndex {
  readonly dir: string;
  private readonly maxLines: number;
  private readonly files = new Map<string, FileIndex>();
  private readonly busy = new Map<string, Promise<unknown>>();
  private lines = 0;
  private readonly models: string[] = [];
  private readonly modelIds = new Map<string, number>();
  private readonly looked = new Map<string, { at: number; files: { file: string; idx: FileIndex }[] }>();
  /** Bytes read from the files so far. */
  bytesRead = 0;

  constructor(dir: string, maxLines = 300_000) {
    this.dir = dir;
    this.maxLines = maxLines;
  }

  /** Lines the index holds, over all files. */
  get size(): number {
    return this.lines;
  }

  /**
   * The files of a day, each indexed to its end. A caller that reads for many sessions one after another takes them as
   * they were up to `maxAge` ms ago, as looking at a few thousand files takes a moment.
   */
  private async filesOf(day: string, maxAge: number): Promise<{ file: string; idx: FileIndex }[]> {
    const had = this.looked.get(day);
    const at = Date.now();
    if (had && at - had.at < maxAge) return had.files;
    const files: { file: string; idx: FileIndex }[] = [];
    let names: string[];
    try {
      names = await fsp.readdir(path.join(this.dir, day));
    } catch {
      return files;
    }
    for (const name of names.sort()) {
      const file = path.join(this.dir, day, name, "turns.jsonl");
      const idx = await this.indexOf(file);
      if (idx) files.push({ file, idx });
    }
    this.looked.delete(day);
    this.looked.set(day, { at, files });
    for (const old of [...this.looked.keys()].slice(0, Math.max(0, this.looked.size - DAYS_KEPT)))
      this.looked.delete(old);
    return files;
  }

  /** The lines of every session recorded from `from` to `to`, oldest first; `maxAge` as filesOf takes it. */
  async linesIn(from: number, to: number, maxAge = 0): Promise<(LineRef & { session: string })[]> {
    const out: (LineRef & { session: string })[] = [];
    for (const day of new Set([utcDay(from), utcDay(to)]))
      for (const { file, idx } of await this.filesOf(day, maxAge))
        for (const [session, refs] of idx.sessions)
          for (let k = 0; k < refs.length; k += FIELDS)
            if (refs[k + 2] >= from && refs[k + 2] <= to) out.push({ ...this.lineAt(file, refs, k), session });
    return out.sort((a, b) => a.time - b.time);
  }

  /** Every file recorded, the newest day's last. */
  async recorded(): Promise<RecordedFile[]> {
    const days = (await fsp.readdir(this.dir).catch(() => [])).filter((x) => DAY.test(x)).sort();
    const out: RecordedFile[] = [];
    for (const day of days)
      for (const { file, idx } of await this.filesOf(day, 0)) {
        const lines = [...idx.sessions].flatMap(([session, refs]) =>
          Array.from({ length: refs.length / FIELDS }, (_, k) => ({ ...this.lineAt(file, refs, k * FIELDS), session })),
        );
        out.push({ file, lines: lines.sort((a, b) => a.start - b.start) });
      }
    return out;
  }

  private lineAt(file: string, refs: readonly number[], k: number): LineRef {
    return { file, start: refs[k], end: refs[k + 1], time: refs[k + 2], model: this.models[refs[k + 3]] ?? "" };
  }

  /** The lines of session `id` in the day folders of the times `times`, oldest first; `maxAge` as filesOf takes it. */
  async linesOf(id: string, times: readonly number[], maxAge = 0): Promise<LineRef[]> {
    const days = new Set<string>();
    // A request may be recorded a moment before the ledger's time for it, across midnight.
    for (const x of times) for (const d of [x - 120_000, x, x + 120_000]) days.add(utcDay(d));
    const out: LineRef[] = [];
    for (const day of [...days].sort())
      for (const { file, idx } of await this.filesOf(day, maxAge)) {
        const refs = idx.sessions.get(id) ?? [];
        for (let k = 0; k < refs.length; k += FIELDS) out.push(this.lineAt(file, refs, k));
      }
    return out.sort((a, b) => a.time - b.time || a.file.localeCompare(b.file) || a.start - b.start);
  }

  private indexOf(file: string): Promise<FileIndex | null> {
    const prev = this.busy.get(file);
    const run = prev ? prev.then(() => this.indexNow(file)) : this.indexNow(file);
    const settled = run.catch(() => null);
    this.busy.set(file, settled);
    void settled.then(() => {
      if (this.busy.get(file) === settled) this.busy.delete(file);
    });
    return run;
  }

  private async indexNow(file: string): Promise<FileIndex | null> {
    let st: Stats;
    try {
      st = await fsp.stat(file);
    } catch {
      this.forget(file);
      return null;
    }
    let idx = this.files.get(file);
    if (idx && idx.size === st.size && idx.mtimeMs === st.mtimeMs) {
      this.files.delete(file);
      this.files.set(file, idx);
      return idx;
    }
    await using fh = await fsp.open(file, "r").catch(() => null);
    if (!fh) {
      this.forget(file);
      return null;
    }
    // A file only grows while it is recorded: a larger one is read on from the last whole line, as long as that
    // line still ends there. Anything else is read again from the start.
    if (idx && (st.size <= idx.size || !(await endsLine(fh, idx.end)))) idx = undefined;
    // Out of the index while it is read, so that files dropped meanwhile for other files' lines count right.
    this.forget(file);
    idx ??= { size: 0, mtimeMs: 0, end: 0, sessions: new Map(), lines: 0 };
    await this.scan(fh, idx, st.size);
    idx.size = st.size;
    idx.mtimeMs = st.mtimeMs;
    this.files.set(file, idx);
    this.lines += idx.lines;
    for (const [name, old] of this.files) {
      if (this.lines <= this.maxLines || old === idx) break;
      this.forget(name);
    }
    return idx;
  }

  private forget(file: string): void {
    const idx = this.files.get(file);
    if (!idx) return;
    this.lines -= idx.lines;
    this.files.delete(file);
  }

  /** Reads `fh` from `idx.end` up to `size` a chunk at a time and notes each whole line's session. */
  private async scan(fh: fsp.FileHandle, idx: FileIndex, size: number): Promise<void> {
    const buf = Buffer.allocUnsafe(CHUNK_BYTES);
    let pos = idx.end;
    let lineStart = idx.end;
    // The start of a line begun in an earlier chunk.
    let head: Buffer | null = null;
    while (pos < size) {
      const { bytesRead } = await fh.read(buf, 0, Math.min(CHUNK_BYTES, size - pos), pos);
      if (!bytesRead) break;
      this.bytesRead += bytesRead;
      const view = buf.subarray(0, bytesRead);
      let i = 0;
      while (i < bytesRead) {
        const nl = view.indexOf(10, i);
        const stop = nl === -1 ? bytesRead : nl;
        if (!head || head.length < HEAD_BYTES) {
          const piece = view.subarray(i, Math.min(stop, i + HEAD_BYTES - (head?.length || 0)));
          head = head ? Buffer.concat([head, piece]) : Buffer.from(piece);
        }
        if (nl === -1) break;
        await this.note(fh, idx, head, lineStart, pos + nl);
        head = null;
        lineStart = pos + nl + 1;
        i = nl + 1;
      }
      pos += bytesRead;
    }
    idx.end = lineStart;
  }

  private async note(fh: fsp.FileHandle, idx: FileIndex, head: Buffer, start: number, end: number): Promise<void> {
    if (end <= start) return;
    const s = head.toString("utf8");
    let session: unknown = jsonString(SESSION_FIELD.exec(s)?.[1]);
    let time: unknown = TIME_FIELD.exec(s)?.[1];
    let model: unknown = jsonString(MODEL_FIELD.exec(s)?.[1]);
    if (session === undefined || time === undefined) {
      // Not at the line's start: the line is read for them, its texts only counted.
      const rec = await readRecord(fh, start, end, { keepChars: 0, keepBytes: 0 });
      session = rec?.session;
      time = rec?.time;
      model = rec?.model;
    }
    if (typeof session !== "string" || !session) return;
    const at = Date.parse(String(time));
    let refs = idx.sessions.get(session);
    if (!refs) idx.sessions.set(session, (refs = []));
    refs.push(start, end, Number.isFinite(at) ? at : 0, this.modelId(typeof model === "string" ? model : ""));
    idx.lines++;
  }

  private modelId(model: string): number {
    let id = this.modelIds.get(model);
    if (id === undefined && this.models.length < MAX_MODELS) {
      id = this.models.push(model.slice(0, 120)) - 1;
      this.modelIds.set(model, id);
    }
    return id ?? -1;
  }
}

async function endsLine(fh: fsp.FileHandle, end: number): Promise<boolean> {
  if (end === 0) return true;
  const b = Buffer.alloc(1);
  const { bytesRead } = await fh.read(b, 0, 1, end - 1);
  return bytesRead === 1 && b[0] === 10;
}

/** Turns the recordings on: magpie's setting, read each time as it may change. */
export async function recordingOn(settingsFile: string): Promise<boolean> {
  try {
    const s = JSON.parse(await fsp.readFile(settingsFile, "utf8"));
    return s?.gatewayConversations === true;
  } catch {
    return false;
  }
}
