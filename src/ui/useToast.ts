import { useCallback, useRef, useState } from "react";
import type { ToastAction } from "./components/Primitives";

export type ShowToast = (text: string, action?: ToastAction, ms?: number) => void;

/** The page's one toast: a new one replaces the shown one, and each closes after `ms`. */
export function useToast() {
  const [toast, setToast] = useState<{ text: string; action?: ToastAction }>({ text: "" });
  const toastTimerRef = useRef<number | null>(null);

  const showToast = useCallback((text: string, action?: ToastAction, ms = 2200) => {
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    // The toast's button closes it before it acts.
    const closing = action && {
      ...action,
      run: () => {
        setToast({ text: "" });
        action.run();
      },
    };
    setToast({ text, action: closing });
    toastTimerRef.current = window.setTimeout(() => setToast({ text: "" }), ms);
  }, []);

  return { toast, showToast };
}
