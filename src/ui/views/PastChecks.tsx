// The checks made before, a run a line; each check opens to what it came to.
import { useState } from "react";
import { type Check, type ChecksAnswer, CLIENT_NAMES } from "../../shared/fingerprint";
import { t } from "../../shared/i18n";
import { accountLabel } from "../accountNames";
import { ExpandCaret } from "../components/Icons";
import { Card } from "../components/Primitives";
import { fmtAgo } from "../format";
import { CheckDetails } from "./CheckDetails";
import { firstOf, outcomeOf, Rounds, Verdict, wayName, worstFirst, worstOf } from "./CheckTile";

const SHOWN = 6;
/** The most checks of a run drawn as dots. */
const MOST_DOTS = 20;

function PastCheck({ check: c, answer }: { check: Check; answer: ChecksAnswer }) {
  const [open, setOpen] = useState(false);
  const a = answer.accounts.find((x) => x.pin === c.account);
  const how = [
    c.via === "api" ? t("Interface") : CLIENT_NAMES[c.via],
    (c.effort || c.fast) && wayName(c),
    c.scheduled && t("Scheduled"),
  ];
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
      {open && <CheckDetails check={c} answer={answer} />}
    </li>
  );
}

function PastRun({ checks, answer }: { checks: readonly Check[]; answer: ChecksAnswer }) {
  const [open, setOpen] = useState(false);
  const [first] = checks;
  const worst = worstOf(checks);
  const counts = new Map<string, number>();
  for (const c of checks) counts.set(outcomeOf(c).text, (counts.get(outcomeOf(c).text) ?? 0) + 1);
  const vias = new Set(checks.map((c) => (c.via === "api" ? t("Interface") : CLIENT_NAMES[c.via])));
  return (
    <li>
      <button type="button" className="ck-line" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Verdict check={worst} />
        <span className="ck-main">
          <b>{[...new Set(checks.map((c) => c.model))].join(", ")}</b>
          <span className="ck-by">
            {[
              t("{n} {n:account|accounts}", { n: new Set(checks.map((c) => c.account)).size }),
              ...vias,
              first.scheduled && t("Scheduled"),
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
        </span>
        <span className="ck-name ck-first">{[...counts].map(([text, n]) => `${text} ${n}`).join(" · ")}</span>
        <span className="ck-rounds" aria-hidden="true">
          {(checks.length > MOST_DOTS ? [] : checks).map((c) => (
            <i key={c.id} className={`ck-dot ${outcomeOf(c).tone}`} />
          ))}
        </span>
        <span className="ck-note">{fmtAgo(first.at)}</span>
        <ExpandCaret open={open} />
      </button>
      {open && (
        <ul className="ck-past ck-of-run">
          {worstFirst(checks).map((c) => (
            <PastCheck key={c.id} check={c} answer={answer} />
          ))}
        </ul>
      )}
    </li>
  );
}

export function PastChecks({ checks, answer }: { checks: readonly Check[]; answer: ChecksAnswer }) {
  const [all, setAll] = useState(false);
  const runs = [...new Set(checks.map((c) => c.run))].map((run) => checks.filter((c) => c.run === run));
  if (!runs.length) return null;
  return (
    <Card head={<b>{t("Past checks")}</b>}>
      <ul className="ck-past">
        {runs
          .slice(0, all ? undefined : SHOWN)
          .map((run) =>
            run.length > 1 ? (
              <PastRun key={run[0].run} checks={run} answer={answer} />
            ) : (
              <PastCheck key={run[0].run} check={run[0]} answer={answer} />
            ),
          )}
      </ul>
      {runs.length > SHOWN && !all && (
        <button type="button" className="text" onClick={() => setAll(true)}>
          {t("Show all")}
        </button>
      )}
    </Card>
  );
}
