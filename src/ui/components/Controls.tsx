// Segmented controls and the view switch, with the sliding thumb magpie's own controls have.
import type React from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { t } from "../../shared/i18n";
import { ChevronIcon } from "./Icons";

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
      const items = box.querySelectorAll<HTMLElement>(":scope > button");
      if (!thumb) return;
      if (instant) thumb.style.transition = "none";
      thumb.style.opacity = on ? "1" : "0";
      if (on) {
        // Items on several rows: the thumb is as tall as its row instead of the box.
        const wrapped = items[items.length - 1].offsetTop > items[0].offsetTop;
        thumb.style.transform = `translate(${on.offsetLeft}px, ${on.offsetTop - items[0].offsetTop}px)`;
        thumb.style.width = `${on.offsetWidth}px`;
        thumb.style.height = wrapped ? `${on.offsetHeight}px` : "";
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
    // An item can change size while its box does not, as in a switch that scrolls when the font changes.
    for (const item of box.querySelectorAll(":scope > button")) ro?.observe(item);
    return () => ro?.disconnect();
  }, [ref, depKey, sizeKey]);
}

/** A pill that is picked or not; one that is a `menu` opens a list instead. */
export function PickChip({
  on = false,
  menu = false,
  className,
  children,
  ...rest
}: Omit<React.ComponentProps<"button">, "type"> & { on?: boolean; menu?: boolean }) {
  return (
    <button
      type="button"
      className={["pick-chip", on && "on", menu && "menu", className].filter(Boolean).join(" ")}
      {...(menu ? {} : { "aria-pressed": on })}
      {...rest}
    >
      {children}
      {menu && <ChevronIcon />}
    </button>
  );
}

/**
 * One of `items`; `children` go after them in the group, such as a button for further choices. An item's third name is
 * a shorter one a narrow phone shows (.opt-short in figures.css), with the full name as its label and title; its
 * fourth, a tooltip in place of that title.
 */
