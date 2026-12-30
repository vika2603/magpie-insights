// What a range's requests paid to send context again that a cache had held, and why it was not read from there. Each
// request is held against the one before it in its session: what that one read or wrote of the cache is what this one
// could have read.

import type { CacheLoss, LossCause, LossSession } from "../shared/cacheLoss.ts";
import { DAY, HOUR } from "../shared/constants.ts";
import type { Charged, Rates } from "./rates.ts";
import { chargedAt, ratesOf, WRITE_1H, WRITE_5M } from "./rates.ts";
import { eachRow, isFailed, isUsage, rowFilter, sessionName } from "./stats.ts";
import { filtersOf } from "./views/filter.ts";
import type { ViewContext } from "./views/types.ts";

const MINUTE = 60_000;
/** Shorter falls are the ends of prompts, which caches keep in blocks and not to the last token. */
const MIN_SHORT = 8000;
const MIN_SHORT_SHARE = 0.25;
/** A request with less of the context before it goes on from a summary, or is another conversation. */
const SAME_CONTEXT = 0.7;
/** Prompts under this are not cached. */
const MIN_CACHED = 1024;
/** An account that answers a request this soon after a session left it could have answered that session's. */
const STILL_SERVES = 10 * MINUTE;
/** Requests of one session that a model's prices are worked out from. */
const PRICED_PER_SESSION = 60;
const TOP_SESSIONS = 5;

export interface Turn extends Charged {
  session: string;
  subagent: string;
  agent: string;
  key: string;
  account: string;
  model: string;
  day: string;
  t: number;
  end: number;
  failed: boolean;
  /** A turn of the conversation, not a call the agent made beside it. */
  turn: boolean;
  /** Whether it is in the range and passes the filters. */
  counted: boolean;
}

/** The requests of the range, and of the day before it for what they go on from. Days are read one at a turn. */
async function turnsOf({ ledger, win, ui }: ViewContext): Promise<Turn[]> {
  const out: Turn[] = [];
  const passes = rowFilter(filtersOf(ui));
  const table = ledger.rowsFor([]);
  if (!table.n) return out;
  const first = Math.floor(Math.max(win.start - DAY, table.t[0]) / DAY);
  const last = Math.min(win.end, table.t[table.n - 1] + 1);
  for (let d = first; d * DAY < last; d++) {
    eachRow(ledger, { start: d * DAY, end: Math.min((d + 1) * DAY, last) }, {}, (tb, i) => {
      if (!isUsage(tb, i)) return;
      const t = tb.t[i];
      out.push({
        session: tb.session.at(i),
        subagent: tb.subagent.at(i),
        agent: tb.agentName.at(i) || tb.agent.at(i),
        key: tb.keyName.at(i),
        account: tb.account.at(i) || tb.upKey.at(i),
        model: `${tb.provider.at(i)}/${tb.model.at(i)}`,
        day: tb.day.at(i),
        t,
        // A row read from a session file is dated by its end.
        end: tb.source.at(i) === "log" ? t : t + tb.ms[i],
        input: tb.in[i],
        output: tb.out[i],
        read: tb.cr[i],
        written: tb.cw[i],
        cost: tb.priced[i] ? tb.cost[i] : 0,
        failed: isFailed(tb, i) || tb.handedOn[i] === 1,
        turn: !tb.purpose.at(i),
        counted: t >= win.start && t < win.end && (!passes || passes(tb, i)),
      });
    });
    await new Promise(setImmediate);
  }
  return out;
}

/** What each model's requests were charged at. */
export function pricesOf(turns: readonly Turn[]): Map<string, Rates[]> {
  const models = new Map<string, Map<string, Turn[]>>();
  for (const r of turns) {
    if (!(r.cost > 0)) continue;
    const sessions = models.get(r.model) ?? new Map<string, Turn[]>();
    models.set(r.model, sessions);
    const rows = sessions.get(r.session);
    if (!rows) sessions.set(r.session, [r]);
    else if (rows.length < PRICED_PER_SESSION) rows.push(r);
  }
  return new Map([...models].map(([model, sessions]) => [model, ratesOf([...sessions.values()].flat())]));
}

/** When each account answered, in order. */
function answersOf(turns: readonly Turn[]): (account: string, from: number, to: number) => boolean {
  const times = new Map<string, number[]>();
  for (const r of turns) {
    if (r.failed) continue;
    const at = times.get(r.account);
    if (at) at.push(r.t);
    else times.set(r.account, [r.t]);
  }
  return (account, from, to) => {
    const at = times.get(account) ?? [];
    let lo = 0;
    let hi = at.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (at[mid] <= from) lo = mid + 1;
      else hi = mid;
    }
    return lo < at.length && at[lo] <= to;
  };
}

/** The last request of a conversation, and what the next could read of it. */
interface Left {
  by: Turn;
  cached: number;
  /** How long its cache is kept, ms. */
  keeps: number;
  /** A request of the conversation failed since. */
  failed: boolean;
}

class Tally {
  lost = 0;
  requests = 0;
  sessions = new Map<string, LossSession>();

