import type React from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { msg, t } from "../../shared/i18n";
import type { ViewportContext } from "../../shared/viewport";
import { useLiveText } from "../aiLive";
import type { AiBridgeActions, AiBridgeSnapshot } from "../types";
import { AttachButton, AttachTray, canSendImages, useAttachments } from "./AiAttach";
import { AiStorageNotice } from "./AiStorageNotice";
import { AiBatchBar, AiFailure, AiHeldMessages, AiMessages, pendingCards } from "./AiThread";
import { ArrowIcon, ChevronIcon, SparkleIcon } from "./Icons";
import { MarkdownView } from "./MarkdownView";
import { imeKey } from "./Primitives";

interface FloatingAiDockProps {
  open: boolean;
  hasUnread?: boolean;
  shareVision: boolean;
  viewport: ViewportContext;
  snapshot: AiBridgeSnapshot;
  actions: AiBridgeActions;
  /** Text put in the input, to edit and send; a new `seq` puts it again. */
  prompt?: { text: string; seq: number } | null;
  threadsCount: number;
  onOpen: () => void;
  onClose: () => void;
  onToggleVision: () => void;
  onNewThread: () => void;
  onOpenHistory: (btn: HTMLElement) => void;
  onExpandFull: () => void;
  /** Called when the composer comes to hold text or images not sent yet, or no longer does. */
  onDraft?: (held: boolean) => void;
}

/** Where the ball sits on the page's right edge and the size of the window it opens; kept between visits. */
interface DockPlace {
  /** The ball's top as a share of the height it can move along: 0 at the top, 1 at the bottom. */
  ball: number;
  w: number;
  h: number;
}

/** The window's box, worked out from the ball's place and the viewport. */
interface WinBox {
  top: number;
  right: number;
  width: number;
  height: number;
  /** It grows up from a ball in the lower half of the page, and down from one in the upper half. */
  up: boolean;
}

/** The window's edges away from the ball: the left one sets its width, the far one its height, the corner both. */
type ResizeEdge = "w" | "far" | "corner";

/** Dashboards an empty chat offers to draw, whatever the page shows; marked with msg() and shown through t(). */
const DASHBOARD_PROMPTS: readonly { title: string; prompt: string }[] = [
  {
    title: msg("Dashboard of this week"),
    prompt: msg(
      "Draw a dashboard of the last 7 days: the key figures with their change, daily cost stacked by model, the costliest gateway keys, and when requests come in by weekday and hour.",
    ),
  },
  {
    title: msg("Where did spend go"),
    prompt: msg(
      "Draw a dashboard of where the spend of the last 7 days went: cost by gateway key, by model and by provider, daily cost stacked by model, and a table of the costliest keys with their requests, cache hit rate and cost per request. Then tell me what drove it.",
    ),
  },
  {
    title: msg("Failures by account"),
    prompt: msg(
      "Draw a dashboard of failures by upstream account over the last 7 days: failed requests and failure rate per account, and failures over time stacked by account. Then tell me what to do about the worst one.",
    ),
  },
];

const STORAGE_KEY = "magpie_coai_geom_v3";
const BALL = 44;
const GAP = 8;
/** How far a press on the ball moves before it is a drag rather than a click. */
const DRAG_START = 4;
/** Longer than the window's closing animation (coai-shrink in floating-ai.css). */
const CLOSE_MS = 400;
/** How far the reader scrolls the page down before the ball steps aside, or up before it comes back, in px. */
const AWAY_STEP = 8;
/** How long after the reader's wheel, touch or key a scroll is theirs, not the page's own, as when it restores a place. */
const INPUT_MS = 800;

function isNarrowScreen(): boolean {
  return typeof window !== "undefined" && window.innerWidth <= 680;
}

const edgeOf = (vw: number): number => (vw <= 680 ? 10 : 16);

