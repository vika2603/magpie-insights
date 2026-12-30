// The ledger's rows by column, in time order: a typed array per number field, ids into a table of
// strings per string field, 0 or 1 per boolean, and derived columns: magpie's date and hour by the
// clock, and what statistics ask of every row: its class (flags) and the latency buckets of its
// duration and time to first token. Views read rows by index. An item of the table is a row or a
// rollup entry (rollup.ts), whose number columns hold its rows' sums; Rollups holds the rest.
// A number column starts as the narrowest unsigned array and widens when a value does not fit, up
// to Float64Array, so every value reads back exactly.
import { SERVED_UNKNOWN } from "../../shared/constants.ts";
import { latencyBucket } from "../latency.ts";
import type { DayClock } from "../util.ts";
import { LOCAL_CLOCK, localDate, rowHourKey, sameClock, wallHour } from "../util.ts";
import type { BoolField, Columns, LedgerRow, NumField, RowRecord, StringField } from "./rows.ts";
import {
  BOOL_FIELDS,
  BOOLS,
  callKey,
  canceledBy,
  decodedIn,
  NUM_FIELDS,
  recordKey,
  STORED,
  STRING_FIELDS,
  STRINGS,
} from "./rows.ts";

type UintArray = Uint8Array | Uint16Array | Uint32Array;
export type NumArray = UintArray | Float64Array;
type IdArray = Uint16Array | Uint32Array;

const KINDS = [Uint8Array, Uint16Array, Uint32Array, Float64Array] as const;

/** The narrowest kind (index into KINDS) that holds `v` exactly. */
function kindFor(v: number): number {
  if (v >= 0 && Number.isInteger(v)) {
    if (v <= 0xff) return 0;
    if (v <= 0xffff) return 1;
    if (v <= 0xffffffff) return 2;
  }
  return 3;
}

export const kindOf = (a: NumArray): number => (a.BYTES_PER_ELEMENT === 8 ? 3 : a.BYTES_PER_ELEMENT >> 1);

/**
 * Writes src[0 … n − 1] into `a` from item `at`, as element assignments would. A typed `src` is
 * copied natively: an element loop over columns of every array kind cannot be compiled for one.
 */
function copyInto(a: NumArray, src: ArrayLike<number>, at: number, n: number): void {
  if (ArrayBuffer.isView(src)) a.set((src as NumArray).subarray(0, n), at);
  else for (let i = 0; i < n; i++) a[at + i] = src[i];
}

/** `a` as an array of `kind` (when wider) and `cap` entries, its first `n` values kept. */
function resized<T extends NumArray>(a: T, n: number, cap: number, kind = kindOf(a)): T {
  const b = new KINDS[Math.max(kind, kindOf(a))](cap) as T;
  b.set(a.subarray(0, Math.min(n, cap)));
  return b;
}

// Row classes (RowTable.flags), worked out once per row because statistics ask them of every row.
/** magpie's own call: a provider test or model list, an MCP tool call, or a search API ask. */
export const PROBE = 1;
/** Refused locally before an upstream was asked: marked rejected, or no provider and an error status. */
export const REJECTED = 2;
/** Failed: an error status or message, unless the agent canceled it. */
export const FAILED = 4;
export const HANDED_ON = 8;
export const CANCELED = 16;
/** Tokens but no known price, so its cost is missing. */
export const UNPRICED = 32;

const PROBE_SOURCES = new Set(["probe", "mcp", "search"]);

/** Derived columns of one byte per row. */
const BYTE_COLUMNS = ["hour", "flags", "msBucket", "ttftBucket"] as const;

/** Times within one quarter hour share a slot: magpie's date and wall hour change on no finer step. */
const QUARTER_MS = 900000;

/**
 * One string column: the strings by id and each row's id. Id 0 is "". Ids start 16-bit in every
 * column, so code that reads ids of any column (at, derived, pair) sees one array kind and stays fast.
 */
export class StrCol {
  values: string[] = [""];
  index = new Map<string, number>([["", 0]]);
  ids: IdArray = new Uint16Array(0);
  /** Values derived from each string, by id: see derived(). */
  memos = new Map<(s: string) => unknown, unknown[]>();
  private lastMake: ((s: string) => unknown) | null = null;
  private lastMemo: unknown[] = [];
  /** "a/b" ids with this column's strings as b, by a's id and then b's (StrCol.pair). */
  pairs: string[][] = [];
  pairedWith: StrCol | null = null;

