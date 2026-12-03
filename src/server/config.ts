// Plugin settings saved with mode 0600 under the user's config directory, so they are edited in a
// form instead of as JSON on magpie's plugin page. magpie's plugin options (passed in through the
// environment) still apply: a value saved here wins, an unset one falls back to the options.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { t } from "../shared/i18n.ts";
import type { ConfigPatch, ConfigPublicView, ConfigSource, ConfigValues } from "../shared/types.ts";

export function defaultConfigPath(): string {
  if (process.env.MAGPIE_STATS_CONFIG) return process.env.MAGPIE_STATS_CONFIG;
  return path.join(os.homedir(), ".config", "magpie", "magpie-stats-plugin", "config.json");
}

export function maskKey(key: unknown): string {
  const s = String(key || "").trim();
  if (!s) return "";
  if (s.length <= 10) return `••••${s.slice(-2)}`;
  const prefix = s.includes("-") ? s.slice(0, Math.min(8, s.indexOf("-") + 1)) : s.slice(0, 4);
  return `${prefix}••••${s.slice(-4)}`;
}

/** Validates an http(s) address and strips trailing slashes; empty input stays empty. */
export function normalizeUrl(raw: unknown): string {
  const s = String(raw || "").trim();
  if (!s) return "";
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new Error(t("远程地址格式无效，请输入完整的 http:// 或 https:// 地址"));
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error(t("远程地址只支持 http:// 或 https://"));
  }
  return s.replace(/\/+$/, "");
}

const KEYS = ["url", "key", "aiModel"] as const satisfies readonly (keyof ConfigValues)[];

export interface ConfigStoreOptions {
  /** Settings file; empty keeps the settings in memory only. */
  file?: string;
  /** magpie's plugin options. */
  defaults?: Partial<Record<keyof ConfigValues, unknown>>;
}

export class ConfigStore {
  file: string;
  defaults: ConfigValues;
  overrides: Partial<ConfigValues> = {};

  constructor({ file = defaultConfigPath(), defaults = {} }: ConfigStoreOptions = {}) {
    this.file = file;
    this.defaults = {
      url: String(defaults.url || "")
        .trim()
        .replace(/\/+$/, ""),
      key: String(defaults.key || "").trim(),
      aiModel: String(defaults.aiModel || "").trim(),
    };
    this.load();
  }

  load(): void {
    if (!this.file) return;
    try {
      const raw: unknown = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (raw && typeof raw === "object") {
        const src = raw as Record<string, unknown>;
        const next: Partial<ConfigValues> = {};
        if (typeof src.url === "string") next.url = src.url.trim().replace(/\/+$/, "");
        if (typeof src.key === "string") next.key = src.key.trim();
        if (typeof src.aiModel === "string") next.aiModel = src.aiModel.trim();
        this.overrides = next;
      }
    } catch {
      /* missing or corrupt file: use the defaults */
    }
  }

  effective(): ConfigValues {
    const pick = (k: keyof ConfigValues): string =>
      Object.hasOwn(this.overrides, k) ? (this.overrides[k] ?? "") : this.defaults[k];
    return { url: pick("url"), key: pick("key"), aiModel: pick("aiModel") };
  }

  sourceOf(k: keyof ConfigValues): ConfigSource {
    if (Object.hasOwn(this.overrides, k)) return "file";
    if (this.defaults[k]) return "plugin-options";
    return "none";
  }

  publicView(): ConfigPublicView {
    const eff = this.effective();
    return {
      url: eff.url,
      aiModel: eff.aiModel,
      hasKey: Boolean(eff.key),
      keyMasked: maskKey(eff.key),
      source: Object.fromEntries(KEYS.map((k) => [k, this.sourceOf(k)])) as Record<keyof ConfigValues, ConfigSource>,
      configPath: this.file || "",
    };
  }

  save(patch: ConfigPatch = {}): ConfigValues {
    const prevUrl = this.effective().url;
    const next: Partial<ConfigValues> = { ...this.overrides };
    if (patch.url !== undefined) {
      next.url = normalizeUrl(patch.url);
    }
    if (patch.aiModel !== undefined) {
      next.aiModel = String(patch.aiModel || "")
        .trim()
        .slice(0, 120);
    }
    const hasNewKey = typeof patch.key === "string" && patch.key.trim() !== "";
    // The stored key belongs to the stored address; never carry it over to a different one.
    const urlChanged = patch.url !== undefined && next.url !== prevUrl;
    if (patch.clearKey === true || (urlChanged && !hasNewKey)) {
      next.key = "";
    } else if (hasNewKey) {
      next.key = patch.key!.trim();
    }
    this.overrides = next;
    if (this.file) {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify({ ...next, updatedAt: new Date().toISOString() }, null, 2)}\n`, {
        mode: 0o600,
      });
      fs.renameSync(tmp, this.file);
    }
    return this.effective();
  }
}
