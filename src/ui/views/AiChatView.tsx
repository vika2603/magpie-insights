import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { t } from "../../shared/i18n";
import { ChartView } from "../components/ChartView";
import { MarkdownView } from "../components/MarkdownView";
import { fmtCompact } from "../format";
import type { AiActionItem, AiBridgeActions, AiBridgeSnapshot, AiToolItem } from "../types";

function ChevronIcon() {
  return (
    <svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true">
      <path
        d="m5.5 6.8 2.5 2.5 2.5-2.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function ToolRow({ item }: { item: AiToolItem }) {
  const argsText =
    item.args && Object.keys(item.args).length ? `${t("参数：{args}", { args: JSON.stringify(item.args) })}\n\n` : "";
  const body = `${argsText}${item.detail || ""}`.trim();
  if (!body) {
    return (
      <div className="ai-tool">
        <summary>
          <b>{item.label}</b>
          <span>{item.summary}</span>
          <span className="faint">{item.ms}ms</span>
        </summary>
      </div>
    );
  }
  return (
    <details className="ai-tool">
      <summary>
        <b>{item.label}</b>
        <span>{item.summary}</span>
        <span className="faint">{item.ms}ms</span>
      </summary>
      <pre className="ai-tool-body">{body}</pre>
    </details>
  );
}

function ActionCard({
  action,
  running,
  busyActionId,
  actions,
}: {
  action: AiActionItem;
  running: boolean;
  busyActionId: string;
  actions: AiBridgeActions;
}) {
  const busyNow = busyActionId === action.actionId || busyActionId === "__batch__";
  let badgeText = t("待确认");
  let badgeKind = "warn";
  switch (action.status) {
    case "done":
      badgeText = t("已执行");
      badgeKind = "ctx";
      break;
    case "failed":
      badgeText = t("执行失败");
      badgeKind = "danger";
      break;
    case "canceled":
      badgeText = t("已取消");
      badgeKind = "off";
      break;
  }

  return (
    <div className={`ai-action ${action.status}`}>
      <div className="ai-action-head">
        <span className={`badge ${badgeKind}`}>{badgeText}</span>
        <b>{action.title}</b>
      </div>
      {action.reason && <div className="ai-action-reason">{action.reason}</div>}
      <div className="ai-action-cmd">{action.commandPreview}</div>
      {action.status === "pending" && (
        <div className="ai-action-btns">
          <button
            type="button"
            className="btn-primary"
            disabled={busyNow}
            onClick={() => actions.approveAction(action.actionId, true)}
          >
            {busyNow ? t("执行中…") : t("确认执行")}
          </button>
          <button
            type="button"
            className="text action"
            disabled={busyNow}
            onClick={() => actions.approveAction(action.actionId, false)}
          >
            {t("取消")}
          </button>
        </div>
      )}
      {action.status === "done" && !running && (
        <div className="ai-action-btns">
          <button type="button" className="text" onClick={() => actions.verifyAction(action.title)}>
            {t("让 AI 复查结果")}
          </button>
        </div>
      )}
      {action.output && <div className="ai-action-out">{action.output}</div>}
    </div>
  );
}

interface AiChatViewProps {
  snapshot: AiBridgeSnapshot;
  actions: AiBridgeActions;
}

export function AiChatView({ snapshot, actions }: AiChatViewProps) {
  const [draft, setDraft] = useState("");
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const autoScrollRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const lastForceSeqRef = useRef(snapshot.scrollForceSeq);

  const items = snapshot.thread?.items || [];
  const running = snapshot.running;
  const pendingCount = items.filter((x) => x.role === "action" && x.status === "pending").length;
  const batchBusy = Boolean(snapshot.busyActionId);
  const lastUser = [...items].reverse().find((x) => x.role === "user");

  // 自适应调整输入框高度
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(140, Math.max(24, el.scrollHeight))}px`;
  }, [draft]);

  // 发送新消息时强制贴底；流式增量到达时仅在用户未向上滚动时跟随贴底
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
  }, [items.length, snapshot.streamText, snapshot.statusText, snapshot.scrollForceSeq, snapshot.thread?.id]);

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
    if (!text) return;
    setDraft("");
    autoScrollRef.current = true;
    actions.send(text);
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
      >
        <div className="ai-inner" id="ai-inner">
          {snapshot.packetText && (
            <section className="subscription-card">
              <div className="subscription-head">
                <b>{t("诊断数据包")}</b>
                <span className="grow" />
                <button
                  type="button"
                  className="text"
                  onClick={(e) => actions.copyText(snapshot.packetText, e.currentTarget, t("诊断数据包"))}
                >
                  {t("复制")}
                </button>
                <button type="button" className="text" onClick={actions.closePacket}>
                  {t("关闭")}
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
              <div className="ai-empty-head">{t("快捷诊断")}</div>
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
                    <span className="ai-quick-row-arrow" aria-hidden="true">
                      ↗
                    </span>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="ai-stream">
              {items.map((item, idx) => {
                if (item.role === "user") {
                  return (
                    <div key={idx} className="ai-msg-user">
                      {item.text}
                    </div>
                  );
                }
                if (item.role === "tool") {
                  return <ToolRow key={idx} item={item} />;
                }
                if (item.role === "visual") {
                  return <ChartView key={idx} visual={item} />;
                }
                if (item.role === "action") {
                  return (
                    <ActionCard
                      key={item.actionId || idx}
                      action={item}
                      running={running}
                      busyActionId={snapshot.busyActionId}
                      actions={actions}
                    />
                  );
                }
                if (item.role === "assistant") {
                  const metaParts: React.ReactNode[] = [];
                  if (item.model)
                    metaParts.push(
                      <span key="m" className="mono">
                        {item.model}
                      </span>,
                    );
                  if (item.ms) metaParts.push(`${(item.ms / 1000).toFixed(1)}s`);
                  if (item.usage) {
                    metaParts.push(
                      `${fmtCompact(item.usage.prompt_tokens)}→${fmtCompact(item.usage.completion_tokens)} tok`,
                    );
                  }
                  if (item.at) metaParts.push(item.at);
                  return (
                    <div key={idx} className="ai-msg-bot">
                      <div className="ai-output">
                        <MarkdownView text={item.text} />
                      </div>
                      <div className="ai-msg-meta">
                        {metaParts.map((part, pi) => (
                          <React.Fragment key={pi}>
                            {pi > 0 && " · "}
                            {part}
                          </React.Fragment>
                        ))}
                        <span className="grow" />
                        <button
                          type="button"
                          className="text"
                          onClick={(e) => actions.copyText(item.text, e.currentTarget, t("内容"))}
                        >
                          {t("复制")}
                        </button>
                      </div>
                    </div>
                  );
                }
                return null;
              })}

              {pendingCount >= 2 && !running && (
                <div className="ai-batch-bar">
                  <span>{t("当前有 {n} 项待确认操作", { n: pendingCount })}</span>
                  <span className="grow" />
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={batchBusy}
                    onClick={() => actions.batchAction(true)}
                  >
                    {batchBusy ? t("执行中…") : t("全部确认执行")}
                  </button>
                  <button
                    type="button"
                    className="text action"
                    disabled={batchBusy}
                    onClick={() => actions.batchAction(false)}
                  >
                    {t("全部取消")}
                  </button>
                </div>
              )}

              {snapshot.streamText && (
                <div className="ai-msg-bot">
                  <div className="ai-output" id="ai-live-stream">
                    <MarkdownView text={snapshot.streamText} streaming />
                  </div>
                </div>
              )}

              {running && (
                <div className="ai-status-bar">
                  <i className="ai-spinner" />
                  <span id="ai-live-status">
                    {snapshot.statusText ||
                      snapshot.thread?.statusText ||
                      t("正在运行（{model}）…", { model: snapshot.model })}
                  </span>
                </div>
              )}

              {snapshot.thread?.error && (
                <div className="notice bad ai-err-row">
                  <span>{t("出错：{error}", { error: snapshot.thread.error })}</span>
                  <span className="grow" />
                  {lastUser && lastUser.role === "user" && !running && (
                    <button type="button" className="text action" onClick={() => actions.send(lastUser.text)}>
                      {t("重试")}
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      <div className="ai-dock">
        <div className="ai-dock-inner">
          <div className="ai-box">
            <textarea
              ref={inputRef}
              className="ai-textarea"
              id="ai-input"
              rows={1}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  if (!running) submitPrompt();
                }
              }}
              placeholder={t("问数据，或直接吩咐调整 magpie 配置")}
            />
            <div className="ai-box-bar">
              <button
                type="button"
                className="text action"
                id="ai-model-btn"
                title={t("选择模型")}
                onMouseDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  actions.openModelPicker(e.currentTarget);
                }}
              >
                {snapshot.model || t("选择模型")}
                <ChevronIcon />
              </button>
              <span id="ai-scope-wrap">
                {snapshot.scopeLabel && (
                  <span className="chip">
                    {snapshot.scopeLabel}
                    <button type="button" className="x" title={t("取消范围限定")} onClick={actions.clearScope}>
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
              <span id="ai-send-wrap">
                {running ? (
                  <button type="button" className="btn-stop" data-ai-stop onClick={actions.stop}>
                    {t("停止")}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn-primary"
                    data-ai-send
                    disabled={!snapshot.model}
                    onClick={submitPrompt}
                  >
                    {t("发送")}
                  </button>
                )}
              </span>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
