import type { CSSProperties, ReactNode } from "react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { FilterKey } from "../../shared/constants";
import { DIM_NAMES, PERIOD_NAMES, VISUAL_KINDS } from "../../shared/constants";
import type { LayoutMode } from "../../shared/dashLayout";
import { bySpans, dashLayout, layoutOf, modeOf, placePanels, spanLayout, unitRows } from "../../shared/dashLayout";
import { filterText } from "../../shared/filters";
import { t } from "../../shared/i18n";
import type {
  AiDashboardItem,
  DashboardPanel,
  DashboardQueryResponse,
  PanelFigures,
  PanelQuery,
  ViewLink,
} from "../../shared/types";
import { accountLabel, accountTip } from "../accountNames";
import { call, failureMessage, knownMode, mode } from "../transport";
import { useSize } from "../useSize";
import { openText } from "../viewName";
import { ChartBody, useChartHover } from "./ChartView";
import { SegGroup } from "./Controls";
import { ExpandIcon, OpenIcon } from "./Icons";
import { PanelError } from "./PanelBodies";
import { keepTabInside } from "./Popovers";
import { Card, CardNote, imeKey } from "./Primitives";

/** A row unit of a panel's height, which fits a panel of key figures, in px. */
export const ROW_UNIT = 104;

/**
 * The columns each panel takes on a grid of `cols`, in order: its span, at most `cols`, and the last panel of a row
 * widened to the row's end when the next panel does not fit in what is left, or when no panel follows. It is the
 * layout of panels one row unit high (shared/dashLayout.ts placePanels), which a dashboard's panels are laid out by.
 */
export function rowSpans(spans: number[], cols: number): number[] {
  return placePanels(
    spans.map((w) => ({ w, h: 1 })),
    cols,
  ).map((p) => p.w);
}

/** Ranges the reader can read a dashboard's queries over instead of the ones it was drawn with. */
const RANGES = ["today", "yesterday", "24h", "7d", "30d"] as const;

/** What the reader changed: the range of every query ("" keeps each one's own), and filters taken out of all. */
interface Overrides {
  period: string;
  drop: string[];
}

const filterId = (key: string, value: string): string => `${key}=${value}`;

/** The query with the reader's range, and without the filters they took out. */
function applied(q: PanelQuery, ov: Overrides): PanelQuery {
  const filters = Object.fromEntries(
    Object.entries(q.filters).filter(([k, v]) => v !== undefined && !ov.drop.includes(filterId(k, v))),
  );
  return { ...q, period: ov.period || q.period, filters };
}

/**
 * A query-bound panel's rows named as the page names them: an account by its alias, with its own name in the
 * tooltip.
 */
function named(p: DashboardPanel): DashboardPanel {
  const q = p.query;
  if (!q || (q.row !== "account" && q.col !== "account")) return p;
  const byRow = q.row === "account";
  const name = <T extends { id?: string; label: string }>(x: T, beside: boolean): T =>
    x.id ? { ...x, label: accountLabel(x.id, x.label, beside), tip: accountTip(x.id, x.label, beside) } : x;
  return {
    ...p,
    items: byRow ? p.items.map((x) => name(x, true)) : p.items,
    ...(p.rows && byRow ? { rows: p.rows.map((r) => name(r, true)) } : {}),
    ...(p.stack && q.col === "account"
      ? { stack: { ...p.stack, series: p.stack.series.map((s) => name(s, false)) } }
      : {}),
    ...(p.heat
      ? {
          heat: {
            ...p.heat,
            rows: byRow ? p.heat.rows.map((r) => name(r, false)) : p.heat.rows,
            cols: q.col === "account" ? p.heat.cols.map((c) => name(c, false)) : p.heat.cols,
          },
        }
      : {}),
  };
}

interface Chip {
  id: string;
  text: string;
}

/**
 * The filters of the dashboard's queries, each once, named as the page names their values: a gateway key by the key
 * list's name for it (`keyNames`), never by its id.
 */
