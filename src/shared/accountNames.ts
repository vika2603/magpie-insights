// Names of upstream accounts. magpie's user can give an account an alias, often to keep its email off the screen; an
// account is named by its alias where it has one and by its own name (an email, a user name, an upstream key's name)
// otherwise. Rows, filters and addresses keep the account's id (provider/user, the account dimension's id), so an alias
// can change without breaking a filter or a link. The service works the names out from magpie's account list
// (server/lookup.ts accountNames) and sends them once per version with the page state.

/** The names of an account that magpie has an alias for, or whose name another account shares. */
export interface AccountAlias {
  /** The name where the account's provider shows beside it. */
  name: string;
  /** The name where nothing else tells it apart, when it differs from `name`: another account has the same name. */
  alone?: string;
  /** A reference magpie's CLI and the AI's tools accept: provider/alias, else provider/id or provider/user. */
  ref: string;
}

export interface AccountNames {
  /** Changes only with the names; the page sends it back (`nv`) to have them left out while they are the same. */
  version: string;
  /** By account id in lower case. Accounts magpie has no alias for and no other account shares a name with are absent. */
  byId: Record<string, AccountAlias>;
}

export function aliasOf(names: AccountNames | null | undefined, id: string): AccountAlias | undefined {
  return id ? names?.byId[id.toLowerCase()] : undefined;
}

/** The account's name as shown: its alias, else `raw`. `beside` when its provider shows next to it. */
export function accountName(names: AccountNames | null | undefined, id: string, raw: string, beside = false): string {
  const a = aliasOf(names, id);
  if (!a) return raw;
  return beside ? a.name : a.alone || a.name;
}

/** A tooltip for the account: its shown name, and its own name when that is not what shows. */
export function accountTitle(names: AccountNames | null | undefined, id: string, raw: string, beside = false): string {
  const shown = accountName(names, id, raw, beside);
  return shown === raw || !raw || shown.startsWith(`${raw} · `) ? shown : `${shown} · ${raw}`;
}

/** The account as the AI reads it: its shown name, and a reference it can act on when the name is an alias. */
export function accountForAi(names: AccountNames | null | undefined, id: string, raw: string): string {
  const a = aliasOf(names, id);
  if (!a || a.name === raw) return raw;
  return `${a.alone || a.name} (${a.ref})`;
}

/**
 * An account of the Accounts view as the AI reads it (accountForAi); one this has no name for, such as an upstream
 * key, by its label beside its own name.
 */
export function listedForAi(
  names: AccountNames | null | undefined,
  a: { id: string; account: string; alias: string },
): string {
  const named = accountForAi(names, a.id, a.account);
  if (named !== a.account) return named;
  return a.alias && a.alias !== a.account ? `${a.alias} (${a.account})` : a.account;
}
