// Plugin settings saved with mode 0600 under the user's config directory, so they are edited in a
// form instead of as JSON on magpie's plugin page. magpie's plugin options (passed in through the
// environment) still apply: the later of the two wins. A value saved here wins over the options it was
// saved beside; an option changed after it on magpie's plugin page wins over it. Where the page cannot
// reach this service the settings form saves through magpie's window, into the options, and notes when:
// `savedAt` makes the address and the model options win (the form writes the values in effect for what
// the reader left alone), and `keySavedAt` the key, which the form sets only when the reader set or
// cleared it, since the page never sees a saved key. An unset value falls back to the options.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { t } from "../shared/i18n.ts";
import {
  type ConfigPatch,
  type ConfigPublicView,
  type ConfigSource,
  type ConfigValues,
  KEEP_SIZES,
} from "../shared/types.ts";

export function defaultConfigPath(): string {
  if (process.env.MAGPIE_INSIGHTS_CONFIG) return process.env.MAGPIE_INSIGHTS_CONFIG;
  return path.join(os.homedir(), ".config", "magpie", "magpie-insights", "config.json");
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
    throw new Error(t("Invalid remote URL format. Enter a full http:// or https:// URL."));
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error(t("Remote URL only supports http:// or https://"));
  }
  return s.replace(/\/+$/, "");
}

const KEYS = [
  "url",
  "key",
  "aiModel",
  "conversation",
  "compact",
  "webTools",
  "review",
  "reviewModel",
  "keep",
] as const satisfies readonly (keyof ConfigValues)[];

/** When the settings form last saved the options through magpie's window: all of them, and the key. */
export interface FormSaves {
  all: string;
  key: string;
}

/** A size the settings offer, as they keep it; "" for any other. */
const keepSize = (v: unknown): string => (KEEP_SIZES.some((n) => String(n) === String(v)) ? String(v) : "");

type Fingerprints = Record<keyof ConfigValues, string> & { savedAt?: string; keySavedAt?: string };

const digest = (x: string): string => createHash("sha256").update(x).digest("hex").slice(0, 16);

/** Which option values a save was made beside, without the key itself. */
function fingerprints(v: ConfigValues, saves: FormSaves): Fingerprints {
  return {
    url: digest(v.url),
    key: digest(v.key),
    aiModel: digest(v.aiModel),
    conversation: digest(v.conversation),
    compact: digest(v.compact),
    webTools: digest(v.webTools),
    review: digest(v.review),
    reviewModel: digest(v.reviewModel),
    keep: digest(v.keep),
    savedAt: saves.all,
    keySavedAt: saves.key,
  };
}

export interface ConfigStoreOptions {
  /** Settings file; empty keeps the settings in memory only. */
  file?: string;
  /** magpie's plugin options. */
  defaults?: Partial<Record<keyof ConfigValues, unknown>>;
  /** The `savedAt` and `keySavedAt` options. */
  formSaves?: Partial<FormSaves>;
}

export class ConfigStore {
  file: string;
  defaults: ConfigValues;
  overrides: Partial<ConfigValues> = {};
  private formSaves: FormSaves;

  constructor({ file = defaultConfigPath(), defaults = {}, formSaves = {} }: ConfigStoreOptions = {}) {
    this.file = file;
    this.formSaves = { all: formSaves.all || "", key: formSaves.key || "" };
    this.defaults = {
      url: String(defaults.url || "")
        .trim()
        .replace(/\/+$/, ""),
      key: String(defaults.key || "").trim(),
      aiModel: String(defaults.aiModel || "").trim(),
      conversation: defaults.conversation === "off" ? "off" : "",
      compact: defaults.compact === "off" ? "off" : "",
      webTools: defaults.webTools === "on" ? "on" : "",
      review: defaults.review === "on" ? "on" : "",
      reviewModel: String(defaults.reviewModel || "").trim(),
      keep: keepSize(defaults.keep),
    };
    this.load();
  }

