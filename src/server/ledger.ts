// Local copy of magpie's request log (the last KEEP_DAYS days) for statistics over any time range
// and dimension.
//
// Data comes from GET /v1/magpie/usage/requests?period=…&offset=… (500 rows per page, newest
// first). The change feed (?cursor=) is not used: it rereads magpie's whole usage log on every page,
// 3–4 s per page, while paging day by day takes about 1.5 s for 20,000 rows and 0.02 s for the last
// hour.
//   - On start: load the saved copy (`file`) and refetch whole days from the day before it was saved
//     up to today; without a usable copy, fetch KEEP_DAYS days backwards from today.
//   - Then: every 20 s fetch the last hour and merge by record id; every 10 minutes refetch today and
//     yesterday in full to pick up records magpie added or changed later (for example tokens read
//     from agent session files), drop records that are gone and records past retention, and save.
// The copy is stored by column, each string once, gzip-compressed, in the system cache directory
// (chosen by the server), not in magpie's config directory, whose files magpie may sync elsewhere.
// Key-like fragments in error messages are masked before storing.
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { t } from "../shared/i18n.ts";
import type { LedgerProgress, LedgerStatus } from "../shared/types.ts";
import type { RawRequestRow, RequestsResponse } from "./magpie.ts";
import { TextError } from "./magpie.ts";
import { errorCode, localDate, maskKeys, safeErrorMessage } from "./util.ts";

export { maskKeys } from "./util.ts";

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

const PAGE = 500;
const POLL_MS = 20000;
const SWEEP_MS = 10 * 60000;
export const KEEP_DAYS = 92;

/** One request attempt as kept in the ledger. */
export interface LedgerRow {
  id: string;
  routeId: number;
  /** Request time, ms. */
  t: number;
  /** Local date YYYY-MM-DD and hour 0–23 of `t`, precomputed for grouping. */
  day: string;
  hour: number;
  agent: string;
  agentName: string;
  provider: string;
  providerName: string;
  account: string;
  access: string;
  key: string;
  keyName: string;
  model: string;
  req: string;
  effort: string;
  ep: string;
  session: string;
  stop: string;
  in: number;
  out: number;
  cr: number;
  cw: number;
  reasoning: number;
  upBytes: number;
  upSys: number;
  upTools: number;
  cost: number;
  priced: boolean;
  status: number;
  err: string;
  rejected: boolean;
  canceled: boolean;
  ms: number;
  ttft: number;
}

/**
 * Record id. Request rows have no id; when magpie rewrites a request (adding tokens or an error),
 * its time, route id and session stay the same. Rows without a route id (read from agent session
 * files) are told apart by session.
 */
const uidOf = (row: RawRequestRow): string =>
  row.route_id ? `${row.t}|${row.route_id}` : `${row.t}|${row.agent || ""}|${row.session || ""}`;

// Providers, keys and models repeat across hundreds of thousands of rows; keep one copy of each.
const strings = new Map<string, string>();
const intern = (s: string | undefined | null): string => {
  if (!s) return "";
  let v = strings.get(s);
  if (v === undefined) {
    v = s;
    strings.set(s, s);
  }
  return v;
};

/** Keeps the fields statistics need from a request row; time in ms with local date and hour. */
export function compact(row: RawRequestRow): LedgerRow {
  const t = Date.parse(row.t);
  return {
    id: uidOf(row),
    routeId: Number(row.route_id) || 0,
    t,
    day: Number.isFinite(t) ? intern(localDate(0, t)) : "",
    hour: Number.isFinite(t) ? new Date(t).getHours() : 0,
    agent: intern(row.agent),
    agentName: intern(row.agentName),
    provider: intern(row.provider),
    providerName: intern(row.providerName),
    account: intern(row.providerAccount),
    access: intern(row.access),
    key: intern(row.callerKeyId),
    keyName: intern(row.callerKeyName),
    model: intern(row.model),
    req: intern(row.req),
    effort: intern(row.effort),
    ep: intern(row.ep),
    session: intern(row.session || row.native_session || ""),
    stop: intern(row.stop),
    in: row.in || 0,
    out: row.out || 0,
    cr: row.cache_read || 0,
    cw: row.cache_write || 0,
    reasoning: row.reasoning || 0,
    upBytes: row.up_bytes || 0,
    upSys: row.up_parts?.system || 0,
    upTools: row.up_parts?.tools || 0,
    cost: row.cost || 0,
    priced: row.priced !== false,
    status: row.status || 0,
    err: intern(maskKeys(row.err)),
    rejected: Boolean(row.rejected),
    // magpie records requests the caller aborted as 499 (Canceled in internal/usage).
    canceled: row.status === 499,
    ms: row.ms || 0,
    ttft: row.ttft_ms || 0,
  };
}

