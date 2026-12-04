// The main table of a view as CSV for copying. The service writes it from the view built whole,
// every row and column for its filters, so a copy is the view's full result, not only the rows the
// page shows (src/server/export.ts).
import type { ViewId } from "./constants.ts";
import { EFFICIENCY, KIND_LABELS } from "./constants.ts";
import { fmtNames, fmtPct } from "./format.ts";
import { t } from "./i18n.ts";
import type { ViewDataMap } from "./views.ts";

/** A view with a table, and its data. */
export type TableView = { [V in Exclude<ViewId, "ai">]: { view: V; data: ViewDataMap[V] } }[Exclude<ViewId, "ai">];

// Numbers are written plainly (cost in dollars, shares as fractions, times in ms) and times as full
// stamps, so spreadsheets can compute with them.
const num = (v: number | null | undefined): string =>
  v === null || v === undefined || !Number.isFinite(Number(v)) ? "" : String(v);
const when = (stamp: string | null | undefined): string => stamp || "";

/** The view's table. */
function tableData(state: TableView): { head: string[]; rows: string[][] } {
  if (state.view === "analysis") {
    const d = state.data;
    const m = d.metric;
    const prev = d.compare ? [d.compare.label] : [];
    const prevOf = (r: { id: string }) => (d.compare ? [num(d.compare.rows[r.id])] : []);
    if (!d.colDim) {
      return {
        head: [d.dims[d.rowDim], ...EFFICIENCY.map(([, label]) => t(label)), ...prev],
        rows: d.rows.map((r) => [r.name, ...EFFICIENCY.map(([k]) => num(r.stat[k])), ...prevOf(r)]),
      };
    }
    return {
      head: [d.dims[d.rowDim], ...d.columns.map((c) => c.name), t("Total"), ...prev],
      rows: d.rows.map((r) => [
        r.name,
        ...d.columns.map((c) => (r.cells[c.id] ? num(r.cells[c.id][m]) : "")),
        num(r.stat[m]),
        ...prevOf(r),
      ]),
    };
  }
  if (state.view === "requests") {
    const d = state.data;
    if (d.mode === "sessions") {
      return {
        head: [
          t("Session"),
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
        ],
        rows: (d.sessions || []).map((s) => [
          s.id,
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
        ]),
      };
    }
    return {
      head: [
        t("Time"),
        t("Status"),
        t("Gateway key"),
        t("Model"),
        t("Provider"),
        t("Account"),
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
    const d = state.data;
    return {
      head: [
        t("Type"),
        t("Status code"),
        t("Provider"),
        t("Reason"),
        t("Count"),
        t("First"),
        t("Latest"),
        t("Upstream account"),
        t("Gateway key"),
        t("Model"),
      ],
      rows: d.groups.map((g) => [
        t(KIND_LABELS[g.kind]),
        String(g.status || ""),
        g.provider,
        g.message,
        num(g.count),
        when(g.first),
        when(g.last),
        fmtNames(g.accounts),
        fmtNames(g.keys),
        fmtNames(g.models),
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

/** The view's table as CSV, and its number of rows. */
export function tableCsv(state: TableView): { text: string; rows: number } {
  const { head, rows } = tableData(state);
  const cell = (raw: string) => {
    // Names and error texts come from upstream: one that starts like a formula stays text in a spreadsheet.
    const v = /^[=+\-@\t\r]/.test(raw) && !/^-?\d/.test(raw) ? `'${raw}` : raw;
    return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
  };
  return { text: [head, ...rows].map((r) => r.map(cell).join(",")).join("\n"), rows: rows.length };
}
