// Runs the checks the reader starts and keeps their results.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import timers from "node:timers/promises";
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
  likeOf,
  MAX_ROUNDS,
  type ModelToCheck,
  namedOther,
  PARALLEL,
  type Reading,
  type Recorded,
  type Round,
  sameWay,
  spelled,
  type ToCheck,
  type UnfitAccount,
  USUAL_PARALLEL,
  type Way,
  waysFor,
} from "../../shared/fingerprint.ts";
import { fmtClock } from "../../shared/format.ts";
import { msg } from "../../shared/i18n.ts";
import { ApiError, FAST_TIER, type Magpie, TextError } from "../magpie.ts";
import { debugFallback, debugLog, safeErrorMessage } from "../util.ts";
import { type AlertTo, canNotify, type sendAlert } from "./alert.ts";
import { type ClientAnswer, type Clients, claudeSignIn } from "./clients.ts";
import type { Answer, Detector, Question } from "./detector.ts";
import { Refusals, statusOf } from "./refusals.ts";
import { type KeptSchedule, Schedule } from "./schedule.ts";

/** Those kept, unless the newest run alone has more. */
const MAX_CHECKS = 200;
/** Requests of one check under way at once. */
const REQUESTS_AT_ONCE = 3;
/** From one request to an account to the next. */
const GAP_MS = 500;
/** How long an account that is rate limited is left alone where nothing says when it answers again. */
const REST_MS = 10_000;
/** One limited for longer is not waited for. */
const LONGEST_REST_MS = 60_000;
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
const TICK_MS = 60_000;
/** How long a result stands for how the account answers now. */
const STANDS_MS = 7 * 86_400_000;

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
  schedule?: KeptSchedule;
}

type Send = <T>(task: () => Promise<T>) => Promise<T>;

/** An account's rate limit, met at `since`. */
interface Rest {
  since: number;
  ends: Promise<{ until: number; why: unknown }>;
}

interface Run {
  signal: AbortSignal;
  sendFor(check: Check): Send;
  resting: Map<string, Rest>;
  refusals: Refusals;
  /** From when on each account may be sent the next request. */
  nextAt: Map<string, number>;
  /** The sessions each check's requests are recorded under. */
  sessions: Map<string, Set<string>>;
  trusted: Map<string, Promise<Answer[]>>;
  /** The trusted account's id of each model. */
  referenceAsked: ReadonlyMap<string, string>;
  own: ReadonlySet<string>;
}

type Task = Pick<Run, "referenceAsked" | "own"> & { checks: Check[]; auto: boolean };

const ownOf = (accounts: readonly AccountToCheck[]): ReadonlySet<string> =>
  new Set(accounts.filter((a) => a.signedIn && !a.served).map((a) => a.pin));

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
  if (rounds.length >= AUTO_MOST || rounds.slice(-2).every((r) => r.state !== "done")) return true;
  if (rounds.length < AUTO_CLEAR) return rounds.length === 1 && reading?.verdict === "match";
  return reading?.verdict === "match" || reading?.verdict === "differs";
}

/** Each account's first check, then each one's second, and so on. */
function inTurns(checks: readonly Check[]): Check[] {
  const had = new Map<string, number>();
  const turnOf = new Map<Check, number>();
  for (const c of checks) {
    const n = had.get(c.account) ?? 0;
    turnOf.set(c, n);
    had.set(c.account, n + 1);
  }
  return [...checks].sort((a, b) => (turnOf.get(a) ?? 0) - (turnOf.get(b) ?? 0));
}

const passing = (e: unknown): boolean => {
  const status = statusOf(e);
  return !status || status >= 500 || status === 429 || status === 408;
};

type RecordedOf = (sessions: ReadonlySet<string>, since: number, account: string) => Promise<Recorded | undefined>;

function sumOf(a: Record<string, number>, b: Record<string, number>): Record<string, number> {
  const sum = { ...a };
  for (const [k, n] of Object.entries(b)) sum[k] = (sum[k] ?? 0) + n;
  return sum;
}

