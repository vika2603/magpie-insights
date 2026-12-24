// The AI assistant's state and actions, shared by the full AI view and the dock on data views.
// A running turn reaches the page one way per transport: SSE in fetch mode (re-attached after a cut
// connection), or <script> chunks of the streamed page document in navigation mode. Both feed
// `applyEvent`.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { AI_UNDO_DELETE_MS } from "../shared/constants";
import { t } from "../shared/i18n";
import type {
  AiActionItem,
  AiDashboardItem,
  AiEventName,
  AiItem,
  AiModelFacts,
  AiNoticeItem,
  AiStorageFault,
  AiThreadSummary,
  AiThreadView,
  AiToolItem,
  AiUserItem,
  PageOf,
  PageState,
  VisualPayload,
} from "../shared/types";
import { type PendingImage, seedImage } from "./aiImages";
import { createLiveStream } from "./aiLive";
import type { ToastAction } from "./components/Primitives";
import { call, failureMessage, HttpError, knownMode, type Mode, mode, pageToken, stream } from "./transport";
import type { AiBridgeActions, AiThread } from "./types";
import type { UrlChanges } from "./urlState";

declare global {
  interface Window {
    __aiEv?: (name: string, data: unknown) => void;
  }
}

/** Payloads of a turn's events as the service sends them (src/server/ai/turn.ts, src/server/follow.ts). */
interface AiEventData {
  thread: { thread: AiThreadView | null };
  held: { messages: AiUserItem[] };
  user: AiUserItem;
  status: { text: string; model?: string; waiting?: boolean };
  delta: { text: string };
  assistant_done: { text: string };
  tool: AiToolItem;
  visual: VisualPayload | AiDashboardItem;
  action: AiActionItem;
  notice: AiNoticeItem;
  error: { message: string };
  done: { thread: AiThreadView | null; threads: AiThreadSummary[]; storage?: AiStorageFault | null };
}

type AiEvent = { [K in AiEventName]: { name: K; data: AiEventData[K] } }[AiEventName];

// Kept from module load, so chunks that run before React mounts are not lost.
const earlyEvents: [string, unknown][] = [];
let eventSink: ((name: string, data: unknown) => void) | null = null;
window.__aiEv = (name, data) => {
  if (eventSink) eventSink(name, data);
  else earlyEvents.push([name, data]);
};

/** A question sent by navigation travels in the URL. */
const NAV_ASK_MAX = 1500;
const REATTACH_TRIES = 5;
/** A streamed page that ended without `done` loads again to follow the turn, at most this often. */
const RELOAD_FOLLOW_MS = 3000;

const sleep = (ms: number) => new Promise((r) => window.setTimeout(r, ms));

export interface AiHost {
  /** Current page view; "ai" is the full assistant page. */
  view: string;
  /** The page's address with changes, as a navigation target. */
  hrefFor(changes: UrlChanges): string;
  /** A navigation-mode page load; it replaces the current history entry unless it is a `newStep`. */
  navigate(href: string, newStep?: boolean): void;
  setUiParam(name: string, value: string): void;
  /** Shows `text` for `ms`, with a button for `action` if given. */
  toast(text: string, action?: ToastAction, ms?: number): void;
  /** Shows thread `id` on the AI view, as a pick from its conversation list does. */
  openThread(id: string): void;
  /** Reloads the shown data after an action changed magpie's configuration. */
  refreshData(): void;
  /** Range and filter parameters an ask is scoped to. */
  scopeParams(): URLSearchParams;
  /** The "in view" snapshot sent with a question. */
  viewport(): string;
  /** Version of the filter lists the page has, so loading the AI view data can leave them out. */
  listsVersion(): string | undefined;
  copyText(text: string, btn: HTMLElement | null, what: string): void;
  closePacket(): void;
  clearScope(): void;
  openModelPicker(btn: HTMLElement): void;
  openEffortPicker(btn: HTMLElement): void;
  openContextMenu(btn: HTMLElement): void;
}

/**
 * The AI model, model list and threads a page state gives, and the version of its AI meta. The model is the
 * one the address names (`am`), else the AI view's, else the default one. The models that read images and the
 * default one are absent when the state leaves the meta out.
 */
function aiFromPage(state: PageState, query: URLSearchParams) {
  const meta = state.aiMeta;
  return {
    model: query.get("am") || (state.view === "ai" ? state.data?.model : "") || meta?.model || "",
    models: meta?.models || [],
    imageModels: meta && (meta.imageModels || []),
    facts: meta && (meta.facts || {}),
    defaultModel: meta?.model,
    threads: meta?.threads,
    storage: meta && (meta.storage || null),
    version: meta?.version,
  };
}

