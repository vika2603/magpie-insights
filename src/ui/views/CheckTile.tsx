// An account to check: picked with a click, it draws its answers as they come and keeps what they came to.
import { useEffect, useState } from "react";
import {
  type AccountToCheck,
  type Check,
  CLIENT_NAMES,
  type Reading,
  type Round,
  VERDICT_NAMES,
} from "../../shared/fingerprint";
import { t } from "../../shared/i18n";
import { accountLabel, accountTip } from "../accountNames";
import { TabIcon } from "../components/Controls";
import { PlusIcon } from "../components/Icons";
import { fmtAgo, fmtDuration, fmtPct } from "../format";
import { useTicking } from "../ticker";
import { CheckDial } from "./CheckDial";
import { NumberLine } from "./NumberLine";

export const effortName = (effort: string): string => effort || t("Default");

/** Its account is still busy with other checks. */
const waits = (c: Check): boolean => c.state === "running" && c.rounds.every((r) => r.state === "waiting");

export function outcomeOf(c: Check): { text: string; tone: string } {
  if (waits(c)) return { text: t("Waiting"), tone: "waiting" };
  if (c.state === "running") return { text: t("Checking"), tone: "running" };
  if (c.reading) return { text: t(VERDICT_NAMES[c.reading.verdict]), tone: c.reading.verdict };
  return c.state === "stopped" ? { text: t("Stopped"), tone: "none" } : { text: t("Failed"), tone: "failed" };
}

export function Verdict({ check }: { check: Check }) {
  const { text, tone } = outcomeOf(check);
  return <span className={`ck-verdict ${tone}`}>{text}</span>;
}

export const firstOf = (r: Reading | undefined): string => {
  const first = r?.candidates[0];
  if (!first) return "";
  return first.confidence === null ? first.name : `${first.name} ${fmtPct(first.confidence, 0)}`;
};

function RoundDot({ round: r }: { round: Round }) {
  const tone = r.reading?.verdict ?? r.state;
  return <i className={`ck-dot ${tone}`} title={r.error || firstOf(r.reading) || undefined} />;
}

export function Rounds({ check: c }: { check: Check }) {
  return (
    <span className="ck-rounds" role="img" aria-label={t("{n} rounds", { n: c.rounds.length })}>
      {c.rounds.map((r, i) => (
        <RoundDot key={i} round={r} />
      ))}
    </span>
  );
}

const progressOf = (c: Check | undefined): number => {
  const all = c?.rounds.reduce((n, r) => n + r.requests, 0) ?? 0;
  return all ? (c?.rounds.reduce((n, r) => n + r.ended, 0) ?? 0) / all : 0;
};

const COUNT_MS = 900;

/** Counts from 0 where the result came while it was looked at, which is when it is drawn anew. */
function CountUp({ to }: { to: number }) {
  const [shown, setShown] = useState(to);
  useEffect(() => {
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return setShown(to);
    const began = performance.now();
    let frame = 0;
    const tick = (now: number) => {
      const u = Math.min(1, Math.max(0, now - began) / COUNT_MS);
      setShown(Math.round(to * (1 - (1 - u) ** 3)));
      if (u < 1) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [to]);
  return <b>{shown}</b>;
}

function Elapsed({ since }: { since: string }) {
  return <b className="going">{useTicking((now) => fmtDuration(Math.max(1000, now - Date.parse(since))))}</b>;
}

function Score({ check: c }: { check?: Check }) {
  if (c?.state === "running" && !waits(c)) return <Elapsed since={c.at} />;
  if (c?.reading?.fit != null) return <CountUp to={Math.round(c.reading.fit * 100)} />;
  return <TabIcon id="checks" />;
}

export function CheckTile({
  model,
  account: a,
  check: c,
  effort,
  habits,
  picked,
  trusted,
  locked,
  onPick,
  onTrust,
  onMore,
}: {
  /** Shown where several are checked, as is `effort`. */
  model?: string;
  account: AccountToCheck;
  check?: Check;
  effort?: string;
  /** Of the model it is held against. */
  habits?: readonly number[];
  picked: boolean;
  trusted: boolean;
  locked: boolean;
  onPick: (on: boolean) => void;
  onTrust?: () => void;
  onMore: () => void;
}) {
  const running = c?.state === "running";
  const reached = a.served || a.signedIn;
  const via = c && c.via !== "api" ? CLIENT_NAMES[c.via] : "";
  const who = accountLabel(a.account, a.name, true);
  const told = running ? c.leads : c?.reading?.candidates[0]?.name;
  return (
    <div className={`ck-tile${picked ? " on" : ""}${trusted ? " trusted" : ""}${reached ? "" : " away"}`}>
      <label title={`${a.provider} · ${accountTip(a.account, a.name, true)}`}>
        <input
          type="checkbox"
          checked={picked}
          disabled={locked || trusted}
          onChange={(e) => onPick(e.target.checked)}
        />
        <CheckDial habits={c?.habits} reference={habits} tone={c ? outcomeOf(c).tone : ""} progress={progressOf(c)}>
          <Score check={c} />
        </CheckDial>
        <span className="ck-body">
          <span className="ck-who">
            <b>{model ?? who}</b>
            <span className="ck-note">
              {[model && who, a.provider, via, effort !== undefined && effortName(effort), !reached && t("Unavailable")]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </span>
          {told && <span className="ck-told">{told}</span>}
          {c && !running && !told && c.error && (
            <span className="ck-error" title={c.error}>
              {c.error}
            </span>
          )}
          {running && !waits(c) && <NumberLine said={c.heard ?? ""} />}
        </span>
      </label>
      <div className="ck-foot">
        {c && <Verdict check={c} />}
        {c && <Rounds check={c} />}
        {c && !running && (
          <button
            type="button"
            className="ck-more-round"
            disabled={locked}
            title={t("One more round")}
            aria-label={t("One more round")}
            onClick={onMore}
          >
            <PlusIcon />
          </button>
        )}
        {c && !running && <span className="ck-note ck-when">{fmtAgo(c.at)}</span>}
        {onTrust && (
          <button type="button" className="ck-trust" aria-pressed={trusted} disabled={locked} onClick={onTrust}>
            {trusted ? t("Compared with") : t("Compare with this")}
          </button>
        )}
      </div>
    </div>
  );
}
