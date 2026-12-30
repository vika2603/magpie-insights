import { useCallback, useSyncExternalStore } from "react";

/** The page's phone layout (phone.css). */
export const PHONE = "(max-width: 720px)";

/** Whether the window fits a media query, as it is now. */
export function useMedia(query: string): boolean {
  const watch = useCallback(
    (fn: () => void) => {
      const media = window.matchMedia(query);
      media.addEventListener("change", fn);
      return () => media.removeEventListener("change", fn);
    },
    [query],
  );
  return useSyncExternalStore(
    watch,
    () => window.matchMedia(query).matches,
    () => false,
  );
}
