// Runs the checks the reader starts and keeps their results.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  type AccountToCheck,
  AUTO_ROUNDS,
  type Candidate,
  type Check,
  type ChecksAnswer,
  CLIENT_NAMES,
  type ClientId,
  clientOf,
  type LiveChecks,
  MAX_PARALLEL,
  MAX_ROUNDS,
  type ModelToCheck,
  type Reading,
  type Round,
  sameWay,
  spelled,
  type Way,
  waysFor,
} from "../../shared/fingerprint.ts";
import { msg } from "../../shared/i18n.ts";
import { ApiError, FAST_TIER, type Magpie, TextError } from "../magpie.ts";
import { safeErrorMessage } from "../util.ts";
import { type Clients, claudeSignIn } from "./clients.ts";
import type { Answer, Detector, Question } from "./detector.ts";

const MAX_CHECKS = 200;
const ACCOUNTS_AT_ONCE = 4;
const PARALLEL = 3;
const REQUEST_MINUTES = 4;
/** A request is asked again once it takes this many times as long as the slowest answered of its round, and a minute. */
const SLOWER = 3;
const PATIENCE_MS = 60_000;
const MAX_FAILURES = 5;
const MAX_ASKS = 3;
const AUTO_MOST = 5;
const AUTO_CLEAR = 3;
const REFERENCE_MS = 7 * 86_400_000;
const CANDIDATES = 5;

interface Reference extends Way {
  detector: string;
  model: string;
  account: string;
  at: string;
  answers: Answer[];
}

interface Kept {
  checks: Check[];
  references: Reference[];
  clients: Partial<Record<ClientId, string>>;
}

type Send = <T>(task: () => Promise<T>) => Promise<T>;

interface Run {
  signal: AbortSignal;
  sendTo(account: string): Send;
  trusted: Map<string, Promise<Answer[]>>;
  /** The trusted account's id of each model. */
  referenceAsked: ReadonlyMap<string, string>;
  own: ReadonlySet<string>;
}

type Task = Pick<Run, "referenceAsked" | "own"> & { checks: Check[]; auto: boolean };

const ownOf = (accounts: readonly AccountToCheck[]): ReadonlySet<string> =>
  new Set(accounts.filter((a) => a.signedIn && !a.served).map((a) => a.pin));

export interface ToCheck {
  detector: string;
  targets: { model: string; accounts: string[]; reference?: string }[];
  efforts?: string[];
  /** Whether in fast mode, or both ways. */
  speeds?: boolean[];
  rounds?: number;
  parallel?: number;
  api?: boolean;
}

function gate(most: number): Send {
  let free = most;
  const waiting: (() => void)[] = [];
  return async (task) => {
    if (free > 0) free -= 1;
    else await new Promise<void>((go) => waiting.push(go));
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else free += 1;
    }
  };
}

const newRound = (requests: number): Round => ({ state: "waiting", ended: 0, requests, tokens: 0 });

const mean = (values: number[]): number => values.reduce((sum, x) => sum + x, 0) / values.length;

export async function together(detector: Detector, model: string, readings: Reading[]): Promise<Reading | undefined> {
  const told = readings.filter((r) => r.fit !== null);
  if (!told.length) return readings.at(-1);
  const shares = new Map<string, Candidate>();
  for (const { candidates } of told) {
    for (const c of candidates) {
      const had = shares.get(c.model)?.confidence ?? 0;
      shares.set(c.model, { ...c, confidence: had + (c.confidence ?? 0) / told.length });
    }
  }
  const sum = {
    candidates: [...shares.values()].sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0)).slice(0, CANDIDATES),
    distance: told[0].distance === null ? null : mean(told.map((r) => r.distance ?? 0)),
    fit: mean(told.map((r) => r.fit ?? 0)),
    used: told.reduce((n, r) => n + r.used, 0),
  };
  const verdict = await detector.verdict(model, sum);
  return { ...sum, verdict: verdict === "differs" && told.length < AUTO_CLEAR ? "suspect" : verdict };
}

function settled({ rounds, reading }: Check): boolean {
  if (rounds.length >= AUTO_MOST || rounds.at(-1)?.state !== "done") return true;
  if (rounds.length < AUTO_CLEAR) return rounds.length === 1 && reading?.verdict === "match";
  return reading?.verdict === "match" || reading?.verdict === "differs";
}

