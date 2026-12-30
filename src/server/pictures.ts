// The pictures of a conversation, for the page to show: one it holds, and one on this computer that it names
// (format=local-picture). Only what is a picture by its content is given.
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MAX_BYTES = 12 << 20;
const MAX_SVG_BYTES = 1 << 20;

/** The type of a picture, by how its bytes begin; "" for anything else. */
export function pictureType(b: Buffer): string {
  const head = b.toString("latin1", 0, 12);
  if (head.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (head.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (/^GIF8[79]a/.test(head)) return "image/gif";
  if (/^RIFF[\s\S]{4}WEBP/.test(head)) return "image/webp";
  if (/^[\s\S]{4}ftypavi[fs]/.test(head)) return "image/avif";
  const text = b.toString("utf8", 0, 600).trimStart();
  return b.length <= MAX_SVG_BYTES && /^(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg[\s>]/.test(text)
    ? "image/svg+xml"
    : "";
}

/** Bytes that are a picture, as an address that holds them; null for any others. */
function urlOf(b: Buffer): string | null {
  const type = b.length <= MAX_BYTES ? pictureType(b) : "";
  return type ? `data:${type};base64,${b.toString("base64")}` : null;
}

/** A picture a conversation holds, in base64 or as such an address. */
export const pictureUrl = (held: string | undefined): string | null =>
  held ? urlOf(Buffer.from(held.replace(/^data:[^,]*,/, ""), "base64")) : null;

/** The file a text names: an absolute path, one in the home folder, or a file address; "" for any other. */
function fileOf(named: string): string {
  try {
    if (/^file:\/\//i.test(named)) return fileURLToPath(named);
  } catch {
    return "";
  }
  const file = named.replace(/^~(?=[\\/])/, os.homedir());
  return path.isAbsolute(file) ? file : "";
}

/** The picture `named`, as an address that holds it; null when there is none. */
export async function localPicture(named: string): Promise<string | null> {
  const file = named.length > 2000 || named.includes("\0") ? "" : fileOf(named);
  if (!file) return null;
  try {
    const stat = await fsp.stat(file);
    if (!stat.isFile() || stat.size > MAX_BYTES) return null;
    return urlOf(await fsp.readFile(file));
  } catch {
    return null;
  }
}
