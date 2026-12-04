// The saved copy of the ledger: a directory in the system cache directory (chosen by the server), not
// in magpie's config directory, whose files magpie may sync elsewhere. It holds index.json and one
// segment per UTC day, so a save rewrites only the days that changed. A segment holds its rows by
// column in binary, each string once, times as deltas, brotli-compressed. Columns that can be
// recomputed (local date and hour, key label) are not stored. A single-file copy of format 2 or 3 is
// converted; an older one is not loaded, so the ledger is fetched again.
// A day whose segment is saved and that only gained or changed rows since gets a delta file of those
// rows instead, coded as a segment, so the saves of a day do not rewrite its segment each time. A
// delta names the stamp of the segment it follows; deltas of another stamp, left by a segment written
// again, are not read. A day is written whole again when rows went away, when it has MAX_DELTAS
// deltas, once it has settled, and at its first change when its segment has no stamp.
// folders.json holds the project folder of each session that magpie's trace named, as the trace
// keeps only recent requests.
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { DAY } from "../../shared/constants.ts";
import type { DayClock } from "../util.ts";
import { errorCode, safeErrorMessage } from "../util.ts";
import type { BoolField, Columns, NumField, StoredField, StringField } from "./rows.ts";
import { BOOLS, STORED, STORED_BEFORE_NAMES, STRINGS, subMs } from "./rows.ts";
import type { RowTable } from "./table.ts";

const gunzip = promisify(zlib.gunzip);
const brotli = promisify(zlib.brotliCompress);
const unbrotli = promisify(zlib.brotliDecompress);
// Quality 5 packs segments about as fast as gzip and 4% smaller; higher qualities gain under 1% more.
const BROTLI = { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } };

// Stored as the difference from the row before: rows are in time order and route ids mostly rise with time.
const DELTAS = new Set<string>(["t", "routeId"]);
// Integers up to this size are varints; a delta between two of them stays within 2^53 after zigzag.
const INT_LIMIT = 2 ** 51;

const FORMAT = 4;
const INDEX = "index.json";
const FOLDERS = "folders.json";
const SEGMENT = /^(\d{4}-\d{2}-\d{2})\.seg$/;
// An empty stamp matches too, so that deltas named after a segment without one are found and removed.
const DELTA = /^(\d{4}-\d{2}-\d{2})\.([0-9a-z]*)\.(\d+)\.delta$/;
export const dayText = (utcDay: number): string => new Date(utcDay * DAY).toISOString().slice(0, 10);
const segmentName = (utcDay: number): string => `${dayText(utcDay)}.seg`;
const dayOfName = (name: string): number => Date.parse(`${name.slice(0, 10)}T00:00:00Z`) / DAY;
/** A day with this many deltas is written whole at its next change: a restore reads each delta. */
const MAX_DELTAS = 24;
/** A day's deltas are folded into its segment once the day ended this long ago, when magpie rarely changes it. */
const SETTLED_MS = DAY;

/** The index of the saved copy: what the segments do not hold. */
export interface StoreIndex {
  format: number;
  source: string;
  savedAt: number;
  oldest: string;
  /** Days whose fetch failed, fetched again after a restore. */
  missing?: string[];
  clock?: DayClock;
  /** Rows the segments held at the save, so a restore makes room for them at once. */
  rows?: number;
}

/** A single-file copy of format 2 or 3: every row by column, string columns as indexes into `strings`. */
interface LegacyCopy {
  format: number;
  source: string;
  savedAt: number;
  oldest: string;
  missing?: string[];
  strings: string[];
  cols: Partial<Record<StoredField | "id", (string | number)[]>>;
}

/** Rows of a single-file copy as stored columns, and what its header says. */
export interface LegacyRows extends Columns {
  oldest: string;
  missing: string[];
  /** 0 for a format-2 copy, which lacks the fields added since: every day is fetched again. */
  savedAt: number;
}

class Writer {
  buf = new Uint8Array(1 << 16);
  len = 0;

