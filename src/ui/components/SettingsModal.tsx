import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { t } from "../../shared/i18n";
import type {
  ConfigSource,
  PluginState,
  SettingsConfig,
  SettingsFetchResponse,
  SettingsSaveResponse,
  SettingsTestResponse,
  TestChecks,
} from "../types";
import { BrandDot, CheckIcon, ChevronIcon, SearchIcon } from "./Primitives";

function readInitialState(): PluginState | null {
  try {
    const el = document.getElementById("state");
    if (el?.textContent) return JSON.parse(el.textContent) as PluginState;
  } catch {
    /* ignore */
  }
  return null;
}

function sourceLabel(src: ConfigSource): string {
  if (src === "file") return t("来自页面设置");
  if (src === "plugin-options") return t("来自宿主插件 JSON");
  return t("未设置");
}

function apiUrl(token: string): string {
  return `?format=settings&token=${encodeURIComponent(token)}`;
}

type TestResult = { ok: boolean; checks?: TestChecks; error?: string };

function testBannerKind(r: TestResult): string {
  if (!r.ok) return "bad";
  return r.checks?.adminError ? "warn" : "ok";
}

function adminStatusText(checks: TestChecks): string {
  if (checks.adminOk) return t("✓ 正常");
  if (checks.adminError) return t("✕ 失败（{error}）", { error: checks.adminError });
  return t("未提供 Key（仅基础用量）");
}

function renderTestBody(r: TestResult): React.ReactNode {
  if (r.error) return <div>{t("测试失败：{error}", { error: r.error })}</div>;
  if (!r.checks) return null;
  return (
    <div>
      <div>
        <strong>{r.checks.reachable ? t("✓ 网关连通正常") : t("✕ 无法连接网关")}</strong>
        {" · "}
        <span>{r.checks.target}</span>
      </div>
      {r.checks.error && <div>{t("错误：{error}", { error: r.checks.error })}</div>}
      {r.checks.reachable && (
        <div>
          {t("管理权限：{status}", { status: adminStatusText(r.checks) })}
          {" · "}
          {t("可用模型：{n} 个", { n: r.checks.modelCount })}
        </div>
      )}
    </div>
  );
}

interface SettingsModalProps {
  open: boolean;
  token?: string;
  initialSettings?: SettingsConfig;
  onSaved?: (resp: SettingsSaveResponse) => void;
  onClose: () => void;
}