  at(i: number): string {
    return this.values[this.ids[i]];
  }

  idOf(s: string): number {
    let id = this.index.get(s);
    if (id === undefined) {
      id = this.values.push(s) - 1;
      this.index.set(s, id);
    }
    return id;
  }

  /** Makes the id column wide enough for every string so far. */
  fit(n: number): void {
    const need = kindFor(this.values.length - 1);
    if (need > kindOf(this.ids)) this.ids = resized(this.ids, n, this.ids.length, need);
  }

  has(s: string): boolean {
    return this.index.has(s);
  }

  /** Drops the values made by `make`, as what it reads changed. */
  forget(make: (s: string) => unknown): void {
    this.memos.delete(make);
    if (this.lastMake === make) this.lastMake = null;
  }

  /** `make(s)` of row i's string, made once per string. */
  derived<T>(make: (s: string) => T, i: number): T {
    let memo: T[] | undefined;
    if (make === this.lastMake) memo = this.lastMemo as T[];
    else {
      memo = this.memos.get(make) as T[] | undefined;
      if (!memo) this.memos.set(make, (memo = []));
      this.lastMake = make;
      this.lastMemo = memo;
    }
    const id = this.ids[i];
    let v = memo[id];
    if (v === undefined) v = memo[id] = make(this.values[id]);
    return v;
  }

  /** Keeps only the strings that rows 0..n use, with their ids remapped. */
  compact(n: number): void {
    const used = new Uint8Array(this.values.length);
    used[0] = 1;
    for (let i = 0; i < n; i++) used[this.ids[i]] = 1;
    const next = new Int32Array(this.values.length);
    const values: string[] = [];
    const index = new Map<string, number>();
    for (let id = 0; id < used.length; id++) {
      if (!used[id]) continue;
      next[id] = values.push(this.values[id]) - 1;
      index.set(this.values[id], next[id]);
    }
    for (let i = 0; i < n; i++) this.ids[i] = next[this.ids[i]];
    this.values = values;
    this.index = index;
    this.memos.clear();
    this.lastMake = null;
    this.pairs = [];
    this.pairedWith = null;
  }

  /** "a/b" of row i's strings in column `a` and this one, made once per pair. */
  pair(a: StrCol, i: number): string {
    if (this.pairedWith !== a) {
      this.pairedWith = a;
      this.pairs = [];
    }
    const ai = a.ids[i];
    const bi = this.ids[i];
    let row = this.pairs[ai];
    if (!row) row = this.pairs[ai] = [];
    let id = row[bi];
    if (id === undefined) id = row[bi] = `${a.values[ai]}/${this.values[bi]}`;
    return id;
  }
}

export interface Slot {
  day: string;
  hour: number;
}

/** A number column of entries that widens like the row table's. */
class EntryCol {
  a: NumArray = new Uint8Array(0);

  set(e: number, v: number): void {
    const need = kindFor(v);
    if (need > kindOf(this.a)) this.a = resized(this.a, this.a.length, this.a.length, need);
    this.a[e] = v;
  }
}

/**
 * What rollup entries hold besides the row table's columns, by entry id (RowTable.entry; 0 is a
 * row). The number columns of an entry in the table hold its rows' sums, upSys and upTools only of
 * rows whose overhead was measured. An id stays taken until RowTable.compactEntries(), also after
 * its entry left the table.
 */
