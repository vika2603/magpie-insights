// Small helpers shared by the service modules. No imports from other service modules, so every
// module can depend on this one without creating a cycle.

/** Masks fragments of upstream error messages that look like keys. */
export function maskKeys(s: unknown): string {
  return String(s || "").replace(/\b(sk|mstats|key)-[A-Za-z0-9_\-…]{6,}/g, "$1-***");
}

/** Rounds to `digits` decimals; null for null, undefined and non-finite input. */
export function round(v: unknown, digits = 2): number | null {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return null;
  return Number(Number(v).toFixed(digits));
}

/** A 0..1 ratio as a percentage with one decimal; null stays null. */
export function pctNum(v: number | null | undefined): number | null {
  return v === null || v === undefined ? null : round(v * 100, 1);
}

/** The value as a finite number, or null when it is missing or not numeric. */
export function finiteOrNull(v: unknown): number | null {
  return v !== undefined && v !== null && Number.isFinite(Number(v)) ? Number(v) : null;
}

export function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

/** Parses an integer and clamps it into [min, max]; `fallback` when the input is not numeric. */
export function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  const n = Math.trunc(Number(v));
  return Number.isFinite(n) ? clamp(n, min, max) : fallback;
}

/** Message of a caught value, which is not necessarily an Error. */
export function safeErrorMessage(e: unknown, fallback = ""): string {
  if (e instanceof Error) return e.message || fallback;
  if (e && typeof e === "object" && "message" in e && typeof e.message === "string") return e.message || fallback;
  return e === undefined || e === null ? fallback : String(e) || fallback;
}

/** `code` of a Node system error such as ENOENT; empty when absent. */
export function errorCode(e: unknown): string {
  return e && typeof e === "object" && "code" in e && typeof e.code === "string" ? e.code : "";
}

export const pad2 = (n: number): string => String(n).padStart(2, "0");

/** Local date of this machine, YYYY-MM-DD; `offset` is in days relative to `now`. */
export function localDate(offset = 0, now = Date.now()): string {
  const d = new Date(now + offset * 86400000);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** Local "YYYY-MM-DDTHH:MM:SS"; the page slices it the same way as timestamps from magpie. */
export function localStamp(ms: number): string {
  const d = new Date(ms);
  return `${localDate(0, ms)}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** Cooldowns from magpie's trace (`lifted`: account → ISO time) that have not expired yet. */
export function activeCooldowns(
  lifted: Record<string, string> | null | undefined,
  now = Date.now(),
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, until] of Object.entries(lifted || {})) {
    const ms = Date.parse(until || "");
    if (Number.isFinite(ms) && ms > now) out[k] = until;
  }
  return out;
}
