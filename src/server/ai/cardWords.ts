// One request that has the model write the words of a report card: a title, a line under it and a line for each of its
// pictures. It is told the card's own figures and nothing else. The pictures go to other people, so words that name a
// figure the model was not told are refused; the page has lines of its own for those.
import { CARD_ICONS, type CardIcon } from "../../shared/cardIcons.ts";
import { CARD_CHAT } from "../../shared/constants.ts";
import { fmtCount, fmtLarge, fmtPct } from "../../shared/format.ts";
import { currentLang, type Lang, msg, t } from "../../shared/i18n.ts";
import {
  type AiWords,
  type CardPeriod,
  type LinePage,
  linePagesOf,
  novelsOf,
  type ReportCard,
  type WordStyle,
} from "../../shared/reportCard.ts";
import { chatSession } from "../../shared/session.ts";
import { type ChatMessage, type Magpie, TextError } from "../magpie.ts";
import { modelEntry, replyTokens } from "./context.ts";

const TIMEOUT_MS = 90_000;
/** A few lines, and what the model thinks before. */
const REPLY_TOKENS = 5_000;
const TRIES = 2;
const NAME_CHARS: Record<Lang, number> = { zh: 10, en: 26 };
const LINE_CHARS: Record<Lang, number> = { zh: 44, en: 100 };
/** Titles given before that the next one has to differ from. */
const MAX_AVOID = 8;

const DEFAULT_BADGE: CardIcon = "trophy";

const LANGUAGES: Record<Lang, string> = { zh: "Simplified Chinese", en: "English" };

const STYLES: Record<WordStyle, string> = {
  praise: "Praise them warmly and over the top, as a proud friend showing off someone else's record.",
  roast: "Roast how they work: dry, sharp and funny, as a close friend would, and never mean.",
  wuxia:
    "Write as the storyteller of a wuxia novel introducing a master of the martial world: a title from the jianghu, and lines about their feats, in which subagents are disciples, tokens are inner power and limits are locked gates.",
  review:
    "Write as a deadpan corporate performance review: an inflated job title, and lines of straight-faced management speak that are funny because they take the figures seriously.",
};

const ABOUT: Record<LinePage, string> = {
  project: "the project worked on the most",
  repeat: "the session gone back to the most, like a song on repeat",
  partner: "the agent used the most",
  night: "the latest night with requests",
  models: "the model used the most",
  day: "the busiest day",
  calendar: "the calendar of days with work",
  words: "how much the models wrote",
};

const system = (style: WordStyle, lang: Lang, pages: readonly LinePage[]): string => {
  const long = lang === "zh" ? "30 Chinese characters" : "14 words";
  return `You write the words on a set of shareable pictures, like a music app's yearly recap, about how someone works with AI coding agents. From the figures, find what says the most about this person's way of working.

${STYLES[style]}

Answer with JSON only: {"name":"…","why":"…","badge":"…","lines":{${pages.map((p) => `"${p}":"…"`).join(",")}}}
- name: a title for them, at most ${lang === "zh" ? "8 Chinese characters" : "3 words"}. Fresh and specific to these figures; not a plain word such as "expert" or "master".
- why: one line under the title that makes a reader smile and want a card of their own, at most ${long}.
- badge: the icon that suits the title best, one of: ${CARD_ICONS.join(", ")}
- lines: one line for each picture, at most ${long}, each with a joke of its own: ${pages.map((p) => `${p}, ${ABOUT[p]}`).join("; ")}. The picture shows its figure in large type already, so say something about it and do not repeat it.

How to sound, whatever the style:
- Like someone who types a joke to a friend: everyday spoken words, one small and concrete thing from real life in each line, said once and left there.
- No slogans and no balanced pairs: no two halves that mirror each other, no "others do this, you do that", no "not this but that", no "this is not X, this is Y".
- No stock figures of speech, such as a server that wants to rest, a moon that watches or Tolstoy reading along, and none twice.
- Do not explain the joke and do not praise the figure for being large.

Limits, whatever the style:
- Copy a figure exactly as it is written below, with its unit, or leave it out. Never work out, round or invent one, and never spell one out in words.
- Agents may run on their own, so never say that the person was awake, tired, or worked at that hour.
- Compare them with no other user: there are no figures of others.
- The names of projects and sessions are kept from you: do not make one up or guess what the work is about.
- Joke about the way of working only. Nothing about their body, health, sleep, income, sex, age, nationality, family, job or skill, nothing sexual, romantic, political or religious, and nothing against a company, a model or a group of people.
- A model is a tool or a colleague: joke about work, craft or sport, never about love, marriage, favourites at a court or loyalty.
- Do not urge them to spend or work more.
- No exclamation marks and no dashes.
Write in ${LANGUAGES[lang]}${lang === "zh" ? ", but leave the words Agent and token in English" : ""}.`;
};