const passing = (e: unknown): boolean => {
  const status = e instanceof ApiError || e instanceof TextError ? e.status : 0;
  return !status || status >= 500 || status === 429 || status === 408;
};

export class FingerprintChecks {
  private readonly file: string;
  private readonly magpie: Magpie;
  private readonly detectors: readonly Detector[];
  private readonly uses: () => ReadonlyMap<string, number>;
  private readonly clients: Clients | null;
  private readonly signIn: () => string[];
  private kept: Kept = { checks: [], references: [], clients: {} };
  private stopper: AbortController | null = null;
  private current: Check[] = [];
  private readonly hearing = new Map<string, Map<string, string>>();

  constructor({
    file = "",
    magpie,
    detectors,
    uses = () => new Map(),
    clients,
    signIn = claudeSignIn,
  }: {
    file?: string;
    magpie: Magpie;
    detectors: readonly Detector[];
    uses?: () => ReadonlyMap<string, number>;
    clients?: (named: Partial<Record<ClientId, string>>) => Clients;
    signIn?: () => string[];
  }) {
    this.file = file;
    this.magpie = magpie;
    this.detectors = detectors;
    this.uses = uses;
    this.signIn = signIn;
    this.kept = this.load();
    for (const c of this.kept.checks) if (c.state === "running") this.end(c, true);
    this.clients = clients?.(this.kept.clients) ?? null;
  }

  private load(): Kept {
    const none = { checks: [], references: [], clients: {} };
    if (!this.file) return none;
    try {
      const kept = { ...none, ...(JSON.parse(fs.readFileSync(this.file, "utf8")) as Partial<Kept>) };
      return { ...kept, checks: kept.checks.filter((c) => c.rounds) };
    } catch {
      return none;
    }
  }

  async answer(): Promise<ChecksAnswer> {
    const listed = await this.magpie.accountModels();
    const models = new Map<string, ModelToCheck>();
    const uses = this.uses();
    const reached = new Set<string>();
    for (const a of listed) {
      for (const { id, levels, fast } of a.models) {
        const model = spelled(id);
        const entry = models.get(model) ?? {
          model,
          asked: {},
          efforts: [],
          fast: [],
          known: {},
          uses: uses.get(model) ?? 0,
        };
        // Claude Code is not asked for a tier, so a Claude model would be told of as fast without it.
        if (fast && clientOf(model) !== "claude" && !entry.asked[a.pin]) entry.fast.push(a.pin);
        entry.asked[a.pin] ??= `${a.asks}/${id}`;
        if (levels.length > entry.efforts.length) entry.efforts = levels;
        models.set(model, entry);
        if (a.served) reached.add(model);
      }
    }
    for (const entry of models.values()) {
      for (const d of this.detectors) {
        const known = await d.knownAs(entry.model);
        if (known) entry.known[d.id] = known;
      }
    }
    const signedIn = this.clients ? this.signIn() : [];
    const habits = await Promise.all(this.detectors.map((d) => d.habitsOf?.() ?? {}));
    return {
      detectors: await Promise.all(
        this.detectors.map(async (d) => ({
          id: d.id,
          name: d.name,
          url: d.url,
          needsReference: d.needsReference,
          requests: d.requests,
          clients: d.clients,
          ...(d.needsReference ? {} : { libraryAt: (await d.library())?.builtAt ?? null }),
        })),
      ),
      clients: (await this.clients?.list()) ?? [],
      accounts: listed.map(({ models: _, ...account }) => ({
        ...account,
        ...(account.asks === "claude" && signedIn.includes(account.name.toLowerCase())
          ? { signedIn: true as const }
          : {}),
      })),
      models: [...models.values()].sort(
        (a, b) =>
          Number(reached.has(b.model)) - Number(reached.has(a.model)) ||
          b.uses - a.uses ||
          a.model.localeCompare(b.model),
      ),
      habits: Object.assign({}, ...habits),
      checks: this.kept.checks.map((c) => this.heard(c)),
      running: this.stopper !== null,
    };
  }

  live(): LiveChecks {
    return { checks: this.current.map((c) => this.heard(c)), running: this.stopper !== null };
  }

  private heard(check: Check): Check {
    const texts = this.hearing.get(check.id);
    if (!texts?.size || check.state !== "running") return check;
    const now = this.detector(check.detector).habits?.([...texts.values()]);
    return now ? { ...check, habits: now.map((n, i) => n + (check.habits?.[i] ?? 0)) } : check;
  }

