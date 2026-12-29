// The models to check.
import { useEffect, useMemo, useRef, useState } from "react";
import type { ModelToCheck } from "../../shared/fingerprint";
import { t } from "../../shared/i18n";
import { ChevronIcon, SearchIcon } from "../components/Icons";
import { MenuPop } from "../components/Menu";
import { matchItems, useActiveRow } from "../components/Popovers";
import { imeKey } from "../components/Primitives";
import { fmtCompact } from "../format";

const CHIPS = 7;

function AllModels({
  models,
  chosen,
  onPick,
}: {
  models: readonly ModelToCheck[];
  chosen: readonly string[];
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
}: {
  models: readonly ModelToCheck[];
  chosen: readonly string[];
  toneOf: (model: string) => string;
  /** Takes a model in, or out again. */
  onPick: (model: string) => void;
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
  const chips = [...top, ...chosen.filter((m) => !top.includes(m))];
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
          {t("All {n}", { n: models.length })}
          <ChevronIcon />
        </button>
      )}
      {anchor && (
        <MenuPop anchor={anchor} label={t("Model")} role="dialog" width={320} onClose={() => setAnchor(null)}>
          <AllModels models={models} chosen={chosen} onPick={onPick} />
        </MenuPop>
      )}
    </div>
  );
}