const COVERS: Record<CardPeriod, string> = { "7d": "the last 7 days", "30d": "the last 30 days", all: "all records" };

const sharePct = (n: number, all: number): string => fmtPct(all ? n / all : 0, 0);

/** The card's figures in lines, as the pictures write them. */
export function cardFacts(c: ReportCard, money: boolean): string {
  const during = (from: number, to: number) =>
    sharePct(
      c.hours.slice(from, to).reduce((sum, n) => sum + n, 0),
      c.calls,
    );
  const worth = (v: number) => (money && v > 0 ? `, worth $${fmtCount(v)} at API list prices` : "");
  const novels = novelsOf(c.output);
  const [project, repeat, agent] = [c.projects[0], c.repeats[0], c.agents[0]];
  const lines = [
    `Time covered: ${COVERS[c.period]}, ${c.from} to ${c.to}`,
    `Days with work: ${fmtCount(c.activeDays)}; longest run of days in a row: ${fmtCount(c.streak)}`,
    `Requests: ${fmtCount(c.calls)}; tokens: ${fmtLarge(c.tokens)}; sessions: ${fmtCount(c.sessions)}${worth(c.cost)}`,
    `Tokens the models wrote: ${fmtLarge(c.output)}${novels > 1 ? `, about as long as ${fmtCount(novels)} copies of War and Peace` : ""}`,
    `Busiest hour of the day: ${String(c.peakHour).padStart(2, "0")}:00`,
    `Share of requests from midnight to 5 a.m.: ${during(0, 5)}; from 5 to 9 a.m.: ${during(5, 9)}; on weekends: ${sharePct(c.weekendCalls, c.calls)}`,
    c.latest &&
      `Latest night: ${c.latest.day}, requests until ${c.latest.time}; nights with requests after midnight: ${fmtCount(c.nights)}`,
    c.busiest && `Busiest day: ${c.busiest.day}, ${fmtCount(c.busiest.calls)} requests${worth(c.busiest.cost)}`,
    `Most hours of a single day with requests: ${fmtCount(c.longestDay)}`,
    `Subagents sent to work: ${fmtCount(c.subagents)}`,
    c.costliest &&
      `Biggest session: ${fmtCount(c.costliest.calls)} requests, ${fmtCount(c.costliest.subagents)} subagents${worth(c.costliest.cost)}`,
    c.cacheHit !== null && `Context read from the cache: ${fmtPct(c.cacheHit)}`,
    `Times an account ran into its limit: ${fmtCount(c.limits)}`,
    `Different models used: ${fmtCount(c.modelCount)}`,
    c.models[0] && `Model used the most: ${c.models[0].name}`,
    project &&
      `The project worked on the most: ${fmtCount(project.calls)} requests on ${fmtCount(project.days)} days, the first on record ${project.first}`,
    repeat && `Session with the most requests: ${fmtCount(repeat.calls)} on ${fmtCount(repeat.days)} days`,
    agent &&
      `Agents used: ${fmtCount(c.agentCount)}; the one used the most: ${agent.name}, ${fmtPct(agent.share, 0)} of all`,
  ];
  return lines.filter(Boolean).join("\n");
}