type Field = keyof LedgerRow;
type StringField = { [K in Field]: LedgerRow[K] extends string ? K : never }[Field];
type BoolField = { [K in Field]: LedgerRow[K] extends boolean ? K : never }[Field];

// Columns of the saved copy. STRINGS columns hold indexes into the string table, BOOLS hold 0/1.
const FIELDS: readonly Field[] = [
  "id",
  "routeId",
  "t",
  "day",
  "hour",
  "agent",
  "agentName",
  "provider",
  "providerName",
  "account",
  "access",
  "key",
  "keyName",
  "model",
  "req",
  "effort",
  "ep",
  "session",
  "stop",
  "in",
  "out",
  "cr",
  "cw",
  "reasoning",
  "upBytes",
  "upSys",
  "upTools",
  "cost",
  "priced",
  "status",
  "err",
  "rejected",
  "canceled",
  "ms",
  "ttft",
];
const STRINGS = new Set<Field>([
  "day",
  "agent",
  "agentName",
  "provider",
  "providerName",
  "account",
  "access",
  "key",
  "keyName",
  "model",
  "req",
  "effort",
  "ep",
  "session",
  "stop",
  "err",
] satisfies StringField[]);
const BOOLS = new Set<Field>(["priced", "rejected", "canceled"] satisfies BoolField[]);
const FORMAT = 2;

type Column = (string | number)[];

interface Snapshot {
  format: number;
  source: string;
  savedAt: number;
  oldest: string;
  strings: string[];
  cols: Partial<Record<Field, Column>>;
}

const same = (a: LedgerRow, b: LedgerRow): boolean => {
  for (const k in b) if (a[k as Field] !== b[k as Field]) return false;
  return true;
};

export type PageFetcher = (period: string, offset: number) => Promise<RequestsResponse>;

export interface LedgerOptions {
  /** Fetches one page of request rows. */
  page: PageFetcher;
  log?: (msg: string) => void;
  now?: () => number;
  keepDays?: number;
  /** File for the saved copy; empty keeps the ledger in memory only. */
  file?: string;
  /** Data source (magpie address); a saved copy from another source is not loaded. */
  source?: string;
}

export class Ledger {
  page: PageFetcher;
  file: string;
  source: string;
  log: (msg: string) => void;
  now: () => number;
  keepDays: number;
  byId = new Map<string, LedgerRow>();
  rows: LedgerRow[] = [];
  sorted = true;
  ready = false;
  progress: LedgerProgress = { done: 0, total: 0 };
  oldest = "";
  syncedAt = 0;
  error = "";
  /** The error behind `error` when it is this plugin's own text; status() shows it in the reader's language. */
  errorText: TextError | null = null;
  /** Incremented on every change; caches keyed on it are invalidated by any merge or drop. */
  version = 0;
  timers: NodeJS.Timeout[] = [];
  loading = false;
  busy: Promise<void> = Promise.resolve();
  /** Set by stop(); pending sync work then neither fetches, merges nor writes the copy. */
  stopped = false;

  constructor({ page, log = () => {}, now = Date.now, keepDays = KEEP_DAYS, file = "", source = "" }: LedgerOptions) {
    this.page = page;
    this.file = file;
    this.source = source;
    this.log = log;
    this.now = now;
    this.keepDays = keepDays;
  }

  /** Merges a batch of rows: new ones are added, changed ones updated in place. Returns the number changed. */
  merge(raw: RawRequestRow[]): number {
    let changed = 0;
    for (const x of raw) {
      const r = compact(x);
      if (!Number.isFinite(r.t)) continue;
      const old = this.byId.get(r.id);
      if (old) {
        if (same(old, r)) continue;
        Object.assign(old, r);
      } else {
        this.byId.set(r.id, r);
        if (this.rows.length && r.t < this.rows[this.rows.length - 1].t) this.sorted = false;
        this.rows.push(r);
      }
      changed++;
    }
    if (changed) this.version++;
    return changed;
  }

