// Helpers shared by several views: magpie calls that tolerate missing endpoints, gateway-key
// settings, quota entries by account and their pacing, and the record fields and classification used
// by event lists.

import type { RecordKind } from "../../shared/constants.ts";
import { DAY, HOUR, MESSAGE_CHARS, NONE_KEY } from "../../shared/constants.ts";
import { localeTag, t } from "../../shared/i18n.ts";
import type { LedgerReader, RowTable } from "../ledger.ts";
import { buildAccountLookup } from "../lookup.ts";
import type {
  AccountRecord,
  Magpie,
  QuotaEntry,
  QuotaHistoryEntry,
  QuotaHistoryPoint,
  QuotaWindow,
  TraceResponse,
  TraceRoute,
} from "../magpie.ts";
import {
  answeredByOther,
  DIMENSIONS,
  gatewayKeyName,
  isFailed,
  isProbe,
  isRejected,
  keyServed,
  upKeyLabel,
} from "../stats.ts";
import type { DayClock } from "../util.ts";
import { debugFallback, localStamp, maskKeys, safeErrorMessage } from "../util.ts";
import { filterOptions } from "./filter.ts";
import type { EventRow, GatewayKeysResult, QuotaBurn, QuotaCourse, QuotaCycle, QuotaPace, QuotaRise } from "./types.ts";

export const PAGE_SIZE = 50;

/** `v` to six significant digits: more than the page shows, and short in the JSON. */
export function sig(v: number): number;
export function sig(v: number | null): number | null;
export function sig(v: number | null): number | null {
  return v ? Number(v.toPrecision(6)) : v;
}

/** Narrows `v` to one of the literals in `list`. */
export function oneOf<T extends string>(list: readonly T[], v: string): v is T {
  return (list as readonly string[]).includes(v);
}

/** Compares names as the page's language orders them, with the numbers in them by value. */
export function nameOrder(): (a: string, b: string) => number {
  return new Intl.Collator(localeTag(), { numeric: true, sensitivity: "base" }).compare;
}

/* ------------------------------ magpie calls ------------------------------ */
// Test stubs and older magpie versions may lack some endpoints, so the optional ones are checked
// before calling; every failure degrades to "no data".

/** magpie's account list, or null when it is unavailable. */
export async function fetchAccounts(magpie: Magpie): Promise<AccountRecord[] | null> {
  if (typeof magpie.accounts !== "function") return null;
  const res = await magpie.accounts().catch(debugFallback("read magpie's accounts", null));
  return Array.isArray(res?.data) ? res.data : null;
}

/** magpie's live trace, or null when it is unavailable; the ledger keeps the project folders of its sessions. */
export async function fetchTrace(magpie: Magpie, ledger: LedgerReader): Promise<TraceResponse | null> {
  if (typeof magpie.trace !== "function") return null;
  const tr = await magpie.trace().catch(debugFallback("read magpie's trace", null));
  if (tr?.routes) ledger.noteFolders(tr.routes);
  return tr;
}

/** How records name a trace route's gateway key and agent. */
export interface TraceNames {
  keyId(r: TraceRoute): string;
  keyName(r: TraceRoute): string;
  agent(r: TraceRoute): string;
}

/** An agent's name by its id, as the ledger's records carry it; the id itself without one. */
export function agentNames(ledger: LedgerReader | null): (id: string) => string {
  const agents = new Map(ledger ? filterOptions(ledger).agent.map((o) => [o.id, o.name]) : []);
  return (id) => agents.get(id) || id;
}

/** Names as records give them; magpie's trace has an agent's id only. */
export function traceNames(ledger: LedgerReader | null): TraceNames {
  const agent = agentNames(ledger);
  return {
    keyId: (r) => r.callerKey || NONE_KEY,
    keyName: (r) => gatewayKeyName(r.callerKey || "", r.callerKeyName || ""),
    agent: (r) => agent(r.agent || ""),
  };
}

export async function fetchQuotaHistory(magpie: Magpie): Promise<QuotaHistoryEntry[]> {
  if (typeof magpie.quotasHistory !== "function") return [];
  const res = await magpie.quotasHistory().catch(debugFallback("read magpie's quota history", null));
  return res?.data || [];
}