export class Rollups {
  n = 1;
  /** Entries in the table and the rows they hold. */
  live = 0;
  liveRows = 0;
  cap = 0;
  /** Rows of the entry. */
  count = new EntryCol();
  /** Time of its last row after its first (the table's `t`), and the longest such time of any entry. */
  span = new EntryCol();
  maxSpan = 0;
  /** Its exact cost sum (cost.ts); the table's `cost` holds the sum as one number. */
  costHi = new Float64Array(0);
  costMid = new Float64Array(0);
  costLo = new Float64Array(0);
  /** Rows with prompt tokens, a duration and a time to first token. */
  contextN = new EntryCol();
  msN = new EntryCol();
  ttftN = new EntryCol();
  /** Request bytes of rows whose overhead was measured. */
  upMeasured = new EntryCol();
  /** Largest value of a row by each value records sort by (rollup.ts RECORD_VALUES). */
  maxCost = new Float64Array(0);
  maxMs = new EntryCol();
  maxTtft = new EntryCol();
  maxCw = new EntryCol();
  maxIn = new EntryCol();
  /** Start in `pool` of the latency buckets of its rows: msN of durations, then ttftN of times to first token. */
  lat = new Uint32Array(0);
  pool = new Uint8Array(0);
  poolN = 0;

  /** A new id. */
  take(): number {
    if (this.n >= this.cap) {
      const cap = Math.max(1024, this.cap * 2);
      for (const c of this.entryCols()) c.a = resized(c.a, this.n, cap);
      this.costHi = resized(this.costHi, this.n, cap);
      this.costMid = resized(this.costMid, this.n, cap);
      this.costLo = resized(this.costLo, this.n, cap);
      this.maxCost = resized(this.maxCost, this.n, cap);
      this.lat = resized(this.lat, this.n, cap);
      this.cap = cap;
    }
    return this.n++;
  }

  /** Room for `k` more latency buckets. */
  poolRoom(k: number): void {
    if (this.poolN + k <= this.pool.length) return;
    const next = new Uint8Array(Math.max(4096, Math.ceil((this.poolN + k) * 1.25)));
    next.set(this.pool.subarray(0, this.poolN));
    this.pool = next;
  }

  entryCols(): EntryCol[] {
    return [
      this.count,
      this.span,
      this.contextN,
      this.msN,
      this.ttftN,
      this.upMeasured,
      this.maxMs,
      this.maxTtft,
      this.maxCw,
      this.maxIn,
    ];
  }

  /** Copies entry `e` of `from` to a new id here and returns it. */
  copy(from: Rollups, e: number): number {
    const id = this.take();
    const cols = this.entryCols();
    const src = from.entryCols();
    for (let k = 0; k < cols.length; k++) cols[k].set(id, src[k].a[e]);
    this.costHi[id] = from.costHi[e];
    this.costMid[id] = from.costMid[e];
    this.costLo[id] = from.costLo[e];
    this.maxCost[id] = from.maxCost[e];
    const k = from.msN.a[e] + from.ttftN.a[e];
    this.poolRoom(k);
    this.lat[id] = this.poolN;
    this.pool.set(from.pool.subarray(from.lat[e], from.lat[e] + k), this.poolN);
    this.poolN += k;
    this.live++;
    this.liveRows += from.count.a[e];
    this.maxSpan = Math.max(this.maxSpan, from.span.a[e]);
    return id;
  }
}

/** Names of magpie's upstream API keys by provider and fingerprint. */
type KeyNames = ReadonlyMap<string, ReadonlyMap<string, string>>;

/** Project folder of each session, by session id. */
export type Folders = ReadonlyMap<string, string>;

/** What sessions are called and what subagents were started to do, by id; one without a name is absent. */
export interface Titles {
  readonly sessions: ReadonlyMap<string, string>;
  readonly subagents: ReadonlyMap<string, string>;
  /** Names of sessions as they were written, where `sessions` has them cut. */
  readonly whole?: ReadonlyMap<string, string>;
}
export const NO_TITLES: Titles = { sessions: new Map(), subagents: new Map() };

/**
 * Rows of the ledger by column, in ascending time order. `n` rows are in use; columns may hold more
 * (`cap`). A column array is replaced when the table grows or a column widens, so read it from the
 * table again after a change.
 */
