import { useCallback, useState } from "react";
import type { SettingsSaveResponse } from "../shared/types";
import type { usePageNav } from "./usePageNav";

type Nav = ReturnType<typeof usePageNav>;

/**
 * The Settings dialog: whether it shows, and the page's state after a save, which reads magpie again. `onNewAddress`
 * runs when the save changed magpie's address, whose chats and records are its own.
 */
export function useSettingsModal({
  stateRef,
  setState,
  go,
  onNewAddress,
}: Pick<Nav, "stateRef" | "setState" | "go"> & { onNewAddress: () => void }) {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const onOpenSettings = useCallback(() => setSettingsOpen(true), []);

  const handleSettingsSaved = useCallback(
    (resp: SettingsSaveResponse) => {
      if (resp.config && resp.config.url !== stateRef.current.settings?.url) onNewAddress();
      setState((prev) => ({
        ...prev,
        ...(resp.hasAdmin !== undefined ? { hasAdmin: resp.hasAdmin } : {}),
        ...(resp.source ? { source: resp.source } : {}),
        ...(resp.config ? { settings: resp.config } : {}),
      }));
      void go({ sync: 1 });
    },
    [go, onNewAddress],
  );

  return { settingsOpen, setSettingsOpen, onOpenSettings, handleSettingsSaved };
}