/** Gateway-key settings and limits from the admin API, with account references made readable. */
export async function gatewayKeys(magpie: Magpie, accList: AccountRecord[] | null = null): Promise<GatewayKeysResult> {
  if (!magpie.hasAdmin) return { keys: null, error: "" };
  try {
    const [gk, groups, accounts] = await Promise.all([
      magpie.gatewayKeys(),
      magpie.accountGroups().catch(debugFallback("read magpie's account groups", { groups: [] })),
      accList ? Promise.resolve(accList) : fetchAccounts(magpie),
    ]);
    const groupName = new Map((groups.groups || []).map((x) => [x.id, x.name]));
    const lookup = buildAccountLookup(accounts || [], gk.accountNames || {});
    const scope = (list: string[] | null | undefined): string[] =>
      list?.length ? list.map((a) => lookup.formatRef(a, groupName)) : [];
    const refs = (list: string[] | null | undefined): string[] =>
      list?.length ? list.map((a) => lookup.cliRef(a, groupName)) : [];
    const keys = (gk.keys || []).map((k) => {
      let rawLimits = k.usedAll?.length ? k.usedAll : [];
      if (!rawLimits.length && k.used) rawLimits = [k.used];
      return {
        id: k.id,
        name: k.name,
        masked: k.masked || "",
        off: k.off === true,
        admin: k.admin || "",
        models: k.models || null,
        accounts: scope(k.accounts),
        accountRefs: refs(k.accounts),
        maxConcurrency: k.maxConcurrency ?? null,
        spend: k.spend || {},
        limits: rawLimits.map((l) => ({
          period: l.period,
          // magpie's budget status sends the cycle's start; this client's type predates it.
          start: (l as typeof l & { start?: string }).start || null,
          cost: l.cost || 0,
          costLimit: l.costLimit ?? null,
          tokens: l.tokens || 0,
          tokenLimit: l.tokenLimit ?? null,
          reset: l.reset || null,
          spent: Boolean(l.spent),
        })),
      };
    });
    return { keys, error: "" };
  } catch (e) {
    return { keys: null, error: safeErrorMessage(e) };
  }
}

/* ------------------------------ Quotas ------------------------------ */

/** Accounts are matched across magpie's endpoints by provider and user (email or label), case-insensitively. */
export const accountKey = (provider: string | undefined, user: string | undefined): string =>
  `${provider}/${String(user || "")}`.toLowerCase();

/** magpie's account list as views match an account to it. */
export interface AccountIndex {
  /** Whether magpie sent the list: without it no account can be told disabled or removed. */
  known: boolean;
  /** Signed-in accounts by accountKey() of their provider with their user and with their label. */
  byUser: Map<string, AccountRecord>;
  /** Upstream API keys by accountKey() of their provider with the fingerprint rows carry (`id`). */
  byKey: Map<string, AccountRecord>;
}

export function indexAccounts(list: readonly AccountRecord[] | null): AccountIndex {
  const byUser = new Map<string, AccountRecord>();
  const byKey = new Map<string, AccountRecord>();
  for (const a of list || []) {
    if (a.user) byUser.set(accountKey(a.provider, a.user), a);
    if (a.label) byUser.set(accountKey(a.provider, a.label), a);
    if (a.id) byKey.set(accountKey(a.provider, a.id), a);
  }
  return { known: list !== null, byUser, byKey };
}

export type AccountState = "" | "active" | "disabled" | "removed";

/**
 * An account's state by magpie's list: unknown without the list and for a remote magpie's account, which the list
 * never holds; removed only when `mayBeRemoved`, as for a signed-in account, since the list holds neither the seats
 * of plans bought with a key nor accounts read from elsewhere.
 */
export function accountState(
  index: AccountIndex,
  meta: AccountRecord | undefined,
  remote: string,
  mayBeRemoved: boolean,
): AccountState {
  if (!index.known || remote) return "";
  if (meta) return meta.on === false ? "disabled" : "active";
  return mayBeRemoved ? "removed" : "";
}

