// The AI page's conversation list: a column beside the chat that folds away, and on a phone a drawer over the chat.
// The column's toggle and New chat sit in the AI page's sub-bar (App.tsx); the drawer has a head of its own.
import type React from "react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { t } from "../../shared/i18n";
import type { AiThreadSummary } from "../../shared/types";
import { fmtAgo } from "../format";
import { useTicking } from "../ticker";
import { PlusIcon, SearchIcon, TrashIcon } from "./Icons";
import { keepTabInside } from "./Popovers";
import { imeKey } from "./Primitives";

/** Below this width the list is a drawer over the chat (ai-sidebar.css). */
const PHONE = "(max-width: 599.98px)";
const watchPhone = (fn: () => void) => {
  const q = window.matchMedia(PHONE);
  q.addEventListener("change", fn);
  return () => q.removeEventListener("change", fn);
};
const isPhone = () => window.matchMedia(PHONE).matches;

/** Whether the AI page shows its conversation list as a drawer. */
export const useSideDrawer = (): boolean => useSyncExternalStore(watchPhone, isPhone, () => false);

export const SIDE_ID = "ai-side";

/** A list longer than this gets a search box. */
const SEARCH_FROM = 8;

interface AiSidebarProps {
  threads: AiThreadSummary[];
  activeId: string;
  /** A drawer over the chat, which holds the focus while open, instead of a column beside it. */
  drawer: boolean;
  onPick(id: string): void;
  /** The drawer's New chat. */
  onNew(): void;
  onDelete(id: string): void;
  /** Closes the drawer. */
  onHide(): void;
}

function Ago({ iso }: { iso: string }) {
  const text = useTicking(() => fmtAgo(iso));
  return (
    <time className="ai-side-ago" dateTime={iso}>
      {text}
    </time>
  );
}

function Mark({ thread }: { thread: AiThreadSummary }) {
  // A turn stands still while its cards wait for the reader.
  if (!thread.pending) {
    if (!thread.running) return null;
    return <span className="ai-side-mark is-running" role="img" aria-label={t("Replying")} title={t("Replying")} />;
  }
  const label = t("{n} {n:change waits|changes wait} for you", { n: thread.pending });
  return (
    <span className="ai-side-mark is-waiting" role="img" aria-label={label} title={label}>
      {thread.pending}
    </span>
  );
}

export function AiSidebar({ threads, activeId, drawer, onPick, onNew, onDelete, onHide }: AiSidebarProps) {
  const [query, setQuery] = useState("");
  const searchable = threads.length > SEARCH_FROM;
  const shown = useMemo(() => {
    const q = searchable ? query.trim().toLowerCase() : "";
    return threads
      .filter((x) => !q || x.title.toLowerCase().includes(q))
      .sort((a, b) => Date.parse(b.updated) - Date.parse(a.updated));
  }, [threads, query, searchable]);

  const rootRef = useRef<HTMLElement | null>(null);
  const picks = (): HTMLButtonElement[] => [
    ...(rootRef.current?.querySelectorAll<HTMLButtonElement>(".ai-side-pick") || []),
  ];

  // A drawer opens with the focus on the conversation shown, or the first one.
  useEffect(() => {
    if (!drawer) return;
    const root = rootRef.current;
    const el = root?.querySelector<HTMLElement>(".ai-side-pick[aria-current]") || picks()[0] || root;
    el?.focus({ preventScroll: true });
  }, [drawer]);

  // A row deleted while its button has the focus leaves the focus on the row that takes its place.
  const refocusRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    const at = refocusRef.current;
    if (at === null) return;
    refocusRef.current = null;
    const rows = picks();
    (rows[Math.min(at, rows.length - 1)] || rootRef.current)?.focus();
  }, [shown]);

  const remove = (id: string, at: number, e: React.MouseEvent<HTMLButtonElement>) => {
    if (e.currentTarget.contains(document.activeElement)) refocusRef.current = at;
    onDelete(id);
  };

  const onListKey = (e: React.KeyboardEvent<HTMLUListElement>) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
    const rows = picks();
    if (!rows.length) return;
    const at = rows.findIndex((b) => b.parentElement?.contains(document.activeElement));
    let next = 0;
    if (e.key === "End") next = rows.length - 1;
    else if (e.key === "ArrowDown") next = Math.min(rows.length - 1, at + 1);
    else if (e.key === "ArrowUp") next = Math.max(0, at - 1);
    e.preventDefault();
    rows[next].focus();
  };

  const onSheetKey = (e: React.KeyboardEvent<HTMLElement>) => {
    keepTabInside(e.currentTarget, e);
    if (e.key === "Escape" && !e.defaultPrevented && !imeKey(e.nativeEvent)) {
      e.preventDefault();
      onHide();
    }
  };

  const list = (
    <nav
      id={SIDE_ID}
      ref={rootRef}
      className={`ai-side${drawer ? " is-drawer" : ""}`}
      aria-label={t("Conversations")}
      tabIndex={-1}
    >
      {drawer && (
        <div className="ai-side-head">
          <button type="button" className="ai-side-new" onClick={onNew}>
            <PlusIcon />
            {t("New chat")}
          </button>
          <button type="button" className="ai-side-close" aria-label={t("Close")} title={t("Close")} onClick={onHide}>
            ×
          </button>
        </div>
      )}
      {searchable && (
        <div className="ai-side-search">
          <SearchIcon />
          <input
            type="search"
            placeholder={t("Search chat history")}
            aria-label={t("Search chat history")}
            autoComplete="off"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Escape" || !query || imeKey(e.nativeEvent)) return;
              e.preventDefault();
              setQuery("");
            }}
          />
        </div>
      )}
      {shown.length > 0 ? (
        <ul className="ai-side-list" onKeyDown={onListKey}>
          {shown.map((x, i) => {
            const on = x.id === activeId;
            return (
              <li key={x.id} className={`ai-side-row${on ? " on" : ""}`}>
                <button
                  type="button"
                  className="ai-side-pick"
                  aria-current={on ? "true" : undefined}
                  title={x.title}
                  onClick={() => onPick(x.id)}
                >
                  <span className="ai-side-title">{x.title}</span>
                  <Mark thread={x} />
                  <Ago iso={x.updated} />
                </button>
                <button
                  type="button"
                  className="ai-side-del"
                  aria-label={t("Delete {title}", { title: x.title })}
                  title={t("Delete this conversation")}
                  onClick={(e) => remove(x.id, i, e)}
                >
                  <TrashIcon />
                </button>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="ai-side-empty">{threads.length ? t("No matches") : t("No conversations yet")}</p>
      )}
    </nav>
  );

  if (!drawer) return list;
  return (
    <div className="ai-side-layer">
      <div className="ai-side-scrim" aria-hidden="true" onClick={onHide} />
      <div
        className="ai-side-sheet"
        role="dialog"
        aria-modal="true"
        aria-label={t("Conversations")}
        onKeyDown={onSheetKey}
      >
        {list}
      </div>
    </div>
  );
}
