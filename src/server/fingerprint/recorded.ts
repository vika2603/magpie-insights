// What magpie recorded of a check's requests: the other models and the tiers the upstream itself named.
import timers from "node:timers/promises";
import { HOUR } from "../../shared/constants.ts";
import type { Recorded } from "../../shared/fingerprint.ts";
import type { Ledger } from "../ledger.ts";
import { answeredByOther, DIMENSIONS, isFailed, select } from "../stats.ts";

const TRIES = 3;
const WAIT_MS = 1000;

/** Of the requests under `sessions` since then; undefined when none is recorded. */
export async function recordedOf(
  ledger: Pick<Ledger, "poll" | "rowsFor">,
  sessions: ReadonlySet<string>,
  since: number,
  account: string,
): Promise<Recorded | undefined> {
  let found = new Set<string>();
  let told: Recorded | undefined;
  for (let n = 0; n < TRIES && found.size < sessions.size; n++) {
    if (n) await timers.setTimeout(WAIT_MS);
    await ledger.poll();
    found = new Set();
    told = undefined;
    // An hour either way, as the clock of a remote magpie may differ.
    const win = { start: since - HOUR, end: Date.now() + HOUR };
    const { tb, idx } = select(ledger.rowsFor([win]), win);
    for (let k = 0; k < idx.length; k++) {
      const i = idx[k];
      const session = tb.session.at(i);
      if (!sessions.has(session)) continue;
      found.add(session);
      if (tb.canceled[i] || tb.handedOn[i] || isFailed(tb, i)) continue;
      told ??= { requests: 0, others: {}, tiers: {}, elsewhere: 0 };
      told.requests += 1;
      const tier = tb.tier.at(i);
      if (tier) told.tiers[tier] = (told.tiers[tier] ?? 0) + 1;
      if (answeredByOther(tb, i)) {
        const served = tb.served.at(i);
        told.others[served] = (told.others[served] ?? 0) + 1;
      }
      if (account && DIMENSIONS.account.id(tb, i).toLowerCase() !== account.toLowerCase()) told.elsewhere += 1;
    }
  }
  return told;
}
