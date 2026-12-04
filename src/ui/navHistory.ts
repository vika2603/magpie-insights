// Back and forward through the page's own steps: view switches, filters, drill-downs and pages.
// - Fetch mode keeps the steps in memory. The frame's session history is shared with magpie's window
//   and every other plugin frame, so history.back() could undo another frame's navigation instead.
// - Navigation mode has no choice: every step is a page load and so a session history entry. Each
//   entry's state records its depth among the page's steps and the deepest step after it; the next
//   document learns them from the HIST_PARAM it is loaded with.

/** URL parameter `depth.top` that hands a navigation-mode step's position to the document it loads. */
export const HIST_PARAM = "hist";
const STATE_KEY = "insightsStep";
const MAX_STEPS = 50;

export interface StepAvailability {
  back: boolean;
  forward: boolean;
}

interface Step {
  search: string;
  y: number;
}

/** Steps of a fetch-mode page. `search` is compared without the page-only parameters. */
export class StepStack {
  private steps: Step[];
  private at = 0;

  constructor(search: string) {
    this.steps = [{ search, y: 0 }];
  }

  current(): string {
    return this.steps[this.at].search;
  }

  /** A new step after the current one; the steps ahead of it are dropped, as a browser does. */
  record(search: string, leavingY: number): void {
    this.steps[this.at].y = leavingY;
    this.steps.splice(this.at + 1);
    this.steps.push({ search, y: 0 });
    if (this.steps.length > MAX_STEPS) this.steps.shift();
    this.at = this.steps.length - 1;
  }

  /** The current step's address changed without a new step (refresh, sort, a fresher copy). */
  replace(search: string): void {
    this.steps[this.at].search = search;
  }

  /** Moves `delta` steps; the step to show, or null at either end. */
  move(delta: -1 | 1, leavingY: number): Step | null {
    const to = this.at + delta;
    if (to < 0 || to >= this.steps.length) return null;
    this.steps[this.at].y = leavingY;
    this.at = to;
    return this.steps[to];
  }

  availability(): StepAvailability {
    return { back: this.at > 0, forward: this.at < this.steps.length - 1 };
  }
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
