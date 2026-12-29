// The Accounts view's one-line rows, an account's or a key's, each opening its panel right under it, and the links
// at a panel's foot.
import type React from "react";
import {
  blockingWindow,
  isInactive,
  type Risk,
  resetPassed,
  riskOf,
  runOutWindow,
  windowRunOut,
} from "../../shared/accountState";
import { filterValueOf } from "../../shared/filters";
import { t } from "../../shared/i18n";
import type { AccountRow, QuotaCourse, QuotaPace } from "../../shared/views";
import { type Outlook, outlookOf, rowWindows } from "../accountsCourse";
import { type AccountBadge, accountName, badgeOf, nextResetWindow } from "../accountsOrder";
import { fmtLeft, shortTime, windowRunOutText } from "../accountsText";
import { runningCycle } from "../accountsWorth";
import { ExpandCaret } from "../components/Icons";
import { WindowMeter } from "../components/Meters";
import { Badge, imeKey, pressable } from "../components/Primitives";
import { QuotaCoursePlot } from "../components/QuotaCourse";
import { fmtAbout, fmtClock, fmtCount, fmtMoney, quotaWindowName, quotaWindowShort } from "../format";
import { useTicking } from "../ticker";
import type { UrlChanges } from "../urlState";

/** Filters that leave only this account's requests, with the key and provider filters cleared. */
export const drillOf = (a: AccountRow): UrlChanges => ({
  account: a.drill.account ? filterValueOf(a.drill.account) : null,
  provider: a.drill.provider ? filterValueOf(a.drill.provider) : null,
  callerKey: null,
});

export const rowKeyOf = (kind: "a" | "k", id: string): string => `${kind}:${id}`;

/**
 * A panel link's click: the link takes the focus first, which WebKit does not give a clicked button, so that the
 * page's step remembers it and Back focuses it again.
 */
export const leaveBy =
  (onGo: (changes: UrlChanges) => void, changes: UrlChanges) =>
  (e: React.MouseEvent<HTMLElement>): void => {
    e.currentTarget.focus({ preventScroll: true });
    onGo(changes);
  };
export const rowEl = (key: string) => document.querySelector<HTMLElement>(`[data-row="${CSS.escape(key)}"]`);
const panelIdOf = (key: string): string => `panel-${key.replace(/[^\w-]/g, "_")}`;

/** Whole seconds left until `until`, kept current once a second. */
const useSecondsLeft = (until: string) => {
  const end = Date.parse(until);
  return useTicking((now) => Math.max(0, Math.ceil((end - now) / 1000)));
};

/** A cooldown's badge with the time left; it goes once the cooldown ends. */
function CooldownBadge({ until }: { until: string }) {
  const left = useSecondsLeft(until);
  if (!left) return null;
  return <Badge kind="warn">{`${t("Cooling down")} · ${fmtLeft(left)}`}</Badge>;
}

export function CooldownLine({ until }: { until: string }) {
  const left = useSecondsLeft(until);
  if (!left) return null;
  return (
    <div className="warn-text">
      {t("Cooldown until {time}", { time: fmtClock(until) })} · {fmtLeft(left)}
    </div>
  );
}

/* ------------------------------ Account rows ------------------------------ */

interface SlotModel {
  name: string;
  /** The name as a phone's row shows it. */
  short: string;
  used: number;
  status: QuotaPace["status"];
  /** The window reset since it was read: its share is from the cycle before. */
  passed: boolean;
  /** How the share went and goes on, for the window drawn over time. */
  course?: QuotaCourse;
  outlook?: Outlook | null;
}

/** What an account's collapsed row shows; rows draw again only when it changes. */
interface RowModel {
  key: string;
  name: string;
  sub: string;
  title: string;
  risk: Risk;
  badge: AccountBadge;
  /** The open needs-you item's word, as Failures names its cause. */
  attention: string;
  errors: number;
  hits: number;
  cooldownUntil: string | null;
  /** The window drawn over time, and another that stops the account. */
  main: SlotModel | null;
  other: SlotModel | null;
  /** The minute the row is drawn at. */
  now: number;
  /** An account with no window but a balance shows the balance in their place, and what it cost in the range. */
  balance: string;
  spend: string;
  when: string;
  /** The window `when` is about, where it is not the one drawn over time. */
  whenWindow: string;
  whenTone: "" | "warn-text";
  /** What the quota left is worth, under the time. */
  worth: string;
}

/** The account's name on its row, with its twinTags tag where another row would read the same. */
export const rowName = (a: AccountRow, tag = "", beside = true): string => {
  const name = accountName(a, beside);
  return tag ? `${name} · ${tag}` : name;
};

