import React, { useState } from "react";
import { pad2 } from "../../shared/days";
import { filterMatcher, filterValueOf, onlyFilterValue, parseFilterValue } from "../../shared/filters";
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
import { SegGroup } from "../components/Controls";
import { ArrowIcon } from "../components/Icons";
import { BurnSpark, LimitWindow, QuotaTrack, QuotaWindow } from "../components/Meters";
import {
  Badge,
  BrandDot,
  brandOf,
  Card,
  CardNote,
  CostDelta,
  ErrCount,
  HitRate,
  pressable,
} from "../components/Primitives";
import { SortTh, TableScroll, Th } from "../components/Table";
import { fmtAgo, fmtClock, fmtCount, fmtModelList, fmtMoney, fmtPct, fmtUntil } from "../format";
import { useTicking } from "../ticker";
import type { UrlChanges } from "../urlState";
import "../styles/accounts-analysis.css";

export interface AccountsViewProps {
  state: LoadedPage<"accounts">;
  acctState: string;
  showUnlimited: boolean;
  onToggleUnlimited: () => void;
  onGo: (changes: UrlChanges) => void;
  onAskAi: (prompt: string) => void;
  onCopy: (text: string, btn: HTMLElement | null, what: string) => void;
  onOpenSettings: () => void;
}

type Layout = "cards" | "table";
type SortKey =
  | "account"
  | "plan"
  | "state"
  | "used"
  | "runsOut"
  | "reset"
  | "cost"
  | "cycle"
  | "errors"
  | "hits"
  | "lastUsed";

// The page runs in a sandboxed frame where storage may be refused; the choice then lasts for the page.
const LAYOUT_KEY = "insights.accountsLayout";
function readLayout(): Layout {
  try {
    return window.localStorage.getItem(LAYOUT_KEY) === "table" ? "table" : "cards";
  } catch {
    return "cards";
  }
}
function saveLayout(v: Layout) {
  try {
    window.localStorage.setItem(LAYOUT_KEY, v);
  } catch {
    /* kept in memory only */
  }
}

const ms = (iso: string | null | undefined): number | null => {
  const v = Date.parse(iso || "");
  return Number.isFinite(v) ? v : null;
};

/** Filters that leave only this account's requests, with the key and provider filters cleared. */
const drillOf = (a: AccountRow): UrlChanges => ({
  account: a.drill.account ? filterValueOf(a.drill.account) : null,
  provider: a.drill.provider ? filterValueOf(a.drill.provider) : null,
  callerKey: null,
});

function stateLabel(a: AccountRow, cooling = Boolean(a.cooldownUntil)): string {
  if (cooling) return t("Cooling down");
  if (a.state === "disabled") return t("Disabled");
  if (a.state === "removed") return t("Removed");
  if (a.keyServed) return t("API key");
  if (a.remote) return t("Remote");
  return a.state === "active" ? t("Enabled") : "";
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
  const text = `${t("Cooling down")} · ${fmtLeft(left)}`;
  return (
    <Badge kind="warn" title={`${text} · ${t("Cooldown until {time}", { time: fmtClock(until) })}`}>
      {text}
    </Badge>
  );
}

/** The state of an account cooling down until `until`, which changes when the cooldown ends. */
function CoolingState({ a, until }: { a: AccountRow; until: string }) {
  const cooling = useTicking((now) => Date.parse(until) > now);
  return <>{stateLabel(a, cooling) || <span className="faint">—</span>}</>;
}

function planTerm(a: AccountRow): string {
  if (!a.until) return "";
  const date = fmtClock(a.until).slice(0, 5);
  if (a.renew === "auto") return t("Renews {date}", { date });
  if (a.renew === "off") return t("Expires {date}", { date });
  return t("Plan until {date}", { date });
}

