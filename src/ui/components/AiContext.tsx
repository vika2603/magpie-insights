// The composer's context meter: the rough tokens of the chat's history against what the model's window leaves for it,
// with a tick where the service compacts it on its own, and the menu that explains it and compacts it now.
import type React from "react";
import { useEffect, useRef } from "react";
import { AI_COMPACT_AT } from "../../shared/constants";
import { fmtTokens } from "../../shared/format";
import { t } from "../../shared/i18n";
import type { AiContextMeter } from "../types";
import { CompactIcon } from "./Icons";
import { keepTabInside, type PopAnchor, popStyle } from "./Popovers";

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

/** The meter's menu: what it shows, and Compact now. */
export function ContextMenu({
  anchor,
  context,
  canCompact,
  onCompact,
  onClose,
}: {
  anchor: PopAnchor;
  context: AiContextMeter;
  canCompact: boolean;
  onCompact: () => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    ref.current?.querySelector<HTMLButtonElement>("button:enabled")?.focus({ preventScroll: true });
  }, []);
  return (
    <div
      ref={ref}
      className="pop page-menu ai-ctx-menu"
      role="menu"
      aria-label={t("Context")}
      style={popStyle(anchor.rect, 280, true)}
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
    </div>
  );
}