  /** All rows of a period, newest first, paging until a short page. */
  async fetchAll(period: string): Promise<RawRequestRow[]> {
    const out: RawRequestRow[] = [];
    for (let offset = 0; !this.stopped; offset += PAGE) {
      const r = await this.page(period, offset);
      out.push(...(r.rows || []));
      if ((r.rows || []).length < PAGE) break;
    }
    return out;
  }

  /** Removes the rows that match `test`. */
  drop(test: (r: LedgerRow) => boolean): void {
    const before = this.rows.length;
    this.rows = this.rows.filter((r) => {
      if (!test(r)) return true;
      this.byId.delete(r.id);
      return false;
    });
    if (this.rows.length !== before) this.version++;
  }

  /**
   * Refetches a whole day and merges it. With `checkGone`, also removes local rows of that day that
   * magpie no longer has; days fetched at startup had no local rows, so they skip the check.
   */
  async refetchDay(day: string, checkGone = true): Promise<void> {
    if (this.stopped) return;
    const rows = await this.fetchAll(`${day}..${day}`);
    if (this.stopped) return;
    this.merge(rows);
    if (!checkGone) return;
    const keep = new Set(rows.map(uidOf));
    this.drop((r) => r.day === day && !keep.has(r.id));
  }

  /** Runs one sync task at a time; later tasks wait their turn. */
  queue(task: () => Promise<void>): Promise<void> {
    const run = this.busy.then(task).catch((e: unknown) => {
      this.error = safeErrorMessage(e);
      this.errorText = e instanceof TextError ? e : null;
      this.log(`sync: ${this.error}`);
    });
    this.busy = run;
    return run;
  }

  /** Startup: load the saved copy and fetch the days since, or fetch backwards day by day up to keepDays. */
  initial(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.loading = true;
    const run = this.queue(async () => {
      if (this.stopped) return;
      const now = this.now();
      const limit = localDate(-(this.keepDays - 1), now);
      const savedAt = this.ready ? 0 : await this.restore();
      if (this.stopped) return;
      const days: string[] = [];
      if (savedAt && localDate(0, savedAt) >= limit) {
        this.ready = true;
        for (let i = 0; localDate(-i, now) >= localDate(-1, savedAt); i++) days.push(localDate(-i, now));
      } else {
        const all = await this.page("all", 0);
        if (this.stopped) return;
        let first = String(all.series?.[0]?.time || localDate(0, now)).slice(0, 10);
        if (first < limit) first = limit;
        for (let i = 0; localDate(-i, now) >= first; i++) days.push(localDate(-i, now));
        this.oldest = first;
      }
      this.progress = { done: 0, total: days.length };
      for (const d of days) {
        await this.refetchDay(d, this.ready);
        if (this.stopped) return;
        this.progress.done++;
        this.error = "";
      }
      if (this.oldest < limit) {
        this.drop((r) => r.day < limit);
        this.oldest = limit;
      }
      this.ready = true;
      this.syncedAt = this.now();
      this.error = "";
      await this.save();
    });
    run.finally(() => {
      this.loading = false;
    });
    return run;
  }

