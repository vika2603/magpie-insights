// Back and forward through the page's own steps: view switches, filters, drill-downs and pages.
// - Fetch mode keeps the steps in memory. The frame's session history is shared with magpie's window
//   and every other plugin frame, so history.back() could undo another frame's navigation instead.
// - Navigation mode has no choice: every step is a page load and so a session history entry. Each
//   entry's state records its depth among the page's steps and the deepest step after it; the next
//   document learns them from the HIST_PARAM it is loaded with.
// Each entry also keeps the scroll position its page was left at (keepScroll), for a reload or a return to it.

import { viewKey } from "./viewCache";

/** URL parameter `depth.top` that hands a navigation-mode step's position to the document it loads. */
const HIST_PARAM = "hist";
const STATE_KEY = "insightsStep";
const MAX_STEPS = 50;

export interface StepAvailability {
  back: boolean;
  forward: boolean;
}

interface Step {
  /** What tells the step from every other of the page, for what is kept of it (stepMemory.ts). */
  id: number;
  search: string;
  y: number;
  /** The `data-focus-key` of the control that left the step, focused again on coming back. */
  focus?: string;
}

/** Steps of a fetch-mode page. `search` is compared without the page-only parameters. */
export class StepStack {
  private readonly steps: Step[];
  private at = 0;
  private lastId = 0;

  constructor(search: string) {
    this.steps = [{ id: 0, search, y: 0 }];
  }

  current(): string {
    return this.steps[this.at].search;
  }

  currentId(): number {
    return this.steps[this.at].id;
  }

  /** A new step after the current one; the steps ahead of it are dropped, as a browser does. */
  record(search: string, leavingY: number, leavingFocus?: string): void {
    this.steps[this.at].y = leavingY;
    this.steps[this.at].focus = leavingFocus;
    this.steps.splice(this.at + 1);
    this.steps.push({ id: ++this.lastId, search, y: 0 });
    if (this.steps.length > MAX_STEPS) this.steps.shift();
    this.at = this.steps.length - 1;
  }

  /** The current step's address changed without a new step (refresh, sort, a fresher copy). */
  replace(search: string): void {
    this.steps[this.at].search = search;
  }

  /** Moves `delta` steps; the step to show, or null at either end. */
  move(delta: -1 | 1, leavingY: number, leavingFocus?: string): Step | null {
    const to = this.at + delta;
    if (to < 0 || to >= this.steps.length) return null;
    this.steps[this.at].y = leavingY;
    this.steps[this.at].focus = leavingFocus;
    this.at = to;
    return this.steps[to];
  }

  availability(): StepAvailability {
    return { back: this.at > 0, forward: this.at < this.steps.length - 1 };
  }
}

const SCROLL_KEY = "insightsScroll";

/**
 * Whether the page keeps its scroll position in its address rather than in its history entry's state. A document of
 * opaque origin, as in magpie's frames, sandboxed without allow-same-origin, has no sessionStorage; Chrome drops its
 * entry's state on a reload and WebKit keeps none at all, but both keep a change to its address, which a frame does not
 * show.
 */
const inAddress = (): boolean => window.origin === "null";

/**
 * Keeps `y` as the scroll position of the page at `search` for this history entry, which a reload or a return to the
 * entry gives back; false where neither the state nor the address takes it.
 */
export function keepScroll(search: string, y: number): boolean {
  try {
    const prev = window.history.state;
    if (inAddress()) {
      const q = new URLSearchParams(search.slice(1));
      if (y > 0) q.set("y", String(y));
      else q.delete("y");
      window.history.replaceState(prev, "", `?${q}`);
      return new URLSearchParams(window.location.search).get("y") === q.get("y");
    }
    const base = prev && typeof prev === "object" ? prev : {};
    window.history.replaceState({ ...base, [SCROLL_KEY]: { page: viewKey(search), y } }, "");
    return (window.history.state as Record<string, { y?: number }> | null)?.[SCROLL_KEY]?.y === y;
  } catch {
    /* a frame that refuses replaceState */
    return false;
  }
}

/** The scroll position kept for the page at `q`: its entry's, else the one its address names. */
export function keptScroll(q: URLSearchParams): number {
  const kept = (window.history.state as Record<string, { page?: string; y?: number }> | null)?.[SCROLL_KEY];
  if (kept && kept.page === viewKey(`?${q}`) && Number.isFinite(kept.y)) return kept.y as number;
  return Number(q.get("y")) || 0;
}

interface Position {
  depth: number;
  top: number;
}

const parsePosition = (raw: string | null): Position | null => {
  const m = /^(\d{1,4})\.(\d{1,4})$/.exec(raw || "");
  if (!m) return null;
  const depth = Number(m[1]);
  return { depth, top: Math.max(depth, Number(m[2])) };
};

const statePosition = (): Position | null => {
  const s = (window.history.state as Record<string, unknown> | null)?.[STATE_KEY] as Position | undefined;
  return s && Number.isInteger(s.depth) && Number.isInteger(s.top) ? s : null;
};

const saveState = (pos: Position, search?: string): void => {
  try {
    const prev = window.history.state;
    const next = { ...(prev && typeof prev === "object" ? prev : {}), [STATE_KEY]: pos };
    if (search === undefined) window.history.replaceState(next, "");
    else window.history.replaceState(next, "", search);
  } catch {
    /* a frame that refuses it keeps HIST_PARAM in its URL instead */
  }
};

/**
 * This document's position among the navigation-mode steps. Takes HIST_PARAM out of `q` and keeps
 * the position in the entry's state, which the browser gives back when the reader returns to it.
 */
export function takePosition(q: URLSearchParams): Position {
  const fromUrl = parsePosition(q.get(HIST_PARAM));
  q.delete(HIST_PARAM);
  const pos = fromUrl || statePosition() || { depth: 0, top: 0 };
  saveState(pos, fromUrl ? `?${q}` : undefined);
  return pos;
}

export function positionAvailability(pos: Position): StepAvailability {
  return { back: pos.depth > 0, forward: pos.top > pos.depth };
}

/**
 * `href` with the position of the document it loads. A new step makes this entry's deepest step the
 * next one, since the browser drops the entries ahead of it.
 */
export function hrefWithPosition(href: string, pos: Position, newStep: boolean): string {
  const next = newStep ? { depth: pos.depth + 1, top: pos.depth + 1 } : pos;
  if (newStep) saveState({ depth: pos.depth, top: next.top });
  const [path, query = ""] = href.split("?");
  const q = new URLSearchParams(query);
  q.set(HIST_PARAM, `${next.depth}.${next.top}`);
  return `${path}?${q}`;
}
