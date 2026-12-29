// The model to check: the most used ones a click away, the rest in a list with a search.
import { useEffect, useMemo, useRef, useState } from "react";
import type { ModelToCheck } from "../../shared/fingerprint";
import { t } from "../../shared/i18n";
import { ChevronIcon, SearchIcon } from "../components/Icons";
import { MenuPop } from "../components/Menu";
import { matchItems, useActiveRow } from "../components/Popovers";
import { imeKey } from "../components/Primitives";
import { fmtCompact } from "../format";

/** Models that have a chip of their own. */
const CHIPS = 7;

function AllModels({
  models,
  current,
  onPick,
}: {
  models: readonly ModelToCheck[];
  current: string;
  onPick: (model: string) => void;
}) {
  const [query, setQuery] = useState("");
  const rows = useMemo(
    () =>
      matchItems(
        models.map((m) => ({ name: m.model, uses: m.uses })),
        query,
      ),
    [models, query],
  );
  const { active, setActive, listRef, onArrow } = useActiveRow(rows.length, 0);
  return (
    <>
      <div className="cfg-picker-search ck-search">
        <SearchIcon />
        <input
          type="search"
          placeholder={t("Search model name…")}
          aria-label={t("Search model name…")}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
          }}
          onKeyDown={(e) => {
            if (imeKey(e.nativeEvent) || onArrow(e)) return;
            if (e.key === "Enter" && rows[active]) {
              e.preventDefault();
              onPick(rows[active].name);
            }
          }}
        />
      </div>
      <ul className="cfg-picker-list ck-all" role="listbox" aria-label={t("Model")} ref={listRef}>
        {rows.map(({ name, uses }, i) => (
          <li
            key={name}
            role="option"
            aria-selected={name === current}
            data-i={i}
            className={`cfg-picker-opt${name === current ? " cur" : ""}${i === active ? " sel" : ""}`}
            onMouseEnter={() => setActive(i)}
            onClick={() => onPick(name)}
          >
            <span className="label">{name}</span>
            {uses > 0 && (
              <span className="ck-uses" title={t("Requests in the last 30 days")}>
                {fmtCompact(uses)}
              </span>
            )}
          </li>
        ))}
        {!rows.length && <li className="cfg-picker-empty">{t("No matching models")}</li>}
      </ul>
    </>
  );
}

export function CheckModels({
  models,
  current,
  toneOf,
  onPick,
}: {
  models: readonly ModelToCheck[];
  current: string;
  /** What the latest check of a model came to, as a class; "" for one never checked. */
  toneOf: (model: string) => string;
  onPick: (model: string) => void;
}) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const stripRef = useRef<HTMLDivElement | null>(null);
  // On a phone the chips are one strip, which alone scrolls to the model shown; the page stays where it is.
  useEffect(() => {
    const strip = stripRef.current;
    const on = strip?.querySelector<HTMLElement>(".ck-chip.on");
    if (!strip || !on || !current) return;
    strip.scrollLeft = on.offsetLeft - (strip.clientWidth - on.offsetWidth) / 2;
  }, [current]);
  const top = models.slice(0, CHIPS).map((m) => m.model);
  // One picked from the list takes the last chip, so the others stay where they are.
  const chips = !current || top.includes(current) ? top : [...top.slice(0, CHIPS - 1), current];
  return (
    <div className="ck-models" role="group" aria-label={t("Model")} ref={stripRef}>
      {chips.map((model) => {
        const tone = toneOf(model);
        return (
          <button
            key={model}
            type="button"
            className={`ck-chip${model === current ? " on" : ""}`}
            aria-pressed={model === current}
            onClick={() => onPick(model)}
          >
            {tone && <i className={`ck-dot ${tone}`} aria-hidden="true" />}
            {model}
          </button>
        );
      })}
      {models.length > chips.length && (
        <button
          type="button"
          className="ck-chip more"
          aria-haspopup="dialog"
          aria-expanded={anchor !== null}
          onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
        >
          {t("All {n}", { n: models.length })}
          <ChevronIcon />
        </button>
      )}
      {anchor && (
        <MenuPop anchor={anchor} label={t("Model")} role="dialog" width={320} onClose={() => setAnchor(null)}>
          <AllModels
            models={models}
            current={current}
            onPick={(model) => {
              onPick(model);
              setAnchor(null);
            }}
          />
        </MenuPop>
      )}
    </div>
  );
}
