import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { t } from "../../shared/i18n";
import type {
  ConfigPublicView,
  ConfigSource,
  SettingsFetchResponse,
  SettingsSaveResponse,
  SettingsTestResponse,
  TestChecks,
} from "../../shared/types";
import { callMagpie, magpieOrigin } from "../magpieBridge";
import { call, HttpError, mode } from "../transport";
import { CheckIcon, ChevronIcon, SearchIcon } from "./Icons";
import { keepTabInside, matchItems, popStyle, useActiveRow } from "./Popovers";
import { BrandDot, imeKey } from "./Primitives";

function sourceLabel(src: ConfigSource): string {
  if (src === "file") return t("From page settings");
  if (src === "plugin-options") return t("From host plugin JSON");
  return t("Not set");
}

/** The service restarted with another token, and the transport loads the page again for the new one. */
const tokenExpired = (e: unknown): boolean => e instanceof HttpError && e.code === "token_expired";

/** How long magpie takes to start the plugin again after its options change, before the page loads again. */
const RESTART_WAIT_MS = 4000;

type TestResult = { ok: boolean; checks?: TestChecks; error?: string };

function testBannerKind(r: TestResult): string {
  if (!r.ok) return "bad";
  return r.checks?.adminError ? "warn" : "ok";
}

function adminStatusText(checks: TestChecks): string {
  if (checks.adminOk) return t("✓ OK");
  if (checks.adminError) return t("✕ Failed ({error})", { error: checks.adminError });
  return t("No key provided (basic usage only)");
}

function renderTestBody(r: TestResult): React.ReactNode {
  if (r.error) return <div>{t("Test failed: {error}", { error: r.error })}</div>;
  if (!r.checks) return null;
  return (
    <div>
      <div>
        <strong>{r.checks.reachable ? t("✓ Gateway connected") : t("✕ Cannot connect to gateway")}</strong>
        {" · "}
        <span>{r.checks.target}</span>
      </div>
      {r.checks.error && <div>{t("Error: {error}", { error: r.checks.error })}</div>}
      {r.checks.reachable && (
        <div>
          {t("Admin access: {status}", { status: adminStatusText(r.checks) })}
          {" · "}
          {t("Available models: {n}", { n: r.checks.modelCount })}
        </div>
      )}
    </div>
  );
}

/** The default model's picker: a searchable list whose first row, without a search, picks automatically (""). */
function ModelPickerMenu({
  rect,
  models,
  current,
  buttonRef,
  onPick,
  onClose,
}: {
  rect: DOMRect;
  models: string[];
  current: string;
  buttonRef: React.RefObject<HTMLButtonElement | null>;
  onPick: (model: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const menuRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const matched = useMemo(
    () =>
      matchItems(
        models.map((m) => ({ value: m, name: m })),
        query,
      ),
    [models, query],
  );
  const rows = query.trim()
    ? matched
    : [{ value: "", name: t("Auto-select (by available gateway model priority)") }, ...matched];
  const { active, setActive, listRef, onArrow } = useActiveRow(
    rows.length,
    Math.max(
      0,
      rows.findIndex((x) => x.value === current),
    ),
  );

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (menuRef.current?.contains(target) || buttonRef.current?.contains(target)) return;
      onClose();
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("resize", onClose);
    requestAnimationFrame(() => searchRef.current?.focus());
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("resize", onClose);
    };
  }, [buttonRef, onClose]);

  const pick = (row: { value: string } | undefined) => {
    if (!row) return;
    onPick(row.value);
    onClose();
  };

  return (
    <div
      ref={menuRef}
      className="cfg-picker-menu"
      role="listbox"
      style={popStyle(rect, rect.width)}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className="cfg-picker-search">
        <SearchIcon />
        <input
          ref={searchRef}
          type="search"
          placeholder={t("Search model name…")}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
          }}
          onKeyDown={(e) => {
            if (imeKey(e.nativeEvent) || onArrow(e)) return;
            if (e.key === "Enter") {
              e.preventDefault();
              pick(rows[active]);
            }
          }}
        />
      </div>
      <ul className="cfg-picker-list" ref={listRef}>
        {rows.map((row, i) => {
          const cur = row.value === current;
          return (
            <li
              key={row.value || "auto"}
              role="option"
              aria-selected={cur}
              data-i={i}
              className={`cfg-picker-opt${cur ? " cur" : ""}${i === active ? " sel" : ""}`}
              onMouseEnter={() => setActive(i)}
              onClick={() => pick(row)}
            >
              {row.value && <BrandDot name={row.value} />}
              <span className={row.value ? "label mono" : "label"}>{row.name}</span>
              {cur && (
                <span className="chk">
                  <CheckIcon />
                </span>
              )}
            </li>
          );
        })}
        {!matched.length && <li className="cfg-picker-empty">{t("No matching models")}</li>}
      </ul>
    </div>
  );
}

