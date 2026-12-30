// The tabs over Analysis' filters: ready-made tables, the reader's own after them, and a button that keeps the table on
// screen as one more. The chosen one of the reader's own opens a menu to change it.
import type React from "react";
import { useEffect, useRef, useState } from "react";
import type { Share } from "../../shared/analysisTable";
import {
  type AnalysisTab,
  cleanName,
  type AnalysisTabs as Kept,
  MAX_TAB_NAME,
  tabProblem,
} from "../../shared/analysisTabs";
import { AI_UNDO_DELETE_MS, FILTERS } from "../../shared/constants";
import { filterText } from "../../shared/filters";
import { t } from "../../shared/i18n";
import type { LoadedPage } from "../../shared/types";
import { isPreset, opening, PRESET_TABS, shownParams, tableName, tabOf } from "../analysisTabs";
import { SegGroup } from "../components/Controls";
import { dimLabel, valueName } from "../components/filterSlots";
import { PlusIcon } from "../components/Icons";
import { MenuItem, MenuPop } from "../components/Menu";
import { imeKey } from "../components/Primitives";
import { call, failureMessage, mode, pageToken } from "../transport";
import type { UrlChanges } from "../urlState";
import type { ShowToast } from "../useToast";

/** The reader's tabs by the newest answer: a page shown from the view cache may carry older ones. */
let newest: Kept = { version: -1, list: [] };
/** The reader's own tab the table on screen comes from, though it was changed since. */
let from: AnalysisTab | null = null;

interface Pop {
  kind: "add" | "tab" | "rename";
  anchor: HTMLElement;
}

interface AnalysisTabsProps {
  state: LoadedPage<"analysis">;
  share: Share;
  onGo: (changes: UrlChanges) => void;
  onNotice: ShowToast;
}

