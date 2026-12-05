import { useCallback, useState } from "react";
import type { SettingsSaveResponse } from "../shared/types";
import type { usePageNav } from "./usePageNav";

type Nav = ReturnType<typeof usePageNav>;

/** The Settings dialog: whether it shows, and the page's state after a save, which reads magpie again. */
export function useSettingsModal({ setState, go }: Pick<Nav, "setState" | "go">) {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const onOpenSettings = useCallback(() => setSettingsOpen(true), []);

  const handleSettingsSaved = useCallback(
    (resp: SettingsSaveResponse) => {
      setState((prev) => ({
        ...prev,
        ...(resp.hasAdmin !== undefined ? { hasAdmin: resp.hasAdmin } : {}),
        ...(resp.source ? { source: resp.source } : {}),
        ...(resp.config ? { settings: resp.config } : {}),
      }));
      void go({ sync: 1 });
    },
    [go],
  );

  return { settingsOpen, setSettingsOpen, onOpenSettings, handleSettingsSaved };
}
