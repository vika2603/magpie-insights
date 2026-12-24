// What the Analysis card's line says of the metric's change against the baseline (views/CauseLine.tsx): how far it
// moved, and which of its causes (server/views/explain.ts) the line names.
import { fmtCausePart, fmtChangeOf, totalChange } from "../shared/analysisTable";
import { METRIC_NAMES, type Metric } from "../shared/constants";
import { t } from "../shared/i18n";
import type { AnalysisCause, AnalysisCauses, AnalysisData } from "../shared/views";
import { LOW_IS_NOTABLE } from "./analysisCells";

const roundsToNothing = (text: string): boolean => !/[1-9]/.test(text);

/** How far the metric moved, without a sign: "Estimated cost rose $678.12 (+42%) vs Previous 7d". */
export function moveText(d: AnalysisData, causes: AnalysisCauses): string {
  // "Failed", as the table heads its count, is no subject of a sentence.
  const metric = d.metric === "errors" ? t("Failed requests") : t(METRIC_NAMES[d.metric]);
  const period = d.compare?.label ?? "";
  const size = fmtCausePart(d.metric, causes, Math.abs(causes.change)).replace(/^\+/, "");
  if (roundsToNothing(size)) return t("{metric} did not change vs {period}", { metric, period });
  const ratio = totalChange(d);
  const by = ratio?.unit === "pct" ? t("{size} ({ratio})", { size, ratio: fmtChangeOf(d.metric, ratio) }) : size;
  return causes.change > 0
    ? t("{metric} rose {size} vs {period}", { metric, size: by, period })
    : t("{metric} fell {size} vs {period}", { metric, size: by, period });
}

export interface NamedCauses {
  /** The largest cause. */
  top: AnalysisCause;
  /** Whether it is a part of the change; else it moved further than the whole, or against it. */
  within: boolean;
  /** The largest cause that moved the other way, named where it offsets much of `top`. */
  counter?: AnalysisCause;
  /** What the rest adds to the change, for the line of a `top` that is no part of it and has no `counter`. */
  elsewhere: number;
}

/** The causes the line names: the largest, and with it the largest that moved the other way where the two offset. */
export function namedCauses(m: Metric, causes: AnalysisCauses): NamedCauses | null {
  const { change, list } = causes;
  const [top] = list;
  if (!top) return null;
  const text = (part: number) => fmtCausePart(m, causes, part);
  // The parts are rounded to six digits, so all of the change can come out a little over it.
  const inside =
    top.change * change > 0 &&
    (Math.abs(top.change) <= Math.abs(change) * 1.00001 || text(top.change) === text(change));
  const against = list.find((x) => x.change * top.change < 0);
  const counter = against && (!inside || Math.abs(against.change) >= Math.abs(top.change) / 2) ? against : undefined;
  return { top, within: inside && !counter, counter, elsewhere: change - top.change };
}

/** The colour of a part of the change: a rise is amber and a fall green, or the other way where a low value is the bad one. */
export const partTone = (d: AnalysisData, part: number): "up" | "down" =>
  part > 0 === LOW_IS_NOTABLE.has(d.metric) ? "down" : "up";
