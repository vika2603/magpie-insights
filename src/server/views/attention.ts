// What a failure means (classify) and what needs the reader now (needsYou). Every view reads the same needs-you
// items: Failures lists them, Overview names the worst in its alert line, and Accounts marks their rows.
//
// The items come from the ledger's last days whatever a page's range and filters, so picking yesterday or one key
// never hides an account that is refused now. They count the failed tries magpie handed on to another account,
// since an account refused behind failover still fails every request sent to it.

import { type AccountNames, accountForAi } from "../../shared/accountNames.ts";
import type { CauseId } from "../../shared/causes.ts";
import {
  ACCOUNT_CAUSES,
  ATTENTION_ORDER,
  appealOf,
  CAUSES,
  causeOfText,
  FAILED_PATTERNS,
  failedByStatus,
  KEY_CAUSES,
  REJECTED_PATTERNS,
  rejectedByStatus,
} from "../../shared/causes.ts";
import { DAY, HOUR } from "../../shared/constants.ts";
import { t } from "../../shared/i18n.ts";
import type { TimeWindow } from "../../shared/types.ts";
import type { LedgerReader, RowTable } from "../ledger.ts";
import type { AccountRecord, QuotaEntry } from "../magpie.ts";
import { DIMENSIONS, isFailed, isProbe, isRejected, isUsage } from "../stats.ts";
import { localStamp } from "../util.ts";
import type { AccountState } from "./common.ts";
import { cleanMessage, indexAccounts, mergeQuotas, rowAccountState } from "./common.ts";
import type { Attention, CauseGroup, NowData, RowAttention } from "./types.ts";

/** How far back account causes are looked for; key causes and failing accounts look back 24 hours. */
const LOOK_BACK = 7 * DAY;
const KEY_LOOK_BACK = 24 * HOUR;
/** A key's or failing account's item closes this long after its last failure without another. */
const QUIET = 24 * HOUR;
/** Failed tries in a row, each of a watch cause, from which an account counts as failing. */
const FAILING_RUN = 5;
/** Blocked requests of one key and model within KEY_LOOK_BACK from which they need the reader. */
const KEY_BLOCKS = 3;
const MAX_OPEN = 20;
const MAX_RESOLVED = 10;

const rejectedClass = (err: string): CauseId | "" => causeOfText(REJECTED_PATTERNS, err);
const failedClass = (err: string): CauseId | "" => causeOfText(FAILED_PATTERNS, err);

/**
 * The cause of a failed, blocked or cancelled row: its flags, then its message, then its status. A message is
 * matched once, as rows share their messages.
 */
export function classify(tb: RowTable, i: number): CauseId {
  if (tb.canceled[i]) return "canceled";
  const status = tb.status[i];
  if (isRejected(tb, i)) return tb.err.derived(rejectedClass, i) || rejectedByStatus(status);
  return tb.err.derived(failedClass, i) || failedByStatus(status);
}

/** The span of the ledger needsYou() reads, end exclusive; a view that shows its items readies it with its own. */
export const attentionSpan = (now: number): TimeWindow => ({ start: now - LOOK_BACK, end: now + 1 });

/** An item while the rows are read: times as numbers, and what closed it. */
interface Episode {
  cause: CauseId;
  kind: "account" | "key";
  scopeId: string;
  name: string;
  provider: string;
  model: string;
  first: number;
  last: number;
  failed: number;
  rescued: number;
  streak: number;
  /** The newest row, for its message. */
  row: number;
  /** Request-ending blocks of a key's item, oldest first: whether they qualify is known only at the end. */
  times: number[];
  closed: Attention["closed"];
  closedAt: number | null;
}

/**
 * An account's run of failed tries of watch causes since its last answered or otherwise failed try. Tries QUIET or
 * more apart start a new run, as the item of the earlier ones has closed by then.
 */
interface Run {
  count: number;
  failed: number;
  rescued: number;
  first: number;
  last: number;
  /** The failing item the run belongs to, once it is FAILING_RUN long. */
  episode: Episode | null;
}

const isWatch = (c: CauseId): boolean => CAUSES[c].advice === "watch";
/** Items that close after QUIET without another failure; an account cause waits for the account to change. */
const closesQuietly = (e: Episode): boolean => e.kind === "key" || e.cause === "failing";

