// Dubias (https://github.com/Ikaleio/dubias, MIT).

import fs from "node:fs";
import path from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { generateChallenges, loadDetector, parseNumbers } from "lmfpd-sdk";
import {
  type Candidate,
  HABIT_BINS,
  HABIT_STEP,
  type Reading,
  spelled,
  type Verdict,
} from "../../shared/fingerprint.ts";
import { msg } from "../../shared/i18n.ts";
import { TextError } from "../magpie.ts";
import { debugLog } from "../util.ts";
import type { Answer, Detector, Library, Question } from "./detector.ts";

type Scorer = Awaited<ReturnType<typeof loadDetector>>;

interface Loaded {
  scorer: Scorer;
  library: Library;
  habits: Record<string, number[]>;
}

const ROUND = 3;
const MAX_TOKENS = 16000;
const SURE = 0.75;
const NEVER_REFRESH = 10 * 365 * 86400;
const CANDIDATES = 5;
const DATA = "https://lm.ikale.io/data/";
const DATA_MS = 30_000;
const MOST_BYTES = 64 << 20;
/** Two models this near, in times the spread of one's own answers, are told apart too poorly to say which it was. */
const CLOSE = 1.05;

/** Models the library holds under another's name, as their answers cannot be told apart. */
const SAME_AS: Record<string, string> = { "gpt-6.1-sol": "gpt-6-astra" };

const undated = (model: string): string => model.replace(/-\d{4}$/, "");

export function verdictOf(asked: string, told: string): Verdict {
  if (told === asked) return "match";
  if (undated(told) !== undated(asked)) return "differs";
  return asked === undated(asked) ? "match" : "unsure";
}

export interface LibraryIndex {
  models: { id: string; nearest_models?: { model: string; distance: number }[] }[];
}

/** The models close to each, whichever of the two the index lists the other under. */
export function closeOf({ models }: LibraryIndex): Record<string, string[]> {
  const close = new Map<string, Set<string>>();
  const add = (a: string, b: string) => close.set(a, (close.get(a) ?? new Set()).add(b));
  for (const { id, nearest_models = [] } of models)
    for (const { model, distance } of nearest_models)
      if (distance <= CLOSE) {
        add(id, model);
        add(model, id);
      }
  return Object.fromEntries([...close].map(([id, others]) => [id, [...others]]));
}

