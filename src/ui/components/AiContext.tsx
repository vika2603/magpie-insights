// The composer's context meter: the rough tokens of the chat's history against what the model's window leaves for it,
// with a tick where the service compacts it on its own, and the menu that explains it, compacts it now and tells what
// the chat has cost.
import type React from "react";
import { useEffect, useRef, useState } from "react";
import { AI_COMPACT_AT } from "../../shared/constants";
import { fmtCount, fmtMoney, fmtTokens } from "../../shared/format";
import { t } from "../../shared/i18n";
import { chatSession } from "../../shared/session";
import type { AiChatSpend } from "../../shared/types";
import { call } from "../transport";
import type { AiContextMeter } from "../types";
import { ArrowIcon, CompactIcon } from "./Icons";
import { keepTabInside, type PopAnchor, popStyle } from "./pop";

/** What the meter says of the chat's history, as its tooltip and its menu put it. */
function meterText({ tokens, budget, auto, counted }: AiContextMeter): string {
  const params = { tokens: fmtTokens(tokens), budget: fmtTokens(budget), at: fmtTokens(budget * AI_COMPACT_AT) };
  if (counted)
    return auto
      ? t(
          "About {tokens} tokens of this chat go with each request, as the gateway counted its last one, of the {budget} the model's window leaves for it after the tools and the reply. Near {at}, the earlier conversation is compacted into a summary.",
          params,
        )
      : t(
          "About {tokens} tokens of this chat go with each request, as the gateway counted its last one, of the {budget} the model's window leaves for it after the tools and the reply. Automatic compaction is off: near the end, the earliest results and turns are cut.",
          params,
        );
  return auto
    ? t(
        "About {tokens} tokens of this chat go with each request, of the {budget} the model's window leaves for it after the tools and the reply. Near {at}, the earlier conversation is compacted into a summary.",
        params,
      )
    : t(
        "About {tokens} tokens of this chat go with each request, of the {budget} the model's window leaves for it after the tools and the reply. Automatic compaction is off: near the end, the earliest results and turns are cut.",
        params,
      );
}

export function ContextMeter({ context, onOpen }: { context: AiContextMeter; onOpen: (btn: HTMLElement) => void }) {
  const share = Math.min(1, context.tokens / context.budget);
  const text = meterText(context);
  return (
    <button
      type="button"
      className={`text ai-ctx${context.auto && share >= AI_COMPACT_AT ? " near" : ""}`}
      id="ai-context"
      title={text}
      aria-label={text}
      aria-haspopup="menu"
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        onOpen(e.currentTarget);
      }}
    >
      <span className="ai-ctx-bar" aria-hidden="true">
        <i style={{ width: `${share * 100}%` }} />
        {context.auto && <b style={{ left: `${AI_COMPACT_AT * 100}%` }} />}
      </span>
      <span className="ai-ctx-n">
        {fmtTokens(context.tokens)} / {fmtTokens(context.budget)}
      </span>
    </button>
  );
}

/** What magpie's records say the chat's requests cost; null until they are read, and while they have none of them. */
function useSpend(chat: string): AiChatSpend | null {
  const [spend, setSpend] = useState<AiChatSpend | null>(null);
  useEffect(() => {
    const ac = new AbortController();
    call<AiChatSpend>("ai-spend", { thread: chat }, { signal: ac.signal })
      .then((x) => {
        if (!ac.signal.aborted && x.calls) setSpend(x);
      })
      // The menu does without it, as where the page reaches the service by page loads only.
      .catch(() => {});
    return () => ac.abort();
  }, [chat]);
  return spend;
}

/** The meter's menu: what it shows, Compact now, and what the chat's requests cost. */
export function ContextMenu({
  anchor,
  context,
  chat,
  canCompact,
  onCompact,
  onSession,
  onClose,
}: {
  anchor: PopAnchor;
  context: AiContextMeter;
  chat: string;
  canCompact: boolean;
  onCompact: () => void;
  /** Opens a session of the requests view. */
  onSession: (id: string) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const spend = useSpend(chat);
  useEffect(() => {
    ref.current?.querySelector<HTMLButtonElement>("button:enabled")?.focus({ preventScroll: true });
  }, []);
  return (
    <div
      ref={ref}
      className="pop page-menu ai-ctx-menu"
      role="menu"
      aria-label={t("Context")}
      style={popStyle(anchor.rect, 300, { above: true })}
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={(e: React.KeyboardEvent<HTMLDivElement>) => keepTabInside(e.currentTarget, e)}
    >
      <p className="ai-ctx-note">{meterText(context)}</p>
      <button
        type="button"
        role="menuitem"
        disabled={!canCompact}
        onClick={() => {
          onClose();
          onCompact();
        }}
      >
        <CompactIcon />
        <span>{t("Compact now")}</span>
      </button>
      {spend && (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onClose();
            onSession(chatSession(chat));
          }}
        >
          <ArrowIcon dir="upRight" size={14} />
          <span>{t("This chat")}</span>
          <span className="ai-ctx-spend">
            {t("{n} {n:request|requests}", { n: fmtCount(spend.calls) })} · {fmtMoney(spend.cost)}
          </span>
        </button>
      )}
    </div>
  );
}
