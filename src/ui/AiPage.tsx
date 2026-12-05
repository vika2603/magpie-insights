import { memo } from "react";
import { t } from "../shared/i18n";
import { AiSidebar, SIDE_ID } from "./components/AiSidebar";
import { PlusIcon, SidebarIcon } from "./components/Icons";
import type { AiBridgeActions, AiBridgeSnapshot, AiThread } from "./types";
import type { useAiSide } from "./useAiSide";
import { AiChatView } from "./views/AiChatView";

const AiChatPane = memo(AiChatView);
const AiSidePane = memo(AiSidebar);

interface AiPageProps {
  side: ReturnType<typeof useAiSide>;
  thread: AiThread | null;
  aiSnapshot: AiBridgeSnapshot;
  actions: AiBridgeActions;
  onPageDraft(held: boolean): void;
  copyChat(btn: HTMLElement | null): void;
  copyAiPacket(btn: HTMLElement | null): Promise<void>;
}

/** The AI page under the header: its sub-bar, the conversation list and the chat. */
export function AiPage({ side, thread, aiSnapshot, actions, onPageDraft, copyChat, copyAiPacket }: AiPageProps) {
  const {
    sideShown,
    sideDrawer,
    sideToggleRef,
    onSideToggle,
    onSideNew,
    sideThreads,
    onSidePick,
    onSideDelete,
    closeDrawer,
  } = side;
  const hasActiveThreadItems = Boolean(thread?.items?.length);
  return (
    <>
      <div className={`ai-subbar${sideShown && !sideDrawer ? " has-side" : ""}`}>
        <div className="ai-subbar-inner">
          {/* The column's head: as wide as the column while it shows, else the toggle and an icon New chat */}
          <div className="ai-subbar-side">
            <button
              type="button"
              ref={sideToggleRef}
              className="ai-side-toggle"
              aria-label={sideShown ? t("Hide the conversation list") : t("Show the conversation list")}
              title={sideShown ? t("Hide the conversation list") : t("Show the conversation list")}
              aria-expanded={sideShown}
              aria-controls={sideShown ? SIDE_ID : undefined}
              onClick={onSideToggle}
            >
              <SidebarIcon />
            </button>
            {!sideDrawer &&
              (sideShown ? (
                <button type="button" className="ai-side-new" onClick={onSideNew}>
                  <PlusIcon />
                  {t("New chat")}
                </button>
              ) : (
                <button
                  type="button"
                  className="ai-side-new is-icon"
                  aria-label={t("New chat")}
                  title={t("New chat")}
                  onClick={onSideNew}
                >
                  <PlusIcon />
                </button>
              ))}
          </div>
          <span className="ai-subbar-title">{thread?.title || t("New chat")}</span>
          <div className="ai-subbar-actions">
            {hasActiveThreadItems && (
              <>
                {sideDrawer && (
                  <button type="button" className="text action" onClick={onSideNew}>
                    <PlusIcon />
                    {t("New chat")}
                  </button>
                )}
                <button type="button" className="text" onClick={(e) => copyChat(e.currentTarget)}>
                  {t("Copy chat")}
                </button>
              </>
            )}
            <button
              type="button"
              className="text"
              title={t("Copy compact, redacted stats packet")}
              onClick={(e) => void copyAiPacket(e.currentTarget)}
            >
              {t("Data packet")}
            </button>
          </div>
        </div>
      </div>
      <div className="ai-body">
        {sideShown && (
          <AiSidePane
            threads={sideThreads}
            activeId={thread?.id || ""}
            drawer={sideDrawer}
            onPick={onSidePick}
            onNew={onSideNew}
            onDelete={onSideDelete}
            onHide={closeDrawer}
          />
        )}
        <div className="ai-chat">
          <AiChatPane snapshot={aiSnapshot} actions={actions} onDraft={onPageDraft} />
        </div>
      </div>
    </>
  );
}
