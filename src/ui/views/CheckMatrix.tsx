// Many checks at once: a figure and a colour each. The accounts are rows and the models groups of columns; where those do
// not fit, the other way round, and where that does not either, a list by account.
import type React from "react";
import { Fragment } from "react";
import { type AccountToCheck, type Check, likeOf } from "../../shared/fingerprint";
import { t } from "../../shared/i18n";
import { blocksOf, type Cell, type Column, keyOf, nameOf, tipOf } from "../checkCells";
import { Elapsed, outcomeOf, progressOf, wayName } from "./CheckTile";

const CELL = 104;
/** On a wide page, rather than a list. */
const NARROW_CELL = 72;
const WIDE_PAGE = 720;
const WIDEST = 280;
/** With more rows than these, and cells this wide, a cell is one line. */
const MOST_TALL = 12;
const LINE_CELL = 170;
/** In one narrower, only the name of a model fits. */
const WORDS_CELL = 140;
const NAMES = 150;
const GAP = 6;

const fits = (columns: number, cell: number, width: number): boolean => NAMES + columns * (cell + GAP) <= width;
const gridOf = (columns: number): React.CSSProperties => ({
  gridTemplateColumns: `minmax(90px, ${NAMES}px) repeat(${columns}, minmax(${NARROW_CELL}px, ${WIDEST}px))`,
});

/** The figure and the words under it; `brief` where there is only room for the name of a model. */
function told(c: Check, brief: boolean): { main: React.ReactNode; more: string } {
  const { text, tone } = outcomeOf(c);
  if (tone === "running") {
    const [ended, requests] = [c.rounds.reduce((n, r) => n + r.ended, 0), c.rounds.reduce((n, r) => n + r.requests, 0)];
    return { main: <Elapsed since={c.at} />, more: `${ended}/${requests}` };
  }
  if (c.reading?.fit == null) return { main: text, more: brief ? "" : (c.error ?? "") };
  const like = tone === "match" ? "" : likeOf(c);
  return {
    main: Math.round(c.reading.fit * 100),
    more: like && !brief ? t("Like {model}", { model: like }) : like || text,
  };
}

function MatrixCell({
  cell: { check: c, account },
  label,
  brief,
  open,
  onOpen,
}: {
  cell: Cell;
  label?: string;
  brief: boolean;
  open: boolean;
  onOpen: (id: string) => void;
}) {
  const name = label && <span className="ck-way">{label}</span>;
  if (!c)
    return (
      <span className="ck-cell none" title={t("Not checked")}>
        {name}
        <b>–</b>
      </span>
    );
  const { text, tone } = outcomeOf(c);
  const { main, more } = told(c, brief);
  const like = likeOf(c);
  return (
    <button
      type="button"
      className={["ck-cell", tone, open && "open"].filter(Boolean).join(" ")}
      title={[
        tipOf(account),
        `${c.model} · ${wayName(c)}`,
        text,
        like && tone !== "match" && t("Like {model}", { model: like }),
        c.error,
      ]
        .filter(Boolean)
        .join("\n")}
      aria-expanded={open}
      onClick={() => onOpen(c.id)}
    >
      {name}
      <b className={typeof main === "number" ? "score" : undefined}>{main}</b>
      {more && <span className="more">{more}</span>}
      {tone === "running" && <i style={{ width: `${progressOf(c) * 100}%` }} />}
    </button>
  );
}