/** Closes `e` as quiet if it is open and its last failure was QUIET or more before `t`. */
function quietBy(e: Episode, t: number): void {
  if (e.closed || !closesQuietly(e) || e.last > t - QUIET) return;
  e.closed = "quiet";
  e.closedAt = e.last + QUIET;
}

interface NowMemo {
  tb: RowTable;
  version: number;
  accList: readonly AccountRecord[] | null;
  quotas: readonly QuotaEntry[] | null;
  minute: number;
  data: NowData;
}

const MEMO = "failures.now";

/**
 * The needs-you items at `now`: open ones, worst first, and those closed lately, newest first. `tb` must hold the
 * rows of attentionSpan(now). Worked out once per ledger version, account list, quota list and minute, so the views
 * of one poll share one pass over the rows.
 *
 * - Account causes (a suspended account, a lost sign-in, no credit, an outdated local tool) open an item at one
 *   failed request or try within 7 days. It closes once the account answers a try, is switched off, or is gone from
 *   magpie's list.
 * - An account whose last 5 or more tries all failed with watch causes, each within 24 hours of the next and the
 *   newest within 24 hours, is failing, unless an account cause is open for it. It closes as above, or after 24
 *   hours without a try.
 * - A key's blocked requests for one model need the reader once 3 of them fall within 24 hours, or while the last
 *   is within the last hour. They close once that key gets that model answered, or after 24 hours without another
 *   block.
 *
 * A key's or failing account's item is a chain of failures, each within 24 hours of the one before; a failure 24
 * hours or more after the last starts a new item, which has to qualify on its own.
 */
export function needsYou(
  ledger: LedgerReader,
  tb: RowTable,
  accList: readonly AccountRecord[] | null,
  quotas: readonly QuotaEntry[] | null,
  now = Date.now(),
): NowData {
  const minute = Math.floor(now / 60000);
  const memo = ledger.memos.get(MEMO) as NowMemo | undefined;
  if (
    memo &&
    memo.tb === tb &&
    memo.version === ledger.version &&
    memo.accList === accList &&
    memo.quotas === quotas &&
    memo.minute === minute
  )
    return memo.data;
  const data = work(tb, accList, quotas, now);
  ledger.memos.set(MEMO, { tb, version: ledger.version, accList, quotas, minute, data });
  return data;
}

