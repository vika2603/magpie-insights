// Accounts & limits: the upstream accounts and the gateway keys as lists of one-line rows. A row opens its details in
// a panel right under it; one panel is open on the page at a time, and which one is kept in the URL.
import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { accountForAi } from "../../shared/accountNames";
import {
  capped,
  forecastText,
  isInactive,
  keyRunOutAt,
  nearBudget,
  needsAttention,
  type Risk,
  resetPassed,
  riskOf,
  runOutAt,
  tightestLimit,
  windowRunOut,
} from "../../shared/accountState";
import { pad2 } from "../../shared/days";
import { filterMatcher, filterValueOf, onlyFilterValue } from "../../shared/filters";
import { t } from "../../shared/i18n";
import type { LoadedPage } from "../../shared/types";
import type {
  AccountKeyRow,
  AccountKeyShare,
  AccountRow,
  IdleKey,
  KeyLimitForecast,
  QuotaPace,
} from "../../shared/views";
import { pageNames, scopeTip } from "../accountNames";
import {
  type AccountBadge,
  type AccountSort,
  accountName,
  badgeOf,
  type KeyTab,
  keepOrder,
  keyTabOf,
  type Layout,
  nextChangeAt,
  nextReset,
  orderAccounts,
  orderKeys,
  slotWindows,
  twinTags,
} from "../accountsOrder";
import { SegGroup } from "../components/Controls";
import { ArrowIcon, ExpandCaret } from "../components/Icons";
import { LimitWindow, QuotaTrack, WindowMeter } from "../components/Meters";
import { Badge, Card, imeKey, pressable } from "../components/Primitives";
import { ACCT_STATES } from "../constants";
import {
  fmtAgo,
  fmtClock,
  fmtCompact,
  fmtCount,
  fmtModelList,
  fmtMoney,
  fmtPct,
  fmtUntil,
  periodName,
  periodShort,
  quotaWindowName,
  quotaWindowShort,
} from "../format";
import { useTicking } from "../ticker";
import type { LocalUi, UrlChanges } from "../urlState";

export interface AccountsViewProps {
  state: LoadedPage<"accounts">;
  acctState: string;
  /** The open row, `a:<account id>` or `k:<key id>`. */
  open: string;
  acctSort: AccountSort;
  keyTab: KeyTab;
  showOff: boolean;
  onUi: (patch: Partial<LocalUi>) => void;
  onGo: (changes: UrlChanges) => void;
  /** Puts a prompt in the AI dock's input without sending it. */
  onFillAi: (prompt: string) => void;
  onCopy: (text: string, btn: HTMLElement | null, what: string) => void;
  onOpenSettings: () => void;
}

const msOf = (iso: string | null | undefined): number | null => {
  const v = Date.parse(iso || "");
  return Number.isFinite(v) ? v : null;
};

/** Filters that leave only this account's requests, with the key and provider filters cleared. */
const drillOf = (a: AccountRow): UrlChanges => ({
  account: a.drill.account ? filterValueOf(a.drill.account) : null,
  provider: a.drill.provider ? filterValueOf(a.drill.provider) : null,
  callerKey: null,
});

const rowKeyOf = (kind: "a" | "k", id: string): string => `${kind}:${id}`;

/**
 * A panel link's click: the link takes the focus first, which WebKit does not give a clicked button, so that the
 * page's step remembers it and Back focuses it again.
 */
const leaveBy =
  (onGo: (changes: UrlChanges) => void, changes: UrlChanges) =>
  (e: React.MouseEvent<HTMLElement>): void => {
    e.currentTarget.focus({ preventScroll: true });
    onGo(changes);
  };
const rowEl = (key: string) => document.querySelector<HTMLElement>(`[data-row="${CSS.escape(key)}"]`);
const panelIdOf = (key: string): string => `panel-${key.replace(/[^\w-]/g, "_")}`;

/** "13:40" for a time later today, else "12-07". */
function shortTime(iso: string | null | undefined, now: number): string {
  const full = fmtClock(iso);
  const at = msOf(iso);
  if (!full || at === null) return "";
  return new Date(at).toDateString() === new Date(now).toDateString() ? full.slice(6) : full.slice(0, 5);
}

/** The span of quota readings a run-out forecast's pace rests on: "3h", or "30m" under an hour. */
const paceSpan = (hours: number): string => {
  const minutes = Math.round(hours * 60);
  return minutes >= 60 ? t("{n}h", { n: Math.round(minutes / 6) / 10 }) : t("{n}m", { n: minutes });
};

