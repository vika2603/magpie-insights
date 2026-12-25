// The Accounts view's one-line rows, an account's or a key's, each opening its panel right under it, and the links
// at a panel's foot.
import type React from "react";
import { isInactive, type Risk, resetPassed, riskOf, runOutAt } from "../../shared/accountState";
import { filterValueOf } from "../../shared/filters";
import { t } from "../../shared/i18n";
import type { AccountRow, QuotaPace } from "../../shared/views";
import { type AccountBadge, accountName, badgeOf, nextReset, slotWindows } from "../accountsOrder";
import { fmtLeft, shortTime, windowRunOutText } from "../accountsText";
import { runningCycle } from "../accountsWorth";
import { ExpandCaret } from "../components/Icons";
import { WindowMeter } from "../components/Meters";
import { Badge, imeKey, pressable } from "../components/Primitives";
import { fmtAbout, fmtClock, fmtCount, quotaWindowName, quotaWindowShort } from "../format";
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
  slots: (SlotModel | null)[];
  /** An account with no window but a balance shows the balance in their place. */
  balance: string;
  when: string;
  whenTone: "" | "warn-text";
  /** What the quota left is worth, under the time. */
  worth: string;
}

/** The account's name on its row, with its twinTags tag where another row would read the same. */
export const rowName = (a: AccountRow, tag = "", beside = true): string => {
  const name = accountName(a, beside);
  return tag ? `${name} · ${tag}` : name;
};

export function rowModel(a: AccountRow, now: number, tag: string): RowModel {
  // The provider shows under the name.
  const name = rowName(a, tag);
  const sub = [a.providerName, a.plan].filter(Boolean).join(" ");
  const slots: (SlotModel | null)[] = slotWindows(a).map((w) => ({
    name: quotaWindowName(w.name),
    short: quotaWindowShort(w.name),
    used: w.used,
    status: w.status,
    passed: resetPassed(w, now),
  }));
  const balance = slots.length ? "" : a.balance;
  while (slots.length < 2) slots.push(null);
  const out = runOutAt(a, now);
  const reset = nextReset(a, now);
  const left = isInactive(a) ? null : runningCycle(a, now)?.c.left;
  let when = balance ? "" : "—";
  if (out !== null) when = windowRunOutText(out, now);
  else if (reset !== null) when = t("Resets {date}", { date: shortTime(new Date(reset).toISOString(), now) });
  return {
    key: rowKeyOf("a", a.id),
    name,
    sub,
    title: [`${name} ${sub}`.trim(), name !== a.account ? a.account : ""].filter(Boolean).join(" · "),
    risk: riskOf(a, now),
    badge: badgeOf(a, now),
    attention: a.attention?.short || "",
    errors: a.recentErrors,
    hits: a.limitHits.count,
    cooldownUntil: a.cooldownUntil,
    slots,
    balance,
    when,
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
      return <Badge kind="warn">{t("{n} limit {n:hit|hits}", { n: m.hits })}</Badge>;
    case "stale":
      return <Badge kind="off">{t("Stale reading")}</Badge>;
    default:
      return null;
  }
}

export function Slot({ s, empty = "—" }: { s: SlotModel | null; empty?: string }) {
  if (!s) return <span className="faint">{empty}</span>;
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
  return <WindowMeter name={s.name} shortName={s.short} used={s.used} tone={s.status} />;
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
