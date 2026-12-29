// Accounts and limits: each upstream account's use in the period, which gateway keys, agents and models
// consume it, its state (active, disabled, removed, cooling down, recent errors, limit hits), and its
// quota windows with their pace, burn curve, fill-up forecast and the list-price value of the cycle.
// Traffic served through an upstream API key is listed under the key, as the account dimension names
// it, usually without a quota. Also the gateway keys with their spend and budget forecasts.
//
// What does not depend on the range or the filters comes from the account states (accountState.ts), which the hub
// reads too; this view adds the range's figures to them.
import { HOUR } from "../../shared/constants.ts";
import { filterMatcher } from "../../shared/filters.ts";
import type { TimeWindow } from "../../shared/types.ts";
import type { Rows } from "../stats.ts";
import { DIMENSIONS, filterRows, group, isProbe, isRejected, isUsage, select, total } from "../stats.ts";
import { debugFallback, localStamp, safeErrorMessage } from "../util.ts";
import {
  type AccountNow,
  type AccountState,
  accountStates,
  keyServedCounts,
  lastBy,
  lastHourOf,
  NO_HISTORY,
  NO_QUOTAS,
  rowNow,
  rowQuotaKey,
} from "./accountState.ts";
import { previousWindow } from "./baseline.ts";
import { fetchAccounts, fetchQuotaHistory, fetchTrace, gatewayKeys } from "./common.ts";
import { filtersOf } from "./filter.ts";
import { providerHealth } from "./health.ts";
import type { AccountKeyRow, AccountKeyShare, AccountRow, AccountsData, IdleKey, ViewContext } from "./types.ts";

const MAX_KEYS_PER_ACCOUNT = 6;
const MAX_PARTS = 5;

const shares = (rows: Rows, dim: "callerKey" | "agent" | "model", base: number): AccountKeyShare[] =>
  group(rows, dim)
    .filter((x) => x.stat.tries > 0)
    .map((x) => ({
      id: x.id,
      name: x.name,
      cost: x.stat.cost,
      calls: x.stat.calls,
      share: base ? x.stat.cost / base : 0,
    }));

