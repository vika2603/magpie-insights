// Segmented controls and the view switch, with the sliding thumb magpie's own controls have.
import type React from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { t } from "../../shared/i18n";

/** Places the thumb on the chosen item: it slides when `depKey` changes, and moves at once the first time and when
 * only `sizeKey` (what the items look like) changes. */
function useThumbPosition(ref: React.RefObject<HTMLElement | null>, depKey: string, sizeKey = "") {
  const placedRef = useRef<string | null>(null);

  useLayoutEffect(() => {
    const box = ref.current;
    if (!box) return;
    const place = (instant: boolean) => {
      const thumb = box.querySelector<HTMLElement>(":scope > .thumb");
      const on = box.querySelector<HTMLElement>(":scope > .on");
      if (!thumb) return;
      if (instant) thumb.style.transition = "none";
      thumb.style.opacity = on ? "1" : "0";
      if (on) {
        thumb.style.transform = `translateX(${on.offsetLeft}px)`;
        thumb.style.width = `${on.offsetWidth}px`;
      }
      if (instant) {
        void thumb.offsetWidth;
        thumb.style.transition = "";
      }
    };
    place(placedRef.current === null || placedRef.current === depKey);
    placedRef.current = depKey;
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => place(true)) : null;
    ro?.observe(box);
    return () => ro?.disconnect();
  }, [ref, depKey, sizeKey]);
}