function work(
  tb: RowTable,
  accList: readonly AccountRecord[] | null,
  quotaList: readonly QuotaEntry[] | null,
  now: number,
): NowData {
  const accounts = indexAccounts(accList);
  const quotas = mergeQuotas(quotaList || []);
  // The items of each cause and scope, oldest first: a later failure opens a new one only once the last has closed.
  const items = new Map<string, Episode[]>();
  const runs = new Map<string, Run>();
  /** A row of each account with a failure, to match the account with magpie's list. */
  const rowOf = new Map<string, number>();

  const latest = (key: string): Episode | undefined => items.get(key)?.at(-1);
  /** The item a failure at `t` belongs to: the latest one, unless it has closed, by then as quiet too. */
  const episodeOf = (key: string, make: () => Episode, t: number): Episode => {
    const list = items.get(key);
    let e = list?.at(-1);
    if (e) quietBy(e, t);
    if (!e || e.closed) {
      e = make();
      e.first = t;
      if (list) list.push(e);
      else items.set(key, [e]);
    }
    return e;
  };
  const accountEpisode = (cause: CauseId, i: number, id: string): Episode => ({
    cause,
    kind: "account",
    scopeId: id,
    name: DIMENSIONS.account.name(tb, i),
    provider: tb.providerName.at(i) || tb.provider.at(i),
    model: "",
    first: tb.t[i],
    last: tb.t[i],
    failed: 0,
    rescued: 0,
    streak: 0,
    row: i,
    times: [],
    closed: "",
    closedAt: null,
  });

  for (let i = tb.lowerBound(now - LOOK_BACK); i < tb.n; i++) {
    // Rolled-up entries stand for answered rows of days older than the look-back.
    if (tb.entry[i] !== 0 || isProbe(tb, i) || tb.canceled[i]) continue;
    const t = tb.t[i];
    const keyId = DIMENSIONS.callerKey.id(tb, i);
    const model = tb.req.at(i) || tb.model.at(i);
    const keyScope = `${keyId}\u0001${model}`;
    if (isUsage(tb, i) && !isFailed(tb, i)) {
      // An answered try: the account works, and so does the key for this model.
      const id = DIMENSIONS.account.id(tb, i);
      if (id) {
        for (const c of [...ACCOUNT_CAUSES, "failing" as const]) {
          const e = latest(`${c}|${id}`);
          if (e) quietBy(e, t);
          if (e && !e.closed) {
            e.closed = "recovered";
            e.closedAt = t;
          }
        }
        runs.delete(id);
      }
      if (!tb.handedOn[i]) {
        for (const c of KEY_CAUSES) {
          const e = latest(`${c}|${keyScope}`);
          if (e) quietBy(e, t);
          if (e && !e.closed) {
            e.closed = "recovered";
            e.closedAt = t;
          }
        }
      }
      continue;
    }
    if (!isFailed(tb, i) && !isRejected(tb, i)) continue;
    const cause = classify(tb, i);
    const ends = !tb.handedOn[i];
    if (isRejected(tb, i)) {
      // A relayed magpie's rejection is a failure of the account that relays it, not of this magpie's key.
      if (!KEY_CAUSES.includes(cause)) continue;
      const e = episodeOf(
        `${cause}|${keyScope}`,
        () => ({
          ...accountEpisode(cause, i, keyId),
          kind: "key",
          name: DIMENSIONS.callerKey.name(tb, i),
          provider: "",
          model,
        }),
        t,
      );
      e.last = t;
      e.row = i;
      e.failed++;
      e.times.push(t);
      continue;
    }
    const id = DIMENSIONS.account.id(tb, i);
    if (!id) continue;
    rowOf.set(id, i);
    if (ACCOUNT_CAUSES.includes(cause)) {
      const e = episodeOf(`${cause}|${id}`, () => accountEpisode(cause, i, id), t);
      e.last = t;
      e.row = i;
      if (ends) e.failed++;
      else e.rescued++;
    }
    if (!isWatch(cause)) {
      runs.delete(id);
      continue;
    }
    let run = runs.get(id);
    if (!run || run.last <= t - QUIET)
      runs.set(id, (run = { count: 0, failed: 0, rescued: 0, first: t, last: t, episode: null }));
    run.last = t;
    run.count++;
    if (ends) run.failed++;
    else run.rescued++;
    let e = run.episode;
    if (e) {
      if (ends) e.failed++;
      else e.rescued++;
    } else if (run.count >= FAILING_RUN) {
      // The run's earlier tries belong to the item; a run after another failure continues an item still open.
      const first = run.first;
      e = run.episode = episodeOf(`failing|${id}`, () => accountEpisode("failing", i, id), first);
      e.failed += run.failed;
      e.rescued += run.rescued;
    }
    if (e) {
      e.last = t;
      e.row = i;
      e.streak = run.count;
    }
  }

  const open: Episode[] = [];
  const resolved: Episode[] = [];
  const states = new Map<string, AccountState>();
  const stateOf = (id: string): AccountState => {
    let s = states.get(id);
    if (s === undefined) {
      const i = rowOf.get(id);
      s = i === undefined ? "" : rowAccountState(accounts, quotas, tb, i);
      states.set(id, s);
    }
    return s;
  };
  /**
   * Whether a key's item needs the reader: once KEY_BLOCKS of its blocks fall within a day of each other, from then
   * until it closes, or while its last block is within the last hour.
   */
  const keyQualifies = (e: Episode): boolean => {
    if (e.last > now - HOUR) return true;
    for (let k = KEY_BLOCKS - 1; k < e.times.length; k++) {
      if (e.times[k] - e.times[k - KEY_BLOCKS + 1] <= KEY_LOOK_BACK) return true;
    }
    return false;
  };
  const openAccounts = new Set<string>();
  // Each cause and scope shows its latest item, a key's latest that qualifies; an earlier one only shows as
  // resolved while the later one does not qualify.
  const failing: Episode[] = [];
  for (const list of items.values()) {
    quietBy(list[list.length - 1], now);
    const e = list[0].kind === "key" ? list.findLast(keyQualifies) : list.at(-1);
    if (!e) continue;
    if (e.kind === "key") {
      if (!e.closed) open.push(e);
      else if ((e.closedAt as number) > now - KEY_LOOK_BACK) resolved.push(e);
      continue;
    }
    if (!e.closed) {
      const state = stateOf(e.scopeId);
      if (state === "disabled") e.closed = "off";
      else if (state === "removed") e.closed = "removed";
    }
    if (e.cause === "failing") failing.push(e);
    else if (!e.closed) {
      open.push(e);
      openAccounts.add(e.scopeId);
    } else resolved.push(e);
  }
  for (const e of failing) {
    if (!e.closed) {
      if (!openAccounts.has(e.scopeId)) open.push(e);
    } else if ((e.closedAt ?? e.last) > now - KEY_LOOK_BACK) resolved.push(e);
  }

  const rank = (c: CauseId): number => ATTENTION_ORDER.indexOf(c);
  const ongoing = (e: Episode): boolean => !e.closed && e.last > now - HOUR;
  open.sort((a, b) => rank(a.cause) - rank(b.cause) || Number(ongoing(b)) - Number(ongoing(a)) || b.last - a.last);
  resolved.sort((a, b) => (b.closedAt ?? b.last) - (a.closedAt ?? a.last));
  const out = (e: Episode): Attention => {
    const message = cleanMessage(tb.err.at(e.row));
    return {
      id: `${e.cause}|${e.kind}|${e.scopeId}|${e.model}`,
      cause: e.cause,
      scope: { kind: e.kind, id: e.scopeId, name: e.name, provider: e.provider },
      model: e.model,
      first: localStamp(e.first, tb.clock),
      last: localStamp(e.last, tb.clock),
      failed: e.failed,
      rescued: e.rescued,
      ongoing: ongoing(e),
      streak: e.streak,
      message,
      appeal: appealOf(message),
      closed: e.closed,
      closedAt: e.closedAt === null ? null : localStamp(e.closedAt, tb.clock),
    };
  };
  return {
    at: localStamp(now, tb.clock),
    open: open.slice(0, MAX_OPEN).map(out),
    resolved: resolved.slice(0, MAX_RESOLVED).map(out),
  };
}

