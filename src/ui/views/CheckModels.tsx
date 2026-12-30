// The models to check.
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ModelToCheck } from "../../shared/fingerprint";
import { t } from "../../shared/i18n";
import { PickChip } from "../components/Controls";
import { PickMenu } from "../components/PickList";
import { fmtCompact } from "../format";

const CHIPS = 7;
/** Of the models picked that are not among those, the most shown as chips. */
const MORE_CHIPS = 3;

/** Takes in or out every model the search has found. */
function PickAll({
  found,
  all,
  chosen,
  onSet,
}: {
  found: readonly string[];
  all: number;
  chosen: readonly string[];
  onSet: (models: string[]) => void;
}) {
  return (
    <div className="ck-pick-all">
      <span className="ck-note">{t("{n}/{all} picked", { n: chosen.length, all })}</span>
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
    const on = [...(strip?.querySelectorAll<HTMLElement>(".pick-chip.on") ?? [])].find((x) => x.dataset.model === last);
    if (strip && on) strip.scrollLeft = on.offsetLeft - (strip.clientWidth - on.offsetWidth) / 2;
  }, [last]);
  const top = models.slice(0, CHIPS).map((m) => m.model);
  const chips = [...top, ...chosen.filter((m) => !top.includes(m)).slice(-MORE_CHIPS)];
  const hidden = chosen.some((m) => !chips.includes(m));
  const items = useMemo(
    () =>
      models.map(({ model, uses }) => ({
        value: model,
        name: model,
        sub: uses ? fmtCompact(uses) : "",
        subTitle: t("Requests in the last 30 days"),
      })),
    [models],
  );
  return (
    <div className="ck-models" role="group" aria-label={t("Model")} ref={stripRef}>
      {chips.map((model) => {
        const tone = toneOf(model);
        return (
          <PickChip key={model} data-model={model} on={chosen.includes(model)} onClick={() => onPick(model)}>
            {tone && <i className={`ck-dot ${tone}`} aria-hidden="true" />}
            {model}
          </PickChip>
        );
      })}
      {models.length > chips.length && (
        <PickChip
          menu
          aria-haspopup="dialog"
          aria-expanded={anchor !== null}
          onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
        >
          {hidden
            ? t("{n}/{all} picked", { n: chosen.length, all: models.length })
            : t("All {n}", { n: models.length })}
        </PickChip>
      )}
      {anchor &&
        createPortal(
          <PickMenu
            at={anchor}
            label={t("Search model name…")}
            items={items}
            isOn={(m) => chosen.includes(m)}
            onPick={onPick}
            onClose={() => setAnchor(null)}
            multi
            bar={(shown) => (
              <PickAll found={shown.map((x) => x.value)} all={models.length} chosen={chosen} onSet={onSet} />
            )}
          />,
          document.body,
        )}
    </div>
  );
}