function chipsOf(panels: readonly DashboardPanel[], keyNames: Readonly<Record<string, string>> = {}): Chip[] {
  const out = new Map<string, Chip>();
  const valueName = (k: string) => (v: string) => {
    if (k === "account") return accountLabel(v, v);
    if (k === "callerKey") return keyNames[v] || t("Unknown key");
    return v;
  };
  for (const p of panels) {
    const q = p.query;
    if (!q) continue;
    for (const [k, raw] of Object.entries(q.filters)) {
      if (!raw) continue;
      const id = filterId(k, raw);
      if (out.has(id)) continue;
      const value = filterText(raw, valueName(k));
      out.set(id, { id, text: t("{dim}: {value}", { dim: t(DIM_NAMES[k as FilterKey]), value }) });
    }
  }
  return [...out.values()];
}

/** Whether this page reaches the service by fetch, which reading a dashboard again needs; false until known. */
function useFetchMode(): boolean {
  const [known, setKnown] = useState(knownMode);
  useEffect(() => {
    if (!known) void mode().then(setKnown);
  }, [known]);
  return known === "fetch";
}

const isChartKind = (kind: string): boolean => (VISUAL_KINDS as readonly string[]).includes(kind);

/** Kinds whose chart grows to the height of a tall panel or a dialog. */
const FILL_KINDS: ReadonlySet<string> = new Set(["trend", "stack"]);

type Hover = ReturnType<typeof useChartHover>;

/** The note of a panel's head: once the reader picks another range, a query-bound panel names the range it covers. */
const headNote = (panel: DashboardPanel, hover: Hover, ranged: boolean): string =>
  ranged && panel.query && hover.hoverIdx === null ? panel.range || hover.note : hover.note;

/** A panel's figure: why it has none, that its range has none, or its chart, as tall as its box with `fill`. */
function PanelContent({ panel, hover, fill }: { panel: DashboardPanel; hover: Hover; fill: boolean }) {
  if (panel.error) return <PanelError text={panel.error} />;
  if (panel.query && isChartKind(panel.kind) && !panel.items.length)
    return <div className="empty-state ai-dash-empty">{t("No requests in this time range")}</div>;
  const chart = <ChartBody chart={panel} hoverIdx={hover.hoverIdx} onHover={hover.setHoverIdx} fill={fill} />;
  return fill ? <div className={`ai-dash-fill ${panel.kind}`}>{chart}</div> : chart;
}

/**
 * A panel over the page as wide as the window allows, its chart taller. Escape, Close or a click beside it shuts it,
 * and the focus goes back to what opened it.
 */
function PanelDialog({ panel, ranged, onClose }: { panel: DashboardPanel; ranged: boolean; onClose: () => void }) {
  const hover = useChartHover(panel);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const titleId = useId();
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeRef.current?.focus({ preventScroll: true });
    // Ahead of the page's shortcuts (useShortcuts), which would close the dock on Escape or switch views on a digit.
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !imeKey(e)) {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      } else if (e.key === "Tab") {
        if (boxRef.current) keepTabInside(boxRef.current, e);
      } else e.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, [onClose]);
  const note = headNote(panel, hover, ranged);
  return createPortal(
    <div
      className="ai-dash-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={boxRef}
        className="subscription-card ai-dash-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <div className="subscription-head">
          <b id={titleId}>{panel.title}</b>
          {note && <CardNote text={note} />}
          <button
            ref={closeRef}
            type="button"
            className="ai-dash-dialog-close"
            aria-label={t("Close")}
            title={t("Close")}
            onClick={onClose}
          >
            ×
          </button>
        </div>
        <PanelContent panel={panel} hover={hover} fill={FILL_KINDS.has(panel.kind)} />
      </div>
    </div>,
    document.body,
  );
}

/** A panel as a card on its grid, with a button that shows it full width; a tall trend fills its height. */
function Panel({
  panel,
  style,
  ranged,
  tall,
  onOpen,
}: {
  panel: DashboardPanel;
  style: CSSProperties;
  ranged: boolean;
  tall: boolean;
  onOpen: (link: ViewLink) => void;
}) {
  const hover = useChartHover(panel);
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  if (panel.kind === "note") {
    return (
      <Card
        className={`ai-dash-panel ai-dash-note ${panel.noteTone || "info"}`}
        style={style}
        head={panel.title ? <b title={panel.title}>{panel.title}</b> : undefined}
      >
        <ChartBody chart={panel} hoverIdx={hover.hoverIdx} onHover={hover.setHoverIdx} />
      </Card>
    );
  }
  const fill = tall && FILL_KINDS.has(panel.kind);
  const note = headNote(panel, hover, ranged);
  const expand = t("Show {title} full width", { title: panel.title });
  const { view } = panel;
  return (
    <Card
      className={`ai-dash-panel${fill ? " fills" : ""}`}
      style={style}
      head={
        <>
          <b title={panel.title}>{panel.title}</b>
          {note && <CardNote text={note} />}
          {view && !panel.error && (
            <button
              type="button"
              className="ai-dash-open"
              aria-label={`${openText(view)}: ${panel.title}`}
              title={openText(view)}
              onClick={() => onOpen(view)}
            >
              <OpenIcon />
            </button>
          )}
          <button
            type="button"
            className="ai-dash-expand"
            aria-label={expand}
            title={expand}
            onClick={() => setOpen(true)}
          >
            <ExpandIcon />
          </button>
        </>
      }
    >
      <PanelContent panel={panel} hover={hover} fill={fill} />
      {open && <PanelDialog panel={panel} ranged={ranged} onClose={close} />}
    </Card>
  );
}

