// The Accounts view's texts: times, run-out forecasts, plan terms and key shares as its rows and panels write them.
import { forecastText } from "../shared/accountState";
import { pad2 } from "../shared/days";
import { t } from "../shared/i18n";
import type { AccountKeyShare, AccountRow, KeyLimitForecast, QuotaPace } from "../shared/views";
import { fmtClock, fmtPct, fmtUntil } from "./format";

const msOf = (iso: string | null | undefined): number | null => {
  const v = Date.parse(iso || "");
  return Number.isFinite(v) ? v : null;
};

/** "13:40" for a time later today, else "12-07". */
export function shortTime(iso: string | null | undefined, now: number): string {
  const full = fmtClock(iso);
  const at = msOf(iso);
  if (!full || at === null) return "";
  return new Date(at).toDateString() === new Date(now).toDateString() ? full.slice(6) : full.slice(0, 5);
}

/** The span of quota readings a run-out forecast's pace rests on: "3h", or "30m" under an hour. */
const paceSpan = (hours: number): string => {
  const minutes = Math.round(hours * 60);
  return minutes >= 60 ? t("{n}h", { n: Math.round(minutes / 6) / 10 }) : t("{n}m", { n: minutes });
};

/** A window's run-out forecast at `at` (see windowRunOut), with the span its pace rests on: due now, or in how long. */
export function windowRunOutText(at: number, now: number, basis?: number | null): string {
  const span = basis ? paceSpan(basis) : "";
  if (at <= now) return span ? t("Runs out now at the pace of the last {span}", { span }) : t("Runs out now");
  const when = forecastText(at, now);
  return span
    ? t("Runs out in {when} at the pace of the last {span}", { when, span })
    : t("Runs out in {when}", { when });
}

/** Seconds as h:mm:ss, or m:ss under an hour. */
export function fmtLeft(s: number): string {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}:${pad2(m)}:${pad2(s % 60)}` : `${m}:${pad2(s % 60)}`;
}

export function planTerm(a: AccountRow): string {
  if (!a.until) return "";
  const date = fmtClock(a.until).slice(0, 5);
  if (a.renew === "auto") return t("Renews {date}", { date });
  if (a.renew === "off") return t("Expires {date}", { date });
  return t("Plan until {date}", { date });
}

export function shareList(list: AccountKeyShare[], more = 0): string {
  const shown = list.slice(0, 3).map((x) => `${x.name} ${fmtPct(x.share, 0)}`);
  const rest = list.length - shown.length + more;
  if (rest > 0) shown.push(t("{n} more", { n: rest }));
  return shown.join(" · ");
}

/** "11-25–12-02", or "12-04 08:00–13:00" for a cycle within a day. */
export function cycleSpan(start: string, end: string): string {
  const a = fmtClock(start);
  const b = fmtClock(end);
  return a.slice(0, 5) === b.slice(0, 5) ? `${a}–${b.slice(6)}` : `${a.slice(0, 5)}–${b.slice(0, 5)}`;
}

/** A key limit's share coloured as a quota window's figure is (QuotaWindow). */
export function limitTone(pct: number): QuotaPace["status"] {
  if (pct >= 85) return "danger";
  return pct >= 70 ? "warn" : "ok";
}

/** When a key limit's cost runs out at the pace it is read at; a total limit never resets, so says nothing of one. */
export function runsOutText(l: KeyLimitForecast, at: string): string {
  const when = { time: fmtClock(at), until: fmtUntil(at) };
  if (l.period === "total") {
    return l.fromCycle
      ? t("Runs out {time} ({until}) at the pace so far", when)
      : t("Runs out {time} ({until}) at the last 24h rate", when);
  }
  return l.fromCycle
    ? t("Runs out {time} ({until}) at this cycle's pace, before it resets", when)
    : t("Runs out {time} ({until}) at the last 24h rate, before it resets", when);
}

/** When a key limit's tokens run out at the pace of its cycle so far. */
export function tokensRunOutText(l: KeyLimitForecast, at: string): string {
  const when = { time: fmtClock(at), until: fmtUntil(at) };
  return l.period === "total"
    ? t("Tokens run out {time} ({until}) at the pace so far", when)
    : t("Tokens run out {time} ({until}) at this cycle's pace, before it resets", when);
}
