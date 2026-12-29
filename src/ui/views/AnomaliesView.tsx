// Failures & retries: what needs the reader now, then the range's health, its failures by what they mean and whether
// to act, and the full log, folded. The first box ignores the range and the filters; the rest follow them.
import React, { useEffect, useState, useSyncExternalStore } from "react";
import type { CauseId } from "../../shared/causes";
import {
  adviceText,
  attentionWho,
  CAUSES,
  closedText,
  countsText,
  doneElsewhereText,
  failingText,
  impactText,
  itemWhenText,
  openIssuesText,
  requestsText,
  searchPhrase,
} from "../../shared/causes";
import { FILTERS } from "../../shared/constants";
import { filterValueOf } from "../../shared/filters";
import { t } from "../../shared/i18n";
import { errorsId } from "../../shared/review";
import type { FilterState, LoadedPage } from "../../shared/types";
import type { Attention, CauseGroup, FailuresData, FailuresHealth, Tally, TopTally } from "../../shared/views";
import { accountTip, pageNames } from "../accountNames";
import { AccountName } from "../components/AccountName";
import { type BarStackBucket, BarStackChart } from "../components/Charts";
import {
  AlertIcon,
  ArrowRightIcon,
  CheckIcon,
  ExpandCaret,
  EyeIcon,
  FigureIcon,
  SparkleIcon,
} from "../components/Icons";
import { PickOne } from "../components/Menu";
import { AnsweredBy, Badge, Card, CardNote, type HideTipFn, pressable, type ShowTipFn } from "../components/Primitives";
import { EmptyRow, Pager, TableScroll } from "../components/Table";
import { ANSWERED_BY_OTHER } from "../constants";
import { fmtAgo, fmtClock, fmtCount, fmtPct, fmtRangeName } from "../format";
import { type ReviewCalls, reviewCalls } from "../reviewCalls";
import type { LocalUi, UrlChanges } from "../urlState";
import { Told } from "./NeedsStrip";

/** Open items the box lists before "more". */
const FIRST_ITEMS = 5;

export interface AnomaliesViewProps {
  state: LoadedPage<"anomalies">;
  /** The open cause panel (URL `fo`), a cause id or "". */
  openCause: string;
  /** Whether the recently resolved items are shown (URL `fr`). */
  showResolved: boolean;
  /** The needs-you item a link points at (URL `fi`), or "". */
  focusItem: string;
  onUi: (patch: Partial<LocalUi>) => void;
  onGo: (changes: UrlChanges) => void;
  onAskAi: (prompt: string) => void;
  onShowTip: ShowTipFn;
  onHideTip: HideTipFn;
  /** Fetches the shown view again in place. */
  refreshShown: () => Promise<void> | void;
  onNotice: (message: string) => void;
}

export function AnomaliesView({
  state,
  openCause,
  showResolved,
  focusItem,
  onUi,
  onGo,
  onAskAi,
  onShowTip,
  onHideTip,
  refreshShown,
  onNotice,
}: AnomaliesViewProps) {
  const d = state.data;
  const calls = reviewCalls(onGo, refreshShown, onNotice);
  return (
    <>
      <NowBox data={d} showResolved={showResolved} focusItem={focusItem} calls={calls} onUi={onUi} onGo={onGo} />
      <HealthCard
        health={d.health}
        open={d.now.open}
        filter={state.filter}
        onShowTip={onShowTip}
        onHideTip={onHideTip}
        onShowAnsweredBy={() => onGo(ANSWERED_BY_OTHER)}
      />
      <CauseList causes={d.causes} open={d.now.open} openCause={openCause} onUi={onUi} onGo={onGo} onAskAi={onAskAi} />
      <FailureLog data={d} onGo={onGo} />
    </>
  );
}

/* ------------------------------ Shared bits ------------------------------ */

const NARROW = "(max-width: 720px)";
const watchNarrow = (onChange: () => void) => {
  const query = window.matchMedia(NARROW);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
};
const isNarrow = () => window.matchMedia(NARROW).matches;

