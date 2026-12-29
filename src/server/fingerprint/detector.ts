// What a way of telling models apart gives a check.
import type { Reading, Verdict } from "../../shared/fingerprint.ts";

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

export interface Library {
  builtAt: string;
  models: { id: string; name: string }[];
}

export interface Detector {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly needsReference: boolean;
  readonly requests: number;
  /** From one of its requests to an account to the next, where it takes more than usual. */
  readonly gapMs?: number;
  readonly clients: boolean;
  /** What it compares with, null until downloaded; left out by a detector that needs none. */
  library?(): Promise<Library | null>;
  download?(): Promise<void>;
  knownAs(model: string): Promise<string | null>;
  questions(): Question[];
  usable?(answer: Answer): boolean;
  /** Whether what was said so far is more than was asked for. */
  enough?(answer: Answer): boolean;
  habits?(replies: string[]): number[];
  habitsOf?(): Promise<Record<string, number[]>>;
  read(model: string, answers: Answer[], reference?: Answer[]): Promise<Reading>;
  verdict(model: string, figures: Omit<Reading, "verdict">): Promise<Verdict>;
}