/** One of `items`; `children` go after them in the group, such as a button for further choices. */
export function SegGroup<T extends string>({
  items,
  current,
  onSelect,
  children,
  className,
  label,
}: {
  items: readonly (readonly [T, string])[];
  current: string;
  onSelect: (id: T) => void;
  children?: React.ReactNode;
  className?: string;
  label?: string;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const dep = `${current}|${items.map((x) => x[1]).join(",")}`;
  useThumbPosition(ref, dep);

  useEffect(() => {
    const on = ref.current?.querySelector<HTMLButtonElement>("button.on");
    if (!on) return;
    try {
      on.scrollIntoView({ block: "nearest", inline: "nearest" });
    } catch {
      /* ignore */
    }
  }, [current]);

  return (
    <div className={className ? `segs ${className}` : "segs"} role="group" aria-label={label} ref={ref}>
      <i className="thumb" />
      {items.map(([id, name]) => (
        <button
          key={id}
          type="button"
          className={`opt${id === current ? " on" : ""}`}
          aria-pressed={id === current}
          onClick={() => onSelect(id)}
        >
          {name}
        </button>
      ))}
      {children}
    </div>
  );
}

/* Navigation glyphs drawn as magpie's sidebar icons: a 20-unit box at 16px, 1.6 stroke, round caps. The analysis,
   accounts and assistant glyphs are magpie's own Usage (bar chart), Providers (key) and Sessions (speech bubble)
   icons. */
const TAB_GLYPHS: Record<string, React.ReactNode> = {
  overview: (
    <>
      <rect x="3.5" y="3.5" width="5" height="5" rx="1.2" />
      <rect x="11.5" y="3.5" width="5" height="5" rx="1.2" />
      <rect x="3.5" y="11.5" width="5" height="5" rx="1.2" />
      <rect x="11.5" y="11.5" width="5" height="5" rx="1.2" />
    </>
  ),
  analysis: <path d="M4 15.5v-7M8 15.5v-11M12 15.5v-5M16 15.5V6.5" />,
  requests: <path d="M8 5.5h8M8 10h8M8 14.5h8M4 5.5h.01M4 10h.01M4 14.5h.01" />,
  accounts: (
    <>
      <circle cx="7" cy="10" r="3" />
      <path d="M10 10h7M14 10v3M16.5 10v2" />
    </>
  ),
  anomalies: (
    <path d="M8.7 3.8a1.5 1.5 0 0 1 2.6 0l5.8 10.1a1.5 1.5 0 0 1-1.3 2.3H4.2a1.5 1.5 0 0 1-1.3-2.3zM10 8v3.2M10 13.6h.01" />
  ),
  ai: <path d="M4 4.5h12v8H9l-4 3v-3H4z" />,
};

function TabIcon({ id }: { id: string }) {
  return (
    <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
      <g fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
        {TAB_GLYPHS[id] || TAB_GLYPHS.ai}
      </g>
    </svg>
  );
}

/** The classes that tighten the view switch, one step at a time, as magpie's header does to its .seg. */
const TAB_STEPS = ["", "cramped", "crowded", "packed"];

/** How tight the switch must be drawn (an index in TAB_STEPS), and then how many of the tabs not open, counted from
 * the last, must show only their icon for it to fit the room its row leaves it: the row's width less its other items,
 * except those that only take up what is left. Labels go only once the tightest step is not enough. */
function tabsFit(nav: HTMLElement, head: HTMLElement): { step: number; drop: number } {
  const tabs = [...nav.querySelectorAll<HTMLElement>(":scope > button")];
  const was = tabs.map((b) => b.className);
  const navWas = nav.className;
  const widthsAs = (step: number, cls: (b: HTMLElement) => string) => {
    nav.className = TAB_STEPS[step] ? `ptabs ${TAB_STEPS[step]}` : "ptabs";
    for (const b of tabs) b.className = cls(b);
    return tabs.map((b) => b.getBoundingClientRect().width);
  };
  const isOn = (b: HTMLElement) => b.getAttribute("aria-selected") === "true";
  const full = TAB_STEPS.map((_, step) => widthsAs(step, (b) => (isOn(b) ? "on" : "")));
  const last = TAB_STEPS.length - 1;
  const icon = widthsAs(last, (b) => (isOn(b) ? "on" : "bare"));
  nav.className = navWas;
  tabs.forEach((b, i) => {
    b.className = was[i];
  });

  const hs = getComputedStyle(head);
  const shown = [...head.children].filter((el) => el.getClientRects().length > 0);
  let room =
    head.clientWidth -
    Number.parseFloat(hs.paddingLeft) -
    Number.parseFloat(hs.paddingRight) -
    (Number.parseFloat(hs.columnGap) || 0) * (shown.length - 1);
  // Each item takes its margin box: a negative margin gives room back.
  for (const el of shown) {
    const es = getComputedStyle(el);
    if (el === nav || es.flexGrow !== "0") continue;
    room -= el.getBoundingClientRect().width + Number.parseFloat(es.marginLeft) + Number.parseFloat(es.marginRight);
  }
  const ns = getComputedStyle(nav);
  const frame =
    Number.parseFloat(ns.paddingLeft) +
    Number.parseFloat(ns.paddingRight) +
    (Number.parseFloat(ns.columnGap) || 0) * (tabs.length - 1);
  // Half a pixel of slack for widths the layout rounds
  const step = full.findIndex((w) => frame + w.reduce((a, b) => a + b, 0) <= room + 0.5);
  if (step >= 0) return { step, drop: 0 };
  let need = frame + full[last].reduce((a, b) => a + b, 0);
  const order = tabs.map((_, i) => i).filter((i) => !isOn(tabs[i]));
  let drop = 0;
  while (need > room + 0.5 && drop < order.length) {
    const i = order[order.length - 1 - drop];
    need -= full[last][i] - icon[i];
    drop++;
  }
  return { step: last, drop };
}

/** The id of a NavTabs tab, which names the panel it controls. */
export const tabIdOf = (id: string) => `tab-${id}`;

export function NavTabs({
  items,
  current,
  panelId,
  onSelect,
  onPrefetch,
}: {
  items: readonly [string, string][];
  current: string;
  /** The one panel every tab shows its view in. */
  panelId: string;
  onSelect: (id: string) => void;
  onPrefetch?: (id: string) => void;
}) {
  const navRef = useRef<HTMLElement | null>(null);
  const itemsKey = items.map((x) => x[1]).join(",");
  const [{ step, drop: bare }, setFit] = useState({ step: 0, drop: 0 });
  useThumbPosition(navRef, `${current}|${itemsKey}`, `${step}|${bare}`);
  useLayoutEffect(() => {
    const nav = navRef.current;
    const head = nav?.parentElement;
    if (!nav || !head) return;
    const fit = () =>
      setFit((was) => {
        const now = tabsFit(nav, head);
        return now.step === was.step && now.drop === was.drop ? was : now;
      });
    fit();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(fit) : null;
    ro?.observe(head);
    for (const el of head.children) if (el !== nav && getComputedStyle(el).flexGrow === "0") ro?.observe(el);
    void document.fonts?.ready.then(fit);
    return () => ro?.disconnect();
  }, [current, itemsKey]);
  const closed = items.map(([id]) => id).filter((id) => id !== current);
  // The tabs that show only their icon: the last `bare` of those not open, as later views are the less used ones.
  const bareIds = new Set(closed.slice(Math.max(0, closed.length - bare)));

  // A tab list is one Tab stop: the arrow keys, Home and End move between its tabs, Enter or Space opens one.
  const onKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    const tabs = [...(navRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]') || [])];
    const at = tabs.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0) return;
    let next = -1;
    if (e.key === "ArrowRight") next = (at + 1) % tabs.length;
    else if (e.key === "ArrowLeft") next = (at - 1 + tabs.length) % tabs.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = tabs.length - 1;
    if (next < 0) return;
    e.preventDefault();
    tabs[next].focus();
  };

  useEffect(() => {
    const active = navRef.current?.querySelector<HTMLButtonElement>("button.on");
    if (!active) return;
    try {
      active.scrollIntoView({ block: "nearest", inline: "nearest" });
    } catch {
      /* ignore */
    }
  }, [current]);

  return (
    <nav
      ref={navRef}
      className={TAB_STEPS[step] ? `ptabs ${TAB_STEPS[step]}` : "ptabs"}
      role="tablist"
      aria-label={t("Views")}
      onKeyDown={onKeyDown}
    >
      <i className="thumb" />
      {items.map(([id, name]) => (
        <button
          key={id}
          id={tabIdOf(id)}
          type="button"
          role="tab"
          aria-controls={panelId}
          className={`${id === current ? "on" : ""}${bareIds.has(id) ? "bare" : ""}`}
          aria-selected={id === current}
          tabIndex={id === current ? 0 : -1}
          aria-label={name}
          title={name}
          onMouseEnter={id !== current && onPrefetch ? () => onPrefetch(id) : undefined}
          onFocus={id !== current && onPrefetch ? () => onPrefetch(id) : undefined}
          onClick={() => onSelect(id)}
        >
          <TabIcon id={id} />
          <span>{name}</span>
        </button>
      ))}
    </nav>
  );
}
