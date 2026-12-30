// Page state of one view: the parsed filters, the view's data, the ledger's status, each day's totals
// for the date picker and, unless the page already has their version, the filter option lists.

import type { AccountNames } from "../shared/accountNames.ts";
import { parseExpandedParam } from "../shared/cellParam.ts";
import type { ViewId } from "../shared/constants.ts";
import type { ChecksAnswer } from "../shared/fingerprint.ts";
import { hubLoading } from "../shared/hub.ts";
import type { FilterState, LedgerStatus, TimeWindow } from "../shared/types.ts";
import type { AiStore } from "./ai/index.ts";
import { aiView } from "./ai/index.ts";
import type { Ledger } from "./ledger.ts";
import type { Magpie } from "./magpie.ts";
import type { DayClock } from "./util.ts";
import { attentionSpan } from "./views/attention.ts";
import { baselineOf, baselineWindow, previousWindow } from "./views/baseline.ts";
import { hub, hubSpans } from "./views/hub.ts";
import type { DayOption, FilterOptions, SessionsSource, ViewContext, ViewData } from "./views/index.ts";
import {
  accounts,
  analysis,
  anomalies,
  dayOptions,
  filterOptions,
  requestsView,
  usage,
  viewContext,
} from "./views/index.ts";
import { filterNames } from "./views/shown.ts";
import { usageSpans } from "./views/usage.ts";

export interface ViewState {
  filter: FilterState;
  data: ViewData;
  ledger: LedgerStatus;
  ledgerVersion: number;
  window: TimeWindow;
  days: DayOption[];
  lists?: FilterOptions;
  /** Names of the sessions and subagents the filters hold, by id (views/shown.ts filterNames). */
  named?: Record<string, string>;
  /** Some of magpie's answers were still being read (PageState.partial). */
  partial?: true;
}

interface BuildOptions {
  /** Leaves out `lists` when the page already has their current version. */
  omitLists?: boolean;
  /** Whether this connection may run the AI assistant's write actions. */
  canWrite?: boolean;
  /** AI model from the settings. */
  aiModel?: string;
  /** Every row of the analysis and requests tables, without their ceilings and pages (`export`). */
  whole?: boolean;
  /** Names of magpie's accounts, which an analysis sorted by name orders account rows by and a search matches. */
  names?: AccountNames | null;
  /** Where the requests view's sessions come from besides the ledger. */
  sessions?: SessionsSource | null;
  /** When the page was last open, a while ago; 0 when it was not away. */
  seenBefore?: number;
  /** The checks of which model an account answers with. */
  checks?: { answer(): Promise<ChecksAnswer> } | null;
}

/**
 * Time spans of the ledger a view's data come from, end exclusive; the filter option lists are not
 * included. Usage and the hub read the spans usageSpans() and hubSpans() name, and accounts every row;
 * the sessions list goes past the range into the days before it, and its search past its end too; analysis
 * compares with the baseline its query `q` asks for, by `clock`; failures with the previous period and the
 * days its needs-you items are worked out from.
 */
export function ledgerSpans(
  view: string,
  ui: FilterState,
  win: TimeWindow,
  now: number,
  q: URLSearchParams,
  clock: DayClock,
): TimeWindow[] {
  if (view === "accounts") return [{ start: Number.NEGATIVE_INFINITY, end: Number.POSITIVE_INFINITY }];
  if (view === "usage") return usageSpans(ui, win, clock, now);
  if (view === "overview") return hubSpans(ui, win, clock, now);
  if (view === "requests" && !["questions", "records", "live"].includes(q.get("mode") || ""))
    return [{ start: Number.NEGATIVE_INFINITY, end: q.get("q") ? Number.POSITIVE_INFINITY : win.end }];
  const spans: TimeWindow[] = [{ start: win.start, end: win.end }];
  if (view === "analysis") {
    const prev = baselineWindow(baselineOf(q, clock, now), ui, win, clock, now);
    if (prev) spans.push({ start: prev.start, end: prev.end });
  }
  if (view === "anomalies") {
    const prev = previousWindow(ui, win, clock, now);
    if (prev) spans.push({ start: prev.start, end: prev.end });
    spans.push(attentionSpan(now));
  }
  return spans;
}

export async function build(
  magpie: Magpie,
  ledger: Ledger,
  view: ViewId,
  q: URLSearchParams,
  aiStore: AiStore | null = null,
  {
    omitLists = false,
    canWrite = false,
    aiModel = "",
    whole = false,
    names = null,
    sessions = null,
    seenBefore = 0,
    checks = null,
  }: BuildOptions = {},
): Promise<ViewState> {
  const ctx: ViewContext = viewContext(magpie, ledger, q);
  const { ui, win } = ctx;
  const page = Number(q.get("page")) || 1;
  // A list that is read on asks for the rows of the page alone, as it has those before.
  const added = q.get("add") === "1";
  let data: ViewData;
  let partial = false;
  switch (view) {
    case "overview": {
      const d = await hub(ctx, {
        decisions: aiStore ? (since) => aiStore.decisions(since) : undefined,
        seenBefore,
      });
      partial = hubLoading(d);
      data = d;
      break;
    }
    case "analysis":
      data = analysis(ctx, {
        row: q.get("rows") || undefined,
        col: q.has("cols") ? (q.get("cols") ?? undefined) : undefined,
        levels: q.get("levels")?.split(",") || undefined,
        opened: parseExpandedParam(q.get("exp") || ""),
        metric: q.get("metric") || undefined,
        also: q.get("also")?.split(",") || undefined,
        cell: q.get("cell") || "",
        all: q.get("all") === "1",
        parts: q.get("parts")?.split(",") || undefined,
        sort: q.get("sort") || "",
        whole,
        baseline: baselineWindow(baselineOf(q, ctx.clock), ui, win, ctx.clock),
        tableSorts: true,
        names,
        causes: true,
        trend: true,
      });
      break;
    case "requests": {
      const d = await requestsView(ctx, {
        mode: q.get("mode") || "",
        sort: q.get("sort") || "",
        q: q.get("q") || "",
        page,
        added,
        whole,
        withBrief: q.get("brief") === "1",
        names,
        sessions,
      });
      partial = Boolean(d.older || (d.mode === "sessions" && (d.said?.indexing || d.looking)));
      data = d;
      break;
    }
    case "accounts":
      data = await accounts(ctx);
      break;
    case "anomalies":
      data = await anomalies(ctx, {
        page,
        added,
        records: q.get("records") === "1",
        cause: q.get("cause") || "",
        msg: q.get("msg") || "",
      });
      break;
    case "checks":
      data = checks
        ? await checks.answer()
        : {
            detectors: [],
            clients: [],
            accounts: [],
            models: [],
            habits: {},
            checks: [],
            running: false,
          };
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
      data = await usage(ctx, { open: q.get("open") || "", trend: q.get("trend") || "" });
      break;
  }
  const out: ViewState = {
    filter: ui,
    data,
    ledger: ledger.status(),
    ledgerVersion: ledger.version,
    window: { start: win.start, end: win.end },
    days: dayOptions(ledger),
  };
  const named = filterNames(ui, ledger);
  if (Object.keys(named).length) out.named = named;
  if (!omitLists) out.lists = filterOptions(ledger);
  if (partial) out.partial = true;
  return out;
}