export class RowTable {
  n = 0;
  cap = 0;
  // routeId, t and cost start wide: times and costs are rarely whole numbers below 2^32.
  routeId: NumArray = new Uint32Array(0);
  t = new Float64Array(0);
  us: NumArray = new Uint8Array(0);
  in: NumArray = new Uint8Array(0);
  out: NumArray = new Uint8Array(0);
  cr: NumArray = new Uint8Array(0);
  cw: NumArray = new Uint8Array(0);
  reasoning: NumArray = new Uint8Array(0);
  upBytes: NumArray = new Uint8Array(0);
  upSys: NumArray = new Uint8Array(0);
  upTools: NumArray = new Uint8Array(0);
  cost: NumArray = new Float64Array(0);
  status: NumArray = new Uint8Array(0);
  tries: NumArray = new Uint8Array(0);
  ms: NumArray = new Uint8Array(0);
  ttft: NumArray = new Uint8Array(0);
  decOut: NumArray = new Uint8Array(0);
  decMs: NumArray = new Uint8Array(0);
  queued: NumArray = new Uint8Array(0);
  priced = new Uint8Array(0);
  rejected = new Uint8Array(0);
  handedOn = new Uint8Array(0);
  canceled = new Uint8Array(0);
  agent = new StrCol();
  agentName = new StrCol();
  provider = new StrCol();
  providerName = new StrCol();
  account = new StrCol();
  upKey = new StrCol();
  upKeyName = new StrCol();
  access = new StrCol();
  key = new StrCol();
  keyName = new StrCol();
  model = new StrCol();
  req = new StrCol();
  served = new StrCol();
  effort = new StrCol();
  ep = new StrCol();
  session = new StrCol();
  subagent = new StrCol();
  purpose = new StrCol();
  tier = new StrCol();
  source = new StrCol();
  stop = new StrCol();
  err = new StrCol();
  errType = new StrCol();
  /** magpie's date of each row by `clock`. */
  day = new StrCol();
  /** Wall-clock hour 0–23 of each row by `clock`. */
  hour = new Uint8Array(0);
  /** Each row's class: PROBE, REJECTED, FAILED, HANDED_ON, CANCELED and UNPRICED bits. */
  flags = new Uint8Array(0);
  /** Latency buckets (see latency.ts) of each row's duration and time to first token. */
  msBucket = new Uint8Array(0);
  ttftBucket = new Uint8Array(0);
  /** The rollup entry id of each item, 0 for a row. */
  entry = new Uint32Array(0);
  rollups = new Rollups();
  /** magpie's day clock, which `day` and `hour` follow. */
  clock: DayClock = LOCAL_CLOCK;
  /** Names of magpie's upstream API keys; see keyLabel(). */
  keyNames: KeyNames = new Map();
  /** Project folders of sessions; see folder(). */
  folders: Folders = new Map();
  private readonly folderOf = (session: string): string => this.folders.get(session) || "";
  /** Names of sessions and subagents; the ids stand for those without one. */
  titles: Titles = NO_TITLES;
  /** magpie's date and hour per quarter hour: every UTC offset is a multiple of 15 minutes. */
  slots = new Map<number, Slot>();
  /** Hour keys by day id × 24 + hour. */
  hourKeys: string[] = [];
  /** Key labels by provider, fingerprint and name ids. */
  labels = new Map<string, string>();
  /** Status codes as text, by code. */
  statusIds: string[] = [];
  /** Strings in use after the last compaction; strings() at twice that compacts again. */
  stringsBase = 0;

  /** Number column `f`. */
  num(f: NumField): NumArray {
    return this[f];
  }

  /** Boolean column `f`. */
  bool(f: BoolField): Uint8Array {
    return this[f];
  }

  /** String column `f`. */
  str(f: StringField): StrCol {
    return this[f];
  }

  /**
   * Puts `fn` of each column array in its place: the number, boolean and string id columns, the dates,
   * the byte columns and the entry ids. This is the one list of the table's columns; a callback that
   * changes an array in place returns it.
   */
  private mapColumns(fn: <T extends NumArray>(a: T) => T): void {
    for (const f of NUM_FIELDS) (this as Record<NumField, NumArray>)[f] = fn(this[f]);
    for (const f of BOOL_FIELDS) (this as Record<BoolField, Uint8Array>)[f] = fn(this[f]);
    for (const f of STRING_FIELDS) this[f].ids = fn(this[f].ids);
    this.day.ids = fn(this.day.ids);
    for (const f of BYTE_COLUMNS) this[f] = fn(this[f]);
    this.entry = fn(this.entry);
  }

