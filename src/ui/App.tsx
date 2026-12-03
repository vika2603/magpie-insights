import type React from "react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { currentLang, localeTag, resolveLang, t } from "../shared/i18n";
import { FloatingAiDock } from "./components/FloatingAiDock";
import { CalendarPop, CopyFallbackPop, PickerPop, type PopAnchor, ViewBar } from "./components/Popovers";
import {
  Card,
  ChevronIcon,
  NavTabs,
  RefreshIcon,
  SegGroup,
  SettingsIcon,
  ToastLayer,
  TooltipLayer,
  type TooltipState,
} from "./components/Primitives";
import { SettingsModal } from "./components/SettingsModal";
import { ACCT_STATES, DIM_NAMES, FILTERS, PAGE_PARAMS, RANGE_PARAMS, TOKENS, VIEWS } from "./constants";
import { buildExportString, fmtCount, fmtRangeName } from "./format";
import type { AiBridgeActions, AiBridgeSnapshot, AiThread, SettingsSaveResponse } from "./types";
import { buildViewportContext } from "./viewportContext";
import { AccountsView } from "./views/AccountsView";
import { AiChatView } from "./views/AiChatView";
import { AnalysisView } from "./views/AnalysisView";
import { AnomaliesView } from "./views/AnomaliesView";
import { OverviewView } from "./views/OverviewView";
import { RequestsView } from "./views/RequestsView";

declare global {
  interface Window {
    __aiEv?: (evName: string, payload: any) => void;
  }
}

function readInitialState(): any {
  try {
    const el = document.getElementById("state");
    if (el?.textContent) return JSON.parse(el.textContent);
  } catch {
    /* ignore */
  }
  return { view: "overview", source: t("本机 magpie"), hasAdmin: false, error: t("页面数据解析失败") };
}

function applyTheme(dark: boolean | null, tokens?: Record<string, string> | null) {
  const root = document.documentElement;
  if (dark === true || dark === false) {
    root.dataset.theme = dark ? "dark" : "light";
    root.style.colorScheme = dark ? "dark" : "light only";
  }
  if (tokens) {
    for (const k of TOKENS) {
      const v = String(tokens[k] ?? "").trim();
      if (v) root.style.setProperty(`--magpie-${k}`, v);
    }
  }
}

export function applyThemeFromQuery(q: URLSearchParams) {
  const theme = q.get("theme");
  let tokens: Record<string, string> | null = null;
  try {
    const raw = q.get("tk") || "";
    if (raw) tokens = JSON.parse(decodeURIComponent(escape(atob(raw))));
  } catch {
    /* ignore */
  }
  let dark: boolean | null = null;
  if (theme === "dark") dark = true;
  else if (theme === "light") dark = false;
  applyTheme(dark, tokens);
}

function readLocalUi(q: URLSearchParams) {
  const tm = q.get("tm") || "";
  const td = q.get("td") || "";
  const cm = q.get("cm") || "";
  const ks = q.get("ks") || "";
  const [by, dir] = ks.split(":");
  const as = q.get("as") || "";
  return {
    trendMetric: ["cost", "calls", "tokens"].includes(tm) ? tm : "cost",
    trendDim: ["callerKey", "model", "provider", "account", "agent"].includes(td) ? td : "",
    cellMetric: ["cost", "calls", "tokens"].includes(cm) ? cm : "cost",
    keySort: by ? { by, desc: dir !== "a" } : { by: "cost", desc: true },
    problemSort: q.get("ps") === "last" ? "last" : "count",
    showUnlimited: q.get("ul") === "1",
    showAllProblems: q.get("pa") === "1",
    acctState: ["all", "alert", "cooldown", "inactive"].includes(as) ? as : "all",
  };
}

// 在模块加载期即缓冲早期流式 HTML 推送的事件，避免 React 挂载前丢失事件
const pendingAiEvents: [string, any][] = [];
let activeAiEvHandler: ((evName: string, payload: any) => void) | null = null;
window.__aiEv = (evName: string, payload: any) => {
  if (activeAiEvHandler) activeAiEvHandler(evName, payload);
  else pendingAiEvents.push([evName, payload]);
};

