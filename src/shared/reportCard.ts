// The report card (format=report-card): what stands out in all of the records, as figures a reader can share. It names
// no account, provider, project, gateway key or session, as the picture made of it goes to other people.

/** What the card calls its reader, by what stands out most in how they work. */
export type Persona = "night" | "early" | "foreman" | "limits" | "streak" | "cache" | "steady";

export interface CardShare {
  name: string;
  /** 0–1 of the cost, or of the requests where nothing has a price. */
  share: number;
}

export interface ReportCard {
  /** magpie's dates of the first and the last request; "" without requests. */
  from: string;
  to: string;
  /** Days with requests, and the most of them in a row. */
  activeDays: number;
  streak: number;
  calls: number;
  tokens: number;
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
  /** The day that cost the most, or had the most requests where nothing has a price. */
  busiest: { day: string; cost: number; calls: number } | null;
  /** The session that cost the most. */
  costliest: { cost: number; calls: number; subagents: number; agent: string } | null;
  /** The largest first. */
  models: CardShare[];
  agents: CardShare[];
  /** Times an account hit its limit. */
  limits: number;
  persona: Persona;
}
