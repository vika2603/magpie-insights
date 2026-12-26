// What stands out in all of the records, for the picture a reader shares (shared/reportCard.ts).
import { DAY } from "../shared/constants.ts";
import { addDays } from "../shared/days.ts";
import type { CardShare, Persona, ReportCard } from "../shared/reportCard.ts";
import { CostSum, costInto } from "./cost.ts";
import type { LedgerReader } from "./ledger.ts";
import { add, DIMENSIONS, eachRow, emptyAcc, finish, isRequest, isUsage } from "./stats.ts";
import { HIT_GAP, isLimitHit } from "./views/accountState.ts";

const TOP = 3;
/** Hours that count as the night, and as the early morning, by their start. */
const NIGHT = [0, 1, 2, 3, 4];
const EARLY = [5, 6, 7, 8];
/** From these on a habit names the reader. */
const NIGHT_SHARE = 0.2;
const EARLY_SHARE = 0.25;
const SUBAGENT_SHARE = 0.4;
const LIMITS_A_WEEK = 3;
const STREAK_DAYS = 30;
const CACHE_HIT = 0.9;

class Sum {
  cost = new CostSum();
  calls = 0;
}

const sumIn = <K>(into: Map<K, Sum>, key: K): Sum => {
  let s = into.get(key);
  if (!s) into.set(key, (s = new Sum()));
  return s;
};

/** Most of a row of days in a row. */
function longestStreak(days: readonly string[]): number {
  let best = 0;
  let run = 0;
  let next = "";
  for (const day of days) {
    run = day === next ? run + 1 : 1;
    best = Math.max(best, run);
    next = addDays(day, 1);
  }
  return best;
}

function personaOf(c: Omit<ReportCard, "persona">, subagentCalls: number): Persona {
  const calls = c.calls || 1;
  const during = (hours: readonly number[]) => hours.reduce((sum, h) => sum + c.hours[h], 0) / calls;
  if (during(NIGHT) >= NIGHT_SHARE) return "night";
  if (during(EARLY) >= EARLY_SHARE) return "early";
  if (subagentCalls / calls >= SUBAGENT_SHARE) return "foreman";
  if (c.activeDays && (c.limits / c.activeDays) * 7 >= LIMITS_A_WEEK) return "limits";
  if (c.streak >= STREAK_DAYS) return "streak";
  if ((c.cacheHit ?? 0) >= CACHE_HIT) return "cache";
  return "steady";
}

/** `cacheLost`: dollars the cache could have saved over all of the records (cacheLoss.ts). */
export async function reportCard(ledger: LedgerReader, cacheLost: number): Promise<ReportCard> {
  const acc = emptyAcc();
  const to = [acc];
  const hours = new Array<number>(24).fill(0);
  const days = new Map<string, Sum>();
  const models = new Map<string, Sum>();
  const agents = new Map<string, Sum>();
  const sessions = new Map<string, Sum & { subagents: Set<string>; agent: string }>();
  const hits = new Map<string, number[]>();
  let subagentCalls = 0;

  const table = ledger.rowsFor([]);
  const first = table.n ? Math.floor(table.t[0] / DAY) : 0;
  const end = table.n ? table.t[table.n - 1] + 1 : 0;
  for (let d = first; d * DAY < end; d++) {
    eachRow(ledger, { start: d * DAY, end: (d + 1) * DAY }, {}, (tb, i) => {
      if (!isUsage(tb, i)) return;
      add(to, tb, i);
      const agent = DIMENSIONS.agent.name(tb, i);
      const sums = [sumIn(days, tb.day.at(i)), sumIn(models, DIMENSIONS.model.name(tb, i)), sumIn(agents, agent)];
      const id = tb.session.at(i);
      if (id) {
        let s = sessions.get(id);
        if (!s) sessions.set(id, (s = Object.assign(new Sum(), { subagents: new Set<string>(), agent })));
        const subagent = tb.subagent.at(i);
        if (subagent) s.subagents.add(subagent);
        sums.push(s);
      }
      const ends = isRequest(tb, i);
      for (const s of sums) {
        costInto(s.cost, tb, i);
        if (ends) s.calls++;
      }
      if (ends) {
        hours[tb.hour[i]]++;
        if (tb.subagent.at(i)) subagentCalls++;
      }
      if (isLimitHit(tb, i)) {
        const account = DIMENSIONS.account.id(tb, i);
        const times = hits.get(account);
        if (times) times.push(tb.t[i]);
        else hits.set(account, [tb.t[i]]);
      }
    });
    // Reading a day at a turn lets the service answer others between them.
    await new Promise(setImmediate);
  }

  const total = finish(acc);
  const priced = total.cost > 0;
  const worth = (s: Sum): number => (priced ? s.cost.value() : s.calls);
  const all = priced ? total.cost : total.calls || 1;
  const largest = (sums: Map<string, Sum>): CardShare[] =>
    [...sums]
      .map(([name, s]) => ({ name, share: worth(s) / all }))
      .filter((x) => x.share > 0)
      .sort((x, y) => y.share - x.share)
      .slice(0, TOP);
  const active = [...days].filter(([, s]) => s.calls > 0).sort(([x], [y]) => (x < y ? -1 : 1));
  const most = <T extends Sum>(list: Iterable<T>): T | null => {
    let best: T | null = null;
    for (const s of list) if (!best || worth(s) > worth(best)) best = s;
    return best;
  };
  const busiest = most(active.map(([, s]) => s));
  const costliest = most(sessions.values());
  let limits = 0;
  for (const times of hits.values()) {
    times.sort((x, y) => x - y);
    limits += times.filter((t, i) => i === 0 || t - times[i - 1] > HIT_GAP).length;
  }

  const card = {
    from: active[0]?.[0] ?? "",
    to: active.at(-1)?.[0] ?? "",
    activeDays: active.length,
    streak: longestStreak(active.map(([day]) => day)),
    calls: total.calls,
    tokens: total.tokens,
    cost: total.cost,
    sessions: sessions.size,
    subagents: [...sessions.values()].reduce((n, s) => n + s.subagents.size, 0),
    cacheHit: total.hitRate,
    cacheLost,
    hours,
    peakHour: hours.indexOf(Math.max(...hours)),
    busiest: busiest && {
      day: active.find(([, s]) => s === busiest)?.[0] ?? "",
      cost: busiest.cost.value(),
      calls: busiest.calls,
    },
    costliest: costliest && {
      cost: costliest.cost.value(),
      calls: costliest.calls,
      subagents: costliest.subagents.size,
      agent: costliest.agent,
    },
    models: largest(models),
    agents: largest(agents),
    limits,
  };
  return { ...card, persona: personaOf(card, subagentCalls) };
}