/** The state of the account that served row i, matched as the accounts view matches its rows. */
export function rowAccountState(
  index: AccountIndex,
  quotas: ReadonlyMap<string, QuotaEntry>,
  tb: RowTable,
  i: number,
): AccountState {
  const provider = tb.provider.at(i);
  const served = keyServed(tb, i);
  const k = accountKey(provider, tb.account.at(i));
  const meta = served ? index.byKey.get(accountKey(provider, tb.upKey.at(i))) : index.byUser.get(k);
  const qt = served ? undefined : quotas.get(k);
  const signedIn = !qt?.kind || qt.kind === "subscription";
  return accountState(index, meta, qt?.from || "", !served && signedIn);
}

const windowId = (w: QuotaWindow): string => `${w.name}\u0001${w.lane || ""}\u0001${w.pool || ""}`;

/**
 * magpie marks a window `modelsOff` when it counts only models the account was set not to serve
 * (provider.WithModelsOff); its Usage page leaves such windows out (withoutModelsOff, modelsAllOff).
 * As of December 2026 magpie sets the mark only on its GUI's quota reply, not on the gateway's
 * /v1/magpie/quotas this plugin reads, and the rule needs window bindings the API does not expose, so
 * windows are left out only once the gateway sends the mark.
 */
type MarkedEntry = Omit<QuotaEntry, "windows"> & {
  error?: unknown;
  windows?: (QuotaWindow & { modelsOff?: boolean })[];
};

/**
 * Quota entries by account, without the windows magpie marks modelsOff. One account may appear in
 * several entries (a plan and a balance, or this computer's and a remote magpie's reading); their
 * windows are merged, a window named the same kept once.
 */
export function mergeQuotas(
  list: readonly QuotaEntry[] | undefined,
): Map<string, QuotaEntry & { windows: QuotaWindow[] }> {
  const quotas = new Map<string, QuotaEntry & { windows: QuotaWindow[] }>();
  for (const raw of (list || []) as MarkedEntry[]) {
    const shown = (raw.windows || []).filter((w) => !w.modelsOff);
    // An entry whose every window is off, without a balance or an error, is left out whole.
    if (!shown.length && raw.windows?.length && !raw.balance && !raw.error) continue;
    const x = { ...raw, windows: shown };
    const k = accountKey(x.provider, x.user);
    const prev = quotas.get(k);
    if (prev) {
      const have = new Set(prev.windows.map(windowId));
      prev.windows.push(...(x.windows || []).filter((w) => !have.has(windowId(w))));
      prev.balance ||= x.balance;
      prev.plan ||= x.plan;
      continue;
    }
    quotas.set(k, { ...x, windows: [...(x.windows || [])] });
  }
  return quotas;
}

export const roundPct = (v: number): number => Math.round(v * 10) / 10;
const msOf = (iso: string | null | undefined): number | null => {
  const v = Date.parse(iso || "");
  return Number.isFinite(v) ? v : null;
};

/** Count of a window in its unit, without trailing zeros: "1,250 credits". */
const countText = (n: number, unit = ""): string =>
  `${(Math.round(n * 100) / 100).toLocaleString("en-US")}${unit ? ` ${unit}` : ""}`;

/**
 * Progress of a quota window: ≤ 15% left is danger; ≤ 30% left, or use well ahead of elapsed time, is a
 * warning. The window start is the later of magpie's reckoning (`holds.since`), which may still be of the cycle
 * before, and the quota history's (`start`, see quotaBurn); without either the elapsed share is unknown.
 */
export function pace(w: QuotaWindow, now = Date.now(), start: string | null = null): QuotaPace {
  const textOnly = Boolean(w.text);
  const used = textOnly || w.unlimited ? 0 : roundPct(Number(w.used) || 0);
  const left = roundPct(100 - used);
  const held = w.holds?.since || null;
  const since = (msOf(start) ?? -Infinity) > (msOf(held) ?? -Infinity) ? start : held;
  const startMs = msOf(since);
  const endMs = msOf(w.resetsAt);
  const elapsed =
    startMs !== null && endMs !== null && endMs > startMs
      ? Math.min(1, Math.max(0, (now - startMs) / (endMs - startMs)))
      : null;
  let figure = w.display || "";
  if (w.limit && w.amount !== undefined) figure = `${countText(w.amount)} / ${countText(w.limit, w.unit)}`;
  let status: QuotaPace["status"] = "ok";
  let note =
    elapsed === null
      ? t("{used}% used", { used })
      : t("{used}% used, {elapsed}% time elapsed", { used, elapsed: Math.round(elapsed * 100) });
  if (w.unlimited) note = t("Unlimited");
  else if (textOnly) note = figure;
  else if (left <= 15) {
    status = "danger";
    note = t("Only {left}% remaining", { left });
  } else if (left <= 30) {
    status = "warn";
    note = t("{left}% remaining, nearing limit", { left });
  } else if (elapsed !== null && used >= 40 && used > elapsed * 100 + 18) {
    status = "warn";
    note = t("{used}% used, outpacing {elapsed}% time elapsed", { used, elapsed: Math.round(elapsed * 100) });
  }
  return {
    name: w.name || "",
    used,
    resetsAt: w.resetsAt || null,
    start: startMs !== null ? since : null,
    elapsed,
    status,
    note,
    group: w.lane || w.pool || "",
    aside: Boolean(w.aside),
    unlimited: Boolean(w.unlimited),
    textOnly,
    stops: false,
    figure,
    runsOutAt: w.runsOut && w.runsOutAt ? w.runsOutAt : null,
    runsOut: w.runsOut && w.runsOutAt ? countText(w.runsOut, w.unit) : "",
  };
}