  /** Columns of `cap` entries that keep the items in use. */
  private resize(cap: number): void {
    this.mapColumns((a) => resized(a, this.n, cap));
    this.cap = cap;
  }

  /** Makes room for `need` rows; grows by an eighth more so appends rarely copy every column. */
  reserve(need: number): void {
    if (need <= this.cap) return;
    this.resize(need + Math.max(1024, need >> 3));
  }

  /** Gives back the room beyond the items in use but for an eighth. */
  trim(): void {
    const cap = this.n + Math.max(1024, this.n >> 3);
    if (cap >= this.cap) return;
    this.resize(cap);
  }

  /** Makes number column `f` wide enough for `v`. */
  widen(f: NumField, v: number): void {
    const need = kindFor(v);
    if (need > kindOf(this[f])) (this as Record<NumField, NumArray>)[f] = resized(this[f], this.n, this.cap, need);
  }

  /** Rows item i stands for: 1 for a row, the rows of an entry. */
  weight(i: number): number {
    const e = this.entry[i];
    return e === 0 ? 1 : this.rollups.count.a[e];
  }

  /** Time of the last row item i stands for. */
  tEnd(i: number): number {
    const e = this.entry[i];
    return e === 0 ? this.t[i] : this.t[i] + this.rollups.span.a[e];
  }

  /** Copies item `from` over item `to`, every column. */
  move(from: number, to: number): void {
    this.mapColumns((a) => {
      a[to] = a[from];
      return a;
    });
  }

  /** Renumbers the entries in the table once more ids are out of use than in use. */
  compactEntries(): void {
    const r = this.rollups;
    if (r.n - 1 - r.live <= Math.max(1024, r.live)) return;
    const next = new Rollups();
    for (let i = 0; i < this.n; i++) if (this.entry[i] !== 0) this.entry[i] = next.copy(r, this.entry[i]);
    this.rollups = next;
  }

