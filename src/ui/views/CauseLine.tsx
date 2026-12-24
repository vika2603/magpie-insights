// Why the metric changed against the baseline: one line over the analysis table that names the slices behind it, and
// the list of them folded under it. A click on a slice filters the view to it, where its own change is explained.
import { Fragment, useId } from "react";
import { fmtCausePart } from "../../shared/analysisTable";
import { t } from "../../shared/i18n";
import type { AnalysisCause, AnalysisCauses, AnalysisData } from "../../shared/views";
import { dimName, dimTip } from "../accountNames";
import { moveText, namedCauses, ownText, partTone, roundsToNothing } from "../causesText";
import { ExpandCaret } from "../components/Icons";
import { pressable } from "../components/Primitives";
import { filterOf, fmtCount, fmtMetric, fmtShort } from "../format";
import type { UrlChanges } from "../urlState";

interface CauseLineProps {
  d: AnalysisData;
  causes: AnalysisCauses;
  /** The list of the causes shows. */
  open: boolean;
  phone: boolean;
  onOpen: (open: boolean) => void;
  onGo: (changes: UrlChanges) => void;
}

/** `text` with each `{slot}` replaced by its node, for a sentence whose parts are not all text. */
function withNodes(text: string, nodes: Record<string, React.ReactNode>): React.ReactNode {
  return text
    .split(/(\{\w+\})/)
    .map((x, i) => <Fragment key={i}>{x.startsWith("{") ? nodes[x.slice(1, -1)] : x}</Fragment>);
}

/** A cause's values, each after the name of its dimension. */
function SliceName({ d, cause }: { d: AnalysisData; cause: AnalysisCause }) {
  return cause.parts.map((p, i) => (
    <Fragment key={p.dim}>
      {i > 0 && <span className="faint"> · </span>}
      <span className="faint">{d.dims[p.dim]} </span>
      <b title={p.extra ? `${dimTip(p.dim, p, true)} · ${p.extra}` : dimTip(p.dim, p)}>
        {dimName(p.dim, p, Boolean(p.extra))}
      </b>
      {p.extra && <span className="faint"> {p.extra}</span>}
    </Fragment>
  ));
}

export function CauseLine({ d, causes, open, phone, onOpen, onGo }: CauseLineProps) {
  const listId = useId();
  const m = d.metric;
  const { list, rest } = causes;
  const named = namedCauses(m, causes);
  const move = moveText(d, causes);
  const own = (v: number | null) => (phone ? fmtShort(m, v) : fmtMetric(m, v));
  const signed = (part: number) => fmtCausePart(m, causes, part);

  const drill = (cause: AnalysisCause) =>
    onGo({ ...Object.assign({}, ...cause.parts.map((p) => filterOf(p.dim, p.id))), cell: null });

  const link = (cause: AnalysisCause) => (
    <>
      <span
        className="aa-why-link"
        role="button"
        title={t("Filter by this item")}
        data-focus-key={`why-${list.indexOf(cause)}`}
        {...pressable(() => drill(cause))}
      >
        <SliceName d={d} cause={cause} />
      </span>
      {cause.overlaps && t(" (apart from the other causes)")}
      <span className="faint">{ownText(m, cause)}</span>
    </>
  );

  let where: React.ReactNode = null;
  if (named?.within) {
    where = withNodes(t(": {size} of it in {slice}"), {
      size: signed(Math.abs(named.top.change)).replace(/^\+/, ""),
      slice: link(named.top),
    });
  } else if (named?.counter) {
    where = withNodes(t(": {size} in {slice}, {otherSize} in {otherSlice}"), {
      size: signed(named.top.change),
      slice: link(named.top),
      otherSize: signed(named.counter.change),
      otherSlice: link(named.counter),
    });
  } else if (named) {
    where = withNodes(t(": {size} in {slice}, {otherSize} elsewhere"), {
      size: signed(named.top.change),
      slice: link(named.top),
      otherSize: signed(named.elsewhere),
    });
  } else if (!roundsToNothing(m, causes, causes.change)) {
    where = t(", spread out with no cause that stands out");
  }

  const scale = Math.max(Math.abs(causes.change), Math.abs(rest), ...list.map((x) => Math.abs(x.change)));
  const part = (change: number) => (
    <>
      <span className="aa-why-bar" aria-hidden="true">
        <i className={partTone(d, change)} style={{ width: `${scale ? (Math.abs(change) / scale) * 100 : 0}%` }} />
      </span>
      <span className="aa-why-part">{signed(change)}</span>
    </>
  );

  return (
    <div className="aa-why">
      <div className={`aa-why-line${named ? "" : " quiet"}`}>
        {move}
        {where}{" "}
        {named && (
          <button
            type="button"
            className="aa-why-more"
            aria-expanded={open}
            aria-controls={open ? listId : undefined}
            onClick={() => onOpen(!open)}
          >
            <ExpandCaret open={open} />
            {t("{n} {n:cause|causes}", { n: list.length })}
          </button>
        )}
      </div>
      {open && named && (
        <ul id={listId} className="aa-why-list" aria-label={t("What made up the change")}>
          {list.map((x, i) => (
            // By place, so that a keyboard drilling down stays on the list as its causes change.
            <li key={i}>
              <button
                type="button"
                className="aa-why-row"
                title={t("Filter by this item")}
                data-focus-key={`why-row-${i}`}
                onClick={() => drill(x)}
              >
                <span className="aa-why-name">
                  <SliceName d={d} cause={x} />
                  {x.overlaps && <span className="faint">{t(" (apart from the other causes)")}</span>}
                </span>
                {part(x.change)}
                <span
                  className="aa-why-own"
                  title={t("Requests: {before} → {now}", {
                    before: fmtCount(x.callsBefore),
                    now: fmtCount(x.callsNow),
                  })}
                >
                  {own(x.before)} → {own(x.now)}
                </span>
              </button>
            </li>
          ))}
          <li className="aa-why-row rest">
            <span className="aa-why-name">{t("Everything else")}</span>
            {part(rest)}
          </li>
        </ul>
      )}
    </div>
  );
}