  add(r: Turn, lost: number): void {
    this.lost += lost;
    this.requests++;
    let s = this.sessions.get(r.session);
    if (!s) {
      s = { id: r.session, name: "", agent: r.agent, key: r.key, lost: 0, requests: 0 };
      this.sessions.set(r.session, s);
    }
    s.lost += lost;
    s.requests++;
  }
}

/** A turn of a conversation with what it was charged at, and what of its context a cache had held and was sent again. */
export interface Paid {
  r: Turn;
  rates: Rates;
  write: number;
  /** `again` counts the tokens written once more, `gap` the time since the last answer, ms. */
  missed?: { cause: LossCause; lost: number; again: number; gap: number };
}

/** What the counted ones among `turns`, oldest first, paid; `answered` tells whether an account served in a time. */
export function* paidFor(
  turns: readonly Turn[],
  prices: ReadonlyMap<string, Rates[]>,
  answered: (account: string, from: number, to: number) => boolean,
): Generator<Paid> {
  const left = new Map<string, Left>();

  const causeOf = (a: Left, r: Turn): LossCause => {
    if (r.t - a.by.end > a.keeps) return a.keeps < HOUR ? "lapsed5m" : "lapsed1h";
    if (r.model !== a.by.model) return "model";
    if (r.account === a.by.account) return "unread";
    return !a.failed && answered(a.by.account, r.t, r.t + STILL_SERVES) ? "moved" : "gone";
  };

  for (const r of turns) {
    if (!r.session || !r.turn) continue;
    const chain = `${r.session}\n${r.subagent}`;
    const a = left.get(chain);
    if (r.failed) {
      if (a) a.failed = true;
      continue;
    }
    const context = r.input + r.read + r.written;
    if (!context) continue;
    const charged = r.cost > 0 ? chargedAt(prices.get(r.model) ?? [], r) : null;
    let keeps = a?.keeps ?? HOUR;
    if (r.written && charged) keeps = charged.write === WRITE_1H ? HOUR : 5 * MINUTE;

    if (charged && r.counted) {
      const { rates, write } = charged;
      const short = a && context >= SAME_CONTEXT * a.cached ? Math.min(a.cached, context) - r.read : 0;
      // One sent before the last was answered could not read what that one had yet to write.
      const missed = a && r.t >= a.by.end && short >= MIN_SHORT && short >= MIN_SHORT_SHARE * a.cached;
      const again = missed ? Math.min(short, r.written) : 0;
      const lost = (again * write + short - again) * rates.input - short * rates.read;
      yield {
        r,
        rates,
        write,
        ...(a && missed ? { missed: { cause: causeOf(a, r), lost, again, gap: r.t - a.by.end } } : {}),
      };
    }
    left.set(chain, {
      by: r,
      cached: r.read + r.written || (r.input > MIN_CACHED ? r.input : 0),
      keeps,
      failed: false,
    });
  }
}

export async function cacheLoss(ctx: ViewContext): Promise<CacheLoss> {
  const turns = await turnsOf(ctx);
  const causes = new Map<LossCause, Tally>();
  const days = new Map<string, number>();
  const hour = new Map<string, { saved: number; extra: number }>();
  for (const r of turns) if (r.counted) days.set(r.day, 0);

  for (const { r, rates, write, missed } of paidFor(turns, pricesOf(turns), answersOf(turns))) {
    let saved = 0;
    if (missed) {
      const { cause, lost, gap } = missed;
      const tally = causes.get(cause) ?? new Tally();
      causes.set(cause, tally);
      tally.add(r, lost);
      days.set(r.day, (days.get(r.day) ?? 0) + lost);
      if (cause === "lapsed5m" && gap <= HOUR) saved = lost;
    }
    if (r.written && write === WRITE_5M) {
      const h = hour.get(r.agent) ?? { saved: 0, extra: 0 };
      hour.set(r.agent, h);
      h.saved += saved;
      h.extra += (r.written - (saved && missed ? missed.again : 0)) * (WRITE_1H - WRITE_5M) * rates.input;
    }
  }

  const table = ctx.ledger.rowsFor([]);
  const listed = [...causes].map(([cause, { lost, requests, sessions }]) => ({
    cause,
    lost,
    requests,
    sessions: sessions.size,
    top: [...sessions.values()]
      .sort((x, y) => y.lost - x.lost)
      .slice(0, TOP_SESSIONS)
      .map((s) => ({ ...s, name: sessionName(table, s.id) })),
  }));
  return {
    lost: listed.reduce((sum, c) => sum + c.lost, 0),
    requests: listed.reduce((sum, c) => sum + c.requests, 0),
    causes: listed.sort((x, y) => y.lost - x.lost),
    days: [...days].map(([day, lost]) => ({ day, lost })).sort((x, y) => (x.day < y.day ? -1 : 1)),
    hour: [...hour]
      .filter(([, h]) => h.saved > 0)
      .map(([agent, h]) => ({ agent, ...h }))
      .sort((x, y) => y.saved - x.saved),
  };
}