/** The viewport without its scroll bars, which a fixed box's right and bottom are measured from. */
function viewport(): { vw: number; vh: number } {
  const root = document.documentElement;
  return { vw: root.clientWidth || window.innerWidth, vh: root.clientHeight || window.innerHeight };
}

/** The highest the ball and the window go: under the page's sticky header. */
function topLimit(): number {
  const bottom = document.querySelector("header.bar")?.getBoundingClientRect().bottom ?? 0;
  return Math.max(GAP, Math.round(bottom) + GAP);
}

function ballRange(): { min: number; max: number } {
  const min = topLimit();
  const { vw, vh } = viewport();
  return { min, max: Math.max(min, vh - BALL - edgeOf(vw)) };
}

function ballTop(place: DockPlace): number {
  const { min, max } = ballRange();
  return Math.round(min + Math.max(0, Math.min(1, place.ball)) * (max - min));
}

function winBox(place: DockPlace): WinBox {
  const { vw, vh } = viewport();
  const edge = edgeOf(vw);
  const highest = topLimit();
  const top = ballTop(place);
  const up = top + BALL / 2 > (highest + vh - edge) / 2;
  const room = up ? top + BALL - highest : vh - edge - top;
  const height = Math.round(Math.min(room, Math.max(Math.min(360, room), place.h)));
  const width = vw <= 680 ? vw - 2 * edge : Math.round(Math.min(vw - 2 * edge, Math.max(340, place.w)));
  return { top: up ? top + BALL - height : top, right: edge, width, height, up };
}

function loadPlace(): DockPlace {
  const fallback: DockPlace = { ball: 1, w: 420, h: 600 };
  try {
    const p = JSON.parse(window.localStorage.getItem(STORAGE_KEY) || "null");
    if (!p || typeof p !== "object") return fallback;
    const num = (v: unknown, d: number) => (Number.isFinite(Number(v)) ? Number(v) : d);
    return {
      ball: Math.max(0, Math.min(1, num(p.ball, fallback.ball))),
      w: num(p.w, fallback.w),
      h: num(p.h, fallback.h),
    };
  } catch {
    return fallback;
  }
}

function savePlace(p: DockPlace) {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(p));
  } catch {
    /* ignored in sandboxed or private mode */
  }
}

/** Whether a box from `from` up to `root` scrolls along the wheel's axis. */
function scrollerOnAxis(from: EventTarget | null, root: Element, vertical: boolean): boolean {
  for (let el = from instanceof Element ? from : null; el && el !== root; el = el.parentElement) {
    const overflow = vertical ? getComputedStyle(el).overflowY : getComputedStyle(el).overflowX;
    if (overflow !== "auto" && overflow !== "scroll") continue;
    if (vertical ? el.scrollHeight > el.clientHeight : el.scrollWidth > el.clientWidth) return true;
  }
  return false;
}

