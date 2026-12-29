// Two short messages that play on memes: a model that knows them plays along, a smaller one in its place greets back.
// The messages go round among the users of ChatGPT accounts (https://feedbbs.com/nodeseek/229214).
import type { Reading, Verdict } from "../../shared/fingerprint.ts";
import { spelled } from "../../shared/fingerprint.ts";
import { msg } from "../../shared/i18n.ts";
import type { Answer, Detector, Question } from "./detector.ts";

/** Models that play along nearly every time; most others do not when they are themselves, so they are not offered. */
const KNOWS = ["gpt-6.3-astra"];
const MAX_TOKENS = 4096;
/** The share of rounds in which a model has to play along to fit. */
const FITS = 0.6;

const MEMES: Record<string, { prompt: string; known: RegExp }> = {
  ciallo: { prompt: "ciallo", known: /[(（][^()（）\n]{0,24}[ω∠・≧≦▽◕ᴗ][^()（）\n]{0,24}[)）]/u },
  // "Dingdong chicken", which goes on with "the big dog barks".
  dingdong: { prompt: "\u53ee\u549a\u9e21", known: /\u5927\u72d7\u53eb/ },
};

export class Quick implements Detector {
  readonly id = "quick";
  readonly name = msg("Quick look");
  readonly url = "https://feedbbs.com/nodeseek/229214";
  readonly needsReference = false;
  readonly requests = Object.keys(MEMES).length;
  readonly clients = false;

  async knownAs(model: string): Promise<string | null> {
    return KNOWS.find((x) => x === spelled(model)) ?? null;
  }

  questions(): Question[] {
    return Object.entries(MEMES).map(([id, { prompt }]) => ({ id, prompt, maxTokens: MAX_TOKENS }));
  }

  /** One of the two is enough: at low effort the second is missed by a model that knows it. */
  async read(model: string, answers: Answer[]): Promise<Reading> {
    const given = answers.filter((a) => a.text.trim());
    const none = { candidates: [], distance: null, used: given.length };
    const played = given.some((a) => MEMES[a.question.id]?.known.test(a.text));
    if (!played && given.length < this.requests) return { ...none, fit: null, verdict: "unusable" };
    const figures = { ...none, fit: played ? 1 : 0 };
    return { ...figures, verdict: await this.verdict(model, figures) };
  }

  async verdict(_model: string, { fit }: Omit<Reading, "verdict">): Promise<Verdict> {
    if (fit === null) return "unusable";
    if (fit >= FITS) return "match";
    return fit === 0 ? "differs" : "unsure";
  }
}