/** Whether a window can stand for the account: it stops the account when used up and has a reading. */
const countsForAccount = (p: QuotaPace): boolean => !p.aside && !p.unlimited && !p.textOnly;

/**
 * The windows that stop an account when they run out. A lane's or pool's window stops only part of the
 * account, so it counts only when the account has no window of its own.
 */
export function stoppingWindows<T>(items: readonly T[], paceOf: (x: T) => QuotaPace): T[] {
  const candidates = items.filter((x) => countsForAccount(paceOf(x)));
  const own = candidates.filter((x) => !paceOf(x).group);
  return own.length ? own : candidates;
}

/** The window that heads an account: the most used of its stopping windows. */
export function headWindow<T>(items: readonly T[], paceOf: (x: T) => QuotaPace): T | null {
  let top: T | null = null;
  for (const x of stoppingWindows(items, paceOf)) if (!top || paceOf(x).used > paceOf(top).used) top = x;
  return top;
}

interface CyclePoint {
  at: number;
  left: number;
  start: number | null;
  resetsAt: number | null;
}

const parsedPoints = new WeakMap<QuotaHistoryPoint[], readonly CyclePoint[]>();

/**
 * A window's history readings with their times as numbers, in the order they were read, leaving out
 * those without a time or a share left. Worked out once per answer of magpie's: views read the same
 * answer from its cache until the cache runs out, and a busy magpie keeps thousands of readings.
 */
export function cyclePoints(points: QuotaHistoryPoint[] | null | undefined): readonly CyclePoint[] {
  if (!points) return [];
  let out = parsedPoints.get(points);
  if (!out) {
    out = points
      .map((p) => ({
        at: msOf(p.at) ?? Number.NaN,
        left: Number(p.left),
        start: msOf(p.start),
        resetsAt: msOf(p.resetsAt),
      }))
      .filter((p) => Number.isFinite(p.at) && Number.isFinite(p.left))
      .sort((a, b) => a.at - b.at);
    parsedPoints.set(points, out);
  }
  return out;
}

/** A reset read a little differently is the same cycle; one moved further is a window started again. */
const CYCLE_SLACK = 5 * 60000;

/** Whether `b`, read after `a`, belongs to a window started again; magpie's rule (provider/quota_history.go). */
function newCycle(a: CyclePoint, b: CyclePoint): boolean {
  if (a.resetsAt === null && b.resetsAt === null) return b.left > a.left + 5;
  if (a.resetsAt === null || b.resetsAt === null) return true;
  if (a.resetsAt <= b.at) return true;
  const moved = b.resetsAt - a.resetsAt;
  const gap = b.at - a.at;
  // A rolling window's reset moves with the reading; a fixed window refilled by hand keeps its reset.
  const rolling = moved > 0 && Math.abs(moved - gap) <= CYCLE_SLACK;
  if (!rolling && Math.abs(moved) <= CYCLE_SLACK && b.left > a.left + 5) return true;
  return moved > gap + CYCLE_SLACK || moved < -CYCLE_SLACK;
}

const usedOf = (p: CyclePoint): number => Math.max(0, Math.min(100, roundPct(100 - p.left)));

/** A used share read at a time, as a number. */
interface Reading {
  t: number;
  used: number;
}

