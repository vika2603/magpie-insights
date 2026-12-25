// A quota window's used share over the days around now, drawn on the axis that all rows of Accounts share: the
// readings so far, how it goes on to its reset, and the time it would be used up.
import type React from "react";
import { t } from "../../shared/i18n";
import type { QuotaCourse, QuotaPace } from "../../shared/views";
import { AXIS_SPAN, axisDays, axisX, type Outlook } from "../accountsCourse";
import { fmtClock } from "../format";
import { hideTip, showTip } from "../tooltip";

/** The plot's own units: it is stretched to its row, and its strokes are not. */
const W = 1000;
const H = 100;

const clockOf = (at: number): string => fmtClock(new Date(at).toISOString());

/** The share at `at` along a part's readings; null outside them. */
function shareAt(parts: QuotaCourse["parts"], at: number): number | null {
  for (let k = parts.length - 1; k >= 0; k--) {
    const p = parts[k];
    if (at < p[0][0] || at > p[p.length - 1][0]) continue;
    const i = Math.max(
      1,
      p.findIndex(([t]) => t >= at),
    );
    if (p.length < 2) return p[0][1];
    const [t0, u0] = p[i - 1];
    const [t1, u1] = p[i];
    return t1 === t0 ? u1 : u0 + ((u1 - u0) * (at - t0)) / (t1 - t0);
  }
  return null;
}

/** How a window goes on, in words. */
export function outlookText(o: Outlook | null): string {
  if (!o) return "";
  if (o.used < 100) return t("≈ {pct}% used by the reset", { pct: Math.round(o.used) });
  if (o.forecast) return t("used up around {time}", { time: clockOf(o.at) });
  return t("used up around {time} at this cycle's pace", { time: clockOf(o.at) });
}

export function QuotaCoursePlot({
  name,
  used,
  course,
  outlook,
  status,
  now,
}: {
  name: string;
  used: number;
  course: QuotaCourse;
  outlook: Outlook | null;
  status: QuotaPace["status"];
  now: number;
}) {
  const x = (at: number) => (axisX(at, now) / 100) * W;
  const y = (share: number) => H - (Math.min(100, Math.max(0, share)) / 100) * H;
  const line = (p: QuotaCourse["parts"][number]) => p.map(([at, u], i) => `${i ? "L" : "M"}${x(at)} ${y(u)}`).join("");
  const full = outlook !== null && outlook.used >= 100;

  const onMove = (e: React.MouseEvent<HTMLElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    const share = Math.min(1, Math.max(0, (e.clientX - box.left) / box.width));
    e.currentTarget.closest<HTMLElement>(".acct-list")?.style.setProperty("--course-x", `${share * 100}%`);
    const at = now + (share * 2 - 1) * AXIS_SPAN;
    const past = at <= now ? shareAt(course.parts, at) : null;
    let figure = past === null ? "—" : `${Math.round(past)}%`;
    if (at > now && outlook) {
      if (at >= outlook.resetsAt) figure = t("after the reset");
      else if (at >= outlook.at) figure = t("used up");
      else figure = `≈ ${Math.round(used + ((outlook.used - used) * (at - now)) / (outlook.at - now))}%`;
    }
    showTip(
      <>
        <b>{clockOf(at)}</b>
        <div>
          <span>{name}</span> {figure}
        </div>
        {outlook && at > now && (
          <div>
            <span>{outlookText(outlook)}</span>
          </div>
        )}
        {course.sparse && at <= now && (
          <div>
            <span>{t("Only the start and the latest reading are known")}</span>
          </div>
        )}
      </>,
      e,
    );
  };
  const onLeave = (e: React.MouseEvent<HTMLElement>) => {
    e.currentTarget.closest<HTMLElement>(".acct-list")?.style.removeProperty("--course-x");
    hideTip();
  };

  return (
    <span
      className={`course${course.sparse ? " sparse" : ""}${status === "ok" ? "" : ` ${status}`}`}
      role="img"
      aria-label={[t("{name}: {pct}% used", { name, pct: Math.round(used) }), outlookText(outlook)]
        .filter(Boolean)
        .join(", ")}
      onMouseMove={onMove}
      onMouseLeave={onLeave}
    >
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
        {axisDays(now).map(({ at }) => (
          <line key={at} className="course-day" x1={x(at)} x2={x(at)} y1={0} y2={H} />
        ))}
        {full && outlook.at < outlook.resetsAt && (
          <rect
            className={`course-out${outlook.forecast ? " sure" : ""}`}
            x={x(outlook.at)}
            width={Math.max(0, x(outlook.resetsAt) - x(outlook.at))}
            y={0}
            height={H}
          />
        )}
        {course.parts.map((p, k) => (
          <g key={p[0][0]} className={k === course.parts.length - 1 ? "course-now" : "course-past"}>
            <path className="course-area" d={`${line(p)}L${x(p[p.length - 1][0])} ${H}L${x(p[0][0])} ${H}Z`} />
            <path className="course-line" d={line(p)} />
          </g>
        ))}
        {outlook && outlook.at > now && (
          <path className="course-ahead" d={`M${x(now)} ${y(used)}L${x(outlook.at)} ${y(outlook.used)}`} />
        )}
        {outlook && <line className="course-reset" x1={x(outlook.resetsAt)} x2={x(outlook.resetsAt)} y1={0} y2={H} />}
      </svg>
      <i className="course-at" style={{ left: "50%", bottom: `${Math.min(100, used)}%` }} />
    </span>
  );
}

/** What the plots' marks stand for. */
export function CourseLegend() {
  return (
    <span className="course-legend">
      <span>
        <i className="cl-used" />
        {t("Used so far")}
      </span>
      <span>
        <i className="cl-ahead" />
        {t("Expected")}
      </span>
      <span>
        <i className="cl-out" />
        {t("Used up until the reset")}
      </span>
      <span>
        <i className="cl-reset" />
        {t("Reset")}
      </span>
    </span>
  );
}

/** The dates over the plots, with now in the middle. */
export function CourseAxis({ now }: { now: number }) {
  return (
    <span className="course-axis" aria-hidden="true">
      {axisDays(now).map(({ at, k }) => (
        <span key={at} className={k % 4 ? "minor" : undefined} style={{ left: `${axisX(at, now)}%` }}>
          {clockOf(at).slice(0, 5)}
        </span>
      ))}
      <b style={{ left: "50%" }}>{t("Now")}</b>
    </span>
  );
}
