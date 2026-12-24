// The shown conversation as the events of its turn and the reader's own messages change it.
import type { AiEvent, AiItem, AiThreadView, AiUserItem } from "../shared/types";
import type { AiThread } from "./types";

/** The thread with its action cards as `cards` has them, each matched by action id. */
export function withCards(thread: AiThreadView | null, cards: readonly AiItem[]): AiThreadView | null {
  if (!thread) return thread;
  const byId = new Map(cards.flatMap((x) => (x.role === "action" ? [[x.actionId, x] as const] : [])));
  return { ...thread, items: thread.items.map((x) => (x.role === "action" && byId.get(x.actionId)) || x) };
}

/** The thread after an event of its running turn; the same one when the event says nothing of it. */
export function afterEvent(thread: AiThreadView | null, ev: AiEvent): AiThreadView | null {
  if (!thread) return thread;
  const add = (item: AiItem): AiThreadView => ({ ...thread, items: [...thread.items, item] });
  switch (ev.name) {
    case "held":
      return { ...thread, held: ev.data.messages };
    case "status": {
      const waiting = Boolean(ev.data.waiting);
      return Boolean(thread.waiting) === waiting ? thread : { ...thread, waiting };
    }
    case "action": {
      const { actionId } = ev.data;
      const known = thread.items.some((x) => x.role === "action" && x.actionId === actionId);
      return known ? withCards(thread, [ev.data]) : add(ev.data);
    }
    case "user":
    case "tool":
    case "visual":
    case "notice":
    case "assistant_done":
      return add(ev.data);
    case "error":
      return { ...thread, error: ev.data.message };
    default:
      return thread;
  }
}

/**
 * The thread as the page shows it while messages are on their way to the service: a running turn is to read them all;
 * else the first starts one, on a chat of its own when there is none.
 */
export function withSending(
  thread: AiThreadView | null,
  sending: readonly AiUserItem[],
  model: string,
): AiThread | null {
  const [first, ...rest] = sending;
  if (!first) return thread;
  if (thread?.running) return { ...thread, held: [...(thread.held || []), ...sending] };
  return {
    id: "",
    title: first.text.slice(0, 24),
    model,
    ...thread,
    running: true,
    waiting: false,
    error: "",
    items: [...(thread?.items || []), first],
    held: rest,
  };
}
