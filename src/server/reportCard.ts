// What stands out in the records of a time, for the pictures a reader shares (shared/reportCard.ts).
import { DAY } from "../shared/constants.ts";
import { addDays, localStamp, weekdayOf } from "../shared/days.ts";
import {
  type CardFavourite,
  type CardPeriod,
  type CardShare,
  HOME_NAME,
  type ReportCard,
} from "../shared/reportCard.ts";
import type { TimeWindow } from "../shared/types.ts";
import { CostSum, costInto } from "./cost.ts";
import type { LedgerReader } from "./ledger.ts";
import { add, DIMENSIONS, eachRow, emptyAcc, type Filters, finish, isRequest, isUsage } from "./stats.ts";
import { HIT_GAP, isLimitHit } from "./views/accountState.ts";

const TOP = 5;
/** Projects and sessions to rank, whose pictures hold other things besides. */
const FAVOURITES = 4;
/** The hours of the night, from midnight on. */
const NIGHT_ENDS = 5;
/** weekdayOf() of Saturday; Sunday follows. */
const SATURDAY = 5;

class Sum {
  cost = new CostSum();
  calls = 0;
}

/** A project or a session. */
class Kept extends Sum {
  days = new Set<string>();
  first = "";
  nightCalls = 0;
  subagents = new Set<string>();
  agent = "";

  /** Adds all of another. */
  take(s: Kept): void {
    this.cost.add(s.cost.value());
    this.calls += s.calls;
    this.nightCalls += s.nightCalls;
    for (const day of s.days) this.days.add(day);
    if (s.first && (!this.first || s.first < this.first)) this.first = s.first;
  }
}

/** A home folder on a computer this magpie serves, named after whoever uses it. */
const HOMES = /^(?:Users|home)\/[^/]+$/;

/** The last name of a folder's path, and the one before it. */
const namesIn = (folder: string): [name: string, above: string] => {
  const at = folder.lastIndexOf("/");
  return [folder.slice(at + 1), folder.slice(folder.lastIndexOf("/", at - 1) + 1, Math.max(at, 0))];
};

/**
 * Projects by name, from what was done in each folder, of which only the last two names of its path are known. Folders
 * of one name are copies of one project. A folder within a project's is a worktree of it, and counts there; one whose
 * folders are busier than itself, as the one that holds all of someone's projects, is no project of theirs.
 */
function projectsOf(folders: ReadonlyMap<string, Kept>, home: string): Map<string, Kept> {
  const named = new Map<string, Kept>();
  const above = new Map<string, Set<string>>();
  for (const [folder, s] of folders) {
    const [name, parent] = folder === home || HOMES.test(folder) ? [HOME_NAME, ""] : namesIn(folder);
    keptIn(named, name).take(s);
    if (parent && parent !== name) above.set(name, (above.get(name) ?? new Set()).add(parent));
  }
  const holders = new Set<string>();
  for (const [name, parents] of above)
    for (const p of parents) if ((named.get(name)?.calls ?? 0) > (named.get(p)?.calls ?? 0)) holders.add(p);
  const projects = new Map<string, Kept>();
  for (const [name, s] of named) {
    const parent = [...(above.get(name) ?? [])].find((p) => named.has(p) && !holders.has(p));
    keptIn(projects, parent ?? name).take(s);
  }
  return projects;
}

const keptIn = (into: Map<string, Kept>, key: string): Kept => {
  let s = into.get(key);
  if (!s) into.set(key, (s = new Kept()));
  return s;
};

const sumIn = <K>(into: Map<K, Sum>, key: K): Sum => {
  let s = into.get(key);
  if (!s) into.set(key, (s = new Sum()));
  return s;
};

/** A model by its own name: through whichever provider or group it was asked for, it is the same one. */
const bareName = (model: string): string => model.slice(model.lastIndexOf("/") + 1);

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

export interface CardSource {
  /** Dollars the cache could have saved on the card's requests (cacheLoss.ts). */
  cacheLost: number;
  /** The reader's home folder, as folders are named (views/sessions.ts). */
  home: string;
  /** What sessions are called, by id, those that have a title to show. */
  titlesOf(ids: readonly string[]): Promise<ReadonlyMap<string, string>>;
}

