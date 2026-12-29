// Checks of which model an account really answers with, as the page reads them.
import { msg } from "./i18n.ts";

export type Verdict = "match" | "differs" | "suspect" | "unsure" | "unusable";

export const VERDICT_NAMES: Record<Verdict, string> = {
  match: msg("Fits"),
  differs: msg("Does not fit"),
  suspect: msg("Doubtful"),
  unsure: msg("Cannot tell"),
  unusable: msg("No usable answers"),
};

export interface Candidate {
  model: string;
  name: string;
  /** Its share of the confidence among the models the detector knows, 0 to 1; null when it gives none. */
  confidence: number | null;
}

export interface Reading {
  verdict: Verdict;
  candidates: Candidate[];
  /** Mean distance from the reference, 0 to 1; null for a detector that has none. */
  distance: number | null;
  /**
   * How far the answers fit the model asked for, 0 to 1: its share of the confidence, or how close they are to the
   * reference. Null when they do not suffice to tell.
   */
  fit: number | null;
  used: number;
}

export interface DetectorInfo {
  id: string;
  name: string;
  url: string;
  needsReference: boolean;
  requests: number;
  clients: boolean;
  libraryAt?: string | null;
}

export interface AccountToCheck {
  pin: string;
  provider: string;
  asks: string;
  account: string;
  name: string;
  on: boolean;
  served: boolean;
  signedIn?: true;
}

export interface ModelToCheck {
  model: string;
  asked: Record<string, string>;
  efforts: string[];
  /** The accounts that offer it in fast mode. */
  fast: string[];
  known: Record<string, string>;
  uses: number;
}

export type CheckState = "waiting" | "running" | "done" | "failed" | "stopped";

export type ClientId = "codex" | "claude";
export const CLIENT_NAMES: Record<ClientId, string> = { codex: "Codex", claude: "Claude Code" };

export type Route = ClientId | "api";

export interface ClientInfo {
  id: ClientId;
  bin: string;
  version: string;
  named: boolean;
}

export function clientOf(model: string): ClientId | "" {
  if (model.startsWith("claude-")) return "claude";
  return model.startsWith("gpt-") ? "codex" : "";
}

export interface Round {
  state: CheckState;
  ended: number;
  requests: number;
  tokens: number;
  reading?: Reading;
  error?: string;
}

export const AUTO_ROUNDS = 0;
export const MAX_ROUNDS = 10;
/** How many checks may run at once, and how many do unless the reader picks. */
export const PARALLEL = [1, 2, 3, 5];
export const USUAL_PARALLEL = 3;

export const HABIT_BINS = 71;
export const HABIT_STEP = 5;

export interface Check {
  id: string;
  run: string;
  at: string;
  /** It ran by itself, as the reader scheduled it. */
  scheduled?: true;
  detector: string;
  model: string;
  asked: string;
  account: string;
  /** The account's id in the records, its name and its provider's. */
  owner?: { id: string; name: string; provider: string };
  effort: string;
  fast?: true;
  via: Route;
  plan: number;
  parallel?: number;
  reference?: string;
  libraryAt?: string;
  state: CheckState;
  rounds: Round[];
  reading?: Reading;
  habits?: number[];
  leads?: string;
  error?: string;
}

/** What to check and how, as the reader chose it. */
export interface ToCheck {
  detector: string;
  targets: { model: string; accounts: string[]; reference?: string }[];
  efforts?: string[];
  /** Whether in fast mode, or both ways. */
  speeds?: boolean[];
  rounds?: number;
  parallel?: number;
  api?: boolean;
  scheduled?: true;
}

/** How often a check may run by itself. */
export const EVERY_HOURS = [6, 12, 24, 168];

/** The check that runs by itself, once the reader set one. */
export interface ScheduledCheck {
  everyHours: number;
  models: string[];
  accounts: number;
  notify: boolean;
  /** Where alerts go besides, without the part that lets others send there; "" for nowhere. */
  webhook: string;
  nextAt: string;
  lastAt: string | null;
  error: string;
}

/** An account whose newest checks say that it answers with other models than those asked for. */
export interface UnfitAccount {
  id: string;
  name: string;
  provider: string;
  models: string[];
  like: string[];
  at: string;
}

export interface LiveChecks {
  checks: Check[];
  running: boolean;
}

/** `checks` is every one kept, newest first. */
export interface ChecksAnswer extends LiveChecks {
  detectors: DetectorInfo[];
  clients: ClientInfo[];
  accounts: AccountToCheck[];
  models: ModelToCheck[];
  habits: Record<string, number[]>;
  schedule: ScheduledCheck | null;
  /** Whether this computer can show a notification. */
  canNotify: boolean;
}

export const spelled = (model: string): string =>
  model
    .toLowerCase()
    .replace(/^.*\//, "")
    .replace(/-20\d{6}$/, "")
    .replace(/(\d)-(?=\d{1,2}(?!\d))/g, "$1.");

/** The efforts to check a model at, of those picked: its own where it takes none of them. */
export function effortsFor({ efforts }: Pick<ModelToCheck, "efforts">, picked: readonly string[]): string[] {
  const taken = [...new Set(picked)].filter((x) => !x || efforts.includes(x));
  return taken.length ? taken : [""];
}

export interface Way {
  effort: string;
  fast: boolean;
}

/** How to ask a model, of the efforts and speeds picked. */
export function waysFor(
  model: Pick<ModelToCheck, "efforts" | "fast">,
  efforts: readonly string[],
  speeds: readonly boolean[],
): Way[] {
  const taken = [...new Set(speeds)].filter((fast) => !fast || model.fast.length > 0);
  return (taken.length ? taken : [false]).flatMap((fast) =>
    effortsFor(model, efforts).map((effort) => ({ effort, fast })),
  );
}

export const sameWay = (a: { effort: string; fast?: boolean }, b: { effort: string; fast?: boolean }): boolean =>
  a.effort === b.effort && Boolean(a.fast) === Boolean(b.fast);
