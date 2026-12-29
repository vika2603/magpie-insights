// How each provider has answered lately, whatever the page's range: every try sent to it counts, so one that failed
// before another account answered is a failure of its own.
import { DAY } from "../../shared/constants.ts";
import type { ProviderHealth } from "../../shared/views.ts";
import type { LedgerReader } from "../ledger.ts";
import { CANCELED } from "../ledger.ts";
import { DIMENSIONS, eachRow, isFailed, isProbe, isRejected } from "../stats.ts";

const HEALTH_DAYS = 7;
/** The latest tries shown one by one. */
const RECENT = 60;

export function providerHealth(ledger: LedgerReader, now: number): ProviderHealth[] {
  const all = new Map<string, ProviderHealth & { waits: number[] }>();
  eachRow(ledger, { start: now - HEALTH_DAYS * DAY, end: now }, {}, (tb, i) => {
    // Neither magpie's own calls nor what the caller gave up tells anything of the provider.
    if (isProbe(tb, i) || isRejected(tb, i) || tb.flags[i] & CANCELED) return;
    const provider = DIMENSIONS.provider.id(tb, i);
    if (!provider) return;
    let h = all.get(provider);
    if (!h) {
      h = {
        provider,
        name: DIMENSIONS.provider.name(tb, i),
        tries: 0,
        ok: 0,
        ttft: null,
        lastOk: 0,
        recent: [],
        waits: [],
      };
      all.set(provider, h);
    }
    const ok = !isFailed(tb, i);
    h.tries += 1;
    h.recent.push([tb.t[i], ok ? 1 : 0]);
    if (h.recent.length > RECENT) h.recent.shift();
    if (!ok) return;
    h.ok += 1;
    h.lastOk = tb.t[i];
    if (tb.ttft[i] > 0) h.waits.push(tb.ttft[i]);
  });
  return [...all.values()].map(({ waits, ...h }) => {
    waits.sort((a, b) => a - b);
    return { ...h, ttft: waits[Math.floor(waits.length / 2)] ?? null };
  });
}