/** "00:18" for a time today, else "12-04 20:53". */
function shortStamp(iso: string): string {
  const full = fmtClock(iso);
  const today = fmtClock(new Date().toISOString()).slice(0, 5);
  return full.startsWith(today) ? full.slice(6) : full;
}

function AdviceIcon({ advice, open }: { advice: CauseGroup["advice"]; open: boolean }) {
  if (advice === "watch")
    return (
      <span className="advice watch">
        <EyeIcon />
      </span>
    );
  if (advice === "none")
    return (
      <span className="advice none">
        <CheckIcon />
      </span>
    );
  // A cause to fix is red only while something of it is open.
  return (
    <span className={`advice fix${open ? " open" : ""}`}>
      <AlertIcon />
    </span>
  );
}

/** Every filter cleared but the one given: a link's target shows its scope whatever the page filtered. */
const onlyFilter = (dim: string, id: string): UrlChanges => ({
  ...Object.fromEntries(FILTERS.map((k) => [k, null])),
  [dim]: filterValueOf(id),
});

/** An item's tooltip: an account's names, its own name too where an alias shows. */
const whoTip = (a: Attention): string | undefined =>
  a.scope.kind === "account" ? accountTip(a.scope.id, a.scope.name, true) : undefined;

/** Requests: the newest of the item's scope over the last 7 days, found by its newest message's words. */
function requestsOf(a: Attention): UrlChanges {
  const phrase = searchPhrase(a.message);
  return {
    view: "requests",
    mode: "records",
    sort: "recent",
    period: "7d",
    from: null,
    to: null,
    fromAt: null,
    toAt: null,
    hours: null,
    day: null,
    ...onlyFilter(a.scope.kind === "key" ? "callerKey" : "account", a.scope.id),
    q: phrase || null,
  };
}

/* ------------------------------ Now ------------------------------ */

