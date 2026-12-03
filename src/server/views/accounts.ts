// Accounts and limits: each upstream account's use in the period, which gateway keys consume it,
// its state (active, disabled, removed, cooling down, errors in the last hour), and the burn curve
// and projected fill-up of its tightest quota window. Also the gateway keys with their spend.
import type { LedgerRow } from "../ledger.ts";
import type { AccountRecord, QuotaEntry, QuotaHistoryPoint } from "../magpie.ts";
import { DIMENSIONS, group, isFailed, isRejected, select, total } from "../stats.ts";
import { activeCooldowns, localStamp } from "../util.ts";
import {
  cleanMessage,
  fetchAccounts,
  fetchQuotaHistory,
  fetchTrace,
  gatewayKeys,
  HOUR,
  pace,
  quotaBurn,
} from "./common.ts";
import { filtersOf } from "./filter.ts";
import type { AccountKeyRow, AccountQuota, AccountRow, AccountsData, IdleKey, ViewContext } from "./types.ts";

const MAX_KEYS_PER_ACCOUNT = 6;

/** Accounts are matched across magpie's endpoints by provider and user (email or label), case-insensitively. */
const accountKey = (provider: string | undefined, user: string | undefined): string =>
  `${provider}/${String(user || "")}`.toLowerCase();

interface Health {
  calls: number;
  errors: number;
  err: string;
}

/** Attempts and failures per account in the last hour; local rejections are not the account's. */
function recentHealth(rows: readonly LedgerRow[], now: number): Map<string, Health> {
  const health = new Map<string, Health>();
  for (const r of select(rows, { start: now - HOUR, end: now + 1 })) {
    const id = DIMENSIONS.account.id(r);
    if (!id || isRejected(r)) continue;
    let h = health.get(id);
    if (!h) {
      h = { calls: 0, errors: 0, err: "" };
      health.set(id, h);
    }
    h.calls++;
    if (isFailed(r)) {
      h.errors++;
      if (r.err) h.err = cleanMessage(r.err);
    }
  }
  return health;
}

