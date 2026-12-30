// The values of one filter, any number of them picked: the only ones shown, or the ones left out. Each pick takes
// effect at once and the menu stays, so that the page behind it follows.
import { useEffect, useMemo, useState } from "react";
import { accountName } from "../../shared/accountNames";
import type { FilterKey } from "../../shared/constants";
import { formatFilterValue, optionsOf, parseFilterValue } from "../../shared/filters";
import { t } from "../../shared/i18n";
import type { FilterState, PageState } from "../../shared/types";
import type { FilterValuesAnswer } from "../../shared/views";
import { call, mode } from "../transport";
import { filterParams, type UrlChanges } from "../urlState";
import { dimLabel, filterParam, valueName } from "./filterSlots";
import { CheckIcon } from "./Icons";
import { type PickerItem, PickList } from "./PickList";
import type { PopAnchor } from "./pop";

type Values = FilterValuesAnswer["values"];

/** How long the menu waits for the range's values before it lists all of them. */
const WAIT_MS = 2000;

/**
 * The values filter `name` has in the shown range under the other filters, or `all` of its values where these do not
 * come; null while they are being read.
 */
function useValuesInRange(filter: FilterState | undefined, name: FilterKey, all: Values): Values | null {
  const [found, setFound] = useState<Values | null>(null);
  const others = filterParams({ range: "today", ...filter, [name]: undefined });
  others.set("dim", name);
  const scope = String(others);
  useEffect(() => {
    const ac = new AbortController();
    const read = async (): Promise<Values> => {
      if ((await mode()) !== "fetch") return all;
      const params = new URLSearchParams(scope);
      return (await call<FilterValuesAnswer>("filter-values", params, { signal: ac.signal })).values;
    };
    const show = (values: Values) => {
      if (!ac.signal.aborted) setFound(values);
    };
    const late = setTimeout(() => show(all), WAIT_MS);
    read()
      .then(show, () => show(all))
      .finally(() => clearTimeout(late));
    return () => {
      clearTimeout(late);
      ac.abort();
    };
  }, [scope]);
  return found;
}

export function FilterPicker({
  anchor,
  name,
  state,
  onClose,
  onGo,
}: {
  anchor: PopAnchor;
  name: FilterKey;
  state: PageState;
  onClose: () => void;
  onGo: (changes: UrlChanges, opts?: { replace?: boolean }) => void;
}) {
  const { lists, names, named, filter } = state;
  const current = filterParam(filter, name);
  const [opened] = useState(current);
  const [{ values: picked, exclude }, setPicked] = useState(
    () => parseFilterValue(current) ?? { values: [], exclude: false },
  );
  const [atOpening] = useState(picked);
  const found = useValuesInRange(filter, name, optionsOf(lists, name));

  // Values the filter had but the range has not come first, so that they can be taken out. An account is listed by its
  // alias and found by its own name too.
  const items = useMemo((): PickerItem[] => {
    const nameOf = valueName({ lists, named }, name);
    const item = (value: string, own: string, sub = ""): PickerItem => {
      const shown = name === "account" ? accountName(names, value, own, Boolean(sub)) : own;
      return { value, name: shown, sub, also: shown === own ? undefined : own };
    };
    const listed = found ?? [];
    return [
      { value: "", name: t("All {dim}", { dim: dimLabel(name) }) },
      ...atOpening
        .filter((v) => !listed.some((x) => x.id === v))
        .map((v) => item(v, name === "account" ? v : nameOf(v))),
      ...listed.map((x) => item(x.id, x.name, x.extra)),
    ];
  }, [found, lists, name, atOpening, names, named]);

  const pick = (values: string[], leaveOut: boolean) => {
    setPicked({ values, exclude: leaveOut });
    // The first pick is a step of its own; the ones after it, once the page shows it, stand in its place.
    onGo(
      { [name]: formatFilterValue(values, leaveOut) || null, open: null, cell: null, group: null },
      { replace: current !== opened },
    );
  };
  const toggle = (value: string) => {
    if (!value) {
      if (picked.length) pick([], false);
      onClose();
      return;
    }
    const next = picked.includes(value) ? picked.filter((x) => x !== value) : [...picked, value];
    pick(next, exclude && next.length > 0);
  };

  return (
    <PickList
      anchor={anchor}
      label={t("Search {dim}", { dim: dimLabel(name) })}
      items={items}
      isOn={(v) => (v ? picked.includes(v) : !picked.length)}
      onPick={toggle}
      onClose={onClose}
      multi
      reading={!found}
      className={`filter-pop${exclude ? " is-exclude" : ""}`}
    >
      {picked.length > 0 && (
        <button type="button" aria-pressed={exclude} className="pick-foot" onClick={() => pick(picked, !exclude)}>
          <span className="check">{exclude && <CheckIcon />}</span>
          {t("Leave these out")}
        </button>
      )}
    </PickList>
  );
}