/** `grouped`: the row stands under its provider's name, which it then leaves out. */
export function rowModel(a: AccountRow, now: number, tag: string, grouped = false): RowModel {
  const name = rowName(a, tag);
  const whole = [a.providerName, a.plan].filter(Boolean).join(" ");
  const sub = grouped ? a.plan : whole;
  const minute = Math.floor(now / 60000) * 60000;
  const slotOf = (w: QuotaPace | null): SlotModel | null =>
    w && {
      name: quotaWindowName(w.name),
      short: quotaWindowShort(w.name),
      used: w.used,
      status: w.status,
      passed: resetPassed(w, now),
    };
  const { main, other } = rowWindows(a, now);
  const mainSlot = slotOf(main);
  const otherSlot = slotOf(other);
  // A plan may name both its windows alike.
  if (mainSlot && otherSlot && mainSlot.name === otherSlot.name) {
    mainSlot.name = mainSlot.short = t("Longer");
    otherSlot.name = otherSlot.short = t("Shorter");
  }
  if (mainSlot && main?.course) Object.assign(mainSlot, { course: main.course, outlook: outlookOf(main, minute) });
  const balance = main ? "" : a.balance;
  // An account that is used up says when it serves again, not when another window would follow.
  const runsOut = blockingWindow(a, now) ? null : runOutWindow(a, now);
  const out = runsOut && windowRunOut(runsOut, now);
  const resets = nextResetWindow(a, now);
  const reset = resets?.resetsAt;
  const timed = runsOut ?? resets;
  const left = isInactive(a) ? null : runningCycle(a, now)?.c.left;
  let when = balance || a.windows.length || isInactive(a) ? "" : t("No quota data");
  if (out !== null) when = windowRunOutText(out, now);
  else if (reset) when = t("Resets {date}", { date: shortTime(reset, now) });
  let spend = "";
  if (!main && a.calls > 0)
    spend = t("{cost} · {n} {n:request|requests} in range", { cost: fmtMoney(a.cost), n: a.calls });
  else if (!main && !balance) spend = t("No requests in range");
  let whenWindow = "";
  if (timed && timed !== main)
    whenWindow = timed === other && otherSlot ? otherSlot.short : quotaWindowShort(timed.name);
  return {
    key: rowKeyOf("a", a.id),
    name,
    sub,
    title: [`${name} ${whole}`.trim(), name !== a.account ? a.account : ""].filter(Boolean).join(" · "),
    risk: riskOf(a, now),
    badge: badgeOf(a, now),
    attention: a.attention?.short || "",
    errors: a.recentErrors,
    hits: a.limitHits.count,
    cooldownUntil: a.cooldownUntil,
    main: mainSlot,
    other: otherSlot,
    now: minute,
    balance,
    spend,
    when,
    whenWindow,
    whenTone: out !== null ? "warn-text" : "",
    worth: left ? t("≈ {cost} left", { cost: fmtAbout(left) }) : "",
  };
}

export function RowBadge({ m }: { m: RowModel }) {
  switch (m.badge) {
    case "disabled":
      return <Badge kind="off">{t("Disabled")}</Badge>;
    case "removed":
      return <Badge kind="off">{t("Removed")}</Badge>;
    case "attention":
      return <Badge kind="danger">{m.attention}</Badge>;
    case "cooling":
      return <CooldownBadge until={m.cooldownUntil as string} />;
    case "failing":
      return <Badge kind="danger">{t("1h errors: {n}", { n: fmtCount(m.errors) })}</Badge>;
    case "hits":
      return <Badge kind="off">{t("{n} limit {n:hit|hits}", { n: m.hits })}</Badge>;
    case "stale":
      return <Badge kind="off">{t("Stale reading")}</Badge>;
    default:
      return null;
  }
}

export function Slot({ s, now }: { s: SlotModel | null; now: number }) {
  if (!s) return null;
  // A phone's row has room for the short words only; the panel says it waits for a reading.
  if (s.passed)
    return (
      <WindowMeter
        name={s.name}
        shortName={s.short}
        used={0}
        text={t("Reset · awaiting reading")}
        short={t("Has reset")}
      />
    );
  const plot = s.course && (
    <QuotaCoursePlot
      name={s.name}
      used={s.used}
      course={s.course}
      outlook={s.outlook ?? null}
      status={s.status}
      now={now}
    />
  );
  return <WindowMeter name={s.name} shortName={s.short} used={s.used} tone={s.status} plot={plot} />;
}

export interface ItemProps {
  m: RowModel;
  open: boolean;
  onToggle: (key: string) => void;
  onClose: (key: string) => void;
  children?: React.ReactNode;
}

/** A row and, while it is open, its panel; the row's header stays in view while the panel scrolls by. */
export function Item({
  rowKey,
  open,
  className,
  head,
  onToggle,
  onClose,
  children,
}: {
  rowKey: string;
  open: boolean;
  className: string;
  head: React.ReactNode;
  onToggle: (key: string) => void;
  onClose: (key: string) => void;
  children?: React.ReactNode;
}) {
  const panelId = panelIdOf(rowKey);
  return (
    <div
      className={`acct-item${rowKey.startsWith("k:") ? " key" : ""}${open ? " open" : ""}`}
      onKeyDown={(e) => {
        if (!open || e.key !== "Escape" || imeKey(e.nativeEvent)) return;
        e.preventDefault();
        e.stopPropagation();
        onClose(rowKey);
      }}
    >
      <div
        className={`acct-row ${className}`}
        role="button"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        data-row={rowKey}
        {...pressable(() => onToggle(rowKey))}
      >
        <ExpandCaret open={open} />
        {head}
      </div>
      {open && (
        <div className="acct-panel" id={panelId}>
          {children}
        </div>
      )}
    </div>
  );
}

/* ------------------------------ Account panel ------------------------------ */

export function PanelLinks({
  links,
  onClose,
  rowKey,
}: {
  links: React.ReactNode;
  onClose: (key: string) => void;
  rowKey: string;
}) {
  return (
    <div className="acct-links">
      {links}
      <span className="grow" />
      <button type="button" className="text action" onClick={() => onClose(rowKey)}>
        {t("Collapse")}
      </button>
    </div>
  );
}
