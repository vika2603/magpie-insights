// Local copy of magpie's request log (the last KEEP_DAYS days) for statistics over any time range
// and dimension: the rows in memory by column in time order, what changed since the last save, and
// the sync's status. The parts live in ledger/: rows.ts (row fields and record ids), table.ts (the
// rows by column), rollup.ts (older days rolled up), clock.ts (magpie's day clock), store.ts (the
// saved copy) and sync.ts (reading magpie).
// Days are magpie's: rows carry its date and hour by the clock its pages show.
// Key-like fragments in error messages are masked before storing.
import { DAY, HOUR } from "../shared/constants.ts";
import { t } from "../shared/i18n.ts";
import type { LedgerProgress, LedgerStatus, TimeWindow } from "../shared/types.ts";
import { CostSum, costInto } from "./cost.ts";
import { readClock } from "./ledger/clock.ts";
import { ROW_DAYS, rollUp } from "./ledger/rollup.ts";
import type { Columns, LedgerRow, RowRecord } from "./ledger/rows.ts";
import { callOf, compact, lacksColumns, recordsOf, same, uidOf } from "./ledger/rows.ts";
import { dayText, SegmentStore } from "./ledger/store.ts";
import type { DayTotals, PageFetcher, SpanTotals } from "./ledger/sync.ts";
import { LedgerSync } from "./ledger/sync.ts";
import type { Titles } from "./ledger/table.ts";
import { CANCELED, FAILED, HANDED_ON, PROBE, REJECTED, RowTable } from "./ledger/table.ts";
import type { AccountRecord, AccountsResponse, RawRequestRow, RequestsResponse, TraceRoute } from "./magpie.ts";
import { TextError } from "./magpie.ts";
import type { ClockEra, DayClock } from "./util.ts";
import { dayStart, localDate, pageClock, safeErrorMessage } from "./util.ts";

export type { Titles } from "./ledger/table.ts";
export { CANCELED, FAILED, HANDED_ON, PROBE, REJECTED, RowTable, UNPRICED } from "./ledger/table.ts";
export { dayStart } from "./util.ts";

/**
 * Merges a batch of rows into `tb`; see Ledger.mergeRows. `touch` hears of each row added or changed.
 * Returns the number changed.
 */
function mergeInto(tb: RowTable, batch: readonly RowRecord[], touch: (t: number, id: string) => void): number {
  let lo = Number.POSITIVE_INFINITY;
  let hi = Number.NEGATIVE_INFINITY;
  for (const r of batch) {
    if (r.t < lo) lo = r.t;
    if (r.t > hi) hi = r.t;
  }
  if (!(lo <= hi)) return 0;
  // An id includes the row's time, so only rows within the batch's time span can match. A row
  // held is known by its index; one added by this batch by its record.
  const near = new Map<string, number | RowRecord>();
  // The held row of each call without a route id, or -1 when it has more than one.
  const calls = new Map<string, number>();
  for (let i = tb.lowerBound(lo); i < tb.n && tb.t[i] <= hi; i++) {
    near.set(tb.uid(i), i);
    if (tb.routeId[i]) continue;
    const c = tb.call(i);
    calls.set(c, calls.has(c) ? -1 : i);
  }
  let counts: Map<string, number> | null = null;
  let changed = 0;
  const added: RowRecord[] = [];
  for (const r of batch) {
    if (!Number.isFinite(r.t)) continue;
    const id = uidOf(r);
    let old = near.get(id);
    if (old === undefined && !r.routeId && calls.size) {
      const c = callOf(r);
      const held = calls.get(c) ?? -1;
      if (held >= 0) {
        if (!counts) {
          counts = new Map();
          for (const x of batch) if (!x.routeId) counts.set(callOf(x), (counts.get(callOf(x)) || 0) + 1);
        }
        if (counts.get(c) === 1) old = held;
      }
    }
    if (typeof old === "number") {
      if (tb.same(old, r)) continue;
      tb.set(old, r);
    } else if (old) {
      if (same(old, r)) continue;
      Object.assign(old, r);
    } else {
      near.set(id, r);
      added.push(r);
    }
    touch(r.t, id);
    changed++;
  }
  if (added.length) {
    added.sort((a, b) => a.t - b.t);
    if (!tb.n || added[0].t >= tb.t[tb.n - 1]) tb.append(added);
    else tb.insert(added);
  }
  return changed;
}

/**
 * Days of rows kept: every day magpie serves, back to a year ago. magpie keeps every request; the
 * bound and the rollups of days older than ROW_DAYS keep the copy's memory within reach for a
 * gateway that serves thousands of requests a day.
 */
const KEEP_DAYS = 366;
/** How long close() may take by default. */
const CLOSE_MS = 2000;

