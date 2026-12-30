// The questions list: what the user asked in any session, by what the requests made for it came to. When each was asked
// is read from the agents' own files (sessions/asked.ts) of the sessions magpie lists; the figures are the ledger's, of
// the range's requests that pass the filters, so that with those of no question they come to the range's cost.
import { QUESTION_COLUMNS, type QuestionColumn } from "../../shared/constants.ts";
import { costliest } from "../../shared/session.ts";
import { sortingOf } from "../../shared/sorting.ts";
import type { QuestionRow, QuestionsData } from "../../shared/views.ts";
import { type Asked, questionFinder, readsQuestions } from "../sessions/asked.ts";
import type { MagpieSession } from "../sessions/magpie.ts";
import { eachRow, finish, isUsage, select } from "../stats.ts";
import { localStamp } from "../util.ts";
import { agentNames } from "./common.ts";
import { filtersOf } from "./filter.ts";
import {
  addTo,
  type ColumnValues,
  emptyTally,
  hasWords,
  modelsOf,
  orderBy,
  pageOf,
  type Tally,
  wordsOf,
} from "./listing.ts";
import { countSessions, folderName, type Listed, rangeFigures, type SessionsSource } from "./sessions.ts";
import type { ViewContext } from "./types.ts";

const QUESTION_PAGE_SIZE = 30;
/** Agents' files read at once. */
const FILES_AT_ONCE = 4;

/** A session with its questions, and at the place of each the requests made for it, once there is one. */
interface AskedSession {
  session: MagpieSession;
  asked: readonly Asked[];
  find: ReturnType<typeof questionFinder>;
  spent: Map<number, Tally & { end: number }>;
}

const COLUMN_VALUES: ColumnValues<QuestionRow, QuestionColumn> = {
  cost: (q) => q.cost,
  calls: (q) => q.calls,
  maxContext: (q) => q.maxContext,
  ms: (q) => q.ms,
  recent: (q) => Date.parse(q.t),
  hitRate: (q) => q.hitRate,
  model: (q) => q.topModel,
};

/** The sessions with requests in the window that pass the filters, and that magpie lists. */
function sessionsIn({ ledger, ui, win }: ViewContext, listed: Listed): MagpieSession[] {
  const ids = new Set<string>();
  const { tb, idx } = select(ledger.rowsFor([win]), win, filtersOf(ui));
  for (let k = 0; k < idx.length; k++) if (isUsage(tb, idx[k])) ids.add(tb.session.at(idx[k]));
  return [...ids].flatMap((id) => listed.byId.get(id) ?? []);
}

/** Whether the range has a session whose questions can be read. */
export const hasQuestions = (ctx: ViewContext, listed: Listed): boolean =>
  sessionsIn(ctx, listed).some((s) => readsQuestions(s.agent));

async function readSessions(
  sessions: readonly MagpieSession[],
  source: SessionsSource | null,
): Promise<Map<string, AskedSession>> {
  const out = new Map<string, AskedSession>();
  const read = source?.showText() ? source.asked : undefined;
  if (!read) return out;
  const left = sessions.values();
  const readOn = async (): Promise<void> => {
    for (const session of left) {
      const asked = await read(session.agent, session.file);
      if (asked.length) out.set(session.id, { session, asked, find: questionFinder(asked), spent: new Map() });
    }
  };
  await Promise.all(Array.from({ length: FILES_AT_ONCE }, readOn));
  return out;
}

interface QuestionsOptions {
  sort: string;
  q: string;
  page: number;
  added: boolean;
  whole: boolean;
  listed: Listed;
  brief: ReadonlySet<string>;
  source: SessionsSource | null;
}

export async function questionsList(
  ctx: ViewContext,
  { sort, q, page, added, whole, listed, brief, source }: QuestionsOptions,
): Promise<Omit<QuestionsData, "liveCount" | "asks">> {
  const { ledger, ui, win, clock } = ctx;
  const filters = filtersOf(ui);
  const sessions = await readSessions(sessionsIn(ctx, listed), source);

  eachRow(ledger, win, filters, (tb, i) => {
    const s = isUsage(tb, i) ? sessions.get(tb.session.at(i)) : undefined;
    const at = s ? s.find(tb.t[i], tb.subagent.at(i)) : -1;
    if (!s || at < 0) return;
    let spent = s.spent.get(at);
    if (!spent) s.spent.set(at, (spent = { ...emptyTally(), end: 0 }));
    addTo(spent, tb, i);
    spent.end = Math.max(spent.end, tb.t[i] + tb.ms[i]);
  });

  const nameOf = agentNames(ledger);
  const all = [...sessions.values()].flatMap(({ session, asked, spent }) =>
    [...spent].map(([at, tally]): QuestionRow => {
      const { calls, cost, hitRate } = finish(tally.acc);
      return {
        session: session.id,
        at,
        t: localStamp(asked[at].time, clock),
        ...(asked[at].time < win.start ? { earlier: true } : {}),
        text: asked[at].text,
        title: listed.titleOf(session.id),
        agent: nameOf(session.agent),
        folder: ledger.folders.get(session.id) || folderName(session.cwd),
        ...modelsOf(tally),
        calls,
        cost,
        maxContext: tally.maxContext,
        hitRate,
        ms: tally.end - asked[at].time,
      };
    }),
  );

  const words = wordsOf(q);
  const rows = words.length
    ? all.filter((x) => hasWords([x.text, x.title, x.agent, x.folder, x.topModel, x.session], words))
    : all;
  const sorting = sortingOf(sort, QUESTION_COLUMNS);
  rows.sort(orderBy(COLUMN_VALUES, sorting, (a, b) => b.cost - a.cost || (a.t < b.t ? 1 : -1)));

  const { noSessionCalls: _c, noSessionCost: _s, ...figures } = rangeFigures(ctx, filters, null);
  const costs = all.map((x) => x.cost);
  const { shown, ...place } = pageOf(rows, { page, size: QUESTION_PAGE_SIZE, added, whole });
  return {
    mode: "questions",
    ...sorting,
    search: q,
    ...figures,
    sessionTotal: countSessions(ctx, listed, brief),
    questions: shown,
    ...place,
    shownTotal: rows.length,
    top: costliest(costs, figures.kpi.cost),
    otherCost: Math.max(0, figures.kpi.cost - costs.reduce((a, b) => a + b, 0)),
    ...(listed.why ? { why: listed.why } : {}),
  };
}
