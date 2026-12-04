// The assistant's thread as the AI page and the dock show it: the finished messages and the bar that confirms or
// cancels every pending action at once.
import React, { memo } from "react";
import { t } from "../../shared/i18n";
import type { AiActionItem, AiItem, AiToolItem } from "../../shared/types";
import { fmtCompact, fmtMs } from "../format";
import type { AiBridgeActions } from "../types";
import { ChartView } from "./ChartView";
import { DashboardView } from "./DashboardView";
import { MarkdownView } from "./MarkdownView";

function ToolRow({ item }: { item: AiToolItem }) {
  const argsText =
    item.args && Object.keys(item.args).length
      ? `${t("Arguments: {args}", { args: JSON.stringify(item.args) })}\n\n`
      : "";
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
  let badgeText = t("Pending confirmation");
  let badgeKind = "warn";
  switch (action.status) {
    case "queued":
      badgeText = t("Queued");
      break;
    case "running":
      badgeText = t("Executing…");
      break;
    case "interrupted":
      badgeText = t("Interrupted");
      badgeKind = "danger";
      break;
    case "done":
      badgeText = t("Executed");
      badgeKind = "ok";
      break;
    case "failed":
      badgeText = t("Execution failed");
      badgeKind = "danger";
      break;
    case "canceled":
      badgeText = t("Cancelled");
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
            {busyNow ? t("Executing…") : t("Confirm")}
          </button>
          <button
            type="button"
            className="text action"
            disabled={busyNow}
            onClick={() => actions.approveAction(action.actionId, false)}
          >
            {t("Cancel")}
          </button>
        </div>
      )}
      {action.status === "done" && !running && (
        <div className="ai-action-btns">
          <button type="button" className="text" onClick={() => actions.verifyAction(action.title)}>
            {t("Ask AI to review results")}
          </button>
        </div>
      )}
      {action.status === "interrupted" && (
        <>
          <div className="ai-action-out">
            {t("The service restarted while this ran; magpie's state was not checked.")}
          </div>
          {!running && (
            <div className="ai-action-btns">
              <button type="button" className="text" onClick={() => actions.checkAction(action.title)}>
                {t("Ask AI to check")}
              </button>
            </div>
          )}
        </>
      )}
      {action.output && <div className="ai-action-out">{action.output}</div>}
    </div>
  );
}

/**
 * The thread's finished messages. A streamed chunk renders the view around them again; memo keeps their elements,
 * so they are not reconciled once per chunk. With `fullMeta`, a reply's meta line marks its counts as tokens and ends
 * in the time it came.
 */
export const AiMessages = memo(function AiMessages({
  items,
  running,
  busyActionId,
  actions,
  fullMeta = false,
}: {
  items: AiItem[];
  running: boolean;
  busyActionId: string;
  actions: AiBridgeActions;
  fullMeta?: boolean;
}) {
  return items.map((item, idx) => {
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
    if (item.role === "dashboard") {
      return <DashboardView key={idx} dashboard={item} />;
    }
    if (item.role === "action") {
      return (
        <ActionCard
          key={item.actionId || idx}
          action={item}
          running={running}
          busyActionId={busyActionId}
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
      if (item.ms) metaParts.push(fmtMs(item.ms));
      if (item.usage) {
        const input = fmtCompact(item.usage.prompt_tokens);
        const output = fmtCompact(item.usage.completion_tokens);
        metaParts.push(fullMeta ? t("{input}→{output} tok", { input, output }) : `${input}→${output}`);
      }
      if (fullMeta && item.at) metaParts.push(item.at);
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
              onClick={(e) => actions.copyText(item.text, e.currentTarget, t("Content"))}
            >
              {t("Copy")}
            </button>
          </div>
        </div>
      );
    }
    return null;
  });
});

/** Confirms or cancels the thread's `count` pending actions at once. */
export function AiBatchBar({ count, busy, actions }: { count: number; busy: boolean; actions: AiBridgeActions }) {
  return (
    <div className="ai-batch-bar">
      <span>{t("Pending actions: {n}", { n: count })}</span>
      <span className="grow" />
      <button type="button" className="btn-primary" disabled={busy} onClick={() => actions.batchAction(true)}>
        {busy ? t("Executing…") : t("Confirm all")}
      </button>
      <button type="button" className="text action" disabled={busy} onClick={() => actions.batchAction(false)}>
        {t("Cancel all")}
      </button>
    </div>
  );
}
