// What the service can do, as plain functions. The fetch adapter (JSON and SSE) and the navigation
// adapter (303 redirects) in server.ts both run these, so both transports behave the same.

import { createHash } from "node:crypto";
import os from "node:os";
import type { AccountNames } from "../shared/accountNames.ts";
import type { CacheLoss } from "../shared/cacheLoss.ts";
import type { ViewId } from "../shared/constants.ts";
import { CARD_CHAT, FILTERS, REVIEW_CHAT, VIEW_IDS } from "../shared/constants.ts";
import { filterValueOf } from "../shared/filters.ts";
import type { ChecksAnswer, ToCheck } from "../shared/fingerprint.ts";
import { fmtRangeName } from "../shared/format.ts";
import type { HubData } from "../shared/hub.ts";
import { currentLang, localeTag, msg, t } from "../shared/i18n.ts";
import { unfitNeeds } from "../shared/needs.ts";
import { resolveView, viewDataKey } from "../shared/params.ts";
import { ART_THEMES, CARD_PERIODS, type CardAnswer, type ReportCard, WORD_STYLES } from "../shared/reportCard.ts";
import type { RequestContent } from "../shared/requestContent.ts";
import { chatSession, type SessionMark, type SessionsLive } from "../shared/session.ts";
import type {
  AiChatSpend,
  AiImageRef,
  AiThreadView,
  ConfigPublicView,
  ConfigValues,
  DashboardQueryResponse,
  FilterState,
  PageState,
  SettingsFetchResponse,
  SettingsSaveResponse,
  SettingsTestResponse,
  TableExport,
  TestChecks,
  TimeWindow,
  VersionResponse,
} from "../shared/types.ts";
import { buildViewportContext } from "../shared/viewport.ts";
import type {
  DayOption,
  FailuresData,
  FilterValuesAnswer,
  RecordsData,
  RequestsData,
  ViewData,
} from "../shared/views.ts";
import { cardArt } from "./ai/cardArt.ts";
import { cardWords } from "./ai/cardWords.ts";
import { factsOf, modelEntries } from "./ai/context.ts";
import type { AiThread, IncomingImage } from "./ai/index.ts";
import {
  type AiStore,
  changeTraffic,
  compactNow,
  continueAfterActions,
  issuedKey,
  parseImages,
  pickDefaultModel,
  resolveAction,
  resolveBatchActions,
  resumeTurn,
  startAgentTurn,
  stopTurn,
  undoAction,
  waitsForUser,
} from "./ai/index.ts";
import type { Started, TurnContext } from "./ai/turn.ts";
import { AnalysisTabStore } from "./analysisTabs.ts";
import { archiveOn, requestContent } from "./archive.ts";
import type { ViewState } from "./build.ts";
import { build, ledgerSpans } from "./build.ts";
import { cacheLoss } from "./cacheLoss.ts";
import type { ConfigStore } from "./config.ts";
import { normalizeUrl } from "./config.ts";
import { exportTable } from "./export.ts";
import { FingerprintChecks } from "./fingerprint/checks.ts";
import { Pausing } from "./fingerprint/pausing.ts";
import type { LastSeen } from "./lastSeen.ts";
import type { Ledger } from "./ledger.ts";
import { currentNames, loadLookup } from "./lookup.ts";
import type { AccountRecord, AccountsResponse, MagpieSource } from "./magpie.ts";
import { ApiError, Magpie, TextError } from "./magpie.ts";
import { uiBuild } from "./page.ts";
import { localPicture } from "./pictures.ts";
import { RecordingIndex } from "./recordings.ts";
import { reportCard } from "./reportCard.ts";
import { requestRoute } from "./requestRoute.ts";
import { Review } from "./review.ts";
import { createAskedReader } from "./sessions/asked.ts";
import { createLaunches } from "./sessions/launched.ts";
import { createMagpieSessions } from "./sessions/magpie.ts";
import { createNamer, type Ids } from "./sessions/names.ts";
import { SessionStore } from "./sessions/store.ts";
import { headOf, sessionTurns } from "./sessions/turns.ts";
import { UnnamedTalks } from "./sessions/unnamed.ts";
import { createSessionReader, defaultSessionSources, type SessionSources } from "./sessions.ts";
import { MAX_PANELS, panelFigures, parsePageQuery, showDashboard } from "./tools/index.ts";
import { debugFallback, errorCode, localDate, safeErrorMessage } from "./util.ts";
import { fetchTrace } from "./views/common.ts";
import { within } from "./views/hub.ts";
import {
  buildCopyPacket,
  dayOptions,
  filterOptions,
  filtersOf,
  isListFilter,
  parseFilter,
  valuesIn,
  viewContext,
} from "./views/index.ts";
import { sessionsAtWork } from "./views/requests.ts";
import { folderName, listSessions } from "./views/sessions.ts";
import { listedIds, shownIds } from "./views/shown.ts";

/** What replaces the ledger and AI threads after the settings point to another magpie. */
export interface UrlChangeResult {
  ledger?: Ledger;
  aiStore?: AiStore;
  review?: Review;
  checks?: FingerprintChecks;
}

interface OpsOptions {
  magpie: Magpie;
  ledger: Ledger;
  /** magpie address shown on the page as the data source; empty for the local magpie. */
  source: string;
  aiModel: string;
  /** magpie CLI; empty disables write actions. */
  magpieBin: string;
  aiStore: AiStore;
  configStore: ConfigStore | null;
  /** Called after a settings save changed the magpie address. */
  onUrlChanged: ((eff: ConfigValues) => UrlChangeResult | undefined) | null;
  /** Where sessions' conversations are read from, when not magpie's own places. */
  sessions?: Partial<SessionSources>;
  /** When the page was last open; without it, Overview says nothing of what happened since. */
  lastSeen?: LastSeen;
  /** The reader's own tabs over Analysis; in memory only when absent. */
  tabs?: AnalysisTabStore;
  /** The automatic review and the marks; without it, marks are kept in memory and nothing is judged. */
  review?: Review;
  /** The checks of which model an account answers with; without it, none can be started. */
  checks?: FingerprintChecks;
}

/** Query parameters plus, for POST, the JSON body; a body field wins over the parameter of the same name. */
interface OpInput {
  q: URLSearchParams;
  body?: Record<string, unknown>;
}

/** A JSON answer, or an AI thread whose turn the adapter follows until it ends. */
type OpResult = { status: number; body: unknown } | { follow: AiThread };

export type OpName =
  | "view"
  | "sync"
  | "ask"
  | "image"
  | "stop"
  | "continue"
  | "compact"
  | "delete"
  | "restore"
  | "action"
  | "batch"
  | "undo"
  | "key"
  | "spend"
  | "outcome"
  | "packet"
  | "export"
  | "session"
  | "content"
  | "route"
  | "questions"
  | "find"
  | "agents"
  | "overview"
  | "mark"
  | "live"
  | "values"
  | "losses"
  | "picture"
  | "sessionPicture"
  | "card"
  | "words"
  | "art"
  | "dashboard"
  | "settings"
  | "test-settings"
  | "save-settings"
  | "resolve"
  | "review"
  | "tab"
  | "checks"
  | "check"
  | "ping"
  | "version";