export async function accounts(ctx: ViewContext): Promise<AccountsData> {
  const { magpie, ledger, ui, win } = ctx;
  const all = ledger.all();
  const others = filtersOf(ui);
  delete others.callerKey;
  const rows = select(all, win, others);
  const [q, accList, histList, trace, gk] = await Promise.all([
    magpie.quotas().catch(() => ({ data: [] as QuotaEntry[] })),
    fetchAccounts(magpie),
    fetchQuotaHistory(magpie),
    fetchTrace(magpie),
    gatewayKeys(magpie),
  ]);
  const now = Date.now();

  // Trace cooldowns are keyed `provider@user`.
  const lifted = new Map<string, string>();
  for (const [k, until] of Object.entries(activeCooldowns(trace?.lifted, now))) {
    const idx = k.indexOf("@");
    if (idx > 0) lifted.set(accountKey(k.slice(0, idx), k.slice(idx + 1)), until);
  }
  // One account may appear in several quota entries; their windows are merged.
  const quotas = new Map<string, QuotaEntry & { windows: NonNullable<QuotaEntry["windows"]> }>();
  for (const x of q.data || []) {
    const k = accountKey(x.provider, x.user);
    const prev = quotas.get(k);
    if (prev) {
      prev.windows.push(...(x.windows || []));
      prev.balance ||= x.balance;
      continue;
    }
    quotas.set(k, { ...x, windows: [...(x.windows || [])] });
  }
  const hasAccList = accList !== null;
  const accMeta = new Map<string, AccountRecord>();
  for (const a of accList || []) {
    if (a.user) accMeta.set(accountKey(a.provider, a.user), a);
    if (a.label) accMeta.set(accountKey(a.provider, a.label), a);
  }
  const history = new Map<string, Map<string, QuotaHistoryPoint[]>>();
  for (const x of histList) {
    const k = accountKey(x.provider, x.user);
    const lines = history.get(k) || new Map<string, QuotaHistoryPoint[]>();
    for (const l of x.lines || []) lines.set(l.name, l.points || []);
    history.set(k, lines);
  }
  const health = recentHealth(all, now);

  const quotaOf = (
    k: string,
    qt: QuotaEntry | undefined,
    meta: AccountRecord | undefined,
    hasUser = true,
  ): AccountQuota => {
    // Sorted in place: `windows` is returned tightest first and `top` is its first element.
    const windows = (qt?.windows || []).map((w) => pace(w, now)).sort((a, b) => b.used - a.used);
    const top = windows[0] || null;
    if (top) {
      const burn = quotaBurn(history.get(k)?.get(top.name), top.resetsAt, now);
      if (burn) {
        top.curve = burn.curve;
        top.etaAt = burn.etaAt;
      }
    }
    let state: AccountQuota["state"] = "";
    if (hasAccList && hasUser) {
      if (!meta) state = "removed";
      else state = meta.on === false ? "disabled" : "active";
    }
    const alias = qt?.alias || (meta?.label && meta.label !== meta.user ? meta.label : "");
    const pin = meta?.pin || (meta?.provider && meta?.id ? `${meta.provider}/${meta.id}` : "");
    return {
      quota: top,
      windows,
      windowCount: windows.length,
      plan: qt?.plan || meta?.plan || "",
      balance: qt?.balance || "",
      state,
      alias,
      pin,
      cooldownUntil: lifted.get(k) || null,
    };
  };
  const healthOf = (id: string) => {
    const h = health.get(id);
    return { recentErrors: h?.errors || 0, recentCalls: h?.calls || 0, recentErr: h?.err || "" };
  };

  // With filters other than provider and account, accounts without matching use are left out.
  const narrowed = Boolean(
    ui.callerKey || ui.model || ui.agent || ui.effort || ui.access || ui.status || ui.endpoint || ui.stop || ui.session,
  );
  const seen = new Set<string>();
  const out: AccountRow[] = [];
  for (const a of group(rows, "account", "callerKey")) {
    if (!a.id) continue;
    const provider = a.id.slice(0, a.id.indexOf("/"));
    const k = accountKey(provider, a.name);
    seen.add(k);
    const byKey = (a.sub || []).filter((x) => x.stat.calls > 0);
    const s = ui.callerKey ? byKey.find((x) => x.id === ui.callerKey)?.stat : a.stat;
    if (!s || (narrowed && !s.calls)) continue;
    out.push({
      id: a.id,
      provider,
      providerName: a.extra || provider,
      account: a.name,
      ...quotaOf(k, quotas.get(k), accMeta.get(k)),
      ...s,
      ...healthOf(a.id),
      byKey: byKey.slice(0, MAX_KEYS_PER_ACCOUNT).map((x) => ({
        id: x.id,
        name: x.name,
        cost: x.stat.cost,
        calls: x.stat.calls,
        share: a.stat.cost ? x.stat.cost / a.stat.cost : 0,
      })),
      moreKeys: Math.max(0, byKey.length - MAX_KEYS_PER_ACCOUNT),
    });
  }
  // Accounts with a quota but no use in the period.
  if (!narrowed) {
    for (const [k, qt] of quotas) {
      if (
        seen.has(k) ||
        (ui.provider && qt.provider !== ui.provider) ||
        (ui.account && accountKey(qt.provider, qt.user) !== ui.account.toLowerCase())
      )
        continue;
      seen.add(k);
      const id = `${qt.provider}/${qt.user || ""}`;
      out.push({
        id,
        provider: qt.provider,
        providerName: qt.name || qt.provider,
        account: qt.user || "",
        ...quotaOf(k, qt, accMeta.get(k), Boolean(qt.user)),
        ...total([]),
        ...healthOf(id),
        byKey: [],
        moreKeys: 0,
      });
    }
  }
  out.sort((a, b) => b.cost - a.cost || a.providerName.localeCompare(b.providerName));

  const perKey = new Map(group(select(all, win, filtersOf(ui)), "callerKey").map((x) => [x.id, x.stat]));
  const keys: AccountKeyRow[] | null = gk.keys
    ? gk.keys
        .map((k) => ({ ...k, periodCost: perKey.get(k.id)?.cost || 0, periodCalls: perKey.get(k.id)?.calls || 0 }))
        .sort((a, b) => b.periodCost - a.periodCost || a.name.localeCompare(b.name))
    : null;

  // Keys without calls in the period: their latest call in the ledger (local rejections excluded)
  // and their latest rejection. One pass over the ledger; it is in ascending time order, so later
  // rows overwrite earlier ones.
  const idleKeys = keys ? keys.filter((k) => !k.periodCalls) : [];
  const lastCallByKey = new Map<string, number>();
  const lastRejectedByKey = new Map<string, number>();
  if (idleKeys.length) {
    const ids = new Set(idleKeys.map((k) => k.id));
    for (const r of all) {
      if (!ids.has(r.key)) continue;
      (isRejected(r) ? lastRejectedByKey : lastCallByKey).set(r.key, r.t);
    }
  }
  const idle: IdleKey[] = idleKeys.map((k) => {
    const last = lastCallByKey.get(k.id) || null;
    const lastRejected = lastRejectedByKey.get(k.id) || null;
    return {
      id: k.id,
      name: k.name,
      masked: k.masked,
      off: k.off,
      last: last ? localStamp(last) : null,
      lastRejected: lastRejected && (!last || lastRejected > last) ? localStamp(lastRejected) : null,
    };
  });
  return { accounts: out, keys, keysError: gk.error, hasAdmin: magpie.hasAdmin, idle };
}
