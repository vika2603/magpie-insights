// Whether each provider's accounts fit their load, over the page's figures: a verdict with what it rests on, and how
// much of the quota was used and how much lapsed.
import { HOUR } from "../../shared/constants";
import { t } from "../../shared/i18n";
import { POOL_SAYS } from "../../shared/pools";
import type { PoolVerdict, ProviderPool } from "../../shared/views";
import { AlertIcon, CheckIcon } from "../components/Icons";
import { Card } from "../components/Primitives";
import { fmtAbout, fmtDuration, fmtPct } from "../format";

/** All accounts used up at once for less than this is not worth a word. */
const OUT_WORTH_NAMING = 0.1;

function VerdictIcon({ v }: { v: PoolVerdict }) {
  if (v === "short") return <AlertIcon size={13} />;
  return v === "unknown" ? null : <CheckIcon />;
}

/** What the verdict rests on. */
function whyOf(p: ProviderPool): string {
  const out =
    p.outHours >= OUT_WORTH_NAMING
      ? t("All used up at once for {time} in {n} days", {
          time: fmtDuration(p.outHours * HOUR),
          n: Math.round(p.days),
        })
      : "";
  if (p.verdict === "short") return out;
  if (!p.settled)
    return t("The accounts changed {n} days ago; a verdict takes about a week", { n: Math.floor(p.days) });
  if (p.verdict === "unknown") return t("{known} of {n} accounts finished a cycle", { known: p.known, n: p.accounts });
  const load =
    p.accounts > 1
      ? t("Least used account: ≈ {least} a day. The others leave ≈ {room} a day unused.", {
          least: fmtAbout(p.least),
          room: fmtAbout(p.room),
        })
      : "";
  return [load, out].filter(Boolean).join(" · ");
}

function Pool({ p }: { p: ProviderPool }) {
  // The amounts of some of the accounts would read as those of them all.
  const whole = p.known === p.accounts ? p.used + p.left : 0;
  return (
    <div className="acct-pool">
      <div className="pool-who">
        <b title={p.name}>{p.name}</b>
        <span>{t("{n} {n:account|accounts}", { n: p.accounts })}</span>
      </div>
      <div>
        <div className={`pool-says ${p.verdict}`}>
          <VerdictIcon v={p.verdict} />
          {t(POOL_SAYS[p.verdict])}
        </div>
        <div className="pool-why">{whyOf(p)}</div>
      </div>
      {whole > 0 && (
        <div title={t("At list price, over the last {n} days", { n: Math.round(p.days) })}>
          <div className="pool-bar" aria-hidden="true">
            <i style={{ flex: p.used / whole }} />
            {p.left > 0 && <i style={{ flex: p.left / whole }} />}
          </div>
          <div className="pool-sums">
            <span>{t("{cost} a day used", { cost: `≈ ${fmtAbout(p.used)}` })}</span>
            <span>
              {t("{cost} a day lapsed unused ({share})", {
                cost: `≈ ${fmtAbout(p.left)}`,
                share: fmtPct(p.left / whole, 0),
              })}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}

export function AccountPools({ pools }: { pools: readonly ProviderPool[] }) {
  if (!pools.length) return null;
  return (
    <section aria-label={t("Do the accounts fit the load?")}>
      <Card className="acct-pools">
        {pools.map((p) => (
          <Pool key={p.provider} p={p} />
        ))}
        {pools.some((p) => p.verdict === "fewer") && (
          <div className="pool-note">
            {t("By daily totals at list price: many requests at once may still fill the accounts' shorter windows.")}
          </div>
        )}
      </Card>
    </section>
  );
}
