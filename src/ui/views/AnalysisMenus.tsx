// Analysis' presets, over its filters, and its card's head: a sentence of pickers, and the button of its menu.

import { Fragment } from "react";
import { t } from "../../shared/i18n";
import type { AnalysisData } from "../../shared/views";
import { around } from "../analysisCells";
import { SegGroup } from "../components/Controls";
import { ChevronIcon, MoreIcon } from "../components/Icons";
import { PRESETS } from "../constants";
import type { UrlChanges } from "../urlState";

/** Levels under the rows at most, as the service reads them (views/analysisLevels.ts). */
const MAX_LEVELS = 3;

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

/** A picker in the card's sentence: its value and a chevron, opening the searchable list `name`. */
export function SentencePick({
  name,
  value,
  onOpenPicker,
  label,
}: {
  name: string;
  value: string;
  label: string;
  onOpenPicker: (name: string, btn: HTMLElement) => void;
}) {
  return (
    <button
      type="button"
      className="aa-pick"
      data-pick={name}
      aria-haspopup="dialog"
      aria-label={`${label}: ${value}`}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => onOpenPicker(name, e.currentTarget)}
    >
      {value}
      <ChevronIcon />
    </button>
  );
}

interface AnalysisSentenceProps {
  d: AnalysisData;
  mName: string;
  /** The menu that shows: the card's ⋯ or the metrics side by side. */
  menu: string | undefined;
  onOpenPicker: (name: string, btn: HTMLElement) => void;
  onSwap(): void;
  onOpenMenu(name: "card" | "metrics"): (e: React.MouseEvent<HTMLElement>) => void;
}

/** The card's head: one sentence of pickers, and the card's ⋯ menu. */
export function AnalysisSentence({ d, mName, menu, onOpenPicker, onSwap, onOpenMenu }: AnalysisSentenceProps) {
  const split = Boolean(d.colDim);
  const cmp = d.compare;
  const [rowsBefore, rowsAfter] = around(t("rows by {dim}"), "{dim}");
  const [colsBefore, colsAfter] = around(t("columns by {dim}"), "{dim}");
  const [vsBefore, vsAfter] = around(t("vs {period}"), "{period}");
  return (
    <div className="aa-sentence">
      <SentencePick name="metric" label={t("Metric")} value={mName} onOpenPicker={onOpenPicker} />
      {!split && (
        <button
          type="button"
          className="aa-icon aa-add"
          title={t("Metrics side by side")}
          aria-label={t("Metrics side by side")}
          aria-haspopup="menu"
          aria-expanded={menu === "metrics"}
          data-menu="metrics"
          onMouseDown={(e) => e.stopPropagation()}
          onClick={onOpenMenu("metrics")}
        >
          +
        </button>
      )}
      <span className="aa-clause">
        <span className="aa-dot" aria-hidden="true" />
        {rowsBefore}
        <SentencePick name="rows" label={t("Row")} value={d.dims[d.rowDim]} onOpenPicker={onOpenPicker} />
        {d.levels.map((dim, i) => (
          <Fragment key={dim}>
            <span className="aa-then" aria-hidden="true">
              ›
            </span>
            <SentencePick name={`level:${i}`} label={t("Then by")} value={d.dims[dim]} onOpenPicker={onOpenPicker} />
          </Fragment>
        ))}
        {d.levels.length < MAX_LEVELS && (
          <button
            type="button"
            className="aa-icon aa-add"
            title={t("Open rows further by another dimension")}
            aria-label={t("Open rows further by another dimension")}
            data-pick={`level:${d.levels.length}`}
            aria-haspopup="dialog"
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => onOpenPicker(`level:${d.levels.length}`, e.currentTarget)}
          >
            +
          </button>
        )}
        {rowsAfter}
      </span>
      <span className="aa-clause">
        <span className="aa-dot" aria-hidden="true" />
        {split && colsBefore}
        <SentencePick
          name="cols"
          label={t("Column")}
          value={d.colDim ? d.dims[d.colDim] : t("No split")}
          onOpenPicker={onOpenPicker}
        />
        {split && colsAfter}
        {split && (
          <button
            type="button"
            className="aa-icon aa-swap"
            title={t("Swap rows and columns")}
            aria-label={t("Swap rows and columns")}
            onClick={onSwap}
          >
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
              <path
                d="M2.5 5.5h10M10 3l2.5 2.5L10 8M13.5 10.5h-10M6 8l-2.5 2.5L6 13"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        )}
      </span>
      <span className="aa-clause">
        <span className="aa-dot" aria-hidden="true" />
        {vsBefore}
        <SentencePick
          name="vs"
          label={t("Compare with")}
          value={cmp ? cmp.label : t("None")}
          onOpenPicker={onOpenPicker}
        />
        {vsAfter}
      </span>
      <span className="grow" />
      <button
        type="button"
        className="aa-icon"
        aria-label={t("More actions")}
        title={t("More actions")}
        aria-haspopup="menu"
        aria-expanded={menu === "card"}
        data-menu="card"
        onMouseDown={(e) => e.stopPropagation()}
        onClick={onOpenMenu("card")}
      >
        <MoreIcon />
      </button>
    </div>
  );
}
