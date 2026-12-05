// Images the user attaches to an AI message: taken from a file, a paste or a drop, shrunk in the page when large
// (src/shared/aiImages.ts), and sent with the message in base64. Images of sent messages are loaded from the service
// one at a time, when shown, and kept here for the page's life.
import { AI_IMAGE_MAX_BYTES, AI_IMAGE_TYPES, fmtBytes, imageScale, isAiImageType } from "../shared/aiImages";
import { t } from "../shared/i18n";
import type { AiImageRef } from "../shared/types";
import { call } from "./transport";

/** An image attached to the message being written: its reference, its bytes in base64, and a data URL to show. */
export interface PendingImage extends AiImageRef {
  data: string;
  url: string;
}

export const isPending = (img: AiImageRef): img is PendingImage => "data" in img;

/** The file picker's filter. */
export const IMAGE_ACCEPT = AI_IMAGE_TYPES.join(",");

/** A file larger than this is not decoded at all, which could stall the page. */
const SOURCE_MAX_BYTES = 40 * 1024 * 1024;

/**
 * Loaded images kept for the page's life as data URLs of up to 4 MB each, the oldest dropped past this many; a shown
 * thumbnail keeps its own copy, so one dropped is asked for again only when shown anew.
 */
const KEEP_LOADED = 12;

function newId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function dataUrlOf(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/**
 * The image drawn `w` × `h` and encoded in its own type, a GIF as its first frame in PNG; when that is too large, as
 * JPEG on white instead, if smaller. WebKit answers a WebP request with PNG, which the blob's type then says.
 */
async function redraw(bitmap: ImageBitmap, w: number, h: number, type: string): Promise<Blob | null> {
  const encode = (as: string, quality: number): Promise<Blob | null> => {
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return Promise.resolve(null);
    ctx.imageSmoothingQuality = "high";
    if (as === "image/jpeg") {
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, w, h);
    }
    ctx.drawImage(bitmap, 0, 0, w, h);
    return new Promise((resolve) => canvas.toBlob(resolve, as, quality));
  };
  const own = type === "image/jpeg" || type === "image/webp" ? type : "image/png";
  const blob = await encode(own, 0.92);
  if (blob && blob.size <= AI_IMAGE_MAX_BYTES) return blob;
  const jpeg = await encode("image/jpeg", 0.85);
  return jpeg && (!blob || jpeg.size < blob.size) ? jpeg : blob;
}

/**
 * The file as it will be sent: its bytes as they are while it is small enough, else drawn smaller. Throws an Error
 * that says in plain words why the file was not attached.
 */
export async function prepareImage(file: File): Promise<PendingImage> {
  const name = file.name || t("Image");
  if (!isAiImageType(file.type)) {
    throw new Error(t("{name} was not attached: only PNG, JPEG, WebP and GIF images can be sent", { name }));
  }
  if (file.size > SOURCE_MAX_BYTES) {
    throw new Error(t("{name} was not attached: it is larger than {size}", { name, size: fmtBytes(SOURCE_MAX_BYTES) }));
  }
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error(t("{name} was not attached: it could not be read as an image", { name }));
  }
  try {
    const scale = imageScale(bitmap.width, bitmap.height);
    let w = bitmap.width;
    let h = bitmap.height;
    let blob: Blob | null = file;
    if (scale < 1 || file.size > AI_IMAGE_MAX_BYTES) {
      w = Math.max(1, Math.round(w * scale));
      h = Math.max(1, Math.round(h * scale));
      blob = await redraw(bitmap, w, h, file.type);
    }
    if (!blob) throw new Error(t("{name} was not attached: it could not be read as an image", { name }));
    if (blob.size > AI_IMAGE_MAX_BYTES) {
      throw new Error(
        t("{name} was not attached: it is still larger than {size} after shrinking", {
          name,
          size: fmtBytes(AI_IMAGE_MAX_BYTES),
        }),
      );
    }
    const url = await dataUrlOf(blob);
    return { id: newId(), name, type: blob.type, bytes: blob.size, w, h, data: url.slice(url.indexOf(",") + 1), url };
  } finally {
    bitmap.close();
  }
}

/** Whether a drag or paste carries files. */
export const carriesFiles = (dt: DataTransfer | null): boolean => Boolean(dt?.types.includes("Files"));

const loaded = new Map<string, Promise<string>>();

function keep(id: string, url: Promise<string>): void {
  loaded.delete(id);
  loaded.set(id, url);
  while (loaded.size > KEEP_LOADED) {
    const oldest = loaded.keys().next().value;
    if (oldest === undefined) break;
    loaded.delete(oldest);
  }
}

/** Keeps the page's own copy of an image it sends, so the message shows it without asking the service. */
export function seedImage(img: PendingImage): void {
  keep(img.id, Promise.resolve(img.url));
}

/** An image of a thread's message as a data URL, from the service the first time it is asked for. */
export function imageUrl(threadId: string, id: string): Promise<string> {
  const known = loaded.get(id);
  if (known) return known;
  const url = call<{ type: string; data: string }>("ai-image", { thread: threadId, image: id }).then(
    ({ type, data }) => `data:${type};base64,${data}`,
  );
  keep(id, url);
  url.catch(() => {
    if (loaded.get(id) === url) loaded.delete(id);
  });
  return url;
}