/** Of the rows in `win` that pass `filters`. */
export async function reportCard(
  ledger: LedgerReader,
  period: CardPeriod,
  win: TimeWindow,
  filters: Filters,
  { cacheLost, home, titlesOf }: CardSource,
): Promise<ReportCard> {
  const acc = emptyAcc();
  const to = [acc];
  const hours = new Array<number>(24).fill(0);
  const days = new Map<string, Sum>();
  const models = new Map<string, Sum>();
  const agents = new Map<string, Sum>();
  const sessions = new Map<string, Kept>();
  const folders = new Map<string, Kept>();
  const hits = new Map<string, number[]>();
  const hoursOfDay = new Map<string, Set<number>>();
  const modelNames = new Set<string>();
  let weekendCalls = 0;
  const nights = new Map<string, string>();

  const table = ledger.rowsFor([]);
  const start = table.n ? Math.max(win.start, table.t[0]) : 0;
  const end = table.n ? Math.min(win.end, table.t[table.n - 1] + 1) : 0;
  for (let d = Math.floor(start / DAY); d * DAY < end; d++) {
    eachRow(ledger, { start: Math.max(start, d * DAY), end: Math.min(end, (d + 1) * DAY) }, filters, (tb, i) => {
      if (!isUsage(tb, i)) return;
      add(to, tb, i);
      const day = tb.day.at(i);
      const agent = DIMENSIONS.agent.name(tb, i);
      const kept: Kept[] = [];
      const sums = [sumIn(days, day), sumIn(models, bareName(DIMENSIONS.model.name(tb, i))), sumIn(agents, agent)];
      const model = tb.model.at(i);
      if (model) modelNames.add(bareName(model));
      const id = tb.session.at(i);
      if (id) {
        const s = keptIn(sessions, id);
        s.agent ||= agent;
        const subagent = tb.subagent.at(i);
        if (subagent) s.subagents.add(subagent);
        kept.push(s);
      }
      const folder = tb.folder(i);
      if (folder) kept.push(keptIn(folders, folder));
      sums.push(...kept);
      const ends = isRequest(tb, i);
      for (const s of sums) {
        costInto(s.cost, tb, i);
        if (ends) s.calls++;
      }
      if (ends) {
        hours[tb.hour[i]]++;
        for (const s of kept) {
          s.days.add(day);
          if (!s.first || day < s.first) s.first = day;
          if (tb.hour[i] < NIGHT_ENDS) s.nightCalls++;
        }
        if (tb.hour[i] < NIGHT_ENDS) {
          const stamp = localStamp(tb.t[i], ledger.clock);
          const date = stamp.slice(0, 10);
          const time = stamp.slice(11, 16);
          if (time > (nights.get(date) ?? "")) nights.set(date, time);
        }
        if (weekdayOf(day) >= SATURDAY) weekendCalls++;
        const seen = hoursOfDay.get(day);
        if (seen) seen.add(tb.hour[i]);
        else hoursOfDay.set(day, new Set([tb.hour[i]]));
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
  const favourites = (from: Map<string, Kept>, by: "calls" | "nightCalls" = "calls"): [string, Kept][] =>
    [...from]
      .filter(([, s]) => s[by] > 0)
      .sort(([, x], [, y]) => y[by] - x[by])
      .slice(0, FAVOURITES);
  const favourite = (name: string, s: Kept): CardFavourite => ({
    name,
    calls: s.calls,
    cost: s.cost.value(),
    days: s.days.size,
    first: s.first,
  });
  const projects = projectsOf(folders, home);
  const repeats = favourites(sessions);
  const titles = await titlesOf(repeats.map(([id]) => id));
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

  return {
    period,
    from: active[0]?.[0] ?? "",
    to: active.at(-1)?.[0] ?? "",
    activeDays: active.length,
    streak: longestStreak(active.map(([day]) => day)),
    calls: total.calls,
    tokens: total.tokens,
    output: total.output,
    cost: total.cost,
    sessions: sessions.size,
    subagents: [...sessions.values()].reduce((n, s) => n + s.subagents.size, 0),
    cacheHit: total.hitRate,
    cacheLost,
    hours,
    peakHour: hours.indexOf(Math.max(...hours)),
    nights: nights.size,
    latest: [...nights].reduce<ReportCard["latest"]>(
      (late, [day, time]) => (late && late.time >= time ? late : { day, time }),
      null,
    ),
    weekendCalls,
    longestDay: Math.max(0, ...[...hoursOfDay.values()].map((x) => x.size)),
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
    longestSession: [...sessions.values()].reduce((n, s) => Math.max(n, s.calls), 0),
    models: largest(models),
    days: active.map(([day, s]) => ({ day, calls: s.calls })),
    modelCount: modelNames.size,
    projects: favourites(projects).map(([name, s]) => favourite(name, s)),
    nightProject: favourites(projects, "nightCalls")[0]?.[0] ?? "",
    repeats: repeats.map(([id, s]) => favourite(titles.get(id) ?? "", s)),
    agents: largest(agents),
    agentCount: agents.size,
    limits,
  };
}
