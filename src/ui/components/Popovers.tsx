import type React from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { currentLang, localeTag, t } from "../../shared/i18n";
import { DIM_NAMES, FILTERS, METRICS, PERIODS, VIEW_FILTERS } from "../constants";
import { dayKey, fmtCount, fmtMoney, fmtRangeName } from "../format";
import { ArrowLeftIcon, ArrowRightIcon, CheckIcon, ChevronIcon, ClockIcon, SearchIcon, SegGroup } from "./Primitives";

export interface PopAnchor {
  name: string;
  rect: DOMRect;
  width?: number;
  preferAbove?: boolean;
}

export interface PickerItem {
  value: string;
  name: string;
  sub?: string;
}

function dimLabel(name: string): string {
  return DIM_NAMES[name] ? t(DIM_NAMES[name]) : name;
}

function popStyle(rect: DOMRect, width: number, preferAbove = false): React.CSSProperties {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const w = Math.min(width, Math.max(220, vw - 16));
  const left = Math.max(8, Math.min(rect.left, vw - w - 8));
  const below = Math.max(0, vh - rect.bottom - 16);
  const above = Math.max(0, rect.top - 16);
  const ox = rect.left + rect.width / 2 - left;
  if (preferAbove || (below < 220 && above > below)) {
    return {
      width: w,
      left,
      bottom: Math.max(8, vh - rect.top + 6),
      maxHeight: Math.max(140, Math.min(340, above)),
      ["--ox" as string]: `${ox}px`,
    };
  }
  return {
    width: w,
    left,
    top: Math.max(8, rect.bottom + 6),
    maxHeight: Math.max(140, Math.min(360, below)),
    ["--ox" as string]: `${ox}px`,
  };
}

/* ------------------------------ 搜索下拉选择器 ------------------------------ */

