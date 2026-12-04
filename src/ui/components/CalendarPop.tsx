import type React from "react";
import { useMemo, useState } from "react";
import { dayMinutes } from "../../shared/days";
import { localeTag, t } from "../../shared/i18n";
import type { FilterState, PageState } from "../../shared/types";
import type { DayOption } from "../../shared/views";
import { dayKey, dayShift, fmtCount, fmtMoney, magpieDate } from "../format";
import type { UrlChanges } from "../urlState";
import { ArrowLeftIcon, ArrowRightIcon, ClockIcon } from "./Icons";
import { keepTabInside, type PopAnchor, popStyle } from "./Popovers";

export function CalendarPop({
  anchor,
  state,
  baseline = false,
  onClose,
  onGo,
}: {
  anchor: PopAnchor;
  state: PageState;
  /** Picks the days Analysis compares with (`vs=custom`) instead of the range; no hours or times. */
  baseline?: boolean;
  onClose: () => void;
  onGo: (changes: UrlChanges) => void;
}) {
  const f: Partial<FilterState> = state.filter || {};
  let picked: { from?: string; to?: string } = {};
  if (baseline) {
    const cmp = state.view === "analysis" ? state.data?.compare : null;
    if (cmp?.vs === "custom") picked = { from: cmp.from, to: cmp.to };
  } else if (f.range === "custom") {
    picked = { from: f.from, to: f.to };
  }
  const today = useMemo(() => magpieDate(), []);
  const costOf = useMemo(() => {
    const m = new Map<string, DayOption>();
    for (const d of state.days || []) m.set(d.date, d);
    return m;
  }, [state.days]);

  const [start, setStart] = useState<string | null>(null);
  const [shown, setShown] = useState<Date>(() => {
    const base = new Date(`${picked.to || today}T12:00:00`);
    return new Date(base.getFullYear(), base.getMonth(), 1, 12);
  });
  const [hoursInput, setHoursInput] = useState(f.range === "hours" ? String(f.hours || "") : "");
  const [hoursInvalid, setHoursInvalid] = useState(false);
  const [fromAt, setFromAt] = useState(f.fromAt || "");
  const [toAt, setToAt] = useState(f.toAt || "");
  const [fromInvalid, setFromInvalid] = useState(false);
  const [toInvalid, setToInvalid] = useState(false);

  const now = useMemo(() => new Date(`${today}T12:00:00`), [today]);
  const back = (n: number) => {
    const d = new Date(now);
    d.setDate(d.getDate() - n);
    return dayKey(d);
  };
  const quicks: [string, string, string][] = [
    [t("Yesterday"), back(1), back(1)],
    [t("This month"), dayKey(new Date(now.getFullYear(), now.getMonth(), 1, 12)), today],
    [
      t("Last month"),
      dayKey(new Date(now.getFullYear(), now.getMonth() - 1, 1, 12)),
      dayKey(new Date(now.getFullYear(), now.getMonth(), 0, 12)),
    ],
    [t("Last 90 days"), back(89), today],
  ];

  const parseTime = (raw: string, isEnd: boolean): string | null => {
    const v = raw.trim();
    if (!v || (isEnd && v === "24:00")) return "";
    return /^([01]\d|2[0-3]):[0-5]\d$/.test(v) ? v : null;
  };

  const choose = (a: string, b: string, forceClearTimes = false) => {
    if (baseline) {
      onClose();
      onGo({ vs: "custom", vsFrom: a, vsTo: b });
      return true;
    }
    const x = forceClearTimes ? "" : parseTime(fromAt, false);
    const z = forceClearTimes ? "" : parseTime(toAt, true);
    setFromInvalid(x === null);
    setToInvalid(z === null);
    if (x === null || z === null) return false;
    if (a === b && x && z && dayMinutes(x, dayShift()) >= dayMinutes(z, dayShift())) {
      setToInvalid(true);
      return false;
    }
    onClose();
    onGo({
      period: "custom",
      from: a,
      to: b,
      fromAt: x || null,
      toAt: z || null,
      hours: null,
      day: null,
      group: null,
    });
    return true;
  };

  const monthTitle = new Intl.DateTimeFormat(localeTag(), { year: "numeric", month: "long" }).format(shown);
  // 2024-01-01 is a Monday; the grid starts weeks on Monday.
  const weekdays = Array.from({ length: 7 }, (_, i) =>
    new Intl.DateTimeFormat(localeTag(), { weekday: "narrow" }).format(new Date(2024, 0, 1 + i)),
  );
  const [hoursBefore, hoursAfter] = t("Last {hours}h").split("{hours}");

  const nextMonthDisabled = dayKey(new Date(shown.getFullYear(), shown.getMonth() + 1, 1, 12)) > today;
  const lo = start || picked.from || null;
  const hi = start ? null : picked.to || null;
  const padCount = (shown.getDay() + 6) % 7;

  const days: Date[] = [];
  for (let d = new Date(shown); d.getMonth() === shown.getMonth(); d.setDate(d.getDate() + 1)) {
    days.push(new Date(d));
  }

  const style: React.CSSProperties = {
    ...popStyle(anchor.rect, 252, false),
    maxHeight: "none",
  };

  return (
    <div
      className="pop proto-menu range-menu"
      style={style}
      role="dialog"
      aria-label={baseline ? t("Custom range…") : t("Custom")}
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          onClose();
        }
        keepTabInside(e.currentTarget, e);
      }}
    >
      <div className="pm-head">{start ? t("Now select end date") : t("Select start date, then end date")}</div>
      {!baseline && (
        <label className="rm-times rm-hours">
          <ClockIcon />
          {hoursBefore}
          <input
            className="rm-time"
            inputMode="numeric"
            maxLength={4}
            placeholder="24"
            aria-invalid={hoursInvalid || undefined}
            value={hoursInput}
            onChange={(e) => {
              setHoursInput(e.target.value);
              setHoursInvalid(false);
            }}
            onKeyDown={(e) => {
              if (e.key !== "Enter") return;
              e.preventDefault();
              const n = Number(hoursInput.trim());
              if (!Number.isInteger(n) || n < 1 || n > 24 * 90) {
                setHoursInvalid(true);
                return;
              }
              onClose();
              onGo({
                period: "hours",
                hours: n,
                from: null,
                to: null,
                fromAt: null,
                toAt: null,
                day: null,
                group: null,
              });
            }}
          />
          {hoursAfter}
          <span className="rm-dash">{t("Press Enter to confirm")}</span>
        </label>
      )}

      <div className="rm-quick">
        {quicks.map(([label, a, b]) => {
          const isOn = picked.from === a && picked.to === b && (baseline || (!f.fromAt && !f.toAt));
          return (
            <button
              key={label}
              type="button"
              className={`rm-span${isOn ? " on" : ""}`}
              onClick={() => {
                setFromAt("");
                setToAt("");
                choose(a, b, true);
              }}
            >
              {label}
            </button>
          );
        })}
      </div>

      <div className="rm-nav">
        <button
          type="button"
          className="rm-step"
          aria-label={t("Previous month")}
          onClick={() => setShown(new Date(shown.getFullYear(), shown.getMonth() - 1, 1, 12))}
        >
          <ArrowLeftIcon />
        </button>
        <span className="rm-month">{monthTitle}</span>
        <button
          type="button"
          className="rm-step"
          aria-label={t("Next month")}
          disabled={nextMonthDisabled}
          onClick={() => setShown(new Date(shown.getFullYear(), shown.getMonth() + 1, 1, 12))}
        >
          <ArrowRightIcon />
        </button>
      </div>

      <div className="rm-grid" role="grid">
        {weekdays.map((w, i) => (
          <span key={i} className="rm-wd">
            {w}
          </span>
        ))}
        {Array.from({ length: padCount }).map((_, idx) => (
          <span key={`pad-${idx}`} className="rm-pad" />
        ))}
        {days.map((d) => {
          const k = dayKey(d);
          const c = costOf.get(k);
          const cls = [
            "rm-day",
            k === today ? "today" : "",
            lo && (k === lo || k === hi) ? "end" : "",
            lo && hi && k > lo && k < hi ? "in" : "",
          ]
            .filter(Boolean)
            .join(" ");
          return (
            <button
              key={k}
              type="button"
              className={cls}
              disabled={k > today}
              title={c ? `${fmtMoney(c.cost)} · ${t("×{n}", { n: fmtCount(c.calls) })}` : undefined}
              onClick={() => {
                if (!start) {
                  setStart(k);
                  return;
                }
                const [a, b] = start <= k ? [start, k] : [k, start];
                if (!choose(a, b)) setStart(null);
              }}
            >
              {d.getDate()}
            </button>
          );
        })}
      </div>

      {!baseline && (
        <div className="rm-times">
          <ClockIcon />
          <input
            className="rm-time"
            maxLength={5}
            placeholder="00:00"
            aria-label={t("Start time")}
            aria-invalid={fromInvalid || undefined}
            value={fromAt}
            onChange={(e) => {
              setFromAt(e.target.value);
              setFromInvalid(false);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && f.range === "custom" && f.from && f.to && !start) {
                e.preventDefault();
                choose(f.from, f.to);
              }
            }}
          />
          <span className="rm-dash">–</span>
          <input
            className="rm-time"
            maxLength={5}
            placeholder="24:00"
            aria-label={t("End time")}
            aria-invalid={toInvalid || undefined}
            value={toAt}
            onChange={(e) => {
              setToAt(e.target.value);
              setToInvalid(false);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && f.range === "custom" && f.from && f.to && !start) {
                e.preventDefault();
                choose(f.from, f.to);
              }
            }}
          />
        </div>
      )}
    </div>
  );
}
