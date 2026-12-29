// How much each model was used lately, so that the checks offer first the models that matter to the reader.
import { DAY } from "../../shared/constants.ts";
import { spelled } from "../../shared/fingerprint.ts";
import type { Ledger } from "../ledger.ts";
import { group, select } from "../stats.ts";

const DAYS = 30;

/** Requests of the last 30 days by the model that answered, in the spelling of `spelled`. */
export function modelUses(ledger: Ledger): Map<string, number> {
  const now = Date.now();
  const win = { start: now - DAYS * DAY, end: now };
  const uses = new Map<string, number>();
  for (const { id, stat } of group(select(ledger.rowsFor([win]), win), "model")) {
    const model = spelled(id);
    if (model) uses.set(model, (uses.get(model) ?? 0) + stat.tries);
  }
  return uses;
}