export function SettingsModal({ open, token: propToken, initialSettings, onSaved, onClose }: SettingsModalProps) {
  const [token, setToken] = useState(propToken || "");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);

  const [config, setConfig] = useState<SettingsConfig | null>(null);
  const [models, setModels] = useState<string[]>([]);
  const [localAddr, setLocalAddr] = useState("127.0.0.1:3425");
  const [canWrite, setCanWrite] = useState(false);

  const [keyInput, setKeyInput] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [clearKey, setClearKey] = useState(false);
  const [urlInput, setUrlInput] = useState("");
  const [aiModelInput, setAiModelInput] = useState("");

  // 自定义可搜索模型选择器状态
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [modelQuery, setModelQuery] = useState("");
  const [pickerRect, setPickerRect] = useState<DOMRect | null>(null);
  const pickerBtnRef = useRef<HTMLButtonElement | null>(null);
  const pickerMenuRef = useRef<HTMLDivElement | null>(null);
  const pickerSearchRef = useRef<HTMLInputElement | null>(null);

  const [loadError, setLoadError] = useState("");
  const [saveMsg, setSaveMsg] = useState<{ kind: "ok" | "bad"; text: string } | null>(null);
  const [testResult, setTestResult] = useState<TestResult | null>(null);

  const propTokenRef = useRef(propToken);
  propTokenRef.current = propToken;
  const initSettingsRef = useRef(initialSettings);
  initSettingsRef.current = initialSettings;

  const loadSettings = useCallback(async () => {
    const st = readInitialState();
    const tk = propTokenRef.current || st?.token || "";
    const initCfg = initSettingsRef.current || st?.settings;
    setToken(tk);
    setLoadError("");
    setSaveMsg(null);
    setTestResult(null);
    setKeyInput("");
    setClearKey(false);
    setShowKey(false);
    setModelPickerOpen(false);
    setModelQuery("");

    if (initCfg) {
      setConfig(initCfg);
      setUrlInput(initCfg.url || "");
      setAiModelInput(initCfg.aiModel || "");
    }
    if (!tk) {
      setLoadError(t("当前页面缺少会话令牌，请刷新后重试。"));
      return;
    }
    setLoading(true);
    try {
      const res = await fetch(apiUrl(tk), { credentials: "include", cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as SettingsFetchResponse;
      setConfig(data.config);
      setModels(Array.isArray(data.models) ? data.models : []);
      setLocalAddr(data.localAddr || "127.0.0.1:3425");
      setCanWrite(Boolean(data.canWrite));
      setUrlInput(data.config.url || "");
      setAiModelInput(data.config.aiModel || "");
    } catch {
      setLoadError(
        t("当前环境无法直接访问设置接口（若刚调整 Cloudflare Access Cookie，请重新登录后再试，或在本机桌面端修改）。"),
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
      if (e.key === "Escape") {
        if (modelPickerOpen) {
          e.stopPropagation();
          setModelPickerOpen(false);
        } else {
          onClose();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, modelPickerOpen, onClose]);

  useEffect(() => {
    if (!modelPickerOpen) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (pickerMenuRef.current?.contains(target) || pickerBtnRef.current?.contains(target)) {
        return;
      }
      setModelPickerOpen(false);
    };
    const onResize = () => setModelPickerOpen(false);
    document.addEventListener("mousedown", onDown);
    window.addEventListener("resize", onResize);
    requestAnimationFrame(() => pickerSearchRef.current?.focus());
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("resize", onResize);
    };
  }, [modelPickerOpen]);

  if (!open) return null;

  const handleTest = async () => {
    if (!token) return;
    setTesting(true);
    setTestResult(null);
    setSaveMsg(null);
    try {
      const res = await fetch(apiUrl(token), {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "text/plain;charset=UTF-8" },
        body: JSON.stringify({
          action: "test",
          url: urlInput.trim(),
          key: keyInput.trim(),
          clearKey,
        }),
        cache: "no-store",
      });
      const data = (await res.json()) as SettingsTestResponse;
      if (!res.ok) {
        setTestResult({ ok: false, error: data.error || `HTTP ${res.status}` });
      } else {
        setTestResult({ ok: Boolean(data.ok), checks: data.checks, error: data.error });
      }
    } catch (err) {
      setTestResult({ ok: false, error: err instanceof Error ? err.message : t("网络请求失败") });
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token) return;
    setSaving(true);
    setSaveMsg(null);
    try {
      const res = await fetch(apiUrl(token), {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "text/plain;charset=UTF-8" },
        body: JSON.stringify({
          action: "save",
          url: urlInput.trim(),
          key: keyInput.trim(),
          clearKey,
          aiModel: aiModelInput.trim(),
        }),
        cache: "no-store",
      });
      const data = (await res.json()) as SettingsSaveResponse;
      if (!res.ok || !data.ok) {
        throw new Error(data.error || t("保存失败（HTTP {status}）", { status: res.status }));
      }
      if (data.config) setConfig(data.config);
      if (Array.isArray(data.models)) setModels(data.models);
      setCanWrite(Boolean(data.canWrite));
      setKeyInput("");
      setClearKey(false);
      setSaveMsg({ kind: "ok", text: t("设置已保存并立即生效，正在刷新数据…") });
      onSaved?.(data);
      window.__magpieRefreshAfterSettings?.(data);
      setTimeout(() => {
        onClose();
        if (!onSaved && !window.__magpieRefreshAfterSettings) window.location.reload();
      }, 450);
    } catch (err) {
      setSaveMsg({ kind: "bad", text: err instanceof Error ? err.message : t("保存失败") });
    } finally {
      setSaving(false);
    }
  };

  const [keyHelpBefore, keyHelpAfter] = t(
    "不填也能看用量和明细；填管理 Key 后解锁网关 Key 限额、账号组映射和 AI 助手的深度诊断。保存在本机 {mode} 权限文件中。",
  ).split("{mode}");

  const modelOptions = [...models];
  if (aiModelInput && !modelOptions.includes(aiModelInput)) modelOptions.unshift(aiModelInput);
  const qLower = modelQuery.trim().toLowerCase();
  const filteredModels = qLower ? modelOptions.filter((m) => m.toLowerCase().includes(qLower)) : modelOptions;
  const effectiveHasKey = clearKey ? Boolean(keyInput.trim()) : Boolean(keyInput.trim() || config?.hasKey);

  const toggleModelPicker = () => {
    if (loading || saving) return;
    if (modelPickerOpen) {
      setModelPickerOpen(false);
      return;
    }
    const r = pickerBtnRef.current?.getBoundingClientRect() || null;
    setPickerRect(r);
    setModelQuery("");
    setModelPickerOpen(true);
  };

  const pickerMenuStyle = (): React.CSSProperties => {
    if (!pickerRect) return {};
    const spaceBelow = window.innerHeight - pickerRect.bottom - 12;
    const openUp = spaceBelow < 220 && pickerRect.top > spaceBelow;
    return {
      left: Math.max(8, Math.min(pickerRect.left, window.innerWidth - pickerRect.width - 8)),
      width: pickerRect.width,
      ...(openUp ? { bottom: window.innerHeight - pickerRect.top + 6 } : { top: pickerRect.bottom + 6 }),
    };
  };

  return (
    <div
      className="cfg-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="cfg-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <form className="cfg-modal" onSubmit={handleSave}>
        <div className="cfg-head">
          <div>
            <h2 className="cfg-title" id="cfg-modal-title">
              {t("插件设置")}
            </h2>
            <p className="cfg-sub">{t("无需在 magpie 插件页手写 JSON，保存后立即生效。")}</p>
          </div>
          <button type="button" className="cfg-close" onClick={onClose} aria-label={t("关闭设置")}>
            ×
          </button>
        </div>

        <div className="cfg-status">
          <span className="cfg-pill">{urlInput.trim() || t("本机 {addr}", { addr: localAddr })}</span>
          <span className={`cfg-pill ${effectiveHasKey ? "ok" : "warn"}`}>
            {effectiveHasKey ? t("管理 Key 已配置") : t("未配置管理 Key（仅基础用量）")}
          </span>
          {canWrite && <span className="cfg-pill ok">{t("支持 AI 改配置")}</span>}
        </div>

        {loadError && <div className="cfg-banner warn">{loadError}</div>}

        <div className="cfg-field">
          <div className="cfg-label-row">
            <label className="cfg-label" htmlFor="cfg-key-input">
              {t("Magpie 管理 Key")}
            </label>
            {config && <span className="cfg-source">{sourceLabel(config.source.key)}</span>}
          </div>
          <div className="cfg-input-row">
            <input
              id="cfg-key-input"
              className="cfg-input mono"
              type={showKey ? "text" : "password"}
              autoComplete="off"
              spellCheck={false}
              value={keyInput}
              onChange={(e) => {
                setKeyInput(e.target.value);
                if (e.target.value) setClearKey(false);
              }}
              placeholder={
                config?.hasKey && !clearKey
                  ? t("留空保持当前 Key 不变，输入新 Key 可覆盖")
                  : t("输入带有管理权限的网关 Key（如 mstats-...）")
              }
              disabled={loading || saving}
            />
            <button type="button" className="cfg-mini-btn" onClick={() => setShowKey((v) => !v)} disabled={!keyInput}>
              {showKey ? t("隐藏") : t("显示")}
            </button>
          </div>
          {config?.hasKey && (
            <div className="cfg-key-meta">
              <span>
                {clearKey ? (
                  t("已标记清除（点击保存后生效）")
                ) : (
                  <>
                    {t("当前已存：")}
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
                {clearKey ? t("撤销清除") : t("清除 Key")}
              </button>
            </div>
          )}
          <p className="cfg-help">
            {keyHelpBefore}
            <code>0600</code>
            {keyHelpAfter}
          </p>
        </div>

        <div className="cfg-field">
          <div className="cfg-label-row">
            <label className="cfg-label" htmlFor="cfg-url-input">
              {t("远程 Magpie 地址（可选）")}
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
            placeholder={t("留空默认连接本机（http://{addr}）", { addr: localAddr })}
            disabled={loading || saving}
          />
          <p className="cfg-help">{t("仅在监控另一台机器上的 magpie 时填写；连接本机请保持为空。")}</p>
        </div>

        <div className="cfg-field">
          <div className="cfg-label-row">
            <label className="cfg-label" htmlFor="cfg-model-picker">
              {t("AI 助手默认模型")}
            </label>
            {config && <span className="cfg-source">{sourceLabel(config.source.aiModel)}</span>}
          </div>
          <button
            ref={pickerBtnRef}
            id="cfg-model-picker"
            type="button"
            className={`cfg-picker-btn${modelPickerOpen ? " open" : ""}`}
            aria-haspopup="listbox"
            aria-expanded={modelPickerOpen}
            disabled={loading || saving}
            onClick={toggleModelPicker}
          >
            {aiModelInput && <BrandDot name={aiModelInput} />}
            <span className={`cfg-picker-val${aiModelInput ? " mono" : " is-auto"}`}>
              {aiModelInput || t("自动选择（按网关可用模型优先级）")}
            </span>
            <span className="cfg-picker-chev">
              <ChevronIcon />
            </span>
          </button>
        </div>

        {testResult && <div className={`cfg-banner ${testBannerKind(testResult)}`}>{renderTestBody(testResult)}</div>}

        {saveMsg && <div className={`cfg-banner ${saveMsg.kind}`}>{saveMsg.text}</div>}

        <div className="cfg-foot">
          <button
            type="button"
            className="cfg-btn-sec"
            onClick={handleTest}
            disabled={testing || saving || loading || Boolean(loadError)}
          >
            {testing ? t("测试中…") : t("测试连接")}
          </button>
          <div className="cfg-foot-right">
            <button type="button" className="cfg-btn-sec" onClick={onClose} disabled={saving}>
              {t("取消")}
            </button>
            <button type="submit" className="cfg-btn-pri" disabled={saving || loading || Boolean(loadError)}>
              {saving ? t("保存中…") : t("保存并生效")}
            </button>
          </div>
        </div>
      </form>

      {modelPickerOpen && (
        <div
          ref={pickerMenuRef}
          className="cfg-picker-menu"
          role="listbox"
          style={pickerMenuStyle()}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <div className="cfg-picker-search">
            <SearchIcon />
            <input
              ref={pickerSearchRef}
              type="search"
              placeholder={t("搜索模型名称…")}
              value={modelQuery}
              onChange={(e) => setModelQuery(e.target.value)}
            />
          </div>
          <ul className="cfg-picker-list">
            {!qLower && (
              <li
                role="option"
                aria-selected={!aiModelInput}
                className={`cfg-picker-opt${!aiModelInput ? " cur" : ""}`}
                onClick={() => {
                  setAiModelInput("");
                  setModelPickerOpen(false);
                }}
              >
                <span className="label">{t("自动选择（按网关可用模型优先级）")}</span>
                {!aiModelInput && (
                  <span className="chk">
                    <CheckIcon />
                  </span>
                )}
              </li>
            )}
            {filteredModels.length > 0 ? (
              filteredModels.map((m) => (
                <li
                  key={m}
                  role="option"
                  aria-selected={aiModelInput === m}
                  className={`cfg-picker-opt${aiModelInput === m ? " cur" : ""}`}
                  onClick={() => {
                    setAiModelInput(m);
                    setModelPickerOpen(false);
                  }}
                >
                  <BrandDot name={m} />
                  <span className="label mono">{m}</span>
                  {aiModelInput === m && (
                    <span className="chk">
                      <CheckIcon />
                    </span>
                  )}
                </li>
              ))
            ) : (
              <li className="cfg-picker-empty">{t("没有匹配的模型")}</li>
            )}
          </ul>
        </div>
      )}
    </div>
  );
}
