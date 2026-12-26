// What a reader can earn on the report card: each achievement is a title to show, and all of them make a wall.

import { msg, t } from "../shared/i18n";
import type { CardPeriod, ReportCard } from "../shared/reportCard";
import { fmtCount, fmtLarge, fmtPct } from "./format";

export type AchievementId =
  | "night"
  | "early"
  | "weekend"
  | "sleepless"
  | "foreman"
  | "marathon"
  | "limits"
  | "streak"
  | "models"
  | "whale"
  | "tokens"
  | "cache";

interface Rule {
  id: AchievementId;
  /** Marked with msg(); pass through t() where shown. */
  name: string;
  badge: string;
  value(c: ReportCard): number;
  /** What `value` has to reach, by the time the card covers: a habit's share stays, a count grows with the time. */
  goals: Record<CardPeriod, number>;
  /** Lines for under the title, the first of them the plain one. */
  why(c: ReportCard): string[];
  /** The value or the goal, and with what it counts where that is not plain. */
  show(v: number): string;
  unit?(v: number): string;
  /** A share of the requests, which takes some of them to mean anything. */
  habit?: true;
  /** An amount of money. */
  money?: true;
}

const share = (c: ReportCard, n: number): number => (c.calls ? n / c.calls : 0);
const during = (c: ReportCard, from: number, to: number): number =>
  share(
    c,
    c.hours.slice(from, to).reduce((sum, n) => sum + n, 0),
  );
const pct = (v: number): string => fmtPct(v, 0);
const same = (n: number): Record<CardPeriod, number> => ({ "7d": n, "30d": n, all: n });

/** The rarer habits first: the first one earned is the title a card starts with. */
const RULES: readonly Rule[] = [
  {
    id: "night",
    habit: true,
    name: msg("Night owl"),
    badge: "🦉",
    value: (c) => during(c, 0, 5),
    goals: same(0.2),
    why: (c) => [
      t("{share} of the requests went out between midnight and 5 a.m.", { share: pct(during(c, 0, 5)) }),
      t("The best ideas clock in after midnight"),
    ],
    show: pct,
  },
  {
    id: "early",
    habit: true,
    name: msg("Early bird"),
    badge: "🌅",
    value: (c) => during(c, 5, 9),
    goals: same(0.2),
    why: (c) => [
      t("{share} of the requests went out between 5 and 9 a.m.", { share: pct(during(c, 5, 9)) }),
      t("The agents were up before the coffee"),
    ],
    show: pct,
  },
  {
    id: "foreman",
    name: msg("The foreman"),
    badge: "👷",
    value: (c) => c.subagents,
    goals: { "7d": 30, "30d": 100, all: 300 },
    why: (c) => [
      t("Too much for one, so {n} subagents pitched in", { n: fmtCount(c.subagents) }),
      t("{n} subagents, one boss", { n: fmtCount(c.subagents) }),
    ],
    show: fmtCount,
    unit: (v) => t("{n} {n:subagent|subagents}", { n: fmtCount(v) }),
  },
  {
    id: "sleepless",
    name: msg("Never sleeps"),
    badge: "🤖",
    value: (c) => c.longestDay,
    goals: same(20),
    why: (c) => [
      t("Requests in {n} of a day's 24 hours", { n: fmtCount(c.longestDay) }),
      t("Day shift, night shift, same shift"),
    ],
    show: fmtCount,
    unit: (v) => t("{n} {n:hour|hours} in a day", { n: fmtCount(v) }),
  },
  {
    id: "weekend",
    habit: true,
    name: msg("Weekend warrior"),
    badge: "🏖️",
    value: (c) => share(c, c.weekendCalls),
    goals: same(0.35),
    why: (c) => [
      t("{share} of the requests went out on weekends", { share: pct(share(c, c.weekendCalls)) }),
      t("A weekend is just a quieter Monday"),
    ],
    show: pct,
  },
  {
    id: "limits",
    name: msg("Limit breaker"),
    badge: "💥",
    value: (c) => c.limits,
    goals: { "7d": 3, "30d": 8, all: 15 },
    why: (c) => [
      t("Hit the limit {n} {n:time|times}, and went on", { n: fmtCount(c.limits) }),
      t("A limit is only a suggestion"),
    ],
    show: fmtCount,
    unit: (v) => t("{n} {n:time|times}", { n: fmtCount(v) }),
  },
  {
    id: "marathon",
    name: msg("Marathon runner"),
    badge: "🏃",
    value: (c) => c.longestSession,
    goals: { "7d": 500, "30d": 1000, all: 3000 },
    why: (c) => [
      t("One session, {n} {n:request|requests}", { n: fmtCount(c.longestSession) }),
      t("Why open a new session when this one still works"),
    ],
    show: fmtCount,
    unit: (v) => t("{n} {n:request|requests}", { n: fmtCount(v) }),
  },
  {
    id: "streak",
    name: msg("Never skips a day"),
    badge: "🔥",
    value: (c) => c.streak,
    goals: { "7d": 7, "30d": 21, all: 30 },
    why: (c) => [
      t("{n} days in a row without a break", { n: fmtCount(c.streak) }),
      t("Rain or shine, {n} days on end", { n: fmtCount(c.streak) }),
    ],
    show: fmtCount,
    unit: (v) => t("{n} {n:day|days}", { n: fmtCount(v) }),
  },
  {
    id: "whale",
    name: msg("Big spender"),
    badge: "💎",
    value: (c) => c.cost,
    goals: { "7d": 200, "30d": 1000, all: 5000 },
    why: (c) => [
      t("Use worth {cost} at API list prices", { cost: `$${fmtCount(c.cost)}` }),
      t("At list prices, best not read aloud"),
    ],
    show: (v) => `$${fmtCount(v)}`,
    money: true,
  },
  {
    id: "tokens",
    name: msg("Token furnace"),
    badge: "🌋",
    value: (c) => c.tokens,
    goals: { "7d": 5e8, "30d": 2e9, all: 1e10 },
    why: (c) => [t("{n} tokens burnt", { n: fmtLarge(c.tokens) }), t("The furnace never asks why")],
    show: fmtLarge,
  },
  {
    id: "models",
    name: msg("Model collector"),
    badge: "🧩",
    value: (c) => c.modelCount,
    goals: { "7d": 6, "30d": 12, all: 20 },
    why: (c) => [t("Tried {n} {n:model|models}", { n: fmtCount(c.modelCount) }), t("Every model gets an audition")],
    show: fmtCount,
    unit: (v) => t("{n} {n:model|models}", { n: fmtCount(v) }),
  },
  {
    id: "cache",
    habit: true,
    name: msg("Cache master"),
    badge: "⚡",
    value: (c) => c.cacheHit ?? 0,
    goals: same(0.9),
    why: (c) => [
      t("{share} of the context came from the cache", { share: fmtPct(c.cacheHit) }),
      t("Rarely pays full price to say it again"),
    ],
    show: pct,
  },
];

