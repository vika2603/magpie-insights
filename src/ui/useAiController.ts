// The AI assistant's state and actions, shared by the full AI view and the dock on data views. The events of a running
// turn come from turnFollower.ts and change the shown thread as aiThreadState.ts has it.
import { type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { AI_UNDO_DELETE_MS } from "../shared/constants";
import { t } from "../shared/i18n";
import type {
  AiActionItem,
  AiEvent,
  AiItem,
  AiModelFacts,
  AiStorageFault,
  AiThreadSummary,
  AiThreadView,
  AiUserItem,
  ChangeTraffic,
  PageOf,
  PageState,
  ViewLink,
} from "../shared/types";
import { createDraft } from "./aiDraft";
import { type PendingImage, seedImage } from "./aiImages";
import { createLiveStream, liveOf } from "./aiLive";
import { afterEvent, withCards, withSending } from "./aiThreadState";
import type { ToastAction } from "./components/Primitives";
import { call, failureMessage, knownMode, type Mode, mode, pageToken } from "./transport";
import { createTurnFollower } from "./turnFollower";
import type { AiBridgeActions } from "./types";
import type { UrlChanges } from "./urlState";

/** A question sent by navigation travels in the URL. */
const NAV_ASK_MAX = 1500;

/** A chat messages go to: another object each time the page turns to another one. */
interface Chat {
  /** Empty until the service has its first message. */
  id: string;
  /** Settles once the service answered what was last asked of the chat. */
  last: Promise<unknown>;
}

const chatOf = (id = ""): Chat => ({ id, last: Promise.resolve() });

/** Asks the service something of a chat once it answered what was asked before, so it hears all in that order. */
function inTurn<T>(chat: Chat, ask: () => Promise<T>): Promise<T> {
  const answer = chat.last.then(ask);
  chat.last = answer.catch(() => {});
  return answer;
}

/** A state whose newest value is also at hand in a ref, for what runs between renders. */
function useLatest<T>(initial: () => T): [value: T, set: (next: T | ((prev: T) => T)) => void, ref: RefObject<T>] {
  const [value, setValue] = useState(initial);
  const ref = useRef(value);
  const set = useCallback((next: T | ((prev: T) => T)) => {
    const now = next instanceof Function ? next(ref.current) : next;
    ref.current = now;
    setValue(() => now);
  }, []);
  return [value, set, ref];
}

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
  openView(link: ViewLink): void;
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

function initialThreadOf(state: PageState): AiThreadView | null {
  return (state.view === "ai" ? state.data?.activeThread : state.coAiThread) || null;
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

  const [model, setModel, modelRef] = useLatest(() => aiFromPage(initial, initialQuery).model);
  const [models, setModels, modelsRef] = useLatest(() => aiFromPage(initial, initialQuery).models);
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

  /** The shown thread as the service has it. */
  const [thread, setThread, threadRef] = useLatest(() => initialThreadOf(initial));
  /** The chat the page is at, which the shown thread is of. */
  const [chat, setChat, chatRef] = useLatest(() => chatOf(initialThreadOf(initial)?.id));
  /** Messages on their way to the service, each with the chat it was written in. */
  const [sending, setSending, sendingRef] = useLatest<{ chat: Chat; item: AiUserItem }[]>(() => []);
  const shownThread = useMemo(() => {
    const items = sending.filter((x) => x.chat === chat).map((x) => x.item);
    return withSending(thread, items, model);
  }, [thread, sending, chat, model]);
  /**
   * The reasoning effort the next message asks for, "" for the model's default. Each thread keeps the one its messages
   * asked for, which shows again when the thread does; a new chat keeps the one last picked.
   */
  const [effort, setEffort, effortRef] = useLatest(() => initialThreadOf(initial)?.effort || "");
  const shownId = thread?.id || "";
  const shownEffort = thread?.effort;
  // Only another thread shown brings its effort; the same thread's answers leave the one picked.
  useEffect(() => {
    if (shownId) setEffort(shownEffort || "");
  }, [shownId, setEffort]);
  const [threads, setThreads] = useState<AiThreadSummary[]>(() => aiFromPage(initial, initialQuery).threads || []);
  /** The version of the AI meta the threads were last taken from; an answer leaves the meta out while it is current. */
  const metaVersionRef = useRef(initial.aiMeta?.version);
  const [live] = useState(() => createLiveStream(liveOf(initialThreadOf(initial))));
  const [draft] = useState(createDraft);
  const [busyActionId, setBusyActionId] = useState("");
  const [scrollForceSeq, setScrollForceSeq] = useState(0);

  const visible = (): boolean => hostRef.current.view === "ai" || dockOpenRef.current;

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

  // All of this reads refs and stable setters, so the first render's functions serve for the page's life.
  const [follower] = useState(() =>
    createTurnFollower({
      onEvent: (ev) => onEvent(ev),
      onGone: () => {
        setThread((prev) => prev && { ...prev, running: false });
        live.set({ text: "", status: "" });
      },
      onSilence: () => live.status(t("The connection to the service broke off; trying again…")),
      reload: (id) => hostRef.current.navigate(navTarget({ thread: id })),
    }),
  );

  /** The thread last asked for, whose answer alone is shown. */
  const wantedRef = useRef("");

  /** Whether the shown chat's running turn or a message on its way brings newer news of it than an answer has. */
  const awaitsNews = useCallback(
    () => follower.active() || sendingRef.current.some((x) => x.chat === chatRef.current),
    [chatRef, follower, sendingRef],
  );

  /** Whether the page knows its chat better than an answer that tells of it, which a turn's end may have overtaken. */
  const knowsBetter = useCallback(
    (next: AiThreadView | null): boolean => {
      if (next && next.id !== chatRef.current.id) return false;
      const shown = threadRef.current;
      return awaitsNews() || Boolean(next && shown && next.updatedAt < shown.updatedAt);
    },
    [awaitsNews, chatRef, threadRef],
  );

  /** Shows a thread as the service has it, or a new chat. The turn of a chat the page leaves goes on, unfollowed. */
  const show = useCallback(
    (next: AiThreadView | null) => {
      if (!next || next.id !== chatRef.current.id) {
        follower.leave();
        wantedRef.current = "";
        setChat(chatOf(next?.id));
      }
      setThread(next);
      live.set(liveOf(next));
    },
    [chatRef, follower, live, setChat, setThread],
  );

  const onEvent = useCallback(
    (ev: AiEvent) => {
      switch (ev.name) {
        case "thread":
          if (!ev.data.thread) return;
          show(ev.data.thread);
          hostRef.current.setUiParam("thread", ev.data.thread.id);
          return;
        case "delta":
          live.append(ev.data.text);
          return;
        case "thinking":
          live.think(ev.data.text);
          return;
        case "assistant_done":
          // The finished message takes the live text's place in one paint.
          live.set({ text: "" });
          flushSync(() => setThread((prev) => afterEvent(prev, ev)));
          return;
        case "done": {
          const { thread: ended, threads: list, storage: fault } = ev.data;
          live.set(liveOf(null));
          flushSync(() => {
            if (ended) setThread(ended);
            setThreads(list);
            setStorage(fault);
            if (!visible()) setUnreadDone(true);
          });
          return;
        }
        case "status":
          live.status(ev.data.text);
      }
      setThread((prev) => afterEvent(prev, ev));
    },
    [live, setThread, show],
  );

  useLayoutEffect(() => {
    if (initial.aiStreaming) follower.readDocument(chatRef.current.id);
    return follower.leave;
  }, []);

  // Follows the shown thread while its turn runs.
  useEffect(() => {
    if (thread?.id && thread.running && (view === "ai" || dockOpen)) follower.follow(thread.id);
  }, [thread?.id, thread?.running, view, dockOpen, follower]);

  /** Loads models, threads and, with an id, that thread (fetch mode; the page state has them otherwise). */
  const load = useCallback(
    async (threadId = ""): Promise<string> => {
      if ((await mode()) !== "fetch") return modelRef.current;
      if (!threadId && modelRef.current && modelsRef.current.length) return modelRef.current;
      if (threadId) wantedRef.current = threadId;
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
        if (d.activeThread && d.activeThread.id === wantedRef.current) {
          if (!knowsBetter(d.activeThread)) show(d.activeThread);
          hostRef.current.setUiParam("thread", threadId);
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
    [knowsBetter, modelRef, modelsRef, setModel, setModels, show, takeMeta],
  );

  /** Sends a message to a chat, whose running turn takes it in if one runs. Resolves false when it was not sent. */
  const send = useCallback(
    async (raw: string, images: readonly PendingImage[] = [], to = chatRef.current): Promise<boolean> => {
      const text = String(raw || "").trim();
      if (!text && !images.length) return false;
      const h = hostRef.current;
      const transport = await mode();
      const m = modelRef.current || (transport === "fetch" ? await load() : "");
      if (!m) {
        h.toast(t("Please select a model first"));
        return false;
      }
      const onDataView = h.view !== "ai";
      const vision = onDataView && shareVisionRef.current;
      const ae = effortRef.current || "default";
      if (transport === "navigate") {
        if (images.length) {
          h.toast(t("Images can't be attached here: this page reaches the Insights service by page loads only"));
          return false;
        }
        if (text.length > NAV_ASK_MAX)
          h.toast(
            t("Messages in remote mode are limited to {n} characters; truncated automatically", { n: NAV_ASK_MAX }),
          );
        h.navigate(
          navOp({
            run: 1,
            ask: text.slice(0, NAV_ASK_MAX),
            am: m,
            ae,
            thread: to.id || null,
            shareVision: onDataView && !vision ? "0" : null,
            showPacket: null,
          }),
        );
        return true;
      }
      for (const img of images) seedImage(img);
      const refs = images.map(({ id, name, type, bytes, w, h: height }) => ({ id, name, type, bytes, w, h: height }));
      const viewport = vision ? h.viewport() : "";
      const params = h.scopeParams();
      const body = {
        am: m,
        ae,
        ask: text,
        coView: h.view,
        shareVision: vision,
        ...(viewport ? { viewport } : {}),
        ...(images.length
          ? { images: images.map(({ id, name, data, w, h: height }) => ({ id, name, data, w, h: height })) }
          : {}),
      };

      const item: AiUserItem = { role: "user", text, at: "", ...(refs.length ? { images: refs } : {}) };
      const message = { chat: to, item };
      const arrived = (): void => setSending((prev) => prev.filter((x) => x !== message));
      const shown = (): boolean => chatRef.current === to;
      if (shown() && !threadRef.current?.running)
        live.set({ text: "", status: t("Connecting to {model}…", { model: m }) });
      setSending((prev) => [...prev, message]);
      setScrollForceSeq((n) => n + 1);
      try {
        await inTurn(to, () =>
          follower.send(params, { ...body, thread: to.id }, (id) => {
            to.id = id;
            arrived();
            return shown();
          }),
        );
        return true;
      } catch (e) {
        arrived();
        const why = failureMessage(e);
        if (why) h.toast(t("Failed to send: {message}", { message: why }));
        return false;
      }
    },
    [chatRef, effortRef, follower, live, load, modelRef, navOp, setSending, threadRef],
  );

  /** Stops the shown chat's turn, and with it the messages sent before, those still on their way included. */
  const stop = useCallback(async () => {
    const at = chatRef.current;
    if ((await mode()) === "navigate") {
      hostRef.current.navigate(navOp({ stop: 1, thread: at.id || null }));
      return;
    }
    live.set({ status: t("Stopping…") });
    try {
      await inTurn(at, async () => {
        if (at.id) await call("ai-stop", { thread: at.id });
      });
    } catch (e) {
      const message = failureMessage(e);
      if (message) hostRef.current.toast(message);
      if (chatRef.current === at) live.set({ status: "" });
    }
  }, [chatRef, live, navOp]);

  /** Shows a new chat, and gives it. */
  const clearThread = useCallback((): Chat => {
    show(null);
    hostRef.current.setUiParam("thread", "");
    return chatRef.current;
  }, [chatRef, show]);

  /** Takes an answer about a chat: its thread while the page is still at that chat, and the list. */
  const applyResult = useCallback(
    (out: { thread?: AiThreadView | null; threads?: AiThreadSummary[] }, decided?: readonly AiItem[]) => {
      const next = out.thread;
      if (next && next.id === chatRef.current.id) {
        // A turn goes on as the answer travels, and its events have what came since: only the cards the answer
        // decided are taken.
        if (awaitsNews()) setThread((prev) => withCards(prev, decided || next.items));
        else if (!knowsBetter(next)) show(next);
      }
      if (Array.isArray(out.threads)) setThreads(out.threads);
    },
    [awaitsNews, chatRef, knowsBetter, setThread, show],
  );

  const resolveAction = useCallback(
    async (actionId: string, approve: boolean, typed = "") => {
      const { id } = chatRef.current;
      if (!id || !actionId) return;
      if ((await mode()) === "navigate") {
        if (typed) {
          hostRef.current.toast(
            t("A key can't be sent from here: this page reaches the Insights service by page loads only"),
          );
          return;
        }
        hostRef.current.navigate(navOp({ doAction: actionId, approve: approve ? 1 : 0, thread: id }));
        return;
      }
      setBusyActionId(actionId);
      try {
        const out = await call<{ thread?: AiThreadView; threads?: AiThreadSummary[]; item?: AiActionItem }>(
          "ai-action",
          {},
          { body: { thread: id, actionId, approve: approve ? "1" : "0", ...(typed ? { typed } : {}) } },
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
    [applyResult, chatRef, navOp],
  );

  const resolveBatch = useCallback(
    async (approve: boolean) => {
      const { id } = chatRef.current;
      if (!id) return;
      if ((await mode()) === "navigate") {
        hostRef.current.navigate(navOp({ batchAction: approve ? "approve" : "reject", thread: id }));
        return;
      }
      setBusyActionId("__batch__");
      try {
        const out = await call<{
          thread?: AiThreadView;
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
    [applyResult, chatRef, navOp],
  );

  const undo = useCallback(
    async (actionId: string) => {
      const { id } = chatRef.current;
      if (!id || !actionId) return;
      if ((await mode()) === "navigate") {
        hostRef.current.navigate(navOp({ undoAction: actionId, thread: id }));
        return;
      }
      setBusyActionId(actionId);
      try {
        const out = await call<{ thread?: AiThreadView; threads?: AiThreadSummary[]; item?: AiActionItem }>(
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
    [applyResult, chatRef, navOp],
  );

  const copyKey = useCallback(
    async (actionId: string, btn: HTMLElement) => {
      const { id } = chatRef.current;
      if ((await mode()) === "navigate") {
        hostRef.current.toast(
          t("The key can't be copied here: this page reaches the Insights service by page loads only"),
        );
        return;
      }
      try {
        const { key } = await call<{ key: string }>("ai-key", {}, { body: { thread: id, actionId } });
        hostRef.current.copyText(key, btn, t("The key"));
      } catch (e) {
        const message = failureMessage(e);
        if (message) hostRef.current.toast(message);
      }
    },
    [chatRef],
  );

  const actionTraffic = useCallback(
    async (actionId: string): Promise<ChangeTraffic | null> => {
      if ((await mode()) === "navigate") return null;
      const asked = { thread: chatRef.current.id, actionId };
      return (await call<{ traffic: ChangeTraffic | null }>("ai-outcome", asked).catch(() => null))?.traffic ?? null;
    },
    [chatRef],
  );

  /** Starts a turn of the shown thread that no message asks for; the page follows it as it follows a reply. */
  const startTurn = useCallback(
    async (op: "compact" | "continue", params: Record<string, string> = {}) => {
      const { id } = chatRef.current;
      if (!id) return;
      if ((await mode()) === "navigate") {
        hostRef.current.navigate(navOp({ [op]: 1, thread: id, ...params }));
        return;
      }
      try {
        const asked = { thread: id, ...params };
        applyResult(await call<{ thread?: AiThreadView; threads?: AiThreadSummary[] }>(`ai-${op}`, asked));
      } catch (e) {
        const message = failureMessage(e);
        if (message) hostRef.current.toast(message);
      }
    },
    [applyResult, chatRef, navOp],
  );

  /** Compacts the shown thread's history now. */
  const compact = useCallback(() => startTurn("compact"), [startTurn]);

  /** Goes on where a stop or a failure ended the last turn, on the model and effort now picked. */
  const resume = useCallback(
    () => startTurn("continue", { am: modelRef.current, ae: effortRef.current || "default" }),
    [startTurn],
  );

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
        if (!follower.active()) takeThreads();
        return;
      }
      const shown = next.data.activeThread || null;
      if (knowsBetter(shown)) return;
      show(shown);
      takeThreads();
    },
    [follower, knowsBetter, modelRef, setModel, setModels, show, takeMeta],
  );

  const openDock = useCallback(() => {
    setDockOpen(true);
    setUnreadDone(false);
    void load();
  }, [load]);

  /** How often a prompt was put in the dock's input, which then takes the focus. */
  const [prompts, setPrompts] = useState(0);
  /** Puts a prompt in the dock's input without sending it. */
  const fillPrompt = useCallback(
    (text: string) => {
      openDock();
      draft.add(text);
      setPrompts((n) => n + 1);
    },
    [draft, openDock],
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
      await load(id);
    },
    [load],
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
      const at = chatRef.current;
      if (!shown || at.id || sendingRef.current.some((x) => x.chat === at)) return;
      if (hostRef.current.view === "ai") hostRef.current.openThread(id);
      else void pickThread(id);
    },
    [chatRef, pickThread, sendingRef],
  );

  /** Deletes a thread at once, and offers Undo while the service keeps it to restore. */
  const remove = useCallback(
    async (id: string) => {
      if (!id) return;
      if ((await mode()) === "navigate") {
        const current = chatRef.current.id;
        hostRef.current.navigate(navOp({ delThread: id, thread: current === id ? null : current || null }));
        return;
      }
      const shown = chatRef.current.id === id;
      if (shown) clearThread();
      setGone((prev) => [...prev, id]);
      const deleted = deleteNow(id);
      hostRef.current.toast(
        t("Chat deleted"),
        { label: t("Undo"), run: () => void undoDelete(id, shown, deleted) },
        AI_UNDO_DELETE_MS,
      );
    },
    [chatRef, clearThread, deleteNow, navOp, undoDelete],
  );

  const shownThreads = useMemo(() => threads.filter((x) => !gone.includes(x.id)), [threads, gone]);

  const pickModel = useCallback(
    (m: string) => {
      setModel(m);
      hostRef.current.setUiParam("am", m);
    },
    [setModel],
  );

  /** A question about something on a data view: a new thread in the dock, with the view shared. */
  const askAbout = useCallback(
    async (prompt: string) => {
      const text = String(prompt || "").trim();
      if (!text) return;
      const fresh = clearThread();
      if ((await mode()) === "fetch") {
        setDockOpen(true);
        setShareVision(true);
        shareVisionRef.current = true;
        await load();
      }
      await send(text, [], fresh);
    },
    [clearThread, load, send],
  );

  const actions: AiBridgeActions = useMemo(
    () => ({
      send: (text, images) => send(text, images),
      switchModel: (m) => pickModel(m),
      stop: () => void stop(),
      resume: () => void resume(),
      approveAction: (id, approve, typed) => void resolveAction(id, approve, typed),
      batchAction: (approve) => void resolveBatch(approve),
      undoAction: (id) => void undo(id),
      actionTraffic,
      copyKey: (id, btn) => void copyKey(id, btn),
      verifyAction: (title) =>
        void send(t('Please verify whether "{title}", which was just executed, took effect as expected.', { title })),
      checkAction: (title) =>
        void send(
          t('The service restarted while "{title}" was running. Please check whether it took effect.', { title }),
        ),
      openView: (link) => hostRef.current.openView(link),
      copyText: (text, btn, what) => hostRef.current.copyText(text, btn, what),
      closePacket: () => hostRef.current.closePacket(),
      clearScope: () => hostRef.current.clearScope(),
      openModelPicker: (btn) => hostRef.current.openModelPicker(btn),
      openEffortPicker: (btn) => hostRef.current.openEffortPicker(btn),
      openContextMenu: (btn) => hostRef.current.openContextMenu(btn),
      compact: () => void compact(),
    }),
    [send, pickModel, stop, resume, resolveAction, resolveBatch, undo, copyKey, actionTraffic, compact],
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
    pickEffort: setEffort,
    thread: shownThread,
    threads: shownThreads,
    gone,
    storage,
    live,
    busyActionId,
    scrollForceSeq,
    running: Boolean(shownThread?.running),
    actions,
    load,
    newThread,
    clearThread,
    pickThread,
    remove,
    askAbout,
    draft,
    prompts,
    fillPrompt,
    syncFromPage,
  };
}
