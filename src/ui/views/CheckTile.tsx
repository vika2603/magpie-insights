// An account to check: picked with a click, it draws its answers as they come and keeps what they came to.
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

export const effortName = (effort: string): string => effort || t("Default");

export function outcomeOf(c: Check): { text: string; tone: string } {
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

function Elapsed({ since }: { since: string }) {
  return <b className="going">{useTicking((now) => fmtDuration(Math.max(1000, now - Date.parse(since))))}</b>;
}

function Score({ check: c }: { check?: Check }) {
  if (c?.reading?.fit != null) return <b>{Math.round(c.reading.fit * 100)}</b>;
  if (c?.state !== "running") return <TabIcon id="checks" />;
  return <Elapsed since={c.at} />;
}

export function CheckTile({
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
  account: AccountToCheck;
  check?: Check;
  /** Shown where several are checked. */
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
        <CheckDial habits={c?.habits} reference={habits} tone={c ? outcomeOf(c).tone : ""}>
          <Score check={c} />
        </CheckDial>
        <span className="ck-body">
          <span className="ck-who">
            <b>{accountLabel(a.account, a.name, true)}</b>
            <span className="ck-note">
              {[a.provider, via, effort !== undefined && effortName(effort), !reached && t("Unavailable")]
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
          {running && c.heard && (
            <span className="ck-heard" aria-hidden="true">
              <span>{c.heard}</span>
            </span>
          )}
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
