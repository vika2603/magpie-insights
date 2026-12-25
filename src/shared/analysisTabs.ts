// The reader's own tabs over Analysis: a table they set up, which the service keeps under a name
// (src/server/analysisTabs.ts). A tab keeps what makes the table and its filters, not the time range.
import { FILTERS } from "./constants.ts";
import { msg } from "./i18n.ts";

/** The address parameters that make a table. */
export const TABLE_PARAMS = ["rows", "levels", "cols", "metric"] as const;
/** Those of how it is read: kept as well, but a change of them is still the same table. */
export const READING_PARAMS = ["also", "vs", "sort", "share"] as const;
const KEPT: readonly string[] = [...TABLE_PARAMS, ...READING_PARAMS, ...FILTERS];

export const MAX_TABS = 30;
export const MAX_TAB_NAME = 40;
const MAX_VALUE = 2000;

export type TabParams = Readonly<Record<string, string>>;

export interface AnalysisTab {
  id: string;
  name: string;
  params: TabParams;
}

export interface AnalysisTabs {
  /** Grows with each change, so that of two answers the newer is known. */
  version: number;
  list: AnalysisTab[];
}

/** What makes the table of an address that leaves some of it out, as the service reads one (server/views/analysis.ts). */
const TABLE_DEFAULTS: TabParams = { rows: "callerKey", cols: "model", metric: "cost" };

/** The parameters of `given` a tab keeps, with those every table has. */
export function tabParams(given: Iterable<readonly [string, unknown]>): TabParams {
  const out: Record<string, string> = { ...TABLE_DEFAULTS };
  for (const [k, v] of given) if (KEPT.includes(k) && typeof v === "string" && v && v.length <= MAX_VALUE) out[k] = v;
  return out;
}

/** A tab's name as it is kept: on one line, without spaces around it. */
export const cleanName = (v: unknown): string => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "");

export interface TabProblem {
  text: string;
  vars: Record<string, string | number>;
  status: number;
}

/** Why the tab `id`, or a new one when `list` has none of that id, cannot be named `name`; null when it can. */
export function tabProblem(list: readonly AnalysisTab[], id: string, name: string): TabProblem | null {
  if (!name) return { text: msg("Give the tab a name"), vars: {}, status: 400 };
  if (name.length > MAX_TAB_NAME)
    return { text: msg("A tab's name has at most {n} characters"), vars: { n: MAX_TAB_NAME }, status: 400 };
  if (list.some((x) => x.id !== id && x.name === name))
    return { text: msg('There is already a tab named "{name}"'), vars: { name }, status: 409 };
  if (list.length >= MAX_TABS && !list.some((x) => x.id === id))
    return { text: msg("There are {n} tabs, the most there can be"), vars: { n: MAX_TABS }, status: 409 };
  return null;
}