/** The recent days, counting today, read again when their saved rows lack what was not kept before. */
const LACKING_DAYS = 30;
/** Rolled-up days a view had read back from their segments that stay rows after a save: see Ledger.rowsFor. */
const OPEN_DAYS = 4;
/**
 * Ledger.rowsFor puts back the entries within this much of a window's ends, as views take the time
 * more than once while they are built.
 */
const PREPARE_SLACK = 60000;
/** Rolled-up days read for views that list their rows, kept for the next view: see Ledger.dayRows. */
const READ_DAYS = 4;

/**
 * Bun frees the buffers of segments read only in a full collection, which allocations outside its
 * heap start too late: a restore without one every so many rows read peaks at several times the
 * memory it ends with. Node needs none.
 */
const RESTORE_GC_ROWS = 30000;
const collect = (): void => (globalThis as { Bun?: { gc(sync: boolean): void } }).Bun?.gc(true);

const isOffset = (v: unknown): v is number | null => v === null || Number.isFinite(v);

/** The clock an index holds; earlier offsets that do not read as such are left out. */
function savedClock(c: Partial<DayClock> | undefined): DayClock {
  const offset = isOffset(c?.offset) ? c.offset : null;
  const shift = Number(c?.shift) || 0;
  const before = Array.isArray(c?.before)
    ? c.before.filter((e): e is ClockEra => Number.isFinite(e?.until) && isOffset(e?.offset))
    : [];
  return before.length ? { offset, shift, before } : { offset, shift };
}

interface LedgerOptions {
  /** Fetches one page of request rows. */
  page: PageFetcher;
  log?: (msg: string) => void;
  now?: () => number;
  keepDays?: number;
  /**
   * Directory of the saved copy; empty keeps the ledger in memory only. A single-file copy of an
   * older format at `${dir}.json.gz` is converted and then removed.
   */
  dir?: string;
  /** Data source (magpie address); a saved copy from another source is not loaded. */
  source?: string;
  /** magpie's account list, which also lists its upstream API keys with their names. */
  accounts?: () => Promise<AccountsResponse>;
}

/** What views read of the ledger (see Ledger). Its rows are reached only through rowsFor, which readies them. */
export interface LedgerReader {
  readonly version: number;
  readonly memos: Map<string, unknown>;
  readonly oldest: string;
  readonly clock: DayClock;
  readonly folders: ReadonlyMap<string, string>;
  readonly titles: Titles;
  readonly frozen: ReadonlySet<number>;
  date(offset: number, now?: number): string;
  status(): LedgerStatus;
  noteFolders(routes: readonly Pick<TraceRoute, "session" | "folder">[]): void;
  rowsFor(windows: readonly TimeWindow[]): RowTable;
  dayRows(d: number): RowTable | null;
  changedFrom(version: number): number;
  changedDays(version: number): Set<number> | null;
}

export class Ledger implements LedgerReader {
  sync: LedgerSync;
  store: SegmentStore | null;
  source: string;
  log: (msg: string) => void;
  now: () => number;
  keepDays: number;
  /** The rows by column in ascending time order, rolled-up days as entries; views read them through rowsFor. */
  rows = new RowTable();
  ready = false;
  progress: LedgerProgress = { done: 0, total: 0 };
  oldest = "";
  /** Days whose fetch failed: each sweep tries them again, and the saved copy lists them for the next start. */
  pending = new Set<string>();
  /** magpie's days of the last LACKING_DAYS restored from a copy that lacks a column kept since, newest first. */
  lacking: string[] = [];
  syncedAt = 0;
  error = "";
  /** The error behind `error` when it is this plugin's own text; status() shows it in the reader's language. */
  errorText: TextError | null = null;
  /** Incremented on every change; caches keyed on it are invalidated by any merge or drop. */
  version = 0;
  /** The version at which rows of each UTC hour (t / HOUR) last changed; see changedSince. */
  changedHours = new Map<number, number>();
  /** The version of the last change to every row, such as new dates or key names. */
  changedAll = 0;
  /** Rows before `expiredBefore` were dropped as expired at version `expiredAt`; their hours are no longer listed. */
  expiredBefore = Number.NEGATIVE_INFINITY;
  expiredAt = 0;
  /** How far the pages the clock was read from reach, ms; 0 before the first. */
  clockSeen = 0;
  keyNamesSeen = "";
  /**
   * Project folder of each session, as magpie's trace named it (noteFolders). The trace keeps only
   * recent requests, so the folders are kept with the saved copy.
   */
  folders = new Map<string, string>();
  private foldersSaved = true;
  /**
   * UTC days (t / DAY) that differ from the saved copy, each with the ids of its rows added or
   * changed since, or null when rows went away; the save then writes the day whole.
   */
  dirty = new Map<number, Set<string> | null>();
  /** metaState() when the index was last written or read. */
  savedMeta = "";
  /** Set by stop(); pending sync work then neither fetches, merges nor writes the copy, but close() does. */
  stopped = false;
  /** The write of the copy under way, or the last one. */
  private writing: Promise<void> = Promise.resolve();
  /**
   * What views work out from every row and keep between builds, by name. Each holds the table and
   * version it was worked out at and brings itself up to date by changedFrom.
   */
  memos = new Map<string, unknown>();
  /**
   * UTC days held as rollups (rollup.ts) rather than rows, with a saved copy: days older than
   * ROW_DAYS, saved whole and unchanged since. A change to one, or a view that cuts it within an
   * entry, puts its rows back from its segment first.
   */
  frozen = new Set<number>();
  /** Rolled-up days put back for views (rowsFor), by when they were last needed. */
  private readonly opened = new Map<number, number>();
  private openSeq = 0;
  /** Rows of rolled-up days read from their segments for views, at the changedAll they were dated at. */
  private readonly read = new Map<number, { at: number; tb: RowTable }>();

