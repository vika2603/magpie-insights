// One ledger row as the assistant's request tools give it: every field an operator asks about when a request failed
// or was slow, with fields that are not set left out.

import type { AccountNames } from "../../shared/accountNames.ts";
import { accountForAi } from "../../shared/accountNames.ts";
import type { CauseId } from "../../shared/causes.ts";
import { CAUSE_IDS, CAUSES } from "../../shared/causes.ts";
import type { RecordKind } from "../../shared/constants.ts";
import { RECORD_MESSAGE_CHARS } from "../../shared/constants.ts";
import { onlyFilterValue, parseFilterValue } from "../../shared/filters.ts";
import { t } from "../../shared/i18n.ts";
import { maxOf } from "../ledger/rollup.ts";
import type { RowTable } from "../ledger.ts";
import { UNPRICED } from "../ledger.ts";
import { answeredByOther, DIMENSIONS, upKeyLabel } from "../stats.ts";
import { localStamp, maskKeys, round } from "../util.ts";
import { classify } from "../views/attention.ts";
import type { RowKeep } from "../views/requests.ts";
import { recordKind } from "../views/requests.ts";
import type { ToolArgs } from "./types.ts";

/** What each record kind means, for the tools' descriptions. */
export const KIND_MEANINGS =
  "kind: ok (answered), error (the request failed), retried (a failed try magpie handed on to another try; the request's outcome is the later row with the same routeId), canceled (the agent canceled it), rejected (refused by magpie before any upstream: a key's limit or scope, or no route)";

/** The failure causes the request tools name, as query_usage's failureCauses group failures, for their descriptions. */
export const CAUSE_MEANINGS = `cause (on every request that did not simply succeed), as query_usage's failureCauses group them: ${CAUSE_IDS.map((c) => `${c} (${CAUSES[c].label})`).join(", ")}. refused is a provider's safety filter refusing the request for its content; badRequest is a request the provider or client could not take as sent (too long for the model's context, too large, an image it could not read, parameters it does not accept)`;

/** Said whenever a listed row came from an agent session file. */
export const SESSION_FILE_NOTE =
  "Rows marked fromSessionFile were read afterwards from an agent's session files, not served by the gateway: status 0 and no account are normal for them and do not mean a failure.";

const str = (s: string): string | undefined => s || undefined;
const num = (n: number): number | undefined => n || undefined;

/** Row i of `tb` for the model; its error message cut to `messageChars`. */
export function requestRecord(
  tb: RowTable,
  i: number,
  names: AccountNames | null,
  messageChars = RECORD_MESSAGE_CHARS,
): Record<string, unknown> {
  const model = tb.model.at(i);
  const req = tb.req.at(i);
  const source = tb.source.at(i);
  const keyId = DIMENSIONS.callerKey.id(tb, i);
  const keyName = DIMENSIONS.callerKey.name(tb, i);
  const account = tb.account.at(i);
  const ms = tb.ms[i];
  const ttft = tb.ttft[i];
  const out = tb.out[i];
  // Output speed after the first token, as the latency figures reckon it.
  const tps = ms > ttft && out > 0 && ttft > 0 ? round(out / ((ms - ttft) / 1000), 1) : null;
  const unpriced = (tb.flags[i] & UNPRICED) !== 0;
  const kind = recordKind(tb, i);
  return {
    t: localStamp(tb.t[i], tb.clock),
    routeId: num(tb.routeId[i]),
    kind,
    ...(kind === "ok" ? {} : { cause: classify(tb, i) }),
    status: tb.status[i],
    ...(source === "log" ? { fromSessionFile: true } : {}),
    errorType: str(tb.errType.at(i)),
    message: str(maskKeys(tb.err.at(i)).slice(0, messageChars)),
    key: keyName,
    keyId: keyId !== keyName ? keyId : undefined,
    agent: str(tb.agentName.at(i) || tb.agent.at(i)),
    requested: req && req !== model ? req : undefined,
    model: str(model),
    answeredBy: answeredByOther(tb, i) ? tb.served.at(i) : undefined,
    provider: str(tb.provider.at(i)),
    account: account ? accountForAi(names, DIMENSIONS.account.id(tb, i), account) : undefined,
    upstreamKey: str(upKeyLabel(tb, i)),
    effort: str(tb.effort.at(i)),
    tier: str(tb.tier.at(i)),
    source: str(source),
    endpoint: str(tb.ep.at(i)),
    in: tb.in[i],
    out,
    cacheRead: tb.cr[i],
    cacheWrite: tb.cw[i],
    reasoning: num(tb.reasoning[i]),
    costUsd: unpriced ? null : round(tb.cost[i], 4),
    ...(unpriced ? { unpriced: true } : {}),
    ms,
    ttftMs: ttft,
    queuedMs: num(tb.queued[i]),
    tps: tps ?? undefined,
    tries: tb.tries[i] > 1 ? tb.tries[i] : undefined,
    stop: str(tb.stop.at(i)),
    session: str(tb.session.at(i)),
    folder: str(tb.folder(i)),
  };
}

/**
 * Characters of JSON an answer listing records may take: a page is cut to it here, rather than after, so that its
 * `nextOffset` is where the records the model reads end.
 */
const ANSWER_CHARS = 11500;

const size = (v: unknown): number => JSON.stringify(v)?.length ?? 0;

/** The first of `records` whose JSON fits in `room` characters. */
function firstFitting(records: readonly Record<string, unknown>[], room: number): Record<string, unknown>[] {
  const kept: Record<string, unknown>[] = [];
  for (const r of records) {
    room -= size(r) + 1;
    if (room < 0) break;
    kept.push(r);
  }
  return kept;
}

