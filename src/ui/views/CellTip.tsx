import { prevOf } from "../../shared/analysisTable";
import { METRIC_NAMES, RATIO_METRICS } from "../../shared/constants";
import { t } from "../../shared/i18n";
import type { AnalysisData, AnalysisRow, PivotCell, PivotHeader } from "../../shared/views";
import { dimName } from "../accountNames";
import { rowPathText } from "../analysisCells";
import { fmtCompact, fmtCount, fmtMetric, fmtMoney, fmtMs, fmtPct } from "../format";

interface CellTipProps {
  d: AnalysisData;
  r: AnalysisRow;
  c: PivotHeader;
  x: PivotCell;
  id: string;
  unmatchedNote: string;
  deltaText(cur: unknown, prev: number | null): string;
}

/** A split table's cell under the pointer: its figures, its shares of its row and column, and its change. */
export function CellTip({ d, r, c, x, id, unmatchedNote, deltaText }: CellTipProps) {
  const m = d.metric;
  const mName = t(METRIC_NAMES[m]);
  const additive = !RATIO_METRICS.includes(m);
  const cmp = d.compare;
  const cellsUnmatched = Boolean(cmp?.unmatched);
  const prev = prevOf(d, id, true);
  const cellValue = x[m] ?? 0;
  const rowTotal = r.stat[m] ?? 0;
  const colTotal = c.stat[m] ?? 0;
  return (
    <>
      <b>
        {rowPathText(d, r)} · {dimName(d.colDim, c)}
      </b>
      <div>
        <span>{t("Cost")}</span> {fmtMoney(x.cost)}
      </div>
      {x.unpriced ? <div className="warn-text">{t("{n} unpriced excluded", { n: fmtCount(x.unpriced) })}</div> : null}
      <div>
        <span>{t("Requests")}</span> {fmtCount(x.calls)}
      </div>
      <div>
        <span>{t("Tokens")}</span> {fmtCompact(x.tokens)}
      </div>
      <div>
        <span>{t("Cache hit")}</span> {fmtPct(x.hitRate)}
      </div>
      <div>
        <span>{t("TTFT")}</span> {fmtMs(x.avgTtft)}
      </div>
      <div>
        <span>{t("Failed requests")}</span> {fmtCount(x.errors)}
      </div>
      {x.rejected > 0 && (
        <div>
          <span>{t("Local rejection")}</span> {fmtCount(x.rejected)}
        </div>
      )}
      {additive && rowTotal > 0 && (
        <div>
          <span>{t("Share of row {metric}", { metric: mName })}</span> {fmtPct(Math.min(1, cellValue / rowTotal))}
        </div>
      )}
      {additive && colTotal > 0 && (
        <div>
          <span>{t("Share of column {metric}", { metric: mName })}</span> {fmtPct(Math.min(1, cellValue / colTotal))}
        </div>
      )}
      {cmp && cellsUnmatched && <div>{unmatchedNote}</div>}
      {cmp && prev !== null && (
        <div>
          <span>{cmp.label}</span> {fmtMetric(m, prev)} ({deltaText(x[m], prev)})
        </div>
      )}
    </>
  );
}
