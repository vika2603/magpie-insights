import type React from "react";
import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { t } from "../../shared/i18n";
import { ChevronIcon } from "./Icons";
import { keepTabInside, popStyle } from "./Popovers";
import { Card, imeKey } from "./Primitives";

/**
 * A Usage tile: its figure, then `children` (label, one sub-line and the comparison's foot), and a chevron button that
 * opens every figure of the tile in a popover. Escape, a click beside it or a scroll closes the popover. It is put on
 * the body: the tile's size containment would make a fixed box inside it a part of the tiles' row, which clips it.
 */
export function KpiTile({
  name,
  value,
  detail,
  children,
}: {
  name: string;
  value: React.ReactNode;
  /** The popover's lines, each an `<li>`. */
  detail: React.ReactNode;
  children: React.ReactNode;
}) {
  const [rect, setRect] = useState<DOMRect | null>(null);
  const openerRef = useRef<HTMLButtonElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  const id = useId();
  const open = rect !== null;

  useEffect(() => {
    if (!open) return;
    popRef.current?.focus({ preventScroll: true });
    const shut = () => setRect(null);
    const onDown = (e: PointerEvent) => {
      const at = e.target as Node;
      if (!popRef.current?.contains(at) && !openerRef.current?.contains(at)) shut();
    };
    // Ahead of the page's shortcuts (useShortcuts), which would close the AI dock on Escape.
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !imeKey(e)) {
        e.preventDefault();
        e.stopPropagation();
        shut();
        openerRef.current?.focus({ preventScroll: true });
      } else if (e.key === "Tab" && popRef.current?.contains(document.activeElement)) {
        if (popRef.current.querySelector("button, a[href]")) {
          keepTabInside(popRef.current, e);
        } else {
          // Nothing to stop at inside: Tab goes on from the opener, as if the popover were not there.
          shut();
          openerRef.current?.focus({ preventScroll: true });
        }
      }
    };
    document.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", shut, { passive: true });
    window.addEventListener("resize", shut);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("scroll", shut);
      window.removeEventListener("resize", shut);
    };
  }, [open]);

  return (
    <Card className="kpi-card">
      <div className="kpi-value">{value}</div>
      <button
        ref={openerRef}
        type="button"
        className="text icon-btn kpi-open"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-label={t("All figures of {name}", { name })}
        title={t("All figures of {name}", { name })}
        onClick={(e) => {
          const tile = e.currentTarget.parentElement;
          setRect(open || !tile ? null : tile.getBoundingClientRect());
        }}
      >
        <ChevronIcon />
      </button>
      {children}
      {rect &&
        createPortal(
          <div
            ref={popRef}
            id={id}
            className="pop kpi-pop"
            role="dialog"
            aria-label={name}
            tabIndex={-1}
            style={popStyle(rect, 300)}
          >
            <div className="kpi-pop-name">{name}</div>
            <ul className="kpi-pop-lines">{detail}</ul>
          </div>,
          document.body,
        )}
    </Card>
  );
}
