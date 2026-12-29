import type React from "react";
import { memo, useEffect, useRef } from "react";
import { VIEWS, type ViewId } from "../../shared/constants";
import { localeTag, msg, t } from "../../shared/i18n";
import type { FilterState, LedgerStatus } from "../../shared/types";
import { firstDay, fmtCount, lastDay } from "../format";
import type { StepAvailability } from "../navHistory";
import { ledgerLoading } from "../usePageNav";
import { NavTabs } from "./Controls";
import { ArrowIcon, CompactIcon, CopyIcon, MedalIcon, MoreIcon, RefreshIcon, SettingsIcon } from "./Icons";
import { keepTabInside, type PopAnchor, popStyle } from "./Popovers";

export const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
/** The id of the shown view's panel, which the view tabs control. */
export const VIEW_PANEL_ID = "view-panel";
/** The popover name of the header's menu, which holds the actions a phone has no room for. */
export const PAGE_MENU = "pageMenu";

/** Whether a view has a table that Copy CSV copies: the AI page, the hub and the model checks have none. */
const copiesTable = (view: string): boolean => view !== "ai" && view !== "overview" && view !== "checks";

/** The names a phone's view tabs show when the full names do not fit. */
const SHORT_VIEW_NAMES: Record<ViewId, string> = {
  overview: msg("Overview@@short view name"),
  usage: msg("Usage@@short view name"),
  analysis: msg("Analysis@@short view name"),
  requests: msg("Requests@@short view name"),
  accounts: msg("Accounts@@short view name"),
  anomalies: msg("Failures@@short view name"),
  checks: msg("Checks@@short view name"),
  ai: msg("AI@@short view name"),
};

/** The page's sticky header: Back and Forward, the view tabs, and the page's actions. On a phone, Back, Forward,
 * Refresh, Copy CSV, the report card and Settings move into the header's menu (header.css), which takes the settings dot. */
export const PageHeader = memo(function PageHeader({
  steps,
  current,
  isAi,
  hasAdmin,
  menuOpen,
  onStep,
  onSelectView,
  onPrefetch,
  onRefresh,
  onCopyTable,
  onOpenMenu,
  onOpenSettings,
  onOpenCard,
  newBuild,
  onReload,
}: {
  steps: StepAvailability;
  /** The view shown, or the one loading. */
  current: string;
  isAi: boolean;
  hasAdmin: boolean;
  menuOpen: boolean;
  onStep: (delta: -1 | 1) => void;
  onSelectView: (id: string) => void;
  onPrefetch: (id: string) => void;
  onRefresh: () => void;
  onCopyTable: (btn: HTMLElement) => void;
  onOpenMenu: (btn: HTMLElement) => void;
  onOpenSettings: () => void;
  /** Opens the report card, where its figures can be read. */
  onOpenCard?: () => void;
  /** The service serves another build of the page than this one, which a reload brings (uiBuild.ts). */
  newBuild: boolean;
  onReload: () => void;
}) {
  return (
    <header className="bar">
      <div className="page-head">
        <div className="head-global head-steps">
          <button
            type="button"
            className="text"
            disabled={!steps.back}
            title={t("Back ({keys})", { keys: IS_MAC ? "⌘[" : "Alt+←" })}
            aria-label={t("Back")}
            onClick={() => onStep(-1)}
          >
            <ArrowIcon dir="left" size={14} />
          </button>
          <button
            type="button"
            className="text"
            disabled={!steps.forward}
            title={t("Forward ({keys})", { keys: IS_MAC ? "⌘]" : "Alt+→" })}
            aria-label={t("Forward")}
            onClick={() => onStep(1)}
          >
            <ArrowIcon dir="right" size={14} />
          </button>
        </div>
        <NavTabs
          items={VIEWS.map(([id, label]) => [id, t(label), t(SHORT_VIEW_NAMES[id])] as const)}
          current={current}
          panelId={VIEW_PANEL_ID}
          onSelect={onSelectView}
          onPrefetch={onPrefetch}
        />
        <span className="grow" />
        <div className="head-global head-actions">
          {onOpenCard && (
            <button
              type="button"
              className="text head-card in-menu"
              title={t("Your report card")}
              aria-label={t("Your report card")}
              aria-haspopup="dialog"
              onClick={onOpenCard}
            >
              <MedalIcon />
              <span>{t("Report card")}</span>
            </button>
          )}
          {!isAi && (
            <button
              type="button"
              className="text in-menu"
              title={t("Read the latest requests from magpie now")}
              aria-label={t("Refresh")}
              onClick={onRefresh}
            >
              <RefreshIcon />
              <span className="btn-txt">{t("Refresh")}</span>
            </button>
          )}
          {copiesTable(current) && (
            <button
              type="button"
              className="text in-menu"
              data-export
              title={t("Copy this view's full table as CSV: every row for the range and filters, not only those shown")}
              aria-label={t("Copy CSV")}
              onClick={(e) => onCopyTable(e.currentTarget)}
            >
              <CopyIcon />
              <span className="btn-txt">{t("Copy CSV")}</span>
            </button>
          )}
          <button
            type="button"
            className={`text head-more${menuOpen ? " on" : ""}`}
            title={t("More actions")}
            aria-label={t("More actions")}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => onOpenMenu(e.currentTarget)}
          >
            <MoreIcon />
            {!hasAdmin && <i className="cfg-dot" aria-label={t("Admin key not configured")} />}
          </button>
          <button
            type="button"
            className="text cfg-btn in-menu"
            data-open-settings
            title={t("Plugin connection, admin key, and default model settings (no manual JSON needed)")}
            aria-label={t("Settings")}
            onClick={onOpenSettings}
          >
            <SettingsIcon />
            <span className="btn-txt">{t("Settings")}</span>
            {!hasAdmin && <i className="cfg-dot" aria-label={t("Admin key not configured")} />}
          </button>
        </div>
      </div>
      {newBuild && (
        <div className="build-bar" role="status">
          <span>{t("A new version of Insights is loaded")}</span>
          <button type="button" className="btn-primary" onClick={onReload}>
            {t("Reload")}
          </button>
        </div>
      )}
    </header>
  );
});

