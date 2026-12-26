// The words on the report card's pictures: this file's own, made from the figures on this computer, or the AI's where
// the reader had it write them.
import type { CardIcon } from "../shared/cardIcons";
import { addDays } from "../shared/days";
import { t } from "../shared/i18n";
import { type AiWords, LINE_PAGES, type LinePage, linePagesOf, novelsOf, type ReportCard } from "../shared/reportCard";
import { type AchievementId, titleOf } from "./achievements";
import { fmtCount, fmtLarge, fmtPct } from "./format";
import { dateText } from "./reportCardText";

export type PageId = "cover" | LinePage | "card" | "wall";

/** The title comes late, once the figures have led up to it. */
export const pagesOf = (c: ReportCard): PageId[] => ["cover", ...linePagesOf(c), "card", "wall"];

export interface Words {
  name: string;
  badge: CardIcon;
  why: string;
  lines: Record<LinePage, string>;
  /** The pictures whose words are the AI's. */
  byAi: PageId[];
}

/** What each picture may say. Agents run unattended too, so no line says that the reader was at work at an hour. */
const LINES: Record<LinePage, (c: ReportCard) => (string | false)[]> = {
  project: (c) => {
    const { calls, days, first } = c.projects[0];
    return [
      days >= 7 && t("{n} days on it, longer than some colleagues last", { n: fmtCount(days) }),
      t("{n} requests spent on this one alone", { n: fmtCount(calls) }),
      t("Was already at it on {date}", { date: dateText(first) }),
    ];
  },
  repeat: (c) => {
    const { calls, days } = c.repeats[0];
    return [
      days > 1 && t("Talked in it on {n} days and could not bear to close it", { n: fmtCount(days) }),
      t("{n} requests in. The scroll bar is hard to find by now", { n: fmtCount(calls) }),
      t("There is a button for a new session. It went unused"),
    ];
  },
  partner: (c) => [
    t("{n} agents tried, and this one still gets most of the calls", { n: fmtCount(c.agentCount) }),
    c.agents[0].share >= 0.6 && t("The others have mostly kept the bench warm"),
    t("When something comes up, this is the window that opens"),
  ],
  night: (c) => [
    t("{time} and the agents had not clocked off", { time: c.latest?.time ?? "" }),
    t("{n} {n:night|nights} that would not settle down by midnight", { n: fmtCount(c.nights) }),
    t("The kebab shop had closed and it was still running"),
  ],
  models: (c) => [
    c.modelCount > 1 && t("{n} models to choose from, and it is this one again", { n: fmtCount(c.modelCount) }),
    t("Says it will try them all, picks this one anyway"),
    c.cost > 0 && t("At list prices, {share} went to this one", { share: fmtPct(c.models[0]?.share ?? 0, 0) }),
  ],
  day: (c) => {
    const usual = (c.busiest?.calls ?? 0) / (c.calls / c.activeDays);
    return [
      t("{n} {n:request|requests} in one day. What was the rush?", { n: fmtCount(c.busiest?.calls ?? 0) }),
      usual >= 2 && t("{n} days' worth of work, done in one", { n: fmtCount(Math.floor(usual)) }),
      t("The keyboard would like to file a claim"),
    ];
  },
  calendar: (c) => {
    let all = 1;
    for (let day = c.from; day < c.to; day = addDays(day, 1)) all++;
    return [
      t("Busy on {n} of {all} days", { n: fmtCount(c.activeDays), all: fmtCount(all) }),
      c.streak >= 3 && t("{n} days on the trot, the punch clock is impressed", { n: fmtCount(c.streak) }),
      t("One more square, one more day of it"),
    ];
  },
  words: (c) => {
    const novels = novelsOf(c.output);
    return [
      novels > 1 && t("Enough to fill {n} copies of War and Peace", { n: fmtCount(novels) }),
      t("About {n} tokens a day, and never a complaint", {
        n: fmtLarge(Math.round(c.output / Math.max(1, c.activeDays))),
      }),
      t("Relax, nobody will ask whether you read it all"),
    ];
  },
};

/** The AI's words where they may show: of this time, and written without the costs if those are not to show. */
export const aiWordsFor = (c: ReportCard, money: boolean, ai: AiWords | null | undefined): AiWords | null =>
  ai && ai.period === c.period && (money || !ai.money) ? ai : null;

/** `turn`: how often the reader asked for other lines. */
export function wordsOf(
  c: ReportCard,
  { money, picked, turn, ai }: { money: boolean; picked: AchievementId | ""; turn: number; ai?: AiWords | null },
): Words {
  const given = aiWordsFor(c, money, ai);
  const own = titleOf(c, money, picked);
  const byAi: PageId[] = given ? ["card"] : [];
  const lines = Object.fromEntries(LINE_PAGES.map((p) => [p, ""])) as Record<LinePage, string>;
  for (const p of linePagesOf(c)) {
    const said = given?.lines[p];
    if (said) byAi.push(p);
    const choice = LINES[p](c).filter((x) => x !== false);
    lines[p] = said || choice[turn % choice.length];
  }
  return {
    name: given?.name ?? own.name,
    badge: given?.badge ?? own.badge,
    why: given?.why ?? own.why[turn % own.why.length],
    lines,
    byAi,
  };
}
