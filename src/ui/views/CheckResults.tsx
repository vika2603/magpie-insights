// What the checks of the accounts and models picked came to: the outcome in a line, then each, with accounts as rows and
// models as columns where there are several of both.
import type React from "react";
import { Fragment, useState } from "react";
import { type AccountToCheck, type Check, type ChecksAnswer, CLIENT_NAMES, sameWay } from "../../shared/fingerprint";
import { t } from "../../shared/i18n";
import { blocksOf, type Cell, type Column, canAsk, keyOf, nameOf, tipOf } from "../checkCells";
import { Card } from "../components/Primitives";
import { fmtAgo } from "../format";
import { useSize } from "../useSize";
import { CheckDetails } from "./CheckDetails";
import { CheckDial } from "./CheckDial";
import { CheckMatrix } from "./CheckMatrix";
import { CheckTile, outcomeOf, progressOf, Score, Verdict, wayName, worstFirst } from "./CheckTile";

/** The most cells drawn as fingerprints, by themselves and in a table; more are a matrix. */
const MOST_TILES = 6;
const MOST_IN_TABLE = 12;
/** The most accounts named beside the outcome. */
const MOST_NAMED = 4;
/** A table's room for the names of its rows, and for a column. */
const NAMES_WIDTH = 120;
const COLUMN_WIDTH = 238;

function outcome(checks: readonly Check[]): { text: string; tone: string } {
  const all = checks.length;
  const count = (tone: string) => checks.filter((c) => outcomeOf(c).tone === tone).length;
  const going = checks.filter((c) => c.state === "running").length;
  if (going) return { text: `${t("Checking")} ${all - going}/${all}`, tone: "running" };
  if (count("differs"))
    return { text: t("{n} of {all} {n:does|do} not fit", { n: count("differs"), all }), tone: "differs" };
  if (count("suspect"))
    return { text: t("{n} of {all} {n:is|are} doubtful", { n: count("suspect"), all }), tone: "suspect" };
  if (count("failed")) return { text: t("{n} of {all} failed", { n: count("failed"), all }), tone: "failed" };
  if (count("match") === all) return { text: t("All {n} fit", { n: all }), tone: "match" };
  return { text: t("{n} of {all} {n:fits|fit}", { n: count("match"), all }), tone: "" };
}

/** How many came to each outcome, by its tone, the worst first. */
function countsOf(checks: readonly Check[]): Map<string, { text: string; n: number }> {
  const counts = new Map<string, { text: string; n: number }>();
  for (const { text, tone } of worstFirst(checks).map(outcomeOf))
    counts.set(tone, { text, n: (counts.get(tone)?.n ?? 0) + 1 });
  return counts;
}

function Headline({
  checks,
  names,
  only,
  onOnly,
}: {
  checks: readonly Check[];
  names: ReadonlyMap<string, string>;
  /** The outcome that alone is shown, by its tone. */
  only: string;
  onOnly: (tone: string) => void;
}) {
  const { text, tone } = outcome(checks);
  const about = tone === "running" ? "differs" : tone;
  const bad = about === "differs" || about === "suspect" ? checks.filter((c) => outcomeOf(c).tone === about) : [];
  const who = [...new Set(bad.map((c) => c.account))].map((pin) => names.get(pin) ?? pin);
  const counts = countsOf(checks);
  const rounds = checks.flatMap((c) => c.rounds);
  const sum = (of: "ended" | "requests") => rounds.reduce((n, r) => n + r[of], 0);
  return (
    <header className="ck-head">
      <h2 className={tone} aria-live="polite">
        {text}
      </h2>
      {names.size > 1 && who.length > 0 && (
        <span className="ck-bad" title={who.join("\n")}>
          {who.slice(0, MOST_NAMED).map((name) => (
            <span key={name}>
              <i className={`ck-dot ${about}`} />
              {name}
            </span>
          ))}
          {who.length > MOST_NAMED && <span>+{who.length - MOST_NAMED}</span>}
        </span>
      )}
      {checks.length > MOST_TILES && counts.size > 1 && (
        <span className="ck-counts" role="group" aria-label={t("Result")}>
          {[...counts].map(([key, { text: name, n }]) => (
            <button
              key={key}
              type="button"
              className={only === key ? "ck-count on" : "ck-count"}
              aria-pressed={only === key}
              onClick={() => onOnly(only === key ? "" : key)}
            >
              <i className={`ck-dot ${key}`} aria-hidden="true" />
              {name} <b>{n}</b>
            </button>
          ))}
        </span>
      )}
      {tone === "running" && (
        <span className="ck-progress" aria-hidden="true">
          <i style={{ width: `${(100 * sum("ended")) / Math.max(1, sum("requests"))}%` }} />
        </span>
      )}
    </header>
  );
}

