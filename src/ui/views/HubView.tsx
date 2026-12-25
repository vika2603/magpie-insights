// Overview: how everything is now and where to look, at summary depth. What needs the reader comes first, then what
// runs right now, then a panel for each view with its headline for the range or for now, each leading into its view,
// and the recent events. The service sends the figures whole (src/shared/hub.ts); src/shared/hubText.ts words the
// items and events and says where each leads. The panels are the AI dashboard's: Card on a grid of spans (rowSpans)
// with ChartBody for the figures, the trend and the bars.
import type React from "react";
import { type CSSProperties, useState, useSyncExternalStore } from "react";
import { CAUSES, countsText } from "../../shared/causes";
import { FILTERS } from "../../shared/constants";
import { filterValueOf, formatFilterValue } from "../../shared/filters";
import type { HubAway, HubData, HubEvent, HubHealth, HubNow, NeedItem, PanelBar, PanelLoad } from "../../shared/hub";
import {
  answeredByOtherText,
  CHECKUP_PROMPT,
  type EventLink,
  eventLink,
  eventText,
  type HubLink,
  hubWho,
  needLink,
  needText,
} from "../../shared/hubText";
import { t } from "../../shared/i18n";
import { needsDanger, threadNeeds } from "../../shared/needs";
import type { AiThreadSummary, FilterState, LoadedPage, VisualChart, VisualDataPoint } from "../../shared/types";
import { usualRangeText } from "../../shared/usualText";
import { accountLabel, accountTip, pageNames } from "../accountNames";
import { ChartBody, useChartHover } from "../components/ChartView";
import { TabIcon } from "../components/Controls";
import { rowSpans } from "../components/DashboardView";
import { AlertIcon, CheckIcon, ClockIcon, CloseIcon, SparkleIcon } from "../components/Icons";
import { Card } from "../components/Primitives";
import { ANSWERED_BY_OTHER } from "../constants";
import {
  fmtAgo,
  fmtChange,
  fmtClock,
  fmtCompact,
  fmtCount,
  fmtMoney,
  fmtPct,
  fmtRangeName,
  magpieDate,
  periodName,
  quotaWindowName,
} from "../format";
import type { LocalUi, UrlChanges } from "../urlState";

/** Items the needs-you strip shows before "n more". */
const FIRST_NEEDS = 3;
/** Requests without a session ID are named in the Sessions panel past this share of the range's cost. */
const NO_SESSION_SHARE = 0.05;

const NARROW = "(max-width: 720px)";
const watchNarrow = (onChange: () => void) => {
  const query = window.matchMedia(NARROW);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
};
const isNarrow = () => window.matchMedia(NARROW).matches;

export interface HubViewProps {
  state: LoadedPage<"overview">;
  /** The AI threads, whose cards waiting for the reader join what needs them. */
  threads: readonly AiThreadSummary[];
  /** The page stopped asking again for magpie's reads still loading; the version poll brings them. */
  slow: boolean;
  /** Whether the needs-you strip shows every item (URL `nm`). */
  needsAll: boolean;
  onUi: (patch: Partial<LocalUi>) => void;
  onGo: (changes: UrlChanges) => void;
  /** Puts a prompt in the AI dock without sending it. */
  onFillAi: (prompt: string) => void;
  onOpenSettings: () => void;
  onRefresh: () => void;
}

/** The page changes a link of the hub makes: a filter's value written as the filters take it, a range in place of any other. */
function linkChanges(link: EventLink): UrlChanges {
  const out: UrlChanges = link.period ? { ...TODAY } : {};
  for (const [k, v] of Object.entries(link))
    out[k] = (FILTERS as readonly string[]).includes(k) ? formatFilterValue([v].flat()) : String(v);
  return out;
}

/** Today as the range, in place of any other. */
const TODAY: UrlChanges = { period: "today", from: null, to: null, fromAt: null, toAt: null, hours: null, day: null };

/**
 * Whether the range ended before today. Accounts then counts an account's failed tries in the range's last hour, not
 * the hour before now that the hub's items read, so an account item opens Accounts for today.
 */
function rangeEnded(f: FilterState | undefined): boolean {
  if (f?.range === "yesterday") return true;
  return f?.range === "custom" && Boolean(f.to) && String(f.to) < magpieDate();
}

