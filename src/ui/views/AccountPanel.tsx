// An upstream account's row and the panel it opens: its quota and balance, this cycle and the past ones, and its use in
// the range.
import React, { memo } from "react";
import { accountForAi } from "../../shared/accountNames";
import { resetPassed, windowRunOut } from "../../shared/accountState";
import { t } from "../../shared/i18n";
import type { AccountRow, QuotaPace } from "../../shared/views";
import { pageNames } from "../accountNames";
import { cycleSpan, planTerm, shareList, windowRunOutText } from "../accountsText";
import { QuotaTrack } from "../components/Meters";
import { fmtAgo, fmtClock, fmtCount, fmtMoney, fmtPct, fmtUntil, quotaWindowName } from "../format";
import type { UrlChanges } from "../urlState";
import {
  CooldownLine,
  drillOf,
  Item,
  type ItemProps,
  leaveBy,
  PanelLinks,
  RowBadge,
  rowKeyOf,
  Slot,
} from "./AccountRows";

export const AccountItem = memo(
  function AccountItem({ m, open, onToggle, onClose, children }: ItemProps) {
    return (
      <Item
        rowKey={m.key}
        open={open}
        className={`risk-${m.risk}`}
        onToggle={onToggle}
        onClose={onClose}
        head={
          <>
            <i className={`acct-dot ${m.risk}`} data-slot="dot" aria-hidden="true" />
            <span className="acct-name" data-slot="name" data-full={m.title}>
              <b>{m.name}</b>
              {m.sub && <span className="acct-sub">{m.sub}</span>}
            </span>
            <span className="acct-win a" data-slot="win">
              {m.balance ? (
                <span className="win-meter">
                  <span className="wm-name">{t("Balance")}</span>
                  <b className="wm-n">{m.balance}</b>
                </span>
              ) : (
                <Slot s={m.slots[0]} />
              )}
            </span>
            <span className="acct-win b" data-slot="win">
              <Slot s={m.slots[1]} empty={m.balance ? "" : "—"} />
            </span>
            <span className={`acct-when ${m.whenTone}`} data-slot="when">
              {m.when}
            </span>
            {m.badge && (
              <span className="acct-badge" data-slot="badge">
                <RowBadge m={m} />
              </span>
            )}
          </>
        }
      >
        {children}
      </Item>
    );
  },
  // The open row redraws with its account; the others only when what their row shows changes.
  (prev, next) =>
    prev.open === next.open &&
    JSON.stringify(prev.m) === JSON.stringify(next.m) &&
    (!next.open || prev.children === next.children),
);

/** Past cycles the panel lists, the latest first. */
const MAX_PAST_ROWS = 6;

function WindowLine({ w, now }: { w: QuotaPace; now: number }) {
  const passed = resetPassed(w, now);
  const eta = passed ? null : windowRunOut(w, now);
  const notes: React.ReactNode[] = [];
  if (passed) notes.push(t("Reset · awaiting reading"));
  else if (w.resetsAt) notes.push(t("Resets {date}", { date: fmtClock(w.resetsAt) }), fmtUntil(w.resetsAt));
  if (eta !== null) {
    notes.push(
      <span key="eta" className="warn-text">
        {windowRunOutText(eta, now, w.etaBasis)}
      </span>,
    );
  }
  if (w.runsOutAt) notes.push(t("{amount} expire {time}", { amount: w.runsOut, time: fmtClock(w.runsOutAt) }));
  if (w.aside) notes.push(t("Does not stop the account"));
  if (!passed && w.status !== "ok" && w.note) {
    notes.push(
      <span key="note" className="warn-text">
        {w.note}
      </span>,
    );
  }
  let figure = passed ? "" : `${w.used}%`;
  if (w.unlimited) figure = t("Unlimited");
  else if (w.textOnly) figure = w.figure;
  else if (!passed && w.figure) figure = `${w.used}% · ${w.figure}`;
  if (!passed && !w.unlimited && !w.textOnly && w.elapsed !== null) {
    figure = `${t("{used}% · {elapsed}% elapsed", { used: w.used, elapsed: Math.round(w.elapsed * 100) })}${w.figure ? ` · ${w.figure}` : ""}`;
  }
  return (
    <div className="acct-wline">
      <span className="wl-name">
        {quotaWindowName(w.name)}
        {w.group && <span className="faint"> · {w.group}</span>}
      </span>
      <span className="wl-bar">
        {!w.textOnly && (
          <QuotaTrack
            used={passed || w.unlimited ? 0 : w.used}
            elapsed={passed ? null : w.elapsed}
            full={!passed && !w.unlimited && w.used >= 100}
          />
        )}
      </span>
      <span className={`wl-n${!passed && w.status !== "ok" ? ` ${w.status}` : ""}`}>{figure}</span>
      {notes.length > 0 && (
        <span className="wl-notes">
          {notes.map((x, i) => (
            <React.Fragment key={i}>
              {i > 0 && " · "}
              {x}
            </React.Fragment>
          ))}
        </span>
      )}
    </div>
  );
}

