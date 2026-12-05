// Readable names for upstream accounts and gateway keys: maps internal pins, emails and aliases from
// /v1/magpie/accounts (and the admin key list's accountNames) to display names, and a gateway key's
// id or name to both.
import crypto from "node:crypto";

import { type AccountAlias, type AccountNames, accountName } from "../shared/accountNames.ts";
import { t } from "../shared/i18n.ts";
import type { RowTable } from "./ledger.ts";
import type { AccountRecord, AccountsResponse, GatewayKeysResponse } from "./magpie.ts";
import { debugFallback } from "./util.ts";

/** An account's alias: its label where that is set, not blank, and differs from its user. */
const aliasIn = (a: AccountRecord): string => {
  const label = (a.label || "").trim();
  return label && label !== (a.user || "") ? label : "";
};

const refsMemo = new WeakMap<readonly AccountRecord[], Map<string, string>>();

/**
 * The reference magpie's CLI takes for each signed-in account of the list, by `provider/user` in lower case:
 * `provider/alias` where no other account of the provider goes by that alias or has it as its user; else
 * `provider/id` for an account with an alias, so that the reference does not write its email, or one whose user
 * another account goes by; else `provider/user`.
 */
function cliRefs(list: readonly AccountRecord[]): Map<string, string> {
  const memo = refsMemo.get(list);
  if (memo) return memo;
  const uses = new Map<string, number>();
  for (const a of list) {
    for (const x of new Set([a.user || "", aliasIn(a)])) {
      const k = `${a.provider || ""}/${x}`.toLowerCase();
      if (x) uses.set(k, (uses.get(k) || 0) + 1);
    }
  }
  const out = new Map<string, string>();
  for (const a of list) {
    const provider = a.provider || "";
    const user = a.user || "";
    if (a.kind === "key" || !provider || !user) continue;
    const alias = aliasIn(a);
    const sole = (x: string) => Boolean(x) && uses.get(`${provider}/${x}`.toLowerCase()) === 1;
    let ref = `${provider}/${user}`;
    if (sole(alias)) ref = `${provider}/${alias}`;
    else if (a.id && (alias || !sole(user))) ref = `${provider}/${a.id}`;
    out.set(`${provider}/${user}`.toLowerCase(), ref);
  }
  refsMemo.set(list, out);
  return out;
}

/**
 * Tags that tell apart accounts of one provider that would show the same name, without writing an email whole: the
 * shortest start of each user's local part, 3 characters or more and shorter than that part, that no other begins
 * with; else the first part of each domain, where they all differ; else each account's place in the list.
 */
function twinTags(users: readonly string[]): string[] {
  const locals = users.map((u) => u.split("@")[0]);
  const starts = locals.map((local, i) => {
    for (let n = 3; n < local.length; n++) {
      const start = local.slice(0, n).toLowerCase();
      if (!locals.some((o, j) => j !== i && o.toLowerCase().startsWith(start))) return `${local.slice(0, n)}…`;
    }
    return "";
  });
  if (starts.every(Boolean)) return starts;
  const domains = users.map((u) => (u.includes("@") ? u.slice(u.indexOf("@") + 1).split(".")[0] : ""));
  if (domains.every(Boolean) && new Set(domains.map((d) => d.toLowerCase())).size === domains.length)
    return domains.map((d) => `@${d}`);
  return users.map((_, i) => String(i + 1));
}

/** A signed-in account of magpie's list as accountNames() reads it. */
interface Named {
  provider: string;
  providerName: string;
  user: string;
  alias: string;
  /** The alias, else the user. */
  shown: string;
}

const namesMemo = new WeakMap<readonly AccountRecord[], AccountNames>();

/**
 * The names the page shows for magpie's accounts (src/shared/accountNames.ts): a signed-in account's alias, which is
 * its label where that differs from its user. Two accounts that would show the same name are told apart: by a tag
 * (twinTags) where they share a provider, and where nothing else shows beside them, by their provider. Upstream API
 * keys are named by their label already (RowTable.keyLabel) and are left out.
 */