const HALF_HOUR = 30 * 60000;
/**
 * Spans before the latest reading a window's pace is read over, longest first; the fastest that holds counts, so a
 * burn that began lately shows within half an hour.
 */
const BURN_SPANS = [3 * HOUR, HOUR, HALF_HOUR];
/** The last stretches before the latest reading a longer span's pace must still hold over (see burnPace). */
const BURN_CHECKS = [HALF_HOUR, HOUR];
/** The least span a pace is read over, cut short by the cycle's first reading: one call alone is no pace. */
const MIN_BURN_SPAN = 15 * 60000;
/** Points a span must rise by, shares being read in whole points; from TOP_SHARE on, one point near the top. */
const BURN_RISE = 2;
const TOP_SHARE = 95;
/** Rises whose gaps set how long a window counts as in use after its last rise, and its bounds. */
const RISE_GAPS = 3;
const MIN_IN_USE = HOUR;
const MAX_IN_USE = 3 * HOUR;

/** The share at `at`, use taken as steady between readings in time order; before the first reading, the first's. */
function shareAt(rs: readonly Reading[], at: number): number {
  if (at <= rs[0].t) return rs[0].used;
  for (let k = 1; k < rs.length; k++) {
    const b = rs[k];
    if (b.t < at) continue;
    const a = rs[k - 1];
    return b.t === a.t ? b.used : a.used + ((b.used - a.used) * (at - a.t)) / (b.t - a.t);
  }
  return rs[rs.length - 1].used;
}

/** Points a share rose from `at` to the latest reading, to 0.1 so that float error never decides a threshold. */
const riseSince = (rs: readonly Reading[], at: number): number => roundPct(rs[rs.length - 1].used - shareAt(rs, at));

/**
 * The fastest pace, in points an hour, of the spans of BURN_SPANS that rose `minRise`, with its span; else null. A
 * longer span's pace counts only while its last half hour and its last hour each rose at least half what the pace
 * predicts there, each stretched to the time one step of the readings takes at that pace when that is longer: a burst
 * it holds that has stopped is no pace now, a share read to 0.1 point may round half an hour's rise up, and one read
 * in whole points may go half an hour without a step.
 */
function burnPace(rs: readonly Reading[], minRise: number): { perHour: number; span: number } | null {
  const latest = rs[rs.length - 1].t;
  const step = rs.every((r) => Number.isInteger(r.used)) ? 1 : 0.1;
  let best: { perHour: number; span: number } | null = null;
  for (const want of BURN_SPANS) {
    const span = Math.min(want, latest - rs[0].t);
    const rise = span >= MIN_BURN_SPAN ? riseSince(rs, latest - span) : 0;
    if (rise < minRise) continue;
    const perHour = Math.round((rise / (span / HOUR)) * 100) / 100;
    const slowed = BURN_CHECKS.some((check) => {
      const recent = Math.max(check, (step / perHour) * HOUR);
      return recent < span && riseSince(rs, latest - recent) < (perHour * recent) / HOUR / 2;
    });
    if (slowed) continue;
    if (!best || perHour > best.perHour) best = { perHour, span };
  }
  return best;
}

/** A window this long is paced over a day or a seventh of it: a few busy hours say little of the days to its reset. */
const LONG_WINDOW = 2 * DAY;
/** The least span a long window's pace is read over, cut short by the cycle's first reading. */
const MIN_LONG_SPAN = 3 * HOUR;

/** The pace of a window `length` long, in points an hour, over the last day or seventh of it, nights and all. */
function longPace(rs: readonly Reading[], length: number): { perHour: number; span: number } | null {
  const latest = rs[rs.length - 1].t;
  const span = Math.min(Math.max(DAY, length / 7), latest - rs[0].t);
  const rise = span >= MIN_LONG_SPAN ? riseSince(rs, latest - span) : 0;
  return rise < BURN_RISE ? null : { perHour: (rise / span) * HOUR, span };
}

/**
 * Until when a window counts as in use by its readings `use`, which run on across its last reset: an hour after its
 * last rise, a reading above the one before it, or 1.5 times the mean gap between its last few rises when that is
 * longer, at most 3 hours. magpie reads an account as it serves it, so the time runs from the rise, not from a later
 * reading. Null without a rise.
 */
