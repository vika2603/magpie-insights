// The filter dimensions as the filter bar and its pickers name them, and which of a view's filters
// get a button of their own at the window's width.
import { useSyncExternalStore } from "react";
import { FILTERS, type FilterKey } from "../../shared/constants";
import { optionsOf } from "../../shared/filters";
import { t } from "../../shared/i18n";
import type { FilterState } from "../../shared/types";
import type { FilterOptions } from "../../shared/views";
import { DIM_NAMES, VIEW_FILTERS } from "../constants";

export const isFilter = (name: string): name is FilterKey => (FILTERS as readonly string[]).includes(name);

export const dimLabel = (name: string): string => (isFilter(name) ? t(DIM_NAMES[name]) : name);

/** The parameter of filter `name` in the page's filters; "" when it is unset or not a filter. */
export const filterParam = (f: FilterState | undefined, name: string): string => (isFilter(name) && f?.[name]) || "";

/** Display name of one value of a filter: from the option lists, a session by its id's start. */
export function valueName(lists: FilterOptions | undefined, dim: string): (id: string) => string {
  if (dim === "session") return (id) => id.slice(0, 8);
  const list = optionsOf(lists, dim);
  return (id) => list.find((x) => x.id === id)?.name || id;
}

const NARROW_BAR = "(max-width: 880px)";
const watchNarrow = (onChange: () => void) => {
  const query = window.matchMedia(NARROW_BAR);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
};
const isNarrow = () => window.matchMedia(NARROW_BAR).matches;

/** The view's filter buttons and the dimensions under "More" at the window's current width. */
export function useFilterSlots(view: string, f: FilterState | undefined): { pick: string[]; more: string[] } {
  const narrow = useSyncExternalStore(watchNarrow, isNarrow, () => false);
  const own = VIEW_FILTERS[view as keyof typeof VIEW_FILTERS] || VIEW_FILTERS.overview;
  if (!narrow || own.narrow === undefined) return own;
  const moved = own.pick.slice(own.narrow).filter((k) => !filterParam(f, k));
  return { pick: own.pick.filter((k) => !moved.includes(k)), more: [...moved, ...own.more] };
}
