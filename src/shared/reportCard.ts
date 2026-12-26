// The report card (format=report-card): what stands out in the records of a time, as figures a reader can share. It
// names no account, provider, project, gateway key or session, as the pictures made of it go to other people.

/** The times a card covers, as the views' `period` names them. */
export const CARD_PERIODS = ["7d", "30d", "all"] as const;
export type CardPeriod = (typeof CARD_PERIODS)[number];

export interface CardShare {
  name: string;
  /** 0–1 of the cost, or of the requests where nothing has a price. */
  share: number;
}

export interface ReportCard {
  period: CardPeriod;
  /** magpie's dates of the first and the last request; "" without requests. */
  from: string;
  to: string;
  /** Days with requests, and the most of them in a row. */
  activeDays: number;
  streak: number;
  calls: number;
  tokens: number;
  /** Tokens the models wrote. */
  output: number;
  /** Dollars at list prices. */
  cost: number;
  sessions: number;
  subagents: number;
  /** 0–1 of the prompt tokens read from a cache; null when no prompt was recorded. */
  cacheHit: number | null;
  /** Dollars paid to send context again that a cache had held (cacheLoss.ts). */
  cacheLost: number;
  /** Requests by wall-clock hour. */
  hours: number[];
  /** The hour with the most requests. */
  peakHour: number;
  /** Dates with requests between midnight and 5 a.m., and the one that went on the longest; null without any. */
  nights: number;
  latest: { day: string; time: string } | null;
  /** Requests on Saturdays and Sundays. */
  weekendCalls: number;
  /** The most hours of one day that had requests. */
  longestDay: number;
  /** The day that cost the most, or had the most requests where nothing has a price. */
  busiest: { day: string; cost: number; calls: number } | null;
  /** The session that cost the most. */
  costliest: { cost: number; calls: number; subagents: number; agent: string } | null;
  /** The most requests of one session. */
  longestSession: number;
  /** The largest first. */
  models: CardShare[];
  /** Requests of each day that had any, the oldest first. */
  days: { day: string; calls: number }[];
  modelCount: number;
  /** Times an account hit its limit. */
  limits: number;
}

/** The pictures of a card that carry a line of their own under their figure. */
export const LINE_PAGES = ["night", "models", "day", "calendar", "words"] as const;
export type LinePage = (typeof LINE_PAGES)[number];

/** Those the card has the records for. */
export function linePagesOf(c: ReportCard): LinePage[] {
  const has: Record<LinePage, boolean> = {
    night: c.latest !== null,
    models: c.models.length > 0,
    day: c.busiest !== null,
    calendar: c.activeDays > 0,
    words: c.output > 0,
  };
  return LINE_PAGES.filter((p) => has[p]);
}

/** Tokens of War and Peace: about 587,000 words in English, at three words to four tokens. */
const NOVEL_TOKENS = 780_000;
export const novelsOf = (tokens: number): number => Math.round(tokens / NOVEL_TOKENS);

/** How the AI writes the words of a card (format=card-words). */
export const WORD_STYLES = ["praise", "roast", "wuxia", "review"] as const;
export type WordStyle = (typeof WORD_STYLES)[number];

/** The words the AI gave a card: a title with a line under it, and a line for each picture whose line passed. */
export interface AiWords {
  name: string;
  badge: string;
  why: string;
  lines: Partial<Record<LinePage, string>>;
  style: WordStyle;
  period: CardPeriod;
  /** Whether the AI was told the costs, which its words may then name. */
  money: boolean;
}

/** What format=report-card answers. */
export interface CardAnswer {
  card: ReportCard;
  /** The model that would write the words; "" without one. */
  model: string;
  /** Whether magpie offers a model that draws (format=card-art). */
  draws: boolean;
  /** The gateway keys a card can be of, for the reader to pick from; no card names one. */
  keys: { id: string; name: string }[];
}

/** What the AI can be asked to paint behind the pictures without a wish of the reader's own (format=card-art). */
export const ART_THEMES = ["neon", "ink", "space", "sea", "forest", "pixel"] as const;
export type ArtTheme = (typeof ART_THEMES)[number];
/** The longest wish taken, in characters. */
export const WISH_CHARS = 200;

export interface CardArt {
  /** A data URL. */
  image: string;
  model: string;
}
