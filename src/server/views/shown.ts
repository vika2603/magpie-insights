// The sessions and subagents a view shows: those its rows, columns and split are of, and those its filters hold.
import { ownIdOf, rowDimOf } from "../../shared/analysisTable.ts";
import type { DimensionId, ViewId } from "../../shared/constants.ts";
import { OTHER } from "../../shared/constants.ts";
import { parseFilterValue } from "../../shared/filters.ts";
import type { HubData } from "../../shared/hub.ts";
import type { FilterState } from "../../shared/types.ts";
import type { RowTable } from "../ledger.ts";
import type { AnalysisData, FilterOptions, RequestsData, UsageData, ViewData } from "./types.ts";

export interface ShownIds {
  sessions: Set<string>;
  subagents: Set<string>;
}

export function shownIds(view: ViewId, filter: FilterState, data: ViewData): ShownIds {
  const shown: ShownIds = { sessions: new Set(), subagents: new Set() };
  const sets: Partial<Record<DimensionId | "", Set<string>>> = { session: shown.sessions, subagent: shown.subagents };
  const add = (dim: DimensionId | "", ids: Iterable<string>): void => {
    for (const id of ids) if (id && id !== OTHER) sets[dim]?.add(id);
  };
  const idsOf = (rows: readonly { id: string }[]) => rows.map((x) => x.id);
  add("session", parseFilterValue(filter.session)?.values ?? []);
  add("subagent", parseFilterValue(filter.subagent)?.values ?? []);
  if (view === "usage") {
    const { trend } = data as UsageData;
    if (trend) add(trend.dim, idsOf(trend.items));
    if (trend?.subagents) add("session", [trend.subagents.top.id]);
  } else if (view === "analysis") {
    const d = data as AnalysisData;
    for (const r of [d.rows, ...Object.values(d.children ?? {})].flat()) add(rowDimOf(d, r), [ownIdOf(r)]);
    add(d.colDim, idsOf(d.columns));
    for (const dim of d.cell?.partDims ?? []) add(dim, idsOf(d.cell?.parts[dim] ?? []));
  } else if (view === "overview") add("session", idsOf((data as HubData).sessions.top));
  else if (view === "requests") {
    const d = data as RequestsData;
    if (d.mode === "sessions") add("session", idsOf(d.sessions.filter((s) => !s.title)));
    if (d.mode === "records")
      add(
        "session",
        d.records.filter((r) => !r.title).map((r) => r.session),
      );
  }
  return shown;
}

/** The names the ledger has of the sessions and subagents the filters hold, which no option list may name. */
export function filterNames(filter: FilterState, { titles }: Pick<RowTable, "titles">): Record<string, string> {
  const held = (dim: "session" | "subagent", names: ReadonlyMap<string, string>) =>
    (parseFilterValue(filter[dim])?.values ?? []).flatMap((id): [string, string][] => {
      const name = names.get(id);
      return name ? [[id, name]] : [];
    });
  return Object.fromEntries([...held("session", titles.sessions), ...held("subagent", titles.subagents)]);
}

/** Subagents of the option list to name: its newest, as reading what a subagent was asked takes a moment. */
const LISTED = 40;
export const listedIds = (lists: FilterOptions): ShownIds => ({
  sessions: new Set(),
  subagents: new Set(lists.subagent.slice(0, LISTED).map((x) => x.id)),
});
