// An answer that is JSON and nothing else, as a program has models give them, laid out to be read: short values on a
// line after their names, a long text under its name, and the things of a list one after another.
import { useState } from "react";
import { t } from "../../shared/i18n";
import { fmtCount } from "../format";
import { MarkdownView } from "./MarkdownView";

/** The longest text put on a line with others. */
const SHORT_CHARS = 60;
/** How deep lists and objects are laid out, and how many things of one list; what is past either is in the JSON. */
const MAX_DEPTH = 5;
const MAX_ITEMS = 200;

const isHeld = (v: unknown): v is object => typeof v === "object" && v !== null;

const isShort = (v: unknown): boolean =>
  isHeld(v) ? Object.keys(v).length === 0 : String(v).length <= SHORT_CHARS && !String(v).includes("\n");

const shortText = (v: unknown): string => (isHeld(v) || v === "" ? t("(empty)") : String(v));

/** The names with a long value in any of the things of a list, which all of them then have in the same place. */
const longIn = (list: readonly unknown[]): ReadonlySet<string> =>
  new Set(list.flatMap((x) => (isHeld(x) ? Object.entries(x).flatMap(([name, v]) => (isShort(v) ? [] : [name])) : [])));

function Fields({ of, depth, long = longIn([of]) }: { of: object; depth: number; long?: ReadonlySet<string> }) {
  const all = Object.entries(of);
  const short = all.filter(([name]) => !long.has(name));
  return (
    <>
      {short.length > 0 && (
        <dl className="jv-short">
          {short.map(([name, v]) => (
            <div key={name}>
              <dt>{name}</dt>
              <dd>{shortText(v)}</dd>
            </div>
          ))}
        </dl>
      )}
      {all
        .filter(([name]) => long.has(name))
        .map(([name, v]) => (
          <div key={name} className="jv-long">
            <div className="jv-name">
              {name}
              {Array.isArray(v) && ` ${fmtCount(v.length)}`}
            </div>
            {isShort(v) ? <p>{shortText(v)}</p> : <Value of={v} depth={depth + 1} />}
          </div>
        ))}
    </>
  );
}

function Value({ of, depth }: { of: unknown; depth: number }) {
  if (!isHeld(of)) return <MarkdownView text={String(of)} />;
  if (depth > MAX_DEPTH) return <pre className="sp-pre">{JSON.stringify(of, null, 2)}</pre>;
  if (!Array.isArray(of)) return <Fields of={of} depth={depth} />;
  const long = longIn(of);
  return (
    <ol className={`jv-list${of.every((v) => !isHeld(v)) ? " plain" : ""}`}>
      {of.slice(0, MAX_ITEMS).map((v, i) => (
        <li key={i}>
          {isHeld(v) && !Array.isArray(v) && depth < MAX_DEPTH ? (
            <Fields of={v} depth={depth + 1} long={long} />
          ) : (
            <Value of={v} depth={depth + 1} />
          )}
        </li>
      ))}
      {of.length > MAX_ITEMS && <li>{t("{n} more", { n: fmtCount(of.length - MAX_ITEMS) })}</li>}
    </ol>
  );
}

export function JsonView({ of }: { of: object }) {
  const [raw, setRaw] = useState(false);
  return (
    <div className="jv">
      {raw ? <pre className="sp-pre">{JSON.stringify(of, null, 2)}</pre> : <Value of={of} depth={0} />}
      <button type="button" className="text sp-toggle" aria-pressed={raw} onClick={() => setRaw(!raw)}>
        {raw ? t("Show laid out") : t("Show the JSON")}
      </button>
    </div>
  );
}
