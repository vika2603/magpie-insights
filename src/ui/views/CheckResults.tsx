// What the checks of the accounts and models picked came to: the outcome in a line, then each, with accounts as rows and
// models as columns where there are several of both.
import type React from "react";
import { Fragment, useState } from "react";
import {
  type AccountToCheck,
  type Check,
  type ChecksAnswer,
  CLIENT_NAMES,
  type ModelToCheck,
  sameWay,
  type Way,
} from "../../shared/fingerprint";
import { t } from "../../shared/i18n";
import { accountLabel, accountTip } from "../accountNames";
import { Card } from "../components/Primitives";
import { CheckDetails } from "./CheckDetails";
import { CheckTile, outcomeOf, wayName } from "./CheckTile";

export interface Column extends Way {
  model: ModelToCheck;
}

export const canAsk = ({ model, fast }: Column, pin: string): boolean =>
  Boolean(model.asked[pin]) && (!fast || model.fast.includes(pin));

const keyOf = ({ model, effort, fast }: Column): string => `${model.model}|${effort}|${fast}`;

/** Of a table's cells, the share that must hold a check for a table to be drawn. */
const FILLED = 0.75;

const nameOf = (a: AccountToCheck): string => accountLabel(a.account, a.name, true);
const tipOf = (a: AccountToCheck): string => `${a.provider} · ${accountTip(a.account, a.name, true)}`;

function outcome(checks: readonly Check[]): { text: string; tone: string } {
  const all = checks.length;
  const count = (tone: string) => checks.filter((c) => outcomeOf(c).tone === tone).length;
  const going = checks.filter((c) => c.state === "running").length;
  if (going) return { text: `${t("Checking")} ${all - going}/${all}`, tone: "running" };
  if (count("differs"))
    return { text: t("{n} of {all} {n:does|do} not fit", { n: count("differs"), all }), tone: "differs" };
  if (count("suspect"))
    return { text: t("{n} of {all} {n:is|are} doubtful", { n: count("suspect"), all }), tone: "suspect" };
  if (count("match") === all) return { text: t("All {n} fit", { n: all }), tone: "match" };
  return { text: t("{n} of {all} {n:fits|fit}", { n: count("match"), all }), tone: "" };
}

function Headline({ checks, names }: { checks: readonly Check[]; names: ReadonlyMap<string, string> }) {
  const { text, tone } = outcome(checks);
  const about = tone === "running" ? "differs" : tone;
  const bad = about === "differs" || about === "suspect" ? checks.filter((c) => outcomeOf(c).tone === about) : [];
  const rounds = checks.flatMap((c) => c.rounds);
  const sum = (of: "ended" | "requests") => rounds.reduce((n, r) => n + r[of], 0);
  return (
    <header className="ck-head">
      <h2 className={tone} aria-live="polite">
        {text}
      </h2>
      {names.size > 1 && bad.length > 0 && (
        <span className="ck-bad">
          {[...new Set(bad.map((c) => c.account))].map((pin) => (
            <span key={pin}>
              <i className={`ck-dot ${about}`} />
              {names.get(pin) ?? pin}
            </span>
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
  const cellAt = (account: AccountToCheck, col: Column) => ({
    ...col,
    key: `${keyOf(col)}|${account.pin}`,
    account,
    check: answer.checks.find(
      (c) => c.detector === detector && c.model === col.model.model && c.account === account.pin && sameWay(c, col),
    ),
  });
  const cells = columns.flatMap((col) => accounts.filter((a) => canAsk(col, a.pin)).map((a) => cellAt(a, col)));
  const made = cells.flatMap((x) => x.check ?? []);
  const table = columns.length > 1 && accounts.length > 1 && cells.length >= FILLED * columns.length * accounts.length;
  const ways = columns.some((x) => x.effort || x.fast);

  const tile = (x: (typeof cells)[number]): React.ReactNode => {
    const { key, account: a, model: m, check: c } = x;
    const fits = c?.reading?.verdict === "match" ? c.reading.candidates[0]?.model : undefined;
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
        habits={answer.habits[fits ?? m.known[detector] ?? ""]}
        open={c !== undefined && open === c.id}
        locked={locked}
        onOpen={() => c && setOpen(open === c.id ? "" : c.id)}
        onMore={() => c && onMore(c)}
      />
    );
  };
  const panel = (among: typeof cells): React.ReactNode => {
    const x = among.find(({ check }) => check && check.id === open);
    return (
      x?.check && (
        <div key="open" className="ck-panel">
          {table && <b>{[x.model.model, ways && wayName(x)].filter(Boolean).join(" · ")}</b>}
          <CheckDetails check={x.check} answer={answer} />
        </div>
      )
    );
  };

  return (
    <Card className="ck ck-results">
      {made.length > 1 && <Headline checks={made} names={new Map(accounts.map((a) => [a.pin, nameOf(a)]))} />}
      {!cells.length && <p className="ck-note">{t("No account to check.")}</p>}
      {table ? (
        <div className="ck-table" style={{ "--ck-columns": columns.length } as React.CSSProperties}>
          <span className="ck-column" />
          {columns.map((col) => (
            <span key={keyOf(col)} className="ck-column">
              {col.model.model}
              {ways && <span className="ck-note">{wayName(col)}</span>}
            </span>
          ))}
          {accounts.map((a) => {
            const own = cells.filter((x) => x.account === a);
            return (
              <Fragment key={a.pin}>
                <span className="ck-who ck-row" title={tipOf(a)}>
                  <b>{nameOf(a)}</b>
                  <span className="ck-note">{a.provider}</span>
                </span>
                {columns.map((col) => {
                  const x = own.find((y) => y.model === col.model && sameWay(y, col));
                  return x ? tile(x) : <span key={keyOf(col)} className="ck-empty" />;
                })}
                {panel(own)}
              </Fragment>
            );
          })}
        </div>
      ) : (
        <div className="ck-tiles">{cells.flatMap((x) => [tile(x), x.check?.id === open ? panel([x]) : null])}</div>
      )}
    </Card>
  );
}