/** The model to offer when the one in use does not read images: the default one if it does, else the first that does. */
const imageModelOf = (imageModels: readonly string[], defaultModel: string): string =>
  imageModels.includes(defaultModel) ? defaultModel : imageModels[0] || "";

function initialThreadOf(state: PageState): AiThread | null {
  return ((state.view === "ai" ? state.data?.activeThread : state.coAiThread) as AiThread | undefined) || null;
}

/** The thread with its action cards as `cards` has them, each matched by action id. */
function withCards(thread: AiThread | null, cards: readonly AiItem[]): AiThread | null {
  if (!thread) return thread;
  const byId = new Map(cards.flatMap((x) => (x.role === "action" ? [[x.actionId, x] as const] : [])));
  return { ...thread, items: thread.items.map((x) => (x.role === "action" && byId.get(x.actionId)) || x) };
}

export function useAiController(initial: PageState, initialQuery: URLSearchParams, host: AiHost) {
  const hostRef = useRef(host);
  hostRef.current = host;
  const view = host.view;

  const [dockOpen, setDockOpen] = useState(() => initial.view !== "ai" && initialQuery.get("coai") === "1");
  const dockOpenRef = useRef(dockOpen);
  dockOpenRef.current = dockOpen;
  const [shareVision, setShareVision] = useState(true);
  const shareVisionRef = useRef(shareVision);
  shareVisionRef.current = shareVision;
  const [unreadDone, setUnreadDone] = useState(false);

  const [model, setModelState] = useState(() => aiFromPage(initial, initialQuery).model);
  const modelRef = useRef(model);
  const setModel = useCallback((m: string) => {
    modelRef.current = m;
    setModelState(m);
  }, []);
  const [models, setModelsState] = useState(() => aiFromPage(initial, initialQuery).models);
  const modelsRef = useRef(models);
  const setModels = useCallback((list: string[]) => {
    modelsRef.current = list;
    setModelsState(list);
  }, []);
  const [imageModels, setImageModels] = useState<string[]>(() => aiFromPage(initial, initialQuery).imageModels || []);
  const [defaultModel, setDefaultModel] = useState(() => aiFromPage(initial, initialQuery).defaultModel || "");
  const [facts, setFacts] = useState<Record<string, AiModelFacts>>(() => aiFromPage(initial, initialQuery).facts || {});
  const [storage, setStorage] = useState<AiStorageFault | null>(
    () => aiFromPage(initial, initialQuery).storage || null,
  );
  /**
   * Takes the models that read images, what the listing says of each, the default one and what is wrong with the chats'
   * file from an AI meta the answer carried.
   */
  const takeMeta = useCallback(
    (ai: {
      imageModels?: string[];
      facts?: Record<string, AiModelFacts>;
      defaultModel?: string;
      storage?: AiStorageFault | null;
    }) => {
      if (ai.imageModels) setImageModels(ai.imageModels);
      if (ai.facts) setFacts(ai.facts);
      if (ai.defaultModel !== undefined) setDefaultModel(ai.defaultModel);
      if (ai.storage !== undefined) setStorage(ai.storage);
    },
    [],
  );
  const [transport, setTransport] = useState<Mode | null>(knownMode);
  useEffect(() => {
    void mode().then(setTransport);
  }, []);

  const [thread, setThreadState] = useState<AiThread | null>(() => initialThreadOf(initial));
  /**
   * The reasoning effort the next message asks for, "" for the model's default. Each thread keeps the one its messages
   * asked for, which shows again when the thread does; a new chat keeps the one last picked.
   */
  const [effort, setEffortState] = useState(() => initialThreadOf(initial)?.effort || "");
  const effortRef = useRef(effort);
  const setEffort = useCallback((e: string) => {
    effortRef.current = e;
    setEffortState(e);
  }, []);
  const shownId = thread?.id || "";
  const shownEffort = thread?.effort;
  // Only another thread shown brings its effort; the same thread's answers leave the one picked.
  useEffect(() => {
    if (shownId) setEffort(shownEffort || "");
  }, [shownId, setEffort]);
  const threadRef = useRef(thread);
  const setThread = useCallback((next: AiThread | null | ((prev: AiThread | null) => AiThread | null)) => {
    const value = typeof next === "function" ? next(threadRef.current) : next;
    threadRef.current = value;
    setThreadState(value);
  }, []);
  const [threads, setThreads] = useState<AiThreadSummary[]>(() => aiFromPage(initial, initialQuery).threads || []);
  /** The version of the AI meta the threads were last taken from; an answer leaves the meta out while it is current. */
  const metaVersionRef = useRef(initial.aiMeta?.version);
  const [live] = useState(() => {
    const shown = initialThreadOf(initial);
    return createLiveStream({ text: shown?.streamingText || "", status: shown?.statusText || "" });
  });
  const [busyActionId, setBusyActionId] = useState("");
  const [scrollForceSeq, setScrollForceSeq] = useState(0);
  /** An SSE stream of this page is open (a sent question, or a re-attached turn). */
  const [following, setFollowing] = useState(false);
  const streamAcRef = useRef<AbortController | null>(null);
  /** This document itself carries the running turn as <script> chunks until it finishes loading. */
  const [htmlStreaming, setHtmlStreaming] = useState(Boolean(initial.aiStreaming));
  const loadedAt = useRef(Date.now());

  const visible = (): boolean => hostRef.current.view === "ai" || dockOpenRef.current;

  const applyEvent = useCallback(
    (name: string, raw: unknown) => {
      if (!raw) return;
      const ev = { name, data: raw } as AiEvent;
      if (ev.name === "thread" && ev.data.thread) {
        const shown = ev.data.thread;
        setThread(shown);
        // Deltas go on from the text the running reply has so far.
        live.set({ text: shown.streamingText || "", status: shown.statusText || "" });
        hostRef.current.setUiParam("thread", shown.id);
      } else if (ev.name === "held") {
        const { messages: held } = ev.data;
        setThread((prev) => (prev ? { ...prev, held } : prev));
      } else if (ev.name === "status") {
        live.status(ev.data.text || "");
        const waiting = Boolean(ev.data.waiting);
        setThread((prev) => (prev && Boolean(prev.waiting) !== waiting ? { ...prev, waiting } : prev));
      } else if (ev.name === "delta" && ev.data.text) {
        live.append(ev.data.text);
      } else if (ev.name === "action") {
        // A card comes once when shown, and again each time the user's decision changes it.
        const card = ev.data;
        setThread((prev) =>
          prev?.items.some((x) => x.role === "action" && x.actionId === card.actionId)
            ? withCards(prev, [card])
            : { id: "", ...prev, items: [...(prev?.items || []), card] },
        );
      } else if (ev.name === "tool" || ev.name === "visual" || ev.name === "user" || ev.name === "notice") {
        const item = ev.data;
        setThread((prev) => ({ id: "", ...prev, items: [...(prev?.items || []), item] }));
      } else if (ev.name === "assistant_done") {
        const m = modelRef.current;
        const text = ev.data.text;
        // The finished message takes the live text's place in one paint.
        live.set({ text: "" });
        flushSync(() =>
          setThread((prev) => ({
            id: "",
            ...prev,
            items: [...(prev?.items || []), { role: "assistant", text, model: m, at: "" }],
          })),
        );
      } else if (ev.name === "error" && ev.data.message) {
        const message = ev.data.message;
        setThread((prev) => ({ id: "", items: [], ...prev, error: message }));
      } else if (ev.name === "done") {
        const { thread: shown, threads: list, storage: fault } = ev.data;
        live.set({ text: "", status: "" });
        flushSync(() => {
          if (shown) setThread(shown);
          if (list) setThreads(list);
          if (fault !== undefined) setStorage(fault);
          setHtmlStreaming(false);
          if (!visible()) setUnreadDone(true);
        });
        if (shown) hostRef.current.setUiParam("thread", shown.id);
      }
    },
    [live, setThread],
  );

  useLayoutEffect(() => {
    eventSink = applyEvent;
    for (const [name, data] of earlyEvents.splice(0)) applyEvent(name, data);
    return () => {
      if (eventSink === applyEvent) eventSink = null;
    };
  }, [applyEvent]);

  // A streamed document stops loading when its turn ends or its connection is cut.
  useEffect(() => {
    if (!htmlStreaming) return;
    const ended = () => setHtmlStreaming(false);
    if (document.readyState === "complete") ended();
    window.addEventListener("load", ended);
    return () => window.removeEventListener("load", ended);
  }, [htmlStreaming]);

  const markStopped = useCallback(() => {
    setThread((prev) => (prev ? { ...prev, running: false } : prev));
    live.set({ text: "", status: "" });
  }, [live, setThread]);

  const dropStream = useCallback(() => {
    streamAcRef.current?.abort();
    streamAcRef.current = null;
    setFollowing(false);
  }, []);

  /** Runs `first` and, while the turn goes on after a cut connection, re-attaches to it. */
  const runStream = useCallback(
    async (first: (signal: AbortSignal) => Promise<boolean>) => {
      streamAcRef.current?.abort();
      const ac = new AbortController();
      streamAcRef.current = ac;
      setFollowing(true);
      try {
        let done = await first(ac.signal);
        for (let attempt = 1; !done && !ac.signal.aborted && attempt <= REATTACH_TRIES; attempt++) {
          const id = threadRef.current?.id;
          if (!id) break;
          await sleep(Math.min(800 * attempt, 4000));
          if (ac.signal.aborted) break;
          try {
            done = await stream("ai-chat", { thread: id }, { signal: ac.signal }, applyEvent);
          } catch (e) {
            if (e instanceof HttpError) {
              if (e.status === 404) markStopped();
              break;
            }
            if ((e as { name?: string }).name === "AbortError") break;
          }
        }
        if (!done && !ac.signal.aborted && threadRef.current?.running) {
          hostRef.current.toast(
            t("Lost the connection to the service; the reply goes on there. Reopen the chat to see it."),
          );
        }
      } finally {
        if (streamAcRef.current === ac) {
          streamAcRef.current = null;
          setFollowing(false);
        }
      }
    },
    [applyEvent, markStopped],
  );

  /** Loads models, threads and, with an id, that thread (fetch mode; the page state has them otherwise). */
  const load = useCallback(
    async (threadId?: string): Promise<string> => {
      if ((await mode()) !== "fetch") return modelRef.current;
      if (!threadId && modelRef.current && modelsRef.current.length) return modelRef.current;
      try {
        const ls = hostRef.current.listsVersion();
        const av = metaVersionRef.current;
        const next = await call<PageOf<"ai">>("json", { view: "ai", thread: threadId, ls, av });
        const d = next.data;
        if (!d) return modelRef.current;
        const meta = next.aiMeta;
        const list = meta ? meta.models : modelsRef.current;
        if (meta) {
          if (list.length) setModels(list);
          takeMeta({
            imageModels: meta.imageModels || [],
            facts: meta.facts || {},
            defaultModel: meta.model,
            storage: meta.storage || null,
          });
          setThreads(meta.threads);
          metaVersionRef.current = meta.version;
        }
        if (threadId && d.activeThread) {
          setThread(d.activeThread);
          live.set({ text: d.activeThread.streamingText || "", status: d.activeThread.statusText || "" });
        }
        const current = modelRef.current;
        const picked = current && (!list.length || list.includes(current)) ? current : d.model || list[0] || "";
        if (picked && picked !== current) setModel(picked);
        return picked;
      } catch (e) {
        const text = failureMessage(e);
        if (text) hostRef.current.toast(text);
        return modelRef.current;
      }
    },
    [live, setModel, setModels, setThread, takeMeta],
  );

  /**
   * Navigation-mode address of the page with `changes`, the dock staying open on a data view. It carries no
   * token, which would stay in the address; an operation for the service to run goes through navOp.
   */
  const navTarget = useCallback((changes: UrlChanges): string => {
    const h = hostRef.current;
    return h.hrefFor({ ...(h.view !== "ai" ? { coai: 1 } : {}), ...changes });
  }, []);

  /** Navigation target of an operation the service runs from the address, which it runs only with the page's token. */
  const navOp = useCallback(
    (changes: UrlChanges): string => navTarget({ ...changes, token: pageToken() }),
    [navTarget],
  );

  /** Resolves once the service took the last message sent: one sent right after it goes to the same thread. */
  const takenRef = useRef<Promise<void>>(Promise.resolve());

  /**
   * Sends a message, which the shown thread's running turn takes in if one runs; `fresh` starts a new thread instead.
   * Resolves false when nothing was sent.
   */
  const send = useCallback(
    async (raw: string, fresh = false, images: readonly PendingImage[] = []): Promise<boolean> => {
      const text = String(raw || "").trim();
      if (!text && !images.length) return false;
      const h = hostRef.current;
      const transport = await mode();
      let m = modelRef.current;
      if (!m && transport === "fetch") m = await load();
      if (!m) {
        h.toast(t("Please select a model first"));
        return false;
      }
      const onDataView = h.view !== "ai";
      const vision = onDataView && shareVisionRef.current;
      if (transport === "navigate" && images.length) {
        h.toast(t("Images can't be attached here: this page reaches the Insights service by page loads only"));
        return false;
      }
      if (transport === "navigate") {
        if (text.length > NAV_ASK_MAX)
          h.toast(
            t("Messages in remote mode are limited to {n} characters; truncated automatically", { n: NAV_ASK_MAX }),
          );
        h.navigate(
          navOp({
            run: 1,
            ask: text.slice(0, NAV_ASK_MAX),
            am: m,
            ae: effortRef.current || "default",
            thread: fresh ? null : threadRef.current?.id || null,
            shareVision: onDataView && !vision ? "0" : null,
            showPacket: null,
          }),
        );
        return true;
      }
      const earlier = takenRef.current;
      let taken = (): void => {};
      takenRef.current = new Promise((resolve) => {
        taken = resolve;
      });
      await earlier;
      const before = fresh ? null : threadRef.current;
      for (const img of images) seedImage(img);
      const refs = images.map(({ id, name, type, bytes, w, h: height }) => ({ id, name, type, bytes, w, h: height }));
      const item: AiUserItem = { role: "user", text, at: "", ...(refs.length ? { images: refs } : {}) };
      if (before?.running) setThread({ ...before, held: [...(before.held || []), item] });
      else {
        setThread(
          before
            ? { ...before, running: true, waiting: false, error: "", items: [...(before.items || []), item] }
            : { id: "", title: text.slice(0, 24), model: m, running: true, error: "", items: [item] },
        );
        live.set({ text: "", status: t("Connecting to {model}…", { model: m }) });
      }
      setScrollForceSeq((n) => n + 1);
      try {
        const viewport = vision ? h.viewport() : "";
        await runStream((signal) =>
          stream(
            "ai-chat",
            h.scopeParams(),
            {
              signal,
              body: {
                thread: before?.id || "",
                am: m,
                ae: effortRef.current || "default",
                ask: text,
                coView: h.view,
                shareVision: vision,
                ...(viewport ? { viewport } : {}),
                ...(images.length
                  ? { images: images.map(({ id, name, data, w, h: height }) => ({ id, name, data, w, h: height })) }
                  : {}),
              },
            },
            (name, data) => {
              taken();
              applyEvent(name, data);
            },
          ),
        );
      } catch (e) {
        // A stream this page dropped, as for the next message sent while the turn runs, failed nothing.
        if ((e as { name?: string }).name === "AbortError") return true;
        setThread(before);
        live.set({ status: "" });
        const message = failureMessage(e);
        if (message) h.toast(t("Failed to send: {message}", { message }));
        return false;
      } finally {
        taken();
      }
      return true;
    },
    [applyEvent, live, load, navOp, runStream, setThread],
  );

  const stop = useCallback(async () => {
    const id = threadRef.current?.id || "";
    if ((await mode()) === "navigate") {
      hostRef.current.navigate(navOp({ stop: 1, thread: id || null }));
      return;
    }
    if (!id) {
      dropStream();
      markStopped();
      return;
    }
    live.set({ status: t("Stopping…") });
    // The turn's own `done` ends the stream; drop it anyway if that does not come soon. A card that executes keeps
    // the turn going until its outcome is in, so the stream is kept while one does, and a message sent after this
    // stop, here or in another tab, is answered on it once that card has run.
    const ac = streamAcRef.current;
    const asked = (): number => {
      const shown = threadRef.current;
      return shown ? shown.items.filter((x) => x.role === "user").length + (shown.held?.length || 0) : 0;
    };
    const askedAtStop = asked();
    const giveUp = (): void => {
      if (!ac || streamAcRef.current !== ac || asked() > askedAtStop) return;
      if (
        threadRef.current?.items.some((x) => x.role === "action" && (x.status === "running" || x.status === "queued"))
      ) {
        window.setTimeout(giveUp, 3000);
        return;
      }
      dropStream();
      markStopped();
    };
    window.setTimeout(giveUp, 3000);
    try {
      await call("ai-stop", { thread: id });
    } catch (e) {
      const message = failureMessage(e);
      if (message) hostRef.current.toast(message);
    }
  }, [dropStream, live, markStopped, navOp]);

  const clearThread = useCallback(() => {
    dropStream();
    setThread(null);
    live.set({ text: "", status: "" });
    hostRef.current.setUiParam("thread", "");
  }, [dropStream, live, setThread]);

  const applyResult = useCallback(
    (out: { thread?: AiThread | null; threads?: AiThreadSummary[] }, decided?: readonly AiItem[]) => {
      const next = out.thread;
      // A turn this page follows goes on as the answer travels; its stream has what came since, so only the
      // cards the answer decided are taken.
      if (next && streamAcRef.current && threadRef.current?.id === next.id)
        setThread((prev) => withCards(prev, decided || next.items));
      else if (next) setThread(next);
      if (Array.isArray(out.threads)) setThreads(out.threads);
    },
    [setThread],
  );

  const resolveAction = useCallback(
    async (actionId: string, approve: boolean) => {
      const id = threadRef.current?.id || "";
      if (!id || !actionId) return;
      if ((await mode()) === "navigate") {
        hostRef.current.navigate(navOp({ doAction: actionId, approve: approve ? 1 : 0, thread: id }));
        return;
      }
      setBusyActionId(actionId);
      try {
        const out = await call<{ thread?: AiThread; threads?: AiThreadSummary[]; item?: AiActionItem }>(
          "ai-action",
          {},
          { body: { thread: id, actionId, approve: approve ? "1" : "0" } },
        );
        applyResult(out, out.item ? [out.item] : []);
        // The card's state as the service has it, which another tab or the page's batch may have set first.
        const status = out.item?.status;
        const applied = status === "done";
        let note = t("Action execution failed");
        if (applied) note = t("Action executed and applied");
        else if (status === "pending" && out.item?.change?.blocked) note = out.item.change.blocked;
        else if (status === "pending" && out.item?.stale)
          note = t("magpie changed since this was planned, so nothing ran: check the new values and confirm again");
        else if (status === "running" || status === "queued") note = t("This action is already being executed");
        else if (status === "canceled") note = t("Action canceled");
        hostRef.current.toast(note);
        if (applied && hostRef.current.view !== "ai") hostRef.current.refreshData();
      } catch (e) {
        const message = failureMessage(e);
        if (message) hostRef.current.toast(t("Execution failed: {message}", { message }));
      } finally {
        setBusyActionId("");
      }
    },
    [applyResult, navTarget],
  );

  const resolveBatch = useCallback(
    async (approve: boolean) => {
      const id = threadRef.current?.id || "";
      if (!id) return;
      if ((await mode()) === "navigate") {
        hostRef.current.navigate(navOp({ batchAction: approve ? "approve" : "reject", thread: id }));
        return;
      }
      setBusyActionId("__batch__");
      try {
        const out = await call<{
          thread?: AiThread;
          threads?: AiThreadSummary[];
          ok: number;
          failed: number;
          canceled: number;
          stale?: number;
          skipped?: number;
          count: number;
        }>("ai-batch-action", {}, { body: { thread: id, approve: approve ? "1" : "0" } });
        applyResult(out);
        let note = t("Executed: {ok}", { ok: out.ok });
        if (!approve) note = t("Actions canceled: {n}", { n: out.count });
        else if (out.canceled)
          note = t("Executed: {ok}, failed: {failed}, canceled: {canceled}", {
            ok: out.ok,
            failed: out.failed,
            canceled: out.canceled,
          });
        else if (out.failed) note = t("Executed: {ok}, failed: {failed}", { ok: out.ok, failed: out.failed });
        const notes = [note];
        if (approve && out.stale)
          notes.push(t("{n} changed in magpie since planning: confirm them again", { n: out.stale }));
        if (approve && out.skipped)
          notes.push(t("{n} high-risk left for you to decide one by one", { n: out.skipped }));
        hostRef.current.toast(notes.join(" · "));
        if (approve && out.ok > 0 && hostRef.current.view !== "ai") hostRef.current.refreshData();
      } catch (e) {
        const message = failureMessage(e);
        if (message) hostRef.current.toast(t("Batch action failed: {message}", { message }));
      } finally {
        setBusyActionId("");
      }
    },
    [applyResult, navTarget],
  );

  const undo = useCallback(
    async (actionId: string) => {
      const id = threadRef.current?.id || "";
      if (!id || !actionId) return;
      if ((await mode()) === "navigate") {
        hostRef.current.navigate(navOp({ undoAction: actionId, thread: id }));
        return;
      }
      setBusyActionId(actionId);
      try {
        const out = await call<{ thread?: AiThread; threads?: AiThreadSummary[]; item?: AiActionItem }>(
          "ai-undo",
          {},
          { body: { thread: id, actionId } },
        );
        applyResult(out);
        hostRef.current.toast(t("An undo card was added: confirm it to undo the change"));
      } catch (e) {
        const message = failureMessage(e);
        if (message) hostRef.current.toast(t("Undo failed: {message}", { message }));
      } finally {
        setBusyActionId("");
      }
    },
    [applyResult, navOp],
  );

  /** Starts a turn of the shown thread that no message asks for; the page follows it as it follows a reply. */
  const startTurn = useCallback(
    async (op: "compact" | "continue", params: Record<string, string> = {}) => {
      const id = threadRef.current?.id || "";
      if (!id) return;
      if ((await mode()) === "navigate") {
        hostRef.current.navigate(navOp({ [op]: 1, thread: id, ...params }));
        return;
      }
      try {
        const asked = { thread: id, ...params };
        applyResult(await call<{ thread?: AiThread; threads?: AiThreadSummary[] }>(`ai-${op}`, asked));
      } catch (e) {
        const message = failureMessage(e);
        if (message) hostRef.current.toast(message);
      }
    },
    [applyResult, navOp],
  );

  /** Compacts the shown thread's history now. */
  const compact = useCallback(() => startTurn("compact"), [startTurn]);

  /** Goes on where a stop or a failure ended the last turn, on the model and effort now picked. */
  const resume = useCallback(
    () => startTurn("continue", { am: modelRef.current, ae: effortRef.current || "default" }),
    [startTurn],
  );

  // Follows the shown thread while its turn runs, unless this page already receives it.
  useEffect(() => {
    const id = thread?.id;
    if (!id || !thread?.running || following || htmlStreaming) return;
    if (view !== "ai" && !dockOpen) return;
    let cancelled = false;
    let timer = 0;
    void mode().then((transport) => {
      if (cancelled) return;
      if (transport === "fetch") {
        void runStream((signal) => stream("ai-chat", { thread: id }, { signal }, applyEvent)).catch((e) => {
          if (e instanceof HttpError && e.status === 404) markStopped();
        });
        return;
      }
      timer = window.setTimeout(
        () => hostRef.current.navigate(navTarget({ thread: id })),
        Math.max(0, RELOAD_FOLLOW_MS - (Date.now() - loadedAt.current)),
      );
    });
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    thread?.id,
    thread?.running,
    following,
    htmlStreaming,
    view,
    dockOpen,
    applyEvent,
    markStopped,
    navTarget,
    runStream,
  ]);

  useEffect(() => () => streamAcRef.current?.abort(), []);

  /** Takes models, threads and the AI view's thread from a newly shown page state. */
  const syncFromPage = useCallback(
    (next: PageState, nextQuery: URLSearchParams) => {
      const ai = aiFromPage(next, nextQuery);
      const list = ai.models;
      if (list.length) setModels(list);
      takeMeta(ai);
      if (ai.model && (!modelRef.current || (list.length && !list.includes(modelRef.current)))) setModel(ai.model);
      const takeThreads = (): void => {
        if (!ai.threads) return;
        setThreads(ai.threads);
        metaVersionRef.current = ai.version;
      };
      if (next.view !== "ai" || !next.data) {
        if (!streamAcRef.current) takeThreads();
        return;
      }
      const shown: AiThread | null = next.data.activeThread || null;
      const switching = Boolean(shown?.id && threadRef.current?.id && shown.id !== threadRef.current.id);
      // The old thread's turn keeps running on the service; this page just stops following it.
      if (switching) dropStream();
      if (!streamAcRef.current || switching) {
        setThread(shown);
        takeThreads();
        live.set({ text: shown?.streamingText || "", status: shown?.statusText || "" });
      }
    },
    [dropStream, live, setModel, setModels, setThread, takeMeta],
  );

  const openDock = useCallback(() => {
    setDockOpen(true);
    setUnreadDone(false);
    void load();
  }, [load]);

  /** A prompt put in the dock's input without sending it; `seq` tells the same prompt put again apart. */
  const [prompt, setPrompt] = useState<{ text: string; seq: number } | null>(null);
  const fillPrompt = useCallback(
    (text: string) => {
      openDock();
      setPrompt((prev) => ({ text, seq: (prev?.seq ?? 0) + 1 }));
    },
    [openDock],
  );

  const closeDock = useCallback(() => {
    setDockOpen(false);
    hostRef.current.setUiParam("coai", "");
  }, []);

  const newThread = useCallback(() => {
    setUnreadDone(false);
    clearThread();
  }, [clearThread]);

  /** Switches the dock to another thread. */
  const pickThread = useCallback(
    async (id: string) => {
      if ((await mode()) === "navigate") {
        hostRef.current.navigate(hostRef.current.hrefFor({ coai: 1, thread: id }), true);
        return;
      }
      dropStream();
      await load(id);
    },
    [dropStream, load],
  );

  /**
   * Threads deleted on this page, which no list shows again unless restored: a list the service sent before the
   * delete still names them.
   */
  const [gone, setGone] = useState<string[]>([]);

  /** Asks the service to delete a thread; a refusal puts it back in the lists and says why. */
  const deleteNow = useCallback(async (id: string): Promise<boolean> => {
    try {
      const out = await call<{ threads?: AiThreadSummary[] }>("ai-delete", { thread: id });
      if (Array.isArray(out.threads)) setThreads(out.threads);
      return true;
    } catch (e) {
      setGone((prev) => prev.filter((x) => x !== id));
      const message = failureMessage(e);
      if (message) hostRef.current.toast(t("Failed to delete: {message}", { message }));
      return false;
    }
  }, []);

  /** Asks the service to restore a thread it deleted moments ago, and shows it again if it was shown. */
  const undoDelete = useCallback(
    async (id: string, shown: boolean, deleted: Promise<boolean>) => {
      // The service restores only a thread it has deleted, so a delete still on its way is waited for.
      if (!(await deleted)) return;
      try {
        const out = await call<{ threads?: AiThreadSummary[] }>("ai-restore", { thread: id });
        if (Array.isArray(out.threads)) setThreads(out.threads);
      } catch (e) {
        const message = failureMessage(e);
        if (message) hostRef.current.toast(t("Failed to restore: {message}", { message }));
        return;
      }
      setGone((prev) => prev.filter((x) => x !== id));
      hostRef.current.toast(t("Chat restored"));
      // The thread comes back on screen unless another one was opened or started meanwhile.
      if (!shown || threadRef.current?.id || threadRef.current?.items.length) return;
      if (hostRef.current.view === "ai") hostRef.current.openThread(id);
      else void pickThread(id);
    },
    [pickThread],
  );

  /** Deletes a thread at once, and offers Undo while the service keeps it to restore. */
  const remove = useCallback(
    async (id: string) => {
      if (!id) return;
      if ((await mode()) === "navigate") {
        const current = threadRef.current?.id;
        hostRef.current.navigate(navOp({ delThread: id, thread: current === id ? null : current || null }));
        return;
      }
      const shown = threadRef.current?.id === id;
      if (shown) clearThread();
      setGone((prev) => [...prev, id]);
      const deleted = deleteNow(id);
      hostRef.current.toast(
        t("Chat deleted"),
        { label: t("Undo"), run: () => void undoDelete(id, shown, deleted) },
        AI_UNDO_DELETE_MS,
      );
    },
    [clearThread, deleteNow, navOp, undoDelete],
  );

  const shownThreads = useMemo(() => threads.filter((x) => !gone.includes(x.id)), [threads, gone]);

  const pickModel = useCallback(
    (m: string) => {
      setModel(m);
      hostRef.current.setUiParam("am", m);
    },
    [setModel],
  );

  /** Picks the reasoning effort the next message asks for; "" for the model's default. */
  const pickEffort = useCallback((e: string) => setEffort(e), [setEffort]);

  /** A question about something on a data view: a new thread in the dock, with the view shared. */
  const askAbout = useCallback(
    async (prompt: string) => {
      const text = String(prompt || "").trim();
      if (!text) return;
      if ((await mode()) === "fetch") {
        clearThread();
        setDockOpen(true);
        setShareVision(true);
        shareVisionRef.current = true;
        await load();
      }
      await send(text, true);
    },
    [clearThread, load, send],
  );

  const actions: AiBridgeActions = useMemo(
    () => ({
      send: (text, images) => send(text, false, images),
      switchModel: (m) => pickModel(m),
      stop: () => void stop(),
      resume: () => void resume(),
      approveAction: (id, approve) => void resolveAction(id, approve),
      batchAction: (approve) => void resolveBatch(approve),
      undoAction: (id) => void undo(id),
      verifyAction: (title) =>
        void send(t('Please verify whether "{title}", which was just executed, took effect as expected.', { title })),
      checkAction: (title) =>
        void send(
          t('The service restarted while "{title}" was running. Please check whether it took effect.', { title }),
        ),
      copyText: (text, btn, what) => hostRef.current.copyText(text, btn, what),
      closePacket: () => hostRef.current.closePacket(),
      clearScope: () => hostRef.current.clearScope(),
      openModelPicker: (btn) => hostRef.current.openModelPicker(btn),
      openEffortPicker: (btn) => hostRef.current.openEffortPicker(btn),
      openContextMenu: (btn) => hostRef.current.openContextMenu(btn),
      compact: () => void compact(),
    }),
    [send, pickModel, stop, resume, resolveAction, resolveBatch, undo, compact],
  );

  return {
    canAttach: transport === "fetch",
    imageModels,
    imageModel: imageModelOf(imageModels, defaultModel),
    facts,
    dockOpen,
    setDockOpen,
    openDock,
    closeDock,
    shareVision,
    toggleVision: useCallback(() => setShareVision((v) => !v), []),
    unreadDone,
    model,
    models,
    pickModel,
    effort,
    pickEffort,
    thread,
    threads: shownThreads,
    gone,
    storage,
    live,
    busyActionId,
    scrollForceSeq,
    running: Boolean(thread?.running || following),
    actions,
    load,
    newThread,
    clearThread,
    pickThread,
    remove,
    askAbout,
    prompt,
    fillPrompt,
    syncFromPage,
  };
}