  private detector(id: string): Detector {
    const found = this.detectors.find((d) => d.id === id);
    if (!found) throw new TextError(msg("There is no such detector"), {}, 400);
    return found;
  }

  download(id: string): Promise<void> {
    return this.detector(id).download();
  }

  async nameClient(id: string, bin: string): Promise<void> {
    if (id !== "codex" && id !== "claude") throw new TextError(msg("There is no such agent"), {}, 400);
    await this.clients?.name(id, bin.trim());
    this.save();
  }

  stop(): void {
    this.stopper?.abort();
  }

  start({ detector: id, targets, ...how }: ToCheck): Promise<void> {
    const detector = this.detector(id);
    const plan = Math.min(MAX_ROUNDS, Math.max(AUTO_ROUNDS, Math.floor(how.rounds || AUTO_ROUNDS)));
    return this.begin(how.parallel, async () => {
      if (!detector.needsReference && !(await detector.library())) await detector.download();
      const { models, accounts: listed, clients } = await this.answer();
      const library = await detector.library();
      const run = crypto.randomUUID();
      const at = new Date().toISOString();
      const checks: Check[] = [];
      const referenceAsked = new Map<string, string>();
      for (const { model, accounts, reference = "" } of targets) {
        const entry = models.find((m) => m.model === spelled(model));
        if (!entry?.known[id]) throw new TextError(msg("This detector does not know the model"), {}, 400);
        if (detector.needsReference && !entry.asked[reference])
          throw new TextError(msg("Choose an account to compare with"), {}, 400);
        referenceAsked.set(entry.model, entry.asked[reference] ?? "");
        const agent = detector.clients && !how.api ? clientOf(entry.model) : "";
        const via = agent && clients.find((c) => c.id === agent)?.bin ? agent : "api";
        for (const account of accounts.filter((pin) => entry.asked[pin] && pin !== reference)) {
          for (const { effort, fast } of waysFor(entry, how.efforts ?? [], how.speeds ?? [])) {
            if (fast && !entry.fast.includes(account)) continue;
            checks.push({
              id: crypto.randomUUID(),
              run,
              at,
              detector: id,
              model: entry.model,
              asked: entry.asked[account],
              account,
              effort,
              ...(fast ? { fast } : {}),
              via,
              plan,
              ...(detector.needsReference ? { reference } : {}),
              ...(library ? { libraryAt: library.builtAt } : {}),
              state: "running",
              rounds: Array.from({ length: plan || 1 }, () => newRound(detector.requests)),
            });
          }
        }
      }
      if (!checks.length) throw new TextError(msg("Choose at least one account that has the model"), {}, 400);
      this.kept.checks = [...checks, ...this.kept.checks].slice(0, MAX_CHECKS);
      return { checks, referenceAsked, auto: plan === AUTO_ROUNDS, own: ownOf(listed) };
    });
  }

  more(id: string): Promise<void> {
    return this.begin(PARALLEL, async () => {
      const check = this.kept.checks.find((c) => c.id === id);
      if (!check) throw new TextError(msg("This check is no longer kept"), {}, 404);
      const detector = this.detector(check.detector);
      if ((await detector.library())?.builtAt !== check.libraryAt)
        throw new TextError(msg("The library was updated since this check, so start a new one"), {}, 409);
      if (check.via !== "api" && !(await this.has(check.via)))
        throw new TextError(msg("{name} is not found on this computer"), { name: CLIENT_NAMES[check.via] }, 400);
      const { reference = "" } = check;
      const { models, accounts: listed } = await this.answer();
      const asked = models.find((m) => m.model === check.model)?.asked[reference] ?? "";
      if (reference && !asked) throw new TextError(msg("Choose an account to compare with"), {}, 400);
      check.rounds.push(newRound(detector.requests));
      check.state = "running";
      check.at = new Date().toISOString();
      delete check.error;
      return { checks: [check], referenceAsked: new Map([[check.model, asked]]), auto: false, own: ownOf(listed) };
    });
  }

  private async has(agent: ClientId): Promise<boolean> {
    return Boolean((await this.clients?.list())?.find((c) => c.id === agent)?.bin);
  }