interface SettingsModalProps {
  open: boolean;
  initialSettings?: ConfigPublicView;
  /** The models the page state lists, which the dialog shows where it cannot ask the service (navigation mode). */
  models?: string[];
  onSaved: (resp: SettingsSaveResponse) => void;
  onClose: () => void;
}

export function SettingsModal({ open, initialSettings, models: pageModels, onSaved, onClose }: SettingsModalProps) {
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);

  const [config, setConfig] = useState<ConfigPublicView | null>(null);
  const [models, setModels] = useState<string[]>([]);
  const [localAddr, setLocalAddr] = useState("127.0.0.1:3425");
  const [canWrite, setCanWrite] = useState(false);
  // Where the page reaches the service only by page loads (behind a proxy that signs readers in by cookie),
  // the settings are saved through magpie's window, as the plugin's options (src/server/config.ts).
  const [viaMagpie, setViaMagpie] = useState(false);

  const [keyInput, setKeyInput] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [clearKey, setClearKey] = useState(false);
  const [urlInput, setUrlInput] = useState("");
  const [aiModelInput, setAiModelInput] = useState("");
  const [showConversation, setShowConversation] = useState(true);
  const [autoCompact, setAutoCompact] = useState(true);
  const [webTools, setWebTools] = useState(false);
  const [review, setReview] = useState(false);
  const [reviewModel, setReviewModel] = useState("");

  /** Which model is being picked: the assistant's, or the automatic review's. */
  const [picking, setPicking] = useState<"" | "assistant" | "review">("");
  const [pickerRect, setPickerRect] = useState<DOMRect | null>(null);
  /** The button the open picker belongs to. */
  const pickerBtnRef = useRef<HTMLButtonElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const formRef = useRef<HTMLFormElement | null>(null);
  const closePicker = useCallback(() => setPicking(""), []);

  const [loadError, setLoadError] = useState("");
  const [saveMsg, setSaveMsg] = useState<{ kind: "ok" | "bad"; text: string } | null>(null);
  const [testResult, setTestResult] = useState<TestResult | null>(null);

  const initSettingsRef = useRef(initialSettings);
  initSettingsRef.current = initialSettings;
  const pageModelsRef = useRef(pageModels);
  pageModelsRef.current = pageModels;

  const loadSettings = useCallback(async () => {
    const initCfg = initSettingsRef.current;
    setLoadError("");
    setSaveMsg(null);
    setTestResult(null);
    setKeyInput("");
    setClearKey(false);
    setShowKey(false);
    setPicking("");

    if (initCfg) {
      setConfig(initCfg);
      setUrlInput(initCfg.url || "");
      setAiModelInput(initCfg.aiModel || "");
      setShowConversation(initCfg.showConversation !== false);
      setAutoCompact(initCfg.autoCompact !== false);
      setWebTools(initCfg.webTools === true);
      setReview(initCfg.review === true);
      setReviewModel(initCfg.reviewModel || "");
    }
    setLoading(true);
    try {
      const navigation = (await mode()) === "navigate";
      setViaMagpie(navigation);
      if (navigation) {
        setModels(pageModelsRef.current || []);
        setCanWrite(false);
        if (!magpieOrigin()) {
          setLoadError(
            t("Settings cannot be saved from this page here; change the plugin's options on magpie's Plugins page."),
          );
        }
        return;
      }
      const data = await call<SettingsFetchResponse>("settings");
      setConfig(data.config);
      setModels(Array.isArray(data.models) ? data.models : []);
      setLocalAddr(data.localAddr || "127.0.0.1:3425");
      setCanWrite(Boolean(data.canWrite));
      setUrlInput(data.config.url || "");
      setAiModelInput(data.config.aiModel || "");
      setShowConversation(data.config.showConversation !== false);
      setAutoCompact(data.config.autoCompact !== false);
      setWebTools(data.config.webTools === true);
      setReview(data.config.review === true);
      setReviewModel(data.config.reviewModel || "");
    } catch (e) {
      if (tokenExpired(e)) return;
      setLoadError(
        t(
          "The settings API cannot be accessed directly in this environment (if you just updated the Cloudflare Access Cookie, sign in again and retry, or update settings in the local desktop app).",
        ),
      );
    } finally {
      setLoading(false);
    }
  }, []);

  const wasOpenRef = useRef(false);
  useEffect(() => {
    if (open && !wasOpenRef.current) void loadSettings();
    wasOpenRef.current = open;
  }, [open, loadSettings]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !imeKey(e)) {
        if (picking) {
          e.stopPropagation();
          setPicking("");
          pickerBtnRef.current?.focus();
        } else {
          onClose();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, picking, onClose]);

  // A modal dialog: it takes the focus when it opens, Tab and Shift+Tab go round its own controls, and on closing the
  // focus goes back to what held it, such as the Settings button.
  useEffect(() => {
    if (!open) return;
    const back = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    formRef.current?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (dialogRef.current) keepTabInside(dialogRef.current, e);
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      if (back?.isConnected) back.focus({ preventScroll: true });
    };
  }, [open]);

  if (!open) return null;

  const handleTest = async () => {
    setTesting(true);
    setTestResult(null);
    setSaveMsg(null);
    try {
      const data = await call<SettingsTestResponse>(
        "settings",
        {},
        { body: { action: "test", url: urlInput.trim(), key: keyInput.trim(), clearKey } },
      );
      setTestResult({ ok: Boolean(data.ok), checks: data.checks, error: data.error });
    } catch (err) {
      if (tokenExpired(err)) return;
      setTestResult({ ok: false, error: err instanceof Error ? err.message : t("Network request failed") });
    } finally {
      setTesting(false);
    }
  };

  /** Saves into the plugin's options through magpie's window; magpie then starts the plugin again with them. */
  const saveThroughMagpie = async () => {
    const url = urlInput.trim().replace(/\/+$/, "");
    if (url && !/^https?:\/\/[^/]/i.test(url)) {
      throw new Error(t("Invalid remote URL format. Enter a full http:// or https:// URL."));
    }
    const current = (await callMagpie<Record<string, unknown> | null>("options.get")) || {};
    const now = new Date().toISOString();
    // The saved key belongs to the saved address: a new address without a new key clears it.
    const keySet = Boolean(keyInput.trim()) || clearKey || url !== (config?.url || "");
    await callMagpie("options.set", {
      options: {
        ...current,
        url,
        aiModel: aiModelInput.trim(),
        showConversation,
        autoCompact,
        webTools,
        review,
        reviewModel,
        key: keySet ? keyInput.trim() : (current.key ?? ""),
        savedAt: now,
        ...(keySet ? { keySavedAt: now } : {}),
      },
    });
    setKeyInput("");
    setClearKey(false);
    setSaveMsg({ kind: "ok", text: t("Saved. magpie starts the plugin again with these settings…") });
    setTimeout(() => window.location.reload(), RESTART_WAIT_MS);
  };

  const handleSave = async (e: React.SyntheticEvent) => {
    e.preventDefault();
    if (viaMagpie) {
      setSaving(true);
      setSaveMsg(null);
      try {
        await saveThroughMagpie();
      } catch (err) {
        setSaveMsg({ kind: "bad", text: err instanceof Error ? err.message : t("Failed to save") });
        setSaving(false);
      }
      return;
    }
    setSaving(true);
    setSaveMsg(null);
    try {
      const data = await call<SettingsSaveResponse>(
        "settings",
        {},
        {
          body: {
            action: "save",
            url: urlInput.trim(),
            key: keyInput.trim(),
            clearKey,
            aiModel: aiModelInput.trim(),
            showConversation,
            autoCompact,
            webTools,
            review,
            reviewModel,
          },
        },
      );
      if (!data.ok) throw new Error(data.error || t("Failed to save"));
      if (data.config) setConfig(data.config);
      if (Array.isArray(data.models)) setModels(data.models);
      setCanWrite(Boolean(data.canWrite));
      setKeyInput("");
      setClearKey(false);
      setSaveMsg({ kind: "ok", text: t("Settings saved and applied. Refreshing data…") });
      onSaved(data);
      setTimeout(onClose, 450);
    } catch (err) {
      if (tokenExpired(err)) return;
      setSaveMsg({ kind: "bad", text: err instanceof Error ? err.message : t("Failed to save") });
    } finally {
      setSaving(false);
    }
  };

  const [keyHelpBefore, keyHelpAfter] = viaMagpie
    ? [
        t(
          "Optional for viewing usage and request details. Providing an admin key unlocks gateway key limits, account group mappings, and deep diagnostics in the AI assistant. Saved in the plugin's options in magpie.",
        ),
        "",
      ]
    : t(
        "Optional for viewing usage and request details. Providing an admin key unlocks gateway key limits, account group mappings, and deep diagnostics in the AI assistant. Saved to a local file with {mode} permissions.",
      ).split("{mode}");

  const modelOptions = [...models];
  for (const m of [reviewModel, aiModelInput]) if (m && !modelOptions.includes(m)) modelOptions.unshift(m);
  const effectiveHasKey = clearKey ? Boolean(keyInput.trim()) : Boolean(keyInput.trim() || config?.hasKey);
  const newAddress = config !== null && urlInput.trim().replace(/\/+$/, "") !== config.url;

  /** A button that shows the model picked for `which` and opens the list of models under it. */
  const modelPicker = (which: "assistant" | "review", id: string, model: string, none: string) => (
    <button
      id={id}
      type="button"
      className={`cfg-picker-btn${picking === which ? " open" : ""}`}
      aria-haspopup="listbox"
      aria-expanded={picking === which}
      disabled={loading || saving}
      onClick={(e) => {
        pickerBtnRef.current = e.currentTarget;
        setPickerRect(e.currentTarget.getBoundingClientRect());
        setPicking(picking === which ? "" : which);
      }}
    >
      {model && <BrandDot name={model} />}
      <span className={`cfg-picker-val${model ? " mono" : " is-auto"}`}>{model || none}</span>
      <span className="cfg-picker-chev">
        <ChevronIcon />
      </span>
    </button>
  );
  const picked = picking === "review" ? reviewModel : aiModelInput;

  return (
    <div
      ref={dialogRef}
      className="cfg-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="cfg-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <form ref={formRef} className="cfg-modal" tabIndex={-1} onSubmit={handleSave}>
        <div className="cfg-head">
          <div>
            <h2 className="cfg-title" id="cfg-modal-title">
              {t("Plugin settings")}
            </h2>
            <p className="cfg-sub">
              {t(
                "No need to edit JSON manually on the magpie plugins page. Changes take effect immediately after saving.",
              )}
            </p>
          </div>
          <button type="button" className="cfg-close" onClick={onClose} aria-label={t("Close settings")}>
            ×
          </button>
        </div>

        <div className="cfg-status">
          <span className="cfg-pill">{urlInput.trim() || t("Local {addr}", { addr: localAddr })}</span>
          <span className={`cfg-pill ${effectiveHasKey ? "ok" : "warn"}`}>
            {effectiveHasKey ? t("Admin key configured") : t("Admin key not configured (basic usage only)")}
          </span>
          {canWrite && <span className="cfg-pill ok">{t("Supports AI config changes")}</span>}
        </div>

        {loadError && <div className="cfg-banner warn">{loadError}</div>}

        <div className="cfg-field">
          <div className="cfg-label-row">
            <label className="cfg-label" htmlFor="cfg-key-input">
              {t("Magpie admin key")}
            </label>
            {config && <span className="cfg-source">{sourceLabel(config.source.key)}</span>}
          </div>
          <div className="cfg-input-row">
            <input
              id="cfg-key-input"
              className="cfg-input mono"
              type={showKey ? "text" : "password"}
              // browsers fill a saved password into a password field marked "off", never into a new one
              autoComplete="new-password"
              spellCheck={false}
              value={keyInput}
              onChange={(e) => {
                setKeyInput(e.target.value);
                if (e.target.value) setClearKey(false);
              }}
              placeholder={
                config?.hasKey && !clearKey
                  ? t("Leave blank to keep the current key")
                  : t("Admin gateway key, e.g. mstats-…")
              }
              disabled={loading || saving}
            />
            <button type="button" className="cfg-mini-btn" onClick={() => setShowKey((v) => !v)} disabled={!keyInput}>
              {showKey ? t("Hide") : t("Show")}
            </button>
          </div>
          {config?.hasKey && (
            <div className="cfg-key-meta">
              <span>
                {clearKey ? (
                  t("Marked for clearing (takes effect after saving)")
                ) : (
                  <>
                    {t("Currently saved: ")}
                    <code className="mono">{config.keyMasked}</code>
                  </>
                )}
              </span>
              <button
                type="button"
                className={`cfg-mini-btn ${clearKey ? "" : "danger"}`}
                style={{ height: 24, padding: "0 8px", fontSize: 11 }}
                onClick={() => {
                  setClearKey((v) => !v);
                  if (!clearKey) setKeyInput("");
                }}
              >
                {clearKey ? t("Undo clear") : t("Clear key")}
              </button>
            </div>
          )}
          <p className="cfg-help">
            {keyHelpBefore}
            {!viaMagpie && <code>0600</code>}
            {keyHelpAfter}
          </p>
        </div>

        <div className="cfg-field">
          <div className="cfg-label-row">
            <label className="cfg-label" htmlFor="cfg-url-input">
              {t("Remote Magpie address (optional)")}
            </label>
            {config && <span className="cfg-source">{sourceLabel(config.source.url)}</span>}
          </div>
          <input
            id="cfg-url-input"
            className="cfg-input mono"
            type="text"
            autoComplete="off"
            spellCheck={false}
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            placeholder={t("Leave blank for {url}", { url: `http://${localAddr}` })}
            disabled={loading || saving}
          />
          <p className="cfg-help">
            {newAddress
              ? t(
                  "The assistant's chats stay with the current address and show again when you change back to it. A reply still running is stopped.",
                )
              : t("Fill in only when monitoring magpie on another machine; leave blank when connecting locally.")}
          </p>
        </div>

        <div className="cfg-field">
          <div className="cfg-label-row">
            <label className="cfg-label" htmlFor="cfg-model-picker">
              {t("AI assistant default model")}
            </label>
            {config && <span className="cfg-source">{sourceLabel(config.source.aiModel)}</span>}
          </div>
          {modelPicker(
            "assistant",
            "cfg-model-picker",
            aiModelInput,
            t("Auto-select (by available gateway model priority)"),
          )}
        </div>

        <div className="cfg-field">
          <div className="cfg-label-row">
            <label className="cfg-label cfg-check" htmlFor="cfg-review">
              <input
                id="cfg-review"
                type="checkbox"
                checked={review}
                onChange={(e) => setReview(e.target.checked)}
                disabled={loading || saving}
              />
              {t("Have the AI judge errors and events by itself")}
            </label>
            {config && <span className="cfg-source">{sourceLabel(config.source.review)}</span>}
          </div>
          <p className="cfg-help">
            {t(
              "Every few minutes, also while this page is closed, the AI reads what is new among errors, account states and events, and Overview says whether each is a problem, what happened and what to do. It changes nothing. It asks at most 24 times a day, a few thousand tokens each; account names and error messages go to the model.",
            )}
          </p>
          {review && modelPicker("review", "cfg-review-model", reviewModel, t("Same model as the assistant"))}
        </div>

        <div className="cfg-field">
          <div className="cfg-label-row">
            <label className="cfg-label cfg-check" htmlFor="cfg-conversation">
              <input
                id="cfg-conversation"
                type="checkbox"
                checked={showConversation}
                onChange={(e) => setShowConversation(e.target.checked)}
                disabled={loading || saving}
              />
              {t("Show conversation content")}
            </label>
            {config && <span className="cfg-source">{sourceLabel(config.source.conversation)}</span>}
          </div>
          <p className="cfg-help">
            {t(
              "A session opened in Requests & sessions shows what was asked and answered, as magpie on this machine keeps it, and the AI assistant can read it to answer you. When off, the page shows only the session's requests, and the assistant reads no conversation either.",
            )}
          </p>
        </div>

        <div className="cfg-field">
          <div className="cfg-label-row">
            <label className="cfg-label cfg-check" htmlFor="cfg-compact">
              <input
                id="cfg-compact"
                type="checkbox"
                checked={autoCompact}
                onChange={(e) => setAutoCompact(e.target.checked)}
                disabled={loading || saving}
              />
              {t("Compact long AI chats automatically")}
            </label>
            {config && <span className="cfg-source">{sourceLabel(config.source.compact)}</span>}
          </div>
          <p className="cfg-help">
            {t(
              "When a chat's history nears what the model's window leaves for it, the AI summarises the earlier conversation and goes on from the summary. When off, the earliest results and turns are cut instead.",
            )}
          </p>
        </div>

        <div className="cfg-field">
          <div className="cfg-label-row">
            <label className="cfg-label cfg-check" htmlFor="cfg-web-tools">
              <input
                id="cfg-web-tools"
                type="checkbox"
                checked={webTools}
                onChange={(e) => setWebTools(e.target.checked)}
                disabled={loading || saving}
              />
              {t("Let the AI assistant search the web and read web pages")}
            </label>
            {config && <span className="cfg-source">{sourceLabel(config.source.webTools)}</span>}
          </div>
          <p className="cfg-help">
            {t(
              "When on, the search words and web addresses the assistant writes leave this computer. A guard stops keys, account emails and long passages of session text, but not other data the assistant has read.",
            )}
          </p>
        </div>

        {testResult && <div className={`cfg-banner ${testBannerKind(testResult)}`}>{renderTestBody(testResult)}</div>}

        {saveMsg && <div className={`cfg-banner ${saveMsg.kind}`}>{saveMsg.text}</div>}

        {viaMagpie && !loadError && (
          <p className="cfg-help">
            {t(
              "In this browser the page reaches the plugin only by loading again, so the settings are saved through magpie as the plugin's options; magpie starts the plugin again to apply them, which briefly restarts its other plugins too.",
            )}
          </p>
        )}

        <div className="cfg-foot">
          {viaMagpie ? (
            <span />
          ) : (
            <button
              type="button"
              className="cfg-btn-sec"
              onClick={handleTest}
              disabled={testing || saving || loading || Boolean(loadError)}
            >
              {testing ? t("Testing…") : t("Test connection")}
            </button>
          )}
          <div className="cfg-foot-right">
            <button type="button" className="cfg-btn-sec" onClick={onClose} disabled={saving}>
              {t("Cancel")}
            </button>
            {/* A sandboxed host can block native submission before the form receives a submit event. */}
            <button
              type="submit"
              className="cfg-btn-pri"
              onClick={handleSave}
              disabled={saving || loading || Boolean(loadError)}
            >
              {saving ? t("Saving…") : t("Save and apply")}
            </button>
          </div>
        </div>
      </form>

      {picking && pickerRect && (
        <ModelPickerMenu
          rect={pickerRect}
          models={modelOptions}
          current={picked}
          buttonRef={pickerBtnRef}
          onPick={(m) => {
            if (picking === "review") setReviewModel(m);
            else setAiModelInput(m);
            // The menu's search field, which held the focus, goes with the menu.
            pickerBtnRef.current?.focus();
          }}
          onClose={closePicker}
        />
      )}
    </div>
  );
}