export function accountNames(list: readonly AccountRecord[] | null | undefined): AccountNames {
  const memo = list ? namesMemo.get(list) : undefined;
  if (memo) return memo;
  const refs = cliRefs(list || []);
  const groups = new Map<string, Named[]>();
  for (const a of list || []) {
    const provider = a.provider || "";
    const user = a.user || "";
    if (a.kind === "key" || !provider || !user) continue;
    const alias = aliasIn(a);
    const named = { provider, providerName: a.providerName || provider, user, alias, shown: alias || user };
    const k = named.shown.toLowerCase();
    const group = groups.get(k);
    if (group) group.push(named);
    else groups.set(k, [named]);
  }
  const byId: Record<string, AccountAlias> = {};
  for (const group of groups.values()) {
    if (group.length === 1 && !group[0].alias) continue;
    const byProvider = new Map<string, Named[]>();
    for (const a of group) byProvider.set(a.provider, [...(byProvider.get(a.provider) || []), a]);
    for (const twins of byProvider.values()) {
      const tags = twins.length > 1 ? twinTags(twins.map((b) => b.user)) : [];
      twins.forEach((a, i) => {
        const id = `${a.provider}/${a.user}`.toLowerCase();
        const name = tags[i] ? `${a.shown} · ${tags[i]}` : a.shown;
        const entry: AccountAlias = { name, ref: refs.get(id) || `${a.provider}/${a.user}` };
        if (twins.length < group.length) entry.alone = `${name} · ${a.providerName}`;
        byId[id] = entry;
      });
    }
  }
  const version = crypto.createHash("sha256").update(JSON.stringify(byId)).digest("hex").slice(0, 16);
  const out = { version, byId };
  if (list) namesMemo.set(list, out);
  return out;
}

/** The parts of the magpie client account names are read through; tests may pass a stub without `latest`. */
export interface NamesSource {
  accounts?: () => Promise<AccountsResponse>;
  latest?: <T>(source: "accounts") => T | undefined;
}

/**
 * The names of magpie's accounts by its account list as last read, without waiting for magpie once it has answered:
 * until then, and while it cannot be reached, accounts keep their own names, and a later call has the aliases.
 */
export async function currentNames(magpie: NamesSource | null | undefined): Promise<AccountNames> {
  const latest = latestNames(magpie);
  if (latest) return latest;
  const res = magpie?.accounts
    ? await magpie.accounts().catch(debugFallback("read magpie's accounts for their names", null))
    : null;
  return accountNames(res?.data);
}

/** currentNames without waiting: null from a client that keeps no answers, as a test's stub may be. */
export function latestNames(magpie: NamesSource | null | undefined): AccountNames | null {
  return typeof magpie?.latest === "function" ? accountNames(magpie.latest<AccountsResponse>("accounts")?.data) : null;
}

/** An account the ledger's rows have: its id, as the account dimension gives it, and its own name. */
export interface SeenAccount {
  id: string;
  name: string;
}

/** An account a name may stand for. */
interface RefTarget {
  id: string;
  /** Its entry in a list of candidates: by alias and reference, never by an email; "" to leave it out. */
  listed: string;
}

/** Candidates an error lists at most. */
const LISTED_ACCOUNTS = 30;

export interface AccountRefs {
  /** The account dimension's id of the account `ref` names; throws, naming the candidates, for none or several. */
  resolve: (ref: string) => string;
}

/**
 * Reads an account as the AI's tools may name it into the account dimension's id (provider/user, or
 * provider/fingerprint for an upstream key), which the ledger's rows and the page's filters take. An account is named
 * by that id, by provider/alias, provider/<magpie's account id> or its pin, by the reference the tools give or the
 * name the page shows (accountForAi's "name (ref)" or either part), or by a bare alias or user that only it has.
 * `seen` adds the accounts of the ledger, which magpie's list may lack, and gives the id as the rows spell it.
 * `isId` takes a name of no account known here as an id as it is, such as one of an account long gone.
 */
