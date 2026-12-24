// A composer of the AI page or the dock over the message they share (aiDraft.ts): Send takes its text and images, which
// come back when they were not sent.
import type React from "react";
import { useLayoutEffect, useRef } from "react";
import { t } from "../shared/i18n";
import { useDraft } from "./aiDraft";
import type { PendingImage } from "./aiImages";
import { canSendImages, useAttachments } from "./components/AiAttach";
import { imeKey, isTouch } from "./components/Primitives";
import type { AiBridgeActions, AiBridgeSnapshot } from "./types";

interface ComposerOptions {
  snapshot: AiBridgeSnapshot;
  actions: AiBridgeActions;
  /** The most pixels the input box grows to with its text. */
  maxHeight: number;
  /** Whether the input box is on the page, which it is sized for as it comes. */
  shown?: boolean;
}

export function useComposer({ snapshot, actions, maxHeight, shown = true }: ComposerOptions) {
  const store = snapshot.draft;
  const { text: draft } = useDraft(store);
  const att = useAttachments(snapshot);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  const held = store.held();

  // Grow the input box to fit its content.
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el || !shown) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(maxHeight, Math.max(24, el.scrollHeight))}px`;
  }, [draft, maxHeight, shown]);

  // Messages that were not sent come back together once none is on its way, in the order they were written and before
  // what was typed since.
  const onTheirWay = useRef(0);
  const notSent = useRef<{ text: string; images: PendingImage[] }[]>([]);
  const submit = async (): Promise<void> => {
    if (!held) return;
    if (!canSendImages(att, snapshot)) {
      att.showModel();
      return;
    }
    const message = { text: draft.trim(), images: att.take() };
    store.set({ text: "" });
    onTheirWay.current++;
    if (!(await actions.send(message.text, message.images))) notSent.current.push(message);
    if (--onTheirWay.current) return;
    const back = notSent.current.splice(0);
    if (!back.length) return;
    att.restore(back.flatMap((m) => m.images));
    store.set({ text: [...back.map((m) => m.text), store.get().text].filter(Boolean).join("\n\n") });
  };

  const touch = isTouch();
  const input = {
    ref: inputRef,
    className: "ai-textarea",
    rows: 1,
    "aria-label": t("Message to the assistant"),
    enterKeyHint: touch ? ("enter" as const) : ("send" as const),
    value: draft,
    onChange: (e: React.ChangeEvent<HTMLTextAreaElement>) => store.set({ text: e.target.value }),
    onPaste: att.onPaste,
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.key !== "Enter" || e.shiftKey || imeKey(e.nativeEvent)) return;
      // On a phone's keyboard Enter is the only way to a new line; the button sends.
      if (touch && !e.metaKey && !e.ctrlKey) return;
      e.preventDefault();
      void submit();
    },
  };

  return { held, att, input, submit };
}
