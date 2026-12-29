// Runs the checks the reader starts and keeps their results: sends a detector's questions to each account through
// magpie, pinned to it, and has the detector read the answers. Nothing here runs unless the reader asks.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { type Check, type ChecksAnswer, type ModelToCheck, spelled } from "../../shared/fingerprint.ts";
import { msg } from "../../shared/i18n.ts";
import { type Magpie, TextError } from "../magpie.ts";
import { safeErrorMessage } from "../util.ts";
import type { Answer, Detector } from "./detector.ts";

const MAX_CHECKS = 200;
/** Requests under way at once to an account, and accounts checked at once. */
const PARALLEL = 4;
const ACCOUNTS_AT_ONCE = 3;
/** A request is given up after this long: a relay may keep one open that it never answers. */
const REQUEST_MINUTES = 4;
/** An account that fails this often in a row is asked no more. */
const MAX_FAILURES = 5;
/** Vendors update models, so a trusted account's answers are asked for again after this long. */
const REFERENCE_MS = 7 * 86_400_000;
/** Characters kept of what a model is saying. */
const HEARD_CHARS = 120;

/** A trusted account's answers, kept to compare others with. */
interface Reference {
  detector: string;
  model: string;
  account: string;
  at: string;
  answers: Answer[];
}

interface Kept {
  checks: Check[];
  references: Reference[];
}

export interface ToCheck {
  detector: string;
  model: string;
  /** Pins of the accounts to check. */
  accounts: string[];
  /** The pin of the account to compare with, for a detector that needs one. */
  reference?: string;
}

export class FingerprintChecks {
  private readonly file: string;
  private readonly magpie: Magpie;
  private readonly detectors: readonly Detector[];
  private readonly uses: () => ReadonlyMap<string, number>;
  private kept: Kept = { checks: [], references: [] };
  private stopper: AbortController | null = null;

  /** `file` keeps the results; "" keeps them in memory only. `uses` tells how much each model was used lately. */
  constructor({
    file = "",
    magpie,
    detectors,
    uses = () => new Map(),
  }: {
    file?: string;
    magpie: Magpie;
    detectors: readonly Detector[];
    uses?: () => ReadonlyMap<string, number>;
  }) {
    this.file = file;
    this.magpie = magpie;
    this.detectors = detectors;
    this.uses = uses;
    if (!file) return;
    try {
      const { checks, references } = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<Kept>;
      this.kept = {
        // A check the service ended with never got its answers.
        checks: (checks ?? []).map((c) => (c.state === "running" ? { ...c, state: "stopped", heard: undefined } : c)),
        references: references ?? [],
      };
    } catch {
      // None kept yet, or a file that does not parse.
    }
  }

  async answer(): Promise<ChecksAnswer> {
    const listed = await this.magpie.accountModels();
    const models = new Map<string, ModelToCheck>();
    const uses = this.uses();
    const reached = new Set<string>();
    for (const a of listed) {
      for (const id of a.models) {
        const model = spelled(id);
        const entry = models.get(model) ?? { model, asked: {}, detectors: [], uses: uses.get(model) ?? 0 };
        // The first id wins where an account lists a model with and without its release date.
        entry.asked[a.pin] ??= `${a.asks}/${id}`;
        models.set(model, entry);
        if (a.served) reached.add(model);
      }
    }
    for (const entry of models.values()) {
      for (const d of this.detectors) if (await d.knownAs(entry.model)) entry.detectors.push(d.id);
    }
    return {
      detectors: await Promise.all(
        this.detectors.map(async (d) => ({
          id: d.id,
          name: d.name,
          url: d.url,
          needsReference: d.needsReference,
          requests: d.requests,
          ...(d.needsReference ? {} : { libraryAt: (await d.library())?.builtAt ?? null }),
        })),
      ),
      accounts: listed.map(({ models: _, ...account }) => account),
      models: [...models.values()].sort(
        (a, b) =>
          Number(reached.has(b.model)) - Number(reached.has(a.model)) ||
          b.uses - a.uses ||
          a.model.localeCompare(b.model),
      ),
      checks: this.kept.checks,
      running: this.stopper !== null,
    };
  }

  private detector(id: string): Detector {
    const found = this.detectors.find((d) => d.id === id);
    if (!found) throw new TextError(msg("There is no such detector"), {}, 400);
    return found;
  }

  download(id: string): Promise<void> {
    return this.detector(id).download();
  }

  stop(): void {
    this.stopper?.abort();
  }

