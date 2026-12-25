// The reader's own tabs over Analysis, kept beside the plugin's settings: the page is sandboxed and has no storage of
// its own, and what the reader named is no cache.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  type AnalysisTab,
  type AnalysisTabs,
  cleanName,
  MAX_TAB_NAME,
  tabParams,
  tabProblem,
} from "../shared/analysisTabs.ts";
import { msg } from "../shared/i18n.ts";
import { TextError } from "./magpie.ts";

function readTab(v: unknown): AnalysisTab[] {
  const { id, name, params } = (v ?? {}) as Partial<Record<keyof AnalysisTab, unknown>>;
  if (typeof id !== "string" || !id || !cleanName(name) || !params || typeof params !== "object") return [];
  return [{ id, name: cleanName(name).slice(0, MAX_TAB_NAME), params: tabParams(Object.entries(params)) }];
}

export class AnalysisTabStore {
  /** "" keeps the tabs in memory only. */
  private readonly file: string;
  private tabs: AnalysisTabs = { version: 0, list: [] };

  constructor(file = "") {
    this.file = file;
    if (!file) return;
    try {
      const { version, list } = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<AnalysisTabs>;
      if (Array.isArray(list)) this.tabs = { version: Number(version) || 0, list: list.flatMap(readTab) };
    } catch {
      // None kept yet, or a file that does not parse.
    }
  }

  all(): AnalysisTabs {
    return this.tabs;
  }

  /**
   * Keeps the table of the address `q` as `name`: in the tab `id` names, which is made when there is none, or in a new
   * one. Without `q` the tab is only renamed.
   */
  save({ id, name, q }: { id: string; name: string; q: string }): AnalysisTabs {
    const { list } = this.tabs;
    const known = list.find((x) => x.id === id);
    const named = cleanName(name) || known?.name || "";
    const problem = tabProblem(list, id, named);
    if (problem) throw new TextError(problem.text, problem.vars, problem.status);
    const params = q ? tabParams(new URLSearchParams(q)) : known?.params;
    if (!params) throw new TextError(msg("This tab was deleted"), {}, 404);
    const tab = { id: known?.id || id || crypto.randomUUID(), name: named, params };
    if (known) return this.keep(list.map((x) => (x === known ? tab : x)));
    return this.keep([...list, tab]);
  }

  remove(id: string): AnalysisTabs {
    const { list } = this.tabs;
    return list.some((x) => x.id === id) ? this.keep(list.filter((x) => x.id !== id)) : this.tabs;
  }

  /** Written before it counts: a tab that could not be kept is an error, not a tab that is gone after a restart. */
  private keep(list: AnalysisTab[]): AnalysisTabs {
    const next = { version: Math.max(this.tabs.version + 1, Date.now()), list };
    if (this.file) {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    }
    this.tabs = next;
    return next;
  }
}