export class FingerprintChecks {
  private readonly file: string;
  private readonly magpie: Magpie;
  private readonly detectors: readonly Detector[];
  private readonly uses: () => ReadonlyMap<string, number>;
  private readonly clients: Clients | null;
  private readonly signIn: () => string[];
  private readonly gapMs: number;
  private readonly recorded: RecordedOf | undefined;
  private kept: Kept = { checks: [], references: [], clients: {} };
  private stopper: AbortController | null = null;
  private ending: Promise<void> = Promise.resolve();
  private readonly schedule: Schedule;
  private timer: NodeJS.Timeout | null = null;
  private current: Check[] = [];
  /** The checks as they were before the last deletion. */
  private deleted: Check[] | null = null;
  private readonly hearing = new Map<string, Map<string, string>>();

  constructor({
    file = "",
    magpie,
    detectors,
    uses = () => new Map(),
    clients,
    signIn = claudeSignIn,
    gapMs = GAP_MS,
    alert,
    recorded,
  }: {
    file?: string;
    magpie: Magpie;
    detectors: readonly Detector[];
    uses?: () => ReadonlyMap<string, number>;
    clients?: (named: Partial<Record<ClientId, string>>) => Clients;
    signIn?: () => string[];
    gapMs?: number;
    alert?: typeof sendAlert;
    recorded?: RecordedOf;
  }) {
    this.file = file;
    this.magpie = magpie;
    this.detectors = detectors;
    this.uses = uses;
    this.signIn = signIn;
    this.gapMs = gapMs;
    this.recorded = recorded;
    this.kept = this.load();
    for (const c of this.kept.checks) if (c.state === "running") this.end(c, true);
    this.clients = clients?.(this.kept.clients) ?? null;
    this.schedule = new Schedule({
      kept: this.kept.schedule,
      run: async (what) => {
        const before = this.kept.checks;
        await this.start(what);
        const checks = this.current;
        await this.ending;
        return { checks, before };
      },
      save: () => this.save(),
      send: alert,
    });
  }

  /** Runs the check the reader scheduled as it comes due, until close(). */
  watch(): void {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref?.();
  }

  async tick(): Promise<void> {
    if (!this.stopper) await this.schedule.tick();
  }