/** The header's menu on a phone: Back, Forward, Refresh, Copy CSV, the report card and Settings. Its first item that can act takes the
 * focus; App closes the menu on Escape or a tap outside, and the focus then goes back to the menu's button. */
export function PageMenu({
  anchor,
  steps,
  view,
  isAi,
  hasAdmin,
  onStep,
  onRefresh,
  onCopyTable,
  onOpenSettings,
  onOpenCard,
  onCompact,
  canCompact = false,
  onClose,
}: {
  anchor: PopAnchor;
  steps: StepAvailability;
  /** The view shown, or the one loading. */
  view: string;
  isAi: boolean;
  hasAdmin: boolean;
  onStep: (delta: -1 | 1) => void;
  onRefresh: () => void;
  onCopyTable: (btn: HTMLElement) => void;
  onOpenSettings: () => void;
  onOpenCard?: () => void;
  /** Compacts the AI chat shown; the menu offers it on the AI page only. */
  onCompact?: () => void;
  /** The chat shown has an earlier conversation to compact and no reply running. */
  canCompact?: boolean;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const opener = () => document.querySelector<HTMLElement>("header.bar .head-more");
  useEffect(() => {
    ref.current?.querySelector<HTMLButtonElement>("button:enabled")?.focus({ preventScroll: true });
    // A tap outside closes the menu without onClose; the focus it leaves on nothing goes back to the button.
    return () => {
      setTimeout(() => {
        if (document.activeElement && document.activeElement !== document.body) return;
        opener()?.focus({ preventScroll: true });
      }, 0);
    };
  }, []);

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const items = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled")];
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    let next = -1;
    if (e.key === "ArrowDown") next = (at + 1) % items.length;
    else if (e.key === "ArrowUp") next = at <= 0 ? items.length - 1 : at - 1;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = items.length - 1;
    if (next >= 0 && items[next]) {
      e.preventDefault();
      items[next].focus();
      return;
    }
    keepTabInside(e.currentTarget, e);
  };

  const item = (name: string, icon: React.ReactNode, act: () => void, disabled = false, mark?: React.ReactNode) => (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      onClick={() => {
        onClose();
        act();
      }}
    >
      {icon}
      <span>{name}</span>
      {mark}
    </button>
  );

  return (
    <div
      ref={ref}
      className="pop page-menu"
      role="menu"
      aria-label={t("More actions")}
      style={popStyle(anchor.rect, 200)}
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={onKeyDown}
    >
      {item(t("Back"), <ArrowIcon dir="left" size={14} />, () => onStep(-1), !steps.back)}
      {item(t("Forward"), <ArrowIcon dir="right" size={14} />, () => onStep(1), !steps.forward)}
      {!isAi && item(t("Refresh"), <RefreshIcon />, onRefresh)}
      {isAi && onCompact && item(t("Compact now"), <CompactIcon />, onCompact, !canCompact)}
      {copiesTable(view) &&
        item(t("Copy CSV"), <CopyIcon />, () => {
          const btn = opener();
          if (btn) onCopyTable(btn);
        })}
      {onOpenCard &&
        item(t("Your report card"), <MedalIcon />, () => {
          opener()?.focus({ preventScroll: true });
          onOpenCard();
        })}
      {item(
        t("Settings"),
        <SettingsIcon />,
        () => {
          // The dialog gives the focus back to what had it, which is the menu's button once the menu is gone.
          opener()?.focus({ preventScroll: true });
          onOpenSettings();
        },
        false,
        !hasAdmin && <i className="cfg-dot" aria-label={t("Admin key not configured")} />,
      )}
    </div>
  );
}

