// The accounts of a run that are asked no more, and why: one that refuses is not asked again and again.
import { msg } from "../../shared/i18n.ts";
import { ApiError, TextError } from "../magpie.ts";
import { safeErrorMessage } from "../util.ts";

/** Questions of a run the upstream may flag before its account is left alone. */
const MAX_FLAGGED = 3;
/** Failures in a row, over all of an account's checks. */
const MAX_FAILING = 6;
const FLAGGED = /invalid[_ ]prompt|cyber_policy|\bflagged (?:as|for)\b|request blocked/i;
const SPENT = /usage limit|hit your .{0,20}limit|limit reached|insufficient_quota|credit balance|out of credits?/i;

export const statusOf = (e: unknown): number => (e instanceof ApiError || e instanceof TextError ? e.status : 0);

export class Refusals {
  /** By account, or by account and model where only the model is refused. */
  private readonly refused = new Map<string, unknown>();
  private readonly flagged = new Map<string, number>();
  private readonly failing = new Map<string, number>();

  of(account: string, model: string): unknown {
    return this.refused.get(account) ?? this.refused.get(`${account}|${model}`);
  }

  answered(account: string): void {
    this.failing.delete(account);
  }

  /** Notes a failed request; whether its question may be asked again. */
  note(account: string, model: string, e: unknown): boolean {
    const status = statusOf(e);
    const text = safeErrorMessage(e);
    const count = (of: Map<string, number>): number => {
      const n = (of.get(account) ?? 0) + 1;
      of.set(account, n);
      return n;
    };
    if (FLAGGED.test(text)) {
      if (count(this.flagged) >= MAX_FLAGGED)
        this.refused.set(account, new TextError(msg("Upstream keeps refusing the questions"), {}, 403));
      return false;
    }
    if (status === 401) this.refused.set(account, new TextError(msg("Signed out: sign in to it again"), {}, 401));
    else if (status === 402 || (status !== 429 && SPENT.test(text)))
      this.refused.set(account, new TextError(msg("Usage limit reached"), {}, 402));
    else if (status === 403 || status === 404) this.refused.set(`${account}|${model}`, e);
    else if (status !== 400 && count(this.failing) >= MAX_FAILING) this.refused.set(account, e);
    return this.of(account, model) === undefined;
  }
}