  constructor({
    page,
    accounts,
    log = () => {},
    now = Date.now,
    keepDays = KEEP_DAYS,
    dir = "",
    source = "",
  }: LedgerOptions) {
    this.source = source;
    this.log = log;
    this.now = now;
    this.keepDays = keepDays;
    this.store = dir ? new SegmentStore(dir, source, log) : null;
    this.sync = new LedgerSync(this, page, accounts || null);
    this.rows.setFolders(this.folders);
  }

  /** magpie's day clock as last read; the rows carry its dates and hours. adoptClock and learnClock change it. */
  get clock(): DayClock {
    return this.rows.clock;
  }

  /** magpie's date `offset` days after `now`. */
  date(offset: number, now = this.now()): string {
    return localDate(offset, now, this.clock);
  }

  /** Whether rows within any of the spans (end exclusive) changed after `version`. */
  changedSince(version: number, spans: readonly TimeWindow[]): boolean {
    if (this.changedAll > version) return true;
    if (this.expiredAt > version && spans.some((s) => s.start < this.expiredBefore)) return true;
    for (const [h, v] of this.changedHours) {
      if (v <= version) continue;
      const from = h * HOUR;
      for (const s of spans) if (from < s.end && from + HOUR > s.start) return true;
    }
    return false;
  }

  /**
   * Start of the earliest hour whose rows changed after `version`: Infinity when none did, and
   * -Infinity when any may have (new dates or key names, or rows dropped as expired).
   */
  changedFrom(version: number): number {
    if (this.changedAll > version || this.expiredAt > version) return Number.NEGATIVE_INFINITY;
    let from = Number.POSITIVE_INFINITY;
    for (const [h, v] of this.changedHours) if (v > version && h * HOUR < from) from = h * HOUR;
    return from;
  }

  /** UTC days whose rows changed after `version`; null when any may have (see changedFrom). */
  changedDays(version: number): Set<number> | null {
    if (this.changedAll > version || this.expiredAt > version) return null;
    const out = new Set<number>();
    for (const [h, v] of this.changedHours) if (v > version) out.add(Math.floor((h * HOUR) / DAY));
    return out;
  }

  /** Ready to serve views: the copy is loaded or magpie's days are being fetched over it. */
  markReady(): void {
    this.ready = true;
  }

  /** Notes that a sync finished now. */
  markSynced(): void {
    this.syncedAt = this.now();
  }

  /** Startup progress: `total` days to fetch that the ledger lacks, none done yet. */
  startProgress(total: number): void {
    this.progress = { done: 0, total };
  }

  /** One more day of the startup fetch is done. */
  stepProgress(): void {
    this.progress.done++;
  }

  /** magpie's day was read in full: it is no longer pending. */
  markFetched(day: string): void {
    this.pending.delete(day);
  }

  /** magpie's day could not be read: each sweep and the next start try it again. */
  markPending(day: string): void {
    this.pending.add(day);
  }

  /**
   * magpie's rows begin on day `first`. Rows restored from days magpie no longer has are kept, so
   * the ledger reaches back to `first` only when it holds nothing older.
   */
  reachBack(first: string): void {
    if (!this.rows.n || !this.oldest || this.oldest > first) this.oldest = first;
  }

  /** Shows `e` as the sync's error, or clears it. */
  setError(e: unknown): void {
    this.error = e === null ? "" : safeErrorMessage(e);
    this.errorText = e instanceof TextError ? e : null;
  }

  /** Marks the rows at time `t` as changed in the next version: the row `id`, or rows gone without one. */
  private touch(t: number, id?: string): void {
    const d = Math.floor(t / DAY);
    if (id === undefined) this.dirty.set(d, null);
    else if (!this.dirty.has(d)) this.dirty.set(d, new Set([id]));
    else this.dirty.get(d)?.add(id);
    this.changedHours.set(Math.floor(t / HOUR), this.version + 1);
  }

  /** Merges a batch of rows: new ones are added, changed ones updated in place. Returns the number changed. */
  merge(raw: RawRequestRow[]): number {
    return this.mergeRows(raw.map(compact));
  }

