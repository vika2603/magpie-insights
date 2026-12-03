// Page state of one view: the parsed filters, the view's data, the ledger's status and, unless the
// page already has them for this ledger version, the filter option lists.
import type { FilterState, LedgerStatus, TimeWindow } from "../shared/types.ts";
import type { AiStore, AiViewData } from "./ai/index.ts";
import { aiView } from "./ai/index.ts";
import type { Ledger } from "./ledger.ts";
import type { Magpie } from "./magpie.ts";
import { windowOf } from "./stats.ts";
import type {
  AccountsData,
  AnalysisData,
  AnomaliesData,
  FilterOptions,
  OverviewData,
  RequestsData,
  ViewContext,
} from "./views/index.ts";
import { accounts, analysis, anomalies, filterOptions, overview, parseFilter, requestsView } from "./views/index.ts";

export type ViewData = OverviewData | AnalysisData | RequestsData | AccountsData | AnomaliesData | AiViewData;

/** While the ledger is still loading only its progress is returned. */
export interface SyncingState {
  filter: FilterState;
  syncing: LedgerStatus;
}

export interface ViewState {
  filter: FilterState;
  data: ViewData;
  ledger: LedgerStatus;
  ledgerVersion: number;
  window: TimeWindow;
  lists?: FilterOptions;
}

export interface BuildOptions {
  /** Leaves out `lists` when the page already has them for the current ledger version. */
  omitLists?: boolean;
  /** Whether this connection may run the AI assistant's write actions. */
  canWrite?: boolean;
  /** AI model from the settings. */
  aiModel?: string;
}

export async function build(
  magpie: Magpie,
  ledger: Ledger,
  view: string,
  q: URLSearchParams,
  aiStore: AiStore | null = null,
  { omitLists = false, canWrite = false, aiModel = "" }: BuildOptions = {},
): Promise<ViewState> {
  const { api, ui } = parseFilter(q);
  const win = windowOf(ui);
  const ctx: ViewContext = { magpie, ledger, api, ui, win };
  const page = Number(q.get("page")) || 1;
  let data: ViewData;
  switch (view) {
    case "analysis":
      data = analysis(ctx, {
        row: q.get("rows") || undefined,
        col: q.has("cols") ? (q.get("cols") ?? undefined) : undefined,
        metric: q.get("metric") || undefined,
        cell: q.get("cell") || "",
      });
      break;
    case "requests":
      data = await requestsView(ctx, {
        mode: q.get("mode") || "sessions",
        sort: q.get("sort") || "",
        q: q.get("q") || "",
        page,
      });
      break;
    case "accounts":
      data = await accounts(ctx);
      break;
    case "anomalies":
      data = await anomalies(ctx, { kind: q.get("kind") || undefined, page, group: q.get("group") || "" });
      break;
    case "ai":
      data = await aiView(ctx, aiStore, {
        threadId: q.get("thread") || "",
        model: q.get("am") || "",
        configuredModel: aiModel,
        canWrite,
        includePacket: q.get("showPacket") === "1",
      });
      break;
    default:
      data = await overview(ctx, { open: q.get("open") || "" });
      break;
  }
  const out: ViewState = {
    filter: ui,
    data,
    ledger: ledger.status(),
    ledgerVersion: ledger.version,
    window: { start: win.start, end: win.end },
  };
  if (!omitLists) out.lists = filterOptions(ledger);
  return out;
}