/** The page's foot: where its figures come from and what the service stores. */
export function PageFooter({ source, ledger }: { source: string; ledger?: LedgerStatus }) {
  const syncedTime = ledger?.syncedAt
    ? new Date(ledger.syncedAt).toLocaleTimeString(localeTag(), { hour12: false })
    : "";
  return (
    <p className="foot">
      {t("Data from {source}", { source })}
      {ledger &&
        ` · ${t("Stored locally: last {days}d, {rows} req (since {date})", {
          days: ledger.keepDays,
          rows: fmtCount(ledger.rows),
          date: ledger.oldest,
        })}`}
      {syncedTime && ` · ${t("Last sync {time}", { time: syncedTime })}`}
      {ledger?.error && (
        <>
          {" · "}
          <span className="bad">{t("Last sync failed: {error}", { error: ledger.error })}</span>
        </>
      )}
      {` · ${t("Costs are estimated by magpie based on its pricing table")}`}
    </p>
  );
}

/** What the figures lack: the days the service is still reading from magpie, and a range reaching back past the
 * oldest stored day. */
export const DataNotices = memo(function DataNotices({
  ledger: l,
  filter,
}: {
  ledger?: LedgerStatus;
  filter?: FilterState;
}): React.ReactNode {
  if (!l) return null;
  const { done, total } = l.progress;
  const loadingNotice = ledgerLoading(l) && (
    <div className="notice">
      {total
        ? t(
            "Reading request records from magpie: {done} of {total} {total:day|days}. Figures cover the days read so far.",
            {
              done,
              total,
            },
          )
        : t("Reading request records from magpie. Figures cover the days read so far.")}
    </div>
  );
  if (!l.rows || !l.oldest || !filter || firstDay(filter) >= l.oldest) return loadingNotice || null;
  // A range wholly before magpie's first record holds nothing, which its empty figures already say. One wholly
  // before the stored days keeps the notice: magpie may hold requests there that the ledger has dropped.
  if (!l.cut && lastDay(filter) < l.oldest) return loadingNotice || null;
  return (
    <>
      {loadingNotice}
      <div className="notice">
        {l.cut
          ? t(
              "Only the last {days}d of request records are stored locally, so this range only includes data from {date} onward.",
              { days: l.keepDays, date: l.oldest },
            )
          : t("magpie has no request records before {date}, so this range only includes data from then on.", {
              date: l.oldest,
            })}
      </div>
    </>
  );
});
