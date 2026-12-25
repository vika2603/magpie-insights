// Accounts & limits: the upstream accounts and the gateway keys as lists of one-line rows. A row opens its details in
// a panel right under it; one panel is open on the page at a time, and which one is kept in the URL.
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { forecastText, isInactive, nearBudget, needsAttention, runOutAt } from "../../shared/accountState";
import { filterMatcher, onlyFilterValue } from "../../shared/filters";
import { t } from "../../shared/i18n";
import type { LoadedPage } from "../../shared/types";
import type { AccountRow } from "../../shared/views";
import {
  type AccountSort,
  type KeyTab,
  keepOrder,
  keyTabOf,
  type Layout,
  nextChangeAt,
  orderAccounts,
  orderKeys,
  twinTags,
} from "../accountsOrder";
import { shortTime } from "../accountsText";
import { quotaLeft } from "../accountsWorth";
import { SegGroup } from "../components/Controls";
import { ArrowIcon, ExpandCaret } from "../components/Icons";
import { Card } from "../components/Primitives";
import { ACCT_STATES } from "../constants";
import { fmtAbout, quotaWindowName } from "../format";
import type { LocalUi, UrlChanges } from "../urlState";
import { AccountItem, AccountPanel } from "./AccountPanel";
import { rowEl, rowKeyOf, rowModel, rowName } from "./AccountRows";
import { KeyItem, KeyPanel, keyModel } from "./KeyPanel";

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

/* ------------------------------ The view ------------------------------ */

/** How often the view's clock moves on while its data stays the same. */
const CLOCK_STEP_MS = 30_000;
/** Accounts named beside the value that goes unused. */
const MAX_SPARE_NAMED = 2;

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

  const quota = quotaLeft(shown, now);
  const facts = quota.cost >= 1 && (
    <div className="acct-facts">
      <div className="acct-fact">
        <span className="af-label">{t("Quota left")}</span>
        <b>≈ {fmtAbout(quota.cost)}</b>
        <span className="af-note">{t("{n} {n:account|accounts}, at list price", { n: quota.n })}</span>
      </div>
      {quota.spare.length > 0 && (
        <div className="acct-fact">
          <span className="af-label" title={t("At each cycle's pace so far, for resets within 2 days")}>
            {t("Unused at the next resets")}
          </span>
          <b>≈ {fmtAbout(quota.spare.reduce((n, x) => n + x.cost, 0))}</b>
          <span className="af-note">
            {quota.spare.slice(0, MAX_SPARE_NAMED).map((x) => (
              <span key={x.a.id}>
                {nameButton(x.a)} {fmtAbout(x.cost)}{" "}
                <span className="faint">
                  {t("resets {time}", { time: shortTime(x.resetsAt, now) })}
                  {x.blockedBy?.resetsAt &&
                    ` · ${t("{window} at {pct}% until {time}", {
                      window: quotaWindowName(x.blockedBy.name),
                      pct: Math.round(x.blockedBy.used),
                      time: shortTime(x.blockedBy.resetsAt, now),
                    })}`}
                </span>
              </span>
            ))}
            {quota.spare.length > MAX_SPARE_NAMED && (
              <span className="faint">{t("and {n} more", { n: quota.spare.length - MAX_SPARE_NAMED })}</span>
            )}
          </span>
        </div>
      )}
    </div>
  );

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
      {facts}
      <div className="acct-summary" aria-live="polite">
        {summary.length
          ? summary.map((x, i) => (
              <React.Fragment key={i}>
                {i > 0 && <span className="sep">·</span>}
                {x}
              </React.Fragment>
            ))
          : !urgentNow.length && <span className="faint">{t("No account needs attention")}</span>}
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