export async function accounts(ctx: ViewContext): Promise<AccountsData> {
  const { magpie, ledger, ui, win, clock } = ctx;
  let quotaError = "";
  const [q, accList, history, trace, gk] = await Promise.all([
    magpie.quotas().catch((e: unknown) => {
      quotaError = safeErrorMessage(e, "no answer");
      return debugFallback("read magpie's quotas", { data: NO_QUOTAS })(e);
    }),
    fetchAccounts(magpie),
    fetchQuotaHistory(magpie),
    fetchTrace(magpie, ledger),
    gatewayKeys(magpie),
  ]);
  const now = Date.now();
  const healthEnd = Math.min(now, win.end);
  const prevWin = previousWindow(ui, win, clock, now);
  // Rows are read after the awaits, as a merge meanwhile may move them, and readied once for the states' spans and
  // this view's (see accountStates).
  const own: TimeWindow[] = [win, ...(prevWin ? [prevWin] : []), { start: healthEnd - HOUR, end: healthEnd }];
  const st = accountStates(
    ledger,
    { quotas: q.data ?? NO_QUOTAS, accList, history: history.length ? history : NO_HISTORY, trace },
    now,
    own,
  );
  const tb = ledger.rowsFor([...st.spans, ...own]);
  const others = filtersOf(ui);
  delete others.callerKey;
  const rows = select(tb, win, others);
  // An account's errors are those of the range's last hour: the states' while the range goes on to now.
  const ended = now - healthEnd >= 60000 ? lastHourOf(ledger, tb, healthEnd) : null;
  const nowOf = (s: AccountState): AccountNow => {
    const row = rowNow(s);
    return ended ? { ...row, ...ended(s.usageKey) } : row;
  };

  // With filters other than provider and account, accounts without matching use are left out.
  const narrowed = Object.keys(filtersOf(ui)).some((f) => f !== "provider" && f !== "account");
  const keyPass = filterMatcher(ui.callerKey);
  const providerPass = filterMatcher(ui.provider);
  // Quota entries name the account as magpie spells it, so it is compared without case.
  const accountPass = filterMatcher(ui.account, true);
  const prevCost = prevWin
    ? new Map(group(select(tb, prevWin, filtersOf(ui)), "account").map((x) => [x.id, x.stat.cost]))
    : null;
  const prevCostOf = (id: string) => (prevCost ? prevCost.get(id) || 0 : null);
  const byAccount = new Map<string, number[]>();
  for (let k = 0; k < rows.idx.length; k++) {
    const i = rows.idx[k];
    const id = isUsage(tb, i) ? DIMENSIONS.account.id(tb, i) : "";
    if (!id) continue;
    const list = byAccount.get(id);
    if (list) list.push(i);
    else byAccount.set(id, [i]);
  }
  const servedPerProvider = keyServedCounts(
    tb,
    [...byAccount.values()].map((list) => list[0]),
  );

  const seen = new Set<string>();
  const out: AccountRow[] = [];
  for (const [id, list] of byAccount) {
    const sample = list[0];
    const accRows: Rows = { tb, idx: list };
    const k = rowQuotaKey(tb, sample, id, servedPerProvider);
    const accStat = total(accRows);
    const byKey = shares(accRows, "callerKey", accStat.cost);
    const s = keyPass ? total(filterRows(accRows, (tb, i) => keyPass(DIMENSIONS.callerKey.id(tb, i)))) : accStat;
    if (narrowed && !s.tries) continue;
    seen.add(k);
    seen.add(id);
    out.push({
      ...nowOf(st.stateOfRow(tb, sample, id, k)),
      ...s,
      prevCost: prevCostOf(id),
      byKey: byKey.slice(0, MAX_KEYS_PER_ACCOUNT),
      moreKeys: Math.max(0, byKey.length - MAX_KEYS_PER_ACCOUNT),
      byAgent: shares(accRows, "agent", accStat.cost).slice(0, MAX_PARTS),
      byModel: shares(accRows, "model", accStat.cost).slice(0, MAX_PARTS),
    });
  }
  // Accounts without use in the period, whether or not they were used today.
  if (!narrowed) {
    for (const s of [...st.quotaListed, ...st.itemListed, ...st.otherListed]) {
      if (
        seen.has(s.quotaKey) ||
        seen.has(s.id) ||
        (providerPass && !providerPass(s.provider)) ||
        (accountPass && !accountPass(s.id))
      )
        continue;
      seen.add(s.quotaKey);
      seen.add(s.id);
      out.push({
        ...nowOf(s),
        ...total({ tb, idx: [] }),
        prevCost: prevCostOf(s.id),
        byKey: [],
        moreKeys: 0,
        byAgent: [],
        byModel: [],
      });
    }
  }
  out.sort((a, b) => b.cost - a.cost || a.providerName.localeCompare(b.providerName));
  const listed = new Set(out.map((x) => x.provider));
  const health = providerHealth(ledger, now).filter((h) => listed.has(h.provider));

  const perKey = new Map(group(select(tb, win, filtersOf(ui)), "callerKey").map((x) => [x.id, x.stat]));
  const keys: AccountKeyRow[] | null =
    st
      .keyStates(gk)
      ?.map((k) => ({ ...k, periodCost: perKey.get(k.id)?.cost || 0, periodCalls: perKey.get(k.id)?.calls || 0 }))
      .sort((a, b) => b.periodCost - a.periodCost || a.name.localeCompare(b.name)) ?? null;

  // Keys without calls in the period: their latest call in the ledger (local rejections excluded)
  // and their latest rejection; magpie's own calls are neither.
  const idleKeys = keys ? keys.filter((k) => !perKey.get(k.id)?.tries) : [];
  let lastCallByKey: ReadonlyMap<string, number> = new Map();
  let lastRejectedByKey: ReadonlyMap<string, number> = new Map();
  if (idleKeys.length) {
    const callerKey = (i: number): string => tb.key.at(i);
    lastCallByKey = lastBy(ledger, "accounts.lastCall", callerKey, isUsage);
    lastRejectedByKey = lastBy(
      ledger,
      "accounts.lastRejected",
      callerKey,
      (t, i) => isRejected(t, i) && !isProbe(t, i),
    );
  }
  const idle: IdleKey[] = idleKeys.map((k) => {
    const last = lastCallByKey.get(k.id) || null;
    const lastRejected = lastRejectedByKey.get(k.id) || null;
    return {
      id: k.id,
      name: k.name,
      masked: k.masked,
      off: k.off,
      last: last ? localStamp(last, clock) : null,
      lastRejected: lastRejected && (!last || lastRejected > last) ? localStamp(lastRejected, clock) : null,
    };
  });
  // The verdict is on all of a provider's accounts and everything they served, so other filters leave it out.
  const pools = narrowed || ui.account ? [] : st.pools();
  return {
    accounts: out,
    quotaError,
    pools: providerPass ? pools.filter((p) => providerPass(p.provider)) : pools,
    health,
    keys,
    keysError: gk.error,
    hasAdmin: magpie.hasAdmin,
    idle,
  };
}
