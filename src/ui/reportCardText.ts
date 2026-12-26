// What the report card says (reportCardImage.ts draws it).
import { currentLang, msg, t } from "../shared/i18n";
import type { Persona, ReportCard } from "../shared/reportCard";
import { fmtAbout, fmtCompact, fmtCount, fmtPct } from "./format";

/** Where the plugin is installed from, as the picture prints it. */
export const CARD_LINK = "usemagpie.ai/p/magpie-insights";

export interface CardFigure {
  label: string;
  value: string;
  note: string;
}

export interface CardText {
  title: string;
  dates: string;
  persona: string;
  /** Why the card calls its reader that. */
  why: string;
  main: CardFigure;
  beside: CardFigure[];
  hours: { title: string; peak: string };
  tiles: CardFigure[];
  foot: string;
}

/** Marked with msg(); pass through t() where shown. */
const PERSONAS: Record<Persona, string> = {
  night: msg("Night owl"),
  early: msg("Early bird"),
  foreman: msg("The foreman"),
  limits: msg("Limit breaker"),
  streak: msg("Never skips a day"),
  cache: msg("Cache master"),
  steady: msg("Steady hand"),
};

/** A large count in the units of the reader's language: thousands, or ten thousands in Chinese. */
export function fmtLarge(n: number): string {
  if (currentLang() !== "zh") return fmtCompact(n);
  const short = (v: number) => (v >= 100 ? fmtCount(v) : String(Math.round(v * 10) / 10));
  if (n >= 1e8) return t("{n} hundred million", { n: short(n / 1e8) });
  if (n >= 1e4) return t("{n} ten thousand", { n: short(n / 1e4) });
  return fmtCount(n);
}

const hourText = (h: number): string => `${String(h).padStart(2, "0")}:00`;
const dateText = (day: string): string => day.replaceAll("-", ".");
/** A model by its own name, without the provider or group a routing puts before it. */
const modelText = (name: string): string => name.slice(name.lastIndexOf("/") + 1);

function whyText(c: ReportCard): string {
  const during = (from: number, to: number) =>
    fmtPct(c.hours.slice(from, to).reduce((sum, n) => sum + n, 0) / (c.calls || 1), 0);
  switch (c.persona) {
    case "night":
      return t("{share} of the requests went out between midnight and 5 a.m.", { share: during(0, 5) });
    case "early":
      return t("{share} of the requests went out between 5 and 9 a.m.", { share: during(5, 9) });
    case "foreman":
      return t("Too much for one, so {n} subagents pitched in", { n: fmtCount(c.subagents) });
    case "limits":
      return t("Hit the limit {n} {n:time|times}, and went on", { n: fmtCount(c.limits) });
    case "streak":
      return t("{n} days in a row without a break", { n: fmtCount(c.streak) });
    case "cache":
      return t("{share} of the context came from the cache", { share: fmtPct(c.cacheHit) });
    default:
      return t("{n} {n:day|days} at work, {r} {r:request|requests}", {
        n: fmtCount(c.activeDays),
        r: fmtCount(c.calls),
      });
  }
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
      value: modelText(c.models[0].name),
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
  const year = c.from.slice(0, 4);
  return {
    title: year === c.to.slice(0, 4) ? t("My {year} with AI agents", { year }) : t("My time with AI agents"),
    dates: `${dateText(c.from)} – ${dateText(c.to)}`,
    persona: t(PERSONAS[c.persona]),
    why: whyText(c),
    main: priced ? { label: t("Worth at API list prices"), value: `$${fmtCount(c.cost)}`, note: "" } : tokens,
    beside: priced ? [tokens, calls] : [calls, { label: t("Sessions"), value: fmtCount(c.sessions), note: "" }],
    hours: { title: t("When the work gets done"), peak: t("Busiest at {hour}", { hour: hourText(c.peakHour) }) },
    tiles,
    foot: t("Made with Insights for magpie"),
  };
}
