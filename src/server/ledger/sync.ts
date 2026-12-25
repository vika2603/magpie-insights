// Keeps the ledger in step with magpie. Data comes from GET /v1/magpie/usage/requests?period=…&offset=…
// (500 rows per page, newest first, with the totals of the whole period and of each hour or day).
// Paging day by day takes about 1.5 s for 20,000 rows and 0.02 s for the last hour.
//   - On start: load the saved copy and refetch whole days from the day before it was saved up to
//     today, and the days magpie has before the copy begins; without a usable copy, fetch every day
//     magpie has, up to keepDays days backwards from today.
//   - Then: every 20 s while a view, AI or API request came in within IDLE_MS, and before a view
//     when the last poll is older than a few seconds (freshen), poll (catchUp): fetch the rows from
//     the minute the last successful poll began and merge by record id, and check the hour before
//     that minute against magpie's totals of it (checkSpan). magpie stamps a call with its start and
//     writes it when it ends, and reads calls from agents' session files as they are written, so rows
//     land there late; a span whose totals differ is narrowed down and read again (mend).
//   - Every 10 minutes (hourly while idle), sweep: poll, check today's hours before that minute the
//     same way, and yesterday's while it may still change (SETTLE_MS), after which yesterday is read
//     whole once; drop records past retention, and save.
//   - After the startup load and each sweep, refetch the older days whose totals changed in magpie
//     (refetchChangedDays).
// A magpie that does not know ranges with minute ends (before 2026-11, internal/usage/period_range.go)
// is polled for a rolling window back to an hour before the last successful poll; each sweep reads its
// today whole, and its yesterday too while it may still change (SETTLE_MS).
import { HOUR } from "../../shared/constants.ts";
import type { Ledger } from "../ledger.ts";
import type { AccountsResponse, PageTotals, RawRequestRow, RequestsResponse, SeriesPoint } from "../magpie.ts";
import type { DayClock } from "../util.ts";
import { dayStart, debugFallback, hourStart, minutesOf, offsetAt, safeErrorMessage } from "../util.ts";
import { daySpan } from "./clock.ts";

const PAGE = 500;
const MINUTE = 60000;
const POLL_MS = 20000;
const SWEEP_MS = 10 * 60000;
/** Without a view, AI or API request for this long the poll stops and the sweep runs every IDLE_SWEEP_MS. */
const IDLE_MS = 5 * 60000;
const IDLE_SWEEP_MS = HOUR;
/**
 * Without ranges with minute ends, a poll reads a rolling window from an hour before the last
 * successful poll began; this much more covers the time the pages take to read.
 */
const POLL_SLACK_MS = 60000;
/**
 * Each poll checks this span before the minute its rows begin at against magpie's totals. magpie
 * writes a gateway try when it ends, stamped with its start (internal/gateway/observe.go), and gives
 * a vendor 10 minutes to begin answering and an image up to 60 (upstream_transport.go).
 */
const CHECK_MS = HOUR;
/**
 * How long after magpie's day ends its hours are still checked at each sweep, before it is read whole
 * once: what lands later than the poll's check, calls that ran long and session files read late.
 */
const SETTLE_MS = 3 * 3600000;
/** A poll further back than this reads a rolling window: magpie sums a range by hour up to 48 hours. */
const RANGE_POLL_MAX_MS = 40 * HOUR;
/** A span whose totals differ from magpie's is read again whole with at most this many rows, else split. */
const MEND_ROWS = 40;
const SPLIT = 4;
/** magpie sums a picked range by day up to this many days, and by week beyond (usage/ledger.go, timeline). */
const RANGE_DAYS = 60;
/** A sweep refetches at most this many older days, newest first, so polls do not wait long behind it. */
const MAX_REFETCH_DAYS = 8;
/** While requests come in, a sync that has not moved for this long is stuck (see stuck). */
const STUCK_MS = 2 * 60000;

export type PageFetcher = (period: string, offset: number, limit?: number) => Promise<RequestsResponse>;

/** A day's totals as magpie counts them in a page's series; see SeriesPoint. */
export interface DayTotals {
  calls: number;
  tokens: number;
  cost: number;
}

