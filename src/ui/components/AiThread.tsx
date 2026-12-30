// The assistant's thread as the AI page and the dock show it: the finished messages, the reply under way and what the
// turn does, the messages it has not read yet, how the last turn ended, and the bar that confirms or cancels every
// pending action at once.
import React, { memo, useRef, useState } from "react";
import { fmtTokens } from "../../shared/format";
import { t } from "../../shared/i18n";
import type { AiActionStatus, AiAssistantItem, AiItem, AiNoticeItem, AiToolItem, AiUserItem } from "../../shared/types";
import { useLiveText } from "../aiLive";
import { type StepItem, turnParts } from "../aiTurns";
import { fmtCompact, fmtMs, fmtPct } from "../format";
import { useTicking } from "../ticker";
import type { AiBridgeActions, AiBridgeSnapshot } from "../types";
import type { Below } from "../useFollowBottom";
import { openText } from "../viewName";
import { ActionCard } from "./ActionCard";
import { UserImages } from "./AiAttach";
import { ChartView } from "./ChartView";
import { DashboardView } from "./DashboardView";
import { ArrowIcon, ArrowRightIcon } from "./Icons";
import { MarkdownView } from "./MarkdownView";

/** The busy id a "Confirm all" or "Cancel all" sets while it runs (useAiController). */
const BATCH = "__batch__";

/**
 * A read tool call: what it looked at in plain words, and its result's summary. The raw call, with its arguments and
 * result, stays folded under it for debugging; a call made before tools described themselves shows its tool's label.
 */
function ToolRow({ item, actions }: { item: AiToolItem; actions: AiBridgeActions }) {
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
      <span className="faint">{fmtMs(item.ms)}</span>
    </summary>
  );
  const row = raw ? (
    <details className="ai-tool">
      {summary}
      <pre className="ai-tool-body">{raw}</pre>
    </details>
  ) : (
    <div className="ai-tool">{summary}</div>
  );
  const { view } = item;
  if (!view) return row;
  return (
    <div className="ai-tool-row">
      {row}
      <button type="button" className="text" onClick={() => actions.openView(view)}>
        {openText(view)}
        <ArrowRightIcon />
      </button>
    </div>
  );
}

function noticeText({ kind, error = "" }: AiNoticeItem): string {
  switch (kind) {
    case "compact_failed":
      return t("Couldn't compact the earlier conversation, so it was left as it was: {error}", { error });
    case "failed":
      return t("Error: {error}", { error });
    case "stopped":
      return t("You stopped the reply here.");
    default:
      return t("This reply stopped at the model's length limit. Ask to continue for the rest.");
  }
}

/**
 * A line about the conversation itself: its earlier part compacted, which unfolds to the summary that took its place;
 * a compaction or a turn that failed; a reply cut at its length limit; or the user's stop, which `onContinue` takes up
 * again.
 */
function NoticeRow({ item, onContinue }: { item: AiNoticeItem; onContinue?: () => void }) {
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
  const failed = item.kind === "compact_failed" || item.kind === "failed";
  return (
    <div className={`ai-notice${failed ? " bad" : ""}`} role="note">
      {noticeText(item)}
      {onContinue && (
        <button type="button" className="text action" data-ai-continue onClick={onContinue}>
          {t("Continue")}
        </button>
      )}
    </div>
  );
}

function UserMessage({ threadId, item, held = false }: { threadId: string; item: AiUserItem; held?: boolean }) {
  return (
    <div className={`ai-msg-user${held ? " is-held" : ""}`} role="article" aria-label={t("Your message")}>
      {item.images?.length ? (
        <UserImages threadId={threadId} images={item.images} withText={Boolean(item.text)} />
      ) : null}
      {item.text}
    </div>
  );
}

/** The messages sent while the turn runs, which it has not read yet. */
function HeldMessages({ threadId, items }: { threadId: string; items: readonly AiUserItem[] }) {
  if (!items.length) return null;
  return (
    <>
      {items.map((item, idx) => (
        <UserMessage key={idx} threadId={threadId} item={item} held />
      ))}
      <div className="ai-held-note">{t("The assistant reads this at its next step.")}</div>
    </>
  );
}

/**
 * Whether the last turn can go on. While one of its cards is open the user decides that first, and after a card that a
 * restart cut off the model might plan again a change that was made.
 */
function canContinue(items: readonly AiItem[]): boolean {
  const turn = items.slice(items.map((x) => x.role).lastIndexOf("user") + 1);
  return pendingCards(items).count === 0 && !turn.some((x) => x.role === "action" && x.status === "interrupted");
}