function sortValue(a: AccountRow, by: SortKey): number | string {
  const w = a.quota;
  switch (by) {
    case "account":
      return `${a.providerName} ${a.alias || a.account}`.toLowerCase();
    case "plan":
      return a.plan.toLowerCase();
    case "state":
      return stateLabel(a);
    case "used":
      return w ? w.used : -1;
    case "runsOut":
      return ms(w?.etaAt) ?? Number.POSITIVE_INFINITY;
    case "reset":
      return ms(w?.resetsAt) ?? Number.POSITIVE_INFINITY;
    case "cycle":
      return a.cycle?.cost ?? -1;
    case "errors":
      return a.recentErrors;
    case "hits":
      return a.limitHits.count;
    case "lastUsed":
      return ms(a.lastUsed) ?? 0;
    default:
      return a.cost;
  }
}

/** Keys whose natural order is ascending: names and times still to come. */
const ASCENDING: readonly SortKey[] = ["account", "plan", "state", "runsOut", "reset"];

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

export function AccountsView({
  state,
  acctState,
  showUnlimited,
  onToggleUnlimited,
  onGo,
  onAskAi,
  onCopy,
  onOpenSettings,
}: AccountsViewProps) {
  const d = state.data;
  const keyFilter = state.filter?.callerKey || "";
  const keyPass = filterMatcher(keyFilter);
  const keySpec = parseFilterValue(keyFilter);
  const keyCostLabel = onlyFilterValue(keyFilter) ? t("Cost for this key") : t("Cost for the filtered keys");
  const [layout, setLayout] = useState<Layout>(readLayout);
  const [sort, setSort] = useState<{ by: SortKey; desc: boolean }>({ by: "cost", desc: true });

  const matchState = (a: AccountRow) => {
    if (acctState === "alert")
      return (a.quota && a.quota.status !== "ok") || a.recentErrors >= 3 || a.limitHits.count > 0;
    if (acctState === "cooldown") return Boolean(a.cooldownUntil);
    if (acctState === "inactive") return a.state === "disabled" || a.state === "removed";
    return true;
  };
  const shownAccounts = d.accounts.filter(matchState);

  const renderResetNode = (w: QuotaPace) => {
    const parts: React.ReactNode[] = [];
    if (w.resetsAt) {
      parts.push(
        <span key="r">
          {t("Resets {time} · {until}", { time: fmtClock(w.resetsAt), until: fmtUntil(w.resetsAt) })}
        </span>,
      );
    }
    if (w.runsOutAt) {
      parts.push(
        <span key="o" className="warn-text">
          {t("{amount} expire {time}", { amount: w.runsOut, time: fmtClock(w.runsOutAt) })}
        </span>,
      );
    }
    if (w.aside) parts.push(<span key="a">{t("Does not stop the account")}</span>);
    if (w.status !== "ok" && w.note) {
      parts.push(
        <span key="n" className="quota-pace over">
          {w.note}
        </span>,
      );
    }
    if (!parts.length) return null;
    return parts.map((p, idx) => (
      <React.Fragment key={idx}>
        {idx > 0 && " · "}
        {p}
      </React.Fragment>
    ));
  };

  const renderWindow = (w: QuotaPace, key?: string) => (
    <QuotaWindow
      key={key}
      name={w.name}
      usedPct={w.used}
      figure={w.unlimited ? t("Unlimited") : w.figure || undefined}
      elapsed={w.elapsed}
      tone={w.unlimited || w.textOnly ? "default" : undefined}
      reset={renderResetNode(w)}
    />
  );

  const renderKeysSection = () => {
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

    const list = (d.keys || []).filter((k) => !keyPass || keyPass(k.id));
    const capped = (l: KeyLimitForecast) => Boolean(l.costLimit || l.tokenLimit);
    const limited = list.filter((k) => k.limits.some(capped));
    const unlimited = list.filter((k) => !k.limits.some(capped));
    const idleList = d.idle.filter((k) => !keyPass || keyPass(k.id));

    const renderKeyRow = (k: AccountKeyRow) => {
      const limits = k.limits.filter(capped);
      return (
        <tr key={k.id} {...pressable(() => onGo({ view: "overview", callerKey: filterValueOf(k.id) }))}>
          <td>
            <span className="aa-link">{k.name}</span> {k.off && <Badge kind="off">{t("Disabled")}</Badge>}
            {k.admin && <Badge kind="ctx">{t("Manageable")}</Badge>}
            {!k.periodCalls && <Badge kind="off">{t("No requests in range")}</Badge>}
            <div className="faint mono">{k.masked}</div>
          </td>
          <td className="n">
            {fmtMoney(k.periodCost)}
            <div className="faint">{t("×{n}", { n: fmtCount(k.periodCalls) })}</div>
            {k.burnPerHour > 0 && (
              <div className="faint">{t("{cost}/h over 24h", { cost: fmtMoney(k.burnPerHour) })}</div>
            )}
          </td>
          <td className="limit">
            {limits.length > 0 ? (
              limits.map((l, idx) => (
                <React.Fragment key={idx}>
                  {l.costLimit ? <LimitWindow limit={l} /> : null}
                  {l.tokenLimit ? <LimitWindow limit={l} unit="tokens" /> : null}
                  {l.runsOutAt && <div className="warn-text aa-forecast">{runsOutText(l, l.runsOutAt)}</div>}
                  {l.tokensRunOutAt && (
                    <div className="warn-text aa-forecast">{tokensRunOutText(l, l.tokensRunOutAt)}</div>
                  )}
                </React.Fragment>
              ))
            ) : (
              <span className="faint">{t("No limit")}</span>
            )}
          </td>
          <td className="n">{fmtMoney(k.spend.today?.cost)}</td>
          <td className="n opt-col-sm">{fmtMoney(k.spend.month?.cost)}</td>
          <td className="n opt-col">{fmtMoney(k.spend.total?.cost)}</td>
          <td>
            <div className="msg">
              {k.accounts.length ? k.accounts.join(t(", ")) : <span className="faint">{t("All accounts")}</span>}
            </div>
            <div className="msg mono faint">{fmtModelList(k.models, t("All models"))}</div>
            {k.maxConcurrency != null && (
              <div className="faint narrow-only">{t("Max concurrency {n}", { n: k.maxConcurrency })}</div>
            )}
          </td>
          <td className="n opt-col">{k.maxConcurrency ?? "—"}</td>
          <td className="opt-col-sm">
            <button type="button" className="text" onClick={(e) => onCopy(k.name, e.currentTarget, t("Key name"))}>
              {t("Copy name")}
            </button>
          </td>
        </tr>
      );
    };

    return (
      <>
        <Card
          head={
            <>
              <b>{t("Key limit progress & concurrency")}</b>
              <CardNote
                text={t(
                  'Keys with budget limits: {n}. "In range" follows the time range above; limits, Today, This month, and Total follow each key\'s own cycle.',
                  {
                    n: fmtCount(limited.length),
                  },
                )}
              />
            </>
          }
        >
          <TableScroll>
            <table>
              <thead>
                <tr>
                  <th>{t("Gateway key")}</th>
                  <th className="n">{t("In range")}</th>
                  <Th label={t("Budget")} full={t("Budget limit progress")} />
                  <th className="n">{t("Today")}</th>
                  <th className="n opt-col-sm">{t("This month")}</th>
                  <th className="n opt-col">{t("Cumulative")}</th>
                  <Th label={t("Scope")} full={t("Account & model scope")} />
                  <Th className="n opt-col" label={t("Concurrency")} full={t("Max concurrency")} />
                  <th className="opt-col-sm" />
                </tr>
              </thead>
              <tbody>
                {limited.length > 0 ? (
                  limited.map(renderKeyRow)
                ) : (
                  <tr>
                    <td colSpan={9} className="faint">
                      {t("No keys have budget limits set")}
                    </td>
                  </tr>
                )}
                {unlimited.length > 0 && showUnlimited && unlimited.map(renderKeyRow)}
                {unlimited.length > 0 && (
                  <tr>
                    <td colSpan={9}>
                      <button type="button" className="text" onClick={onToggleUnlimited}>
                        {showUnlimited
                          ? t("Hide keys without limits")
                          : t("Show keys without limits ({n})", { n: unlimited.length })}
                      </button>
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </TableScroll>
        </Card>

        <Card
          head={
            <>
              <b>{t("Keys with zero requests in range")}</b>
              {idleList.length > 0 && (
                <CardNote
                  text={t("Last request only checks the last {n}d and excludes local rejections", {
                    n: state.ledger?.keepDays || "",
                  })}
                />
              )}
            </>
          }
        >
          {idleList.length > 0 ? (
            <TableScroll>
              <table>
                <thead>
                  <tr>
                    <th>{t("Gateway key")}</th>
                    <th />
                    <th className="n">{t("Last request")}</th>
                  </tr>
                </thead>
                <tbody>
                  {idleList.map((k: IdleKey) => (
                    <tr key={k.id} {...pressable(() => onGo({ view: "overview", callerKey: filterValueOf(k.id) }))}>
                      <td>
                        <span className="aa-link">{k.name}</span> {k.off && <Badge kind="off">{t("Disabled")}</Badge>}
                      </td>
                      <td className="mono faint">{k.masked}</td>
                      <td className="n">
                        {k.last ? (
                          `${fmtClock(k.last)} · ${fmtAgo(k.last)}`
                        ) : (
                          <span className="faint">
                            {t("No requests in the last {n}d", { n: state.ledger?.keepDays || "" })}
                          </span>
                        )}
                        {k.lastRejected && (
                          <div className="warn-text">
                            {t("Request locally rejected ({time})", { time: fmtClock(k.lastRejected) })}
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableScroll>
          ) : (
            <div className="quota-reset">
              <span>{t("All existing keys had requests in this time range")}</span>
            </div>
          )}
        </Card>
      </>
    );
  };

  const chip = (x: AccountKeyShare, idx: number, changes: UrlChanges, extra?: string) => (
    <button
      key={x.id}
      type="button"
      className={`aa-plain share-chip${keySpec && !keySpec.exclude && keySpec.values.includes(x.id) ? " cur" : ""}`}
      title={t("{name}: {cost} ({pct}) · Click to filter", {
        name: x.name,
        cost: fmtMoney(x.cost),
        pct: fmtPct(x.share, 0),
      })}
      onClick={() => onGo(changes)}
    >
      <i className="brand-dot" style={{ background: `var(--s${(idx % 8) + 1})` }} />
      <span className="k">{x.name}</span>
      <span className="v">{extra || fmtPct(x.share, 0)}</span>
    </button>
  );

  const renderBadges = (a: AccountRow) => {
    const hits = a.limitHits.count > 0;
    const inactive = a.state === "disabled" || a.state === "removed";
    if (!a.cooldownUntil && !inactive && !a.keyServed && !a.remote && a.recentErrors < 3 && !hits) return null;
    return (
      <div className="aa-badges">
        {a.cooldownUntil && <CooldownBadge until={a.cooldownUntil} />}
        {a.state === "disabled" && <Badge kind="off">{t("Disabled")}</Badge>}
        {a.state === "removed" && <Badge kind="off">{t("Removed")}</Badge>}
        {a.keyServed && <Badge kind="ctx">{t("API key")}</Badge>}
        {a.remote && (
          <Badge kind="ctx" title={t("Account of the remote magpie {name}", { name: a.remote })}>
            {a.remote}
          </Badge>
        )}
        {a.recentErrors >= 3 && (
          <Badge kind="danger" title={a.recentErr || t("Upstream failures in the last 1h")}>
            {t("1h errors: {n}", { n: fmtCount(a.recentErrors) })}
          </Badge>
        )}
        {hits && (
          <Badge kind="warn" title={t("Last at {time}", { time: fmtClock(a.limitHits.last) })}>
            {t("Hit its limit {n}× in 7d", { n: a.limitHits.count })}
          </Badge>
        )}
      </div>
    );
  };

  const renderMeta = (a: AccountRow) => {
    const items: React.ReactNode[] = [];
    if (a.lastUsed) items.push(t("Last used {ago}", { ago: fmtAgo(a.lastUsed) }));
    if (a.readAt)
      items.push(
        a.stale
          ? t("Quota kept from {ago}", { ago: fmtAgo(a.readAt) })
          : t("Quota read {ago}", { ago: fmtAgo(a.readAt) }),
      );
    const term = planTerm(a);
    if (term) items.push(term);
    if (a.resets)
      items.push(
        a.resets.until
          ? t("{n} limit resets, first expires {date}", {
              n: a.resets.count,
              date: fmtClock(a.resets.until).slice(0, 5),
            })
          : t("{n} limit resets", { n: a.resets.count }),
      );
    if (!items.length) return null;
    return (
      <div className="aa-meta">
        {items.map((x, i) => (
          <span key={i}>{x}</span>
        ))}
      </div>
    );
  };

  const renderCycle = (a: AccountRow) => {
    const c = a.cycle;
    if (!c || !(c.cost > 0)) return null;
    const past = a.pastCycles;
    return (
      <div className="aa-cycle">
        <div>
          {t("This cycle since {date}: {cost} at list price", {
            date: fmtClock(c.start),
            cost: fmtMoney(c.cost),
          })}
          {c.atReset !== null && <> · {t("≈ {cost} by reset at this pace", { cost: fmtMoney(c.atReset) })}</>}
          {c.fullValue !== null && <> · {t("full allowance ≈ {cost}", { cost: fmtMoney(c.fullValue) })}</>}
        </div>
        {past.length > 0 && (
          <details className="share-more">
            <summary>{t("Past cycles ({n})", { n: past.length })}</summary>
            <table className="aa-past">
              <tbody>
                {past
                  .slice()
                  .reverse()
                  .map((p) => (
                    <tr key={p.start}>
                      <td>
                        {fmtClock(p.start)} – {fmtClock(p.end)}
                      </td>
                      <td className="n">{t("peak {pct}%", { pct: p.peak })}</td>
                      <td className="n">{fmtMoney(p.cost)}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </details>
        )}
      </div>
    );
  };

  const renderOtherWindows = (a: AccountRow) => {
    // The service lists the headline window first.
    const others = a.windows.slice(a.quota ? 1 : 0);
    if (!others.length) return null;
    let lastGroup = "";
    return (
      <details className="acct-win-toggle">
        <summary>
          {a.quota
            ? t("Other quota windows ({n})", { n: others.length })
            : t("Quota windows ({n})", { n: others.length })}
        </summary>
        <div className="acct-win-list">
          {others.map((w, idx) => {
            const head = w.group && w.group !== lastGroup;
            lastGroup = w.group;
            return (
              <React.Fragment key={w.name + idx}>
                {head && <div className="aa-group">{w.group}</div>}
                {renderWindow(w)}
              </React.Fragment>
            );
          })}
        </div>
      </details>
    );
  };

  const renderCard = (a: AccountRow) => {
    const w = a.quota;
    const brand = brandOf(a.providerName || a.provider);
    const byKey = a.byKey;
    const topKeys = byKey.slice(0, 3);
    const restKeys = byKey.slice(3);
    const label = a.account || (a.keyServed ? t("Provider API key") : t("(default)"));
    const askAcct = t(
      "Check the remaining quota, usage breakdown, and errors for upstream account {account}. If it is under heavy load, suggest a specific gateway key routing split or account window limit plan and create pending action cards.",
      { account: a.alias ? t("{id} ({alias})", { id: a.id, alias: a.alias }) : a.id },
    );
    const drill = drillOf(a);
    return (
      <Card
        key={a.id}
        className="acct-card"
        style={{ ["--acct-brand" as string]: brand.color }}
        head={
          <>
            <BrandDot name={a.providerName || a.provider} />
            <b title={a.providerName}>{a.providerName}</b>
            {a.plan && (
              <span className="plan-pill" style={{ background: brand.soft, color: brand.color }}>
                {a.plan}
              </span>
            )}
            <div className="acct-actions">
              <button type="button" className="text" onClick={() => onGo({ view: "overview", ...drill })}>
                {t("Usage")}
              </button>
              <button type="button" className="text" onClick={() => onGo({ view: "anomalies", ...drill })}>
                {t("Failed")}
              </button>
              <button
                type="button"
                className="text"
                onClick={() => onGo({ view: "requests", ...drill, mode: "records" })}
              >
                {t("Details")}
              </button>
              <button
                type="button"
                className="text"
                title={t("Ask AI to check quota & routing")}
                onClick={() => onAskAi(askAcct)}
              >
                AI
              </button>
            </div>
          </>
        }
      >
        <div className="acct-identity">
          {a.alias ? (
            <>
              <span className="acct-alias-main" title={a.alias}>
                {a.alias}
              </span>
              <span className="acct-email-sub" title={a.account || ""}>
                {a.account || ""}
              </span>
            </>
          ) : (
            <span className="acct-alias-main" title={label}>
              {label}
            </span>
          )}
        </div>
        {renderBadges(a)}
        {renderMeta(a)}

        <div className="acct-stats first">
          <span className="stat-cost">
            <b>{fmtMoney(a.cost)}</b>
            {keyPass ? keyCostLabel : t("Cost")}
            <CostDelta now={a.cost} prev={a.prevCost} />
          </span>
          <span>
            <b>{fmtCount(a.calls)}</b>
            {t("Requests")}
          </span>
          <span>
            <b>
              <HitRate value={a.hitRate} />
            </b>
            {t("Hits")}
          </span>
          <span>
            <b>
              <ErrCount n={a.errors} />
            </b>
            {t("Failed")}
          </span>
        </div>

        {byKey.length > 0 && (
          <div className="acct-share-box">
            {/* The bar repeats the chips below, which are the keyboard-reachable controls. */}
            <div className="share-stack" aria-hidden="true">
              {byKey.map((x, idx) => (
                <i
                  key={x.id}
                  style={{
                    width: `${Math.max(2, Math.min(100, x.share * 100))}%`,
                    background: `var(--s${(idx % 8) + 1})`,
                  }}
                  title={t("{name}: {cost} ({pct}) · Click to filter", {
                    name: x.name,
                    cost: fmtMoney(x.cost),
                    pct: fmtPct(x.share, 0),
                  })}
                  onClick={() =>
                    onGo({ view: "overview", callerKey: filterValueOf(x.id), provider: null, account: null })
                  }
                />
              ))}
            </div>
            <div className="share-chips">
              {topKeys.map((x, idx) =>
                chip(x, idx, { view: "overview", callerKey: filterValueOf(x.id), provider: null, account: null }),
              )}
            </div>
            {(restKeys.length > 0 || a.moreKeys > 0) && (
              <details className="share-more">
                <summary>{t("+{n} more", { n: restKeys.length + a.moreKeys })}</summary>
                <div className="share-chips" style={{ marginTop: 4 }}>
                  {restKeys.map((x, idx) =>
                    chip(
                      x,
                      idx + 3,
                      { view: "overview", callerKey: filterValueOf(x.id), provider: null, account: null },
                      `${fmtMoney(x.cost)} · ${fmtPct(x.share, 0)}`,
                    ),
                  )}
                </div>
              </details>
            )}
            {(a.byAgent.length > 0 || a.byModel.length > 0) && (
              <div className="aa-parts">
                {a.byAgent.length > 0 && (
                  <div className="share-chips">
                    <span className="aa-parts-label">{t("Agents")}</span>
                    {a.byAgent
                      .slice(0, 3)
                      .map((x, idx) => chip(x, idx, { view: "overview", ...drill, agent: filterValueOf(x.id) }))}
                  </div>
                )}
                {a.byModel.length > 0 && (
                  <div className="share-chips">
                    <span className="aa-parts-label">{t("Models")}</span>
                    {a.byModel
                      .slice(0, 3)
                      .map((x, idx) => chip(x, idx, { view: "overview", ...drill, model: filterValueOf(x.id) }))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {a.balance && (
          <div className="quota-labels" style={{ marginTop: 8 }}>
            <span className="quota-name">{t("Balance")}</span>
            <span className="quota-n ok">{a.balance}</span>
          </div>
        )}

        <div className="acct-spacer" />

        {(w || a.windows.length > 0) && (
          <div className="acct-quota">
            {w && renderWindow(w)}
            {w && ((w.curve?.length ?? 0) >= 2 || w.etaAt) && (
              <div className="burn-row">
                <BurnSpark curve={w.curve} status={w.status} />
                <span>
                  {w.etaAt ? (
                    <span className="warn-text">
                      {t("Projected to hit limit: {time} ({until})", {
                        time: fmtClock(w.etaAt),
                        until: fmtUntil(w.etaAt),
                      })}
                    </span>
                  ) : (
                    t("Cycle trend")
                  )}
                </span>
              </div>
            )}
            {renderCycle(a)}
            {renderOtherWindows(a)}
          </div>
        )}
      </Card>
    );
  };

  const sorted = (): AccountRow[] => {
    const dir = sort.desc ? -1 : 1;
    return shownAccounts.slice().sort((a, b) => {
      const x = sortValue(a, sort.by);
      const y = sortValue(b, sort.by);
      if (x === y) return b.cost - a.cost;
      return (x < y ? -1 : 1) * dir;
    });
  };

  const sortTh = (by: SortKey, label: string, numeric = true, extra = "", full?: string) => {
    const on = sort.by === by;
    return (
      <SortTh
        key={by}
        label={label}
        full={full}
        active={on}
        desc={sort.desc}
        className={[numeric ? "n" : "", extra].filter(Boolean).join(" ") || undefined}
        onSort={() => setSort(on ? { by, desc: !sort.desc } : { by, desc: !ASCENDING.includes(by) })}
      />
    );
  };

  /** The fill-up forecast, else magpie's notice of credits expiring before the reset. */
  const runsOutCell = (w: QuotaPace | null) => {
    if (w?.etaAt) {
      return (
        <span className="warn-text" title={fmtClock(w.etaAt)}>
          {fmtUntil(w.etaAt) || fmtClock(w.etaAt)}
        </span>
      );
    }
    if (w?.runsOutAt) return t("{amount} expire {time}", { amount: w.runsOut, time: fmtClock(w.runsOutAt) });
    return <span className="faint">—</span>;
  };

  const renderTable = () => (
    <Card>
      <TableScroll>
        <table className="aa-accounts">
          <thead>
            <tr>
              {sortTh("account", t("Account"), false)}
              {sortTh("plan", t("Plan"), false)}
              {sortTh("state", t("Status"), false)}
              {sortTh("used", t("Used vs elapsed"), false)}
              {sortTh("runsOut", t("Runs out"))}
              {sortTh("reset", t("Reset"))}
              {sortTh("cost", t("Cost"), true, "", keyPass ? keyCostLabel : t("Cost in range"))}
              {sortTh("cycle", t("Cost this cycle"), true, "opt-col")}
              <Th label={t("Most used")} full={t("Top key · agent · model")} />
              {sortTh("errors", t("1h errors"))}
              {sortTh("hits", t("Hits 7d"), true, "", t("Limit hits 7d"))}
              {sortTh("lastUsed", t("Last used"), true, "opt-col")}
            </tr>
          </thead>
          <tbody>
            {sorted().map((a) => {
              const w = a.quota;
              const tops = [a.byKey[0], a.byAgent[0], a.byModel[0]].filter((x): x is AccountKeyShare => Boolean(x));
              return (
                <tr key={a.id} {...pressable(() => onGo({ view: "overview", ...drillOf(a) }))}>
                  <td>
                    <BrandDot name={a.providerName || a.provider} />{" "}
                    <span className="aa-link" title={t("Open this account's usage")}>
                      {a.alias || a.account || (a.keyServed ? t("Provider API key") : t("(default)"))}
                    </span>
                    <div className="faint">{a.providerName}</div>
                    {a.lastUsed && (
                      <div className="faint narrow-only" title={fmtClock(a.lastUsed)}>
                        {t("Last used {ago}", { ago: fmtAgo(a.lastUsed) })}
                      </div>
                    )}
                  </td>
                  <td className="aa-nowrap">
                    {a.plan || <span className="faint">—</span>}
                    {planTerm(a) && <div className="faint">{planTerm(a)}</div>}
                  </td>
                  <td className="aa-nowrap">
                    {a.cooldownUntil ? (
                      <CoolingState a={a} until={a.cooldownUntil} />
                    ) : (
                      stateLabel(a) || <span className="faint">—</span>
                    )}
                  </td>
                  <td className="aa-usedcell">
                    {w ? (
                      <>
                        <QuotaTrack used={w.used} elapsed={w.elapsed} full={w.used >= 100} />
                        <div className={w.status === "ok" ? "faint" : "warn-text"}>
                          {w.elapsed !== null
                            ? t("{used}% · {elapsed}% elapsed", { used: w.used, elapsed: Math.round(w.elapsed * 100) })
                            : t("{used}%", { used: w.used })}{" "}
                          {w.name}
                        </div>
                      </>
                    ) : (
                      <span className="faint">—</span>
                    )}
                  </td>
                  <td className="n">{runsOutCell(w)}</td>
                  <td className="n">
                    {w?.resetsAt ? (
                      <span title={fmtClock(w.resetsAt)}>{fmtUntil(w.resetsAt) || fmtClock(w.resetsAt)}</span>
                    ) : (
                      <span className="faint">—</span>
                    )}
                  </td>
                  <td className="n">
                    {fmtMoney(a.cost)}
                    <CostDelta now={a.cost} prev={a.prevCost} />
                    {a.cycle && a.cycle.cost > 0 && (
                      <div className="faint narrow-only">
                        {t("This cycle {cost}", { cost: fmtMoney(a.cycle.cost) })}
                      </div>
                    )}
                  </td>
                  <td className="n opt-col">
                    {a.cycle && a.cycle.cost > 0 ? (
                      <>
                        {fmtMoney(a.cycle.cost)}
                        {a.cycle.fullValue !== null && (
                          <div className="faint">{t("of ≈ {cost}", { cost: fmtMoney(a.cycle.fullValue) })}</div>
                        )}
                      </>
                    ) : (
                      <span className="faint">—</span>
                    )}
                  </td>
                  <td className="aa-tops">
                    {tops.length ? (
                      tops.map((x) => (
                        <div key={x.id} className="aa-top" title={x.name}>
                          {x.name} <span className="faint">{fmtPct(x.share, 0)}</span>
                        </div>
                      ))
                    ) : (
                      <span className="faint">—</span>
                    )}
                  </td>
                  <td className="n">
                    {a.recentErrors > 0 ? (
                      <span className="bad" title={a.recentErr || undefined}>
                        {fmtCount(a.recentErrors)}
                      </span>
                    ) : (
                      <span className="faint">0</span>
                    )}
                  </td>
                  <td className="n">
                    {a.limitHits.count > 0 ? (
                      <span className="warn-text" title={t("Last at {time}", { time: fmtClock(a.limitHits.last) })}>
                        {fmtCount(a.limitHits.count)}
                      </span>
                    ) : (
                      <span className="faint">0</span>
                    )}
                  </td>
                  <td className="n opt-col">
                    {a.lastUsed ? (
                      <span title={fmtClock(a.lastUsed)}>{fmtAgo(a.lastUsed)}</span>
                    ) : (
                      <span className="faint">—</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </TableScroll>
    </Card>
  );

  let accountsBody: React.ReactNode;
  if (!shownAccounts.length) {
    accountsBody = (
      <Card>
        <span className="faint">{t("No accounts match the current filters")}</span>
      </Card>
    );
  } else if (layout === "table") accountsBody = renderTable();
  else accountsBody = <div className="accounts">{shownAccounts.map(renderCard)}</div>;

  return (
    <>
      <div className="section">
        <span className="label">
          {t("Upstream accounts ({shown} / {total})", {
            shown: fmtCount(shownAccounts.length),
            total: fmtCount(d.accounts.length),
          })}
        </span>
        <span className="faint">
          {layout === "cards"
            ? t("Use the top-right buttons on a card to drill down into the account's usage, failures, or requests")
            : t("Click a column to sort; click an account to open its usage")}
        </span>
        <span className="grow" />
        <SegGroup
          items={[
            ["cards", t("Cards")],
            ["table", t("Table")],
          ]}
          current={layout}
          onSelect={(id) => {
            const v: Layout = id === "table" ? "table" : "cards";
            setLayout(v);
            saveLayout(v);
          }}
        />
      </div>

      {accountsBody}

      <div className="section">
        <span className="label">{t("Gateway key")}</span>
      </div>
      {renderKeysSection()}
    </>
  );
}
