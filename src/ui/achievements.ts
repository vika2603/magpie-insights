// What a reader can earn on the report card: each achievement is a title to show, and all of them make a wall.

import type { CardIcon } from "../shared/cardIcons";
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
  badge: CardIcon;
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
    badge: "owl",
    value: (c) => during(c, 0, 5),
    goals: same(0.2),
    why: (c) => [
      t("{share} of the work happened after midnight", { share: pct(during(c, 0, 5)) }),
      t("Midnight strikes, work begins"),
    ],
    show: pct,
  },
  {
    id: "early",
    habit: true,
    name: msg("Early bird"),
    badge: "sunrise",
    value: (c) => during(c, 5, 9),
    goals: same(0.2),
    why: (c) => [
      t("{share} of the work was handed out before 9 a.m.", { share: pct(during(c, 5, 9)) }),
      t("The coffee was still brewing and the work was out already"),
    ],
    show: pct,
  },
  {
    id: "foreman",
    name: msg("The foreman"),
    badge: "helmet",
    value: (c) => c.subagents,
    goals: { "7d": 30, "30d": 100, all: 300 },
    why: (c) => [
      t("Too busy alone, so {n} subagents came to lend a hand", { n: fmtCount(c.subagents) }),
      t("{n} subagents, and not one on the payroll", { n: fmtCount(c.subagents) }),
    ],
    show: fmtCount,
    unit: (v) => t("{n} {n:subagent|subagents}", { n: fmtCount(v) }),
  },
  {
    id: "sleepless",
    name: msg("Never sleeps"),
    badge: "loop",
    value: (c) => c.longestDay,
    goals: same(20),
    why: (c) => [
      t("On the wildest day, something ran in {n} of the 24 hours", { n: fmtCount(c.longestDay) }),
      t("Three shifts a day, all of them the same crew"),
    ],
    show: fmtCount,
    unit: (v) => t("{n} {n:hour|hours}", { n: fmtCount(v) }),
  },
  {
    id: "weekend",
    habit: true,
    name: msg("Weekend warrior"),
    badge: "umbrella",
    value: (c) => share(c, c.weekendCalls),
    goals: same(0.35),
    why: (c) => [
      t("{share} of the work got done on weekends", { share: pct(share(c, c.weekendCalls)) }),
      t("Weekends are work too, only nobody is asking"),
    ],
    show: pct,
  },
  {
    id: "limits",
    name: msg("Limit regular"),
    badge: "gauge",
    value: (c) => c.limits,
    goals: { "7d": 3, "30d": 8, all: 15 },
    why: (c) => [
      t("Hit the limit {n} {n:time|times}, took a breather, came back", { n: fmtCount(c.limits) }),
      t("The limit said stop. It was not much heard"),
    ],
    show: fmtCount,
    unit: (v) => t("{n} {n:time|times}", { n: fmtCount(v) }),
  },
  {
    id: "marathon",
    name: msg("Chatterbox"),
    badge: "chat",
    value: (c) => c.longestSession,
    goals: { "7d": 500, "30d": 1000, all: 3000 },
    why: (c) => [
      t("{n} {n:request|requests} in one session, and still no new one", { n: fmtCount(c.longestSession) }),
      t("That context has a patina by now"),
    ],
    show: fmtCount,
    unit: (v) => t("{n} {n:request|requests}", { n: fmtCount(v) }),
  },
  {
    id: "streak",
    name: msg("Perfect attendance"),
    badge: "medal",
    value: (c) => c.streak,
    goals: { "7d": 7, "30d": 21, all: 30 },
    why: (c) => [
      t("{n} days on the trot, the punch clock is impressed", { n: fmtCount(c.streak) }),
      t("{n} days on end, more punctual than the office", { n: fmtCount(c.streak) }),
    ],
    show: fmtCount,
    unit: (v) => t("{n} {n:day|days}", { n: fmtCount(v) }),
  },
  {
    id: "whale",
    name: msg("Big spender"),
    badge: "diamond",
    value: (c) => c.cost,
    goals: { "7d": 200, "30d": 1000, all: 5000 },
    why: (c) => [
      t("That is {cost} at API list prices", { cost: `$${fmtCount(c.cost)}` }),
      t("List prices, mind you. Nobody would show off having paid that"),
    ],
    show: (v) => `$${fmtCount(v)}`,
    money: true,
  },
  {
    id: "tokens",
    name: msg("Token shredder"),
    badge: "shredder",
    value: (c) => c.tokens,
    goals: { "7d": 5e8, "30d": 2e9, all: 1e10 },
    why: (c) => [
      t("{n} tokens went through the shredder", { n: fmtLarge(c.tokens) }),
      t("Some data centre's cooling bill has this name on it"),
    ],
    show: fmtLarge,
  },
  {
    id: "models",
    name: msg("Model collector"),
    badge: "stamp",
    value: (c) => c.modelCount,
    goals: { "7d": 6, "30d": 12, all: 20 },
    why: (c) => [
      t("{n} {n:model|models} tried so far", { n: fmtCount(c.modelCount) }),
      t("A new one comes out, it has to be poked"),
    ],
    show: fmtCount,
    unit: (v) => t("{n} {n:model|models}", { n: fmtCount(v) }),
  },
  {
    id: "cache",
    habit: true,
    name: msg("Penny pincher"),
    badge: "piggy",
    value: (c) => c.cacheHit ?? 0,
    goals: same(0.9),
    why: (c) => [
      t("{share} of the context came out of the cache, that is money saved", { share: fmtPct(c.cacheHit) }),
      t("Good with money: if it can be cached, it is"),
    ],
    show: pct,
  },
];

export interface Achievement {
  id: AchievementId;
  name: string;
  badge: CardIcon;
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
    else if (known < 1) note = t("Needs {n} requests on {d} days first", { n: HABIT_CALLS, d: HABIT_DAYS });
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
      name: t("Slow and steady"),
      badge: "sprout",
      why: [
        t("{n} {n:day|days} of work, {r} {r:request|requests}", {
          n: fmtCount(c.activeDays),
          r: fmtCount(c.calls),
        }),
      ],
    }
  );
}
