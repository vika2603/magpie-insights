// Values of a filter parameter, shared by the service and the page. A parameter holds one value, or
// several separated by commas (any of them matches); a leading "!" turns them into values to leave
// out. A backslash keeps a comma, a backslash or a leading "!" literal. A single plain value reads as
// before: `model=m1` is m1 alone, `model=m1,m2` either, `model=!m1,m2` neither.

import { type AccountNames, accountName } from "./accountNames.ts";
import { SERVED_SAME, SERVED_UNKNOWN } from "./constants.ts";
import { t } from "./i18n.ts";
import type { FilterOption, FilterOptions } from "./views.ts";

export interface FilterSpec {
  values: string[];
  exclude: boolean;
}

/** The parameter's values; null when it names none. */
export function parseFilterValue(raw: unknown): FilterSpec | null {
  let s = typeof raw === "number" || typeof raw === "string" ? String(raw).trim() : "";
  const exclude = s.startsWith("!");
  if (exclude) s = s.slice(1);
  const values: string[] = [];
  const keep = (v: string) => {
    const x = v.trim();
    if (x && !values.includes(x)) values.push(x);
  };
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "\\" && i + 1 < s.length) cur += s[++i];
    else if (c === ",") {
      keep(cur);
      cur = "";
    } else cur += c;
  }
  keep(cur);
  return values.length ? { values, exclude } : null;
}

/** The parameter for `values`, sorted so that one filter always has one URL; "" for none. */
export function formatFilterValue(values: readonly string[], exclude = false): string {
  const list = [...new Set(values.map((v) => v.trim()).filter(Boolean))].sort();
  if (!list.length) return "";
  const text = list.map((v) => v.replace(/[\\,]/g, (c) => `\\${c}`)).join(",");
  if (exclude) return `!${text}`;
  return text.startsWith("!") ? `\\${text}` : text;
}

/** The parameter selecting `id` alone. */
export const filterValueOf = (id: string): string => formatFilterValue([id]);

/** Whether a value passes the parameter; null when the parameter names no value. */
export function filterMatcher(raw: unknown, fold = false): ((id: string) => boolean) | null {
  const spec = parseFilterValue(raw);
  if (!spec) return null;
  const norm = fold ? (v: string) => v.toLowerCase() : (v: string) => v;
  const set = new Set(spec.values.map(norm));
  return (id) => set.has(norm(id)) !== spec.exclude;
}

/** The one value the parameter selects, or "" when it selects several, excludes or is empty. */
export function onlyFilterValue(raw: unknown): string {
  const spec = parseFilterValue(raw);
  return spec && !spec.exclude && spec.values.length === 1 ? spec.values[0] : "";
}

/** A filter's values by name for pills and labels: "A, B +2", or "not A" when they are left out. */
export function filterText(raw: unknown, nameOf: (id: string) => string, max = 2): string {
  const spec = parseFilterValue(raw);
  if (!spec) return "";
  const names = spec.values.slice(0, max).map(nameOf).join(t(", "));
  const more = spec.values.length > max ? ` ${t("+{n}", { n: spec.values.length - max })}` : "";
  return spec.exclude ? t("not {values}", { values: names + more }) : names + more;
}

/** A filter as a condition with every value named: "Model=A", "Model≠A", "Model ∈ {A, B}", "Model ∉ {A, B}". */
export function filterCondition(dim: string, raw: unknown, nameOf: (id: string) => string): string {
  const spec = parseFilterValue(raw);
  if (!spec) return "";
  const names = spec.values.map(nameOf);
  if (names.length === 1) return `${dim}${spec.exclude ? "≠" : "="}${names[0]}`;
  return `${dim} ${spec.exclude ? "∉" : "∈"} {${names.join(", ")}}`;
}

/** A filter's option list; empty for a dimension without one, such as sessions or subagents. */
export function optionsOf(lists: FilterOptions | null | undefined, dim: string): FilterOption[] {
  return (lists as Partial<Record<string, FilterOption[]>> | null | undefined)?.[dim] || [];
}

/** Name of a value of the `served` dimension: another model that answered, or that the one sent did, or neither known. */
export function servedName(id: string): string {
  if (id === SERVED_SAME) return t("(the model sent)");
  return id === SERVED_UNKNOWN ? t("(unknown)") : id;
}

/**
 * Display name of one value of filter `dim`: its name in `named` (PageState.named), its option's, else the id; a
 * session without a name by the first 8 characters of its id, as the session dimension names it; an account by its
 * alias, which `names` holds.
 */
export function filterValueName(
  lists: FilterOptions | null | undefined,
  dim: string,
  names: AccountNames | null | undefined,
  named?: Readonly<Record<string, string>>,
): (id: string) => string {
  if (dim === "session") return (id) => named?.[id] || id.slice(0, 8);
  if (dim === "served") return servedName;
  const list = optionsOf(lists, dim);
  const nameOf = (id: string) => named?.[id] || list.find((x) => x.id === id)?.name || id;
  return dim === "account" ? (id) => accountName(names, id, nameOf(id)) : nameOf;
}
