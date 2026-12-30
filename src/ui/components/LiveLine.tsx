// What is known of a reply under way: how long it has run, about how much it has written, and how fast.
import { t } from "../../shared/i18n";
import type { SessionLive } from "../../shared/session";
import { fmtCompact, fmtCount, fmtDuration } from "../format";
import { useTicking } from "../ticker";

/** A reply under way, by when it began on this computer's clock. */
export interface LiveSince extends Omit<SessionLive, "ms"> {
  since: number;
}

/** How fast its replies come, or came lately; "" while neither is known. */
export function speedText({ perSecond, average }: Pick<SessionLive, "perSecond" | "average">): string {
  if (perSecond) return t("{n} tokens/s", { n: fmtCount(perSecond) });
  return average ? t("{n} tokens/s on average", { n: fmtCount(average) }) : "";
}

export function LiveLine({ live }: { live: LiveSince | null }) {
  const ran = useTicking((now) => (live && now - live.since >= 1000 ? fmtDuration(now - live.since) : ""));
  return (
    <span className="sp-src sp-live">
      <i className="live-pulse" aria-hidden="true" />
      {[t("At work"), ran, live?.tokens && t("≈ {n} tokens", { n: fmtCompact(live.tokens) }), live && speedText(live)]
        .filter(Boolean)
        .join(" · ")}
    </span>
  );
}
