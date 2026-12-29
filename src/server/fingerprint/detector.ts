// What a way of telling models apart gives a check: the questions to put to a model, and what its answers say. The
// check sends the questions and keeps the results, so a detector knows nothing of magpie or its accounts.
import type { Reading } from "../../shared/fingerprint.ts";

/** One request of a check, each a conversation of its own. */
export interface Question {
  id: string;
  system?: string;
  prompt: string;
  maxTokens: number;
  temperature?: number;
}

export interface Answer {
  question: Question;
  text: string;
}

/** The models a detector knows, as data it downloads. */
export interface Library {
  /** When it was built (ISO); results of different builds do not compare. */
  builtAt: string;
  models: { id: string; name: string }[];
}

export interface Detector {
  readonly id: string;
  readonly name: string;
  /** Its project's page. */
  readonly url: string;
  /** Whether it compares with the answers of an account the reader trusts, instead of a library of its own. */
  readonly needsReference: boolean;
  /** How many requests one check of an account sends. */
  readonly requests: number;
  /** The library on this computer, read without the network; null when it is not here or the detector has none. */
  library(): Promise<Library | null>;
  /** Downloads the library, in place of the one here; does nothing for a detector that has none. */
  download(): Promise<void>;
  /** What the detector calls `model`, in the spelling of `spelled`; null when it cannot check it. */
  knownAs(model: string): Promise<string | null>;
  questions(): Question[];
  /** `reference` holds the trusted account's answers, for a detector that needs them. */
  read(model: string, answers: Answer[], reference?: Answer[]): Promise<Reading>;
}