/** How the AI reads who an item is about: a key with its model, or an account with its provider and a reference to it. */
const whoForAi = (a: Attention, names: AccountNames | null): string =>
  a.scope.kind === "key"
    ? `gateway key ${a.scope.name} · ${a.model}`
    : `${a.scope.provider} · ${accountForAi(names, a.scope.id, a.scope.name)}`;

/** An item as the AI tools and the copied packet describe it: in English, as only a model reads it. */
export function attentionForAi(a: Attention, names: AccountNames | null) {
  return {
    cause: CAUSES[a.cause].label,
    who: whoForAi(a, names),
    since: a.first,
    last: a.last,
    stillHappening: a.ongoing,
    failedRequests: a.failed,
    triesHandedOn: a.rescued,
    ...(a.closed ? { closed: a.closed } : {}),
    message: a.message.slice(0, 140),
  };
}

/** A cause of the range as the AI tools and the copied packet describe it, with the open items `open`. */
export function causeForAi(g: CauseGroup, open: readonly Attention[], names: AccountNames | null) {
  const failing = open.filter((a) => g.failing.includes(a.id));
  return {
    cause: CAUSES[g.cause].label,
    advice: g.advice,
    openItems: g.openItems,
    ...(failing.length ? { accountsKeepFailing: failing.map((a) => whoForAi(a, names)) } : {}),
    failedRequests: g.failed,
    blockedRequests: g.blocked,
    cancelledRequests: g.canceled,
    triesHandedOn: g.rescued,
    last: g.last,
    topMessages: g.messages.slice(0, 3).map((m) => ({ message: m.message.slice(0, 140), count: m.count })),
    accounts: g.accounts.top.map((x) => `${accountForAi(names, x.id, x.name)}(${x.count})`),
    keys: g.keys.top.map((x) => `${x.name}(${x.count})`),
  };
}

/** The worst open item of each account or key, as Accounts marks their rows. */
export function attentionByScope(now: NowData, kind: "account" | "key"): Map<string, RowAttention> {
  const out = new Map<string, RowAttention>();
  for (const a of now.open) {
    if (a.scope.kind !== kind || out.has(a.scope.id)) continue;
    out.set(a.scope.id, { cause: a.cause, short: t(CAUSES[a.cause].short), since: a.first, ongoing: a.ongoing });
  }
  return out;
}
