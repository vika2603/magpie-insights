// The message being written in a composer, the AI page's or the dock's: its text and images, which Send takes and which
// come back when they were not sent.
import type React from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { PendingImage } from "./aiImages";
import { canSendImages, useAttachments } from "./components/AiAttach";
import { imeKey } from "./components/Primitives";
import type { AiBridgeActions, AiBridgeSnapshot } from "./types";

interface ComposerOptions {
  snapshot: AiBridgeSnapshot;
  actions: AiBridgeActions;
  /** The most pixels the input box grows to with its text. */
  maxHeight: number;
  /** Whether the input box is on the page, which it is sized for as it comes. */
  shown?: boolean;
  /** Called when the composer comes to hold text or images not sent yet, or no longer does. */
  onDraft?: (held: boolean) => void;
}

export function useComposer({ snapshot, actions, maxHeight, shown = true, onDraft }: ComposerOptions) {
  const [draft, setDraft] = useState("");
  const att = useAttachments(snapshot);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  const held = Boolean(draft.trim()) || att.images.length > 0;
  useEffect(() => {
    onDraft?.(held);
    return () => onDraft?.(false);
  }, [held, onDraft]);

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
    setDraft("");
    onTheirWay.current++;
    if (!(await actions.send(message.text, message.images))) notSent.current.push(message);
    if (--onTheirWay.current) return;
    const back = notSent.current.splice(0);
    if (!back.length) return;
    att.restore(back.flatMap((m) => m.images));
    setDraft((typed) => [...back.map((m) => m.text), typed].filter(Boolean).join("\n\n"));
  };

  const input = {
    ref: inputRef,
    className: "ai-textarea",
    rows: 1,
    value: draft,
    onChange: (e: React.ChangeEvent<HTMLTextAreaElement>) => setDraft(e.target.value),
    onPaste: att.onPaste,
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.key !== "Enter" || e.shiftKey || imeKey(e.nativeEvent)) return;
      e.preventDefault();
      void submit();
    },
  };

  return { held, setDraft, att, input, submit };
}