export function AccountPanel({
  a,
  now,
  costLabel,
  onGo,
  onFillAi,
  onClose,
}: {
  a: AccountRow;
  now: number;
  costLabel: string;
  onGo: (changes: UrlChanges) => void;
  onFillAi: (prompt: string) => void;
  onClose: (key: string) => void;
}) {
  const drill = drillOf(a);
  const key = rowKeyOf("a", a.id);
  const c = a.cycle;
  const windowLabel = c ? quotaWindowName(c.window) : "";
  const used = c ? { window: windowLabel, date: fmtClock(c.start), cost: fmtMoney(c.cost) } : undefined;

  const status: React.ReactNode[] = [];
  if (a.state === "disabled") status.push(t("Disabled"));
  if (a.state === "removed") status.push(t("Removed"));
  if (a.keyServed) status.push(t("API key"));
  if (a.remote) status.push(t("Account of the remote magpie {name}", { name: a.remote }));
  if (a.alias && a.account) status.push(`${t("Account")} ${a.account}`);
  const lines: React.ReactNode[] = [];
  if (status.length) lines.push(<div key="state">{status.join(" · ")}</div>);
  if (a.cooldownUntil) lines.push(<CooldownLine key="cool" until={a.cooldownUntil} />);
  if (a.recentErrors > 0) {
    lines.push(
      <div key="err" className={a.recentErrors >= 3 ? "bad" : ""}>
        {t("1h errors: {n}", { n: fmtCount(a.recentErrors) })}
        {a.recentErr && <span className="acct-err"> · {a.recentErr}</span>}
      </div>,
    );
  }
  if (a.limitHits.count > 0) {
    lines.push(
      <div key="hits" className="warn-text">
        {t("Hit its limit {n}× in 7d", { n: a.limitHits.count })} ·{" "}
        {t("Last at {time}", { time: fmtClock(a.limitHits.last) })}
      </div>,
    );
  }
  const meta: string[] = [];
  if (a.readAt) {
    meta.push(
      a.stale
        ? t("Quota kept from {ago}", { ago: fmtAgo(a.readAt) })
        : t("Quota read {ago}", { ago: fmtAgo(a.readAt) }),
    );
  }
  if (a.lastUsed) meta.push(t("Last used {ago}", { ago: fmtAgo(a.lastUsed) }));
  const term = planTerm(a);
  if (term) meta.push(term);
  if (a.resets) {
    meta.push(
      a.resets.until
        ? t("{n} limit {n:reset|resets}, first expires {date}", {
            n: a.resets.count,
            date: fmtClock(a.resets.until).slice(0, 5),
          })
        : t("{n} limit {n:reset|resets}", { n: a.resets.count }),
    );
  }
  if (meta.length) lines.push(<div key="meta">{meta.join(" · ")}</div>);

  let change = "";
  if (a.prevCost !== null && Math.abs(a.cost - a.prevCost) >= 0.01) {
    change =
      a.prevCost < 0.01
        ? t("New")
        : t("Previous period: {prev}, change: {diff}", {
            prev: fmtMoney(a.prevCost),
            diff: `${a.cost >= a.prevCost ? "+" : "−"}${fmtMoney(Math.abs(a.cost - a.prevCost))}`,
          });
  }
  const named = accountForAi(pageNames(), a.id, a.account);
  const own = a.alias ? t("{id} ({alias})", { id: a.id, alias: a.alias }) : a.id;
  const prompt = t("Check the remaining quota, usage breakdown and errors of upstream account {account}.", {
    account: named !== a.account ? named : own,
  });

  return (
    <>
      <div className="acct-blocks">
        <section className="acct-block">
          <h4>{t("Quota")}</h4>
          {a.windows.length ? (
            a.windows.map((w, i) => <WindowLine key={`${w.name}\u0001${w.group}\u0001${i}`} w={w} now={now} />)
          ) : (
            <div className="faint">{t("No quota reading")}</div>
          )}
          {a.balance && (
            <div>
              {t("Balance")} <b>{a.balance}</b>
            </div>
          )}
          {c && c.cost > 0 && (
            <div className="acct-cycle">
              {c.refilled
                ? t("This cycle ({window}) since its refill on {date}: {cost} at list price", used)
                : t("This cycle ({window}) since {date}: {cost} at list price", used)}
              {c.atReset !== null && <> · {t("≈ {cost} by reset at this pace", { cost: fmtMoney(c.atReset) })}</>}
              {c.fullValue !== null && <> · {t("full allowance ≈ {cost}", { cost: fmtMoney(c.fullValue) })}</>}
            </div>
          )}
          {a.pastCycles.length > 0 && (
            <table className="acct-cycles">
              <caption>{c ? t("Past cycles ({window})", { window: windowLabel }) : t("Past cycles")}</caption>
              <thead>
                <tr>
                  <th scope="col">{t("Cycle")}</th>
                  <th scope="col" className="n">
                    {t("Peak")}
                  </th>
                  <th scope="col" className="n">
                    {t("Cost")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {a.pastCycles
                  .slice(-MAX_PAST_ROWS)
                  .reverse()
                  .map((p) => (
                    <tr key={p.start}>
                      <td>
                        {cycleSpan(p.start, p.end)}
                        {p.refilled && (
                          <span className="faint" title={t("The window was refilled then, before its reset")}>
                            {" "}
                            {t("refilled early")}
                          </span>
                        )}
                      </td>
                      <td className="n">{p.from ? `${p.from}% → ${p.peak}%` : `${p.peak}%`}</td>
                      <td className="n">{fmtMoney(p.cost)}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          )}
        </section>
        <div className="acct-col">
          <section className="acct-block">
            <h4>{t("In range")}</h4>
            {a.calls > 0 || a.cost > 0 ? (
              <>
                <div>
                  {costLabel} <b>{fmtMoney(a.cost)}</b>
                  {change && <span className="faint"> · {change}</span>} · {t("Requests")} {fmtCount(a.calls)} ·{" "}
                  {t("Failed")} {fmtCount(a.errors)} · {t("Cache hit")} {fmtPct(a.hitRate)}
                </div>
                {a.byKey.length > 0 && (
                  <div>
                    <span className="acct-k">{t("Key")}</span> {shareList(a.byKey, a.moreKeys)}
                  </div>
                )}
                {a.byAgent.length > 0 && (
                  <div>
                    <span className="acct-k">{t("Agent")}</span> {shareList(a.byAgent)}
                  </div>
                )}
                {a.byModel.length > 0 && (
                  <div>
                    <span className="acct-k">{t("Model")}</span> {shareList(a.byModel)}
                  </div>
                )}
              </>
            ) : (
              <div className="faint">{t("No requests in range")}</div>
            )}
          </section>
          {lines.length > 0 && (
            <section className="acct-block">
              <h4>{t("Status")}</h4>
              {lines}
            </section>
          )}
        </div>
      </div>
      <PanelLinks
        rowKey={key}
        onClose={onClose}
        links={
          <>
            <button
              type="button"
              className="text action"
              data-focus-key="usage"
              onClick={leaveBy(onGo, { view: "usage", ...drill })}
            >
              {t("Usage")}
            </button>
            <button
              type="button"
              className="text action"
              data-focus-key="failed"
              onClick={leaveBy(onGo, { view: "anomalies", ...drill })}
            >
              {t("Failed")}
            </button>
            <button
              type="button"
              className="text action"
              data-focus-key="details"
              onClick={leaveBy(onGo, { view: "requests", ...drill, mode: "records" })}
            >
              {t("Details")}
            </button>
            <button type="button" className="text action" onClick={() => onFillAi(prompt)}>
              {t("Ask AI…")}
            </button>
          </>
        }
      />
    </>
  );
}