  /**
   * Merges rows already compacted. New rows are merged into place, so the next view does not sort
   * the whole ledger: pages come newest first and a refetched day lands before newer rows. A row
   * without a route id that is the only one of its call (callOf) both in the batch and held is the
   * held row with tokens magpie mended; the rows of a call with more are matched by their tokens.
   * A batch holds every row of each call it has one of, as magpie's pages and the saved copy do.
   */
  mergeRows(batch: RowRecord[]): number {
    if (this.frozen.size && batch.length) {
      let lo = Number.POSITIVE_INFINITY;
      let hi = Number.NEGATIVE_INFINITY;
      for (const r of batch) {
        if (r.t < lo) lo = r.t;
        if (r.t > hi) hi = r.t;
      }
      if (lo <= hi) this.thawSpan(lo, hi + 1);
    }
    const changed = mergeInto(this.rows, batch, (t, id) => this.touch(t, id));
    if (changed) this.version++;
    return changed;
  }

  /** Removes the rows with start ≤ t < end that match `test` (by index); only that range is scanned. */
  drop(start: number, end: number, test?: (i: number) => boolean): void {
    // A rolled-up day goes whole, or is put back as rows to be cut or tested.
    for (const d of [...this.frozen]) {
      const from = d * DAY;
      if (from + DAY <= start || from >= end) continue;
      if (test || from < start || from + DAY > end) this.thaw(d);
      else {
        this.frozen.delete(d);
        this.opened.delete(d);
        this.read.delete(d);
      }
    }
    const tb = this.rows;
    const gone = tb.remove(tb.lowerBound(start), tb.lowerBound(end), test);
    for (const t of gone) this.touch(t);
    if (gone.length) this.version++;
    tb.compactEntries();
  }

  /**
   * Merges one of magpie's days as its page lists it. With `span`, the span [start, end) its page
   * covers alone, rows within it that the page lacks are removed.
   */
  mergeDay(raw: RawRequestRow[], span: [number, number] | null): void {
    const recs = raw.map(compact);
    this.mergeRows(recs);
    if (!span) return;
    const keep = new Set(recs.map(uidOf));
    this.drop(span[0], span[1], (i) => !keep.has(this.rows.uid(i)));
  }

  /** Drops the rows of days before the retention limit. */
  dropExpired(now: number): void {
    const limit = this.date(-(this.keepDays - 1), now);
    for (const d of this.pending) if (d < limit) this.pending.delete(d);
    if (this.oldest >= limit) return;
    const cut = dayStart(limit, this.clock);
    const before = this.version;
    this.drop(0, cut);
    if (this.version !== before) {
      this.expiredBefore = cut;
      this.expiredAt = this.version;
      for (const h of this.changedHours.keys()) if ((h + 1) * HOUR <= cut) this.changedHours.delete(h);
    }
    this.oldest = limit;
    this.rows.compactStrings();
    const sessions = this.rows.session;
    for (const s of this.folders.keys()) {
      if (sessions.has(s)) continue;
      this.folders.delete(s);
      this.foldersSaved = false;
    }
  }

  /** Takes magpie's day clock: the rows get its dates and hours, and views built after cut days by it. */
  adoptClock(c: DayClock): void {
    if (this.rows.otherClock(c)) {
      this.redate(c, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY);
      this.changedAll = ++this.version;
    }
  }

  /** Reads magpie's day clock from a page's hourly series, if it has one; see readClock. */
  learnClock(res: RequestsResponse): void {
    const reading = readClock(this.clock, this.clockSeen, res.series);
    if (!reading) return;
    this.clockSeen = reading.seen;
    if (this.rows.otherClock(reading.clock)) {
      this.redate(reading.clock, reading.from, reading.to);
      this.changedAll = ++this.version;
    }
  }

  /**
   * Dates the rows with from ≤ t < to by clock `c`. Rolled-up days in that span are rolled up again
   * from their rows, as their entries' dates and hours may split; one at a time when every day is
   * dated anew.
   */
  private redate(c: DayClock, from: number, to: number): void {
    const days = [...this.frozen].filter((d) => (d + 1) * DAY > from && d * DAY < to).sort((a, b) => a - b);
    this.read.clear();
    if (from === Number.NEGATIVE_INFINITY && to === Number.POSITIVE_INFINITY) {
      this.rows.setClock(c);
      for (const d of days) if (this.thaw(d)) this.freeze(d);
      return;
    }
    // Rows outside the span keep their dates, so the days are put back before the clock changes.
    for (const d of days) this.thaw(d);
    this.rows.setClock(c, from, to);
    for (const d of days) this.freeze(d);
  }