export function accountRefs(
  list: readonly AccountRecord[] | null | undefined,
  seen: readonly SeenAccount[] = [],
  isId: (v: string) => boolean = () => false,
): AccountRefs {
  const names = accountNames(list);
  const refs = cliRefs(list || []);
  const byId = new Map<string, RefTarget>();
  const byName = new Map<string, Set<RefTarget>>();
  const nameAs = (target: RefTarget, forms: (string | undefined)[]) => {
    for (const f of forms) {
      const k = (f || "").trim().toLowerCase();
      if (!k) continue;
      const set = byName.get(k);
      if (set) set.add(target);
      else byName.set(k, new Set([target]));
    }
  };
  for (const a of list || []) {
    const provider = a.provider || "";
    const key = a.kind === "key";
    const own = key ? a.id || "" : a.user || "";
    if (!provider || !own) continue;
    const id = `${provider}/${own}`;
    const alias = key ? (a.label || "").trim() : aliasIn(a);
    const shown = key ? undefined : names.byId[id.toLowerCase()];
    const ref = key ? "" : refs.get(id.toLowerCase()) || "";
    const byAccountId = a.id ? `${provider}/${a.id}` : "";
    let listed = byAccountId;
    if (key) listed = alias ? `${alias} (${id})` : id;
    else if (alias) {
      // The reference falls back to the user where the account has no id of magpie's.
      const safeRef = ref.toLowerCase() === id.toLowerCase() ? byAccountId : ref;
      listed = safeRef ? `${shown?.alone || shown?.name || alias} (${safeRef})` : "";
    }
    const target = { id, listed };
    byId.set(id.toLowerCase(), target);
    nameAs(target, [
      id,
      a.pin,
      byAccountId,
      alias,
      alias && `${provider}/${alias}`,
      shown?.name,
      shown?.alone,
      ref,
      key ? "" : own,
    ]);
  }
  for (const s of seen) {
    if (!s.id) continue;
    const known = byId.get(s.id.toLowerCase());
    if (known) {
      known.id = s.id;
      continue;
    }
    const provider = s.id.slice(0, Math.max(0, s.id.indexOf("/")));
    const target = { id: s.id, listed: s.id.includes("@") ? "" : s.id };
    byId.set(s.id.toLowerCase(), target);
    nameAs(target, [s.id, s.name, provider && s.name && `${provider}/${s.name}`]);
  }

  const find = (v: string): RefTarget[] => {
    const k = v.trim().toLowerCase();
    const exact = byId.get(k);
    return exact ? [exact] : [...(byName.get(k) || [])];
  };
  const listOf = (targets: RefTarget[]): string => {
    const shown = targets.map((x) => x.listed).filter(Boolean);
    const more = shown.length > LISTED_ACCOUNTS ? ", …" : "";
    return shown.length ? shown.slice(0, LISTED_ACCOUNTS).join(", ") + more : "—";
  };
  return {
    resolve(asked: string): string {
      let hits = find(asked);
      const both = hits.length ? null : /^(.*\S)\s*\((.+)\)$/.exec(asked.trim());
      if (both) {
        hits = find(both[2]);
        if (!hits.length) hits = find(both[1]);
      }
      if (hits.length === 1) return hits[0].id;
      if (hits.length > 1)
        throw new Error(
          t('"{name}" names {n} accounts: {accounts}. Give the reference of one of them.', {
            name: asked,
            n: hits.length,
            accounts: listOf(hits),
          }),
        );
      if (isId(asked.trim())) return asked.trim();
      const all = [...byId.values()];
      const slash = asked.indexOf("/");
      const provider = slash > 0 ? asked.slice(0, slash + 1).toLowerCase() : "";
      const same = provider ? all.filter((x) => x.id.toLowerCase().startsWith(provider)) : [];
      throw new Error(
        t(
          'No account is named "{name}". Name one by its alias, its reference or its id as pivot_usage gives it: {accounts}',
          {
            name: asked,
            accounts: listOf(same.length ? same : all),
          },
        ),
      );
    },
  };
}

export interface AccountInfo {
  /** `provider/id`, or a pin from accountNames. */
  pin: string;
  provider: string;
  id: string;
  /** User-set label when it differs from the email. */
  alias: string;
  email: string;
  /** Reference accepted by the magpie CLI: `provider/alias`, `provider/email` or `provider/id` (cliRefs). */
  cliName: string;
  /** The name the page shows for the account, as beside its provider (shared/accountNames.ts). */
  name: string;
  /** `alias (email)`, or whichever of them exists. */
  human: string;
  /** Display name from accountNames; empty for accounts from /v1/magpie/accounts. */
  display: string;
}