export function AnalysisTabs({ state, share, onGo, onNotice }: AnalysisTabsProps) {
  const d = state.data;
  const [, redraw] = useState(0);
  const [pop, setPop] = useState<Pop | null>(null);
  if (state.tabs && state.tabs.version > newest.version) newest = state.tabs;
  const own = newest.list;
  const now = shownParams(d, state.filter, share);
  const { tab, changed } = tabOf(now, own);
  const mine = tab && !isPreset(tab) ? tab : null;
  useEffect(() => {
    if (tab) from = mine;
  }, [tab, mine]);
  const source = mine ?? (tab ? null : (own.find((x) => x.id === from?.id) ?? null));

  /** Changes the reader's tabs; the reason when it could not. A page that cannot fetch loads again with the change. */
  const send = async (body: Record<string, string>): Promise<string> => {
    // Checked here too, as a page load brings no reason back.
    const problem = body.tabDrop ? null : tabProblem(own, body.tabId ?? "", cleanName(body.tabName));
    if (problem) return t(problem.text, problem.vars);
    if ((await mode()) === "navigate") {
      onGo({ ...body, token: pageToken() });
      return "";
    }
    try {
      newest = await call<Kept>("analysis-tab", {}, { body });
      redraw((n) => n + 1);
      return "";
    } catch (e) {
      return failureMessage(e);
    }
  };
  const q = String(new URLSearchParams(now));
  const update = async (x: AnalysisTab) => {
    const error = await send({ tabId: x.id, tabName: x.name, tabQ: q });
    onNotice(error || t("Saved in the tab “{name}”", { name: x.name }));
  };
  const remove = async (x: AnalysisTab) => {
    const error = await send({ tabId: x.id, tabDrop: "1" });
    if (error) onNotice(error);
    else
      onNotice(
        t("Deleted the tab “{name}”", { name: x.name }),
        {
          label: t("Undo"),
          run: () =>
            void send({ tabId: x.id, tabName: x.name, tabQ: String(new URLSearchParams(x.params)) }).then(
              (failed) => failed && onNotice(failed),
            ),
        },
        AI_UNDO_DELETE_MS,
      );
  };

  const filtersOf = (x: AnalysisTab) =>
    FILTERS.filter((k) => x.params[k]).map((k) => `${dimLabel(k)} ${filterText(x.params[k], valueName(state, k))}`);
  const tipOf = (x: AnalysisTab) => [x.name, tableName(x.params, d.dims), ...filtersOf(x)].join(" · ");
  const toggle = (kind: Pop["kind"]) => (anchor: HTMLElement) => setPop((p) => (p ? null : { kind, anchor }));
  const close = () => setPop(null);
  const add = changed ? t("Save as a tab") : t("Add a tab");

  return (
    <div className="aa-tabs">
      <SegGroup
        className="view-tabs aa-presets"
        label={t("Tables to open")}
        items={[
          ...PRESET_TABS.map((x) => [x.id, t(x.name)] as const),
          ...own.map((x) => [x.id, x.name, undefined, tipOf(x)] as const),
        ]}
        current={tab?.id ?? ""}
        menu={mine ? { id: mine.id, open: toggle("tab") } : undefined}
        onSelect={(id) => {
          const x = [...PRESET_TABS, ...own].find((y) => y.id === id);
          if (x) onGo(opening(x, now, source));
        }}
      />
      <button
        type="button"
        className={`aa-tab-add${changed ? " offers" : ""}`}
        aria-label={add}
        title={add}
        aria-haspopup="dialog"
        aria-expanded={pop?.kind === "add"}
        onClick={(e) => toggle("add")(e.currentTarget)}
      >
        <PlusIcon />
        {changed && <span>{t("Save as a tab")}</span>}
      </button>
      {pop?.kind === "add" && (
        <MenuPop anchor={pop.anchor} label={add} role="dialog" width={300} onClose={close}>
          {tab && !changed ? (
            <p className="menu-note">
              {t(
                "This table is the tab “{name}”. Change its rows, columns, figure or filters below, then save it here as a tab of its own.",
                { name: isPreset(tab) ? t(tab.name) : tab.name },
              )}
            </p>
          ) : (
            <NameForm
              first={tableName(now, d.dims).slice(0, MAX_TAB_NAME)}
              act={t("Save as a new tab")}
              note={t(
                "It keeps the figure, rows, columns, order and filters. The time range stays the one picked on the page.",
              )}
              onSave={(name) => send({ tabName: name, tabQ: q })}
              onClose={close}
            >
              {source && (
                <button
                  type="button"
                  className="text action"
                  title={source.name}
                  onClick={() => {
                    close();
                    void update(source);
                  }}
                >
                  {t("Update “{name}”", { name: source.name })}
                </button>
              )}
            </NameForm>
          )}
        </MenuPop>
      )}
      {pop?.kind === "tab" && mine && (
        <MenuPop anchor={pop.anchor} label={mine.name} width={220} onClose={close}>
          {changed && (
            <MenuItem
              onClick={() => {
                close();
                void update(mine);
              }}
            >
              {t("Update to the table shown")}
            </MenuItem>
          )}
          <MenuItem onClick={() => setPop({ kind: "rename", anchor: pop.anchor })}>{t("Rename…")}</MenuItem>
          <MenuItem
            onClick={() => {
              close();
              void remove(mine);
            }}
          >
            {t("Delete this tab")}
          </MenuItem>
        </MenuPop>
      )}
      {pop?.kind === "rename" && mine && (
        <MenuPop anchor={pop.anchor} label={t("Rename the tab")} role="dialog" width={300} onClose={close}>
          <NameForm
            first={mine.name}
            act={t("Rename")}
            onSave={(name) => send({ tabId: mine.id, tabName: name })}
            onClose={close}
          />
        </MenuPop>
      )}
    </div>
  );
}

/** A name to give a tab. Not a <form>: magpie's frame is sandboxed without forms, which then send nothing. */
function NameForm({
  first,
  act,
  note,
  onSave,
  onClose,
  children,
}: {
  first: string;
  act: string;
  note?: string;
  /** Resolves to why it could not be saved, or "". */
  onSave: (name: string) => Promise<string>;
  onClose: () => void;
  /** Another way to save, beside the button. */
  children?: React.ReactNode;
}) {
  const [name, setName] = useState(first);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement | null>(null);
  useEffect(() => input.current?.select(), []);
  const save = async () => {
    if (busy || !name.trim()) return;
    setBusy(true);
    const failed = await onSave(name.trim());
    setBusy(false);
    if (failed) setError(failed);
    else onClose();
  };
  return (
    <div className="aa-tab-form">
      <input
        ref={input}
        className="cfg-input"
        aria-label={t("Name of the tab")}
        placeholder={t("Name of the tab")}
        maxLength={MAX_TAB_NAME}
        value={name}
        onChange={(e) => {
          setName(e.target.value);
          setError("");
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !imeKey(e.nativeEvent)) void save();
        }}
      />
      {error && (
        <p className="bad" role="alert">
          {error}
        </p>
      )}
      {note && <p>{note}</p>}
      <div className="aa-tab-acts">
        <button type="button" className="btn-primary" disabled={busy || !name.trim()} onClick={() => void save()}>
          {act}
        </button>
        {children}
      </div>
    </div>
  );
}