  room(k: number): void {
    if (this.len + k <= this.buf.length) return;
    const next = new Uint8Array(Math.max(this.buf.length * 2, this.len + k));
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }

  /** A whole number below 2^53, seven bits a byte. */
  uint(v: number): void {
    this.room(8);
    while (v >= 128) {
      this.buf[this.len++] = (v % 128) | 128;
      v = Math.floor(v / 128);
    }
    this.buf[this.len++] = v;
  }

  /** A signed integer, zigzag-coded so small negative numbers stay short. */
  int(v: number): void {
    this.uint(v < 0 ? -2 * v - 1 : 2 * v);
  }

  /** Bytes after their length. */
  bytes(b: Uint8Array): void {
    this.uint(b.length);
    this.room(b.length);
    this.buf.set(b, this.len);
    this.len += b.length;
  }
}

class Reader {
  buf: Buffer;
  pos = 0;

  constructor(buf: Buffer) {
    this.buf = buf;
  }

  uint(): number {
    let v = 0;
    let scale = 1;
    for (;;) {
      if (this.pos >= this.buf.length) throw new Error("segment ends early");
      const b = this.buf[this.pos++];
      v += (b & 127) * scale;
      if (b < 128) return v;
      scale *= 128;
    }
  }

  int(): number {
    const u = this.uint();
    return u % 2 ? -(u + 1) / 2 : u / 2;
  }

  bytes(): Buffer {
    const n = this.uint();
    if (this.pos + n > this.buf.length) throw new Error("segment ends early");
    this.pos += n;
    return this.buf.subarray(this.pos - n, this.pos);
  }
}

/**
 * The table's rows `rows` (in time order) as a segment: a 4-byte length, a JSON header (row count,
 * string table, the columns in order, columns stored as text, and the segment's stamp), then each
 * stored column. Strings and booleans are varints; other columns are varints when every value is a
 * whole number, and otherwise the numbers' shortest decimal text, which reads back exactly and
 * compresses to about two thirds of eight-byte doubles for magpie's costs.
 */
export function encodeSegment(tb: RowTable, rows: ArrayLike<number>, stamp = ""): Buffer {
  const strings: string[] = [];
  const index = new Map<string, number>();
  const floats: StoredField[] = [];
  const w = new Writer();
  for (const f of STORED) {
    if (STRINGS.has(f)) {
      const c = tb.str(f as StringField);
      // The segment's id of each of the column's strings, looked up once.
      const local = new Int32Array(c.values.length).fill(-1);
      for (let k = 0; k < rows.length; k++) {
        const id = c.ids[rows[k]];
        let s = local[id];
        if (s < 0) {
          const v = c.values[id];
          s = index.get(v) ?? strings.push(v) - 1;
          index.set(v, s);
          local[id] = s;
        }
        w.uint(s);
      }
      continue;
    }
    if (BOOLS.has(f)) {
      const a = tb.bool(f as BoolField);
      for (let k = 0; k < rows.length; k++) w.uint(a[rows[k]]);
      continue;
    }
    const a = tb.num(f as NumField);
    let ints = true;
    for (let k = 0; k < rows.length && ints; k++) {
      const v = a[rows[k]];
      ints = Number.isInteger(v) && Math.abs(v) <= INT_LIMIT;
    }
    if (!ints) {
      floats.push(f);
      const text: string[] = [];
      for (let k = 0; k < rows.length; k++) text.push(String(a[rows[k]]));
      w.bytes(Buffer.from(text.join(",")));
      continue;
    }
    const delta = DELTAS.has(f);
    let prev = 0;
    for (let k = 0; k < rows.length; k++) {
      const v = a[rows[k]];
      w.int(v - prev);
      if (delta) prev = v;
    }
  }
  const head = Buffer.from(
    JSON.stringify({ rows: rows.length, strings, floats, cols: STORED, ...(stamp ? { stamp } : {}) }),
  );
  const out = Buffer.allocUnsafe(4 + head.length + w.len);
  out.writeUInt32LE(head.length, 0);
  head.copy(out, 4);
  out.set(w.buf.subarray(0, w.len), 4 + head.length);
  return out;
}

