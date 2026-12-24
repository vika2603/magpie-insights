import { t } from "../../shared/i18n";
import type { AiStorageFault } from "../../shared/types";

/** Says over the composer that the chats are not being saved, or that the file they were kept in could not be read. */
export function AiStorageNotice({ fault }: { fault: AiStorageFault | null }) {
  if (!fault) return null;
  return (
    <div className="notice bad ai-storage" role="alert">
      {fault.unsaved && (
        <p>
          {t(
            "Chats can't be saved right now: {error}. They stay here until the service restarts; saving is tried again by itself.",
            { error: fault.unsaved },
          )}
        </p>
      )}
      {fault.setAside && (
        <p>
          {t("The saved chats could not be read, so the list started empty. Their file is kept for 30 days: {path}", {
            path: fault.setAside,
          })}
        </p>
      )}
    </div>
  );
}
