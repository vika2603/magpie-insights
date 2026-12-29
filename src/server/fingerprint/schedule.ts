// The check that runs by itself, once the reader set how often, and the alert when a model an account answers with
// changed since the check before.
import { HOUR } from "../../shared/constants.ts";
import {
  AUTO_ROUNDS,
  type Check,
  EVERY_HOURS,
  likeOf,
  type ScheduledCheck,
  sameWay,
  type ToCheck,
} from "../../shared/fingerprint.ts";
import { currentLang, type Lang, msg, t } from "../../shared/i18n.ts";
import { normalizeUrl } from "../config.ts";
import { withLang } from "../lang.ts";
import { TextError } from "../magpie.ts";
import { safeErrorMessage } from "../util.ts";
import { type Alert, type AlertTo, canNotify, sendAlert } from "./alert.ts";

/** The wait after a check that could not begin. */
const AGAIN_MS = HOUR;
/** WeCom takes 2,048 bytes and Discord 2,000 characters. */
const MAX_LINES = 12;

export interface KeptSchedule extends AlertTo {
  what: ToCheck;
  everyHours: number;
  lang: Lang;
  nextAt: string;
  lastAt?: string;
  error?: string;
}

const verdictOf = (c: Check | undefined) => {
  const verdict = c?.reading?.verdict;
  return verdict === "match" || verdict === "differs" ? verdict : undefined;
};

/** The checks that came to another verdict than the last before them, of `before`, newest first, that came to one. */
export function changesOf(checks: readonly Check[], before: readonly Check[]): Check[] {
  return checks.filter((c) => {
    const same = (b: Check) =>
      b.detector === c.detector && b.model === c.model && b.account === c.account && sameWay(b, c);
    const was = verdictOf(before.find((b) => same(b) && verdictOf(b)));
    const now = verdictOf(c);
    return now === "differs" ? was !== "differs" : now === "match" && was === "differs";
  });
}

export function alertOf(changes: readonly Check[]): Alert {
  const all = changes.map((c) => {
    const who = c.owner ? `${c.owner.provider} · ${c.owner.name}` : c.account;
    const like = likeOf(c);
    return verdictOf(c) === "differs"
      ? t("{who}: {model} answers like {like}", { who, model: c.model, like })
      : t("{who}: {model} fits again", { who, model: c.model });
  });
  const n = changes.filter((c) => verdictOf(c) === "differs").length;
  const title = n
    ? t("Model checks: {n} {n:does|do} not fit", { n })
    : t("Model checks: {n} {n:fits|fit} again", { n: changes.length });
  const lines = [...new Set(all)];
  const more = lines.length - MAX_LINES;
  return {
    title,
    text: [...lines.slice(0, MAX_LINES), ...(more > 0 ? [t("and {n} more", { n: more })] : [])].join("\n"),
  };
}

/** An address without what lets others send to it. */
function hidden(webhook: string): string {
  return webhook && `${new URL(webhook).origin}/…${webhook.slice(-4)}`;
}

export class Schedule {
  private readonly run: (what: ToCheck) => Promise<{ checks: Check[]; before: Check[] }>;
  private readonly save: () => void;
  private readonly send: typeof sendAlert;
  kept: KeptSchedule | undefined;
  private busy = false;

  constructor({
    kept,
    run,
    save,
    send = sendAlert,
  }: {
    kept?: KeptSchedule;
    run: Schedule["run"];
    save: () => void;
    send?: typeof sendAlert;
  }) {
    this.kept = kept;
    this.run = run;
    this.save = save;
    this.send = send;
  }

  view(): ScheduledCheck | null {
    if (!this.kept) return null;
    const { what, everyHours, notify, webhook, nextAt, lastAt = null, error = "" } = this.kept;
    return {
      everyHours,
      models: what.targets.map((x) => x.model),
      accounts: new Set(what.targets.flatMap((x) => x.accounts)).size,
      notify,
      webhook: hidden(webhook),
      nextAt,
      lastAt,
      error,
    };
  }

  /** `webhook` as the reader left it: the hidden form of the one kept stands for that. */
  private to({ notify, webhook }: AlertTo): AlertTo {
    const given = webhook.trim();
    const had = this.kept?.webhook ?? "";
    return { notify: notify && canNotify, webhook: given && given === hidden(had) ? had : normalizeUrl(given) };
  }

  set(what: ToCheck, everyHours: number, to: AlertTo): void {
    if (!EVERY_HOURS.includes(everyHours)) throw new TextError(msg("Choose how often to check"), {}, 400);
    if (!what.targets.some((x) => x.accounts.length))
      throw new TextError(msg("Choose at least one account that has the model"), {}, 400);
    this.kept = {
      what: { ...what, rounds: AUTO_ROUNDS, scheduled: true },
      everyHours,
      ...this.to(to),
      lang: currentLang(),
      nextAt: new Date(Date.now() + everyHours * HOUR).toISOString(),
      ...(this.kept?.lastAt ? { lastAt: this.kept.lastAt } : {}),
    };
    this.save();
  }

  clear(): void {
    this.kept = undefined;
    this.save();
  }

  async test(to: AlertTo): Promise<void> {
    const { notify, webhook } = this.to(to);
    if (!notify && !webhook) throw new TextError(msg("Choose where alerts go"), {}, 400);
    await this.send({ title: t("Model checks"), text: t("Alerts arrive here.") }, { notify, webhook });
  }

  /** Runs the check when it is time; one that came due while this computer slept runs once. */
  async tick(): Promise<void> {
    const due = this.kept;
    if (!due || this.busy || Date.now() < Date.parse(due.nextAt)) return;
    this.busy = true;
    const after = (ms: number) => new Date(Date.now() + ms).toISOString();
    due.nextAt = after(due.everyHours * HOUR);
    delete due.error;
    await withLang(due.lang, async () => {
      let began = false;
      try {
        const { checks, before } = await this.run(due.what);
        began = true;
        due.lastAt = after(0);
        const changes = changesOf(checks, before);
        if (changes.length) await this.send(alertOf(changes), due);
      } catch (e) {
        due.error = safeErrorMessage(e);
        if (!began) due.nextAt = after(AGAIN_MS);
      } finally {
        this.busy = false;
        this.save();
      }
    });
  }
}