export function PickerPop({
  anchor,
  state,
  aiModel,
  aiModels,
  aiThreads,
  activeThreadId,
  onClose,
  onGo,
  onPickAiModel,
  onPickAiThread,
  onDeleteThread,
  onSwitchPicker,
}: {
  anchor: PopAnchor;
  state: any;
  aiModel: string;
  aiModels?: string[];
  aiThreads: any[];
  activeThreadId: string;
  onClose: () => void;
  onGo: (changes: Record<string, any>) => void;
  onPickAiModel: (model: string) => void;
  onPickAiThread?: (tid: string) => void;
  onDeleteThread: (tid: string) => void;
  onSwitchPicker: (nextName: string) => void;
}) {
  const name = anchor.name;
  const f = state.filter || {};
  const d = state.data || {};
  const lists = state.lists || {};

  const spec = useMemo((): {
    placeholder: string;
    current: string;
    items: PickerItem[];
    pick: ((v: string) => Record<string, any>) | null;
  } => {
    if (name === "rows" || name === "cols") {
      const cur = name === "rows" ? d.rowDim : d.colDim;
      const other = name === "rows" ? d.colDim : d.rowDim;
      const items: PickerItem[] = Object.entries(d.dims || {})
        .filter(([id]) => id !== other && id !== "session")
        .map(([id, label]) => ({ value: id, name: String(label) }));
      if (name === "cols") items.unshift({ value: "", name: t("不拆分（单维度效率表）") });
      return {
        placeholder: t("搜索维度"),
        current: cur || "",
        items,
        pick: (v: string) => ({ [name]: v, cell: null }),
      };
    }
    if (name === "metric") {
      return {
        placeholder: t("搜索指标"),
        current: d.metric || "cost",
        items: METRICS.map(([id, label]) => ({ value: id, name: t(label) })),
        pick: (v: string) => ({ metric: v }),
      };
    }
    if (name === "aiModel") {
      const models: string[] = aiModels?.length ? aiModels : d.models || state.aiMeta?.models || [];
      return {
        placeholder: t("搜索 magpie 模型"),
        current: aiModel || d.model || state.aiMeta?.model || "",
        items: models.filter(Boolean).map((id) => ({ value: String(id), name: String(id) })),
        pick: null,
      };
    }
    if (name === "aiThreads") {
      const list = Array.isArray(aiThreads) ? aiThreads : d.threads || [];
      return {
        placeholder: t("搜索历史对话"),
        current: activeThreadId || "",
        items: list.map((x: any) => ({ value: x.id, name: `${x.running ? "⏳ " : ""}${x.title}`, sub: x.at || "" })),
        pick: (v: string) => ({ view: "ai", thread: v, showPacket: null }),
      };
    }
    if (name === "more") {
      const more = (VIEW_FILTERS[state.view] || VIEW_FILTERS.overview).more;
      const items: PickerItem[] = more.map((k) => ({
        value: k,
        name: dimLabel(k),
        sub: f[k] ? (lists[k] || []).find((x: any) => x.id === f[k])?.name || f[k] : "",
      }));
      return { placeholder: t("选择筛选维度"), current: "", items, pick: null };
    }
    const items: PickerItem[] = [
      { value: "", name: t("全部{dim}", { dim: dimLabel(name) }) },
      ...(lists[name] || []).map((x: any) => ({ value: x.id, name: x.name, sub: x.extra || "" })),
    ];
    return {
      placeholder: t("搜索{dim}", { dim: dimLabel(name) }),
      current: f[name] || "",
      items,
      pick: (v: string) => ({ [name]: v || null, open: null, cell: null, group: null }),
    };
  }, [name, state, aiModel, aiModels, aiThreads, activeThreadId]);

  const [query, setQuery] = useState("");
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q
      ? spec.items.filter((x) => x.name.toLowerCase().includes(q) || (x.sub || "").toLowerCase().includes(q))
      : spec.items;
  }, [query, spec.items]);

  const [active, setActive] = useState(() =>
    Math.max(
      0,
      spec.items.findIndex((x) => x.value === spec.current),
    ),
  );
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);

  useEffect(() => {
    setQuery("");
    setActive(
      Math.max(
        0,
        spec.items.findIndex((x) => x.value === spec.current),
      ),
    );
    const coarse = window.matchMedia?.("(pointer: coarse)").matches || window.innerWidth <= 680;
    if (!coarse) {
      try {
        inputRef.current?.focus({ preventScroll: true });
      } catch {
        inputRef.current?.focus();
      }
    }
  }, [name]);

  const commit = (idx: number) => {
    const item = shown[idx];
    if (!item) return;
    if (name === "more") {
      onSwitchPicker(item.value);
      return;
    }
    onClose();
    if (name === "aiModel") {
      onPickAiModel(item.value);
      return;
    }
    if (name === "aiThreads" && onPickAiThread) {
      onPickAiThread(item.value);
      return;
    }
    if (spec.pick) onGo(spec.pick(item.value));
  };

  const width = name === "model" || name === "account" || name === "aiModel" || name === "aiThreads" ? 360 : 300;
  const style = popStyle(anchor.rect, width, name === "aiModel");

  return (
    <div className="pop" style={style} onMouseDown={(e) => e.stopPropagation()}>
      <div className="search">
        <SearchIcon />
        <input
          ref={inputRef}
          placeholder={spec.placeholder}
          autoComplete="off"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              onClose();
            } else if (e.key === "ArrowDown") {
              e.preventDefault();
              const next = Math.min(shown.length - 1, active + 1);
              setActive(next);
              listRef.current?.querySelector(`li[data-i="${next}"]`)?.scrollIntoView({ block: "nearest" });
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              const next = Math.max(0, active - 1);
              setActive(next);
              listRef.current?.querySelector(`li[data-i="${next}"]`)?.scrollIntoView({ block: "nearest" });
            } else if (e.key === "Enter") {
              e.preventDefault();
              commit(active);
            }
          }}
        />
      </div>
      <ul className="opts" role="listbox" ref={listRef}>
        {shown.length === 0 ? (
          <li className="empty">{t("没有匹配项")}</li>
        ) : (
          shown.map((x, i) => (
            <li
              key={`${x.value}|${i}`}
              role="option"
              aria-selected={x.value === spec.current}
              data-i={i}
              className={i === active ? "sel" : ""}
              onMouseEnter={() => setActive(i)}
              onClick={() => commit(i)}
            >
              <span className="check">{x.value === spec.current && <CheckIcon />}</span>
              <span className="name">{x.name}</span>
              {x.sub && <span className="n">{x.sub}</span>}
              {name === "aiThreads" && (
                <button
                  type="button"
                  className="pop-del"
                  title={t("删除此对话")}
                  onClick={(e) => {
                    e.stopPropagation();
                    onClose();
                    onDeleteThread(x.value);
                  }}
                >
                  ×
                </button>
              )}
            </li>
          ))
        )}
      </ul>
    </div>
  );
}

/* ------------------------------ 自定义日期范围日历 ------------------------------ */