type Operation = (input: OpInput) => Promise<OpResult>;

const str = (v: unknown): string => (v === undefined || v === null ? "" : String(v));
const arg = ({ q, body }: OpInput, name: string): string => str(body?.[name] ?? q.get(name));
const ok = (body: unknown, status = 200): OpResult => ({ status, body });
const isView = (v: string): v is ViewId => (VIEW_IDS as readonly string[]).includes(v);

function hasScopeFilter(q: URLSearchParams, ui: FilterState): boolean {
  return q.has("scoped") || FILTERS.some((k) => ui[k]);
}

/** The range and filters an AI turn is scoped to, as its prompt names them; a custom range keeps full dates. */
function scopeText(ui: FilterState): string {
  const at = (date?: string, time?: string): string => `${date || ""}${time ? ` ${time}` : ""}`;
  const span =
    ui.range === "custom"
      ? t("{from} to {to}", { from: at(ui.from, ui.fromAt), to: at(ui.to, ui.toAt) })
      : fmtRangeName(ui);
  const extras = Object.entries(filtersOf(ui)).map(([k, v]) => `${k}=${v}`);
  return extras.length ? t("{range} ({filters})", { range: span, filters: extras.join(" · ") }) : span;
}

/** A short hash of a part of an answer, which changes only with its content. */
const versionOf = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);

/**
 * The days' version and today's entry. Today's figures change with every request, so the version
 * takes only its date, and the page keeps the days it has while requests arrive.
 */
function daysPart(days: readonly DayOption[], today: string): { daysVersion: string; today?: DayOption } {
  const entry = days.find((d) => d.date === today);
  return {
    daysVersion: versionOf(days.map((d) => (d === entry ? d.date : d))),
    ...(entry ? { today: entry } : {}),
  };
}

/** Versions of the parts of a view's answer the page already has; the answer leaves out each part that is current. */
interface Held {
  lists: string | null;
  days: string | null;
  aiMeta: string | null;
  names: string | null;
}

const NOTHING_HELD: Held = { lists: null, days: null, aiMeta: null, names: null };

const heldOf = (q: URLSearchParams): Held =>
  q.has("sync") ? NOTHING_HELD : { lists: q.get("ls"), days: q.get("dv"), aiMeta: q.get("av"), names: q.get("nv") };

/** Node's codes for a connection that could not be made or was cut. */
const UNREACHABLE_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "EPIPE",
]);

/**
 * The HTTP status of a view that failed to build: 503 when magpie could not be reached or was busy,
 * 502 when it answered with an error or something unreadable, 500 for the service's own failures.
 */
function failureStatus(e: unknown): number {
  if (UNREACHABLE_CODES.has(errorCode(e))) return 503;
  if (e instanceof ApiError) return e.status === 503 ? 503 : 502;
  if (e instanceof TextError && e.status >= 500) return e.status;
  return 500;
}

/** Optional magpie calls may be missing on test stubs. */
async function listModels(magpie: Magpie): Promise<string[]> {
  return typeof magpie.models === "function"
    ? magpie.models().catch(debugFallback<string[]>("read magpie's model list", []))
    : [];
}

async function listImageModels(magpie: Magpie): Promise<string[]> {
  return typeof magpie.imageModels === "function"
    ? magpie.imageModels().catch(debugFallback<string[]>("read magpie's image models", []))
    : [];
}

/** The images a thread's messages carry. */
const imagesOf = (thread: AiThread | null): AiImageRef[] =>
  thread
    ? [
        ...thread.items.flatMap((x) => (x.role === "user" ? x.images || [] : [])),
        ...thread.held.flatMap((m) => m.images || []),
      ]
    : [];

/**
 * The effort a message or a Continue names (`ae`): "" for the model's own, which the page calls "default", and
 * undefined, which leaves the thread its effort, when it names none.
 */
function effortOf(input: OpInput): string | undefined {
  const picked = arg(input, "ae").trim().toLowerCase();
  if (picked === "default") return "";
  return /^[a-z][a-z0-9_-]{0,19}$/.test(picked) ? picked : undefined;
}

/** The gateway key list (views/common.ts gatewayKeys) reads the account list too. */
const KEY_SOURCES: readonly MagpieSource[] = ["admin/gateway-keys", "admin/account-groups", "accounts"];

/** The answers of magpie each view reads besides the ledger (views/*.ts). */
export const MAGPIE_SOURCES: Record<ViewId, readonly MagpieSource[]> = {
  overview: ["quotas", "quotas/history", "trace", ...KEY_SOURCES],
  usage: KEY_SOURCES,
  analysis: [],
  requests: ["trace", "accounts"],
  accounts: ["quotas", "quotas/history", "trace", ...KEY_SOURCES],
  anomalies: ["quotas", "accounts"],
  checks: [],
  ai: [],
};

interface CachedView {
  at: number;
  ledger: Ledger;
  /** The ledger's version before the build, so rows merged while it ran count as changed. */
  version: number;
  /** magpie's version before the build, against the view's MAGPIE_SOURCES. */
  magpieVersion: number;
  sources: readonly MagpieSource[];
  /**
   * ledgerSpans(), the ends of those that move with now taken on by the TTL, which covers them for as
   * long as the entry lasts.
   */
  spans: TimeWindow[];
  /** A view of the ledger alone over a window that has ended: it lasts beyond the TTL while its window stays the same. */
  fixed: boolean;
  built: ViewState;
}

// The page keeps its own cache of views it has shown, which saves the round trip. This one serves
// the navigation transport, where every view change is a new document, and the snapshot build of a
// navigation ask followed by the page its redirect loads.
// An entry is dropped once rows in the spans it read change. Data from magpie besides the ledger
// (quotas, trace, accounts) and details relative to now, such as the last hour's alerts, make the
// other entries last for the TTL at most.
const VIEW_CACHE_MAX = 24;
const VIEW_CACHE_TTL_MS = 15000;
const LOSS_CACHE_MAX = 8;
const LOSS_TTL_MS = 5 * 60_000;
const LEDGER_ONLY_VIEWS: ReadonlySet<ViewId> = new Set(["analysis"]);
/** A view asked for when the last poll is older than this polls first, waiting this long at most. */
const FRESH_MS = 3000;
const FRESH_WAIT_MS = 1500;

/** A view's state as the page gets it, and the HTTP status to send it with: 200, or 5xx when it failed to build. */
interface PageAnswer {
  body: PageState;
  status: number;
}

export interface Ops {
  table: Record<OpName, Operation>;
  /** The current threads; replaced when the settings switch to another magpie. */
  store(): AiStore;
  /** State of the page document; unlike the `view` operation it carries the API token. */
  pageState(q: URLSearchParams, token: string): Promise<PageAnswer>;
  /** The thread a page document should stream: the AI view's thread, or the dock's when it is open. */
  streamedThread(state: PageState, q: URLSearchParams): AiThread | null;
  /** Notes a view, AI or API request, which keeps the current ledger polling magpie. */
  active(): void;
  /** Whether the service works, for the plugin host's liveness check: not while the ledger's sync is stuck. */
  health(): { ok: boolean; error?: string };
}

