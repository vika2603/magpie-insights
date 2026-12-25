// An upstream account's row and the panel it opens: its quota and balance, this cycle and the past ones, and its use in
// the range.
import React, { memo } from "react";
import { resetPassed, windowRunOut } from "../../shared/accountState";
import { filterValueOf } from "../../shared/filters";
import { t } from "../../shared/i18n";
import type { AccountKeyShare, AccountRow, QuotaPace } from "../../shared/views";
import { planTerm, windowRunOutText } from "../accountsText";
import { QuotaTrack } from "../components/Meters";
import { fmtAgo, fmtClock, fmtCount, fmtMoney, fmtPct, fmtUntil, quotaWindowName } from "../format";
import type { UrlChanges } from "../urlState";
import { AccountCycles } from "./AccountCycles";
import { CooldownLine, drillOf, Item, type ItemProps, leaveBy, RowBadge, Slot } from "./AccountRows";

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
              <b data-full={m.title}>{m.name}</b>
              {m.sub && (
                <span className="acct-sub" data-full={m.sub}>
                  {m.sub}
                </span>
              )}
            </span>
            <span className="acct-win a" data-slot="win">
              {m.balance ? (
                <span className="win-meter">
                  <span className="wm-name">{t("Balance")}</span>
                  <b className="wm-n">{m.balance}</b>
                </span>
              ) : (
                <Slot s={m.other} now={m.now} />
              )}
            </span>
            <span className="acct-win b" data-slot="win">
              {m.spend ? <span className="acct-spend">{m.spend}</span> : <Slot s={m.main} now={m.now} />}
            </span>
            <span className="acct-when" data-slot="when">
              <span className={m.whenTone}>
                {m.whenWindow && <span className="when-window">{m.whenWindow} · </span>}
                {m.when}
              </span>
              {m.worth && <span className="acct-left">{m.worth}</span>}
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
  // Beside the share of the time gone by, a note on the pace says nothing more.
  if (!passed && w.status !== "ok" && w.note && w.elapsed === null) {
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

/** A figure of the range; one that counts requests opens them. */
function Figure({
  name,
  value,
  to,
  onOpen,
}: {
  name: string;
  value: string;
  to?: string;
  onOpen?: (e: React.MouseEvent<HTMLElement>) => void;
}) {
  return (
    <div>
      <dt>{name}</dt>
      <dd>
        {onOpen ? (
          <button type="button" className="acct-figure" data-focus-key={to} onClick={onOpen}>
            {value}
          </button>
        ) : (
          value
        )}
      </dd>
    </div>
  );
}

/** Shares a breakdown in the panel lists before the rest is only counted. */
const MAX_SHARES = 4;

/** What an account's cost in the range went to, the largest first; a row opens its usage. */
function ShareBars({
  title,
  list,
  more = 0,
  onOpen,
}: {
  title: string;
  list: AccountKeyShare[];
  more?: number;
  onOpen: (id: string) => void;
}) {
  if (!list.length) return null;
  const rest = Math.max(0, list.length - MAX_SHARES) + more;
  return (
    <div className="share-bars">
      <h5>{title}</h5>
      {list.slice(0, MAX_SHARES).map((x) => (
        <button key={x.id} type="button" className="share-row" onClick={() => onOpen(x.id)}>
          <span className="share-name" data-full={x.name}>
            {x.name}
          </span>
          <i>
            <b style={{ width: `${100 * x.share}%` }} />
          </i>
          <span className="share-n">{fmtPct(x.share, 0)}</span>
          <span className="share-cost">{fmtMoney(x.cost)}</span>
        </button>
      ))}
      {rest > 0 && <div className="faint">{t("{n} more", { n: rest })}</div>}
    </div>
  );
}

export function AccountPanel({
  a,
  now,
  costLabel,
  onGo,
}: {
  a: AccountRow;
  now: number;
  costLabel: string;
  onGo: (changes: UrlChanges) => void;
}) {
  const drill = drillOf(a);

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
  const usageOf = (dim: "model" | "agent" | "callerKey") => (id: string) =>
    onGo({ view: "usage", ...drill, [dim]: filterValueOf(id) });

  return (
    <div className="acct-blocks">
      <div className="acct-col">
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
        </section>
        {lines.length > 0 && (
          <section className="acct-block">
            <h4>{t("Status")}</h4>
            {lines}
          </section>
        )}
        <AccountCycles a={a} now={now} />
      </div>
      <div className="acct-col">
        <section className="acct-block">
          <h4>{t("In range")}</h4>
          {a.calls > 0 || a.cost > 0 ? (
            <>
              <dl className="acct-stats">
                <Figure
                  name={costLabel}
                  value={fmtMoney(a.cost)}
                  to="usage"
                  onOpen={leaveBy(onGo, { view: "usage", ...drill })}
                />
                <Figure
                  name={t("Requests")}
                  value={fmtCount(a.calls)}
                  to="details"
                  onOpen={leaveBy(onGo, { view: "requests", ...drill, mode: "records" })}
                />
                <Figure
                  name={t("Failed")}
                  value={fmtCount(a.errors)}
                  to="failed"
                  onOpen={a.errors ? leaveBy(onGo, { view: "anomalies", ...drill }) : undefined}
                />
                <Figure name={t("Cache hit")} value={fmtPct(a.hitRate)} />
              </dl>
              {change && <div className="faint">{change}</div>}
              <div className="acct-shares">
                <ShareBars title={t("Model")} list={a.byModel} onOpen={usageOf("model")} />
                <ShareBars title={t("Agent")} list={a.byAgent} onOpen={usageOf("agent")} />
                <ShareBars title={t("Key")} list={a.byKey} more={a.moreKeys} onOpen={usageOf("callerKey")} />
              </div>
            </>
          ) : (
            <div className="faint">{t("No requests in range")}</div>
          )}
        </section>
      </div>
    </div>
  );
}
