// Calls to magpie's window as its page bridge (_magpie/bridge.js) makes them. This document replaced the
// one that loaded the bridge (page/boot.js), but magpie's window answers any message from the page's
// frame, and its own requests carry the reader's sign-in where the frame's do not (navigation mode).
import { t } from "../shared/i18n";

/** URL parameter with the origin of magpie's window, as magpie names it in a page's address in a browser. */
export const PARENT_ORIGIN_PARAM = "_o";

const ANSWER_MS = 10_000;
let next = 0;

/** magpie's window's origin, or "" when this page is not in a frame magpie named its origin for. */
export function magpieOrigin(): string {
  if (window.parent === window) return "";
  const raw = new URLSearchParams(window.location.search).get(PARENT_ORIGIN_PARAM) || "";
  try {
    const u = new URL(raw);
    return /^https?:$/.test(u.protocol) ? u.origin : "";
  } catch {
    return "";
  }
}

/**
 * Asks magpie's window. A message that may carry a secret, such as the admin key in the plugin's options, goes to
 * the origin magpie named only. One that carries none (`secret: false`, a picture) also goes to the window that
 * frames the page where magpie names no origin, as its desktop window does not.
 * Rejects with magpie's error, or when no answer comes.
 */
export function callMagpie<T>(
  method: string,
  params?: Record<string, unknown>,
  { secret = true }: { secret?: boolean } = {},
): Promise<T> {
  const named = magpieOrigin();
  const origin = named || (!secret && window.parent !== window ? "*" : "");
  if (!origin) return Promise.reject(new Error(t("magpie's window is not known to this page")));
  const id = `insights-${Date.now()}-${++next}`;
  return new Promise<T>((resolve, reject) => {
    const finish = (settle: () => void) => {
      clearTimeout(timer);
      window.removeEventListener("message", onMessage);
      settle();
    };
    const onMessage = (e: MessageEvent) => {
      if (e.source !== window.parent || (named && e.origin !== named)) return;
      const m = e.data as { magpie?: number; id?: unknown; result?: unknown; error?: unknown } | null;
      if (m?.magpie !== 1 || m.id !== id) return;
      finish(() => (m.error ? reject(new Error(String(m.error))) : resolve(m.result as T)));
    };
    const timer = setTimeout(() => finish(() => reject(new Error(t("magpie's window did not answer")))), ANSWER_MS);
    window.addEventListener("message", onMessage);
    window.parent.postMessage({ magpie: 1, id, method, ...(params ? { params } : {}) }, origin);
  });
}
