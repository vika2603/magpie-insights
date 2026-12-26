// The words on the report card's pictures: this file's own, made from the figures on this computer, or the AI's where
// the reader had it write them.
import { addDays } from "../shared/days";
import { t } from "../shared/i18n";
import { type AiWords, type LinePage, linePagesOf, novelsOf, type ReportCard } from "../shared/reportCard";
import { type AchievementId, titleOf } from "./achievements";
import { fmtCount, fmtLarge, fmtPct } from "./format";

export type PageId = "card" | LinePage | "wall";

export const pagesOf = (c: ReportCard): PageId[] => ["card", ...linePagesOf(c), "wall"];

export interface Words {
  name: string;
  badge: string;
  why: string;
  lines: Record<LinePage, string>;
  /** The pictures whose words are the AI's. */
  byAi: PageId[];
}

/** What each picture may say. Agents run unattended too, so no line says that the reader was at work at an hour. */
const LINES: Record<LinePage, (c: ReportCard) => (string | false)[]> = {
  night: (c) => [
    t("At {time} the work was still going", { time: c.latest?.time ?? "" }),
    t("{n} {n:night|nights} kept running past midnight", { n: fmtCount(c.nights) }),
    t("The city slept, the agents did not"),
  ],
  models: (c) => [
    c.modelCount > 1 && t("The favourite among {n} models", { n: fmtCount(c.modelCount) }),
    t("The one that does the heavy lifting"),
    c.cost > 0 && t("{share} of the cost carries its name", { share: fmtPct(c.models[0]?.share ?? 0, 0) }),
  ],
  day: (c) => {
    const usual = (c.busiest?.calls ?? 0) / (c.calls / c.activeDays);
    return [
      t("{n} {n:request|requests} in a single day", { n: fmtCount(c.busiest?.calls ?? 0) }),
      usual >= 2 && t("As many requests as {n} average days", { n: fmtCount(Math.floor(usual)) }),
      t("The keyboard asked for mercy"),
    ];
  },
  calendar: (c) => {
    let all = 1;
    for (let day = c.from; day < c.to; day = addDays(day, 1)) all++;
    return [
      t("At work on {n} of {all} days", { n: fmtCount(c.activeDays), all: fmtCount(all) }),
      c.streak >= 3 && t("{n} days in a row without a break", { n: fmtCount(c.streak) }),
      t("Every lit square got something done"),
    ];
  },
  words: (c) => {
    const novels = novelsOf(c.output);
    return [
      novels > 1 && t("About as long as {n} copies of War and Peace", { n: fmtCount(novels) }),
      t("Some {n} tokens for each day at work", { n: fmtLarge(Math.round(c.output / Math.max(1, c.activeDays))) }),
      t("Nobody is expected to read all of it"),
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
  const lines = { night: "", models: "", day: "", calendar: "", words: "" };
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
