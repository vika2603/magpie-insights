// What a conversation shows of each turn: its answer, charts and cards, with the lookups before them put together, so a
// long turn does not push its answer out of sight.
import type { AiAssistantItem, AiItem, AiToolItem } from "../shared/types";

export type StepItem = AiToolItem | AiAssistantItem;

/** A part of the conversation, `at` its place among the thread's items: an item, or several steps shown as one. */
export type TurnPart =
  | { at: number; steps: StepItem[] }
  /** `answer`: the last reply of a finished turn. */
  | { at: number; item: AiItem; answer?: true };

/** Lookups in a row from which they are put together. */
const MANY = 3;
/** A reply between lookups longer than this says more than what the model is about to do. */
const TALK_CHARS = 280;

/** What a reply right before it introduces. */
const SHOWN: ReadonlySet<AiItem["role"]> = new Set(["visual", "dashboard", "action"]);

/** The items `from` up to `to`, which follow one message of the user's, in a turn that is over. */
function finishedParts(items: readonly AiItem[], from: number, to: number): TurnPart[] {
  let answer = to - 1;
  while (answer >= from && items[answer].role !== "assistant") answer--;
  const parts: TurnPart[] = [];
  const single = (at: number) => parts.push({ at, item: items[at], ...(at === answer ? { answer: true } : {}) });
  let run: StepItem[] = [];
  const endRun = (end: number) => {
    let after = end;
    if (end < to && SHOWN.has(items[end].role)) while (run.at(-1)?.role === "assistant") after -= run.splice(-1).length;
    const start = after - run.length;
    if (run.filter((x) => x.role === "tool").length >= MANY) parts.push({ at: start, steps: run });
    else for (let at = start; at < after; at++) single(at);
    for (let at = after; at < end; at++) single(at);
    run = [];
  };
  for (let at = from; at < to; at++) {
    const item = items[at];
    if (item.role === "tool" || (item.role === "assistant" && at !== answer && item.text.length <= TALK_CHARS))
      run.push(item);
    else {
      endRun(at);
      single(at);
    }
  }
  endRun(to);
  return parts;
}

/** The parts of a conversation. While a turn runs, its steps show one by one, as they come. */
export function turnParts(items: readonly AiItem[], running: boolean): TurnPart[] {
  const parts: TurnPart[] = [];
  let from = 0;
  const endTurn = (to: number) => {
    if (running && to === items.length) for (let at = from; at < to; at++) parts.push({ at, item: items[at] });
    else parts.push(...finishedParts(items, from, to));
  };
  items.forEach((item, at) => {
    if (item.role !== "user") return;
    endTurn(at);
    parts.push({ at, item });
    from = at + 1;
  });
  endTurn(items.length);
  return parts;
}