interface SegmentHead {
  rows: number;
  strings: string[];
  floats: string[];
  cols?: string[];
  stamp?: string;
}

const headOf = (buf: Buffer): SegmentHead => JSON.parse(buf.subarray(4, 4 + buf.readUInt32LE(0)).toString("utf8"));

/** Column arrays that decodeSegment fills again for each segment, by field. */
export type ColumnBuffers = Map<string, Uint32Array | Float64Array>;

/**
 * A segment's rows by column; string columns index its string table. With `buffers`, the columns
 * are views of arrays reused by the next segment decoded with them, which spares a restore an array
 * per column and day.
 */
export function decodeSegment(buf: Buffer, buffers: ColumnBuffers = new Map()): Columns & { stamp: string } {
  const head = headOf(buf);
  const n = head.rows;
  const floats = new Set(head.floats);
  const names = (head.cols || STORED_BEFORE_NAMES) as readonly StoredField[];
  for (const f of STORED_BEFORE_NAMES) if (!names.includes(f)) throw new Error(`segment lacks column ${f}`);
  const r = new Reader(buf.subarray(4 + buf.readUInt32LE(0)));
  const cols: Record<string, ArrayLike<number>> = {};
  const column = <T extends Uint32Array | Float64Array>(f: string, make: new (len: number) => T): T => {
    let a = buffers.get(f) as T | undefined;
    if (!a || a.length < n || !(a instanceof make)) buffers.set(f, (a = new make(n)));
    return a.subarray(0, n) as T;
  };
  for (const f of names) {
    if (STRINGS.has(f) || BOOLS.has(f)) {
      const limit = STRINGS.has(f) ? head.strings.length : 2;
      const c = column(f, Uint32Array);
      for (let i = 0; i < n; i++) {
        c[i] = r.uint();
        if (c[i] >= limit) throw new Error("segment names a value it lacks");
      }
      cols[f] = c;
    } else if (floats.has(f)) {
      const text = r.bytes().toString("latin1").split(",");
      if (text.length !== n) throw new Error("segment has a column of another length");
      const c = column(f, Float64Array);
      for (let i = 0; i < n; i++) c[i] = Number(text[i]);
      cols[f] = c;
    } else {
      const delta = DELTAS.has(f);
      const c = column(f, Float64Array);
      let prev = 0;
      for (let i = 0; i < n; i++) {
        c[i] = prev + r.int();
        if (delta) prev = c[i];
      }
      cols[f] = c;
    }
  }
  if (r.pos !== r.buf.length) throw new Error("segment has bytes past its columns");
  return { n, strings: head.strings, cols: cols as Columns["cols"], stamp: head.stamp || "" };
}

async function writeAtomic(file: string, body: Uint8Array | string): Promise<void> {
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, body, { mode: 0o600 });
  await fs.rename(tmp, file);
}

/**
 * A segment or delta as read: its rows by column, or why it could not be read. A day's deltas follow
 * its segment, in the order written.
 */
export type SegmentRead = ({ utcDay: number; delta: boolean } & Columns) | { utcDay: number; error: string };

/** A day's saved files: the stamp of its segment and the deltas written after it, in order. */
interface DayFiles {
  stamp: string;
  deltas: string[];
}

const newStamp = (): string => Math.random().toString(36).slice(2, 10) || "0";

/** The copy's directory: its index, its segments, and a single-file copy of an older format beside it. */
export class SegmentStore {
  dir: string;
  source: string;
  log: (msg: string) => void;
  /** A single-file copy of an older format was read; it is removed once the directory is saved. */
  legacyRead = false;
  /** The files of each UTC day with a segment, as read or written. */
  files = new Map<number, DayFiles>();

  constructor(dir: string, source: string, log: (msg: string) => void) {
    this.dir = dir;
    this.source = source;
    this.log = log;
  }