/**
 * One grid of panels, laid out for `mode`: heights in row units on a wide or medium dashboard, the content's on a
 * narrow one and on a reply drawn before panels had widths.
 */
function PanelGrid({
  panels,
  mode: layout,
  ranged,
  busy,
  onOpen,
}: {
  panels: DashboardPanel[];
  mode: LayoutMode;
  ranged: boolean;
  busy: boolean;
  onOpen: (link: ViewLink) => void;
}) {
  const legacy = bySpans(panels);
  const { cols, places } = legacy
    ? spanLayout(
        panels.map((p) => p.span),
        layout,
      )
    : dashLayout(panels.map(layoutOf), layout);
  const narrow = layout === "narrow";
  const auto = narrow || legacy;
  const unit = `minmax(${ROW_UNIT}px, auto)`;
  const rows = auto
    ? []
    : unitRows(
        panels.map((p) => p.kind),
        places,
      );
  return (
    <div
      className={`ai-dash-grid${busy ? " busy" : ""}`}
      data-cols={narrow ? 1 : cols}
      style={{
        gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`,
        gridTemplateRows: rows.length ? rows.map((u) => (u ? unit : "auto")).join(" ") : undefined,
        gridAutoRows: auto ? "auto" : unit,
      }}
    >
      {panels.map((panel, i) => {
        const at = places[i];
        return (
          <Panel
            key={i}
            panel={panel}
            ranged={ranged}
            tall={!auto && at.h > 1}
            onOpen={onOpen}
            style={{ gridColumn: `${at.col} / span ${at.w}`, gridRow: `${at.row} / span ${at.h}` }}
          />
        );
      })}
    </div>
  );
}

/** The dashboard's sections with the panels each holds, from `start`; one untitled group without sections. */
function groupsOf(d: AiDashboardItem): { title: string; note: string; start: number; count: number }[] {
  if (!d.sections?.length) return [{ title: "", note: "", start: 0, count: d.panels.length }];
  let start = 0;
  const groups = d.sections.map((s) => {
    const count = Math.max(0, Math.min(s.count, d.panels.length - start));
    const g = { title: s.title, note: s.note, start, count };
    start += count;
    return g;
  });
  if (start < d.panels.length) groups.push({ title: "", note: "", start, count: d.panels.length - start });
  return groups.filter((g) => g.count > 0);
}

/**
 * Related panels as cards on a grid, or on a grid under each section's heading. The model lays them out for a wide
 * dashboard; the dashboard fits that layout to its own width (shared/dashLayout.ts), so the same reply fits the AI
 * page, the dock and a phone. Panels bound to a ledger query come with their figures read when the reply was sent; the
 * range control and the chips of their filters read them again, all in one request, and the figures read stay with
 * the page only.
 */
export function DashboardView({
  dashboard,
  onOpen,
}: {
  dashboard: AiDashboardItem;
  /** Opens the view that shows a panel's figures. */
  onOpen: (link: ViewLink) => void;
}) {
  const canAsk = useFetchMode();
  const [root, setRoot] = useState<HTMLElement | null>(null);
  const layout = modeOf(useSize(root, false).w);
  // The range and filters of the figures shown; the controls show the ones being read until they come, and these
  // again when reading fails.
  const [ov, setOv] = useState<Overrides>({ period: "", drop: [] });
  const [figures, setFigures] = useState<PanelFigures[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState("");
  const asked = useRef(0);
  const wanted = useRef<Overrides | null>(null);

  const queried = dashboard.panels.filter((p) => p.query);
  const periods = [...new Set(queried.map((p) => p.query?.period ?? ""))];
  const drawnPeriod = periods.length === 1 ? periods[0] : "";
  const changed = Boolean(ov.period || ov.drop.length);

  const read = async (next: Overrides) => {
    const id = ++asked.current;
    if (!next.period && !next.drop.length) {
      wanted.current = null;
      setOv(next);
      setFigures(null);
      setFailed("");
      setBusy(false);
      return;
    }
    wanted.current = next;
    setBusy(true);
    try {
      const panels = queried.map((p) => ({ kind: p.kind, query: p.query && applied(p.query, next) }));
      const res = await call<DashboardQueryResponse>("ai-dashboard", { panels: JSON.stringify(panels) });
      if (id !== asked.current) return;
      setOv(next);
      setFigures(res.panels);
      setFailed("");
    } catch (e) {
      if (id !== asked.current) return;
      setFailed(failureMessage(e) || t("Could not read the dashboard again"));
    } finally {
      if (id === asked.current) {
        wanted.current = null;
        setBusy(false);
      }
    }
  };
  /** The range and filters the controls show, and a change builds on. */
  const asking = (busy && wanted.current) || ov;

  let qi = 0;
  const panels = dashboard.panels.map((p) => {
    if (!p.query) return p;
    const f = changed ? figures?.[qi] : undefined;
    qi++;
    return named(f ? { ...p, error: undefined, ...f } : p);
  });
  const firstQuery = panels.find((p) => p.query);
  const chips = chipsOf(queried, dashboard.keyNames);

  const rangeItems: [string, string][] = RANGES.map((r) => [r, t(PERIOD_NAMES[r])]);
  if (!drawnPeriod) rangeItems.unshift(["", t("As drawn")]);
  else if (!(RANGES as readonly string[]).includes(drawnPeriod))
    rangeItems.unshift([drawnPeriod, dashboard.panels.find((p) => p.query)?.range || drawnPeriod]);
  const current = asking.period || drawnPeriod;
  const subtitle = ov.period ? firstQuery?.range || "" : dashboard.subtitle;

  return (
    <section ref={setRoot} className="ai-dash" aria-label={dashboard.title} aria-busy={busy || undefined}>
      <div className="ai-dash-head">
        <b>{dashboard.title}</b>
        {subtitle && <span>{subtitle}</span>}
      </div>
      {queried.length > 0 && (
        <div className="ai-dash-bar">
          {canAsk ? (
            <SegGroup
              className="ai-dash-range"
              label={t("Range of the dashboard's figures")}
              items={rangeItems}
              current={current}
              onSelect={(id) => void read({ ...asking, period: id === drawnPeriod ? "" : id })}
            />
          ) : (
            firstQuery?.range && <span className="chip ai-dash-range-text">{firstQuery.range}</span>
          )}
          {chips.map((c) => {
            const off = asking.drop.includes(c.id);
            if (off)
              return (
                <button
                  key={c.id}
                  type="button"
                  className="chip off"
                  title={t("Put this filter back")}
                  onClick={() => void read({ ...asking, drop: asking.drop.filter((x) => x !== c.id) })}
                >
                  {c.text}
                </button>
              );
            return (
              <span key={c.id} className="chip">
                {c.text}
                {canAsk && (
                  <button
                    type="button"
                    className="x"
                    title={t("Remove this filter")}
                    aria-label={t("Remove this filter")}
                    onClick={() => void read({ ...asking, drop: [...asking.drop, c.id] })}
                  >
                    ×
                  </button>
                )}
              </span>
            );
          })}
          {failed && (
            <span className="ai-dash-failed" role="status">
              {failed}
            </span>
          )}
        </div>
      )}
      {groupsOf(dashboard).map((g, gi) => {
        const grid: ReactNode = (
          <PanelGrid
            key={gi}
            panels={panels.slice(g.start, g.start + g.count)}
            mode={layout}
            ranged={Boolean(ov.period)}
            busy={busy}
            onOpen={onOpen}
          />
        );
        if (!g.title) return grid;
        return (
          <section key={gi} className="ai-dash-section" aria-label={g.title}>
            <div className="ai-dash-section-head">
              <b>{g.title}</b>
              {g.note && <span>{g.note}</span>}
            </div>
            {grid}
          </section>
        );
      })}
    </section>
  );
}
