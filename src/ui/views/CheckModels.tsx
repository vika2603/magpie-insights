// The models to check.
import { useEffect, useMemo, useRef, useState } from "react";
import type { ModelToCheck } from "../../shared/fingerprint";
import { t } from "../../shared/i18n";
import { CheckIcon, ChevronIcon, SearchIcon } from "../components/Icons";
import { MenuPop } from "../components/Menu";
import { matchItems, useActiveRow } from "../components/Popovers";
import { imeKey } from "../components/Primitives";
import { fmtCompact } from "../format";

const CHIPS = 7;
/** Of the models picked that are not among those, the most shown as chips. */
const MORE_CHIPS = 3;

function AllModels({
  models,
  chosen,
  onPick,
  onSet,
}: {
  models: readonly ModelToCheck[];
  chosen: readonly string[];
  onPick: (model: string) => void;
  onSet: (models: string[]) => void;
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
  const found = rows.map((x) => x.name);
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
      <div className="ck-pick-all">
        <span className="ck-note">{t("{n}/{all} picked", { n: chosen.length, all: models.length })}</span>
        <button
          type="button"
          className="text"
          disabled={found.every((m) => chosen.includes(m))}
          onClick={() => onSet([...new Set([...chosen, ...found])])}
        >
          {t("Select all")}
        </button>
        <button
          type="button"
          className="text"
          disabled={!found.some((m) => chosen.includes(m))}
          onClick={() => onSet(chosen.filter((m) => !found.includes(m)))}
        >
          {t("Clear")}
        </button>
      </div>
      <ul
        className="cfg-picker-list ck-all"
        role="listbox"
        aria-multiselectable="true"
        aria-label={t("Model")}
        ref={listRef}
      >
        {rows.map(({ name, uses }, i) => (
          <li
            key={name}
            role="option"
            aria-selected={chosen.includes(name)}
            data-i={i}
            className={`cfg-picker-opt${chosen.includes(name) ? " cur" : ""}${i === active ? " sel" : ""}`}
            onMouseEnter={() => setActive(i)}
            onClick={() => onPick(name)}
          >
            <span className="ck-tick">{chosen.includes(name) && <CheckIcon />}</span>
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
  chosen,
  toneOf,
  onPick,
  onSet,
}: {
  models: readonly ModelToCheck[];
  chosen: readonly string[];
  toneOf: (model: string) => string;
  /** Takes a model in, or out again. */
  onPick: (model: string) => void;
  onSet: (models: string[]) => void;
}) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const stripRef = useRef<HTMLDivElement | null>(null);
  const last = chosen.at(-1);
  useEffect(() => {
    const strip = stripRef.current;
    const on = [...(strip?.querySelectorAll<HTMLElement>(".ck-chip.on") ?? [])].find((x) => x.dataset.model === last);
    if (strip && on) strip.scrollLeft = on.offsetLeft - (strip.clientWidth - on.offsetWidth) / 2;
  }, [last]);
  const top = models.slice(0, CHIPS).map((m) => m.model);
  const chips = [...top, ...chosen.filter((m) => !top.includes(m)).slice(-MORE_CHIPS)];
  const hidden = chosen.some((m) => !chips.includes(m));
  return (
    <div className="ck-models" role="group" aria-label={t("Model")} ref={stripRef}>
      {chips.map((model) => {
        const tone = toneOf(model);
        return (
          <button
            key={model}
            type="button"
            data-model={model}
            className={`ck-chip${chosen.includes(model) ? " on" : ""}`}
            aria-pressed={chosen.includes(model)}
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
          {hidden
            ? t("{n}/{all} picked", { n: chosen.length, all: models.length })
            : t("All {n}", { n: models.length })}
          <ChevronIcon />
        </button>
      )}
      {anchor && (
        <MenuPop anchor={anchor} label={t("Model")} role="dialog" width={320} onClose={() => setAnchor(null)}>
          <AllModels models={models} chosen={chosen} onPick={onPick} onSet={onSet} />
        </MenuPop>
      )}
    </div>
  );
}