  private async begin(parallel = PARALLEL, prepare: () => Promise<Task>): Promise<void> {
    if (this.stopper) throw new TextError(msg("A check is already running"), {}, 409);
    const stopper = new AbortController();
    this.stopper = stopper;
    try {
      const { checks, referenceAsked, auto, own } = await prepare();
      const most = Math.min(MAX_PARALLEL, Math.max(1, Math.floor(parallel) || PARALLEL));
      const gates = new Map<string, Send>();
      const run: Run = {
        signal: stopper.signal,
        referenceAsked,
        own,
        trusted: new Map(),
        sendTo: (account) => {
          const send = gates.get(account) ?? gate(most);
          gates.set(account, send);
          return send;
        },
      };
      this.current = checks;
      this.save();
      const inTurn = gate(ACCOUNTS_AT_ONCE);
      const accounts = [...new Set(checks.map((c) => c.account))];
      void Promise.all(
        accounts.map((pin) =>
          inTurn(() => Promise.all(checks.filter((c) => c.account === pin).map((c) => this.check(c, run, auto)))),
        ),
      ).finally(() => {
        this.stopper = null;
        this.hearing.clear();
        this.save();
      });
    } catch (e) {
      this.stopper = null;
      throw e;
    }
  }

  private async check(check: Check, run: Run, auto: boolean): Promise<void> {
    const detector = this.detector(check.detector);
    this.hearing.set(check.id, new Map());
    const before = check.rounds.filter((r) => r.reading?.fit === null).length;
    await Promise.all(
      check.rounds.filter((r) => r.state === "waiting").map((r) => this.round(detector, check, r, run)),
    );
    const untold = () => check.rounds.filter((r) => r.reading?.fit === null).length;
    // A round whose answers tell nothing is made up for, once.
    let spare = !auto && untold() > before;
    while (!run.signal.aborted && (auto ? !settled(check) : spare)) {
      spare = false;
      const next = newRound(detector.requests);
      check.rounds.push(next);
      await this.round(detector, check, next, run);
    }
    this.end(check, run.signal.aborted);
    this.save();
  }

  private end(check: Check, stopped: boolean): void {
    for (const r of check.rounds) if (r.state === "running" || r.state === "waiting") r.state = "stopped";
    delete check.leads;
    if (check.reading) check.state = "done";
    else check.state = stopped ? "stopped" : "failed";
    const failed = check.rounds.findLast((r) => r.error);
    if (check.state === "failed" && failed) check.error = failed.error;
  }

  private async round(detector: Detector, check: Check, round: Round, run: Run): Promise<void> {
    try {
      const trusted = check.reference ? await this.referenceOf(detector, check, round, run) : undefined;
      const answers = await this.ask(detector, check, round, check.asked, check.account, run);
      round.reading = await detector.read(check.model, answers, trusted);
      round.state = "done";
    } catch (e) {
      round.state = run.signal.aborted ? "stopped" : "failed";
      if (!run.signal.aborted) round.error = safeErrorMessage(e);
    }
    const readings = check.rounds.flatMap((r) => r.reading ?? []);
    if (readings.length) check.reading = await together(detector, check.model, readings);
    this.save();
  }

  private begun(check: Check, round: Round): void {
    if (round.state !== "waiting") return;
    if (check.rounds.every((r) => r.state === "waiting")) check.at = new Date().toISOString();
    round.state = "running";
  }

  private referenceOf(detector: Detector, check: Check, round: Round, run: Run): Promise<Answer[]> {
    const { model, effort, fast = false, reference: account = "" } = check;
    const key = `${model}|${effort}|${fast}`;
    const asked = run.trusted.get(key);
    if (asked) return asked;
    const same = (r: Reference) =>
      r.detector === detector.id && r.model === model && sameWay(r, check) && r.account === account;
    const had = this.kept.references.find(same);
    if (had && Date.now() - Date.parse(had.at) < REFERENCE_MS) return Promise.resolve(had.answers);
    round.requests += detector.requests;
    const taken = this.ask(detector, check, round, run.referenceAsked.get(model) ?? "", account, run).then(
      (answers) => {
        const kept = { detector: detector.id, model, effort, fast, account, at: new Date().toISOString(), answers };
        this.kept.references = [kept, ...this.kept.references.filter((r) => !same(r))];
        return answers;
      },
    );
    run.trusted.set(key, taken);
    return taken;
  }

