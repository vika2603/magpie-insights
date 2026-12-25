// What a range without requests says: before magpie's first request no other range or filter has any either.
import { t } from "../shared/i18n";
import type { LedgerStatus } from "../shared/types";

export function noRequestsText(ledger: LedgerStatus | undefined): { title: string; hint: string } {
  if (ledger?.ready && !ledger.rows)
    return {
      title: t("No requests yet"),
      hint: t("Send one through magpie from any agent, and its usage shows here."),
    };
  return { title: t("No requests in this time range"), hint: t("Pick a longer range or clear the filters.") };
}
