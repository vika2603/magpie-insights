// The cycles of an account's quota in its panel: how much of each was used, what that came to at list price and what
// one percent was worth, with the current one first.
import { msg, t } from "../../shared/i18n";
import type { AccountRow, ResetWhy } from "../../shared/views";
import { cycleSpan } from "../accountsText";
import { runningCycle, spareOf } from "../accountsWorth";
import { fmtAbout, fmtClock, fmtMoney, quotaWindowName } from "../format";

/** Past cycles the panel lists, the latest first. */
const MAX_PAST_ROWS = 6;
/** The least share of the use without a request of the account that is named. */
const OUTSIDE_PCT = 5;

/** What an early end is called, and what is known of it. */
const EARLY: Record<ResetWhy | "vendor" | "unknown", readonly [string, string]> = {
  hand: [msg("reset used"), msg("A usage reset was used by hand, by magpie's record")],
  week: [msg("reset used by magpie"), msg("magpie used a usage reset by itself, as the week was used up")],
  expiring: [
    msg("reset used by magpie"),
    msg("magpie used a usage reset by itself, as the reset was about to expire unused"),
  ],
  vendor: [
    msg("reset by the vendor"),
    msg("At least three accounts of this provider reset within an hour, as when the vendor resets everyone"),
  ],
  unknown: [
    msg("early reset"),
    msg("The window started again before its time, most likely by a usage reset; magpie has no record of one"),
  ],
};

interface CycleRow {
  key: string;
  span: string;
  /** The label and title of an early end; null for a cycle that ran to its reset. */
  early: readonly [string, string] | null;
  from: number;
  to: number;
  cost: number;
  perPoint: number | null;
  outside: number;
}

function cycleRows(a: AccountRow, now: number): CycleRow[] {
  const run = runningCycle(a, now);
  const past = a.pastCycles.slice(-MAX_PAST_ROWS).reverse();
  const rows = past.map((p) => ({
    key: p.start,
    span: cycleSpan(p.start, p.end),
    early: p.early ? EARLY[p.by ?? "unknown"] : null,
    from: p.from ?? 0,
    to: p.peak,
    cost: p.cost,
    perPoint: p.perPoint,
    outside: p.outside,
  }));
  if (!run) return rows;
  const { c, w } = run;
  const current = {
    key: "now",
    span: t("{date} – now", { date: fmtClock(c.start) }),
    early: null,
    from: c.from ?? 0,
    to: w.used,
    cost: c.cost,
    perPoint: c.perPoint,
    outside: c.outside,
  };
  return [current, ...rows];
}

export function AccountCycles({ a, now }: { a: AccountRow; now: number }) {
  const rows = cycleRows(a, now);
  if (!rows.some((r) => r.cost > 0 || r.to > 0)) return null;
  const run = runningCycle(a, now);
  const window = quotaWindowName(run?.c.window ?? a.cycle?.window ?? "");
  const top = Math.max(...rows.map((r) => r.perPoint ?? 0));
  const used = rows.reduce((n, r) => n + r.to - r.from, 0);
  const outside = used ? Math.round((100 * rows.reduce((n, r) => n + r.outside, 0)) / used) : 0;
  const { left, reckonedBy } = run?.c ?? { left: null, reckonedBy: null };
  const spare = run && spareOf(run, now);
  return (
    <section className="acct-block acct-worth">
      <h4>{window ? t("Cycles ({window})", { window }) : t("Cycles")}</h4>
      {left !== null && run && (
        <div>
          {t("{pct}% left, worth ≈ {cost} at list price", {
            pct: Math.round(100 - run.w.used),
            cost: fmtAbout(left),
          })}
          {spare !== null && spare >= 1 && reckonedBy !== null && (
            <>
              {" · "}
              {t("at this cycle's pace {pct}% (≈ {cost}) is still unused at the reset", {
                pct: Math.round(spare),
                cost: fmtAbout(spare * reckonedBy),
              })}
            </>
          )}
        </div>
      )}
      <table className="acct-cycles">
        <thead>
          <tr>
            <th scope="col">{t("Cycle")}</th>
            <th scope="col" className="n">
              {t("Used")}
            </th>
            <th scope="col" className="n">
              {t("Cost")}
            </th>
            <th scope="col" className="n" title={t("What one percent of the window came to at list price")}>
              {t("Per 1%")}
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key}>
              <td>
                {r.span}
                {r.early && (
                  <span className="acct-early" title={t(r.early[1])}>
                    {t(r.early[0])}
                  </span>
                )}
              </td>
              <td className="n">
                <div className="acct-use">
                  <i style={{ ["--from" as string]: r.from, ["--to" as string]: r.to }} />
                  <span>{r.from ? `${r.from}% → ${r.to}%` : `${r.to}%`}</span>
                </div>
              </td>
              <td className="n">
                {fmtMoney(r.cost)}
                {r.perPoint !== null && (
                  <small className="acct-per-under">
                    {t("Per 1%")} {fmtMoney(r.perPoint)}
                  </small>
                )}
              </td>
              <td className="n acct-per">
                {r.perPoint !== null && top > 0 && <i style={{ width: `${(100 * r.perPoint) / top}%` }} />}
                <span>{r.perPoint === null ? "—" : fmtMoney(r.perPoint)}</span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {outside >= OUTSIDE_PCT && (
        <div
          className="acct-outside"
          title={t(
            "The window rose while magpie had no request of this account, as when it is signed in elsewhere too. The value of 1% leaves that use out.",
          )}
        >
          {t("≈ {pct}% of the use in these cycles did not go through magpie", { pct: outside })}
        </div>
      )}
    </section>
  );
}
