// The checks made before, a run a line: when it was, what was checked, and what each account came to.
import { useState } from "react";
import { type Check, type ChecksAnswer, CLIENT_NAMES, likeOf } from "../../shared/fingerprint";
import { t } from "../../shared/i18n";
import { type Cell, cellsOf, nameOf, tipOf } from "../checkCells";
import { ExpandCaret, TrashIcon } from "../components/Icons";
import { Card } from "../components/Primitives";
import { fmtAgo, fmtClock } from "../format";
import { useSize } from "../useSize";
import { CheckMatrices } from "./CheckMatrix";
import { CheckPanel } from "./CheckPanel";
import { outcomeOf, wayName, worstFirst } from "./CheckTile";

const SHOWN = 6;
const MOST_ACCOUNTS = 4;

/** The time of day, with the date where that is not today. */
function timeOf(iso: string): string {
  const [day, time] = fmtClock(iso).split(" ");
  return fmtClock(new Date().toISOString()).startsWith(day) ? time : `${day} ${time}`;
}

/** What an account's checks came to: the worst outcome of those not stopped, and how many had it unless all did. */
function toldOf(checks: readonly Check[]): { text: string; tone: string } {
  const ended = checks.filter((c) => c.state !== "stopped");
  const { text, tone } = outcomeOf(worstFirst(ended.length ? ended : checks)[0]);
  const same = checks.filter((c) => outcomeOf(c).tone === tone);
  const like = tone === "differs" || tone === "suspect" ? [...new Set(same.map(likeOf))] : [];
  const what = like.length === 1 && like[0] ? t("Like {model}", { model: like[0] }) : text;
  return { tone, text: same.length < checks.length ? `${what} ${same.length}/${checks.length}` : what };
}

function RunCells({ cells, answer }: { cells: readonly Cell[]; answer: ChecksAnswer }) {
  const [open, setOpen] = useState(cells.length === 1 ? cells[0].check?.id : "");
  const [box, setBox] = useState<HTMLElement | null>(null);
  const width = useSize(box, false).w;
  const ways = cells.some((x) => x.effort || x.fast);
  const panel = (among: readonly Cell[]) => {
    const cell = among.find((x) => x.check?.id === open);
    return cell && <CheckPanel key="open" cell={cell} answer={answer} ways={ways} dial />;
  };
  return (
    <div className="ck-run" ref={setBox}>
      {cells.length === 1 ? (
        panel(cells)
      ) : (
        <CheckMatrices
          cells={cells}
          width={width}
          open={open ?? ""}
          onOpen={(id) => setOpen(open === id ? "" : id)}
          panel={panel}
        />
      )}
    </div>
  );
}

function PastRun({
  checks,
  answer,
  onDelete,
}: {
  checks: readonly Check[];
  answer: ChecksAnswer;
  onDelete: () => void;
}) {
  const [open, setOpen] = useState(false);
  const cells = cellsOf(checks, answer);
  const at = checks.map((c) => c.at).sort()[0];
  const ways = [...new Set(checks.map(wayName))];
  const about = [
    (ways.length > 1 || checks[0].effort || checks[0].fast) && ways.join(" / "),
    ...new Set(checks.map((c) => (c.via === "api" ? t("Interface") : CLIENT_NAMES[c.via]))),
    checks[0].scheduled && t("Scheduled"),
  ];
  const accounts = worstFirst(checks)
    .map((c) => c.account)
    .filter((pin, i, all) => all.indexOf(pin) === i)
    .map((pin) => ({
      account: cells.find((x) => x.account.pin === pin)?.account,
      ...toldOf(checks.filter((c) => c.account === pin)),
    }));
  return (
    <li>
      <div className="ck-line">
        <button type="button" className="ck-line-open" aria-expanded={open} onClick={() => setOpen(!open)}>
          <span className="ck-time" title={fmtAgo(at)}>
            {timeOf(at)}
          </span>
          <span className="ck-main">
            <b>{[...new Set(checks.map((c) => c.model))].join(", ")}</b>
            <span className="ck-by">{about.filter(Boolean).join(" · ")}</span>
          </span>
          <span className="ck-went">
            {accounts.slice(0, MOST_ACCOUNTS).map(
              ({ account, text, tone }) =>
                account && (
                  <span key={account.pin} title={tipOf(account)}>
                    <i className={`ck-dot ${tone}`} aria-hidden="true" />
                    <b>{nameOf(account)}</b>
                    <span className={tone}>{text}</span>
                  </span>
                ),
            )}
            {accounts.length > MOST_ACCOUNTS && <span>+{accounts.length - MOST_ACCOUNTS}</span>}
          </span>
          <ExpandCaret open={open} />
        </button>
        <button
          type="button"
          className="text icon-btn ck-delete"
          title={t("Delete this run")}
          aria-label={t("Delete this run")}
          onClick={onDelete}
        >
          <TrashIcon />
        </button>
      </div>
      {open && <RunCells cells={cells} answer={answer} />}
    </li>
  );
}

export function PastChecks({ answer, onDelete }: { answer: ChecksAnswer; onDelete: (run?: string) => void }) {
  const [all, setAll] = useState(false);
  const [sure, setSure] = useState(false);
  const runs = [...new Set(answer.checks.map((c) => c.run))]
    .map((run) => answer.checks.filter((c) => c.run === run))
    .filter((run) => run.every((c) => c.state !== "running") && run.some((c) => c.state !== "stopped"));
  if (!runs.length) return null;
  return (
    <Card
      head={
        <>
          <b>{t("Past checks")}</b>
          <button
            type="button"
            className={sure ? "text ck-clear sure" : "text ck-clear"}
            onBlur={() => setSure(false)}
            onClick={() => {
              setSure(!sure);
              if (sure) onDelete();
            }}
          >
            {sure ? t("Delete all {n}?", { n: runs.length }) : t("Clear")}
          </button>
        </>
      }
    >
      <ul className="ck-past">
        {runs.slice(0, all ? undefined : SHOWN).map((run) => (
          <PastRun key={run[0].run} checks={run} answer={answer} onDelete={() => onDelete(run[0].run)} />
        ))}
      </ul>
      {runs.length > SHOWN && !all && (
        <button type="button" className="text" onClick={() => setAll(true)}>
          {t("Show all")}
        </button>
      )}
    </Card>
  );
}
