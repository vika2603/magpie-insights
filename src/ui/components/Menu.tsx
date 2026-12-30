// A small menu at the button that opens it.
import type React from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { t } from "../../shared/i18n";
import { PickChip } from "./Controls";
import { CheckIcon } from "./Icons";
import { fitPop, keepTabInside, popStyle } from "./pop";

/**
 * A popover menu at `anchor`, drawn over the page so no table box clips it. A press outside, Escape or a resize
 * closes it; Escape goes no further, so it does not also close the details under it. It is as wide as its items, `width`
 * at most. One with something to type in is a `dialog`, `width` wide, which stays when only the height changes, as when a
 * phone's keyboard comes up.
 */
export function MenuPop({
  anchor,
  label,
  role = "menu",
  width = 280,
  onClose,
  children,
}: {
  anchor: HTMLElement;
  label: string;
  role?: "menu" | "dialog";
  width?: number;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const close = (refocus: boolean) => {
      closeRef.current();
      if (refocus) anchor.focus({ preventScroll: true });
    };
    const down = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node) && !anchor.contains(e.target as Node)) close(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopImmediatePropagation();
      close(true);
    };
    const wide = window.innerWidth;
    const resize = () => {
      if (role === "menu" || window.innerWidth !== wide) close(false);
    };
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key, true);
    window.addEventListener("resize", resize);
    ref.current?.querySelector<HTMLElement>("input, button")?.focus({ preventScroll: true });
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key, true);
      window.removeEventListener("resize", resize);
    };
  }, [anchor, role]);
  const fit = role === "menu";
  const rect = anchor.getBoundingClientRect();
  useLayoutEffect(() => {
    if (fit) fitPop(ref.current, anchor.getBoundingClientRect());
  }, [anchor, fit]);
  return createPortal(
    <div
      ref={ref}
      className="pop menu-pop"
      role={role}
      aria-label={label}
      style={popStyle(rect, width, { fit })}
      onKeyDown={(e) => keepTabInside(e.currentTarget, e)}
    >
      <div className="menu-body">{children}</div>
    </div>,
    document.body,
  );
}

/** One that is on or off has `checked`, its tick before its text. */
export function MenuItem({
  onClick,
  title,
  checked,
  disabled,
  children,
}: {
  onClick: () => void;
  title?: string;
  checked?: boolean;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  const ticks = checked !== undefined;
  return (
    <button
      type="button"
      role={ticks ? "menuitemcheckbox" : "menuitem"}
      aria-checked={checked}
      className="menu-item"
      title={title}
      disabled={disabled}
      onClick={onClick}
    >
      {ticks && <span className="menu-tick">{checked && <CheckIcon />}</span>}
      {children}
    </button>
  );
}

/** One of a list, picked in a menu at the button that shows it. */
export function PickOne({
  label,
  items,
  value,
  disabled,
  onPick,
}: {
  label: string;
  items: readonly (readonly [value: string, name: string])[];
  value: string;
  disabled?: boolean;
  onPick: (value: string) => void;
}) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const name = items.find(([x]) => x === value)?.[1] ?? "";
  return (
    <>
      <PickChip
        menu
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={anchor !== null}
        aria-label={t("{dim}: {value}", { dim: label, value: name })}
        onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
      >
        <span>{name}</span>
      </PickChip>
      {anchor && (
        <MenuPop anchor={anchor} label={label} onClose={() => setAnchor(null)}>
          {items.map(([x, text]) => (
            <MenuItem
              key={x}
              checked={x === value}
              onClick={() => {
                setAnchor(null);
                onPick(x);
              }}
            >
              {text}
            </MenuItem>
          ))}
        </MenuPop>
      )}
    </>
  );
}
