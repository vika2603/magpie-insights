// A small menu at the button that opens it.
import type React from "react";
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { CheckIcon } from "./Icons";
import { keepTabInside, popStyle } from "./Popovers";

/**
 * A popover menu at `anchor`, drawn over the page so no table box clips it. A press outside, Escape or a resize
 * closes it; Escape goes no further, so it does not also close the details under it. One with something to type in is a
 * `dialog`, which stays when only the height changes, as when a phone's keyboard comes up.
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
  return createPortal(
    <div
      ref={ref}
      className="pop menu-pop"
      role={role}
      aria-label={label}
      style={popStyle(anchor.getBoundingClientRect(), width)}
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
