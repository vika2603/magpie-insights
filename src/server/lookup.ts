// Readable names for upstream accounts and gateway keys: maps internal pins, emails and aliases from
// /v1/magpie/accounts (and the admin key list's accountNames) to display names, and a gateway key's
// id or name to both.
import { t } from "../shared/i18n.ts";
import type { RowTable } from "./ledger.ts";
import type { AccountRecord, AccountsResponse, GatewayKeysResponse } from "./magpie.ts";

export interface AccountInfo {
  /** `provider/id`, or a pin from accountNames. */
  pin: string;
  provider: string;
  id: string;
  /** User-set label when it differs from the email. */
  alias: string;
  email: string;
  /** Reference accepted by the magpie CLI: `provider/alias`, `provider/email` or `provider/id`. */
  cliName: string;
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
   * Rewrites an account reference from a key or group setting into its readable form. Handles
   * `@group`, `!@group` (group id → name via `groupName`), `provider/!account` and plain pins.
   */
  formatRef: (ref: unknown, groupName?: Map<string, string> | null) => string;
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
        human: "",
        display: v,
      });
  }
  for (const a of accList || []) {
    const provider = a.provider || "";
    const user = a.user || "";
    const label = a.label || "";
    const alias = label && label !== user ? label : "";
    const pin = a.pin || (provider && a.id ? `${provider}/${a.id}` : "");
    const cliName = provider ? `${provider}/${alias || user || a.id || ""}` : alias || user || a.id || "";
    const human = alias && user ? `${alias} (${user})` : alias || user || a.id || "";
    const info: AccountInfo = { pin, provider, id: a.id || "", alias, email: user, cliName, human, display: "" };
    if (pin) byPin.set(pin.toLowerCase(), info);
    if (provider && a.id) byPin.set(`${provider}/${a.id}`.toLowerCase(), info);
    if (provider && user) byUser.set(`${provider}/${user}`.toLowerCase(), info);
    if (provider && alias) byUser.set(`${provider}/${alias}`.toLowerCase(), info);
    if (user) byUser.set(user.toLowerCase(), info);
  }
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
      return info ? `${negMatch[1]}/!${info.alias || info.email || negMatch[2]}` : raw;
    }
    const info = byPin.get(raw.toLowerCase()) || byUser.get(raw.toLowerCase());
    if (info) return info.cliName || info.display || raw;
    return raw;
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
  return { byPin, byUser, formatRef, labelFor };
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
      ? magpie.accounts().catch((): AccountsResponse => ({ data: [] }))
      : Promise.resolve<AccountsResponse>({ data: [] }),
    magpie?.hasAdmin && magpie.gatewayKeys ? magpie.gatewayKeys().catch(() => null) : Promise.resolve(null),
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
    const gk = await magpie.gatewayKeys().catch(() => null);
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