export function App() {
  const [state, setState] = useState<any>(() => readInitialState());
  const stateRef = useRef<any>(state);
  stateRef.current = state;

  const queryRef = useRef<URLSearchParams>(new URLSearchParams(window.location.search));
  const apiTokenRef = useRef<string>(state.token || "");
  const listsRef = useRef<any>(state.lists || null);
  const loadedAtRef = useRef<number>(Date.now());
  const inflightRef = useRef<AbortController | null>(null);
  const fetchFailedRef = useRef<boolean>(queryRef.current.get("nf") === "1");
  const viewCacheRef = useRef<Map<string, { at: number; state: any }>>(new Map());
  const prefetchInflightRef = useRef<Map<string, Promise<any>>>(new Map());
  const prefetchTimerRef = useRef<number | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const [prevRange, setPrevRange] = useState<Record<string, any> | null>(null);
  const [pendingView, setPendingView] = useState<string | null>(null);
  const [localUi, setLocalUi] = useState(() => readLocalUi(queryRef.current));
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [popAnchor, setPopAnchor] = useState<PopAnchor | null>(null);
  const [copyFallback, setCopyFallback] = useState<{ text: string; rect: DOMRect } | null>(null);
  const [tip, setTip] = useState<TooltipState | null>(null);
  const [toastText, setToastText] = useState("");

  // AI 助手 & 共视悬浮窗状态
  const [coAiOpen, setCoAiOpen] = useState(() => state.view !== "ai" && queryRef.current.get("coai") === "1");
  const coAiOpenRef = useRef(coAiOpen);
  coAiOpenRef.current = coAiOpen;
  const [aiUnreadDone, setAiUnreadDone] = useState(false);
  const [shareVision, setShareVision] = useState(true);
  const shareVisionRef = useRef(shareVision);
  shareVisionRef.current = shareVision;

  const viewportCtx = useMemo(() => buildViewportContext(state), [state]);
  const viewportCtxRef = useRef(viewportCtx);
  viewportCtxRef.current = viewportCtx;

  const [aiModel, setAiModel] = useState<string>(() => {
    const qm = queryRef.current.get("am");
    return qm || state.data?.model || state.aiMeta?.model || "";
  });
  const aiModelRef = useRef(aiModel);
  aiModelRef.current = aiModel;

  const [aiModels, setAiModels] = useState<string[]>(() => {
    if (Array.isArray(state.data?.models) && state.data.models.length) {
      return state.data.models;
    }
    if (Array.isArray(state.aiMeta?.models)) {
      return state.aiMeta.models;
    }
    return [];
  });
  const aiModelsRef = useRef<string[]>(aiModels);
  aiModelsRef.current = aiModels;

  const initialThread: AiThread | null =
    state.view === "ai" ? state.data?.activeThread || null : state.coAiThread || null;
  const [aiThread, setAiThread] = useState<AiThread | null>(() => initialThread);
  const aiThreadRef = useRef<AiThread | null>(aiThread);
  aiThreadRef.current = aiThread;

  const [aiThreads, setAiThreads] = useState<any[]>(() =>
    state.view === "ai" ? state.data?.threads || state.aiMeta?.threads || [] : state.aiMeta?.threads || [],
  );
  const [aiStreamText, setAiStreamText] = useState<string>(() => initialThread?.streamingText || "");
  const [aiStatusText, setAiStatusText] = useState<string>(() => initialThread?.statusText || "");
  const [aiBusyActionId, setAiBusyActionId] = useState("");
  const [aiRunningLocal, setAiRunningLocal] = useState(false);
  const [scrollForceSeq, setScrollForceSeq] = useState(0);
  const aiAbortRef = useRef<AbortController | null>(null);
  const busyTimerRef = useRef<number | null>(null);

  const scheduleBusy = useCallback((ms = 750) => {
    if (busyTimerRef.current) window.clearTimeout(busyTimerRef.current);
    busyTimerRef.current = window.setTimeout(() => {
      busyTimerRef.current = null;
      document.body.classList.add("busy");
    }, ms);
  }, []);

  const clearBusy = useCallback(() => {
    if (busyTimerRef.current) {
      window.clearTimeout(busyTimerRef.current);
      busyTimerRef.current = null;
    }
    document.body.classList.remove("busy");
  }, []);

  useEffect(() => () => clearBusy(), [clearBusy]);

  const canDirectFetch = useCallback(() => {
    if (!apiTokenRef.current || fetchFailedRef.current) return false;
    return /^https?:$/.test(window.location.protocol);
  }, []);

  const showToast = useCallback((text: string) => {
    setToastText(text);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToastText(""), 2200);
  }, []);

  const setUiParam = useCallback((k: string, v: string, def = "") => {
    const q = queryRef.current;
    if (!v || v === def) q.delete(k);
    else q.set(k, v);
    try {
      window.history.replaceState(null, "", `?${q.toString()}`);
    } catch {
      /* 沙箱 iframe */
    }
  }, []);

  const hrefFor = useCallback((changes: Record<string, any>) => {
    const S = stateRef.current;
    const Q = queryRef.current;
    if (changes.view && changes.view !== S.view) {
      const { tab, ...rest } = changes;
      let m: Record<string, string> = {};
      try {
        m = JSON.parse(Q.get("m") || "{}");
      } catch {
        /* ignore */
      }
      const own = new URLSearchParams();
      for (const [k, v] of Q) if (!PAGE_PARAMS.includes(k)) own.set(k, v);
      if (window.scrollY) own.set("y", String(Math.round(window.scrollY)));
      else own.delete("y");
      m[S.view] = own.toString();

      const target = String(changes.view);
      const q = new URLSearchParams(tab ? m[target] || "" : "");
      if (!tab) {
        for (const k of [...RANGE_PARAMS, ...FILTERS]) if (Q.has(k)) q.set(k, Q.get(k)!);
      } else if (!m[target] && target !== "ai") {
        for (const k of RANGE_PARAMS) if (Q.has(k)) q.set(k, Q.get(k)!);
      }
      for (const [k, v] of Object.entries(rest)) {
        if (v === null || v === undefined || v === "") q.delete(k);
        else q.set(k, String(v));
      }
      if (target !== "ai" && !("coai" in rest) && coAiOpenRef.current) {
        q.set("coai", "1");
        if (aiThreadRef.current?.id && !q.has("thread")) q.set("thread", aiThreadRef.current.id);
      }
      if (aiModelRef.current && !("am" in rest)) q.set("am", aiModelRef.current);
      for (const k of ["theme", "tk", "bc", "nf", "lang"]) if (Q.has(k)) q.set(k, Q.get(k)!);
      if (fetchFailedRef.current) q.set("nf", "1");
      q.set("view", target);
      delete m[target];
      if (Object.keys(m).length) q.set("m", JSON.stringify(m));
      return `?${q.toString()}`;
    }

    const q = new URLSearchParams(Q);
    for (const [k, v] of Object.entries(changes)) {
      if (v === null || v === undefined || v === "") q.delete(k);
      else q.set(k, String(v));
    }
    if (S.view !== "ai" && !("coai" in changes) && coAiOpenRef.current) {
      q.set("coai", "1");
      if (aiThreadRef.current?.id && !q.has("thread")) q.set("thread", aiThreadRef.current.id);
    }
    if (fetchFailedRef.current) q.set("nf", "1");
    if (!("page" in changes)) q.delete("page");
    return `?${q.toString()}`;
  }, []);

  const focusActive = useCallback((changes: Record<string, any> = {}) => {
    if (!changes.cell && !changes.group && !changes.page) return;
    requestAnimationFrame(() => {
      const focus = document.querySelector(".is-focus");
      if (!focus) return;
      const r = focus.getBoundingClientRect();
      const top = document.querySelector<HTMLElement>("header.bar")?.offsetHeight || 0;
      if (r.top < top || r.top > window.innerHeight - 80) {
        focus.scrollIntoView({ block: "start", behavior: "smooth" });
      }
    });
  }, []);

  const syncAiFromState = useCallback((next: any, nextQ: URLSearchParams) => {
    const meta = next?.aiMeta;
    let models: string[] = [];
    if (next?.view === "ai" && Array.isArray(next.data?.models) && next.data.models.length) {
      models = next.data.models;
    } else if (Array.isArray(meta?.models)) {
      models = meta.models;
    }
    if (models.length) {
      setAiModels(models);
      aiModelsRef.current = models;
    }
    const desired = nextQ.get("am") || (next?.view === "ai" ? next.data?.model : "") || meta?.model || "";
    if (desired && (!aiModelRef.current || (models.length && !models.includes(aiModelRef.current)))) {
      setAiModel(desired);
      aiModelRef.current = desired;
    }
    if (next?.view !== "ai" || !next.data) {
      if (!aiAbortRef.current && Array.isArray(meta?.threads)) {
        setAiThreads(meta.threads);
      }
      return;
    }
    const st = next.data.activeThread || null;
    const switchingThread = Boolean(st?.id && aiThreadRef.current?.id && st.id !== aiThreadRef.current.id);
    if (switchingThread && aiAbortRef.current) {
      // 切换到其他历史对话时断开旧对话的本地流（旧对话继续在服务端后台跑）
      aiAbortRef.current.abort();
      aiAbortRef.current = null;
      setAiRunningLocal(false);
    }
    if (!aiAbortRef.current || switchingThread) {
      setAiThread(st);
      setAiThreads(next.data.threads || meta?.threads || []);
      setAiStreamText(st?.streamingText || "");
      setAiStatusText(st?.statusText || "");
    }
  }, []);

  const cacheKeyOf = useCallback((search: string): string => {
    const q = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
    for (const k of ["bc", "tk", "theme", "m", "y", "tab", "nf", "format", "token", "lv", "sync"]) {
      q.delete(k);
    }
    if (!q.get("view")) q.set("view", "overview");
    const pairs = [...q.entries()].sort((a, b) => {
      if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
      if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
      return 0;
    });
    return pairs.map(([k, v]) => `${k}=${v}`).join("&");
  }, []);

  const putViewCache = useCallback((key: string, nextState: any) => {
    if (!key || !nextState || nextState.error || nextState.syncing) return;
    if (nextState.view === "ai") return;
    if (nextState.view === "requests" && nextState.data?.mode === "live") return;
    const cache = viewCacheRef.current;
    cache.delete(key);
    cache.set(key, { at: Date.now(), state: nextState });
    if (cache.size > 16) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
  }, []);

  useEffect(() => {
    putViewCache(cacheKeyOf(window.location.search), stateRef.current);
  }, [cacheKeyOf, putViewCache]);

  const applyNavState = useCallback(
    (next: any, nextSearch: string, changes: Record<string, any>, same: boolean, preserveScroll = false) => {
      clearBusy();
      setPendingView(null);
      if (next.lists) listsRef.current = next.lists;
      else if (listsRef.current) next.lists = listsRef.current;
      if (!next.token && apiTokenRef.current) next.token = apiTokenRef.current;

      const nextQ = new URLSearchParams(nextSearch.slice(1));
      const savedY = Number(nextQ.get("y")) || 0;
      nextQ.delete("sync");
      nextQ.delete("y");
      const prevScroll = window.scrollY;

      queryRef.current = nextQ;
      loadedAtRef.current = Date.now();
      setLocalUi(readLocalUi(nextQ));
      setPopAnchor(null);
      setCopyFallback(null);
      setTip(null);
      setState(next);
      syncAiFromState(next, nextQ);
      try {
        window.history.replaceState(null, "", `?${nextQ.toString()}`);
      } catch {
        /* 沙箱 iframe */
      }

      if (!preserveScroll) {
        requestAnimationFrame(() => {
          window.scrollTo(0, same ? prevScroll : savedY);
          focusActive(changes);
        });
      }
    },
    [clearBusy, focusActive, syncAiFromState],
  );

  const buildJsonQuery = useCallback((search: string, sync = false) => {
    const fq = new URLSearchParams(search.slice(1));
    for (const k of ["bc", "tk", "theme", "m", "y", "tab", "nf"]) fq.delete(k);
    fq.set("format", "json");
    fq.set("token", apiTokenRef.current);
    const lv = stateRef.current?.ledgerVersion;
    if (listsRef.current && lv != null && !sync) {
      fq.set("lv", String(lv));
    }
    return fq;
  }, []);

  const prefetchView = useCallback(
    (viewId: string) => {
      if (!canDirectFetch() || !viewId || viewId === stateRef.current?.view || viewId === "ai") return;
      if (prefetchTimerRef.current) window.clearTimeout(prefetchTimerRef.current);
      prefetchTimerRef.current = window.setTimeout(() => {
        prefetchTimerRef.current = null;
        if (!canDirectFetch() || viewId === stateRef.current?.view) return;
        const nextSearch = hrefFor({ view: viewId, tab: 1 });
        const key = cacheKeyOf(nextSearch);
        const hit = viewCacheRef.current.get(key);
        if (hit && Date.now() - hit.at < 15000) return;
        if (prefetchInflightRef.current.has(key)) return;
        const fq = buildJsonQuery(nextSearch, false);
        const req = fetch(`${window.location.pathname}?${fq.toString()}`, {
          credentials: "include",
          cache: "no-store",
        })
          .then((res) => (res.ok ? res.json() : null))
          .then((next) => {
            if (next && !next.error) {
              if (next.lists) listsRef.current = next.lists;
              putViewCache(key, next);
            }
            return next;
          })
          .catch(() => null)
          .finally(() => {
            if (prefetchInflightRef.current.get(key) === req) prefetchInflightRef.current.delete(key);
          });
        prefetchInflightRef.current.set(key, req);
      }, 60);
    },
    [buildJsonQuery, cacheKeyOf, canDirectFetch, hrefFor, putViewCache],
  );

  const go = useCallback(
    async (changes: Record<string, any>, opts: { keepRangeBack?: boolean } = {}) => {
      if (pollTimerRef.current) window.clearTimeout(pollTimerRef.current);
      if (prefetchTimerRef.current) {
        window.clearTimeout(prefetchTimerRef.current);
        prefetchTimerRef.current = null;
      }
      const S = stateRef.current;
      const same = !changes.view || changes.view === S.view;
      if (!opts.keepRangeBack && RANGE_PARAMS.some((k) => k in changes)) {
        setPrevRange(null);
      }
      if (changes.sync) {
        viewCacheRef.current.clear();
      }
      const nextSearch = hrefFor(same ? { ...changes, y: Math.round(window.scrollY) || null } : changes);
      const fallbackHref =
        changes.sync && apiTokenRef.current
          ? hrefFor({
              ...(same ? { ...changes, y: Math.round(window.scrollY) || null } : changes),
              token: apiTokenRef.current,
            })
          : nextSearch;

      if (!canDirectFetch()) {
        scheduleBusy(750);
        window.location.href = fallbackHref;
        return;
      }

      const key = cacheKeyOf(nextSearch);
      const cached = !changes.sync ? viewCacheRef.current.get(key) : undefined;
      if (cached) {
        if (inflightRef.current) inflightRef.current.abort();
        applyNavState(cached.state, nextSearch, changes, same);
        // Fresh cache hit (< 15s) renders instantly with zero network round-trip.
        if (Date.now() - cached.at < 15000) return;
        // Stale cache hit: silently refresh in background without flicker or reload fallback.
        const fq = buildJsonQuery(nextSearch, false);
        const ac = new AbortController();
        inflightRef.current = ac;
        try {
          const res = await fetch(`${window.location.pathname}?${fq.toString()}`, {
            signal: ac.signal,
            credentials: "include",
            cache: "no-store",
          });
          if (!res.ok) return;
          const next = await res.json();
          if (ac.signal.aborted) return;
          putViewCache(key, next);
          if (cacheKeyOf(`?${queryRef.current.toString()}`) === key) {
            applyNavState(next, nextSearch, changes, true, true);
          }
        } catch {
          /* keep rendered cached view on silent background refresh error */
        } finally {
          if (inflightRef.current === ac) inflightRef.current = null;
        }
        return;
      }

      if (inflightRef.current) inflightRef.current.abort();
      const ac = new AbortController();
      inflightRef.current = ac;
      if (!same && changes.view) setPendingView(String(changes.view));
      scheduleBusy(750);
      try {
        const pendingPrefetch = !changes.sync ? prefetchInflightRef.current.get(key) : undefined;
        let next: any = null;
        if (pendingPrefetch) {
          next = await pendingPrefetch;
          if (ac.signal.aborted) return;
        }
        if (!next) {
          const fq = buildJsonQuery(nextSearch, Boolean(changes.sync));
          const res = await fetch(`${window.location.pathname}?${fq.toString()}`, {
            signal: ac.signal,
            credentials: "include",
            cache: "no-store",
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          next = await res.json();
          if (ac.signal.aborted) return;
        }
        putViewCache(key, next);
        applyNavState(next, nextSearch, changes, same);
      } catch (e: any) {
        clearBusy();
        if (e?.name === "AbortError") return;
        fetchFailedRef.current = true;
        scheduleBusy(750);
        window.location.href = hrefFor(changes);
      } finally {
        if (inflightRef.current === ac) inflightRef.current = null;
      }
    },
    [applyNavState, buildJsonQuery, cacheKeyOf, canDirectFetch, clearBusy, hrefFor, putViewCache, scheduleBusy],
  );

  /* ------------------------------ AI 事件与通信 ------------------------------ */

  const aiQueryParams = useCallback((extra: Record<string, any> = {}) => {
    const Q = queryRef.current;
    const fq = new URLSearchParams();
    if (Q.has("scoped") || FILTERS.some((k) => Q.has(k))) {
      for (const k of [...RANGE_PARAMS, ...FILTERS]) if (Q.has(k)) fq.set(k, Q.get(k)!);
      fq.set("scoped", "1");
    }
    fq.set("token", apiTokenRef.current);
    for (const [k, v] of Object.entries(extra)) {
      if (v !== null && v !== undefined && v !== "") fq.set(k, String(v));
    }
    return fq;
  }, []);

  const applyAiEvent = useCallback(
    (evName: string, payload: any) => {
      const model = aiModelRef.current || stateRef.current?.data?.model || "";
      if (evName === "thread" && payload?.thread) {
        setAiThread(payload.thread);
        if (stateRef.current?.data) stateRef.current.data.activeThread = payload.thread;
        setUiParam("thread", payload.thread.id);
      } else if (evName === "status" && payload) {
        setAiStatusText(payload.text || "");
      } else if (evName === "delta" && payload?.text) {
        setAiStreamText((prev) => prev + payload.text);
        setAiStatusText("");
      } else if ((evName === "tool" || evName === "visual" || evName === "action") && payload) {
        setAiThread((prev) => ({
          id: prev?.id || "",
          ...(prev || {}),
          items: [...(prev?.items || []), payload],
        }));
      } else if (evName === "assistant_done" && payload) {
        setAiStreamText("");
        setAiThread((prev) => ({
          id: prev?.id || "",
          ...(prev || {}),
          items: [...(prev?.items || []), { role: "assistant", text: payload.text, model, at: "" }],
        }));
      } else if (evName === "error" && payload?.message) {
        setAiThread((prev) => ({
          id: prev?.id || "",
          items: prev?.items || [],
          ...(prev || {}),
          error: payload.message,
        }));
      } else if (evName === "done" && payload) {
        if (payload.thread) {
          setAiThread(payload.thread);
          if (stateRef.current?.data) stateRef.current.data.activeThread = payload.thread;
          setUiParam("thread", payload.thread.id);
        }
        if (payload.threads) {
          setAiThreads(payload.threads);
          if (stateRef.current?.data) stateRef.current.data.threads = payload.threads;
        }
        if (stateRef.current?.aiStreaming) {
          setState((prev: any) => ({ ...prev, aiStreaming: false }));
        }
        setAiStreamText("");
        setAiStatusText("");
        if (stateRef.current.view !== "ai" && !coAiOpenRef.current) {
          setAiUnreadDone(true);
        }
      }
    },
    [setUiParam],
  );

  useLayoutEffect(() => {
    activeAiEvHandler = applyAiEvent;
    while (pendingAiEvents.length > 0) {
      const [ev, pl] = pendingAiEvents.shift()!;
      applyAiEvent(ev, pl);
    }
    return () => {
      if (activeAiEvHandler === applyAiEvent) activeAiEvHandler = null;
    };
  }, [applyAiEvent]);

  // 在任意数据页打开共视浮窗时静默拉取可用模型与历史对话（不跳离当前页面）
  const ensureAiReady = useCallback(
    async (loadThreadId?: string): Promise<string> => {
      if (!canDirectFetch()) return aiModelRef.current || stateRef.current?.data?.model || "";
      if (!loadThreadId && aiModelRef.current && aiModelsRef.current.length > 0) {
        return aiModelRef.current;
      }
      try {
        const fq = aiQueryParams({
          format: "json",
          view: "ai",
          ...(loadThreadId ? { thread: loadThreadId } : {}),
          lv: stateRef.current.ledgerVersion != null ? String(stateRef.current.ledgerVersion) : "",
        });
        const res = await fetch(`${window.location.pathname}?${fq.toString()}`, {
          credentials: "include",
          cache: "no-store",
        });
        if (!res.ok) return aiModelRef.current || "";
        const next = await res.json();
        const d = next?.data;
        if (d) {
          const models: string[] = Array.isArray(d.models) ? d.models : [];
          if (models.length) {
            setAiModels(models);
            aiModelsRef.current = models;
          }
          if (Array.isArray(d.threads)) setAiThreads(d.threads);
          if (loadThreadId && d.activeThread) {
            setAiThread(d.activeThread);
            aiThreadRef.current = d.activeThread;
            setAiStreamText(d.activeThread.streamingText || "");
            setAiStatusText(d.activeThread.statusText || "");
          }
          const picked =
            aiModelRef.current && (!models.length || models.includes(aiModelRef.current))
              ? aiModelRef.current
              : d.model || models[0] || "";
          if (picked && picked !== aiModelRef.current) {
            setAiModel(picked);
            aiModelRef.current = picked;
          }
          return picked;
        }
      } catch {
        /* ignore */
      }
      return aiModelRef.current || "";
    },
    [aiQueryParams, canDirectFetch],
  );

  // 生成 AI 操作的导航兜底参数：在数据视图原地保留当前页面 + coai=1，绝不跳去 AI 助手页
  const aiNavTarget = useCallback((extra: Record<string, any>) => {
    const curView = stateRef.current.view;
    if (curView && curView !== "ai") {
      return { coai: 1, ...extra };
    }
    return { view: "ai", ...extra };
  }, []);

  const sendAiPrompt = useCallback(
    async (rawText: string) => {
      const text = String(rawText || "").trim();
      if (!text) return;
      let model = aiModelRef.current || stateRef.current?.data?.model || stateRef.current?.aiMeta?.model || "";
      if (!model && canDirectFetch()) {
        model = await ensureAiReady();
      }
      if (!model) {
        showToast(t("请先选择模型"));
        return;
      }

      const curView = stateRef.current.view || "overview";
      const useVision = curView !== "ai" && shareVisionRef.current;

      if (!canDirectFetch()) {
        if (text.length > 1500) showToast(t("远程模式单次提问最多 1500 字，已自动截断"));
        scheduleBusy(750);
        window.location.href = hrefFor(
          aiNavTarget({
            run: 1,
            token: apiTokenRef.current,
            ask: text.slice(0, 1500),
            am: model,
            thread: aiThreadRef.current?.id || null,
            shareVision: curView !== "ai" && !shareVisionRef.current ? "0" : null,
            showPacket: null,
          }),
        );
        return;
      }

      if (aiAbortRef.current) aiAbortRef.current.abort();
      const ac = new AbortController();
      aiAbortRef.current = ac;
      setAiRunningLocal(true);
      setAiStreamText("");
      setAiStatusText(t("正在连接 {model}…", { model }));
      setScrollForceSeq((n) => n + 1);

      const curThread = aiThreadRef.current;
      const nextThread: AiThread = curThread
        ? {
            ...curThread,
            running: true,
            error: "",
            items: [...(curThread.items || []), { role: "user", text, at: "" }],
          }
        : {
            id: "",
            title: text.slice(0, 24),
            model,
            running: true,
            items: [{ role: "user", text, at: "" }],
            error: "",
          };
      setAiThread(nextThread);

      const attachViewport = useVision ? viewportCtxRef.current.summary : "";

      let gotResponse = false;
      try {
        const fq = aiQueryParams({ format: "ai-chat" });
        const res = await fetch(`${window.location.pathname}?${fq.toString()}`, {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "text/plain;charset=UTF-8" },
          body: JSON.stringify({
            thread: nextThread.id || "",
            am: model,
            ask: text,
            coView: curView,
            shareVision: useVision,
            ...(attachViewport ? { viewport: attachViewport } : {}),
          }),
          signal: ac.signal,
          cache: "no-store",
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        gotResponse = true;
        const reader = res.body!.getReader();
        const dec = new TextDecoder();
        let buf = "";
        let evName = "message";
        const processLine = (rawLine: string) => {
          const line = rawLine.replace(/\r$/, "");
          if (!line || line.startsWith(":")) {
            if (!line) evName = "message";
            return;
          }
          if (line.startsWith("event:")) {
            evName = line.slice(6).trim();
            return;
          }
          if (!line.startsWith("data:")) return;
          let payload: any = null;
          try {
            payload = JSON.parse(line.slice(5).trim());
          } catch {
            return;
          }
          applyAiEvent(evName, payload);
        };
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let idx: number;
          while ((idx = buf.indexOf("\n")) >= 0) {
            processLine(buf.slice(0, idx));
            buf = buf.slice(idx + 1);
          }
        }
        buf += dec.decode();
        if (buf.trim()) processLine(buf);
      } catch (e: any) {
        if (e?.name !== "AbortError") {
          if (gotResponse) {
            // 请求已送达后端，流中途断开时不整页重载重复提问，交给后台 JSON 轮询接续
            showToast(t("连接中断，正在继续同步回复…"));
          } else {
            fetchFailedRef.current = true;
            scheduleBusy(750);
            window.location.href = hrefFor(
              aiNavTarget({
                run: 1,
                token: apiTokenRef.current,
                ask: text.slice(0, 1500),
                am: model,
                thread: aiThreadRef.current?.id || null,
                shareVision: curView !== "ai" && !shareVisionRef.current ? "0" : null,
              }),
            );
            return;
          }
        }
      } finally {
        if (aiAbortRef.current === ac) {
          aiAbortRef.current = null;
          setAiRunningLocal(false);
          if (!gotResponse) {
            setAiThread((prev) => (prev ? { ...prev, running: false } : prev));
          }
        }
      }
    },
    [aiNavTarget, aiQueryParams, applyAiEvent, canDirectFetch, ensureAiReady, hrefFor, scheduleBusy, showToast],
  );

  const askAiAbout = useCallback(
    async (prompt: string) => {
      const text = String(prompt || "").trim();
      if (!text) return;
      if (!canDirectFetch()) {
        scheduleBusy(750);
        window.location.href = hrefFor(
          aiNavTarget({
            run: 1,
            token: apiTokenRef.current,
            ask: text.slice(0, 1500),
            am: aiModelRef.current || stateRef.current?.aiMeta?.model || null,
            thread: null,
            showPacket: null,
          }),
        );
        return;
      }
      aiAbortRef.current?.abort();
      aiAbortRef.current = null;
      setAiRunningLocal(false);
      setAiThread(null);
      aiThreadRef.current = null;
      setAiStreamText("");
      setAiStatusText("");
      // 在数据视图中直接原地呼出共视悬浮窗，绝不跳离正在观看的数据画面
      if (stateRef.current.view !== "ai") {
        setCoAiOpen(true);
        setShareVision(true);
        shareVisionRef.current = true;
        await ensureAiReady();
        void sendAiPrompt(text);
        return;
      }
      await go({ view: "ai", thread: null, showPacket: null });
      void sendAiPrompt(text);
    },
    [aiNavTarget, canDirectFetch, ensureAiReady, go, hrefFor, scheduleBusy, sendAiPrompt],
  );

  const stopAi = useCallback(() => {
    const tid = aiThreadRef.current?.id || "";
    if (!canDirectFetch()) {
      window.location.href = hrefFor(
        aiNavTarget({
          stop: 1,
          token: apiTokenRef.current,
          thread: tid || null,
        }),
      );
      return;
    }
    const activeAc = aiAbortRef.current;
    if (tid) {
      setAiStatusText(t("正在停止…"));
      // 先通知服务端停止，等待服务端推送最终 done 清理流式残影；3 秒兜底断开
      fetch(`${window.location.pathname}?${aiQueryParams({ format: "ai-stop", thread: tid }).toString()}`, {
        credentials: "include",
      }).catch(() => {});
      window.setTimeout(() => {
        if (activeAc && aiAbortRef.current === activeAc) {
          activeAc.abort();
          setAiStreamText("");
          setAiStatusText("");
        }
      }, 3000);
    } else if (activeAc) {
      activeAc.abort();
      setAiStreamText("");
      setAiStatusText("");
    }
  }, [aiNavTarget, aiQueryParams, canDirectFetch, hrefFor]);

  const fetchApiJson = useCallback(
    async (
      url: string,
    ): Promise<{ ok: true; data: any } | { ok: false; kind: "network" | "expired" | "http"; message: string }> => {
      let res: Response;
      try {
        res = await fetch(url, { credentials: "include", cache: "no-store" });
      } catch (err) {
        return { ok: false, kind: "network", message: err instanceof Error ? err.message : t("网络请求失败") };
      }
      let data: any = null;
      try {
        data = await res.json();
      } catch {
        data = null;
      }
      if (res.status === 403) {
        return { ok: false, kind: "expired", message: data?.error || t("页面会话已更新，正在刷新页面…") };
      }
      if (!res.ok || data?.error) {
        return { ok: false, kind: "http", message: data?.error || `HTTP ${res.status}` };
      }
      if (!data || typeof data !== "object") {
        return { ok: false, kind: "network", message: t("响应格式异常") };
      }
      return { ok: true, data };
    },
    [],
  );

  const deleteAiThread = useCallback(
    async (tid: string) => {
      if (!tid) return;
      const fallbackUrl = () =>
        hrefFor(
          aiNavTarget({
            delThread: tid,
            token: apiTokenRef.current,
            thread: aiThreadRef.current?.id === tid ? null : aiThreadRef.current?.id || null,
          }),
        );
      if (!canDirectFetch()) {
        scheduleBusy(750);
        window.location.href = fallbackUrl();
        return;
      }
      const fq = aiQueryParams({ format: "ai-delete", thread: tid });
      const out = await fetchApiJson(`${window.location.pathname}?${fq.toString()}`);
      if (!out.ok) {
        if (out.kind === "network") {
          fetchFailedRef.current = true;
          scheduleBusy(750);
          window.location.href = fallbackUrl();
          return;
        }
        if (out.kind === "expired") {
          showToast(out.message);
          window.setTimeout(() => {
            window.location.href = hrefFor({});
          }, 500);
          return;
        }
        showToast(t("删除失败：{message}", { message: out.message }));
        return;
      }
      const j = out.data;
      if (Array.isArray(j.threads)) {
        setAiThreads(j.threads);
        if (stateRef.current?.data) stateRef.current.data.threads = j.threads;
        if (stateRef.current?.aiMeta) stateRef.current.aiMeta.threads = j.threads;
      }
      if (aiThreadRef.current?.id === tid) {
        aiAbortRef.current?.abort();
        aiAbortRef.current = null;
        setAiRunningLocal(false);
        setAiThread(null);
        setAiStreamText("");
        setAiStatusText("");
        if (stateRef.current?.data) stateRef.current.data.activeThread = null;
        setUiParam("thread", "");
      }
      showToast(t("已删除对话"));
    },
    [aiNavTarget, aiQueryParams, canDirectFetch, fetchApiJson, hrefFor, scheduleBusy, setUiParam, showToast],
  );

  const handleAiAction = useCallback(
    async (actionId: string, approve: boolean) => {
      const tid = aiThreadRef.current?.id || "";
      if (!tid || !actionId) return;
      const fallbackUrl = () =>
        hrefFor(
          aiNavTarget({
            doAction: actionId,
            approve: approve ? 1 : 0,
            token: apiTokenRef.current,
            thread: tid,
          }),
        );
      if (!canDirectFetch()) {
        scheduleBusy(750);
        window.location.href = fallbackUrl();
        return;
      }
      setAiBusyActionId(actionId);
      try {
        const fq = aiQueryParams({
          format: "ai-action",
          thread: tid,
          actionId,
          approve: approve ? "1" : "0",
        });
        const out = await fetchApiJson(`${window.location.pathname}?${fq.toString()}`);
        if (!out.ok) {
          if (out.kind === "network") {
            fetchFailedRef.current = true;
            scheduleBusy(750);
            window.location.href = fallbackUrl();
            return;
          }
          if (out.kind === "expired") {
            showToast(out.message);
            window.setTimeout(() => {
              window.location.href = hrefFor({});
            }, 500);
            return;
          }
          showToast(t("执行失败：{message}", { message: out.message }));
          return;
        }
        const j = out.data;
        if (j.thread) {
          setAiThread(j.thread);
          if (stateRef.current?.data) stateRef.current.data.activeThread = j.thread;
        }
        if (Array.isArray(j.threads)) {
          setAiThreads(j.threads);
          if (stateRef.current?.data) stateRef.current.data.threads = j.threads;
          if (stateRef.current?.aiMeta) stateRef.current.aiMeta.threads = j.threads;
        }
        let toastMsg = t("已取消该操作");
        if (approve) {
          toastMsg = j.item?.status === "done" ? t("操作已执行生效") : t("操作执行失败");
        }
        showToast(toastMsg);
        if (approve && j.item?.status === "done" && stateRef.current.view !== "ai") {
          void go({ sync: 1 });
        }
      } finally {
        setAiBusyActionId("");
      }
    },
    [aiNavTarget, aiQueryParams, canDirectFetch, fetchApiJson, go, hrefFor, scheduleBusy, showToast],
  );

  const handleAiBatchAction = useCallback(
    async (approve: boolean) => {
      const tid = aiThreadRef.current?.id || "";
      if (!tid) return;
      const fallbackUrl = () =>
        hrefFor(
          aiNavTarget({
            batchAction: approve ? "approve" : "reject",
            token: apiTokenRef.current,
            thread: tid,
          }),
        );
      if (!canDirectFetch()) {
        scheduleBusy(750);
        window.location.href = fallbackUrl();
        return;
      }
      setAiBusyActionId("__batch__");
      try {
        const fq = aiQueryParams({
          format: "ai-batch-action",
          thread: tid,
          approve: approve ? "1" : "0",
        });
        const out = await fetchApiJson(`${window.location.pathname}?${fq.toString()}`);
        if (!out.ok) {
          if (out.kind === "network") {
            fetchFailedRef.current = true;
            scheduleBusy(750);
            window.location.href = fallbackUrl();
            return;
          }
          if (out.kind === "expired") {
            showToast(out.message);
            window.setTimeout(() => {
              window.location.href = hrefFor({});
            }, 500);
            return;
          }
          showToast(t("批量操作失败：{message}", { message: out.message }));
          return;
        }
        const j = out.data;
        if (j.thread) {
          setAiThread(j.thread);
          if (stateRef.current?.data) stateRef.current.data.activeThread = j.thread;
        }
        if (Array.isArray(j.threads)) {
          setAiThreads(j.threads);
          if (stateRef.current?.data) stateRef.current.data.threads = j.threads;
          if (stateRef.current?.aiMeta) stateRef.current.aiMeta.threads = j.threads;
        }
        if (approve) {
          showToast(
            j.failed
              ? t("已执行 {ok} 项，失败 {failed} 项", { ok: j.ok, failed: j.failed })
              : t("已执行 {ok} 项", { ok: j.ok }),
          );
        } else {
          showToast(t("已取消 {n} 项操作", { n: j.count }));
        }
        if (approve && j.ok > 0 && stateRef.current.view !== "ai") {
          void go({ sync: 1 });
        }
      } finally {
        setAiBusyActionId("");
      }
    },
    [aiNavTarget, aiQueryParams, canDirectFetch, fetchApiJson, go, hrefFor, scheduleBusy, showToast],
  );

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
        showToast(t("已复制{what}", { what }));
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
      const fallbackUrl = () =>
        hrefFor({
          view: "ai",
          showPacket: 1,
          thread: aiThreadRef.current?.id || null,
        });
      if (!canDirectFetch()) {
        window.location.href = fallbackUrl();
        return;
      }
      const fq = aiQueryParams({ format: "ai-packet" });
      const out = await fetchApiJson(`${window.location.pathname}?${fq.toString()}`);
      if (!out.ok) {
        if (out.kind === "network") {
          fetchFailedRef.current = true;
          window.location.href = fallbackUrl();
          return;
        }
        showToast(t("生成数据包失败：{message}", { message: out.message }));
        return;
      }
      copyText(out.data.prompt, btn, t("诊断数据包"));
    },
    [aiQueryParams, canDirectFetch, copyText, fetchApiJson, hrefFor, showToast],
  );

  const handleExport = useCallback(
    (format: "md" | "csv", btn: HTMLElement | null) => {
      const S = stateRef.current;
      if (!S.data) {
        showToast(t("还没有可导出的数据"));
        return;
      }
      if (S.view === "ai") {
        const msgs = (aiThreadRef.current?.items || [])
          .filter((x) => x.role === "user" || x.role === "assistant")
          .map((x: any) => (x.role === "user" ? `### ${t("用户")}\n\n${x.text}` : x.text))
          .join("\n\n---\n\n");
        if (!msgs) {
          showToast(t("当前还没有对话内容"));
          return;
        }
        copyText(msgs, btn, t("对话记录"));
        return;
      }
      const { text, what } = buildExportString(S, format);
      copyText(text, btn, what);
    },
    [copyText, showToast],
  );

  /* ------------------------------ 副作用与全局事件 ------------------------------ */

  // 初始化主题、滚动恢复与窗口消息监听
  useEffect(() => {
    applyThemeFromQuery(queryRef.current);
    const y = Number(queryRef.current.get("y"));
    if (y > 0) window.scrollTo(0, y);
    focusActive({
      cell: queryRef.current.get("cell"),
      group: queryRef.current.get("group"),
      page: queryRef.current.get("page"),
    });

    const onMessage = (e: MessageEvent) => {
      if (e.source !== window.parent) return;
      const m = e.data;
      if (m?.magpie !== 1) return;
      if (m.event === "theme" && m.data) {
        // The server renders the page in one language; a change in magpie's language reloads it.
        if (m.data.lang && resolveLang(m.data.lang) !== currentLang()) {
          const next = new URLSearchParams(window.location.search);
          next.set("lang", m.data.lang);
          window.location.replace(`?${next}`);
          return;
        }
        applyTheme(Boolean(m.data.dark), m.data.tokens);
        queryRef.current.set("theme", m.data.dark ? "dark" : "light");
        try {
          queryRef.current.set("tk", btoa(unescape(encodeURIComponent(JSON.stringify(m.data.tokens || {})))));
        } catch {
          /* ignore */
        }
      }
      if (
        m.event === "visibility" &&
        m.data?.visible &&
        Date.now() - loadedAtRef.current > 120000 &&
        stateRef.current.view !== "ai"
      ) {
        void go({ sync: 1 });
      }
      if (m.event === "action" && m.data) {
        if (m.data.provider?.id) {
          void go({ view: "overview", provider: m.data.provider.id, agent: null });
        } else if (m.data.agent?.id) {
          void go({ view: "overview", agent: m.data.agent.id, provider: null });
        }
      }
    };
    const onLoad = () => {
      if (stateRef.current?.aiStreaming && aiThreadRef.current?.running) {
        setState((prev: any) => ({ ...prev, aiStreaming: false }));
      }
    };
    const onScroll = () => setTip(null);
    const onMouseDown = () => {
      setPopAnchor(null);
      setCopyFallback(null);
    };
    let lastResizeW = window.innerWidth;
    const onResize = () => {
      const w = window.innerWidth;
      if (w === lastResizeW) return;
      lastResizeW = w;
      setPopAnchor(null);
      setCopyFallback(null);
    };

    window.addEventListener("message", onMessage);
    window.addEventListener("load", onLoad);
    window.addEventListener("scroll", onScroll, { passive: true });
    document.addEventListener("mousedown", onMouseDown);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("message", onMessage);
      window.removeEventListener("load", onLoad);
      window.removeEventListener("scroll", onScroll);
      document.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("resize", onResize);
    };
  }, [focusActive, go]);

  // 同步 body.is-ai 类（AI 全视口模式）
  useLayoutEffect(() => {
    document.body.classList.toggle("is-ai", state.view === "ai");
  }, [state.view]);

  // 后台运行中的 AI 轮询（账本同步改由后端完全静默执行，不再阻塞或定时整页刷新）
  useEffect(() => {
    if (pollTimerRef.current) window.clearTimeout(pollTimerRef.current);

    if ((state.view === "ai" || coAiOpen) && aiThread?.running && !aiRunningLocal && !state.aiStreaming) {
      const tid = aiThread.id;
      if (canDirectFetch()) {
        pollTimerRef.current = window.setTimeout(async () => {
          if (aiAbortRef.current || aiThreadRef.current?.id !== tid) {
            return;
          }
          try {
            const fq = aiQueryParams({
              format: "json",
              view: "ai",
              thread: tid,
              lv: stateRef.current.ledgerVersion != null ? String(stateRef.current.ledgerVersion) : "",
            });
            const res = await fetch(`${window.location.pathname}?${fq.toString()}`, {
              credentials: "include",
              cache: "no-store",
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const next = await res.json();
            if (aiAbortRef.current) return;
            if (stateRef.current.view === "ai") {
              if (listsRef.current && !next.lists) next.lists = listsRef.current;
              if (!next.token && apiTokenRef.current) next.token = apiTokenRef.current;
              setState(next);
              syncAiFromState(next, queryRef.current);
            } else if (next?.data?.activeThread) {
              setAiThread(next.data.activeThread);
              aiThreadRef.current = next.data.activeThread;
              if (Array.isArray(next.data.threads)) setAiThreads(next.data.threads);
              setAiStreamText(next.data.activeThread.streamingText || "");
              setAiStatusText(next.data.activeThread.statusText || "");
            }
          } catch {
            fetchFailedRef.current = true;
            if (aiThreadRef.current?.id === tid) {
              setState((prev: any) => ({ ...prev }));
            }
          }
        }, 1200);
      } else {
        pollTimerRef.current = window.setTimeout(() => {
          window.location.href = hrefFor(aiNavTarget({ thread: tid }));
        }, 2000);
      }
    }

    return () => {
      if (pollTimerRef.current) window.clearTimeout(pollTimerRef.current);
    };
  }, [
    state,
    coAiOpen,
    aiThread,
    aiRunningLocal,
    aiNavTarget,
    aiQueryParams,
    canDirectFetch,
    go,
    hrefFor,
    syncAiFromState,
  ]);

  // 全局快捷键：⌘K/Ctrl+K 共视 AI、1-6 切视图、/ 搜索、r 刷新、Esc 关闭
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && (e.key === "k" || e.key === "K")) {
        if (stateRef.current.view !== "ai" && !settingsOpen) {
          e.preventDefault();
          setCoAiOpen((prev) => {
            const next = !prev;
            if (next) void ensureAiReady();
            return next;
          });
        }
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (settingsOpen) return;
      const tag = document.activeElement?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
        if (e.key === "Escape") (document.activeElement as HTMLElement).blur();
        return;
      }
      if (e.key === "Escape") {
        if (popAnchor || copyFallback) {
          setPopAnchor(null);
          setCopyFallback(null);
          return;
        }
        if (coAiOpen) {
          setCoAiOpen(false);
          return;
        }
        const Q = queryRef.current;
        if (Q.get("open")) {
          void go({ open: null });
          return;
        }
        if (Q.get("cell")) {
          void go({ cell: null });
          return;
        }
        if (Q.get("group")) {
          void go({ group: null, page: null });
          return;
        }
        return;
      }
      if (e.key === "/") {
        const box =
          document.getElementById("key-search") ||
          document.getElementById("req-search") ||
          document.getElementById("ai-input");
        if (box) {
          e.preventDefault();
          box.focus();
        }
        return;
      }
      if (e.key === "r" || e.key === "R") {
        e.preventDefault();
        void go({ sync: 1, page: queryRef.current.get("page") });
        return;
      }
      if (/^[1-6]$/.test(e.key)) {
        const target = VIEWS[Number(e.key) - 1]?.[0];
        if (target && target !== stateRef.current.view) {
          e.preventDefault();
          void go({ view: target, tab: 1 });
        }
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [coAiOpen, copyFallback, ensureAiReady, go, popAnchor, settingsOpen]);

  /* ------------------------------ UI 辅助回调 ------------------------------ */

  const openPickerAt = useCallback((name: string, btn: HTMLElement) => {
    setCopyFallback(null);
    setPopAnchor((prev) => (prev && prev.name === name ? null : { name, rect: btn.getBoundingClientRect() }));
  }, []);

  const handleShowTip = useCallback((content: React.ReactNode, e: React.MouseEvent) => {
    setTip({ x: e.clientX, y: e.clientY, content });
  }, []);

  const handleHideTip = useCallback(() => setTip(null), []);

  const handleDrillTime = useCallback(
    (time: string, hourly: boolean) => {
      const Q = queryRef.current;
      setPrevRange(Object.fromEntries(RANGE_PARAMS.map((k) => [k, Q.get(k) || null])));
      if (hourly) {
        const day = time.slice(0, 10);
        const h = Number(time.slice(11, 13));
        void go(
          {
            period: "custom",
            from: day,
            to: day,
            fromAt: `${String(h).padStart(2, "0")}:00`,
            toAt: h === 23 ? null : `${String(h + 1).padStart(2, "0")}:00`,
            hours: null,
            day: null,
          },
          { keepRangeBack: true },
        );
      } else {
        const day = time.slice(0, 10);
        void go(
          {
            period: "custom",
            from: day,
            to: day,
            fromAt: null,
            toAt: null,
            hours: null,
            day: null,
          },
          { keepRangeBack: true },
        );
      }
    },
    [go],
  );

  const handleRangeBack = useCallback(() => {
    if (!prevRange) return;
    const back = prevRange;
    setPrevRange(null);
    void go(back);
  }, [go, prevRange]);

  const handleSettingsSaved = useCallback(
    (resp: SettingsSaveResponse) => {
      setState((prev: any) => ({
        ...prev,
        ...(resp.hasAdmin !== undefined ? { hasAdmin: resp.hasAdmin } : {}),
        ...(resp.source ? { source: resp.source } : {}),
        ...(resp.config ? { settings: resp.config } : {}),
      }));
      void go({ sync: 1 });
    },
    [go],
  );

  /* ------------------------------ AI Bridge 快照 ------------------------------ */

  const aiScopeLabel = (() => {
    if (state.view !== "ai") return "";
    const f = state.filter || {};
    const lists = state.lists || {};
    const hasFilter = FILTERS.some((k) => f[k]);
    if (!queryRef.current.has("scoped") && !hasFilter) return "";
    const parts = [fmtRangeName(f)];
    for (const k of FILTERS) {
      if (!f[k]) continue;
      const name =
        k === "session" ? String(f[k]).slice(0, 8) : (lists[k] || []).find((x: any) => x.id === f[k])?.name || f[k];
      parts.push(`${t(DIM_NAMES[k])}=${name}`);
    }
    return parts.join(" · ");
  })();

  const aiSnapshot: AiBridgeSnapshot = {
    active: state.view === "ai" && !state.error && !state.syncing && Boolean(state.data),
    thread: aiThread,
    running: Boolean(aiThread?.running || aiRunningLocal),
    model: aiModel || state.data?.model || "",
    modelsError: state.data?.modelsError || "",
    scopeLabel: aiScopeLabel,
    quickPrompts: state.data?.quickPrompts || [],
    packetText: state.data?.packetText || "",
    streamText: aiStreamText,
    statusText: aiStatusText,
    busyActionId: aiBusyActionId,
    scrollForceSeq,
  };

  const aiActions: AiBridgeActions = {
    send: (text) => void sendAiPrompt(text),
    stop: stopAi,
    approveAction: (id, approve) => void handleAiAction(id, approve),
    batchAction: (approve) => void handleAiBatchAction(approve),
    verifyAction: (title) => void sendAiPrompt(t("请帮我复查刚才执行的「{title}」是否已按预期生效。", { title })),
    copyText,
    closePacket: () => void go({ showPacket: null }),
    clearScope: () => void go({ ...Object.fromEntries(FILTERS.map((x) => [x, null])), scoped: null }),
    openModelPicker: (btn) => openPickerAt("aiModel", btn),
  };

  /* ------------------------------ 渲染页面主体 ------------------------------ */

  const isAi = state.view === "ai";
  const allThreads = aiThreads.length ? aiThreads : state.data?.threads || [];
  const hasActiveThreadItems = Boolean(aiThread?.items?.length);

  const retentionNotice = (() => {
    const l = state.ledger;
    if (!l?.oldest || !state.window) return null;
    if (state.window.start >= new Date(`${l.oldest}T00:00:00`).getTime()) return null;
    return (
      <div className="notice">
        {t("本地只保存最近 {days} 天的请求明细，这个范围只统计 {date} 以后的部分。", {
          days: l.keepDays,
          date: l.oldest,
        })}
      </div>
    );
  })();

  const renderMainBody = () => {
    if (state.error) {
      const hint =
        state.status === 401 || state.status === 403
          ? t(
              "magpie 拒绝了请求：请点击右上角「设置」检查管理 Key。读取其他电脑上的 magpie 时，Key 不能限制模型、账号或预算。",
            )
          : t("确认 magpie 正在运行；如果配置了远程地址，请点击右上角「设置」确认该地址可访问。");
      return (
        <Card head={<b className="bad">{t("读取 magpie 用量失败")}</b>}>
          <div className="subscription-account">{state.error}</div>
          <div className="quota-reset">
            <span>{hint}</span>
          </div>
        </Card>
      );
    }

    if (isAi) {
      return (
        <div className="view-stage ai-stage" key="ai">
          <div className="ai-subbar">
            <div className="ai-subbar-inner">
              {allThreads.length > 0 && (
                <button
                  type="button"
                  className="filter-btn is-custom"
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => openPickerAt("aiThreads", e.currentTarget)}
                >
                  {t("历史 ({n})", { n: allThreads.length })}
                  <ChevronIcon />
                </button>
              )}
              <span className="ai-subbar-title">{aiThread?.title || t("新对话")}</span>
              <div className="ai-subbar-actions" id="ai-head-right">
                {hasActiveThreadItems && (
                  <>
                    <button
                      type="button"
                      className="text action"
                      onClick={() => {
                        aiAbortRef.current?.abort();
                        aiAbortRef.current = null;
                        setAiRunningLocal(false);
                        setAiThread(null);
                        setAiStreamText("");
                        setAiStatusText("");
                        void go({ view: "ai", thread: null, showPacket: null });
                      }}
                    >
                      {t("+ 新对话")}
                    </button>
                    <button type="button" className="text" onClick={(e) => handleExport("md", e.currentTarget)}>
                      {t("复制对话")}
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="text"
                  title={t("复制精简脱敏的统计数据包")}
                  onClick={(e) => void copyAiPacket(e.currentTarget)}
                >
                  {t("数据包")}
                </button>
              </div>
            </div>
          </div>
          <AiChatView snapshot={aiSnapshot} actions={aiActions} />
        </div>
      );
    }

    if (state.view === "analysis") {
      return (
        <div className="view-stage" key="analysis">
          <ViewBar
            view="analysis"
            state={state}
            hasPrevRange={Boolean(prevRange)}
            onGo={(c) => void go(c)}
            onOpenPicker={openPickerAt}
            onRangeBack={handleRangeBack}
          />
          {retentionNotice}
          <AnalysisView
            state={state}
            cellMetric={localUi.cellMetric}
            onChangeCellMetric={(m) => {
              setLocalUi((prev) => ({ ...prev, cellMetric: m }));
              setUiParam("cm", m, "cost");
            }}
            onGo={(c) => void go(c)}
            onOpenPicker={openPickerAt}
            onShowTip={handleShowTip}
            onHideTip={handleHideTip}
          />
        </div>
      );
    }

    if (state.view === "requests") {
      return (
        <div className="view-stage" key="requests">
          <ViewBar
            view="requests"
            state={state}
            hasPrevRange={Boolean(prevRange)}
            hideRange={state.data?.mode === "live"}
            onGo={(c) => void go(c)}
            onOpenPicker={openPickerAt}
            onRangeBack={handleRangeBack}
          />
          {state.data?.mode !== "live" && retentionNotice}
          <RequestsView state={state} onGo={(c) => void go(c)} onAskAi={(p) => void askAiAbout(p)} onCopy={copyText} />
        </div>
      );
    }

    if (state.view === "accounts") {
      return (
        <div className="view-stage" key="accounts">
          <ViewBar
            view="accounts"
            state={state}
            hasPrevRange={Boolean(prevRange)}
            extra={
              <SegGroup
                items={ACCT_STATES.map(([id, label]): [string, string] => [id, t(label)])}
                current={localUi.acctState}
                onSelect={(id) => {
                  setLocalUi((prev) => ({ ...prev, acctState: id }));
                  setUiParam("as", id, "all");
                }}
              />
            }
            onGo={(c) => void go(c)}
            onOpenPicker={openPickerAt}
            onRangeBack={handleRangeBack}
          />
          {retentionNotice}
          <AccountsView
            state={state}
            acctState={localUi.acctState}
            showUnlimited={localUi.showUnlimited}
            onToggleUnlimited={() => {
              setLocalUi((prev) => {
                const next = !prev.showUnlimited;
                setUiParam("ul", next ? "1" : "");
                return { ...prev, showUnlimited: next };
              });
            }}
            onGo={(c) => void go(c)}
            onAskAi={(p) => void askAiAbout(p)}
            onCopy={copyText}
            onOpenSettings={() => setSettingsOpen(true)}
          />
        </div>
      );
    }

    if (state.view === "anomalies") {
      return (
        <div className="view-stage" key="anomalies">
          <ViewBar
            view="anomalies"
            state={state}
            hasPrevRange={Boolean(prevRange)}
            onGo={(c) => void go(c)}
            onOpenPicker={openPickerAt}
            onRangeBack={handleRangeBack}
          />
          {retentionNotice}
          <AnomaliesView
            state={state}
            problemSort={localUi.problemSort}
            showAllProblems={localUi.showAllProblems}
            onChangeProblemSort={(s) => {
              setLocalUi((prev) => ({ ...prev, problemSort: s }));
              setUiParam("ps", s, "count");
            }}
            onToggleAllProblems={() => {
              setLocalUi((prev) => {
                const next = !prev.showAllProblems;
                setUiParam("pa", next ? "1" : "");
                return { ...prev, showAllProblems: next };
              });
            }}
            onGo={(c) => void go(c)}
            onAskAi={(p) => void askAiAbout(p)}
            onShowTip={handleShowTip}
            onHideTip={handleHideTip}
          />
        </div>
      );
    }

    return (
      <div className="view-stage" key="overview">
        <ViewBar
          view="overview"
          state={state}
          hasPrevRange={Boolean(prevRange)}
          onGo={(c) => void go(c)}
          onOpenPicker={openPickerAt}
          onRangeBack={handleRangeBack}
        />
        {retentionNotice}
        <OverviewView
          state={state}
          trendMetric={localUi.trendMetric}
          trendDim={localUi.trendDim}
          keySort={localUi.keySort}
          onChangeTrend={({ metric, dim }) => {
            setLocalUi((prev) => {
              const nextM = metric ?? prev.trendMetric;
              const nextD = dim ?? prev.trendDim;
              if (metric !== undefined) setUiParam("tm", nextM, "cost");
              if (dim !== undefined) setUiParam("td", nextD, "");
              return { ...prev, trendMetric: nextM, trendDim: nextD };
            });
          }}
          onChangeKeySort={(by) => {
            setLocalUi((prev) => {
              const next = prev.keySort.by === by ? { by, desc: !prev.keySort.desc } : { by, desc: true };
              setUiParam("ks", next.by === "cost" && next.desc ? "" : `${next.by}:${next.desc ? "d" : "a"}`);
              return { ...prev, keySort: next };
            });
          }}
          onDrillTime={handleDrillTime}
          onGo={(c) => void go(c)}
          onOpenSettings={() => setSettingsOpen(true)}
          onShowTip={handleShowTip}
          onHideTip={handleHideTip}
        />
      </div>
    );
  };

  const ledger = state.ledger;
  const syncedTime = ledger?.syncedAt
    ? new Date(ledger.syncedAt).toLocaleTimeString(localeTag(), { hour12: false })
    : "";

  return (
    <>
      <header className="bar">
        <div className="page-head">
          <NavTabs
            items={VIEWS.map(([id, label]): [string, string] => [id, t(label)])}
            current={pendingView || state.view}
            onSelect={(id) => void go({ view: id, tab: 1 })}
            onPrefetch={prefetchView}
          />
          <span className="grow" />
          <div className="head-global">
            {!isAi && (
              <button
                type="button"
                className="text"
                title={t("立即从 magpie 读取最新的请求")}
                aria-label={t("刷新")}
                onClick={() => void go({ sync: 1, page: queryRef.current.get("page") })}
              >
                <RefreshIcon />
                <span className="btn-txt">{t("刷新")}</span>
              </button>
            )}
            <button
              type="button"
              className="text cfg-btn"
              data-open-settings
              title={t("插件连接、管理 Key 与默认模型设置（无需手写 JSON）")}
              aria-label={t("设置")}
              onClick={() => setSettingsOpen(true)}
            >
              <SettingsIcon />
              <span className="btn-txt">{t("设置")}</span>
              {!state.hasAdmin && <i className="cfg-dot" aria-label={t("未配置管理 Key")} />}
            </button>
          </div>
        </div>
      </header>

      {renderMainBody()}

      {!isAi && (
        <>
          <p className="foot">
            {t("数据来自{source}", { source: state.source })}
            {ledger &&
              ` · ${t("本地保存最近 {days} 天、{rows} 条请求记录（自 {date} 起），{time} 同步", {
                days: ledger.keepDays,
                rows: fmtCount(ledger.rows),
                date: ledger.oldest,
                time: syncedTime,
              })}`}
            {ledger?.error && (
              <>
                {" · "}
                <span className="bad">{t("最近一次同步失败：{error}", { error: ledger.error })}</span>
              </>
            )}
            {` · ${t("费用为 magpie 按价格表的估算")}`}
          </p>
          <FloatingAiDock
            open={coAiOpen}
            hasUnread={aiUnreadDone}
            shareVision={shareVision}
            viewport={viewportCtx}
            snapshot={aiSnapshot}
            actions={aiActions}
            threadsCount={allThreads.length}
            onOpen={() => {
              setCoAiOpen(true);
              setAiUnreadDone(false);
              void ensureAiReady();
            }}
            onClose={() => {
              setCoAiOpen(false);
              setUiParam("coai", "");
            }}
            onToggleVision={() => setShareVision((v) => !v)}
            onNewThread={() => {
              aiAbortRef.current?.abort();
              aiAbortRef.current = null;
              setAiRunningLocal(false);
              setAiUnreadDone(false);
              setAiThread(null);
              aiThreadRef.current = null;
              setAiStreamText("");
              setAiStatusText("");
              setUiParam("thread", "");
            }}
            onOpenHistory={(btn) => {
              void ensureAiReady();
              openPickerAt("aiThreads", btn);
            }}
            onExpandFull={() => {
              const tid = aiThreadRef.current?.id || null;
              setCoAiOpen(false);
              void go({ view: "ai", coai: null, thread: tid, showPacket: null });
            }}
          />
        </>
      )}

      {popAnchor && popAnchor.name === "calendar" && (
        <CalendarPop anchor={popAnchor} state={state} onClose={() => setPopAnchor(null)} onGo={(c) => void go(c)} />
      )}

      {popAnchor && popAnchor.name !== "calendar" && (
        <PickerPop
          anchor={popAnchor}
          state={state}
          aiModel={aiModel}
          aiModels={aiModels}
          aiThreads={allThreads}
          activeThreadId={aiThread?.id || ""}
          onClose={() => setPopAnchor(null)}
          onGo={(c) => void go(c)}
          onPickAiModel={(m) => {
            setAiModel(m);
            aiModelRef.current = m;
            setUiParam("am", m);
          }}
          onPickAiThread={
            !isAi
              ? (tid) => {
                  if (!canDirectFetch()) {
                    scheduleBusy(750);
                    window.location.href = hrefFor({ coai: 1, thread: tid });
                    return;
                  }
                  aiAbortRef.current?.abort();
                  aiAbortRef.current = null;
                  setAiRunningLocal(false);
                  void ensureAiReady(tid);
                }
              : undefined
          }
          onDeleteThread={(tid) => void deleteAiThread(tid)}
          onSwitchPicker={(nextName) => setPopAnchor((prev) => (prev ? { ...prev, name: nextName } : null))}
        />
      )}

      {copyFallback && (
        <CopyFallbackPop text={copyFallback.text} rect={copyFallback.rect} onClose={() => setCopyFallback(null)} />
      )}

      <SettingsModal
        open={settingsOpen}
        token={apiTokenRef.current}
        initialSettings={state.settings}
        onSaved={handleSettingsSaved}
        onClose={() => setSettingsOpen(false)}
      />

      <TooltipLayer tip={tip} />
      <ToastLayer text={toastText} />
    </>
  );
}