/** Why the last turn failed, and the button that goes on from there, called Retry where the turn got nowhere. */
function Failure({
  error,
  items,
  running,
  actions,
}: {
  error: string;
  items: readonly AiItem[];
  running: boolean;
  actions: AiBridgeActions;
}) {
  if (!error) return null;
  return (
    <div className="notice bad ai-err-row">
      <span>{t("Error: {error}", { error })}</span>
      <span className="grow" />
      {!running && items.length > 0 && canContinue(items) && (
        <button type="button" className="text action" data-ai-continue onClick={actions.resume}>
          {items.at(-1)?.role === "user" ? t("Retry") : t("Continue")}
        </button>
      )}
    </div>
  );
}

/** The line under a turn's answer: its model, time and tokens, and the button that copies it. */
function ReplyMeta({
  item,
  actions,
  fullMeta,
}: {
  item: AiAssistantItem;
  actions: AiBridgeActions;
  fullMeta: boolean;
}) {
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
    const { prompt_tokens: read = 0, cached_tokens: cached = 0 } = item.usage;
    if (fullMeta && read && cached)
      metaParts.push(
        <span key="c" title={t("Of the tokens read, those the provider had in its prompt cache, which cost less")}>
          {t("{pct} cached", { pct: fmtPct(cached / read, 0) })}
        </span>,
      );
  }
  if (fullMeta && item.at) metaParts.push(item.at);
  return (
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
  );
}

/** A finished reply; `children` goes under it. */
function Reply({ item, children }: { item: AiAssistantItem; children?: React.ReactNode }) {
  return (
    <div className="ai-msg-bot" role="article" aria-label={t("Assistant's reply")}>
      <div className="ai-output">
        <MarkdownView text={item.text} />
      </div>
      {children}
    </div>
  );
}

/** The lookups of a finished turn as one line, which says what they looked at and unfolds to each of them. */
function Steps({ steps, actions }: { steps: StepItem[]; actions: AiBridgeActions }) {
  const lookups = steps.filter((x) => x.role === "tool");
  return (
    <details className="ai-tool ai-steps">
      <summary>
        <b>{t("{n} {n:lookup|lookups}", { n: lookups.length })}</b>
        <span className="ai-steps-what">{[...new Set(lookups.map((x) => x.label))].join(" · ")}</span>
      </summary>
      <div className="ai-steps-body">
        {steps.map((x, i) =>
          x.role === "tool" ? <ToolRow key={i} item={x} actions={actions} /> : <Reply key={i} item={x} />,
        )}
      </div>
    </details>
  );
}

/**
 * The thread's finished messages. A streamed chunk renders the view around them again; memo keeps their elements,
 * so they are not reconciled once per chunk. With `fullMeta`, a reply's meta line marks its counts as tokens and ends
 * in the time it came. The lookups of a finished turn are put together (aiTurns.ts).
 */
const Messages = memo(function Messages({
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
  return turnParts(items, running).map((part) => {
    if ("steps" in part) return <Steps key={`steps-${part.at}`} steps={part.steps} actions={actions} />;
    const { item, at: idx } = part;
    if (item.role === "user") {
      return <UserMessage key={idx} threadId={threadId} item={item} />;
    }
    if (item.role === "tool") {
      return <ToolRow key={idx} item={item} actions={actions} />;
    }
    if (item.role === "visual") {
      return <ChartView key={idx} visual={item} />;
    }
    if (item.role === "dashboard") {
      return <DashboardView key={idx} dashboard={item} onOpen={actions.openView} />;
    }
    if (item.role === "notice") {
      const goesOn = item.kind === "stopped" && idx === items.length - 1 && !running && canContinue(items);
      return <NoticeRow key={idx} item={item} onContinue={goesOn ? actions.resume : undefined} />;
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
          onConfirm={(typed) => actions.approveAction(id, true, typed)}
          onCancel={() => actions.approveAction(id, false)}
          onUndo={() => actions.undoAction(id)}
          onCopyKey={(btn) => actions.copyKey(id, btn)}
          loadTraffic={actions.actionTraffic}
          onReview={() => actions.verifyAction(item.title)}
          onCheck={() => actions.checkAction(item.title)}
          focus={Boolean(id) && id === focusCard}
        />
      );
    }
    if (item.role === "assistant")
      return (
        <Reply key={idx} item={item}>
          {part.answer && <ReplyMeta item={item} actions={actions} fullMeta={fullMeta} />}
        </Reply>
      );
    return null;
  });
});

