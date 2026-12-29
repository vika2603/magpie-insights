// The main table of a view as CSV for copying. The service writes it from the view built whole,
// every row and column for its filters, so a copy is the view's full result, not only the rows the
// page shows (src/server/export.ts).
import { type AccountNames, accountName, accountTitle } from "./accountNames.ts";
import { type Change, changeUnit, flatColumns, rowChange, shareMode, shownCell } from "./analysisTable.ts";
import { CAUSES } from "./causes.ts";
import type { Metric, ViewId } from "./constants.ts";
import { METRIC_NAMES, RATIO_METRICS } from "./constants.ts";
import { fmtPct } from "./format.ts";
import { t } from "./i18n.ts";
import type { ViewDataMap } from "./views.ts";

/** A view with a table, and its data. */
export type TableView = {
  [V in Exclude<ViewId, "ai" | "overview" | "checks">]: { view: V; data: ViewDataMap[V] };
}[Exclude<ViewId, "ai" | "overview" | "checks">];

// Numbers are written plainly (cost in dollars, shares as fractions, times in ms) and times as full
// stamps, so spreadsheets can compute with them.
const num = (v: number | null | undefined): string =>
  v === null || v === undefined || !Number.isFinite(Number(v)) ? "" : String(v);
const when = (stamp: string | null | undefined): string => stamp || "";

/** Decimals of a metric as the page writes it: cents (four places under a cent), rates to a tenth of a percent. */
function digitsOf(m: Metric, v: number): number {
  if (m === "cost" || m === "avgCost" || m === "costPerMTok") return Math.abs(v) < 0.01 ? 4 : 2;
  if (m === "hitRate" || m === "failureRate") return 3;
  if (m === "readWrite") return 1;
  return 0;
}

/** A metric's value rounded as the page shows it. */
const rounded = (m: Metric, v: number | null | undefined): string =>
  v === null || v === undefined || !Number.isFinite(Number(v))
    ? ""
    : Number(v).toLocaleString("en-US", { maximumFractionDigits: digitsOf(m, Number(v)), useGrouping: false });

/** A change in the unit its column names (changeUnit), rounded as the page writes it. */
function changeCell(m: Metric, ch: Change): string {
  if (!ch) return "";
  if (ch.unit === "new") return t("new");
  if (ch.unit === "pct") return String(Math.round(ch.value * 100));
  if (ch.unit === "pp") return String(Number((ch.value * 100).toFixed(1)));
  return rounded(m, ch.value);
}

/**
 * The view's table; `share` is how the analysis page shows its cells. Accounts are named as the page names them, and
 * a column beside gives each account's own name; an account's column gives it after the name it shows.
 */