  /**
   * The index of a copy of this source and format. Otherwise every segment is removed and the
   * answer says whether there was an index, of another source or format, or none.
   */
  async open(): Promise<StoreIndex | "none" | "other"> {
    let index: StoreIndex | null = null;
    try {
      index = JSON.parse(await fs.readFile(path.join(this.dir, INDEX), "utf8")) as StoreIndex;
    } catch (e) {
      if (errorCode(e) !== "ENOENT") this.log(`restore: ${safeErrorMessage(e)}`);
    }
    if (index && index.source === this.source && index.format === FORMAT) return index;
    if (index && index.format !== FORMAT)
      this.log(`restore: copy has format ${index.format}, fetching the ledger again`);
    await this.clear();
    return index ? "other" : "none";
  }

  /** Names of the segment files in day order. */
  async segmentNames(): Promise<string[]> {
    return (await fs.readdir(this.dir)).filter((n) => SEGMENT.test(n)).sort();
  }

  /** Names of the delta files by UTC day, each day's in the order written. */
  private async deltaNames(): Promise<Map<number, string[]>> {
    const out = new Map<number, string[]>();
    const seq = (n: string): number => Number(DELTA.exec(n)?.[3]);
    for (const n of await fs.readdir(this.dir)) {
      if (!DELTA.test(n)) continue;
      const d = dayOfName(n);
      out.set(d, [...(out.get(d) || []), n]);
    }
    for (const list of out.values()) list.sort((a, b) => seq(a) - seq(b));
    return out;
  }

  /** Whether UTC day `utcDay` is saved as its segment alone, without deltas. */
  whole(utcDay: number): boolean {
    const f = this.files.get(utcDay);
    return f !== undefined && f.deltas.length === 0;
  }

  /** The rows of UTC day `utcDay` as its segment holds them, read at once; see whole(). Throws when it cannot be read. */
  readDay(utcDay: number): Columns {
    return decodeSegment(zlib.brotliDecompressSync(readFileSync(path.join(this.dir, segmentName(utcDay)))));
  }

  /**
   * The segments `names` in order, each followed by its day's deltas. A segment's columns are reused
   * for the next: take its rows before going on. A delta that cannot be read is reported like a
   * segment, and the day's later deltas are not read; they stay until the day is written whole, so
   * a start before that finds the day damaged again. Deltas of no segment read, or of another
   * stamp, are removed. A segment without a stamp (written before stamps) cannot name its deltas:
   * any deltas of its day are removed and the day is reported like a damaged one, as they may hold
   * rows it lacks.
   */
  async *segments(names: readonly string[]): AsyncGenerator<SegmentRead> {
    const buffers: ColumnBuffers = new Map();
    const deltas = await this.deltaNames();
    const read = async (name: string, into?: ColumnBuffers) =>
      decodeSegment(await unbrotli(await fs.readFile(path.join(this.dir, name))), into);
    this.files.clear();
    for (const name of names) {
      const utcDay = dayOfName(name);
      let stamp: string;
      try {
        const seg = await read(name, buffers);
        stamp = seg.stamp;
        yield { utcDay, delta: false, ...seg };
      } catch (e) {
        this.log(`restore ${name}: ${safeErrorMessage(e)}`);
        yield { utcDay, error: safeErrorMessage(e) };
        continue;
      }
      const files: DayFiles = { stamp, deltas: [] };
      this.files.set(utcDay, files);
      if (!stamp) {
        if (deltas.get(utcDay)?.length) {
          const error = "deltas of a segment without a stamp";
          this.log(`restore ${name}: ${error}`);
          yield { utcDay, error };
        }
        continue;
      }
      let readable = true;
      for (const delta of deltas.get(utcDay) || []) {
        if (DELTA.exec(delta)?.[2] !== stamp) continue;
        files.deltas.push(delta);
        if (!readable) continue;
        let cols: Columns;
        try {
          cols = await read(delta);
        } catch (e) {
          this.log(`restore ${delta}: ${safeErrorMessage(e)}`);
          yield { utcDay, error: safeErrorMessage(e) };
          readable = false;
          continue;
        }
        yield { utcDay, delta: true, ...cols };
      }
    }
    for (const [d, list] of deltas) {
      const kept = this.files.get(d)?.deltas || [];
      for (const n of list) if (!kept.includes(n)) await fs.rm(path.join(this.dir, n), { force: true });
    }
  }

