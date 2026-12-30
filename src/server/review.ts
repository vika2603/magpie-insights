// The automatic review: while its setting is on, the AI judges what goes wrong on magpie without being asked, and
// Overview and Failures show what it made of it. It looks every few minutes and asks only about what is new or got much
// worse, all of it in one request, a limited number of times a day. It changes nothing in magpie.
//
// The items the reader marks resolved are kept here too, with the setting on or off: one comes back when it fails
// again, or in the quota's next cycle.
import fs from "node:fs";
import path from "node:path";
import { DAY, HOUR } from "../shared/constants.ts";
import type { HubData, NeedItem } from "../shared/hub.ts";
import { currentLang, type Lang, t } from "../shared/i18n.ts";
import { asksReader } from "../shared/needs.ts";
import { errorsId, type Judgement, signatureOf } from "../shared/review.ts";
import type { Attention, FailuresData } from "../shared/views.ts";
import { judge, judgeMessages } from "./ai/judge.ts";
import { pickDefaultModel } from "./ai/prompt.ts";
import { withLang } from "./lang.ts";
import type { Ledger } from "./ledger.ts";
import { currentNames } from "./lookup.ts";
import type { Magpie } from "./magpie.ts";
import { debugLog, localDate, localStamp, safeErrorMessage } from "./util.ts";
import { viewContext } from "./views/filter.ts";
import { reviewFacts } from "./views/hub.ts";

const TICK_MS = 60_000;
/** The wait after a look that asked nothing, after a request, and after one that failed. */
const LOOK_MS = 5 * 60_000;
const ASKED_MS = 10 * 60_000;
const FAILED_MS = 30 * 60_000;
export const MAX_CALLS = 24;
const MAX_ITEMS = 10;
/** A judgement is made again this long after when the failures go on, or once there are this many times as many. */
const STALE_MS = 12 * HOUR;
const WORSE = 3;
const WORSE_AFTER = 30 * 60_000;
/** An item marked resolved stays away this long, one with neither a cycle nor a last failure for a day. */
const RESOLVED_FOR = 7 * DAY;
const KEEP_FOR = 14 * DAY;

/** A judgement with the trouble it is of and how many failures that had. */
interface Kept extends Judgement {
  ms: number;
  sig: string;
  n: number;
}

interface Saved {
  judged: Record<string, Kept>;
  resolved: Record<string, { at: number; sig: string }>;
  day: string;
  calls: number;
  tokens: number;
  at: string | null;
  lang: Lang;
}

interface ReviewOptions {
  /** Where it is kept; empty keeps it in memory only. */
  file: string;
  magpie: Magpie;
  ledger: () => Ledger;
  /** Whether the setting is on, and the model it names; empty for magpie's best. */
  settings: () => { on: boolean; model: string };
}

type Trouble = Pick<NeedItem, "id" | "kind" | "window" | "reset" | "at" | "last">;

const failuresOf = (x: NeedItem): number => (x.failures ? x.failures.failed + x.failures.rescued : (x.n ?? 0));
/** What is worth a request by itself; the rest joins the next one. */
const pressing = (x: NeedItem): boolean => x.level === "danger" || x.kind === "errors" || x.kind === "event";
/** A Failures item as the marks read it. */
const troubleOf = (a: Attention): Trouble => ({ id: a.id, kind: "cause", last: a.last });

export class Review {
  /** Changes with every judgement and mark, across restarts too, so that a page asks for its view again. */
  version = Date.now();
  private readonly options: ReviewOptions;
  private readonly saved: Saved;
  private error = "";
  private busy: Promise<void> | null = null;
  private nextAt = 0;
  private timer: NodeJS.Timeout | null = null;

  constructor(options: ReviewOptions) {
    this.options = options;
    this.saved = this.load();
  }

