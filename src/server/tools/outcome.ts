// What the traffic a change is about came to since it ran, beside as long a time before it. It reads the ledger only, so
// a card can show it hours later without a request of a model.
import { DAY } from "../../shared/constants.ts";
import type { ChangeTraffic, TrafficFigures } from "../../shared/types.ts";
import type { LedgerReader, RowTable } from "../ledger.ts";
import { isFailed, isProbe, isRejected, isRequest, isUsage } from "../stats.ts";
import type { ImpactQuery } from "./impact.ts";

/** The longest time after a change that is compared. */
const LONGEST = 7 * DAY;

/** Whether a row is of the traffic a change is about: its keys', the model's it changes, or the provider's. */
function trafficOf(q: ImpactQuery, tb: RowTable): (i: number) => boolean {
  if (q.kind === "asked") {
    const model = q.model.toLowerCase();
    return (i) => tb.req.at(i).toLowerCase() === model;
  }
  if (q.kind === "provider") {
    const id = tb.provider.index.get(q.provider);
    return (i) => tb.provider.ids[i] === id;
  }
  const keys = new Set((q.kind === "accounts" ? q.keys : [q.key]).map((k) => tb.key.index.get(k)));
  return (i) => keys.has(tb.key.ids[i]);
}

function figuresOf(tb: RowTable, isOurs: (i: number) => boolean, start: number, end: number): TrafficFigures {
  const out: TrafficFigures = { requests: 0, failed: 0, blocked: 0, cost: 0 };
  for (let i = tb.lowerBound(start), to = tb.lowerBound(end); i < to; i++) {
    if (isProbe(tb, i) || !isOurs(i)) continue;
    const n = tb.weight(i);
    if (isRejected(tb, i)) out.blocked += n;
    if (isUsage(tb, i)) out.cost += tb.cost[i];
    if (!isRequest(tb, i)) continue;
    out.requests += n;
    if (isFailed(tb, i)) out.failed += n;
  }
  return out;
}

/**
 * The traffic `q` is about from `at`, when the change ran, to `until`, when it was undone or now; and that of as long a
 * time whole days earlier, which so has the same hours of the day.
 */
export function trafficSince(
  q: ImpactQuery,
  ledger: Pick<LedgerReader, "rowsFor" | "oldest">,
  at: number,
  until: number,
): ChangeTraffic {
  const spanMs = Math.max(0, Math.min(until - at, LONGEST));
  const days = Math.max(1, Math.ceil(spanMs / DAY));
  const then = at - days * DAY;
  const tb = ledger.rowsFor([
    { start: then, end: then + spanMs },
    { start: at, end: at + spanMs },
  ]);
  const isOurs = trafficOf(q, tb);
  return {
    spanMs,
    daysEarlier: days,
    after: figuresOf(tb, isOurs, at, at + spanMs),
    before: Date.parse(ledger.oldest) <= then ? figuresOf(tb, isOurs, then, then + spanMs) : null,
  };
}
