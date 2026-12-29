// A provider's latest tries as a strip, a bar each, with the share it answered in the last 7 days.
import { t } from "../../shared/i18n";
import type { ProviderHealth } from "../../shared/views";
import { fmtAgo, fmtCount, fmtMs, fmtPct } from "../format";

/** A share under this is marked. */
const GOOD_SHARE = 0.95;

export function ProviderHealthLine({ health: h, named = false }: { health: ProviderHealth; named?: boolean }) {
  const down = h.recent.at(-1)?.[1] === 0;
  const share = h.ok / h.tries;
  const ago = h.lastOk ? fmtAgo(new Date(h.lastOk).toISOString()) : "";
  return (
    <div
      className="ph-line"
      title={t("{ok} of {n} tries answered in 7 days, a try handed on to another account included", {
        ok: fmtCount(h.ok),
        n: fmtCount(h.tries),
      })}
    >
      {named && <b className="ph-name">{h.name}</b>}
      <span className="ph-strip" aria-hidden="true">
        {h.recent.map(([at, ok], i) => (
          <i key={`${at}-${i}`} className={ok ? "ok" : "bad"} />
        ))}
      </span>
      <span className={share < GOOD_SHARE ? "ph-share low" : "ph-share"}>
        {t("{share} answered", { share: fmtPct(share, 1) })}
      </span>
      {h.ttft !== null && <span>{t("first token {time}", { time: fmtMs(h.ttft) })}</span>}
      {down && (
        <span className="ph-down">
          {ago ? t("the latest try failed; last answered {ago}", { ago }) : t("no answer in 7 days")}
        </span>
      )}
    </div>
  );
}
