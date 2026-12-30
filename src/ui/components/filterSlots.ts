// The filter dimensions as the filter bar and its pickers name them, and which of a view's filters
// get a button of their own at the window's width.
import { FILTERS, type FilterKey } from "../../shared/constants";
import { filterValueName } from "../../shared/filters";
import { t } from "../../shared/i18n";
import type { FilterState, PageState } from "../../shared/types";
import { pageNames } from "../accountNames";
import { DIM_NAMES, VIEW_FILTERS } from "../constants";
import { useMedia } from "../useMedia";

export const isFilter = (name: string): name is FilterKey => (FILTERS as readonly string[]).includes(name);

export const dimLabel = (name: string): string => (isFilter(name) ? t(DIM_NAMES[name]) : name);

/** The parameter of filter `name` in the page's filters; "" when it is unset or not a filter. */
export const filterParam = (f: FilterState | undefined, name: string): string => (isFilter(name) && f?.[name]) || "";

/** Display name of one value of a filter: from the option lists, a session by its name, an account by its alias. */
export function valueName({ lists, named }: Pick<PageState, "lists" | "named">, dim: string): (id: string) => string {
  return filterValueName(lists, dim, pageNames(), named);
}

const NARROW_BAR = "(max-width: 880px)";

/** The view's filter buttons and the dimensions under "More" at the window's current width. */
export function useFilterSlots(view: string, f: FilterState | undefined): { pick: string[]; more: string[] } {
  const narrow = useMedia(NARROW_BAR);
  const own = VIEW_FILTERS[view as keyof typeof VIEW_FILTERS] || VIEW_FILTERS.usage;
  if (!narrow || own.narrow === undefined) return own;
  const moved = own.pick.slice(own.narrow).filter((k) => !filterParam(f, k));
  return { pick: own.pick.filter((k) => !moved.includes(k)), more: [...moved, ...own.more] };
}