  /**
   * Starts a check of each account, and returns once they are listed as running. A library the detector needs and this
   * computer lacks is downloaded first.
   */
  async start({ detector: id, model, accounts, reference = "" }: ToCheck): Promise<void> {
    const detector = this.detector(id);
    if (this.stopper) throw new TextError(msg("A check is already running"), {}, 409);
    const stopper = new AbortController();
    this.stopper = stopper;
    try {
      if (!detector.needsReference && !(await detector.library())) await detector.download();
      const { models } = await this.answer();
      const entry = models.find((m) => m.model === spelled(model));
      if (!entry?.detectors.includes(id)) throw new TextError(msg("This detector does not know the model"), {}, 400);
      const pins = accounts.filter((pin) => entry.asked[pin] && pin !== reference);
      if (!pins.length) throw new TextError(msg("Choose at least one account that has the model"), {}, 400);
      if (detector.needsReference && !entry.asked[reference])
        throw new TextError(msg("Choose an account to compare with"), {}, 400);
      const library = await detector.library();
      const run = crypto.randomUUID();
      const at = new Date().toISOString();
      const checks = pins.map(
        (account): Check => ({
          id: crypto.randomUUID(),
          run,
          at,
          detector: id,
          model: entry.model,
          asked: entry.asked[account],
          account,
          ...(detector.needsReference ? { reference } : {}),
          ...(library ? { libraryAt: library.builtAt } : {}),
          state: "running",
          ended: 0,
          requests: detector.requests,
          tokens: 0,
        }),
      );
      this.kept.checks = [...checks, ...this.kept.checks].slice(0, MAX_CHECKS);
      this.save();
      void this.runAll(detector, checks, entry.asked[reference], stopper.signal).finally(() => {
        this.stopper = null;
        this.save();
      });
    } catch (e) {
      this.stopper = null;
      throw e;
    }
  }

  private async runAll(detector: Detector, checks: Check[], referenceAsked: string, signal: AbortSignal) {
    let trusted: Promise<Answer[]> | undefined;
    const checkOne = async (check: Check): Promise<void> => {
      try {
        // The first check asks the trusted account, and the others wait for its answers.
        if (check.reference) await (trusted ??= this.referenceOf(detector, check, referenceAsked, signal));
        const answers = await this.ask(detector, check, check.asked, check.account, signal);
        check.reading = await detector.read(check.model, answers, await trusted);
        check.state = "done";
      } catch (e) {
        check.state = signal.aborted ? "stopped" : "failed";
        if (!signal.aborted) check.error = safeErrorMessage(e);
      }
      delete check.heard;
      this.save();
    };
    const waiting = [...checks];
    const worker = async (): Promise<void> => {
      for (let check = waiting.shift(); check; check = waiting.shift()) await checkOne(check);
    };
    await Promise.all(Array.from({ length: ACCOUNTS_AT_ONCE }, worker));
  }

  private async referenceOf(detector: Detector, check: Check, asked: string, signal: AbortSignal): Promise<Answer[]> {
    const { model, reference: account = "" } = check;
    const same = (r: Reference) => r.detector === detector.id && r.model === model && r.account === account;
    const had = this.kept.references.find(same);
    if (had && Date.now() - Date.parse(had.at) < REFERENCE_MS) return had.answers;
    // The check that needs them counts their requests as its own.
    check.requests += detector.requests;
    const answers = await this.ask(detector, check, asked, account, signal);
    const taken = { detector: detector.id, model, account, at: new Date().toISOString(), answers };
    this.kept.references = [taken, ...this.kept.references.filter((r) => !same(r))];
    return answers;
  }

  /**
   * The account's answers to a detector's questions, `check` following how far they are; throws when it gave none, or
   * once the check is stopped.
   */
  private async ask(
    detector: Detector,
    check: Check,
    model: string,
    account: string,
    signal: AbortSignal,
  ): Promise<Answer[]> {
    const questions = detector.questions();
    const answers: Answer[] = [];
    let next = 0;
    let failures = 0;
    let failure: unknown = null;
    // Of the answers that come at once, one is followed until it ends, so that they do not mix.
    let said = "";
    let followed = "";
    const hear = (text: string) => {
      check.heard = `${said} ${text}`.replace(/\s+/g, " ").trim().slice(-HEARD_CHARS);
    };
    const onEnd = (tokens: number) => {
      check.ended += 1;
      check.tokens += tokens;
    };
    const worker = async (): Promise<void> => {
      while (next < questions.length && failures < MAX_FAILURES && !signal.aborted) {
        const question = questions[next++];
        const { system, prompt, maxTokens, temperature } = question;
        const late = AbortSignal.timeout(REQUEST_MINUTES * 60_000);
        let soFar = "";
        try {
          const { text, usage } = await this.magpie.chatStream({
            model,
            account,
            maxTokens,
            temperature,
            signal: AbortSignal.any([signal, late]),
            onDelta: (delta) => {
              soFar += delta;
              followed ||= question.id;
              if (followed === question.id) hear(soFar);
            },
            messages: [
              ...(system ? [{ role: "system" as const, content: system }] : []),
              { role: "user", content: prompt },
            ],
          });
          answers.push({ question, text });
          failures = 0;
          onEnd((usage?.prompt_tokens ?? 0) + (usage?.completion_tokens ?? 0));
        } catch (e) {
          failure = late.aborted ? new TextError(msg("No answer within {n} minutes"), { n: REQUEST_MINUTES }) : e;
          failures += 1;
          onEnd(0);
        }
        if (followed === question.id) {
          said = check.heard ?? "";
          followed = "";
        }
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, worker));
    signal.throwIfAborted();
    if (!answers.length) throw failure;
    return answers;
  }

  private save(): void {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.kept), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}