  /**
   * Takes the names of magpie's upstream API keys from its account list. A change bumps the
   * version, so cached views and option lists show the new names.
   */
  applyKeyNames(list: readonly AccountRecord[]): void {
    const next = new Map<string, Map<string, string>>();
    const seen: string[] = [];
    for (const a of list) {
      if (a.kind !== "key" || !a.id || !a.label) continue;
      const provider = a.provider || "";
      let names = next.get(provider);
      if (!names) next.set(provider, (names = new Map()));
      names.set(a.id, a.label);
      seen.push(`${provider}/${a.id}\n${a.label}`);
    }
    const key = seen.sort().join("\n");
    if (key === this.keyNamesSeen) return;
    this.rows.setKeyNames(next);
    this.keyNamesSeen = key;
    this.changedAll = ++this.version;
  }

  /**
   * Takes the project folders of the sessions of magpie's trace routes. A change bumps the version,
   * so cached views, pivots and option lists by folder follow it.
   * Each route names the folder its own request said, so a session's routes may name several; the
   * last route's stands, as magpie keeps the one said last. Taking them route by route would set such
   * a session's folder back and forth, and bump the version, at every read of the same trace.
   */
  noteFolders(routes: readonly Pick<TraceRoute, "session" | "folder">[]): void {
    const last = new Map<string, string>();
    for (const { session, folder } of routes) if (session && folder) last.set(session, folder);
    let changed = false;
    for (const [session, folder] of last) {
      if (this.folders.get(session) === folder) continue;
      this.folders.set(session, folder);
      changed = true;
    }
    if (!changed) return;
    this.rows.setFolders(this.folders);
    this.foldersSaved = false;
    this.changedAll = ++this.version;
  }

  /** What sessions and subagents are called (sessions/names.ts); not saved with the copy. */
  get titles(): Titles {
    return this.rows.titles;
  }

  /** Takes the names of sessions and subagents, which every view that shows them then has. */
  noteTitles(titles: Titles): void {
    this.rows.titles = titles;
    this.changedAll = ++this.version;
  }

  /** What the index holds besides its save time. */
  metaState(): string {
    return `${this.oldest}|${[...this.pending].sort().join(",")}|${JSON.stringify(this.clock)}`;
  }

  /** Whether the saved copy differs from the rows and state in memory. */
  unsaved(): boolean {
    return this.dirty.size > 0 || !this.foldersSaved || this.metaState() !== this.savedMeta;
  }

  /**
   * Writes the days that changed and then the index, and rolls up the old days saved; with nothing
   * changed, only rolls them up. Skipped once stopped.
   */
  async save(): Promise<void> {
    if (!this.stopped) await this.write(() => this.stopped);
  }

  /**
   * Stops syncing and writes what changed since the last save, giving up at `deadline` (by
   * Date.now()): the sync task under way may end first, until half the time is gone. A copy whose
   * startup load has not ended is not written, as the next start loads it again.
   */
  async close(deadline = Date.now() + CLOSE_MS): Promise<void> {
    this.stop();
    let timer: NodeJS.Timeout | undefined;
    const half = new Promise<void>((r) => {
      timer = setTimeout(r, Math.max(0, (deadline - Date.now()) / 2));
    });
    await Promise.race([this.sync.busy, half]);
    clearTimeout(timer);
    if (this.sync.caughtUpAt) await this.write(() => Date.now() >= deadline);
  }

  /**
   * save(), after the write under way: `abort` stops it before the next file, and what it did not
   * write stays to be saved.
   */
  private write(abort: () => boolean): Promise<void> {
    const run = this.writing.then(() => this.writeNow(abort));
    this.writing = run;
    return run;
  }

  private async writeNow(abort: () => boolean): Promise<void> {
    const store = this.store;
    if (!store || !this.ready) return;
    // Days views put back are rolled up again even when nothing is to be written.
    if (!this.unsaved()) {
      if (!this.stopped) this.freezeOld();
      return;
    }
    const meta = this.metaState();
    const dirty = this.dirty;
    const days = [...dirty.keys()].sort((a, b) => a - b);
    const folders = !this.foldersSaved;
    this.dirty = new Map();
    this.foldersSaved = true;
    try {
      await store.write(
        this.rows,
        days,
        (d) => dirty.get(d) ?? null,
        {
          savedAt: this.now(),
          oldest: this.oldest,
          missing: [...this.pending].sort(),
          clock: this.clock,
          rows: this.rows.rowCount(),
        },
        abort,
      );
      if (folders) await store.writeFolders(this.folders);
      this.savedMeta = meta;
    } catch (e) {
      for (const d of days) this.dirty.set(d, null);
      if (folders) this.foldersSaved = false;
      if (!abort()) this.log(`save: ${safeErrorMessage(e)}`);
      return;
    }
    if (!this.stopped) this.freezeOld();
  }

  /** The first UTC day whose rows stay rows. */
  private rowFrom(now = this.now()): number {
    return Math.floor(now / DAY) - ROW_DAYS + 1;
  }

