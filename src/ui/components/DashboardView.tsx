import type { CSSProperties } from "react";
import type { AiDashboardItem, DashboardPanel } from "../../shared/types";
import { ChartBody, useChartHover } from "./ChartView";
import { Card, CardNote } from "./Primitives";

/**
 * The columns each panel takes on a grid of `cols`, in order: its span, at most `cols`, and the last panel of a row
 * widened to the row's end when the next panel does not fit in what is left, or when no panel follows.
 */
function rowSpans(spans: number[], cols: number): number[] {
  const out: number[] = [];
  let left = cols;
  for (const span of spans) {
    const w = Math.min(span, cols);
    if (w > left) {
      out[out.length - 1] += left;
      left = cols;
    }
    out.push(w);
    left -= w;
    if (!left) left = cols;
  }
  if (out.length && left < cols) out[out.length - 1] += left;
  return out;
}

function Panel({ panel, style }: { panel: DashboardPanel; style: CSSProperties }) {
  const { hoverIdx, setHoverIdx, note } = useChartHover(panel);
  return (
    <Card
      className="ai-dash-panel"
      style={style}
      head={
        <>
          <b title={panel.title}>{panel.title}</b>
          {note && <CardNote text={note} />}
        </>
      }
    >
      <ChartBody chart={panel} hoverIdx={hoverIdx} onHover={setHoverIdx} />
    </Card>
  );
}

/**
 * Related charts as cards on one grid, whose columns follow the dashboard's own width (.ai-dash in ai.css), so the
 * same reply fits the AI page and the narrow dock. Each panel carries its columns on a grid of 2 and of 4.
 */
export function DashboardView({ dashboard }: { dashboard: AiDashboardItem }) {
  const spans = dashboard.panels.map((p) => p.span);
  const on2 = rowSpans(spans, 2);
  const on4 = rowSpans(spans, 4);
  return (
    <section className="ai-dash" aria-label={dashboard.title}>
      <div className="ai-dash-head">
        <b>{dashboard.title}</b>
        {dashboard.subtitle && <span>{dashboard.subtitle}</span>}
      </div>
      <div className="ai-dash-grid">
        {dashboard.panels.map((panel, i) => (
          <Panel key={i} panel={panel} style={{ "--span-2": on2[i], "--span-4": on4[i] } as CSSProperties} />
        ))}
      </div>
    </section>
  );
}
