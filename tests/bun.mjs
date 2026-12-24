// The Bun the tests run the service and query_sql with, as magpie's plugin host does.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** The newest Bun that magpie keeps in its cache, or "" when there is none. */
function magpieBun() {
  const root = path.join(os.homedir(), ".cache", "magpie", "bun");
  if (!fs.existsSync(root)) return "";
  const versions = fs.readdirSync(root).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  for (const v of versions) {
    const bin = path.join(root, v, "magpie-bun");
    if (fs.existsSync(bin)) return bin;
  }
  return "";
}

function bunOnPath() {
  const name = process.platform === "win32" ? "bun.exe" : "bun";
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (dir && fs.existsSync(path.join(dir, name))) return path.join(dir, name);
  }
  return "";
}

/** $BUN, else the one magpie downloaded, else `bun` on PATH; "" without one. A $BUN that does not exist is kept. */
export const BUN = process.env.BUN || magpieBun() || bunOnPath();
export const NO_BUN = "no Bun: set BUN, or let magpie download its Bun to ~/.cache/magpie/bun";