/** Confirms or cancels the thread's `count` pending actions at once; Confirm all leaves the `high`-risk ones out. */
function BatchBar({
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
function pendingCards(items: readonly AiItem[]): { count: number; high: number } {
  let count = 0;
  let high = 0;
  for (const x of items)
    if (x.role === "action" && x.status === "pending" && !x.change?.blocked) {
      count++;
      if (x.change?.risk === "high") high++;
    }
  return { count, high };
}

/** What the thread's turn is at. */
export function turnState({ thread, running }: AiBridgeSnapshot) {
  const items = thread?.items ?? [];
  // While the turn waits for a decision on its cards, a message declines them and the turn goes on with it.
  const waiting = running && Boolean(thread?.waiting);
  let open = 0;
  let executing = false;
  for (const x of items) {
    if (x.role !== "action") continue;
    if (x.status === "pending") open++;
    if (x.status === "running" || x.status === "queued") executing = true;
  }
  return {
    items,
    waiting,
    /** The turn stands still until the user decides; once a card is confirmed, it follows that card's execution. */
    awaitingUser: waiting && !executing,
    /** Cards the user has not decided, those that cannot run included. */
    open,
  };
}

/** Seconds a step takes before its time shows. */
const SLOW_STEP = 3;

/**
 * What the running turn does now, and for how long once that takes a while; what the model thinks meanwhile unfolds
 * under it, and stays unfolded for the turn's later steps.
 */
function StatusRow({ text, thinking, awaitingUser }: { text: string; thinking: string; awaitingUser: boolean }) {
  const [open, setOpen] = useState(false);
  const step = useRef({ text, at: Date.now() });
  if (step.current.text !== text) step.current = { text, at: Date.now() };
  const { at } = step.current;
  const seconds = useTicking((now) => Math.floor((now - at) / 1000));
  return (
    <>
      <div className="ai-status-bar">
        {!awaitingUser && <i className="ai-spinner" />}
        <span id="ai-live-status">{text}</span>
        {!awaitingUser && seconds >= SLOW_STEP && <span className="ai-status-time">{t("{n}s", { n: seconds })}</span>}
        {thinking && (
          <button type="button" className="text" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? t("Hide its thoughts") : t("Show its thoughts")}
          </button>
        )}
      </div>
      {thinking && open && (
        <div className="ai-thinking">
          <div>{thinking}</div>
        </div>
      )}
    </>
  );
}

/** The thread's messages and its running turn. `fullMeta` and `focusCard` are as Messages takes them. */
export function AiStream({
  snapshot,
  actions,
  fullMeta,
  focusCard,
}: {
  snapshot: AiBridgeSnapshot;
  actions: AiBridgeActions;
  fullMeta?: boolean;
  focusCard?: string;
}) {
  const { text, status, thinking } = useLiveText(snapshot.live);
  const { thread, running, busyActionId } = snapshot;
  const { items, waiting, awaitingUser } = turnState(snapshot);
  const { count, high } = pendingCards(items);
  const threadId = thread?.id || "";
  let doing = status || (text ? t("Replying…") : t("Running ({model})…", { model: snapshot.model }));
  if (awaitingUser) doing = t("Waiting for your confirmation…");
  return (
    <div className="ai-stream">
      <Messages
        threadId={threadId}
        items={items}
        running={running}
        busyActionId={busyActionId}
        actions={actions}
        fullMeta={fullMeta}
        focusCard={focusCard}
      />
      {count >= 2 && (!running || waiting) && (
        <BatchBar count={count} high={high} busy={Boolean(busyActionId)} actions={actions} />
      )}
      {running && text && (
        <div className="ai-msg-bot">
          <div className="ai-output" id="ai-live-stream">
            <MarkdownView text={text} streaming />
          </div>
        </div>
      )}
      {running && <StatusRow text={doing} thinking={thinking} awaitingUser={awaitingUser} />}
      <HeldMessages threadId={threadId} items={thread?.held || []} />
      <Failure error={thread?.error || ""} items={items} running={running} actions={actions} />
    </div>
  );
}

/**
 * Tells a screen reader when a reply begins, waits for the user, ends or fails, and not its text as it streams in. It
 * is on the page before the first of these, or the reader would not hear it.
 */
export function TurnVoice({ snapshot }: { snapshot: AiBridgeSnapshot }) {
  const { awaitingUser, open } = turnState(snapshot);
  const { thread, running } = snapshot;
  const id = thread?.id;
  let phase = running ? "replying" : "still";
  if (thread?.error) phase = "failed";
  else if (awaitingUser) phase = "waiting";
  const last = useRef({ id, phase, text: "" });
  if (last.current.id && last.current.id !== id) last.current = { id, phase, text: "" };
  else if (last.current.phase !== phase) {
    let text = t("The reply has ended");
    if (phase === "failed") text = t("The reply failed");
    else if (phase === "waiting") text = t("{n} {n:change waits|changes wait} for you", { n: open });
    else if (running) text = t("Replying…");
    last.current = { id, phase, text };
  } else last.current.id = id;
  return (
    <div className="sr-only" role="status">
      {last.current.text}
    </div>
  );
}

/** Over the composer while the reader is up in the conversation: the way back to its end, and what goes on there. */
export function ToLatest({ below, running, onClick }: { below: Below; running: boolean; onClick: () => void }) {
  if (!below) return null;
  const label = t("Go to the latest message");
  return (
    <button type="button" className="ai-latest" aria-label={label} title={label} onClick={onClick}>
      {below === "new" && <span>{running ? t("Replying…") : t("New messages")}</span>}
      <ArrowIcon dir="down" size={15} />
    </button>
  );
}