export function CalendarPop({
  anchor,
  state,
  onClose,
  onGo,
}: {
  anchor: PopAnchor;
  state: any;
  onClose: () => void;
  onGo: (changes: Record<string, any>) => void;
}) {
  const f = state.filter || {};
  const today = useMemo(() => dayKey(new Date()), []);
  const costOf = useMemo(() => {
    const m = new Map<string, any>();
    for (const d of state.lists?.days || []) m.set(d.date, d);
    return m;
  }, [state.lists?.days]);

  const [start, setStart] = useState<string | null>(null);
  const [shown, setShown] = useState<Date>(() => {
    const base = new Date(`${f.range === "custom" && f.to ? f.to : today}T12:00:00`);
    return new Date(base.getFullYear(), base.getMonth(), 1, 12);
  });
  const [hoursInput, setHoursInput] = useState(f.range === "hours" ? String(f.hours || "") : "");
  const [hoursInvalid, setHoursInvalid] = useState(false);
  const [fromAt, setFromAt] = useState(f.fromAt || "");
  const [toAt, setToAt] = useState(f.toAt || "");
  const [fromInvalid, setFromInvalid] = useState(false);
  const [toInvalid, setToInvalid] = useState(false);

  const now = useMemo(() => {
    const d = new Date();
    d.setHours(12, 0, 0, 0);
    return d;
  }, []);
  const back = (n: number) => {
    const d = new Date(now);
    d.setDate(d.getDate() - n);
    return dayKey(d);
  };
  const quicks: [string, string, string][] = [
    [t("昨天"), back(1), back(1)],
    [t("本月"), dayKey(new Date(now.getFullYear(), now.getMonth(), 1, 12)), today],
    [
      t("上月"),
      dayKey(new Date(now.getFullYear(), now.getMonth() - 1, 1, 12)),
      dayKey(new Date(now.getFullYear(), now.getMonth(), 0, 12)),
    ],
    [t("近 90 天"), back(89), today],
  ];

  const parseTime = (raw: string, isEnd: boolean): string | null => {
    const v = raw.trim();
    if (!v || (isEnd && v === "24:00")) return "";
    return /^([01]\d|2[0-3]):[0-5]\d$/.test(v) ? v : null;
  };

  const choose = (a: string, b: string, forceClearTimes = false) => {
    const x = forceClearTimes ? "" : parseTime(fromAt, false);
    const z = forceClearTimes ? "" : parseTime(toAt, true);
    setFromInvalid(x === null);
    setToInvalid(z === null);
    if (x === null || z === null) return false;
    if (a === b && x && z && x >= z) {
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

  const en = currentLang() === "en";
  const monthTitle = en
    ? new Intl.DateTimeFormat(localeTag(), { year: "numeric", month: "long" }).format(shown)
    : `${shown.getFullYear()} 年 ${shown.getMonth() + 1} 月`;
  // 2024-01-01 is a Monday; the grid starts weeks on Monday.
  const weekdays = en
    ? Array.from({ length: 7 }, (_, i) =>
        new Intl.DateTimeFormat(localeTag(), { weekday: "narrow" }).format(new Date(2024, 0, 1 + i)),
      )
    : "一二三四五六日".split("");
  const [hoursBefore, hoursAfter] = t("最近{hours}小时").split("{hours}");

  const nextMonthDisabled = dayKey(new Date(shown.getFullYear(), shown.getMonth() + 1, 1, 12)) > today;
  const lo = start || (f.range === "custom" ? f.from : null);
  const hi = !start && f.range === "custom" ? f.to : null;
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
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose();
      }}
    >
      <div className="pm-head">{start ? t("再选结束日期") : t("先选开始日期，再选结束日期")}</div>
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
        <span className="rm-dash">{t("回车确定")}</span>
      </label>

      <div className="rm-quick">
        {quicks.map(([label, a, b]) => {
          const isOn = f.range === "custom" && f.from === a && f.to === b && !f.fromAt && !f.toAt;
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
          aria-label={t("上个月")}
          onClick={() => setShown(new Date(shown.getFullYear(), shown.getMonth() - 1, 1, 12))}
        >
          <ArrowLeftIcon />
        </button>
        <span className="rm-month">{monthTitle}</span>
        <button
          type="button"
          className="rm-step"
          aria-label={t("下个月")}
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
              title={c ? `${fmtMoney(c.cost)} · ${t("{n} 次", { n: fmtCount(c.calls) })}` : undefined}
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

      <div className="rm-times">
        <ClockIcon />
        <input
          className="rm-time"
          maxLength={5}
          placeholder="00:00"
          aria-label={t("开始时刻")}
          aria-invalid={fromInvalid || undefined}
          value={fromAt}
          onChange={(e) => {
            setFromAt(e.target.value);
            setFromInvalid(false);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && f.range === "custom" && !start) {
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
          aria-label={t("结束时刻")}
          aria-invalid={toInvalid || undefined}
          value={toAt}
          onChange={(e) => {
            setToAt(e.target.value);
            setToInvalid(false);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && f.range === "custom" && !start) {
              e.preventDefault();
              choose(f.from, f.to);
            }
          }}
        />
      </div>
    </div>
  );
}

/* ------------------------------ 剪贴板降级弹窗 ------------------------------ */

export function CopyFallbackPop({ text, rect, onClose }: { text: string; rect: DOMRect; onClose: () => void }) {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, [text]);

  return (
    <div
      className="pop"
      style={popStyle(rect, 520, false)}
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose();
      }}
    >
      <div className="hint">{t("浏览器不允许插件页写剪贴板，全选下面的内容后复制")}</div>
      <textarea ref={ref} className="export" readOnly value={text} />
    </div>
  );
}