function NowBox({
  data: d,
  showResolved,
  focusItem,
  calls,
  onUi,
  onGo,
}: {
  data: FailuresData;
  showResolved: boolean;
  focusItem: string;
  calls: ReviewCalls;
  onUi: (patch: Partial<LocalUi>) => void;
  onGo: (changes: UrlChanges) => void;
}) {
  const { open, resolved, marked = [], told = [], at } = d.now;
  // An item a link points at past the first few shows with the rest; a resolved one unfolds the resolved items.
  const [showAll, setShowAll] = useState(() => open.findIndex((a) => a.id === focusItem) >= FIRST_ITEMS);
  const focusResolved = Boolean(focusItem) && [...resolved, ...marked].some((a) => a.id === focusItem);
  useEffect(() => {
    if (focusResolved && !showResolved) onUi({ failResolved: true });
  }, [focusResolved]);
  const n = open.length + told.length;
  const shown = showAll ? open : open.slice(0, FIRST_ITEMS);
  const checked = <span className="faint fail-checked">{t("Checked {time}", { time: shortStamp(at) })}</span>;
  return (
    <section className={`subscription-card fail-now${n ? " has-open" : " quiet"}`} aria-label={t("Now")}>
      {n > 0 ? (
        <>
          <div className="subscription-head">
            <b>{t("{n} {n:thing needs|things need} you", { n })}</b>
            <span className="grow" />
            {checked}
          </div>
          <ul className="fail-items">
            {shown.map((a) => (
              <NowItem key={a.id} a={a} focus={a.id === focusItem} calls={calls} onGo={onGo} />
            ))}
            {told.map((m) => (
              <ToldItem key={m.id} m={m} calls={calls} onGo={onGo} />
            ))}
          </ul>
          {open.length > shown.length && (
            <button type="button" className="text action fail-more" onClick={() => setShowAll(true)}>
              {t("{n} more ›", { n: open.length - shown.length })}
            </button>
          )}
        </>
      ) : (
        <div className="fail-calm">
          <div className="fail-calm-head">
            <span className="advice none">
              <CheckIcon />
            </span>
            <b>{t("No failure needs you right now")}</b>
            <span className="grow" />
            {checked}
          </div>
          <div className="fail-calm-sub">
            {t("No account or gateway key keeps failing; the failures below need nothing from you.")}
          </div>
        </div>
      )}
      {resolved.length + marked.length > 0 && (
        <div className="fail-resolved">
          <button
            type="button"
            className="text fail-fold"
            aria-expanded={showResolved}
            onClick={() => onUi({ failResolved: !showResolved })}
          >
            <ExpandCaret open={showResolved} />
            {t("Resolved recently: {n}", { n: resolved.length + marked.length })}
          </button>
          {showResolved && (
            <ul className="fail-resolved-list">
              {marked.map((a) => (
                <li key={a.id} className={a.id === focusItem ? "is-focus" : undefined}>
                  <span className="who" title={whoTip(a)}>
                    {attentionWho(a, pageNames())}
                  </span>{" "}
                  {t(CAUSES[a.cause].label)}
                  <span className="faint">
                    {" · "}
                    {t("marked resolved by you")}
                  </span>{" "}
                  <button type="button" className="text action" onClick={() => void calls.mark(a.id, "", false)}>
                    {t("Show again")}
                  </button>
                </li>
              ))}
              {resolved.map((a) => (
                <li key={a.id} className={a.id === focusItem ? "is-focus" : undefined}>
                  <span className="who" title={whoTip(a)}>
                    {attentionWho(a, pageNames())}
                  </span>{" "}
                  {t(CAUSES[a.cause].label)}
                  <span className="faint">
                    {" · "}
                    {shortStamp(a.first)}
                    {" · "}
                    {closedText(a, shortStamp(a.last))}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

/** An error the AI judged the reader has to act on, which no rule of the page's own names. */
function ToldItem({
  m,
  calls,
  onGo,
}: {
  m: NonNullable<FailuresData["now"]["told"]>[number];
  calls: ReviewCalls;
  onGo: (changes: UrlChanges) => void;
}) {
  return (
    <li className="fail-item open" title={m.message}>
      <div className="fi-head">
        <span className="advice fix open">
          <AlertIcon />
        </span>
        <b className="fi-label">{t(CAUSES[m.cause].label)}</b>
        <span className="fi-who">{m.provider}</span>
        <span className="grow" />
        <span className="faint fi-last">{t("Last {ago}", { ago: fmtAgo(m.last) })}</span>
      </div>
      <div className="fi-action">{m.ai && <Told ai={m.ai} />}</div>
      <div className="fi-foot">
        <span className="fi-impact">
          {countsText({ failed: m.count - m.rescued, rescued: m.rescued, blocked: 0, canceled: 0 })}
        </span>
        <span className="fi-buttons">
          <button
            type="button"
            className="text action fail-btn"
            onClick={() => onGo({ msg: m.id, cause: null, records: 1, page: null })}
          >
            {t("View these requests ›")}
          </button>
          <button
            type="button"
            className="text action fail-btn"
            onClick={() => void calls.mark(errorsId(m.id), "", true)}
          >
            {t("Mark resolved")}
          </button>
        </span>
      </div>
    </li>
  );
}

/** An open item; `focus` when a link points at it, which marks it for a moment and opens it on a phone. */
function NowItem({
  a,
  focus,
  calls,
  onGo,
}: {
  a: Attention;
  focus: boolean;
  calls: ReviewCalls;
  onGo: (changes: UrlChanges) => void;
}) {
  const narrow = useSyncExternalStore(watchNarrow, isNarrow, () => false);
  const [open, setOpen] = useState(focus);
  const cause = CAUSES[a.cause];
  const who = attentionWho(a, pageNames());
  const action = t(cause.action);
  const explain = a.cause === "failing" ? t(cause.explain, { n: a.streak }) : t(cause.explain);
  const accountLink = (label: string) => (
    <button
      type="button"
      className="text action fail-btn"
      onClick={() => onGo({ view: "accounts", row: `a:${a.scope.id}` })}
    >
      {label}
    </button>
  );
  const buttons: React.ReactNode[] = [];
  if (a.cause === "blocked")
    buttons.push(<React.Fragment key="acct">{accountLink(t("Switch off in Accounts ›"))}</React.Fragment>);
  else if (a.cause === "signedOut" || a.cause === "noCredit" || a.cause === "failing")
    buttons.push(<React.Fragment key="acct">{accountLink(t("Open in Accounts ›"))}</React.Fragment>);
  else if (a.cause === "keySetup")
    buttons.push(
      <button
        key="key"
        type="button"
        className="text action fail-btn"
        onClick={() => onGo({ view: "accounts", row: `k:${a.scope.id}` })}
      >
        {t("Open this key ›")}
      </button>,
    );
  buttons.push(
    <button key="req" type="button" className="text action fail-btn" onClick={() => onGo(requestsOf(a))}>
      {t("View requests ›")}
    </button>,
    <button key="mark" type="button" className="text action fail-btn" onClick={() => void calls.mark(a.id, "", true)}>
      {t("Mark resolved")}
    </button>,
  );
  // On a phone the action sentence waits behind a tap on the item's head.
  const head = narrow ? { ...pressable(() => setOpen((o) => !o)), "aria-expanded": open } : {};
  return (
    <li className={`fail-item${open ? " open" : ""}${focus ? " is-focus" : ""}`} title={explain}>
      <div className="fi-head" {...head}>
        <span className="advice fix open">
          <AlertIcon />
        </span>
        <b className="fi-label">{t(cause.label)}</b>
        <span className="fi-who" title={whoTip(a)}>
          {who}
        </span>
        <span className="grow" />
        {a.ongoing ? (
          <span className="fi-live">
            <i className="dot" />
            {t("Still happening")}
          </span>
        ) : (
          <span className="faint fi-last">{t("Last {ago}", { ago: fmtAgo(a.last) })}</span>
        )}
      </div>
      <div className="fi-who-narrow" title={whoTip(a)}>
        {who}
      </div>
      {a.again && <div className="fi-again">{t("Back after you resolved it")}</div>}
      {(!narrow || open) && <div className="fi-action">{a.ai ? <Told ai={a.ai} /> : action}</div>}
      <div className="fi-foot">
        <span className="fi-impact">
          {itemWhenText(a)} · {impactText(a)}
          {a.appeal && (
            <>
              {" · "}
              <span className="fi-appeal">{t("Appeal: {url}", { url: a.appeal.replace(/^https:\/\//, "") })}</span>
            </>
          )}
        </span>
        <span className="fi-buttons">{buttons}</span>
      </div>
    </li>
  );
}

/* ------------------------------ Health ------------------------------ */

/** "lower than the previous 7d" and the like: the rate against the previous period's, within a band of sameness. */
function trendText(h: FailuresHealth): string {
  if (!h.prev || h.failureRate === null) return "";
  // The period's own name starts a sentence in English; inside one it does not.
  const prev = h.prev.label.charAt(0).toLowerCase() + h.prev.label.slice(1);
  const before = h.prev.failureRate ?? 0;
  if (h.failureRate < before * 0.8) return t("lower than {prev}", { prev });
  if (h.failureRate > before * 1.25 && h.failureRate > 0) return t("higher than {prev}", { prev });
  return t("about the same as {prev}", { prev });
}

const SERIES_SLOT = { failed: 7, blocked: 8 } as const;

function HealthCard({
  health: h,
  open,
  filter,
  onShowTip,
  onHideTip,
  onShowAnsweredBy,
}: {
  health: FailuresHealth;
  /** The open needs-you items, which a range without failures names so as not to read as all clear. */
  open: Attention[];
  filter: FilterState | undefined;
  onShowTip: ShowTipFn;
  onHideTip: HideTipFn;
  /** Opens the requests another model answered, by the model sent and the one that answered. */
  onShowAnsweredBy: () => void;
}) {
  const label = (id: string) => (id === "blocked" ? t("Blocked by magpie") : t("Failed"));
  const stacks: BarStackBucket[] = h.trend.map((b) => {
    const parts = (["failed", "blocked"] as const)
      .filter((k) => b[k])
      .map((k) => ({ id: k, slot: SERIES_SLOT[k], v: b[k] }));
    return { time: b.time, total: parts.reduce((a, x) => a + x.v, 0), parts };
  });
  const charted = h.failed > 0 || h.blocked > 0;
  const trend = trendText(h);
  const rate = fmtPct(h.failureRate, 2);
  const range = fmtRangeName(filter);
  return (
    <Card
      className="fail-health"
      head={
        <>
          <b>{t("Overall · {range}", { range })}</b>
          {charted && (
            <>
              <span className="grow" />
              <div className="legend inline">
                {(["failed", "blocked"] as const).map((k) => (
                  <span key={k}>
                    <i className="dot" style={{ background: `var(--s${SERIES_SLOT[k] + 1})` }} />
                    {label(k)}
                  </span>
                ))}
              </div>
            </>
          )}
        </>
      }
    >
      <div className="fail-figures">
        <span className="fig">{requestsText(h.requests)}</span>
        {charted ? (
          h.failed > 0 && (
            <span className="fig">
              <FigureIcon kind="failed" />
              {trend
                ? t("Failed {n} ({rate}, {trend})", { n: fmtCount(h.failed), rate, trend })
                : t("Failed {n} ({rate})", { n: fmtCount(h.failed), rate })}
            </span>
          )
        ) : (
          <>
            <span className="fig ok">
              <CheckIcon />
              {t("No failures")}
            </span>
            {open.length > 0 && (
              <span className="fig open-issues">
                <AlertIcon />
                {openIssuesText(open)}
              </span>
            )}
          </>
        )}
        {h.blocked > 0 && (
          <span className="fig">
            <FigureIcon kind="blocked" />
            {t("Blocked by magpie {n}", { n: fmtCount(h.blocked) })}
          </span>
        )}
        {h.retriedOk > 0 && (
          <span className="fig">
            <FigureIcon kind="retried" />
            {t("Succeeded on retry {n}", { n: fmtCount(h.retriedOk) })}
          </span>
        )}
        {h.canceled > 0 && (
          <span className="fig">
            <FigureIcon kind="canceled" />
            {t("Cancelled by the caller {n}", { n: fmtCount(h.canceled) })}
          </span>
        )}
        {h.answeredByOther > 0 && (
          <button type="button" className="text fig" onClick={onShowAnsweredBy}>
            {t("Answered by another model {n}", { n: fmtCount(h.answeredByOther) })}
            <ArrowRightIcon />
          </button>
        )}
      </div>
      {charted && (
        <BarStackChart
          id="fail-trend"
          height={100}
          stacks={stacks}
          metric="calls"
          hourly={h.bucket === "hour"}
          label={label}
          imageTitle={`${t("Failure trend")} · ${range}`}
          onShowTip={onShowTip}
          onHideTip={onHideTip}
        />
      )}
    </Card>
  );
}

/* ------------------------------ By cause ------------------------------ */

function CauseList({
  causes,
  open,
  openCause,
  onUi,
  onGo,
  onAskAi,
}: {
  causes: CauseGroup[];
  /** The open needs-you items, which name the failing accounts a cause holds. */
  open: Attention[];
  openCause: string;
  onUi: (patch: Partial<LocalUi>) => void;
  onGo: (changes: UrlChanges) => void;
  onAskAi: (prompt: string) => void;
}) {
  const acting = causes.filter((g) => g.advice !== "none" || g.openItems > 0);
  const calm = causes.filter((g) => g.advice === "none" && g.openItems === 0);
  // The causes that need nothing stay folded into one line unless one of them is open.
  const [showCalm, setShowCalm] = useState(false);
  const calmShown = showCalm || calm.some((g) => g.cause === openCause);
  const row = (g: CauseGroup) => (
    <CauseRow
      key={g.cause}
      g={g}
      failing={open.filter((a) => g.failing.includes(a.id))}
      open={openCause === g.cause}
      onToggle={() => onUi({ failOpen: openCause === g.cause ? "" : g.cause })}
      onGo={onGo}
      onAskAi={onAskAi}
    />
  );
  return (
    <Card
      className="fail-causes"
      head={
        <>
          <b>{t("By cause")}</b>
          {causes.length > 0 && (
            <CardNote text={t("Click a row to read the original errors and see which accounts and keys it hit")} />
          )}
        </>
      }
    >
      {causes.length ? (
        <div className="fc-list">
          {acting.map(row)}
          {calm.length > 0 && (
            <div className="fc-row fc-calm" aria-expanded={calmShown} {...pressable(() => setShowCalm(!calmShown))}>
              <AdviceIcon advice="none" open={false} />
              <span className="fc-calm-text">
                {t("No action: {items}", {
                  items: calm
                    .map(
                      (g) => `${t(CAUSES[g.cause].label)} ${fmtCount(g.failed + g.blocked + g.canceled + g.rescued)}`,
                    )
                    .join(" · "),
                })}
              </span>
              <ExpandCaret open={calmShown} />
            </div>
          )}
          {calmShown && calm.map(row)}
        </div>
      ) : (
        <div className="fc-empty faint">{t("No failures in this time range")}</div>
      )}
    </Card>
  );
}

function CauseRow({
  g,
  failing,
  open,
  onToggle,
  onGo,
  onAskAi,
}: {
  g: CauseGroup;
  /** Open "Account keeps failing" items whose failed tries are of this cause. */
  failing: Attention[];
  open: boolean;
  onToggle: () => void;
  onGo: (changes: UrlChanges) => void;
  onAskAi: (prompt: string) => void;
}) {
  const cause = CAUSES[g.cause];
  // The accounts that keep failing with this cause, named where the row explains the cause otherwise.
  const who = failingText(failing, pageNames());
  let chip = "off";
  if (g.openItems > 0) chip = "danger";
  else if (g.advice === "watch") chip = "warn";
  return (
    <div className={`fail-cause${open ? " open" : ""}`} data-cause={g.cause}>
      <div className={`fc-row${who ? " has-who" : ""}`} aria-expanded={open} {...pressable(onToggle)}>
        <ExpandCaret open={open} />
        {/* A watch cause holding a failing account's tries is one to fix while that item is open. */}
        <AdviceIcon advice={g.openItems > 0 ? "fix" : g.advice} open={g.openItems > 0} />
        <b className="fc-label">{t(cause.label)}</b>
        {who ? (
          <span className="fc-explain fc-who" title={who}>
            {who}
          </span>
        ) : (
          <span className="fc-explain" title={t(cause.explain)}>
            {t(cause.explain)}
          </span>
        )}
        <span className="fc-chip">
          <Badge kind={chip}>{adviceText(g.advice, g.openItems)}</Badge>
        </span>
        <span className="fc-counts">{countsText(g)}</span>
        <span className="fc-ago">{fmtAgo(g.last)}</span>
      </div>
      {open && <CausePanel g={g} onGo={onGo} onAskAi={onAskAi} />}
    </div>
  );
}

function Involved({
  label,
  dim,
  x,
  onGo,
}: {
  label: string;
  dim: "account" | "callerKey" | "model";
  x: TopTally;
  onGo: (changes: UrlChanges) => void;
}) {
  if (!x.n) return null;
  const item = (v: Tally) => (
    <button
      key={v.id}
      type="button"
      className="text fc-tally"
      title={t("Filter by this item")}
      onClick={() => onGo({ [dim]: filterValueOf(v.id), page: null })}
    >
      {dim === "account" ? (
        <AccountName id={v.id} raw={v.name} />
      ) : (
        <span className={dim === "model" ? "mono" : ""}>{v.name}</span>
      )}{" "}
      <span className="faint">{fmtCount(v.count)}</span>
    </button>
  );
  return (
    <span className="fc-involved">
      <span className="label">{label}</span>
      {x.top.map(item)}
      {x.n > x.top.length && <span className="faint">{t("{n} total", { n: x.n })}</span>}
    </span>
  );
}

function CausePanel({
  g,
  onGo,
  onAskAi,
}: {
  g: CauseGroup;
  onGo: (changes: UrlChanges) => void;
  onAskAi: (prompt: string) => void;
}) {
  const cause = CAUSES[g.cause];
  const ask = t(
    "Help me troubleshoot the failures of cause {cause}: {counts}, top error {message}. Check whether retries recovered these requests or if callers were affected, and provide the root cause and fix (if magpie config changes are needed, create pending action cards).",
    { cause: t(cause.label), counts: countsText(g), message: g.messages[0]?.message || t("None") },
  );
  return (
    <div className="fc-panel">
      <p className="fc-explain-full">{t(cause.explain)}</p>
      <div className="fc-involves">
        <span className="label">{t("Involves")}</span>
        <Involved label={t("Account")} dim="account" x={g.accounts} onGo={onGo} />
        <Involved label={t("Key")} dim="callerKey" x={g.keys} onGo={onGo} />
        <Involved label={t("Model")} dim="model" x={g.models} onGo={onGo} />
      </div>
      <div className="fc-messages">
        <div className="label">{t("Original errors")}</div>
        {g.messages.map((m) => (
          <div key={m.id} className="fc-msg">
            <span className="fc-text" title={m.message || undefined}>
              {m.message || (m.status ? `HTTP ${m.status}` : t("No error message"))}
            </span>
            <span className="fc-n">
              {[
                m.count > m.rescued ? fmtCount(m.count - m.rescued) : "",
                m.rescued > 0 ? doneElsewhereText(m.rescued) : "",
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
            <span className="faint fc-when">{fmtClock(m.last)}</span>
            <button
              type="button"
              className="text action fc-go"
              onClick={() => onGo({ msg: m.id, cause: null, records: 1, page: null })}
            >
              {t("View these requests ›")}
            </button>
            {m.ai && <Told ai={m.ai} className="fc-told" />}
          </div>
        ))}
      </div>
      <div className="fc-foot">
        {g.messageTotal > g.messages.length && (
          <button
            type="button"
            className="text action"
            onClick={() => onGo({ cause: g.cause, msg: null, records: 1, page: null })}
          >
            {t("{n} more {n:error|errors} ›", { n: g.messageTotal - g.messages.length })}
          </button>
        )}
        <span className="grow" />
        <button
          type="button"
          className="text icon-btn"
          title={t("Ask AI to troubleshoot")}
          aria-label={t("Ask AI to troubleshoot")}
          onClick={() => onAskAi(ask)}
        >
          <SparkleIcon />
        </button>
      </div>
    </div>
  );
}

/* ------------------------------ Log ------------------------------ */

/**
 * The log's count, and while it lists every cause, what its rows are in the cause rows' words: failed, blocked and
 * cancelled requests, and tries another account finished. A range without failures shows no failure here either.
 */
function logCounts(d: FailuresData): string {
  const total = fmtCount(d.shownTotal);
  if (d.msg || d.cause || !d.shownTotal) return total;
  const sum = { failed: 0, blocked: 0, canceled: 0, rescued: 0 };
  for (const g of d.causes) {
    sum.failed += g.failed;
    sum.blocked += g.blocked;
    sum.canceled += g.canceled;
    sum.rescued += g.rescued;
  }
  return `${total} · ${countsText(sum)}`;
}

function FailureLog({ data: d, onGo }: { data: FailuresData; onGo: (changes: UrlChanges) => void }) {
  // An address that names a message, a cause or a later page brings the log into view.
  const focus = d.records && (Boolean(d.msg) || Boolean(d.cause) || d.page > 1);
  return (
    <Card
      id="records-card"
      className={`fail-log${focus ? " is-focus" : ""}`}
      head={
        <>
          <button
            type="button"
            className="text fail-fold"
            aria-expanded={d.records}
            onClick={() => onGo({ records: d.records ? null : 1, page: null })}
          >
            <ExpandCaret open={d.records} />
            {/* One inline box: a flex container would drop the space between the title and its count. */}
            <span>
              <b>{t("Full log")}</b> <span className="faint">{logCounts(d)}</span>
            </span>
          </button>
          {d.records && (
            <PickOne
              label={t("Cause")}
              items={[
                ["", t("All causes")],
                ...d.causes.map(
                  (g) =>
                    [
                      g.cause,
                      `${t(CAUSES[g.cause].label)} ${fmtCount(g.failed + g.blocked + g.canceled + g.rescued)}`,
                    ] as const,
                ),
              ]}
              value={d.cause}
              onPick={(cause) => onGo({ cause: cause || null, msg: null, page: null })}
            />
          )}
          {d.msg && (
            <span className="chip">
              {t("This error only")}
              <button type="button" className="x" title={t("Show all")} onClick={() => onGo({ msg: null, page: null })}>
                ×
              </button>
            </span>
          )}
          {d.records && (
            <CardNote
              text={t(
                "Newest first, including tries that finished on another account; click a row to open its session",
              )}
            />
          )}
        </>
      }
    >
      {d.records && <LogTable data={d} onGo={onGo} />}
    </Card>
  );
}

function LogTable({ data: d, onGo }: { data: FailuresData; onGo: (changes: UrlChanges) => void }) {
  const openSession = (session: string) =>
    onGo({ view: "requests", mode: "records", session: filterValueOf(session), sort: "recent", page: null });
  return (
    <>
      <TableScroll names={false}>
        <table>
          <thead>
            <tr>
              <th className="n">{t("Time")}</th>
              <th>{t("Cause")}</th>
              <th>{t("Gateway key")}</th>
              <th>{t("Model")}</th>
              <th className="opt-col">{t("Account")}</th>
              <th>{t("Error")}</th>
            </tr>
          </thead>
          <tbody>
            {d.events.length ? (
              d.events.map((e, idx) => {
                const session = e.session;
                const cause = e.cause ? CAUSES[e.cause as CauseId] : null;
                return (
                  <tr
                    key={idx}
                    className="fail-row"
                    title={session ? t("Open the requests of session {session}", { session }) : undefined}
                    {...(session ? pressable(() => openSession(session)) : {})}
                  >
                    <td className="n faint">{fmtClock(e.t)}</td>
                    <td className="lg-cause">
                      {cause && <AdviceIcon advice={cause.advice} open={false} />}
                      <span className="lg-label">{cause ? t(cause.label) : ""}</span>
                      {e.status > 0 && e.status !== 200 && <span className="faint"> {e.status}</span>}
                      {e.rescued && <Badge kind="off">{t("Finished on another account")}</Badge>}
                    </td>
                    <td className="cell-name">
                      <span className="clip" title={e.keyName}>
                        {e.keyName}
                      </span>
                    </td>
                    <td className="mono">
                      <span className="clip" title={e.model}>
                        {e.model}
                      </span>
                      {e.requested && (
                        <div className="faint clip" title={t("Requested {model}", { model: e.requested })}>
                          {t("Requested {model}", { model: e.requested })}
                        </div>
                      )}
                      <AnsweredBy served={e.served} />
                      {(e.provider || e.account) && (
                        <div className="narrow-only">
                          {e.account ? (
                            <AccountName className="faint clip" id={e.accountId} raw={e.account} />
                          ) : (
                            <span className="faint clip" title={e.provider}>
                              {e.provider}
                            </span>
                          )}
                        </div>
                      )}
                    </td>
                    <td className="opt-col">
                      {e.account ? (
                        <AccountName className="clip" id={e.accountId} raw={e.account} beside={Boolean(e.provider)} />
                      ) : (
                        <span className="clip" title={e.provider}>
                          {e.provider || "—"}
                        </span>
                      )}
                      {e.account && e.provider && <div className="faint clip">{e.provider}</div>}
                    </td>
                    <td>
                      <div className="msg" title={e.message || undefined}>
                        {e.message || <span className="faint">—</span>}
                      </div>
                    </td>
                  </tr>
                );
              })
            ) : (
              <EmptyRow cols={6} hint={t("Pick a longer range or clear the filters.")}>
                {t("No matching requests in this time range")}
              </EmptyRow>
            )}
          </tbody>
        </table>
      </TableScroll>
      {d.pages > 1 && (
        <Pager
          page={d.page}
          pages={d.pages}
          label={t("Page {page} / {pages}", { page: d.page, pages: d.pages })}
          onPage={(page) => onGo({ page })}
        />
      )}
    </>
  );
}
