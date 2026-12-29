// Checks of which model an account really answers with, as the page reads them.
import { msg } from "./i18n.ts";

/**
 * - `match`: the answers fit the model asked for.
 * - `differs`: they fit another model, or stand apart from the reference.
 * - `unsure`: they do not tell clearly enough.
 * - `unusable`: too few answers could be read, or they are not what a model writes by itself.
 */
export type Verdict = "match" | "differs" | "unsure" | "unusable";

/** Names of the verdicts; marked with msg(). */
export const VERDICT_NAMES: Record<Verdict, string> = {
  match: msg("Fits"),
  differs: msg("Does not fit"),
  unsure: msg("Cannot tell"),
  unusable: msg("No usable answers"),
};

/** A model the answers may come from. */
export interface Candidate {
  model: string;
  name: string;
  /** Its share of the confidence among the models the detector knows, 0 to 1; null when it gives none. */
  confidence: number | null;
}

export interface Reading {
  verdict: Verdict;
  /** Most likely first; empty for a detector that only compares with a reference. */
  candidates: Candidate[];
  /** Mean distance from the reference, 0 to 1; null for a detector that has none. */
  distance: number | null;
  /** How many of the answers it could use. */
  used: number;
}

export interface DetectorInfo {
  id: string;
  name: string;
  url: string;
  needsReference: boolean;
  /** How many requests a check of one account sends. */
  requests: number;
  /** When its library was built (ISO); null while it is not on this computer, absent for a detector without one. */
  libraryAt?: string | null;
}

export interface AccountToCheck {
  /** `<provider>/<id>`, as X-Magpie-Account takes it. */
  pin: string;
  /** Its provider's name as magpie shows it, and the id its models are asked for by. */
  provider: string;
  asks: string;
  /** Its id in the ledger's rows, by which the page finds its alias. */
  account: string;
  /** Its own name: a user, or an upstream key's label. */
  name: string;
  /** Whether magpie routes to it; a check reaches one that is off all the same, where its provider is served. */
  on: boolean;
  /** Whether magpie serves its provider: one that is off, or kept to its own agent's sign-in, it refuses. */
  served: boolean;
}

export interface ModelToCheck {
  /** Its name in one spelling (`spelled`), under which every account's id of it falls. */
  model: string;
  /** What to ask magpie for, by the account's pin. */
  asked: Record<string, string>;
  /** The detectors that can check it. */
  detectors: string[];
  /** Its requests of the last 30 days. */
  uses: number;
}

export type CheckState = "running" | "done" | "failed" | "stopped";

/** One account's check. */
export interface Check {
  id: string;
  /** The same for the accounts checked together. */
  run: string;
  at: string;
  detector: string;
  model: string;
  asked: string;
  account: string;
  /** The pin of the account it is compared with. */
  reference?: string;
  /** The build of the library it was read with. */
  libraryAt?: string;
  state: CheckState;
  /** Requests ended, of `requests`. */
  ended: number;
  requests: number;
  tokens: number;
  /** The end of what the model has said so far, while it runs. */
  heard?: string;
  reading?: Reading;
  error?: string;
}

export interface ChecksAnswer {
  detectors: DetectorInfo[];
  accounts: AccountToCheck[];
  /** Those of an account magpie serves first, and of these the most used. */
  models: ModelToCheck[];
  /** Newest first. */
  checks: Check[];
  running: boolean;
}

/**
 * One spelling for a model's name: `claude-opus-5-5` and `claude-opus-5.5`, with or without its release date and the
 * provider a relay names it by (`workbuddy/glm-5.3`).
 */
export const spelled = (model: string): string =>
  model
    .toLowerCase()
    .replace(/^.*\//, "")
    .replace(/-20\d{6}$/, "")
    .replace(/(\d)-(?=\d{1,2}(?!\d))/g, "$1.");