  /** Rolls up UTC day d's rows; the day must be saved whole and unchanged since. */
  private freeze(d: number): void {
    const tb = this.rows;
    const lo = tb.lowerBound(d * DAY);
    const hi = tb.lowerBound((d + 1) * DAY);
    if (lo === hi || this.frozen.has(d)) return;
    rollUp(tb, lo, hi);
    this.frozen.add(d);
  }

  /**
   * Rolls up the days older than ROW_DAYS that are saved whole and unchanged since, but the OPEN_DAYS
   * views put back and needed last.
   */
  freezeOld(now = this.now()): void {
    const store = this.store;
    if (!store) return;
    const tb = this.rows;
    const end = this.rowFrom(now) * DAY;
    for (let i = 0; i < tb.n && tb.t[i] < end; ) {
      const d = Math.floor(tb.t[i] / DAY);
      if (!this.frozen.has(d) && !this.opened.has(d) && !this.dirty.has(d) && store.whole(d)) this.freeze(d);
      i = tb.lowerBound((d + 1) * DAY);
    }
    tb.compactEntries();
  }

  /**
   * Puts UTC day d's rows back from its segment in place of its rollup. A segment that cannot be
   * read leaves the day without rows; it is fetched again. Returns whether it was read.
   */
  private thaw(d: number): boolean {
    const store = this.store;
    if (!store || !this.frozen.has(d)) return true;
    const tb = this.rows;
    const lo = tb.lowerBound(d * DAY);
    const hi = tb.lowerBound((d + 1) * DAY);
    const cols = this.readSegment(store, d);
    tb.remove(lo, hi);
    this.frozen.delete(d);
    this.opened.delete(d);
    this.read.delete(d);
    if (cols) tb.insertColumns(lo, cols);
    else {
      this.markBroken(d);
      this.changedAll = ++this.version;
    }
    tb.compactEntries();
    return cols !== null;
  }

  /** Puts back as rows the rolled-up days that overlap [start, end). */
  private thawSpan(start: number, end: number): void {
    for (const d of [...this.frozen]) if ((d + 1) * DAY > start && d * DAY < end) this.thaw(d);
  }

  /** UTC day d's rows from its segment; null, and logged, when it cannot be read. */
  private readSegment(store: SegmentStore, d: number): Columns | null {
    try {
      return store.readDay(d);
    } catch (e) {
      this.log(`read ${dayText(d)}: ${safeErrorMessage(e)}`);
      return null;
    }
  }

  /** UTC day d's saved rows cannot be read: magpie's days it overlaps are fetched again, and it is written whole. */
  private markBroken(d: number): void {
    this.pending.add(this.date(0, d * DAY));
    this.pending.add(this.date(0, (d + 1) * DAY - 1));
    this.dirty.set(d, null);
  }

  /** UTC days of rollup entries within PREPARE_SLACK of time `t`. */
  private straddled(t: number): number[] {
    const out: number[] = [];
    if (!Number.isFinite(t)) return out;
    const tb = this.rows;
    const from = t - PREPARE_SLACK;
    for (let i = tb.lowerBound(t + PREPARE_SLACK) - 1; i >= 0 && tb.t[i] >= from - tb.rollups.maxSpan; i--) {
      if (tb.entry[i] === 0 || tb.tEnd(i) < from) continue;
      const d = Math.floor(tb.t[i] / DAY);
      if (!out.includes(d)) out.push(d);
    }
    return out;
  }

  /**
   * The rows readied for views of `windows`: rolled-up days that a window starts or ends within an
   * entry of are put back as rows first, so every entry lies within each window or outside it. The
   * next save rolls up again the days put back that are not among the OPEN_DAYS needed last. Without
   * windows the rows are left as they are, for reads that cut no entry. The table is valid only
   * synchronously: a later rowsFor with windows, a merge or a thaw may move its rows.
   */
  rowsFor(windows: readonly TimeWindow[]): RowTable {
    if (windows.length) this.prepare(windows);
    return this.rows;
  }

  private prepare(windows: readonly TimeWindow[]): void {
    if (!this.frozen.size && !this.opened.size) return;
    const need = new Set<number>();
    for (const w of windows) {
      for (const t of [w.start, w.end]) {
        for (const d of this.straddled(t)) need.add(d);
        if (this.opened.has(Math.floor(t / DAY))) need.add(Math.floor(t / DAY));
      }
    }
    for (const d of need) this.thaw(d);
    for (const d of need) this.opened.set(d, ++this.openSeq);
    // The days are rolled up again at the next save (freezeOld), not here: views that cut different days would each
    // roll up the others' days and read them back from disk at their next build. The account states cut the days of
    // every quota cycle, more than OPEN_DAYS on a gateway with many accounts.
    if (this.opened.size <= OPEN_DAYS) return;
    const old = [...this.opened].sort((a, b) => a[1] - b[1]);
    for (const [d] of old.slice(0, this.opened.size - OPEN_DAYS)) if (!need.has(d)) this.opened.delete(d);
  }

