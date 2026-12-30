// A list that loads more as its end is neared: the rows a page adds are asked for alone and put after those shown, which
// stay as they are. The figures over the list, and its first rows, are read again while it is short, and once the reader
// of a long one is back at its top.
import type { PageState } from "../shared/types";
import type { EventRow, RecordRow } from "../shared/views";

/** Pages up to which a list is read again as a whole when its records change. */
export const FOLLOWED_PAGES = 3;

const recordKey = (r: RecordRow): string => `${r.t}|${r.routeId || [r.session, r.model, r.in, r.out].join("/")}`;
const eventKey = (e: EventRow): string => [e.t, e.keyId, e.model, e.accountId, e.status, e.ms, e.session].join("|");

/** `shown` with the rows of `more` it does not have: a row may come twice, as new ones push those after them on. */
function joined<R>(shown: readonly R[], more: readonly R[], keyOf: (row: R) => string): R[] {
  const known = new Set(shown.map(keyOf));
  return [...shown, ...more.filter((x) => !known.has(keyOf(x)))];
}

/** How many pages of its list a view shows; 1 for a view without one. */
export function pagesShown({ data }: PageState): number {
  return data && "page" in data ? data.page : 1;
}

/** The view `shown` with the rows that `next` adds; null when that is of another list. */
export function withMore(shown: PageState, next: PageState): PageState | null {
  if (shown.view === "anomalies" && next.view === "anomalies" && shown.data && next.data) {
    const { events, page, pages, shownTotal } = next.data;
    return {
      ...shown,
      data: { ...shown.data, page, pages, shownTotal, events: joined(shown.data.events, events, eventKey) },
    };
  }
  if (shown.view !== "requests" || next.view !== "requests" || !shown.data || !next.data) return null;
  const [a, b] = [shown.data, next.data];
  const { page, pages, shownTotal } = b;
  const at = { page, pages, shownTotal };
  if (a.mode === "sessions" && b.mode === "sessions")
    return { ...shown, data: { ...a, ...at, sessions: joined(a.sessions, b.sessions, (x) => x.id) } };
  if (a.mode === "questions" && b.mode === "questions")
    return {
      ...shown,
      data: { ...a, ...at, questions: joined(a.questions, b.questions, (x) => `${x.session} ${x.at}`) },
    };
  if (a.mode === "records" && b.mode === "records")
    return { ...shown, data: { ...a, ...at, records: joined(a.records, b.records, recordKey) } };
  return null;
}