async function downloadIndex(): Promise<LibraryIndex> {
  const get = async (name: string): Promise<Response> => {
    const res = await fetch(new URL(name, DATA), { signal: AbortSignal.timeout(DATA_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${name}`);
    return res;
  };
  const { "bank_index.json": index } = (await (await get("manifest.json")).json()) as Record<
    string,
    { parts: string[] }
  >;
  const parts = await Promise.all(
    index.parts.map(async (name) => Buffer.from(await (await get(`chunks/${name}`)).arrayBuffer())),
  );
  const text = zstdDecompressSync(Buffer.concat(parts), { maxOutputLength: MOST_BYTES });
  return JSON.parse(text.toString("utf8")) as LibraryIndex;
}

const relative = (counts: readonly number[]): number[] => {
  const all = counts.reduce((sum, n) => sum + n, 0) || 1;
  return counts.map((n) => Math.round(((n * HABIT_BINS) / all) * 100) / 100);
};

const noHabits = (): number[] => Array<number>(HABIT_BINS).fill(0);

function countInto(habits: number[], value: number): void {
  habits[Math.floor((value - 1) / HABIT_STEP)] += 1;
}

/**
 * How often each model of the library names each number. The detector holds the replies it was made from: per model
 * the number of its groups of three, then each reply with its length before it. Its numbers lie after its JSON as
 * floats, all first bytes together, then all second ones, and so on.
 */
function habitsIn(detector: Buffer): Record<string, number[]> {
  const size = detector.readUInt32LE(0);
  const first = Math.ceil((4 + size) / 4) * 4;
  const count = (detector.length - first) / 4;
  const { model_ids, rerank } = JSON.parse(detector.toString("utf8", 4, 4 + size)) as {
    model_ids: string[];
    rerank: { $f32: number; n: number }[];
  };
  const float = new DataView(new ArrayBuffer(4));
  const numberAt = (i: number): number => {
    for (let b = 0; b < 4; b++) float.setUint8(b, detector[first + b * count + i]);
    return float.getFloat32(0, true);
  };
  return Object.fromEntries(
    model_ids.map((id, k) => {
      const { $f32: from, n } = rerank[k];
      const habits = noHabits();
      for (let at = 1; at < n; ) {
        const length = numberAt(from + at);
        for (let i = 1; i <= length; i++) countInto(habits, numberAt(from + at + i));
        at += 1 + length;
      }
      return [id, relative(habits)];
    }),
  );
}

function readCache(file: string): { models: Library["models"]; habits: Record<string, number[]> } {
  const data = fs.readFileSync(file);
  const end = 4 + data.readUInt32LE(0);
  const head = JSON.parse(data.toString("utf8", 4, end)) as { models: { id: string; display_name: string }[] };
  let habits = {};
  try {
    habits = habitsIn(data.subarray(end));
  } catch {}
  return { models: head.models.map((m) => ({ id: m.id, name: m.display_name })), habits };
}

/** Times the numbers asked for at which a model that does not stop is cut off. */
const RUNS_ON = 1.3;
const MOST_NUMBERS = 330;

const countOf = (question: Question): number => Number.parseInt(question.id, 10);

export class Dubias implements Detector {
  readonly id = "dubias";
  readonly name = "Dubias";
  readonly url = "https://github.com/Ikaleio/dubias";
  readonly needsReference = false;
  readonly requests = ROUND;
  readonly clients = true;
  private readonly file: string;
  private loaded: Promise<Loaded> | null = null;
  private close: Record<string, string[]> | null = null;

  constructor(file: string) {
    this.file = file;
  }

  private load(): Promise<Loaded> {
    this.loaded ??= loadDetector({ cache: this.file, ttl: NEVER_REFRESH })
      .then((scorer) => {
        const { models, habits } = readCache(this.file);
        return { scorer, library: { builtAt: scorer.builtAt, models }, habits };
      })
      .catch((e) => {
        this.loaded = null;
        throw e;
      });
    return this.loaded;
  }

  private isClose(a: string, b: string): boolean {
    if (!this.close) {
      try {
        this.close = JSON.parse(fs.readFileSync(`${this.file}.close.json`, "utf8")) as Record<string, string[]>;
      } catch {
        this.close = {};
      }
    }
    return this.close[a]?.includes(b) ?? false;
  }

  async library(): Promise<Library | null> {
    return fs.existsSync(this.file) ? (await this.load()).library : null;
  }

  async download(): Promise<void> {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const next = `${this.file}.${process.pid}.new`;
    try {
      await loadDetector({ cache: next, ttl: NEVER_REFRESH }).catch((e) => {
        debugLog("download the reference library", e);
        throw new TextError(msg("Cannot download the reference library. Check the network and try again."), {}, 502);
      });
      const index = await downloadIndex().catch((e) => debugLog("download the reference library's index", e));
      if (index) fs.writeFileSync(`${this.file}.close.json`, JSON.stringify(closeOf(index)));
      fs.renameSync(next, this.file);
    } finally {
      fs.rmSync(next, { force: true });
    }
    this.loaded = null;
    this.close = null;
  }

  async knownAs(model: string): Promise<string | null> {
    const name = spelled(model);
    const wanted = SAME_AS[name] ?? name;
    return (await this.library())?.models.find((m) => spelled(m.id) === wanted)?.id ?? null;
  }

  questions(): Question[] {
    return generateChallenges(ROUND).map((c) => ({
      id: `${c.expected_count}:${c.id}`,
      prompt: c.prompt,
      maxTokens: MAX_TOKENS,
    }));
  }

  usable({ question, text }: Answer): boolean {
    return parseNumbers(text).length >= Math.max(80, Math.ceil(countOf(question) * 0.55));
  }

  enough({ question, text }: Answer): boolean {
    return parseNumbers(text).length > countOf(question) * RUNS_ON;
  }

  habits(replies: string[]): number[] {
    const habits = noHabits();
    for (const text of replies) for (const value of parseNumbers(text).slice(0, MOST_NUMBERS)) countInto(habits, value);
    return habits;
  }

  async habitsOf(): Promise<Record<string, number[]>> {
    return fs.existsSync(this.file) ? (await this.load()).habits : {};
  }

  async read(model: string, answers: Answer[]): Promise<Reading> {
    const { scorer } = await this.load();
    const outputs = answers
      .filter((a) => a.text.trim())
      .map((a) => ({ text: a.text, expected_count: countOf(a.question) }));
    const none = { candidates: [], distance: null, fit: null, used: 0 };
    if (!outputs.length) return { ...none, verdict: "unusable" };
    const said = scorer.analyze(outputs);
    const asked = await this.asked(model);
    const all: Candidate[] = said.results.map((r) => ({
      model: r.model,
      name: r.display_name,
      confidence: r.probability,
      ...(this.isClose(asked, r.model) ? { close: true as const } : {}),
    }));
    if (!all.length) return { ...none, verdict: "unusable" };
    const fit = all
      .filter((c) => verdictOf(asked, c.model) === "match")
      .reduce((sum, c) => sum + (c.confidence ?? 0), 0);
    const figures = {
      candidates: all.slice(0, CANDIDATES),
      distance: null,
      fit: all[0].confidence === null ? null : fit,
      used: said.used_outputs,
    };
    return { ...figures, verdict: await this.verdict(model, figures) };
  }

  async verdict(model: string, { candidates: [first], fit }: Omit<Reading, "verdict">): Promise<Verdict> {
    if (fit === null || !first) return "unsure";
    if (fit >= SURE) return "match";
    if ((first.confidence ?? 0) < SURE) return "unsure";
    const asked = await this.asked(model);
    const verdict = verdictOf(asked, first.model);
    return verdict === "differs" && this.isClose(asked, first.model) ? "suspect" : verdict;
  }

  private async asked(model: string): Promise<string> {
    return (await this.knownAs(model)) ?? spelled(model);
  }
}