  private async ask(
    detector: Detector,
    check: Check,
    round: Round,
    model: string,
    account: string,
    { signal, sendTo, own: signedIn }: Run,
  ): Promise<Answer[]> {
    const send = sendTo(account);
    const answers: Answer[] = [];
    const own = account === check.account;
    let failures = 0;
    let failure: unknown = null;
    let slowest: number | undefined;
    const patience = (again: boolean): number =>
      again && slowest !== undefined
        ? Math.min(REQUEST_MINUTES * 60_000, Math.max(PATIENCE_MS, SLOWER * slowest))
        : REQUEST_MINUTES * 60_000;

    const askOnce = async (question: Question, last: boolean): Promise<boolean> => {
      if (signal.aborted || failures >= MAX_FAILURES) return false;
      this.begun(check, round);
      const again = Boolean(detector.usable) && !last;
      const began = Date.now();
      const late = new AbortController();
      const watch = setInterval(() => {
        if (Date.now() - began >= patience(again)) late.abort();
      }, 1000);
      const key = crypto.randomUUID();
      const full = new AbortController();
      let heard = "";
      try {
        const { text, tokens } = await this.send(
          check,
          question,
          model,
          account,
          check.via === "claude" && signedIn.has(account),
          AbortSignal.any([signal, late.signal, full.signal]),
          (d) => {
            if (own) this.hear(check.id, key, d);
            heard += d;
            if (detector.enough?.({ question, text: heard })) full.abort();
          },
        ).catch((e) => {
          if (!full.signal.aborted || signal.aborted) throw e;
          return { text: heard, tokens: 0 };
        });
        failures = 0;
        slowest = Math.max(slowest ?? 0, Date.now() - began);
        round.tokens += tokens;
        const answer = { question, text };
        if (detector.usable && !detector.usable(answer) && !last) return true;
        answers.push(answer);
        if (own) await this.count(detector, check, answers, text);
        return false;
      } catch (e) {
        failure = late.signal.aborted ? new TextError(msg("No answer within {n} minutes"), { n: REQUEST_MINUTES }) : e;
        failures += 1;
        return again && passing(e);
      } finally {
        clearInterval(watch);
        round.ended += 1;
        this.hearing.get(check.id)?.delete(key);
      }
    };

    await Promise.all(
      detector.questions().map(async (question) => {
        for (let n = 1; await send(() => askOnce(question, n === MAX_ASKS)); n++) round.requests += 1;
      }),
    );
    signal.throwIfAborted();
    if (!answers.length) throw failure;
    return answers;
  }

  private async send(
    check: Check,
    question: Question,
    model: string,
    account: string,
    own: boolean,
    signal: AbortSignal,
    onDelta: (text: string) => void,
  ): Promise<{ text: string; tokens: number }> {
    const { effort, fast, via } = check;
    if (via === "api" || !this.clients) {
      const { text, usage } = await this.magpie.chatStream({
        model,
        account,
        effort,
        tier: fast ? FAST_TIER : "",
        maxTokens: question.maxTokens,
        temperature: question.temperature,
        signal,
        messages: [
          ...(question.system ? [{ role: "system" as const, content: question.system }] : []),
          { role: "user", content: question.prompt },
        ],
        onDelta,
      });
      return { text, tokens: (usage?.prompt_tokens ?? 0) + (usage?.completion_tokens ?? 0) };
    }
    const { base, key, remote } = this.magpie;
    const [provider] = model.split("/", 1);
    return this.clients.ask(via, {
      model: provider === via || own ? model.slice(provider.length + 1) : model,
      prompt: question.prompt,
      effort,
      fast,
      magpie: own ? null : { base, key: remote ? key : "", account },
      signal,
      onDelta,
    });
  }

  private async count(detector: Detector, check: Check, answers: Answer[], text: string): Promise<void> {
    const habits = detector.habits?.([text]);
    if (!habits) return;
    check.habits = habits.map((n, i) => n + (check.habits?.[i] ?? 0));
    const first = (await detector.read(check.model, [...answers])).candidates[0];
    if (first) check.leads = first.name;
  }

  private hear(id: string, key: string, delta: string): void {
    const texts = this.hearing.get(id);
    texts?.set(key, (texts.get(key) ?? "") + delta);
  }

  private save(): void {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.kept), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}
