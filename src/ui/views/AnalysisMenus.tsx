// Analysis' presets, over its filters, and its card's head: the choices that make the table, and its menu's button.

import { t } from "../../shared/i18n";
import type { AnalysisData } from "../../shared/views";
import { SegGroup } from "../components/Controls";
import { ChevronIcon, MoreIcon } from "../components/Icons";
import { PRESETS } from "../constants";
import type { UrlChanges } from "../urlState";

/** Levels under the rows at most, as the service reads them (views/analysisLevels.ts). */
export const MAX_LEVELS = 3;

export function InfoIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <g fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
        <circle cx="8" cy="8" r="6" />
        <path d="M8 7.2v3.6" />
      </g>
      <circle cx="8" cy="5" r="0.9" fill="currentColor" />
    </svg>
  );
}

export function AnalysisPresets({ data: d, onGo }: { data: AnalysisData; onGo: (changes: UrlChanges) => void }) {
  const shown = PRESETS.find(
    (p) =>
      p.rows === d.rowDim &&
      (p.cols ?? "") === d.colDim &&
      p.metric === d.metric &&
      String(p.levels ?? "") === String(d.levels),
  );
  return (
    <SegGroup
      className="view-tabs aa-presets"
      label={t("Presets")}
      items={PRESETS.map((p) => [p.name, t(p.name)] as const)}
      current={shown?.name ?? ""}
      onSelect={(name) => {
        const p = PRESETS.find((x) => x.name === name);
        if (p)
          onGo({
            rows: p.rows,
            levels: p.levels?.join() ?? null,
            cols: p.cols ?? "none",
            metric: p.metric,
            also: null,
            exp: null,
            sort: null,
            cell: null,
            parts: null,
          });
      }}
    />
  );
}

/** One choice of the card: what it decides, and the value picked, which opens the searchable list `name`. */
function Field({
  name,
  label,
  value,
  bare,
  onOpenPicker,
}: {
  name: string;
  label: string;
  value: string;
  /** The label is only read out. */
  bare?: boolean;
  onOpenPicker: (name: string, btn: HTMLElement) => void;
}) {
  return (
    <label className={`aa-field${bare ? " bare" : ""}`} onMouseDown={(e) => e.stopPropagation()}>
      {!bare && <span>{label}</span>}
      <button
        type="button"
        className="aa-pick"
        data-pick={name}
        aria-haspopup="dialog"
        aria-label={`${label}: ${value}`}
        onClick={(e) => onOpenPicker(name, e.currentTarget)}
      >
        {value}
        <ChevronIcon />
      </button>
    </label>
  );
}

interface AnalysisControlsProps {
  d: AnalysisData;
  mName: string;
  /** The card's ⋯ menu, or one opened from it, shows. */
  menuOpen: boolean;
  onOpenPicker: (name: string, btn: HTMLElement) => void;
  onOpenMenu(e: React.MouseEvent<HTMLElement>): void;
}

/** The card's head: what the table shows, by one labelled choice each, and the card's ⋯ menu. */
export function AnalysisControls({ d, mName, menuOpen, onOpenPicker, onOpenMenu }: AnalysisControlsProps) {
  const field = { onOpenPicker };
  return (
    <div className="aa-head">
      <div className="aa-fields">
        <Field name="metric" label={t("Figure")} value={mName} {...field} />
        <Field name="rows" label={t("A row for each")} value={d.dims[d.rowDim]} {...field} />
        {d.levels.map((dim, i) => (
          <span key={dim} className="aa-level-field">
            <span aria-hidden="true">›</span>
            <Field name={`level:${i}`} label={t("Opening to")} value={d.dims[dim]} bare {...field} />
          </span>
        ))}
        {d.colDim ? (
          <Field name="cols" label={t("A column for each")} value={d.dims[d.colDim]} {...field} />
        ) : (
          <Field name="cols" label={t("Columns")} value={t("Several figures")} {...field} />
        )}
        <Field name="vs" label={t("Compare with")} value={d.compare ? d.compare.label : t("None")} {...field} />
      </div>
      <button
        type="button"
        className="aa-icon"
        aria-label={t("More actions")}
        title={t("More actions")}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        data-menu="card"
        onMouseDown={(e) => e.stopPropagation()}
        onClick={onOpenMenu}
      >
        <MoreIcon />
      </button>
    </div>
  );
}