export function FloatingAiDock({
  open,
  hasUnread = false,
  shareVision,
  viewport,
  snapshot,
  actions,
  prompt = null,
  threadsCount,
  onOpen,
  onClose,
  onToggleVision,
  onNewThread,
  onOpenHistory,
  onExpandFull,
  onDraft,
}: FloatingAiDockProps) {
  const [place, setPlace] = useState<DockPlace>(loadPlace);
  const [isMobile, setIsMobile] = useState<boolean>(isNarrowScreen);
  // The window stays drawn after it is closed while it shrinks back into the ball.
  const [drawn, setDrawn] = useState(open);
  if (open && !drawn) setDrawn(true);
  const closing = drawn && !open;
  const [ballDragging, setBallDragging] = useState(false);
  const [resizing, setResizing] = useState(false);
  const [, setViewportTick] = useState(0);
  const [previewVision, setPreviewVision] = useState(false);
  const [draft, setDraft] = useState("");
  const att = useAttachments(snapshot);

  const bodyRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const autoScrollRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const lastForceSeqRef = useRef(snapshot.scrollForceSeq);
  const placeRef = useRef(place);
  placeRef.current = place;
  const ballRef = useRef<HTMLButtonElement | null>(null);
  /** The press that just ended moved the ball, so the click it makes opens nothing. */
  const draggedRef = useRef(false);
  const refocusBallRef = useRef(false);
  const winRef = useRef<HTMLElement | null>(null);
  const activeCleanupRef = useRef<(() => void) | null>(null);

  // Remove in-progress drag/resize listeners on unmount
  useEffect(() => () => activeCleanupRef.current?.(), []);

  // While the reader scrolls down, the ball steps off the page's edge so it never sits over what they read; a scroll
  // up brings it back, as do the page's top and its end, which is padded to leave the ball room, and the window's
  // opening or closing.
  const [away, setAway] = useState(false);
  const [awayFor, setAwayFor] = useState(open);
  if (awayFor !== open) {
    setAwayFor(open);
    setAway(false);
  }
  useEffect(() => {
    let lastY = window.scrollY;
    let inputAt = 0;
    const onInput = () => {
      inputAt = Date.now();
    };
    const onScroll = () => {
      const y = window.scrollY;
      // A scroll the page makes itself, as to the place a step was left at, leaves the ball as it is.
      const theirs = Date.now() - inputAt <= INPUT_MS;
      // innerHeight, not the root's clientHeight, which iOS Safari keeps at the height its toolbars leave when shown
      if (y <= 0 || y + window.innerHeight >= document.documentElement.scrollHeight - 2) setAway(false);
      else if (theirs && y > lastY + AWAY_STEP) setAway(true);
      else if (theirs && y < lastY - AWAY_STEP) setAway(false);
      else if (theirs) return;
      lastY = y;
    };
    const inputs = ["wheel", "touchmove", "keydown"] as const;
    for (const type of inputs) window.addEventListener(type, onInput, { passive: true, capture: true });
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      for (const type of inputs) window.removeEventListener(type, onInput, { capture: true });
      window.removeEventListener("scroll", onScroll);
    };
  }, []);

  // The page's end leaves room under the ball wherever it rests, so the last of the page scrolls out from under it
  // (body in app.css).
  const room = (document.documentElement.clientHeight || window.innerHeight) - ballTop(place) + GAP;
  useEffect(() => {
    document.documentElement.style.setProperty("--coai-room", `${room}px`);
  }, [room]);
  useEffect(
    () => () => {
      document.documentElement.style.removeProperty("--coai-room");
    },
    [],
  );

  // A wheel over the window never scrolls the page under it. Its scrolling parts hold the wheel at their ends
  // (overscroll-behavior in floating-ai.css); over the parts that do not scroll, such as the title bar and the
  // input row, it stops here, since WebKit ignores overscroll-behavior on the window, which clips but does not scroll.
  useEffect(() => {
    const win = winRef.current;
    if (!open || !win) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey) return; // a pinch zooms the page
      if (!scrollerOnAxis(e.target, win, Math.abs(e.deltaY) >= Math.abs(e.deltaX))) e.preventDefault();
    };
    win.addEventListener("wheel", onWheel, { passive: false });
    return () => win.removeEventListener("wheel", onWheel);
  }, [open]);

  const { text: streamText, status: statusText } = useLiveText(snapshot.live);
  const items = snapshot.thread?.items || [];
  const heldMessages = snapshot.thread?.held || [];
  const running = snapshot.running;
  // While the turn waits for a decision on its cards, a message declines them and the turn goes on with it.
  const waiting = running && Boolean(snapshot.thread?.waiting);
  // Once a card is confirmed, the status line follows its execution until the turn waits again.
  const awaitingUser =
    waiting && !items.some((x) => x.role === "action" && (x.status === "running" || x.status === "queued"));
  const { count: pendingCount, high: highCount } = pendingCards(items);
  const batchBusy = Boolean(snapshot.busyActionId);

  // On open, focus the input, but only with a fine pointer, so a phone does not raise its keyboard
  useEffect(() => {
    if (!open) return;
    const coarse = window.matchMedia?.("(pointer: coarse)").matches || isNarrowScreen();
    if (coarse) return;
    const timer = window.setTimeout(() => {
      try {
        inputRef.current?.focus({ preventScroll: true });
      } catch {
        inputRef.current?.focus();
      }
    }, 60);
    return () => window.clearTimeout(timer);
  }, [open]);

  // The ball and the window are placed from the viewport and the sticky header as each render reads them, so a
  // change to either renders again. The first render comes before the header is in the document.
  useLayoutEffect(() => {
    const onResize = () => {
      setIsMobile(isNarrowScreen());
      setViewportTick((n) => n + 1);
    };
    onResize();
    window.addEventListener("resize", onResize);
    const header = document.querySelector("header.bar");
    const ro = header && typeof ResizeObserver !== "undefined" ? new ResizeObserver(onResize) : null;
    if (header) ro?.observe(header);
    return () => {
      window.removeEventListener("resize", onResize);
      ro?.disconnect();
    };
  }, []);

  useEffect(() => {
    if (!prompt) return;
    setDraft(prompt.text);
    if (!(window.matchMedia?.("(pointer: coarse)").matches || isNarrowScreen())) {
      inputRef.current?.focus({ preventScroll: true });
    }
  }, [prompt]);

  // The draft stays while the window is closed, as the ball.
  const held = Boolean(draft.trim()) || att.images.length > 0;
  useEffect(() => {
    onDraft?.(held);
    return () => onDraft?.(false);
  }, [held, onDraft]);

  // Auto-size the input height
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(110, Math.max(24, el.scrollHeight))}px`;
  }, [draft, open]);

  // Follow the bottom while streaming (scrolling up releases it)
  useLayoutEffect(() => {
    const sc = bodyRef.current;
    if (!sc) return;
    if (snapshot.scrollForceSeq !== lastForceSeqRef.current) {
      lastForceSeqRef.current = snapshot.scrollForceSeq;
      autoScrollRef.current = true;
    }
    if (autoScrollRef.current) {
      sc.scrollTop = sc.scrollHeight;
      lastScrollTopRef.current = sc.scrollTop;
    }
  }, [items.length, heldMessages.length, streamText, statusText, running, snapshot.scrollForceSeq, open]);

  const handleScroll = () => {
    const sc = bodyRef.current;
    if (!sc) return;
    const cur = sc.scrollTop;
    const dist = sc.scrollHeight - cur - sc.clientHeight;
    if (cur < lastScrollTopRef.current - 2) autoScrollRef.current = false;
    else if (dist < 24) autoScrollRef.current = true;
    lastScrollTopRef.current = cur;
  };

  // The window is removed once it has shrunk back into the ball (its animation's end), or after the time that takes
  // where no animation runs, as in a view WebKit does not draw. A window closed while it had the focus gives the
  // focus to the ball.
  const finishClosing = () => {
    refocusBallRef.current = Boolean(winRef.current?.contains(document.activeElement));
    setDrawn(false);
  };
  const finishClosingRef = useRef(finishClosing);
  finishClosingRef.current = finishClosing;
  useEffect(() => {
    if (!closing) return;
    const timer = window.setTimeout(() => finishClosingRef.current(), CLOSE_MS);
    return () => window.clearTimeout(timer);
  }, [closing]);
  useEffect(() => {
    if (drawn || !refocusBallRef.current) return;
    refocusBallRef.current = false;
    ballRef.current?.focus({ preventScroll: true });
  }, [drawn]);

  /* -------------------- 1) The ball: a click opens or closes the window, a drag moves it along the right edge -------------------- */

  const onBallDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    activeCleanupRef.current?.();
    const el = e.currentTarget;
    const pid = e.pointerId;
    const startY = e.clientY;
    // What the last move asked for: a move's render can come after the release, so placeRef may not hold it yet.
    let latest = placeRef.current;
    const startTop = ballTop(latest);
    let moved = false;
    draggedRef.current = false;
    try {
      el.setPointerCapture(pid);
    } catch {
      /* ignore */
    }

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pid) return;
      const dy = ev.clientY - startY;
      if (!moved) {
        if (Math.abs(dy) < DRAG_START) return;
        moved = true;
        setBallDragging(true);
      }
      const { min, max } = ballRange();
      const top = Math.max(min, Math.min(max, startTop + dy));
      latest = { ...latest, ball: max > min ? (top - min) / (max - min) : 1 };
      setPlace(latest);
    };

    const finish = (ev: PointerEvent) => {
      if (ev.pointerId !== pid) return;
      cleanup();
      try {
        el.releasePointerCapture(pid);
      } catch {
        /* ignore */
      }
      if (!moved) return;
      draggedRef.current = true;
      setBallDragging(false);
      savePlace(latest);
    };

    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      if (activeCleanupRef.current === cleanup) activeCleanupRef.current = null;
    };

    activeCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
  };

  const onBallClick = () => {
    if (draggedRef.current) {
      draggedRef.current = false;
      return;
    }
    if (open) onClose();
    else onOpen();
  };

  /* -------------------- 2) Resize from the edges away from the ball -------------------- */

  const onResizeDown = (edge: ResizeEdge) => (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    activeCleanupRef.current?.();
    const el = e.currentTarget;
    const pid = e.pointerId;
    const startX = e.clientX;
    const startY = e.clientY;
    // What the last move asked for, as in onBallDown
    let latest = placeRef.current;
    const start = winBox(latest);
    setResizing(true);
    try {
      el.setPointerCapture(pid);
    } catch {
      /* ignore */
    }

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pid) return;
      const wider = startX - ev.clientX;
      const taller = start.up ? startY - ev.clientY : ev.clientY - startY;
      const next = {
        ...latest,
        w: edge === "far" ? start.width : start.width + wider,
        h: edge === "w" ? start.height : start.height + taller,
      };
      // The size drawn is kept, not the one asked for, so a size past this viewport's room does not come back on a
      // larger one.
      const box = winBox(next);
      latest = { ...next, w: box.width, h: box.height };
      setPlace(latest);
    };

    const finish = (ev: PointerEvent) => {
      if (ev.pointerId !== pid) return;
      cleanup();
      try {
        el.releasePointerCapture(pid);
      } catch {
        /* ignore */
      }
      setResizing(false);
      savePlace(latest);
    };

    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      if (activeCleanupRef.current === cleanup) activeCleanupRef.current = null;
    };

    activeCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
  };

  const handleSubmit = () => {
    const text = draft.trim();
    if (!text && !att.images.length) return;
    if (!canSendImages(att, snapshot)) {
      att.showModel();
      return;
    }
    setDraft("");
    autoScrollRef.current = true;
    const images = att.take();
    void actions.send(text, images).then((sent) => {
      if (sent) return;
      att.restore(images);
      setDraft((typed) => typed || text);
    });
  };

  let placeholder = t("Ask a question or request a config change…");
  if (running) placeholder = t("Add to or correct the running task");
  else if (shareVision) placeholder = t("Ask about anything shown in {view}…", { view: viewport.viewName });

  let launcherTitle = t("Screen-sharing AI ({label})", { label: viewport.label });
  if (running) {
    launcherTitle = t("Analyzing: {status} · Click to view", { status: statusText || t("Thinking…") });
  } else if (hasUnread) {
    launcherTitle = t("Screen-sharing AI finished analysis · Click to view results");
  }
  const box = winBox(place);
  // The ball stays while it shows a running turn, a card that waits for the reader or a result they have not read.
  const stepsAway = away && !ballDragging && !running && !hasUnread && pendingCount === 0;
  const ball = (
    <button
      type="button"
      id="coai-fab"
      ref={ballRef}
      className={`coai-fab${drawn ? " under" : ""}${stepsAway ? " away" : ""}${running ? " is-running" : ""}${ballDragging ? " dragging" : ""}`}
      style={{ top: ballTop(place), right: box.right }}
      title={`${launcherTitle}\n${t("Drag up or down to move it")}`}
      aria-label={running ? t("Screen-sharing AI is analyzing, click to expand") : t("Open screen-sharing AI")}
      aria-expanded={open}
      aria-controls={drawn ? "coai-win" : undefined}
      aria-hidden={drawn || undefined}
      tabIndex={drawn ? -1 : undefined}
      onPointerDown={onBallDown}
      onClick={onBallClick}
    >
      {running && <span className="coai-fab-ring" aria-hidden="true" />}
      {!running && hasUnread && !open && <span className="coai-fab-unread" aria-hidden="true" />}
      <SparkleIcon size={16} />
    </button>
  );

  if (!drawn) return ball;

  return (
    <>
      {ball}
      <aside
        ref={winRef}
        id="coai-win"
        className={`coai-win${box.up ? " up" : ""}${isMobile ? " narrow" : ""}${closing ? " closing" : ""}${resizing ? " resizing" : ""}`}
        style={{ top: box.top, right: box.right, width: box.width, height: box.height }}
        aria-label={t("Screen-sharing AI dock")}
        onAnimationEnd={(e) => {
          if (e.target === e.currentTarget && closing) finishClosing();
        }}
        {...att.dropProps}
      >
        {!isMobile && (
          <>
            <div className="coai-rh coai-rh-w" onPointerDown={onResizeDown("w")} />
            <div className={`coai-rh ${box.up ? "coai-rh-n" : "coai-rh-s"}`} onPointerDown={onResizeDown("far")} />
            <div className={`coai-rh ${box.up ? "coai-rh-nw" : "coai-rh-sw"}`} onPointerDown={onResizeDown("corner")} />
          </>
        )}

        <div className="coai-head">
          <span className="coai-head-title" title={snapshot.thread?.title || t("Screen-sharing AI")}>
            {snapshot.thread?.title || t("Screen-sharing AI")}
          </span>
          <div className="coai-head-btns">
            {threadsCount > 0 && (
              <button
                type="button"
                className="coai-icon-btn"
                title={t("Switch to past chat")}
                onMouseDown={(e) => e.stopPropagation()}
                onClick={(e) => onOpenHistory(e.currentTarget)}
              >
                {t("History ({n})", { n: threadsCount })}
              </button>
            )}
            {items.length > 0 && (
              <button type="button" className="coai-icon-btn" title={t("Start new chat")} onClick={onNewThread}>
                +
              </button>
            )}
            <button
              type="button"
              className="coai-icon-btn"
              title={t("Continue in full-screen AI assistant")}
              onClick={onExpandFull}
            >
              <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
                <path
                  d="M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5 9 7M2.5 13.5 7 9"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
            <button
              type="button"
              className="coai-icon-btn"
              title={t("Collapse")}
              aria-label={t("Collapse")}
              onClick={onClose}
            >
              ×
            </button>
          </div>
        </div>

        <div className={`coai-vision${shareVision ? "" : " paused"}`}>
          <div className="coai-vision-row">
            <i className="coai-vision-dot" aria-hidden="true" />
            <span className="coai-vision-label" title={viewport.summary}>
              <b>{shareVision ? t("Sharing screen") : t("Screen sharing paused")}</b>
              {viewport.label}
            </span>
            {shareVision && (
              <button type="button" className="coai-vision-toggle" onClick={() => setPreviewVision((v) => !v)}>
                {previewVision ? t("Collapse") : t("In view")}
              </button>
            )}
            <button type="button" className="coai-vision-toggle" onClick={onToggleVision}>
              {shareVision ? t("Pause") : t("Enable")}
            </button>
          </div>
          {shareVision && previewVision && <div className="coai-vision-preview">{viewport.summary}</div>}
        </div>

        <div className="coai-body" ref={bodyRef} onScroll={handleScroll}>
          {!items.length && !running ? (
            <div className="coai-empty">
              <div className="coai-empty-tip">
                {shareVision
                  ? t('Viewing the full "{view}" page with you. Ask a question or pick a prompt to start:', {
                      view: viewport.viewName,
                    })
                  : t(
                      "Screen sharing is paused. You can still ask questions directly or use tools to query the full local copy of request records.",
                    )}
              </div>
              {viewport.suggestions.map((s) => (
                <button
                  key={s.title}
                  type="button"
                  className="coai-suggest"
                  onClick={() => {
                    autoScrollRef.current = true;
                    actions.send(s.prompt);
                  }}
                >
                  <span>{s.title}</span>
                  <ArrowIcon dir="upRight" />
                </button>
              ))}
              <div className="coai-empty-tip coai-empty-group">{t("Draw a dashboard")}</div>
              {DASHBOARD_PROMPTS.map((s) => (
                <button
                  key={s.title}
                  type="button"
                  className="coai-suggest"
                  data-dash-prompt
                  onClick={() => {
                    autoScrollRef.current = true;
                    actions.send(t(s.prompt));
                  }}
                >
                  <span>{t(s.title)}</span>
                  <ArrowIcon dir="upRight" />
                </button>
              ))}
            </div>
          ) : (
            <div className="ai-stream">
              <AiMessages
                threadId={snapshot.thread?.id || ""}
                items={items}
                running={running}
                busyActionId={snapshot.busyActionId}
                actions={actions}
              />

              {pendingCount >= 2 && (!running || waiting) && (
                <AiBatchBar count={pendingCount} high={highCount} busy={batchBusy} actions={actions} />
              )}

              {running &&
                (streamText ? (
                  <div className="ai-msg-bot">
                    <div className="ai-output">
                      <MarkdownView text={streamText} streaming />
                    </div>
                  </div>
                ) : (
                  <div className="ai-status-bar">
                    {!awaitingUser && <i className="ai-spinner" />}
                    <span>{awaitingUser ? t("Waiting for your confirmation…") : statusText || t("Thinking…")}</span>
                  </div>
                ))}

              <AiHeldMessages threadId={snapshot.thread?.id || ""} items={heldMessages} />
              <AiFailure error={snapshot.thread?.error || ""} items={items} running={running} actions={actions} />
            </div>
          )}
        </div>

        <div className="coai-dock">
          <AiStorageNotice fault={snapshot.storage} />
          <div className={`ai-box${att.dragging ? " dropping" : ""}`}>
            <AttachTray att={att} snapshot={snapshot} actions={actions} />
            <textarea
              ref={inputRef}
              id="coai-input"
              className="ai-textarea"
              rows={1}
              onPaste={att.onPaste}
              placeholder={placeholder}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (imeKey(e.nativeEvent)) return;
                if (e.key === "Escape") {
                  e.preventDefault();
                  onClose();
                  return;
                }
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  handleSubmit();
                }
              }}
            />
            <div className="ai-box-bar">
              <AttachButton att={att} snapshot={snapshot} />
              <button
                type="button"
                className="text action"
                onMouseDown={(e) => e.stopPropagation()}
                onClick={(e) => actions.openModelPicker(e.currentTarget)}
              >
                {snapshot.model || t("Select model")}
                <ChevronIcon />
              </button>
              <span className="grow" />
              {running && (
                <button type="button" className="btn-stop" onClick={actions.stop}>
                  {t("Stop")}
                </button>
              )}
              <button
                type="button"
                className="btn-primary"
                disabled={(!draft.trim() && !att.images.length) || !canSendImages(att, snapshot)}
                onClick={handleSubmit}
              >
                {t("Send")}
              </button>
            </div>
          </div>
        </div>
      </aside>
    </>
  );
}
