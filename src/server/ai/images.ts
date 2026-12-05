// Images attached to the assistant's user messages. They are checked when a message brings them and kept beside the
// threads file, one directory per thread. Threads, their model history and the page state hold only references
// (AiImageRef, and an image_url part whose URL names the kept file), so no page answer and no write of the threads
// file carries an image: a model request reads the images into data URLs, and the page asks for one image at a time.
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  AI_IMAGE_MAX_BYTES,
  AI_IMAGE_MAX_COUNT,
  type AiImageType,
  fmtBytes,
  isAiImageType,
} from "../../shared/aiImages.ts";
import { msg } from "../../shared/i18n.ts";
import type { AiImageRef } from "../../shared/types.ts";
import type { ChatContentPart, ChatMessage } from "../magpie.ts";
import { TextError } from "../magpie.ts";
import { debugFallback, errorCode } from "../util.ts";

/** Bytes the kept images of all threads may take; past it, the images of the threads used longest ago go first. */
export const IMAGE_BUDGET_BYTES = 256 * 1024 * 1024;

/**
 * A thread's images that an instance saved, showed or sent this recently are removed only with their thread: during a
 * restart the service being replaced may still use images of threads the new one does not hold.
 */
export const IMAGE_GRACE_MS = 10 * 60_000;

/**
 * Images one model request carries, the newest first, and their size as data URLs: Anthropic takes at most 20 images
 * of up to 8000 px a side in one request, and a request of at most 32 MB.
 */
const REQUEST_IMAGES = 20;
const REQUEST_IMAGE_CHARS = 20 * 1024 * 1024;

/** The URL scheme of an image_url part in a thread's history, before a request puts the image in its place. */
const REF_SCHEME = "insights-image:";

const EXT: Record<AiImageType, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};
const TYPE_OF_EXT = new Map(Object.entries(EXT).map(([type, ext]) => [ext, type as AiImageType]));

const THREAD_ID = /^[0-9a-f]{8}$/;
const IMAGE_ID = /^[0-9a-f]{16}$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** An image a message brought, checked. */
export interface IncomingImage {
  id: string;
  name: string;
  type: AiImageType;
  data: Buffer;
  w: number;
  h: number;
}