/** "08:12" for a time today, "Yesterday 20:53", else "12-03 13:18", in the reader's zone as fmtClock writes it. */
function stampOf(iso: string | null | undefined, now = Date.now()): string {
  const full = fmtClock(iso);
  if (!full) return "";
  const day = (ms: number) => fmtClock(new Date(ms).toISOString()).slice(0, 5);
  if (full.startsWith(day(now))) return full.slice(6);
  if (full.startsWith(day(now - 86400000))) return `${t("Yesterday")} ${full.slice(6)}`;
  return full;
}

/** A gateway key limit's period inside a sentence: "weekly", "total". */
function limitPeriod(p: string): string {
  const words: Record<string, string> = {
    day: t("daily@@key limit period"),
    week: t("weekly@@key limit period"),
    month: t("monthly@@key limit period"),
    total: t("total@@key limit period"),
  };
  return words[p] || p;
}

/** How the page words the items and events: accounts by alias, magpie's names in the page's language. */
const textOptions = () => ({
  names: pageNames(),
  windowName: quotaWindowName,
  periodName: limitPeriod,
  clock: (iso: string | null | undefined) => stampOf(iso),
});

/** A failure rate, which a single failure among many requests leaves above nothing. */
function rateText(rate: number | null): string {
  if (rate !== null && rate > 0 && rate < 0.00005) return "<0.01%";
  return fmtPct(rate, 2);
}

/** A previous period's name inside a sentence: the service writes it to start one. */
const inSentence = (label: string): string => label.charAt(0).toLowerCase() + label.slice(1);

const point = (p: Partial<VisualDataPoint> & { label: string }): VisualDataPoint => ({
  value: null,
  pct: null,
  elapsedPct: null,
  valueText: "",
  sub: "",
  tone: "default",
  ...p,
});

const chartOf = (kind: VisualChart["kind"], title: string, items: VisualDataPoint[], unit = ""): VisualChart => ({
  kind,
  title,
  subtitle: "",
  unit,
  items,
});

export function HubView({
  state,
  threads,
  slow,
  needsAll,
  onUi,
  onGo,
  onFillAi,
  onOpenSettings,
  onRefresh,
}: HubViewProps) {
  const d = state.data;
  const narrow = useSyncExternalStore(watchNarrow, isNarrow, () => false);
  const go = (link: EventLink) => onGo(linkChanges(link));
  const range = fmtRangeName(state.filter);
  const needs = [...d.needs, ...threadNeeds(threads)];
  const ended = rangeEnded(state.filter);

  // Beside the events, the panels take a grid of two: Usage the whole width, the others one column each.
  const panels: { node: React.ReactNode; span: number }[] = [
    { node: <UsagePanel key="usage" data={d} range={range} narrow={narrow} onGo={onGo} />, span: 2 },
    { node: <AccountsPanel key="accounts" data={d} slow={slow} go={go} onGo={onGo} />, span: 1 },
    { node: <FailuresPanel key="failures" data={d} range={range} onGo={onGo} />, span: 1 },
    { node: <SessionsPanel key="sessions" data={d} range={range} onGo={onGo} />, span: 1 },
    {
      node: <KeysPanel key="keys" data={d} slow={slow} go={go} onGo={onGo} onOpenSettings={onOpenSettings} />,
      span: 1,
    },
  ];
  const spans = rowSpans(
    panels.map((p) => p.span),
    2,
  );

  return (
    <div className="hub">
      <HealthLine health={d.health} onRefresh={onRefresh} />
      <NeedsStrip
        items={needs}
        load={d.needsLoad}
        all={needsAll}
        ended={ended}
        onUi={onUi}
        go={go}
        onGo={onGo}
        onFillAi={onFillAi}
      />
      <NowLine now={d.now} onGo={onGo} />
      {d.away && <AwayLine away={d.away} onGo={onGo} onFillAi={onFillAi} />}
      <div className="hub-grid">
        <div className="hub-main">
          {panels.map((p, i) => (
            <div key={i} className="hub-cell" style={{ "--span-2": spans[i] } as CSSProperties}>
              {p.node}
            </div>
          ))}
        </div>
        <EventsPanel events={d.events} go={go} onGo={onGo} />
      </div>
    </div>
  );
}