function tableData(
  state: TableView,
  share: string | null,
  names: AccountNames | null,
): { head: string[]; rows: string[][] } {
  const rawHead = t("Account (raw name)");
  if (state.view === "analysis") {
    // The columns the page shows, in its order, with its cells' values or shares, rounded as it writes them.
    const d = state.data;
    const m = d.metric;
    const cmp = d.compare;
    const change = (r: (typeof d.rows)[number]): string[] => (cmp ? [changeCell(m, rowChange(d, r))] : []);
    const changeHead = cmp ? [t("Change ({unit})", { unit: changeUnit(m) })] : [];
    const byAccount = d.rowDim === "account";
    const nameOf = (dim: string, x: { id: string; name: string }) =>
      dim === "account" ? accountName(names, x.id, x.name) : x.name;
    const rowHead = [d.dims[d.rowDim], ...(byAccount ? [rawHead] : [])];
    const rowName = (r: (typeof d.rows)[number]) => [nameOf(d.rowDim, r), ...(byAccount ? [r.name] : [])];
    if (!d.colDim) {
      const [first, ...rest] = flatColumns(d);
      return {
        head: [...rowHead, t(METRIC_NAMES[first]), ...changeHead, ...rest.map((k) => t(METRIC_NAMES[k]))],
        rows: d.rows.map((r) => [
          ...rowName(r),
          rounded(first, r.stat[first]),
          ...change(r),
          ...rest.map((k) => rounded(k, r.stat[k])),
        ]),
      };
    }
    // Cells shown as shares of their row or column are written as fractions, as the other copies write shares.
    const mode = shareMode(d, share);
    const cell = (v: number | null) => (mode === "value" || v === null ? rounded(m, v) : String(Number(v.toFixed(3))));
    const colHead = (name: string) => {
      if (mode === "row") return t("{name} (share of row)", { name });
      return mode === "col" ? t("{name} (share of column)", { name }) : name;
    };
    return {
      head: [
        ...rowHead,
        RATIO_METRICS.includes(m) ? t("Overall") : t("Total"),
        ...changeHead,
        ...d.columns.map((c) => colHead(d.colDim === "account" ? accountTitle(names, c.id, c.name) : c.name)),
      ],
      rows: d.rows.map((r) => [
        ...rowName(r),
        rounded(m, r.stat[m]),
        ...change(r),
        ...d.columns.map((c) => cell(shownCell(d, r, c, mode))),
      ]),
    };
  }
  if (state.view === "requests") {
    const d = state.data;
    if (d.mode === "sessions") {
      return {
        head: [
          t("Session"),
          t("Title"),
          t("Project folder"),
          t("Gateway key"),
          t("Agent"),
          t("Primary model"),
          t("Turns"),
          t("Total cost"),
          t("Avg cost per turn"),
          t("Peak context"),
          t("Cache hit"),
          t("Failed"),
          t("Last active"),
          t("Note"),
        ],
        rows: (d.sessions || []).map((s) => [
          s.id,
          s.title,
          s.folder,
          s.keyName,
          s.agent,
          s.topModel,
          num(s.calls),
          num(s.cost),
          num(s.avgCost),
          num(s.maxContext),
          num(s.hitRate),
          num(s.errors),
          when(s.last),
          s.estimated ? t("Cost estimated from the transcript") : "",
        ]),
      };
    }
    if (d.mode === "questions")
      return {
        head: [
          t("Asked"),
          t("Question"),
          t("Session"),
          t("Title"),
          t("Project folder"),
          t("Agent"),
          t("Primary model"),
          t("Requests"),
          t("Total cost"),
          t("Peak context"),
          t("Cache hit"),
          t("Duration"),
        ],
        rows: d.questions.map((q) => [
          when(q.t),
          q.text,
          q.session,
          q.title,
          q.folder,
          q.agent,
          q.topModel,
          num(q.calls),
          num(q.cost),
          num(q.maxContext),
          num(q.hitRate),
          num(q.ms),
        ]),
      };
    return {
      head: [
        t("Time"),
        t("Status"),
        t("Gateway key"),
        t("Model"),
        t("Provider"),
        t("Account"),
        rawHead,
        t("Input"),
        t("Output"),
        t("Cache read"),
        t("Cache write"),
        t("Cost"),
        t("First token"),
        t("Total duration"),
        t("Stop reason"),
        t("Session"),
      ],
      rows: (d.mode === "records" ? d.records : []).map((r) => [
        when(r.t),
        String(r.status || ""),
        r.keyName,
        r.model,
        r.provider,
        accountName(names, r.accountId, r.account, true),
        r.account,
        num(r.in),
        num(r.out),
        num(r.cr),
        num(r.cw),
        num(r.unpriced ? null : r.cost),
        num(r.ttft),
        num(r.ms),
        r.stop || "",
        r.session || "",
      ]),
    };
  }
  if (state.view === "accounts") {
    const d = state.data;
    return {
      head: [
        t("Provider"),
        t("Account"),
        t("Alias"),
        t("Status"),
        t("Estimated cost"),
        t("Requests"),
        t("Failed"),
        t("Cache hit"),
        t("Quota"),
      ],
      rows: d.accounts.map((a) => {
        let stateLabel = t("Enabled");
        if (a.cooldownUntil) stateLabel = t("Cooling down");
        else if (a.state === "disabled") stateLabel = t("Disabled");
        else if (a.state === "removed") stateLabel = t("Removed");
        return [
          a.providerName,
          a.account,
          a.alias || "",
          stateLabel,
          num(a.cost),
          num(a.calls),
          num(a.errors),
          num(a.hitRate),
          a.quota ? t("{name}: {used}% used", { name: a.quota.name, used: a.quota.used }) : "",
        ];
      }),
    };
  }
  if (state.view === "anomalies") {
    // The failures log's rows the page has: the newest few while it is folded, its shown page once open.
    const d = state.data;
    return {
      head: [
        t("Time"),
        t("Cause"),
        t("Status code"),
        t("Gateway key"),
        t("Model"),
        t("Provider"),
        t("Upstream account"),
        rawHead,
        t("Error message"),
      ],
      rows: d.events.map((e) => [
        when(e.t),
        e.cause ? t(CAUSES[e.cause].label) : "",
        String(e.status || ""),
        e.keyName,
        e.model,
        e.provider,
        accountName(names, e.accountId, e.account, true),
        e.account,
        e.message,
      ]),
    };
  }
  const d = state.data;
  return {
    head: [
      t("Gateway key"),
      t("Estimated cost"),
      t("Share"),
      t("Requests"),
      t("Avg cost per request"),
      t("Total tokens"),
      t("Cache hit"),
      t("Failed requests"),
      t("Primary model"),
    ],
    rows: d.keys.map((k) => [
      k.name,
      num(k.cost),
      num(d.kpi.cost ? k.cost / d.kpi.cost : 0),
      num(k.calls),
      num(k.avgCost),
      num(k.tokens),
      num(k.hitRate),
      num(k.errors),
      k.topModel ? `${k.topModel.model} ${fmtPct(k.topModel.share, 0)}` : "",
    ]),
  };
}

/** The view's table as CSV, and its number of rows; `share` is how the analysis page shows its cells. */
export function tableCsv(
  state: TableView,
  share: string | null = null,
  names: AccountNames | null = null,
): { text: string; rows: number } {
  const { head, rows } = tableData(state, share, names);
  const cell = (raw: string) => {
    // Names and error texts come from upstream: one that starts like a formula stays text in a spreadsheet.
    const v = /^[=+\-@\t\r]/.test(raw) && !/^-?\d/.test(raw) ? `'${raw}` : raw;
    return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
  };
  return { text: [head, ...rows].map((r) => r.map(cell).join(",")).join("\n"), rows: rows.length };
}
