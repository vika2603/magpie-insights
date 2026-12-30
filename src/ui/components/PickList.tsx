// A pop-up list to pick from, one of its options or any number of them, drawn as magpie's menus are.
import type React from "react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { t } from "../../shared/i18n";
import { CheckIcon } from "./Icons";
import { imeKey, isTouch } from "./Primitives";
import { fitPop, keepTabInside, type PopAnchor, popStyle } from "./pop";

export interface PickerItem {
  /** Empty for the option that stands for no pick, which a search leaves out. */
  value: string;
  name: string;
  sub?: string;
  /** What `sub` is, its tooltip. */
  subTitle?: string;
  /** Another name the search finds the item by, shown in its tooltip: an account's own name beside its alias. */
  also?: string;
  icon?: React.ReactNode;
  /** The heading the item is listed under. */
  group?: string;
}

/** Options a list has without a search field. */
const UNSEARCHED = 8;
const MAX_WIDTH = 340;

/** The items whose name or note holds `query`, in any case. */
export function matchItems<T extends { name: string; sub?: string; also?: string }>(items: T[], query: string): T[] {
  const q = query.trim().toLowerCase();
  return q ? items.filter((x) => [x.name, x.sub, x.also].some((v) => (v || "").toLowerCase().includes(q))) : items;
}

/**
 * The active row of a list of `count` rows, `initial` until ArrowDown or ArrowUp moves it, which keep it in view.
 * `listRef` goes on the list, whose rows carry their index as `data-i`.
 */
export function useActiveRow(count: number, initial: number) {
  const [moved, setActive] = useState<number | null>(null);
  const active = moved ?? initial;
  const listRef = useRef<HTMLUListElement | null>(null);
  /** Moves the row on an arrow key; false for any other key. */
  const onArrow = (e: React.KeyboardEvent): boolean => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return false;
    e.preventDefault();
    const next = e.key === "ArrowDown" ? Math.min(count - 1, active + 1) : Math.max(0, active - 1);
    setActive(next);
    listRef.current?.querySelector(`li[data-i="${next}"]`)?.scrollIntoView({ block: "nearest" });
    return true;
  };
  return { active, setActive, listRef, onArrow };
}

interface PickListProps {
  anchor: PopAnchor;
  /** Names the list, and its search field. */
  label: string;
  items: PickerItem[];
  isOn: (value: string) => boolean;
  onPick: (value: string) => void;
  onClose: () => void;
  /** Any number of the options may be on. */
  multi?: boolean;
  /** Its items are still being read. */
  reading?: boolean;
  /** Over its button. */
  above?: boolean;
  className?: string;
  /** Over the list, of the items the search has found. */
  bar?: (shown: PickerItem[]) => React.ReactNode;
  /** What an item ends with. */
  itemEnd?: (item: PickerItem) => React.ReactNode;
  /** Under the list. */
  children?: React.ReactNode;
}

export function PickList({
  anchor,
  label,
  items,
  isOn,
  onPick,
  onClose,
  multi = false,
  reading = false,
  above = false,
  className = "",
  bar,
  itemEnd,
  children,
}: PickListProps) {
  const [query, setQuery] = useState("");
  const shown = useMemo(
    () =>
      query.trim()
        ? matchItems(
            items.filter((x) => x.value),
            query,
          )
        : items,
    [query, items],
  );
  const current = items.findIndex((x) => isOn(x.value));
  const start = multi ? Math.min(1, items.length - 1) : Math.max(0, current);
  const { active, setActive, listRef, onArrow } = useActiveRow(shown.length, start);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const searched = items.filter((x) => x.value).length > UNSEARCHED;

  useLayoutEffect(() => {
    fitPop(boxRef.current, anchor.rect);
    // The current item a third down the list, with the items after it in its group in view; the page stays put.
    const list = listRef.current;
    const item = multi ? null : list?.querySelector(`li[data-i="${start}"]`);
    if (list && item)
      list.scrollTop += item.getBoundingClientRect().top - list.getBoundingClientRect().top - list.clientHeight / 3;
  }, [items]);

  // The search field takes the focus, but on a touch screen, where it would raise the keyboard.
  useEffect(() => {
    const quiet = !searched || isTouch() || window.innerWidth <= 680;
    (quiet ? listRef.current : inputRef.current)?.focus({ preventScroll: true });
  }, [searched]);

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    keepTabInside(e.currentTarget, e);
    if (e.defaultPrevented || imeKey(e.nativeEvent) || onArrow(e)) return;
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    } else if (e.key === "Enter" && !(e.target instanceof HTMLButtonElement)) {
      e.preventDefault();
      if (shown[active]) onPick(shown[active].value);
    }
  };

  return (
    <div
      ref={boxRef}
      className={`pop pick-list ${className}`.trimEnd()}
      style={popStyle(anchor.rect, MAX_WIDTH, { above, fit: true })}
      role="dialog"
      aria-label={label}
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={onKeyDown}
    >
      {searched && (
        <div className="search">
          <input
            ref={inputRef}
            aria-label={label}
            placeholder={label}
            autoComplete="off"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(0);
            }}
          />
        </div>
      )}
      {bar?.(shown)}
      <ul className="opts" role="listbox" aria-label={label} aria-multiselectable={multi} tabIndex={-1} ref={listRef}>
        {shown.flatMap((x, i) => [
          x.group && x.group !== shown[i - 1]?.group && (
            <li key={`group|${x.group}`} className="pop-group" role="presentation">
              {x.group}
            </li>
          ),
          <li
            key={x.value}
            role="option"
            aria-selected={isOn(x.value)}
            data-i={i}
            className={i === active ? "sel" : ""}
            onMouseEnter={() => setActive(i)}
            onClick={() => onPick(x.value)}
          >
            <span className="check">{isOn(x.value) && <CheckIcon />}</span>
            {x.icon}
            <span className="name" title={x.also ? `${x.name} · ${x.also}` : x.name}>
              {x.name}
            </span>
            {x.sub && (
              <span className="n" title={x.subTitle}>
                {x.sub}
              </span>
            )}
            {itemEnd?.(x)}
          </li>,
        ])}
        {reading && <li className="reading" aria-hidden="true" />}
        {!shown.length && <li className="empty">{t("No matches")}</li>}
      </ul>
      {children}
    </div>
  );
}

/** A list at the button `at`, which closes on Escape, on a press elsewhere and when the window changes its size. */
export function PickMenu({ at, onClose, ...list }: Omit<PickListProps, "anchor"> & { at: HTMLElement }) {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const press = (e: MouseEvent) => {
      if (!at.contains(e.target as Node)) closeRef.current();
    };
    const resize = () => closeRef.current();
    document.addEventListener("mousedown", press);
    window.addEventListener("resize", resize);
    return () => {
      document.removeEventListener("mousedown", press);
      window.removeEventListener("resize", resize);
    };
  }, [at]);
  const close = () => {
    onClose();
    at.focus({ preventScroll: true });
  };
  return <PickList anchor={{ name: "", rect: at.getBoundingClientRect() }} onClose={close} {...list} />;
}