  start(): void {
    this.timer = setInterval(() => void this.run(), TICK_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** The settings were saved: looks at once when it is on. */
  settingsSaved(): void {
    this.nextAt = 0;
    this.error = "";
    this.version++;
    void this.run();
  }

  /** Marks an item resolved, or takes the mark back. */
  mark(id: string, sig: string, resolved: boolean): void {
    if (resolved) this.saved.resolved[id] = { at: Date.now(), sig };
    else delete this.saved.resolved[id];
    this.changed();
  }

  /** Looks for something to judge when it is time, or now when the reader `asked`; joins a look under way. */
  run(asked = false): Promise<void> {
    if (!this.options.settings().on || (!asked && Date.now() < this.nextAt)) return Promise.resolve();
    this.busy ??= this.look(asked)
      .catch((e) => {
        this.error = safeErrorMessage(e);
        this.nextAt = Date.now() + FAILED_MS;
        this.version++;
        debugLog("review what went wrong", e);
      })
      .finally(() => {
        this.busy = null;
      });
    return this.busy;
  }

  /** Overview with what the AI made of its items, those that need nothing and those marked resolved apart. */
  overview({ incidents = [], ...d }: HubData): HubData {
    this.saved.lang = currentLang();
    const { on } = this.options.settings();
    const needs: NeedItem[] = [];
    const ignored: NeedItem[] = [];
    const resolved: NeedItem[] = [];
    for (const x of d.needs) {
      const item = this.told(x, on);
      if (this.isResolved(x)) resolved.push(item);
      // What the reader has to fix by magpie's own answer stays, whatever the AI says.
      else if (x.kind === "cause" || !item.ai) needs.push(item);
      else if (item.ai.verdict === "ignore") ignored.push(item);
      else if (item.ai.verdict === "watch") needs.push({ ...item, level: "warn" });
      // Another account standing in leaves nothing to do, whatever the AI says.
      else needs.push(x.spare ? item : { ...item, level: "danger" });
    }
    for (const x of on ? incidents : []) {
      const item = this.told(x, on);
      if (!item.ai) continue;
      if (this.isResolved(x)) resolved.push(item);
      else if (item.ai.verdict === "ignore") ignored.push(item);
      else needs.push(item.ai.verdict === "act" ? { ...item, rank: 4, level: "danger" } : item);
    }
    const order = (x: NeedItem): number => x.rank + (asksReader(x) ? 0 : 10);
    const today = this.saved.day === this.today();
    const asking = needs.filter((x) => x.scope.kind === "account" && asksReader(x));
    const attention = new Set(asking.map((x) => x.scope.id)).size;
    return {
      ...d,
      needs: needs.sort((a, b) => order(a) - order(b)),
      accounts: { ...d.accounts, attention },
      review: {
        on,
        at: this.saved.at,
        calls: today ? this.saved.calls : 0,
        tokens: today ? this.saved.tokens : 0,
        error: this.error,
        capped: today && this.saved.calls >= MAX_CALLS,
        ignored,
        resolved,
      },
    };
  }

  /** Failures with what the AI made of its items and messages, the items marked resolved apart. */
  failures(d: FailuresData): FailuresData {
    const { on } = this.options.settings();
    const told = (a: Attention): Attention => ({ ...a, ...this.notes(troubleOf(a), on) });
    const marked = d.now.open.filter((a) => this.isResolved(troubleOf(a)));
    const causes = on
      ? d.causes.map((g) => ({
          ...g,
          messages: g.messages.map((m) => {
            const ai = this.saved.judged[errorsId(m.id)];
            return ai ? { ...m, ai: shownOf(ai) } : m;
          }),
        }))
      : d.causes;
    const now = Date.now();
    const acts = causes.flatMap((g) =>
      g.messages
        .filter(
          (m) =>
            m.ai?.verdict === "act" &&
            now - Date.parse(m.last) < DAY &&
            !this.isResolved({ id: errorsId(m.id), kind: "errors", last: m.last }, now),
        )
        .map((m) => ({ ...m, cause: g.cause })),
    );
    return {
      ...d,
      now: {
        ...d.now,
        open: d.now.open.filter((a) => !marked.includes(a)).map(told),
        marked: marked.map(told),
        ...(acts.length ? { told: acts } : {}),
      },
      causes,
    };
  }

  private told(x: NeedItem, on: boolean): NeedItem {
    return { ...x, ...this.notes(x, on) };
  }

  private notes(x: Trouble, on: boolean): Pick<NeedItem, "ai" | "again"> {
    const kept = on ? this.saved.judged[x.id] : undefined;
    const mark = this.saved.resolved[x.id];
    return {
      ...(kept && kept.sig === signatureOf(x) ? { ai: shownOf(kept) } : {}),
      ...(mark && Date.parse(x.last || "") > mark.at ? { again: true as const } : {}),
    };
  }

  private isResolved(x: Trouble, now = Date.now()): boolean {
    const mark = this.saved.resolved[x.id];
    if (!mark || mark.sig !== signatureOf(x)) return false;
    if (Date.parse(x.last || "") > mark.at) return false;
    return now - mark.at < (mark.sig || x.last || x.kind === "event" ? RESOLVED_FOR : DAY);
  }

  private isDue(x: NeedItem, now: number): boolean {
    const kept = this.saved.judged[x.id];
    if (!kept || kept.sig !== signatureOf(x)) return true;
    const age = now - kept.ms;
    if (age > WORSE_AFTER && failuresOf(x) > WORSE * kept.n + WORSE) return true;
    return age > STALE_MS && Date.parse(x.last || "") > kept.ms;
  }

  private today(now = Date.now()): string {
    return localDate(0, now, this.options.ledger().clock);
  }

  private async look(asked: boolean): Promise<void> {
    const { magpie } = this.options;
    const ledger = this.options.ledger();
    await ledger.freshen(TICK_MS, 20_000);
    if (!ledger.ready) return;
    const now = Date.now();
    this.nextAt = now + LOOK_MS;
    const { needs, incidents, accounts } = await reviewFacts(
      viewContext(magpie, ledger, new URLSearchParams("period=24h")),
    );
    const due = [...needs, ...incidents].filter((x) => !this.isResolved(x, now) && this.isDue(x, now));
    if (!due.length || (!asked && !due.some(pressing))) return;
    const s = this.saved;
    const day = this.today(now);
    if (s.day !== day) Object.assign(s, { day, calls: 0, tokens: 0 });
    if (s.calls >= MAX_CALLS) return;
    const { model: wanted } = this.options.settings();
    const model = pickDefaultModel(await magpie.models(), wanted);
    if (!model)
      throw new Error(t("No models are available in magpie. Enable at least one provider or model in magpie first."));
    const items = due.slice(0, MAX_ITEMS).map((x) => this.told(x, false));
    const at = localStamp(now, ledger.clock);
    const messages = judgeMessages(items, accounts, await currentNames(magpie), s.lang, at);
    s.calls++;
    const { byId, tokens } = await withLang(s.lang, () => judge(magpie, model, messages, items, at));
    s.tokens += tokens;
    s.at = at;
    for (const x of items) {
      const j = byId.get(x.id);
      if (j) s.judged[x.id] = { ...j, ms: now, sig: signatureOf(x), n: failuresOf(x) };
    }
    this.error = "";
    this.nextAt = now + ASKED_MS;
    this.changed();
  }

  private changed(): void {
    this.version++;
    const { file } = this.options;
    if (!file) return;
    const old = Date.now() - KEEP_FOR;
    for (const [id, x] of Object.entries(this.saved.judged)) if (x.ms < old) delete this.saved.judged[id];
    for (const [id, x] of Object.entries(this.saved.resolved)) if (x.at < old) delete this.saved.resolved[id];
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.saved), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (e) {
      debugLog("keep the automatic review", e);
    }
  }

  private load(): Saved {
    const fresh: Saved = { judged: {}, resolved: {}, day: "", calls: 0, tokens: 0, at: null, lang: "zh" };
    if (!this.options.file) return fresh;
    try {
      const saved = JSON.parse(fs.readFileSync(this.options.file, "utf8")) as Partial<Saved> | null;
      return { ...fresh, ...saved, judged: { ...saved?.judged }, resolved: { ...saved?.resolved } };
    } catch {
      return fresh;
    }
  }
}

const shownOf = ({ verdict, what, fix, at }: Kept): Judgement => ({ verdict, what, fix, at });
