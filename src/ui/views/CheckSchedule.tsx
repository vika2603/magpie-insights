// The check that runs by itself: set from what is picked on the page, how often, and where its alerts go.
import { useState } from "react";
import { EVERY_HOURS, type ScheduledCheck } from "../../shared/fingerprint";
import { fmtClock, fmtTokens } from "../../shared/format";
import { msg, t } from "../../shared/i18n";
import { SegGroup } from "../components/Controls";
import { ClockIcon } from "../components/Icons";
import { MenuPop } from "../components/Menu";
import { fmtCount } from "../format";

const EVERY_NAMES: Record<number, string> = {
  6: msg("Every 6 hours"),
  12: msg("Every 12 hours"),
  24: msg("Daily"),
  168: msg("Weekly"),
};

/** What a check costs, from its fewest rounds to its most. */
export interface CheckCost {
  requests: readonly [number, number];
  /** A request's, as those before took; 0 when none did. */
  tokens: number;
}

const between = ([least, most]: readonly [number, number], times: number, text: (n: number) => string): string =>
  least === most ? text(least * times) : `${text(least * times)}–${text(most * times)}`;

export const costText = ({ requests, tokens }: CheckCost, times = 1): string => {
  const n = between(requests, times, fmtCount);
  if (!tokens) return t("{n} requests", { n });
  return t("{n} requests · about {tokens} tokens", { n, tokens: between(requests, times * tokens, fmtTokens) });
};

export interface ScheduleChoice {
  every: number;
  notify: boolean;
  webhook: string;
}

export function CheckSchedule({
  schedule,
  canNotify,
  models,
  accounts,
  cost,
  busy,
  onSave,
  onTest,
  onClear,
}: {
  schedule: ScheduledCheck | null;
  canNotify: boolean;
  /** What is picked on the page, which a schedule takes on. */
  models: readonly string[];
  accounts: number;
  cost: CheckCost;
  busy: boolean;
  onSave: (choice: ScheduleChoice) => void;
  onTest: (choice: ScheduleChoice) => void;
  onClear: () => void;
}) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [choice, setChoice] = useState<ScheduleChoice>({ every: 24, notify: true, webhook: "" });
  const change = (patch: Partial<ScheduleChoice>) => setChoice({ ...choice, ...patch });
  const open = (at: HTMLElement) => {
    if (schedule) setChoice({ every: schedule.everyHours, notify: schedule.notify, webhook: schedule.webhook });
    setAnchor(anchor ? null : at);
  };
  const close = () => setAnchor(null);
  const alerts = (choice.notify && canNotify) || choice.webhook.trim() !== "";
  return (
    <>
      <button
        type="button"
        className={schedule ? "cfg-btn-sec ck-schedule on" : "cfg-btn-sec ck-schedule"}
        aria-haspopup="dialog"
        onClick={(e) => open(e.currentTarget)}
      >
        <ClockIcon />
        {t("Schedule")}
      </button>
      {anchor && (
        <MenuPop anchor={anchor} label={t("Schedule")} role="dialog" width={400} onClose={close}>
          <div className="ck-extra">
            <p className="ck-note">{[models.join(", "), t("{n} {n:account|accounts}", { n: accounts })].join(" · ")}</p>
            <div className="ck-set">
              <span>{t("Interval")}</span>
              <SegGroup
                items={EVERY_HOURS.map((n) => [String(n), t(EVERY_NAMES[n])])}
                current={String(choice.every)}
                label={t("Interval")}
                onSelect={(n) => change({ every: Number(n) })}
              />
            </div>
            {canNotify && (
              <div className="ck-set">
                <span>{t("Alerts")}</span>
                <label className="cfg-check">
                  <input
                    type="checkbox"
                    checked={choice.notify}
                    onChange={(e) => change({ notify: e.target.checked })}
                  />
                  {t("Notification on this computer")}
                </label>
              </div>
            )}
            <label className="ck-path">
              <span>Webhook</span>
              <input
                type="url"
                className="cfg-input"
                value={choice.webhook}
                placeholder={t("Slack, Discord, Feishu, DingTalk…")}
                spellCheck={false}
                onChange={(e) => change({ webhook: e.target.value })}
              />
            </label>
            <p className="ck-note">
              {choice.every > 24
                ? t("A week: {cost}", { cost: costText(cost) })
                : t("A day: {cost}", { cost: costText(cost, 24 / choice.every) })}
            </p>
            <div className="ck-acts">
              <button type="button" className="text" disabled={!alerts || busy} onClick={() => onTest(choice)}>
                {t("Send a test alert")}
              </button>
              {schedule && (
                <button
                  type="button"
                  className="cfg-btn-sec"
                  disabled={busy}
                  onClick={() => {
                    onClear();
                    close();
                  }}
                >
                  {t("Turn off")}
                </button>
              )}
              <button
                type="button"
                className="cfg-btn-pri"
                disabled={!accounts || busy}
                onClick={() => {
                  onSave(choice);
                  close();
                }}
              >
                {schedule ? t("Save") : t("Turn on")}
              </button>
            </div>
          </div>
        </MenuPop>
      )}
    </>
  );
}

export function ScheduleLine({ schedule: s }: { schedule: ScheduledCheck }) {
  const what = [
    t(EVERY_NAMES[s.everyHours]),
    s.models.join(", "),
    t("{n} {n:account|accounts}", { n: s.accounts }),
    t("next {time}", { time: fmtClock(s.nextAt) }),
  ];
  return (
    <p className="ck-note ck-scheduled">
      <ClockIcon />
      <span>{what.join(" · ")}</span>
      {s.error && <span className="ck-error">{s.error}</span>}
    </p>
  );
}