/** The type the file's first bytes show, when it is one the assistant takes; else "". */
export function sniffImageType(b: Buffer): AiImageType | "" {
  if (b.length >= 8 && b.subarray(0, 8).equals(PNG_SIGNATURE)) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  const head = b.toString("latin1", 0, 12);
  if (head.startsWith("GIF87a") || head.startsWith("GIF89a")) return "image/gif";
  if (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP") return "image/webp";
  return "";
}

const fieldOf = (v: unknown, name: string): unknown =>
  v && typeof v === "object" && name in v ? (v as Record<string, unknown>)[name] : undefined;

function cleanName(v: unknown): string {
  const base = String(v ?? "")
    .replace(/\p{Cc}/gu, "")
    .split(/[\\/]/)
    .pop();
  return (base || "").trim().slice(0, 120);
}

function dimension(v: unknown): number {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n > 0 && n <= 100_000 ? n : 0;
}

/**
 * The images of a message: `raw` is its `images` field, each `{name, data, w, h, id?}` with the file's bytes as base64
 * in `data`; `kept` counts the images it reuses from earlier in the thread. An id the page chose is kept when it has
 * the right form, so the page shows its own copy at once. Throws a TextError (400) for one image too many, or for the
 * first that is not a PNG, JPEG, WebP or GIF image or is larger than AI_IMAGE_MAX_BYTES.
 */
export function parseImages(raw: unknown, kept = 0): IncomingImage[] {
  if (raw === undefined || raw === null) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  if (list.length + kept > AI_IMAGE_MAX_COUNT) {
    throw new TextError(msg("A message takes up to {n} images"), { n: AI_IMAGE_MAX_COUNT }, 400);
  }
  const ids = new Set<string>();
  return list.map((item, i) => {
    const name = cleanName(fieldOf(item, "name")) || `image-${i + 1}`;
    const data = String(fieldOf(item, "data") ?? "");
    // Checked before decoding: Buffer.from skips what is not base64 instead of failing.
    if (data.length > Math.ceil(AI_IMAGE_MAX_BYTES / 3) * 4) {
      throw new TextError(msg("{name} is larger than {size}"), { name, size: fmtBytes(AI_IMAGE_MAX_BYTES) }, 400);
    }
    const bytes = BASE64.test(data) ? Buffer.from(data, "base64") : Buffer.alloc(0);
    const type = sniffImageType(bytes);
    if (!type) throw new TextError(msg("{name} is not a PNG, JPEG, WebP or GIF image"), { name }, 400);
    if (bytes.length > AI_IMAGE_MAX_BYTES) {
      throw new TextError(msg("{name} is larger than {size}"), { name, size: fmtBytes(AI_IMAGE_MAX_BYTES) }, 400);
    }
    const asked = String(fieldOf(item, "id") ?? "");
    const id = IMAGE_ID.test(asked) && !ids.has(asked) ? asked : crypto.randomBytes(8).toString("hex");
    ids.add(id);
    return { id, name, type, data: bytes, w: dimension(fieldOf(item, "w")), h: dimension(fieldOf(item, "h")) };
  });
}

const refOf = ({ id, name, type, data, w, h }: IncomingImage): AiImageRef => ({
  id,
  name,
  type,
  bytes: data.length,
  w,
  h,
});

const fileName = (ref: Pick<AiImageRef, "id" | "type">): string => `${ref.id}.${EXT[ref.type as AiImageType]}`;

/** A user message's content: its text alone, or its text and then its images as parts. */
export function userContent(text: string, images: readonly AiImageRef[] = []): string | ChatContentPart[] {
  if (!images.length) return text;
  const parts: ChatContentPart[] = text ? [{ type: "text", text }] : [];
  for (const ref of images) parts.push({ type: "image_url", image_url: { url: `${REF_SCHEME}${fileName(ref)}` } });
  return parts;
}

/** Whether a user message of `messages` has an image. */
export function hasImages(messages: readonly ChatMessage[]): boolean {
  return messages.some((m) => m.role === "user" && Array.isArray(m.content) && m.content.some(isImagePart));
}

const isImagePart = (p: ChatContentPart): p is Extract<ChatContentPart, { type: "image_url" }> =>
  p.type === "image_url";

/** The kept file an image_url part of the history names, or null for a URL that names none. */
function referenced(url: string): Pick<AiImageRef, "id" | "type"> | null {
  if (!url.startsWith(REF_SCHEME)) return null;
  const [id, ext] = url.slice(REF_SCHEME.length).split(".");
  const type = TYPE_OF_EXT.get(ext || "");
  return type && IMAGE_ID.test(id || "") ? { id, type } : null;
}

const UNREAD_NOTE =
  "[The user attached an image here. It is left out because the model in use does not read images; say so if the user asks about it.]";
const GONE_NOTE = "[The user attached an image here. It is no longer kept, so it is left out.]";
const OLDER_NOTE =
  "[The user attached an image here. It is left out of this request, which carries only the newest images; ask the user to attach it again if you need to see it.]";

/** A thread's directory of images: how many bytes it holds and when an instance last changed or used it. */
export interface ImageDir {
  id: string;
  bytes: number;
  changed: number;
}

/** Kept images of the threads: on disk under `dir`, a directory per thread, or in memory when `dir` is null. */
export class AiImages {
  readonly dir: string | null;
  private memory = new Map<string, Map<string, Buffer>>();

  constructor(dir: string | null) {
    this.dir = dir;
  }

  /** Keeps a message's images for the thread and gives their references. */
  async put(threadId: string, images: readonly IncomingImage[]): Promise<AiImageRef[]> {
    if (!THREAD_ID.test(threadId)) throw new Error(`invalid thread id ${threadId}`);
    if (!this.dir) {
      const kept = this.memory.get(threadId) ?? new Map<string, Buffer>();
      for (const img of images) kept.set(fileName(img), img.data);
      this.memory.set(threadId, kept);
      return images.map(refOf);
    }
    const dir = path.join(this.dir, threadId);
    // Marked before writing: a file written again leaves the directory's time as it was.
    await this.touch(threadId);
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    await Promise.all(images.map((img) => fsp.writeFile(path.join(dir, fileName(img)), img.data, { mode: 0o600 })));
    return images.map(refOf);
  }

  /** The bytes of a kept image, or null when it is not kept. Marks the thread's images as used. */
  async read(threadId: string, ref: Pick<AiImageRef, "id" | "type">): Promise<Buffer | null> {
    if (!THREAD_ID.test(threadId) || !IMAGE_ID.test(ref.id) || !isAiImageType(ref.type)) return null;
    if (!this.dir) return this.memory.get(threadId)?.get(fileName(ref)) ?? null;
    try {
      const bytes = await fsp.readFile(path.join(this.dir, threadId, fileName(ref)));
      await this.touch(threadId);
      return bytes;
    } catch (e) {
      if (errorCode(e) === "ENOENT") return null;
      throw e;
    }
  }

  /** Marks a thread's images as used now, by its directory's time, which any instance reads before removing them. */
  async touch(threadId: string): Promise<void> {
    if (!this.dir || !THREAD_ID.test(threadId)) return;
    const now = new Date();
    await fsp.utimes(path.join(this.dir, threadId), now, now).catch(() => {});
  }

  /** Removes a thread's images; resolves once they are gone. */
  async remove(threadId: string): Promise<void> {
    if (!THREAD_ID.test(threadId)) return;
    this.memory.delete(threadId);
    if (this.dir)
      await fsp
        .rm(path.join(this.dir, threadId), { recursive: true, force: true })
        .catch(debugFallback("remove a thread's images"));
  }

  /** Removes some of a thread's images, those of a message that was refused after they were kept. */
  async discard(threadId: string, refs: readonly Pick<AiImageRef, "id" | "type">[]): Promise<void> {
    if (!THREAD_ID.test(threadId)) return;
    const dir = this.dir;
    for (const ref of refs) {
      if (!IMAGE_ID.test(ref.id) || !isAiImageType(ref.type)) continue;
      this.memory.get(threadId)?.delete(fileName(ref));
      if (dir)
        await fsp.rm(path.join(dir, threadId, fileName(ref)), { force: true }).catch(debugFallback("remove an image"));
    }
  }

  /** When a thread's images were last changed or used, or null when they are gone. */
  private async changedAt(threadId: string): Promise<number | null> {
    if (!this.dir) return null;
    return fsp.stat(path.join(this.dir, threadId)).then(
      (s) => s.mtimeMs,
      () => null,
    );
  }

  /** The kept threads' directories. */
  private async usage(): Promise<ImageDir[]> {
    const dir = this.dir;
    if (!dir) return [];
    let entries: string[];
    try {
      entries = await fsp.readdir(dir);
    } catch (e) {
      if (errorCode(e) === "ENOENT") return [];
      throw e;
    }
    const out: ImageDir[] = [];
    for (const id of entries.filter((name) => THREAD_ID.test(name))) {
      try {
        const sub = path.join(dir, id);
        const stat = await fsp.stat(sub);
        if (!stat.isDirectory()) continue;
        let bytes = 0;
        for (const f of await fsp.readdir(sub)) bytes += (await fsp.stat(path.join(sub, f))).size;
        out.push({ id, bytes, changed: stat.mtimeMs });
      } catch {
        /* removed meanwhile */
      }
    }
    return out;
  }

  /** Removes the images of threads `keep` does not name, once IMAGE_GRACE_MS has passed since they were last used. */
  async sweep(keep: ReadonlySet<string>, now = Date.now()): Promise<void> {
    for (const { id, changed } of await this.usage()) {
      if (!keep.has(id) && now - changed >= IMAGE_GRACE_MS) await this.remove(id);
    }
  }

  /**
   * Keeps the images within `budget` bytes: while they take more, removes the images of whole threads, the one used
   * longest ago first by `lastUse`, which gives null for a thread whose images must stay. Each directory's time is
   * read again just before it goes, as another instance may have saved or used its images meanwhile. Gives the ids of
   * the threads whose images went.
   */
  async keepWithin(budget: number, lastUse: (dir: ImageDir) => number | null): Promise<string[]> {
    const dirs = await this.usage();
    let total = dirs.reduce((sum, d) => sum + d.bytes, 0);
    const gone: string[] = [];
    const order = dirs
      .flatMap((d) => {
        const at = lastUse(d);
        return at === null ? [] : [{ ...d, at }];
      })
      .sort((a, b) => a.at - b.at);
    for (const d of order) {
      if (total <= budget) break;
      const changed = await this.changedAt(d.id);
      if (changed === null) {
        total -= d.bytes;
        continue;
      }
      if (lastUse({ id: d.id, bytes: d.bytes, changed }) === null) continue;
      await this.remove(d.id);
      total -= d.bytes;
      gone.push(d.id);
    }
    return gone;
  }

  /** A kept image as a data URL, read once per `cache`; null when it is no longer kept. */
  private async dataUrl(
    threadId: string,
    ref: Pick<AiImageRef, "id" | "type">,
    cache: Map<string, string | null>,
  ): Promise<string | null> {
    const key = fileName(ref);
    if (!cache.has(key)) {
      const bytes = await this.read(threadId, ref).catch(debugFallback("read an image for a request", null));
      cache.set(key, bytes ? `data:${ref.type};base64,${bytes.toString("base64")}` : null);
    }
    return cache.get(key) ?? null;
  }

  /**
   * `messages` as a model request carries them: image references become the images as data URLs, the newest first,
   * up to REQUEST_IMAGES of them and REQUEST_IMAGE_CHARS in all, so a long thread's request never outgrows what a
   * provider takes. A text part says so in place of each image left out: an older one past those limits, one no longer
   * kept, or every one when `readable` is false, as for a model that does not read images.
   */
  async inline(
    threadId: string,
    messages: readonly ChatMessage[],
    readable: boolean,
    cache: Map<string, string | null>,
  ): Promise<ChatMessage[]> {
    const at = (i: number, j: number): string => `${i}.${j}`;
    // The image parts the request carries, by message and part index.
    const carried = new Set<string>();
    let count = 0;
    let chars = 0;
    for (let i = messages.length - 1; readable && i >= 0; i--) {
      const m = messages[i];
      if (m.role !== "user" || !Array.isArray(m.content)) continue;
      let full = false;
      for (const [j, part] of m.content.entries()) {
        const ref = isImagePart(part) ? referenced(part.image_url.url) : null;
        const url = ref ? await this.dataUrl(threadId, ref, cache) : null;
        if (!url) continue;
        full = count >= REQUEST_IMAGES || chars + url.length > REQUEST_IMAGE_CHARS;
        if (full) break;
        carried.add(at(i, j));
        count++;
        chars += url.length;
      }
      if (full) break;
    }
    return messages.map((m, i): ChatMessage => {
      if (m.role !== "user" || !Array.isArray(m.content) || !m.content.some(isImagePart)) return m;
      const parts = m.content.map((part, j): ChatContentPart => {
        const ref = isImagePart(part) ? referenced(part.image_url.url) : null;
        if (!ref) return part;
        if (!readable) return { type: "text", text: UNREAD_NOTE };
        const url = cache.get(fileName(ref));
        if (url && carried.has(at(i, j))) return { type: "image_url", image_url: { url } };
        // An image past the limits may not have been read: only one read and not found is no longer kept.
        return { type: "text", text: url === null ? GONE_NOTE : OLDER_NOTE };
      });
      return { role: "user", content: parts };
    });
  }
}
