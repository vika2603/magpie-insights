import { memo, type ReactNode, useMemo } from "react";
import type { Share } from "../shared/analysisTable";
import { t } from "../shared/i18n";
import type { AiThreadSummary, PageState } from "../shared/types";
import { tabIdOf } from "./components/Controls";
import { DataNotices, VIEW_PANEL_ID } from "./components/PageChrome";
import { Card } from "./components/Primitives";
import { ViewBar } from "./components/ViewBar";
import { TabsSkeleton, ViewSkeleton } from "./components/ViewSkeleton";
import { hideTip, showTip } from "./tooltip";
import type { KeySort, LocalUi, TrendMetric, UrlChanges } from "./urlState";
import { isLoaded, type usePageNav } from "./usePageNav";
import type { ShowToast } from "./useToast";
import { AccountsView } from "./views/AccountsView";
import { AnalysisTabs } from "./views/AnalysisTabs";
import { AnalysisView } from "./views/AnalysisView";
import { AnomaliesView } from "./views/AnomaliesView";
import { ChecksView } from "./views/ChecksView";
import { HubView } from "./views/HubView";
import { RequestsSearch, RequestsTabs } from "./views/RequestsBar";
import { RequestsView } from "./views/RequestsView";
import { UsageView } from "./views/UsageView";

// The views re-render only when their own props change, not on every AI stream chunk or toast.
const AnalysisPane = memo(AnalysisView);
const RequestsPane = memo(RequestsView);
const AccountsPane = memo(AccountsView);
const AnomaliesPane = memo(AnomaliesView);
const UsagePane = memo(UsageView);
const ChecksPane = memo(ChecksView);
const HubPane = memo(HubView);

const ViewBarPane = memo(ViewBar);
const RequestsTabsPane = memo(RequestsTabs);
const AnalysisTabsPane = memo(AnalysisTabs);

type Nav = ReturnType<typeof usePageNav>;

/** The page's callbacks that the views take, each kept the same from one render to the next. */
interface ViewCallbacks {
  onGo(c: UrlChanges, opts?: { replace?: boolean }): void;
  openPickerAt(name: string, btn: HTMLElement): void;
  handleRangeBack(): void;
  updateLocalUi(patch: Partial<LocalUi>): void;
  onAskAi(prompt: string): void;
  onFillAi(prompt: string): void;
  copyText(text: string, btn: HTMLElement | null, what: string): void;
  onOpenSettings(): void;
  onRefresh(): void;
  refreshShown: Nav["refreshShown"];
  showMore: Nav["showMore"];
  onNotice: ShowToast;
  onCopyTable(btn: HTMLElement): void;
  onChangeShare(share: Share): void;
  onChangeTrend(change: { metric?: TrendMetric; dim?: LocalUi["trendDim"] }): void;
  onChangeKeySort(by: KeySort): void;
  handleDrillTime(time: string, hourly: boolean): void;
}

interface ViewStageProps {
  state: PageState;
  loading: Nav["loading"];
  stageRef: Nav["stageRef"];
  /** The range and filters the filter bar shows: those of the view loading, else the page's. */
  shownFilter: PageState["filter"];
  hasPrevRange: boolean;
  openPicker: string | undefined;
  localUi: LocalUi;
  threads: AiThreadSummary[];
  magpieSlow: boolean;
  aiPage: ReactNode;
  callbacks: ViewCallbacks;
}

