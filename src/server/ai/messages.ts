// The user's messages on their way into a thread: shown on the page and added to the model's history. One sent while a
// turn runs is held on the thread, and shown apart, until the turn takes it in.
import { localeTag } from "../../shared/i18n.ts";
import type { AiUserItem } from "../../shared/types.ts";
import { pushUserMessage } from "./history.ts";
import type { AiStore, AiThread, HeldMessage } from "./store.ts";

export const clock = (): string => new Date().toLocaleTimeString(localeTag(), { hour12: false });

/** A user message as the page shows it. */
export const userItem = ({ text, at, images }: HeldMessage): AiUserItem => ({
  role: "user",
  text,
  at,
  ...(images?.length ? { images } : {}),
});

/** Shows messages in the thread, and adds each to the model's history with `push`. */
export function addMessages(
  store: AiStore,
  th: AiThread,
  messages: readonly HeldMessage[],
  push: (th: AiThread, message: HeldMessage) => void = pushUserMessage,
): void {
  for (const m of messages) {
    const item = userItem(m);
    th.items.push(item);
    store.emit(th, "user", item);
    push(th, m);
  }
}

const tellHeld = (store: AiStore, th: AiThread): void =>
  store.emit(th, "held", { messages: th.held.map((m) => userItem(m)) });

/** Holds a message sent while the thread's turn runs; one sent while the turn waits for cards declines them. */
export function holdMessage(store: AiStore, th: AiThread, message: HeldMessage): void {
  th.held.push(message);
  tellHeld(store, th);
  th.wait?.wake();
  store.touch(th);
}

/** Takes the held messages off the thread, for the caller to add where they belong. */
export function takeHeld(store: AiStore, th: AiThread): HeldMessage[] {
  const held = th.held.splice(0);
  if (held.length) tellHeld(store, th);
  return held;
}