export interface Achievement {
  id: AchievementId;
  name: string;
  badge: string;
  earned: boolean;
  /** 0–1 of the way to the goal. */
  progress: number;
  /** Lines for under the title, the first of them the plain one. */
  why: string[];
  /** What was reached, or how far it is to the goal. */
  note: string;
}

/** A share of fewer requests or days than these says nothing about a habit. */
const HABIT_CALLS = 50;
const HABIT_DAYS = 3;

/**
 * Every achievement as the card stands. Without `money` the one for costs is left out, as that it was earned would tell
 * the least they were, and so it is where nothing has a price.
 */
export function achievementsOf(c: ReportCard, money: boolean): Achievement[] {
  return RULES.filter((r) => !r.money || (money && c.cost > 0)).map((r) => {
    const value = r.value(c);
    const goal = r.goals[c.period];
    const known = r.habit ? Math.min(1, c.calls / HABIT_CALLS, c.activeDays / HABIT_DAYS) : 1;
    const earned = value >= goal && known === 1;
    const full = r.unit ?? r.show;
    // A share just short of its goal does not round up to it.
    const reached = r.habit ? Math.min(value, goal - 0.01) : value;
    let note = `${r.show(reached)} / ${full(goal)}`;
    if (earned) note = full(value);
    else if (known < 1) note = t("After {n} requests on {d} days", { n: HABIT_CALLS, d: HABIT_DAYS });
    return {
      id: r.id,
      name: t(r.name),
      badge: r.badge,
      earned,
      progress: Math.min(1, value / goal, known),
      why: r.why(c),
      note,
    };
  });
}

/** The title shown: the one picked if it is earned, else the first earned, else one for whoever starts out. */
export function titleOf(
  c: ReportCard,
  money: boolean,
  picked: AchievementId | "",
): Pick<Achievement, "name" | "badge" | "why"> {
  const earned = achievementsOf(c, money).filter((a) => a.earned);
  return (
    earned.find((a) => a.id === picked) ??
    earned[0] ?? {
      name: t("Steady hand"),
      badge: "🌱",
      why: [
        t("{n} {n:day|days} at work, {r} {r:request|requests}", {
          n: fmtCount(c.activeDays),
          r: fmtCount(c.calls),
        }),
      ],
    }
  );
}
