// What went wrong or changed on magpie in the last day besides the needs-you items, for the AI to judge (review.ts):
// each wording of failures, and events that may be a fault.
import { CAUSES, type CauseId } from "../../shared/causes.ts";
import { DAY, REVIEW_CHAT } from "../../shared/constants.ts";
import type { HubEvent, HubEventKind, NeedFailures, NeedItem } from "../../shared/hub.ts";
import { errorsId } from "../../shared/review.ts";
import { chatSession } from "../../shared/session.ts";
import type { RowTable } from "../ledger.ts";
import { DIMENSIONS, isRejected, isUsage } from "../stats.ts";
import { localStamp } from "../util.ts";
import { messageId } from "./anomalies.ts";
import { classify } from "./attention.ts";
import { cleanMessage, isAnomaly } from "./common.ts";

const MAX_ERRORS = 12;
/** Tries another account answered in place of are worth a judgement from this many on. */
const MANY_RESCUED = 5;
/** Names of accounts, keys and models an item carries. */
const MAX_NAMES = 3;
/** Causes that are nobody's fault: the caller gave up, or a limit the reader set did its work. */
const EXPECTED: readonly CauseId[] = ["canceled", "yourLimits"];
const EVENT_KINDS: readonly HubEventKind[] = ["answeredByOther", "keyLimitHit"];

interface Group extends NeedFailures {
  cause: CauseId;
  provider: string;
  first: number;
  last: number;
}

const addName = (list: { id: string; name: string }[], id: string, name: string): void => {
  if (id && list.length < MAX_NAMES && !list.some((x) => x.id === id)) list.push({ id, name });
};

/** The last day's failures by wording, those that ended the most requests first. */
export function errorItems(tb: RowTable, open: readonly NeedItem[], now: number): NeedItem[] {
  const covered = new Set(open.map((x) => x.cause));
  const own = chatSession(REVIEW_CHAT);
  const groups = new Map<string, Group>();
  /** Requests each provider answered after the row read, as rows are read newest first. */
  const answered = new Map<string, number>();
  for (let i = tb.n - 1; i >= tb.lowerBound(now - DAY); i--) {
    const provider = tb.provider.at(i);
    if (!isAnomaly(tb, i)) {
      if (isUsage(tb, i)) answered.set(provider, (answered.get(provider) ?? 0) + tb.weight(i));
      continue;
    }
    if (tb.t[i] > now || tb.session.at(i) === own) continue;
    const cause = classify(tb, i);
    if (EXPECTED.includes(cause) || (CAUSES[cause].advice === "fix" && covered.has(cause))) continue;
    const msg = messageId(tb, i, cause);
    let g = groups.get(msg);
    if (!g) {
      g = {
        cause,
        provider: tb.providerName.at(i) || provider,
        msg,
        message: cleanMessage(tb.err.at(i)),
        status: tb.status[i],
        failed: 0,
        rescued: 0,
        accounts: [],
        keys: [],
        models: [],
        answeredAfter: answered.get(provider) ?? 0,
        first: tb.t[i],
        last: tb.t[i],
      };
      groups.set(msg, g);
    }
    g.first = tb.t[i];
    if (tb.handedOn[i] && !isRejected(tb, i)) g.rescued++;
    else g.failed++;
    addName(g.accounts, DIMENSIONS.account.id(tb, i), DIMENSIONS.account.name(tb, i));
    addName(g.keys, DIMENSIONS.callerKey.id(tb, i), DIMENSIONS.callerKey.name(tb, i));
    addName(g.models, tb.model.at(i), tb.model.at(i));
  }
  return [...groups.values()]
    .filter((g) => g.failed > 0 || g.rescued >= MANY_RESCUED)
    .sort((a, b) => b.failed - a.failed || b.rescued - a.rescued || b.last - a.last)
    .slice(0, MAX_ERRORS)
    .map(({ cause, provider, first, last, ...failures }) => ({
      id: errorsId(failures.msg ?? ""),
      kind: "errors",
      rank: 6,
      level: "warn",
      scope: { kind: "provider", id: provider, name: provider, provider: "" },
      cause,
      failures,
      ongoing: false,
      first: localStamp(first, tb.clock),
      last: localStamp(last, tb.clock),
    }));
}

/** The last day's events that may be a fault, one for each account, key or model they are about. */
export function eventItems(events: readonly HubEvent[], open: readonly NeedItem[], now: number): NeedItem[] {
  const out = new Map<string, NeedItem>();
  for (const event of events) {
    if (!EVENT_KINDS.includes(event.kind) || Date.parse(event.at) < now - DAY) continue;
    if (open.some((x) => x.scope.kind === event.scope.kind && x.scope.id === event.scope.id)) continue;
    const id = `event|${event.kind}|${event.scope.id}|${event.served ?? ""}`;
    if (!out.has(id))
      out.set(id, { id, kind: "event", rank: 6, level: "warn", scope: event.scope, event, ongoing: false });
  }
  return [...out.values()];
}