export function CheckResults({
  answer,
  detector,
  columns,
  accounts,
  locked,
  onMore,
}: {
  answer: ChecksAnswer;
  detector: string;
  columns: readonly Column[];
  accounts: readonly AccountToCheck[];
  locked: boolean;
  onMore: (check: Check) => void;
}) {
  const [open, setOpen] = useState("");
  const [picked, setPicked] = useState("");
  const [box, setBox] = useState<HTMLElement | null>(null);
  const width = useSize(box, false).w;
  const cellAt = (account: AccountToCheck, col: Column): Cell => ({
    ...col,
    key: `${keyOf(col)}|${account.pin}`,
    account,
    check: answer.checks.find(
      (c) => c.detector === detector && c.model === col.model.model && c.account === account.pin && sameWay(c, col),
    ),
  });
  const all = columns.flatMap((col) => accounts.filter((a) => canAsk(col, a.pin)).map((a) => cellAt(a, col)));
  const made = all.flatMap((x) => x.check ?? []);
  /** The accounts that failed every check for one reason, which is told once. */
  const out = new Map<AccountToCheck, string>();
  for (const a of accounts) {
    const own = all.filter((x) => x.account === a).map((x) => x.check);
    const why = own[0]?.error;
    if (why && own.length > 1 && own.every((c) => c?.state === "failed" && c.error === why)) out.set(a, why);
  }
  const only = made.some((c) => outcomeOf(c).tone === picked) ? picked : "";
  const cells = all.filter((x) => !out.has(x.account) && (!only || (x.check && outcomeOf(x.check).tone === only)));
  const shown = accounts.filter((a) => cells.some((x) => x.account === a));
  const asked = columns.filter((col) => cells.some((x) => keyOf(x) === keyOf(col)));
  const blocks = blocksOf(cells);
  const several = asked.length > 1 && shown.length > 1 && blocks.length === 1;
  const table =
    several && cells.length <= MOST_IN_TABLE && width >= NAMES_WIDTH + asked.length * COLUMN_WIDTH && width > 0;
  const matrix = !table && (several || cells.length > MOST_TILES);
  const ways = columns.some((x) => x.effort || x.fast);
  const toggle = (id: string) => setOpen(open === id ? "" : id);
  const habitsFor = ({ model: m, check: c }: Cell) =>
    answer.habits[(c?.reading?.verdict === "match" && c.reading.candidates[0]?.model) || (m.known[detector] ?? "")];

  const tile = (x: Cell): React.ReactNode => {
    const { key, account: a, model: m, check: c } = x;
    const by = columns.length > 1 ? [m.model, nameOf(a), a.provider] : [nameOf(a), a.provider];
    return (
      <CheckTile
        key={key}
        title={by[0]}
        note={[...by.slice(1), c && c.via !== "api" && CLIENT_NAMES[c.via], ways && wayName(x)]
          .filter(Boolean)
          .join(" · ")}
        tip={tipOf(a)}
        compact={table}
        check={c}
        habits={habitsFor(x)}
        open={c !== undefined && open === c.id}
        locked={locked}
        onOpen={() => c && toggle(c.id)}
        onMore={() => c && onMore(c)}
      />
    );
  };
  const panel = (among: readonly Cell[]): React.ReactNode => {
    const x = among.find(({ check }) => check && check.id === open);
    const c = x?.check;
    if (!x || !c) return null;
    const details = <CheckDetails check={c} answer={answer} />;
    if (!table && !matrix)
      return (
        <div key="open" className="ck-panel">
          {details}
        </div>
      );
    const about = [nameOf(x.account), x.account.provider, c.via !== "api" && CLIENT_NAMES[c.via], fmtAgo(c.at)];
    return (
      <div key="open" className="ck-panel">
        <header>
          <b>{[x.model.model, ways && wayName(x)].filter(Boolean).join(" · ")}</b>
          <Verdict check={c} />
          <span className="ck-note">{about.filter(Boolean).join(" · ")}</span>
          {c.state !== "running" && (
            <button type="button" className="cfg-btn-sec" disabled={locked} onClick={() => onMore(c)}>
              {t("One more round")}
            </button>
          )}
        </header>
        {matrix ? (
          <div className="ck-whole">
            <CheckDial habits={c.habits} reference={habitsFor(x)} tone={outcomeOf(c).tone} progress={progressOf(c)}>
              <Score check={c} />
            </CheckDial>
            {details}
          </div>
        ) : (
          details
        )}
      </div>
    );
  };

  return (
    <Card className="ck ck-results">
      <div ref={setBox} className="ck-room" />
      {made.length > 1 && (
        <Headline
          checks={made}
          names={new Map(accounts.map((a) => [a.pin, nameOf(a)]))}
          only={only}
          onOnly={setPicked}
        />
      )}
      {(!only || only === "failed") &&
        [...out].map(([a, why]) => (
          <p key={a.pin} className="ck-out">
            <i className="ck-dot failed" />
            <b title={tipOf(a)}>{nameOf(a)}</b>
            <span className="ck-note">{a.provider}</span>
            <span className="ck-why">{why}</span>
          </p>
        ))}
      {!all.length && <p className="ck-note">{t("No account to check.")}</p>}
      {table && (
        <div className="ck-table" style={{ "--ck-columns": asked.length } as React.CSSProperties}>
          <span className="ck-column" />
          {asked.map((col) => (
            <span key={keyOf(col)} className="ck-column">
              <b>{col.model.model}</b>
              {ways && <span className="ck-note">{wayName(col)}</span>}
            </span>
          ))}
          {shown.map((a) => {
            const own = cells.filter((x) => x.account === a);
            return (
              <Fragment key={a.pin}>
                <span className="ck-who ck-row" title={tipOf(a)}>
                  <b>{nameOf(a)}</b>
                  <span className="ck-note">{a.provider}</span>
                </span>
                {asked.map((col) => {
                  const x = own.find((y) => keyOf(y) === keyOf(col));
                  return x ? tile(x) : <span key={keyOf(col)} />;
                })}
                {panel(own)}
              </Fragment>
            );
          })}
        </div>
      )}
      {matrix &&
        blocks.map((block) => (
          <CheckMatrix
            key={block[0].key}
            cells={block}
            columns={asked.filter((col) => block.some((x) => keyOf(x) === keyOf(col)))}
            accounts={shown.filter((a) => block.some((x) => x.account === a))}
            width={width}
            open={open}
            onOpen={toggle}
            panel={panel}
          />
        ))}
      {!table && !matrix && (
        <div className="ck-tiles">{cells.flatMap((x) => [tile(x), x.check?.id === open ? panel([x]) : null])}</div>
      )}
    </Card>
  );
}
