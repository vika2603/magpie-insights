// The checks made before, each opening to its rounds and to its numbers beside those of the model it is held against.
import { useState } from "react";
import { type Check, type ChecksAnswer, CLIENT_NAMES, HABIT_BINS, HABIT_STEP } from "../../shared/fingerprint";
import { t } from "../../shared/i18n";
import { accountLabel } from "../accountNames";
import { deviations } from "../checkLines";
import { ExpandCaret } from "../components/Icons";
import { Card } from "../components/Primitives";
import { fmtAgo, fmtCompact, fmtPct } from "../format";
import { effortName, firstOf, Rounds, Verdict } from "./CheckTile";

const SHOWN = 8;
const HEIGHT = 72;
const WIDTH = 8;
/** Times as often as even, either way, that the height stands for. */
const FULL = 0.8;

const lineOf = (values: readonly number[]): string =>
  deviations(values)
    .map((d, i) => `${(i + 0.5) * WIDTH} ${(0.5 - Math.max(-1, Math.min(1, d / FULL)) / 2) * HEIGHT}`)
    .join("L");

function Spread({ habits, reference }: { habits: readonly number[]; reference?: readonly number[] }) {
  const own = lineOf(habits);
  const wide = HABIT_BINS * WIDTH;
  return (
    <div className="ck-spread">
      <svg viewBox={`0 0 ${wide} ${HEIGHT}`} preserveAspectRatio="none" aria-hidden="true">
        <path className="under" d={`M${WIDTH / 2} ${HEIGHT}L${own}L${wide - WIDTH / 2} ${HEIGHT}Z`} />
        {reference && <path d={`M${lineOf(reference)}`} />}
        <path className="own" d={`M${own}`} />
        {habits.map((n, i) => (
          <rect key={i} x={i * WIDTH} width={WIDTH} height={HEIGHT}>
            <title>{`${i * HABIT_STEP + 1}–${(i + 1) * HABIT_STEP}: ${n}`}</title>
          </rect>
        ))}
      </svg>
      <div className="ck-axis">
        <span>1</span>
        <span>{HABIT_BINS * HABIT_STEP}</span>
      </div>
    </div>
  );
}

function Details({ check: c, answer }: { check: Check; answer: ChecksAnswer }) {
  const known = answer.models.find((m) => m.model === c.model)?.known[c.detector] ?? "";
  const like = c.reading?.verdict === "match" ? (c.reading.candidates[0]?.model ?? known) : known;
  const tokens = c.rounds.reduce((n, r) => n + r.tokens, 0);
  return (
    <div className="ck-details">
      <div>
        {(c.reading?.candidates ?? []).map((x) => (
          <span key={x.model} className="ck-candidate">
            <span className="ck-name">{x.name}</span>
            <span className="n">{fmtPct(x.confidence, 0)}</span>
            <i aria-hidden="true">
              <b style={{ width: `${(x.confidence ?? 0) * 100}%` }} />
            </i>
          </span>
        ))}
        {c.error && !c.reading && <span className="ck-error">{c.error}</span>}
      </div>
      {c.habits && (
        <div>
          <div className="ck-legend">
            <span className="own">{t("This account")}</span>
            {answer.habits[like] && <span className="ref">{like}</span>}
          </div>
          <Spread habits={c.habits} reference={answer.habits[like]} />
        </div>
      )}
      <ol className="ck-each">
        {c.rounds.map((r, i) => (
          <li key={i}>
            <i className={`ck-dot ${r.reading?.verdict ?? r.state}`} />
            <span>{r.error || firstOf(r.reading) || t("Stopped")}</span>
          </li>
        ))}
        <li className="ck-note">{t("{n} tokens", { n: fmtCompact(tokens) })}</li>
      </ol>
    </div>
  );
}

function PastCheck({ check: c, answer }: { check: Check; answer: ChecksAnswer }) {
  const [open, setOpen] = useState(false);
  const a = answer.accounts.find((x) => x.pin === c.account);
  const how = [c.via === "api" ? t("Interface") : CLIENT_NAMES[c.via], c.effort && effortName(c.effort)];
  return (
    <li>
      <button type="button" className="ck-line" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Verdict check={c} />
        <span className="ck-main">
          <b>{c.model}</b>
          <span className="ck-by">
            {[a ? `${a.provider} · ${accountLabel(a.account, a.name, true)}` : c.account, ...how]
              .filter(Boolean)
              .join(" · ")}
          </span>
        </span>
        <span className="ck-name ck-first">{firstOf(c.reading)}</span>
        <Rounds check={c} />
        <span className="ck-note">{fmtAgo(c.at)}</span>
        <ExpandCaret open={open} />
      </button>
      {open && <Details check={c} answer={answer} />}
    </li>
  );
}

export function PastChecks({ checks, answer }: { checks: readonly Check[]; answer: ChecksAnswer }) {
  const [all, setAll] = useState(false);
  if (!checks.length) return null;
  return (
    <Card head={<b>{t("Past checks")}</b>}>
      <ul className="ck-past">
        {checks.slice(0, all ? undefined : SHOWN).map((c) => (
          <PastCheck key={c.id} check={c} answer={answer} />
        ))}
      </ul>
      {checks.length > SHOWN && !all && (
        <button type="button" className="text" onClick={() => setAll(true)}>
          {t("Show all")}
        </button>
      )}
    </Card>
  );
}