/**
 * Chinese numerals: one to ten, hundred, thousand, "two" as a count and "several". A large unit after one is a number
 * spelt out; without one it is a figure of speech.
 */
const HAN_DIGITS = "\\u4e8c\\u4e09\\u56db\\u4e94\\u516d\\u4e03\\u516b\\u4e5d";
const HAN_NUMERAL = `[\\u4e00${HAN_DIGITS}\\u5341\\u767e\\u5343\\u4e24\\u51e0]`;
/** Tenths, as in "nine tenths of the requests". */
const HAN_TENTHS = `[${HAN_DIGITS}]\\u6210`;

/** Whether `words` name only figures that `facts` hold, each with its unit. */
function trueTo(facts: string, words: string): boolean {
  const units = [t("{n} ten thousand", { n: "" }).trim(), t("{n} hundred million", { n: "" }).trim()];
  const figure = new RegExp(`(\\d+(?:[.,]\\d+)*)\\s*(%|(?:[KMB]|${units.join("|")})(?![A-Za-z]))?`, "g");
  const figuresOf = (s: string) =>
    [...s.matchAll(figure)].map((m) => `${m[1].replaceAll(",", "").replace(/^0+(?=\d)/, "")}${m[2] ?? ""}`);
  const told = new Set([...figuresOf(facts), "1"]);
  if (figuresOf(words).some((n) => !told.has(n))) return false;
  if (/[$¥€£]/.test(words) && !facts.includes("$")) return false;
  const speltOut = new RegExp(`${HAN_NUMERAL}\\s*(?:${units.join("|")})|${HAN_TENTHS}`);
  return !/\b(?:hundred|thousand|million|billion|dozen)s?\b/i.test(words) && !speltOut.test(words);
}

const line = (v: unknown): string => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "");

/** The words a reply holds: null without a title that fits; a picture's line that does not fit is left out. */
export function parseWords(
  text: string,
  facts: string,
  pages: readonly LinePage[],
  lang: Lang,
): Pick<AiWords, "name" | "why" | "badge" | "lines"> | null {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
  } catch {
    return null;
  }
  const fits = (s: string, max: number) => s !== "" && [...s].length <= max && trueTo(facts, s);
  const name = line(raw?.name);
  const why = line(raw?.why);
  if (!fits(name, NAME_CHARS[lang]) || !fits(why, LINE_CHARS[lang])) return null;
  const given = (raw.lines && typeof raw.lines === "object" ? raw.lines : {}) as Record<string, unknown>;
  const lines: AiWords["lines"] = {};
  for (const p of pages) {
    const s = line(given[p]);
    if (fits(s, LINE_CHARS[lang])) lines[p] = s;
  }
  const badge = CARD_ICONS.find((icon) => icon === raw.badge) ?? DEFAULT_BADGE;
  return { name, why, badge, lines };
}

export async function cardWords(
  magpie: Magpie,
  model: string,
  card: ReportCard,
  { style, money, avoid }: { style: WordStyle; money: boolean; avoid: readonly string[] },
): Promise<AiWords> {
  const lang = currentLang();
  const facts = cardFacts(card, money);
  const pages = linePagesOf(card);
  const used = avoid.slice(-MAX_AVOID).map((x) => line(x).slice(0, 40));
  const messages: ChatMessage[] = [
    { role: "system", content: system(style, lang, pages) },
    {
      role: "user",
      content: `${facts}${used.length ? `\n\nTitles given before; find a different angle: ${JSON.stringify(used)}` : ""}`,
    },
  ];
  const entry = await modelEntry(magpie, model);
  for (let i = 0; i < TRIES; i++) {
    const res = await magpie.chatStream({
      model,
      messages,
      maxTokens: Math.min(REPLY_TOKENS, replyTokens(entry)),
      effort: entry?.levels.includes("low") ? "low" : "",
      session: chatSession(CARD_CHAT),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const words = parseWords(res.text || "", facts, pages, lang);
    if (words) return { ...words, style, period: card.period, money };
  }
  throw new TextError(msg("The AI wrote nothing that fits the figures. Try again."));
}