  /** Resolves once the check under way, if any, has ended. */
  close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.stop();
    return this.ending;
  }

  /** Deletes a run, or all; the one under way stays. */
  delete(run = ""): void {
    const going = new Set(this.stopper ? this.current.map((c) => c.run) : []);
    this.deleted = this.kept.checks;
    this.kept.checks = this.deleted.filter((c) => going.has(c.run) || (run !== "" && c.run !== run));
    this.save();
  }

  /** Undoes the last deletion, while the service runs. */
  restore(): void {
    const { deleted } = this;
    if (!deleted) return;
    this.kept.checks = [...this.kept.checks.filter((c) => !deleted.includes(c)), ...deleted];
    this.deleted = null;
    this.save();
  }

  setSchedule(what: ToCheck, everyHours: number, to: AlertTo): void {
    this.detector(what.detector);
    this.schedule.set(what, everyHours, to);
  }

  clearSchedule(): void {
    this.schedule.clear();
  }

  testAlert(to: AlertTo): Promise<void> {
    return this.schedule.test(to);
  }

  /** The accounts that the newest check of a model at them does not fit. */
  unfit(now = Date.now()): UnfitAccount[] {
    const seen = new Set<string>();
    const unfit = new Map<string, UnfitAccount>();
    for (const c of this.kept.checks) {
      const verdict = c.reading?.verdict;
      if (verdict !== "match" && verdict !== "differs") continue;
      const key = [c.detector, c.model, c.account, c.effort, c.fast].join("|");
      if (seen.has(key)) continue;
      seen.add(key);
      if (verdict === "match" || !c.owner || now - Date.parse(c.at) > STANDS_MS) continue;
      const had = unfit.get(c.owner.id) ?? { ...c.owner, models: [], like: [], at: c.at };
      const like = likeOf(c);
      if (!had.models.includes(c.model)) had.models.push(c.model);
      if (like && !had.like.includes(like)) had.like.push(like);
      unfit.set(c.owner.id, had);
    }
    return [...unfit.values()];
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
      schedule: this.schedule.view(),
      canNotify,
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
    const parallel = Math.min(Math.max(...PARALLEL), Math.max(1, Math.floor(how.parallel || USUAL_PARALLEL)));
    return this.begin(parallel, async () => {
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
          const who = listed.find((a) => a.pin === account);
          for (const { effort, fast } of waysFor(entry, how.efforts ?? [], how.speeds ?? [])) {
            if (fast && !entry.fast.includes(account)) continue;
            checks.push({
              id: crypto.randomUUID(),
              run,
              at,
              ...(how.scheduled ? { scheduled: true as const } : {}),
              detector: id,
              model: entry.model,
              asked: entry.asked[account],
              account,
              ...(who ? { owner: { id: who.account, name: who.name, provider: who.provider } } : {}),
              effort,
              ...(fast ? { fast } : {}),
              via,
              plan,
              parallel,
              ...(detector.needsReference ? { reference } : {}),
              ...(library ? { libraryAt: library.builtAt } : {}),
              state: "running",
              rounds: Array.from({ length: plan || 1 }, () => newRound(detector.requests)),
            });
          }
        }
      }
      if (!checks.length) throw new TextError(msg("Choose at least one account that has the model"), {}, 400);
      this.kept.checks = [...checks, ...this.kept.checks].slice(0, Math.max(MAX_CHECKS, checks.length));
      return { checks, referenceAsked, auto: plan === AUTO_ROUNDS, own: ownOf(listed) };
    });
  }

  more(id: string): Promise<void> {
    return this.begin(1, async () => {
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

  private async begin(parallel: number, prepare: () => Promise<Task>): Promise<void> {
    if (this.stopper) throw new TextError(msg("A check is already running"), {}, 409);
    const stopper = new AbortController();
    this.stopper = stopper;
    try {
      const { checks, referenceAsked, auto, own } = await prepare();
      const gates = new Map<string, Send>();
      const run: Run = {
        signal: stopper.signal,
        referenceAsked,
        own,
        trusted: new Map(),
        resting: new Map(),
        refusals: new Refusals(),
        nextAt: new Map(),
        sessions: new Map(),
        sendFor: ({ id }) => {
          const send = gates.get(id) ?? gate(REQUESTS_AT_ONCE);
          gates.set(id, send);
          return send;
        },
      };
      this.current = checks;
      this.save();
      const inTurn = gate(parallel);
      this.ending = Promise.all(
        inTurns(checks).map((c) => inTurn(() => this.check(c, run, auto)).then(() => this.finish(c, run))),
      )
        .then(() => {}, debugFallback("run model checks", undefined))
        .then(() => {
          this.stopper = null;
          this.hearing.clear();
          for (const c of checks) if (c.state === "running") this.end(c, true);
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
    const refused = () => run.refusals.of(check.account, check.asked) !== undefined;
    while (!run.signal.aborted && !refused() && (auto ? !settled(check) : spare)) {
      spare = false;
      // One that does not fit takes this many rounds in any case.
      const more = auto ? Math.max(1, AUTO_CLEAR - check.rounds.length) : 1;
      const next = Array.from({ length: more }, () => newRound(detector.requests));
      check.rounds.push(...next);
      await Promise.all(next.map((r) => this.round(detector, check, r, run)));
    }
  }

  private async finish(check: Check, run: Run): Promise<void> {
    const sessions = run.sessions.get(check.id);
    if (sessions && !run.signal.aborted) {
      const told = await this.recorded?.(sessions, Date.parse(check.at), check.owner?.id ?? "").catch(
        debugFallback("read what magpie recorded of a model check", undefined),
      );
      const had = check.recorded;
      if (told)
        check.recorded = {
          requests: told.requests + (had?.requests ?? 0),
          others: sumOf(told.others, had?.others ?? {}),
          tiers: sumOf(told.tiers, had?.tiers ?? {}),
          elsewhere: told.elsewhere + (had?.elsewhere ?? 0),
        };
    }
    // The upstream's own word settles what the answers leave open.
    if (check.reading && check.reading.verdict !== "match" && namedOther(check)) check.reading.verdict = "differs";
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
    { signal, sendFor, resting, refusals, nextAt, sessions, own: signedIn }: Run,
  ): Promise<Answer[]> {
    const send = sendFor(check);
    const answers: Answer[] = [];
    const session = `model-check-${crypto.randomUUID()}`;
    const own = account === check.account;
    /** Asked with Claude Code's own sign-in, past magpie. */
    const direct = check.via === "claude" && signedIn.has(account);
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
      const rest = await resting.get(account)?.ends;
      const refused = () => refusals.of(account, model) ?? null;
      const never = rest && rest.until - Date.now() > LONGEST_REST_MS ? rest.why : refused();
      if (never) {
        failure = never;
        return false;
      }
      const from = Math.max(Date.now(), rest?.until ?? 0, nextAt.get(account) ?? 0);
      nextAt.set(account, from + (this.gapMs && (detector.gapMs ?? this.gapMs)));
      const wait = from - Date.now();
      if (wait > 0) await timers.setTimeout(wait, undefined, { signal }).catch(() => {});
      if (signal.aborted) return false;
      if (refused()) {
        failure = refused();
        return false;
      }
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
        const answered = await this.send(
          check,
          question,
          model,
          account,
          session,
          direct,
          AbortSignal.any([signal, late.signal, full.signal]),
          (d) => {
            if (own) this.hear(check.id, key, d);
            heard += d;
            if (detector.enough?.({ question, text: heard })) full.abort();
          },
        ).catch((e) => {
          if (!full.signal.aborted || signal.aborted) throw e;
          return { text: heard, tokens: 0, session: "" };
        });
        const { text, tokens } = answered;
        if (own && answered.session && !direct)
          sessions.set(check.id, (sessions.get(check.id) ?? new Set()).add(answered.session));
        failures = 0;
        refusals.answered(account);
        slowest = Math.max(slowest ?? 0, Date.now() - began);
        round.tokens += tokens;
        const answer = { question, text };
        if (detector.usable && !detector.usable(answer) && !last) return true;
        answers.push(answer);
        if (own) await this.count(detector, check, answers, text);
        return false;
      } catch (e) {
        failure = late.signal.aborted ? new TextError(msg("No answer within {n} minutes"), { n: REQUEST_MINUTES }) : e;
        const limited = statusOf(e) === 429;
        // Requests sent together meet a limit together, which counts as one failure.
        const met = limited && (resting.get(account)?.since ?? 0) >= began;
        if (!met) failures += 1;
        if (limited && !met) {
          const ends = this.limitOf(e, model, account, check.via !== "api" && !direct, signal);
          resting.set(account, { since: Date.now(), ends });
          failure = (await ends).why;
        }
        const open = met || refusals.note(account, model, failure);
        failure = refused() ?? failure;
        return again && open && passing(e);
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

  /** Until when an account is rate limited, and why: magpie tells both, but an agent passes neither on. */
  private async limitOf(
    e: unknown,
    model: string,
    account: string,
    byAgent: boolean,
    signal: AbortSignal,
  ): Promise<{ until: number; why: unknown }> {
    let told = e;
    if (byAgent) {
      const messages = [{ role: "user" as const, content: "Hi" }];
      told = await this.magpie.chatStream({ model, account, maxTokens: 16, messages, signal, onDelta: () => {} }).then(
        () => null,
        (x) => x,
      );
    }
    const seconds = told instanceof ApiError && told.status === 429 ? told.retryAfter : 0;
    const until = Date.now() + (seconds * 1000 || REST_MS);
    const why = seconds
      ? new TextError(msg("Rate limited until {time}"), { time: fmtClock(new Date(until).toISOString()) }, 429)
      : new TextError(msg("Rate limited, try again later"), {}, 429);
    return { until, why };
  }

  private async send(
    check: Check,
    question: Question,
    model: string,
    account: string,
    session: string,
    own: boolean,
    signal: AbortSignal,
    onDelta: (text: string) => void,
  ): Promise<ClientAnswer> {
    const { effort, fast, via } = check;
    if (via === "api" || !this.clients) {
      const { text, usage } = await this.magpie.chatStream({
        model,
        account,
        session,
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
      return { text, tokens: (usage?.prompt_tokens ?? 0) + (usage?.completion_tokens ?? 0), session };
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
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ ...this.kept, schedule: this.schedule.kept }), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch (e) {
      // The checks go on, and are kept while the service runs.
      debugLog("save the model checks", e);
    }
  }
}