export function createOps(options: OpsOptions): Ops {
  const { magpie, magpieBin, configStore, onUrlChanged, lastSeen, tabs = new AnalysisTabStore() } = options;
  let ledger = options.ledger;
  let aiStore = options.aiStore;
  let checks = options.checks ?? new FingerprintChecks({ magpie, detectors: [] });
  // Threads are sent with their dashboards' query-bound panels read from the current ledger.
  const showOn = (store: AiStore): void => {
    store.showDashboard = (item) => showDashboard(item, { magpie, ledger });
  };
  showOn(aiStore);
  let review =
    options.review ??
    new Review({ file: "", magpie, ledger: () => ledger, settings: () => ({ on: false, model: "" }) });
  let source = options.source;
  let aiModel = options.aiModel;
  const pausing = new Pausing(() => ({
    magpie,
    cli: !magpie.remote && Boolean(magpieBin),
    bin: magpieBin,
    ledger,
  }));
  const checksAnswer = async (): Promise<ChecksAnswer> => ({
    ...(await checks.answer()),
    ...pausing.shown(),
  });
  // Changes go through magpie's management API with the admin key; without one, only the local CLI can make them.
  const canWrite = (): boolean => magpie.hasAdmin || (!magpie.remote && Boolean(magpieBin));
  const autoCompact = (): boolean => configStore?.effective().compact !== "off";
  const webTools = (): boolean => configStore?.effective().webTools === "on";
  const sourceLabel = (): string => source || t("Local magpie");
  const settingsView = (): ConfigPublicView =>
    configStore
      ? configStore.publicView()
      : {
          url: magpie.remote ? magpie.base : "",
          aiModel,
          hasKey: magpie.hasAdmin,
          keyMasked: magpie.hasAdmin ? "••••" : "",
          showConversation: true,
          autoCompact: true,
          webTools: false,
          review: false,
          reviewModel: "",
          keepGb: 0,
          source: {
            url: "none",
            key: "none",
            aiModel: "none",
            conversation: "none",
            compact: "none",
            webTools: "none",
            review: "none",
            reviewModel: "none",
            keep: "none",
          },
          configPath: "",
        };

  // Test stubs of magpie may lack these.
  const magpieVersion = (): number => (typeof magpie.version === "number" ? magpie.version : 0);
  const changedVersion = (paths: readonly MagpieSource[], refresh = false): number =>
    typeof magpie.changedVersion === "function" ? magpie.changedVersion(paths, refresh) : 0;

  const showText = (): boolean => configStore?.effective().conversation !== "off";
  const sources = { ...defaultSessionSources(magpieBin), ...options.sessions };
  const sessions = createMagpieSessions({ bin: sources.bin, magpie });
  const chatTitle = (id: string): string => {
    if (id === chatSession(REVIEW_CHAT)) return t("Automatic review");
    return id === chatSession(CARD_CHAT) ? t("Report card") : aiStore.titleOf(id);
  };
  const talks = new UnnamedTalks({
    source: sources,
    readable: () => showText() && !magpie.remote,
    file: sources.talks,
  });
  talks.start(() => ledger);
  const index = new RecordingIndex(sources.recordings);
  const { settingsFile } = sources;
  const launches = createLaunches({ ledger: () => ledger, magpie, showText, index, settingsFile });
  const sessionsSource = {
    sessions,
    showText,
    chatTitle,
    asked: createAskedReader(),
    talks,
    launches,
    said: (words: string) => readSession.said(words),
  };
  const name = (ids: Ids): boolean => namer.want(ids);
  const store = sources.kept
    ? new SessionStore({
        dir: sources.kept,
        archive: sources.archive,
        ledger: () => ledger,
        may: () => showText() && !magpie.remote,
        limit: () => Number(configStore?.effective().keep) * 1024 ** 3 || 0,
      })
    : null;
  store?.start();
  const readSession = createSessionReader({
    magpie,
    ledger: () => ledger,
    sources,
    store,
    index,
    name,
    ...sessionsSource,
  });
  const namer = createNamer({
    ledger: () => ledger,
    magpie,
    sessions,
    showText,
    chatTitle,
    index,
    settingsFile,
    file: sources.names,
    opened: readSession.opened,
  });
  /** Has the sessions and subagents of a view named; whether a name of one it shows may follow shortly. */
  const nameShown = (view: ViewId, built: ViewState): boolean => {
    if (view !== "usage" && view !== "analysis" && view !== "requests") return false;
    const reading = namer.want(shownIds(view, built.filter, built.data));
    if (built.lists) namer.want(listedIds(built.lists));
    return reading;
  };

  /** Whether the page reads the view again every few seconds, for the requests under way. */
  const followed = (view: ViewId, data: ViewData): boolean =>
    view === "requests" && (data as RequestsData).mode === "records" && (data as RecordsData).live;

  const viewCache = new Map<string, CachedView>();
  // A view built with other account names may order its rows by them (an analysis sorted by name).
  const cacheKey = (view: ViewId, q: URLSearchParams, names: AccountNames): string =>
    `${currentLang()}|${canWrite() ? 1 : 0}|${names.version}|${viewDataKey(q, view)}`;

  const isValid = (hit: CachedView, q: URLSearchParams): boolean => {
    if (hit.ledger !== ledger || ledger.changedSince(hit.version, hit.spans)) return false;
    if (changedVersion(hit.sources) > hit.magpieVersion) return false;
    if (!hit.fixed) return Date.now() - hit.at < VIEW_CACHE_TTL_MS;
    // "Yesterday" is another day after midnight.
    const { win } = viewContext(magpie, ledger, q);
    return win.start === hit.built.window.start && win.end === hit.built.window.end;
  };

  const loadView = async (
    view: ViewId,
    q: URLSearchParams,
    omitLists: boolean,
    names: AccountNames,
  ): Promise<ViewState & { magpieVersion: number }> => {
    const cacheable = view !== "ai";
    const key = cacheable ? cacheKey(view, q, names) : "";
    const hit = cacheable ? viewCache.get(key) : undefined;
    if (hit && isValid(hit, q)) {
      const { lists: _cached, ...rest } = hit.built;
      const current = {
        ...rest,
        days: dayOptions(ledger),
        ledger: ledger.status(),
        ledgerVersion: ledger.version,
        magpieVersion: magpieVersion(),
      };
      return omitLists ? current : { ...current, lists: filterOptions(ledger) };
    }
    const at = Date.now();
    const read = ledger;
    const version = read.version;
    const mv = magpieVersion();
    const sources = MAGPIE_SOURCES[view];
    // The ledger is given the names kept, for the first view after a start to have them.
    namer.want({ sessions: [], subagents: [] });
    const built = await build(magpie, read, view, q, aiStore, {
      omitLists,
      canWrite: canWrite(),
      aiModel,
      names,
      sessions: sessionsSource,
      seenBefore: lastSeen?.before(),
      checks: { answer: checksAnswer },
    });
    if (nameShown(view, built)) built.partial = true;
    // An answer built before magpie answered is asked for again shortly, and has to be built again then.
    if (cacheable && read.ready && !built.partial && !followed(view, built.data)) {
      const { filter, window: win } = built;
      // A span moves with now when it ends now or is reckoned from a window that does, as the
      // previous period of today is. One that has ended stays as it is: taken on, it would reach into
      // the next hour, the grain the ledger notes changes in, so that hour's rows would drop the entry.
      const moving = win.end >= at;
      const spans = ledgerSpans(view, filter, win, at, q, read.clock).map((s) =>
        moving || s.end >= at ? { start: s.start, end: s.end + VIEW_CACHE_TTL_MS } : s,
      );
      const fixed = LEDGER_ONLY_VIEWS.has(view) && win.end < at;
      viewCache.delete(key);
      viewCache.set(key, { at, ledger: read, version, magpieVersion: mv, sources, spans, fixed, built });
      if (viewCache.size > VIEW_CACHE_MAX) {
        const oldest = viewCache.keys().next().value;
        if (oldest !== undefined) viewCache.delete(oldest);
      }
    }
    return { ...built, magpieVersion: mv };
  };

  /** A view's state and the HTTP status to send it with, leaving out the parts the page holds current. */
  const state = async (q: URLSearchParams, held: Held): Promise<PageAnswer> => {
    const view = resolveView(q);
    const base = {
      view,
      source: sourceLabel(),
      hasAdmin: magpie.hasAdmin,
      settings: settingsView(),
      at: new Date().toLocaleTimeString(localeTag(), { hour12: false }),
      build: uiBuild(),
    };
    try {
      if (view !== "ai") await ledger.freshen(FRESH_MS, FRESH_WAIT_MS);
      // The hub has no filters, so it sends no option lists: a page that has none asks for them with the next view
      // that has filters, and the lists are not worked out again after each poll only for the hub.
      const omitLists = view === "overview" || (ledger.ready && held.lists === filterOptions(ledger).version);
      const names = await currentNames(magpie);
      const [{ days, ...built }, models, imageModels, entries] = await Promise.all([
        loadView(view, q, omitLists, names),
        listModels(magpie),
        listImageModels(magpie),
        modelEntries(magpie),
      ]);
      const threads = aiStore.list();
      const aiMeta = {
        model: pickDefaultModel(models, aiModel),
        models,
        imageModels,
        facts: factsOf(entries, canWrite()),
        threads,
        storage: aiStore.fault(),
      };
      const aiVersion = versionOf(aiMeta);
      const { daysVersion, today } = daysPart(days, localDate(0, Date.now(), ledger.clock));
      const running = view !== "ai" ? threads.find((x) => x.running) : null;
      const coAi =
        view !== "ai"
          ? (q.get("coai") === "1" ? aiStore.get(q.get("thread")) : null) || (running ? aiStore.get(running.id) : null)
          : null;
      // build() gives the data of the view it was asked for.
      const body = {
        ...base,
        ...(held.aiMeta === aiVersion ? {} : { aiMeta: { ...aiMeta, version: aiVersion } }),
        ...(coAi ? { coAiThread: aiStore.serialize(coAi) } : {}),
        ...built,
        data: reviewed(view, built.data),
        reviewVersion: review.version,
        ...(view === "analysis" ? { tabs: tabs.all() } : {}),
        daysVersion,
        ...(today ? { today } : {}),
        ...(held.days === daysVersion ? {} : { days }),
        ...(held.names === names.version ? {} : { names }),
      } as PageState;
      return { body, status: 200 };
    } catch (e) {
      // `status` in the body is magpie's, which the page reads to tell a rejected key.
      const status = e && typeof e === "object" && "status" in e && typeof e.status === "number" ? e.status : 0;
      return { body: { ...base, error: safeErrorMessage(e), status }, status: failureStatus(e) };
    }
  };

  /** A view's data with what the AI made of what went wrong, and without what the reader marked resolved. */
  const reviewed = (view: ViewId, data: ViewState["data"]): ViewState["data"] => {
    if (view === "overview") {
      const d = data as HubData;
      const unfit = checks.unfit();
      if (!unfit.length) return review.overview(d);
      const listed = magpie.latest<AccountsResponse>("accounts")?.data ?? [];
      const idOf = (a: AccountRecord) => `${a.provider}/${(a.kind !== "key" && a.user) || a.id}`;
      const used = new Set(listed.filter((a) => a.on !== false).map(idOf));
      return review.overview({
        ...d,
        needs: [...unfitNeeds(unfit.filter((a) => !listed.length || used.has(a.id))), ...d.needs],
      });
    }
    return view === "anomalies" ? review.failures(data as FailuresData) : data;
  };

  /** The snapshot of a view the page did not send (navigation transport), as the AI sees it. */
  const serverViewport = async (view: ViewId, q: URLSearchParams): Promise<string> => {
    try {
      const names = await currentNames(magpie);
      const built = await loadView(view, q, false, names);
      return buildViewportContext({ view, ...built, names, share: q.get("share"), threads: aiStore.list() }).summary;
    } catch {
      return "";
    }
  };

  /** The view's full table as CSV, every row for its filters, and the status to send it with. */
  const exportOf = async (q: URLSearchParams): Promise<{ status: number; body: TableExport }> => {
    const view = resolveView(q);
    if (view === "ai" || view === "overview")
      return { status: 400, body: { error: t("This view has no table to copy.") } };
    if (!ledger.ready) return { status: 503, body: { error: t("Local copy of request records is not ready yet") } };
    try {
      return { status: 200, body: await exportTable(magpie, ledger, view, q, sessionsSource) };
    } catch (e) {
      return { status: 500, body: { error: safeErrorMessage(e) } };
    }
  };

  /** What an AI turn runs with, as the settings are now. */
  const turnContext = (): TurnContext => ({
    magpie,
    ledger,
    store: aiStore,
    canWrite: canWrite(),
    bin: magpieBin,
    sessions: readSession,
    archive: sources,
    checks,
    autoCompact: autoCompact(),
    webTools: webTools(),
  });

  /** After outcomes went into a thread's history as notes, the thread as its continuation turn starts, if one does. */
  const continued = (noted: boolean, threadId: string): { thread?: AiThreadView | null } => {
    const thread = noted ? continueAfterActions({ ...turnContext(), threadId }) : null;
    return thread ? { thread: aiStore.serialize(thread) } : {};
  };

  const started = (result: Started): OpResult =>
    "error" in result
      ? ok({ error: result.error }, 409)
      : ok({ thread: aiStore.serialize(result.thread), threads: aiStore.list() });

  const sync = async (): Promise<void> => {
    magpie.clear();
    sessions.refresh();
    viewCache.clear();
    await Promise.race([ledger.poll(), new Promise((r) => setTimeout(r, 5000))]);
  };

  /** Cache losses by range and filters: working one out goes through all of the range's rows. */
  const lossCache = new Map<string, { ledger: Ledger; at: number; found: Promise<CacheLoss> }>();
  const losses = (q: URLSearchParams): Promise<CacheLoss> => {
    const now = Date.now();
    const ctx = viewContext(magpie, ledger, q, now);
    const key = JSON.stringify(ctx.ui);
    const hit = lossCache.get(key);
    if (hit?.ledger === ledger && now - hit.at < LOSS_TTL_MS) return hit.found;
    const found = cacheLoss(ctx);
    lossCache.delete(key);
    // While days are still being read, a range's figures change with each.
    if (ledger.ready) lossCache.set(key, { ledger, at: now, found });
    if (lossCache.size > LOSS_CACHE_MAX) lossCache.delete(lossCache.keys().next().value as string);
    found.catch(() => lossCache.delete(key));
    return found;
  };

  /** How long a card waits for the titles of its sessions, which may have to be read from recordings. */
  const TITLES_WAIT_MS = 5000;
  const cardCache = new Map<string, { ledger: Ledger; at: number; found: Promise<ReportCard> }>();
  /** The card of the time an operation names (`period`), and of one gateway key's requests where it names one (`key`). */
  const cardOf = (input: OpInput): Promise<ReportCard> => {
    const now = Date.now();
    const period = CARD_PERIODS.find((p) => p === arg(input, "period")) ?? "all";
    const range = new URLSearchParams({ period, callerKey: filterValueOf(arg(input, "key")) });
    const id = range.toString();
    const hit = cardCache.get(id);
    if (hit?.ledger === ledger && now - hit.at < LOSS_TTL_MS) return hit.found;
    const { ui, win } = viewContext(magpie, ledger, range, now);
    const from = ledger;
    const found = losses(range).then(async ({ lost }) => {
      // Has the ledger take the folders of sessions magpie's trace no longer names.
      await listSessions(from, sessionsSource);
      return reportCard(from, period, win, filtersOf(ui), {
        cacheLost: lost,
        home: folderName(os.homedir()),
        titlesOf: async (sessions) => {
          if (namer.want({ sessions, subagents: [] }))
            await Promise.race([namer.idle(), new Promise((done) => setTimeout(done, TITLES_WAIT_MS).unref())]);
          return showText() ? from.titles.sessions : new Map();
        },
      });
    });
    cardCache.delete(id);
    cardCache.set(id, { ledger, at: now, found });
    if (cardCache.size > LOSS_CACHE_MAX) cardCache.delete(cardCache.keys().next().value as string);
    found.catch(() => cardCache.delete(id));
    return found;
  };
  const unread = (): string => t("The records are still being read from magpie. Try again in a moment.");

  const table: Record<OpName, Operation> = {
    // A sync asks for everything afresh, whatever the page holds.
    view: async ({ q }) => {
      const { body, status } = await state(q, heldOf(q));
      return ok(body, status);
    },

    // Drops magpie's response cache and reads the ledger's increment now.
    sync: async () => {
      await sync();
      return ok({ ok: true });
    },

    // Without a question or images (parseImages), follows the thread's running turn (or reports the finished thread).
    ask: async (input) => {
      const { q, body } = input;
      const text = arg(input, "ask").trim();
      const threadId = arg(input, "thread").trim();
      const existing = aiStore.get(threadId);
      let images: IncomingImage[];
      try {
        images = parseImages(body?.images);
      } catch (e) {
        return ok({ error: safeErrorMessage(e), code: "bad_image" }, 400);
      }
      if (!text && !images.length) {
        return existing
          ? { follow: existing }
          : ok({ error: t("This conversation has expired. Please start a new one."), code: "no_thread" }, 404);
      }
      const model = arg(input, "am").trim() || aiModel;
      const withImages = images.length > 0;
      const readers = withImages ? await listImageModels(magpie) : [];
      // The model a new turn asks when neither the page nor the thread names one, as runTurn settles it.
      const fallback = withImages && !model && !existing?.model ? pickDefaultModel(await listModels(magpie)) : "";
      /**
       * The refusal of a message with images that the turn it goes to cannot read, else null. While a turn runs, the
       * message goes to that turn, which keeps the model it started with; else a new turn starts, as startAgentTurn
       * settles it. Checked again right before the turn starts, as the running one may begin or end meanwhile.
       */
      const refusal = (thread: AiThread | null): OpResult | null => {
        if (!withImages) return null;
        const running = thread?.running ? thread.model : "";
        const asked = running || model || thread?.model || fallback;
        if (readers.includes(asked)) return null;
        let error = t("{model} can't read images. Pick a model that can, or remove the images.", { model: asked });
        if (thread && waitsForUser(thread))
          error = t(
            "The reply waiting for your decision uses {model}, which can't read images. Confirm or cancel its card first, or remove the images.",
            { model: asked },
          );
        else if (running)
          error = t(
            "The running reply uses {model}, which can't read images. Wait for it to finish, or remove the images.",
            { model: asked },
          );
        return ok({ error, code: "no_image_input" }, 400);
      };
      const refused = refusal(existing);
      if (refused) return refused;
      const { ui } = parseFilter(q, ledger.clock);
      const scoped = hasScopeFilter(q, ui);
      const scope = scoped ? ui : null;
      const scopeLabel = scoped ? scopeText(ui) : "";
      let viewport = str(body?.viewport).trim();
      const coView = arg(input, "coView").trim();
      const shareVision = body?.shareVision !== false && q.get("shareVision") !== "0";
      if (!viewport && shareVision && isView(coView) && coView !== "ai") viewport = await serverViewport(coView, q);
      let target = existing;
      let refs: AiImageRef[] = [];
      if (withImages) {
        target ??= aiStore.create({ model, scope, scopeLabel });
        try {
          refs = await aiStore.putImages(target, images);
        } catch (e) {
          return ok({ error: t("Could not keep the images: {error}", { error: safeErrorMessage(e) }) }, 500);
        }
      }
      const late = refusal(target);
      if (late) {
        if (target) {
          const named = new Set(imagesOf(target).map((r) => r.id));
          await aiStore.images.discard(
            target.id,
            refs.filter((r) => !named.has(r.id)),
          );
        }
        return late;
      }
      const thread = startAgentTurn({
        ...turnContext(),
        threadId: target?.id || threadId,
        userText: text,
        images: refs,
        model,
        effort: effortOf(input),
        scope,
        scopeLabel,
        viewport,
      });
      return { follow: thread };
    },

    // One image of a thread's messages, as base64, for the page to show.
    image: async (input) => {
      const thread = aiStore.get(arg(input, "thread"));
      const ref = imagesOf(thread).find((r) => r.id === arg(input, "image"));
      const bytes =
        thread && ref
          ? await aiStore.images.read(thread.id, ref).catch(debugFallback("read a kept AI image", null))
          : null;
      if (!ref || !bytes) return ok({ error: t("This image is no longer kept"), code: "no_image" }, 404);
      return ok({ type: ref.type, data: bytes.toString("base64") });
    },

    stop: async (input) => {
      const thread = aiStore.get(arg(input, "thread"));
      if (thread) stopTurn(thread);
      return ok({ ok: true });
    },

    // Takes a stopped or failed turn up again, in a turn the page follows until it ends.
    continue: async (input) =>
      started(
        resumeTurn({
          ...turnContext(),
          threadId: arg(input, "thread"),
          model: arg(input, "am").trim(),
          effort: effortOf(input),
        }),
      ),

    // Compacts a thread's history now, as the page's "Compact now" asks, in a turn the page follows until it ends.
    compact: async (input) => started(compactNow({ ...turnContext(), threadId: arg(input, "thread") })),

    delete: async (input) => ok({ ok: aiStore.remove(arg(input, "thread")), threads: aiStore.list() }),

    restore: async (input) =>
      aiStore.restore(arg(input, "thread"))
        ? ok({ ok: true, threads: aiStore.list() })
        : ok({ error: t("The chat is deleted for good: its Undo ran out or the service restarted") }, 410),

    action: async (input) => {
      try {
        const threadId = arg(input, "thread");
        const { noted, ...result } = await resolveAction({
          magpie,
          ledger,
          store: aiStore,
          threadId,
          actionId: arg(input, "actionId"),
          approve: arg(input, "approve") === "1",
          // From the body alone: an address is kept in the browser's history.
          typed: typeof input.body?.typed === "string" ? input.body.typed : "",
          bin: magpieBin,
        });
        return ok({ ...result, ...continued(noted, threadId), threads: aiStore.list() });
      } catch (e) {
        return ok({ error: safeErrorMessage(e) }, 400);
      }
    },

    batch: async (input) => {
      try {
        const threadId = arg(input, "thread");
        const { noted, ...result } = await resolveBatchActions({
          magpie,
          ledger,
          store: aiStore,
          threadId,
          approve: arg(input, "approve") === "1",
          bin: magpieBin,
        });
        return ok({ ...result, ...continued(noted, threadId), threads: aiStore.list() });
      } catch (e) {
        return ok({ error: safeErrorMessage(e) }, 400);
      }
    },

    // Plans the inverse of a done action as a new card for the user to confirm.
    undo: async (input) => {
      try {
        const result = await undoAction({
          magpie,
          ledger,
          store: aiStore,
          threadId: arg(input, "thread"),
          actionId: arg(input, "actionId"),
          bin: magpieBin,
        });
        return ok({ ...result, threads: aiStore.list() });
      } catch (e) {
        return ok({ error: safeErrorMessage(e) }, 400);
      }
    },

    // The key a card issued, for the user to copy while the service holds it.
    key: async (input) => {
      const key = issuedKey(aiStore, arg(input, "thread"), arg(input, "actionId"));
      return key ? ok({ key }) : ok({ error: t("The key is no longer held here. Issue another one.") }, 410);
    },

    // What magpie's records have of a chat's own requests: none of a chat before the assistant named its session.
    spend: async (input) => {
      const turns = ledger.ready ? sessionTurns(ledger, chatSession(arg(input, "thread"))) : [];
      const { calls, cost } = turns.length ? headOf(turns, "") : { calls: 0, cost: 0 };
      return ok({ calls, cost } satisfies AiChatSpend);
    },

    // What the traffic a confirmed card changed came to since, beside before.
    outcome: async (input) =>
      ok({
        traffic: ledger.ready ? changeTraffic(aiStore, ledger, arg(input, "thread"), arg(input, "actionId")) : null,
      }),

    // Diagnostic packet for the copy button; calls no model.
    packet: async ({ q }) => {
      if (!ledger.ready) return ok({ error: t("Local copy of request records is not ready yet") }, 503);
      try {
        return ok({ prompt: await buildCopyPacket(viewContext(magpie, ledger, q)) });
      } catch (e) {
        return ok({ error: safeErrorMessage(e) }, 500);
      }
    },

    export: async ({ q }) => exportOf(q),

    // One session's conversation, or its requests where no source has the text (sessions.ts).
    session: async ({ q }) => readSession(q),

    // What a request carried: what it added to its session and what came back (sessions/exchangeReader.ts), and the
    // whole of it where magpie's request archive has it (archive.ts).
    content: async ({ q }) => {
      const [route, time, ms] = [Number(q.get("route")), Date.parse(q.get("time") || ""), Number(q.get("ms"))];
      if (!Number.isSafeInteger(route) || !Number.isFinite(time) || !Number.isFinite(ms))
        return ok({ error: "route, time and ms are needed" }, 400);
      const archived = (message?: number) => requestContent(sources, { route, time }, message);
      const carried = async (): Promise<RequestContent> => {
        if (!showText()) return { why: "hidden" };
        if (magpie.remote) return { why: "remote" };
        const message = q.get("message");
        if (message !== null) return archived(Number(message));
        const [sentAs, exchange] = await Promise.all([
          archived(),
          readSession.exchange({ session: q.get("session") || "", route, time, ms }),
        ]);
        return { ...sentAs, ...exchange };
      };
      // A slow link to magpie holds up no content: the routing is then offered with the next request opened.
      const [content, routed] = await Promise.all([carried(), within(magpie.tellsRoutes(), 1000)]);
      return ok({ ...content, ...(routed.state === "ok" && routed.value ? { routed: true } : {}) });
    },

    // Why a request went to the account it did, by magpie's record of its routing.
    route: async ({ q }) => {
      const [id, at] = [Number(q.get("route")), Date.parse(q.get("time") || "")];
      if (!Number.isSafeInteger(id) || id <= 0 || !Number.isFinite(at))
        return ok({ error: "route and time are needed" }, 400);
      try {
        return ok(await requestRoute(magpie, await loadLookup(magpie), { id, at }));
      } catch (e) {
        return ok({ error: safeErrorMessage(e) }, 502);
      }
    },

    // A session's questions, each with what the requests made for it cost.
    questions: async ({ q }) => readSession.questions(q),
    // Every place of a session that has some words.
    find: async ({ q }) => readSession.find(q),
    // What each agent of a session cost.
    agents: async ({ q }) => readSession.agents(q),
    // What a session was charged for, and how its context went.
    overview: async ({ q }) => readSession.overview(q),
    // How far an open session has got, which its panel asks for every few seconds.
    mark: async ({ q }) => {
      await ledger.freshen(FRESH_MS, FRESH_WAIT_MS);
      const [answer, trace] = await Promise.all([readSession.mark(q), fetchTrace(magpie, ledger)]);
      if (!("mark" in answer.body)) return answer;
      const live = sessionsAtWork(trace, null, ledger).get(q.get("id") || "");
      return ok({ ...answer.body, ...(live ? { live } : {}) } satisfies SessionMark);
    },
    live: async () => {
      const working = sessionsAtWork(await fetchTrace(magpie, ledger), launches, ledger);
      return ok({ sessions: Object.fromEntries(working) } satisfies SessionsLive);
    },
    // What a filter's menu offers.
    values: async ({ q }) => {
      const key = q.get("dim") || "";
      if (!isListFilter(key)) return ok({ error: "no such filter" }, 404);
      return ok({ values: valuesIn(viewContext(magpie, ledger, q), key) } satisfies FilterValuesAnswer);
    },
    // What the range's sessions paid to send again what a cache had held.
    losses: async ({ q }) => ok(await losses(q)),

    sessionPicture: async ({ q }) => readSession.picture(q),

    // A picture on this computer that a conversation names.
    picture: async ({ q }) => {
      const url = showText() ? await localPicture(q.get("path") || "") : null;
      return url ? ok({ url }) : ok({ error: "no such picture" }, 404);
    },

    card: async (input) => {
      if (!ledger.ready) return ok({ error: unread() }, 409);
      const none = (): string[] => [];
      const [card, models, drawers] = await Promise.all([
        cardOf(input),
        magpie.models().catch(none),
        magpie.drawers().catch(none),
      ]);
      const keys = filterOptions(ledger).callerKey.map(({ id, name }) => ({ id, name }));
      const model = models.length ? pickDefaultModel(models, aiModel) : "";
      return ok({ card, model, keys, draws: drawers.length > 0 } satisfies CardAnswer);
    },

    // Has a model paint the ground of the card's pictures: a request the reader asked for, of their wish only.
    art: async (input) => {
      const theme = ART_THEMES.find((x) => x === arg(input, "theme")) ?? "space";
      try {
        return ok(await cardArt(magpie, theme, arg(input, "wish")));
      } catch (e) {
        return ok({ error: safeErrorMessage(e) }, 502);
      }
    },

    // Has the AI write the words of a card: a request the reader asked for, of the card's figures only.
    words: async (input) => {
      if (!ledger.ready) return ok({ error: unread() }, 409);
      const style = WORD_STYLES.find((s) => s === arg(input, "style")) ?? "praise";
      const avoid = Array.isArray(input.body?.avoid) ? input.body.avoid.map(str) : [];
      try {
        const models = await magpie.models();
        if (!models.length)
          throw new TextError(
            msg("No models are available in magpie. Enable at least one provider or model in magpie first."),
          );
        const card = await cardOf(input);
        const money = arg(input, "money") === "1";
        return ok(await cardWords(magpie, pickDefaultModel(models, aiModel), card, { style, money, avoid }));
      } catch (e) {
        return ok({ error: safeErrorMessage(e) }, 502);
      }
    },

    // The figures of a dashboard's query-bound panels, read again with the range and filters the reader set: `panels`
    // is a JSON list of each panel's kind and query. A query that cannot be read answers its own error.
    dashboard: async (input) => {
      let raw: unknown;
      try {
        raw = JSON.parse(arg(input, "panels") || "[]");
      } catch {
        raw = null;
      }
      if (!Array.isArray(raw) || !raw.length || raw.length > MAX_PANELS)
        return ok({ error: t("This dashboard's panels could not be read") }, 400);
      const panels = raw.map((x) => {
        try {
          const { kind, query } = parsePageQuery(x);
          return panelFigures(kind, query, { magpie, ledger });
        } catch (e) {
          return { items: [], unit: "", error: safeErrorMessage(e) };
        }
      });
      return ok({ panels } satisfies DashboardQueryResponse);
    },

    settings: async () =>
      ok({
        config: settingsView(),
        models: await listModels(magpie),
        localAddr: magpie.localAddr,
        canWrite: canWrite(),
        ...(store && !magpie.remote
          ? { kept: { bytes: await store.used(), archived: await archiveOn(settingsFile) } }
          : {}),
      } satisfies SettingsFetchResponse),

    "test-settings": async ({ body = {} }) => {
      try {
        const eff = configStore
          ? configStore.effective()
          : { url: magpie.remote ? magpie.base : "", key: magpie.key || "" };
        const testUrl = body.url !== undefined ? normalizeUrl(body.url) : eff.url;
        // The stored key belongs to the stored address; never send it to a different one.
        const sameTarget = testUrl === eff.url;
        const explicitKey = typeof body.key === "string" ? body.key.trim() : "";
        const testKey = body.clearKey ? "" : explicitKey || (sameTarget ? eff.key : "");
        const probe = new Magpie({
          url: testUrl,
          key: testKey,
          localAddr: magpie.localAddr,
          get: magpie.httpGet,
        });
        const checks: TestChecks = {
          reachable: false,
          adminOk: false,
          modelCount: 0,
          target: testUrl || t("Local ({addr})", { addr: probe.localAddr }),
          error: "",
          adminError: "",
        };
        try {
          await probe.fetchJson("usage/requests?period=today&limit=1", false);
          checks.reachable = true;
        } catch (e) {
          checks.error = safeErrorMessage(e);
        }
        if (checks.reachable && testKey) {
          try {
            const gk = await probe.fetchJson<{ keys?: unknown }>("admin/gateway-keys", true);
            checks.adminOk = Array.isArray(gk?.keys);
          } catch (e) {
            checks.adminError = safeErrorMessage(e);
          }
        }
        if (checks.reachable)
          checks.modelCount = (
            await probe.models().catch(debugFallback<string[]>("test the settings: read the model list", []))
          ).length;
        return ok({ ok: checks.reachable, checks } satisfies SettingsTestResponse);
      } catch (e) {
        return ok({ ok: false, error: safeErrorMessage(e) } satisfies SettingsTestResponse, 400);
      }
    },

    "save-settings": async ({ body = {} }) => {
      try {
        if (!configStore) throw new Error(t("Configuration persistence is not enabled in the current mode"));
        const prevUrl = configStore.effective().url;
        const url = body.url === undefined ? undefined : normalizeUrl(body.url);
        // A turn still running would send its conversation to the new address with its next request.
        if (url !== undefined && url !== prevUrl && !(await aiStore.stopTurns()))
          throw new Error(t("An action the assistant ran is still executing. Save again once it has finished."));
        const eff = configStore.save({
          url,
          key: typeof body.key === "string" ? body.key : undefined,
          clearKey: body.clearKey === true,
          aiModel: body.aiModel === undefined ? undefined : str(body.aiModel),
          showConversation: typeof body.showConversation === "boolean" ? body.showConversation : undefined,
          autoCompact: typeof body.autoCompact === "boolean" ? body.autoCompact : undefined,
          webTools: typeof body.webTools === "boolean" ? body.webTools : undefined,
          review: typeof body.review === "boolean" ? body.review : undefined,
          reviewModel: body.reviewModel === undefined ? undefined : str(body.reviewModel),
          keepGb: typeof body.keepGb === "number" ? body.keepGb : undefined,
        });
        void store?.run();
        if (typeof magpie.configure === "function") magpie.configure({ url: eff.url, key: eff.key });
        else magpie.clear?.();
        sessions.refresh();
        if (!showText()) {
          namer.forget();
          talks.forget();
          launches.forget();
        }
        viewCache.clear();
        magpie.warm?.();
        aiModel = eff.aiModel;
        source = eff.url;
        if (eff.url !== prevUrl) {
          if (typeof onUrlChanged === "function") {
            const swapped = onUrlChanged(eff);
            if (swapped?.ledger) ledger = swapped.ledger;
            if (swapped?.aiStore) {
              aiStore = swapped.aiStore;
              showOn(aiStore);
            }
            if (swapped?.review) review = swapped.review;
            if (swapped?.checks) checks = swapped.checks;
          } else {
            ledger.poll().catch(debugFallback("poll magpie's records"));
          }
        }
        review.settingsSaved();
        return ok({
          ok: true,
          config: settingsView(),
          hasAdmin: magpie.hasAdmin,
          source: sourceLabel(),
          canWrite: canWrite(),
          models: await listModels(magpie),
        } satisfies SettingsSaveResponse);
      } catch (e) {
        return ok({ ok: false, error: safeErrorMessage(e) } satisfies SettingsSaveResponse, 400);
      }
    },

    // Marks an item of Overview or Failures resolved (`sig` tells its trouble from the next), or with `undo` takes the
    // mark back.
    resolve: async (input) => {
      const id = arg(input, "id");
      if (!id) return ok({ error: "id is missing" }, 400);
      review.mark(id, arg(input, "sig"), arg(input, "undo") !== "1");
      return ok({ ok: true });
    },

    // Has the AI judge what is new now, answered once it has.
    review: async () => {
      await review.run(true);
      return ok({ ok: true });
    },

    // Keeps, renames or deletes one of the reader's own tabs over Analysis; answers all of them.
    tab: async (input) => {
      const id = arg(input, "tabId");
      try {
        return ok(
          arg(input, "tabDrop") === "1"
            ? tabs.remove(id)
            : tabs.save({ id, name: arg(input, "tabName"), q: arg(input, "tabQ") }),
        );
      } catch (e) {
        return ok({ error: safeErrorMessage(e) }, (e instanceof TextError && e.status) || 500);
      }
    },

    // The checks of which model an account answers with; their view asks again while one runs.
    checks: async ({ q }) => ok(q.get("live") ? checks.live() : await checksAnswer()),

    // Starts or stops a check, adds a round to one, or downloads a detector's library: requests the reader asked for.
    check: async (input) => {
      const act = arg(input, "checkAct");
      try {
        if (act === "stop") checks.stop();
        else if (act === "download") await checks.download(arg(input, "checkBy"));
        else if (act === "more") await checks.more(arg(input, "checkId"));
        else if (act === "client") await checks.nameClient(arg(input, "checkClient"), arg(input, "checkPath"));
        else if (act === "delete") checks.delete(arg(input, "checkRun"));
        else if (act === "restore") checks.restore();
        else if (act === "pause") await pausing.ask(checks.find(arg(input, "checkId")));
        else if (act === "pause-run") await pausing.confirm(arg(input, "checkId"));
        else if (act === "pause-cancel") pausing.cancel();
        else if (act === "pause-undo") await pausing.undo();
        else {
          const what: ToCheck = {
            detector: arg(input, "checkBy"),
            // A line a model: its name, the account it is compared with, and those to check.
            targets: arg(input, "checkTargets")
              .split("\n")
              .filter(Boolean)
              .map((line) => {
                const [model, reference, ...accounts] = line.split("\t");
                return { model, reference, accounts };
              }),
            efforts: arg(input, "checkEfforts")
              .split(",")
              .map((x) => (x === "default" ? "" : x)),
            speeds: arg(input, "checkSpeeds")
              .split(",")
              .map((x) => x === "fast"),
            rounds: Number(arg(input, "checkRounds")),
            parallel: Number(arg(input, "checkParallel")) || undefined,
            api: arg(input, "checkVia") === "api",
          };
          await checks.start(what);
          pausing.forget();
        }
        return ok(await checksAnswer());
      } catch (e) {
        return ok({ error: safeErrorMessage(e) }, (e instanceof TextError && e.status) || 502);
      }
    },

    // Lets a page under magpie web's proxy learn whether fetch reaches the service.
    ping: async () => ok({ ok: true }),

    // Whether the data of the view a page shows changed since it was built, by the state's
    // ledgerVersion (`lv`) and magpieVersion (`mv`); a visible page asks every 15–20 s and loads the
    // view again when it did. magpie's answers the view reads are asked for again once their TTL is
    // over, so a change of them shows at a later ask.
    version: async ({ q }) => {
      const view = resolveView(q);
      const given = (name: string): number => Number(q.get(name) || Number.NaN);
      const lv = given("lv");
      const mv = given("mv");
      let changed = false;
      if (view !== "ai") {
        const magpieChanged = changedVersion(MAGPIE_SOURCES[view], true) > mv;
        const now = Date.now();
        const { ui, win } = viewContext(magpie, ledger, q, now);
        const ledgerChanged = ledger.changedSince(lv, ledgerSpans(view, ui, win, now, q, ledger.clock));
        // The page names accounts by aliases it was sent with any view (`nv`).
        const namesChanged = q.has("nv") && q.get("nv") !== (await currentNames(magpie)).version;
        const rv = q.get("rv");
        const reviewChanged =
          rv !== null && (view === "overview" || view === "anomalies") && Number(rv) !== review.version;
        changed =
          !Number.isFinite(lv) ||
          !Number.isFinite(mv) ||
          magpieChanged ||
          ledgerChanged ||
          namesChanged ||
          reviewChanged;
      }
      return ok({
        changed,
        ledgerVersion: ledger.version,
        magpieVersion: magpieVersion(),
        build: uiBuild(),
      } satisfies VersionResponse);
    },
  };

  return {
    table,
    store: () => aiStore,
    pageState: async (q, token) => {
      const sid = resolveView(q) === "requests" ? q.get("sid") : null;
      const [{ body, status }, session] = await Promise.all([
        state(q, NOTHING_HELD),
        sid && ledger.ready ? readSession(new URLSearchParams({ id: sid, time: q.get("st") || "", end: "1" })) : null,
      ]);
      const page = { ...body, token, ...(session && "id" in session.body ? { session: session.body } : {}) };
      if (q.get("export") !== "csv") return { body: page, status };
      return { body: { ...page, exported: (await exportOf(q)).body }, status };
    },
    streamedThread: (st, q) => {
      let shown: { id: string; running: boolean } | null | undefined = null;
      if (st.view === "ai") shown = st.data?.activeThread;
      else if (q.get("coai") === "1") shown = st.coAiThread;
      return shown?.running ? aiStore.get(shown.id) : null;
    },
    active: () => {
      ledger.sync.active();
      lastSeen?.note();
    },
    health: () => (ledger.sync.stuck() ? { ok: false, error: "the ledger's sync has stopped moving" } : { ok: true }),
  };
}
