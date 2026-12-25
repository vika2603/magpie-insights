// How Overview words its items and events: accounts by alias, magpie's names in the page's language, short times.
import { t } from "../shared/i18n";
import { pageNames } from "./accountNames";
import { fmtClock, quotaWindowName } from "./format";

/** "08:12" for a time today, "Yesterday 20:53", else "12-03 13:18", in the reader's zone as fmtClock writes it. */
export function stampOf(iso: string | null | undefined, now = Date.now()): string {
  const full = fmtClock(iso);
  if (!full) return "";
  const day = (ms: number) => fmtClock(new Date(ms).toISOString()).slice(0, 5);
  if (full.startsWith(day(now))) return full.slice(6);
  if (full.startsWith(day(now - 86400000))) return `${t("Yesterday")} ${full.slice(6)}`;
  return full;
}

/** A gateway key limit's period inside a sentence: "weekly", "total". */
function limitPeriod(p: string): string {
  const words: Record<string, string> = {
    day: t("daily@@key limit period"),
    week: t("weekly@@key limit period"),
    month: t("monthly@@key limit period"),
    total: t("total@@key limit period"),
  };
  return words[p] || p;
}

export const textOptions = () => ({
  names: pageNames(),
  windowName: quotaWindowName,
  periodName: limitPeriod,
  clock: (iso: string | null | undefined) => stampOf(iso),
});
