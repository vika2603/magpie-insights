import { useEffect, useRef } from "react";
import { t } from "../../shared/i18n";
import { AttachButton, AttachTray, canSendImages } from "../components/AiAttach";
import { ContextMeter } from "../components/AiContext";
import { AiStorageNotice } from "../components/AiStorageNotice";
import { AiStream, ToLatest, TurnVoice } from "../components/AiThread";
import { ArrowIcon, ChevronIcon } from "../components/Icons";
import type { AiBridgeActions, AiBridgeSnapshot } from "../types";
import { useComposer } from "../useComposer";
import { useFollowBottom } from "../useFollowBottom";

interface AiChatViewProps {
  snapshot: AiBridgeSnapshot;
  actions: AiBridgeActions;
}

export function AiChatView({ snapshot, actions }: AiChatViewProps) {
  const { att, input, submit } = useComposer({ snapshot, actions, maxHeight: 140 });
  const { boxRef, scrollProps, below, toEnd, stay } = useFollowBottom(snapshot);
  const items = snapshot.thread?.items || [];
  const running = snapshot.running;

  // The card an address points at (`card`, as the hub's event of an AI change links to it) is brought into view once
  // its thread shows, in place of the thread's end.
  const focusCard = new URLSearchParams(window.location.search).get("card") || "";
  const focusedRef = useRef("");
  useEffect(() => {
    const key = `${snapshot.thread?.id}|${focusCard}`;
    if (!focusCard || focusedRef.current === key) return;
    const el = boxRef.current?.querySelector(".ai-action.is-focus");
    if (!el) return;
    focusedRef.current = key;
    stay();
    el.scrollIntoView({ block: "center" });
  }, [snapshot.thread?.id, focusCard, items.length]);

  return (
    <>
      <div className="ai-main" id="ai-scroll" {...scrollProps} {...att.dropProps}>
        <div className="ai-inner" id="ai-inner">
          {snapshot.packetText && (
            <section className="subscription-card">
              <div className="subscription-head">
                <b>{t("Summary for another AI")}</b>
                <span className="grow" />
                <button
                  type="button"
                  className="text"
                  onClick={(e) => actions.copyText(snapshot.packetText, e.currentTarget, t("Summary for another AI"))}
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
                    onClick={() => actions.send(q.prompt)}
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
            <AiStream snapshot={snapshot} actions={actions} fullMeta focusCard={focusCard} />
          )}
        </div>
      </div>

      <TurnVoice snapshot={snapshot} />
      <div className="ai-dock" {...att.dropProps}>
        <ToLatest below={below} running={running} onClick={toEnd} />
        <div className="ai-dock-inner">
          <AiStorageNotice fault={snapshot.storage} />
          <div className={`ai-box${att.dragging ? " dropping" : ""}`}>
            <AttachTray att={att} snapshot={snapshot} actions={actions} />
            <textarea
              {...input}
              id="ai-input"
              placeholder={
                running
                  ? t("Add to or correct the running task")
                  : t("Ask about your data, or request magpie config changes")
              }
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
                  {t("Can't read magpie's models: {error}", { error: snapshot.modelsError })}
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
                <span id="ai-send-wrap">
                  <button
                    type="button"
                    className="btn-primary"
                    data-ai-send
                    disabled={!snapshot.model || !canSendImages(att, snapshot)}
                    onClick={submit}
                  >
                    {t("Send")}
                  </button>
                </span>
              </span>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
