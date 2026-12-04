import type React from "react";
import { memo } from "react";
import { VIEWS } from "../../shared/constants";
import { localeTag, t } from "../../shared/i18n";
import type { FilterState, LedgerStatus } from "../../shared/types";
import { firstDay, fmtCount } from "../format";
import type { StepAvailability } from "../navHistory";
import { ledgerLoading } from "../usePageNav";
import { NavTabs } from "./Controls";
import { ArrowIcon, CopyIcon, RefreshIcon, SettingsIcon } from "./Icons";

export const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
/** The id of the shown view's panel, which the view tabs control. */
export const VIEW_PANEL_ID = "view-panel";

/** The page's sticky header: Back and Forward, the view tabs, and the page's actions. */
export const PageHeader = memo(function PageHeader({
  steps,
  current,
  isAi,
  hasAdmin,
  onStep,
  onSelectView,
  onPrefetch,
  onRefresh,
  onCopyTable,
  onOpenSettings,
}: {
  steps: StepAvailability;
  /** The view shown, or the one loading. */
  current: string;
  isAi: boolean;
  hasAdmin: boolean;
  onStep: (delta: -1 | 1) => void;
  onSelectView: (id: string) => void;
  onPrefetch: (id: string) => void;
  onRefresh: () => void;
  onCopyTable: (btn: HTMLElement) => void;
  onOpenSettings: () => void;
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
          items={VIEWS.map(([id, label]): [string, string] => [id, t(label)])}
          current={current}
          panelId={VIEW_PANEL_ID}
          onSelect={onSelectView}
          onPrefetch={onPrefetch}
        />
        <span className="grow" />
        <div className="head-global head-actions">
          {!isAi && (
            <button
              type="button"
              className="text"
              title={t("Read the latest requests from magpie now")}
              aria-label={t("Refresh")}
              onClick={onRefresh}
            >
              <RefreshIcon />
              <span className="btn-txt">{t("Refresh")}</span>
            </button>
          )}
          {!isAi && (
            <button
              type="button"
              className="text"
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
            className="text cfg-btn"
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
    </header>
  );
});

/** The page's foot: where its figures come from and what the service stores. */
export function PageFooter({ source, ledger }: { source: string; ledger?: LedgerStatus }) {
  const syncedTime = ledger?.syncedAt
    ? new Date(ledger.syncedAt).toLocaleTimeString(localeTag(), { hour12: false })
    : "";
  return (
    <p className="foot">
      {t("Data from {source}", { source })}
      {ledger &&
        ` · ${t("Stored locally: last {days}d, {rows} req (since {date}), last sync: {time}", {
          days: ledger.keepDays,
          rows: fmtCount(ledger.rows),
          date: ledger.oldest,
          time: syncedTime,
        })}`}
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
        ? t("Reading request records from magpie: {done} of {total} days. Figures cover the days read so far.", {
            done,
            total,
          })
        : t("Reading request records from magpie. Figures cover the days read so far.")}
    </div>
  );
  if (!l.oldest || !filter || firstDay(filter) >= l.oldest) return loadingNotice || null;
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