/* ------------------------------ Health, needs and right now ------------------------------ */

/** Only when something is wrong: magpie unreadable, or the records behind. */
function HealthLine({ health: h, onRefresh }: { health: HubHealth; onRefresh: () => void }) {
  if (h.magpie.ok && h.behindMin === null) return null;
  return (
    <>
      {!h.magpie.ok && (
        <div className="hub-health danger" role="alert">
          <AlertIcon />
          <span className="hub-health-text">
            {t("Can't reach magpie: {error}. The figures below are from {time}.", {
              error: h.magpie.error,
              time: stampOf(h.magpie.since),
            })}
          </span>
          <button type="button" className="text action" onClick={onRefresh}>
            {t("Retry")}
          </button>
        </div>
      )}
      {h.behindMin !== null && (
        <div className="hub-health warn" role="status">
          <ClockIcon />
          <span className="hub-health-text">{t("Records are {n} min behind", { n: h.behindMin })}</span>
        </div>
      )}
    </>
  );
}

function NeedIcon({ x }: { x: NeedItem }) {
  if (x.kind === "aiCards") return <SparkleIcon size={13} />;
  if (x.kind === "runsOut" || x.kind === "keyRunsOut" || x.kind === "cooling") return <ClockIcon />;
  return <AlertIcon size={13} />;
}

/** An item in a line: who, what and when; a Failures item says whether it is still happening. */
function NeedText({ x }: { x: NeedItem }) {
  if (x.kind !== "cause") return <>{needText(x, textOptions())}</>;
  return (
    <>
      {hubWho(x.scope, pageNames(), x.model)} {x.cause ? t(CAUSES[x.cause].short) : ""}{" "}
      {x.ongoing ? (
        <span className="hub-live">
          <i className="dot" />
          {t("Still happening")}
        </span>
      ) : (
        <span className="hub-when">{t("Last {ago}", { ago: fmtAgo(x.last) })}</span>
      )}
    </>
  );
}

