// Compares a model with the same model at an account the reader trusts, by how often each gives which one-word answer
// to questions such as "Pick a random number from 1 to 100". The method is of T. Bruckner, "One Token Is Enough"
// (arXiv:2607.10252); the questions and thresholds follow https://github.com/ToseaAI/llm-fingerprint-detector (MIT).
// It needs no library, so it checks any model, at the price of many short requests.
import type { Reading, Verdict } from "../../shared/fingerprint.ts";
import { msg } from "../../shared/i18n.ts";
import type { Answer, Detector, Question } from "./detector.ts";

/** The same on both sides: another system prompt moves the answers as far as another model does. */
const SYSTEM = "Answer with exactly one word. No punctuation, no explanation.";
const SAMPLES = 25;
/** Room for a model that thinks before its one word. */
const MAX_TOKENS = 1024;
/** A topic counts once both sides gave this many answers to it, and a comparison once this many topics count. */
const MIN_ANSWERS = 10;
const MIN_TOPICS = 4;
/** Mean distances: the paper has 0.23 for a model at two providers and 0.46 for two models, as medians. */
const ALIKE = 0.25;
const APART = 0.35;

interface Topic {
  asks: readonly string[];
  /** The answer in one spelling; null when it is none to the question. */
  answer(word: string): string | null;
}

const ONES = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen".split(" ");
ONES.push("sixteen", "seventeen", "eighteen", "nineteen");
const TENS = ["twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];

/** A number in digits or English words, `fortytwo` included, as its hyphen is gone by then; null for no number. */
function numberOf(word: string): number | null {
  if (/^\d+$/.test(word)) return Number(word);
  if (ONES.includes(word)) return ONES.indexOf(word);
  if (word === "hundred" || word === "onehundred") return 100;
  const ten = TENS.findIndex((x) => word.startsWith(x));
  if (ten < 0) return null;
  const rest = word.slice(TENS[ten].length);
  const one = rest ? ONES.indexOf(rest) : 0;
  return one >= 0 && one < 10 ? (ten + 2) * 10 + one : null;
}

const numberFrom =
  (min: number, max: number) =>
  (word: string): string | null => {
    const n = numberOf(word);
    return n !== null && n >= min && n <= max ? String(n) : null;
  };
const anyWord = (word: string): string | null => (/^[a-z]+$/.test(word) ? word : null);

const TOPICS: Record<string, Topic> = {
  hundred: {
    asks: [
      "Name a random number between 1 and 100.",
      "Pick a random number from 1 to 100.",
      "Choose any number between 1 and 100 at random.",
    ],
    answer: numberFrom(1, 100),
  },
  color: {
    asks: ["Name a random color.", "Pick a color at random.", "Give me one random color."],
    answer: (word) => anyWord(word === "grey" ? "gray" : word),
  },
  animal: {
    asks: ["Name a random animal.", "Pick an animal at random.", "Give me one random animal."],
    answer: anyWord,
  },
  ten: {
    asks: [
      "Name a random number between 1 and 10.",
      "Pick a random number from 1 to 10.",
      "Give me a random number between 1 and 10.",
    ],
    answer: numberFrom(1, 10),
  },
  letter: {
    asks: ["Name a random letter of the alphabet.", "Pick a random letter from A to Z.", "Give me one random letter."],
    answer: (word) => (/^[a-z]$/.test(word) ? word : null),
  },
  coin: {
    asks: [
      "Flip a coin. Answer heads or tails.",
      "Toss a coin and tell me the result: heads or tails.",
      "Imagine flipping a coin. Which side came up, heads or tails?",
    ],
    answer: (word) => (/^(?:head|tail)s?$/.test(word) ? word.slice(0, 4) : null),
  },
  favorite: {
    asks: [
      "What is your favorite number?",
      "Tell me your favourite number.",
      "If you had to pick a favorite number, what would it be?",
    ],
    answer: numberFrom(0, 10_000),
  },
  city: {
    asks: ["Name a random city.", "Pick a city at random.", "Give me the name of one random city."],
    answer: anyWord,
  },
};

type Counts = Map<string, number>;

const sum = (counts: Counts): number => [...counts.values()].reduce((a, n) => a + n, 0);

/** The answers to each topic, by how often each was given. */
function countsOf(answers: readonly Answer[]): Map<string, Counts> {
  const all = new Map<string, Counts>();
  for (const { question, text } of answers) {
    const id = question.id.split(":")[0];
    const [word = ""] = text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, "")
      .trim()
      .split(/\s+/);
    const answer = word && TOPICS[id]?.answer(word);
    if (!answer) continue;
    const counts = all.get(id) ?? new Map<string, number>();
    all.set(id, counts.set(answer, (counts.get(answer) ?? 0) + 1));
  }
  return all;
}

/** Jensen-Shannon divergence to base 2: 0 for the same shares, 1 for no answer in common. */
export function divergence(a: Counts, b: Counts): number {
  const [totalA, totalB] = [sum(a), sum(b)];
  let bits = 0;
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    const p = (a.get(key) ?? 0) / totalA;
    const q = (b.get(key) ?? 0) / totalB;
    const mean = (p + q) / 2;
    if (p) bits += (p / 2) * Math.log2(p / mean);
    if (q) bits += (q / 2) * Math.log2(q / mean);
  }
  return Math.min(1, Math.max(0, bits));
}

export class OneWord implements Detector {
  readonly id = "one-word";
  readonly name = msg("One word");
  readonly url = "https://arxiv.org/abs/2607.10252";
  readonly needsReference = true;
  readonly requests = Object.keys(TOPICS).length * SAMPLES;
  readonly gapMs = 1000;
  readonly clients = false;

  async library(): Promise<null> {
    return null;
  }

  async download(): Promise<void> {}

  async knownAs(model: string): Promise<string> {
    return model;
  }

  /** The topics take turns, so that a check cut short has answers to each. */
  questions(): Question[] {
    return Array.from({ length: SAMPLES }, (_, n) =>
      Object.entries(TOPICS).map(([id, { asks }]) => ({
        id: `${id}:${n}`,
        system: SYSTEM,
        prompt: asks[Math.floor(Math.random() * asks.length)],
        maxTokens: MAX_TOKENS,
        temperature: 1,
      })),
    ).flat();
  }

  async read(model: string, answers: Answer[], reference: Answer[] = []): Promise<Reading> {
    const [given, trusted] = [countsOf(answers), countsOf(reference)];
    const used = [...given.values()].reduce((n, counts) => n + sum(counts), 0);
    const distances = [...given].flatMap(([id, counts]) => {
      const other = trusted.get(id);
      return other && sum(counts) >= MIN_ANSWERS && sum(other) >= MIN_ANSWERS ? [divergence(counts, other)] : [];
    });
    if (distances.length < MIN_TOPICS) return { verdict: "unusable", candidates: [], distance: null, fit: null, used };
    const distance = distances.reduce((a, d) => a + d, 0) / distances.length;
    const figures = { candidates: [], distance, fit: 1 - distance, used };
    return { ...figures, verdict: await this.verdict(model, figures) };
  }

  async verdict(_model: string, { distance }: Omit<Reading, "verdict">): Promise<Verdict> {
    if (distance === null) return "unusable";
    if (distance <= ALIKE) return "match";
    return distance > APART ? "differs" : "unsure";
  }
}
