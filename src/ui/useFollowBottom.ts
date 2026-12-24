// Keeps the conversation of the AI page or the dock at its end as it grows, until the reader scrolls up in it; from then
// on it stays where they are, and `below` says whether there is more under it.
import type React from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLiveText } from "./aiLive";
import type { AiBridgeSnapshot } from "./types";

/** Pixels from the end that count as being at it, and those from which the way back is offered. */
const AT_END = 24;
const AWAY = 160;

/** What is under the part in view: nothing to speak of, more of the conversation, or more that came since. */
export type Below = "" | "more" | "new";

const leftUnder = (box: HTMLElement): number => box.scrollHeight - box.scrollTop - box.clientHeight;

export function useFollowBottom(snapshot: AiBridgeSnapshot, shown = true) {
  const { thread, running, scrollForceSeq: seq } = snapshot;
  const { text, status, thinking } = useLiveText(snapshot.live);
  const chat = thread?.id || "";
  const boxRef = useRef<HTMLDivElement | null>(null);
  const following = useRef(true);
  const last = useRef({ top: 0, height: 0, seq, chat });
  const [below, setBelow] = useState<Below>("");

  const toEnd = () => {
    const box = boxRef.current;
    if (!box) return;
    following.current = true;
    box.scrollTop = box.scrollHeight;
    last.current.top = box.scrollTop;
    setBelow("");
  };

  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box || !shown) return;
    const was = last.current;
    // A message sent, and another chat, show the end.
    if (seq !== was.seq || chat !== was.chat) following.current = true;
    const grew = box.scrollHeight > was.height;
    last.current = { ...was, height: box.scrollHeight, seq, chat };
    if (following.current) toEnd();
    else if (grew && leftUnder(box) > AWAY) setBelow("new");
  }, [thread?.items.length, thread?.held?.length, text, status, thinking, running, seq, chat, shown]);

  // The box gets its height after the page is first drawn, and another as the window or a phone's keyboard changes it.
  useEffect(() => {
    const box = boxRef.current;
    if (!box || !shown || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (following.current) toEnd();
    });
    ro.observe(box);
    return () => ro.disconnect();
  }, [shown]);

  const scrollProps = {
    ref: boxRef,
    onScroll: () => {
      const box = boxRef.current;
      if (!box) return;
      const left = leftUnder(box);
      if (box.scrollTop < last.current.top - 2) following.current = false;
      else if (left <= AT_END) following.current = true;
      last.current.top = box.scrollTop;
      setBelow((prev) => (following.current || left <= AWAY ? "" : prev || "more"));
    },
    // Text that streams in would take the box back to its end before the scroll of the wheel is told.
    onWheel: (e: React.WheelEvent) => {
      if (e.deltaY < 0 && boxRef.current?.scrollTop) following.current = false;
    },
    onTouchStart: () => {
      if (boxRef.current) last.current.top = boxRef.current.scrollTop;
    },
  };

  return {
    boxRef,
    scrollProps,
    below,
    toEnd,
    /** Stays where it is from now on, as when the page brings a part of the conversation into view. */
    stay: () => {
      following.current = false;
    },
  };
}