/** The shown view under the header, or the skeleton of the view loading, or the failure to read magpie. */
export function ViewStage({
  state,
  loading,
  stageRef,
  shownFilter,
  hasPrevRange,
  openPicker,
  localUi,
  threads,
  magpieSlow,
  aiPage,
  callbacks,
}: ViewStageProps) {
  const {
    onGo,
    openPickerAt,
    handleRangeBack,
    updateLocalUi,
    onAskAi,
    onFillAi,
    copyText,
    onOpenSettings,
    onRefresh,
    refreshShown,
    showMore,
    onNotice,
    onCopyTable,
    onChangeShare,
    onChangeTrend,
    onChangeKeySort,
    handleDrillTime,
  } = callbacks;

  const dataNotices = <DataNotices ledger={state.ledger} filter={shownFilter} />;

  const busy = Boolean(loading?.shown);
  const requests = isLoaded(state, "requests") ? state.data : null;
  // What is being looked for while the sessions are searched.
  const asked = busy && requests?.mode === "sessions" ? new URLSearchParams(loading?.search) : null;
  const searching = ((asked?.get("mode") ?? "sessions") === "sessions" && asked?.get("q")) || "";
  const search = useMemo(
    () => requests && <RequestsSearch data={requests} searching={searching} onGo={onGo} />,
    [requests, searching, onGo],
  );

  const viewBar = (view: string, hideRange = false, end?: ReactNode) => (
    <ViewBarPane
      view={view}
      state={state}
      filter={shownFilter}
      hasPrevRange={hasPrevRange}
      hideRange={hideRange}
      rangeLast={view === "accounts"}
      end={end}
      openPicker={openPicker}
      onGo={onGo}
      onOpenPicker={openPickerAt}
      onRangeBack={handleRangeBack}
    />
  );

  const panelProps = (view: string) => ({
    role: "tabpanel",
    id: VIEW_PANEL_ID,
    "aria-labelledby": tabIdOf(view),
  });
  const stageProps = (extra = "") => ({
    ...panelProps(state.view),
    ref: stageRef,
    className: `view-stage${extra}${busy ? " loading" : ""}`,
    "aria-busy": busy || undefined,
  });

  if (busy && loading && loading.view !== state.view) {
    // The view's filter bar stays in place while its body loads; it waits inert, since a click there would
    // apply to the view still shown.
    const next = loading.view;
    return (
      <div
        {...panelProps(next)}
        className="view-stage"
        aria-busy="true"
        style={loading.height ? { minHeight: loading.height } : undefined}
        key={`loading-${next}`}
      >
        <TabsSkeleton view={next} />
        {next !== "ai" && next !== "checks" && <div inert>{viewBar(next)}</div>}
        <ViewSkeleton view={next} />
      </div>
    );
  }
  if (state.error) {
    const hint =
      state.status === 401 || state.status === 403
        ? t(
            'magpie rejected the request: click "Settings" in the top right to check the admin key. When reading from magpie on another machine, the key must not restrict models, accounts, or budgets.',
          )
        : t(
            'Make sure magpie is running; if a remote URL is configured, click "Settings" in the top right and verify that the URL is reachable.',
          );
    return (
      <div {...panelProps(state.view)} className="view-stage" key="error">
        <Card head={<b className="bad">{t("Failed to read usage from magpie")}</b>}>
          <div className="subscription-account">{state.error}</div>
          <div className="quota-reset">
            <span>{hint}</span>
          </div>
        </Card>
      </div>
    );
  }

  if (state.view === "ai") {
    return (
      <div {...stageProps(" ai-stage")} key="ai">
        {aiPage}
      </div>
    );
  }

  if (isLoaded(state, "analysis")) {
    return (
      <div {...stageProps()} key="analysis">
        <AnalysisTabsPane state={state} share={localUi.share} onGo={onGo} onNotice={onNotice} />
        {viewBar("analysis")}
        {dataNotices}
        <AnalysisPane
          state={state}
          share={localUi.share}
          onChangeShare={onChangeShare}
          causesOpen={localUi.causesOpen}
          onUi={updateLocalUi}
          onGo={onGo}
          onOpenPicker={openPickerAt}
          onCopyTable={onCopyTable}
          onShowTip={showTip}
          onHideTip={hideTip}
        />
      </div>
    );
  }

  if (isLoaded(state, "requests")) {
    // A search of the sessions goes through all of them, whatever the range.
    const anyTime = state.data.mode === "sessions" && Boolean(state.data.search);
    return (
      <div {...stageProps()} key="requests">
        <RequestsTabsPane data={state.data} onGo={onGo} />
        {viewBar("requests", anyTime, search)}
        {dataNotices}
        <RequestsPane
          state={state}
          sid={localUi.session}
          sessionAt={localUi.sessionAt}
          onGo={onGo}
          onAskAi={onAskAi}
          onCopy={copyText}
          onRefresh={refreshShown}
          onMore={showMore}
        />
      </div>
    );
  }

  if (isLoaded(state, "accounts")) {
    return (
      <div {...stageProps()} key="accounts">
        {viewBar("accounts")}
        {dataNotices}
        <AccountsPane
          state={state}
          acctState={localUi.acctState}
          open={localUi.open}
          acctSort={localUi.acctSort}
          keyTab={localUi.keyTab}
          showOff={localUi.showOff}
          onUi={updateLocalUi}
          onGo={onGo}
          onCopy={copyText}
          onOpenSettings={onOpenSettings}
        />
      </div>
    );
  }

  if (isLoaded(state, "anomalies")) {
    return (
      <div {...stageProps()} key="anomalies">
        {viewBar("anomalies")}
        {dataNotices}
        <AnomaliesPane
          state={state}
          openCause={localUi.failOpen}
          showResolved={localUi.failResolved}
          focusItem={localUi.failItem}
          onUi={updateLocalUi}
          onGo={onGo}
          onAskAi={onAskAi}
          refreshShown={refreshShown}
          onMore={showMore}
          onNotice={onNotice}
          onShowTip={showTip}
          onHideTip={hideTip}
        />
      </div>
    );
  }

  if (isLoaded(state, "checks")) {
    return (
      <div {...stageProps()} key="checks">
        <ChecksPane state={state} onGo={onGo} onNotice={onNotice} />
      </div>
    );
  }

  if (isLoaded(state, "overview")) {
    return (
      <div {...stageProps()} key="overview">
        {viewBar("overview")}
        {dataNotices}
        <HubPane
          state={state}
          threads={threads}
          slow={magpieSlow}
          needsAll={localUi.needsAll}
          onUi={updateLocalUi}
          onGo={onGo}
          onFillAi={onFillAi}
          onOpenSettings={onOpenSettings}
          onRefresh={onRefresh}
          refreshShown={refreshShown}
          onNotice={onNotice}
        />
      </div>
    );
  }

  if (!isLoaded(state, "usage")) {
    return (
      <div {...panelProps(state.view)} className="view-stage" aria-busy="true" key="loading-usage">
        <ViewSkeleton view={state.view} />
      </div>
    );
  }
  return (
    <div {...stageProps()} key="usage">
      {viewBar("usage")}
      {dataNotices}
      <UsagePane
        state={state}
        trendMetric={localUi.trendMetric}
        trendDim={localUi.trendDim}
        keySort={localUi.keySort}
        onChangeTrend={onChangeTrend}
        onChangeKeySort={onChangeKeySort}
        onDrillTime={handleDrillTime}
        onGo={onGo}
        onOpenPicker={openPickerAt}
        onOpenSettings={onOpenSettings}
        onShowTip={showTip}
        onHideTip={hideTip}
      />
    </div>
  );
}
