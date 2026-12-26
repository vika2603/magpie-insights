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
  title: string;
  dates: string;
  main: CardFigure;
  beside: CardFigure[];
  hours: { title: string; peak: string };
  tiles: CardFigure[];
}

const hourText = (h: number): string => `${String(h).padStart(2, "0")}:00`;
export const dateText = (day: string): string => day.replaceAll("-", ".");

/** What the card is a card of. */
export function headText(c: ReportCard): { title: string; dates: string } {
  const year = c.from.slice(0, 4);
  let title = t("My time with AI agents");
  if (c.period === "7d") title = t("My 7 days with AI agents");
  else if (c.period === "30d") title = t("My 30 days with AI agents");
  else if (year === c.to.slice(0, 4)) title = t("My {year} with AI agents", { year });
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
    note: t("{n} {n:day|days} at work in all", { n: fmtCount(c.activeDays) }),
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
    note: c.limits ? t("and went on") : t("plenty left"),
  });
  return {
    ...headText(c),
    main: priced ? { label: t("Worth at API list prices"), value: `$${fmtCount(c.cost)}`, note: "" } : tokens,
    beside: priced ? [tokens, calls] : [calls, { label: t("Sessions"), value: fmtCount(c.sessions), note: "" }],
    hours: { title: t("When the work gets done"), peak: t("Busiest at {hour}", { hour: hourText(c.peakHour) }) },
    tiles,
  };
}