function inUseUntil(use: readonly Reading[]): number | null {
  const rises: number[] = [];
  for (let k = 1; k < use.length; k++) if (roundPct(use[k].used - use[k - 1].used) > 0) rises.push(use[k].t);
  if (!rises.length) return null;
  const recent = rises.slice(-(RISE_GAPS + 1));
  const gap = (recent[recent.length - 1] - recent[0]) / Math.max(1, recent.length - 1);
  return rises[rises.length - 1] + Math.min(MAX_IN_USE, Math.max(MIN_IN_USE, 1.5 * gap));
}

/** Whether `b` is read before the reset that `a` names, and names the same one. */
const sameReset = (a: CyclePoint, b: CyclePoint): boolean =>
  a.resetsAt !== null && b.resetsAt !== null && a.resetsAt > b.at && Math.abs(b.resetsAt - a.resetsAt) <= CYCLE_SLACK;

/** The readings of one allowance, `refilled` when it began with a refill before the reset. */
interface Allowance {
  points: CyclePoint[];
  refilled: boolean;
}

const lastPoint = ({ points }: Allowance): CyclePoint => points[points.length - 1];

/**
 * A window's readings by the allowance they are of. Between two readings of one cycle a vendor may name no reset, or
 * the unused window to come; those readings are left out.
 */
function allowancesOf(sorted: readonly CyclePoint[]): Allowance[] {
  const out: Allowance[] = [];
  for (const p of sorted) {
    const stray = out[out.length - 1];
    if (
      out.length > 1 &&
      !stray.refilled &&
      stray.points.every((x) => x.resetsAt === null || !usedOf(x)) &&
      sameReset(lastPoint(out[out.length - 2]), p)
    )
      out.pop();
    const latest = out[out.length - 1] as Allowance | undefined;
    if (latest && !newCycle(lastPoint(latest), p)) latest.points.push(p);
    else out.push({ points: [p], refilled: latest !== undefined && sameReset(lastPoint(latest), p) });
  }
  return out;
}

/** When an allowance began; the start a window names may move until it is first used, so its latest counts. */
const beginOf = (a: Allowance): number | null => (a.refilled ? a.points[0].at : lastPoint(a).start);

/**
 * The finished cycles among `all`, whose last is the current one when `running`, each until the next began if that was
 * before its reset. The start of some windows moves with the reading until they are used; those are no cycles.
 */
function pastCycles(all: readonly Allowance[], running: boolean, clock: DayClock): QuotaCycle[] {
  const out: QuotaCycle[] = [];
  let next = Number.POSITIVE_INFINITY;
  for (let k = all.length - 1; k >= 0; k--) {
    const { points, refilled } = all[k];
    const start = beginOf(all[k]);
    if (start === null) continue;
    const peak = Math.max(...points.map(usedOf));
    // Between two cycles a vendor may name the calendar month, which began within the cycle before.
    if (!peak && k > 0 && start < lastPoint(all[k - 1]).at) continue;
    const last = lastPoint(all[k]);
    const reset = last.resetsAt ?? last.at;
    // A window that starts at its first use has reset by the reading before that.
    const end = Math.min(reset, next, all[k + 1]?.points[0].at ?? Number.POSITIVE_INFINITY);
    next = start;
    if ((running && k === all.length - 1) || (!peak && end < reset - CYCLE_SLACK)) continue;
    const from = refilled ? usedOf(points[0]) : 0;
    out.push({
      start: localStamp(start, clock),
      end: localStamp(end, clock),
      peak,
      ...(from ? { from } : {}),
      ...(all[k + 1]?.refilled || end < reset - CYCLE_SLACK ? { early: true as const } : {}),
    });
  }
  return out.reverse();
}

/** The rises within each allowance, the first from its start when that is known. */
function risesOf(all: readonly Allowance[]): QuotaRise[] {
  const out: QuotaRise[] = [];
  for (const a of all) {
    let at = a.refilled ? null : beginOf(a);
    let used = 0;
    for (const p of a.points) {
      const by = roundPct(usedOf(p) - used);
      if (at !== null && by > 0) out.push({ from: at, to: p.at, by });
      at = p.at;
      used = usedOf(p);
    }
  }
  return out;
}