  /** Writes all rows to the copy by column (temporary file, then rename), yielding between chunks so requests stay responsive. */
  async save(): Promise<void> {
    if (!this.file || !this.ready || this.stopped) return;
    try {
      const yieldTick = (): Promise<void> => new Promise((r) => setImmediate(r));
      const rows = this.all().slice();
      const index = new Map<string, number>();
      const table: string[] = [];
      const at = (v: string): number => {
        let i = index.get(v);
        if (i === undefined) {
          i = table.length;
          table.push(v);
          index.set(v, i);
        }
        return i;
      };
      const cols = Object.fromEntries(FIELDS.map((f) => [f, new Array<string | number>(rows.length)])) as Record<
        Field,
        Column
      >;
      const CHUNK = 30000;
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        for (let fi = 0; fi < FIELDS.length; fi++) {
          const f = FIELDS[fi];
          const v = r[f];
          if (STRINGS.has(f)) cols[f][i] = at(v as string);
          else if (BOOLS.has(f)) cols[f][i] = v ? 1 : 0;
          else cols[f][i] = v as string | number;
        }
        if (i > 0 && i % CHUNK === 0) {
          await yieldTick();
          if (this.stopped) return;
        }
      }
      // Serialize per column with event-loop yields so saving 300k rows does not stall incoming requests.
      const parts: string[] = [
        `{"format":${FORMAT},"source":${JSON.stringify(this.source)},"savedAt":${this.now()},"oldest":${JSON.stringify(this.oldest)},"strings":${JSON.stringify(table)},"cols":{`,
      ];
      for (let fi = 0; fi < FIELDS.length; fi++) {
        const f = FIELDS[fi];
        if (fi > 0) parts.push(",");
        parts.push(`${JSON.stringify(f)}:${JSON.stringify(cols[f])}`);
        if (rows.length >= CHUNK && fi % 4 === 3) {
          await yieldTick();
          if (this.stopped) return;
        }
      }
      parts.push("}}");
      const body = await gzip(parts.join(""));
      if (this.stopped) return;
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      await fs.writeFile(tmp, body, { mode: 0o600 });
      await fs.rename(tmp, this.file);
    } catch (e) {
      this.log(`save: ${safeErrorMessage(e)}`);
    }
  }

  /** Loads the copy and returns when it was saved; 0 when missing, of another format, or from another source. */
  async restore(): Promise<number> {
    if (!this.file) return 0;
    let snap: Snapshot;
    try {
      snap = JSON.parse((await gunzip(await fs.readFile(this.file))).toString("utf8"));
    } catch (e) {
      if (errorCode(e) !== "ENOENT") this.log(`restore: ${safeErrorMessage(e)}`);
      return 0;
    }
    const { cols, strings: table } = snap;
    if (snap.format !== FORMAT || snap.source !== this.source || !cols?.t) return 0;
    // When initial() failed, poll() runs it again and it restores again; start empty to avoid duplicates.
    this.rows = [];
    this.byId.clear();
    for (let i = 0; i < cols.t.length; i++) {
      const r: Record<string, string | number | boolean> = {};
      for (const f of FIELDS) {
        const v = cols[f]?.[i];
        if (STRINGS.has(f)) r[f] = intern(table[v as number]);
        else if (BOOLS.has(f)) r[f] = v === 1;
        else r[f] = v as string | number;
      }
      const row = r as unknown as LedgerRow;
      this.byId.set(row.id, row);
      this.rows.push(row);
    }
    this.sorted = false;
    this.oldest = snap.oldest || "";
    this.version++;
    return Number(snap.savedAt) || 0;
  }

  /** Records of the last hour, which include both new and updated ones. */
  poll(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    // When the startup fetch failed (for example magpie was not up yet), start over.
    if (!this.ready) return this.loading ? this.busy : this.initial();
    return this.queue(async () => {
      if (this.stopped) return;
      const rows = await this.fetchAll("last:1h");
      if (this.stopped) return;
      this.merge(rows);
      this.syncedAt = this.now();
      this.error = "";
    });
  }

  /** Refetches today and yesterday in full and drops records past retention. */
  sweep(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    return this.queue(async () => {
      if (!this.ready || this.stopped) return;
      const now = this.now();
      for (const d of [localDate(0, now), localDate(-1, now)]) await this.refetchDay(d);
      if (this.stopped) return;
      const limit = localDate(-(this.keepDays - 1), now);
      if (this.oldest < limit) {
        this.drop((r) => r.day < limit);
        this.oldest = limit;
      }
      this.syncedAt = this.now();
      await this.save();
    });
  }

  start(): void {
    this.initial();
    this.timers.push(
      setInterval(() => this.poll(), POLL_MS),
      setInterval(() => this.sweep(), SWEEP_MS),
    );
    for (const t of this.timers) t.unref?.();
  }

  stop(): void {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  /** All rows in ascending time order. */
  all(): LedgerRow[] {
    if (!this.sorted) {
      this.rows.sort((a, b) => a.t - b.t);
      this.sorted = true;
    }
    return this.rows;
  }

  status(): LedgerStatus {
    return {
      ready: this.ready,
      rows: this.byId.size,
      oldest: this.oldest,
      keepDays: this.keepDays,
      syncedAt: this.syncedAt,
      error: this.error && this.errorText ? t(this.errorText.text, this.errorText.params) : this.error,
      progress: this.progress,
    };
  }
}
