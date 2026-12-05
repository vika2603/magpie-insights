// A gateway key's row and the panel it opens: its limits and when they run out, its scope, and its use in the range.
import React, { memo } from "react";
import { capped, forecastText, keyRunOutAt, tightestLimit } from "../../shared/accountState";
import { filterValueOf } from "../../shared/filters";
import { t } from "../../shared/i18n";
import type { AccountKeyRow, IdleKey } from "../../shared/views";
import { scopeTip } from "../accountNames";
import type { KeyTab } from "../accountsOrder";
import { limitTone, runsOutText, tokensRunOutText } from "../accountsText";
import { LimitWindow, WindowMeter } from "../components/Meters";
import { Badge } from "../components/Primitives";
import { fmtAgo, fmtClock, fmtCompact, fmtCount, fmtModelList, fmtMoney, periodName, periodShort } from "../format";
import type { UrlChanges } from "../urlState";
import { Item, type ItemProps, leaveBy, PanelLinks, rowKeyOf } from "./AccountRows";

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

export function keyModel(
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

export const KeyItem = memo(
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

export function KeyPanel({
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