/**
 * The current cycle's used-% curve of a quota window from its history points, its start, the cycles before it,
 * until when it counts as in use (inUseUntil), and while it does, when it fills up at its recent pace (burnPace), or
 * for a window of LONG_WINDOW or more, by its start or else `nominalLength`, at that of the last day (longPace), if
 * that is before the reset, a time already past being now. Points are split into cycles as magpie splits them, so
 * a reset time read a few seconds differently stays one cycle.
 */
export function quotaBurn(
  points: QuotaHistoryPoint[] | null | undefined,
  resetsAt: string | null | undefined,
  now: number,
  clock: DayClock,
  nominalLength = 0,
): QuotaBurn | null {
  const sorted = cyclePoints(points);
  if (!sorted.length) return null;
  const all = allowancesOf(sorted);
  const tail = sorted[sorted.length - 1];
  const resetMs = msOf(resetsAt);
  // The live window continues the last cycle unless it has started again since the last reading.
  const live: CyclePoint = { at: now, left: tail.left, start: null, resetsAt: resetMs };
  const running = newCycle(tail, live) ? null : all[all.length - 1];
  const current = running?.points ?? [];
  // Only a fixed window has a start: a rolling one's moves with every reading.
  const first = current[0];
  const fixed =
    current.length > 0 &&
    first.resetsAt !== null &&
    tail.resetsAt !== null &&
    Math.abs(tail.resetsAt - first.resetsAt) <= CYCLE_SLACK;
  const start =
    fixed && current[current.length - 1].start !== null
      ? localStamp(current[current.length - 1].start as number, clock)
      : null;
  const series: Reading[] = current.map((p) => ({ t: p.at, used: usedOf(p) }));
  const curve: number[] = [];
  if (series.length >= 2) {
    // Downsampled to about 24 points for a sparkline, always ending at the latest point.
    const step = Math.max(1, Math.ceil(series.length / 24));
    for (let i = 0; i < series.length; i += step) curve.push(series[i].used);
    const latest = series[series.length - 1];
    if (curve[curve.length - 1] !== latest.used) curve.push(latest.used);
  }
  // A fixed window's start is a reading of 0%, so a burn from the start paces at once; a refill has its own.
  const begun = fixed && !running?.refilled ? current[current.length - 1].start : null;
  const readings = begun !== null && series.length && begun < series[0].t ? [{ t: begun, used: 0 }, ...series] : series;
  // Use that goes on across a reset: the cycle before, then this one's readings on top of its last share.
  const before = (all[all.length - (running ? 2 : 1)]?.points ?? []).map((p) => ({ t: p.at, used: usedOf(p) }));
  const carried = before.length ? before[before.length - 1].used : 0;
  const use = [...before, ...readings.map((r) => ({ t: r.t, used: carried + r.used }))];
  const until = inUseUntil(use);
  const inUse = use.length ? until !== null && until > now : null;
  let etaAt: string | null = null;
  let etaBasis: number | null = null;
  const latest = readings[readings.length - 1];
  const length = begun !== null && resetMs !== null ? resetMs - begun : nominalLength;
  let pace: { perHour: number; span: number } | null = null;
  if (latest && latest.used < 100 && inUse)
    pace =
      length >= LONG_WINDOW ? longPace(readings, length) : burnPace(readings, latest.used >= TOP_SHARE ? 1 : BURN_RISE);
  if (pace) {
    const etaMs = latest.t + ((100 - latest.used) / pace.perHour) * HOUR;
    // A time already past while the window is in use and not full is a run-out now.
    if (resetMs === null || etaMs < resetMs) {
      etaAt = localStamp(Math.max(etaMs, now), clock);
      etaBasis = pace.span / HOUR;
    }
  }
  return {
    curve,
    etaAt,
    etaBasis,
    etaUntil: etaAt && until !== null ? localStamp(until, clock) : null,
    start,
    refill: running?.refilled ? { at: localStamp(first.at, clock), used: usedOf(first) } : null,
    past: pastCycles(all, running !== null, clock),
    rises: risesOf(all),
    inUse,
    inUseUntil: until === null ? null : localStamp(until, clock),
  };
}

/** Readings a window's course keeps, enough for a line across a wide screen. */
const COURSE_POINTS = 72;

