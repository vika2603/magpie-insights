import { type RefObject, useCallback, useEffect } from "react";
import { t } from "../shared/i18n";
import type { AiAssistantItem, AiUserItem, TableExport } from "../shared/types";
import type { PopAnchor } from "./components/Popovers";
import { fmtCount } from "./format";
import { call, failureMessage, mode } from "./transport";
import { jsonParams, scopeParams } from "./urlState";
import type { useAiController } from "./useAiController";
import { hasData, type usePageNav } from "./usePageNav";
import type { CopyFallback } from "./usePopovers";
import type { ShowToast } from "./useToast";

type Nav = ReturnType<typeof usePageNav>;

interface CopyDeps extends Pick<Nav, "stateRef" | "queryRef" | "navigate" | "hrefFor"> {
  showToast: ShowToast;
  setPopAnchor(anchor: PopAnchor | null): void;
  setCopyFallback(fallback: CopyFallback | null): void;
  aiRef: RefObject<ReturnType<typeof useAiController> | null>;
}

/** Copies text, the AI's data packet, the shown chat and the view's table, each with a box to copy from by hand
 * when the browser does not copy. */
export function useCopyActions({
  stateRef,
  queryRef,
  navigate,
  hrefFor,
  showToast,
  setPopAnchor,
  setCopyFallback,
  aiRef,
}: CopyDeps) {
  const copyText = useCallback(
    (text: string, btn: HTMLElement | null, what: string) => {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.cssText = "position:fixed;left:-9999px;top:0";
      document.body.append(ta);
      ta.select();
      let ok = false;
      try {
        ok = document.execCommand("copy");
      } catch {
        ok = false;
      }
      ta.remove();
      if (ok) {
        showToast(t("Copied {what}", { what }));
        return;
      }
      const anchor = btn || document.querySelector<HTMLElement>("header.bar");
      if (anchor) {
        setPopAnchor(null);
        setCopyFallback({ text, rect: anchor.getBoundingClientRect() });
      }
    },
    [showToast],
  );

  const copyAiPacket = useCallback(
    async (btn: HTMLElement | null) => {
      if ((await mode()) === "navigate") {
        navigate(hrefFor({ showPacket: 1 }), undefined, false);
        return;
      }
      try {
        const out = await call<{ prompt: string }>("ai-packet", scopeParams(queryRef.current));
        copyText(out.prompt, btn, t("Summary for another AI"));
      } catch (e) {
        const message = failureMessage(e);
        if (message) showToast(t("Failed to generate data packet: {message}", { message }));
      }
    },
    [copyText, hrefFor, navigate, showToast],
  );

  const copyChat = useCallback(
    (btn: HTMLElement | null) => {
      const msgs = (aiRef.current?.thread?.items || [])
        .filter((x): x is AiUserItem | AiAssistantItem => x.role === "user" || x.role === "assistant")
        .map((x) => {
          if (x.role !== "user") return x.text;
          const images = (x.images || []).map((img) => `[${t("Image")}: ${img.name}]`);
          return [`### ${t("User")}`, ...images, x.text].filter(Boolean).join("\n\n");
        })
        .join("\n\n---\n\n");
      if (!msgs) {
        showToast(t("No messages in this chat yet"));
        return;
      }
      copyText(msgs, btn, t("Chat history"));
    },
    [copyText, showToast],
  );

  /** Copies the view's full table, every row for its filters, which the service writes as CSV. */
  const copyTable = useCallback(
    async (btn: HTMLElement | null) => {
      const S = stateRef.current;
      if (!hasData(S) || S.view === "ai") {
        showToast(t("No data to export yet"));
        return;
      }
      if ((await mode()) === "navigate") {
        navigate(hrefFor({ export: "csv", page: queryRef.current.get("page") }), undefined, false);
        return;
      }
      try {
        // The copy writes the cells as the page shows them, which `share` says and the view's data does not.
        const q = jsonParams(queryRef.current.toString());
        const share = queryRef.current.get("share");
        if (share) q.set("share", share);
        const out = await call<TableExport>("export-table", q);
        if ("error" in out) showToast(t("Failed to copy the table: {message}", { message: out.error }));
        else copyText(out.text, btn, t("{n} {n:row|rows}", { n: fmtCount(out.rows) }));
      } catch (e) {
        const message = failureMessage(e);
        if (message) showToast(t("Failed to copy the table: {message}", { message }));
      }
    },
    [copyText, hrefFor, navigate, showToast],
  );

  return { copyText, copyAiPacket, copyChat, copyTable };
}

/** A page document loaded to copy its view's table: there is no click to copy with, so the table opens selected for
 * the reader to copy. */
export function useExportedTable({
  stateRef,
  setUiParam,
  showToast,
  setCopyFallback,
}: Pick<Nav, "stateRef" | "setUiParam"> & Pick<CopyDeps, "showToast" | "setCopyFallback">) {
  useEffect(() => {
    const exported = stateRef.current.exported;
    if (!exported) return;
    setUiParam("export", "");
    if ("error" in exported) {
      showToast(t("Failed to copy the table: {message}", { message: exported.error }));
      return;
    }
    // On a phone Copy CSV is in the header's menu and its own button is not drawn; the menu's button stands for it.
    const anchor = ["[data-export]", "header.bar .head-more", "header.bar"]
      .map((sel) => document.querySelector<HTMLElement>(sel))
      .find((el) => el && el.getClientRects().length > 0);
    if (anchor) setCopyFallback({ text: exported.text, rect: anchor.getBoundingClientRect() });
  }, [setUiParam, showToast]);
}