function CheckMatrix({
  cells,
  columns,
  accounts,
  width,
  open,
  onOpen,
  panel,
}: {
  cells: readonly Cell[];
  columns: readonly Column[];
  accounts: readonly AccountToCheck[];
  width: number;
  open: string;
  onOpen: (id: string) => void;
  /** What the one that is open came to, if it is among these. */
  panel: (among: readonly Cell[]) => React.ReactNode;
}) {
  const ways = columns.some((x) => x.effort || x.fast);
  const groups = [...new Set(columns.map((x) => x.model))].map((model) => ({
    model: model.model,
    columns: columns.filter((x) => x.model === model),
  }));
  const cellOf = (a: AccountToCheck, col: Column, label?: string, brief = false) => {
    const key = `${keyOf(col)}|${a.pin}`;
    const cell = cells.find((x) => x.key === key);
    return cell ? (
      <MatrixCell
        key={key}
        cell={cell}
        label={label}
        brief={brief}
        open={open !== "" && cell.check?.id === open}
        onOpen={onOpen}
      />
    ) : (
      <span key={key} />
    );
  };

  const cell = [CELL, ...(width >= WIDE_PAGE ? [NARROW_CELL] : [])].find(
    (x) => fits(columns.length, x, width) || fits(accounts.length, x, width),
  );
  const classOf = (rows: number, across: number) => {
    if (!fits(across, WORDS_CELL, width)) return "ck-matrix brief";
    return rows > MOST_TALL && fits(across, LINE_CELL, width) ? "ck-matrix lines" : "ck-matrix";
  };

  if (accounts.length > 1 && cell && fits(columns.length, cell, width))
    return (
      <div className={classOf(accounts.length, columns.length)} style={gridOf(columns.length)}>
        <span />
        {groups.map((g) => (
          <b key={g.model} className="ck-group" style={{ gridColumn: `span ${g.columns.length}` }}>
            {g.model}
          </b>
        ))}
        {ways && <span />}
        {ways &&
          columns.map((col) => (
            <span key={keyOf(col)} className="ck-way" title={wayName(col)}>
              {wayName(col)}
            </span>
          ))}
        {accounts.map((a) => (
          <Fragment key={a.pin}>
            <span className="ck-name" title={tipOf(a)}>
              {nameOf(a)}
            </span>
            {columns.map((col) => cellOf(a, col, undefined, !fits(columns.length, WORDS_CELL, width)))}
            {panel(cells.filter((x) => x.account === a))}
          </Fragment>
        ))}
      </div>
    );

  if (accounts.length > 1 && cell)
    return (
      <div className={classOf(columns.length, accounts.length)} style={gridOf(accounts.length)}>
        <span className="ck-top" />
        {accounts.map((a) => (
          <b key={a.pin} className="ck-top" title={tipOf(a)}>
            {nameOf(a)}
          </b>
        ))}
        {groups.map((g) => (
          <Fragment key={g.model}>
            {ways && <b className="ck-group whole">{g.model}</b>}
            {g.columns.map((col) => (
              <Fragment key={keyOf(col)}>
                <span className="ck-name">{ways ? wayName(col) : g.model}</span>
                {accounts.map((a) => cellOf(a, col, undefined, !fits(accounts.length, WORDS_CELL, width)))}
                {panel(cells.filter((x) => keyOf(x) === keyOf(col)))}
              </Fragment>
            ))}
          </Fragment>
        ))}
      </div>
    );

  return accounts.map((a) => (
    <section key={a.pin} className="ck-part">
      {accounts.length > 1 && <b className="ck-group">{nameOf(a)}</b>}
      {(ways ? groups : [{ model: "", columns }]).map((g) => {
        const own = g.columns.filter((col) => cells.some((x) => x.key === `${keyOf(col)}|${a.pin}`));
        return (
          own.length > 0 && (
            <Fragment key={g.model}>
              {g.model && <span className="ck-of">{g.model}</span>}
              <div className={ways && !own.some((x) => x.effort && x.fast) ? "ck-listed" : "ck-listed models"}>
                {own.map((col) => cellOf(a, col, ways ? wayName(col) : col.model.model))}
                {panel(cells.filter((x) => x.account === a && own.some((col) => keyOf(col) === keyOf(x))))}
              </div>
            </Fragment>
          )
        );
      })}
    </section>
  ));
}

/** A matrix for each set of accounts that share models. */
export function CheckMatrices({
  cells,
  ...rest
}: Omit<React.ComponentProps<typeof CheckMatrix>, "columns" | "accounts">) {
  return blocksOf(cells).map((block) => (
    <CheckMatrix
      key={block[0].key}
      cells={block}
      columns={[...new Map(block.map((x) => [keyOf(x), x])).values()]}
      accounts={[...new Set(block.map((x) => x.account))]}
      {...rest}
    />
  ));
}
