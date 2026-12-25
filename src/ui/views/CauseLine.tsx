// Why the metric changed against the baseline: one line over the analysis table that names the slices behind it, and
// the list of them folded under it. A click on a slice filters the view to it, where its own change is explained.
import { Fragment, useId } from "react";
import { fmtCausePart, isAdditive } from "../../shared/analysisTable";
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

/**
 * `text` with each `{slot}` replaced by its node, for a sentence whose parts are not all text. A slot's node is kept,
 * and the focus on it, when the sentence around it changes.
 */
function withNodes(text: string, nodes: Record<string, React.ReactNode>): React.ReactNode {
  return text
    .split(/(\{\w+\})/)
    .map((x, i) =>
      x.startsWith("{") ? <Fragment key={x}>{nodes[x.slice(1, -1)]}</Fragment> : <Fragment key={i}>{x}</Fragment>,
    );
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
  const size = (part: number) => signed(Math.abs(part)).replace(/^\+/, "");
  // A slice of an average moves it by its own value and by its share of the whole, so it did not itself rise by its part.
  const adds = isAdditive(m);
  const moved = (slice: string, part: number) => {
    if (adds)
      return part > 0
        ? t("{slice} rose {size}", { slice, size: size(part) })
        : t("{slice} fell {size}", { slice, size: size(part) });
    return part > 0
      ? t("{slice} raised it by {size}", { slice, size: size(part) })
      : t("{slice} lowered it by {size}", { slice, size: size(part) });
  };
  const restMoved = (part: number) => {
    if (adds)
      return part > 0
        ? t("the rest rose {size}", { size: size(part) })
        : t("the rest fell {size}", { size: size(part) });
    return part > 0
      ? t("the rest raised it by {size}", { size: size(part) })
      : t("the rest lowered it by {size}", { size: size(part) });
  };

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
      <span className="faint">{ownText(m, cause)}</span>
    </>
  );

  let where = "";
  if (named?.within) {
    where = t(": {size} of it in {slice}", { size: size(named.top.change), slice: "{top}" });
  } else if (named) {
    const { top, counter, elsewhere } = named;
    where = t(": {one}, {other}", {
      one: moved("{top}", top.change),
      other: counter ? moved("{counter}", counter.change) : restMoved(elsewhere),
    });
  } else if (!roundsToNothing(m, causes, causes.change)) {
    where = t(", with no slice that stands out");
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
        {withNodes(where, {
          top: named && link(named.top),
          counter: named?.counter && link(named.counter),
        })}{" "}
        {named && (
          <button
            type="button"
            className="aa-why-more"
            aria-expanded={open}
            aria-controls={open ? listId : undefined}
            onClick={() => onOpen(!open)}
          >
            <ExpandCaret open={open} />
            {t("See why")}
          </button>
        )}
      </div>
      {open && named && (
        <div className="aa-why-row aa-why-heads" aria-hidden="true">
          <span className="aa-why-name">{t("Which requests")}</span>
          <span />
          <span className="aa-why-part">{t("Change")}</span>
          <span className="aa-why-own">{t("Before → now")}</span>
        </div>
      )}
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
