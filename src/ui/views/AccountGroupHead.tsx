// The head of a provider's accounts in the list: whether they fit their load, what that rests on, and how much of the
// quota was used and how much lapsed.
import { HOUR } from "../../shared/constants";
import { t } from "../../shared/i18n";
import { POOL_SAYS } from "../../shared/pools";
import type { PoolVerdict, ProviderHealth, ProviderPool } from "../../shared/views";
import { AlertIcon, CheckIcon } from "../components/Icons";
import { fmtAbout, fmtDuration, fmtPct } from "../format";
import { ProviderHealthLine } from "./ProviderHealthLine";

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
  let load = "";
  if (p.accounts > 1)
    load =
      p.room < 1
        ? t("Least used account: ≈ {least} a day. The others leave nothing unused.", { least: fmtAbout(p.least) })
        : t("Least used account: ≈ {least} a day. The others leave ≈ {room} a day unused.", {
            least: fmtAbout(p.least),
            room: fmtAbout(p.room),
          });
  const peaks = p.verdict === "fewer" ? t("by daily totals: many requests at once may still fill shorter windows") : "";
  return [load, out, peaks].filter(Boolean).join(" · ");
}

/** `count` is of the accounts listed, which a status filter may leave some out of. */
export function AccountGroupHead({
  name,
  count,
  pool,
  health,
}: {
  name: string;
  count: number;
  pool?: ProviderPool;
  health?: ProviderHealth;
}) {
  // The amounts of some of the accounts would read as those of them all.
  const whole = pool && pool.known === pool.accounts ? pool.used + pool.left : 0;
  return (
    <div className="acct-group-head">
      <div className="pool-line">
        <b className="pool-name">{name}</b>
        <span className="pool-count">{t("{n} {n:account|accounts}", { n: count })}</span>
        {pool && (
          <span className={`pool-says ${pool.verdict}`}>
            <VerdictIcon v={pool.verdict} />
            {t(POOL_SAYS[pool.verdict])}
          </span>
        )}
      </div>
      {pool && <div className="pool-why">{whyOf(pool)}</div>}
      {health && <ProviderHealthLine health={health} />}
      {pool && whole > 0 && (
        <div className="pool-use" title={t("At list price, over the last {n} days", { n: Math.round(pool.days) })}>
          <div className="pool-bar" aria-hidden="true">
            <i style={{ flex: pool.used / whole }} />
            {pool.left > 0 && <i style={{ flex: pool.left / whole }} />}
          </div>
          <div className="pool-sums">
            <span>{t("Used {cost} a day", { cost: `≈ ${fmtAbout(pool.used)}` })}</span>
            <span>
              {t("Wasted {cost} a day ({share})", {
                cost: `≈ ${fmtAbout(pool.left)}`,
                share: fmtPct(pool.left / whole, 0),
              })}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
