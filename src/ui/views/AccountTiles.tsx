// The figures over the accounts: how many can be used, which runs out first, which recovers next, what the quota left is
// worth and what the range cost. Accounts without a quota, as those of API keys, have their requests and failures instead.
import type React from "react";
import {
  blockingWindow,
  forecastText,
  isCooling,
  isInactive,
  liveStops,
  NEAR_LIMIT_PCT,
  needsAttention,
  runOutAt,
} from "../../shared/accountState";
import { t } from "../../shared/i18n";
import type { AccountRow, QuotaPace } from "../../shared/views";
import { paceRunOut } from "../accountsCourse";
import { shortTime } from "../accountsText";
import { quotaLeft, runningCycle } from "../accountsWorth";
import { fmtAbout, fmtCompact, fmtCount, fmtMoney, fmtPct, quotaWindowName } from "../format";

interface Recovery {
  a: AccountRow;
  w: QuotaPace;
  at: number;
}

/** The soonest reset of a window that is used up or near it. */
function nextRecovery(list: readonly AccountRow[], now: number): Recovery | null {
  let next: Recovery | null = null;
  for (const a of list) {
    for (const w of liveStops(a, now)) {
      const at = Date.parse(w.resetsAt || "");
      if (w.used >= NEAR_LIMIT_PCT && at > now && (!next || at < next.at)) next = { a, w, at };
    }
  }
  return next;
}

function Tile({
  value,
  label,
  title,
  tone = "",
  children,
}: {
  value: React.ReactNode;
  label: string;
  title?: string;
  tone?: "" | "warn" | "danger";
  children: React.ReactNode;
}) {
  return (
    <div className="subscription-card acct-tile">
      <div className={`kpi-value${tone ? ` ${tone}` : ""}`}>{value}</div>
      <div className="kpi-label" title={title}>
        {label}
      </div>
      <div className="acct-tile-sub">{children}</div>
    </div>
  );
}

/** The account with the most of `figure`, or null when none has any. */
const mostOf = (accounts: readonly AccountRow[], figure: "cost" | "errors"): AccountRow | null =>
  accounts.reduce<AccountRow | null>((m, a) => (a[figure] > (m?.[figure] ?? 0) ? a : m), null);

export function AccountTiles({
  accounts,
  known,
  now,
  costLabel,
  name,
}: {
  accounts: readonly AccountRow[];
  /** Whether magpie's quotas were read, without which no account can be told ready. */
  known: boolean;
  now: number;
  costLabel: string;
  /** An account's name as a button that opens its row. */
  name: (a: AccountRow) => React.ReactNode;
}) {
  if (!accounts.length) return null;
  const on = accounts.filter((a) => !isInactive(a));
  const usable = on.filter((a) => !blockingWindow(a, now) && !isCooling(a, now) && !a.attention).length;
  const urgent = on.filter((a) => needsAttention(a, now)).length;

  let first: { a: AccountRow; at: number } | null = null;
  for (const a of on) {
    const at = runOutAt(a, now);
    if (at !== null && (!first || at < first.at)) first = { a, at };
  }
  const paced = first ? null : paceRunOut(on, now);
  let runsOut = "";
  if (first) runsOut = first.at <= now ? t("Runs out now") : forecastText(first.at, now);
  else if (paced) runsOut = forecastText(paced.at, now);
  const recovery = nextRecovery(on, now);

  // The value of a few accounts among many would read as that of them all.
  const quota = quotaLeft(on, now);
  const cycles = on.filter((a) => runningCycle(a, now)).length;
  const unused = quota.spare.reduce((n, x) => n + x.cost, 0);

  const sum = (figure: "cost" | "calls" | "errors" | "tokens") => accounts.reduce((n, a) => n + a[figure], 0);
  const [cost, calls, failed] = [sum("cost"), sum("calls"), sum("errors")];
  const top = mostOf(accounts, "cost");
  const failing = mostOf(accounts, "errors");

  const quotaTiles = (
    <>
      <Tile value={runsOut || "—"} label={t("Runs out first")} tone={first ? "danger" : ""}>
        {first && name(first.a)}
        {paced && (
          <>
            {name(paced.a)}
            <span>{t("at this cycle's pace")}</span>
          </>
        )}
        {!first && !paced && t("None before its reset")}
      </Tile>
      <Tile
        value={recovery ? shortTime(recovery.w.resetsAt, now) : "—"}
        label={t("Next to recover")}
        title={t("The next reset of a window that is 80% used or more")}
      >
        {recovery ? (
          <>
            {name(recovery.a)}
            <span>
              {quotaWindowName(recovery.w.name)} {Math.round(recovery.w.used)}%
            </span>
          </>
        ) : (
          t("No window is near its limit")
        )}
      </Tile>
      {quota.cost >= 1 && quota.n * 2 >= cycles && (
        <Tile value={`≈ ${fmtAbout(quota.cost)}`} label={t("Quota left")} title={t("At list price")}>
          {quota.spare.length ? (
            <span title={t("At each cycle's pace so far, for resets within 2 days")}>
              {t("≈ {cost} unused at the next resets", { cost: fmtAbout(unused) })}
            </span>
          ) : (
            t("{n} {n:account|accounts}, at list price", { n: quota.n })
          )}
        </Tile>
      )}
    </>
  );
  const useTiles = (
    <>
      <Tile value={fmtCount(calls)} label={t("Requests")}>
        {calls ? t("{n} tokens", { n: fmtCompact(sum("tokens")) }) : t("No requests in range")}
      </Tile>
      <Tile value={fmtCount(failed)} label={t("Failed")}>
        {failing ? (
          <>
            {name(failing)}
            <span>{fmtPct(failing.errors / failed, 0)}</span>
          </>
        ) : (
          t("No failures")
        )}
      </Tile>
    </>
  );
  const noCost = calls ? t("No cost on record for these requests") : t("No requests in range");
  let ready = t("No account needs attention");
  if (!on.length) ready = t("No account is on");
  else if (urgent) ready = t("{n} {n:needs|need} attention", { n: urgent });

  return (
    <div className="kpis acct-tiles">
      {known && (
        <Tile
          value={
            <>
              {usable}
              <small> / {on.length}</small>
            </>
          }
          label={t("Accounts ready")}
        >
          {ready}
        </Tile>
      )}
      {on.some((a) => a.windows.length > 0) ? quotaTiles : useTiles}
      <Tile value={fmtMoney(cost)} label={costLabel}>
        {top && cost > 0 ? (
          <>
            {name(top)}
            <span>{fmtPct(top.cost / cost, 0)}</span>
          </>
        ) : (
          noCost
        )}
      </Tile>
    </div>
  );
}
