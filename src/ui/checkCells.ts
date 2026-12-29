// The results of the model checks as cells: a model, a way of asking it and an account.
import type { AccountToCheck, Check, ChecksAnswer, ModelToCheck, Way } from "../shared/fingerprint";
import { accountLabel, accountTip } from "./accountNames";

export interface Column extends Way {
  model: ModelToCheck;
}

export interface Cell extends Column {
  key: string;
  account: AccountToCheck;
  check?: Check;
}

export const canAsk = ({ model, fast }: Column, pin: string): boolean =>
  Boolean(model.asked[pin]) && (!fast || model.fast.includes(pin));

export const keyOf = ({ model, effort, fast }: Column): string => `${model.model}|${effort}|${fast}`;

export const nameOf = (a: AccountToCheck): string => accountLabel(a.account, a.name, true);
export const tipOf = (a: AccountToCheck): string => `${a.provider} · ${accountTip(a.account, a.name, true)}`;

/** The cells apart where no account has a model of the others: those of GPT and of Claude accounts, say. */
export function blocksOf(cells: readonly Cell[]): Cell[][] {
  const blocks: Cell[][] = [];
  for (const cell of cells) {
    const near = blocks.filter((b) => b.some((x) => x.account === cell.account || x.model === cell.model));
    const [first = [], ...rest] = near;
    if (!near.length) blocks.push(first);
    first.push(...rest.flat(), cell);
    for (const b of rest) blocks.splice(blocks.indexOf(b), 1);
  }
  return blocks.map((b) => cells.filter((x) => b.includes(x)));
}

/** The cells of checks made before, whose model or account may be gone since. */
export function cellsOf(checks: readonly Check[], { models, accounts }: ChecksAnswer): Cell[] {
  const modelOf = new Map(models.map((m) => [m.model, m]));
  const accountOf = new Map(accounts.map((a) => [a.pin, a]));
  return checks.map((check) => {
    const { model: id, account: pin, effort, fast = false, owner } = check;
    const model = modelOf.get(id) ?? { model: id, asked: {}, efforts: [], fast: [], known: {}, uses: 0 };
    const account = accountOf.get(pin) ?? {
      pin,
      provider: owner?.provider ?? "",
      asks: "",
      account: owner?.id ?? pin,
      name: owner?.name ?? pin,
      on: false,
      served: false,
    };
    modelOf.set(id, model);
    accountOf.set(pin, account);
    return { key: `${keyOf({ model, effort, fast })}|${pin}`, model, effort, fast, account, check };
  });
}