export interface AccountLookup {
  /** Keyed by lowercased pin or `provider/id`. */
  byPin: Map<string, AccountInfo>;
  /** Keyed by lowercased `provider/email`, `provider/alias` or email. */
  byUser: Map<string, AccountInfo>;
  /**
   * Rewrites an account reference from a key or group setting into its readable form: an account by the name the page
   * shows (`provider/name`). Handles `@group`, `!@group` (group id → name via `groupName`), `provider/!account` and
   * plain pins.
   */
  formatRef: (ref: unknown, groupName?: Map<string, string> | null) => string;
  /** The reference magpie's CLI takes for an account of a key or group setting; a group as formatRef names it. */
  cliRef: (ref: unknown, groupName?: Map<string, string> | null) => string;
  /**
   * `alias (email)` for an account; `labelFor(ref)` also accepts `provider@user` as used by trace
   * cooldowns. Returns the input when the account is unknown.
   */
  labelFor: (provider: unknown, userOrPin?: unknown) => string;
}

export function buildAccountLookup(
  accList: AccountRecord[] | null = [],
  extraNames: Record<string, string> | null = {},
): AccountLookup {
  const byPin = new Map<string, AccountInfo>();
  const byUser = new Map<string, AccountInfo>();
  for (const [k, v] of Object.entries(extraNames || {})) {
    if (k && v)
      byPin.set(k.toLowerCase(), {
        pin: k,
        provider: "",
        id: "",
        alias: "",
        email: "",
        cliName: "",
        name: "",
        human: "",
        display: v,
      });
  }
  const names = accountNames(accList);
  const refs = cliRefs(accList || []);
  const aliases: [string, AccountInfo][] = [];
  for (const a of accList || []) {
    const provider = a.provider || "";
    const user = a.user || "";
    const alias = aliasIn(a);
    const pin = a.pin || (provider && a.id ? `${provider}/${a.id}` : "");
    const id = `${provider}/${user}`.toLowerCase();
    const signedIn = a.kind !== "key" && Boolean(provider && user);
    const own = alias || user || a.id || "";
    const cliName = (signedIn && refs.get(id)) || (provider ? `${provider}/${own}` : own);
    const name = signedIn ? accountName(names, id, own, true) : own;
    const human = alias && user ? `${alias} (${user})` : own;
    const info: AccountInfo = { pin, provider, id: a.id || "", alias, email: user, cliName, name, human, display: "" };
    if (pin) byPin.set(pin.toLowerCase(), info);
    if (provider && a.id) byPin.set(`${provider}/${a.id}`.toLowerCase(), info);
    if (provider && user) byUser.set(id, info);
    if (provider && alias) aliases.push([`${provider}/${alias}`.toLowerCase(), info]);
    if (user) byUser.set(user.toLowerCase(), info);
  }
  // An alias names an account only where no account has it as its user.
  for (const [k, info] of aliases) if (!byUser.has(k)) byUser.set(k, info);
  const formatRef = (ref: unknown, groupName: Map<string, string> | null = null): string => {
    const raw = String(ref || "").trim();
    if (!raw) return "";
    if (raw.startsWith("!@")) {
      const gid = raw.slice(2);
      return `!@${groupName?.get(gid) || gid}`;
    }
    if (raw.startsWith("@")) {
      const gid = raw.slice(1);
      return `@${groupName?.get(gid) || gid}`;
    }
    const negMatch = raw.match(/^([^/]+)\/!(.+)$/);
    if (negMatch) {
      const key = `${negMatch[1]}/${negMatch[2]}`.toLowerCase();
      const info = byPin.get(key) || byUser.get(key);
      return info ? `${negMatch[1]}/!${info.name || negMatch[2]}` : raw;
    }
    const info = byPin.get(raw.toLowerCase()) || byUser.get(raw.toLowerCase());
    if (info) return info.provider ? `${info.provider}/${info.name}` : info.display || raw;
    return raw;
  };
  const cliRef = (ref: unknown, groupName: Map<string, string> | null = null): string => {
    const raw = String(ref || "").trim();
    if (raw.startsWith("@") || raw.startsWith("!@")) return formatRef(raw, groupName);
    const negMatch = raw.match(/^([^/]+)\/!(.+)$/);
    const key = (negMatch ? `${negMatch[1]}/${negMatch[2]}` : raw).toLowerCase();
    const info = byPin.get(key) || byUser.get(key);
    if (!info?.cliName) return raw;
    return negMatch ? info.cliName.replace("/", "/!") : info.cliName;
  };
  const labelFor = (provider: unknown, userOrPin?: unknown): string => {
    const u = String(userOrPin === undefined ? provider || "" : userOrPin || "").trim();
    if (!u) return "";
    const p = userOrPin === undefined ? "" : String(provider || "").trim();
    const candidates = p ? [`${p}/${u}`.toLowerCase(), u.toLowerCase()] : [u.toLowerCase()];
    if (u.includes("@")) {
      const idx = u.indexOf("@");
      const maybeP = u.slice(0, idx);
      const rest = u.slice(idx + 1);
      if (maybeP && rest) candidates.push(`${maybeP}/${rest}`.toLowerCase(), rest.toLowerCase());
    }
    for (const c of candidates) {
      const info = byPin.get(c) || byUser.get(c);
      if (info?.human) return info.human;
    }
    return u;
  };
  return { byPin, byUser, formatRef, cliRef, labelFor };
}