  load(): void {
    if (!this.file) return;
    let src: Record<string, unknown>;
    try {
      const raw: unknown = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (!raw || typeof raw !== "object") return;
      src = raw as Record<string, unknown>;
    } catch {
      return; /* missing or corrupt file: use the defaults */
    }
    const next: Partial<ConfigValues> = {};
    if (typeof src.url === "string") next.url = src.url.trim().replace(/\/+$/, "");
    if (typeof src.key === "string") next.key = src.key.trim();
    if (typeof src.aiModel === "string") next.aiModel = src.aiModel.trim();
    if (typeof src.conversation === "string") next.conversation = src.conversation === "off" ? "off" : "";
    if (typeof src.compact === "string") next.compact = src.compact === "off" ? "off" : "";
    if (typeof src.webTools === "string") next.webTools = src.webTools === "on" ? "on" : "";
    if (typeof src.review === "string") next.review = src.review === "on" ? "on" : "";
    if (typeof src.reviewModel === "string") next.reviewModel = src.reviewModel.trim();
    if (typeof src.keep === "string") next.keep = keepSize(src.keep);
    const seen = src.optionsSeen as Partial<Fingerprints> | undefined;
    const now = fingerprints(this.defaults, this.formSaves);
    let changed = !seen;
    if (seen) {
      const formSaved = (seen.savedAt ?? "") !== now.savedAt;
      const keySaved = (seen.keySavedAt ?? "") !== now.keySavedAt;
      // the options' address takes over, and it is not the one in effect until now
      const urlMoved =
        (seen.url !== now.url || formSaved) && (next.url !== undefined ? digest(next.url) : seen.url) !== now.url;
      for (const k of KEYS) {
        const newer = seen[k] !== now[k] || (k === "key" ? keySaved || urlMoved : formSaved);
        if (!newer || !Object.hasOwn(next, k)) continue;
        delete next[k];
        changed = true;
      }
    }
    this.overrides = next;
    // A file from before optionsSeen is taken as saved beside the options of now.
    if (changed) this.write(next);
  }

  effective(): ConfigValues {
    const pick = (k: keyof ConfigValues): string =>
      Object.hasOwn(this.overrides, k) ? (this.overrides[k] ?? "") : this.defaults[k];
    return {
      url: pick("url"),
      key: pick("key"),
      aiModel: pick("aiModel"),
      conversation: pick("conversation"),
      compact: pick("compact"),
      webTools: pick("webTools"),
      review: pick("review"),
      reviewModel: pick("reviewModel"),
      keep: pick("keep"),
    };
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
      showConversation: eff.conversation !== "off",
      autoCompact: eff.compact !== "off",
      webTools: eff.webTools === "on",
      review: eff.review === "on",
      reviewModel: eff.reviewModel,
      keepGb: Number(eff.keep),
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
    if (patch.showConversation !== undefined) next.conversation = patch.showConversation ? "" : "off";
    if (patch.autoCompact !== undefined) next.compact = patch.autoCompact ? "" : "off";
    if (patch.webTools !== undefined) next.webTools = patch.webTools ? "on" : "";
    if (patch.review !== undefined) next.review = patch.review ? "on" : "";
    if (patch.reviewModel !== undefined) next.reviewModel = patch.reviewModel.trim().slice(0, 120);
    if (patch.keepGb !== undefined) next.keep = keepSize(patch.keepGb);
    const hasNewKey = typeof patch.key === "string" && patch.key.trim() !== "";
    // The stored key belongs to the stored address; never carry it over to a different one.
    const urlChanged = patch.url !== undefined && next.url !== prevUrl;
    if (patch.clearKey === true || (urlChanged && !hasNewKey)) {
      next.key = "";
    } else if (hasNewKey) {
      next.key = patch.key!.trim();
    }
    this.overrides = next;
    this.write(next);
    return this.effective();
  }

  private write(values: Partial<ConfigValues>): void {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    const body = {
      ...values,
      optionsSeen: fingerprints(this.defaults, this.formSaves),
      updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}
