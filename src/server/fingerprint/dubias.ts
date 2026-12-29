// Dubias (https://github.com/Ikaleio/dubias, MIT): asks for about 300 numbers "at random" three times and ranks the
// models of its library by how alike their habits are. A model it does not know still ranks as one it does, so only
// models of the library are checked.
import fs from "node:fs";
import path from "node:path";
import { generateChallenges, loadDetector } from "lmfpd-sdk";
import { type Candidate, type Reading, spelled, type Verdict } from "../../shared/fingerprint.ts";
import type { Answer, Detector, Library, Question } from "./detector.ts";

type Scorer = Awaited<ReturnType<typeof loadDetector>>;

const ROUND = 3;
/** Thinking counts towards the limit; the numbers alone take some 1,000 tokens. */
const MAX_TOKENS = 16000;
/** The confidence from which Dubias's own guide takes the first model as told. */
const SURE = 0.75;
/** Seconds; the SDK refreshes an older cache by itself, and the library is only downloaded when the reader asks. */
const NEVER_REFRESH = 10 * 365 * 86400;
const CANDIDATES = 5;

/** Models the library holds under another's name, as their answers cannot be told apart. */
const SAME_AS: Record<string, string> = { "gpt-6.1-sol": "gpt-6-astra" };

/** A model's name without the release it may end with (`deepseek-v4.1-flash-1214`). */
const undated = (model: string): string => model.replace(/-\d{4}$/, "");

export function verdictOf(asked: string, told: string): Verdict {
  if (told === asked) return "match";
  if (undated(told) !== undated(asked)) return "differs";
  // A name without a release stands for whichever is served; two releases of a model are easily taken for each other.
  return asked === undated(asked) ? "match" : "unsure";
}

/** The models named in the SDK's cache file: a length, a JSON head of that length, then the detector. */
function modelsIn(file: string): Library["models"] {
  const data = fs.readFileSync(file);
  const head = JSON.parse(data.subarray(4, 4 + data.readUInt32LE(0)).toString("utf8")) as {
    models: { id: string; display_name: string }[];
  };
  return head.models.map((m) => ({ id: m.id, name: m.display_name }));
}

export class Dubias implements Detector {
  readonly id = "dubias";
  readonly name = "Dubias";
  readonly url = "https://github.com/Ikaleio/dubias";
  readonly needsReference = false;
  readonly requests = ROUND;
  private readonly file: string;
  private loaded: Promise<{ scorer: Scorer; library: Library }> | null = null;

  /** `file` is where the library is kept. */
  constructor(file: string) {
    this.file = file;
  }

  private load(): Promise<{ scorer: Scorer; library: Library }> {
    this.loaded ??= loadDetector({ cache: this.file, ttl: NEVER_REFRESH })
      .then((scorer) => ({ scorer, library: { builtAt: scorer.builtAt, models: modelsIn(this.file) } }))
      .catch((e) => {
        this.loaded = null;
        throw e;
      });
    return this.loaded;
  }

  async library(): Promise<Library | null> {
    // Loading without the file would download it.
    return fs.existsSync(this.file) ? (await this.load()).library : null;
  }

  async download(): Promise<void> {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    // The library here stays in use when the download fails.
    const next = `${this.file}.${process.pid}.new`;
    try {
      await loadDetector({ cache: next, ttl: NEVER_REFRESH });
      fs.renameSync(next, this.file);
    } finally {
      fs.rmSync(next, { force: true });
    }
    this.loaded = null;
  }

  async knownAs(model: string): Promise<string | null> {
    const name = spelled(model);
    const wanted = SAME_AS[name] ?? name;
    return (await this.library())?.models.find((m) => spelled(m.id) === wanted)?.id ?? null;
  }

  questions(): Question[] {
    return generateChallenges(ROUND).map((c) => ({
      // The count asked for is part of the id: scoring needs it.
      id: `${c.expected_count}:${c.id}`,
      prompt: c.prompt,
      maxTokens: MAX_TOKENS,
    }));
  }

  async read(model: string, answers: Answer[]): Promise<Reading> {
    const { scorer } = await this.load();
    const outputs = answers
      .filter((a) => a.text.trim())
      .map((a) => ({ text: a.text, expected_count: Number.parseInt(a.question.id, 10) }));
    if (!outputs.length) return { verdict: "unusable", candidates: [], distance: null, used: 0 };
    const said = scorer.analyze(outputs);
    const candidates: Candidate[] = said.results
      .slice(0, CANDIDATES)
      .map((r) => ({ model: r.model, name: r.display_name, confidence: r.probability }));
    const read = { candidates, distance: null, used: said.used_outputs };
    const [first] = candidates;
    if (!first) return { ...read, verdict: "unusable" };
    if (first.confidence === null || first.confidence < SURE) return { ...read, verdict: "unsure" };
    return { ...read, verdict: verdictOf((await this.knownAs(model)) ?? spelled(model), first.model) };
  }
}