/**
 * A window's used share from `since` to now, by its history and its reading `w`. A finished allowance keeps its last
 * share until the next begins or it resets, as magpie reads an account when it serves it. Null for a window that
 * neither has a history nor says when its cycle began.
 */
export function quotaCourse(
  points: QuotaHistoryPoint[] | null | undefined,
  w: Pick<QuotaPace, "used" | "start" | "resetsAt">,
  length: number,
  since: number,
  now: number,
): QuotaCourse | null {
  const sorted = cyclePoints(points);
  const all = sorted.length ? allowancesOf(sorted) : [];
  const resetsAt = msOf(w.resetsAt);
  const live: CyclePoint = { at: now, left: 100 - w.used, start: msOf(w.start), resetsAt };
  const running = all.length > 0 && !newCycle(sorted[sorted.length - 1], live);
  const parts: QuotaCourse["parts"] = [];
  all.forEach((a, k) => {
    const begin = a.refilled ? null : beginOf(a);
    const part: QuotaCourse["parts"][number] = a.points.map((p) => [p.at, usedOf(p)]);
    if (begin !== null && begin < part[0][0]) part.unshift([begin, 0]);
    const last = lastPoint(a);
    if (running && k === all.length - 1) part.push([now, w.used]);
    else {
      const next = all[k + 1] ? beginOf(all[k + 1]) : live.start;
      const end = Math.min(last.resetsAt ?? last.at, next ?? now, now);
      if (end > last.at) part.push([end, usedOf(last)]);
    }
    // The reading before `since` stays, so that a line comes in from the edge.
    const from = part.findLastIndex(([at]) => at <= since);
    const kept = part.slice(Math.max(0, from));
    if (kept[kept.length - 1][0] > since) parts.push(kept);
  });
  if (!running) {
    const start = live.start ?? (resetsAt !== null && length ? resetsAt - length : null);
    if (start !== null && start < now)
      parts.push([
        [start, 0],
        [now, w.used],
      ]);
  }
  if (!parts.length) return null;
  const step = Math.ceil(parts.reduce((n, p) => n + p.length, 0) / COURSE_POINTS);
  return {
    length,
    parts: parts.map((p) => p.filter((_, i) => i % step === 0 || i === p.length - 1)),
    ...(all.length ? {} : { sparse: true as const }),
  };
}

/* ------------------------------ Records ------------------------------ */

/** Error messages may carry keys returned by the upstream; masked and shortened for display. */
export function cleanMessage(s: unknown): string {
  return maskKeys(s).slice(0, MESSAGE_CHARS);
}

export function kindOf(tb: RowTable, i: number): "rejected" | "canceled" | "error" {
  if (isRejected(tb, i)) return "rejected";
  if (tb.canceled[i]) return "canceled";
  return "error";
}

/** The fields every listed row has, failure or record: when, how it ended, and who sent it where. */
export function rowBase(tb: RowTable, i: number, kind: RecordKind): Omit<EventRow, "ms" | "endpoint" | "message"> {
  const model = tb.model.at(i);
  const req = tb.req.at(i);
  return {
    t: localStamp(tb.t[i], tb.clock),
    kind,
    status: tb.status[i],
    keyId: DIMENSIONS.callerKey.id(tb, i),
    keyName: DIMENSIONS.callerKey.name(tb, i),
    model,
    requested: req && req !== model ? req : "",
    ...(answeredByOther(tb, i) ? { served: tb.served.at(i) } : {}),
    provider: tb.providerName.at(i) || tb.provider.at(i),
    account: tb.account.at(i) || upKeyLabel(tb, i),
    accountId: DIMENSIONS.account.id(tb, i),
    agent: tb.agentName.at(i) || tb.agent.at(i),
  };
}

export function eventOf(tb: RowTable, i: number, kind: RecordKind = kindOf(tb, i)): EventRow {
  return { ...rowBase(tb, i, kind), ms: tb.ms[i], endpoint: tb.ep.at(i), message: cleanMessage(tb.err.at(i)) };
}

/**
 * Records listed under failures: local rejections, client cancels, failed requests and failed tries magpie handed on
 * to another account, which show an account failing behind failover; magpie's own calls are none.
 */
export const isAnomaly = (tb: RowTable, i: number): boolean =>
  !isProbe(tb, i) && (isRejected(tb, i) || tb.canceled[i] === 1 || isFailed(tb, i));