/**
 * An account of magpie's trace, named by `ref` (its user, its id or its upstream key's fingerprint), as the page and
 * the AI name it: its own name, which is its user, an upstream key's label or, for an account magpie's list lacks, the
 * reference as the trace writes it (`written`); and its id, as the account dimension gives it.
 */
export function traceAccount(
  lookup: AccountLookup | null,
  provider: string,
  ref: string,
  written = ref,
): { account: string; accountId: string } {
  const key = `${provider}/${ref}`.toLowerCase();
  const info = lookup?.byPin.get(key) || lookup?.byUser.get(key);
  return {
    account: info ? info.email || info.alias || ref : written,
    accountId: ref ? `${provider}/${info?.email || ref}` : "",
  };
}

/** The parts of the magpie client the lookup needs; tests may pass a stub without some methods. */
export interface LookupSource {
  hasAdmin?: boolean;
  accounts?: () => Promise<AccountsResponse>;
  gatewayKeys?: () => Promise<GatewayKeysResponse>;
}

/** Builds the lookup from magpie's account list and, with an admin key, the key list's accountNames. */
export async function loadLookup(magpie: LookupSource | null | undefined): Promise<AccountLookup> {
  const [accRes, gk] = await Promise.all([
    magpie?.accounts
      ? magpie.accounts().catch(debugFallback<AccountsResponse>("read magpie's accounts", { data: [] }))
      : Promise.resolve<AccountsResponse>({ data: [] }),
    magpie?.hasAdmin && magpie.gatewayKeys
      ? magpie.gatewayKeys().catch(debugFallback("read the gateway keys", null))
      : Promise.resolve(null),
  ]);
  return buildAccountLookup(accRes?.data || [], gk?.accountNames || {});
}

export interface ResolvedKey {
  id: string;
  name: string;
}

/**
 * Resolves a gateway key id or name to its id and name: the admin key list first, then the newest
 * ledger row with that key. Unknown references are returned unchanged.
 */
export async function resolveKey(
  keyRef: unknown,
  magpie: LookupSource | null | undefined,
  ledger: { rows: RowTable } | null = null,
): Promise<ResolvedKey> {
  const ref = String(keyRef || "").trim();
  if (!ref) throw new Error(t("Missing gateway key ID"));
  const lower = ref.toLowerCase();
  if (magpie?.hasAdmin && magpie.gatewayKeys) {
    const gk = await magpie.gatewayKeys().catch(debugFallback("read the gateway keys", null));
    const hit = (gk?.keys || []).find(
      (k) => k.id === ref || k.name === ref || String(k.name || "").toLowerCase() === lower,
    );
    if (hit) return { id: hit.id, name: hit.name || hit.id };
  }
  if (ledger) {
    const tb = ledger.rows;
    for (let i = tb.n - 1; i >= 0; i--) {
      const key = tb.key.at(i);
      if (!key) continue;
      const name = tb.keyName.at(i);
      if (key === ref || (name && (name === ref || name.toLowerCase() === lower)))
        return { id: key, name: name || key };
    }
  }
  return { id: ref, name: ref };
}