  /** Index of the first row with t ≥ `t`. */
  lowerBound(t: number): number {
    const ts = this.t;
    let lo = 0;
    let hi = this.n;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (ts[mid] < t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** Widens the number columns for the values of `recs`. */
  private fitRecords(recs: readonly RowRecord[]): void {
    for (const f of NUM_FIELDS) {
      let need = kindOf(this[f]);
      for (let j = 0; j < recs.length && need < 3; j++) need = Math.max(need, kindFor(recs[j][f]));
      if (need > kindOf(this[f])) (this as Record<NumField, NumArray>)[f] = resized(this[f], this.n, this.cap, need);
    }
  }

  /** magpie's date and hour of `t` by the clock. */
  slot(t: number): Slot {
    const k = Math.floor(t / QUARTER_MS);
    let s = this.slots.get(k);
    if (!s) {
      if (this.slots.size > 20000) this.slots.clear();
      s = { day: localDate(0, t, this.clock), hour: wallHour(t, this.clock) };
      this.slots.set(k, s);
    }
    return s;
  }

  /** Writes record `r` into row i, whose columns are wide enough. */
  private write(i: number, r: RowRecord): void {
    for (const f of NUM_FIELDS) this[f][i] = r[f];
    for (const f of BOOL_FIELDS) this[f][i] = r[f] ? 1 : 0;
    for (const f of STRING_FIELDS) {
      const c = this[f];
      c.ids[i] = c.idOf(r[f]);
    }
    const s = this.slot(r.t);
    this.day.ids[i] = this.day.idOf(s.day);
    this.hour[i] = s.hour;
    this.entry[i] = 0;
    this.derive(i);
  }

  /** Works out row i's flags and latency buckets from its stored fields. */
  private derive(i: number): void {
    const canceled = this.canceled[i] === 1;
    const status = this.status[i];
    let f = 0;
    if (PROBE_SOURCES.has(this.source.at(i))) f |= PROBE;
    if (this.rejected[i] === 1 || (this.provider.ids[i] === 0 && status >= 400)) f |= REJECTED;
    if ((status >= 400 || this.err.ids[i] !== 0) && !canceled) f |= FAILED;
    if (this.handedOn[i] === 1) f |= HANDED_ON;
    if (canceled) f |= CANCELED;
    if (this.priced[i] === 0 && this.in[i] + this.out[i] > 0) f |= UNPRICED;
    this.flags[i] = f;
    this.msBucket[i] = latencyBucket(this.ms[i]);
    this.ttftBucket[i] = latencyBucket(this.ttft[i]);
  }

  /** Widens every string column for its strings so far. */
  private fitStrings(): void {
    for (const f of STRING_FIELDS) this[f].fit(this.cap);
    this.day.fit(this.cap);
  }

  /** Interns the strings of `recs` and the dates of their times, so their ids fit before they are written. */
  private internRecords(recs: readonly RowRecord[]): void {
    for (const r of recs) {
      for (const f of STRING_FIELDS) this[f].idOf(r[f]);
      this.day.idOf(this.slot(r.t).day);
    }
    this.fitStrings();
  }

  /** Appends records in time order whose times are not before the last row's. */
  append(recs: readonly RowRecord[]): void {
    this.reserve(this.n + recs.length);
    this.fitRecords(recs);
    this.internRecords(recs);
    for (const r of recs) this.write(this.n++, r);
  }

  /** Merges records sorted by time into place; a record goes after rows of the same time. */
  insert(recs: readonly RowRecord[]): void {
    const k = recs.length;
    if (!k) return;
    this.fitRecords(recs);
    this.internRecords(recs);
    const pos = new Uint32Array(k);
    const ts = this.t;
    for (let j = 0, i = 0; j < k; j++) {
      while (i < this.n && ts[i] <= recs[j].t) i++;
      pos[j] = i;
    }
    const n = this.n + k;
    const cap = n > this.cap ? n + Math.max(1024, n >> 3) : this.cap;
    // Each column is copied in blocks between the new rows, which are written after.
    const spread = <T extends NumArray>(a: T): T => {
      const b = new (a.constructor as new (len: number) => T)(cap);
      let src = 0;
      for (let j = 0; j < k; j++) {
        b.set(a.subarray(src, pos[j]), src + j);
        src = pos[j];
      }
      b.set(a.subarray(src, this.n), src + k);
      return b;
    };
    this.mapColumns(spread);
    this.cap = cap;
    this.n = n;
    for (let j = 0; j < k; j++) this.write(pos[j] + j, recs[j]);
  }

  /** Appends rows of a segment, which follow the rows held in time. */
  appendColumns(c: Columns): void {
    this.reserve(this.n + c.n);
    this.n += this.putColumns(this.n, c);
  }

  /** Inserts rows of a segment at item `at`: they follow the items before it in time and precede the rest. */
  insertColumns(at: number, c: Columns): void {
    const k = c.n;
    this.reserve(this.n + k);
    this.mapColumns((a) => {
      a.copyWithin(at + k, at, this.n);
      return a;
    });
    this.n += this.putColumns(at, c);
  }

  /** Writes the rows of a segment at items at … at + n − 1, for which there is room; returns n. */
  private putColumns(at: number, c: Columns): number {
    const { n, strings } = c;
    const end = at + n;
    let { cols } = c;
    if (!cols.decMs) {
      const all = Array.from({ length: n }, (_, i) => decodedIn(c, i));
      cols = { ...cols, decOut: all.map((x) => x.decOut), decMs: all.map((x) => x.decMs) };
    }
    for (const f of NUM_FIELDS) {
      const src = cols[f] as ArrayLike<number>;
      let need = kindOf(this[f]);
      for (let i = 0; i < n && need < 3; i++) need = Math.max(need, kindFor(src[i]));
      // Items after `at` were moved past the new rows by insertColumns.
      if (need > kindOf(this[f]))
        (this as Record<NumField, NumArray>)[f] = resized(this[f], this.n + n, this.cap, need);
      copyInto(this[f], src, at, n);
    }
    for (const f of BOOL_FIELDS) {
      const src = cols[f];
      if (src) copyInto(this[f], src, at, n);
    }
    // The segment's strings are shared by its columns; each column takes only those it uses.
    const ids = new Int32Array(strings.length);
    for (const f of STRING_FIELDS) {
      const c = this[f];
      const src = cols[f];
      if (!src) {
        const id = c.idOf(SERVED_UNKNOWN);
        c.fit(this.cap);
        c.ids.fill(id, at, end);
        continue;
      }
      ids.fill(-1);
      for (let i = 0; i < n; i++) if (ids[src[i]] < 0) ids[src[i]] = c.idOf(strings[src[i]]);
      c.fit(this.cap);
      const a = c.ids;
      for (let i = 0; i < n; i++) a[at + i] = ids[src[i]];
    }
    // A segment's rows come in time order, so a run of them shares a quarter hour's slot (see slot).
    const ts = cols.t;
    const dayIds = new Uint32Array(n);
    let quarter = Number.NaN;
    let hour = 0;
    let dayId = 0;
    for (let i = 0; i < n; i++) {
      const q = Math.floor(ts[i] / QUARTER_MS);
      if (q !== quarter) {
        const s = this.slot(ts[i]);
        quarter = q;
        hour = s.hour;
        dayId = this.day.idOf(s.day);
      }
      dayIds[i] = dayId;
      this.hour[at + i] = hour;
    }
    this.day.fit(this.cap);
    this.day.ids.set(dayIds, at);
    this.entry.fill(0, at, end);
    // A copy from before `canceled` was kept: magpie's rule on the stored fields decides.
    if (!cols.canceled)
      for (let i = at; i < end; i++)
        this.canceled[i] = canceledBy(this.status[i], this.errType.at(i), this.err.at(i)) ? 1 : 0;
    for (let i = at; i < end; i++) this.derive(i);
    return n;
  }

  /** Overwrites row i with `r`, which has the same time. */
  set(i: number, r: RowRecord): void {
    this.fitRecords([r]);
    this.internRecords([r]);
    this.write(i, r);
  }

  /** Whether row i holds the values of `r`. */
  same(i: number, r: RowRecord): boolean {
    for (const f of NUM_FIELDS) if (this[f][i] !== r[f]) return false;
    for (const f of BOOL_FIELDS) if ((this[f][i] === 1) !== r[f]) return false;
    for (const f of STRING_FIELDS) if (this[f].at(i) !== r[f]) return false;
    return true;
  }

  /** Record id of row i; see uidOf. */
  uid(i: number): string {
    return recordKey(
      this.t[i],
      this.us[i],
      this.routeId[i],
      this.agent.at(i),
      this.session.at(i),
      this.subagent.at(i),
      this.in[i],
      this.out[i],
      this.cr[i],
      this.cw[i],
      this.reasoning[i],
    );
  }

  /** The call row i is of, when it has no route id; see callOf. */
  call(i: number): string {
    return callKey(this.t[i], this.us[i], this.agent.at(i), this.session.at(i), this.subagent.at(i));
  }

  /** Removes the items lo ≤ i < hi for which `drop(i)` holds; returns their times. */
  remove(lo: number, hi: number, drop: (i: number) => boolean = () => true): number[] {
    const keep: number[] = [];
    const gone: number[] = [];
    const r = this.rollups;
    for (let i = lo; i < hi; i++) {
      if (drop(i)) {
        gone.push(this.t[i]);
        const e = this.entry[i];
        if (e !== 0) {
          r.live--;
          r.liveRows -= r.count.a[e];
        }
      } else keep.push(i);
    }
    if (!gone.length) return gone;
    const end = lo + keep.length;
    this.mapColumns((a) => {
      for (let k = 0; k < keep.length; k++) a[lo + k] = a[keep[k]];
      a.copyWithin(end, hi, this.n);
      return a;
    });
    this.n -= gone.length;
    return gone;
  }

  /** Sorts the rows by time, keeping the order of rows of the same time; true when they were not. */
  sort(): boolean {
    const ts = this.t;
    let sorted = true;
    for (let i = 1; i < this.n && sorted; i++) sorted = ts[i - 1] <= ts[i];
    if (sorted) return false;
    const order = Array.from({ length: this.n }, (_, i) => i).sort((a, b) => ts[a] - ts[b] || a - b);
    const permute = <T extends NumArray>(a: T): T => {
      const b = new (a.constructor as new (len: number) => T)(this.cap);
      for (let k = 0; k < order.length; k++) b[k] = a[order[k]];
      return b;
    };
    this.mapColumns(permute);
    return true;
  }

  /** Takes a clock and dates the rows with from ≤ t < to again by it. */
  setClock(c: DayClock, from = Number.NEGATIVE_INFINITY, to = Number.POSITIVE_INFINITY): void {
    this.clock = c;
    this.slots.clear();
    this.hourKeys = [];
    for (let i = this.lowerBound(from); i < this.n && this.t[i] < to; i++) {
      const s = this.slot(this.t[i]);
      this.day.idOf(s.day);
    }
    this.day.fit(this.cap);
    for (let i = this.lowerBound(from); i < this.n && this.t[i] < to; i++) {
      const s = this.slot(this.t[i]);
      this.day.ids[i] = this.day.idOf(s.day);
      this.hour[i] = s.hour;
    }
  }

  /** Whether the clock differs from `c`. */
  otherClock(c: DayClock): boolean {
    return !sameClock(c, this.clock);
  }

  /** Takes new key names; labels are looked up again. */
  setKeyNames(names: KeyNames): void {
    this.keyNames = names;
    this.labels.clear();
  }

  /** Takes the project folders of sessions, changed or new; folders are looked up again. */
  setFolders(folders: Folders): void {
    this.folders = folders;
    this.session.forget(this.folderOf);
  }

  /** The project folder of row i's session, "" when unknown. */
  folder(i: number): string {
    return this.session.derived(this.folderOf, i);
  }

  /** The upstream key's name as shown: its current name in magpie, the name the row carries, or the fingerprint. */
  keyLabel(i: number): string {
    const provider = this.provider.at(i);
    const id = this.upKey.at(i);
    const name = this.upKeyName.at(i);
    if (!id && !name) return "";
    const k = `${this.provider.ids[i]}/${this.upKey.ids[i]}/${this.upKeyName.ids[i]}`;
    let label = this.labels.get(k);
    if (label === undefined) {
      label = (id && this.keyNames.get(provider)?.get(id)) || name || id;
      if (this.labels.size > 10000) this.labels.clear();
      this.labels.set(k, label);
    }
    return label;
  }

  /** Row i's status code as text. */
  statusId(i: number): string {
    const s = this.status[i];
    if (s >= 0 && s < 1000 && Number.isInteger(s)) return (this.statusIds[s] ??= String(s));
    return String(s);
  }

  /** Hour bucket of row i, "YYYY-MM-DDTHH:00" by the wall clock: hours before the day start fall on the next date. */
  hourKey(i: number): string {
    const k = this.day.ids[i] * 24 + this.hour[i];
    let key = this.hourKeys[k];
    if (key === undefined) key = this.hourKeys[k] = rowHourKey(this.day.at(i), this.hour[i], this.clock);
    return key;
  }

  /** Number of strings the string columns hold. */
  strings(): number {
    let n = 0;
    for (const f of STRING_FIELDS) n += this[f].values.length;
    return n + this.day.values.length;
  }

  /** Drops strings no row uses once the tables have doubled since the last time. */
  compactStrings(): void {
    if (this.strings() <= 2 * this.stringsBase + 1000) return;
    for (const f of STRING_FIELDS) this[f].compact(this.n);
    this.day.compact(this.n);
    this.hourKeys = [];
    this.labels.clear();
    this.stringsBase = this.strings();
  }

  /** Row i on its own: its stored fields in the order compact() gives them, then the derived ones. */
  record(i: number): LedgerRow {
    const r: Record<string, unknown> = {};
    for (const f of STORED) {
      if (STRINGS.has(f)) r[f] = this.str(f as StringField).at(i);
      else if (BOOLS.has(f)) r[f] = this.bool(f as BoolField)[i] === 1;
      else r[f] = this.num(f as NumField)[i];
    }
    r.day = this.day.at(i);
    r.hour = this.hour[i];
    r.upKeyLabel = this.keyLabel(i);
    return r as unknown as LedgerRow;
  }

  /** Every row on its own, for tests and diagnostics; the table holds no entries. */
  records(): LedgerRow[] {
    return Array.from({ length: this.n }, (_, i) => this.record(i));
  }

  /** Rows the table stands for: its rows and the rows of its entries. */
  rowCount(): number {
    return this.n - this.rollups.live + this.rollups.liveRows;
  }
}