  /**
   * Writes the days `days` (UTC days) from the table's rows, and then the index, each to a temporary
   * file that is then renamed. `changed(day)` names the ids of the day's rows added or changed since
   * its last write, or is null when rows went away; with ids, a day whose segment is saved gets a
   * delta of those rows. Days with deltas that have settled are written whole as well. Segments and
   * deltas are written first: after a crash the previous index stays, and the next start fetches
   * again every day since its save. A day without rows loses its files. Throws when `stopped` turns
   * true before a file is written.
   */
  async write(
    tb: RowTable,
    days: readonly number[],
    changed: (utcDay: number) => ReadonlySet<string> | null,
    index: Omit<StoreIndex, "format" | "source">,
    stopped: () => boolean,
  ): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const settled = (d: number): boolean => (d + 1) * DAY + SETTLED_MS <= index.savedAt;
    const todo = new Set(days);
    for (const [d, f] of this.files) if (f.deltas.length && settled(d)) todo.add(d);
    const empty: number[] = [];
    const stale: string[] = [];
    for (const d of [...todo].sort((a, b) => a - b)) {
      const lo = tb.lowerBound(d * DAY);
      const hi = tb.lowerBound((d + 1) * DAY);
      for (let i = lo; i < hi; i++) if (tb.entry[i] !== 0) throw new Error("a rolled-up day cannot be written");
      const files = this.files.get(d);
      if (lo === hi) {
        empty.push(d);
        continue;
      }
      const ids = changed(d);
      // A segment without a stamp gets no deltas: a restore could not tell them from stale ones.
      if (files?.stamp && ids && !settled(d) && files.deltas.length < MAX_DELTAS) {
        const rows: number[] = [];
        const calls = new Set<string>();
        for (let i = lo; i < hi; i++) {
          if (!ids.has(tb.uid(i))) continue;
          rows.push(i);
          if (!tb.routeId[i]) calls.add(tb.call(i));
        }
        // A restore matches the rows of a call as Ledger.mergeRows does, which needs all of them.
        if (calls.size) {
          rows.length = 0;
          for (let i = lo; i < hi; i++)
            if (ids.has(tb.uid(i)) || (!tb.routeId[i] && calls.has(tb.call(i)))) rows.push(i);
        }
        if (!rows.length) continue;
        const body = await brotli(encodeSegment(tb, rows), BROTLI);
        if (stopped()) throw new Error("stopped");
        const name = `${dayText(d)}.${files.stamp}.${files.deltas.length + 1}.delta`;
        await writeAtomic(path.join(this.dir, name), body);
        files.deltas.push(name);
        continue;
      }
      const stamp = newStamp();
      const all = Array.from({ length: hi - lo }, (_, k) => lo + k);
      const body = await brotli(encodeSegment(tb, all, stamp), BROTLI);
      if (stopped()) throw new Error("stopped");
      await writeAtomic(path.join(this.dir, segmentName(d)), body);
      stale.push(...(files?.deltas || []));
      this.files.set(d, { stamp, deltas: [] });
    }
    const full: StoreIndex = { format: FORMAT, source: this.source, ...index };
    await writeAtomic(path.join(this.dir, INDEX), JSON.stringify(full));
    for (const d of empty) {
      await fs.rm(path.join(this.dir, segmentName(d)), { force: true });
      stale.push(...(this.files.get(d)?.deltas || []));
      this.files.delete(d);
    }
    for (const name of stale) await fs.rm(path.join(this.dir, name), { force: true });
    if (this.legacyRead) {
      await fs.rm(`${this.dir}.json.gz`, { force: true });
      this.legacyRead = false;
    }
  }

  /** The project folders of sessions as last written; none when missing or unreadable. */
  async readFolders(): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    try {
      const saved = JSON.parse(await fs.readFile(path.join(this.dir, FOLDERS), "utf8")) as unknown;
      if (saved && typeof saved === "object")
        for (const [session, folder] of Object.entries(saved)) if (typeof folder === "string") out.set(session, folder);
    } catch (e) {
      if (errorCode(e) !== "ENOENT") this.log(`restore ${FOLDERS}: ${safeErrorMessage(e)}`);
    }
    return out;
  }

  async writeFolders(folders: ReadonlyMap<string, string>): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    await writeAtomic(path.join(this.dir, FOLDERS), JSON.stringify(Object.fromEntries(folders)));
  }

  /** Removes every segment, delta, folder list and temporary file of the copy, so a new copy starts from nothing. */
  async clear(): Promise<void> {
    const names = await fs.readdir(this.dir).catch(() => [] as string[]);
    for (const name of names) {
      if (SEGMENT.test(name) || DELTA.test(name) || name === FOLDERS || name.endsWith(".tmp"))
        await fs.rm(path.join(this.dir, name), { force: true });
    }
    this.files.clear();
  }

  /**
   * The rows of a single-file copy at `${dir}.json.gz`; null when missing, of another format or
   * source. The next save writes them to the directory and removes the file.
   */
  async readLegacy(): Promise<LegacyRows | null> {
    const file = `${this.dir}.json.gz`;
    let snap: LegacyCopy;
    try {
      snap = JSON.parse((await gunzip(await fs.readFile(file))).toString("utf8"));
    } catch (e) {
      if (errorCode(e) !== "ENOENT") this.log(`restore: ${safeErrorMessage(e)}`);
      return null;
    }
    this.legacyRead = true;
    const { cols } = snap;
    if (snap.source !== this.source || !cols?.t) return null;
    const upgrade = snap.format === 2;
    if (snap.format !== 3 && !upgrade) {
      this.log(`restore: copy has format ${snap.format}, fetching the ledger again`);
      return null;
    }
    this.log(`restore: converting a format-${snap.format} copy`);
    const n = cols.t.length;
    // A column the copy lacks holds "", added last to its strings.
    const strings = [...(snap.strings || []), ""];
    const str = (f: StringField): Uint32Array => {
      const c = cols[f];
      const out = new Uint32Array(n);
      for (let i = 0; i < n; i++) {
        const k = c ? Number(c[i]) : strings.length - 1;
        out[i] = k >= 0 && k < strings.length ? k : strings.length - 1;
      }
      return out;
    };
    const num = (f: StoredField): Float64Array => {
      const c = cols[f];
      const out = new Float64Array(n);
      for (let i = 0; i < n; i++) out[i] = Number(c?.[i]) || 0;
      return out;
    };
    const bool = (f: BoolField): Uint8Array => {
      const c = cols[f];
      const out = new Uint8Array(n);
      for (let i = 0; i < n; i++) out[i] = c?.[i] === 1 ? 1 : 0;
      return out;
    };
    // A format-2 id starts with magpie's time string, whose microseconds are the `us` it lacks.
    const us = upgrade
      ? Float64Array.from({ length: n }, (_, i) => {
          const id = String(cols.id?.[i] ?? "");
          return subMs(id.slice(0, id.indexOf("|")));
        })
      : num("us");
    const columns: Partial<Record<StoredField, ArrayLike<number>>> = { us };
    // `canceled` is left to magpie's rule: these copies predate its flag.
    for (const f of STORED_BEFORE_NAMES) {
      if (f === "us") continue;
      if (STRINGS.has(f)) columns[f] = str(f as StringField);
      else if (BOOLS.has(f)) columns[f] = bool(f as BoolField);
      else columns[f] = num(f as NumField);
    }
    return {
      n,
      strings,
      cols: columns as Columns["cols"],
      oldest: snap.oldest || "",
      missing: snap.missing || [],
      savedAt: upgrade ? 0 : Number(snap.savedAt) || 0,
    };
  }
}
