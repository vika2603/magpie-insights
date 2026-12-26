// What the report card says (reportCardImage.ts draws it).
import { t } from "../shared/i18n";
import type { ReportCard } from "../shared/reportCard";
import { fmtAbout, fmtCount, fmtLarge, fmtPct } from "./format";

/** Where the plugin is installed from, as the pictures print it. */
export const CARD_LINK = "usemagpie.ai/p/magpie-insights";

export interface CardFigure {
  label: string;
  value: string;
  note: string;
}

export interface CardText {
  main: CardFigure;
  beside: CardFigure[];
  hours: { title: string; peak: string };
  tiles: CardFigure[];
}

const hourText = (h: number): string => `${String(h).padStart(2, "0")}:00`;
export const dateText = (day: string): string => day.replaceAll("-", ".");

/** The time a card covers, as its title has it: the year where it is one. */
export function timeText(c: ReportCard): string {
  if (c.period !== "all") return c.period === "7d" ? t("7 days") : t("30 days");
  const [from, to] = [c.from.slice(0, 4), c.to.slice(0, 4)];
  return from === to ? from : `${from}–${to.slice(2)}`;
}

/** Whose card it is: the reader's own (null), or a gateway key's by the name to show, "" to show none. */
export type Owner = string | null;

/** What the card is a card of. */
export function headText(c: ReportCard, owner: Owner): { title: string; dates: string } {
  const time = timeText(c);
  let title = t("My {time} with AI agents", { time });
  if (owner !== null)
    title = owner ? t("{name}'s {time} with AI agents", { name: owner, time }) : t("{time} with AI agents", { time });
  return { title, dates: `${dateText(c.from)} – ${dateText(c.to)}` };
}

/** `money`: whether the picture may show costs. */
export function cardText(c: ReportCard, money: boolean): CardText {
  const priced = money && c.cost > 0;
  const requests = (n: number) => t("{n} {n:request|requests}", { n: fmtCount(n) });
  const tokens = { label: t("Tokens"), value: fmtLarge(c.tokens), note: "" };
  const calls = { label: t("Requests"), value: fmtCount(c.calls), note: "" };
  const tiles: CardFigure[] = [];
  if (c.costliest) {
    const team = c.costliest.subagents
      ? t("{n} {n:subagent|subagents}", { n: fmtCount(c.costliest.subagents) })
      : c.costliest.agent;
    tiles.push({
      label: priced ? t("The costliest session") : t("The biggest session"),
      value: priced ? fmtAbout(c.costliest.cost) : requests(c.costliest.calls),
      note: team,
    });
  }
  if (c.busiest)
    tiles.push({
      label: t("The hardest day"),
      value: priced ? fmtAbout(c.busiest.cost) : requests(c.busiest.calls),
      note: dateText(c.busiest.day),
    });
  tiles.push({
    label: t("Longest streak"),
    value: t("{n} {n:day|days}", { n: fmtCount(c.streak) }),
    note: t("{n} {n:day|days} in all", { n: fmtCount(c.activeDays) }),
  });
  if (c.models[0])
    tiles.push({
      label: t("Go-to model"),
      value: c.models[0].name,
      note: c.cost > 0 ? t("{share} of the cost", { share: fmtPct(c.models[0].share, 0) }) : "",
    });
  if (c.cacheHit !== null)
    tiles.push({
      label: t("Read from the cache"),
      value: fmtPct(c.cacheHit),
      note: priced && c.cacheLost >= 1 ? t("{cost} lost to misses", { cost: fmtAbout(c.cacheLost) }) : "",
    });
  tiles.push({
    label: t("Hit the limit"),
    value: t("{n} {n:time|times}", { n: fmtCount(c.limits) }),
    note: c.limits ? t("came back anyway") : t("not even once"),
  });
  return {
    main: priced ? { label: t("Worth at API list prices"), value: `$${fmtCount(c.cost)}`, note: "" } : tokens,
    beside: priced ? [tokens, calls] : [calls, { label: t("Sessions"), value: fmtCount(c.sessions), note: "" }],
    hours: { title: t("Busiest time of day"), peak: t("Busiest at {hour}", { hour: hourText(c.peakHour) }) },
    tiles,
  };
}