/** A window's run-out forecast at `at` (see windowRunOut), with the span its pace rests on: due now, or in how long. */
function windowRunOutText(at: number, now: number, basis?: number | null): string {
  const span = basis ? paceSpan(basis) : "";
  if (at <= now) return span ? t("Runs out now at the pace of the last {span}", { span }) : t("Runs out now");
  const when = forecastText(at, now);
  return span
    ? t("Runs out in {when} at the pace of the last {span}", { when, span })
    : t("Runs out in {when}", { when });
}

/** Seconds as h:mm:ss, or m:ss under an hour. */
function fmtLeft(s: number): string {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}:${pad2(m)}:${pad2(s % 60)}` : `${m}:${pad2(s % 60)}`;
}

/** Whole seconds left until `until`, kept current once a second. */
const useSecondsLeft = (until: string) => {
  const end = Date.parse(until);
  return useTicking((now) => Math.max(0, Math.ceil((end - now) / 1000)));
};

/** A cooldown's badge with the time left; it goes once the cooldown ends. */
function CooldownBadge({ until }: { until: string }) {
  const left = useSecondsLeft(until);
  if (!left) return null;
  return <Badge kind="warn">{`${t("Cooling down")} · ${fmtLeft(left)}`}</Badge>;
}

function CooldownLine({ until }: { until: string }) {
  const left = useSecondsLeft(until);
  if (!left) return null;
  return (
    <div className="warn-text">
      {t("Cooldown until {time}", { time: fmtClock(until) })} · {fmtLeft(left)}
    </div>
  );
}

function planTerm(a: AccountRow): string {
  if (!a.until) return "";
  const date = fmtClock(a.until).slice(0, 5);
  if (a.renew === "auto") return t("Renews {date}", { date });
  if (a.renew === "off") return t("Expires {date}", { date });
  return t("Plan until {date}", { date });
}

/* ------------------------------ Account rows ------------------------------ */

interface SlotModel {
  name: string;
  /** The name as a phone's row shows it. */
  short: string;
  used: number;
  status: QuotaPace["status"];
  /** The window reset since it was read: its share is from the cycle before. */
  passed: boolean;
}

/** What an account's collapsed row shows; rows draw again only when it changes. */
interface RowModel {
  key: string;
  name: string;
  sub: string;
  title: string;
  risk: Risk;
  badge: AccountBadge;
  /** The open needs-you item's word, as Failures names its cause. */
  attention: string;
  errors: number;
  hits: number;
  cooldownUntil: string | null;
  slots: (SlotModel | null)[];
  /** An account with no window but a balance shows the balance in their place. */
  balance: string;
  when: string;
  whenTone: "" | "warn-text";
}

/** The account's name on its row, with its twinTags tag where another row would read the same. */
const rowName = (a: AccountRow, tag = "", beside = true): string => {
  const name = accountName(a, beside);
  return tag ? `${name} · ${tag}` : name;
};

function rowModel(a: AccountRow, now: number, tag: string): RowModel {
  // The provider shows under the name.
  const name = rowName(a, tag);
  const sub = [a.providerName, a.plan].filter(Boolean).join(" ");
  const slots: (SlotModel | null)[] = slotWindows(a).map((w) => ({
    name: quotaWindowName(w.name),
    short: quotaWindowShort(w.name),
    used: w.used,
    status: w.status,
    passed: resetPassed(w, now),
  }));
  const balance = slots.length ? "" : a.balance;
  while (slots.length < 2) slots.push(null);
  const out = runOutAt(a, now);
  const reset = nextReset(a, now);
  let when = balance ? "" : "—";
  if (out !== null) when = windowRunOutText(out, now);
  else if (reset !== null) when = t("Resets {date}", { date: shortTime(new Date(reset).toISOString(), now) });
  return {
    key: rowKeyOf("a", a.id),
    name,
    sub,
    title: [`${name} ${sub}`.trim(), name !== a.account ? a.account : ""].filter(Boolean).join(" · "),
    risk: riskOf(a, now),
    badge: badgeOf(a, now),
    attention: a.attention?.short || "",
    errors: a.recentErrors,
    hits: a.limitHits.count,
    cooldownUntil: a.cooldownUntil,
    slots,
    balance,
    when,
    whenTone: out !== null ? "warn-text" : "",
  };
}

function RowBadge({ m }: { m: RowModel }) {
  switch (m.badge) {
    case "disabled":
      return <Badge kind="off">{t("Disabled")}</Badge>;
    case "removed":
      return <Badge kind="off">{t("Removed")}</Badge>;
    case "attention":
      return <Badge kind="danger">{m.attention}</Badge>;
    case "cooling":
      return <CooldownBadge until={m.cooldownUntil as string} />;
    case "failing":
      return <Badge kind="danger">{t("1h errors: {n}", { n: fmtCount(m.errors) })}</Badge>;
    case "hits":
      return <Badge kind="warn">{t("{n} limit {n:hit|hits}", { n: m.hits })}</Badge>;
    case "stale":
      return <Badge kind="off">{t("Stale reading")}</Badge>;
    default:
      return null;
  }
}

function Slot({ s, empty = "—" }: { s: SlotModel | null; empty?: string }) {
  if (!s) return <span className="faint">{empty}</span>;
  // A phone's row has room for the short words only; the panel says it waits for a reading.
  if (s.passed)
    return (
      <WindowMeter
        name={s.name}
        shortName={s.short}
        used={0}
        text={t("Reset · awaiting reading")}
        short={t("Has reset")}
      />
    );
  return <WindowMeter name={s.name} shortName={s.short} used={s.used} tone={s.status} />;
}

interface ItemProps {
  m: RowModel;
  open: boolean;
  onToggle: (key: string) => void;
  onClose: (key: string) => void;
  children?: React.ReactNode;
}

/** A row and, while it is open, its panel; the row's header stays in view while the panel scrolls by. */
function Item({
  rowKey,
  open,
  className,
  head,
  onToggle,
  onClose,
  children,
}: {
  rowKey: string;
  open: boolean;
  className: string;
  head: React.ReactNode;
  onToggle: (key: string) => void;
  onClose: (key: string) => void;
  children?: React.ReactNode;
}) {
  const panelId = panelIdOf(rowKey);
  return (
    <div
      className={`acct-item${rowKey.startsWith("k:") ? " key" : ""}${open ? " open" : ""}`}
      onKeyDown={(e) => {
        if (!open || e.key !== "Escape" || imeKey(e.nativeEvent)) return;
        e.preventDefault();
        e.stopPropagation();
        onClose(rowKey);
      }}
    >
      <div
        className={`acct-row ${className}`}
        role="button"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        data-row={rowKey}
        {...pressable(() => onToggle(rowKey))}
      >
        <ExpandCaret open={open} />
        {head}
      </div>
      {open && (
        <div className="acct-panel" id={panelId}>
          {children}
        </div>
      )}
    </div>
  );
}

const AccountItem = memo(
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

/* ------------------------------ Account panel ------------------------------ */

function PanelLinks({
  links,
  onClose,
  rowKey,
}: {
  links: React.ReactNode;
  onClose: (key: string) => void;
  rowKey: string;
}) {
  return (
    <div className="acct-links">
      {links}
      <span className="grow" />
      <button type="button" className="text action" onClick={() => onClose(rowKey)}>
        {t("Collapse")}
      </button>
    </div>
  );
}

function shareList(list: AccountKeyShare[], more = 0): string {
  const shown = list.slice(0, 3).map((x) => `${x.name} ${fmtPct(x.share, 0)}`);
  const rest = list.length - shown.length + more;
  if (rest > 0) shown.push(t("{n} more", { n: rest }));
  return shown.join(" · ");
}

/** Past cycles the panel lists, the latest first. */
const MAX_PAST_ROWS = 6;

/** "11-25–12-02", or "12-04 08:00–13:00" for a cycle within a day. */
function cycleSpan(start: string, end: string): string {
  const a = fmtClock(start);
  const b = fmtClock(end);
  return a.slice(0, 5) === b.slice(0, 5) ? `${a}–${b.slice(6)}` : `${a.slice(0, 5)}–${b.slice(0, 5)}`;
}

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

function AccountPanel({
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
              {t("This cycle ({window}) since {date}: {cost} at list price", {
                window: windowLabel,
                date: fmtClock(c.start),
                cost: fmtMoney(c.cost),
              })}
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
                      <td>{cycleSpan(p.start, p.end)}</td>
                      <td className="n">{p.peak}%</td>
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

/* ------------------------------ Gateway keys ------------------------------ */

interface KeyModel {
  key: string;
  name: string;
  off: boolean;
  tab: KeyTab;
  /** Tab "limited": the tightest limit. */
  limit: { label: string; short: string; pct: number; figure: string; full: boolean } | null;
  when: string;
  concurrency: number | null;
  /** Tabs "unlimited" and "idle": their two figures. */
  first: string;
  second: string;
  secondTone: string;
}

function keyModel(
  k: AccountKeyRow | undefined,
  idle: IdleKey | undefined,
  tab: KeyTab,
  keepDays: number | string,
  now: number,
): KeyModel {
  const id = (k || idle)?.id as string;
  const base: KeyModel = {
    key: rowKeyOf("k", id),
    name: (k || idle)?.name as string,
    off: Boolean((k || idle)?.off),
    tab,
    limit: null,
    when: "",
    concurrency: k?.maxConcurrency ?? null,
    first: "",
    second: "",
    secondTone: "",
  };
  if (tab === "idle") {
    base.first = idle?.last
      ? t("Last request {time} ({ago})", { time: fmtClock(idle.last), ago: fmtAgo(idle.last) })
      : t("No requests in the last {n}d", { n: keepDays });
    if (idle?.lastRejected) {
      base.second = t("Request locally rejected ({time})", { time: fmtClock(idle.lastRejected) });
      base.secondTone = "warn-text";
    }
    return base;
  }
  if (!k) return base;
  if (tab === "unlimited") {
    base.first = t("In range {cost}", { cost: fmtMoney(k.periodCost) });
    base.second = k.burnPerHour > 0 ? t("{cost}/h over 24h", { cost: fmtMoney(k.burnPerHour) }) : "";
    return base;
  }
  const tight = tightestLimit(k);
  if (tight) {
    const l = tight.limit;
    const fmt = tight.tokens ? fmtCompact : fmtMoney;
    base.limit = {
      label: tight.tokens ? t("{limit} (tokens)", { limit: periodName(l.period) }) : periodName(l.period),
      short: tight.tokens
        ? t("{limit} tokens@@short limit name", { limit: periodShort(l.period) })
        : periodShort(l.period),
      pct: tight.pct,
      figure: `${fmt(tight.tokens ? l.tokens : l.cost)}/${fmt((tight.tokens ? l.tokenLimit : l.costLimit) || 0)}`,
      full: l.spent || tight.pct >= 100,
    };
  }
  const out = keyRunOutAt(k);
  if (out !== null) base.when = t("Over its limit in {when}", { when: forecastText(out, now) });
  return base;
}

/** A key limit's share coloured as a quota window's figure is (QuotaWindow). */
function limitTone(pct: number): QuotaPace["status"] {
  if (pct >= 85) return "danger";
  return pct >= 70 ? "warn" : "ok";
}

const KeyItem = memo(
  function KeyItem({ m, open, onToggle, onClose, children }: Omit<ItemProps, "m"> & { m: KeyModel }) {
    return (
      <Item
        rowKey={m.key}
        open={open}
        className={`key-row tab-${m.tab}`}
        onToggle={onToggle}
        onClose={onClose}
        head={
          <>
            <span className="acct-name" data-slot="name" data-full={m.name}>
              <b>{m.name}</b>
            </span>
            {m.tab === "limited" ? (
              <>
                <span className="acct-win a key-limit" data-slot="limit">
                  {m.limit ? (
                    <WindowMeter
                      name={m.limit.label}
                      shortName={m.limit.short}
                      used={m.limit.pct}
                      tone={limitTone(m.limit.pct)}
                      figure={m.limit.figure}
                    />
                  ) : (
                    <span className="faint">—</span>
                  )}
                </span>
                <span className="acct-when warn-text" data-slot="when">
                  {m.when}
                </span>
              </>
            ) : (
              <>
                <span className="acct-win a" data-slot="first">
                  {m.first}
                </span>
                <span className={`acct-when ${m.secondTone}`} data-slot="second">
                  {m.second}
                </span>
              </>
            )}
            {m.tab !== "idle" && (
              <span className="acct-conc" data-slot="concurrency">
                {m.concurrency !== null && (
                  <>
                    <span className="long-name">{t("Max concurrency {n}", { n: m.concurrency })}</span>
                    <span className="short-name">{t("{n} at once@@short concurrency", { n: m.concurrency })}</span>
                  </>
                )}
              </span>
            )}
            {m.off && (
              <span className="acct-badge" data-slot="badge">
                <Badge kind="off">{t("Disabled")}</Badge>
              </span>
            )}
          </>
        }
      >
        {children}
      </Item>
    );
  },
  (prev, next) =>
    prev.open === next.open &&
    JSON.stringify(prev.m) === JSON.stringify(next.m) &&
    (!next.open || prev.children === next.children),
);

/** When a key limit's cost runs out at the pace it is read at; a total limit never resets, so says nothing of one. */
function runsOutText(l: KeyLimitForecast, at: string): string {
  const when = { time: fmtClock(at), until: fmtUntil(at) };
  if (l.period === "total") {
    return l.fromCycle
      ? t("Runs out {time} ({until}) at the pace so far", when)
      : t("Runs out {time} ({until}) at the last 24h rate", when);
  }
  return l.fromCycle
    ? t("Runs out {time} ({until}) at this cycle's pace, before it resets", when)
    : t("Runs out {time} ({until}) at the last 24h rate, before it resets", when);
}

/** When a key limit's tokens run out at the pace of its cycle so far. */
function tokensRunOutText(l: KeyLimitForecast, at: string): string {
  const when = { time: fmtClock(at), until: fmtUntil(at) };
  return l.period === "total"
    ? t("Tokens run out {time} ({until}) at the pace so far", when)
    : t("Tokens run out {time} ({until}) at this cycle's pace, before it resets", when);
}

function KeyPanel({
  k,
  idle,
  onGo,
  onCopy,
  onClose,
}: {
  k: AccountKeyRow | undefined;
  idle: IdleKey | undefined;
  onGo: (changes: UrlChanges) => void;
  onCopy: (text: string, btn: HTMLElement | null, what: string) => void;
  onClose: (key: string) => void;
}) {
  const item = (k || idle) as AccountKeyRow | IdleKey;
  const key = rowKeyOf("k", item.id);
  const kv = (label: string, value: React.ReactNode) => (
    <span className="kv">
      <span className="acct-k">{label}</span> {value}
    </span>
  );
  const sep = (list: React.ReactNode[]) =>
    list.map((x, i) => (
      <React.Fragment key={i}>
        {i > 0 && " · "}
        {x}
      </React.Fragment>
    ));
  return (
    <>
      <div className="acct-blocks">
        {k?.limits.some(capped) && (
          <section className="acct-block">
            <h4>{t("Budget")}</h4>
            {k.limits.filter(capped).map((l, i) => {
              const notes: React.ReactNode[] = [];
              if (l.costLimit) {
                notes.push(
                  l.fromCycle
                    ? t("{cost}/h this cycle", { cost: fmtMoney(l.costPerHour) })
                    : t("{cost}/h over 24h", { cost: fmtMoney(l.costPerHour) }),
                );
              }
              if (l.tokenLimit && l.tokensPerHour !== null) {
                notes.push(t("{tokens} tokens/h this cycle", { tokens: fmtCompact(l.tokensPerHour) }));
              }
              if (l.runsOutAt) {
                notes.push(
                  <span key="cost" className="warn-text aa-forecast">
                    {runsOutText(l, l.runsOutAt)}
                  </span>,
                );
              }
              if (l.tokensRunOutAt) {
                notes.push(
                  <span key="tokens" className="warn-text aa-forecast">
                    {tokensRunOutText(l, l.tokensRunOutAt)}
                  </span>,
                );
              }
              // A total limit has no reset to run out before.
              if (!l.spent && !l.runsOutAt && !l.tokensRunOutAt && l.period !== "total") {
                notes.push(t("Does not run out before it resets"));
              }
              return (
                <div key={i} className="key-limit-line">
                  {l.costLimit ? <LimitWindow limit={l} /> : null}
                  {l.tokenLimit ? <LimitWindow limit={l} unit="tokens" /> : null}
                  <div className="acct-note">{sep(notes)}</div>
                </div>
              );
            })}
          </section>
        )}
        <div className="acct-col">
          {k && (
            <section className="acct-block">
              <h4>{t("Cost")}</h4>
              <div>
                {sep([
                  kv(t("Today"), fmtMoney(k.spend.today?.cost)),
                  kv(t("This month"), fmtMoney(k.spend.month?.cost)),
                  kv(t("Cumulative"), fmtMoney(k.spend.total?.cost)),
                  kv(t("In range"), `${fmtMoney(k.periodCost)} (${t("×{n}", { n: fmtCount(k.periodCalls) })})`),
                  ...(k.burnPerHour > 0 ? [t("{cost}/h over 24h", { cost: fmtMoney(k.burnPerHour) })] : []),
                ])}
              </div>
            </section>
          )}
          <section className="acct-block">
            <h4>{t("Scope")}</h4>
            {k && (
              <>
                <div title={scopeTip(k)}>
                  <span className="acct-k">{t("Upstream account")}</span>{" "}
                  {k.accounts.length ? k.accounts.join(t(", ")) : t("All accounts")}
                </div>
                <div>
                  <span className="acct-k">{t("Models")}</span> {fmtModelList(k.models, t("All models"))}
                </div>
                {k.maxConcurrency !== null && <div>{t("Max concurrency {n}", { n: k.maxConcurrency })}</div>}
              </>
            )}
            <div>
              {sep([
                <span key="m" className="mono">
                  {item.masked}
                </span>,
                ...(item.off ? [t("Disabled")] : []),
                ...(k?.admin ? [t("Manageable")] : []),
              ])}
            </div>
          </section>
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
              onClick={leaveBy(onGo, { view: "usage", callerKey: filterValueOf(item.id) })}
            >
              {t("Usage")}
            </button>
            <button
              type="button"
              className="text action"
              onClick={(e) => onCopy(item.name, e.currentTarget, ` ${t("Key name")}`)}
            >
              {t("Copy name")}
            </button>
          </>
        }
      />
    </>
  );
}

/* ------------------------------ The view ------------------------------ */

/** How often the view's clock moves on while its data stays the same. */
const CLOCK_STEP_MS = 30_000;

/**
 * The time the rows' states are read at: when the data arrived, then every CLOCK_STEP_MS, and just after the next
 * reset, run-out or cooldown end the data names, so a row changes state then without new data.
 */
function useViewClock(accounts: readonly AccountRow[]): number {
  const [tick, setTick] = useState(0);
  const now = useMemo(() => Date.now(), [accounts, tick]);
  useEffect(() => {
    const next = nextChangeAt(accounts, now);
    const wait = next === null ? CLOCK_STEP_MS : Math.min(CLOCK_STEP_MS, next - Date.now() + 100);
    const timer = window.setTimeout(() => setTick((n) => n + 1), Math.max(0, wait));
    return () => window.clearTimeout(timer);
  }, [accounts, now]);
  return now;
}

/** Gives a list text cut short by its ellipsis its whole (`data-full`) as a title, and none to a text shown whole. */
function markCut(): void {
  for (const el of document.querySelectorAll<HTMLElement>(".acct-list [data-full]")) {
    if (el.scrollWidth > el.clientWidth) el.title = el.dataset.full || "";
    else el.removeAttribute("title");
  }
}

/** Marks cut texts after each draw and as the page's width changes. */
function useCutTitles(): void {
  useLayoutEffect(markCut);
  useEffect(() => {
    const observer = new ResizeObserver(markCut);
    observer.observe(document.documentElement);
    return () => observer.disconnect();
  }, []);
}

/** A list's layout, kept across refreshes until `key` (the sort, filters and range) changes. */
function useHeldLayout(key: string, fresh: Layout): Layout {
  const held = useRef<{ key: string; layout: Layout } | null>(null);
  const prev = held.current;
  const layout = prev && prev.key === key ? keepOrder(prev.layout, fresh) : fresh;
  held.current = { key, layout };
  return layout;
}

export function AccountsView({
  state,
  acctState,
  open,
  acctSort,
  keyTab,
  showOff,
  onUi,
  onGo,
  onFillAi,
  onCopy,
  onOpenSettings,
}: AccountsViewProps) {
  const d = state.data;
  const now = useViewClock(d.accounts);
  useCutTitles();
  const keyFilter = state.filter?.callerKey || "";
  const keyPass = filterMatcher(keyFilter);
  let costLabel = t("Cost");
  if (keyPass) costLabel = onlyFilterValue(keyFilter) ? t("Cost for this key") : t("Cost for the filtered keys");
  const keepDays = state.ledger?.keepDays || "";

  const matchState = (a: AccountRow) => {
    if (acctState === "alert")
      return a.windows.some((w) => w.stops && w.status !== "ok") || a.recentErrors >= 3 || a.limitHits.count > 0;
    if (acctState === "cooldown") return Boolean(a.cooldownUntil);
    if (acctState === "inactive") return isInactive(a);
    return true;
  };
  const shown = d.accounts.filter(matchState);
  const byId = new Map(shown.map((a) => [a.id, a]));
  const orderKey = `${JSON.stringify(state.filter)}|${acctState}|${acctSort}`;
  const layout = useHeldLayout(orderKey, orderAccounts(shown, acctSort, now));

  const keys = (d.keys || []).filter((k) => !keyPass || keyPass(k.id));
  const idle = d.idle.filter((k) => !keyPass || keyPass(k.id));
  const keyById = new Map(keys.map((k) => [k.id, k]));
  const idleById = new Map(idle.map((k) => [k.id, k]));
  const keyLayout = useHeldLayout(JSON.stringify(state.filter), orderKeys(keys, idle));
  // A key row the address opens (`row=k:<id>`, as the hub links to it) shows under the tab that lists it; a tab picked
  // while it is open stays.
  const openKeyTab = open.startsWith("k:") ? keyTabOf(keyLayout, open.slice(2)) : null;
  useEffect(() => {
    if (openKeyTab && openKeyTab !== keyTab) onUi({ keyTab: openKeyTab });
  }, [open, openKeyTab]);

  // The clicked row keeps its place on screen as panels open and close: a panel above it may close, and an open
  // row's header that stuck under the page's header goes back to its place in the list.
  const anchorRef = useRef<{ key: string; top: number } | null>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const onToggle = useCallback(
    (key: string) => {
      const el = rowEl(key);
      anchorRef.current = el ? { key, top: el.getBoundingClientRect().top } : null;
      onUi({ open: openRef.current === key ? "" : key });
    },
    [onUi],
  );
  const onClose = useCallback(
    (key: string) => {
      const el = rowEl(key);
      anchorRef.current = el ? { key, top: el.getBoundingClientRect().top } : null;
      onUi({ open: "" });
      el?.focus({ preventScroll: true });
    },
    [onUi],
  );
  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    anchorRef.current = null;
    const el = anchor && rowEl(anchor.key);
    if (!anchor || !el) return;
    const moved = el.getBoundingClientRect().top - anchor.top;
    if (Math.abs(moved) > 0.5) window.scrollBy(0, moved);
  }, [open]);

  /** Opens a row named in the summary, scrolling only if it is off screen. */
  const reveal = (key: string) => {
    if (open !== key) onUi({ open: key });
    requestAnimationFrame(() => {
      const el = rowEl(key);
      if (!el) return;
      const r = el.getBoundingClientRect();
      const top = document.querySelector<HTMLElement>("header.bar")?.offsetHeight || 0;
      if (r.top < top || r.bottom > window.innerHeight) el.scrollIntoView({ block: "start" });
      el.focus({ preventScroll: true });
    });
  };

  // The summary reads the live data, so it names accounts that became urgent after the order was set.
  const enabled = shown.filter((a) => !isInactive(a));
  const urgentNow = enabled.filter((a) => needsAttention(a, now));
  const shownUrgent = new Set(layout.find(([g]) => g === "urgent")?.[1] || []);
  const newlyUrgent = acctSort === "urgent" ? urgentNow.filter((a) => !shownUrgent.has(a.id)) : [];
  let first: { a: AccountRow; at: number } | null = null;
  for (const a of enabled) {
    const at = runOutAt(a, now);
    if (at !== null && (!first || at < first.at)) first = { a, at };
  }
  const nearKeys = keys.filter((k) => nearBudget(k, now)).length;
  const tags = twinTags(d.accounts);
  const nameButton = (a: AccountRow) => {
    const name = rowName(a, tags.get(a.id), false);
    return (
      <button
        key={a.id}
        type="button"
        className="text acct-jump"
        title={a.account && name !== a.account ? `${name} · ${a.account}` : undefined}
        onClick={() => reveal(rowKeyOf("a", a.id))}
      >
        {name}
      </button>
    );
  };
  const summary: React.ReactNode[] = [];
  // By urgency, the list's own group header counts them.
  if (urgentNow.length && acctSort !== "urgent")
    summary.push(<span key="n">{t("Needs attention {n}", { n: urgentNow.length })}</span>);
  if (newlyUrgent.length) {
    summary.push(
      <span key="new">
        {t("Newly urgent")} {newlyUrgent.map(nameButton)}
      </span>,
    );
  }
  if (first) {
    summary.push(
      first.at <= now ? (
        <span key="first">
          {t("Runs out now")} {nameButton(first.a)}
        </span>
      ) : (
        <span key="first">
          {t("Runs out first")} {nameButton(first.a)} {forecastText(first.at, now)}
        </span>
      ),
    );
  }
  if (nearKeys) summary.push(<span key="keys">{t("Keys near budget {n}", { n: nearKeys })}</span>);

  const panelOf = (a: AccountRow) => (
    <AccountPanel a={a} now={now} costLabel={costLabel} onGo={onGo} onFillAi={onFillAi} onClose={onClose} />
  );
  const accountItems = (ids: string[]) =>
    ids.map((id) => {
      const a = byId.get(id);
      if (!a) return null;
      const key = rowKeyOf("a", id);
      const isOpen = open === key;
      return (
        <AccountItem
          key={id}
          m={rowModel(a, now, tags.get(id) || "")}
          open={isOpen}
          onToggle={onToggle}
          onClose={onClose}
        >
          {isOpen ? panelOf(a) : null}
        </AccountItem>
      );
    });

  const offIds = layout.find(([g]) => g === "off")?.[1].filter((id) => byId.has(id)) || [];
  const listGroups = layout.filter(([g, ids]) => g !== "off" && ids.some((id) => byId.has(id)));

  let accountsBody: React.ReactNode;
  if (!shown.length) {
    accountsBody = <div className="acct-empty faint">{t("No accounts match the current filters")}</div>;
  } else {
    accountsBody = (
      <>
        {listGroups.map(([g, ids]) => {
          const present = ids.filter((id) => byId.has(id));
          return (
            <div key={g} className="acct-group">
              {g !== "all" && (
                <div className="acct-group-head">
                  {g === "urgent"
                    ? t("Needs attention ({n})", { n: present.length })
                    : t("Normal ({n})", { n: present.length })}
                </div>
              )}
              {accountItems(present)}
            </div>
          );
        })}
        {offIds.length > 0 && (
          <div className={`acct-group acct-fold${showOff ? " open" : ""}`}>
            <button
              type="button"
              className="acct-fold-head"
              aria-expanded={showOff}
              onClick={() => onUi({ showOff: !showOff })}
            >
              <ExpandCaret open={showOff} />
              {t("Disabled/removed ({n})", { n: offIds.length })}
            </button>
            {showOff && accountItems(offIds)}
          </div>
        )}
      </>
    );
  }

  const renderKeys = () => {
    if (!d.hasAdmin) {
      return (
        <Card>
          <div className="quota-reset">
            <span>
              {t(
                "Configure an admin key to view each gateway key's limits, spend, available accounts, and keys with zero requests in this time range.",
              )}{" "}
              <button type="button" className="text action" onClick={onOpenSettings}>
                {t("Open plugin settings")}
                <ArrowIcon dir="right" />
              </button>
            </span>
          </div>
        </Card>
      );
    }
    if (d.keysError) {
      return (
        <Card>
          <div className="bad">{t("Failed to read gateway keys: {error}", { error: d.keysError })}</div>
        </Card>
      );
    }
    const ids = (keyLayout.find(([g]) => g === keyTab)?.[1] || []).filter((id) =>
      keyTab === "idle" ? idleById.has(id) : keyById.has(id),
    );
    let empty = "";
    if (!ids.length) {
      if (keyTab === "limited") empty = t("No keys have budget limits set");
      else if (keyTab === "idle") empty = t("All existing keys had requests in this time range");
      else empty = t("Every key with requests has a limit");
    }
    return (
      <Card className="acct-list">
        {ids.map((id) => {
          const k = keyById.get(id);
          const ik = idleById.get(id);
          const key = rowKeyOf("k", id);
          const isOpen = open === key;
          return (
            <KeyItem
              key={id}
              m={keyModel(k, ik, keyTab, keepDays, now)}
              open={isOpen}
              onToggle={onToggle}
              onClose={onClose}
            >
              {isOpen ? <KeyPanel k={k} idle={ik} onGo={onGo} onCopy={onCopy} onClose={onClose} /> : null}
            </KeyItem>
          );
        })}
        {empty && <div className="acct-empty faint">{empty}</div>}
        {keyTab === "idle" && ids.length > 0 && (
          <div className="acct-note">
            {t("Last request only checks the last {n}d and excludes local rejections", { n: keepDays })}
          </div>
        )}
      </Card>
    );
  };

  const keyCount = (tab: KeyTab) =>
    (keyLayout.find(([g]) => g === tab)?.[1] || []).filter((id) =>
      tab === "idle" ? idleById.has(id) : keyById.has(id),
    ).length;

  return (
    <>
      <div className="acct-summary" aria-live="polite">
        {summary.length
          ? summary.map((x, i) => (
              <React.Fragment key={i}>
                {i > 0 && <span className="sep">·</span>}
                {x}
              </React.Fragment>
            ))
          : !urgentNow.length && <span className="faint">{t("No account needs attention")}</span>}
        <span className="acct-scope faint">{t("Rows show the state now; the range sets the In range figures")}</span>
      </div>
      <div className="section">
        <span className="label">{t("Upstream accounts")}</span>
        <SegGroup
          className="acct-states"
          label={t("Status")}
          items={ACCT_STATES.map(([id, name, short]) => [id, t(name), t(short)] as const)}
          current={acctState}
          onSelect={(id) => onUi({ acctState: id })}
        />
        <span className="grow" />
        <SegGroup
          label={t("Sort by")}
          items={[
            ["urgent", t("Urgency")],
            ["reset", t("Reset")],
            ["name", t("Name")],
          ]}
          current={acctSort}
          onSelect={(id: AccountSort) => onUi({ acctSort: id })}
        />
      </div>
      <Card className="acct-list">{accountsBody}</Card>

      <div className="section">
        <span className="label">{t("Gateway key")}</span>
        <span className="grow" />
        {d.hasAdmin && !d.keysError && (
          <SegGroup
            items={[
              ["limited", t("With limits {n}", { n: keyCount("limited") })],
              ["unlimited", t("No limit {n}", { n: keyCount("unlimited") })],
              ["idle", t("No requests {n}", { n: keyCount("idle") })],
            ]}
            current={keyTab}
            onSelect={(id: KeyTab) => onUi({ keyTab: id })}
          />
        )}
      </div>
      {renderKeys()}
    </>
  );
}
