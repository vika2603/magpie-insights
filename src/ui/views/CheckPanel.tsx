// What one of several checks came to, opened under its cell.
import { type ChecksAnswer, CLIENT_NAMES } from "../../shared/fingerprint";
import { t } from "../../shared/i18n";
import { type Cell, nameOf } from "../checkCells";
import { fmtAgo } from "../format";
import { CheckDetails } from "./CheckDetails";
import { CheckDial } from "./CheckDial";
import { outcomeOf, progressOf, Score, Verdict, wayName } from "./CheckTile";

/** The habits of the model a cell is held against. */
export const habitsFor = ({ habits }: ChecksAnswer, detector: string, { model: m, check: c }: Cell) =>
  habits[(c?.reading?.verdict === "match" && c.reading.candidates[0]?.model) || (m.known[detector] ?? "")];

export function CheckPanel({
  cell,
  answer,
  ways,
  dial,
  locked = false,
  onMore,
  children,
}: {
  cell: Cell;
  answer: ChecksAnswer;
  /** Whether the way of asking is told. */
  ways: boolean;
  dial: boolean;
  locked?: boolean;
  /** Adds a round; none can be added where it is left out. */
  onMore?: () => void;
  children?: React.ReactNode;
}) {
  const { check: c, account, model } = cell;
  if (!c) return null;
  const about = [nameOf(account), account.provider, c.via !== "api" && CLIENT_NAMES[c.via], fmtAgo(c.at)];
  const details = <CheckDetails check={c} answer={answer} />;
  return (
    <div className="ck-panel">
      <header>
        <b>{[model.model, ways && wayName(cell)].filter(Boolean).join(" · ")}</b>
        <Verdict check={c} />
        <span className="ck-note">{about.filter(Boolean).join(" · ")}</span>
        {onMore && c.state !== "running" && (
          <button type="button" className="cfg-btn-sec" disabled={locked} onClick={onMore}>
            {t("One more round")}
          </button>
        )}
      </header>
      {dial ? (
        <div className="ck-whole">
          <CheckDial
            habits={c.habits}
            reference={habitsFor(answer, c.detector, cell)}
            tone={outcomeOf(c).tone}
            progress={progressOf(c)}
          >
            <Score check={c} />
          </CheckDial>
          {details}
        </div>
      ) : (
        details
      )}
      {children}
    </div>
  );
}