  /**
   * The rows of UTC day d on their own, from its segment when it is rolled up (null when that cannot
   * be read), else from the table. A few days read last are kept.
   */
  dayRows(d: number): RowTable | null {
    if (!this.frozen.has(d) || !this.store) {
      const tb = this.rows;
      const lo = tb.lowerBound(d * DAY);
      const hi = tb.lowerBound((d + 1) * DAY);
      const out = this.emptyTable(this.clock);
      out.append(Array.from({ length: hi - lo }, (_, k) => tb.record(lo + k)));
      return out;
    }
    const hit = this.read.get(d);
    if (hit && hit.at === this.changedAll) {
      this.read.delete(d);
      this.read.set(d, hit);
      return hit.tb;
    }
    const cols = this.readSegment(this.store, d);
    if (!cols) return null;
    const tb = this.emptyTable(this.clock);
    tb.appendColumns(cols);
    this.read.set(d, { at: this.changedAll, tb });
    if (this.read.size > READ_DAYS) this.read.delete(this.read.keys().next().value as number);
    return tb;
  }

  /** A new table on the ledger's clock, key names and folders. */
  private emptyTable(clock: DayClock): RowTable {
    const tb = new RowTable();
    tb.clock = clock;
    tb.keyNames = this.rows.keyNames;
    tb.setFolders(this.folders);
    tb.titles = this.titles;
    return tb;
  }

  /**
   * Loads the copy and returns when it was saved; 0 when there is none or it is of another source
   * or format. A segment that cannot be read leaves the days it holds pending.
   */
  async restore(): Promise<number> {
    const store = this.store;
    if (!store) return 0;
    const index = await store.open();
    if (index === "other") return 0;
    if (index === "none") return this.restoreLegacy(store);
    this.adoptClock(savedClock(index.clock));
    for (const [session, folder] of await store.readFolders())
      if (!this.folders.has(session)) this.folders.set(session, folder);
    this.rows.setFolders(this.folders);
    // Restored again when initial() failed and poll() runs it again; start empty to avoid duplicates.
    const tb = this.emptyTable(this.clock);
    const names = await store.segmentNames();
    const broken: number[] = [];
    const lacking = new Set<string>();
    const frozen = new Set<number>();
    const rowFrom = this.rowFrom();
    // Days older than ROW_DAYS are rolled up as they are read, so their rows never sit in memory all at once.
    let day = Number.NaN;
    let read = 0;
    const done = (): void => {
      if (!(day < rowFrom) || broken.includes(day) || !store.whole(day)) return;
      const lo = tb.lowerBound(day * DAY);
      const hi = tb.lowerBound((day + 1) * DAY);
      if (lo === hi) return;
      rollUp(tb, lo, hi);
      frozen.add(day);
    };
    const lackingFrom = this.date(-LACKING_DAYS);
    for await (const seg of store.segments(names)) {
      if (!("error" in seg) && lacksColumns(seg) && seg.n)
        for (const day of [seg.cols.t[0], seg.cols.t[seg.n - 1]].map((t) => this.date(0, t)))
          if (day > lackingFrom) lacking.add(day);
      if ("error" in seg) broken.push(seg.utcDay);
      else if (seg.delta) mergeInto(tb, recordsOf(seg), () => {});
      else {
        done();
        day = seg.utcDay;
        tb.appendColumns(seg);
      }
      if (!("error" in seg) && (read += seg.n) >= RESTORE_GC_ROWS) {
        read = 0;
        collect();
      }
      if (this.stopped) return 0;
    }
    done();
    tb.sort();
    tb.compactEntries();
    tb.trim();
    this.rows = tb;
    this.frozen = frozen;
    this.opened.clear();
    this.read.clear();
    this.clockSeen = Number(index.savedAt) || 0;
    this.oldest = index.oldest || "";
    this.pending = new Set(index.missing || []);
    this.lacking = [...lacking].sort().reverse();
    this.savedMeta = this.metaState();
    this.dirty = new Map();
    for (const d of broken) this.markBroken(d);
    tb.stringsBase = tb.strings();
    this.changedAll = ++this.version;
    return Number(index.savedAt) || 0;
  }

  /**
   * Converts a single-file copy and returns when it was saved; 0 when missing, of another format or
   * source, or of format 2: the caller then fetches again every day magpie still has.
   */
  async restoreLegacy(store: SegmentStore): Promise<number> {
    const legacy = await store.readLegacy();
    if (!legacy) return 0;
    const tb = this.emptyTable(this.clock);
    tb.reserve(legacy.n);
    tb.appendColumns(legacy);
    tb.sort();
    this.rows = tb;
    this.oldest = legacy.oldest;
    this.pending = new Set(legacy.missing);
    for (let i = 0; i < tb.n; i++) this.dirty.set(Math.floor(tb.t[i] / DAY), null);
    tb.stringsBase = tb.strings();
    this.changedAll = ++this.version;
    return legacy.savedAt;
  }

