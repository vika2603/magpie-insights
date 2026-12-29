// An account to check: a tile that is picked with a click, shows what the account is saying while it is asked, and then
// holds what its answers came to.
import { type AccountToCheck, type Check, VERDICT_NAMES } from "../../shared/fingerprint";
import { t } from "../../shared/i18n";
import { accountLabel, accountTip } from "../accountNames";
import { TabIcon } from "../components/Controls";
import { fmtAgo, fmtCount, fmtDuration, fmtPct } from "../format";
import { useTicking } from "../ticker";

/** Candidates shown, and the confidence from which one but the first is worth a line. */
const CANDIDATES = 3;
const WORTH_SHOWING = 0.05;

/** What a check came to, as a word and the class that colours it. */
export function outcomeOf(c: Check): { text: string; tone: string } {
  if (c.state === "running") return { text: t("Checking"), tone: "running" };
  if (c.state === "stopped") return { text: t("Stopped"), tone: "none" };
  if (!c.reading) return { text: t("Failed"), tone: "failed" };
  return { text: t(VERDICT_NAMES[c.reading.verdict]), tone: c.reading.verdict };
}

export function Verdict({ check }: { check: Check }) {
  const { text, tone } = outcomeOf(check);
  return <span className={`ck-verdict ${tone}`}>{text}</span>;
}

export function Candidates({ check: c, most = Number.POSITIVE_INFINITY }: { check: Check; most?: number }) {
  const shown = (c.reading?.candidates ?? [])
    .filter((x, i) => i === 0 || most > CANDIDATES || (x.confidence ?? 0) >= WORTH_SHOWING)
    .slice(0, most);
  // Alone, its figure is the ring's.
  if (shown.length === 1)
    return (
      <span className="ck-name" title={shown[0].name}>
        {shown[0].name}
      </span>
    );
  return shown.map((x) => (
    <span key={x.model} className="ck-candidate">
      <span className="ck-name" title={x.name}>
        {x.name}
      </span>
      <span className="n">{fmtPct(x.confidence, 0)}</span>
      <i aria-hidden="true">
        <b style={{ width: `${(x.confidence ?? 0) * 100}%` }} />
      </i>
    </span>
  ));
}

/** How sure the detector is, or how far a running check has come, around the figure itself. */
function Ring({ check: c }: { check?: Check }) {
  const running = c?.state === "running";
  const first = c?.reading?.candidates[0]?.confidence ?? null;
  const distance = c?.reading?.distance ?? null;
  let share = 0;
  let figure = "";
  if (running) {
    share = c.ended / c.requests;
    figure = `${fmtCount(c.ended)}/${fmtCount(c.requests)}`;
  } else if (first !== null) {
    share = first;
    figure = fmtPct(first, 0);
  } else if (distance !== null) {
    share = 1 - distance;
    figure = distance.toFixed(2);
  }
  return (
    <span className={`ck-ring ${c ? outcomeOf(c).tone : ""}`}>
      <svg viewBox="0 0 44 44" aria-hidden="true">
        <circle cx="22" cy="22" r="19" />
        {running && <circle className="sweep" cx="22" cy="22" r="19" pathLength="100" />}
        <circle
          className={`share${share ? "" : " none"}`}
          cx="22"
          cy="22"
          r="19"
          pathLength="100"
          strokeDashoffset={100 - share * 100}
        />
      </svg>
      {figure ? <span className="n">{figure}</span> : <TabIcon id="checks" />}
    </span>
  );
}

/** The end of what it is saying, else how long it has been silent. */
function Hearing({ check: c }: { check: Check }) {
  const waited = useTicking((now) => fmtDuration(now - Date.parse(c.at)));
  if (!c.heard) return <span className="ck-note">{t("Waiting for its answer · {time}", { time: waited })}</span>;
  return (
    <span className="ck-heard" aria-hidden="true">
      <span>{c.heard}</span>
    </span>
  );
}

/** Why magpie does not send to it by itself; "" where it does. */
function notReached(a: AccountToCheck): string {
  if (!a.served) return t("not served by magpie");
  return a.on ? "" : t("off in magpie");
}

export function CheckTile({
  account: a,
  check: c,
  picked,
  trusted,
  locked,
  onPick,
  onTrust,
}: {
  account: AccountToCheck;
  /** Its latest check of the model shown. */
  check?: Check;
  picked: boolean;
  /** Whether the others are compared with it. */
  trusted: boolean;
  /** While a check runs nothing can be picked. */
  locked: boolean;
  onPick: (on: boolean) => void;
  /** Offered where the detector compares accounts. */
  onTrust?: () => void;
}) {
  const name = accountLabel(a.account, a.name, true);
  const tip = [`${a.provider} · ${accountTip(a.account, a.name, true)}`];
  if (!a.served)
    tip.push(t("Its provider is off in magpie, or kept to its own agent's sign-in. magpie refuses a check of it."));
  return (
    <div className={`ck-tile${picked ? " on" : ""}${trusted ? " trusted" : ""}${a.served ? "" : " away"}`}>
      <label title={tip.join("\n")}>
        <input
          type="checkbox"
          checked={picked}
          disabled={locked || trusted}
          onChange={(e) => onPick(e.target.checked)}
        />
        <Ring check={c} />
        <span className="ck-who">
          <b>{name}</b>
          <span className="ck-note">{[a.provider, notReached(a)].filter(Boolean).join(" · ")}</span>
        </span>
        <span className="ck-says">
          {c && (
            <span className="ck-came">
              <Verdict check={c} />
              {c.state !== "running" && <span className="ck-note">{fmtAgo(c.at)}</span>}
            </span>
          )}
          {!c && <span className="ck-note">{trusted ? "" : t("Not checked yet")}</span>}
          {c?.state === "running" && <Hearing check={c} />}
          {c && c.state !== "running" && <Candidates check={c} most={CANDIDATES} />}
          {c?.reading && c.reading.distance !== null && (
            <span className="ck-note">{t("Distance from the trusted account; under 0.25 fits")}</span>
          )}
          {c?.error && (
            <span className="ck-error" title={c.error}>
              {c.error}
            </span>
          )}
        </span>
      </label>
      {onTrust && (
        <button type="button" className="ck-trust" aria-pressed={trusted} disabled={locked} onClick={onTrust}>
          {trusted ? t("Compared with") : t("Compare with this")}
        </button>
      )}
    </div>
  );
}
