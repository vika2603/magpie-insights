// Quota and limit meters, and the sparklines of a window's use.
import type React from "react";
import { t } from "../../shared/i18n";
import type { GatewayKeyLimitView, PaceStatus } from "../../shared/views";
import { fmtClock, fmtCompact, fmtMoney, fmtUntil, periodName } from "../format";

export function QuotaWindow({
  name,
  usedPct,
  figure,
  elapsed,
  reset,
  tone,
}: {
  name: string;
  usedPct: number;
  figure?: string;
  elapsed?: number | null;
  reset?: React.ReactNode;
  tone?: "ok" | "warn" | "danger" | "default";
}) {
  const used = Math.min(100, Math.max(0, usedPct));
  // The meter is magpie's, accent until full; how close or fast it gets there colours the figure.
  let level = "";
  if (tone) {
    if (tone !== "default") level = tone;
  } else if (used >= 85) level = "danger";
  else if (used >= 65) level = "warn";
  else if (used > 0) level = "ok";
  return (
    <div className="quota">
      <div className="quota-labels">
        <span className="quota-name">{name}</span>
        <span className={`quota-n${level ? ` ${level}` : ""}`}>{figure || t("{pct}% used", { pct: used })}</span>
      </div>
      <QuotaTrack used={used} elapsed={elapsed} full={used >= 100 && tone !== "default"} />
      {reset && <div className="quota-reset">{reset}</div>}
    </div>
  );
}

/** A quota's meter: the share used in percent and, with `elapsed` (0 to 1), how much of its window has gone by. */
export function QuotaTrack({ used, elapsed, full }: { used: number; elapsed?: number | null; full: boolean }) {
  const hasElapsed = elapsed !== null && elapsed !== undefined;
  return (
    <div className={`quota-track${hasElapsed ? " elapsed" : ""}${full ? " full" : ""}`}>
      <i style={{ width: `${Math.min(100, Math.max(0, used))}%` }} />
      {hasElapsed && <span className="q-elapsed" style={{ ["--e" as string]: (elapsed * 100).toFixed(1) }} />}
    </div>
  );
}

/**
 * A window's meter on a list row: its name, a short bar and its used share, which `tone` colours as QuotaWindow's
 * figure; `text` stands in for the share, `figure` follows it.
 */
export function WindowMeter({
  name,
  shortName,
  used,
  tone = "ok",
  text,
  short,
  figure,
}: {
  name: string;
  /** The name as a phone's row shows it. */
  shortName?: string;
  used: number;
  tone?: PaceStatus;
  /** Words in place of the share; `short` takes their place in a narrow list. */
  text?: string;
  short?: string;
  figure?: string;
}) {
  return (
    <span className="win-meter">
      <span className="wm-name" data-full={name}>
        {shortName && shortName !== name ? (
          <>
            <span className="long-name">{name}</span>
            <span className="short-name">{shortName}</span>
          </>
        ) : (
          name
        )}
      </span>
      <QuotaTrack used={used} full={used >= 100} />
      <span className={`wm-n${text ? " wm-text" : ""}${tone !== "ok" ? ` ${tone}` : ""}`} data-full={text}>
        {short ? (
          <>
            <span className="wm-long">{text}</span>
            <span className="wm-short">{short}</span>
          </>
        ) : (
          (text ?? `${Math.round(used)}%`)
        )}
      </span>
      {figure && <span className="wm-fig">{figure}</span>}
    </span>
  );
}

/** A reset in the 2100s stands for a limit that never resets. */
const resetsNever = (reset: string): boolean => reset.startsWith("21");

/** A gateway key limit's cost cap, or its token cap with `unit` "tokens". */
export function LimitWindow({ limit, unit = "cost" }: { limit: GatewayKeyLimitView; unit?: "cost" | "tokens" }) {
  const tokens = unit === "tokens";
  const cap = (tokens ? limit.tokenLimit : limit.costLimit) || 0;
  const spent = tokens ? limit.tokens : limit.cost;
  const fmt = tokens ? fmtCompact : fmtMoney;
  let reset: React.ReactNode = null;
  if (limit.spent) {
    reset = <span className="quota-pace over">{t("Exhausted")}</span>;
  } else if (limit.reset && !resetsNever(limit.reset)) {
    reset = <span>{t("Resets {time} · {left}", { time: fmtClock(limit.reset), left: fmtUntil(limit.reset) })}</span>;
  }
  const period = periodName(limit.period);
  return (
    <QuotaWindow
      name={tokens ? t("{limit} (tokens)", { limit: period }) : period}
      usedPct={cap ? Math.round((spent / cap) * 1000) / 10 : 0}
      figure={`${fmt(spent)} / ${fmt(cap)}`}
      reset={reset}
    />
  );
}

export function MiniSpark({ values, color }: { values: number[]; color: string }) {
  const W = 120;
  const H = 22;
  const n = values.length || 1;
  const max = Math.max(1, ...values);
  const bw = W / n;
  return (
    <svg className="spark" viewBox={`0 0 ${W} ${H}`} width={W} height={H} aria-hidden="true">
      {values.map((v, i) => {
        if (!v) return null;
        const h = Math.max(2, (v / max) * (H - 1));
        return (
          <rect
            key={i}
            x={Number((i * bw).toFixed(2))}
            y={Number((H - 1 - h).toFixed(2))}
            width={Number(Math.max(1, bw - (bw > 3 ? 1 : 0)).toFixed(2))}
            height={Number(h.toFixed(2))}
            fill={color}
          />
        );
      })}
      <line x1="0" x2={W} y1={H - 0.5} y2={H - 0.5} />
    </svg>
  );
}