function NeedsStrip({
  items,
  load,
  all,
  ended,
  onUi,
  go,
  onGo,
  onFillAi,
}: {
  items: NeedItem[];
  load: PanelLoad;
  all: boolean;
  ended: boolean;
  onUi: (patch: Partial<LocalUi>) => void;
  go: (link: HubLink) => void;
  onGo: (changes: UrlChanges) => void;
  onFillAi: (prompt: string) => void;
}) {
  const n = items.length;
  const loading = load === "loading";
  if (!n && !loading)
    return (
      <section className="hub-needs quiet" aria-label={t("Nothing needs you right now")}>
        <span className="hub-ok">
          <CheckIcon />
        </span>
        <b>{t("Nothing needs you right now")}</b>
        {/* Without the accounts' or keys' states the page cannot say they are fine. */}
        {load === "ok" && (
          <span className="hub-quiet-sub">{t("Accounts and gateway keys are fine, and no AI change is waiting.")}</span>
        )}
        <span className="grow" />
        <button type="button" className="text hub-link hub-ask" onClick={() => onFillAi(t(CHECKUP_PROMPT))}>
          {t("Ask AI for a checkup ›")}
        </button>
      </section>
    );
  const head = t("{n} {n:thing needs|things need} you now", { n });
  const shown = all ? items : items.slice(0, FIRST_NEEDS);
  const open = (x: NeedItem) => {
    const link = needLink(x);
    if (ended && x.scope.kind === "account" && link.view === "accounts") onGo({ ...linkChanges(link), ...TODAY });
    else go(link);
  };
  // Tinted by the most urgent item; untinted while only the accounts are awaited.
  let tint = "";
  if (n) tint = needsDanger(items) ? " danger" : " warn";
  return (
    <section
      className={`hub-needs${tint}${loading ? " loading" : ""}`}
      aria-label={n ? head : t("Reading account states…")}
    >
      {/* The note on the accounts still being read sits by the count, so the items keep their room as they come. */}
      <div className="hub-needs-head">
        {n > 0 && <b>{head}</b>}
        {n > FIRST_NEEDS && (
          <button type="button" className="text hub-more" aria-expanded={all} onClick={() => onUi({ needsAll: !all })}>
            {all ? t("Show fewer ▴") : t("{n} more ▾", { n: n - FIRST_NEEDS })}
          </button>
        )}
        {loading && <span className="hub-needs-wait">{t("Reading account states…")}</span>}
      </div>
      <ul className="hub-needs-items">
        {shown.map((x) => (
          <li key={x.id}>
            <button
              type="button"
              className={`hub-need ${x.level}`}
              onClick={() => open(x)}
              title={needText(x, textOptions())}
            >
              <span className={`hub-need-icon ${x.level}`}>
                <NeedIcon x={x} />
              </span>
              <span className="hub-need-text">
                <NeedText x={x} />
              </span>
              <span className="hub-go" aria-hidden="true">
                ›
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Requests in flight, sessions active and the rate now, whatever the range; it opens the live requests. */
function NowLine({ now: n, onGo }: { now: HubNow; onGo: (changes: UrlChanges) => void }) {
  const quiet = n.inFlight === 0 && Boolean(n.lastAt);
  const rate = n.perMin >= 10 ? Math.round(n.perMin) : Math.round(n.perMin * 10) / 10;
  const text = quiet
    ? t("Nothing in flight · last request {ago}", { ago: fmtAgo(n.lastAt) })
    : t("{n} {n:request|requests} in flight · {s} active {s:session|sessions} · ≈ {r} requests/min", {
        n: n.inFlight === null ? "—" : fmtCount(n.inFlight),
        s: fmtCount(n.activeSessions),
        r: rate,
      });
  return (
    <button type="button" className="hub-now" onClick={() => onGo({ view: "requests", mode: "live" })}>
      <i className={quiet ? "hub-dot" : "live-pulse"} />
      <span className="hub-now-text">{text}</span>
      <span className="hub-go" aria-hidden="true">
        ›
      </span>
    </button>
  );
}

/** The `since` of the line the reader closed, kept while the page is. */
let closedAway = "";

/** What happened since the page was last open: its figures open Usage over that time, and the AI can be asked for more. */
function AwayLine({
  away: a,
  onGo,
  onFillAi,
}: {
  away: HubAway;
  onGo: (changes: UrlChanges) => void;
  onFillAi: (prompt: string) => void;
}) {
  const [closed, setClosed] = useState(closedAway);
  if (closed === a.since) return null;
  const time = stampOf(a.since);
  const parts = [
    t("{n} {n:request|requests}", { n: fmtCount(a.requests) }),
    fmtMoney(a.cost),
    a.failed ? t("{n} failed", { n: fmtCount(a.failed) }) : "",
    a.blocked ? t("{n} blocked", { n: fmtCount(a.blocked) }) : "",
    a.events ? t("{n} {n:event|events}", { n: fmtCount(a.events) }) : "",
  ].filter(Boolean);
  return (
    <div className="hub-away">
      <button type="button" className="hub-now" onClick={() => onGo({ ...TODAY, ...a.range, view: "usage" })}>
        <span className="hub-now-text">
          {t("Since you last looked, {time}: {figures}", { time, figures: parts.join(" · ") })}
        </span>
        <span className="hub-go" aria-hidden="true">
          ›
        </span>
      </button>
      <button
        type="button"
        className="text hub-link"
        onClick={() =>
          onFillAi(
            t(
              "What happened in magpie since {time}? Say first what needs me now; then what differs from the time before in requests, cost and failures, and why; and what changed in the configuration.",
              { time },
            ),
          )
        }
      >
        <SparkleIcon size={12} />
        {t("Ask what happened")}
      </button>
      <button
        type="button"
        className="text icon-btn"
        aria-label={t("Close")}
        title={t("Close")}
        onClick={() => {
          closedAway = a.since;
          setClosed(a.since);
        }}
      >
        <CloseIcon />
      </button>
    </div>
  );
}

/* ------------------------------ Panels ------------------------------ */

/** A panel: its view's icon, title and scope in a head that opens the view, and a headline with a little detail. */
function Panel({
  icon,
  title,
  tag,
  onOpen,
  note,
  action,
  className = "",
  children,
}: {
  icon: React.ReactNode;
  title: string;
  /** "Now", or the range's name. */
  tag?: string;
  /** Opens where the panel's figures come from; without it the head is plain. */
  onOpen?: () => void;
  /** A note at the head's end. */
  note?: string;
  /** A link at the end of a plain head. */
  action?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}) {
  const inner = (
    <>
      <span className="hub-icon">{icon}</span>
      <b>{title}</b>
      {tag && <span className="hub-tag">{tag}</span>}
      <span className="grow" />
      {note && (
        <span className="hub-note" title={note}>
          {note}
        </span>
      )}
    </>
  );
  return (
    <Card
      className={`ai-dash-panel hub-panel${className ? ` ${className}` : ""}`}
      head={
        onOpen ? (
          <button type="button" className="hub-head" onClick={onOpen}>
            {inner}
            <span className="hub-go" aria-hidden="true">
              ›
            </span>
          </button>
        ) : (
          <div className="hub-head plain">
            {inner}
            {action}
          </div>
        )
      }
    >
      {children}
    </Card>
  );
}

function UsagePanel({
  data: d,
  range,
  narrow,
  onGo,
}: {
  data: HubData;
  range: string;
  narrow: boolean;
  onGo: (changes: UrlChanges) => void;
}) {
  const u = d.usage;
  const p = u.prev;
  const change = (now: number, before: number | undefined) => (before ? fmtChange(now / before - 1) : "");
  const vs = p ? t("vs {period}", { period: inSentence(p.label) }) : "";
  const costChange = change(u.kpi.cost, p?.cost);
  const figures = chartOf("kpis", t("Usage"), [
    point({ label: t("Estimated cost"), valueText: fmtMoney(u.kpi.cost), sub: costChange && `${costChange} ${vs}` }),
    point({ label: t("Requests"), valueText: fmtCount(u.kpi.calls), sub: change(u.kpi.calls, p?.calls) }),
    point({ label: t("Tokens"), valueText: fmtCompact(u.kpi.tokens), sub: change(u.kpi.tokens, p?.tokens) }),
  ]);
  const hourly = u.bucket === "hour";
  // The head's note is the month, or the bar under the pointer.
  const trend: VisualChart = {
    ...chartOf(
      "trend",
      hourly ? t("Cost by hour") : t("Cost by day"),
      u.trend.map((b) => point({ label: hourly ? b.time.slice(11, 16) : b.time.slice(5, 10), value: b.cost })),
      "usd",
    ),
    subtitle: t("This month {spent} · Month-end ≈ {cost}", {
      spent: fmtMoney(u.month.spent),
      cost: u.month.range ? usualRangeText("cost", u.month.range) : fmtMoney(u.month.projected),
    }),
  };
  const { hoverIdx, setHoverIdx, note } = useChartHover(trend);
  return (
    <Panel
      icon={<TabIcon id="usage" />}
      title={t("Usage")}
      tag={range}
      className="hub-usage"
      note={note}
      onOpen={() => onGo({ view: "usage" })}
    >
      <ChartBody chart={figures} hoverIdx={null} onHover={() => {}} />
      {u.kpi.calls ? (
        <ChartBody chart={trend} hoverIdx={hoverIdx} onHover={setHoverIdx} height={narrow ? 72 : 96} />
      ) : (
        <div className="hub-line hub-usage-empty">{t("No requests in this time range")}</div>
      )}
      {u.kpi.unpriced > 0 && (
        <div className="hub-line warn">
          {t("{n} unpriced {n:request|requests} not counted", { n: fmtCount(u.kpi.unpriced) })}
        </div>
      )}
    </Panel>
  );
}

/**
 * A panel's part that magpie has not given yet: its place at its final height, or, when magpie could not be read,
 * `failed` and the error `detail`.
 */
function NotYet({
  load,
  slow,
  failed,
  detail = "",
}: {
  load: PanelLoad;
  slow: boolean;
  failed: string;
  detail?: string;
}) {
  if (load === "unavailable")
    return (
      <div className="hub-body">
        <div className="hub-line bad">{failed}</div>
        {detail && <div className="hub-line hub-error">{detail}</div>}
      </div>
    );
  return (
    <div className="hub-body" aria-busy="true">
      {slow ? (
        <div className="hub-line">{t("magpie is slow to answer; this updates by itself")}</div>
      ) : (
        <>
          <span className="skeleton hub-sk-big" />
          <span className="skeleton hub-sk-line" />
        </>
      )}
      <div className="hub-bars">
        {[0, 1, 2].map((i) => (
          <span key={i} className={`hub-sk-bar${slow ? "" : " skeleton"}`} />
        ))}
      </div>
    </div>
  );
}

/** Up to three bars, each opening its account's or key's row. */
function Bars({ bars, kind, go }: { bars: PanelBar[]; kind: "account" | "key"; go: (link: HubLink) => void }) {
  return (
    <div className="hub-bars">
      {bars.map((b) => {
        const label = kind === "account" ? accountLabel(b.id, b.name) : b.name;
        const reset = b.resetsAt && b.window !== "total" ? t("Resets {time}", { time: stampOf(b.resetsAt) }) : "";
        let sub: string;
        if (kind === "account") sub = [quotaWindowName(b.window), reset].filter(Boolean).join(" · ");
        else {
          const a = b.amount;
          const amount = a
            ? `${a.tokens ? fmtCompact(a.used) : fmtMoney(a.used)}/${a.tokens ? fmtCompact(a.limit) : fmtMoney(a.limit)}`
            : "";
          sub = [periodName(b.window), amount].filter(Boolean).join(" · ");
        }
        const chart = chartOf("progress", label, [
          point({
            label,
            value: b.used,
            pct: Math.min(100, Math.max(0, b.used)),
            valueText: `${Math.round(b.used)}%`,
            sub,
            tone: b.status === "ok" ? "default" : b.status,
          }),
        ]);
        const title =
          kind === "account"
            ? `${b.provider ? `${b.provider} · ` : ""}${accountTip(b.id, b.name)} · ${sub}`
            : `${b.name} · ${sub}`;
        return (
          <button
            key={`${b.id}|${b.window}`}
            type="button"
            className="hub-bar"
            title={title}
            onClick={() => go({ view: "accounts", row: `${kind === "key" ? "k" : "a"}:${b.id}` })}
          >
            <ChartBody chart={chart} hoverIdx={null} onHover={() => {}} />
          </button>
        );
      })}
    </div>
  );
}

function AccountsPanel({
  data: d,
  slow,
  go,
  onGo,
}: {
  data: HubData;
  slow: boolean;
  go: (link: HubLink) => void;
  onGo: (changes: UrlChanges) => void;
}) {
  const a = d.accounts;
  let body: React.ReactNode;
  if (a.load === "loading" || a.load === "unavailable")
    body = <NotYet load={a.load} slow={slow} failed={t("Can't read magpie's account data")} detail={a.error} />;
  else {
    const line = [t("{on} on · {off} off", { on: a.on, off: a.off })];
    if (a.cooling) line.push(t("{n} cooling down", { n: a.cooling }));
    body = (
      <div className="hub-body">
        {a.attention > 0 ? (
          <div className="hub-big bad">
            <i className="dot" />
            {t("{n} {n:account needs|accounts need} attention", { n: a.attention })}
          </div>
        ) : (
          <div className="hub-big">
            <span className="hub-ok">
              <CheckIcon />
            </span>
            {t("All {n} {n:account is|accounts are} fine", { n: a.on })}
          </div>
        )}
        <div className="hub-line">{line.join(" · ")}</div>
        <Bars bars={a.bars} kind="account" go={go} />
      </div>
    );
  }
  return (
    <Panel
      icon={<TabIcon id="accounts" />}
      title={t("Accounts")}
      tag={t("Now")}
      className="hub-now-panel"
      onOpen={() => onGo({ view: "accounts" })}
    >
      {body}
    </Panel>
  );
}

function KeysPanel({
  data: d,
  slow,
  go,
  onGo,
  onOpenSettings,
}: {
  data: HubData;
  slow: boolean;
  go: (link: HubLink) => void;
  onGo: (changes: UrlChanges) => void;
  onOpenSettings: () => void;
}) {
  const k = d.keys;
  const tightest = k.bars[0]?.id;
  let body: React.ReactNode;
  if (k.load === "noAdmin")
    body = (
      <div className="hub-body">
        <button type="button" className="text hub-link hub-wrap" onClick={onOpenSettings}>
          {t("Add an admin key to see each key's limits ›")}
        </button>
      </div>
    );
  else if (k.load !== "ok")
    body = (
      <NotYet load={k.load} slow={slow} failed={t("Can't read gateway keys: {error}", { error: k.error || "" })} />
    );
  else {
    let headline: string;
    if (k.near > 0) headline = t("{n} {n:key near its limit|keys near their limit}", { n: k.near });
    else if (!k.limited) headline = t("No key has a limit");
    else headline = t("No key is near its limit");
    const line = [t("{n} {n:key|keys} · {m} with limits", { n: k.total, m: k.limited })];
    if (k.off) line.push(t("{n} off", { n: k.off }));
    body = (
      <div className="hub-body">
        <div className={`hub-big${k.near > 0 ? " bad" : ""}`}>
          {k.near > 0 && <i className="dot" />}
          {headline}
        </div>
        <div className="hub-line">{line.join(" · ")}</div>
        <Bars bars={k.bars} kind="key" go={go} />
      </div>
    );
  }
  return (
    <Panel
      icon={<TabIcon id="accounts" />}
      title={t("Gateway keys")}
      tag={t("Now")}
      className="hub-now-panel"
      onOpen={() => onGo({ view: "accounts", ...(tightest ? { row: `k:${tightest}` } : {}) })}
    >
      {body}
    </Panel>
  );
}

function FailuresPanel({
  data: d,
  range,
  onGo,
}: {
  data: HubData;
  range: string;
  onGo: (changes: UrlChanges) => void;
}) {
  const f = d.failures;
  const prev = f.prev;
  const prevLabel = prev ? inSentence(prev.label) : "";
  let headline: React.ReactNode;
  if (!f.failed && !f.blocked)
    headline = (
      <div className="hub-big">
        <span className="hub-ok">
          <CheckIcon />
        </span>
        {t("No failures")}
        {prev?.rate ? (
          <span className="hub-sub">
            {t("failure rate {rate} in {label}", { rate: rateText(prev.rate), label: prevLabel })}
          </span>
        ) : null}
      </div>
    );
  else {
    let trend = "";
    if (prev && f.rate !== null) {
      const before = prev.rate ?? 0;
      if (f.rate < before * 0.8) trend = t("lower than {prev}", { prev: prevLabel });
      else if (f.rate > before * 1.25 && f.rate > 0) trend = t("higher than {prev}", { prev: prevLabel });
      else trend = t("about the same as {prev}", { prev: prevLabel });
    }
    headline = (
      <div className="hub-big">
        {t("Failure rate {rate}", { rate: rateText(f.rate) })}
        {trend && <span className="hub-sub">{trend}</span>}
      </div>
    );
  }
  const counts = [
    f.failed ? t("Failed {n}", { n: fmtCount(f.failed) }) : "",
    f.blocked ? t("Blocked by magpie {n}", { n: fmtCount(f.blocked) }) : "",
    f.retriedOk ? t("Succeeded on retry {n}", { n: fmtCount(f.retriedOk) }) : "",
    f.canceled ? t("Cancelled by the caller {n}", { n: fmtCount(f.canceled) }) : "",
  ].filter(Boolean);
  const top = f.topCause;
  return (
    <Panel
      icon={<TabIcon id="anomalies" />}
      title={t("Failures & retries")}
      tag={range}
      onOpen={() => onGo({ view: "anomalies" })}
    >
      <div className="hub-body">
        {headline}
        {counts.length > 0 && <div className="hub-line">{counts.join(" · ")}</div>}
        {top && (
          <button
            type="button"
            className="text hub-link hub-extra"
            onClick={() => onGo({ view: "anomalies", fo: top.cause })}
          >
            {t("Most: {cause} · {counts}", {
              cause: t(CAUSES[top.cause].label),
              counts: countsText({ failed: top.failed, blocked: top.blocked, canceled: 0, rescued: 0 }),
            })}{" "}
            <span aria-hidden="true">›</span>
          </button>
        )}
        {f.answeredByOther && (
          <button type="button" className="text hub-link hub-swapped" onClick={() => onGo(ANSWERED_BY_OTHER)}>
            {answeredByOtherText(f.answeredByOther)} <span aria-hidden="true">›</span>
          </button>
        )}
      </div>
    </Panel>
  );
}

/** A session's name as the panel shows it: its project folder's last part, else its agent. */
function sessionName(s: { name: string; agent: string }): string {
  const folder = s.name.split("/").filter(Boolean).pop() || "";
  return folder || s.agent || t("(none)");
}

function SessionsPanel({
  data: d,
  range,
  onGo,
}: {
  data: HubData;
  range: string;
  onGo: (changes: UrlChanges) => void;
}) {
  const s = d.sessions;
  const top = s.costliest;
  const cost = d.usage.kpi.cost;
  const loose = s.noSession.calls > 0 && cost > 0 && s.noSession.cost > cost * NO_SESSION_SHARE;
  return (
    <Panel
      icon={<TabIcon id="requests" />}
      title={t("Sessions")}
      tag={range}
      onOpen={() => onGo({ view: "requests", mode: "sessions", sort: "cost" })}
    >
      <div className="hub-body">
        <div className="hub-big">{t("{n} {n:session|sessions}", { n: fmtCount(s.count) })}</div>
        {top && (
          <button
            type="button"
            className="text hub-link"
            title={[top.name, top.agent].filter(Boolean).join(" · ")}
            onClick={() => onGo({ view: "requests", mode: "records", session: filterValueOf(top.id), sort: "recent" })}
          >
            {t("Costliest: {name} · {cost} · {n} {n:request|requests}", {
              name: sessionName(top),
              cost: fmtMoney(top.cost),
              n: fmtCount(top.calls),
            })}{" "}
            <span aria-hidden="true">›</span>
          </button>
        )}
        {loose && (
          <div className="hub-line hub-extra">
            {t("{n} {n:request|requests} without a session ID ({cost})", {
              n: fmtCount(s.noSession.calls),
              cost: fmtMoney(s.noSession.cost),
            })}
          </div>
        )}
      </div>
    </Panel>
  );
}

/** How an event shows: its icon and the colour it takes. */
function eventLook(e: HubEvent): { icon: React.ReactNode; tone: string } {
  switch (e.kind) {
    case "itemOpened":
    case "keyLimitHit":
      return { icon: <AlertIcon size={13} />, tone: e.closed ? "muted" : "danger" };
    case "quotaOut":
      return { icon: <ClockIcon />, tone: "danger" };
    case "rateLimited":
    case "answeredByOther":
      return { icon: <AlertIcon size={13} />, tone: "warn" };
    case "itemRecovered":
    case "itemQuiet":
    case "quotaBack":
    case "keyLimitReset":
      return { icon: <CheckIcon />, tone: "ok" };
    case "aiChange":
      return { icon: <SparkleIcon size={13} />, tone: e.action?.status === "failed" ? "danger" : "accent" };
    default:
      return { icon: <i className="dot" />, tone: "accent" };
  }
}

function EventsPanel({
  events,
  go,
  onGo,
}: {
  events: HubEvent[];
  go: (link: EventLink) => void;
  onGo: (changes: UrlChanges) => void;
}) {
  const options = textOptions();
  const now = Date.now();
  return (
    <Panel
      icon={<ClockIcon />}
      title={t("Recent events")}
      className="hub-events"
      action={
        <button type="button" className="text hub-link hub-earlier" onClick={() => onGo({ view: "anomalies" })}>
          {t("Earlier ›")}
        </button>
      }
    >
      {events.length ? (
        <ul className="hub-ev-list">
          {events.map((e, i) => {
            const text = eventText(e, options);
            const { icon, tone } = eventLook(e);
            return (
              <li key={`${e.at}|${e.kind}|${e.scope.id}|${i}`}>
                <button type="button" className="hub-ev" title={text} onClick={() => go(eventLink(e))}>
                  <span className="hub-ev-time">{stampOf(e.at, now)}</span>
                  <span className={`hub-ev-icon ${tone}`}>{icon}</span>
                  <span className="hub-ev-text">{text}</span>
                  <span className="hub-go" aria-hidden="true">
                    ›
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : (
        <div className="hub-line">{t("Nothing happened in the last 7 days")}</div>
      )}
    </Panel>
  );
}