/* ------------------------------ 各视图独立筛选条 ------------------------------ */

export function ViewBar({
  view,
  state,
  hasPrevRange,
  hideRange = false,
  extra,
  right,
  onGo,
  onOpenPicker,
  onRangeBack,
}: {
  view: string;
  state: any;
  hasPrevRange: boolean;
  hideRange?: boolean;
  extra?: React.ReactNode;
  right?: React.ReactNode;
  onGo: (changes: Record<string, any>) => void;
  onOpenPicker: (name: string, btn: HTMLElement) => void;
  onRangeBack: () => void;
}) {
  const f = state.filter || {};
  const lists = state.lists || {};
  const own = VIEW_FILTERS[view] || VIEW_FILTERS.overview;
  const nameOf = (name: string) => {
    if (name === "session") {
      return f.session ? String(f.session).slice(0, 8) : "";
    }
    return (lists[name] || []).find((x: any) => x.id === f[name])?.name || f[name];
  };
  const rest = FILTERS.filter((k) => !own.pick.includes(k));
  const filtered = FILTERS.some((k) => f[k]);
  const custom = ["custom", "hours"].includes(f.range);

  return (
    <div className="usage-head view-bar">
      {!hideRange && (
        <>
          <SegGroup
            items={PERIODS.map(([id, label]): [string, string] => [id, t(label)])}
            current={custom ? "" : f.range || "today"}
            onSelect={(id) =>
              onGo({
                period: id,
                day: null,
                from: null,
                to: null,
                fromAt: null,
                toAt: null,
                hours: null,
                group: null,
                page: null,
              })
            }
          />
          <button
            type="button"
            className={`filter-btn is-custom${custom ? " on" : ""}`}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => onOpenPicker("calendar", e.currentTarget)}
          >
            {custom ? fmtRangeName(f) : t("自定义")}
            <ChevronIcon />
          </button>
          {hasPrevRange && (
            <button type="button" className="filter-btn" onClick={onRangeBack}>
              {t("← 返回上一范围")}
            </button>
          )}
          <i className="sep" />
        </>
      )}
      {extra}
      {own.pick.map((name) => {
        const active = Boolean(f[name]);
        return (
          <button
            key={name}
            type="button"
            className={`filter-btn${active ? " on" : ""}`}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => onOpenPicker(name, e.currentTarget)}
          >
            {active ? (
              <>
                <span className="filter-k">{dimLabel(name)}</span>
                <span>{nameOf(name)}</span>
                <span
                  role="button"
                  tabIndex={0}
                  className="filter-clear-x"
                  title={t("清除{dim}筛选", { dim: dimLabel(name) })}
                  onClick={(e) => {
                    e.stopPropagation();
                    onGo({ [name]: null });
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      e.stopPropagation();
                      onGo({ [name]: null });
                    }
                  }}
                >
                  ×
                </span>
              </>
            ) : (
              <>
                {dimLabel(name)}
                <ChevronIcon />
              </>
            )}
          </button>
        );
      })}
      {rest.map((name) =>
        f[name] ? (
          <span key={name} className="chip">
            {t("{dim}：{value}", { dim: dimLabel(name), value: nameOf(name) })}
            <button type="button" className="x" title={t("去掉此筛选")} onClick={() => onGo({ [name]: null })}>
              ×
            </button>
          </span>
        ) : null,
      )}
      {own.more.length > 0 && (
        <button
          type="button"
          className="filter-btn"
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => onOpenPicker("more", e.currentTarget)}
        >
          {t("更多")}
          <ChevronIcon />
        </button>
      )}
      {filtered && (
        <button
          type="button"
          className="filter-btn"
          style={{ color: "var(--red)" }}
          onClick={() =>
            onGo({
              ...Object.fromEntries(FILTERS.map((x) => [x, null])),
              open: null,
              cell: null,
              group: null,
            })
          }
        >
          {t("重置")}
        </button>
      )}
      {right && <div className="view-actions">{right}</div>}
    </div>
  );
}
