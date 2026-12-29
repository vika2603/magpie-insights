// Accounts & limits: the upstream accounts and the gateway keys as lists of one-line rows. A row opens its details in
// a panel right under it; one panel is open on the page at a time, and which one is kept in the URL.
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { isInactive, nearBudget, needsAttention } from "../../shared/accountState";
import { FILTERS } from "../../shared/constants";
import { filterMatcher, onlyFilterValue } from "../../shared/filters";
import { t } from "../../shared/i18n";
import type { LoadedPage } from "../../shared/types";
import type { AccountRow, ProviderHealth } from "../../shared/views";
import { rowWindows } from "../accountsCourse";
import {
  type AccountSort,
  type KeyTab,
  keepOrder,
  keyTabOf,
  type Layout,
  nextChangeAt,
  OFF,
  OTHERS,
  orderAccounts,
  orderKeys,
  twinTags,
} from "../accountsOrder";
import { SegGroup } from "../components/Controls";
import { ArrowIcon, ExpandCaret } from "../components/Icons";
import { Card } from "../components/Primitives";
import { CourseAxis, CourseLegend } from "../components/QuotaCourse";
import { ACCT_STATES } from "../constants";
import type { LocalUi, UrlChanges } from "../urlState";
import { AccountGroupHead } from "./AccountGroupHead";
import { AccountItem, AccountPanel } from "./AccountPanel";
import { rowEl, rowKeyOf, rowModel, rowName } from "./AccountRows";
import { AccountTiles } from "./AccountTiles";
import { KeyItem, KeyPanel, keyModel } from "./KeyPanel";
import { ProviderHealthLine } from "./ProviderHealthLine";

/** The providers without a group of their own, a line each. */
function OthersHealth({
  health,
  providers,
}: {
  health: ReadonlyMap<string, ProviderHealth>;
  providers: readonly string[];
}) {
  const lines = [...new Set(providers)].flatMap((p) => health.get(p) ?? []);
  if (!lines.length) return null;
  return (
    <div className="ph-others">
      {lines.map((h) => (
        <ProviderHealthLine key={h.provider} health={h} named />
      ))}
    </div>
  );
}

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
  onCopy: (text: string, btn: HTMLElement | null, what: string) => void;
  onOpenSettings: () => void;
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
  for (const el of document.querySelectorAll<HTMLElement>(".acct-list [data-full], .acct-tiles [data-full]")) {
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

/** What `fresh` gave when `key` last changed. */
function useHeld<T>(key: string, fresh: () => T): T {
  const held = useRef<{ key: string; value: T } | null>(null);
  if (held.current?.key !== key) held.current = { key, value: fresh() };
  return held.current.value;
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
  const pools = new Map(d.pools.map((p) => [p.provider, p]));
  const health = new Map(d.health.map((h) => [h.provider, h]));
  const layout = useHeldLayout(orderKey, orderAccounts(shown, acctSort, now, new Set(pools.keys())));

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
  const urgentNow = shown.filter((a) => needsAttention(a, now));
  const urgentThen = useHeld(orderKey, () => new Set(urgentNow.map((a) => a.id)));
  const newlyUrgent = acctSort === "urgent" ? urgentNow.filter((a) => !urgentThen.has(a.id)) : [];
  const nearKeys = keys.filter((k) => nearBudget(k, now)).length;
  const tags = twinTags(d.accounts);
  const nameButton = (a: AccountRow) => {
    const name = rowName(a, tags.get(a.id), false);
    return (
      <button
        key={a.id}
        type="button"
        className="text acct-jump"
        data-full={a.account && name !== a.account ? `${name} · ${a.account}` : name}
        onClick={() => reveal(rowKeyOf("a", a.id))}
      >
        {name}
      </button>
    );
  };
  const summary: React.ReactNode[] = [];
  if (newlyUrgent.length) {
    summary.push(
      <span key="new">
        {t("Newly urgent")} {newlyUrgent.map(nameButton)}
      </span>,
    );
  }
  if (nearKeys) summary.push(<span key="keys">{t("Keys near budget {n}", { n: nearKeys })}</span>);

  const panelOf = (a: AccountRow) => <AccountPanel a={a} now={now} costLabel={costLabel} onGo={onGo} />;
  const accountItems = (ids: string[], grouped = false) =>
    ids.map((id) => {
      const a = byId.get(id);
      if (!a) return null;
      const key = rowKeyOf("a", id);
      const isOpen = open === key;
      return (
        <AccountItem
          key={id}
          m={rowModel(a, now, tags.get(id) || "", grouped)}
          open={isOpen}
          onToggle={onToggle}
          onClose={onClose}
        >
          {isOpen ? panelOf(a) : null}
        </AccountItem>
      );
    });

  const offIds = layout.find(([g]) => g === OFF)?.[1].filter((id) => byId.has(id)) || [];
  const listGroups = layout.filter(([g, ids]) => g !== OFF && ids.some((id) => byId.has(id)));

  let accountsBody: React.ReactNode;
  if (!shown.length) {
    const filtered = d.accounts.length > 0 || FILTERS.some((k) => state.filter?.[k]);
    accountsBody =
      filtered || d.quotaError ? (
        <div className="acct-empty faint">
          {filtered ? t("No accounts match the current filters") : t("No requests in range")}
        </div>
      ) : (
        <div className="empty-state">
          <b>{t("No accounts yet")}</b>
          {t("Sign in to an account or add an API key in magpie, and it shows here.")}
        </div>
      );
  } else {
    accountsBody = (
      <>
        {shown.some((a) => !isInactive(a) && rowWindows(a, now).main?.course) && (
          <div className="acct-head" aria-hidden="true">
            <CourseLegend />
            <span className="acct-win b">
              <span className="win-meter course-meter">
                <span className="wm-name" />
                <CourseAxis now={now} />
                <span className="wm-n" />
              </span>
            </span>
          </div>
        )}
        {listGroups.map(([g, ids]) => {
          const present = ids.filter((id) => byId.has(id));
          const { provider = "", providerName = "" } = byId.get(present[0]) ?? {};
          const others = g === OTHERS;
          return (
            <div key={g} className="acct-group">
              {/* Accounts that have no group of their own need no head while there is no other group. */}
              {!(others && listGroups.length === 1) && (
                <AccountGroupHead
                  name={others ? t("Other providers") : providerName}
                  count={present.length}
                  pool={others ? undefined : pools.get(provider)}
                  health={others ? undefined : health.get(provider)}
                />
              )}
              {others && <OthersHealth health={health} providers={present.map((id) => byId.get(id)?.provider ?? "")} />}
              {accountItems(present, !others)}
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
      {d.quotaError && (
        <div className="notice bad" role="alert">
          {t("Can't read magpie's account data: {error}. Listed are the accounts the request records name.", {
            error: d.quotaError,
          })}
        </div>
      )}
      <AccountTiles accounts={shown} known={!d.quotaError} now={now} costLabel={costLabel} name={nameButton} />
      <div className="acct-summary" aria-live="polite">
        {summary.map((x, i) => (
          <React.Fragment key={i}>
            {i > 0 && <span className="sep">·</span>}
            {x}
          </React.Fragment>
        ))}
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
