import { useEffect, useState } from "react";
import { flatColumns, sortFitsPage } from "../../shared/analysisTable";
import { MAX_ALSO, METRIC_GROUPS, METRIC_NAMES, type Metric } from "../../shared/constants";
import { t } from "../../shared/i18n";
import type { AnalysisData } from "../../shared/views";
import { MenuItem, MenuPop } from "../components/Menu";
import type { UrlChanges } from "../urlState";

/** The metrics beside the table's own in a table without a split, ticked; it stays open while they are picked. */
export function MetricsMenu({
  d,
  anchor,
  onGo,
  onClose,
}: {
  d: AnalysisData;
  anchor: HTMLElement;
  onGo: (changes: UrlChanges, opts?: { replace?: boolean }) => void;
  onClose: () => void;
}) {
  // A tick shows at once, before the table with its column arrives.
  const [picked, setPicked] = useState<readonly Metric[] | null>(null);
  useEffect(() => setPicked(null), [d]);
  const shown = picked ?? flatColumns(d).slice(1);
  const show = (next: readonly Metric[]) => {
    setPicked(next.length ? next : null);
    onGo({ also: next.join() || null, sort: sortFitsPage(d, { also: next }) }, { replace: true });
  };
  return (
    <MenuPop anchor={anchor} label={t("Metrics side by side")} width={380} onClose={onClose}>
      {shown.length >= MAX_ALSO && (
        <p className="menu-note">{t("{n} at most: untick one to pick another", { n: MAX_ALSO })}</p>
      )}
      {METRIC_GROUPS.map((g) => (
        <div key={g.name} role="group" aria-label={t(g.name)} className="menu-group">
          <div className="menu-head">{t(g.name)}</div>
          {g.metrics
            .filter((k) => k !== d.metric)
            .map((k) => {
              const on = shown.includes(k);
              return (
                <MenuItem
                  key={k}
                  checked={on}
                  disabled={on ? shown.length === 1 : shown.length >= MAX_ALSO}
                  onClick={() => show(on ? shown.filter((x) => x !== k) : [...shown, k])}
                >
                  {t(METRIC_NAMES[k])}
                </MenuItem>
              );
            })}
        </div>
      ))}
      {d.also.length > 0 && <MenuItem onClick={() => show([])}>{t("Back to the default columns")}</MenuItem>}
    </MenuPop>
  );
}