/**
 * A span's totals as magpie counts them in a page (PageTotals), and the rows it lists, counted or
 * not; a point of a page's series has no row count.
 */
export interface SpanTotals {
  rows?: number;
  calls: number;
  errors: number;
  canceled: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
}

const COUNTS = ["calls", "errors", "canceled", "input", "output", "cacheRead", "cacheWrite"] as const;

const NONE: Readonly<SpanTotals> = {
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

const spanTotalsOf = (p: PageTotals, rows?: number): SpanTotals => ({
  rows,
  calls: p.calls || 0,
  errors: p.errors || 0,
  canceled: p.canceled || 0,
  input: p.input || 0,
  output: p.output || 0,
  cacheRead: p.cache_read || 0,
  cacheWrite: p.cache_write || 0,
  cost: p.cost || 0,
});

/**
 * A span read whole whose totals still differed from magpie's: the two count something apart, so
 * the difference is no row to read.
 */
interface Residual {
  start: number;
  end: number;
  diff: SpanTotals;
}

/** `t`, a whole minute, as an end of magpie's picked ranges: its date and time in magpie's day zone. */
export function rangeMinute(t: number, c: DayClock): string {
  const zone = minutesOf(offsetAt(c, t), t) - c.shift * 60;
  return new Date(t + zone * MINUTE).toISOString().slice(0, 16);
}

/** [a, b), whole minutes, in SPLIT parts of whole minutes, the newest first. */
function splitSpan(a: number, b: number): [number, number][] {
  const step = Math.max(1, Math.ceil((b - a) / MINUTE / SPLIT)) * MINUTE;
  const out: [number, number][] = [];
  for (let y = b; y > a; y -= step) out.push([Math.max(a, y - step), y]);
  return out;
}

/** The totals of series points summed. */
function totalsOf(points: readonly SeriesPoint[]): DayTotals {
  const sum = { calls: 0, tokens: 0, cost: 0 };
  for (const p of points) {
    sum.calls += p.calls || 0;
    sum.tokens += (p.input || 0) + (p.output || 0) + (p.cache_read || 0) + (p.cache_write || 0);
    sum.cost += p.cost || 0;
  }
  return sum;
}

/** Equal but for the rounding of costs summed in another order. */
const sameTotals = (a: DayTotals, b: DayTotals): boolean =>
  a.calls === b.calls && a.tokens === b.tokens && Math.abs(a.cost - b.cost) <= 1e-6 * Math.max(1, Math.abs(a.cost));

export class LedgerSync {
  ledger: Ledger;
  page: PageFetcher;
  accounts: (() => Promise<AccountsResponse>) | null;
  timers: NodeJS.Timeout[] = [];
  loading = false;
  busy: Promise<void> = Promise.resolve();
  /** When each recent day was last read in full, ms. */
  readAt = new Map<string, number>();
  /** The poll queued or running; a poll asked for meanwhile joins it. */
  polling: Promise<void> | null = null;
  /** When `polling` was asked for, by Date.now(). */
  pollAsked = 0;
  /** When the last poll ended, read or not, by Date.now(); 0 before the first. */
  polledAt = 0;
  /** When the read of the last successful poll or startup load began, by ledger.now(); 0 before. */
  caughtUpAt = 0;
  /** When a view, AI or API request last came in, by ledger.now(); 0 before the first. */
  activeAt = 0;
  /** When the requests coming in since then began, after an idle spell, by ledger.now(). */
  activeSince = 0;
  /** When a sync task last ended or magpie last gave it a page, by ledger.now(). */
  movedAt = 0;
  /** When the last sweep began, by ledger.now(). */
  sweptAt = 0;
  /** magpie's totals of each day as of its last full read, or as of a check that found the ledger's the same. */
  dayTotals = new Map<string, DayTotals>();
  /**
   * Whether magpie reads ranges with minute ends: unknown until a page gives back the period it was
   * asked for (test stubs do not), then tried once (probe).
   */
  ranges: "unknown" | "probe" | "yes" | "no" = "unknown";
  /** Range pages in a row whose hours were not the ledger clock's; see isRange. */
  misread = 0;
  /** The minute the last poll read rows from by range: magpie's rows from then on are in the ledger. Null after a rolling window. */
  rangeFrom: number | null = null;
  residuals: Residual[] = [];

  constructor(ledger: Ledger, page: PageFetcher, accounts: (() => Promise<AccountsResponse>) | null) {
    this.ledger = ledger;
    this.page = page;
    this.accounts = accounts;
  }

  /** One of magpie's pages; see stuck. */
  async read(period: string, offset: number, limit?: number): Promise<RequestsResponse> {
    const res = await this.page(period, offset, limit);
    this.movedAt = this.ledger.now();
    return res;
  }

  /**
   * All rows of a period, newest first, paging until a short page, and magpie's first page. Stops
   * after the first page when `accept` turns it down (`ok` false).
   */
  async fetchAll(
    period: string,
    accept?: (first: RequestsResponse) => boolean,
  ): Promise<{ rows: RawRequestRow[]; first: RequestsResponse; ok: boolean }> {
    const rows: RawRequestRow[] = [];
    let first: RequestsResponse = {};
    for (let offset = 0; !this.ledger.stopped; offset += PAGE) {
      const r = await this.read(period, offset);
      if (offset === 0) {
        first = r;
        if (this.ranges === "unknown" && typeof r.period === "string") this.ranges = "probe";
        if (accept && !accept(r)) return { rows, first, ok: false };
      }
      rows.push(...(r.rows || []));
      if ((r.rows || []).length < PAGE) break;
    }
    return { rows, first, ok: true };
  }

  /**
   * Whether `res` is magpie's page of the range `period` from minute `a`: magpie gave the period back
   * as asked, and its hourly series begins at the hour of `a`, so it read the ends by the ledger's
   * clock. A magpie that does not know such ranges reads 30 days instead; one whose clock is another
   * has it taken from the page, and after three such pages in a row its ranges are not used.
   */
  isRange(res: RequestsResponse, period: string, a: number): boolean {
    if (res.period !== period) {
      if (this.ranges === "probe") this.ranges = "no";
      return false;
    }
    if (Date.parse(res.series?.[0]?.time ?? "") === hourStart(a, this.ledger.clock)) {
      this.ranges = "yes";
      this.misread = 0;
      return true;
    }
    this.ledger.learnClock(res);
    if (++this.misread >= 3) this.ranges = "no";
    return false;
  }

  /** Whether to read magpie by ranges with minute ends: it knows them, or may. */
  rangesUsable(): boolean {
    return this.ranges === "probe" || this.ranges === "yes";
  }

  /** The range [a, b) of whole minutes, as a period of magpie's. */
  rangeOf(a: number, b: number): string {
    const c = this.ledger.clock;
    return `${rangeMinute(a, c)}..${rangeMinute(b, c)}`;
  }

  /** magpie's page of one row of the range [a, b), for its totals; null when it read the range otherwise (isRange). */
  async rangeTotals(a: number, b: number): Promise<RequestsResponse | null> {
    const period = this.rangeOf(a, b);
    const res = await this.read(period, 0, 1);
    return this.isRange(res, period, a) ? res : null;
  }

  /**
   * Whether magpie's totals of [a, b) differ from the ledger's only as the residuals within it do;
   * rows are compared where magpie's totals count them.
   */
  agrees(theirs: SpanTotals, ours: SpanTotals, a: number, b: number): boolean {
    const want = { ...NONE };
    for (const r of this.residuals) {
      if (r.start < a || r.end > b) continue;
      want.rows = (want.rows ?? 0) + (r.diff.rows ?? 0);
      for (const k of COUNTS) want[k] += r.diff[k];
      want.cost += r.diff.cost;
    }
    if (theirs.rows !== undefined && theirs.rows - (ours.rows ?? 0) !== want.rows) return false;
    for (const k of COUNTS) if (theirs[k] - ours[k] !== want[k]) return false;
    return Math.abs(theirs.cost - ours.cost - want.cost) <= 1e-6 * Math.max(1, Math.abs(theirs.cost));
  }

  /**
   * Checks [a, b), whole minutes of up to 48 hours, against magpie's totals and row count of it from
   * one page of one row. When they differ, mends the hours whose totals differ, and then the whole
   * span if it still differs: by rows magpie lists but counts in no total, such as those it turned away.
   */
  async checkSpan(a: number, b: number): Promise<void> {
    const l = this.ledger;
    if (a >= b) return;
    // A residual counts only within a span that holds it whole; residuals do not overlap.
    for (const r of this.residuals) {
      if (r.start < a && r.end > a) a = r.start;
      if (r.start < b && r.end > b) b = r.end;
    }
    const res = await this.rangeTotals(a, b);
    if (!res) return;
    const whole = spanTotalsOf(res, res.total);
    if (this.agrees(whole, l.totalsIn(a, b), a, b)) return;
    for (const p of res.series || []) {
      if (l.stopped) return;
      const t = Date.parse(p.time);
      const from = Math.max(t, a);
      const to = Math.min(t + HOUR, b);
      if (from < to) await this.mend(from, to, spanTotalsOf(p));
    }
    if (!l.stopped) await this.mend(a, b, whole);
  }

  /**
   * Brings [a, b) of whole minutes in line with magpie, whose totals of it are `theirs`: when the
   * ledger's differ beyond the residuals, a span of up to MEND_ROWS rows or a minute is read again
   * whole, and a larger one is split, newest first, each part checked by its own totals, until the
   * whole agrees. Calls written late are most often the newest ones.
   */
  async mend(a: number, b: number, theirs: SpanTotals): Promise<void> {
    const l = this.ledger;
    const ours = l.totalsIn(a, b);
    if (this.agrees(theirs, ours, a, b)) return;
    if ((ours.rows ?? 0) <= MEND_ROWS || b - a <= MINUTE) return this.reread(a, b);
    for (const [x, y] of splitSpan(a, b)) {
      const part = await this.rangeTotals(x, y);
      if (!part || l.stopped) return;
      await this.mend(x, y, spanTotalsOf(part, part.total));
      if (this.agrees(theirs, l.totalsIn(a, b), a, b)) return;
    }
  }

  /**
   * Reads magpie's range [a, b) whole in place of the ledger's rows there (mergeDay). When their
   * totals still differ, the difference is noted as a residual of the span.
   */
  async reread(a: number, b: number): Promise<void> {
    const l = this.ledger;
    const period = this.rangeOf(a, b);
    const { rows, first, ok } = await this.fetchAll(period, (res) => this.isRange(res, period, a));
    if (!ok || l.stopped) return;
    l.mergeDay(rows, [a, b]);
    this.residuals = this.residuals.filter((r) => r.end <= a || r.start >= b);
    const diff = spanTotalsOf(first, first.total);
    const ours = l.totalsIn(a, b);
    if (this.agrees(diff, ours, a, b)) return;
    diff.rows = (diff.rows ?? 0) - (ours.rows ?? 0);
    for (const k of COUNTS) diff[k] -= ours[k];
    diff.cost -= ours.cost;
    this.residuals.push({ start: a, end: b, diff });
  }

  /**
   * Refetches one of magpie's days and merges it. With `checkGone`, also removes local rows that
   * magpie no longer has, within the span its page covers alone; days fetched at startup had no
   * local rows, so they skip the check.
   */
  async refetchDay(day: string, checkGone = true): Promise<void> {
    const l = this.ledger;
    if (l.stopped) return;
    const { rows: raw, first } = await this.fetchAll(`${day}..${day}`);
    if (l.stopped) return;
    l.learnClock(first);
    // The hourly series of a day sums to the day's point in a range's series.
    if (first.series?.length) this.dayTotals.set(day, totalsOf(first.series));
    l.mergeDay(raw, checkGone ? daySpan(first) : null);
  }

  /** Refetches a day; when that fails the day stays pending instead of ending the sync. */
  async fetchDay(day: string, checkGone: boolean): Promise<void> {
    const l = this.ledger;
    try {
      const at = l.now();
      await this.refetchDay(day, checkGone);
      l.markFetched(day);
      this.readAt.set(day, at);
    } catch (e) {
      l.markPending(day);
      l.setError(e);
      l.log(`sync ${day}: ${l.error}`);
    }
  }

  /**
   * Refetches the days from the retention limit up to yesterday, other than `skip`, whose rows magpie
   * added, changed or removed since they were read: their totals in magpie's daily series differ from
   * magpie's totals when the day was last read in full, or, for a day not read since the start, from
   * the ledger's. magpie brings rows for past days at any time (reported calls, other computers'
   * shared days, a session file read for the first time, a session call found served by the
   * gateway, a clear; internal/usage/feed.go). Two range pages of one row each tell them, a few
   * hundredths of a second once magpie has cached the days. The change feed (?cursor=) is not used:
   * once anything changed it rereads magpie's whole usage log on every read, 3–4 s, and the ids of
   * the rows it reports gone are not on the request pages, so they cannot be matched to the ledger's.
   * A day magpie has nothing of keeps its rows, as at startup, and so does magpie's first day.
   */
  async refetchChangedDays(skip: readonly string[], now: number, max = MAX_REFETCH_DAYS): Promise<void> {
    const l = this.ledger;
    const oldest = l.date(-(l.keepDays - 1), now);
    for (const d of this.dayTotals.keys()) if (d < oldest) this.dayTotals.delete(d);
    const theirs = new Map<string, DayTotals>();
    for (let back = l.keepDays - 1; back >= 1 && !l.stopped; back -= RANGE_DAYS) {
      const to = Math.max(1, back - RANGE_DAYS + 1);
      const res = await this.read(`${l.date(-back, now)}..${l.date(-to, now)}`, 0, 1);
      for (const p of res.series || []) theirs.set(String(p.time).slice(0, 10), totalsOf([p]));
    }
    let ours: Map<string, DayTotals> | null = null;
    let firstSeen = false;
    const changed: { day: string; first: boolean }[] = [];
    for (const day of [...theirs.keys()].sort()) {
      const m = theirs.get(day) as DayTotals;
      if (!m.calls && !m.tokens) continue;
      const first = !firstSeen;
      firstSeen = true;
      if (day < oldest || skip.includes(day) || day >= l.date(0, now)) continue;
      const known = this.dayTotals.get(day);
      if (known) {
        if (!sameTotals(known, m)) changed.push({ day, first });
        continue;
      }
      ours ??= l.totalsByDay();
      if (sameTotals(ours.get(day) ?? { calls: 0, tokens: 0, cost: 0 }, m)) this.dayTotals.set(day, m);
      else changed.push({ day, first });
    }
    changed.reverse();
    for (const { day, first } of changed.slice(0, max)) {
      if (l.stopped) return;
      await this.fetchDay(day, !first);
    }
  }

  /** refetchChangedDays, whose failure is logged without failing the startup load or sweep it ends. */
  async checkOlderDays(skip: readonly string[], now: number, max?: number): Promise<void> {
    try {
      await this.refetchChangedDays(skip, now, max);
    } catch (e) {
      if (!this.ledger.stopped) this.ledger.log(`older days: ${safeErrorMessage(e)}`);
    }
  }

  /** Days still pending, newest first, that are not in `days` yet. */
  pendingBesides(days: readonly string[]): string[] {
    return [...this.ledger.pending].filter((d) => !days.includes(d)).sort((a, b) => (a < b ? 1 : -1));
  }

  /**
   * Reads the names of magpie's upstream API keys into the ledger; without a list the known names
   * are kept.
   */
  async loadKeyNames(): Promise<void> {
    const l = this.ledger;
    if (!this.accounts || l.stopped) return;
    const res = await this.accounts().catch(debugFallback("read magpie's accounts for the key names", null));
    if (!Array.isArray(res?.data) || l.stopped) return;
    l.applyKeyNames(res.data);
  }

  /** Runs one sync task at a time; later tasks wait their turn. */
  queue(task: () => Promise<void>): Promise<void> {
    const l = this.ledger;
    const run = this.busy
      .then(task)
      .catch((e: unknown) => {
        l.setError(e);
        l.log(`sync: ${l.error}`);
      })
      .finally(() => {
        this.movedAt = l.now();
      });
    this.busy = run;
    return run;
  }

  /** Startup: load the saved copy and fetch the days since, or fetch backwards day by day up to keepDays. */
  initial(): Promise<void> {
    const l = this.ledger;
    if (l.stopped) return Promise.resolve();
    this.loading = true;
    const run = this.queue(async () => {
      if (l.stopped) return;
      const now = l.now();
      const limit = l.date(-(l.keepDays - 1), now);
      const savedAt = l.ready ? 0 : await l.restore();
      if (l.stopped) return;
      const days: string[] = [];
      /** The days read again though the saved copy has them. */
      const saved = new Set<string>();
      // magpie's first day may be cut partway through, so rows of it that magpie lacks are kept.
      let magpieFirst = "";
      if (savedAt && l.date(0, savedAt) >= limit) {
        l.markReady();
        for (let i = 0; l.date(-i, now) >= l.date(-1, savedAt); i++) {
          const day = l.date(-i, now);
          days.push(day);
          if (day <= l.date(0, savedAt)) saved.add(day);
        }
        // A copy that begins after the limit may lack days magpie has, as one kept for fewer days does;
        // when magpie's first day cannot be read, the next start looks again.
        if (l.oldest > limit) {
          const all = await this.read("all", 0).catch(debugFallback("read magpie's first day", null));
          if (l.stopped) return;
          const time = all?.series?.[0]?.time;
          if (time) {
            magpieFirst = String(time).slice(0, 10);
            const first = magpieFirst < limit ? limit : magpieFirst;
            for (let i = 0; l.date(-i, now) >= first; i++) if (l.date(-i, now) < l.oldest) days.push(l.date(-i, now));
            l.reachBack(first);
          }
        }
      } else {
        const all = await this.read("all", 0);
        if (l.stopped) return;
        magpieFirst = String(all.series?.[0]?.time || l.date(0, now)).slice(0, 10);
        const first = magpieFirst < limit ? limit : magpieFirst;
        for (let i = 0; l.date(-i, now) >= first; i++) days.push(l.date(-i, now));
        // Restored rows of days magpie no longer has are kept; the days it has are fetched again.
        l.reachBack(first);
        if (l.rows.n) l.markReady();
      }
      days.push(...this.pendingBesides(days).filter((d) => d >= limit));
      l.startProgress(days.length - saved.size);
      for (const d of days) {
        await this.fetchDay(d, l.ready && d > magpieFirst);
        if (l.stopped) return;
        if (!saved.has(d)) l.stepProgress();
      }
      // Today's page may have shown another clock than the one the days were named by.
      for (const d of [l.date(0, now), l.date(-1, now)]) {
        if (days.includes(d)) continue;
        await this.fetchDay(d, l.ready && d > magpieFirst);
        if (l.stopped) return;
      }
      // Polls wait for the startup load anyway, so every changed day is read now.
      await this.checkOlderDays([...days, ...l.pending], now, Infinity);
      if (l.stopped) return;
      l.dropExpired(now);
      l.markReady();
      l.markSynced();
      this.caughtUpAt = now;
      if (!l.pending.size) l.setError(null);
      await l.save();
    });
    run.finally(() => {
      this.loading = false;
    });
    return run;
  }

  /**
   * Reads again the recent days whose saved rows do not tell which model answered them (Ledger.servedUnknown), newest
   * first and each as a task of its own, so that polls go on between them. Rows magpie no longer has stay as they are.
   */
  async fillServed(): Promise<void> {
    const l = this.ledger;
    for (const day of l.servedUnknown.splice(0)) {
      if (l.stopped) return;
      await this.queue(async () => {
        await this.refetchDay(day, false);
        await l.save();
      });
    }
  }

  /**
   * magpie's rolling window from an hour before the last successful poll or startup load began up to
   * `now`, so a poll after an idle spell, a sleep or failed polls closes the whole gap.
   */
  pollPeriod(now: number): string {
    if (!this.caughtUpAt) return "last:1h";
    const span = Math.min(now - this.caughtUpAt + HOUR + POLL_SLACK_MS, this.ledger.keepDays * 24 * HOUR);
    return `last:${Math.ceil(span / 1000)}s`;
  }

  /**
   * Reads what magpie wrote since the last successful poll or startup load, which began at
   * `caughtUpAt`: by range, its rows from that minute on and a check of the hour before it
   * (checkSpan) unless `check` is false; otherwise its rolling window back to an hour before
   * (pollPeriod). Returns whether the ledger caught up to `at`; not when magpie read a range
   * otherwise, which the next poll reads again.
   */
  async catchUp(at: number, check = true): Promise<boolean> {
    const l = this.ledger;
    const from = Math.floor(this.caughtUpAt / MINUTE) * MINUTE;
    if (this.rangesUsable() && this.caughtUpAt && at - from < RANGE_POLL_MAX_MS) {
      // The range runs past `at` for a magpie whose clock is ahead; its hours stay within 48.
      const period = this.rangeOf(from, hourStart(at, l.clock) + 2 * HOUR);
      const { rows, first, ok } = await this.fetchAll(period, (res) => this.isRange(res, period, from));
      if (l.stopped) return false;
      if (ok) {
        l.learnClock(first);
        l.merge(rows);
        if (check) await this.checkSpan(from - CHECK_MS, from);
        if (l.stopped) return false;
        this.rangeFrom = from;
        this.caughtUpAt = at;
        return true;
      }
      if (this.rangesUsable()) return false;
    }
    const { rows, first } = await this.fetchAll(this.pollPeriod(at));
    if (l.stopped) return false;
    l.learnClock(first);
    l.merge(rows);
    this.rangeFrom = null;
    this.caughtUpAt = at;
    return true;
  }

  /** Records magpie added or changed since the last successful poll; see catchUp. */
  poll(): Promise<void> {
    const l = this.ledger;
    if (l.stopped) return Promise.resolve();
    if (this.polling) return this.polling;
    // magpie's client caches the account list for a minute, so this mostly reads the cache.
    this.loadKeyNames();
    // When the startup fetch failed (for example magpie was not up yet), start over.
    if (!l.ready) return this.loading ? this.busy : this.initial();
    const run = this.queue(async () => {
      try {
        if (l.stopped || !(await this.catchUp(l.now()))) return;
        l.markSynced();
        l.setError(null);
      } finally {
        this.polledAt = Date.now();
      }
    });
    this.polling = run;
    this.pollAsked = Date.now();
    void run.finally(() => {
      if (this.polling === run) this.polling = null;
    });
    return run;
  }

  /**
   * Polls when the last poll ended more than `maxAge` ms ago, or joins the poll under way, and waits
   * for it until `wait` ms after it was asked for. A view then shows what magpie recorded seconds
   * ago rather than up to POLL_MS ago, and a poll that hangs holds up views for `wait` ms once.
   */
  async freshen(maxAge: number, wait: number): Promise<void> {
    const l = this.ledger;
    // The startup load reads up to now anyway, and a poll would wait in the queue behind it.
    if (!l.ready || l.stopped || this.loading) return;
    if (!this.polling && Date.now() - this.polledAt < maxAge) return;
    const run = this.poll();
    const left = this.pollAsked + wait - Date.now();
    if (left <= 0) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([run, new Promise<void>((r) => (timer = setTimeout(r, left)))]);
    clearTimeout(timer);
  }

  /**
   * Whether yesterday may still have changed since it was last read in full: it was not read since
   * SETTLE_MS after it ended.
   */
  unsettled(yesterday: string, today: string): boolean {
    return !((this.readAt.get(yesterday) ?? 0) >= dayStart(today, this.ledger.clock) + SETTLE_MS);
  }

  /**
   * Polls, then checks today's hours before the minute the poll read rows from against magpie's
   * totals and, while it may still change, yesterday's; it reads yesterday whole once SETTLE_MS
   * after it ended, for changes no total shows. Without ranges, reads today and, while it may still
   * change, yesterday whole. Then reads pending days and the older days that changed (checkOlderDays),
   * and drops records past retention.
   */
  sweep(): Promise<void> {
    const l = this.ledger;
    if (l.stopped) return Promise.resolve();
    this.sweptAt = l.now();
    return this.queue(async () => {
      if (!l.ready || l.stopped) return;
      const now = l.now();
      const today = l.date(0, now);
      const yesterday = l.date(-1, now);
      for (const d of this.readAt.keys()) if (d < yesterday) this.readAt.delete(d);
      const keepFrom = dayStart(yesterday, l.clock);
      this.residuals = this.residuals.filter((r) => r.end > keepFrom);
      const caught =
        this.rangesUsable() &&
        (await this.catchUp(now, false).catch((e: unknown) => {
          l.log(`sweep poll: ${safeErrorMessage(e)}`);
          return false;
        }));
      if (l.stopped) return;
      // What follows only checks what the ledger has.
      if (caught) l.markSynced();
      const unsettled = this.unsettled(yesterday, today);
      const days: string[] = [];
      const checked: string[] = [];
      const to = caught ? this.rangeFrom : null;
      if (to === null) days.push(...(unsettled ? [today, yesterday] : [today]));
      else {
        const midnight = dayStart(today, l.clock);
        checked.push(today);
        if (unsettled && now >= midnight + SETTLE_MS) days.push(yesterday);
        else if (unsettled) checked.push(yesterday);
        try {
          await this.checkSpan(midnight, to);
          if (checked.includes(yesterday)) await this.checkSpan(keepFrom, Math.min(midnight, to));
        } catch (e) {
          l.setError(e);
          l.log(`sync hours: ${l.error}`);
        }
      }
      const pending = this.pendingBesides(days);
      for (const d of [...days, ...pending]) await this.fetchDay(d, true);
      if (l.stopped) return;
      await this.checkOlderDays([...days, ...checked, ...pending], now);
      if (l.stopped) return;
      if (!l.pending.size) l.setError(null);
      l.dropExpired(now);
      l.markSynced();
      await l.save();
    });
  }

  /** Whether no view, AI or API request came in for IDLE_MS. */
  idle(now = this.ledger.now()): boolean {
    return now - this.activeAt >= IDLE_MS;
  }

  /**
   * Whether the sync is stuck: requests have come in for STUCK_MS, and in that time no sync task
   * ended and magpie gave no page, as when a read never returns. Failing polls, as while magpie is
   * down, are not stuck: they end.
   */
  stuck(now = this.ledger.now()): boolean {
    return this.timers.length > 0 && !this.idle(now) && now - Math.max(this.movedAt, this.activeSince) > STUCK_MS;
  }

  /**
   * Runs every POLL_MS once started: polls unless idle (or while the startup load has yet to succeed),
   * and sweeps SWEEP_MS after the last sweep began, or IDLE_SWEEP_MS while idle.
   */
  tick(): void {
    const now = this.ledger.now();
    const idle = this.idle(now);
    if (!idle || !this.ledger.ready) void this.poll();
    if (now - this.sweptAt >= (idle ? IDLE_SWEEP_MS : SWEEP_MS)) void this.sweep();
  }

  /**
   * Notes a view, AI or API request; the first after an idle spell polls at once, for the view to show
   * what is new. By range a sweep follows: idle sweeps moved the poll on, and calls written late
   * meanwhile may be older than the hour a poll checks.
   */
  active(): void {
    const l = this.ledger;
    const now = l.now();
    const resumed = this.idle(now);
    this.activeAt = now;
    if (resumed) this.activeSince = now;
    if (!resumed || !this.timers.length) return;
    void this.poll();
    if (l.ready && this.rangesUsable()) void this.sweep();
  }

  start(): void {
    this.sweptAt = this.ledger.now();
    this.loadKeyNames();
    void this.initial().then(() => this.fillServed());
    this.timers.push(setInterval(() => this.tick(), POLL_MS));
    for (const t of this.timers) t.unref?.();
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }
}
