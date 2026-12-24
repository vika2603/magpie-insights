import type React from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { t } from "../../shared/i18n";
import { useLiveText } from "../aiLive";
import { AttachButton, AttachTray, canSendImages, useAttachments } from "../components/AiAttach";
import { ContextMeter } from "../components/AiContext";
import { AiStorageNotice } from "../components/AiStorageNotice";
import { AiBatchBar, AiMessages, pendingCards } from "../components/AiThread";
import { ArrowIcon, ChevronIcon } from "../components/Icons";
import { MarkdownView } from "../components/MarkdownView";
import { imeKey } from "../components/Primitives";
import type { AiBridgeActions, AiBridgeSnapshot } from "../types";

interface AiChatViewProps {
  snapshot: AiBridgeSnapshot;
  actions: AiBridgeActions;
  /** Called when the composer comes to hold text or images not sent yet, or no longer does. */
  onDraft?: (held: boolean) => void;
}

export function AiChatView({ snapshot, actions, onDraft }: AiChatViewProps) {
  const [draft, setDraft] = useState("");
  const att = useAttachments(snapshot);
  const held = Boolean(draft.trim()) || att.images.length > 0;
  useEffect(() => {
    onDraft?.(held);
    return () => onDraft?.(false);
  }, [held, onDraft]);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const autoScrollRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const lastForceSeqRef = useRef(snapshot.scrollForceSeq);

  const { text: streamText, status: statusText } = useLiveText(snapshot.live);
  const items = snapshot.thread?.items || [];
  const running = snapshot.running;
  // While the turn waits for a decision on its cards, a message declines them and the turn goes on with it.
  const waiting = running && Boolean(snapshot.thread?.waiting);
  // Once a card is confirmed, the status line follows its execution until the turn waits again.
  const awaitingUser =
    waiting && !items.some((x) => x.role === "action" && (x.status === "running" || x.status === "queued"));
  const { count: pendingCount, high: highCount } = pendingCards(items);
  const batchBusy = Boolean(snapshot.busyActionId);
  const lastUserAt = items.map((x) => x.role).lastIndexOf("user");
  const lastUser = items[lastUserAt];
  // Asking again would plan the same change while its card is open, or one an interrupted card may have made.
  const canRetry =
    pendingCount === 0 && !items.slice(lastUserAt + 1).some((x) => x.role === "action" && x.status === "interrupted");

  // Grow the input box to fit its content.
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(140, Math.max(24, el.scrollHeight))}px`;
  }, [draft]);

  // Sending a message always scrolls to the bottom; streamed deltas follow the bottom only while the user has not scrolled up.
  useEffect(() => {
    const box = scrollRef.current;
    if (!box) return;
    if (snapshot.scrollForceSeq !== lastForceSeqRef.current) {
      lastForceSeqRef.current = snapshot.scrollForceSeq;
      autoScrollRef.current = true;
    }
    if (autoScrollRef.current) {
      box.scrollTop = box.scrollHeight;
      lastScrollTopRef.current = box.scrollTop;
    }
  }, [items.length, streamText, statusText, snapshot.scrollForceSeq, snapshot.thread?.id]);

  // The card an address points at (`card`, as the hub's event of an AI change links to it) is brought into view once
  // its thread shows, in place of the thread's end.
  const focusCard = new URLSearchParams(window.location.search).get("card") || "";
  const focusedRef = useRef("");
  useEffect(() => {
    const key = `${snapshot.thread?.id}|${focusCard}`;
    if (!focusCard || focusedRef.current === key) return;
    const el = scrollRef.current?.querySelector(".ai-action.is-focus");
    if (!el) return;
    focusedRef.current = key;
    autoScrollRef.current = false;
    el.scrollIntoView({ block: "center" });
  }, [snapshot.thread?.id, focusCard, items.length]);

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (e.deltaY < 0) autoScrollRef.current = false;
  };

  const handleTouchStart = () => {
    if (scrollRef.current) lastScrollTopRef.current = scrollRef.current.scrollTop;
  };

  const handleScroll = () => {
    const box = scrollRef.current;
    if (!box) return;
    const cur = box.scrollTop;
    const gap = box.scrollHeight - cur - box.clientHeight;
    if (cur < lastScrollTopRef.current - 2) autoScrollRef.current = false;
    else if (gap <= 20) autoScrollRef.current = true;
    lastScrollTopRef.current = cur;
  };

  const submitPrompt = () => {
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
      if (!sent) att.restore(images);
    });
  };

  return (
    <>
      <div
        className="ai-main"
        id="ai-scroll"
        ref={scrollRef}
        onWheel={handleWheel}
        onTouchStart={handleTouchStart}
        onScroll={handleScroll}
        {...att.dropProps}
      >
        <div className="ai-inner" id="ai-inner">
          {snapshot.packetText && (
            <section className="subscription-card">
              <div className="subscription-head">
                <b>{t("Diagnostic packet")}</b>
                <span className="grow" />
                <button
                  type="button"
                  className="text"
                  onClick={(e) => actions.copyText(snapshot.packetText, e.currentTarget, t("Diagnostic packet"))}
                >
                  {t("Copy")}
                </button>
                <button type="button" className="text" onClick={actions.closePacket}>
                  {t("Close")}
                </button>
              </div>
              <textarea
                className="export"
                id="ai-packet-ta"
                readOnly
                value={snapshot.packetText}
                style={{ width: "100%", height: 180, marginTop: 8, boxSizing: "border-box" }}
              />
            </section>
          )}

          {!items.length && !running ? (
            <div className="ai-empty">
              <div className="ai-empty-head">{t("Quick diagnostics")}</div>
              <div className="ai-quick-list">
                {snapshot.quickPrompts.map((q) => (
                  <button
                    key={q.id || q.title}
                    type="button"
                    className="ai-quick-row"
                    title={q.desc}
                    onClick={() => {
                      autoScrollRef.current = true;
                      actions.send(q.prompt);
                    }}
                  >
                    <div className="ai-quick-row-body">
                      <b>{q.title}</b>
                      {q.desc && <span>{q.desc}</span>}
                    </div>
                    <span className="ai-quick-row-arrow">
                      <ArrowIcon dir="upRight" />
                    </span>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="ai-stream">
              <AiMessages
                threadId={snapshot.thread?.id || ""}
                items={items}
                running={running}
                busyActionId={snapshot.busyActionId}
                actions={actions}
                fullMeta
                focusCard={focusCard}
              />

              {pendingCount >= 2 && (!running || waiting) && (
                <AiBatchBar count={pendingCount} high={highCount} busy={batchBusy} actions={actions} />
              )}

              {streamText && (
                <div className="ai-msg-bot">
                  <div className="ai-output" id="ai-live-stream">
                    <MarkdownView text={streamText} streaming />
                  </div>
                </div>
              )}

              {running && (
                <div className="ai-status-bar">
                  {!awaitingUser && <i className="ai-spinner" />}
                  <span id="ai-live-status">
                    {awaitingUser
                      ? t("Waiting for your confirmation…")
                      : statusText || snapshot.thread?.statusText || t("Running ({model})…", { model: snapshot.model })}
                  </span>
                </div>
              )}

              {snapshot.thread?.error && (
                <div className="notice bad ai-err-row">
                  <span>{t("Error: {error}", { error: snapshot.thread.error })}</span>
                  <span className="grow" />
                  {lastUser && lastUser.role === "user" && !running && canRetry && (
                    <button
                      type="button"
                      className="text action"
                      onClick={() => actions.send(lastUser.text, lastUser.images)}
                    >
                      {t("Retry")}
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      <div className="ai-dock" {...att.dropProps}>
        <div className="ai-dock-inner">
          <AiStorageNotice fault={snapshot.storage} />
          <div className={`ai-box${att.dragging ? " dropping" : ""}`}>
            <AttachTray att={att} snapshot={snapshot} actions={actions} />
            <textarea
              ref={inputRef}
              className="ai-textarea"
              id="ai-input"
              rows={1}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onPaste={att.onPaste}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !imeKey(e.nativeEvent)) {
                  e.preventDefault();
                  if (!running || waiting) submitPrompt();
                }
              }}
              placeholder={t("Ask about your data, or request magpie config changes")}
            />
            <div className="ai-box-bar">
              <AttachButton att={att} snapshot={snapshot} />
              <button
                type="button"
                className="text action"
                id="ai-model-btn"
                title={t("Select model")}
                onMouseDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  actions.openModelPicker(e.currentTarget);
                }}
              >
                {snapshot.model || t("Select model")}
                <ChevronIcon />
              </button>
              {snapshot.levels.length > 0 && (
                <button
                  type="button"
                  className="text action"
                  id="ai-effort-btn"
                  title={t("Reasoning effort")}
                  aria-label={t("Reasoning effort: {effort}", { effort: snapshot.effort || t("Model's default") })}
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    actions.openEffortPicker(e.currentTarget);
                  }}
                >
                  {snapshot.effort || t("Default effort")}
                  <ChevronIcon />
                </button>
              )}
              <span id="ai-scope-wrap">
                {snapshot.scopeLabel && (
                  <span className="chip">
                    {snapshot.scopeLabel}
                    <button type="button" className="x" title={t("Clear scope")} onClick={actions.clearScope}>
                      ×
                    </button>
                  </span>
                )}
              </span>
              {snapshot.modelsError && (
                <span className="bad" style={{ fontSize: 11.5 }}>
                  {snapshot.modelsError}
                </span>
              )}
              <span className="grow" />
              <span className="ai-box-end">
                {snapshot.context && <ContextMeter context={snapshot.context} onOpen={actions.openContextMenu} />}
                {running && (
                  <button type="button" className="btn-stop" data-ai-stop onClick={actions.stop}>
                    {t("Stop")}
                  </button>
                )}
                {(!running || waiting) && (
                  <span id="ai-send-wrap">
                    <button
                      type="button"
                      className="btn-primary"
                      data-ai-send
                      disabled={!snapshot.model || !canSendImages(att, snapshot)}
                      onClick={submitPrompt}
                    >
                      {t("Send")}
                    </button>
                  </span>
                )}
              </span>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