  /**
   * The totals of each of magpie's days by its rules for a page's series: rows turned away and
   * magpie's own calls are listed but in no sum (usage/request_cells.go, IsRejected and IsProbe), and a
   * try handed on is no request (Totals.count).
   */
  totalsByDay(): Map<string, DayTotals> {
    const tb = this.rows;
    const sums: { calls: number; tokens: number; cost: CostSum }[] = [];
    for (let i = 0; i < tb.n; i++) {
      const f = tb.flags[i];
      if (f & (REJECTED | PROBE)) continue;
      const d = tb.day.ids[i];
      const sum = (sums[d] ??= { calls: 0, tokens: 0, cost: new CostSum() });
      if (!(f & HANDED_ON)) sum.calls += tb.weight(i);
      sum.tokens += tb.in[i] + tb.out[i] + tb.cr[i] + tb.cw[i];
      if (tb.priced[i]) costInto(sum.cost, tb, i);
    }
    const out = new Map<string, DayTotals>();
    for (let d = 0; d < sums.length; d++) {
      const s = sums[d];
      if (s) out.set(tb.day.values[d], { calls: s.calls, tokens: s.tokens, cost: s.cost.value() });
    }
    return out;
  }

  /**
   * The totals of the rows with start ≤ t < end by magpie's rules for a page's totals (see
   * totalsByDay; a request canceled is not also failed), and how many rows there are in all.
   */
  totalsIn(start: number, end: number): SpanTotals {
    // The spans checked are recent, but a rolled-up day is put back as rows: totals count rows by minute.
    this.thawSpan(start, end);
    const tb = this.rows;
    const sum = {
      rows: 0,
      calls: 0,
      errors: 0,
      canceled: 0,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0,
    };
    for (let i = tb.lowerBound(start); i < tb.n && tb.t[i] < end; i++) {
      sum.rows++;
      const f = tb.flags[i];
      if (f & (REJECTED | PROBE)) continue;
      if (!(f & HANDED_ON)) {
        sum.calls++;
        if (f & CANCELED) sum.canceled++;
        else if (f & FAILED) sum.errors++;
      }
      sum.input += tb.in[i];
      sum.output += tb.out[i];
      sum.cacheRead += tb.cr[i];
      sum.cacheWrite += tb.cw[i];
      if (tb.priced[i]) sum.cost += tb.cost[i];
    }
    return sum;
  }

  /** Startup: load the saved copy and fetch the days since, or fetch backwards day by day up to keepDays. */
  initial(): Promise<void> {
    return this.sync.initial();
  }

  /** Records magpie added or changed since the last successful poll; see LedgerSync.catchUp. */
  poll(): Promise<void> {
    return this.sync.poll();
  }

  /** Polls first when the last poll is older than `maxAge` ms, waiting `wait` ms at most; see LedgerSync.freshen. */
  freshen(maxAge: number, wait: number): Promise<void> {
    return this.sync.freshen(maxAge, wait);
  }

  /** Polls, checks today and yesterday while it may still change, reads pending days; see LedgerSync.sweep. */
  sweep(): Promise<void> {
    return this.sync.sweep();
  }

  /** Refetches one of magpie's days; see LedgerSync.refetchDay. */
  refetchDay(day: string, checkGone = true): Promise<void> {
    return this.sync.refetchDay(day, checkGone);
  }

  loadKeyNames(): Promise<void> {
    return this.sync.loadKeyNames();
  }

  start(): void {
    this.sync.start();
  }

  stop(): void {
    this.stopped = true;
    this.sync.stop();
  }

  /**
   * Every row on its own, rolled-up days read from their segments, for tests and diagnostics; views
   * read the table rowsFor gives by index.
   */
  records(): LedgerRow[] {
    const tb = this.rows;
    if (!this.frozen.size) return tb.records();
    const out: LedgerRow[] = [];
    for (let i = 0; i < tb.n; ) {
      const d = Math.floor(tb.t[i] / DAY);
      const end = tb.lowerBound((d + 1) * DAY);
      if (this.frozen.has(d)) out.push(...(this.dayRows(d)?.records() || []));
      else for (let k = i; k < end; k++) out.push(tb.record(k));
      i = end;
    }
    return out;
  }

  status(): LedgerStatus {
    return {
      ready: this.ready,
      rows: this.rows.rowCount(),
      oldest: this.oldest,
      keepDays: this.keepDays,
      cut: this.oldest !== "" && this.oldest <= this.date(-(this.keepDays - 1)),
      syncedAt: this.syncedAt,
      error: this.error && this.errorText ? t(this.errorText.text, this.errorText.params) : this.error,
      progress: this.progress,
      clock: pageClock(this.clock),
    };
  }
}
