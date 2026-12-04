// The page's API token. It is kept in a file so it outlives the service process: magpie restarts
// the service on every plugin update, option change or file change, and an open page keeps the
// token it was served with. The token travels in query strings (fetches through magpie's web
// proxy, navigations behind an authenticating proxy), where a proxy may log it, so the service
// replaces a token older than TOKEN_MAX_AGE_MS when it starts; an open page then reloads once.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { errorCode } from "./util.ts";

export const TOKEN_MAX_AGE_MS = 7 * 86400000;

/**
 * The saved token, or a new one when there is none, it is older than TOKEN_MAX_AGE_MS (the file is
 * written only when a token is made, so its mtime is the token's age) or other users could read it.
 */
export function loadToken(file: string, now = Date.now()): string {
  try {
    const st = fs.statSync(file);
    const saved = fs.readFileSync(file, "utf8").trim();
    // Windows has no group or other permission bits.
    const private_ = process.platform === "win32" || (st.mode & 0o077) === 0;
    if (/^[0-9a-f]{32}$/.test(saved) && now - st.mtimeMs < TOKEN_MAX_AGE_MS && private_) return saved;
  } catch {
    /* first start */
  }
  const token = crypto.randomBytes(16).toString("hex");
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, token, { mode: 0o600 });
    // `mode` applies only to a file that did not exist.
    fs.chmodSync(file, 0o600);
  } catch (e) {
    console.error(`[magpie-insights] cannot save the page token: ${errorCode(e)}`);
  }
  return token;
}
