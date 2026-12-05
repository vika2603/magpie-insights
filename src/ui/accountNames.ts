// How the page names an upstream account: by the alias magpie has for it (shared/accountNames.ts), from the names the
// shown page state carries, with the account's own name in the tooltip. Rows and addresses keep the account's id.
import { type AccountNames, accountName, accountTitle } from "../shared/accountNames";

let names: AccountNames | undefined;

/** Takes the names of the page state on screen; page navigation calls it with each state it shows. */
export function setAccountNames(next: AccountNames | undefined): void {
  names = next;
}

/** The names the page has, for the shared texts that name accounts. */
export const pageNames = (): AccountNames | undefined => names;

/** The account's name as shown: its alias, else `raw`. `beside` where its provider shows next to it. */
export const accountLabel = (id: string, raw: string, beside = false): string => accountName(names, id, raw, beside);

/** The account's tooltip: the name shown, and its own name when an alias shows. */
export const accountTip = (id: string, raw: string, beside = false): string => accountTitle(names, id, raw, beside);

/** The tooltip of a gateway key's accounts shown by name: the references magpie's CLI takes, where any differs. */
export const scopeTip = (k: { accounts: string[]; accountRefs: string[] }): string | undefined =>
  k.accountRefs.some((r, i) => r !== k.accounts[i]) ? k.accountRefs.join(", ") : undefined;

/** A value of dimension `dim` as the page names it: an account by its alias, anything else by its name. */
export const dimName = (dim: string, x: { id: string; name: string }, beside = false): string =>
  dim === "account" ? accountLabel(x.id, x.name, beside) : x.name;

/** A value's tooltip on dimension `dim`: an account's also gives its own name. */
export const dimTip = (dim: string, x: { id: string; name: string }, beside = false): string =>
  dim === "account" ? accountTip(x.id, x.name, beside) : x.name;
