// The assistant's thread as the AI page and the dock show it: the finished messages and the bar that confirms or
// cancels every pending action at once.
import React, { memo } from "react";
import { fmtTokens } from "../../shared/format";
import { t } from "../../shared/i18n";
import type { AiActionStatus, AiItem, AiNoticeItem, AiToolItem } from "../../shared/types";
import { fmtCompact, fmtMs } from "../format";
import type { AiBridgeActions } from "../types";
import { ActionCard } from "./ActionCard";
import { UserImages } from "./AiAttach";
import { ChartView } from "./ChartView";
import { DashboardView } from "./DashboardView";
import { MarkdownView } from "./MarkdownView";

/** The busy id a "Confirm all" or "Cancel all" sets while it runs (useAiController). */
const BATCH = "__batch__";

/**
 * A read tool call: what it looked at in plain words, and its result's summary. The raw call, with its arguments and
 * result, stays folded under it for debugging; a call made before tools described themselves shows its tool's label.
 */
function ToolRow({ item }: { item: AiToolItem }) {
  const raw = [
    item.name ? t("Tool: {name}", { name: item.name }) : "",
    item.args && Object.keys(item.args).length ? t("Arguments: {args}", { args: JSON.stringify(item.args) }) : "",
    item.detail || "",
  ]
    .filter(Boolean)
    .join("\n\n");
  const summary = (
    <summary>
      <b>{item.plain || item.label}</b>
      <span>{item.summary}</span>
      <span className="faint">{item.ms}ms</span>
    </summary>
  );
  if (!raw) return <div className="ai-tool">{summary}</div>;
  return (
    <details className="ai-tool">
      {summary}
      <pre className="ai-tool-body">{raw}</pre>
    </details>
  );
}

/**
 * A line about the conversation itself: its earlier part compacted, which unfolds to the summary that took its place;
 * a compaction that failed; or a reply cut at its length limit.
 */
function NoticeRow({ item }: { item: AiNoticeItem }) {
  if (item.kind === "compacted")
    return (
      <details className="ai-tool ai-compacted">
        <summary>
          <b>{t("Earlier conversation compacted")}</b>
          {item.before !== undefined && item.after !== undefined && (
            <span>
              {t("{before} → {after} tokens", { before: fmtTokens(item.before), after: fmtTokens(item.after) })}
            </span>
          )}
          {item.at && <span className="faint">{item.at}</span>}
        </summary>
        <div className="ai-tool-body ai-compacted-body ai-output">
          <MarkdownView text={item.summary || ""} />
        </div>
      </details>
    );
  const text =
    item.kind === "compact_failed"
      ? t("Couldn't compact the earlier conversation, so it was left as it was: {error}", { error: item.error || "" })
      : t("This reply stopped at the model's length limit. Ask to continue for the rest.");
  return (
    <div className={`ai-notice${item.kind === "compact_failed" ? " bad" : ""}`} role="note">
      {text}
    </div>
  );
}

/**
 * The thread's finished messages. A streamed chunk renders the view around them again; memo keeps their elements,
 * so they are not reconciled once per chunk. With `fullMeta`, a reply's meta line marks its counts as tokens and ends
 * in the time it came.
 */
export const AiMessages = memo(function AiMessages({
  threadId,
  items,
  running,
  busyActionId,
  actions,
  fullMeta = false,
  focusCard = "",
}: {
  /** The thread the images of its messages are asked for by. */
  threadId: string;
  items: AiItem[];
  running: boolean;
  busyActionId: string;
  actions: AiBridgeActions;
  fullMeta?: boolean;
  /** The action card an address points at, if any. */
  focusCard?: string;
}) {
  const statusOf = new Map<string, AiActionStatus>();
  for (const x of items) if (x.role === "action") statusOf.set(x.actionId, x.status);
  return items.map((item, idx) => {
    if (item.role === "user") {
      return (
        <div key={idx} className="ai-msg-user">
          {item.images?.length ? (
            <UserImages threadId={threadId} images={item.images} withText={Boolean(item.text)} />
          ) : null}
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
    if (item.role === "notice") {
      return <NoticeRow key={idx} item={item} />;
    }
    if (item.role === "action") {
      const id = item.actionId;
      return (
        <ActionCard
          key={id || idx}
          item={item}
          running={running}
          busy={busyActionId === id || (busyActionId === BATCH && item.status === "pending")}
          disabled={Boolean(busyActionId) && busyActionId !== id}
          undoStatus={item.undoneBy ? statusOf.get(item.undoneBy) : undefined}
          onConfirm={() => actions.approveAction(id, true)}
          onCancel={() => actions.approveAction(id, false)}
          onUndo={() => actions.undoAction(id)}
          onReview={() => actions.verifyAction(item.title)}
          onCheck={() => actions.checkAction(item.title)}
          focus={Boolean(id) && id === focusCard}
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

/** Confirms or cancels the thread's `count` pending actions at once; Confirm all leaves the `high`-risk ones out. */
export function AiBatchBar({
  count,
  high,
  busy,
  actions,
}: {
  count: number;
  high: number;
  busy: boolean;
  actions: AiBridgeActions;
}) {
  return (
    <div className="ai-batch-bar">
      <span>{t("Pending actions: {n}", { n: count })}</span>
      {high > 0 && <span className="ai-batch-high">{t("{n} high-risk: confirm them one by one", { n: high })}</span>}
      <span className="grow" />
      <button
        type="button"
        className="btn-primary"
        disabled={busy || high >= count}
        onClick={() => actions.batchAction(true)}
      >
        {busy ? t("Executing…") : t("Confirm all")}
      </button>
      <button type="button" className="text action" disabled={busy} onClick={() => actions.batchAction(false)}>
        {t("Cancel all")}
      </button>
    </div>
  );
}

/**
 * The thread's pending action cards that can be confirmed, and of those the high-risk ones "Confirm all" leaves out. A
 * card that cannot run is only canceled, on its own or with Cancel all.
 */
export function pendingCards(items: readonly AiItem[]): { count: number; high: number } {
  let count = 0;
  let high = 0;
  for (const x of items)
    if (x.role === "action" && x.status === "pending" && !x.change?.blocked) {
      count++;
      if (x.change?.risk === "high") high++;
    }
  return { count, high };
}