/**
 * The records that fit in one answer beside `rest` from `offset` on, with their messages cut to `shortChars` when that
 * keeps more of them, and where the next page starts; `total` is how many match.
 */
export function fitRecords(
  records: readonly Record<string, unknown>[],
  rest: unknown,
  { offset, total, shortChars = 300 }: { offset: number; total: number; shortChars?: number },
): { records: Record<string, unknown>[]; nextOffset: number | null; notes: string[] } {
  const notes: string[] = [];
  // Room for the notes this adds.
  const room = ANSWER_CHARS - size(rest) - 600;
  let kept = firstFitting(records, room);
  if (kept.length < records.length) {
    const short = records.map((r) =>
      typeof r.message === "string" && r.message.length > shortChars
        ? { ...r, message: `${r.message.slice(0, shortChars)}…` }
        : r,
    );
    const cut = firstFitting(short, room);
    if (cut.length > kept.length) {
      kept = cut;
      notes.push(
        `Error messages are cut to ${shortChars} characters to fit more records; ask for fewer records (limit) or one routeId to read a message whole.`,
      );
    }
  }
  const next = offset + kept.length;
  if (kept.length < records.length)
    notes.push(
      `Only ${kept.length} of the ${records.length} records asked for fit in one answer; continue with offset ${next}.`,
    );
  if (kept.some((r) => r.fromSessionFile)) notes.push(SESSION_FILE_NOTE);
  return { records: kept, nextOffset: next < total ? next : null, notes };
}

const KINDS: readonly RecordKind[] = ["ok", "error", "retried", "canceled", "rejected"];

/** A cause as the model may spell it, by its id or its lower-case form. */
const CAUSE_BY_NAME = new Map<string, CauseId>(CAUSE_IDS.map((c) => [c.toLowerCase(), c]));

/** The one cause the tools' `cause` argument selects; null when it selects several or leaves some out. */
export const causeNamed = (arg: unknown): CauseId | null =>
  CAUSE_BY_NAME.get(onlyFilterValue(Array.isArray(arg) ? arg.join(",") : arg).toLowerCase()) ?? null;

/** A kind as the model may spell it. */
const KIND_ALIASES: Record<string, RecordKind> = { cancelled: "canceled", failed: "error", failure: "error" };

/**
 * The condition of the request tools' `kind`, `cause`, `minMs`, `minTtftMs` and `routeId` on rows; null when they set
 * none. Throws naming the accepted kinds or causes for an unknown one.
 */
export function recordKeep(args: ToolArgs): RowKeep | null {
  const conds: RowKeep[] = [];
  const kinds = parseFilterValue(Array.isArray(args.kind) ? args.kind.join(",") : args.kind);
  if (kinds) {
    const named = kinds.values.map((v) => KIND_ALIASES[v.toLowerCase()] || v.toLowerCase());
    const unknown = named.filter((v) => !(KINDS as readonly string[]).includes(v));
    if (unknown.length)
      throw new Error(
        t("Unknown kind: {kinds}. Use {values}", { kinds: unknown.join(", "), values: KINDS.join(", ") }),
      );
    const set = new Set(named);
    const pass = (tb: RowTable, i: number): boolean => set.has(recordKind(tb, i)) !== kinds.exclude;
    // A rollup entry's rows share their class, so its kind is theirs.
    conds.push({ row: pass, entry: (tb, i) => (pass(tb, i) ? 1 : 0) });
  }
  const causes = parseFilterValue(Array.isArray(args.cause) ? args.cause.join(",") : args.cause);
  if (causes) {
    const named = causes.values.map((v) => CAUSE_BY_NAME.get(v.toLowerCase()) || v);
    const unknown = named.filter((v) => !CAUSE_BY_NAME.has(v.toLowerCase()));
    if (unknown.length)
      throw new Error(
        t("Unknown cause: {causes}. Use {values}", { causes: unknown.join(", "), values: CAUSE_IDS.join(", ") }),
      );
    const set = new Set(named);
    // Only requests that did not simply succeed have a cause; ! leaves some of those out.
    const pass = (tb: RowTable, i: number): boolean =>
      recordKind(tb, i) !== "ok" && set.has(classify(tb, i)) !== causes.exclude;
    // A rollup entry's rows share their class, status and message, so its cause is theirs.
    conds.push({ row: pass, entry: (tb, i) => (pass(tb, i) ? 1 : 0) });
  }
  const atLeast = (v: unknown, col: "ms" | "ttft"): void => {
    const min = Number(v);
    if (!Number.isFinite(min) || min <= 0) return;
    conds.push({
      row: (tb, i) => tb[col][i] >= min,
      entry: (tb, i) => (maxOf(tb, i, col) >= min ? 2 : 0),
    });
  };
  atLeast(args.minMs, "ms");
  atLeast(args.minTtftMs, "ttft");
  const routeId = Number(args.routeId);
  if (args.routeId !== undefined && args.routeId !== "" && Number.isFinite(routeId) && routeId > 0) {
    // An entry's number columns are its rows' sums, so its rows' route ids are known only from its day's segment.
    conds.push({ row: (tb, i) => tb.routeId[i] === routeId, entry: () => 2 });
  }
  if (!conds.length) return null;
  return {
    row: (tb, i) => conds.every((c) => c.row(tb, i)),
    entry: (tb, i) => {
      let some: 0 | 1 | 2 = 1;
      for (const c of conds) {
        const v = c.entry(tb, i);
        if (v === 0) return 0;
        if (v === 2) some = 2;
      }
      return some;
    },
  };
}