export function SegGroup<T extends string>({
  items,
  current,
  onSelect,
  children,
  className,
  label,
  menu,
}: {
  items: readonly (readonly [T, string, string?, string?])[];
  current: string;
  onSelect: (id: T) => void;
  children?: React.ReactNode;
  className?: string;
  label?: string;
  /** While the item `id` is the current one, a click on it opens a menu of its own. */
  menu?: { id: T; open: (btn: HTMLElement) => void };
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const dep = `${current}|${items.map((x) => x[1]).join(",")}`;
  useThumbPosition(ref, dep);

  // A group wider than its row (a phone) scrolls sideways to show its chosen option. Only the group scrolls:
  // scrollIntoView would also scroll the page to the group, away from a scroll position just restored.
  useEffect(() => {
    const box = ref.current;
    const on = box?.querySelector<HTMLButtonElement>("button.on");
    if (!box || !on || box.scrollWidth <= box.clientWidth) return;
    const right = on.offsetLeft + on.offsetWidth;
    if (on.offsetLeft < box.scrollLeft) box.scrollLeft = on.offsetLeft;
    else if (right > box.scrollLeft + box.clientWidth) box.scrollLeft = right - box.clientWidth;
  }, [current]);

  return (
    <div className={className ? `segs ${className}` : "segs"} role="group" aria-label={label} ref={ref}>
      <i className="thumb" />
      {items.map(([id, name, short, tip]) => (
        <button
          key={id}
          type="button"
          className={`opt${id === current ? " on" : ""}`}
          aria-pressed={id === current}
          aria-label={short ? name : undefined}
          title={tip || (short ? name : undefined)}
          aria-haspopup={menu?.id === id ? "menu" : undefined}
          onClick={(e) => (menu?.id === id ? menu.open(e.currentTarget) : onSelect(id))}
        >
          {short ? (
            <>
              <span className="opt-long">{name}</span>
              <span className="opt-short">{short}</span>
            </>
          ) : (
            <span className="opt-name">{name}</span>
          )}
          {menu?.id === id && <ChevronIcon />}
        </button>
      ))}
      {children}
    </div>
  );
}

/* Navigation glyphs drawn as magpie's sidebar icons: a 20-unit box at 16px, 1.6 stroke, round caps. The analysis,
   accounts and assistant glyphs are magpie's own Usage (bar chart), Providers (key) and Sessions (speech bubble)
   icons; Usage's is a line rising over a baseline, apart from Analysis' bars. */
const TAB_GLYPHS: Record<string, React.ReactNode> = {
  overview: (
    <>
      <rect x="3.5" y="3.5" width="5" height="5" rx="1.2" />
      <rect x="11.5" y="3.5" width="5" height="5" rx="1.2" />
      <rect x="3.5" y="11.5" width="5" height="5" rx="1.2" />
      <rect x="11.5" y="11.5" width="5" height="5" rx="1.2" />
    </>
  ),
  usage: <path d="M3.5 16.5h13M4.5 13l3.5-4 3 2.5 4.5-6" />,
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
  checks: (
    <path d="M5 8.2a5.2 5.2 0 0 1 10 0v2.3M5 11.5v2M7.6 15.5V9a2.4 2.4 0 0 1 4.8 0v3.5M10 9.2v7M12.4 15.2v.8M15 13.3v.9" />
  ),
  ai: <path d="M4 4.5h12v8H9l-4 3v-3H4z" />,
};

/** A view's tab glyph, as its tab shows it. */
export function TabIcon({ id }: { id: string }) {
  return (
    <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
      <g fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
        {TAB_GLYPHS[id] || TAB_GLYPHS.ai}
      </g>
    </svg>
  );
}

/** The classes that tighten the view switch, one step at a time, as magpie's header does to its .seg; the last three
 * write the short names, the last without icons, which keeps every tab on a narrow desktop header. */
const TAB_STEPS = ["", "cramped", "crowded", "packed", "cramped short", "packed short", "packed short plain"];
/** On a phone every tab keeps its text, at a size for a finger: full names with icons, full names alone, short
 * names with icons, then short names alone. */
const PHONE_TAB_STEPS = ["", "plain", "short", "short plain"];
/** The widths that take the header's phone layout in header.css. */
const PHONE_WIDTHS = "(max-width: 720px)";

const showsShortNames = (step: string) => step.split(" ").includes("short");

/** The first of `steps` at which the switch fits the room its row leaves it: the row's width less its other items,
 * except those that only take up what is left. The last step when none does, and the switch then scrolls. `names`
 * holds each tab's name and short name. */
function tabsFit(
  nav: HTMLElement,
  box: HTMLElement,
  head: HTMLElement,
  steps: readonly string[],
  names: readonly (readonly [string, string])[],
): string {
  const tabs = [...nav.querySelectorAll<HTMLElement>(":scope > button")];
  // Each tab's label text, written as each step would write it while it is measured, and then put back.
  const labels = tabs.map((b) => b.querySelector(":scope > span")?.firstChild);
  const navWas = nav.className;
  const labelsWere = labels.map((x) => x?.nodeValue ?? null);
  const widths = steps.map((step) => {
    nav.className = step ? `ptabs ${step}` : "ptabs";
    labels.forEach((x, i) => {
      if (x && names[i]) x.nodeValue = names[i][showsShortNames(step) ? 1 : 0];
    });
    return tabs.reduce((sum, b) => sum + b.getBoundingClientRect().width, 0);
  });
  nav.className = navWas;
  labels.forEach((x, i) => {
    if (x) x.nodeValue = labelsWere[i];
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
    if (el === box || es.flexGrow !== "0") continue;
    room -= el.getBoundingClientRect().width + Number.parseFloat(es.marginLeft) + Number.parseFloat(es.marginRight);
  }
  const ns = getComputedStyle(nav);
  const frame =
    Number.parseFloat(ns.paddingLeft) +
    Number.parseFloat(ns.paddingRight) +
    (Number.parseFloat(ns.columnGap) || 0) * (tabs.length - 1);
  // Half a pixel of slack for widths the layout rounds
  const fit = widths.findIndex((w) => frame + w <= room + 0.5);
  return steps[fit < 0 ? steps.length - 1 : fit];
}

/** Scrolls the switch to bring its open tab near its middle. */
function centreOpenTab(nav: HTMLElement) {
  const on = nav.querySelector<HTMLElement>(":scope > button.on");
  if (on) nav.scrollLeft = on.offsetLeft + on.offsetWidth / 2 - nav.clientWidth / 2;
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
  /** Each view's id, name and the shorter name a phone may show. */
  items: readonly (readonly [string, string, string])[];
  current: string;
  /** The one panel every tab shows its view in. */
  panelId: string;
  onSelect: (id: string) => void;
  onPrefetch?: (id: string) => void;
}) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const navRef = useRef<HTMLElement | null>(null);
  const itemsKey = items.map((x) => `${x[1]}/${x[2]}`).join(",");
  const [step, setStep] = useState("");
  const shortNames = showsShortNames(step);
  // " more-left" and " more-right" while tabs lie out of view on that side
  const [edges, setEdges] = useState("");
  useThumbPosition(navRef, `${current}|${itemsKey}`, step);

  const markEdges = () => {
    const nav = navRef.current;
    if (!nav) return;
    const left = nav.scrollLeft > 1;
    const right = nav.scrollLeft + nav.clientWidth < nav.scrollWidth - 1;
    setEdges(`${left ? " more-left" : ""}${right ? " more-right" : ""}`);
  };
  useLayoutEffect(markEdges);

  useLayoutEffect(() => {
    const nav = navRef.current;
    const box = boxRef.current;
    const head = box?.parentElement;
    if (!nav || !box || !head) return;
    const names = items.map(([, name, short]) => [name, short] as const);
    const fit = () => {
      const steps = window.matchMedia?.(PHONE_WIDTHS).matches ? PHONE_TAB_STEPS : TAB_STEPS;
      // A button's name beside its icon gives way before any tab tightens.
      head.classList.remove("snug");
      let next = tabsFit(nav, box, head, steps, names);
      if (next) {
        head.classList.add("snug");
        next = tabsFit(nav, box, head, steps, names);
      }
      setStep(next);
      // At the same step the effect below does not run, though the tabs may have moved.
      centreOpenTab(nav);
      markEdges();
    };
    fit();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(fit) : null;
    ro?.observe(head);
    for (const el of head.children) if (el !== box && getComputedStyle(el).flexGrow === "0") ro?.observe(el);
    // The tabs themselves, whose sizes change with the font while the header's may not
    for (const tab of nav.querySelectorAll(":scope > button")) ro?.observe(tab);
    void document.fonts?.ready.then(fit);
    return () => ro?.disconnect();
  }, [current, itemsKey]);

  // The open tab comes to the middle of a switch that scrolls, on load, when another view opens and when the tabs'
  // sizes change. It moves there at once: the AI view lays the page out anew as it opens and closes, which stops a
  // smooth scroll part way.
  useLayoutEffect(() => {
    if (navRef.current) centreOpenTab(navRef.current);
  }, [current, step]);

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

  return (
    <div ref={boxRef} className={`ptabs-box${edges}`}>
      <nav
        ref={navRef}
        className={step ? `ptabs ${step}` : "ptabs"}
        role="tablist"
        aria-label={t("Views")}
        onKeyDown={onKeyDown}
        onScroll={markEdges}
      >
        <i className="thumb" />
        {items.map(([id, name, short]) => (
          <button
            key={id}
            id={tabIdOf(id)}
            type="button"
            role="tab"
            aria-controls={panelId}
            className={id === current ? "on" : ""}
            aria-selected={id === current}
            tabIndex={id === current ? 0 : -1}
            aria-label={name}
            title={name}
            onMouseEnter={id !== current && onPrefetch ? () => onPrefetch(id) : undefined}
            onFocus={id !== current && onPrefetch ? () => onPrefetch(id) : undefined}
            onClick={() => onSelect(id)}
          >
            <TabIcon id={id} />
            <span>{shortNames ? short : name}</span>
          </button>
        ))}
      </nav>
    </div>
  );
}
